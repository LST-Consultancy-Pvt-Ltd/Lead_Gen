/**
 * identity.service.js
 * Maps a Teams sender to the LeadForge user they are, and nothing more.
 *
 * This is the only place the bot is allowed to decide *who* is asking. What
 * that person may see is never decided here — every read and write goes
 * through leads.service with this user object, so buildLeadScope stays the
 * single source of truth for visibility.
 *
 * Nothing Teams sends about a person's rights is trusted: the role always
 * comes from the database row.
 */

const { TeamsInfo } = require('botbuilder');
const prisma = require('../../utils/prisma');
const logger = require('../../utils/logger');

/** Reasons a Teams sender cannot act, with the message the user should see. */
const DENY = {
  not_teams: 'This bot only works inside Microsoft Teams.',
  no_identity: 'Teams did not tell me who you are. Please reopen the chat and try again.',
  unknown: 'Your Microsoft account is not linked to a LeadForge user. Ask your LeadForge admin to add you, then try again.',
  inactive: 'Your LeadForge account is deactivated. Please contact your admin.',
};

/**
 * The email Teams holds for the sender. Only called when the AAD object id is
 * not linked yet — the first message from a given person.
 */
async function teamsEmail(context) {
  try {
    const member = await TeamsInfo.getMember(context, context.activity.from.id);
    return (member?.email || member?.userPrincipalName || '').trim().toLowerCase() || null;
  } catch (err) {
    logger.warn('Teams getMember failed', { err: err.message });
    return null;
  }
}

/**
 * resolveUser(context) → { user } | { denied: <message> }
 *
 * Matches on the AAD object id first (stable, survives email changes), and
 * falls back to the Teams email once, to link an existing LeadForge user.
 * A Teams user with no LeadForge account is never created here — that would
 * let anyone in the tenant into the CRM.
 */
async function resolveUser(context) {
  const activity = context.activity;

  if (activity.channelId !== 'msteams') return { denied: DENY.not_teams };

  const aadObjectId = activity.from?.aadObjectId;
  if (!aadObjectId) return { denied: DENY.no_identity };

  let user = await prisma.user.findFirst({
    where: { microsoftId: aadObjectId },
    include: { organization: true },
  });

  if (!user) {
    const email = await teamsEmail(context);
    if (!email) return { denied: DENY.unknown };

    user = await prisma.user.findFirst({
      where: { email: { equals: email, mode: 'insensitive' } },
      include: { organization: true },
    });
    if (!user) {
      logger.info('Teams sender has no LeadForge account', { email, aadObjectId });
      return { denied: DENY.unknown };
    }

    // Link for next time. A second Teams account claiming the same LeadForge
    // user would collide on the unique index — treated as "not linked".
    try {
      user = await prisma.user.update({
        where: { id: user.id },
        data: { microsoftId: aadObjectId },
        include: { organization: true },
      });
      logger.info('Linked Teams account to LeadForge user', { userId: user.id, role: user.role });
    } catch (err) {
      logger.warn('Could not link Teams account', { userId: user.id, err: err.message });
      return { denied: DENY.unknown };
    }
  }

  if (!user.isActive) return { denied: DENY.inactive };

  return { user };
}

module.exports = { resolveUser, DENY };
