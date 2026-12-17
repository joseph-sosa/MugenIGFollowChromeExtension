/**
 * Assign.js — splitting targets across Instagram accounts, and keeping the
 * readable name columns in step with the hidden ID columns.
 *
 * Every Target can be assigned to one Instagram account (assigned_account_id).
 * New targets are spread evenly over all ACTIVE accounts whose operator is
 * ACTIVE, always topping up the account with the fewest open targets. When
 * accounts are added, paused, removed or an operator is disabled, PENDING
 * targets are rebalanced with as few moves as possible.
 *
 * claimNext gives an account its own targets first, then any target with no
 * active owner (unassigned, or assigned to a paused/removed account).
 *
 * The *Unlocked_ functions must be called while holding the script lock.
 */

/** id -> display name maps for all three kinds of reference. */
function nameLookups_(accountsTable, operatorsTable, targetsTable) {
  const operators = {};
  operatorsTable.rows().forEach((o) => { if (o.operator_id) operators[o.operator_id] = o; });
  const accounts = {};
  accountsTable.rows().forEach((a) => { if (a.account_id) accounts[a.account_id] = a; });
  const targets = {};
  if (targetsTable) targetsTable.rows().forEach((t) => { if (t.target_id) targets[t.target_id] = t; });
  return {
    operators,
    accounts,
    targets,
    operatorName: (id) => (operators[id] ? operators[id].operator_name : ''),
    accountName: (id) => (accounts[id] ? accounts[id].username : ''),
    targetName: (id) => (targets[id] ? targets[id].username : ''),
  };
}

/** Accounts that can receive targets: ACTIVE, owned by an ACTIVE operator. In sheet order. */
function assignableAccounts_(accountsTable, operatorsTable) {
  const activeOps = {};
  operatorsTable.rows().forEach((o) => { if (o.status === 'ACTIVE') activeOps[o.operator_id] = o; });
  return accountsTable.rows()
    .filter((a) => a.account_id && a.status === 'ACTIVE' && activeOps[a.operator_id])
    .map((a) => ({ account_id: a.account_id, username: a.username, operator_id: a.operator_id, operator_name: activeOps[a.operator_id].operator_name }));
}

function isOpenTarget_(t) {
  return t.status === 'PENDING' || t.status === '' || t.status === 'CLAIMED';
}

function isPendingTarget_(t) {
  return (t.status === 'PENDING' || t.status === '') && !!normalizeUsername_(t.username);
}

/**
 * Picks an account for each of n new targets, always the one with the fewest
 * open targets so repeated imports stay even. Returns an array of accounts.
 */
function pickAccountsBalanced_(n, accounts, targetRows) {
  if (!accounts.length) return new Array(n).fill(null);
  const load = {};
  accounts.forEach((a) => { load[a.account_id] = 0; });
  targetRows.forEach((t) => {
    if (isOpenTarget_(t) && t.assigned_account_id in load) load[t.assigned_account_id]++;
  });
  const out = [];
  for (let i = 0; i < n; i++) {
    let best = accounts[0];
    for (let j = 1; j < accounts.length; j++) {
      if (load[accounts[j].account_id] < load[best.account_id]) best = accounts[j];
    }
    load[best.account_id]++;
    out.push(best);
  }
  return out;
}

function assignmentFields_(account) {
  return account
    ? { assigned_account_id: account.account_id, assigned_account: account.username, assigned_operator: account.operator_name }
    : { assigned_account_id: '', assigned_account: '', assigned_operator: '' };
}

/**
 * Evens out PENDING targets across assignable accounts with as few moves as
 * possible. Claimed and finished targets never move. Returns a summary.
 */
