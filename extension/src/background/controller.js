// Business logic for the service worker. Dependencies are injected so this
// module runs under Node tests without Chrome.
//
// Reliability rules:
//  * Every piece of state is read from and written to storage on each
//    operation — nothing important lives only in memory.
//  * All operations run one at a time through a queue, so double clicks or an
//    alarm firing mid-click can't send duplicate requests.
//  * Records to sync go into an outbox first and are removed only after the
//    server acknowledges them; the server de-duplicates by activity_id, so a
//    retry after a crash is always safe.

import { ALARMS, DEFAULTS, LIMITS } from '../lib/constants.js';
import { ApiRequestError, isTransient } from '../lib/api-client.js';
import { classifyError, dueItems, enqueue, isFollow, makeItem, nextDueAt, withRetry } from '../lib/outbox.js';
import { isConfigured, normalizeUsername, validateConfig } from '../lib/validation.js';
import { localDayKey } from '../lib/dates.js';

const ACTIVITY_TYPES = ['FOLLOW', 'SKIP', 'FLAG_ERROR', 'OTHER'];
const FINAL_STATUSES = ['FOLLOWED', 'SKIPPED', 'ERROR'];

class UserError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function createController({ store, callApi, alarms, now = () => Date.now(), uuid, setBadge = () => {} }) {
  let queue = Promise.resolve();
  /** Runs fn after every earlier operation has finished. */
  function serialize(fn) {
    const run = queue.then(fn, fn);
    queue = run.catch(() => {});
    return run;
  }

  const api = (config, action, payload) => callApi(config, action, payload);

  // ------------------------------------------------------------ helpers

  function logEntry(fields) {
    return { sync: 'pending', error: null, note: null, ...fields };
  }

  function updateLog(log, id, changes) {
    return log.map((e) => (e.activity_id === id ? { ...e, ...changes } : e));
  }

  function pushLog(log, entry) {
    return [entry, ...log.filter((e) => e.activity_id !== entry.activity_id)].slice(0, LIMITS.localLogSize);
  }

  function requireConfigured(s) {
    if (!isConfigured(s.config)) throw new UserError('NOT_CONFIGURED', 'Open Settings and enter the details from the project owner first.');
  }

  function selectedAccount(s) {
    return s.accounts.find((a) => a.account_id === s.selectedAccountId) || null;
  }

  async function updateBadge(s) {
    const waiting = s.outbox.length;
    const problem = s.failed.length > 0 || !!s.sync.held;
    try {
      await setBadge({ text: problem ? '!' : waiting ? String(waiting) : '', color: problem ? '#c62828' : '#6d4aff' });
    } catch {
      /* badge is cosmetic */
    }
  }

  async function ensureAlarms(s) {
    if (isConfigured(s.config)) {
      const period = s.config.syncIntervalMinutes || DEFAULTS.syncIntervalMinutes;
      const existing = await alarms.get(ALARMS.SYNC);
      if (!existing || existing.periodInMinutes !== period) {
        await alarms.create(ALARMS.SYNC, { periodInMinutes: period, delayInMinutes: 1 });
      }
    } else {
      await alarms.clear(ALARMS.SYNC);
    }
    if (s.currentTarget && s.session.state === 'ACTIVE') {
      const period = Math.max(1, Math.min(5, Math.floor((s.claimTtlMinutes || DEFAULTS.claimTtlMinutes) / 3)));
      const existing = await alarms.get(ALARMS.HEARTBEAT);
      if (!existing || existing.periodInMinutes !== period) {
        await alarms.create(ALARMS.HEARTBEAT, { periodInMinutes: period, delayInMinutes: period });
      }
    } else {
      await alarms.clear(ALARMS.HEARTBEAT);
    }
  }

  async function scheduleRetry(s) {
    if (s.sync.held || !s.outbox.length) {
      await alarms.clear(ALARMS.RETRY);
      return;
    }
    const due = nextDueAt(s.outbox);
    await alarms.create(ALARMS.RETRY, { when: Math.max(now() + LIMITS.minAlarmDelayMs, due) });
  }

  /** Persists changes and keeps alarms/badge in step. */
  async function commit(s, patch) {
    Object.assign(s, patch);
    await store.set(patch);
    await ensureAlarms(s);
    await updateBadge(s);
    return s;
  }

