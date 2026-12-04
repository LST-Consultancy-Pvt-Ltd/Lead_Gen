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
const config = require('../../config');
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
 * The addresses that could stand for this person in LeadForge: the one Entra
 * gave us, then the same local part on each sibling company domain.
 *
 * LST runs both lstconsultancy.com and lstconsultancy.net. Entra reports a
 * person by their mailbox address when they have one and by their sign-in name
 * when they do not, so the same human arrives as .com one day and .net the
 * next. Both have to find the same LeadForge row.
 *
 * The domain list is an allow-list on purpose. Matching a local part against
 * any domain at all would let aditi.kokate@anywhere-else.com walk into the CRM
 * as Aditi.
 */
function emailCandidates(email) {
  const at = email.lastIndexOf('@');
  if (at < 1) return [email];

  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  const siblings = config.teams.emailDomains;
  if (!siblings.includes(domain)) return [email];

  return [email, ...siblings.filter((d) => d !== domain).map((d) => `${local}@${d}`)];
}

/**
 * The LeadForge user for a Teams address. Tries the exact address first, so an
 * account that really is on that domain always wins over a sibling-domain
 * namesake.
 */
async function findByEmail(email) {
  for (const candidate of emailCandidates(email)) {
    const hit = await prisma.user.findFirst({
      where: { email: { equals: candidate, mode: 'insensitive' } },
      include: { organization: true },
    });
    if (hit) return hit;
  }
  return null;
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

    user = await findByEmail(email);
    if (!user) {
      logger.info('Teams sender has no LeadForge account', {
        email, aadObjectId, tried: emailCandidates(email),
      });
      return { denied: DENY.unknown };
    }
    if (user.email.toLowerCase() !== email) {
      logger.info('Matched Teams sender on a sibling company domain', {
        userId: user.id, teamsEmail: email, leadforgeEmail: user.email,
      });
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

module.exports = { resolveUser, emailCandidates, DENY };
