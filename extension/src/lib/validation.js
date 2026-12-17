// Input validation used by the options page, popup and service worker.

const USERNAME_RE = /^[a-z0-9._]{1,30}$/;
const API_URL_RE = /^https:\/\/script\.google\.com\/(?:a\/macros\/[A-Za-z0-9.-]+|macros)\/s\/[A-Za-z0-9_-]{20,}\/exec$/;
const OPERATOR_ID_RE = /^op_[a-f0-9]{16}$/;
const TOKEN_RE = /^[A-Za-z0-9]{32,128}$/;

/** "name", "@name" or an instagram.com profile URL -> "name"; null when invalid. */
export function normalizeUsername(value) {
  if (value === null || value === undefined) return null;
  let s = String(value).trim().toLowerCase();
  const m = s.match(/^(?:https?:\/\/)?(?:www\.)?instagram\.com\/([^/?#]+)/);
  if (m) s = m[1];
  if (s.startsWith('@')) s = s.slice(1);
  if (!USERNAME_RE.test(s)) return null;
  if (s.startsWith('.') || s.endsWith('.') || s.includes('..')) return null;
  return s;
}

export function isValidApiUrl(url) {
  return typeof url === 'string' && API_URL_RE.test(url.trim());
}

export function isValidOperatorId(id) {
  return typeof id === 'string' && OPERATOR_ID_RE.test(id.trim());
}

export function isValidToken(token) {
  return typeof token === 'string' && TOKEN_RE.test(token.trim());
}

export function clampInt(value, min, max, fallback) {
  const n = parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/**
 * Validates operator settings. Returns { config, errors } where errors maps
 * field -> plain-language message.
 */
export function validateConfig(input, previous) {
  const errors = {};
  const apiUrl = String(input.apiUrl || '').trim();
  const operatorId = String(input.operatorId || '').trim();
  // A blank key field keeps the saved key, so operators never have to see it again.
  const token = String(input.token || '').trim() || (previous && previous.token) || '';
  if (!isValidApiUrl(apiUrl)) errors.apiUrl = 'Paste the Web App URL from the project owner. It starts with https://script.google.com/ and ends with /exec.';
  if (!isValidOperatorId(operatorId)) errors.operatorId = 'The operator ID looks like op_ followed by 16 letters and numbers.';
  if (!isValidToken(token)) errors.token = 'Paste the access key the project owner gave you.';
  const config = {
    apiUrl,
    operatorId,
    token,
    dailyGoal: clampInt(input.dailyGoal, 1, 500, 20),
    syncIntervalMinutes: clampInt(input.syncIntervalMinutes, 1, 60, 5),
  };
  return { config, errors };
}

export function isConfigured(config) {
  return !!config && isValidApiUrl(config.apiUrl) && isValidOperatorId(config.operatorId) && isValidToken(config.token);
}

/**
 * Parses an operator config file (see config/operator-config.example.json).
 * Accepts "accessKey" or "token" for the key.
 */
export function parseConfigFile(text) {
  let obj;
  try {
    obj = JSON.parse(text);
  } catch {
    throw new Error('That file is not valid JSON.');
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('That file does not contain settings.');
  return {
    apiUrl: obj.apiUrl || '',
    operatorId: obj.operatorId || '',
    token: obj.accessKey || obj.token || '',
    dailyGoal: obj.dailyGoal,
    syncIntervalMinutes: obj.syncIntervalMinutes,
  };
}
