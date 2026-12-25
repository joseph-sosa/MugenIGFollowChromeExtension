/**
 * Setup.js — owner tools, available from the "Mugen IG Follow" menu in the
 * spreadsheet. None of these are reachable through the Web App API.
 */

function onOpen() {
  try {
    ensureSchema_();
  } catch (err) {
    console.error('Automatic sheet upgrade on open failed: ' + (err && err.message));
  }
  SpreadsheetApp.getUi()
    .createMenu('Mugen IG Follow')
    .addItem('Set up sheets', 'menuSetupSheets')
    .addItem('Check targets', 'menuCheckTargets')
    .addItem('Import usernames from CSV…', 'menuImportCsv')
    .addItem('Split targets evenly across accounts', 'menuRebalanceTargets')
    .addItem('Sort targets: most recent first', 'menuSortTargets')
    .addItem('Refresh names', 'menuRefreshNames')
    .addSeparator()
    .addItem('Add operator…', 'menuAddOperator')
    .addItem('Reset operator access key…', 'menuResetOperatorKey')
    .addItem('Disable operator…', 'menuDisableOperator')
    .addItem('Re-enable operator…', 'menuEnableOperator')
    .addSeparator()
    .addItem('Release expired claims now', 'menuReleaseExpiredClaims')
    .addItem('Install automatic claim cleanup', 'menuInstallTriggers')
    .addToUi();
}

// ------------------------------------------------------------------ setup

/**
 * Creates or upgrades the four tabs. Safe to run repeatedly; never deletes data.
 *   1. creates missing tabs and columns
 *   2. migrates older sheets (Targets.claimed_by used to hold operator ids)
 *   3. puts columns in the standard order (your own extra columns go last)
 *   4. hides the *_id link columns and fills every readable name column
 *   5. splits pending targets across active accounts
 *   6. adds the "Daily Follows" tab if it's missing (or refreshes its numbers)
 */
function setupSheets_() {
  const ss = getSpreadsheet_();
  // Everything runs under the script lock so two upgrades (e.g. two requests
  // right after a deploy) can never add the same column twice.
  return withLock_(() => {
    const report = [];
    Object.keys(HEADERS).forEach((name) => {
      let sheet = ss.getSheetByName(name);
      if (!sheet) {
        sheet = ss.insertSheet(name);
        report.push(`Created tab "${name}".`);
      }
      const width = Math.max(sheet.getLastColumn(), 1);
      const current = sheet.getRange(1, 1, 1, width).getValues()[0].map((h) => String(h).trim());
      const missing = HEADERS[name].filter((h) => current.indexOf(h) === -1);
      if (missing.length) {
        const empty = current.every((h) => h === '');
        const start = empty ? 1 : current.length + 1;
        sheet.getRange(1, start, 1, missing.length).setValues([missing]);
        report.push(`Added columns to "${name}": ${missing.join(', ')}.`);
      }
    });

    const moved = migrateClaimedByIds_(ss.getSheetByName(SHEETS.TARGETS));
    if (moved) report.push(`Moved ${moved} operator id(s) from Targets.claimed_by to the hidden claimed_by_id column.`);
    Object.keys(HEADERS).forEach((name) => {
      const sheet = ss.getSheetByName(name);
      if (orderColumns_(sheet, HEADERS[name])) report.push(`Arranged the columns in "${name}".`);
      formatSheet_(sheet, name);
    });
    const backfilled = backfillFinishedAssignmentsUnlocked_();
    if (backfilled) report.push(`Filled in the account for ${backfilled} finished target(s) from the ActivityLog.`);
    const names = refreshDisplayNamesUnlocked_();
    if (names) report.push(`Filled in ${names} name cell(s).`);
    const split = rebalanceTargetsUnlocked_();
    if (split.moved) report.push(`Assigned ${split.moved} pending target(s) across ${split.accounts} active account(s).`);
    if (setupDailyFollowsTab_(ss) === 'created') report.push(`Created the "${DAILY_TAB}" tab: pick a day to see how many people were followed.`);
    PropertiesService.getScriptProperties().setProperty('SCHEMA_VERSION', String(SCHEMA_VERSION));
    return report.length ? report : ['All tabs and columns were already in place.'];
  });
}

