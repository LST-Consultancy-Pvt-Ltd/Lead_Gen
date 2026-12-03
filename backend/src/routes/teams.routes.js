/**
 * teams.routes.js
 * Bot Framework messaging endpoint.
 *
 * NOTE: no `authenticate` middleware here on purpose. Bot Framework signs every
 * request and CloudAdapter verifies that signature against Microsoft's public
 * keys — our own JWT does not apply to this route. Who the Teams user maps to
 * in LeadForge is resolved separately, from the verified activity.
 */

const router = require('express').Router();
const { CloudAdapter, ConfigurationBotFrameworkAuthentication } = require('botbuilder');
const config = require('../config');
const logger = require('../utils/logger');
const bot = require('../services/teams/bot');

const botAuth = new ConfigurationBotFrameworkAuthentication({
  MicrosoftAppId: config.teams.appId,
  MicrosoftAppPassword: config.teams.appPassword,
  MicrosoftAppTenantId: config.teams.tenantId,
  MicrosoftAppType: config.teams.appType,
});

const adapter = new CloudAdapter(botAuth);

adapter.onTurnError = async (context, err) => {
  logger.error('Teams bot turn error', { err: err.message, stack: err.stack });
  try {
    await context.sendActivity('काहीतरी चुकलं. पुन्हा प्रयत्न करा.');
  } catch (sendErr) {
    logger.error('Teams bot could not report the error back', { err: sendErr.message });
  }
};

// onTurnError above only covers failures *inside* a turn. A request that never
// becomes a turn — an unsigned caller, or a body that is not an activity at all —
// rejects out of adapter.process instead, and an uncaught rejection there takes
// the whole API process down with it. This endpoint is public by design, so that
// is one stray scanner away from an outage.
router.post('/messages', async (req, res) => {
  try {
    await adapter.process(req, res, (ctx) => bot.run(ctx));
  } catch (err) {
    logger.warn('Teams request rejected before it became a turn', { err: err.message });
    if (!res.headersSent) res.status(400).json({ error: 'Invalid bot request' });
  }
});

module.exports = router;
