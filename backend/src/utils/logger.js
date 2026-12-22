const winston = require('winston');
const config = require('../config');
const { redactDeep } = require('./redact');

/**
 * Last line of defence before anything reaches a log file.
 *
 * Access tokens used to arrive here inside morgan's request line, because the
 * SSE endpoint takes one as a query parameter. The morgan token is redacted at
 * source now, but a credential can reach a log by many other routes — a
 * Referer header, an error message quoting a URL, a future `logger.info(req.url)`
 * — and a log file is forever. So everything written is scrubbed, whatever
 * wrote it.
 */
const redact = winston.format((info) => {
  // winston's own `info` is mutated in place: it carries Symbol keys that a
  // plain copy would lose. Everything hanging off it is replaced with a
  // redacted copy instead, so the caller's objects are never altered.
  for (const key of Object.keys(info)) {
    const clean = redactDeep(info[key]);
    if (clean !== info[key]) info[key] = clean;
  }
  return info;
});

const logger = winston.createLogger({
  level: config.env === 'production' ? 'info' : 'debug',
  format: winston.format.combine(
    winston.format.timestamp(),
    winston.format.errors({ stack: true }),
    redact(),
    config.env === 'production'
      ? winston.format.json()
      : winston.format.combine(
          winston.format.colorize(),
          winston.format.printf(({ timestamp, level, message, ...meta }) => {
            return `${timestamp} [${level}]: ${message} ${Object.keys(meta).length ? JSON.stringify(meta) : ''}`;
          })
        )
  ),
  transports: [
    new winston.transports.Console(),
    ...(config.env === 'production'
      ? [
          new winston.transports.File({ filename: 'logs/error.log', level: 'error' }),
          new winston.transports.File({ filename: 'logs/combined.log' }),
        ]
      : []),
  ],
});

module.exports = logger;
