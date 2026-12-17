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

export function createController({
  store, callApi, alarms, now = () => Date.now(), uuid, setBadge = () => {},
  clockNow = () => Date.now(), updateDeadlineMs = DEFAULTS.updateDeadlineMs,
}) {
  let queue = Promise.resolve();
  /** What is running right now (shown in slow-update traces). */
  let running = null;
  /** Runs fn after every earlier operation has finished. */
  function serialize(fn, name = 'another task') {
    const wrapped = async () => {
      running = { name, startedAt: clockNow() };
      try {
        return await fn();
      } finally {
        running = null;
      }
    };
    const run = queue.then(wrapped, wrapped);
    queue = run.catch(() => {});
    return run;
  }

  const api = (config, action, payload, opts) => callApi(config, action, payload, opts);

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
      queueEmpty: !!s.queueEmptyAt && !s.currentTarget,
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

  /** Turns getState data into a storage patch (accounts, counts, claim). */
  function statePatch(s, data) {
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
    return {
      operator: data.operator || s.operator,
      accounts,
      selectedAccountId,
      currentTarget,
      claimTtlMinutes: data.claimTtlMinutes || s.claimTtlMinutes,
      serverCounts: { localDay: localDayKey(now()), serverDay: data.today || null, counts: data.todayCounts || {}, targetsLeft: data.targetsLeft || {} },
    };
  }

  function timingRecord(meta) {
    if (!meta || meta.ms === undefined) return null;
    const t = meta.timing || {};
    return {
      at: new Date(now()).toISOString(),
      roundTripMs: meta.ms,
      serverMs: t.serverMs ?? null,
      lockWaitMs: t.lockWaitMs ?? null,
      upgradeMs: t.upgradeMs ?? null,
      readMs: t.readMs || {},
    };
  }

  /**
   * One round trip to Apps Script ("sync" action): sends due outbox items and
   * gets fresh state back. Records stay in the outbox until acknowledged; the
   * server ignores activity ids it has already seen, so retrying is safe.
   */
  async function runSync({ force = false, timeoutMs = DEFAULTS.backgroundTimeoutMs, claimAccountId = null } = {}) {
    const s = await store.getAll();
    if (!isConfigured(s.config)) return { s, skipped: 'not_configured' };
    if (s.sync.held && !force) return { s, skipped: 'held' };

    const t = now();
    const due = dueItems(s.outbox, t, force);
    const statusItems = due.filter((i) => i.kind === 'updateStatus').slice(0, LIMITS.maxSyncBatch);
    const activityItems = due.filter((i) => i.kind === 'activity').slice(0, LIMITS.maxSyncBatch);
    let outbox = s.outbox.slice();
    let failed = s.failed.slice();
    let log = s.localLog.slice();
    let held = null;
    let lastError = null;
    let sent = 0;

    const succeed = (item, note) => {
      outbox = outbox.filter((i) => i.id !== item.id);
      log = updateLog(log, item.id, { sync: 'synced', error: null, note: note || null });
      sent++;
    };
    const handleError = (item, err) => {
      const kind = classifyError(err);
      if (kind === 'hold') return;
      if (kind === 'fail') {
        outbox = outbox.filter((i) => i.id !== item.id);
        failed = [...failed, { ...item, lastError: { code: err.code, message: err.message } }];
        log = updateLog(log, item.id, { sync: 'failed', error: err.message });
      } else {
        outbox = outbox.map((i) => (i.id === item.id ? withRetry(i, err, t) : i));
        log = updateLog(log, item.id, { error: err.message });
      }
    };

    let meta = {};
    let data;
    try {
      data = await api(s.config, 'sync', {
        statusUpdates: statusItems.map((i) => i.payload),
        records: activityItems.map((i) => i.payload),
        ...(claimAccountId ? { claimNext: { account_id: claimAccountId } } : {}),
      }, { timeoutMs, onMeta: (m) => { meta = m; } });
    } catch (raw) {
      const err = raw.code === 'BAD_REQUEST' && /unknown action/i.test(raw.message)
        ? new ApiRequestError('SERVER_OUTDATED', 'The Apps Script is older than this extension. Ask the project owner to run "npm run deploy".')
        : raw;
      if (classifyError(err) === 'hold') held = { code: err.code, message: err.message };
      [...statusItems, ...activityItems].forEach((item) => handleError(item, err));
      lastError = { code: err.code, message: err.message, at: new Date(now()).toISOString() };
      await commit(s, {
        outbox, failed, localLog: log,
        sync: { ...s.sync, lastAttemptAt: new Date(now()).toISOString(), lastError, held: held || (classifyError(err) === 'hold' ? held : s.sync.held), lastTiming: timingRecord(meta) || s.sync.lastTiming || null },
      });
      await scheduleRetry(s);
      err.meta = meta;
      throw err;
    }

    const results = new Map((data.statusResults || []).map((r) => [r.activity_id, r]));
    statusItems.forEach((item) => {
      const r = results.get(item.id);
      if (!r) return handleError(item, new ApiRequestError('INTERNAL', 'The server did not confirm this record.'));
      if (!r.ok) return handleError(item, new ApiRequestError(r.error.code, r.error.message));
      const note = r.targetUpdated === false && r.reason && !r.duplicate
        ? (r.reason === 'CLAIM_LOST' ? 'Saved, but another operator had taken this target.' : 'Saved; target was already finished.')
        : null;
      succeed(item, note);
    });
    if (activityItems.length) {
      const a = data.activity || {};
      const ok = new Set([...(a.accepted || []), ...(a.duplicates || [])]);
      const rejected = new Map((a.rejected || []).map((x) => [x.activity_id, x]));
      activityItems.forEach((item) => {
        if (ok.has(item.id)) succeed(item);
        else if (rejected.has(item.id)) {
          const x = rejected.get(item.id);
          handleError(item, new ApiRequestError(x.code || 'BAD_REQUEST', x.message || 'Rejected by the server.'));
        } else handleError(item, new ApiRequestError('INTERNAL', 'The server did not confirm this record.'));
      });
    }

    const iso = new Date(now()).toISOString();
    const claimPatch = {};
    if (claimAccountId && data.claim) {
      if (data.claim.target) {
        claimPatch.currentTarget = { ...data.claim.target, account_id: claimAccountId, lastHeartbeatAt: iso };
        claimPatch.queueEmptyAt = null;
      } else {
        claimPatch.queueEmptyAt = iso;
      }
      if (data.claim.claimTtlMinutes) claimPatch.claimTtlMinutes = data.claim.claimTtlMinutes;
    }
    await commit(s, {
      outbox, failed, localLog: log,
      ...(data.state ? statePatch(s, data.state) : {}),
      ...claimPatch,
      sync: { ...s.sync, lastAttemptAt: iso, lastSyncAt: iso, lastError: null, held: null, lastTiming: timingRecord(meta) || s.sync.lastTiming || null },
    });
    await scheduleRetry(s);
    return { s, sent, meta };
  }

  /** Queues a background update; never blocks the caller. */
  function kickSync() {
    serialize(() => runSync().catch(() => {}), 'automatic update');
  }

  // -------------------------------------------------- "Update now" (user)

  const secs = (ms) => `${(Math.max(0, ms) / 1000).toFixed(1)} s`;

  /** Plain-language explanation of where time went, for slow or failed updates. */
  function buildTrace({ phase, startedAt, s0, err }) {
    const lines = [];
    const t = clockNow();
    if (!phase.started) {
      const w = phase.waitingFor;
      lines.push(w
        ? `Waiting for "${w.name}" to finish first (it started ${secs(t - w.startedAt)} ago). Update now runs right after it.`
        : 'Waiting for an earlier task to finish first.');
    } else {
      const waited = phase.startedAt - startedAt;
      if (waited > 200 && phase.waitingFor) lines.push(`Waited ${secs(waited)} for "${phase.waitingFor.name}" to finish first.`);
      const what = phase.count ? `Sending ${phase.count} record(s) and refreshing from the sheet` : 'Refreshing from the sheet';
      lines.push(err
        ? `${what}: failed after ${secs(t - phase.startedAt)} — ${err.code}: ${err.message}`
        : `${what}: no reply from Google Apps Script after ${secs(t - phase.startedAt)}.`);
    }
    const last = (err && err.meta && err.meta.timing && timingRecord(err.meta)) || s0.sync.lastTiming;
    if (last && last.serverMs !== null) {
      const reads = Object.entries(last.readMs || {}).filter(([, ms]) => ms > 0);
      const readTotal = reads.reduce((n, [, ms]) => n + ms, 0);
      lines.push(`Last reply: ${secs(last.roundTripMs)} in total, ${secs(last.serverMs)} inside Apps Script — ${secs(last.lockWaitMs)} waiting for the sheet lock, ${secs(readTotal)} reading tabs${reads.length ? ` (${reads.map(([k, ms]) => `${k} ${secs(ms)}`).join(', ')})` : ''}${last.upgradeMs ? `, ${secs(last.upgradeMs)} upgrading the sheet` : ''}.`);
      if (last.upgradeMs > 500) lines.push('Likely cause: the sheet was upgrading itself after a deploy. This happens once.');
      if (last.lockWaitMs > 1000) lines.push('Likely cause: another request (the other operator, or the 15-minute cleanup) was using the sheet at the same time.');
      if (readTotal > 1500) lines.push('Likely cause: the sheet is large, so reading it is slow. Archiving finished targets and old activity would help.');
      if (last.roundTripMs - last.serverMs > 1500) lines.push('Likely cause: most of the time is spent reaching Google Apps Script (network, or Apps Script starting up after being idle), not in the sheet.');
    } else {
      lines.push('No timing from Google yet — this may be the first request since Apps Script was idle (it can take a few seconds to start).');
    }
    const pending = s0.outbox.length;
    if (pending) lines.push(`${pending} record(s) are safe on this computer and will be sent automatically.`);
    return lines;
  }

  async function userSync() {
    const startedAt = clockNow();
    const s0 = await store.getAll();
    requireConfigured(s0);
    if (!s0.outbox.length && !s0.sync.held && !running) {
      // Nothing waiting to save: answer at once and refresh quietly behind the scenes.
      kickSync();
      return { state: s0, extra: { upToDate: true } };
    }
    const phase = { started: false, waitingFor: running ? { ...running } : null, count: 0 };
    const work = serialize(async () => {
      phase.started = true;
      phase.startedAt = clockNow();
      const cur = await store.getAll();
      phase.count = dueItems(cur.outbox, now(), true).length;
      return runSync({ force: true });
    }, 'Update now');

    let timer;
    const outcome = await Promise.race([
      work.then((r) => ({ done: true, r }), (e) => ({ done: true, e })),
      new Promise((resolve) => { timer = setTimeout(() => resolve({ done: false }), updateDeadlineMs); }),
    ]);
    clearTimeout(timer);

    if (outcome.done && !outcome.e) {
      const fresh = await store.getAll();
      return { state: fresh, extra: { upToDate: true, tookMs: clockNow() - startedAt } };
    }
    if (outcome.done) {
      const err = new UserError(outcome.e.code || 'UPDATE_FAILED', `Couldn't update: ${outcome.e.message}`);
      err.trace = buildTrace({ phase, startedAt, s0, err: outcome.e });
      throw err;
    }

    // Slower than the deadline: answer now with the trace, finish in the background.
    const trace = buildTrace({ phase, startedAt, s0 });
    work.then(async () => {
      const s = await store.getAll();
      const last = s.sync.lastTiming;
      const detail = last && last.serverMs !== null ? ` (Apps Script ${secs(last.serverMs)}, lock wait ${secs(last.lockWaitMs)})` : '';
      await serialize(async () => commit(await store.getAll(), { notice: { kind: 'warning', text: `Update finished after ${secs(clockNow() - startedAt)}${detail}. Everything is saved.`, trace } }));
    }, async (e) => {
      await serialize(async () => commit(await store.getAll(), { notice: { kind: 'error', text: `Update failed after ${secs(clockNow() - startedAt)}: ${e.message}`, trace: buildTrace({ phase, startedAt, s0, err: e }) } }));
    });
    const err = new UserError('UPDATE_SLOW', `Update is taking longer than ${secs(updateDeadlineMs)} — it will keep going in the background.`);
    err.trace = trace;
    throw err;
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
      kickSync();
      return s;
    },

    async syncNow() {
      return userSync();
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

    /** next: also load the first profile, so Start is a single click. */
    async startSession({ next } = {}) {
      const s = await store.getAll();
      requireConfigured(s);
      const acc = selectedAccount(s);
      if (!acc) throw new UserError('NO_ACCOUNT', 'Add or select an Instagram account first.');
      if (acc.status !== 'ACTIVE') throw new UserError('ACCOUNT_INACTIVE', `@${acc.username} is paused. Set it to active first.`);
      const iso = new Date(now()).toISOString();
      await commit(s, { session: { state: 'ACTIVE', startedAt: s.session.state === 'ACTIVE' ? s.session.startedAt : iso, pausedAt: null } });
      if (next && !s.currentTarget) return actions.claimNext();
      return s;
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
      // The Today card shows the empty-list state itself, so no banner here.
      if (!r.target) return commit(s, { queueEmptyAt: new Date(now()).toISOString(), claimTtlMinutes: r.claimTtlMinutes || s.claimTtlMinutes });
      return commit(s, {
        currentTarget: { ...r.target, account_id: acc.account_id, lastHeartbeatAt: new Date(now()).toISOString() },
        queueEmptyAt: null,
        claimTtlMinutes: r.claimTtlMinutes || s.claimTtlMinutes,
        notice: null,
      });
    },

    /** Operator reports what they did with the current target. */
    /**
     * next: in the same request that sends this result, claim the next
     * profile, so the operator sees the next name after one round trip. The
     * result is saved locally first either way.
     */
    async completeTarget({ status, notes, next }) {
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
      if (next && s.session.state === 'ACTIVE') {
        // One request: send the result and claim the next profile together.
        try {
          await runSync({ force: true, claimAccountId: target.account_id });
        } catch (err) {
          await commit(await store.getAll(), { notice: { kind: 'warning', text: `Saved on this computer. Couldn\u2019t load the next profile: ${err.message}` } });
        }
        return store.getAll();
      }
      kickSync();
      return store.getAll();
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
      kickSync();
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
      kickSync();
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
      const r = await api(s.config, 'heartbeat', { target_id: s.currentTarget.target_id }, { timeoutMs: DEFAULTS.heartbeatTimeoutMs });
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

  /** Friendly names for traces ("Waiting for … to finish first"). */
  const TASK_NAMES = {
    saveSettings: 'saving settings', addAccount: 'adding an account', setAccountStatus: 'changing an account',
    selectAccount: 'switching accounts', startSession: 'starting the session', pauseSession: 'pausing the session',
    claimNext: 'getting the next target', completeTarget: 'saving a result', releaseTarget: 'giving a target back',
    recordManual: 'logging activity', retryFailed: 'retrying a record', dismissFailed: 'dismissing a record',
    getHistory: 'loading history', dismissNotice: 'closing a message',
  };

  function respond(state, extra) {
    return { ok: true, view: buildView(state), data: extra || null };
  }

  async function respondError(err) {
    const s = await store.getAll();
    return {
      ok: false,
      error: { code: err.code || 'INTERNAL', message: err.message || 'Something went wrong.', fields: err.fields, trace: err.trace },
      view: buildView(s),
    };
  }

  async function runAction(fn, msg) {
    try {
      const result = await fn(msg);
      const state = result && result.state ? result.state : result || (await store.getAll());
      return respond(state, result && result.extra ? result.extra : null);
    } catch (err) {
      return respondError(err);
    }
  }

  return {
    /** Handles a popup/options message. Returns { ok, view, data } or { ok:false, error, view }. */
    handleMessage(msg) {
      const type = msg && msg.type;
      // Read-only and update requests never wait in the queue: the popup
      // opens instantly, and "Update now" enforces its own time limit.
      if (type === 'getView') return store.getAll().then((s) => respond(s));
      if (type === 'syncNow') return runAction(userSync, msg);
      if (type === 'backgroundSync') {
        kickSync();
        return store.getAll().then((s) => respond(s));
      }
      const fn = type && Object.prototype.hasOwnProperty.call(actions, type) ? actions[type] : null;
      if (!fn) return Promise.resolve({ ok: false, error: { code: 'BAD_REQUEST', message: 'Unknown request.' } });
      return serialize(() => runAction(fn, msg), TASK_NAMES[type] || type);
    },

    handleAlarm(name) {
      if (name === ALARMS.SYNC || name === ALARMS.RETRY) return serialize(() => runSync().catch(() => {}), 'automatic update');
      if (name === ALARMS.HEARTBEAT) return serialize(() => heartbeatTick(), 'keeping your target held');
      return Promise.resolve();
    },

    /** Called on install, browser start-up and service worker wake-up. */
    init() {
      return serialize(async () => {
        const s = await store.getAll();
        await ensureAlarms(s);
        await updateBadge(s);
        await scheduleRetry(s);
      }, 'starting up');
    },

    startupSync() {
      return serialize(() => runSync().catch(() => {}), 'automatic update');
    },

    /** Resolves when every queued task has finished (used by tests). */
    whenIdle() {
      return queue.then(() => queue);
    },
  };
}
