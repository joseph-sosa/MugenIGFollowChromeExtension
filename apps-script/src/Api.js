/**
 * Api.js — endpoint handlers. Each takes (operator, payload) and returns plain
 * data. Every write happens inside withLock_ so two operators can never
 * interleave changes to the same rows.
 */

function publicOperator_(op) {
  return { operator_id: op.operator_id, operator_name: op.operator_name, status: op.status };
}

function publicAccount_(a) {
  return {
    account_id: a.account_id, username: a.username, status: a.status,
    created_at: a.created_at, updated_at: a.updated_at,
  };
}

function publicTarget_(t) {
  return {
    target_id: t.target_id, username: t.username, status: t.status,
    claimed_at: t.claimed_at, claim_expires_at: t.claim_expires_at,
  };
}

function publicActivity_(r) {
  return {
    activity_id: r.activity_id, account_id: r.account_id, target_id: r.target_id,
    activity_type: r.activity_type, activity_status: r.activity_status,
    created_at: r.created_at, notes: r.notes,
  };
}

/** Finds an account that belongs to this operator. NOT_FOUND otherwise (no leaking of others' ids). */
function requireOwnedAccount_(operator, accountId, opts) {
  const id = requireId_(accountId, 'account_id');
  const table = (opts && opts.table) || new Table(SHEETS.ACCOUNTS);
  const acc = table.find((a) => a.account_id === id && a.operator_id === operator.operator_id);
  if (!acc || acc.status === 'REMOVED') {
    throw new ApiError('NOT_FOUND', 'That Instagram account is not registered to you.');
  }
  if (opts && opts.requireActive && acc.status !== 'ACTIVE') {
    throw new ApiError('BAD_REQUEST', `@${acc.username} is ${acc.status.toLowerCase()}. Set it to active first.`);
  }
  return acc;
}

function isClaimExpired_(t, nowMs) {
  const exp = parseTime_(t.claim_expires_at);
  return isNaN(exp) || exp <= nowMs;
}

/** Clears a claim so the target returns to the queue. */
function releaseTargetRow_(table, t, iso) {
  table.update(t, { status: 'PENDING', claimed_by: '', claimed_by_id: '', claimed_at: '', claim_expires_at: '', updated_at: iso });
}

// ---------------------------------------------------------------- operators

/** Operator names are shown instead of ids, so they must be unique (case-insensitive). */
function requireUniqueOperatorName_(table, name, exceptId) {
  const clash = table.find((r) => r.operator_id !== exceptId && String(r.operator_name).toLowerCase() === name.toLowerCase());
  if (clash) throw new ApiError('CONFLICT', `Another operator is already called "${name}". Pick a different name.`);
}

function apiPing_(operator) {
  return { operator: publicOperator_(operator), serverTime: now_().toISOString() };
}

/**
 * Confirms the operator's identity from a Chrome profile and optionally sets
 * their display name. Operators themselves are created by the owner (menu).
 */
function apiRegisterOperator_(operator, p) {
  if (p.operator_name === undefined || p.operator_name === '') return { operator: publicOperator_(operator) };
  const name = sanitizeText_(p.operator_name, 60);
  if (!name) throw new ApiError('BAD_REQUEST', 'Operator name cannot be empty.');
  return withLock_(() => {
    const table = new Table(SHEETS.OPERATORS);
    const row = table.find((r) => r.operator_id === operator.operator_id);
    if (row.operator_name === name) return { operator: publicOperator_(row) };
    requireUniqueOperatorName_(table, name, operator.operator_id);
    table.update(row, { operator_name: name, updated_at: now_().toISOString() });
    refreshDisplayNamesUnlocked_();
    return { operator: publicOperator_(row) };
  });
}

// ---------------------------------------------------------------- accounts

function apiRegisterAccount_(operator, p) {
  const username = requireUsername_(p.username, 'username');
  return withLock_(() => {
    const table = new Table(SHEETS.ACCOUNTS);
    const iso = now_().toISOString();
    const live = table.find((a) => a.username === username && a.status !== 'REMOVED');
    if (live) {
      if (live.operator_id !== operator.operator_id) {
        throw new ApiError('CONFLICT', `@${username} is already registered by another operator.`);
      }
      return { account: publicAccount_(live), created: false };
    }
    const removed = table.find((a) => a.username === username && a.operator_id === operator.operator_id);
    let row;
    let created = false;
    if (removed) {
      row = table.update(removed, { status: 'ACTIVE', operator: operator.operator_name, updated_at: iso });
    } else {
      row = table.append({
        account_id: newId_('acc_'), operator: operator.operator_name, operator_id: operator.operator_id, username,
        status: 'ACTIVE', created_at: iso, updated_at: iso,
      });
      created = true;
    }
    rebalanceTargetsUnlocked_({ accounts: table });
    return { account: publicAccount_(row), created };
  });
}