/**
 * Upgrades the sheet if it was set up by an older version of the code.
 * Cheap when nothing is needed (one property read). Called at the start of
 * every API request, when the sheet is opened, and by the cleanup trigger.
 */
function ensureSchema_() {
  const props = PropertiesService.getScriptProperties();
  const current = parseInt(props.getProperty('SCHEMA_VERSION'), 10) || 0;
  if (current >= SCHEMA_VERSION) return false;
  // If an upgrade fails, don't retry it on every request (that would keep the
  // sheet busy); try again at most every 10 minutes. The menu always runs it.
  const lastTry = parseInt(props.getProperty('SCHEMA_UPGRADE_TRIED_AT'), 10) || 0;
  const nowMs = now_().getTime();
  if (nowMs - lastTry < 10 * 60 * 1000) return false;
  props.setProperty('SCHEMA_UPGRADE_TRIED_AT', String(nowMs));
  const t0 = Date.now();
  try {
    setupSheets_();
  } finally {
    noteTiming_('upgrade', Date.now() - t0);
  }
  return true;
}

/** Older versions stored operator ids in Targets.claimed_by. Move them to claimed_by_id. */
function migrateClaimedByIds_(sheet) {
  const width = sheet.getLastColumn();
  const header = sheet.getRange(1, 1, 1, width).getValues()[0].map((h) => String(h).trim());
  const by = header.indexOf('claimed_by');
  const byId = header.indexOf('claimed_by_id');
  const last = sheet.getLastRow();
  if (by === -1 || byId === -1 || last < 2) return 0;
  const data = sheet.getRange(2, 1, last - 1, width).getValues();
  let moved = 0;
  data.forEach((row) => {
    const v = String(row[by]).trim();
    if (/^op_[a-f0-9]{16}$/.test(v) && !String(row[byId]).trim()) {
      row[byId] = v;
      moved++;
    }
  });
  if (moved) sheet.getRange(2, byId + 1, data.length, 1).setValues(data.map((r) => [r[byId]]));
  return moved;
}

/** Rewrites the tab so its columns follow `order`; unknown columns keep their order after. */
function orderColumns_(sheet, order) {
  const width = sheet.getLastColumn();
  const last = Math.max(sheet.getLastRow(), 1);
  const data = sheet.getRange(1, 1, last, width).getValues();
  const header = data[0].map((h) => String(h).trim());
  const wanted = order.filter((h) => header.indexOf(h) !== -1);
  const extras = header.map((h, i) => i).filter((i) => order.indexOf(header[i]) === -1 && header[i] !== '');
  const indexes = wanted.map((h) => header.indexOf(h)).concat(extras);
  if (indexes.length === width && indexes.every((v, i) => v === i)) return false;
  const out = data.map((row) => {
    const r = indexes.map((i) => row[i]);
    while (r.length < width) r.push('');
    return r;
  });
  sheet.getRange(1, 1, last, width).setValues(out);
  return true;
}

function formatSheet_(sheet, name) {
  const width = sheet.getLastColumn();
  sheet.setFrozenRows(1);
  sheet.getRange(1, 1, 1, width).setFontWeight('bold');
  // Store everything as plain text so Sheets never reformats ids or timestamps.
  sheet.getRange(1, 1, sheet.getMaxRows(), width).setNumberFormat('@');
  const header = sheet.getRange(1, 1, 1, width).getValues()[0].map((h) => String(h).trim());
  header.forEach((h, i) => {
    if (HIDDEN_COLUMNS[name].indexOf(h) !== -1) sheet.hideColumns(i + 1);
    else if (HEADERS[name].indexOf(h) !== -1) sheet.showColumns(i + 1);
  });
}

function menuSetupSheets() {
  const report = setupSheets_();
  report.push(ensureDailyTrigger_()
    ? `"${DAILY_TAB}" updates every ${DAILY_REFRESH_MINUTES} minutes.`
    : `The ${DAILY_REFRESH_MINUTES}-minute timer for "${DAILY_TAB}" could not be started. It still updates when you change the day.`);
  SpreadsheetApp.getUi().alert('Setup complete', report.join('\n'), SpreadsheetApp.getUi().ButtonSet.OK);
}

/**
 * Fills in missing target ids / PENDING statuses, normalizes usernames and
 * reports rows that the API will skip (invalid usernames, duplicates).
 */
