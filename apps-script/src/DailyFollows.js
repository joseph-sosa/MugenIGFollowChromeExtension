/**
 * DailyFollows.js — the "Daily Follows" tab: pick a day (and optionally one
 * operator), see how many people were followed and how long it took.
 *
 * The script writes plain numbers into the tab (no formulas), so nothing
 * recalculates or shows "Loading…" while people are following. They refresh:
 *   - every 10 minutes (time trigger, installed by Set up sheets)
 *   - right away when someone changes the day or the operator (onEdit)
 * Follows count exactly like the extension's "follows today":
 *   - ActivityLog rows with activity_type FOLLOW that aren't ATTEMPTED
 *   - grouped into days by the script's time zone (appsscript.json, Central)
 * Time following is worked out from the ActivityLog click times, so it needs
 * no timer in the extension and covers past days too (see followingStretches_).
 * created_at may be text (ISO) or a real date; both are handled.
 */

const DAILY_TAB = 'Daily Follows';
const DAILY_DAY_CELL = 'B3';
const DAILY_OPERATOR_CELL = 'B4';
const DAILY_START_CELL = 'B8';
const DAILY_TABLE_ROW = 12;
const DAILY_ALL = 'All operators';
/** A longer pause than this between two clicks ends a stretch of following. */
const FOLLOWING_IDLE_MS = 5 * 60 * 1000;
const DAILY_STRETCHES_LABEL = 'Each time they were following';
const DAILY_REFRESH_MINUTES = 10;
const DAILY_TRIGGER_HANDLER = 'scheduledRefreshDailyFollows';
const DAILY_NOTES = [
  'Double-click the day for a calendar, or pick one person under Operator. Updates every 10 minutes, and right away when you change either. Days are Central time.',
  'A start time is a follow; the end time is the last click before a break of more than 5 minutes, and the breaks aren\u2019t counted. All operators adds everyone\u2019s time together.',
];
const MONTHS_ = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// ---------------------------------------------------------------- counting

/**
 * Counts one day, for everyone or one operator (by name).
 * Returns { total, ms, perAccount, perOperator, stretches, message }.
 */
function dailyFollows_(day, log, operator) {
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
  const only = operator && operator !== DAILY_ALL ? operator : '';
  const near = rows.filter((r) => Math.abs(r.t - mid) <= 2 * 86400000 && (!only || r.operator === only));
  near.forEach((r) => { r.onDay = Utilities.formatDate(new Date(r.t), tz, 'yyyy-MM-dd') === ymd; });

  const accounts = {};
  const byOperator = {};
  let total = 0;
  near.forEach((r) => {
    (byOperator[r.operator] = byOperator[r.operator] || []).push(r);
    if (!r.follow || !r.onDay) return;
    total++;
    const key = r.account + '\u0000' + r.operator;
    if (!accounts[key]) accounts[key] = { account: r.account, operator: r.operator, follows: 0 };
    accounts[key].follows++;
  });
  const perAccount = Object.keys(accounts).map((k) => accounts[k])
    .sort((a, b) => b.follows - a.follows || String(a.account).localeCompare(String(b.account)));
  const perOperator = [];
  const stretches = [];
  Object.keys(byOperator).forEach((name) => {
    const list = followingStretches_(byOperator[name]);
    if (!list.length) return;
    list.forEach((x) => stretches.push(Object.assign({ operator: name }, x)));
    perOperator.push({
      operator: name,
      start: list[0].start,
      end: list[list.length - 1].end,
      follows: list.reduce((n, x) => n + x.follows, 0),
      ms: list.reduce((n, x) => n + (x.end - x.start), 0),
    });
  });
  perOperator.sort((a, b) => b.follows - a.follows || a.operator.localeCompare(b.operator));
  stretches.sort((a, b) => a.start - b.start || a.operator.localeCompare(b.operator));
  return { total, ms: perOperator.reduce((n, o) => n + o.ms, 0), perAccount, perOperator, stretches, message: '' };
}

/**
 * One operator's stretches of following on the chosen day, oldest first:
 * [{ start, end, follows }], times in ms.
 * A stretch starts at a follow and keeps going while the next click (a
 * follow, skip or problem, on any of their accounts) comes within 5 minutes.
 * After a longer break it ends at the last click, so the break itself is
 * never counted, and a new one starts at the next follow. Past midnight, each
 * gap belongs to the day it began on, so no time is lost or counted twice.
 */