function apiUpdateAccount_(operator, p) {
  return withLock_(() => {
    const table = new Table(SHEETS.ACCOUNTS);
    const acc = requireOwnedAccount_(operator, p.account_id, { table });
    const changes = {};
    if (p.status !== undefined) changes.status = requireEnum_(p.status, ACCOUNT_STATUSES, 'status');
    if (p.username !== undefined) {
      const username = requireUsername_(p.username, 'username');
      const clash = table.find((a) => a.username === username && a.status !== 'REMOVED' && a.account_id !== acc.account_id);
      if (clash) throw new ApiError('CONFLICT', `@${username} is already registered.`);
      changes.username = username;
    }
    if (!Object.keys(changes).length) throw new ApiError('BAD_REQUEST', 'Nothing to update.');
    changes.updated_at = now_().toISOString();
    const statusChanged = changes.status !== undefined && changes.status !== acc.status;
    table.update(acc, changes);
    if (changes.username) refreshDisplayNamesUnlocked_();
    if (statusChanged) rebalanceTargetsUnlocked_({ accounts: table });
    return { account: publicAccount_(acc) };
  });
}

// ---------------------------------------------------------------- targets

/**
 * Atomically claims the next available target for this operator.
 * Uses LockService.getScriptLock() (via withLock_) so two operators can never
 * receive the same target. Expired claims are treated as available again.
 */
function apiClaimNext_(operator, p) {
  const account = requireOwnedAccount_(operator, p.account_id, { requireActive: true });
  return withLock_(() => claimNextCore_(operator, account, {}));
}

/** Claims the next target for an account. Caller holds the lock. */
function claimNextCore_(operator, account, ctx) {
  {
    const nowMs = now_().getTime();
    const iso = new Date(nowMs).toISOString();
    const ttl = getConfig_().claimTtlMinutes;
    const table = tableFrom_(ctx, SHEETS.TARGETS);
    const rows = table.rows();

    // One active claim per operator: a repeated request returns the same target.
    const mine = rows.find((t) => t.status === 'CLAIMED' && t.claimed_by_id === operator.operator_id && !isClaimExpired_(t, nowMs));
    if (mine) return { target: publicTarget_(mine), reused: true, claimTtlMinutes: ttl };

    // Targets assigned to this account come first; then any target whose
    // assigned account can't use it (none, paused, removed, operator disabled).
    const assignable = {};
    assignableAccounts_(tableFrom_(ctx, SHEETS.ACCOUNTS), tableFrom_(ctx, SHEETS.OPERATORS)).forEach((a) => { assignable[a.account_id] = true; });
    const seen = {};
    let ownPick = null;
    let freePick = null;
    for (let i = 0; i < rows.length && !ownPick; i++) {
      const t = rows[i];
      const username = normalizeUsername_(t.username);
      if (!username) continue; // invalid row; reported by "Check targets" in the menu
      if (seen[username]) continue; // duplicate username further down the sheet
      seen[username] = true;
      const status = t.status || 'PENDING';
      const available = status === 'PENDING' || (status === 'CLAIMED' && isClaimExpired_(t, nowMs));
      if (!available) continue;
      if (t.assigned_account_id === account.account_id) ownPick = { row: t, username };
      else if (!freePick && !assignable[t.assigned_account_id]) freePick = { row: t, username };
    }
    const next = ownPick || freePick;
    if (!next) return { target: null, claimTtlMinutes: ttl };

    table.update(next.row, {
      target_id: next.row.target_id || newId_('tgt_'),
      username: next.username,
      status: 'CLAIMED',
      claimed_by: operator.operator_name,
      claimed_by_id: operator.operator_id,
      claimed_at: iso,
      claim_expires_at: new Date(nowMs + ttl * 60000).toISOString(),
      updated_at: iso,
    });
    return { target: publicTarget_(next.row), reused: false, claimTtlMinutes: ttl };
  }
}

