/**
 * history.store.js
 * Where a Teams conversation's recent turns live between messages.
 *
 * Redis when REDIS_URL is set — docker-compose always sets it — and an
 * in-process Map otherwise, which keeps local development working with no
 * Redis running. The difference matters for two reasons:
 *
 *   - a Map is lost on restart, so every deploy drops everyone mid-sentence
 *     and the next message is answered with no idea what came before;
 *   - a Map is per-process, so the moment a second backend replica exists the
 *     same person gets a different history depending on which one answers.
 *
 * Redis is never allowed to break a turn: utils/redisGuard puts a deadline on
 * every call and stands down after a failure, and anything it cannot deliver
 * falls back to the Map. Losing context is an annoyance; failing to answer is
 * an outage.
 */

const config = require('../../config');
const logger = require('../../utils/logger');
const guard = require('../../utils/redisGuard');

const PREFIX = 'teams:history:';
const TTL_SECONDS = 30 * 60;   // sliding: refreshed on every save
const MEMORY_MAX = 300;        // conversations held in the fallback Map

const usingRedis = () => Boolean(config.redis.url);

/** Tells "Redis said nothing" apart from "Redis could not be asked". */
const UNREACHABLE = Symbol('redis-unreachable');

// ── in-process fallback ─────────────────────────────────────────────────────
const MEMORY = new Map();

function memoryLoad(key) {
  const hit = MEMORY.get(key);
  if (!hit || Date.now() - hit.at > TTL_SECONDS * 1000) { MEMORY.delete(key); return []; }
  return hit.messages;
}

function memorySave(key, messages) {
  MEMORY.set(key, { messages, at: Date.now() });
  if (MEMORY.size > MEMORY_MAX) {
    const cutoff = Date.now() - TTL_SECONDS * 1000;
    for (const [k, v] of MEMORY) if (v.at < cutoff) MEMORY.delete(k);
  }
}

// ── public API ──────────────────────────────────────────────────────────────

/**
 * load(key) → messages[]
 * Always resolves. An unreachable Redis reads from memory; a corrupt entry
 * reads as empty, which costs the user their context but never their answer.
 */
async function load(key) {
  if (!key) return [];
  if (!usingRedis()) return memoryLoad(key);

  const raw = await guard.run('history.load', (r) => r.get(PREFIX + key), { fallback: UNREACHABLE });
  if (raw === UNREACHABLE) return memoryLoad(key);
  if (!raw) return [];

  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    logger.warn('Teams history unreadable, starting fresh', { key });
    return [];
  }
}

/**
 * save(key, messages)
 * Writes with a fresh TTL, so a conversation stays alive as long as it is
 * being used and expires on its own once it is not.
 */
async function save(key, messages) {
  if (!key) return;
  if (!usingRedis()) return memorySave(key, messages);

  const ok = await guard.run(
    'history.save',
    (r) => r.set(PREFIX + key, JSON.stringify(messages), 'EX', TTL_SECONDS),
    { fallback: UNREACHABLE },
  );
  if (ok === UNREACHABLE) memorySave(key, messages);
}

/** forget(key) — "reset". Clears both stores: whichever holds it, it goes. */
async function forget(key) {
  if (!key) return;
  MEMORY.delete(key);
  if (!usingRedis()) return;
  await guard.run('history.forget', (r) => r.del(PREFIX + key));
}

/** For logging at boot and for tests. */
const describe = () => (usingRedis() ? 'redis' : 'memory');

module.exports = { load, save, forget, describe, TTL_SECONDS };
