const crypto = require('crypto');

/**
 * In-memory auth cache for apiKeyAuth. Everything here is per-process and
 * bounded; it never holds a raw key, only a SHA-256 digest of it.
 *
 * TTL (default 30 s, AUTH_CACHE_TTL_MS) is the worst-case delay before a
 * revoke / rotate / scope change made on ANOTHER instance (or by the CLI) is
 * seen. On the instance that handles the admin call, invalidate() clears
 * everything immediately. 30 s is short enough to be a non-event for a
 * revoke on a log-ingest service and long enough that 790 req/h of bad keys
 * and all accepted traffic become one DB read + at most one bcrypt per
 * window (Cloud Run max 2 instances).
 */
const TTL_MS = Math.max(0, parseInt(process.env.AUTH_CACHE_TTL_MS || '30000', 10));
const NEGATIVE_TTL_MS = Math.max(0, parseInt(process.env.AUTH_NEG_CACHE_TTL_MS || '60000', 10));
const MAX_ENTRIES = 1000;

let candidates = null; // { rows, expiresAt }
let candidatesInflight = null;
const positive = new Map(); // digest -> { subjectId, environment, expiresAt }
const negative = new Map(); // digest -> expiresAt
const inflight = new Map(); // digest -> Promise (coalesces concurrent bcrypt work)
const lastTouch = new Map(); // subjectId -> ms

function digest(rawKey) {
  return crypto.createHash('sha256').update(rawKey).digest('hex');
}

function setBounded(map, key, value) {
  if (map.size >= MAX_ENTRIES && !map.has(key)) {
    map.delete(map.keys().next().value); // oldest insertion
  }
  map.set(key, value);
}

function getPositive(d, now = Date.now()) {
  const e = positive.get(d);
  if (!e) return null;
  if (e.expiresAt <= now) { positive.delete(d); return null; }
  return e;
}
function setPositive(d, value) {
  if (TTL_MS > 0) setBounded(positive, d, { ...value, expiresAt: Date.now() + TTL_MS });
}
function isNegative(d, now = Date.now()) {
  const exp = negative.get(d);
  if (exp === undefined) return false;
  if (exp <= now) { negative.delete(d); return false; }
  return true;
}
function setNegative(d) {
  if (NEGATIVE_TTL_MS > 0) setBounded(negative, d, Date.now() + NEGATIVE_TTL_MS);
}

/** Candidate list, refreshed at most once per TTL; concurrent callers share one read. */
async function getCandidates(loader) {
  const now = Date.now();
  if (candidates && candidates.expiresAt > now) return candidates.rows;
  if (!candidatesInflight) {
    candidatesInflight = Promise.resolve(loader())
      .then((rows) => {
        if (TTL_MS > 0) candidates = { rows, expiresAt: Date.now() + TTL_MS };
        return rows;
      })
      .finally(() => { candidatesInflight = null; });
  }
  return candidatesInflight;
}

/** Run fn once per digest at a time; concurrent identical keys share the result. */
function coalesce(d, fn) {
  if (inflight.has(d)) return inflight.get(d);
  const p = Promise.resolve().then(fn).finally(() => inflight.delete(d));
  inflight.set(d, p);
  return p;
}

/** True at most once per interval per subject — throttles lastUsedAt writes. */
function shouldTouch(subjectId, intervalMs = 5 * 60 * 1000) {
  const now = Date.now();
  const last = lastTouch.get(subjectId);
  if (last !== undefined && now - last < intervalMs) return false;
  setBounded(lastTouch, subjectId, now);
  return true;
}

/** Drop everything: call after any key create / revoke / rotate. */
function invalidate() {
  candidates = null;
  candidatesInflight = null;
  positive.clear();
  negative.clear();
}

module.exports = {
  digest, getPositive, setPositive, isNegative, setNegative,
  getCandidates, coalesce, shouldTouch, invalidate, TTL_MS
};