/** Extends the operator's claim. If it lapsed but nobody took it, re-claims it. */
function apiHeartbeat_(operator, p) {
  const targetId = requireId_(p.target_id, 'target_id');
  return withLock_(() => {
    const nowMs = now_().getTime();
    const iso = new Date(nowMs).toISOString();
    const ttl = getConfig_().claimTtlMinutes;
    const table = new Table(SHEETS.TARGETS);
    const t = table.find((r) => r.target_id === targetId);
    if (!t) throw new ApiError('NOT_FOUND', 'That target no longer exists in the sheet.');
    const mineStill = t.status === 'CLAIMED' && t.claimed_by_id === operator.operator_id;
    const free = t.status === 'PENDING' || t.status === '' || (t.status === 'CLAIMED' && isClaimExpired_(t, nowMs));
    if (!mineStill && !free) {
      throw new ApiError('CLAIM_LOST', `@${t.username} is no longer yours — another operator has it or it was finished.`);
    }
    const changes = { status: 'CLAIMED', claimed_by: operator.operator_name, claimed_by_id: operator.operator_id, claim_expires_at: new Date(nowMs + ttl * 60000).toISOString(), updated_at: iso };
    if (!mineStill) changes.claimed_at = iso;
    table.update(t, changes);
    return { target: publicTarget_(t), claimTtlMinutes: ttl };
  });
}

function apiReleaseClaim_(operator, p) {
  const targetId = requireId_(p.target_id, 'target_id');
  return withLock_(() => {
    const table = new Table(SHEETS.TARGETS);
    const t = table.find((r) => r.target_id === targetId);
    if (!t || t.status !== 'CLAIMED' || t.claimed_by_id !== operator.operator_id) return { released: false };
    releaseTargetRow_(table, t, now_().toISOString());
    return { released: true };
  });
}

/**
 * Finishes a target (FOLLOWED / SKIPPED / ERROR) and records the operator's
 * activity in one locked step. Idempotent on activity_id: a retried request
 * returns { duplicate: true } and changes nothing.
 *
 * The activity is always recorded (the operator did the work), but the target
 * row only changes when the caller still holds the claim or nobody does.
 */
function apiUpdateStatus_(operator, p) {
  return withLock_(() => updateStatusCore_(operator, p, {}));
}

/** One target result. Caller holds the lock; ctx shares tables across a batch. */
function updateStatusCore_(operator, p, ctx) {
  const targetId = requireId_(p.target_id, 'target_id');
  const status = requireEnum_(p.status, FINAL_TARGET_STATUSES, 'status');
  const activityId = requireId_(p.activity_id, 'activity_id');
  const notes = sanitizeText_(p.notes, 500);
  {
    const nowMs = now_().getTime();
    const iso = new Date(nowMs).toISOString();
    const accounts = tableFrom_(ctx, SHEETS.ACCOUNTS);
    const acc = requireOwnedAccount_(operator, p.account_id, { table: accounts });
    const activity = tableFrom_(ctx, SHEETS.ACTIVITY);
    if (activity.find((r) => r.activity_id === activityId)) {
      return { duplicate: true, targetUpdated: false, activity_id: activityId };
    }
    const targets = tableFrom_(ctx, SHEETS.TARGETS);
    const t = targets.find((r) => r.target_id === targetId);
    if (!t) throw new ApiError('NOT_FOUND', 'That target no longer exists in the sheet.');

    let targetUpdated = false;
    let reason = '';
    const heldByMe = t.status === 'CLAIMED' && t.claimed_by_id === operator.operator_id;
    const unclaimed = t.status === 'PENDING' || t.status === '' || (t.status === 'CLAIMED' && !t.claimed_by_id);
    if (heldByMe || unclaimed) {
      // Record which account actually did it, so finished rows always show an account.
      targets.update(t, Object.assign({ status, claimed_by: operator.operator_name, claimed_by_id: operator.operator_id, claim_expires_at: '', updated_at: iso },
        assignmentFields_({ account_id: acc.account_id, username: acc.username, operator_name: operator.operator_name })));
      targetUpdated = true;
    } else if (t.status === status) {
      reason = 'ALREADY_SET';
    } else if (t.status === 'CLAIMED') {
      reason = 'CLAIM_LOST';
    } else {
      reason = 'ALREADY_FINAL';
    }

    const fullNotes = reason ? (notes ? notes + ' ' : '') + `[target not changed: ${reason}]` : notes;
    activity.append({
      activity_id: activityId,
      operator: operator.operator_name,
      account: acc.username,
      target: t.username,
      operator_id: operator.operator_id,
      account_id: acc.account_id,
      target_id: t.target_id,
      activity_type: STATUS_TO_ACTIVITY_TYPE[status],
      activity_status: status === 'ERROR' ? 'ATTEMPTED' : 'COMPLETED',
      created_at: clientTimeOrNow_(p.created_at, nowMs),
      notes: fullNotes,
    });
    return { duplicate: false, targetUpdated, reason, target: publicTarget_(t), activity_id: activityId };
  }
}

