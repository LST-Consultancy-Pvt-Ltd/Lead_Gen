/**
 * smtpTransport.js
 * One place that builds the SMTP transport, so its TLS settings cannot drift.
 *
 * Three call sites used to create their own transport, each passing
 * `rejectUnauthorized: false`. That switch turns off certificate validation
 * altogether: the client then accepts any certificate the other end offers,
 * which is exactly what a machine sitting between the app and the mail server
 * needs in order to read the traffic. Everything this app sends over SMTP is
 * a credential of some kind — a login OTP, a password-reset code, an
 * invitation link that creates an account — so that traffic is worth reading.
 *
 * Validation is on by default here.
 *
 * EMAIL_TLS_INSECURE=true turns it back off. It exists because a mail server
 * with a self-signed or mismatched certificate is a real situation, and the
 * alternative — every OTP silently failing to send the moment this is
 * deployed — is worse than a documented, noisy opt-out. It logs a warning
 * every time a transport is built, so nobody discovers it years later.
 */

const nodemailer = require('nodemailer');
const logger = require('./logger');

const INSECURE = process.env.EMAIL_TLS_INSECURE === 'true';

function buildSmtpTransport() {
  const host = process.env.EMAIL_SERVER_HOST;

  if (INSECURE) {
    logger.warn(
      'SMTP certificate validation is DISABLED (EMAIL_TLS_INSECURE=true). ' +
        'OTPs, password-reset codes and invitation links are being sent over a ' +
        'connection that cannot be trusted. Fix the mail server certificate and ' +
        'remove this setting.',
      { host },
    );
  }

  return nodemailer.createTransport({
    host,
    port: Number(process.env.EMAIL_SERVER_PORT),
    secure: process.env.EMAIL_SERVER_SECURE === 'true',
    auth: {
      user: process.env.EMAIL_SERVER_USER,
      pass: process.env.EMAIL_SERVER_PASSWORD,
    },
    family: 4, // force IPv4 — fixes connect timeouts on some hosts
    tls: {
      rejectUnauthorized: !INSECURE,
      servername: host,
    },
    // Without these a dead mail server holds the request open until the
    // browser gives up. One of the three transports had no timeouts at all.
    connectionTimeout: 30000,
    greetingTimeout: 30000,
    socketTimeout: 60000,
  });
}

module.exports = { buildSmtpTransport, SMTP_TLS_INSECURE: INSECURE };
