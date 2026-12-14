/**
 * tools.js
 * What the assistant is allowed to do on the user's behalf.
 *
 * Each tool runs through leads.service with the caller's own user object, so
 * buildLeadScope decides what comes back — the model cannot widen it by asking
 * differently. Tools a role may not use are never offered to the model at all,
 * which is both a permission boundary and a way of keeping it from promising
 * something it cannot deliver.
 *
 * The model never receives SQL, a Prisma `where`, or a user id it did not get
 * from a tool result, and it never does date arithmetic: it describes a period
 * and datePeriod.js turns that into dates.
 */

const config = require('../../config');
const prisma = require('../../utils/prisma');
const { can } = require('../../middleware/rbac');
const leadsService = require('../leads.service');
const invitationService = require('../invitation.service');
const { resolvePeriod, describeRange } = require('../../utils/datePeriod');

const TZ_OFFSET = -330; // IST
const DATE_FIELDS = ['createdAt', 'updatedAt', 'followUpDate', 'lastContactedDate'];
const FOLLOW_UP = ['overdue', 'today', 'tomorrow', 'week', 'later', 'none'];

const PERIOD_SCHEMA = {
  type: 'object',
  description: 'A described period. Never compute dates yourself.',
  properties: {
    type: {
      type: 'string',
      enum: ['today', 'yesterday', 'tomorrow', 'last_n', 'next_n', 'this', 'last', 'next', 'calendar_month', 'calendar_year', 'explicit'],
    },
    n: { type: 'integer', description: 'for last_n / next_n' },
    unit: { type: 'string', enum: ['day', 'week', 'month', 'quarter', 'year'] },
    year: { type: 'integer' },
    month: { type: 'integer', description: '1-12, for calendar_month' },
    from: { type: 'string', description: 'YYYY-MM-DD, for explicit' },
    to: { type: 'string', description: 'YYYY-MM-DD inclusive, for explicit' },
  },
  required: ['type'],
};

const FILTER_PROPS = {
  period: PERIOD_SCHEMA,
  dateField: {
    type: 'string', enum: DATE_FIELDS,
    description: 'Which date the period applies to. createdAt unless asked about follow-ups or recent changes.',
  },
  status: { type: 'array', items: { type: 'string' }, description: 'Lead statuses named by the user, e.g. ["qualified"]' },
  intentLevel: { type: 'string', enum: ['hot', 'warm', 'cold'] },
  followUp: {
    type: 'string', enum: FOLLOW_UP,
    description: 'Follow-up bucket. Prefer this over period+dateField for "who do I follow up with" questions.',
  },
  ownerName: { type: 'string', description: 'A person whose leads were asked about. Use "me" for the user themselves.' },
  search: { type: 'string', description: 'Company name or keyword to match' },
  unassigned: { type: 'boolean' },
};

/** Model-supplied filters → query params, dropping anything not allow-listed. */
async function buildFilters(user, args = {}) {
  const filters = { tzOffset: TZ_OFFSET };
  const notes = [];

  const range = resolvePeriod(args.period, { tzOffset: TZ_OFFSET });
  if (args.period && !range) {
    // An unresolvable period used to mean "no date filter", which quietly
    // returned every lead and read as a wrong answer rather than an error.
    notes.push(`period not understood (${JSON.stringify(args.period)}) — NO date filter was applied, so this covers all dates. Say so, or ask again with a period from the schema.`);
  }
  if (range) {
    if (range.from) filters.createdFrom = range.from;
    if (range.to) filters.createdTo = range.to;
    filters.dateField = DATE_FIELDS.includes(args.dateField) ? args.dateField : 'createdAt';
    notes.push(`period: ${describeRange(range)} on ${filters.dateField}`);
  }

  if (Array.isArray(args.status) && args.status.length) {
    filters.status = args.status.filter((s) => typeof s === 'string' && s.length < 40).join(',');
  }
  if (['hot', 'warm', 'cold'].includes(args.intentLevel)) filters.intent = args.intentLevel;
  if (FOLLOW_UP.includes(args.followUp)) filters.followUp = args.followUp;
  if (typeof args.search === 'string' && args.search.trim().length >= 2) filters.search = args.search.trim().slice(0, 100);
  if (args.unassigned === true && ['manager', 'org_admin', 'super_admin'].includes(user.role)) filters.unassigned = 'true';

  if (args.ownerName) {
    const name = String(args.ownerName).trim();
    if (/^(me|my|myself|i)$/i.test(name)) {
      filters.assignedToMe = 'true';
      notes.push('owner: you');
    } else if (!['manager', 'org_admin', 'super_admin'].includes(user.role)) {
      notes.push(`owner filter ignored: a ${user.role} can only see their own leads`);
    } else {
      const match = await prisma.user.findFirst({
        where: {
          organizationId: user.organizationId, isActive: true,
          name: { contains: name, mode: 'insensitive' },
          ...(user.role === 'manager' ? { OR: [{ id: user.id }, { managerId: user.id }] } : {}),
        },
        select: { id: true, name: true },
      });
      if (match) { filters.assignedTo = match.id; notes.push(`owner: ${match.name}`); }
      else notes.push(`no one called "${name}" is visible to this user`);
    }
  }

  return { filters, notes };
}