function checkTargets_() {
  return withLock_(() => {
    const table = new Table(SHEETS.TARGETS);
    const iso = now_().toISOString();
    const seen = {};
    const invalid = [];
    const duplicates = [];
    const badStatus = [];
    let fixed = 0;
    table.rows().forEach((t) => {
      if (!t.username && !t.target_id) return; // blank row
      const u = normalizeUsername_(t.username);
      if (!u) { invalid.push(t._row); return; }
      if (seen[u]) { duplicates.push(`${t._row} (@${u}, first on row ${seen[u]})`); return; }
      seen[u] = t._row;
      if (t.status && TARGET_STATUSES.indexOf(t.status) === -1) { badStatus.push(t._row); return; }
      const changes = {};
      if (!t.target_id) changes.target_id = newId_('tgt_');
      if (!t.status) changes.status = 'PENDING';
      if (u !== t.username) changes.username = u;
      if (Object.keys(changes).length) {
        changes.updated_at = iso;
        table.update(t, changes);
        fixed++;
      }
    });
    return { fixed, invalid, duplicates, badStatus };
  });
}

function menuCheckTargets() {
  const r = checkTargets_();
  const lines = [`Rows filled in or tidied: ${r.fixed}.`];
  if (r.invalid.length) lines.push(`Invalid usernames (skipped by the extension) on rows: ${r.invalid.join(', ')}.`);
  if (r.duplicates.length) lines.push(`Duplicate usernames (skipped): ${r.duplicates.join('; ')}.`);
  if (r.badStatus.length) lines.push(`Unknown status (use ${TARGET_STATUSES.join(', ')}) on rows: ${r.badStatus.join(', ')}.`);
  if (lines.length === 1) lines.push('No problems found.');
  SpreadsheetApp.getUi().alert('Targets checked', lines.join('\n\n'), SpreadsheetApp.getUi().ButtonSet.OK);
}

// -------------------------------------------------------------- operators

/** Creates an operator row and an access key. Returns { operator_id, token }. */
function addOperator_(name) {
  const clean = sanitizeText_(name, 60);
  if (!clean) throw new ApiError('BAD_REQUEST', 'Enter a name for the operator.');
  return withLock_(() => {
    const table = new Table(SHEETS.OPERATORS);
    requireUniqueOperatorName_(table, clean, null);
    const iso = now_().toISOString();
    const operatorId = 'op_' + Utilities.getUuid().replace(/-/g, '').slice(0, 16);
    table.append({ operator_id: operatorId, operator_name: clean, status: 'ACTIVE', created_at: iso, updated_at: iso });
    return { operator_id: operatorId, token: issueOperatorToken_(operatorId) };
  });
}

function setOperatorStatus_(operatorId, status) {
  requireEnum_(status, OPERATOR_STATUSES, 'status');
  return withLock_(() => {
    const table = new Table(SHEETS.OPERATORS);
    const row = table.find((r) => r.operator_id === operatorId);
    if (!row) throw new ApiError('NOT_FOUND', `No operator with id ${operatorId}.`);
    table.update(row, { status, updated_at: now_().toISOString() });
    if (status === 'DISABLED') {
      revokeOperatorToken_(operatorId);
      const targets = new Table(SHEETS.TARGETS);
      const iso = now_().toISOString();
      targets.filter((t) => t.status === 'CLAIMED' && t.claimed_by_id === operatorId)
        .forEach((t) => releaseTargetRow_(targets, t, iso));
    }
    // Their accounts stop (or start) receiving targets.
    rebalanceTargetsUnlocked_({ operators: table });
    return row;
  });
}

function showKey_(title, operatorId, token) {
  const html = HtmlService.createHtmlOutput(
    '<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.5">' +
    '<p>Give these two values to the operator. <b>The access key is shown only once.</b> ' +
    'If it is lost, use "Reset operator access key".</p>' +
    '<p>Operator ID<br><input style="width:100%;font-family:monospace" readonly onclick="this.select()" value="' + operatorId + '"></p>' +
    '<p>Access key<br><input style="width:100%;font-family:monospace" readonly onclick="this.select()" value="' + token + '"></p>' +
    '<p>Web App URL: Deploy &gt; Manage deployments &gt; copy the URL ending in <code>/exec</code>.</p></div>'
  ).setWidth(520).setHeight(320);
  SpreadsheetApp.getUi().showModalDialog(html, title);
}

