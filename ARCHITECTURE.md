# Page Pulse — Scaling Architecture

Target: **10,000 audits/day** (~7/min average, bursty) with **500 concurrent requests** at peak.

The current implementation (`server.js`) is a synchronous, single-process service: it accepts a
request, fetches the target page inline, and responds once the audit is done. That model is fine
for a demo but falls over at the target scale — a single slow target site (or 500 of them at once)
would exhaust the Node event loop's outstanding sockets and starve every other request. The design
below moves audits off the request/response path entirely.

## 1. Architecture Diagram & Data Flow

```
                                   ┌───────────────────────┐
                                   │        Clients        │
                                   │ (browser / CLI / CI)  │
                                   └───────────┬───────────┘
                                               │ HTTPS
                                               ▼
                                  ┌────────────────────────┐
                                  │      API Gateway        │
                                  │ (ALB / NGINX / Kong)    │
                                  │  TLS term, routing,     │
                                  │  auth, request logging  │
                                  └────────────┬────────────┘
                                               ▼
                                  ┌────────────────────────┐
                                  │     Rate Limiter        │
                                  │ (Redis token bucket,    │
                                  │  per-IP / per-API-key)  │
                                  └────────────┬────────────┘
                                               ▼
                                  ┌────────────────────────┐
                                  │   Stateless API Layer   │
                                  │ (N Express instances,   │
                                  │  behind the gateway)    │
                                  │                          │
                                  │ POST /api/audit          │
                                  │  1. validate + dedupe    │
                                  │  2. check Postgres cache │
                                  │  3. enqueue job → 202    │
                                  │  4. return job id        │
                                  │                          │
                                  │ GET /api/audit/:jobId     │
                                  │  → status / result       │
                                  └────────────┬────────────┘
                                               ▼
                                  ┌────────────────────────┐
                                  │   Redis Queue (BullMQ)  │
                                  │  "audit-jobs" queue      │
                                  │  priority + backoff      │
                                  │  dead-letter queue        │
                                  └────────────┬────────────┘
                                               ▼
                     ┌─────────────────────────┴─────────────────────────┐
                     ▼                         ▼                         ▼
           ┌──────────────────┐     ┌──────────────────┐     ┌──────────────────┐
           │  Worker Pool #1   │     │  Worker Pool #2   │     │  Worker Pool #N   │
           │ (BullMQ workers,  │ ... │ (auto-scaled on   │ ... │  isolated per     │
           │  concurrency=20)  │     │  queue depth)     │     │  target-domain    │
           │ fetch + parse     │     │                    │     │  rate limits)     │
           └─────────┬─────────┘     └─────────┬─────────┘     └─────────┬─────────┘
                     └─────────────────────────┼─────────────────────────┘
                                               ▼
                                  ┌────────────────────────┐
                                  │   PostgreSQL Datastore  │
                                  │  audits, jobs, cache     │
                                  │  (primary + read replica)│
                                  └────────────┬────────────┘
                                               ▼
                                  ┌────────────────────────┐
                                  │  Result delivered via    │
                                  │  polling GET, webhook,   │
                                  │  or WebSocket push       │
                                  └────────────────────────┘
```

**Data flow, step by step:**

1. Client sends `POST /api/audit` through the gateway (TLS termination, coarse WAF rules).
2. The Redis-backed rate limiter checks the caller's bucket *before* the request touches the API
   layer — rejects with `429` cheaply, without spending a DB round trip.
3. The API layer is now **stateless and fast**: it validates the URL (same SSRF checks as today),
   checks Postgres for a fresh cached result (replacing the in-process NodeCache, which doesn't
   survive across N instances), and if none exists, pushes a job onto the BullMQ queue and
   immediately returns `202 Accepted` with a `jobId`. No outbound HTTP fetch happens on this path.
4. Workers pull jobs off the queue at their own pace, run the actual audit (axios fetch + cheerio
   parse — identical logic to `routes/audit.js` today, just moved into a worker process), and write
   the result to Postgres.
5. Clients poll `GET /api/audit/:jobId` (or receive a webhook/WebSocket push) for the result.

This decouples **request acceptance rate** (bounded by the API layer, cheap) from **audit
throughput** (bounded by worker count and target-site latency), which is the only way to safely
support 500 concurrent inbound requests when each audit may take up to 5 seconds.

## 2. Technology Decision Record

### Queue: BullMQ (Redis) vs. Kafka

| Criterion | BullMQ (Redis) | Kafka |
|---|---|---|
| Model fit | Job queue — each audit is a discrete unit of work with retries, delay, priority | Log/stream — built for ordered, replayable event streams |
| Ops complexity | Low; reuses Redis, which we likely already run for caching/rate-limiting | High; separate cluster, ZooKeeper/KRaft, partition management |
| Per-job retry/backoff | First-class (`attempts`, `backoff`, dead-letter queue) | Requires hand-rolled consumer-side retry logic |
| Throughput ceiling | Comfortably >> 10k jobs/day; fine into the low millions/day | Built for much higher scale (100k+ msg/s) — overkill here |
| Job introspection | Built-in UI (Bull Board), per-job status/progress | Requires external tooling (consumer offset lag dashboards) |

**Decision: BullMQ.** At 10k jobs/day (~7/min average, bursting to 500 concurrent), this is a job
queue problem, not a streaming problem — we need per-audit retries, priority, and status tracking,
not ordered event replay across consumers. Kafka's operational cost isn't justified until we're
processing orders of magnitude more volume or need multi-consumer fan-out of the same event stream
(e.g., feeding audits to both a scoring pipeline and an analytics warehouse simultaneously).

### Datastore: PostgreSQL vs. MongoDB