function followingStretches_(rows) {
  const out = [];
  let last = null; // last click of the stretch being timed
  let cur = null; // the part of that stretch on the chosen day
  rows.slice().sort((a, b) => a.t - b.t).forEach((r) => {
    if (last && r.t - last.t <= FOLLOWING_IDLE_MS) {
      if (last.onDay) cur.end = r.t;
    } else {
      cur = null;
      if (!r.follow) { last = null; return; }
    }
    last = r;
    if (!r.onDay) return;
    if (!cur) {
      cur = { start: r.t, end: r.t, follows: 0 };
      out.push(cur);
    }
    if (r.follow) cur.follows++;
  });
  return out.filter((x) => x.follows || x.end > x.start);
}

/** "7:05 PM", Central. */
function clockTime_(ms) {
  return Utilities.formatDate(new Date(ms), scriptTimeZone_(), 'h:mm a');
}

/** 7500000 -> "2h 5m". */
function formatDuration_(ms) {
  const minutes = Math.round(ms / 60000);
  if (minutes < 1) return 'under 1 min';
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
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
      operator: (cOperator !== -1 && String(row[cOperator]).trim()) || '(no operator)',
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

/** Recounts the chosen day and operator and writes the numbers into the tab. */
function refreshDailyFollows_(ss) {
  const sheet = ss.getSheetByName(DAILY_TAB);
  const logSheet = ss.getSheetByName(SHEETS.ACTIVITY);
  if (!sheet || !logSheet || hasOldDailyLayout_(sheet)) return false;
  const log = logSheet.getRange(1, 1, Math.max(logSheet.getLastRow(), 1), Math.max(logSheet.getLastColumn(), 1)).getValues();

  // Keep the dropdown in step with the Operators tab (disabled ones too, so
  // their past days can still be looked up).
  const names = dailyOperatorNames_(ss);
  sheet.getRange(DAILY_OPERATOR_CELL).setDataValidation(SpreadsheetApp.newDataValidation()
    .requireValueInList([DAILY_ALL].concat(names), true)
    .setAllowInvalid(false)
    .setHelpText('Pick an operator from the list, or All operators.')
    .build());
  let operator = String(sheet.getRange(DAILY_OPERATOR_CELL).getValues()[0][0]).trim();
  if (!operator) {
    operator = DAILY_ALL;
    sheet.getRange(DAILY_OPERATOR_CELL).setValues([[DAILY_ALL]]);
  }
  const r = operator === DAILY_ALL || names.indexOf(operator) !== -1
    ? dailyFollows_(sheet.getRange(DAILY_DAY_CELL).getValues()[0][0], log, operator)
    : { message: 'Pick an operator from the list.' };

  const start = trackingStartDay_(readLog_(log));
  sheet.getRange(5, 2, 4, 1).setValues([
    [r.message || r.total],
    [r.message ? '' : (r.total || r.ms ? formatDuration_(r.ms) : 'None')],
    [Utilities.formatDate(now_(), scriptTimeZone_(), 'MMM d, h:mm a') + ' Central'],
    [start ? ymdToSerial_(start) : 'Nothing logged yet.'],
  ]);

  let left = [];
  let right = [];
  if (!r.message) {
    left = r.perAccount.length
      ? [['Account', 'Operator', 'Follows']].concat(r.perAccount.map((a) => [a.account, a.operator, a.follows]))
      : [['No follows on this day.', '', '']];
    if (r.perOperator.length) {
      const head = ['Operator', 'Started', 'Ended', 'Time following', 'Follows'];
      const line = (x, ms) => [x.operator, clockTime_(x.start), clockTime_(x.end), formatDuration_(ms), x.follows];
      right = [head]
        .concat(r.perOperator.map((o) => line(o, o.ms)))
        .concat([['', '', '', '', ''], [DAILY_STRETCHES_LABEL, '', '', '', ''], head])
        .concat(r.stretches.map((x) => line(x, x.end - x.start)));
    }
  }
  // Blank out rows left over from a longer list, and nothing below them.
  const props = PropertiesService.getScriptProperties();
  const rowsBefore = (key) => parseInt(props.getProperty(key), 10) || 0;
  const leftBefore = rowsBefore('DAILY_TABLE_ROWS');
  [[left, 1, 3, 'DAILY_TABLE_ROWS', leftBefore], [right, 5, 5, 'DAILY_RIGHT_ROWS', rowsBefore('DAILY_RIGHT_ROWS') || leftBefore]].forEach(([table, col, width, key, before]) => {
    const used = table.length;
    while (table.length < before) table.push(new Array(width).fill(''));
    if (!table.length) return;
    const range = sheet.getRange(DAILY_TABLE_ROW, col, table.length, width);
    // Text format keeps "7:05 PM" and "42 min" exactly as written.
    if (col === 5) sheet.getRange(DAILY_TABLE_ROW, col, table.length, 4).setNumberFormat('@');
    range.setValues(table);
    if (col === 5) range.setFontWeights(table.map((v) => new Array(width).fill(v[0] === DAILY_STRETCHES_LABEL ? 'bold' : 'normal')));
    if (used !== before) props.setProperty(key, String(used));
  });
  return true;
}

/** Operator names from the Operators tab, A to Z. */
function dailyOperatorNames_(ss) {
  const sheet = ss.getSheetByName(SHEETS.OPERATORS);
  if (!sheet || sheet.getLastRow() < 2) return [];
  const values = sheet.getRange(1, 1, sheet.getLastRow(), sheet.getLastColumn()).getValues();
  const col = values[0].map((h) => String(h).trim()).indexOf('operator_name');
  if (col === -1) return [];
  return values.slice(1).map((v) => String(v[col]).trim()).filter(Boolean).sort((a, b) => a.localeCompare(b));
}

/** The tab as it was before the Operator and Time following rows. */
function hasOldDailyLayout_(sheet) {
  return String(sheet.getRange('A4').getValues()[0][0]).trim() === 'People followed';
}

/** Time-driven trigger entry point (every 10 minutes). */
function scheduledRefreshDailyFollows() {
  try {
    ensureSchema_(); // a deploy may have changed the tab's layout
    refreshDailyFollows_(getSpreadsheet_());
  } catch (err) {
    console.error('Daily Follows refresh failed: ' + (err && err.message));
  }
}

/** Runs on every hand edit in the sheet; only acts when the day or operator changes. */
function onEdit(e) {
  if (!e || !e.range || [DAILY_DAY_CELL, DAILY_OPERATOR_CELL].indexOf(e.range.getA1Notation()) === -1) return;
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
 * Creates the "Daily Follows" tab if it's missing, moves an older one to the
 * current layout, then refreshes its numbers. The chosen day and operator and
 * anything else people added stay put. Returns 'created' or 'refreshed'.
 */
function setupDailyFollowsTab_(ss) {
  let sheet = ss.getSheetByName(DAILY_TAB);
  const created = !sheet;
  if (created) {
    sheet = ss.insertSheet(DAILY_TAB);
    sheet.getRange(DAILY_DAY_CELL).setValues([[ymdToSerial_(Utilities.formatDate(now_(), scriptTimeZone_(), 'yyyy-MM-dd'))]]);
  } else if (hasOldDailyLayout_(sheet)) {
    sheet.insertRowsAfter(3, 1); // Operator
    sheet.insertRowsAfter(5, 1); // Time following
  }
  sheet.getRange(3, 1, 9, 1).setValues([
    ['Day'], ['Operator'], ['People followed'], ['Time following'], ['Last updated'], ['Tracking started'], [DAILY_NOTES[0]], [DAILY_NOTES[1]], ['By account'],
  ]);
  sheet.getRange('E11').setValues([['By operator']]);
  if (created) sheet.getRange('A1').setValues([['Follows per day']]);

  sheet.getRange('A1').setFontWeight('bold').setFontSize(14);
  sheet.getRange(3, 1, 6, 1).setFontWeight('bold').setFontSize(10);
  sheet.getRange(9, 1, 2, 1).setFontWeight('normal').setFontSize(9).setFontColor('#666666');
  sheet.getRange('A11').setFontWeight('bold');
  sheet.getRange('E11').setFontWeight('bold');
  sheet.getRange(DAILY_DAY_CELL).setNumberFormat('ddd, mmm d, yyyy').setFontSize(12).setHorizontalAlignment('left');
  sheet.getRange(DAILY_OPERATOR_CELL).setNumberFormat('@').setFontSize(12).setHorizontalAlignment('left');
  sheet.getRange('B5').setNumberFormat('0').setFontWeight('bold').setFontSize(18).setHorizontalAlignment('left');
  sheet.getRange('B6').setNumberFormat('@').setFontWeight('bold').setFontSize(18).setHorizontalAlignment('left');
  sheet.getRange('B7').setNumberFormat('@').setHorizontalAlignment('left');
  sheet.getRange(DAILY_START_CELL).setNumberFormat('mmm d, yyyy').setHorizontalAlignment('left');
  if (created) {
    sheet.setColumnWidth(1, 220);
    sheet.setColumnWidth(2, 200);
  }
  sheet.setColumnWidth(5, 200);
  sheet.setColumnWidth(8, 120);
  // A cell holding a date opens Sheets' calendar on double-click.
  sheet.getRange(DAILY_DAY_CELL).setDataValidation(dailyDayRule_());
  refreshDailyFollows_(ss);
  ensureDailyTrigger_();
  return created ? 'created' : 'refreshed';
}
