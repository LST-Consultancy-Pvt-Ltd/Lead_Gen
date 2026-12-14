/**
 * router.js — layer 07, the router half.
 *
 * Most of what people ask a CRM bot is small: "my leads", "how many this
 * month", "thanks". A few things are not: comparisons, trends, anything that
 * has already taken two rounds of tools to pin down. Sending both to the same
 * model means either overpaying for the first kind or under-answering the
 * second.
 *
 * The rule is deliberately a rule and not a model call — a classifier that
 * costs a request to decide which request to make is a poor trade at this
 * volume, and a heuristic you can read is one you can argue with when it gets
 * something wrong. Every decision is logged with the reason that drove it.
 *
 * With AI_ROUTER_ENABLED unset this file still runs, but it always returns
 * config.openai.model and makes exactly one attempt, which is what the bot
 * did before it existed.
 */

const config = require('../../config');
const logger = require('../../utils/logger');

/** Asking for something to be worked out, rather than looked up. */
const ANALYTICAL = /\b(compare|comparison|versus|vs\.?|trend|trends|forecast|project(?:ion)?|analys[ei]|analyz|why|breakdown|break down|correlat|pattern|insight|recommend|strategy|across|over time|month[- ]on[- ]month|year[- ]on[- ]year)\b/i;

const LONG_QUESTION = 180;   // characters; past this it is rarely a lookup
const STEP_ESCALATE = 2;     // tool rounds already spent on this question

/**
 * choose(text, step) → { tier, model, why }
 * Pure, so the reasoning can be tested without touching the network.
 */
function choose(text, step = 0) {
  if (!config.router.enabled) {
    return { tier: 'default', model: config.openai.model, why: 'router disabled' };
  }

  const q = String(text || '');

  if (step >= STEP_ESCALATE) {
    return { tier: 'deep', model: config.openai.models.deep, why: `${step} tool rounds already` };
  }
  if (ANALYTICAL.test(q)) {
    return { tier: 'deep', model: config.openai.models.deep, why: 'analytical phrasing' };
  }
  if (q.length > LONG_QUESTION) {
    return { tier: 'deep', model: config.openai.models.deep, why: `long question (${q.length} chars)` };
  }
  return { tier: 'fast', model: config.openai.models.fast, why: 'lookup' };
}

/** Worth trying the other model for. A bad request will fail again identically. */
function isRetryable(err) {
  const status = err?.status ?? err?.response?.status;
  if (status === 429) return true;
  if (typeof status === 'number' && status >= 500) return true;
  return ['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN'].includes(err?.code);
}

/**
 * complete(ai, params, { text, step }) → { res, model }
 *
 * Picks the model, calls it, and on a failure that another model might survive
 * tries the other tier once. Routing disabled means one attempt, as before.
 */
async function complete(ai, params, { text, step = 0 } = {}) {
  const first = choose(text, step);

  try {
    const res = await ai.chat.completions.create({ ...params, model: first.model });
    logger.info('Teams model routed', { model: first.model, tier: first.tier, why: first.why, step });
    return { res, model: first.model };
  } catch (err) {
    if (!config.router.enabled || !isRetryable(err)) throw err;

    const other = first.tier === 'deep' ? config.openai.models.fast : config.openai.models.deep;
    if (other === first.model) throw err;

    logger.warn('Teams model failed, trying the other tier', {
      failed: first.model, falling_back_to: other, err: err.message,
    });
    const res = await ai.chat.completions.create({ ...params, model: other });
    logger.info('Teams model routed', { model: other, tier: 'fallback', why: 'first choice failed', step });
    return { res, model: other };
  }
}

const describe = () =>
  (config.router.enabled ? `on (fast=${config.openai.models.fast}, deep=${config.openai.models.deep})` : 'off');

module.exports = { choose, complete, isRetryable, describe };
