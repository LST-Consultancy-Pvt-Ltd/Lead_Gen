/**
 * bot.js
 * Microsoft Teams bot for LeadForge.
 *
 * Each turn does exactly two things: work out which LeadForge user is asking
 * (identity.service), then hand the text to the command registry (commands.js)
 * with that user. The bot holds no rules of its own — what a person may see or
 * do is decided by middleware/rbac and enforced inside the services, the same
 * way it is for the web app.
 */

const { ActivityHandler } = require('botbuilder');
const logger = require('../../utils/logger');
const { resolveUser } = require('./identity.service');
const { can } = require('../../middleware/rbac');
const { dispatch, help } = require('./commands');
const { handleSubmit } = require('./createLead');

async function reply(context) {
  const text = (context.activity.text || '').trim();

  const { user, denied } = await resolveUser(context);
  if (denied) {
    logger.info('Teams turn denied', {
      reason: denied,
      aadObjectId: context.activity.from?.aadObjectId,
    });
    return denied;
  }

  logger.info('Teams command', { userId: user.id, role: user.role, text });

  try {
    // A card press arrives as an activity with `value` and usually no text
    const value = context.activity.value;
    if (value && typeof value === 'object' && value.action) {
      if (!can.createLead(user)) {
        return { text: 'Creating leads is not available for your role.' };
      }
      return await handleSubmit(user, value);
    }

    return await dispatch(user, text, { conversationId: context.activity.conversation?.id });
  } catch (err) {
    logger.error('Teams command failed', { userId: user.id, text, err: err.message, stack: err.stack });
    return 'Something went wrong on my side. Please try again.';
  }
}

/** A handler answers with plain text or with a card; send either. */
const asActivity = (out) => (typeof out === 'string' ? { text: out } : out);

class LeadForgeBot extends ActivityHandler {
  constructor() {
    super();

    this.onMessage(async (context, next) => {
      await context.sendActivity(asActivity(await reply(context)));
      await next();
    });

    this.onMembersAdded(async (context, next) => {
      const botId = context.activity.recipient.id;
      for (const member of context.activity.membersAdded || []) {
        if (member.id !== botId) {
          const { user, denied } = await resolveUser(context);
          await context.sendActivity(asActivity(denied || help(user)));
        }
      }
      await next();
    });
  }
}

module.exports = new LeadForgeBot();
