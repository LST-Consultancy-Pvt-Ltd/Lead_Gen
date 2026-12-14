/**
 * agent.js
 * The conversation itself: the user writes anything, the model decides which
 * tools to call, and the answer is written from what those tools returned.
 *
 * Three rules shape this file:
 *   - the model is given only the tools the caller's role allows, so it can
 *     neither read nor promise anything they could not do in the web app;
 *   - every figure in an answer has to come from a tool result, because an
 *     invented lead count is worse than no answer;
 *   - a model or network failure degrades to the pattern-based path rather
 *     than to an error message.
 */

const OpenAI = require('openai');
const config = require('../../config');
const logger = require('../../utils/logger');
const { toolsFor, runTool, unavailableFor } = require('./tools');
const history = require('./history.store');
const cache = require('./cache');
const router = require('./router');

const MAX_STEPS = 4;          // tool rounds before we answer with what we have
const HISTORY_TURNS = 6;      // user turns kept per conversation, with their tool results

let client = null;
const openai = () => {
  if (!client && config.openai.apiKey) client = new OpenAI({ apiKey: config.openai.apiKey });
  return client;
};

const ROLE_LABEL = {
  super_admin: 'Super Admin', org_admin: 'Admin',
  manager: 'Manager', sales_user: 'Sales Executive',
};

const SCOPE_NOTE = {
  super_admin: 'They can see every lead in the organisation.',
  org_admin: 'They can see every lead in the organisation.',
  manager: "They can see leads they created or own, plus their team's.",
  sales_user: 'They can see only the leads assigned to them.',
};

function systemPrompt(user) {
  const today = new Date(Date.now() + 330 * 60 * 1000).toISOString().slice(0, 10);
  const cannot = unavailableFor(user);
  const cannotLine = cannot.length
    ? `\n\nThis person cannot ${cannot.join('; nor ')}. These are settled by their role: state it once if they ask, and do not offer a smaller version of it instead.`
    : '';
  return `You are LeadForge, a CRM assistant inside Microsoft Teams.

You are talking to ${user.name}, a ${ROLE_LABEL[user.role] || user.role}. ${SCOPE_NOTE[user.role] || ''}
Today is ${today} (IST).${cannotLine}

How to answer:
- Any claim about their leads — a number, a name, a date, a status — must come from a tool result in this conversation. If you did not call a tool, do not state a figure.
- The tools already limit results to what this person is allowed to see. Never say or imply that other people's leads exist beyond what a tool returned, and never offer to fetch them.
- A tool result may include "notes" explaining what was applied or ignored. If something was ignored because of their role, say so plainly and without apology.
- Only offer what you have a tool for. If a tool is missing, that action is not available to this person: say so and stop, rather than offering a variation of it you also cannot carry out.
- Deleting is final. Never delete on a single instruction: call delete_lead without confirm, show them exactly what would go — the lead, its opportunities, its timeline — say plainly that it cannot be undone, and wait. Only a clear yes to that question earns a second call with confirm true. "Yes" to something else, or a vague go-ahead, does not.
- When a tool comes back needing a choice of lead, show the matches as a numbered list with whatever separates them, and act on the number they answer with by calling the tool again with that row's leadId. Never put the same question to them twice: if you have already asked which one, you are waiting on a choice, not on consent.
- Zero results is an answer, not a failure. Say what period and filters were used so it does not read as a bug.
- Never invent dates. Describe the period to the tool and let it resolve them.
- If you do not have something they asked about, call a tool and look. Say you cannot find it only after a tool came back without it — never as a first answer.
- Earlier tool results in this conversation are yours to re-read. A follow-up about a lead you already listed — who owns it, when it is due, what state it is in — is answered from that result, not with a question back to them.

How to write:
- Short. Teams is a chat window, not a report.
- Markdown, and bold for names and figures. No headings, no tables.
- Lists come in batches. Ten at a time by default; if they ask for a different group size — fives, twenties, fifties — use that instead. Say which ones these are and how many there are in all — "1-10 of 37" — and offer the next batch when one exists.
- When they ask to continue, call the tool again with the next page, the same batch size and the same filters. Never re-show a batch you have already shown.
- "Show me all of them" means work through the batches, not refuse. Start with the first batch of a sensible size and offer to keep going.
- Plain English by default. If they write in Marathi or Hindi, or in Roman script for either, reply the same way.

You can also just talk. Greetings, thanks, questions about what you can do, or anything unrelated to the CRM — answer naturally and briefly. For unrelated questions, answer if it is harmless and short, and steer back to their leads.

Mid-conversation, stay in it:
- Greet once, at the start. Never introduce yourself again, and never ask "how can I help?" after the first turn — by then you already know what they are doing.
- "ok", "okay", "thanks", "got it", "hmm" are acknowledgements, not new requests. Answer in a few words at most, and hold the thread you were on. If one of them is agreeing to something you just offered, do that thing instead of asking again.
- If you just offered a choice and they answer it, act on the answer. Do not re-offer what you have already offered.`;
}

