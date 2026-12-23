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

/** An optional numeric setting: used only when it is set and sensible. */
const posInt = (raw, fallback) => {
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};
const posFloat = (raw, fallback) => {
  const n = parseFloat(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

module.exports = {
  env: process.env.NODE_ENV || 'development',
  port: parseInt(process.env.PORT) || 4000,
  frontendUrl: process.env.FRONTEND_URL || 'http://localhost:3000',
  corsOrigins: (process.env.CORS_ORIGINS || 'http://localhost:3000').split(','),
  db: { url: process.env.DATABASE_URL },
  redis: { url: process.env.REDIS_URL, password: process.env.REDIS_PASSWORD },
  jwt: {
    secret: process.env.JWT_SECRET || 'dev-jwt-secret-change-me',
    refreshSecret: process.env.JWT_REFRESH_SECRET || 'dev-refresh-secret-change-me',
    expiresIn: process.env.JWT_EXPIRES_IN || '2d', // access token
    refreshExpiresIn: process.env.JWT_REFRESH_EXPIRES_IN || '7d', // rolling: every refresh re-issues a full 7-day token
  },
  google: {
    clientId: process.env.GOOGLE_CLIENT_ID,
    clientSecret: process.env.GOOGLE_CLIENT_SECRET,
    callbackUrl: process.env.GOOGLE_CALLBACK_URL || 'http://localhost:4000/api/auth/google/callback',
  },
  openai: {
    apiKey: process.env.OPENAI_API_KEY,
    // The model every call uses while the router is off — unchanged.
    model: 'gpt-4.1-mini',
    // The two tiers the router picks between when it is on.
    models: {
      fast: process.env.OPENAI_MODEL_FAST || 'gpt-4.1-mini',
      deep: process.env.OPENAI_MODEL_DEEP || 'gpt-4.1',
    },
    embedModel: process.env.OPENAI_EMBED_MODEL || 'text-embedding-3-small',
  },

  // ── Assistant layers that are opt-in ──────────────────────────────────────
  // Each defaults to off. Unset, the Teams bot behaves exactly as it did
  // before any of them existed: one model, no cache, no retrieval.

  // Model routing: cheap model for lookups, stronger one for analysis.
  router: { enabled: process.env.AI_ROUTER_ENABLED === 'true' },

  // Response and tool-result caching. Needs REDIS_URL. Keyed per user, never
  // shared, and never applied to a tool that writes.
  aiCache: {
    enabled: process.env.AI_CACHE_ENABLED === 'true',
    answerTtl: posInt(process.env.AI_CACHE_ANSWER_TTL_S, 300),
    toolTtl: posInt(process.env.AI_CACHE_TOOL_TTL_S, 60),
  },

  // Retrieval over lead notes and activity history. Needs REDIS_URL and an
  // OpenAI key. Read-only: indexing never writes to a lead.
  rag: {
    enabled: process.env.RAG_ENABLED === 'true',
    topK: posInt(process.env.RAG_TOP_K, 6),
    minScore: posFloat(process.env.RAG_MIN_SCORE, 0.25),
    indexTtl: posInt(process.env.RAG_INDEX_TTL_S, 24 * 60 * 60),
    maxDocs: posInt(process.env.RAG_MAX_DOCS, 2000),
  },

  // MCP server. Exposes the same tools, under the same role rules, to clients
  // other than the Teams bot. Started as its own process; never mounted here.
  mcp: { enabled: process.env.MCP_ENABLED === 'true' },
  serpapi: { key: process.env.SERPAPI_KEY },
  sendgrid: {
    apiKey: process.env.SENDGRID_API_KEY,
    fromEmail: process.env.SENDGRID_FROM_EMAIL || 'noreply@leadforge.ai',
    fromName: process.env.SENDGRID_FROM_NAME || 'LeadForge AI',
  },
  gmail: { clientId: process.env.GMAIL_CLIENT_ID, clientSecret: process.env.GMAIL_CLIENT_SECRET },
  // express-rate-limit accepts a NaN `max` without complaint and then never
  // limits anything, so an unset or blank RATE_LIMIT_MAX used to turn the
  // limiter off silently. posInt keeps it on with a sane ceiling instead.
  rateLimit: {
    windowMs: posInt(process.env.RATE_LIMIT_WINDOW_MS, 15 * 60 * 1000),
    max: posInt(process.env.RATE_LIMIT_MAX, 500),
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
    enabled: process.env.TEAMS_BOT_ENABLED === 'true',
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
