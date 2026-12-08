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
const logger = require('../../utils/logger');
const { DEFAULT_DROPDOWN_SEEDS } = require('../../controllers/dropdownController');

/**
 * The values a newly registered organisation is seeded with, by category.
 *
 * An organisation registered before a category was added to that seed list has
 * no rows for it, and `createMany({ skipDuplicates })` never backfills one that
 * already exists. In the web app a missing category is an empty `<select>` the
 * user can see is empty; in an Adaptive Card a compact ChoiceSet with no
 * choices renders as a dropdown that simply will not open, which is what
 * `lead_type` was doing. Falling back keeps the form usable and matches what
 * the web app would show after a re-seed.
 */
const SEEDED_VALUES = Object.fromEntries(
  DEFAULT_DROPDOWN_SEEDS.map(({ category, values }) => [category, values]),
);

const CARD = 'application/vnd.microsoft.card.adaptive';
const attach = (card) => ({ contentType: CARD, content: card });

// ── dropdown choices ─────────────────────────────────────────────────────────

/**
 * Active values for the given categories, as Adaptive Card choices.
 *
 * Inactive rows are read as well as active ones, because "this organisation
 * has no values for the category" and "an admin turned every value off" are
 * different situations that both arrive as an empty list. Only the first one
 * is seeded over; turning values off is a deliberate act and is honoured.
 */
async function choicesFor(organizationId, categories) {
  const rows = await prisma.dropdownConfig.findMany({
    where: { organizationId, category: { in: categories } },
    orderBy: [{ category: 'asc' }, { displayOrder: 'asc' }],
    select: { category: true, value: true, isDefault: true, isActive: true },
  });

  const out = {};
  const configured = new Set();
  for (const c of categories) out[c] = { choices: [], default: undefined };
  for (const r of rows) {
    configured.add(r.category);
    if (!r.isActive) continue;
    out[r.category].choices.push({ title: r.value, value: r.value });
    if (r.isDefault) out[r.category].default = r.value;
  }

  for (const c of categories) {
    if (configured.has(c) || out[c].choices.length || !SEEDED_VALUES[c]) continue;
    out[c].choices = SEEDED_VALUES[c].map((v) => ({ title: v, value: v }));
    logger.warn('Teams card fell back to seeded dropdown values', {
      organizationId, category: c, count: out[c].choices.length,
    });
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

/**
 * A prefilled value is only honoured when it is one of this organisation's own
 * choices. Adaptive Cards renders an unknown value as an empty dropdown, so a
 * near-miss from the model ("Pune" against "Pune, India") would silently clear
 * the field instead of falling back to the default.
 */
const choice = (id, { choices, default: def }, placeholder, prefill) => {
  const want = String(prefill || '').trim().toLowerCase();
  const hit = want && choices.find((c) => c.value.toLowerCase() === want);
  return {
    type: 'Input.ChoiceSet', id, placeholder, choices,
    value: hit ? hit.value : def, style: 'compact',
  };
};

/**
 * An optional dropdown with nothing in it renders as an empty picker the user
 * cannot use, so leave the field out entirely. `location` in particular is not
 * seeded — the web app creates those values as people type them — so an
 * organisation that has never set one has no choices to offer here.
 */
const choiceField = (labelText, id, cfg, placeholder, prefill) =>
  (cfg.choices.length ? [label(labelText), choice(id, cfg, placeholder, prefill)] : []);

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
    choicesFor(user.organizationId, ['lead_type', 'lead_status', 'lead_source', 'industry', 'location']),
    leadsService.getAssignableUsers(user),
  ]);

  const body = [
    { type: 'TextBlock', text: 'Create New Lead', weight: 'Bolder', size: 'Large', wrap: true },
    { type: 'TextBlock', text: 'Fields marked * are required.', wrap: true, isSubtle: true, size: 'Small' },

    label('Contact Name', true),
    text('contactName', 'John Doe', { value: prefill.contactName }),

    label('Lead Type', true),
    choice('leadType', d.lead_type, 'Select lead type...', prefill.leadType),

    label('Lead Status', true),
    choice('status', d.lead_status, 'Select status...', prefill.status),

    { type: 'TextBlock', text: 'Email or Phone \u2014 at least one *', wrap: true, weight: 'Bolder', size: 'Small', spacing: 'Medium' },
    label('Email'),
    text('contactEmail', 'example@gmail.com', { value: prefill.contactEmail }),
    label('Phone'),
    text('contactPhone', '+91 9876543210', { value: prefill.contactPhone }),

    // Shown only when the status is one that needs a reason. The web modal
    // validates this field but never renders an input for it, so the card is
    // currently the only place a lead can actually be disqualified.
    label('Disqualification Reason'),
    {
      type: 'Input.Text', id: 'disqualificationReason', isMultiline: true,
      placeholder: 'Why is this lead disqualified? (required if status is Disqualified)',
    },

    // \u2500\u2500 everything below is optional \u2500\u2500
    {
      type: 'ActionSet', spacing: 'Medium',
      actions: [{ type: 'Action.ToggleVisibility', title: '\uff0b More fields (optional)', targetElements: ['optional'] }],
    },
    {
      type: 'Container', id: 'optional', isVisible: false, items: [
        section('Lead Basics'),
        label('Company Name'), text('companyName', 'Acme Inc.', { value: prefill.companyName }),

        section('Contact Person'),
        label('Contact Designation'),
        text('contactTitle', 'e.g. VP of Engineering', { value: prefill.contactTitle }),

        section('Status & Source'),
        ...choiceField('Lead Source', 'source', d.lead_source, 'Select source...', prefill.source),
        label('Keyword'), text('keyword', 'e.g. NetSuite, SuiteCommerce', { value: prefill.keyword }),

        section('Follow-up & Ownership'),
        label('Follow-up Date'), { type: 'Input.Date', id: 'followUpDate' },
        // sales_user always owns their own leads, so they are not offered a choice
        ...(owners.length ? [
          label('Assign Lead To'),
          {
            type: 'Input.ChoiceSet', id: 'assignedToId', style: 'compact', placeholder: 'Select user...',
            choices: owners.map((o) => ({ title: o.name || o.email, value: o.id })),
          },
        ] : []),

        section('Company Information'),
        label('Website'), text('website', 'www.abc.com'),
        ...choiceField('Industry', 'industry', d.industry, 'Select industry...', prefill.industry),
        ...choiceField('Location', 'location', d.location, 'Select location...', prefill.location),

        section('Description / Notes'),
        label('Notes'),
        text('notes', 'Add any notes or context about this lead...', { isMultiline: true }),

        // Not on the web form at all \u2014 kept because the lead record carries them
        // and a Teams user has no other way in.
        section('Requirement'),
        label('Requirement Description'),
        text('requirementDescription', 'What do they need?', { isMultiline: true }),
        label('Budget Range'), text('budgetRange', 'e.g. 5\u201310 lakh'),
      ],
    },
  ];

  return attach({
    $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
    type: 'AdaptiveCard',
    version: '1.4',
    body,
    actions: [{ type: 'Action.Submit', title: 'Create Lead', data: { action: 'createLead' } }],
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
