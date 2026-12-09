require('dotenv').config();

const { validateEnv, formatIssues, EnvValidationError } = require('./env');

// Fail fast: every process that loads the config (API server, scripts, jobs) validates
// its environment here, before a single route, Prisma client or JWT call exists.
let validated;
try {
  validated = validateEnv(process.env);
} catch (err) {
  if (err instanceof EnvValidationError) {
    // console, not the logger: the logger is itself configured from this module.
    console.error(formatIssues(err.issues));
    process.exit(1);
  }
  throw err;
}

for (const warning of validated.warnings) {
  console.warn(`[config] warning: ${warning}`);
}

const env = validated.env;

module.exports = {
  env: env.nodeEnv,
  port: env.port,
  frontendUrl: env.frontendUrl,
  corsOrigins: env.corsOrigins,
  db: { url: env.databaseUrl },
  redis: { url: process.env.REDIS_URL, password: process.env.REDIS_PASSWORD },
  jwt: {
    // No fallbacks. Both are guaranteed present and, in production, >= 32 chars.
    secret: env.jwtSecret,
    refreshSecret: env.jwtRefreshSecret,
    expiresIn: env.jwtExpiresIn, // access token
    refreshExpiresIn: env.jwtRefreshExpiresIn, // rolling: every refresh re-issues a full 7-day token
  },
  google: {
    clientId: process.env.GOOGLE_CLIENT_ID,
    clientSecret: process.env.GOOGLE_CLIENT_SECRET,
    callbackUrl: env.googleCallbackUrl,
  },
  openai: { apiKey: process.env.OPENAI_API_KEY, model: 'gpt-4.1-mini' },
  serpapi: { key: process.env.SERPAPI_KEY },
  sendgrid: {
    apiKey: process.env.SENDGRID_API_KEY,
    fromEmail: process.env.SENDGRID_FROM_EMAIL || 'noreply@leadforge.ai',
    fromName: process.env.SENDGRID_FROM_NAME || 'LeadForge AI',
  },
  gmail: { clientId: process.env.GMAIL_CLIENT_ID, clientSecret: process.env.GMAIL_CLIENT_SECRET },
  rateLimit: {
    windowMs: env.rateLimitWindowMs,
    // Unchanged on purpose: unset stays NaN, which is how the current deployment's
    // limiter behaves. Validation only rejects a value that is set but not a number.
    max: parseInt(process.env.RATE_LIMIT_MAX),
  },
  signalhire: {
    apiKey: process.env.SIGNALHIRE_API_KEY,
    // Public URL SignalHire POSTs results to (it pushes, you cannot poll).
    // In dev, expose the backend via a tunnel (e.g. ngrok) and set this to
    // https://<tunnel>/api/webhooks/signalhire
    callbackUrl: process.env.SIGNALHIRE_CALLBACK_URL,
  },
  apollo: {
    apiKey: process.env.APOLLO_API_KEY,
  },
  // Microsoft Teams bot. Disabled unless TEAMS_BOT_ENABLED=true, so a deployment
  // without Azure credentials boots exactly as before.
  teams: {
    enabled: env.teamsEnabled,
    appId: process.env.MICROSOFT_APP_ID,
    appPassword: process.env.MICROSOFT_APP_PASSWORD,
    tenantId: process.env.MICROSOFT_APP_TENANT_ID,
    appType: process.env.MICROSOFT_APP_TYPE || 'SingleTenant',
    // Domains that are the same company. Entra may report one person by their
    // mailbox address on one domain and their sign-in name on another, so a
    // LeadForge account on either has to count as the same human.
    emailDomains: (process.env.TEAMS_EMAIL_DOMAINS || 'lstconsultancy.com,lstconsultancy.net')
      .split(',').map((d) => d.trim().toLowerCase()).filter(Boolean),
  },
};