function promptValue_(title, label) {
  const ui = SpreadsheetApp.getUi();
  const res = ui.prompt(title, label, ui.ButtonSet.OK_CANCEL);
  if (res.getSelectedButton() !== ui.Button.OK) return null;
  return res.getResponseText().trim();
}

function menuAddOperator() {
  const name = promptValue_('Add operator', 'Operator name (for example, "Jordan"):');
  if (name === null) return;
  try {
    const r = addOperator_(name);
    showKey_('Operator added', r.operator_id, r.token);
  } catch (err) {
    SpreadsheetApp.getUi().alert(err.message);
  }
}

function menuResetOperatorKey() {
  const id = promptValue_('Reset access key', 'Operator ID (from the Operators tab). The old key stops working immediately:');
  if (id === null) return;
  const row = new Table(SHEETS.OPERATORS).find((r) => r.operator_id === id);
  if (!row) { SpreadsheetApp.getUi().alert(`No operator with id ${id}.`); return; }
  if (row.status !== 'ACTIVE') { SpreadsheetApp.getUi().alert('Re-enable this operator first.'); return; }
  showKey_('New access key', id, issueOperatorToken_(id));
}

function menuDisableOperator() {
  const id = promptValue_('Disable operator', 'Operator ID to disable. Their access key is revoked and their claims are released:');
  if (id === null) return;
  try {
    setOperatorStatus_(id, 'DISABLED');
    SpreadsheetApp.getUi().alert(`Operator ${id} disabled.`);
  } catch (err) {
    SpreadsheetApp.getUi().alert(err.message);
  }
}

function menuEnableOperator() {
  const id = promptValue_('Re-enable operator', 'Operator ID to re-enable. A new access key will be issued:');
  if (id === null) return;
  try {
    setOperatorStatus_(id, 'ACTIVE');
    showKey_('Operator re-enabled', id, issueOperatorToken_(id));
  } catch (err) {
    SpreadsheetApp.getUi().alert(err.message);
  }
}

// ----------------------------------------------------------- claim cleanup

/** Returns expired claims to the queue. Run by a time trigger and from the menu. */
function releaseExpiredClaims_() {
  return withLock_(() => {
    const nowMs = now_().getTime();
    const iso = new Date(nowMs).toISOString();
    const table = new Table(SHEETS.TARGETS);
    const expired = table.filter((t) => t.status === 'CLAIMED' && isClaimExpired_(t, nowMs));
    expired.forEach((t) => releaseTargetRow_(table, t, iso));
    return expired.length;
  });
}

/** Time-driven trigger entry point (installed by menuInstallTriggers). */
function scheduledReleaseExpiredClaims() {
  try {
    ensureSchema_();
    releaseExpiredClaims_();
  } catch (err) {
    console.error('releaseExpiredClaims failed: ' + (err && err.message));
  }
}

function menuReleaseExpiredClaims() {
  const n = releaseExpiredClaims_();
  SpreadsheetApp.getUi().alert(`Released ${n} expired claim(s).`);
}

function menuInstallTriggers() {
  ScriptApp.getProjectTriggers()
    .filter((t) => t.getHandlerFunction() === 'scheduledReleaseExpiredClaims')
    .forEach((t) => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('scheduledReleaseExpiredClaims').timeBased().everyMinutes(15).create();
  SpreadsheetApp.getUi().alert('Expired claims will now be released automatically every 15 minutes.');
}

// ------------------------------------------------------- split and names

function menuRebalanceTargets() {
  const r = withLock_(() => rebalanceTargetsUnlocked_());
  const ui = SpreadsheetApp.getUi();
  if (!r.accounts) { ui.alert('There are no active Instagram accounts to split targets across yet.'); return; }
  const lines = [`${r.pending} pending target(s) across ${r.accounts} active account(s). ${r.moved} moved.`, '']
    .concat(r.perAccount.map((a) => `@${a.username} (${a.operator_name}): ${a.pending}`));
  ui.alert('Targets split', lines.join('\n'), ui.ButtonSet.OK);
}

function menuRefreshNames() {
  const n = withLock_(() => refreshDisplayNamesUnlocked_());
  SpreadsheetApp.getUi().alert(n ? `Updated ${n} name cell(s).` : 'All names were already up to date.');
}