const slim = (lead) => ({
  company: lead.companyName || null,
  contact: lead.contactName || null,
  status: lead.status,
  intent: lead.intentLevel,
  owner: lead.assignedTo?.name || null,
  followUp: lead.followUpDate ? new Date(lead.followUpDate).toISOString().slice(0, 10) : null,
  followUpState: lead.followUpUrgency,
  created: lead.createdAt ? new Date(lead.createdAt).toISOString().slice(0, 10) : null,
});

/**
 * The one lead a tool should act on.
 *
 * A tool names a lead the way the user said it, and that can never separate two
 * leads sharing a company and a contact — no rephrasing will, because the words
 * are identical. So an ambiguous match hands back every candidate's id, and the
 * model picks one by passing `leadId` on the next call. Without an id to pass,
 * all the model can do is ask again, and the conversation loops until the user
 * gives up.
 *
 * An id is resolved through getLeadById, which runs the same access check as the
 * web app — knowing an id never widens what someone may touch.
 *
 * → { lead } | { needsChoice, matches, note } | { error }
 */
async function resolveLead(user, args, extraNote = '') {
  const leadId = String(args.leadId || '').trim();
  if (leadId) {
    const found = await leadsService.getLeadById(leadId, user);
    if (!found.success || !found.lead) return { error: found.message || 'That lead no longer exists.' };
    return { lead: found.lead };
  }

  const leadQuery = String(args.leadQuery || '').trim();
  if (!leadQuery) return { error: 'Which lead? Give the company or contact name.' };

  const { leads } = await leadsService.getLeads(user, { search: leadQuery, limit: 10 });
  if (!leads.length) return { error: `No lead you can see matches "${leadQuery}".` };
  if (leads.length === 1) return { lead: leads[0] };

  return {
    needsChoice: 'lead',
    // Duplicates often carry the same company and contact, so each row also
    // brings what does tell them apart.
    matches: leads.map((l) => ({
      leadId: l.id,
      company: l.companyName,
      contact: l.contactName,
      status: l.status,
      owner: l.assignedTo?.name || 'unassigned',
      created: l.createdAt ? new Date(l.createdAt).toISOString().slice(0, 10) : null,
    })),
    note: 'Several leads match. Show them to the user as a numbered list, including whatever separates them — owner, status, created date — and ask which one. When they answer, call this tool again with that row\'s leadId. What was missing is which lead they meant, not their consent, so do not ask them to confirm the action itself again.' + extraNote,
  };
}

// ── the tools ────────────────────────────────────────────────────────────────

