/**
 * Ingestion-time redaction for POST /api/v1/logs: whatever a client sends,
 * credentials must not reach Log.insertMany. Real router + real HTTP; only the
 * Log model (an in-memory store), API-key auth and the rate limiter are stubbed.
 */
const http = require('http');
const express = require('express');

const store = [];
const mockInsertMany = jest.fn(async (docs) => {
  store.push(...docs);
  return docs;
});

jest.mock('../src/models/Log', () => {
  const find = jest.fn((query) => {
    const chain = {
      _q: query,
      sort: () => chain,
      limit: () => chain,
      skip: () => chain,
      lean: async () =>
        store.filter((d) => !query['metadata.userId'] || (d.metadata && d.metadata.userId === query['metadata.userId']))
    };
    return chain;
  });
  return {
    insertMany: (...a) => mockInsertMany(...a),
    find,
    countDocuments: jest.fn(async (q) =>
      store.filter((d) => !q['metadata.userId'] || (d.metadata && d.metadata.userId === q['metadata.userId'])).length
    )
  };
});
jest.mock('../src/middleware/apiKeyAuth', () => () => (req, res, next) => next());
jest.mock('../src/middleware/rateLimit', () => (req, res, next) => next());
jest.mock('../src/config', () => ({
  auth: { apiKeys: [] },
  retention: { hotStorageDays: 7 },
  rateLimit: { windowMs: 60000, maxRequests: 100 }
}));

const logsRouter = require('../src/routes/logs');
const { REDACTED } = require('../src/utils/redact');

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJpZCI6IjEyMyIsInR5cGUiOiJ0ZW5hbnQifQ.c2lnbmF0dXJlLXZhbHVl';
const SECRETS = ['hunter22-pw', 'sk_live_supersecret', 'refresh-abc-123', 'sessionid=abc999', JWT, 'otp-998877', 'reset-tok-555'];

let server;
let base;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/logs', logsRouter);
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(() => new Promise((r) => server.close(r)));
beforeEach(() => {
  store.length = 0;
  mockInsertMany.mockClear();
  delete process.env.LOG_REDACT_DROP_BODIES;
  delete process.env.LOG_REDACT_EXTRA_KEYS;
});

