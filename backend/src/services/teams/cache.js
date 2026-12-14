/**
 * cache.js — layer 07, the cache half.
 *
 * CRM data moves all day, so caching an answer about it is a way to tell
 * somebody a confident lie. This cache is therefore deliberately timid, and
 * the rules are worth stating plainly:
 *
 *   - Nothing is cached unless AI_CACHE_ENABLED=true. Off is the default.
 *   - A key always includes the user id. Two people asking the same words are
 *     entitled to different answers, because the tools scope every query to
 *     what that person may see. Sharing an entry between users would be a
 *     data leak, not a saving.
 *   - Only read-only tools are cached, and only for a minute. A write is never
 *     cached, and a write by this user clears their whole cached set, so
 *     "add a lead" is never followed by a stale count.
 *   - A full answer is cached only when the model used no tools at all —
 *     greetings, "what can you do", small talk. Those cannot go stale.
 *
 * What is left is a cache that saves money on repetition without ever being
 * the reason a number is wrong.
 */

const crypto = require('crypto');
const config = require('../../config');
const logger = require('../../utils/logger');
const guard = require('../../utils/redisGuard');

const PREFIX = 'teams:cache:';
const enabled = () => config.aiCache.enabled && Boolean(config.redis.url);

/** Tools that only look. Anything absent from this set is never cached. */
const READ_ONLY = new Set(['search_leads', 'count_leads', 'list_people']);

/** Tools that change something, and so invalidate what this user had cached. */
const MUTATING = new Set(['update_lead', 'reassign_lead', 'delete_lead', 'invite_user', 'open_create_lead_form']);

const hash = (s) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 16);

/** Same question asked twice should hit, whatever the spacing or case. */
const normalise = (text) => String(text || '').trim().toLowerCase().replace(/\s+/g, ' ');

const answerKey = (user, text) => `${PREFIX}ans:${user.id}:${hash(user.role + '|' + normalise(text))}`;
const toolKey = (user, name, args) => `${PREFIX}tool:${user.id}:${name}:${hash(JSON.stringify(args || {}))}`;
const userTag = (user) => `${PREFIX}tool:${user.id}:*`;

// ── answers ─────────────────────────────────────────────────────────────────

async function getAnswer(user, text) {
  if (!enabled()) return null;
  const raw = await guard.run('cache.getAnswer', (r) => r.get(answerKey(user, text)));
  if (!raw) return null;
  try {
    const hit = JSON.parse(raw);
    logger.info('Teams cache hit', { userId: user.id, kind: 'answer' });
    return hit;
  } catch { return null; }
}

/**
 * Only called for a turn that used no tools. `showForm` is deliberately not
 * stored: a cached answer must never re-open a form the user did not ask for.
 */
async function setAnswer(user, text, value) {
  if (!enabled()) return;
  await guard.run('cache.setAnswer', (r) =>
    r.set(answerKey(user, text), JSON.stringify({ text: value.text }), 'EX', config.aiCache.answerTtl));
}

// ── tool results ────────────────────────────────────────────────────────────

const isCacheable = (name) => READ_ONLY.has(name);

async function getTool(user, name, args) {
  if (!enabled() || !isCacheable(name)) return null;
  const raw = await guard.run('cache.getTool', (r) => r.get(toolKey(user, name, args)));
  if (!raw) return null;
  try {
    logger.info('Teams cache hit', { userId: user.id, kind: 'tool', tool: name });
    return JSON.parse(raw);
  } catch { return null; }
}

async function setTool(user, name, args, result) {
  if (!enabled() || !isCacheable(name)) return;
  if (result && result.error) return;              // never cache a failure
  await guard.run('cache.setTool', (r) =>
    r.set(toolKey(user, name, args), JSON.stringify(result), 'EX', config.aiCache.toolTtl));
}

/**
 * The user changed something, so everything they had cached is suspect.
 * Scanned rather than tracked: a user's cached set is a handful of keys, and
 * SCAN keeps this honest without a second index to keep in step.
 */
async function invalidate(user) {
  if (!enabled()) return;
  await guard.run('cache.invalidate', async (r) => {
    const pattern = userTag(user);
    let cursor = '0';
    const doomed = [];
    do {
      const [next, keys] = await r.scan(cursor, 'MATCH', pattern, 'COUNT', 100);
      cursor = next;
      doomed.push(...keys);
    } while (cursor !== '0');

    // Their cached small-talk answers are unaffected by a data change, but a
    // single clear is easier to reason about than two rules.
    const answers = await r.keys(`${PREFIX}ans:${user.id}:*`);
    doomed.push(...answers);

    if (doomed.length) {
      await r.del(...doomed);
      logger.info('Teams cache invalidated', { userId: user.id, keys: doomed.length });
    }
  }, { timeoutMs: 1000 });
}

const shouldInvalidate = (name) => MUTATING.has(name);
const describe = () => (enabled() ? 'on' : 'off');

module.exports = { getAnswer, setAnswer, getTool, setTool, invalidate, shouldInvalidate, isCacheable, describe };