  function countsFor(s, accountId) {
    const today = localDayKey(now());
    const server = (s.serverCounts.localDay === today && s.serverCounts.counts[accountId]) || { follows: 0, skips: 0, attempted: 0, recorded: 0, total: 0 };
    const pending = s.outbox.filter((i) => i.account_id === accountId && localDayKey(i.createdAt) === today);
    const pendingFollows = pending.filter(isFollow).length;
    const left = (s.serverCounts.targetsLeft || {})[accountId];
    return {
      targetsLeft: typeof left === 'number' ? left : null,
      syncedFollows: server.follows,
      pendingFollows,
      follows: server.follows + pendingFollows,
      skips: server.skips,
      total: server.total + pending.length,
      pending: pending.length,
    };
  }

  /** Snapshot for the popup/options page. Never includes the access key. */
  function buildView(s) {
    const goal = (s.config && s.config.dailyGoal) || DEFAULTS.dailyGoal;
    const accounts = s.accounts.map((a) => ({ ...a, today: countsFor(s, a.account_id) }));
    const selected = accounts.find((a) => a.account_id === s.selectedAccountId) || null;
    const total = accounts.reduce((acc, a) => {
      acc.follows += a.today.follows;
      acc.pending += a.today.pending;
      return acc;
    }, { follows: 0, pending: 0 });
    return {
      configured: isConfigured(s.config),
      settings: s.config ? {
        apiUrl: s.config.apiUrl,
        operatorId: s.config.operatorId,
        hasToken: !!s.config.token,
        dailyGoal: goal,
        syncIntervalMinutes: s.config.syncIntervalMinutes || DEFAULTS.syncIntervalMinutes,
      } : null,
      operator: s.operator,
      accounts,
      selectedAccount: selected,
      dailyGoal: goal,
      totals: total,
      session: s.session,
      currentTarget: s.currentTarget,
      claimTtlMinutes: s.claimTtlMinutes,
      sync: {
        lastSyncAt: s.sync.lastSyncAt,
        lastAttemptAt: s.sync.lastAttemptAt,
        lastError: s.sync.lastError,
        held: s.sync.held,
        pending: s.outbox.length,
        failed: s.failed.length,
      },
      failed: s.failed.map((f) => ({ id: f.id, kind: f.kind, account_id: f.account_id, createdAt: f.createdAt, error: f.lastError, label: f.label })),
      // Only the selected account's follows, so switching accounts never shows another account's list.
      recentFollows: selected
        ? s.localLog.filter((e) => e.account_id === selected.account_id && e.activity_type === 'FOLLOW' && e.activity_status !== 'ATTEMPTED').slice(0, 10)
        : [],
      notice: s.notice,
      now: now(),
    };
  }

  // ---------------------------------------------------------- sync core

