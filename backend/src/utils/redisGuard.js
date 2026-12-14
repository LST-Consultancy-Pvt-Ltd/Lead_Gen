/**
 * redisGuard.js
 * Redis, but never at the cost of a reply.
 *
 * Everything the assistant keeps in Redis — conversation history, cached
 * answers, the retrieval index — is an optimisation. None of it is worth
 * making a user wait on, and none of it is worth an error if Redis is having
 * a bad day. So every call goes through here:
 *
 *   - a deadline, because ioredis queues commands while it reconnects and a
 *     queued command waits as long as the outage lasts;
 *   - a cooldown, because a Redis that just failed will almost certainly fail
 *     again on the next message, and paying the deadline every turn is worse
 *     than simply not asking for a while.
 *
 * Callers get a value or they get the fallback. They never get an exception.
 */

const logger = require('./logger');
const { getRedis } = require('./redis');

const DEFAULT_TIMEOUT_MS = 500;
const COOLDOWN_MS = 30 * 1000;

let coolingUntil = 0;

/** True when it is worth trying Redis at all. */
const ready = () => Date.now() >= coolingUntil;

/** Stand down for a while. Logged once per cooldown, not once per call. */
function degrade(op, err) {
  if (Date.now() >= coolingUntil) {
    logger.warn('Redis unavailable, degrading', { op, err: err.message, forMs: COOLDOWN_MS });
  }
  coolingUntil = Date.now() + COOLDOWN_MS;
}

function withDeadline(promise, ms) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`redis timeout after ${ms}ms`)), ms);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

/**
 * run(op, fn, { fallback, timeoutMs }) → fn's value, or fallback
 *
 * `op` is only a label for the log. `fn` receives the client.
 */
async function run(op, fn, { fallback = null, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (!ready()) return fallback;
  try {
    return await withDeadline(Promise.resolve(fn(getRedis())), timeoutMs);
  } catch (err) {
    degrade(op, err);
    return fallback;
  }
}

/** Visible for tests, so a suite can start from a known state. */
function resetCooldown() { coolingUntil = 0; }

module.exports = { run, ready, resetCooldown, COOLDOWN_MS, DEFAULT_TIMEOUT_MS };
