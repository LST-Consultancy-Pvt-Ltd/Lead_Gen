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

/**
 * Categories behind a field the create form will not submit without. These can
 * never be allowed to render empty -- see `choicesFor`.
 */
const REQUIRED_CATEGORIES = ['lead_type', 'lead_status'];

const CARD = 'application/vnd.microsoft.card.adaptive';
const attach = (card) => ({ contentType: CARD, content: card });

// ── dropdown choices ─────────────────────────────────────────────────────────

/**
 * Active values for the given categories, as Adaptive Card choices.
 *
 * Inactive rows are read as well as active ones, because "this organisation
 * has no values for the category" and "an admin turned every value off" are
 * different situations that both arrive as an empty list. Turning values off
 * is a deliberate act and is honoured -- but only for optional fields, which
 * `choiceField` removes from the card entirely. A REQUIRED field has no such
 * escape: it is always rendered, so an empty one is a dropdown that will not
 * open guarding a field the form refuses to submit without. There is no way
 * out of that from inside Teams, so required categories named in `required`
 * always fall back to the seeded values.
 */
async function choicesFor(organizationId, categories, required = []) {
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

  const mustHaveChoices = new Set(required);
  for (const c of categories) {
    if (out[c].choices.length || !SEEDED_VALUES[c]) continue;
    // Rows exist but every one is switched off: honoured for optional fields,
    // overridden for required ones so the form stays submittable.
    if (configured.has(c) && !mustHaveChoices.has(c)) continue;
    out[c].choices = SEEDED_VALUES[c].map((v) => ({ title: v, value: v }));
    logger.warn('Teams card fell back to seeded dropdown values', {
      organizationId, category: c, count: out[c].choices.length,
      reason: configured.has(c) ? 'all values inactive on a required field' : 'category not configured',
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

/**
 * A dropdown when the organisation has values configured, a free-text box when
 * it has not.
 *
 * `location` is an OPEN_CATEGORY: the web form lets anyone create a value by
 * typing one, so there is no seed list and a new organisation legitimately has
 * none. Dropping the field (what `choiceField` does) left a Teams user no way
 * to record a location at all, while an empty ChoiceSet would be a dropdown
 * that will not open. Falling back to text keeps the field usable and matches
 * what the web form allows.
 */
const choiceOrText = (labelText, id, cfg, choicePlaceholder, textPlaceholder, prefill) =>
  (cfg.choices.length
    ? [label(labelText), choice(id, cfg, choicePlaceholder, prefill)]
    : [label(labelText), text(id, textPlaceholder, { value: prefill })]);


/**
 * A section header, mirroring the web form's FormSection: a coloured title and
 * the same one-line subtitle, so the two forms read as the same form.
 */
const section = (title, subtitle) => [
  { type: 'TextBlock', text: title, wrap: true, weight: 'Bolder', color: 'Accent', spacing: 'Large' },
  { type: 'TextBlock', text: subtitle, wrap: true, isSubtle: true, size: 'Small', spacing: 'None' },
];

// ── the create form ──────────────────────────────────────────────────────────

/**
 * createLeadCard(user, prefill)
 * `prefill` holds anything already picked out of the user's message, so
 * "add lead Acme, Rahul, 98765" opens a part-filled form rather than a blank one.
 */
async function createLeadCard(user, prefill = {}) {
  const [d, owners] = await Promise.all([
    choicesFor(
      user.organizationId,
      ['lead_type', 'lead_status', 'lead_source', 'industry', 'location', 'job_title'],
      REQUIRED_CATEGORIES,
    ),
    leadsService.getAssignableUsers(user),
  ]);

  // Only when the chosen status is one leads.service refuses without a reason.
  // The web form has no input for it at all -- it validates the rule and then
  // offers no way to satisfy it -- so rather than copy that dead end, the field
  // appears on the re-render once a disqualifying status has actually been
  // picked, and stays off the first, usual form.
  const needsDisqualification =
    String(prefill.status ?? '').trim().toLowerCase() === 'disqualified';

  const body = [
    { type: 'TextBlock', text: 'Create New Lead', weight: 'Bolder', size: 'Large', wrap: true },
    { type: 'TextBlock', text: 'Fields marked * are required.', wrap: true, isSubtle: true, size: 'Small' },

    ...section('Lead Basics', 'Who is this lead and what kind is it?'),
    label('Company Name'),
    text('companyName', 'Acme Inc.', { value: prefill.companyName }),
    label('Lead Type', true),
    choice('leadType', d.lead_type, 'Select lead type...', prefill.leadType),

    ...section('Contact Person', "The person you'll be talking to"),
    label('Contact Name', true),
    text('contactName', 'John Doe', { value: prefill.contactName }),
    ...choiceField('Contact Designation', 'contactTitle', d.job_title, 'Select designation...', prefill.contactTitle),
    label('Email'),
    text('contactEmail', 'john@example.com', { value: prefill.contactEmail }),
    label('Phone'),
    text('contactPhone', '+91 9876543210', { value: prefill.contactPhone }),
    // The web form enforces this with a toast on submit rather than a label;
    // saying it up front is the same rule, found before the round trip.
    { type: 'TextBlock', text: 'Provide at least one of Email or Phone.', wrap: true, isSubtle: true, size: 'Small', spacing: 'None' },

    ...section('Status & Source', 'Where the lead stands and where it came from'),
    label('Lead Status', true),
    choice('status', d.lead_status, 'Select status...', prefill.status),
    ...choiceField('Lead Source', 'source', d.lead_source, 'Select source...', prefill.source),
    label('Keyword'),
    text('keyword', 'e.g. NetSuite, SuiteCommerce', { value: prefill.keyword }),
    ...(needsDisqualification ? [
      label('Disqualification Reason', true),
      text('disqualificationReason', 'Why is this lead disqualified? (at least 10 characters)', {
        isMultiline: true, value: prefill.disqualificationReason,
      }),
    ] : []),

    ...section('Follow-up & Ownership', 'When to follow up and who owns it'),
    label('Follow-up Date'),
    { type: 'Input.Date', id: 'followUpDate', value: prefill.followUpDate },
    // sales_user always owns their own leads, so they are not offered a choice
    ...(owners.length ? [
      label('Assign Lead To'),
      {
        type: 'Input.ChoiceSet', id: 'assignedToId', style: 'compact', placeholder: 'Select user...',
        choices: owners.map((o) => ({ title: o.name || o.email, value: o.id })),
        value: prefill.assignedToId,
      },
    ] : []),
    // Read-only on the web too: the server always records the sender.
    label('Lead Created By'),
    { type: 'TextBlock', text: user.name || user.email || 'You', wrap: true, spacing: 'None' },

    ...section('Company Information', 'Website, industry and location'),
    label('Website'),
    text('website', 'www.abc.com', { value: prefill.website }),
    ...choiceField('Industry', 'industry', d.industry, 'Select or search industry...', prefill.industry),
    ...choiceOrText('Location', 'location', d.location, 'Select or search location...', 'e.g. Pune, India', prefill.location),

    ...section('Description / Notes', 'Anything your team should know'),
    text('notes', 'Add any notes or context about this lead...', {
      isMultiline: true, maxLength: 2000, value: prefill.notes,
    }),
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
