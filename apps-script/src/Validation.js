/**
 * Validation.js — errors and input validation shared by every endpoint.
 */

class ApiError extends Error {
  /**
   * @param {string} code    Stable machine-readable code the extension switches on.
   * @param {string} message Plain-language message safe to show to operators.
   * @param {Object=} details Optional extra data.
   */
  constructor(code, message, details) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.details = details;
  }
}

const USERNAME_RE_ = /^[a-z0-9._]{1,30}$/;
const CLIENT_ID_RE_ = /^[A-Za-z0-9_-]{8,64}$/;

/**
 * Normalizes an Instagram username. Accepts "name", "@name" or a profile URL.
 * Returns null when the value is not a valid username.
 */
function normalizeUsername_(value) {
  if (value === null || value === undefined) return null;
  let s = String(value).trim().toLowerCase();
  const m = s.match(/^(?:https?:\/\/)?(?:www\.)?instagram\.com\/([^/?#]+)/);
  if (m) s = m[1];
  if (s.charAt(0) === '@') s = s.slice(1);
  if (!USERNAME_RE_.test(s)) return null;
  if (s.charAt(0) === '.' || s.slice(-1) === '.' || s.indexOf('..') !== -1) return null;
  return s;
}

function requireUsername_(value, field) {
  const u = normalizeUsername_(value);
  if (!u) throw new ApiError('BAD_REQUEST', `"${field}" is not a valid Instagram username.`);
  return u;
}

function requireId_(value, field) {
  if (typeof value !== 'string' || !CLIENT_ID_RE_.test(value)) {
    throw new ApiError('BAD_REQUEST', `"${field}" is missing or not a valid id.`);
  }
  return value;
}

function optionalId_(value, field) {
  if (value === undefined || value === null || value === '') return '';
  return requireId_(value, field);
}

function requireEnum_(value, allowed, field) {
  if (typeof value !== 'string' || allowed.indexOf(value) === -1) {
    throw new ApiError('BAD_REQUEST', `"${field}" must be one of: ${allowed.join(', ')}.`);
  }
  return value;
}

/**
 * Makes free text safe to store in a cell: trims, caps length, strips control
 * characters and neutralizes formula injection (=, +, -, @ at the start).
 */
function sanitizeText_(value, maxLen) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new ApiError('BAD_REQUEST', 'Text fields must be strings.');
  let s = value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, maxLen || 500);
  if (/^[=+\-@]/.test(s)) s = "'" + s;
  return s;
}

/** Parses an ISO timestamp (or Date) to epoch ms. NaN when invalid. */
/** True for a Date from any source (a sheet cell, another script context). */
function isDate_(value) {
  return Object.prototype.toString.call(value) === '[object Date]';
}

function parseTime_(value) {
  if (isDate_(value)) return value.getTime();
  if (typeof value !== 'string' || !value) return NaN;
  return Date.parse(value);
}

/**
 * Uses a client-provided timestamp when it is plausible, otherwise server time.
 * Lets offline records keep the time the operator actually did the work.
 */
function clientTimeOrNow_(value, nowMs) {
  const t = parseTime_(value);
  if (isNaN(t) || t > nowMs + MAX_CLOCK_SKEW_MS || t < nowMs - MAX_BACKDATE_MS) {
    return new Date(nowMs).toISOString();
  }
  return new Date(t).toISOString();
}

function newId_(prefix) {
  return prefix + Utilities.getUuid().replace(/-/g, '').slice(0, 16);
}
