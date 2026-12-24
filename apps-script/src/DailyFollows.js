/**
 * DailyFollows.js — the "Daily Follows" tab: pick a day, see how many people
 * were followed that day.
 *
 * The script writes plain numbers into the tab (no formulas), so nothing
 * recalculates or shows "Loading…" while people are following. They refresh:
 *   - every 10 minutes (time trigger, installed by Set up sheets)
 *   - right away when someone changes the day (onEdit)
 * They count exactly like the extension's "follows today":
 *   - ActivityLog rows with activity_type FOLLOW that aren't ATTEMPTED
 *   - grouped into days by the script's time zone (appsscript.json, Central)
 * created_at may be text (ISO) or a real date; both are handled.
 */

const DAILY_TAB = 'Daily Follows';
const DAILY_DAY_CELL = 'B3';
const DAILY_START_CELL = 'B6';
const DAILY_TABLE_ROW = 10;
const DAILY_REFRESH_MINUTES = 10;
const DAILY_TRIGGER_HANDLER = 'scheduledRefreshDailyFollows';
const DAILY_NOTE = 'Double-click the day to pick another one from the calendar. Updates every 10 minutes, and right away when you change the day. Counts follows confirmed in the extension (tries that didn\u2019t go through aren\u2019t counted), by Central time like the extension.';
const MONTHS_ = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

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

/** Recounts the chosen day and writes the numbers into the tab. */
function refreshDailyFollows_(ss) {
  const sheet = ss.getSheetByName(DAILY_TAB);
  const logSheet = ss.getSheetByName(SHEETS.ACTIVITY);
  if (!sheet || !logSheet) return false;
  const log = logSheet.getRange(1, 1, Math.max(logSheet.getLastRow(), 1), Math.max(logSheet.getLastColumn(), 1)).getValues();
  const r = dailyFollows_(sheet.getRange(DAILY_DAY_CELL).getValues()[0][0], log);
  const start = trackingStartDay_(readLog_(log));
  sheet.getRange('B4').setValues([[r.message || r.total]]);
  sheet.getRange('B5').setValues([[Utilities.formatDate(now_(), scriptTimeZone_(), 'MMM d, h:mm a') + ' Central']]);
  sheet.getRange(DAILY_START_CELL).setValues([[start ? ymdToSerial_(start) : 'Nothing logged yet.']]);

  let table = [['', '', '']];
  if (!r.message) {
    table = r.total
      ? [['Account', 'Operator', 'Follows']].concat(r.perAccount.map((a) => [a.account, a.operator, a.follows]))
      : [['No follows on this day.', '', '']];
  }
  // Blank out rows left over from a longer list, and nothing below them.
  const props = PropertiesService.getScriptProperties();
  const before = parseInt(props.getProperty('DAILY_TABLE_ROWS'), 10) || 0;
  const used = table.length;
  while (table.length < before) table.push(['', '', '']);
  sheet.getRange(DAILY_TABLE_ROW, 1, table.length, 3).setValues(table);
  if (used !== before) props.setProperty('DAILY_TABLE_ROWS', String(used));
  return true;
}

/** Time-driven trigger entry point (every 10 minutes). */
function scheduledRefreshDailyFollows() {
  try {
    refreshDailyFollows_(getSpreadsheet_());
  } catch (err) {
    console.error('Daily Follows refresh failed: ' + (err && err.message));
  }
}

/** Runs on every hand edit in the sheet; only acts when the day changes. */
function onEdit(e) {
  if (!e || !e.range || e.range.getA1Notation() !== DAILY_DAY_CELL) return;
  if (e.range.getSheet().getName() !== DAILY_TAB) return;
  refreshDailyFollows_(e.source);
}

/**
 * Starts the 10-minute timer if it isn't running. Returns false when Google
 * doesn't allow it here (opening the sheet runs without that permission);
 * the "Set up sheets" menu item always can.
 */
function ensureDailyTrigger_() {
  try {
    const running = ScriptApp.getProjectTriggers().some((t) => t.getHandlerFunction() === DAILY_TRIGGER_HANDLER);
    if (!running) ScriptApp.newTrigger(DAILY_TRIGGER_HANDLER).timeBased().everyMinutes(DAILY_REFRESH_MINUTES).create();
    return true;
  } catch (err) {
    console.error('Could not start the Daily Follows timer: ' + (err && err.message));
    return false;
  }
}

/**
 * Only days from when tracking started up to today. IFERROR keeps the day
 * valid if "Tracking started" ever shows an error.
 */
function dailyDayRule_() {
  const d = DAILY_DAY_CELL;
  return SpreadsheetApp.newDataValidation()
    .requireFormulaSatisfied(`=AND(ISNUMBER(${d}), ${d}<=TODAY(), IFERROR(OR(NOT(ISNUMBER(${DAILY_START_CELL})), ${d}>=${DAILY_START_CELL}), TRUE))`)
    .setAllowInvalid(false)
    .setHelpText('Pick a day from when tracking started up to today. Double-click for a calendar.')
    .build();
}

/**
 * Creates the "Daily Follows" tab if it's missing, then refreshes its numbers.
 * The chosen day and anything else people added stay put.
 * Returns 'created' or 'refreshed'.
 */
function setupDailyFollowsTab_(ss) {
  let sheet = ss.getSheetByName(DAILY_TAB);
  const created = !sheet;
  if (created) {
    sheet = ss.insertSheet(DAILY_TAB);
    const todayYmd = Utilities.formatDate(now_(), scriptTimeZone_(), 'yyyy-MM-dd');
    sheet.getRange(1, 1, 9, 1).setValues([
      ['Follows per day'], [''], ['Day'], ['People followed'], [''], ['Tracking started'], [''], [''], ['By account'],
    ]);
    sheet.getRange(DAILY_DAY_CELL).setValues([[ymdToSerial_(todayYmd)]]);
    sheet.getRange(1, 1).setFontWeight('bold').setFontSize(14);
    sheet.getRange(3, 1, 4, 1).setFontWeight('bold');
    sheet.getRange(9, 1).setFontWeight('bold');
    sheet.getRange(DAILY_DAY_CELL).setNumberFormat('ddd, mmm d, yyyy').setFontSize(12);
    sheet.getRange('B4').setFontWeight('bold').setFontSize(18).setHorizontalAlignment('left');
    sheet.getRange('A8').setFontSize(9).setFontColor('#666666');
    sheet.setColumnWidth(1, 220);
    sheet.setColumnWidth(2, 200);
  }
  sheet.getRange('A5').setValues([['Last updated']]).setFontWeight('bold');
  sheet.getRange('B5').setNumberFormat('@').setHorizontalAlignment('left');
  sheet.getRange('A8').setValues([[DAILY_NOTE]]);
  sheet.getRange(DAILY_START_CELL).setNumberFormat('mmm d, yyyy').setHorizontalAlignment('left');
  // A cell holding a date opens Sheets' calendar on double-click.
  sheet.getRange(DAILY_DAY_CELL).setDataValidation(dailyDayRule_());
  refreshDailyFollows_(ss);
  ensureDailyTrigger_();
  return created ? 'created' : 'refreshed';
}
