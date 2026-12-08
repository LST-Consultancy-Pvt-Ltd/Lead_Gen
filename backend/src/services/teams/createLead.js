/**
 * createLead.js
 * Handles the "New lead" card coming back from Teams.
 *
 * The checks here are the ones the web form makes before it posts — they exist
 * so the person is told what is missing in one go, rather than finding out one
 * field at a time. They are NOT the authority: leads.service validates again,
 * applies the quota, ownership and duplicate rules, and decides what actually
 * gets written.
 */

const leadsService = require('../leads.service');
const { createLeadCard, duplicateCard } = require('./cards');

/** Same required set as the web Create Lead modal. */
function missingFields(v) {
  const missing = [];
  if (!v.contactName?.trim()) missing.push('Contact Name');
  if (!v.leadType?.trim()) missing.push('Lead Type');
  if (!v.status?.trim()) missing.push('Lead Status');
  if (!v.contactEmail?.trim() && !v.contactPhone?.trim()) missing.push('Email or Phone');
  if (v.status?.toLowerCase() === 'disqualified' && (v.disqualificationReason || '').trim().length < 10) {
    missing.push('Disqualification Reason (at least 10 characters)');
  }
  return missing;
}

/**
 * The web form never shows Temperature either — it sends this value and moves
 * on (CreateLeadModal defaultValues). Matching it keeps leads created from
 * Teams indistinguishable from leads created in the app.
 */
const DEFAULT_TEMPERATURE = 'prospect';

/** Card fields arrive as strings; empty ones must not reach the service. */
function cleanPayload(v) {
  const out = {};
  for (const [k, val] of Object.entries(v)) {
    if (k === 'action' || k === 'ignoreDuplicate') continue;
    if (val === undefined || val === null || String(val).trim() === '') continue;
    out[k] = typeof val === 'string' ? val.trim() : val;
  }
  if (out.status) out.status = out.status.toLowerCase();
  out.temperature = (out.temperature || DEFAULT_TEMPERATURE).toLowerCase();
  return out;
}

const summary = (lead) => [
  '✅ **Lead created**',
  '',
  `**${lead.companyName || lead.contactName}**`,
  `Status: ${lead.status} · Owner: ${lead.assignedTo?.name || 'unassigned'}`,
  lead.followUpDate ? `Follow-up: ${new Date(lead.followUpDate).toLocaleDateString('en-IN')}` : null,
].filter(Boolean).join('\n');

/**
 * handleSubmit(user, value) → { text } | { text, attachments }
 */
async function handleSubmit(user, value) {
  if (value.action === 'cancel') return { text: 'Cancelled — nothing was created.' };

  const missing = missingFields(value);
  if (missing.length) {
    return {
      text: `I still need: **${missing.join('**, **')}**.\n\nHere is the form again — what you filled in is kept.`,
      attachments: [await createLeadCard(user, cleanPayload(value))],
    };
  }

  const payload = cleanPayload(value);
  if (value.ignoreDuplicate) payload.ignoreDuplicate = true;

  const result = await leadsService.createLead(payload, user);

  if (!result.success) {
    if (result.statusCode === 409) {
      return {
        text: '',
        attachments: [duplicateCard(result.possibleDuplicate, payload)],
      };
    }
    return {
      text: `Could not create the lead: ${result.message}`,
      attachments: [await createLeadCard(user, payload)],
    };
  }

  return { text: summary(result.lead || result.data || {}) };
}

module.exports = { handleSubmit, missingFields, cleanPayload };
