/**
 * Auth.js — operator-level API authorization.
 *
 * Every request carries an operator id and an access key. The key is issued
 * by the owner from the spreadsheet menu and shown once; only its SHA-256 hash
 * is stored (in Script Properties, which spreadsheet collaborators cannot see).
 * Spreadsheet sharing is never used as the authorization check.
 */

const OPERATOR_ID_RE_ = /^op_[a-f0-9]{16}$/;

function tokenPropertyKey_(operatorId) {
  return 'OPKEY_' + operatorId;
}

function hashToken_(token) {
  const bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, token, Utilities.Charset.UTF_8);
  return bytes.map((b) => ('0' + (b & 0xff).toString(16)).slice(-2)).join('');
}

function generateToken_() {
  return (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, '');
}

/** Creates (or replaces) an operator's access key. Returns the plain key once. */
function issueOperatorToken_(operatorId) {
  const token = generateToken_();
  PropertiesService.getScriptProperties().setProperty(tokenPropertyKey_(operatorId), hashToken_(token));
  return token;
}

function revokeOperatorToken_(operatorId) {
  PropertiesService.getScriptProperties().deleteProperty(tokenPropertyKey_(operatorId));
}

function constantTimeEquals_(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * Validates the caller. Returns the operator row, or throws UNAUTHORIZED /
 * FORBIDDEN. Messages stay generic so they don't reveal which part was wrong.
 */
function authenticate_(req) {
  const operatorId = req.operatorId;
  const token = req.token;
  const unauthorized = new ApiError('UNAUTHORIZED', 'The operator ID or access key is not valid. Check the extension settings.');
  if (typeof operatorId !== 'string' || !OPERATOR_ID_RE_.test(operatorId)) throw unauthorized;
  if (typeof token !== 'string' || token.length < 32 || token.length > 128) throw unauthorized;

  const stored = PropertiesService.getScriptProperties().getProperty(tokenPropertyKey_(operatorId));
  if (!stored || !constantTimeEquals_(stored, hashToken_(token))) throw unauthorized;

  const op = new Table(SHEETS.OPERATORS).find((r) => r.operator_id === operatorId);
  if (!op) throw unauthorized;
  if (op.status !== 'ACTIVE') {
    throw new ApiError('FORBIDDEN', 'This operator has been disabled by the project owner.');
  }
  return op;
}