const post = (logs) =>
  fetch(`${base}/api/v1/logs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': 'k' },
    body: JSON.stringify({ logs })
  });

/** What a raw @bevingh/telemetry 0.2.0 / old log-shipper client sent. */
const staleEntry = (over = {}) => ({
  timestamp: '2026-09-20T10:00:00.000Z',
  level: 'info',
  service: 'academicx',
  traceId: 't-stale',
  method: 'POST',
  path: '/auth/reset?token=reset-tok-555&page=2',
  statusCode: 200,
  duration: 12,
  request: {
    headers: {
      authorization: `Bearer ${JWT}`,
      cookie: 'sessionid=abc999; theme=dark',
      'x-api-key': 'sk_live_supersecret',
      'user-agent': 'jest',
      'content-type': 'application/json'
    },
    body: { email: 'jane@example.test', password: 'hunter22-pw', nested: { otp: 'otp-998877' } },
    query: { token: 'reset-tok-555', page: '2' }
  },
  response: {
    headers: { 'set-cookie': ['sessionid=abc999; HttpOnly'] },
    body: JSON.stringify({ accessToken: JWT, refreshToken: 'refresh-abc-123', user: { id: 'u1', name: 'Jane' } })
  },
  error: { message: `jwt rejected: ${JWT}`, stack: `Error: x\n  at y (${JWT})` },
  metadata: { userId: 'u1', url: '/x?api_key=sk_live_supersecret&ok=1' },
  ...over
});

describe('POST /api/v1/logs — redaction before storage', () => {
  test('stale-client (0.2.0-style) payload is stored redacted', async () => {
    const res = await post([staleEntry()]);
    expect(res.status).toBe(201);
    expect(mockInsertMany).toHaveBeenCalledTimes(1);

    const stored = store[0];
    const dump = JSON.stringify(stored);
    for (const secret of SECRETS) expect(dump).not.toContain(secret);

    expect(stored.request.headers.authorization).toBe(REDACTED);
    expect(stored.request.headers.cookie).toBe(REDACTED);
    expect(stored.request.headers['x-api-key']).toBe(REDACTED);
    expect(stored.request.headers['user-agent']).toBe('jest');
    expect(stored.response.headers['set-cookie']).toBe(REDACTED);
    expect(stored.request.body.password).toBe(REDACTED);
    expect(stored.request.body.nested.otp).toBe(REDACTED);
    expect(stored.request.body.email).toBe('jane@example.test'); // not a credential key
    expect(stored.request.query).toEqual({ token: REDACTED, page: '2' });
    expect(stored.path).toBe(`/auth/reset?token=${REDACTED}&page=2`);
    expect(stored.metadata.url).toBe(`/x?api_key=${REDACTED}&ok=1`);
    // JSON-string response body is parsed, credential keys redacted, rest kept
    expect(stored.response.body).toEqual({ accessToken: REDACTED, refreshToken: REDACTED, user: { id: 'u1', name: 'Jane' } });
    expect(stored.error.message).toBe(`jwt rejected: ${REDACTED}`);
    expect(stored.metadata.userId).toBe('u1');
  });

  test('clean payload is stored unchanged and response shape is unchanged', async () => {
    const clean = {
      timestamp: '2026-09-20T10:00:00.000Z',
      level: 'error',
      service: 'pharma',
      traceId: 't-clean',
      method: 'GET',
      path: '/items?page=2&sort=name',
      statusCode: 500,
      duration: 40,
      request: { headers: { 'user-agent': 'x', accept: '*/*' }, body: { name: 'Aspirin', qty: 3 }, query: { page: '2' }, ip: '1.2.3.4', userAgent: 'x' },
      response: { headers: { 'content-type': 'application/json' }, body: { error: 'boom' } },
      error: { message: 'boom', stack: 'Error: boom\n  at f (a.js:1:1)', code: 'E_BOOM' },
      metadata: { userId: 'u9', route: '/items' }
    };
    const res = await post([clean]);
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ success: true, message: 'Successfully stored 1 logs', count: 1 });
    expect(JSON.parse(JSON.stringify(store[0]))).toEqual(clean);
  });

  test('properly client-redacted bodies are kept (not discarded) and stay idempotent', async () => {
    const entry = staleEntry({
      request: { headers: { authorization: REDACTED }, body: { password: REDACTED, plan: 'pro' } },
      response: undefined, error: undefined, path: '/x', metadata: {}
    });
    await post([entry]);
    expect(store[0].request.body).toEqual({ password: REDACTED, plan: 'pro' });
    expect(store[0].request.headers.authorization).toBe(REDACTED);
  });

  test('batch with mixed clean and stale entries: each handled independently', async () => {
    const clean = { timestamp: '2026-09-20T10:00:00.000Z', level: 'info', service: 'pharma', traceId: 't1', metadata: { userId: 'u2' } };
    const res = await post([clean, staleEntry(), { ...clean, traceId: 't3' }]);
    expect(res.status).toBe(201);
    expect((await res.json()).count).toBe(3);
    expect(store.map((d) => d.traceId)).toEqual(['t1', 't-stale', 't3']);
    expect(JSON.stringify(store)).not.toContain('hunter22-pw');
    expect(store[0]).toEqual({ ...clean, timestamp: new Date(clean.timestamp) });
  });

  test('LOG_REDACT_DROP_BODIES=true drops bodies; LOG_REDACT_EXTRA_KEYS adds keys', async () => {
    process.env.LOG_REDACT_DROP_BODIES = 'true';
    process.env.LOG_REDACT_EXTRA_KEYS = 'nationalid';
    await post([staleEntry({ metadata: { nationalId: '123-45' } })]);
    expect(store[0].request.body).toBeUndefined();
    expect(store[0].response.body).toBeUndefined();
    expect(store[0].metadata.nationalId).toBe(REDACTED);
  });

  test('validation contract unchanged: empty batch and bad entries still 400', async () => {
    expect((await post([])).status).toBe(400);
    expect((await post([{ level: 'info' }])).status).toBe(400);
    expect(mockInsertMany).not.toHaveBeenCalled();
  });
});

describe('GET /api/v1/logs?userId= still works on redacted data', () => {
  test('filters by metadata.userId', async () => {
    await post([
      staleEntry({ traceId: 'a', metadata: { userId: 'u1' } }),
      staleEntry({ traceId: 'b', metadata: { userId: 'u2' } })
    ]);
    const res = await fetch(`${base}/api/v1/logs?userId=u2&from=2026-01-01`, { headers: { 'x-api-key': 'k' } });
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.data.map((d) => d.traceId)).toEqual(['b']);
    expect(JSON.stringify(body)).not.toContain('hunter22-pw');
    const bad = await fetch(`${base}/api/v1/logs?userId[$ne]=x`, { headers: { 'x-api-key': 'k' } });
    expect(bad.status).toBe(400);
  });
});
