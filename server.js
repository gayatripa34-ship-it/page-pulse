'use strict';

require('dotenv').config();

const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const pino = require('pino');
const rateLimit = require('express-rate-limit');

const auditRouter = require('./routes/audit');

const PORT = process.env.PORT || 3000;

const logger = pino(
  process.env.NODE_ENV === 'production'
    ? {}
    : { transport: { target: 'pino-pretty', options: { colorize: true, translateTime: 'HH:MM:ss', ignore: 'pid,hostname' } } }
);

const app = express();

app.disable('x-powered-by');

app.use(cors());
app.use(express.json({ limit: '100kb' }));

// Attach a unique request id and structured request/response logging.
app.use((req, res, next) => {
  req.id = crypto.randomUUID();
  req.log = logger.child({ reqId: req.id });
  const startedAt = process.hrtime.bigint();

  res.setHeader('X-Request-Id', req.id);
  req.log.info({ method: req.method, url: req.originalUrl }, 'request received');

  res.on('finish', () => {
    const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
    req.log.info(
      { method: req.method, url: req.originalUrl, statusCode: res.statusCode, durationMs: Math.round(durationMs) },
      'request completed'
    );
  });

  next();
});

// In-memory rate limiting: 10 requests per minute per IP.
// Skipped under test so the suite isn't throttled by shared-IP requests.
if (process.env.NODE_ENV !== 'test') {
  const limiter = rateLimit({
    windowMs: 60 * 1000,
    max: 10,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many requests. Please try again in a minute.' },
  });
  app.use('/api', limiter);
}

app.use(express.static('public'));

app.get('/', (req, res) => {
  res.sendFile('index.html', { root: 'public' });
});

app.use('/api/audit', auditRouter);

app.get('/health', (req, res) => {
  res.json({ status: 'ok' });
});

// 404 handler
app.use((req, res) => {
  res.status(404).json({ error: 'Not found' });
});

// Central error handler — guarantees the process never crashes on a bad request.
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  (req.log || logger).error({ err }, 'unhandled error');
  res.status(err.status || 500).json({ error: err.message || 'Internal server error' });
});

if (require.main === module) {
  app.listen(PORT, () => {
    logger.info(`Page Pulse listening on port ${PORT}`);
  });
}

module.exports = app;
