/**
 * commands.js
 * Turns a Teams message into an answer.
 *
 * There is exactly one brain here: the assistant in agent.js, which calls the
 * tools in tools.js. Those tools carry the permission predicates from
 * middleware/rbac — the same ones the web routes use, never a second copy —
 * and the services check again and scope their own queries. So nothing in
 * this file decides what a person may see or do.
 */

const { can } = require('../../middleware/rbac');
const { createLeadCard } = require('./cards');
const { toolsFor } = require('./tools');
const agent = require('./agent');

/** What each tool lets this person do, in their words. Drives the help text. */
const CAN_DO = {
  search_leads: 'look at leads',
  count_leads: 'count and summarise them',
  list_people: 'see who is in the organisation',
  update_lead: 'update lead details',
  reassign_lead: 'change who a lead belongs to',
  delete_lead: 'delete leads',
  open_create_lead_form: 'create leads',
};

function helpText(user) {
  const allowed = toolsFor(user)
    .map((t) => CAN_DO[t.function.name])
    .filter(Boolean);

  return [
    `**LeadForge** — ${user.name} (${agent.ROLE_LABEL[user.role] || user.role})`, '',
    agent.SCOPE_NOTE[user.role] || '', '',
    'Ask me things like:',
    '- `show me my leads`',
    '- `how many leads did we get this month?`',
    '- `qualified leads from last 6 months`',
    '- `who do I follow up with today?`',
    ...(can.createLead(user) ? ['- `add a lead`'] : []),
    '',
    `You can: ${allowed.join(', ')}.`,
    '_Anything you cannot do here, you cannot do in the web app either._',
  ].join('\n');
}

/**
 * dispatch(user, text, ctx) → string | { text, attachments }
 *
 * `ask` returns null only when the assistant cannot be reached at all — no API
 * key, or the call failed. Saying so is better than falling back to a second,
 * weaker matcher that would answer some questions and quietly mis-answer the
 * rest.
 */
async function dispatch(user, text, ctx = {}) {
  if (/^(reset|clear|start over|नवीन सुरुवात)$/i.test(text.trim())) {
    await agent.forget(ctx.conversationId);
    return 'Fresh start — what would you like to know?';
  }

  const answered = await agent.ask(user, text, ctx);
  if (!answered) {
    return "I can't reach the assistant right now. Please try again in a moment — your leads are safe in the web app meanwhile.";
  }
  if (answered.showForm) {
    return { text: answered.text, attachments: [await createLeadCard(user, answered.showForm)] };
  }
  return answered.text;
}

module.exports = { dispatch, help: helpText };