const TOOLS = {
  search_leads: {
    permission: null,
    schema: {
      name: 'search_leads',
      description: 'List the leads this user is allowed to see, optionally filtered, one batch at a time. Use for "show me…", "which leads…", or whenever the actual leads are wanted. To show a long list, call it repeatedly with increasing page numbers.',
      parameters: {
        type: 'object',
        properties: {
          ...FILTER_PROPS,
          pageSize: {
            type: 'integer',
            description: 'How many leads in this batch, 1-50. Default 10. If the user asks for groups of 5, 20 or 50, use that number.',
          },
          page: {
            type: 'integer',
            description: 'Which batch, starting at 1. To continue a list you already showed, call again with the next page and the SAME filters and pageSize.',
          },
          sortBy: { type: 'string', enum: ['createdAt', 'updatedAt', 'followUpDate', 'companyName', 'leadScore'] },
          sortDir: { type: 'string', enum: ['asc', 'desc'] },
        },
      },
    },
    async run(user, args) {
      const { filters, notes } = await buildFilters(user, args);
      const pageSize = Math.min(Math.max(Number(args.pageSize) || 10, 1), 50);
      const page = Math.max(Number(args.page) || 1, 1);

      const { leads, pagination } = await leadsService.getLeads(user, {
        ...filters, page, limit: pageSize,
        sortBy: args.sortBy || 'createdAt',
        sortDir: args.sortDir || 'desc',
      });

      const from = (page - 1) * pageSize;
      const hasMore = from + leads.length < pagination.total;

      return {
        total: pagination.total,
        page,
        pageSize,
        totalPages: pagination.totalPages,
        showingFrom: pagination.total ? from + 1 : 0,
        showingTo: from + leads.length,
        hasMore,
        // Spelled out so continuing a list is a fact, not a guess
        next: hasMore
          ? `Call search_leads again with page ${page + 1}, pageSize ${pageSize} and the same filters to continue.`
          : 'This is the last batch — there are no more.',
        leads: leads.map(slim),
        notes,
      };
    },
  },

  count_leads: {
    permission: null,
    schema: {
      name: 'count_leads',
      description: 'Count the leads this user can see, broken down by status and intent. Use for "how many…", totals and summaries.',
      parameters: { type: 'object', properties: FILTER_PROPS },
    },
    async run(user, args) {
      const { filters, notes } = await buildFilters(user, args);
      const s = await leadsService.getLeadStats(user, filters);
      return { total: s.total, byStatus: s.byStatus, byIntent: s.byIntent, notes };
    },
  },

  list_people: {
    permission: (u) => ['manager', 'org_admin', 'super_admin'].includes(u.role),
    schema: {
      name: 'list_people',
      description: "The people whose leads this user can look at — their team, or the whole organisation for an admin. Use when asked about the team or who someone's leads belong to.",
      parameters: { type: 'object', properties: {} },
    },
    async run(user) {
      const where = { organizationId: user.organizationId, isActive: true };
      if (user.role === 'manager') where.OR = [{ id: user.id }, { managerId: user.id }];
      const people = await prisma.user.findMany({
        where, select: { name: true, email: true, role: true }, orderBy: { name: 'asc' }, take: 100,
      });
      return { people };
    },
  },

  update_lead: {
    // No role gate: whether a given lead may be edited is a property of that
    // lead, and leads.service decides it. A rep editing their own lead is
    // allowed; the same rep editing someone else's never resolves, because the
    // search below runs inside their scope.
    permission: null,
    schema: {
      name: 'update_lead',
      description: "Change fields on an existing lead — status, follow-up date, contact details, notes and so on. Name the lead as the user said it; if they said \"this lead\", use the one you were last talking about. Send only the fields they asked to change.",
      parameters: {
        type: 'object',
        properties: {
          leadId: { type: 'string', description: 'Exact id of the lead, taken from an earlier ambiguous match. Always prefer this when you have it.' },
          leadQuery: { type: 'string', description: 'Company or contact name of the lead to change. Ignored when leadId is given.' },
          status: { type: 'string', description: 'New status, in the user\'s words — it is matched against the statuses this organisation uses' },
          intentLevel: { type: 'string', enum: ['hot', 'warm', 'cold'] },
          temperature: { type: 'string', enum: ['hot', 'warm', 'cold', 'prospect', 'lost', 'won'] },
          followUpDate: { type: 'string', description: 'YYYY-MM-DD. Must not be in the past.' },
          disqualificationReason: { type: 'string', description: 'Required when the status becomes disqualified; at least 10 characters' },
          notes: { type: 'string' },
          contactName: { type: 'string' },
          contactEmail: { type: 'string' },
          contactPhone: { type: 'string' },
          companyName: { type: 'string' },
          website: { type: 'string' },
          requirementDescription: { type: 'string' },
          budgetRange: { type: 'string' },
          timeline: { type: 'string' },
        },
        required: [],
      },
    },
    async run(user, args) {
      const FIELDS = ['status', 'intentLevel', 'temperature', 'followUpDate', 'disqualificationReason',
        'notes', 'contactName', 'contactEmail', 'contactPhone', 'companyName', 'website',
        'requirementDescription', 'budgetRange', 'timeline'];

      const changes = {};
      for (const f of FIELDS) {
        const v = args[f];
        if (v !== undefined && v !== null && String(v).trim() !== '') changes[f] = String(v).trim();
      }
      if (!Object.keys(changes).length) return { error: 'Nothing to change — say which field and what it should become.' };

      const picked = await resolveLead(user, args);
      if (!picked.lead) return picked;
      const lead = picked.lead;

      // A status the organisation does not use would be stored as written and
      // then never match a filter again, so check it against their own list.
      if (changes.status) {
        const rows = await prisma.dropdownConfig.findMany({
          where: { organizationId: user.organizationId, category: 'lead_status', isActive: true },
          select: { value: true },
        });
        const allowed = rows.map((r) => r.value);
        const want = changes.status.toLowerCase().replace(/[\s_]+/g, ' ');
        const hit = allowed.find((v) => v.toLowerCase().replace(/[\s_]+/g, ' ') === want);
        if (!hit) {
          return { error: `"${changes.status}" is not a status this organisation uses.`, validStatuses: allowed };
        }
        changes.status = hit;
      }

      const before = Object.fromEntries(Object.keys(changes).map((k) => [k, lead[k] ?? null]));
      const result = await leadsService.updateLead(lead.id, changes, user);
      if (!result.success) return { error: result.message };

      return {
        updated: true,
        lead: lead.companyName || lead.contactName,
        changed: Object.fromEntries(Object.entries(changes).map(([k, v]) => [k, { from: before[k], to: v }])),
      };
    },
  },

  reassign_lead: {
    permission: can.reassignLead,                // manager and above
    schema: {
      name: 'reassign_lead',
      description: "Change who owns a lead. Name the lead the user meant and the person it should go to, both as the user said them. If the user said \"this lead\", use the lead you were last talking about.",
      parameters: {
        type: 'object',
        properties: {
          leadId: { type: 'string', description: 'Exact id of the lead, taken from an earlier ambiguous match. Always prefer this when you have it.' },
          leadQuery: { type: 'string', description: 'Company or contact name of the lead to move. Ignored when leadId is given.' },
          toName: { type: 'string', description: 'Person it should be assigned to' },
        },
        required: ['toName'],
      },
    },
    async run(user, args) {
      const toName = String(args.toName || '').trim();
      if (!toName) return { error: 'Who should it go to?' };

      const picked = await resolveLead(user, args);
      if (!picked.lead) return picked;
      const lead = picked.lead;

      // Candidates follow the same rule reassignLead enforces: a manager may
      // only hand a lead to themselves or their own reports; an admin to any
      // active member of the organisation.
      const where = { organizationId: user.organizationId, isActive: true, name: { contains: toName, mode: 'insensitive' } };
      if (user.role === 'manager') where.OR = [{ id: user.id }, { managerId: user.id }];
      const people = await prisma.user.findMany({ where, select: { id: true, name: true, role: true }, take: 10 });

      if (!people.length) return { error: `No one called "${toName}" that you can assign leads to.` };
      if (people.length > 1) {
        return {
          needsChoice: 'person',
          matches: people.map((u) => ({ name: u.name, role: u.role })),
          note: 'Several people match. Ask the user which one.',
        };
      }
      const target = people[0];

      if (lead.assignedToId === target.id) {
        return { unchanged: true, lead: lead.companyName || lead.contactName, owner: target.name, note: 'Already assigned to that person.' };
      }

      const result = await leadsService.reassignLead(lead.id, target.id, user);
      if (!result.success) return { error: result.message };

      return {
        reassigned: true,
        lead: lead.companyName || lead.contactName,
        from: lead.assignedTo?.name || 'unassigned',
        to: target.name,
      };
    },
  },

  invite_user: {
    permission: can.inviteUser,                  // manager and above
    schema: {
      name: 'invite_user',
      description: "Invite someone to join LeadForge by email. They get an invitation link and pick their own password; no account exists until they accept. Say which role they are being invited as. Call it once WITHOUT confirm to see who would be invited and as what, then again with confirm true once the user has said yes — an invitation email goes out and cannot be unsent.",
      parameters: {
        type: 'object',
        properties: {
          email: { type: 'string', description: 'Email address to invite' },
          role: {
            type: 'string',
            enum: ['sales_user', 'manager', 'org_admin'],
            description: 'Role they join as. A manager can only invite sales_user.',
          },
          name: { type: 'string', description: 'Their name, if the user gave one' },
          managerName: { type: 'string', description: 'Who a new sales_user should report to, as the user said it. Ignored for other roles; a manager inviting always gets themselves.' },
          confirm: { type: 'boolean', description: 'Only true after the user has seen the details and said yes.' },
        },
        required: ['email', 'role'],
      },
    },
    async run(user, args) {
      const email = String(args.email || '').trim().toLowerCase();
      const role = String(args.role || '').trim();
      if (!email.includes('@')) return { error: 'That does not look like an email address.' };

      // Refused here rather than inside the service, so the model is told the
      // rule instead of just being handed a failure.
      if (!can.inviteRole(user, role)) {
        return { error: 'Managers can only invite sales executives. A manager or admin has to be invited by an admin.' };
      }

      // A name is how the user refers to the manager; the id is what the
      // invitation needs. Resolved inside their own team, like reassign does.
      let managerId = null;
      let managerLabel = null;
      const managerName = String(args.managerName || '').trim();
      if (role === 'sales_user' && managerName && user.role !== 'manager') {
        const people = await prisma.user.findMany({
          where: {
            organizationId: user.organizationId,
            isActive: true,
            role: 'manager',
            name: { contains: managerName, mode: 'insensitive' },
          },
          select: { id: true, name: true },
          take: 10,
        });
        if (!people.length) return { error: `No manager called "${managerName}" in your team.` };
        if (people.length > 1) {
          return {
            needsChoice: 'manager',
            matches: people.map((u) => ({ managerName: u.name })),
            note: 'Several managers match. Ask the user which one.',
          };
        }
        managerId = people[0].id;
        managerLabel = people[0].name;
      } else if (role === 'sales_user' && user.role === 'manager') {
        managerLabel = user.name;
      }

      if (args.confirm !== true) {
        return {
          confirmationRequired: true,
          invite: { email, role, name: args.name || null, reportsTo: managerLabel },
          note: 'Nothing has been sent. Show the user the address and the role, say the invitation email goes out as soon as they confirm, and wait for a clear yes before calling invite_user again with confirm true.',
        };
      }

      const result = await invitationService.sendInvitation(user, { email, role, name: args.name, managerId });
      if (!result.success) return { error: result.message };

      return {
        invited: true,
        email,
        role,
        reportsTo: managerLabel,
        expiresAt: new Date(result.invitation.expiresAt).toISOString().slice(0, 10),
        note: 'The invitation email has been sent. They have 48 hours to accept it.',
      };
    },
  },

  delete_lead: {
    permission: can.deleteLead,                  // admin only, same as the web app
    schema: {
      name: 'delete_lead',
      description: "Permanently delete a lead. Deleting also removes that lead's opportunities, timeline entries and notifications, and cannot be undone. Call it once WITHOUT confirm to see what would go; the user must then say yes before you call it again with confirm true. Never pass confirm on the first call, and never delete more than the one lead the user named.",
      parameters: {
        type: 'object',
        properties: {
          leadId: { type: 'string', description: 'Exact id of the lead, taken from an earlier ambiguous match. Always prefer this when you have it.' },
          leadQuery: { type: 'string', description: 'Company or contact name of the lead to delete. Ignored when leadId is given.' },
          confirm: { type: 'boolean', description: 'Only true after the user has seen what will be deleted and has said yes.' },
        },
        required: [],
      },
    },
    async run(user, args) {
      // Picking the lead is separate from consenting to the delete: once they
      // have picked, the confirm step below still runs in full.
      const picked = await resolveLead(user, args, ' Never guess when deleting.');
      if (!picked.lead) return picked;
      const lead = picked.lead;

      // What else goes with it. Counted before asking, so the user is told the
      // real cost of the delete rather than a generic warning.
      const [opportunities, timeline] = await Promise.all([
        prisma.opportunity.count({ where: { leadId: lead.id } }),
        prisma.activityLog.count({ where: { leadId: lead.id } }),
      ]);

      if (args.confirm !== true) {
        return {
          confirmationRequired: true,
          lead: {
            company: lead.companyName,
            contact: lead.contactName,
            status: lead.status,
            owner: lead.assignedTo?.name || 'unassigned',
          },
          alsoDeleted: { opportunities, timelineEntries: timeline },
          note: 'Nothing has been deleted. Show the user exactly what would go, say it cannot be undone, and ask them to confirm. Only call delete_lead again with confirm true if they clearly say yes.',
        };
      }

      const result = await leadsService.deleteLead(lead.id, user);
      if (!result.success) return { error: result.message };

      return {
        deleted: true,
        lead: lead.companyName || lead.contactName,
        alsoDeleted: { opportunities, timelineEntries: timeline },
      };
    },
  },

  open_create_lead_form: {
    permission: can.createLead,
    schema: {
      name: 'open_create_lead_form',
      description: 'Open the New Lead form in Teams. Use whenever the user wants to add or create a lead, however they phrase it. Pass along anything they already told you.',
      parameters: {
        type: 'object',
        properties: {
          companyName: { type: 'string' },
          contactName: { type: 'string' },
          contactTitle: { type: 'string', description: "The contact's job title, e.g. VP of Engineering. Only applied when it matches one of the organisation's own designations." },
          contactEmail: { type: 'string' },
          contactPhone: { type: 'string' },
          location: { type: 'string', description: 'Where the company is. Matched against the organisation\'s own locations when it has any configured; otherwise taken as typed.' },
          keyword: { type: 'string', description: 'Product or technology the lead is about, e.g. NetSuite, SuiteCommerce' },
        },
      },
    },
    async run(user, args) {
      return { opened: true, prefilled: args, note: 'The form is now on screen. Tell the user briefly to fill it in; do not repeat the fields.' };
    },
  },

  // Layer 03 — retrieval. Offered only when RAG_ENABLED=true: with it off the
  // model is never told this exists, and runTool refuses it if asked anyway.
  // Deliberately absent from CANNOT below, so a deployment without retrieval
  // does not announce a capability it was never meant to have.
  search_notes: {
    permission: () => config.rag.enabled,
    schema: {
      name: 'search_notes',
      description: "Search what is WRITTEN on leads: call notes, the requirement in the customer's own words, AI summaries, activity outcomes. Use it for questions about wording or themes — \"who mentioned budget problems\", \"which leads asked about integration\" — and never for counts, dates or lists, which the other tools answer exactly. Results are ranked by similarity rather than filtered, so they are examples, not a complete set. Say so when you use them.",
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'What to look for, in the words the user used.' },
          limit: { type: 'integer', description: 'How many to return. Default 6.', minimum: 1, maximum: 20 },
        },
        required: ['query'],
      },
    },
    run: async (user, args) => {
      const query = String(args.query || '').trim();
      if (!query) return { error: 'Tell me what to look for.' };
      // Required here and not only in the schema: lazily, so a disabled
      // deployment never loads the embeddings client at all.
      const rag = require('./rag');
      return rag.search(user, query, { topK: args.limit });
    },
  },
};

