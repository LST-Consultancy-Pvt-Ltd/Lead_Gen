/**
 * cards.js
 * Adaptive Cards for the Teams bot.
 *
 * The create form mirrors the web Create Lead modal field for field, including
 * which fields are required. Dropdown choices come from the organisation's own
 * DropdownConfig rows and the owner list from leads.service, so a card never
 * offers something the web app would not.
 */

const prisma = require('../../utils/prisma');
const leadsService = require('../leads.service');

const CARD = 'application/vnd.microsoft.card.adaptive';
const attach = (card) => ({ contentType: CARD, content: card });

// ── dropdown choices ─────────────────────────────────────────────────────────

/** Active values for the given categories, as Adaptive Card choices. */
async function choicesFor(organizationId, categories) {
  const rows = await prisma.dropdownConfig.findMany({
    where: { organizationId, isActive: true, category: { in: categories } },
    orderBy: [{ category: 'asc' }, { displayOrder: 'asc' }],
    select: { category: true, value: true, isDefault: true },
  });
  const out = {};
  for (const c of categories) out[c] = { choices: [], default: undefined };
  for (const r of rows) {
    out[r.category].choices.push({ title: r.value, value: r.value });
    if (r.isDefault) out[r.category].default = r.value;
  }
  return out;
}

// ── small builders ───────────────────────────────────────────────────────────

const label = (text, required) => ({
  type: 'TextBlock', text: required ? `${text} *` : text,
  wrap: true, weight: 'Bolder', size: 'Small', spacing: 'Medium',
});

const text = (id, placeholder, opts = {}) => ({
  type: 'Input.Text', id, placeholder, ...opts,
});

const choice = (id, { choices, default: def }, placeholder) => ({
  type: 'Input.ChoiceSet', id, placeholder, choices, value: def, style: 'compact',
});

const section = (title) => ({
  type: 'TextBlock', text: title, wrap: true, weight: 'Bolder',
  color: 'Accent', spacing: 'Large',
});

// ── the create form ──────────────────────────────────────────────────────────

/**
 * createLeadCard(user, prefill)
 * `prefill` holds anything already picked out of the user's message, so
 * "add lead Acme, Rahul, 98765" opens a part-filled form rather than a blank one.
 */
async function createLeadCard(user, prefill = {}) {
  const [d, owners] = await Promise.all([
    choicesFor(user.organizationId, ['lead_type', 'lead_status', 'lead_source', 'industry']),
    leadsService.getAssignableUsers(user),
  ]);

  const body = [
    { type: 'TextBlock', text: 'New lead', weight: 'Bolder', size: 'Large', wrap: true },
    { type: 'TextBlock', text: 'Fields marked * are required.', wrap: true, isSubtle: true, size: 'Small' },

    label('Contact name', true),
    text('contactName', 'Enter Name', { value: prefill.contactName }),

    label('Lead type', true),
    choice('leadType', d.lead_type, 'Services or Product'),

    label('Status', true),
    choice('status', d.lead_status, 'Pick a status'),

    { type: 'TextBlock', text: 'Email or phone — at least one *', wrap: true, weight: 'Bolder', size: 'Small', spacing: 'Medium' },
    text('contactEmail', 'rahul@acme.com', { value: prefill.contactEmail }),
    text('contactPhone', '9876543210', { value: prefill.contactPhone }),

    // Shown only when the status is one that needs a reason
    {
      type: 'Input.Text', id: 'disqualificationReason', isMultiline: true,
      placeholder: 'Why is this lead disqualified? (required if status is Disqualified)',
    },

    // ── everything below is optional ──
    {
      type: 'ActionSet', spacing: 'Medium',
      actions: [{ type: 'Action.ToggleVisibility', title: '＋ More fields (optional)', targetElements: ['optional'] }],
    },
    {
      type: 'Container', id: 'optional', isVisible: false, items: [
        section('Company'),
        label('Company name'), text('companyName', 'Acme Inc.', { value: prefill.companyName }),
        label('Website'), text('website', 'acme.com'),
        label('Industry'), choice('industry', d.industry, 'Pick an industry'),

        section('Where it came from'),
        label('Source'), choice('source', d.lead_source, 'Pick a source'),

        section('Follow-up'),
        label('Follow-up date'), { type: 'Input.Date', id: 'followUpDate' },

        section('Requirement'),
        label('Description'), text('requirementDescription', 'What do they need?', { isMultiline: true }),
        label('Budget range'), text('budgetRange', 'e.g. 5–10 lakh'),

        label('Notes'), text('notes', 'Anything else', { isMultiline: true }),

        // sales_user always owns their own leads, so they are not offered a choice
        ...(owners.length ? [
          section('Owner'),
          {
            type: 'Input.ChoiceSet', id: 'assignedToId', style: 'compact', placeholder: 'Leave empty to keep it unassigned',
            choices: owners.map((o) => ({ title: o.name || o.email, value: o.id })),
          },
        ] : []),
      ],
    },
  ];

  return attach({
    $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
    type: 'AdaptiveCard',
    version: '1.4',
    body,
    actions: [{ type: 'Action.Submit', title: 'Create lead', data: { action: 'createLead' } }],
  });
}

/** Shown when the lead looks like one that already exists. */
function duplicateCard(possibleDuplicate, payload) {
  const name = possibleDuplicate?.companyName;
  return attach({
    $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
    type: 'AdaptiveCard',
    version: '1.4',
    body: [
      { type: 'TextBlock', text: '⚠️ Possible duplicate', weight: 'Bolder', size: 'Medium', wrap: true },
      {
        type: 'TextBlock', wrap: true,
        text: name
          ? `A lead for **${name}** already exists. Create this one anyway?`
          : 'A similar lead already exists, but it is outside what you can see. Create this one anyway?',
      },
    ],
    actions: [
      { type: 'Action.Submit', title: 'Create anyway', data: { action: 'createLead', ignoreDuplicate: true, ...payload } },
      { type: 'Action.Submit', title: 'Cancel', data: { action: 'cancel' } },
    ],
  });
}

module.exports = { createLeadCard, duplicateCard, attach };
