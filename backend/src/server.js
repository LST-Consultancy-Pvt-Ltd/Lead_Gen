require('dotenv').config();
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const rateLimit = require('express-rate-limit');

const config = require('./config');
const logger = require('./utils/logger');
const { redactUrl } = require('./utils/redact');
const prisma = require('./utils/prisma');
const { errorHandler, notFound } = require('./middleware/errorHandler');
const { startScheduler } = require('./jobs/scanScheduler');

// Routes
const authRoutes = require('./routes/auth');
const leadRoutes = require('./routes/leads.routes'); // Updated to use new production-ready routes
const discoveryRoutes = require('./routes/discovery');
const campaignRoutes = require('./routes/campaigns');
const analyticsRoutes = require('./routes/analytics');
const teamRoutes = require('./routes/team');
const activitiesRoutes = require('./routes/activities');
const opportunityRoutes = require('./routes/opportunities');
const importRoutes = require('./routes/import');
const invitationRoutes = require('./routes/invitations');
const accountRoutes = require('./routes/accounts');
const contactRoutes = require('./routes/contacts');
const dropdownRoutes = require('./routes/dropdowns');
const notificationRoutes = require('./routes/notifications');
const searchRoutes = require('./routes/search');
const settingsRoutes = require('./routes/settings');
const emailTemplateRoutes = require('./routes/emailTemplates');
const webhookRoutes = require('./routes/webhooks.routes');
// NOTE: teams.routes is NOT required here. It builds a Bot Framework
// credential factory at import time, which throws when the Azure app
// credentials are absent -- killing the whole API before config.teams.enabled
// is ever consulted. It is required lazily below, inside that flag.

const app = express();

// ── Security ──────────────────────────────────────────────────────────────
app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
app.use(cors({
  origin: config.corsOrigins,
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
}));

// Trust the first proxy (required when deployed behind Render / load balancers)
app.set('trust proxy', 1);

// ── Rate Limiting ─────────────────────────────────────────────────────────
const limiter = rateLimit({
  windowMs: config.rateLimit.windowMs,
  max: config.rateLimit.max,
  message: { success: false, message: 'Too many requests' },
});
app.use('/api/', limiter);

// ── Parsing ───────────────────────────────────────────────────────────────
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));
// The request line is logged with its query string, and the SSE endpoint takes
// the access token there because EventSource cannot send a header. Redacting
// morgan's own `url` and `referrer` tokens keeps the path and the harmless
// parameters readable while the credential never reaches the log. The logger
// scrubs again on the way out; this is the layer that keeps the line useful.
morgan.token('url', (req) => redactUrl(req.originalUrl || req.url));
morgan.token('referrer', (req) => redactUrl(req.headers.referer || req.headers.referrer || '-'));

app.use(morgan(config.env === 'production' ? 'combined' : 'dev', {
  stream: { write: msg => logger.info(msg.trim()) },
}));

// ── Health ────────────────────────────────────────────────────────────────
app.get('/health', async (req, res) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    res.json({ status: 'ok', timestamp: new Date().toISOString(), env: config.env });
  } catch (err) {
    res.status(503).json({ status: 'degraded', error: err.message });
  }
});

// ── API Routes ────────────────────────────────────────────────────────────
app.use('/api/auth', authRoutes);
app.use('/api/leads', leadRoutes);
app.use('/api/discovery', discoveryRoutes);
app.use('/api/campaigns', campaignRoutes);
app.use('/api/analytics', analyticsRoutes);
app.use('/api/team', teamRoutes);
app.use('/api/users', teamRoutes); // Alias for /api/team for frontend compatibility
app.use('/api/activities', activitiesRoutes);
app.use('/api/opportunities', opportunityRoutes);
app.use('/api/import', importRoutes);
app.use('/api/invitations', invitationRoutes);
app.use('/api/accounts', accountRoutes);
app.use('/api/contacts', contactRoutes);
app.use('/api/dropdowns', dropdownRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/search', searchRoutes);
app.use('/api/settings', settingsRoutes);
app.use('/api/email-templates', emailTemplateRoutes);
app.use('/api/webhooks', webhookRoutes); // PUBLIC — provider callbacks (SignalHire), no auth
// PUBLIC — Bot Framework verifies its own request signatures; our JWT does not
// apply. Only mounted when Azure credentials are configured.
if (config.teams.enabled) {
  // eslint-disable-next-line global-require
  app.use('/api/teams', require('./routes/teams.routes'));
  logger.info('Teams bot endpoint mounted at /api/teams/messages', {
    // Which store holds conversation context. "memory" means it is lost on
    // restart and not shared between replicas — expected locally, a problem
    // anywhere REDIS_URL should have been set.
    conversationHistory: require('./services/teams/history.store').describe(),
    // The opt-in layers, so a deployment states plainly what it has turned on.
    router: require('./services/teams/router').describe(),
    cache: require('./services/teams/cache').describe(),
    retrieval: require('./services/teams/rag').describe(),
  });
}

// ── Error Handling ────────────────────────────────────────────────────────
app.use(notFound);
app.use(errorHandler);

// ── Start ─────────────────────────────────────────────────────────────────
async function start() {
  try {
    await prisma.$connect();
    logger.info('Database connected');

    // A scan lives in-memory in the process that started it — if that process
    // crashed / was killed mid-scan, the DB row stays "running" and the frontend
    // keeps showing a stuck progress overlay. On boot, nothing can still be
    // running (this process just started), so mark any stragglers failed.
    try {
      const { count } = await prisma.scanJob.updateMany({
        where: { status: { in: ['running', 'pending'] } },
        data: { status: 'failed', error: 'Interrupted (backend restart)', completedAt: new Date() },
      });
      if (count > 0) logger.info('Cleared stuck scan jobs on startup', { count });
    } catch (err) {
      logger.warn('Startup scan-job cleanup failed (non-fatal)', { err: err.message });
    }

    if (config.env === 'production') {
      startScheduler();
    }

    const server = app.listen(config.port, '0.0.0.0', () => {
      logger.info(`LeadForge AI backend running on port ${config.port} (${config.env})`);
    });

    server.on('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        logger.error(`Port ${config.port} is already in use. Kill the existing process and restart.`);
      } else {
        logger.error('Server error', { err: err.message });
      }
      process.exit(1);
    });
  } catch (err) {
    logger.error('Startup failed', { err: err.message });
    process.exit(1);
  }
}

process.on('SIGTERM', async () => {
  logger.info('SIGTERM received, shutting down...');
  await prisma.$disconnect();
  process.exit(0);
});

start();

module.exports = app;