  /**
   * Sends due outbox items. Stops early on network trouble (to avoid a chain
   * of timeouts) or on a "hold" error that needs a person to fix settings.
   */
  async function flushOutbox(s, { force = false } = {}) {
    if (!isConfigured(s.config) || !s.outbox.length) return { sent: 0 };
    if (s.sync.held && !force) return { sent: 0, held: true };

    let outbox = s.outbox.slice();
    let failed = s.failed.slice();
    let log = s.localLog.slice();
    let held = null;
    let lastError = null;
    let sent = 0;
    let stop = false;
    const t = now();
    const due = dueItems(outbox, t, force);

    const succeed = (item, note) => {
      outbox = outbox.filter((i) => i.id !== item.id);
      log = updateLog(log, item.id, { sync: 'synced', error: null, note: note || null });
      sent++;
    };
    const handleError = (item, err) => {
      const kind = classifyError(err);
      lastError = { code: err.code, message: err.message, at: new Date(t).toISOString() };
      if (kind === 'hold') {
        held = { code: err.code, message: err.message };
        stop = true;
      } else if (kind === 'fail') {
        outbox = outbox.filter((i) => i.id !== item.id);
        failed = [...failed, { ...item, lastError: { code: err.code, message: err.message } }];
        log = updateLog(log, item.id, { sync: 'failed', error: err.message });
      } else {
        outbox = outbox.map((i) => (i.id === item.id ? withRetry(i, err, t) : i));
        log = updateLog(log, item.id, { error: err.message });
        if (isTransient(err)) stop = true;
      }
    };

    // Target results first, one at a time (each moves a target row).
    for (const item of due.filter((i) => i.kind === 'updateStatus')) {
      if (stop) break;
      try {
        const r = await api(s.config, 'updateStatus', item.payload);
        const note = r && r.targetUpdated === false && r.reason && !r.duplicate
          ? (r.reason === 'CLAIM_LOST' ? 'Saved, but another operator had taken this target.' : 'Saved; target was already finished.')
          : null;
        succeed(item, note);
      } catch (err) {
        handleError(item, err);
      }
    }

    // Manually recorded activity, in batches.
    const activity = due.filter((i) => i.kind === 'activity');
    for (let i = 0; i < activity.length && !stop; i += LIMITS.maxSyncBatch) {
      const batch = activity.slice(i, i + LIMITS.maxSyncBatch);
      try {
        const r = await api(s.config, 'syncActivity', { records: batch.map((b) => b.payload) });
        const ok = new Set([...(r.accepted || []), ...(r.duplicates || [])]);
        const rejected = new Map((r.rejected || []).map((x) => [x.activity_id, x]));
        for (const item of batch) {
          if (ok.has(item.id)) succeed(item);
          else if (rejected.has(item.id)) {
            const x = rejected.get(item.id);
            handleError(item, new ApiRequestError(x.code || 'BAD_REQUEST', x.message || 'Rejected by the server.'));
          } else {
            handleError(item, new ApiRequestError('INTERNAL', 'The server did not confirm this record.'));
          }
        }
      } catch (err) {
        for (const item of batch) handleError(item, err);
      }
    }

    const sync = { ...s.sync, lastAttemptAt: new Date(t).toISOString(), held };
    if (lastError) sync.lastError = lastError;
    await commit(s, { outbox, failed, localLog: log, sync });
    await scheduleRetry(s);
    return { sent, held: !!held };
  }

  /** Pulls accounts, today's totals and any active claim from the sheet. */
  async function refresh(s) {
    const data = await api(s.config, 'getState', {});
    const accounts = Array.isArray(data.accounts) ? data.accounts : [];
    let selectedAccountId = s.selectedAccountId;
    if (!accounts.some((a) => a.account_id === selectedAccountId)) {
      const firstActive = accounts.find((a) => a.status === 'ACTIVE') || accounts[0];
      selectedAccountId = firstActive ? firstActive.account_id : null;
    }
    let currentTarget = s.currentTarget;
    const claim = data.currentClaim;
    if (claim && (!currentTarget || currentTarget.target_id !== claim.target_id)) {
      // The sheet says we hold a target this profile forgot about (e.g. after a crash).
      currentTarget = { ...claim, account_id: (currentTarget && currentTarget.account_id) || selectedAccountId };
    } else if (claim && currentTarget) {
      currentTarget = { ...currentTarget, claim_expires_at: claim.claim_expires_at };
    }
    const patch = {
      operator: data.operator || s.operator,
      accounts,
      selectedAccountId,
      currentTarget,
      claimTtlMinutes: data.claimTtlMinutes || s.claimTtlMinutes,
      serverCounts: { localDay: localDayKey(now()), serverDay: data.today || null, counts: data.todayCounts || {}, targetsLeft: data.targetsLeft || {} },
    };
    await commit(s, patch);
  }

  /** Full sync: send pending records, then refresh from the sheet. */
  async function sync({ force = false } = {}) {
    const s = await store.getAll();
    if (!isConfigured(s.config)) return s;
    if (s.sync.held && !force) return s;
    await flushOutbox(s, { force });
    if (s.sync.held && !force) return s;
    try {
      await refresh(s);
      await commit(s, { sync: { ...s.sync, lastSyncAt: new Date(now()).toISOString(), lastError: s.outbox.length ? s.sync.lastError : null, held: null } });
    } catch (err) {
      const kind = classifyError(err);
      await commit(s, {
        sync: {
          ...s.sync,
          lastAttemptAt: new Date(now()).toISOString(),
          lastError: { code: err.code, message: err.message, at: new Date(now()).toISOString() },
          held: kind === 'hold' ? { code: err.code, message: err.message } : s.sync.held,
        },
      });
      if (force) throw err;
    }
    return s;
  }

  async function bestEffortSync(s) {
    try {
      await flushOutbox(s);
      if (!s.sync.held && s.outbox.length === 0) await refresh(s);
    } catch {
      /* shown via sync status; the outbox keeps the record */
    }
  }

  // ------------------------------------------------------------ actions

