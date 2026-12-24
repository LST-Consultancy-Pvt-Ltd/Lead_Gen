/**
 * invitation.service.js
 * Sending an invitation, independent of how it was asked for.
 *
 * The web app and the Teams bot both land here, so the rules about who may
 * invite whom are written once. The controller keeps the HTTP shape; this holds
 * the decisions.
 */

const crypto = require('crypto');
const prisma = require('../utils/prisma');
const config = require('../config');
const emailService = require('./emailService');
const logger = require('../utils/logger');
const { can } = require('../middleware/rbac');
const { getOwnedUserIds } = require('../controllers/teamController');

// super_admin is absent deliberately: an invitation never grants the highest
// privilege in the system, because the link is only proof that someone read an
// email. can.inviteRole enforces the same rule per caller; this list is the
// outer bound. See INVITABLE_BY in middleware/rbac.js.
const INVITABLE_ROLES = ['manager', 'sales_user', 'org_admin'];
const INVITE_TTL_MS = 48 * 60 * 60 * 1000;

const fail = (message, status = 400) => ({ success: false, message, status });

/**
 * sendInvitation(caller, { email, role, name, managerId })
 *   → { success: true, invitation, inviteLink }
 *   | { success: false, message, status }
 *
 * `managerId` only means anything for a sales_user, and a manager inviting one
 * always gets themselves — they cannot park a new executive under someone else.
 */
async function sendInvitation(caller, { email, role, name, managerId } = {}) {
  const cleanEmail = String(email || '').trim().toLowerCase();
  if (!cleanEmail) return fail('An email address is required.');
  if (!INVITABLE_ROLES.includes(role)) return fail('Invalid role');

  if (!can.inviteUser(caller)) return fail('Sales users cannot send invitations', 403);
  if (!can.inviteRole(caller, role)) return fail('Managers can only invite sales users', 403);

  const existingUser = await prisma.user.findFirst({
    where: { email: cleanEmail, organizationId: caller.organizationId },
  });
  if (existingUser) return fail('A user with this email already exists in your organization');

  let resolvedManagerId = caller.role === 'manager' ? caller.id : (managerId || null);
  if (role !== 'sales_user') resolvedManagerId = null;
  if (resolvedManagerId && caller.role !== 'manager') {
    // The chosen manager must be an active manager inside the caller's own team
    const owned = await getOwnedUserIds(caller);
    const mgr = owned.has(resolvedManagerId) && await prisma.user.findFirst({
      where: { id: resolvedManagerId, organizationId: caller.organizationId, role: 'manager' },
    });
    if (!mgr) return fail('Selected manager is not in your team', 403);
  }

  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + INVITE_TTL_MS);

  // Drop any previous invitation for this address — pending, accepted or
  // expired — so the new one is the only live token.
  await prisma.invitation.deleteMany({
    where: { organizationId: caller.organizationId, email: cleanEmail },
  });

  const invitation = await prisma.invitation.create({
    data: {
      organizationId: caller.organizationId,
      email: cleanEmail,
      role,
      invitedById: caller.id,
      managerId: resolvedManagerId,
      token,
      status: 'pending',
      expiresAt,
    },
  });

  // Fire and forget, so an SMTP delay never holds up the answer
  const inviteLink = `${config.frontendUrl}/auth/accept-invite?token=${token}`;
  const org = await prisma.organization.findUnique({
    where: { id: caller.organizationId },
    select: { name: true },
  });
  emailService.sendInvitationEmail({
    inviterName: caller.name,
    inviterRole: caller.role,
    inviteeEmail: cleanEmail,
    inviteeName: name || undefined,
    inviteeRole: role,
    organizationName: org ? org.name : caller.organizationId,
    invitationLink: inviteLink,
    expiresAt: new Date(expiresAt).toLocaleString(),
  }).catch((err) => logger.warn('Invitation email failed (non-fatal)', { error: err.message }));

  logger.info('Invitation sent', { invitationId: invitation.id, email: cleanEmail, role, sentBy: caller.id });

  return { success: true, invitation, inviteLink };
}

module.exports = { sendInvitation, INVITABLE_ROLES };
