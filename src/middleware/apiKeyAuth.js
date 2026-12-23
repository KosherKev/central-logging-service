const bcrypt = require('bcryptjs');
const config = require('../config');
const logger = require('../utils/logger');
const apiKeyService = require('../services/apiKeyService');
const log403 = require('../utils/log403');
const authCache = require('../services/apiKeyCache');

/**
 * Resolve a raw key to { subjectId, environment } or null, as cheaply as is
 * safe. Order: positive cache -> negative cache -> fingerprint pre-filter ->
 * bcrypt on the (usually 0 or 1) remaining candidates. A match is ALWAYS
 * confirmed by bcrypt.compare via matchApiKey before it is ever cached, so
 * nothing is accepted that the old path would not have accepted. Concurrent
 * identical keys share one verification.
 */
async function resolveKey(rawKey, matchApiKey, parseApiKeyEnvironment) {
  const environment = parseApiKeyEnvironment(rawKey);
  if (!environment) return null; // malformed: no DB, no bcrypt

  const d = authCache.digest(rawKey);
  const hit = authCache.getPositive(d);
  if (hit) return { subjectId: hit.subjectId, environment: hit.environment };
  if (authCache.isNegative(d)) return null;

  return authCache.coalesce(d, async () => {
    const candidates = await authCache.getCandidates(() => apiKeyService.findAuthCandidates());
    const fpField = environment === 'test' ? 'testFingerprint' : 'liveFingerprint';
    // Keep candidates whose fingerprint equals ours, plus legacy rows that have
    // no fingerprint yet (they still need the full compare). A row with a
    // DIFFERENT fingerprint was written together with its hash from another
    // raw key, so it cannot match this one.
    const eligible = candidates.filter((c) => !c[fpField] || c[fpField] === d);
    const match = await matchApiKey(rawKey, eligible, bcrypt.compare);
    if (!match) {
      authCache.setNegative(d);
      return null;
    }
    authCache.setPositive(d, match);
    const row = eligible.find((c) => c.subjectId === match.subjectId);
    if (row && !row[fpField]) {
      apiKeyService.backfillFingerprint(match.subjectId, environment, d);
    }
    return match;
  });
}

/**
 * Scopes the legacy flat API_KEYS list is allowed to satisfy — exactly the
 * routes the old flat `authenticate` middleware guarded (logs read/write,
 * metrics read via GET /api/v1/metrics). Deliberately excludes
 * `metrics:write`: that route never accepted flat keys (it was always
 * per-app metricsAuth), so a leaked legacy log key still can't post metrics
 * as an arbitrary app under this fallback.
 */
const LEGACY_FALLBACK_SCOPES = ['logs:read', 'logs:write', 'metrics:read'];

/**
 * Unified API key auth (Phase 25) — one codepath for logs *and* metrics,
 * differing only in which scope a route requires. Replaces the old split
 * between src/middleware/auth.js (flat API_KEYS env list) and
 * src/middleware/metricsAuth.js (per-app bcrypt-hashed keys).
 *
 * @param {string} requiredScope - one of ApiKeyCandidate.API_KEY_SCOPES
 */
function apiKeyAuth(requiredScope) {
  let authModulePromise;
  function loadAuthModule() {
    authModulePromise ??= import('@bevingh/auth');
    return authModulePromise;
  }

  return async function apiKeyAuthMiddleware(req, res, next) {
    try {
      const rawKey = req.headers['x-api-key'];

      if (!rawKey) {
        return res.status(401).json({
          success: false,
          error: 'Missing API key. Include X-API-Key header.'
        });
      }

      const { matchApiKey, parseApiKeyEnvironment } = await loadAuthModule();
      const match = await resolveKey(rawKey, matchApiKey, parseApiKeyEnvironment);

      if (match) {
        const candidates = await authCache.getCandidates(() => apiKeyService.findAuthCandidates());
        const candidate = candidates.find((c) => c.subjectId === match.subjectId);
        const scopes = candidate?.scopes || [];
        if (!candidate) {
          // Matched a cached entry whose row is gone/revoked in the fresh list.
          log403(req, 'invalid_key', { requiredScope });
          return res.status(403).json({ success: false, error: 'Invalid API key.' });
        }
        if (!scopes.includes(requiredScope)) {
          log403(req, 'scope_missing', {
            requiredScope,
            matchedSubjectId: match.subjectId,
            keyEnvironment: match.environment
          });
          return res.status(403).json({
            success: false,
            error: `API key is not authorized for scope "${requiredScope}".`
          });
        }

        if (authCache.shouldTouch(match.subjectId)) {
          apiKeyService.touchLastUsed(match.subjectId);
        }
        req.apiKeyAppId = match.subjectId;
        req.apiKeyEnvironment = match.environment;
        // Back-compat aliases for the metrics routes' existing app-scope check
        // (enforceAppScope in src/routes/metrics.js reads these names).
        req.telemetryAppId = match.subjectId;
        req.telemetryKeyEnvironment = match.environment;
        return next();
      }

      // Legacy fallback — the flat, comma-separated API_KEYS env list this
      // service used before Phase 25. Only satisfies the scopes that scheme
      // already granted (LEGACY_FALLBACK_SCOPES above), not every scope —
      // logged at warn level so real usage becomes visible ahead of a
      // future cleanup phase that removes this fallback once every
      // consumer holds a DB-backed key — see PHASE_25_SPEC.md Step 3.
      if (config.auth.apiKeys.includes(rawKey)) {
        if (!LEGACY_FALLBACK_SCOPES.includes(requiredScope)) {
          log403(req, 'legacy_key_scope', { requiredScope });
          return res.status(403).json({
            success: false,
            error: `Legacy API key is not authorized for scope "${requiredScope}". Provision a scoped key via /admin/keys.`
          });
        }
        logger.warn('apiKeyAuth: legacy flat API key used', {
          metadata: { requiredScope, keyPrefix: rawKey.slice(0, 8) }
        });
        req.apiKeyAppId = null;
        req.apiKeyEnvironment = null;
        req.telemetryAppId = null;
        req.telemetryKeyEnvironment = null;
        req.usedLegacyApiKey = true;
        return next();
      }

      log403(req, 'invalid_key', { requiredScope });
      return res.status(403).json({
        success: false,
        error: 'Invalid API key.'
      });
    } catch (error) {
      next(error);
    }
  };
}

module.exports = apiKeyAuth;