/** Only the tools this user may actually use. */
function toolsFor(user) {
  return Object.entries(TOOLS)
    .filter(([, t]) => !t.permission || t.permission(user))
    .map(([, t]) => ({ type: 'function', function: t.schema }));
}

/**
 * Plain-language list of what this role cannot do here. Given to the model so
 * a missing tool reads as a settled fact rather than something to improvise
 * around — without it, it offers a variation it also cannot carry out.
 */
const CANNOT = {
  search_leads: 'look at leads',
  count_leads: 'count leads',
  list_people: 'list the people in the organisation',
  reassign_lead: 'change who a lead is assigned to — not to themselves, and not to anyone else',
  open_create_lead_form: 'create leads',
  delete_lead: 'delete leads',
  invite_user: 'invite people to LeadForge',
};

function unavailableFor(user) {
  return Object.entries(TOOLS)
    .filter(([, t]) => t.permission && !t.permission(user))
    .map(([name]) => CANNOT[name])
    .filter(Boolean);
}

/** Refuses anything not offered to this user, whatever the model asked for. */
async function runTool(user, name, args) {
  const tool = TOOLS[name];
  if (!tool) return { error: `No such tool: ${name}` };
  if (tool.permission && !tool.permission(user)) {
    return { error: `Not permitted for role ${user.role}. Tell the user plainly that this is not available to them.` };
  }
  return tool.run(user, args || {});
}

module.exports = { TOOLS, toolsFor, runTool, buildFilters, unavailableFor };
