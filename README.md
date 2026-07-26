# Page Pulse

A lightweight service that audits any public webpage for performance, SEO, and security-header
signals — via a REST API and a small dashboard UI.

## Features

- `POST /api/audit` — fetches a URL and returns status code, response time, title, meta
  description, H1 count, images missing `alt` text, word count, and presence of HSTS /
  X-Frame-Options / Content-Security-Policy headers.
- SSRF-safe input validation — rejects malformed URLs, `localhost`, `127.0.0.1`, `0.0.0.0`, and
  private IP ranges (`10.x`, `172.16-31.x`, `192.168.x`, `169.254.x`).
- 300-second in-memory response cache per URL.
- 10 requests/minute/IP rate limit.
- Structured request logging (pino) with a unique `reqId` per request.
- Static dashboard at `/` for interactive use.

## Setup

**Requirements:** Node.js 18+ (uses `crypto.randomUUID`).

```bash
cd page-pulse
npm install
npm start        # starts the server on http://localhost:3000
```

Optional `.env` (in `page-pulse/`):

```
PORT=3000
NODE_ENV=development
```

### Running tests

```bash
npm test
```

Runs the Jest + Supertest integration suite in `tests/audit.test.js`. Outbound HTTP calls are
mocked (`jest.mock('axios')`), so tests run offline and deterministically.

## API Contract

### `POST /api/audit`

**Request body**

```json
{ "url": "https://example.com" }
```

**Success response — `200 OK`**

```json
{
  "url": "https://example.com/",
  "cached": false,
  "statusCode": 200,
  "responseTimeMs": 184,
  "title": "Example Domain",
  "metaDescription": "A sample page for testing.",
  "h1Count": 1,
  "imagesMissingAlt": 2,
  "wordCount": 347,
  "securityHeaders": {
    "hsts": "max-age=63072000",
    "xFrameOptions": "DENY",
    "contentSecurityPolicy": "default-src 'self'"
  }
}
```

A cached response (served within 300s of the previous audit for the same URL) sets
`"cached": true` and is returned immediately without re-fetching the target.

**Error responses**

| Status | Meaning | Example body |
|---|---|---|
| `400` | Invalid URL syntax, blocked host (localhost/private IP), or non-http(s) protocol | `{ "error": "Requests to localhost are not allowed." }` |
| `429` | Rate limit exceeded (10 req/min/IP) | `{ "error": "Too many requests. Please try again in a minute." }` |
| `500` | Unexpected fetch or parse failure | `{ "error": "Failed to fetch target URL: socket hang up" }` |
| `504` | Target site did not respond within 5000ms | `{ "error": "Request to target URL timed out after 5000ms." }` |

### `GET /`

Serves the dashboard UI (`public/index.html`) — enter a URL, submit, and view the audit results
rendered as metric cards.

### `GET /health`

Liveness check, returns `{ "status": "ok" }`.

## Project Structure

```
page-pulse/
├── server.js              # Express app, middleware, logging, rate limiting
├── routes/
│   └── audit.js            # URL validation, caching, fetch + cheerio parsing
├── public/
│   └── index.html           # Dashboard UI
├── tests/
│   └── audit.test.js        # Jest + Supertest integration tests
├── ARCHITECTURE.md          # Scaling design (10k audits/day, 500 concurrent)
└── package.json
```

## AI Disclosure

This service was built with AI assistance (Claude, via Claude Code) as part of a technical task
evaluation. AI was used to:

- Generate the initial scaffolding for `server.js`, `routes/audit.js`, the dashboard HTML/CSS/JS,
  the Jest/Supertest test suite, and this documentation, based on an explicit functional spec
  (endpoints, validation rules, extracted fields, error-handling behavior).
- Work through edge cases in the URL-validation logic (protocol allowlisting, private-IP-range
  regexes, localhost variants) and in error-handling (distinguishing timeout vs. DNS-failure vs.
  generic-fetch-failure so each maps to the correct HTTP status).
- Draft the `ARCHITECTURE.md` scaling design, including the technology comparisons (BullMQ vs.
  Kafka, PostgreSQL vs. MongoDB) and failure-mode/mitigation table.

Everything generated was reviewed and refined by hand afterward, specifically:

- The rate limiter is explicitly disabled under `NODE_ENV=test` so the integration suite (which
  fires more than 10 requests from the same source) isn't self-throttled — this was caught by
  running the tests, not assumed correct from the generated code.
- Axios is configured with `validateStatus: () => true` so that a target site responding with a
  4xx/5xx status is still treated as a *successful fetch* (and reported as part of the audit,
  since that status code is itself audit data) — only genuine network-level failures (timeout,
  DNS resolution, connection refused) are treated as request errors. This distinction was
  verified against the spec's requirement to report the HTTP status code as an audit field.
- The private-IP blocklist intentionally also covers `169.254.0.0/16` (link-local / common cloud
  metadata endpoint range) beyond the ranges explicitly listed in the spec, as a defense-in-depth
  SSRF mitigation — noted here rather than left silent, since it's a deliberate addition beyond
  the literal requirement.
- All numeric claims and code behavior (status codes, cache TTL, rate-limit window, extracted
  fields) were checked against the actual test run (`npm test`, 15/15 passing) rather than taken
  on faith from generation.
