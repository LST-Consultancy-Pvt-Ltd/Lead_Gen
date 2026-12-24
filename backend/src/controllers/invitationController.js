/**
 * invitationController.js
 * Handles invitation lifecycle: send, accept, list, revoke
 */

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const prisma = require('../utils/prisma');
const config = require('../config');
const emailService = require('../services/emailService');
const invitationService = require('../services/invitation.service');
const { success, error } = require('../utils/response');
const logger = require('../utils/logger');
const { getOwnedUserIds } = require('./teamController');

const { createSession } = require('../services/sessionService');

/**
 * POST /api/invitations
 * Send an invitation email to a new user.
 * org_admin  → can invite manager or sales_user
 * manager    → can only invite sales_user (auto-linked to their team)
 * sales_user → 403
 */
async function sendInvitation(req, res) {
  try {
    const { email, role, name, managerId } = req.body;

    const result = await invitationService.sendInvitation(req.user, { email, role, name, managerId });
    if (!result.success) return error(res, result.message, result.status || 400);

    const { invitation, inviteLink } = result;
    return success(res, {
      id: invitation.id,
      email: invitation.email,
      role: invitation.role,
      expiresAt: invitation.expiresAt,
      inviteLink: config.env !== 'production' ? inviteLink : undefined,
    }, 'Invitation sent successfully', 201);
  } catch (err) {
    logger.error('sendInvitation error', { error: err.message, stack: err.stack });
    const msg = process.env.NODE_ENV !== 'production' ? `Failed to send invitation: ${err.message}` : 'Failed to send invitation';
    return error(res, msg, 500);
  }
}

/**
 * POST /api/invitations/accept  (public — no auth required)
 * Accept an invitation and create / activate the user account.
 */
async function acceptInvitation(req, res) {
  try {
    const { token, name, password } = req.body;

    if (!token) return error(res, 'Invitation token is required', 400);
    if (!password) return error(res, 'Password is required', 400);
    if (!name) return error(res, 'Name is required', 400);

    // Find valid invitation
    const invitation = await prisma.invitation.findFirst({
      where: {
        token,
        status: 'pending',
        expiresAt: { gt: new Date() },
      },
    });

    if (!invitation) {
      return error(res, 'Invitation is invalid or expired', 400);
    }

    const { email, role, organizationId, managerId, invitedById } = invitation;

    // An invitation only ever creates an account; it never updates one that
    // already exists.
    //
    // The link is the sole credential here, and it travels by email. It proves
    // that someone received that mail, not that they own the account sitting
    // behind the address, so honouring it against an existing user would let
    // the accept form set that person's password, role and manager — a
    // takeover of an account the holder may never have had access to.
    //
    // Nothing legitimate reaches this branch. sendInvitation already refuses
    // an address that belongs to the organisation, deactivated members
    // included, and a member who was switched off is brought back from the
    // Team page (POST /api/team/:id/activate) rather than by being re-invited.
    // What lands here is an account that came into being between the
    // invitation being sent and accepted — most plausibly through
    // POST /api/team, which creates users without going through invitations
    // at all.
    const existing = await prisma.user.findUnique({ where: { email } });

    if (existing) {
      if (existing.organizationId !== organizationId) {
        return error(res, 'This email is already registered with another organization', 409);
      }
      return error(
        res,
        'An account with this email already exists in this organization. ' +
          'Sign in instead, use "Forgot password" if you cannot, or ask an ' +
          'administrator to reactivate the account from the Team page.',
        409,
      );
    }

    // Hashing is deliberately below the checks above: it is the expensive part
    // of this handler, and a request that is going to be refused should not
    // pay for it.
    const passwordHash = await bcrypt.hash(password, 12);

    const user = await prisma.user.create({
      data: { name, email, passwordHash, role, organizationId, managerId, invitedById, isActive: true },
    });

    // Mark invitation as accepted
    await prisma.invitation.update({
      where: { id: invitation.id },
      data: { status: 'accepted' },
    });

    const { accessToken, refreshToken } = await createSession(user.id, req);
    await prisma.user.update({
      where: { id: user.id },
      data: { lastLoginAt: new Date() },
    });

    const organization = await prisma.organization.findUnique({ where: { id: organizationId } });

    // Send welcome email — fire and forget
    emailService.sendWelcomeEmail({
      userName: user.name,
      userEmail: user.email,
      organizationName: organization ? organization.name : organizationId,
      role: user.role,
    }).catch(emailErr => logger.warn('Welcome email failed (non-fatal)', { error: emailErr.message }));

    logger.info('Invitation accepted', { userId: user.id, email });

    return success(res, {
      accessToken,
      refreshToken,
      user: { id: user.id, name: user.name, email: user.email, role: user.role, organization },
    }, 'Account created successfully', 201);
  } catch (err) {
    logger.error('acceptInvitation error', { error: err.message });
    return error(res, 'Failed to accept invitation', 500);
  }
}

/**
 * GET /api/invitations
 * org_admin → all invitations for the org
 * manager   → only invitations they sent
 */
async function getInvitations(req, res) {
  try {
    const caller = req.user;
    if (caller.role === 'sales_user') return error(res, 'Insufficient permissions', 403);
    const where = { organizationId: caller.organizationId, status: 'pending' };

    if (caller.role === 'manager') {
      where.invitedById = caller.id;
    } else {
      // Admins only see invitations sent by themselves or their own team
      where.invitedById = { in: [...(await getOwnedUserIds(caller))] };
    }

    const invitations = await prisma.invitation.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      include: {
        invitedBy: { select: { id: true, name: true, email: true } },
      },
    });

    return success(res, invitations);
  } catch (err) {
    logger.error('getInvitations error', { error: err.message });
    return error(res, 'Failed to fetch invitations', 500);
  }
}

/**
 * DELETE /api/invitations/:id
 * org_admin → can revoke any invitation
 * manager   → can only revoke their own invitations
 */
async function revokeInvitation(req, res) {
  try {
    const caller = req.user;
    const invitation = await prisma.invitation.findFirst({
      where: { id: req.params.id, organizationId: caller.organizationId },
    });

    if (!invitation) return error(res, 'Invitation not found', 404);

    // Managers can only revoke their own invitations
    if (caller.role === 'manager' && invitation.invitedById !== caller.id) {
      return error(res, 'You can only revoke your own invitations', 403);
    }
    if (caller.role === 'sales_user') {
      return error(res, 'Insufficient permissions', 403);
    }
    if (caller.role !== 'manager' && !(await getOwnedUserIds(caller)).has(invitation.invitedById)) {
      return error(res, 'Invitation not found', 404);
    }

    await prisma.invitation.update({
      where: { id: invitation.id },
      data: { status: 'expired' },
    });

    return success(res, null, 'Invitation revoked');
  } catch (err) {
    logger.error('revokeInvitation error', { error: err.message });
    return error(res, 'Failed to revoke invitation', 500);
  }
}

module.exports = { sendInvitation, acceptInvitation, getInvitations, revokeInvitation };
