/**
 * Centralised environment-variable validation.
 *
 * Runs once, at require time of `src/config`, BEFORE anything else boots. A process
 * whose configuration is unusable (or insecure in production) dies here with a clear
 * message instead of failing later at a login, a token refresh or a DB query.
 *
 * Two severities:
 *   - error   → startup is aborted (security-critical, or guaranteed to break at runtime)
 *   - warning → logged once, startup continues (advisory / environment smells)
 *
 * No secret value is ever put into a message — only the variable name, the rule it
 * broke, and for secrets their length.
 *
 * Deliberately dependency-free (no zod/joi): the backend has no schema library, and a
 * boot-critical check should not add a runtime dependency that must be installed on the
 * VPS before the API can start. The shape below mirrors a zod schema closely enough that
 * it can be swapped later without touching callers.
 */
'use strict';

// Values that must never be accepted as a production secret, whatever their length.
// (The two `dev-*` entries are the fallbacks this change removed.)
const FORBIDDEN_SECRETS = new Set([
  'dev-jwt-secret-change-me',
  'dev-refresh-secret-change-me',
  'change-me-jwt-secret',
  'change-me-refresh-secret',
  'change-me-nextauth-secret',
  'changeme',
  'change-me',
  'secret',
  'jwt-secret',
  'your-secret-key',
  'supersecret',
  'test',
  'password',
]);

// Substrings that mark a placeholder someone forgot to replace.
const PLACEHOLDER_MARKERS = ['change-me', 'changeme', 'change_me', 'your-secret', 'replace-me', 'example'];

const MIN_PRODUCTION_SECRET_LENGTH = 32;

// jsonwebtoken accepts a number of seconds, or a zeit/ms string such as "2d", "10h", "120".
const DURATION_RE = /^\d+(\.\d+)?\s*(ms|s|m|h|d|w|y)?$/i;

const VALID_NODE_ENVS = ['development', 'production', 'test'];

class EnvValidationError extends Error {
  constructor(issues) {
    super(`Invalid environment configuration (${issues.length} problem${issues.length === 1 ? '' : 's'})`);
    this.name = 'EnvValidationError';
    this.issues = issues;
  }
}

// ── small, value-safe checks ─────────────────────────────────────────────────

const present = (v) => typeof v === 'string' && v.trim() !== '';