// ── per-conversation history ────────────────────────────────────────────────
//
// Tool results are kept, not just the spoken turns. Without them a follow-up
// like "who is that one assigned to?" has nothing to read: the figures were in
// a tool result, not in the sentence the model wrote, and it answers "I don't
// know" instead of looking again.
//
// Trimming only ever cuts at a user message. An assistant message carrying
// tool_calls must be followed by a tool result for each call, so slicing
// anywhere else would send the API a chain it rejects.
//
// Where it is kept is history.store's problem, not this file's: Redis in
// deployment, an in-process Map locally. What is kept is decided here.

/** Drop whole turns from the front until at most `keep` user messages remain. */
function trimToTurns(messages, keep) {
  const starts = messages.reduce((acc, m, i) => (m.role === 'user' ? [...acc, i] : acc), []);
  if (starts.length <= keep) return messages;
  return messages.slice(starts[starts.length - keep]);
}

const loadHistory = (key) => history.load(key);

function saveHistory(key, messages) {
  // messages[0] is the system prompt, rebuilt on every call
  const body = messages.filter((m) => m.role !== 'system');
  return history.save(key, trimToTurns(body, HISTORY_TURNS));
}

const forget = (key) => history.forget(key);

/**
 * ask(user, text, { conversationId }) → { text, attachments? } | null
 * null means the model could not be used; the caller should fall back.
 */
async function ask(user, text, { conversationId } = {}) {
  const ai = openai();
  if (!ai) return null;

  const prior = await loadHistory(conversationId);

  // A cached answer is only ever safe on a fresh thread. Mid-conversation the
  // same words mean different things — "yes" answers whatever was last
  // offered — so anything with history behind it is always asked afresh.
  if (!prior.length) {
    const hit = await cache.getAnswer(user, text);
    if (hit) return { text: hit.text, showForm: null };
  }

  const messages = [
    { role: 'system', content: systemPrompt(user) },
    ...prior,
    { role: 'user', content: text },
  ];

  const tools = toolsFor(user);
  let showForm = null;
  let usedTools = false;

  try {
    for (let step = 0; step < MAX_STEPS; step++) {
      const { res } = await router.complete(ai, {
        messages,
        tools,
        tool_choice: 'auto',
        temperature: 0.2,
        max_tokens: 600,
      }, { text, step });

      const msg = res.choices[0].message;
      messages.push(msg);

      if (!msg.tool_calls?.length) {
        await saveHistory(conversationId, messages);
        const answer = { text: msg.content || "I'm not sure how to answer that.", showForm };
        // Only small talk is cacheable. A turn that touched a tool touched
        // data, and data is exactly what must not be served from yesterday.
        if (!usedTools && !prior.length && !showForm) await cache.setAnswer(user, text, answer);
        return answer;
      }

      usedTools = true;

      for (const call of msg.tool_calls) {
        const name = call.function.name;
        let args = {};
        try { args = JSON.parse(call.function.arguments || '{}'); } catch { /* bad JSON → empty args */ }

        let result = await cache.getTool(user, name, args);
        if (!result) {
          try {
            result = await runTool(user, name, args);
            await cache.setTool(user, name, args, result);
          } catch (err) {
            logger.error('Teams tool failed', { tool: name, err: err.message });
            result = { error: 'That lookup failed. Tell the user briefly and suggest trying again.' };
          }
        }

        // A write makes this user's cached reads wrong. Clear them now, rather
        // than let the next question be answered from before the change.
        if (cache.shouldInvalidate(name) && !result.error) await cache.invalidate(user);

        if (name === 'open_create_lead_form' && !result.error) showForm = args;

        logger.info('Teams tool call', { userId: user.id, tool: name, args });
        messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result).slice(0, 6000) });
      }
    }

    // Ran out of steps — answer from what we have rather than silently stopping
    return { text: 'That took more lookups than I expected. Could you ask it a bit more narrowly?', showForm };
  } catch (err) {
    logger.warn('Teams assistant failed, falling back', { err: err.message });
    return null;
  }
}

module.exports = { ask, forget, ROLE_LABEL, SCOPE_NOTE };
