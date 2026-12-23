/**
 * Cheap key rejection + accepted-path caching (task C-3): unknown keys cost
 * no bcrypt compare, valid keys are still accepted, revoke/rotate take
 * effect on invalidation or after the cache TTL, scope checks still 403.
 */
const bcrypt = require('bcryptjs');
const crypto = require('crypto');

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
  auth: { apiKeys: ['legacy-flat-key'] },
  retention: { hotStorageDays: 7 },
  rateLimit: { windowMs: 60000, maxRequests: 100 }
}));

const ApiKeyCandidate = require('../src/models/ApiKeyCandidate');
const apiKeyAuth = require('../src/middleware/apiKeyAuth');
const authCache = require('../src/services/apiKeyCache');
const apiKeyService = require('../src/services/apiKeyService');

const fp = (k) => crypto.createHash('sha256').update(k).digest('hex');
const KEY_A = 'sk_live_' + 'A'.repeat(43);
const KEY_B = 'sk_live_' + 'B'.repeat(43);
const UNKNOWN = 'sk_live_' + 'Z'.repeat(43);

let rows;
let compareSpy;

function mockRes() {
  const res = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
}
async function call(key, scope = 'logs:write') {
  const req = { headers: { 'x-api-key': key }, method: 'POST', originalUrl: '/x' };
  const res = mockRes();
  const next = jest.fn();
  await apiKeyAuth(scope)(req, res, next);
  return { req, res, next };
}

beforeAll(async () => {
  const [ha, hb] = [await bcrypt.hash(KEY_A, 4), await bcrypt.hash(KEY_B, 4)];
  global.__hashes = { ha, hb };
});

beforeEach(() => {
  jest.clearAllMocks();
  authCache.invalidate();
  rows = [
    { subjectId: 'a', scopes: ['logs:write'], liveHash: global.__hashes.ha, liveFingerprint: fp(KEY_A) },
    { subjectId: 'b', scopes: ['logs:read'], liveHash: global.__hashes.hb, liveFingerprint: fp(KEY_B) }
  ];
  ApiKeyCandidate.find.mockImplementation(() => ({
    select: () => ({ lean: async () => rows.map((r) => ({ ...r })) })
  }));
  compareSpy = jest.spyOn(bcrypt, 'compare');
});
afterEach(() => compareSpy.mockRestore());

describe('unknown keys are rejected without bcrypt', () => {
  test('well-formed unknown key: 403, zero bcrypt compares, then no DB read on repeat', async () => {
    const first = await call(UNKNOWN);
    expect(first.res.status).toHaveBeenCalledWith(403);
    expect(compareSpy).not.toHaveBeenCalled();

    const finds = ApiKeyCandidate.find.mock.calls.length;
    const again = await call(UNKNOWN);
    expect(again.res.status).toHaveBeenCalledWith(403);
    expect(ApiKeyCandidate.find.mock.calls.length).toBe(finds);
  });

  test('concurrent identical unknown keys share one verification', async () => {
    const out = await Promise.all(Array.from({ length: 20 }, () => call(UNKNOWN)));
    out.forEach((o) => expect(o.res.status).toHaveBeenCalledWith(403));
    expect(ApiKeyCandidate.find).toHaveBeenCalledTimes(1);
    expect(compareSpy).not.toHaveBeenCalled();
  });

  test('legacy rows without a fingerprint are still compared (never weakened)', async () => {
    rows = rows.map(({ liveFingerprint, ...r }) => r); // simulate pre-migration rows
    const miss = await call(UNKNOWN);
    expect(miss.res.status).toHaveBeenCalledWith(403);
    expect(compareSpy).toHaveBeenCalledTimes(2);

    const ok = await call(KEY_A);
    expect(ok.next).toHaveBeenCalledWith();
    expect(ApiKeyCandidate.updateOne).toHaveBeenCalledWith(
      { subjectId: 'a' },
      { $set: { liveFingerprint: fp(KEY_A) } }
    ); // lazy backfill
  });

  test('malformed key is rejected with no DB read and no bcrypt', async () => {
    const r = await call('not-a-key');
    expect(r.res.status).toHaveBeenCalledWith(403);
    expect(ApiKeyCandidate.find).not.toHaveBeenCalled();
    expect(compareSpy).not.toHaveBeenCalled();
  });
});

