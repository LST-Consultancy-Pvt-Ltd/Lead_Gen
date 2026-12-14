const Redis = require('ioredis');
const config = require('../config');
const logger = require('./logger');

let redis;

function getRedis() {
  if (!redis) {
    redis = new Redis(config.redis.url || {
      host: 'localhost',
      port: 6379,
      password: config.redis.password,
      retryStrategy: (times) => Math.min(times * 50, 2000),
    });
    // A refused connection retries for as long as the process lives, so the
    // error fires every couple of seconds. Logged in full the first time and
    // then at most once a minute, because an unreachable Redis should be one
    // visible line in the log, not a wall that buries everything else.
    let lastErrorLoggedAt = 0;
    let down = false;

    redis.on('connect', () => {
      logger.info(down ? 'Redis reconnected' : 'Redis connected');
      down = false;
      lastErrorLoggedAt = 0;
    });

    redis.on('error', (err) => {
      down = true;
      if (Date.now() - lastErrorLoggedAt < 60 * 1000) return;
      lastErrorLoggedAt = Date.now();
      logger.error('Redis error', { err: err.message, note: 'further errors suppressed for 60s' });
    });
  }
  return redis;
}

module.exports = { getRedis };