| Criterion | PostgreSQL | MongoDB |
|---|---|---|
| Data shape | Audit results are a fixed, well-known schema (status, timing, counts, headers) | Flexible schema — valuable if audit fields change per-target |
| Relational needs | Jobs ↔ audits ↔ (future) users/API-keys/billing — natural foreign keys | Would need manual joins or denormalization |
| Query patterns | "latest audit for URL X", "P95 response time last 24h", aggregate reporting — all SQL-native | Aggregation pipeline works but is more verbose for relational rollups |
| Cache table | `UNIQUE(url)` + `expires_at` index does the 300s TTL cache trivially | Equivalent via TTL index, but loses relational guarantees elsewhere |
| Ecosystem | Mature migrations (Prisma/Knex), strong consistency, JSONB for the odd unstructured field (raw headers) | Better fit for genuinely unstructured/high-variance documents |

**Decision: PostgreSQL.** The audit result schema is fixed and well-understood, we need relational
joins as soon as multi-tenant API keys/billing/history-per-user enter the picture, and JSONB gives
us schema flexibility for the few genuinely variable fields (e.g., raw security headers) without
giving up SQL for everything else. MongoDB would only win if audit output were highly
heterogeneous per target, which it isn't.

## 3. Failure Modes & Mitigations

| Failure mode | Impact | Mitigation |
|---|---|---|
| **Target site timeout / slowloris** (site accepts connection but trickles bytes) | A worker thread/socket held open near the full 5s timeout per job, starving worker capacity under load | Strict `axios` timeout (already 5000ms) enforced at the socket level, not just headers; worker-level concurrency cap so one slow domain can't monopolize a pool; per-domain rate limiting inside the worker to spread load instead of hammering one flaky host |
| **Target site IP-blocks or rate-limits our scanner** | Audits for that domain start failing/`403`ing, false negatives in reports | Rotate/standard browser `User-Agent` (already in place); respect `Retry-After`; per-domain backoff + circuit breaker (stop hammering a domain that's 403'd 5x in a row, mark job "blocked" rather than retry-storming it) |
| **Queue backlog spike during burst traffic** (e.g., 500 concurrent submissions at once) | Job latency balloons, users see "pending" for minutes | Autoscale worker pool on queue depth (BullMQ + Redis `LLEN`-based metric → HPA/ASG); return `202` immediately with a `jobId` so the API layer never blocks; set a max queue depth with `429`/backpressure at the API layer once backlog exceeds a threshold, rather than accepting unbounded work |
| **Redis (queue/cache) unavailable** | New jobs can't be enqueued; cache reads fail | Redis deployed with primary+replica (Sentinel or managed e.g. ElastiCache Multi-AZ); API layer fails closed on enqueue (`503`, retriable) rather than silently dropping jobs; cache misses degrade gracefully to "no cache" rather than erroring |
| **Postgres write contention / connection exhaustion** at high worker concurrency | Workers block on DB writes, job processing slows | Connection pooling (PgBouncer), batch/async writes where possible, read replica for the `GET /api/audit/:jobId` polling path so it never competes with worker writes |
| **Worker crash mid-job** | Job silently lost, no result ever produced | BullMQ's at-least-once delivery: job isn't marked complete until the worker acks; stalled-job detection re-queues it automatically; capped `attempts` + dead-letter queue for jobs that fail repeatedly (e.g., permanently broken target) so they don't retry forever |
| **Malicious/SSRF target URL slipping through** | Worker used to probe internal infrastructure | Same validation as today (block localhost/private ranges) enforced at both the API *and* worker layer (defense in depth, since workers are the ones actually issuing the outbound fetch) |

## 4. Observability & Rollback Plan

**Metrics & alerting**

- **Latency:** P50/P95/P99 tracked separately for (a) API accept latency (should stay <50ms — it's
  just validate + enqueue) and (b) end-to-end audit latency (submit → result ready). Alert if P95
  end-to-end latency exceeds a defined SLO (e.g., 30s) for 5 consecutive minutes.
- **Queue health:** queue depth (jobs waiting), oldest-job age, and jobs/sec processed vs. jobs/sec
  enqueued (consumer lag). Alert when depth grows for >10 min without a corresponding worker
  autoscale event — signals workers can't keep up.
- **Error rate:** audit failure rate by error class (`timeout`, `dns`, `blocked-by-target`,
  `internal`) — a spike isolated to one error class points at a specific mitigation (e.g., a spike
  in `blocked-by-target` for one domain → circuit breaker should be tripping).
- **Rate limiter rejections:** track `429` volume separately from real errors — distinguishes "we're
  protecting ourselves" from "we're broken."
- **Infra:** standard RED metrics (Rate/Errors/Duration) per service via Prometheus + Grafana;
  Redis/Postgres connection pool saturation; worker pool CPU/memory for autoscaling signals.

**CI/CD & automated rollback**

- Every merge to `main` runs the Jest/Supertest suite, then deploys to a canary slice (e.g., 5% of
  API traffic and one worker pool) behind the same gateway.
- Canary is watched automatically for a fixed bake window (e.g., 10 minutes) against the same
  P95/P99 latency and error-rate thresholds defined above, compared against the pre-deploy
  baseline.
- **Automated rollback trigger:** if canary error rate exceeds baseline by >2x, or P99 latency
  regresses by >50%, the deployment pipeline automatically reverts to the last known-good image/tag
  and pages on-call — no human has to notice the dashboard first.
- Database migrations are additive/backwards-compatible only (new columns nullable, no drops in the
  same release that ships the code depending on them), so a code rollback never needs a matching
  schema rollback.
- Feature flags gate any behavior change to the audit engine itself (e.g., new extracted field),
  so a bad extractor can be disabled instantly without a full redeploy.
