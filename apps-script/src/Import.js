/**
 * Import.js — bulk-import Instagram usernames from a CSV file into the
 * InstagramAccounts tab (or the Targets tab).
 *
 * Opened from the sheet menu: Mugen IG Follow > Import usernames from CSV…
 * The dialog (ImportDialog.html) reads the file in the browser and sends its
 * text here; parsing, validation and de-duplication all happen server-side.
 *
 * Expected input: one username per row, optionally with a header row such as
 * "login" or "username". Extra columns are allowed — the username column is
 * picked by its header name, otherwise the first column is used.
 */

/** Tabs an import can write to. A function, not a constant, so it doesn't depend on file load order. */
function importTabs_() {
  return [SHEETS.ACCOUNTS, SHEETS.TARGETS];
}
const IMPORT_HEADER_NAMES_ = [
  'login', 'username', 'usernames', 'user', 'user_name', 'handle', 'instagram',
  'instagram_username', 'ig', 'ig_username', 'account', 'accounts', 'profile',
];
const MAX_IMPORT_CHARS = 5 * 1024 * 1024;
const MAX_IMPORT_ROWS = 20000;
const IMPORT_SAMPLE_SIZE = 10;

/** Minimal RFC 4180 CSV parser: quoted fields, escaped quotes, CRLF/LF, BOM. */
function parseCsv_(text) {
  const s = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s.charAt(i);
    if (inQuotes) {
      if (ch === '"') {
        if (s.charAt(i + 1) === '"') { field += '"'; i++; } else inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"' && field === '') {
      inQuotes = true;
    } else if (ch === ',' || ch === ';' || ch === '\t') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && s.charAt(i + 1) === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field !== '' || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

/**
 * Pulls normalized, de-duplicated usernames out of CSV text.
 * opts.hasHeader: true/false to force; undefined = auto-detect from header names.
 */
function extractUsernamesFromCsv_(text, opts) {
  if (typeof text !== 'string') throw new ApiError('BAD_REQUEST', 'No file contents were received.');
  if (text.length > MAX_IMPORT_CHARS) throw new ApiError('BAD_REQUEST', 'That file is too large (5 MB maximum).');
  const options = opts || {};
  const rows = parseCsv_(text).filter((r) => r.some((c) => String(c).trim() !== ''));
  const result = { usernames: [], invalid: [], duplicatesInFile: [], column: 1, columnName: '', headerSkipped: false, dataRows: 0 };
  if (!rows.length) return result;

  const first = rows[0].map((c) => String(c).trim().toLowerCase().replace(/^@/, ''));
  const headerIdx = first.findIndex((c) => IMPORT_HEADER_NAMES_.indexOf(c) !== -1);
  const hasHeader = options.hasHeader === undefined || options.hasHeader === null ? headerIdx !== -1 : !!options.hasHeader;
  const col = headerIdx !== -1 && hasHeader ? headerIdx : 0;
  const start = hasHeader ? 1 : 0;
  if (rows.length - start > MAX_IMPORT_ROWS) {
    throw new ApiError('BAD_REQUEST', `That file has more than ${MAX_IMPORT_ROWS} rows. Split it into smaller files.`);
  }
  result.column = col + 1;
  result.columnName = hasHeader ? String(rows[0][col] || '').trim() : '';
  result.headerSkipped = hasHeader;

  const seen = {};
  for (let r = start; r < rows.length; r++) {
    const raw = String(rows[r][col] === undefined ? '' : rows[r][col]).trim();
    if (!raw) continue;
    result.dataRows++;
    const u = normalizeUsername_(raw);
    if (!u) {
      result.invalid.push({ line: r + 1, value: raw.slice(0, 60) });
      continue;
    }
    if (seen[u]) {
      result.duplicatesInFile.push(u);
      continue;
    }
    seen[u] = true;
    result.usernames.push(u);
  }
  return result;
}

function requireImportTarget_(opts) {
  const options = opts || {};
  const tab = requireEnum_(options.tab || SHEETS.ACCOUNTS, importTabs_(), 'tab');
  let operator = null;
  if (tab === SHEETS.ACCOUNTS) {
    if (!options.operatorId) throw new ApiError('BAD_REQUEST', 'Choose which operator these Instagram accounts belong to.');
    operator = new Table(SHEETS.OPERATORS).find((r) => r.operator_id === options.operatorId);
    if (!operator) throw new ApiError('NOT_FOUND', 'That operator no longer exists.');
    if (operator.status !== 'ACTIVE') throw new ApiError('BAD_REQUEST', `${operator.operator_name} is disabled. Re-enable them first.`);
  }
  return { tab, operator };
}

/**
 * Works out what an import would do, without writing.
 *   add        — new rows to append
 *   reactivate — InstagramAccounts rows of this operator that were REMOVED
 *   existing   — already in the tab (skipped)
 *   otherOwner — InstagramAccounts registered to a different operator (skipped)
 */
function planImport_(tab, operator, usernames, opts) {
  const table = new Table(tab);
  const plan = { table, add: [], reactivate: [], existing: [], otherOwner: [], picks: [], split: [] };
  const byName = {};
  table.rows().forEach((r) => {
    const u = normalizeUsername_(r.username);
    if (!u) return;
    (byName[u] = byName[u] || []).push(r);
  });
  usernames.forEach((u) => {
    const rows = byName[u] || [];
    if (tab === SHEETS.TARGETS) {
      if (rows.length) plan.existing.push(u); else plan.add.push(u);
      return;
    }
    const live = rows.find((r) => r.status !== 'REMOVED');
    if (live) {
      if (live.operator_id === operator.operator_id) plan.existing.push(u); else plan.otherOwner.push(u);
      return;
    }
    const removedMine = rows.find((r) => r.operator_id === operator.operator_id);
    if (removedMine) plan.reactivate.push(removedMine); else plan.add.push(u);
  });
  if (tab === SHEETS.TARGETS && !(opts && opts.split === false)) {
    planSplit_(plan, table.rows());
  }
  return plan;
}

/** Spreads the new targets over active accounts, topping up the emptiest first. */
function planSplit_(plan, targetRows) {
  const accounts = assignableAccounts_(new Table(SHEETS.ACCOUNTS), new Table(SHEETS.OPERATORS));
  plan.picks = pickAccountsBalanced_(plan.add.length, accounts, targetRows);
  plan.split = accounts.map((a) => {
    const before = targetRows.filter((t) => t.assigned_account_id === a.account_id && isPendingTarget_(t)).length;
    const add = plan.picks.filter((x) => x && x.account_id === a.account_id).length;
    return { username: a.username, operator_name: a.operator_name, add, pendingAfter: before + add };
  });
}

function summarizeImport_(extracted, plan, tab, operator) {
  return {
    tab,
    operatorName: operator ? operator.operator_name : '',
    dataRows: extracted.dataRows,
    headerSkipped: extracted.headerSkipped,
    column: extracted.column,
    columnName: extracted.columnName,
    found: extracted.usernames.length,
    toAdd: plan.add.length + plan.reactivate.length,
    alreadyThere: plan.existing.length,
    otherOwner: plan.otherOwner.length,
    duplicatesInFile: extracted.duplicatesInFile.length,
    // Every duplicate that was ignored: repeats inside the file, names already
    // in the tab, and accounts another operator already registered.
    duplicatesIgnored: extracted.duplicatesInFile.length + plan.existing.length + plan.otherOwner.length,
    invalid: extracted.invalid.length,
    sampleAdd: plan.add.concat(plan.reactivate.map((r) => r.username)).slice(0, IMPORT_SAMPLE_SIZE),
    sampleInvalid: extracted.invalid.slice(0, IMPORT_SAMPLE_SIZE),
    sampleOtherOwner: plan.otherOwner.slice(0, IMPORT_SAMPLE_SIZE),
    split: plan.split,
    unassigned: tab === SHEETS.TARGETS ? plan.picks.filter((x) => !x).length + (plan.picks.length ? 0 : plan.add.length) : 0,
  };
}

/** Core import. Returns the summary plus how many rows were written. */
function importUsernames_(text, opts) {
  const extracted = extractUsernamesFromCsv_(text, opts);
  return withLock_(() => {
    const target = requireImportTarget_(opts);
    const plan = planImport_(target.tab, target.operator, extracted.usernames, opts);
    const iso = now_().toISOString();
    if (target.tab === SHEETS.ACCOUNTS) {
      plan.table.appendMany(plan.add.map((u) => ({
        account_id: newId_('acc_'), operator: target.operator.operator_name, operator_id: target.operator.operator_id,
        username: u, status: 'ACTIVE', created_at: iso, updated_at: iso,
      })));
      plan.reactivate.forEach((r) => plan.table.update(r, { status: 'ACTIVE', operator: target.operator.operator_name, updated_at: iso }));
      // New accounts share the pending targets with everyone else.
      rebalanceTargetsUnlocked_({ accounts: plan.table });
    } else {
      plan.table.appendMany(plan.add.map((u, i) => Object.assign({
        target_id: newId_('tgt_'), username: u, status: 'PENDING', updated_at: iso,
      }, assignmentFields_(plan.picks[i] || null))));
    }
    const summary = summarizeImport_(extracted, plan, target.tab, target.operator);
    summary.written = plan.add.length + plan.reactivate.length;
    return summary;
  });
}

// ------------------------------------------------ dialog entry points
// Called from ImportDialog.html via google.script.run. Only people who can
// open the spreadsheet's menu (editors) can reach these; the Web App can't.

function menuImportCsv() {
  const html = HtmlService.createHtmlOutputFromFile('ImportDialog').setWidth(560).setHeight(640);
  SpreadsheetApp.getUi().showModalDialog(html, 'Import usernames from CSV');
}

/** Lists active operators for the dialog's dropdown. */
function getImportOptions() {
  const operators = new Table(SHEETS.OPERATORS)
    .filter((r) => r.status === 'ACTIVE')
    .map((r) => ({ operator_id: r.operator_id, operator_name: r.operator_name }));
  return { operators, tabs: importTabs_() };
}

/** Dry run: what would be imported. Writes nothing. */
function previewCsvImport(text, opts) {
  return runForDialog_(() => {
    const extracted = extractUsernamesFromCsv_(text, opts);
    const target = requireImportTarget_(opts);
    return summarizeImport_(extracted, planImport_(target.tab, target.operator, extracted.usernames, opts), target.tab, target.operator);
  });
}

function importCsv(text, opts) {
  return runForDialog_(() => importUsernames_(text, opts));
}

/** Returns { ok, data } or { ok:false, error } so the dialog can show plain messages. */
function runForDialog_(fn) {
  try {
    return { ok: true, data: fn() };
  } catch (err) {
    if (!(err instanceof ApiError)) console.error(err && err.stack ? err.stack : err);
    return { ok: false, error: err instanceof ApiError ? err.message : 'Something went wrong. Please try again.' };
  }
}