function isHttpUrl(value) {
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

function isPostgresUrl(value) {
  try {
    const u = new URL(value);
    return u.protocol === 'postgres:' || u.protocol === 'postgresql:';
  } catch {
    return false;
  }
}

function looksPlaceholder(secret) {
  const lower = secret.toLowerCase();
  if (FORBIDDEN_SECRETS.has(lower)) return true;
  return PLACEHOLDER_MARKERS.some((m) => lower.includes(m));
}

function intOrNull(value) {
  if (!present(value)) return null;
  if (!/^-?\d+$/.test(value.trim())) return NaN;
  return Number.parseInt(value.trim(), 10);
}

/**
 * Validates one JWT secret. `errors` / `warnings` are appended in place.
 * Messages carry the variable name and its length — never the value.
 */
function checkSecret(name, value, isProduction, errors, warnings) {
  if (!present(value)) {
    errors.push(
      `${name} is required but is not set. Generate one with: ` +
      `node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"`
    );
    return;
  }

  const secret = value.trim();

  if (looksPlaceholder(secret)) {
    errors.push(
      `${name} is a known placeholder/default value and must never be used. ` +
      `Generate a real one with: node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"`
    );
    return;
  }

  if (isProduction) {
    if (secret.length < MIN_PRODUCTION_SECRET_LENGTH) {
      errors.push(
        `${name} is too weak for production: it is ${secret.length} characters, ` +
        `minimum is ${MIN_PRODUCTION_SECRET_LENGTH}. ` +
        `Generate one with: node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"`
      );
      return;
    }
    if (new Set(secret).size < 8) {
      warnings.push(`${name} has very low character variety (${new Set(secret).size} distinct characters) — prefer a randomly generated secret.`);
    }
  } else if (secret.length < MIN_PRODUCTION_SECRET_LENGTH) {
    warnings.push(
      `${name} is ${secret.length} characters; production requires at least ` +
      `${MIN_PRODUCTION_SECRET_LENGTH}. Fine for local development, but this value cannot be deployed.`
    );
  }
}

// ── the schema ───────────────────────────────────────────────────────────────

/**
 * Validates `raw` (normally `process.env`) and returns the normalised values plus any
 * warnings. Throws `EnvValidationError` — it never exits the process itself, so it is
 * safe to call from tests.
 *
 * @param {Record<string, string|undefined>} raw
 * @returns {{ env: object, warnings: string[] }}
 */
function validateEnv(raw = process.env) {
  const errors = [];
  const warnings = [];

  // ── NODE_ENV ──
  const nodeEnv = present(raw.NODE_ENV) ? raw.NODE_ENV.trim() : 'development';
  if (!VALID_NODE_ENVS.includes(nodeEnv)) {
    errors.push(`NODE_ENV must be one of ${VALID_NODE_ENVS.join(', ')} (received an unrecognised value).`);
  }
  const isProduction = nodeEnv === 'production';

  // ── JWT secrets (security-critical: no fallbacks, ever) ──
  checkSecret('JWT_SECRET', raw.JWT_SECRET, isProduction, errors, warnings);
  checkSecret('JWT_REFRESH_SECRET', raw.JWT_REFRESH_SECRET, isProduction, errors, warnings);

  if (present(raw.JWT_SECRET) && raw.JWT_SECRET.trim() === (raw.JWT_REFRESH_SECRET || '').trim()) {
    const msg = 'JWT_SECRET and JWT_REFRESH_SECRET must be different values — otherwise a refresh token is accepted as an access token.';
    if (isProduction) errors.push(msg);
    else warnings.push(msg);
  }

  // ── JWT lifetimes ──
  const expiresIn = present(raw.JWT_EXPIRES_IN) ? raw.JWT_EXPIRES_IN.trim() : '2d';
  const refreshExpiresIn = present(raw.JWT_REFRESH_EXPIRES_IN) ? raw.JWT_REFRESH_EXPIRES_IN.trim() : '7d';
  if (!DURATION_RE.test(expiresIn)) {
    errors.push('JWT_EXPIRES_IN must be a duration such as "2d", "10h", "30m" or a number of seconds.');
  }
  if (!DURATION_RE.test(refreshExpiresIn)) {
    errors.push('JWT_REFRESH_EXPIRES_IN must be a duration such as "7d", "24h" or a number of seconds.');
  }

  // ── Database ──
  if (!present(raw.DATABASE_URL)) {
    errors.push('DATABASE_URL is required (postgresql://user:password@host:port/database).');
  } else if (!isPostgresUrl(raw.DATABASE_URL.trim())) {
    errors.push('DATABASE_URL must be a postgresql:// or postgres:// connection string.');
  }

  // ── Port ──
  const port = intOrNull(raw.PORT);
  if (port !== null && (Number.isNaN(port) || port < 1 || port > 65535)) {
    errors.push('PORT must be an integer between 1 and 65535.');
  }

  // ── URLs / CORS ──
  const frontendUrl = present(raw.FRONTEND_URL) ? raw.FRONTEND_URL.trim() : 'http://localhost:3000';
  if (!isHttpUrl(frontendUrl)) {
    errors.push('FRONTEND_URL must be an http:// or https:// URL.');
  }

  const corsOrigins = (present(raw.CORS_ORIGINS) ? raw.CORS_ORIGINS : 'http://localhost:3000')
    .split(',').map((o) => o.trim()).filter(Boolean);
  const badOrigins = corsOrigins.filter((o) => !isHttpUrl(o));
  if (badOrigins.length > 0) {
    errors.push(`CORS_ORIGINS must be a comma-separated list of http:// or https:// origins (${badOrigins.length} entry/entries are not valid URLs).`);
  }

  const googleCallbackUrl = present(raw.GOOGLE_CALLBACK_URL)
    ? raw.GOOGLE_CALLBACK_URL.trim()
    : 'http://localhost:4000/api/auth/google/callback';
  if (!isHttpUrl(googleCallbackUrl)) {
    errors.push('GOOGLE_CALLBACK_URL must be an http:// or https:// URL.');
  }

  if (present(raw.SIGNALHIRE_CALLBACK_URL) && !isHttpUrl(raw.SIGNALHIRE_CALLBACK_URL.trim())) {
    errors.push('SIGNALHIRE_CALLBACK_URL must be an http:// or https:// URL.');
  }

  // ── Rate limiting ──
  const rateWindow = intOrNull(raw.RATE_LIMIT_WINDOW_MS);
  if (rateWindow !== null && (Number.isNaN(rateWindow) || rateWindow <= 0)) {
    errors.push('RATE_LIMIT_WINDOW_MS must be a positive integer (milliseconds).');
  }
  const rateMax = intOrNull(raw.RATE_LIMIT_MAX);
  if (rateMax !== null && (Number.isNaN(rateMax) || rateMax <= 0)) {
    errors.push('RATE_LIMIT_MAX must be a positive integer.');
  }

  // ── Production-only advisories ──
  if (isProduction) {
    if (/^https?:\/\/(localhost|127\.0\.0\.1)/i.test(frontendUrl)) {
      warnings.push('FRONTEND_URL points at localhost while NODE_ENV=production.');
    }
    if (corsOrigins.some((o) => /^https?:\/\/(localhost|127\.0\.0\.1)/i.test(o))) {
      warnings.push('CORS_ORIGINS contains a localhost origin while NODE_ENV=production.');
    }
    if (rateMax === null) {
      warnings.push('RATE_LIMIT_MAX is not set; falling back to 500 requests per window. Set it explicitly to suit your traffic.');
    }
    if (!present(raw.GOOGLE_CLIENT_ID) || !present(raw.GOOGLE_CLIENT_SECRET)) {
      warnings.push('GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET are not both set; Google sign-in will fail.');
    }
  }

  // ── Microsoft Teams bot (opt-in; advisory only, never blocks the API) ──
  const teamsEnabled = present(raw.TEAMS_BOT_ENABLED) && raw.TEAMS_BOT_ENABLED.trim() === 'true';
  if (present(raw.TEAMS_BOT_ENABLED) && !['true', 'false'].includes(raw.TEAMS_BOT_ENABLED.trim())) {
    warnings.push('TEAMS_BOT_ENABLED should be exactly "true" or "false"; anything else is treated as false.');
  }
  if (teamsEnabled) {
    const missing = ['MICROSOFT_APP_ID', 'MICROSOFT_APP_PASSWORD', 'MICROSOFT_APP_TENANT_ID'].filter((k) => !present(raw[k]));
    if (missing.length > 0) {
      warnings.push(`TEAMS_BOT_ENABLED=true but ${missing.join(', ')} is/are not set; the Teams endpoint will reject every request.`);
    }
  }

  if (errors.length > 0) throw new EnvValidationError(errors);

  return {
    warnings,
    env: {
      nodeEnv,
      isProduction,
      port: port === null ? 4000 : port,
      frontendUrl,
      corsOrigins,
      googleCallbackUrl,
      databaseUrl: raw.DATABASE_URL.trim(),
      jwtSecret: raw.JWT_SECRET.trim(),
      jwtRefreshSecret: raw.JWT_REFRESH_SECRET.trim(),
      jwtExpiresIn: expiresIn,
      jwtRefreshExpiresIn: refreshExpiresIn,
      rateLimitWindowMs: rateWindow === null ? 900000 : rateWindow,
      teamsEnabled,
    },
  };
}

/** Human-readable, secret-free report for a failed validation. */
function formatIssues(issues) {
  return [
    '',
    '════════════════════════════════════════════════════════════════════',
    ' LeadForge backend: invalid environment configuration — refusing to start',
    '════════════════════════════════════════════════════════════════════',
    ...issues.map((m, i) => `  ${i + 1}. ${m}`),
    '',
    '  Fix these in your .env (see .env.example) and start again.',
    '════════════════════════════════════════════════════════════════════',
    '',
  ].join('\n');
}

module.exports = {
  validateEnv,
  formatIssues,
  EnvValidationError,
  MIN_PRODUCTION_SECRET_LENGTH,
  FORBIDDEN_SECRETS,
};
