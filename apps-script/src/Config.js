/**
 * Config.js — constants and script-level configuration.
 *
 * All Apps Script files share one global scope, so names here are visible to
 * every other file. Private helpers end in an underscore (Apps Script hides
 * those from the "Run" menu and from google.script.run).
 */

const API_VERSION = '1';

const SHEETS = {
  OPERATORS: 'Operators',
  ACCOUNTS: 'InstagramAccounts',
  TARGETS: 'Targets',
  ACTIVITY: 'ActivityLog',
};

const HEADERS = {
  Operators: ['operator_id', 'operator_name', 'status', 'created_at', 'updated_at'],
  InstagramAccounts: ['account_id', 'operator_id', 'username', 'status', 'created_at', 'updated_at'],
  Targets: ['target_id', 'username', 'status', 'claimed_by', 'claimed_at', 'claim_expires_at', 'updated_at'],
  ActivityLog: [
    'activity_id', 'operator_id', 'account_id', 'target_id',
    'activity_type', 'activity_status', 'created_at', 'notes',
  ],
};

const OPERATOR_STATUSES = ['ACTIVE', 'DISABLED'];
const ACCOUNT_STATUSES = ['ACTIVE', 'PAUSED', 'REMOVED'];
const TARGET_STATUSES = ['PENDING', 'CLAIMED', 'FOLLOWED', 'SKIPPED', 'ERROR'];
const FINAL_TARGET_STATUSES = ['FOLLOWED', 'SKIPPED', 'ERROR'];

/** What the operator did. */
const ACTIVITY_TYPES = ['FOLLOW', 'SKIP', 'FLAG_ERROR', 'OTHER'];

/**
 * How sure we are that it happened:
 *  COMPLETED — the operator confirmed they finished the action in the target workflow.
 *  ATTEMPTED — the operator tried, but it did not go through (or hit a problem).
 *  RECORDED  — logged manually by the operator, outside the claim workflow.
 */
const ACTIVITY_STATUSES = ['COMPLETED', 'ATTEMPTED', 'RECORDED'];

/** Target status -> activity type written to ActivityLog by updateStatus. */
const STATUS_TO_ACTIVITY_TYPE = { FOLLOWED: 'FOLLOW', SKIPPED: 'SKIP', ERROR: 'FLAG_ERROR' };

const DEFAULT_CLAIM_TTL_MINUTES = 15;
const MIN_CLAIM_TTL_MINUTES = 2;
const MAX_CLAIM_TTL_MINUTES = 240;
const MAX_SYNC_BATCH = 50;
const MAX_REQUEST_BYTES = 100000;
const LOCK_WAIT_MS = 10000;
/** Client timestamps older than this (or in the future) are replaced by server time. */
const MAX_BACKDATE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;

/**
 * Script Properties (Project Settings > Script Properties):
 *   CLAIM_TTL_MINUTES — optional, how long a claim lasts without a heartbeat (default 15).
 *   SPREADSHEET_ID    — optional, only needed if the script is NOT bound to the spreadsheet.
 *   OPKEY_<operator>  — managed by the menu; SHA-256 hashes of operator access keys.
 */
function getConfig_() {
  const props = PropertiesService.getScriptProperties();
  let ttl = parseInt(props.getProperty('CLAIM_TTL_MINUTES'), 10);
  if (!(ttl >= MIN_CLAIM_TTL_MINUTES && ttl <= MAX_CLAIM_TTL_MINUTES)) ttl = DEFAULT_CLAIM_TTL_MINUTES;
  return {
    claimTtlMinutes: ttl,
    spreadsheetId: (props.getProperty('SPREADSHEET_ID') || '').trim(),
  };
}

/** Current time. Wrapped so tests can control the clock. */
function now_() {
  return new Date();
}
