/**
 * DailyFollows.js — the "Daily Follows" tab: pick a day, see how many people
 * were followed that day.
 *
 * The numbers come from custom functions (FOLLOWS_ON, FOLLOWS_BY_ACCOUNT,
 * TRACKING_START) that take ActivityLog as an argument, so Sheets recalculates
 * them by itself whenever a follow is logged — the tab is always live.
 * They count exactly like the extension's "follows today":
 *   - ActivityLog rows with activity_type FOLLOW that aren't ATTEMPTED
 *   - grouped into days by the script's time zone (appsscript.json, Central)
 * created_at may be text (ISO) or a real date; both are handled.
 */

const DAILY_TAB = 'Daily Follows';
const DAILY_DAY_CELL = 'B3';
const DAILY_START_CELL = 'B6';
// Set up sheets keeps ActivityLog's own columns first, in a fixed order (A..K).
const DAILY_LOG_RANGE = 'ActivityLog!A:K';
const MONTHS_ = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// ------------------------------------------------------- custom functions

/**
 * How many people were followed on a day.
 * @param {number} day The day (a date cell; N(B3) gives its serial number).
 * @param {Array} log The ActivityLog columns, header row included.
 * @return The number of follows, or a message if the day can't be counted.
 * @customfunction
 */
function FOLLOWS_ON(day, log) {
  const r = dailyFollows_(day, log);
  return r.message || r.total;
}

/**
 * Follows on a day per Instagram account: Account, Operator, Follows.
 * @param {number} day The day (a date cell).
 * @param {Array} log The ActivityLog columns, header row included.
 * @return A small table, busiest account first.
 * @customfunction
 */
function FOLLOWS_BY_ACCOUNT(day, log) {
  const r = dailyFollows_(day, log);
  if (r.message) return [[r.message, '', '']];
  if (!r.total) return [['No follows on this day.', '', '']];
  return [['Account', 'Operator', 'Follows']].concat(r.perAccount.map((a) => [a.account, a.operator, a.follows]));
}

/**
 * The first day anything was logged in ActivityLog, as a date.
 * @param {Array} log The ActivityLog columns, header row included.
 * @return The day tracking started, or a message if nothing is logged yet.
 * @customfunction
 */
function TRACKING_START(log) {
  const start = trackingStartDay_(readLog_(log));
  return start ? ymdToSerial_(start) : 'Nothing logged yet.';
}

// ---------------------------------------------------------------- counting

/** Counts the follows on one day. Returns { total, perAccount, message }. */
function dailyFollows_(day, log) {
  const rows = readLog_(log);
  const ymd = dayToYmd_(day);
  if (!ymd) return { message: 'Pick a day.' };
  const tz = scriptTimeZone_();
  const today = Utilities.formatDate(now_(), tz, 'yyyy-MM-dd');
  if (ymd > today) return { message: 'That day hasn\u2019t happened yet.' };
  const start = trackingStartDay_(rows);
  if (!start) return { message: 'Nothing logged yet.' };
  if (ymd < start) return { message: `Tracking started on ${prettyYmd_(start)}. Pick that day or later.` };

  // Only rows within a couple of days of the chosen day can fall on it, so
  // the (slower) time-zone formatting runs on just those.
  const parts = ymd.split('-').map(Number);
  const mid = Date.UTC(parts[0], parts[1] - 1, parts[2], 12);
  const lo = mid - 2 * 86400000;
  const hi = mid + 2 * 86400000;
  const per = {};
  let total = 0;
  rows.forEach((r) => {
    if (!r.follow || r.t < lo || r.t > hi) return;
    if (Utilities.formatDate(new Date(r.t), tz, 'yyyy-MM-dd') !== ymd) return;
    total++;
    const key = r.account + '\u0000' + r.operator;
    if (!per[key]) per[key] = { account: r.account, operator: r.operator, follows: 0 };
    per[key].follows++;
  });
  const perAccount = Object.keys(per).map((k) => per[k])
    .sort((a, b) => b.follows - a.follows || String(a.account).localeCompare(String(b.account)));
  return { total, perAccount, message: '' };
}

/**
 * Turns the ActivityLog values into [{ t, follow, account, operator }],
 * finding columns by header name so column order doesn't matter.
 */
function readLog_(log) {
  if (!Array.isArray(log) || !log.length || !Array.isArray(log[0])) return [];
  const header = log[0].map((h) => String(h).trim());
  const col = (name) => header.indexOf(name);
  const cType = col('activity_type');
  const cStatus = col('activity_status');
  const cAt = col('created_at');
  const cAccount = col('account');
  const cAccountId = col('account_id');
  const cOperator = col('operator');
  if (cAt === -1) return [];
  const out = [];
  for (let i = 1; i < log.length; i++) {
    const row = log[i];
    const t = parseTime_(row[cAt]);
    if (isNaN(t)) continue; // blank or unreadable row
    const account = (cAccount !== -1 && String(row[cAccount]).trim()) || (cAccountId !== -1 && String(row[cAccountId]).trim()) || '(no account)';
    out.push({
      t,
      follow: cType !== -1 && String(row[cType]).trim() === 'FOLLOW' && String(row[cStatus]).trim() !== 'ATTEMPTED',
      account: account.charAt(0) === '@' || account.charAt(0) === '(' ? account : '@' + account,
      operator: cOperator !== -1 ? String(row[cOperator]).trim() : '',
    });
  }
  return out;
}