describe('valid keys', () => {
  test('still accepted; verified by exactly one bcrypt compare, then served from cache', async () => {
    const first = await call(KEY_A);
    expect(first.next).toHaveBeenCalledWith();
    expect(first.req.apiKeyAppId).toBe('a');
    expect(compareSpy).toHaveBeenCalledTimes(1);

    const second = await call(KEY_A);
    expect(second.next).toHaveBeenCalledWith();
    expect(second.req.apiKeyAppId).toBe('a');
    expect(compareSpy).toHaveBeenCalledTimes(1);
  });

  test('a fingerprint that matches but a hash that does not is rejected', async () => {
    rows[0].liveHash = global.__hashes.hb; // tampered row
    const r = await call(KEY_A);
    expect(r.res.status).toHaveBeenCalledWith(403);
    expect(r.next).not.toHaveBeenCalled();
  });

  test('lastUsedAt write is throttled to once per interval per app', async () => {
    await call(KEY_A);
    await call(KEY_A);
    await call(KEY_A);
    await new Promise((r) => setImmediate(r));
    const touches = ApiKeyCandidate.updateOne.mock.calls.filter(
      (c) => c[1].$set && c[1].$set.lastUsedAt
    );
    expect(touches.length).toBeLessThanOrEqual(1);
  });
});

describe('scope enforcement is unchanged', () => {
  test('wrong scope still 403, on a cold and a cached key', async () => {
    const cold = await call(KEY_B, 'logs:write');
    expect(cold.res.status).toHaveBeenCalledWith(403);
    expect(cold.res.json).toHaveBeenCalledWith(
      expect.objectContaining({ error: expect.stringMatching(/not authorized for scope/i) })
    );
    const warm = await call(KEY_B, 'logs:write');
    expect(warm.res.status).toHaveBeenCalledWith(403);
    expect(warm.next).not.toHaveBeenCalled();
    const right = await call(KEY_B, 'logs:read');
    expect(right.next).toHaveBeenCalledWith();
  });
});

describe('revocation', () => {
  test('revoked key is rejected immediately after invalidate() (admin revoke path)', async () => {
    expect((await call(KEY_A)).next).toHaveBeenCalledWith();

    rows = rows.filter((r) => r.subjectId !== 'a'); // DB now excludes it
    ApiKeyCandidate.findOne.mockResolvedValue({
      revokedAt: null,
      save: jest.fn().mockResolvedValue()
    });
    await apiKeyService.revokeKey('a'); // calls authCache.invalidate()

    const after = await call(KEY_A);
    expect(after.res.status).toHaveBeenCalledWith(403);
    expect(after.next).not.toHaveBeenCalled();
  });

  test('without invalidation (other instance / CLI) the key dies once the TTL passes', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
    try {
      expect((await call(KEY_A)).next).toHaveBeenCalledWith();
      rows = rows.filter((r) => r.subjectId !== 'a');

      jest.advanceTimersByTime(authCache.TTL_MS - 1000);
      expect((await call(KEY_A)).next).toHaveBeenCalledWith(); // still inside TTL

      jest.advanceTimersByTime(2000);
      const late = await call(KEY_A);
      expect(late.res.status).toHaveBeenCalledWith(403);
    } finally {
      jest.useRealTimers();
    }
  });

  test('rotate invalidates and stores the new fingerprint', async () => {
    expect((await call(KEY_A)).next).toHaveBeenCalledWith();
    const cand = { liveHash: 'x', save: jest.fn().mockResolvedValue() };
    ApiKeyCandidate.findOne.mockResolvedValue(cand);
    const { rawKey } = await apiKeyService.rotateKey('a', 'live');
    expect(cand.liveFingerprint).toBe(fp(rawKey));

    rows[0] = { ...rows[0], liveHash: cand.liveHash, liveFingerprint: cand.liveFingerprint };
    const old = await call(KEY_A);
    expect(old.res.status).toHaveBeenCalledWith(403);
  });
});