// ---------------------------------------------------------------- activity

/**
 * Stores operator-recorded activity (e.g. logged manually or while offline).
 * Returns which records were accepted, which were duplicates, and which were
 * rejected with a reason. Rejected records do not block the others.
 */
function apiSyncActivity_(operator, p) {
  if (!Array.isArray(p.records) || p.records.length === 0) {
    throw new ApiError('BAD_REQUEST', '"records" must be a non-empty list.');
  }
  if (p.records.length > MAX_SYNC_BATCH) {
    throw new ApiError('BAD_REQUEST', `Send at most ${MAX_SYNC_BATCH} records at a time.`);
  }
  return withLock_(() => syncActivityCore_(operator, p.records, {}));
}

/** Stores activity records. Caller holds the lock. */
function syncActivityCore_(operator, records, ctx) {
  {
    const p = { records };
    const nowMs = now_().getTime();
    const accounts = tableFrom_(ctx, SHEETS.ACCOUNTS);
    const activity = tableFrom_(ctx, SHEETS.ACTIVITY);
    const targets = tableFrom_(ctx, SHEETS.TARGETS);
    const existing = {};
    activity.rows().forEach((r) => { existing[r.activity_id] = true; });

    const accepted = [];
    const duplicates = [];
    const rejected = [];
    const toWrite = [];
    p.records.forEach((rec) => {
      const id = rec && typeof rec.activity_id === 'string' ? rec.activity_id : '';
      try {
        if (!rec || typeof rec !== 'object') throw new ApiError('BAD_REQUEST', 'Record must be an object.');
        requireId_(rec.activity_id, 'activity_id');
        if (existing[id]) { duplicates.push(id); return; }
        const acc = requireOwnedAccount_(operator, rec.account_id, { table: accounts });
        const type = requireEnum_(rec.activity_type, ACTIVITY_TYPES, 'activity_type');
        const status = requireEnum_(rec.activity_status || 'RECORDED', ACTIVITY_STATUSES, 'activity_status');
        const targetId = optionalId_(rec.target_id, 'target_id');
        const targetRow = targetId ? targets.find((t) => t.target_id === targetId) : null;
        if (targetId && !targetRow) {
          throw new ApiError('NOT_FOUND', 'Referenced target does not exist.');
        }
        let targetName = targetRow ? targetRow.username : '';
        if (!targetName && rec.target_username !== undefined && rec.target_username !== '') {
          targetName = requireUsername_(rec.target_username, 'target_username');
        }
        existing[id] = true;
        toWrite.push({
          activity_id: id,
          operator: operator.operator_name, account: acc.username, target: targetName,
          operator_id: operator.operator_id, account_id: acc.account_id, target_id: targetId,
          activity_type: type, activity_status: status,
          created_at: clientTimeOrNow_(rec.created_at, nowMs), notes: sanitizeText_(rec.notes, 500),
        });
        accepted.push(id);
      } catch (err) {
        if (!(err instanceof ApiError)) throw err;
        rejected.push({ activity_id: id, code: err.code, message: err.message });
      }
    });
    activity.appendMany(toWrite);
    return { accepted, duplicates, rejected };
  }
}

/** Everything the popup needs in one round trip. Read-only. */
function apiGetState_(operator) {
  return getStateCore_(operator, {});
}