  const actions = {
    async getView() {
      return store.getAll();
    },

    async saveSettings({ settings }) {
      const s = await store.getAll();
      const { config, errors } = validateConfig(settings || {}, s.config);
      if (Object.keys(errors).length) {
        const err = new UserError('INVALID_SETTINGS', Object.values(errors)[0]);
        err.fields = errors;
        throw err;
      }
      // Check the details work before saving them.
      const pinged = await api(config, 'registerOperator', settings.operatorName ? { operator_name: settings.operatorName } : {});
      const changedOperator = !s.config || s.config.operatorId !== config.operatorId;
      const patch = {
        config,
        operator: pinged.operator,
        sync: { ...s.sync, held: null, lastError: null },
        notice: { kind: 'success', text: `Connected as ${pinged.operator.operator_name}.` },
      };
      if (changedOperator) {
        // A different operator on this profile: don't carry over the previous one's local data.
        Object.assign(patch, { accounts: [], selectedAccountId: null, currentTarget: null, serverCounts: { localDay: null, serverDay: null, counts: {} }, session: { state: 'IDLE', startedAt: null, pausedAt: null }, localLog: [] });
        if (s.outbox.length) patch.notice = { kind: 'warning', text: `Connected as ${pinged.operator.operator_name}. ${s.outbox.length} unsaved record(s) from the previous operator were kept and will be retried.` };
      }
      await commit(s, patch);
      await bestEffortSync(s);
      return s;
    },

    async syncNow() {
      return sync({ force: true });
    },

    async dismissNotice() {
      const s = await store.getAll();
      return commit(s, { notice: null });
    },

    async selectAccount({ accountId }) {
      const s = await store.getAll();
      if (!s.accounts.some((a) => a.account_id === accountId)) throw new UserError('NOT_FOUND', 'That account is not in your list.');
      if (s.currentTarget && s.currentTarget.account_id !== accountId) {
        throw new UserError('TARGET_OPEN', `Finish or release @${s.currentTarget.username} before switching accounts.`);
      }
      return commit(s, { selectedAccountId: accountId });
    },

    async addAccount({ username }) {
      const s = await store.getAll();
      requireConfigured(s);
      const u = normalizeUsername(username);
      if (!u) throw new UserError('BAD_REQUEST', 'Enter a valid Instagram username (letters, numbers, periods and underscores).');
      const r = await api(s.config, 'registerAccount', { username: u });
      const accounts = [...s.accounts.filter((a) => a.account_id !== r.account.account_id), r.account];
      await commit(s, {
        accounts,
        selectedAccountId: s.selectedAccountId || r.account.account_id,
        notice: { kind: 'success', text: r.created ? `Added @${u}.` : `@${u} is already in your list.` },
      });
      return s;
    },

    async setAccountStatus({ accountId, status }) {
      const s = await store.getAll();
      requireConfigured(s);
      if (!['ACTIVE', 'PAUSED', 'REMOVED'].includes(status)) throw new UserError('BAD_REQUEST', 'Unknown status.');
      if (status !== 'ACTIVE' && s.currentTarget && s.currentTarget.account_id === accountId) {
        throw new UserError('TARGET_OPEN', `Finish or release @${s.currentTarget.username} first.`);
      }
      const r = await api(s.config, 'updateAccount', { account_id: accountId, status });
      let accounts = s.accounts.map((a) => (a.account_id === accountId ? r.account : a));
      let selectedAccountId = s.selectedAccountId;
      if (status === 'REMOVED') {
        accounts = accounts.filter((a) => a.account_id !== accountId);
        if (selectedAccountId === accountId) selectedAccountId = (accounts.find((a) => a.status === 'ACTIVE') || accounts[0] || {}).account_id || null;
      }
      return commit(s, { accounts, selectedAccountId });
    },

    async startSession() {
      const s = await store.getAll();
      requireConfigured(s);
      const acc = selectedAccount(s);
      if (!acc) throw new UserError('NO_ACCOUNT', 'Add or select an Instagram account first.');
      if (acc.status !== 'ACTIVE') throw new UserError('ACCOUNT_INACTIVE', `@${acc.username} is paused. Set it to active first.`);
      const iso = new Date(now()).toISOString();
      return commit(s, { session: { state: 'ACTIVE', startedAt: s.session.state === 'ACTIVE' ? s.session.startedAt : iso, pausedAt: null } });
    },

    async pauseSession() {
      const s = await store.getAll();
      const patch = { session: { ...s.session, state: 'PAUSED', pausedAt: new Date(now()).toISOString() } };
      if (s.currentTarget) {
        // Pausing means stepping away: hand the target back so the other operator can take it.
        try {
          await api(s.config, 'releaseClaim', { target_id: s.currentTarget.target_id });
        } catch {
          /* it will expire on its own */
        }
        patch.currentTarget = null;
        patch.notice = { kind: 'info', text: `Session paused. @${s.currentTarget.username} was returned to the queue.` };
      }
      return commit(s, patch);
    },

    async claimNext() {
      const s = await store.getAll();
      requireConfigured(s);
      if (s.session.state !== 'ACTIVE') throw new UserError('NO_SESSION', 'Start a session first.');
      if (s.currentTarget) return s;
      const acc = selectedAccount(s);
      if (!acc) throw new UserError('NO_ACCOUNT', 'Select an Instagram account first.');
      const r = await api(s.config, 'claimNext', { account_id: acc.account_id });
      if (!r.target) return commit(s, { notice: { kind: 'info', text: 'No targets are waiting right now. Check back later.' }, claimTtlMinutes: r.claimTtlMinutes || s.claimTtlMinutes });
      return commit(s, {
        currentTarget: { ...r.target, account_id: acc.account_id, lastHeartbeatAt: new Date(now()).toISOString() },
        claimTtlMinutes: r.claimTtlMinutes || s.claimTtlMinutes,
        notice: null,
      });
    },

    /** Operator reports what they did with the current target. */
    async completeTarget({ status, notes }) {
      const s = await store.getAll();
      requireConfigured(s);
      if (!FINAL_STATUSES.includes(status)) throw new UserError('BAD_REQUEST', 'Unknown result.');
      const target = s.currentTarget;
      if (!target) throw new UserError('NO_TARGET', 'There is no current target.');
      const id = uuid();
      const iso = new Date(now()).toISOString();
      const payload = {
        target_id: target.target_id,
        status,
        account_id: target.account_id,
        activity_id: id,
        created_at: iso,
        notes: typeof notes === 'string' ? notes.slice(0, 500) : '',
      };
      const acc = s.accounts.find((a) => a.account_id === target.account_id);
      const item = { ...makeItem({ kind: 'updateStatus', payload, accountId: target.account_id, now: now() }), label: `@${target.username}` };
      await commit(s, {
        outbox: enqueue(s.outbox, item),
        currentTarget: null,
        localLog: pushLog(s.localLog, logEntry({
          activity_id: id,
          account_id: target.account_id,
          account_username: acc ? acc.username : '',
          target_username: target.username,
          activity_type: { FOLLOWED: 'FOLLOW', SKIPPED: 'SKIP', ERROR: 'FLAG_ERROR' }[status],
          activity_status: status === 'ERROR' ? 'ATTEMPTED' : 'COMPLETED',
          source: 'target',
          created_at: iso,
        })),
      });
      await bestEffortSync(s);
      return s;
    },

    async releaseTarget() {
      const s = await store.getAll();
      if (!s.currentTarget) return s;
      const name = s.currentTarget.username;
      let text = `@${name} was returned to the queue.`;
      try {
        await api(s.config, 'releaseClaim', { target_id: s.currentTarget.target_id });
      } catch {
        text = `@${name} was cleared here and will return to the queue when its claim expires.`;
      }
      return commit(s, { currentTarget: null, notice: { kind: 'info', text } });
    },

    /** Activity done outside the target workflow, entered by the operator. */
    async recordManual({ activityType, targetUsername, notes, accountId }) {
      const s = await store.getAll();
      requireConfigured(s);
      const accId = accountId || s.selectedAccountId;
      const acc = s.accounts.find((a) => a.account_id === accId);
      if (!acc) throw new UserError('NO_ACCOUNT', 'Select an Instagram account first.');
      if (!ACTIVITY_TYPES.includes(activityType)) throw new UserError('BAD_REQUEST', 'Choose what you did.');
      let username = '';
      if (targetUsername) {
        username = normalizeUsername(targetUsername);
        if (!username) throw new UserError('BAD_REQUEST', 'That Instagram username is not valid.');
      }
      const id = uuid();
      const iso = new Date(now()).toISOString();
      const payload = {
        activity_id: id,
        account_id: acc.account_id,
        activity_type: activityType,
        activity_status: 'RECORDED',
        created_at: iso,
        target_username: username,
        notes: typeof notes === 'string' ? notes.slice(0, 500) : '',
      };
      const item = { ...makeItem({ kind: 'activity', payload, accountId: acc.account_id, now: now() }), label: username ? `@${username}` : 'Manual entry' };
      await commit(s, {
        outbox: enqueue(s.outbox, item),
        localLog: pushLog(s.localLog, logEntry({
          activity_id: id,
          account_id: acc.account_id,
          account_username: acc.username,
          target_username: username,
          activity_type: activityType,
          activity_status: 'RECORDED',
          source: 'manual',
          created_at: iso,
        })),
      });
      await bestEffortSync(s);
      return s;
    },

    async retryFailed({ id }) {
      const s = await store.getAll();
      const item = s.failed.find((f) => f.id === id);
      if (!item) return s;
      await commit(s, {
        failed: s.failed.filter((f) => f.id !== id),
        outbox: enqueue(s.outbox, { ...item, attempts: 0, nextAttemptAt: now(), lastError: null }),
        localLog: updateLog(s.localLog, id, { sync: 'pending', error: null }),
      });
      await bestEffortSync(s);
      return s;
    },

    async dismissFailed({ id }) {
      const s = await store.getAll();
      return commit(s, { failed: s.failed.filter((f) => f.id !== id) });
    },

    /** Server history for an account, plus anything still waiting locally. */
    async getHistory({ accountId }) {
      const s = await store.getAll();
      requireConfigured(s);
      const local = s.localLog.filter((e) => (!accountId || e.account_id === accountId) && e.sync !== 'synced');
      let server = [];
      let error = null;
      try {
        const r = await api(s.config, 'listActivity', { account_id: accountId || undefined, limit: 50 });
        server = r.activity || [];
      } catch (err) {
        error = err.message;
      }
      return { state: s, extra: { history: { local, server, error } } };
    },
  };