function rebalanceTargetsUnlocked_(tables) {
  const t = tables || {};
  const accountsTable = t.accounts || new Table(SHEETS.ACCOUNTS);
  const operatorsTable = t.operators || new Table(SHEETS.OPERATORS);
  const targetsTable = t.targets || new Table(SHEETS.TARGETS);
  const accounts = assignableAccounts_(accountsTable, operatorsTable);
  const pending = targetsTable.rows().filter(isPendingTarget_);
  const summary = { accounts: accounts.length, pending: pending.length, moved: 0, perAccount: [] };
  if (!accounts.length || !pending.length) return summary;

  // Quotas: as even as possible; the first (pending % accounts) accounts get one extra.
  const base = Math.floor(pending.length / accounts.length);
  const extra = pending.length % accounts.length;
  const quota = {};
  const kept = {};
  accounts.forEach((a, i) => { quota[a.account_id] = base + (i < extra ? 1 : 0); kept[a.account_id] = 0; });

  const pool = [];
  pending.forEach((row) => {
    const id = row.assigned_account_id;
    if (id in quota && kept[id] < quota[id]) kept[id]++;
    else pool.push(row);
  });

  let changed = false;
  let k = 0;
  accounts.forEach((a) => {
    while (kept[a.account_id] < quota[a.account_id] && k < pool.length) {
      targetsTable.setFields(pool[k++], assignmentFields_(a));
      kept[a.account_id]++;
      summary.moved++;
      changed = true;
    }
  });
  // Keep displayed names fresh on rows that didn't move.
  pending.forEach((row) => {
    const a = accounts.find((x) => x.account_id === row.assigned_account_id);
    if (a && (row.assigned_account !== a.username || row.assigned_operator !== a.operator_name)) {
      targetsTable.setFields(row, assignmentFields_(a));
      changed = true;
    }
  });
  if (changed) targetsTable.writeColumns(['assigned_account_id', 'assigned_account', 'assigned_operator']);
  summary.perAccount = accounts.map((a) => ({ username: a.username, operator_name: a.operator_name, pending: kept[a.account_id] }));
  return summary;
}

/**
 * Fills assigned_account on finished targets that have none, using the
 * account from the latest ActivityLog row for that target. Returns the count.
 */
function backfillFinishedAssignmentsUnlocked_() {
  const operatorsTable = new Table(SHEETS.OPERATORS);
  const accountsTable = new Table(SHEETS.ACCOUNTS);
  const targetsTable = new Table(SHEETS.TARGETS);
  const L = nameLookups_(accountsTable, operatorsTable, null);
  const lastAccount = {};
  new Table(SHEETS.ACTIVITY).rows().forEach((r) => {
    if (!r.target_id || !r.account_id) return;
    const t = parseTime_(r.created_at) || 0;
    if (!lastAccount[r.target_id] || t >= lastAccount[r.target_id].t) lastAccount[r.target_id] = { t, id: r.account_id };
  });
  let filled = 0;
  targetsTable.rows().forEach((row) => {
    if (FINAL_TARGET_STATUSES.indexOf(row.status) === -1 || row.assigned_account_id) return;
    const hit = lastAccount[row.target_id];
    const acc = hit && L.accounts[hit.id];
    if (!acc) return;
    targetsTable.setFields(row, assignmentFields_({ account_id: acc.account_id, username: acc.username, operator_name: L.operatorName(acc.operator_id) }));
    filled++;
  });
  if (filled) targetsTable.writeColumns(['assigned_account_id', 'assigned_account', 'assigned_operator']);
  return filled;
}

/**
 * Re-derives every readable name column from the hidden IDs. Only writes
 * columns that actually changed. Run after renames and by "Set up sheets".
 */
function refreshDisplayNamesUnlocked_() {
  const operatorsTable = new Table(SHEETS.OPERATORS);
  const accountsTable = new Table(SHEETS.ACCOUNTS);
  const targetsTable = new Table(SHEETS.TARGETS);
  const activityTable = new Table(SHEETS.ACTIVITY);
  const L = nameLookups_(accountsTable, operatorsTable, targetsTable);
  let updated = 0;

  const sync = (table, mapping) => {
    const changed = {};
    table.rows().forEach((row) => {
      Object.keys(mapping).forEach((col) => {
        const want = mapping[col](row);
        if (want === null || row[col] === want) return;
        table.setFields(row, { [col]: want });
        changed[col] = true;
        updated++;
      });
    });
    const cols = Object.keys(changed);
    if (cols.length) table.writeColumns(cols);
  };

  // A blank or unknown id leaves the existing text alone (null), so hand-typed
  // notes in old rows aren't wiped.
  const byId = (fn, idCol) => (row) => (row[idCol] ? (fn(row[idCol]) || null) : null);
  sync(accountsTable, { operator: byId(L.operatorName, 'operator_id') });
  sync(targetsTable, {
    claimed_by: (row) => (row.claimed_by_id ? L.operatorName(row.claimed_by_id) || row.claimed_by : ''),
    assigned_account: (row) => (row.assigned_account_id ? L.accountName(row.assigned_account_id) || row.assigned_account : ''),
    assigned_operator: (row) => {
      if (!row.assigned_account_id) return '';
      const acc = L.accounts[row.assigned_account_id];
      return acc ? L.operatorName(acc.operator_id) : row.assigned_operator;
    },
  });
  sync(activityTable, {
    operator: byId(L.operatorName, 'operator_id'),
    account: byId(L.accountName, 'account_id'),
    target: byId(L.targetName, 'target_id'),
  });
  return updated;
}
