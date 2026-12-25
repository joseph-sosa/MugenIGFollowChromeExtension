/**
 * Config.js — constants and script-level configuration.
 *
 * All Apps Script files share one global scope, so names here are visible to
 * every other file. Private helpers end in an underscore (Apps Script hides
 * those from the "Run" menu and from google.script.run).
 */

const API_VERSION = '1';

/**
 * Sheet layout version. Bump it whenever HEADERS change: the first request
 * (or the owner opening the sheet) after a deploy then upgrades the tabs
 * automatically via setupSheets_, so nobody has to run "Set up sheets".
 *   1 — original layout
 *   2 — readable name columns, hidden *_id columns, target assignment
 *   3 — finished targets show the account that did them (backfilled from ActivityLog)
 *   4 — "Daily Follows" tab: pick a day, see how many people were followed
 *   5 — rewrite the Daily Follows formulas (fixes #NAME?) and a sturdier day rule
 *   6 — Daily Follows holds plain numbers refreshed every 10 minutes, not formulas
 *   7 — Daily Follows: operator dropdown and time spent following
 *   8 — Daily Follows: start and end times
 */
const SCHEMA_VERSION = 8;

const SHEETS = {
  OPERATORS: 'Operators',
  ACCOUNTS: 'InstagramAccounts',
  TARGETS: 'Targets',
  ACTIVITY: 'ActivityLog',
};

/**
 * Column layout of each tab, in display order. Readable name columns
 * (operator, account, target, claimed_by, assigned_*) are what people see.
 * The *_id columns at the end are the real links between tabs; they're hidden
 * by "Set up sheets" so names can change without breaking anything.
 */
const HEADERS = {
  Operators: ['operator_id', 'operator_name', 'status', 'created_at', 'updated_at'],
  InstagramAccounts: ['account_id', 'operator', 'username', 'status', 'created_at', 'updated_at', 'operator_id'],
  Targets: [
    'target_id', 'username', 'status', 'assigned_account', 'assigned_operator',
    'claimed_by', 'claimed_at', 'claim_expires_at', 'updated_at',
    'assigned_account_id', 'claimed_by_id',
  ],
  ActivityLog: [
    'activity_id', 'operator', 'account', 'target',
    'activity_type', 'activity_status', 'created_at', 'notes',
    'operator_id', 'account_id', 'target_id',
  ],
};

/** ID columns hidden from view (still read and written by the script). */
const HIDDEN_COLUMNS = {
  Operators: [],
  InstagramAccounts: ['operator_id'],
  Targets: ['assigned_account_id', 'claimed_by_id'],
  ActivityLog: ['operator_id', 'account_id', 'target_id'],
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
/**
 * Claims an operator may hold at once: the profile on screen plus four ready
 * to go, so fast clicking never outruns a 2–5 s Apps Script round trip.
 */
const MAX_HELD_CLAIMS = 5;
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
