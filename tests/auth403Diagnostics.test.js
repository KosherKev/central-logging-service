/**
 * 403 diagnostics — every 403 from apiKeyAuth / enforceAppScope emits one
 * structured warn line (reason, route, key prefix or matched subject, claimed
 * appId, source IP, user agent) and never leaks full keys, bodies or headers.
 */

const bcrypt = require('bcryptjs');

jest.mock('../src/models/ApiKeyCandidate', () => {
  const mockFn = jest.fn();
  mockFn.API_KEY_SCOPES = ['logs:read', 'logs:write', 'metrics:read', 'metrics:write'];
  mockFn.find = jest.fn();
  mockFn.findOne = jest.fn();
  mockFn.findOneAndUpdate = jest.fn().mockResolvedValue({});
  mockFn.updateOne = jest.fn().mockResolvedValue({});
  return mockFn;
});

jest.mock('../src/config', () => ({
  auth: { apiKeys: ['legacy-flat-key-1234567890'] },
  retention: { hotStorageDays: 7 },
  rateLimit: { windowMs: 60000, maxRequests: 100 }
}));

jest.mock('../src/utils/logger', () => ({
  warn: jest.fn(),
  info: jest.fn(),
  error: jest.fn(),
  debug: jest.fn()
}));

const ApiKeyCandidate = require('../src/models/ApiKeyCandidate');
const logger = require('../src/utils/logger');
const apiKeyAuth = require('../src/middleware/apiKeyAuth');
const { enforceAppScope } = require('../src/routes/metrics');

function mockRes() {
  const res = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
}

function mockFindCandidates(rows) {
  ApiKeyCandidate.find.mockReturnValue({ select: () => ({ lean: async () => rows }) });
}

function makeReq(key, extra = {}) {
  return {
    method: 'POST',
    originalUrl: '/api/v1/logs?foo=bar',
    ip: '10.0.0.1',
    headers: {
      'x-api-key': key,
      'user-agent': 'node',
      'x-forwarded-for': '1.2.3.4, 34.96.60.186',
      authorization: 'Bearer should-never-appear'
    },
    body: { appId: 'claimed-app', logs: [{ message: 'secret-body-content' }] },
    ...extra
  };
}

function auth403Calls() {
  return logger.warn.mock.calls.filter(([msg]) => msg === 'auth 403 rejected');
}

describe('403 diagnostics', () => {
  const rawKey = 'sk_live_supersecretvalue_abcdef';
  let liveHash;

  beforeAll(async () => {
    liveHash = await bcrypt.hash(rawKey, 4);
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockFindCandidates([]);
  });

  test('invalid key: logs reason, route, 4-char key prefix, claimed appId, IP and UA', async () => {
    const req = makeReq('zzzz-not-a-real-key');
    const res = mockRes();
    await apiKeyAuth('logs:write')(req, res, jest.fn());

    expect(res.status).toHaveBeenCalledWith(403);
    const calls = auth403Calls();
    expect(calls).toHaveLength(1);
    const meta = calls[0][1].metadata;
    expect(meta).toMatchObject({
      event: 'auth_403',
      reason: 'invalid_key',
      method: 'POST',
      route: '/api/v1/logs',
      requiredScope: 'logs:write',
      keyPrefix: 'zzzz',
      claimedAppId: 'claimed-app',
      sourceIp: '34.96.60.186',
      userAgent: 'node'
    });
  });

  test('matched key lacking scope: logs subject id, no key prefix', async () => {
    mockFindCandidates([
      { subjectId: 'academicx', scopes: ['logs:read'], liveHash, testHash: null }
    ]);
    const res = mockRes();
    await apiKeyAuth('metrics:write')(makeReq(rawKey), res, jest.fn());

    expect(res.status).toHaveBeenCalledWith(403);
    const meta = auth403Calls()[0][1].metadata;
    expect(meta.reason).toBe('scope_missing');
    expect(meta.matchedSubjectId).toBe('academicx');
    expect(meta.keyPrefix).toBeUndefined();
  });

  test('legacy key on a non-legacy scope: logs legacy_key_scope', async () => {
    const res = mockRes();
    await apiKeyAuth('metrics:write')(makeReq('legacy-flat-key-1234567890'), res, jest.fn());

    expect(res.status).toHaveBeenCalledWith(403);
    const meta = auth403Calls()[0][1].metadata;
    expect(meta.reason).toBe('legacy_key_scope');
    expect(meta.keyPrefix).toBe('lega');
  });

  test('enforceAppScope mismatch: logs app_id_mismatch with matched subject and claimed appId', () => {
    const req = makeReq('x', {
      originalUrl: '/api/v1/metrics/health',
      telemetryAppId: 'academicx'
    });
    const res = mockRes();

    expect(enforceAppScope(req, res)).toBe(false);
    const meta = auth403Calls()[0][1].metadata;
    expect(meta).toMatchObject({
      reason: 'app_id_mismatch',
      route: '/api/v1/metrics/health',
      matchedSubjectId: 'academicx',
      claimedAppId: 'claimed-app'
    });
    expect(meta.keyPrefix).toBeUndefined();
  });

  test('never logs full keys, bodies or headers', async () => {
    await apiKeyAuth('logs:write')(makeReq(rawKey), mockRes(), jest.fn());
    const dump = JSON.stringify(auth403Calls());
    expect(dump).not.toContain(rawKey);
    expect(dump).not.toContain('secret-body-content');
    expect(dump).not.toContain('should-never-appear');
  });

  test('successful auth and missing key (401) emit no 403 line', async () => {
    await apiKeyAuth('logs:write')({ headers: {} }, mockRes(), jest.fn());
    await apiKeyAuth('logs:write')(makeReq('legacy-flat-key-1234567890'), mockRes(), jest.fn());
    expect(auth403Calls()).toHaveLength(0);
  });

  test('enforceAppScope match logs nothing', () => {
    const req = makeReq('x', { telemetryAppId: 'claimed-app' });
    expect(enforceAppScope(req, mockRes())).toBe(true);
    expect(auth403Calls()).toHaveLength(0);
  });
});
