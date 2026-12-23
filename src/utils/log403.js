const logger = require('./logger');

/**
 * One structured warn line per 403, so the sender of rejected traffic can be
 * named from Cloud Logging (the response body/reason is not otherwise logged).
 *
 * Deliberately logs only: reason, route, key prefix (<= 4 chars, never the
 * whole key) or the matched subject id, the claimed body appId, source IP and
 * user agent. Never full keys, bodies or headers.
 *
 * Source IP: on Cloud Run the Google front end appends the real client to
 * X-Forwarded-For, so the LAST entry is the trustworthy one (earlier entries
 * are client-supplied). Falls back to req.ip.
 */
function sourceIp(req) {
  const xff = req.headers && req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) {
    const parts = xff.split(',');
    return parts[parts.length - 1].trim().slice(0, 64);
  }
  return req.ip || null;
}

function log403(req, reason, extra = {}) {
  const rawKey = req.headers && req.headers['x-api-key'];
  const body = req.body;
  const claimedAppId =
    body && typeof body.appId === 'string' ? body.appId.slice(0, 64) : undefined;
  const ua = req.headers && req.headers['user-agent'];

  const metadata = {
    event: 'auth_403',
    reason,
    method: req.method,
    route: req.originalUrl ? req.originalUrl.split('?')[0] : req.path,
    claimedAppId,
    sourceIp: sourceIp(req),
    userAgent: typeof ua === 'string' ? ua.slice(0, 128) : undefined,
    ...extra
  };
  if (!metadata.matchedSubjectId && typeof rawKey === 'string') {
    metadata.keyPrefix = rawKey.slice(0, 4);
  }
  logger.warn('auth 403 rejected', { metadata });
}

module.exports = log403;
