'use strict';

jest.mock('axios');

const request = require('supertest');
const axios = require('axios');
const app = require('../server');
const { _cache } = require('../routes/audit');

const SAMPLE_HTML = `
  <html>
    <head>
      <title>Example Domain</title>
      <meta name="description" content="A sample page for testing." />
    </head>
    <body>
      <h1>Welcome</h1>
      <img src="/a.png" alt="has alt" />
      <img src="/b.png" />
      <p>Some sample body copy with a handful of words in it.</p>
    </body>
  </html>
`;

function mockSuccessfulFetch(overrides = {}) {
  axios.get.mockResolvedValue({
    status: 200,
    headers: {
      'strict-transport-security': 'max-age=63072000',
      'x-frame-options': 'DENY',
      'content-security-policy': "default-src 'self'",
    },
    data: SAMPLE_HTML,
    ...overrides,
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  _cache.flushAll();
});

describe('POST /api/audit — input validation', () => {
  it('returns 400 for malformed URL syntax', async () => {
    const res = await request(app).post('/api/audit').send({ url: 'not-a-valid-url' });
    expect(res.status).toBe(400);
    expect(res.body).toHaveProperty('error');
  });

  it('returns 400 when url is missing', async () => {
    const res = await request(app).post('/api/audit').send({});
    expect(res.status).toBe(400);
    expect(res.body).toHaveProperty('error');
  });

  it('returns 400 for localhost', async () => {
    const res = await request(app).post('/api/audit').send({ url: 'http://localhost:3000' });
    expect(res.status).toBe(400);
  });

  it('returns 400 for 127.0.0.1', async () => {
    const res = await request(app).post('/api/audit').send({ url: 'http://127.0.0.1' });
    expect(res.status).toBe(400);
  });

  it('returns 400 for 0.0.0.0', async () => {
    const res = await request(app).post('/api/audit').send({ url: 'http://0.0.0.0' });
    expect(res.status).toBe(400);
  });

  it('returns 400 for private 10.x range', async () => {
    const res = await request(app).post('/api/audit').send({ url: 'http://10.0.0.5' });
    expect(res.status).toBe(400);
  });

  it('returns 400 for private 172.16-31.x range', async () => {
    const res = await request(app).post('/api/audit').send({ url: 'http://172.20.0.1' });
    expect(res.status).toBe(400);
  });

  it('returns 400 for private 192.168.x range', async () => {
    const res = await request(app).post('/api/audit').send({ url: 'http://192.168.1.1' });
    expect(res.status).toBe(400);
  });

  it('returns 400 for non-http(s) protocols', async () => {
    const res = await request(app).post('/api/audit').send({ url: 'ftp://example.com' });
    expect(res.status).toBe(400);
  });
});

describe('POST /api/audit — successful audit', () => {
  it('returns the expected audit fields for a valid URL', async () => {
    mockSuccessfulFetch();

    const res = await request(app).post('/api/audit').send({ url: 'https://example.com' });

    expect(res.status).toBe(200);
    expect(axios.get).toHaveBeenCalledTimes(1);

    expect(res.body).toMatchObject({
      url: 'https://example.com/',
      cached: false,
      statusCode: 200,
      title: 'Example Domain',
      metaDescription: 'A sample page for testing.',
      h1Count: 1,
      imagesMissingAlt: 1,
      securityHeaders: {
        hsts: 'max-age=63072000',
        xFrameOptions: 'DENY',
        contentSecurityPolicy: "default-src 'self'",
      },
    });
    expect(typeof res.body.responseTimeMs).toBe('number');
    expect(typeof res.body.wordCount).toBe('number');
    expect(res.body.wordCount).toBeGreaterThan(0);
  });

  it('serves the second identical request from cache without re-fetching', async () => {
    mockSuccessfulFetch();

    const first = await request(app).post('/api/audit').send({ url: 'https://cached-example.com' });
    expect(first.body.cached).toBe(false);

    const second = await request(app).post('/api/audit').send({ url: 'https://cached-example.com' });
    expect(second.body.cached).toBe(true);

    expect(axios.get).toHaveBeenCalledTimes(1);
  });

  it('flags missing common security headers', async () => {
    mockSuccessfulFetch({ headers: {} });

    const res = await request(app).post('/api/audit').send({ url: 'https://no-headers.example.com' });

    expect(res.status).toBe(200);
    expect(res.body.securityHeaders).toEqual({
      hsts: null,
      xFrameOptions: null,
      contentSecurityPolicy: null,
    });
  });
});

describe('POST /api/audit — upstream failure handling', () => {
  it('returns 504 when the target request times out', async () => {
    const timeoutError = new Error('timeout of 5000ms exceeded');
    timeoutError.code = 'ECONNABORTED';
    axios.get.mockRejectedValue(timeoutError);

    const res = await request(app).post('/api/audit').send({ url: 'https://slow.example.com' });

    expect(res.status).toBe(504);
    expect(res.body).toHaveProperty('error');
  });

  it('returns 400 when the host cannot be resolved', async () => {
    const dnsError = new Error('getaddrinfo ENOTFOUND');
    dnsError.code = 'ENOTFOUND';
    axios.get.mockRejectedValue(dnsError);

    const res = await request(app).post('/api/audit').send({ url: 'https://does-not-exist.example.com' });

    expect(res.status).toBe(400);
    expect(res.body).toHaveProperty('error');
  });

  it('never crashes the server on unexpected fetch errors', async () => {
    axios.get.mockRejectedValue(new Error('socket hang up'));

    const res = await request(app).post('/api/audit').send({ url: 'https://flaky.example.com' });

    expect(res.status).toBe(500);
    expect(res.body).toHaveProperty('error');

    // Confirm the app is still responsive after the failure.
    const health = await request(app).get('/health');
    expect(health.status).toBe(200);
  });
});
