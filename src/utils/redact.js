/**
 * Ingestion-time redaction for log entries (defence in depth).
 *
 * The collector must never persist credentials, whatever a client sends — a
 * stale @bevingh/telemetry 0.2.0 client, a hand-rolled shipper, or a leaked
 * key. Rules mirror @bevingh/telemetry >= 0.2.2 `redactLogEntry` so a client
 * that already redacted properly passes through unchanged (idempotent:
 * "[REDACTED]" stays "[REDACTED]").
 *
 * Why a local copy instead of importing the package: @bevingh/telemetry is
 * ESM-only and a devDependency here, while the Dockerfile installs production
 * dependencies only (`npm ci --only=production`). Keep the pattern constants
 * below in step with telemetry's src/redact.ts.
 *
 * Bodies are REDACTED, not dropped: credential-named keys inside them are
 * replaced, JWT-shaped strings are scrubbed, the rest is kept. Set
 * LOG_REDACT_DROP_BODIES=true to drop request/response bodies entirely.
 */

const REDACTED = '[REDACTED]';

const SENSITIVE_HEADER_NAMES = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie'
]);
const SENSITIVE_HEADER_PATTERN = /token|secret|signature|api[-_]?key|password|session|credential/i;
const SENSITIVE_KEY_PATTERN =
  /passw(or)?d|passwd|passcode|^pwd$|token|secret|^otp$|otp[-_]?code|^pin$|authori[sz]ation|api[-_]?key|cvv|cvc|card[-_]?number|signature|session|cookie|credential|private[-_]?key/i;
const JWT_PATTERN = /eyJ[\w-]{5,}\.[\w-]{5,}\.[\w-]{5,}/g;
// Collector-side extra: "Bearer xxx" / "Basic xxx" credentials embedded in free text.
const AUTH_SCHEME_PATTERN = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+\/=-]{8,}/g;
const MAX_DEPTH = 8;

function parseExtraList(raw) {
  return (raw || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

function buildOptions(env = process.env) {
  return {
    extraKeys: parseExtraList(env.LOG_REDACT_EXTRA_KEYS),
    extraHeaders: parseExtraList(env.LOG_REDACT_EXTRA_HEADERS),
    dropBodies: String(env.LOG_REDACT_DROP_BODIES || '').toLowerCase() === 'true'
  };
}

const isSensitiveHeader = (name, o) =>
  SENSITIVE_HEADER_NAMES.has(name.toLowerCase()) ||
  SENSITIVE_HEADER_PATTERN.test(name) ||
  o.extraHeaders.includes(name.toLowerCase());

const isSensitiveKey = (key, o) =>
  SENSITIVE_KEY_PATTERN.test(key) || o.extraKeys.includes(key.toLowerCase());

function redactString(value) {
  return value.replace(JWT_PATTERN, REDACTED).replace(AUTH_SCHEME_PATTERN, `$1 ${REDACTED}`);
}

function redactHeaders(headers, o) {
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return headers;
  const out = {};
  for (const [name, value] of Object.entries(headers)) {
    if (isSensitiveHeader(name, o)) out[name] = REDACTED;
    else if (typeof value === 'string') out[name] = redactString(value);
    else if (Array.isArray(value)) out[name] = value.map((v) => (typeof v === 'string' ? redactString(v) : v));
    else out[name] = value;
  }
  return out;
}

function redactValue(value, o) {
  const seen = new WeakSet();
  const walk = (v, depth) => {
    if (v === null || v === undefined) return v;
    if (typeof v === 'string') {
      const t = v.trimStart();
      if (t.startsWith('{') || t.startsWith('[')) {
        try {
          return walk(JSON.parse(v), depth);
        } catch {
          /* not JSON — scrub as a string */
        }
      }
      return redactString(v);
    }
    if (typeof v !== 'object') return v;
    if (v instanceof Date) return v;
    if (seen.has(v)) return '[Circular]';
    if (depth >= MAX_DEPTH) return '[Truncated]';
    seen.add(v);
    if (Array.isArray(v)) return v.map((item) => walk(item, depth + 1));
    const out = {};
    for (const [k, item] of Object.entries(v)) {
      out[k] = isSensitiveKey(k, o) ? REDACTED : walk(item, depth + 1);
    }
    return out;
  };
  return walk(value, 0);
}

function redactUrl(url, o) {
  if (typeof url !== 'string') return url;
  const q = url.indexOf('?');
  if (q === -1) return redactString(url);
  const hashAt = url.indexOf('#', q);
  const base = url.slice(0, q);
  const query = url.slice(q + 1, hashAt === -1 ? undefined : hashAt);
  const hash = hashAt === -1 ? '' : url.slice(hashAt);
  const parts = query.split('&').map((pair) => {
    const eq = pair.indexOf('=');
    if (eq === -1) return pair;
    let key = pair.slice(0, eq);
    try {
      key = decodeURIComponent(key.replace(/\+/g, ' '));
    } catch {
      /* keep raw key */
    }
    return isSensitiveKey(key, o) ? `${pair.slice(0, eq)}=${REDACTED}` : pair;
  });
  return redactString(`${base}?${parts.join('&')}${hash}`);
}

/**
 * Redact every field of a validated log entry that can carry a credential.
 * Returns a new object; the input is not mutated.
 */
function redactLogEntry(entry, options = buildOptions()) {
  const o = { extraKeys: [], extraHeaders: [], dropBodies: false, ...options };
  const out = { ...entry };

  if (entry.path !== undefined) out.path = redactUrl(entry.path, o);

  if (entry.request) {
    out.request = { ...entry.request };
    if ('headers' in entry.request) out.request.headers = redactHeaders(entry.request.headers, o);
    if ('body' in entry.request) {
      if (o.dropBodies) delete out.request.body;
      else out.request.body = redactValue(entry.request.body, o);
    }
    if ('query' in entry.request) out.request.query = redactValue(entry.request.query, o);
  }

  if (entry.response) {
    out.response = { ...entry.response };
    if ('headers' in entry.response) out.response.headers = redactHeaders(entry.response.headers, o);
    if ('body' in entry.response) {
      if (o.dropBodies) delete out.response.body;
      else out.response.body = redactValue(entry.response.body, o);
    }
  }

  if (entry.metadata) {
    const meta = redactValue(entry.metadata, o);
    if (meta && typeof entry.metadata.url === 'string') meta.url = redactUrl(entry.metadata.url, o);
    out.metadata = meta;
  }

  if (entry.error) {
    out.error = { ...entry.error };
    if (typeof entry.error.message === 'string') out.error.message = redactString(entry.error.message);
    if (typeof entry.error.stack === 'string') out.error.stack = redactString(entry.error.stack);
  }

  return out;
}

module.exports = { redactLogEntry, redactString, redactUrl, redactHeaders, redactValue, buildOptions, REDACTED };