  // ----------------------------------------------------- alarm handlers

  async function heartbeatTick() {
    const s = await store.getAll();
    if (!s.currentTarget || s.session.state !== 'ACTIVE' || !isConfigured(s.config)) {
      await ensureAlarms(s);
      return;
    }
    try {
      const r = await api(s.config, 'heartbeat', { target_id: s.currentTarget.target_id });
      await commit(s, { currentTarget: { ...s.currentTarget, claim_expires_at: r.target.claim_expires_at, lastHeartbeatAt: new Date(now()).toISOString() } });
    } catch (err) {
      if (err.code === 'CLAIM_LOST' || err.code === 'NOT_FOUND') {
        await commit(s, { currentTarget: null, notice: { kind: 'warning', text: `Your hold on @${s.currentTarget.username} ran out and it was picked up elsewhere. Get the next target to continue.` } });
      }
      // Network trouble: try again on the next tick. The server accepts the
      // result later as long as nobody else has claimed the target.
    }
  }

  // ------------------------------------------------------------- public

  return {
    /** Handles a popup/options message. Returns { ok, view, data } or { ok:false, error, view }. */
    handleMessage(msg) {
      return serialize(async () => {
        const fn = msg && Object.prototype.hasOwnProperty.call(actions, msg.type) ? actions[msg.type] : null;
        if (!fn) return { ok: false, error: { code: 'BAD_REQUEST', message: 'Unknown request.' } };
        try {
          const result = await fn(msg);
          const state = result && result.state ? result.state : result || (await store.getAll());
          return { ok: true, view: buildView(state), data: result && result.extra ? result.extra : null };
        } catch (err) {
          const s = await store.getAll();
          return { ok: false, error: { code: err.code || 'INTERNAL', message: err.message || 'Something went wrong.', fields: err.fields }, view: buildView(s) };
        }
      });
    },

    handleAlarm(name) {
      return serialize(async () => {
        if (name === ALARMS.SYNC || name === ALARMS.RETRY) await sync();
        else if (name === ALARMS.HEARTBEAT) await heartbeatTick();
      });
    },

    /** Called on install, browser start-up and service worker wake-up. */
    init() {
      return serialize(async () => {
        const s = await store.getAll();
        await ensureAlarms(s);
        await updateBadge(s);
        await scheduleRetry(s);
      });
    },

    startupSync() {
      return serialize(() => sync());
    },
  };
}
