/**
 * escapeHtml.js
 * For dropping a value someone else supplied into an HTML email body.
 *
 * The OTP and password-reset mails greet the reader by name, and that name
 * came from a registration form. Interpolated raw, a name is markup: it can
 * close the surrounding tag and add its own, which turns a mail the app sends
 * in its own voice into a mail an attacker partly wrote. The usual shape is a
 * link — "your account was locked, click here" — sitting under the real
 * sender, next to a real verification code, and the reader has no way to tell
 * which half is which.
 *
 * Mail clients mostly strip <script>, so this is not about running code. It is
 * about who gets to write the words.
 */

const HTML_ENTITIES = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/** escapeHtml(value) → the same text, safe to place inside an HTML element. */
function escapeHtml(value) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/[&<>"']/g, (c) => HTML_ENTITIES[c]);
}

module.exports = { escapeHtml };