function getStateCore_(operator, ctx) {
  const nowMs = now_().getTime();
  const tz = Session.getScriptTimeZone() || 'Etc/UTC';
  const today = Utilities.formatDate(new Date(nowMs), tz, 'yyyy-MM-dd');
  const accounts = tableFrom_(ctx, SHEETS.ACCOUNTS)
    .filter((a) => a.operator_id === operator.operator_id && a.status !== 'REMOVED')
    .map(publicAccount_);

  const counts = {};
  accounts.forEach((a) => { counts[a.account_id] = { follows: 0, skips: 0, attempted: 0, recorded: 0, total: 0 }; });
  tableFrom_(ctx, SHEETS.ACTIVITY).rows().forEach((r) => {
    if (r.operator_id !== operator.operator_id || !counts[r.account_id]) return;
    const t = parseTime_(r.created_at);
    if (isNaN(t) || Utilities.formatDate(new Date(t), tz, 'yyyy-MM-dd') !== today) return;
    const c = counts[r.account_id];
    c.total++;
    if (r.activity_type === 'FOLLOW' && r.activity_status !== 'ATTEMPTED') c.follows++;
    if (r.activity_type === 'SKIP') c.skips++;
    if (r.activity_status === 'ATTEMPTED') c.attempted++;
    if (r.activity_status === 'RECORDED') c.recorded++;
  });

  const targetRows = tableFrom_(ctx, SHEETS.TARGETS).rows();
  const claim = targetRows.find((t) => t.status === 'CLAIMED' && t.claimed_by_id === operator.operator_id && !isClaimExpired_(t, nowMs));
  // How many targets are still waiting in each account's own list.
  const targetsLeft = {};
  accounts.forEach((a) => { targetsLeft[a.account_id] = 0; });
  targetRows.forEach((t) => {
    if (t.assigned_account_id in targetsLeft && isPendingTarget_(t)) targetsLeft[t.assigned_account_id]++;
  });
  return {
    targetsLeft,
    operator: publicOperator_(operator),
    accounts,
    todayCounts: counts,
    today,
    timeZone: tz,
    currentClaim: claim ? publicTarget_(claim) : null,
    claimTtlMinutes: getConfig_().claimTtlMinutes,
    serverTime: new Date(nowMs).toISOString(),
  };
}

function apiListActivity_(operator, p) {
  let accountId = '';
  if (p.account_id) accountId = requireOwnedAccount_(operator, p.account_id).account_id;
  let limit = parseInt(p.limit, 10);
  if (!(limit >= 1 && limit <= 100)) limit = 30;
  const targets = {};
  new Table(SHEETS.TARGETS).rows().forEach((t) => { if (t.target_id) targets[t.target_id] = t.username; });
  const rows = new Table(SHEETS.ACTIVITY)
    .filter((r) => r.operator_id === operator.operator_id && (!accountId || r.account_id === accountId))
    .sort((a, b) => (parseTime_(b.created_at) || 0) - (parseTime_(a.created_at) || 0))
    .slice(0, limit)
    .map((r) => Object.assign(publicActivity_(r), { target_username: targets[r.target_id] || '' }));
  return { activity: rows };
}

// ------------------------------------------------------------- one-trip sync

/**
 * Everything "Update now" needs in a single request and a single lock:
 * target results, manually recorded activity, then fresh state. Each sheet
 * tab is read once. Per-item problems are reported per item, never fail the
 * whole batch.
 */
function apiSync_(operator, p) {
  const statusUpdates = Array.isArray(p.statusUpdates) ? p.statusUpdates : [];
  const records = Array.isArray(p.records) ? p.records : [];
  // Optional: claim the next target in the same request (after the results above).
  const claimFor = p.claimNext && p.claimNext.account_id ? requireOwnedAccount_(operator, p.claimNext.account_id, { requireActive: true }) : null;
  if (statusUpdates.length > MAX_SYNC_BATCH || records.length > MAX_SYNC_BATCH) {
    throw new ApiError('BAD_REQUEST', `Send at most ${MAX_SYNC_BATCH} of each kind at a time.`);
  }
  if (!statusUpdates.length && !records.length && !claimFor) return { statusResults: [], activity: null, claim: null, state: getStateCore_(operator, {}) };
  return withLock_(() => {
    const ctx = {};
    const statusResults = statusUpdates.map((u) => {
      const id = u && typeof u.activity_id === 'string' ? u.activity_id : '';
      try {
        return Object.assign({ activity_id: id, ok: true }, updateStatusCore_(operator, u || {}, ctx));
      } catch (err) {
        if (!(err instanceof ApiError)) throw err;
        return { activity_id: id, ok: false, error: { code: err.code, message: err.message } };
      }
    });
    const activity = records.length ? syncActivityCore_(operator, records, ctx) : null;
    const claim = claimFor ? claimNextCore_(operator, claimFor, ctx) : null;
    return { statusResults, activity, claim, state: getStateCore_(operator, ctx) };
  });
}
