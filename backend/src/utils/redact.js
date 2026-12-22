/**
 * redact.js
 * Keeps credentials out of the log files.
 *
 * The leak this exists for: a browser's EventSource cannot send an
 * Authorization header, so /api/analytics/dashboard/stream takes the access
 * token as a query parameter. morgan's "combined" format logs the whole URL,
 * query string and all, so every SSE connect wrote a working 2-day bearer
 * token into logs/combined.log in cleartext — 78 distinct tokens across 10
 * accounts before this was noticed.
 *
 * Two layers, because one is never enough:
 *   - the morgan `url` token is rewritten, so the request line stays readable
 *     ("…/stream?token=[redacted]") instead of being thrown away;
 *   - every value winston writes passes through redactText, which catches a
 *     token arriving by some other route — a Referer header, an error message
 *     quoting a URL, a future bit of code logging req.url by hand.
 *
 * Nothing here changes what the server does. Requests are authenticated
 * exactly as before; only the text written to disk is different.
 */

/** Query parameters whose value is never safe to write down. */
const SENSITIVE_PARAMS = new Set([
  'token', 'access_token', 'refresh_token', 'id_token', 'auth', 'authorization',
  'api_key', 'apikey', 'key', 'secret', 'client_secret', 'password', 'pwd', 'pass',
  'code', 'session', 'sessionid', 'otp',
]);

const PLACEHOLDER = '[redacted]';

/** A JWT: three base64url segments, the first one starting "eyJ". */
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g;

/** "token=…" anywhere in a string, whatever quoting is around it. */
const PARAM_RE = new RegExp(
  `\\b(${[...SENSITIVE_PARAMS].join('|')})=([^&\\s"'\\\\]+)`,
  'gi',
);

/** "Authorization: Bearer …" and bare "Bearer …". */
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi;

/**
 * redactUrl(url) → the same URL with sensitive query values replaced.
 * The path, and every parameter that is not sensitive, are left alone so the
 * logs stay useful for debugging.
 */
function redactUrl(url) {
  if (typeof url !== 'string' || !url) return url;
  if (!url.includes('=')) return url;                 // no query string, nothing to do

  try {
    // A Referer arrives absolute; a request line arrives as a path. The base is
    // only so a path parses, and is dropped again below.
    const absolute = /^[a-z][a-z0-9+.-]*:\/\//i.test(url);
    const parsed = new URL(url, 'http://localhost');
    let touched = false;
    for (const name of [...parsed.searchParams.keys()]) {
      if (SENSITIVE_PARAMS.has(name.toLowerCase())) {
        parsed.searchParams.set(name, PLACEHOLDER);
        touched = true;
      }
    }
    if (!touched) return url;
    // searchParams re-encodes the brackets, which only makes the log noisier.
    const search = parsed.search.replace(/%5B/gi, '[').replace(/%5D/gi, ']');
    return (absolute ? parsed.origin : '') + parsed.pathname + search + parsed.hash;
  } catch {
    return String(url).replace(PARAM_RE, `$1=${PLACEHOLDER}`);
  }
}

/** redactText(s) → the same string with any credential in it masked. */
function redactText(text) {
  if (typeof text !== 'string' || !text) return text;
  return text
    .replace(PARAM_RE, `$1=${PLACEHOLDER}`)
    .replace(BEARER_RE, `Bearer ${PLACEHOLDER}`)
    .replace(JWT_RE, '[redacted-jwt]');
}

/**
 * redactDeep(value) → the same shape with every string redacted.
 *
 * Copy-on-write, and that is the whole point: the objects handed to
 * logger.info are live application data — a lead's notes, a tool's arguments —
 * and the code goes on using them after the log call. Editing them in place to
 * tidy up a log line would change what the application does, which is a far
 * worse bug than the one this file exists to fix. So a branch containing
 * something sensitive is rebuilt, and a branch without one is returned
 * untouched, by reference.
 *
 * Depth-limited rather than cycle-tracked: log metadata is small and flat, and
 * a logger that throws while trying to log is worse than one that misses a
 * deeply buried field. Dates and Errors are left exactly as they are.
 */
function redactDeep(value, depth = 0) {
  if (depth > 4) return value;
  if (typeof value === 'string') return redactText(value);

  if (Array.isArray(value)) {
    let changed = false;
    const copy = value.map((v) => {
      const next = redactDeep(v, depth + 1);
      if (next !== v) changed = true;
      return next;
    });
    return changed ? copy : value;
  }

  if (value && typeof value === 'object' && !(value instanceof Date) && !(value instanceof Error)) {
    let changed = false;
    const copy = {};
    for (const k of Object.keys(value)) {
      const next = redactDeep(value[k], depth + 1);
      if (next !== value[k]) changed = true;
      copy[k] = next;
    }
    return changed ? copy : value;
  }

  return value;
}

module.exports = { redactUrl, redactText, redactDeep, SENSITIVE_PARAMS, PLACEHOLDER };