/** yyyy-MM-dd of the first logged row, in the script's time zone. */
function trackingStartDay_(rows) {
  let min = Infinity;
  rows.forEach((r) => { if (r.t < min) min = r.t; });
  return min === Infinity ? '' : Utilities.formatDate(new Date(min), scriptTimeZone_(), 'yyyy-MM-dd');
}

function scriptTimeZone_() {
  return Session.getScriptTimeZone() || 'Etc/UTC';
}

/** A date cell's value (serial number, Date, or text) as yyyy-MM-dd, or ''. */
function dayToYmd_(day) {
  if (typeof day === 'number' && isFinite(day) && day > 0) {
    const d = new Date(Date.UTC(1899, 11, 30) + Math.floor(day) * 86400000);
    return d.toISOString().slice(0, 10);
  }
  if (isDate_(day) && !isNaN(day.getTime())) {
    let tz = scriptTimeZone_();
    try { tz = SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone() || tz; } catch (e) { /* keep script zone */ }
    return Utilities.formatDate(day, tz, 'yyyy-MM-dd');
  }
  if (typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day.trim())) return day.trim();
  return '';
}

/** yyyy-MM-dd -> Sheets date serial number (no time-zone shifts). */
function ymdToSerial_(ymd) {
  const p = ymd.split('-').map(Number);
  return (Date.UTC(p[0], p[1] - 1, p[2]) - Date.UTC(1899, 11, 30)) / 86400000;
}

function prettyYmd_(ymd) {
  const p = ymd.split('-').map(Number);
  return `${MONTHS_[p[1] - 1]} ${p[2]}, ${p[0]}`;
}

// ------------------------------------------------------------- tab setup

/** The tab's formulas, by cell. Rewritten on every setup so they always resolve. */
function dailyFormulas_() {
  return {
    B4: `=FOLLOWS_ON(N(${DAILY_DAY_CELL}), ${DAILY_LOG_RANGE})`,
    B6: `=TRACKING_START(${DAILY_LOG_RANGE})`,
    A10: `=FOLLOWS_BY_ACCOUNT(N(${DAILY_DAY_CELL}), ${DAILY_LOG_RANGE})`,
  };
}

/**
 * Only days from when tracking started up to today. IFERROR keeps the day
 * valid while "Tracking started" is still loading (or shows an error).
 */
function dailyDayRule_() {
  const d = DAILY_DAY_CELL;
  return SpreadsheetApp.newDataValidation()
    .requireFormulaSatisfied(`=AND(ISNUMBER(${d}), ${d}<=TODAY(), IFERROR(${d}>=${DAILY_START_CELL}, TRUE))`)
    .setAllowInvalid(false)
    .setHelpText('Pick a day from when tracking started up to today. Double-click for a calendar.')
    .build();
}

/**
 * Creates the "Daily Follows" tab if it's missing. If it's there, rewrites
 * just its formulas and the day rule (Sheets shows #NAME? for formulas that
 * were written before it had loaded the script's functions; writing them
 * again fixes that). The chosen day and anything else on the tab stay put.
 * Returns 'created', 'refreshed' or ''.
 */
function setupDailyFollowsTab_(ss) {
  const existing = ss.getSheetByName(DAILY_TAB);
  if (existing) {
    const f = dailyFormulas_();
    Object.keys(f).forEach((cell) => existing.getRange(cell).setValues([[f[cell]]]));
    existing.getRange(DAILY_DAY_CELL).setDataValidation(dailyDayRule_());
    return 'refreshed';
  }
  const sheet = ss.insertSheet(DAILY_TAB);
  const todayYmd = Utilities.formatDate(now_(), scriptTimeZone_(), 'yyyy-MM-dd');
  const f = dailyFormulas_();
  sheet.getRange(1, 1, 9, 2).setValues([
    ['Follows per day', ''],
    ['', ''],
    ['Day', ymdToSerial_(todayYmd)],
    ['People followed', f.B4],
    ['', ''],
    ['Tracking started', f.B6],
    ['', ''],
    ['Double-click the day to pick another one from the calendar. Counts follows confirmed in the extension (tries that didn\u2019t go through aren\u2019t counted), by Central time like the extension.', ''],
    ['By account', ''],
  ]);
  sheet.getRange(10, 1).setValues([[f.A10]]);

  sheet.getRange(1, 1).setFontWeight('bold').setFontSize(14);
  sheet.getRange(3, 1, 4, 1).setFontWeight('bold');
  sheet.getRange(9, 1).setFontWeight('bold');
  sheet.getRange(DAILY_DAY_CELL).setNumberFormat('ddd, mmm d, yyyy').setFontSize(12);
  sheet.getRange('B4').setFontWeight('bold').setFontSize(18).setHorizontalAlignment('left');
  sheet.getRange(DAILY_START_CELL).setNumberFormat('mmm d, yyyy').setHorizontalAlignment('left');
  sheet.getRange('A8').setFontSize(9).setFontColor('#666666');
  sheet.setColumnWidth(1, 220);
  sheet.setColumnWidth(2, 200);
  // A cell holding a date opens Sheets' calendar on double-click.
  sheet.getRange(DAILY_DAY_CELL).setDataValidation(dailyDayRule_());
  return 'created';
}
