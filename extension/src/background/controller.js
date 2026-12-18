// Business logic for the service worker. Dependencies are injected so this
// module runs under Node tests without Chrome.
//
// Speed and reliability rules:
//  * Everything is kept in storage, never only in memory.
//  * Two lanes. On-screen actions (I followed them, Skip, Give back, Pause,
//    switch account) change local state through mutate() and answer at once.
//    Network work runs one request at a time through serialize() and merges
//    its results into the *current* state when it lands, so nothing a user
//    did meanwhile is overwritten.
//  * The operator holds a few profiles in reserve, so the next profile
//    appears the moment a result is given, even when clicking faster than
//    Apps Script answers; results and a topped-up reserve go to the server in
//    one background request.
//  * At most one "save + top up" request runs and one waits; a new result
//    joins the waiting one instead of queueing another. A result given while
//    a request is already out also goes in its own small save request right
//    away, so the sheet is about one round trip behind and never piles up.
//    Records already on their way are never sent twice, and a profile that
//    was answered never comes back, whatever order the replies land in.
//  * Records wait in an outbox until the server acknowledges them; the server
//    de-duplicates by activity_id, so a retry after a crash is always safe.

import { ALARMS, DEFAULTS, LIMITS } from '../lib/constants.js';
import { ApiRequestError, isTransient } from '../lib/api-client.js';
import { classifyError, dueItems, enqueue, isFollow, makeItem, nextDueAt, withRetry } from '../lib/outbox.js';
import { isConfigured, normalizeUsername, validateConfig } from '../lib/validation.js';
import { localDayKey } from '../lib/dates.js';

const ACTIVITY_TYPES = ['FOLLOW', 'SKIP', 'FLAG_ERROR', 'OTHER'];
/** Profiles held behind the one on screen (the server allows up to 5 claims in all). */
export const RESERVE_SIZE = 4;
const WANT_CLAIMS = RESERVE_SIZE + 1;

/** Profiles waiting in reserve, in the order they'll be shown. Older versions stored one as upNext. */
function reserveOf(s) {
  if (Array.isArray(s.reserve) && s.reserve.length) return s.reserve;
  return s.upNext ? [s.upNext] : [];
}

/** Storage patch for a new reserve (always clears the old single-profile field). */
function withReserve(list) {
  return { reserve: list, upNext: null };
}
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

  // Short read-modify-write critical section for storage (never spans a request).
  let stateLock = Promise.resolve();
  /** Runs fn(freshState) -> patch | null, commits the patch, returns the new state. */
  function mutate(fn) {
    const run = stateLock.then(async () => {
      const s = await store.getAll();
      const patch = await fn(s);
      if (patch && Object.keys(patch).length) await commit(s, patch);
      return s;
    });
    stateLock = run.catch(() => {});
    return run;
  }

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
    if ((s.currentTarget || reserveOf(s).length) && s.session.state === 'ACTIVE') {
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
    // Reserve profiles are next in line, so they count as waiting.
    const reserve = reserveOf(s).filter((t) => t.account_id === accountId).length;
    return {
      targetsLeft: typeof left === 'number' ? left + reserve : null,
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
      upNext: reserveOf(s).length ? { username: reserveOf(s)[0].username } : null,
      reserveCount: reserveOf(s).length,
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

  /** Target ids this profile must not adopt from the server: finished locally, or being given back. */
  function excludedTargetIds(s) {
    const ids = new Set([...(s.pendingReleases || []), ...(s.doneIds || [])]);
    s.outbox.forEach((i) => { if (i.kind === 'updateStatus') ids.add(i.payload.target_id); });
    s.failed.forEach((i) => { if (i.kind === 'updateStatus') ids.add(i.payload.target_id); });
    return ids;
  }

  /**
   * Lines up the profile on screen (currentTarget) and the reserve with the
   * claims the server says this operator holds. Never resurrects a profile
   * the operator already answered or gave back, and keeps the reserve's order
   * so profiles don't jump around.
   */
  function reconcileHeld(s, held, accountId) {
    if (!Array.isArray(held)) return {};
    const skip = excludedTargetIds(s);
    const byId = new Map(held.map((t) => [t.target_id, t]));
    const usable = held.filter((t) => !skip.has(t.target_id));
    const acc = accountId || (s.currentTarget && s.currentTarget.account_id) || s.selectedAccountId;
    let current = s.currentTarget;
    if (current && byId.has(current.target_id)) current = { ...current, claim_expires_at: byId.get(current.target_id).claim_expires_at };
    // Keep reserve profiles the server still has us holding; drop expired or reassigned ones.
    let reserve = reserveOf(s)
      .filter((t) => byId.has(t.target_id) && !skip.has(t.target_id))
      .map((t) => ({ ...t, claim_expires_at: byId.get(t.target_id).claim_expires_at }));
    if (s.session.state === 'ACTIVE') {
      if (!current) {
        // e.g. the operator clicked faster than the reserve refilled, after a crash, or after Start
        // A held claim this profile lost track of (e.g. a crash) comes first; otherwise the reserve.
        const orphan = usable.find((t) => !reserve.some((r) => r.target_id === t.target_id));
        const first = orphan || reserve[0];
        if (first) {
          current = { ...first, account_id: orphan ? acc : first.account_id, lastHeartbeatAt: new Date(now()).toISOString() };
          reserve = reserve.filter((t) => t.target_id !== first.target_id);
        }
      }
      const taken = new Set([current && current.target_id, ...reserve.map((t) => t.target_id)]);
      const reserveAccount = (current && current.account_id) || acc;
      for (const t of usable) {
        if (reserve.length >= RESERVE_SIZE) break;
        if (taken.has(t.target_id)) continue;
        reserve.push({ ...t, account_id: reserveAccount });
        taken.add(t.target_id);
      }
    }
    return { currentTarget: current || null, ...withReserve(reserve) };
  }

  /** Turns getState data into a storage patch. Lite state carries only claims and list sizes. */
  function statePatch(s, data) {
    const patch = { claimTtlMinutes: data.claimTtlMinutes || s.claimTtlMinutes };
    if (Array.isArray(data.accounts)) {
      const accounts = data.accounts;
      let selectedAccountId = s.selectedAccountId;
      if (!accounts.some((a) => a.account_id === selectedAccountId)) {
        const firstActive = accounts.find((a) => a.status === 'ACTIVE') || accounts[0];
        selectedAccountId = firstActive ? firstActive.account_id : null;
      }
      Object.assign(patch, { accounts, selectedAccountId, operator: data.operator || s.operator });
    }
    const targetsLeft = data.targetsLeft || (s.serverCounts && s.serverCounts.targetsLeft) || {};
    if (data.todayCounts) {
      patch.serverCounts = { localDay: localDayKey(now()), serverDay: data.today || null, counts: data.todayCounts, targetsLeft };
    } else {
      patch.serverCounts = { ...s.serverCounts, targetsLeft };
    }
    const held = Array.isArray(data.heldClaims) ? data.heldClaims : data.currentClaim ? [data.currentClaim] : [];
    Object.assign(patch, reconcileHeld({ ...s, ...patch }, held));
    return patch;
  }

  /** After a lite sync, add the follows the server just accepted to today's totals. */
  function bumpCounts(serverCounts, items) {
    const today = localDayKey(now());
    const base = serverCounts.localDay === today ? serverCounts : { ...serverCounts, localDay: today, counts: {} };
    const counts = { ...base.counts };
    items.forEach((item) => {
      const c = { follows: 0, skips: 0, attempted: 0, recorded: 0, total: 0, ...(counts[item.account_id] || {}) };
      c.total++;
      if (isFollow(item)) c.follows++;
      if (item.kind === 'updateStatus' && item.payload.status === 'SKIPPED') c.skips++;
      counts[item.account_id] = c;
    });
    return { ...base, counts };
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
   * pending releases, optionally tops up the claims (profile + reserve), and
   * gets state back. Results are merged into the state as it is *when the
   * reply lands*, so on-screen actions taken meanwhile are kept.
   */
  async function runSync(opts = {}) {
    const s = await store.getAll();
    if (!isConfigured(s.config)) return { s, skipped: 'not_configured' };
    if (s.sync.held && !opts.force) return { s, skipped: 'held' };
    // Records another request is already carrying stay out of this one.
    const due = dueItems(s.outbox, now(), opts.force).filter((i) => !inFlight.has(i.id));
    const sentItems = [
      ...due.filter((i) => i.kind === 'updateStatus').slice(0, LIMITS.maxSyncBatch),
      ...due.filter((i) => i.kind === 'activity').slice(0, LIMITS.maxSyncBatch),
    ];
    if (opts.saveOnly && !sentItems.length) return { s, skipped: 'nothing_to_save' };
    sentItems.forEach((i) => inFlight.add(i.id));
    try {
      return await sendSync(s, sentItems, opts);
    } finally {
      sentItems.forEach((i) => inFlight.delete(i.id));
    }
  }

  /** Ids of outbox records currently on their way to the server. */
  const inFlight = new Set();

  async function sendSync(s, sentItems, { timeoutMs = DEFAULTS.backgroundTimeoutMs, claimAccountId = null, want = WANT_CLAIMS, lite = false, saveOnly = false } = {}) {
    const statusItems = sentItems.filter((i) => i.kind === 'updateStatus');
    const activityItems = sentItems.filter((i) => i.kind === 'activity');
    // Give-backs travel with the main request only, never the side save.
    const releases = saveOnly ? [] : (s.pendingReleases || []).slice(0, 10);

    let meta = {};
    let data;
    try {
      data = await api(s.config, 'sync', {
        statusUpdates: statusItems.map((i) => i.payload),
        records: activityItems.map((i) => i.payload),
        ...(releases.length ? { release: releases } : {}),
        ...(claimAccountId ? { claimNext: { account_id: claimAccountId, want, avoid: s.givenBack || [] } } : {}),
        ...(lite ? { lite: true } : {}),
      }, { timeoutMs, onMeta: (m) => { meta = m; } });
    } catch (raw) {
      const err = raw.code === 'BAD_REQUEST' && /unknown action/i.test(raw.message)
        ? new ApiRequestError('SERVER_OUTDATED', 'The Apps Script is older than this extension. Ask the project owner to run "npm run deploy".')
        : raw;
      const kind = classifyError(err);
      const t = now();
      const fresh = await mutate((f) => {
        const ids = new Set(sentItems.map((i) => i.id));
        let outbox = f.outbox;
        let failed = f.failed;
        let log = f.localLog;
        if (kind === 'fail') {
          const gone = f.outbox.filter((i) => ids.has(i.id));
          outbox = f.outbox.filter((i) => !ids.has(i.id));
          failed = [...f.failed, ...gone.map((i) => ({ ...i, lastError: { code: err.code, message: err.message } }))];
          gone.forEach((i) => { log = updateLog(log, i.id, { sync: 'failed', error: err.message }); });
        } else if (kind === 'retry') {
          outbox = f.outbox.map((i) => (ids.has(i.id) ? withRetry(i, err, t) : i));
          sentItems.forEach((i) => { log = updateLog(log, i.id, { error: err.message }); });
        }
        return {
          outbox, failed, localLog: log,
          sync: { ...f.sync, lastAttemptAt: new Date(t).toISOString(), lastError: { code: err.code, message: err.message, at: new Date(t).toISOString() }, held: kind === 'hold' ? { code: err.code, message: err.message } : f.sync.held, lastTiming: timingRecord(meta) || f.sync.lastTiming || null },
        };
      });
      await scheduleRetry(fresh);
      err.meta = meta;
      throw err;
    }

    // Work out each item's outcome first, then merge into fresh state.
    const ok = new Map(); // id -> note
    const errors = new Map(); // id -> ApiRequestError
    const results = new Map((data.statusResults || []).map((r) => [r.activity_id, r]));
    statusItems.forEach((item) => {
      const r = results.get(item.id);
      if (!r) errors.set(item.id, new ApiRequestError('INTERNAL', 'The server did not confirm this record.'));
      else if (!r.ok) errors.set(item.id, new ApiRequestError(r.error.code, r.error.message));
      else ok.set(item.id, { duplicate: !!r.duplicate, note: r.targetUpdated === false && r.reason && !r.duplicate
        ? (r.reason === 'CLAIM_LOST' ? 'Saved, but another operator had taken this target.' : 'Saved; target was already finished.')
        : null });
    });
    if (activityItems.length) {
      const a = data.activity || {};
      const dup = new Set(a.duplicates || []);
      const accepted = new Set(a.accepted || []);
      const rejected = new Map((a.rejected || []).map((x) => [x.activity_id, x]));
      activityItems.forEach((item) => {
        if (accepted.has(item.id) || dup.has(item.id)) ok.set(item.id, { duplicate: dup.has(item.id), note: null });
        else if (rejected.has(item.id)) errors.set(item.id, new ApiRequestError(rejected.get(item.id).code || 'BAD_REQUEST', rejected.get(item.id).message || 'Rejected by the server.'));
        else errors.set(item.id, new ApiRequestError('INTERNAL', 'The server did not confirm this record.'));
      });
    }

    const t = now();
    const iso = new Date(t).toISOString();
    const fresh = await mutate((f) => {
      let outbox = f.outbox;
      let failed = f.failed;
      let log = f.localLog;
      const counted = [];
      sentItems.forEach((item) => {
        if (ok.has(item.id)) {
          outbox = outbox.filter((i) => i.id !== item.id);
          log = updateLog(log, item.id, { sync: 'synced', error: null, note: ok.get(item.id).note });
          if (!ok.get(item.id).duplicate) counted.push(item);
        } else if (errors.has(item.id)) {
          const err = errors.get(item.id);
          const kind = classifyError(err);
          if (kind === 'fail') {
            outbox = outbox.filter((i) => i.id !== item.id);
            failed = [...failed, { ...item, lastError: { code: err.code, message: err.message } }];
            log = updateLog(log, item.id, { sync: 'failed', error: err.message });
          } else if (kind === 'retry') {
            outbox = outbox.map((i) => (i.id === item.id ? withRetry(i, err, t) : i));
            log = updateLog(log, item.id, { error: err.message });
          }
        }
      });
      const releasedNow = new Set([...(data.released || []), ...releases]);
      const base = {
        ...f, outbox, failed, localLog: log,
        pendingReleases: (f.pendingReleases || []).filter((id) => !releasedNow.has(id)),
      };
      const patch = { outbox, failed, localLog: log, pendingReleases: base.pendingReleases };
      if (data.state) {
        const sp = statePatch(base, data.state);
        // A side save may have started before a top-up claimed new profiles,
        // so its list of held claims is out of date: take only the totals.
        if (saveOnly) ['currentTarget', 'reserve', 'upNext'].forEach((k) => delete sp[k]);
        Object.assign(patch, sp);
        if (!data.state.todayCounts && counted.length) patch.serverCounts = bumpCounts(patch.serverCounts || f.serverCounts, counted);
      }
      if (claimAccountId && data.claim) {
        const held = data.claim.targets || (data.claim.target ? [data.claim.target] : []);
        Object.assign(patch, reconcileHeld({ ...base, ...patch }, held, claimAccountId));
        patch.queueEmptyAt = held.filter((x) => !excludedTargetIds(base).has(x.target_id)).length ? null : iso;
        if (data.claim.claimTtlMinutes) patch.claimTtlMinutes = data.claim.claimTtlMinutes;
      }
      patch.sync = { ...f.sync, lastAttemptAt: iso, lastSyncAt: iso, lastError: null, held: null, lastTiming: timingRecord(meta) || f.sync.lastTiming || null };
      return patch;
    });
    await scheduleRetry(fresh);
    return { s: fresh, sent: ok.size, meta };
  }

  /** Queues a background update; never blocks the caller. */
  function kickSync(opts, name = 'automatic update') {
    return serialize(() => runSync(opts).catch(() => {}), name);
  }

  // At most one top-up runs and one waits; later callers join the waiting one.
  // The waiting one reads the outbox when it starts, so it carries every
  // result given meanwhile.
  let refillWaiting = null;
  let refillRunning = null;

  /** Saves results and tops up the profile on screen + reserve for an account (one request). */
  function refill(accountId, { lite = true } = {}) {
    if (refillWaiting && refillWaiting.accountId === accountId) {
      if (!lite) refillWaiting.lite = false;
      return refillWaiting.promise;
    }
    const entry = { accountId, lite };
    entry.promise = serialize(async () => {
      if (refillWaiting === entry) refillWaiting = null;
      refillRunning = entry;
      try {
        return await runSync({ force: true, claimAccountId: accountId, want: WANT_CLAIMS, lite: entry.lite });
      } finally {
        if (refillRunning === entry) refillRunning = null;
      }
    }, 'getting the next profile');
    refillWaiting = entry;
    return entry.promise;
  }

  // The side save: sends new results straight away while a top-up is out.
  let saveRunning = null;
  let saveAgain = false;
  function saveNow() {
    if (saveRunning) {
      saveAgain = true;
      return saveRunning;
    }
    saveRunning = (async () => {
      try {
        do {
          saveAgain = false;
          await runSync({ force: true, lite: true, saveOnly: true }).catch(() => {});
        } while (saveAgain);
      } finally {
        saveRunning = null;
      }
    })();
    return saveRunning;
  }

  /** After a result: save it now and top the reserve up, without queueing behind other requests. */
  function sendResult(accountId) {
    if (refillRunning || running) saveNow();
    return refill(accountId);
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
      await mutate(() => ({ notice: { kind: 'warning', text: `Update finished after ${secs(clockNow() - startedAt)}${detail}. Everything is saved.`, trace } }));
    }, async (e) => {
      await mutate(() => ({ notice: { kind: 'error', text: `Update failed after ${secs(clockNow() - startedAt)}: ${e.message}`, trace: buildTrace({ phase, startedAt, s0, err: e }) } }));
    });
    const err = new UserError('UPDATE_SLOW', `Update is taking longer than ${secs(updateDeadlineMs)} — it will keep going in the background.`);
    err.trace = trace;
    throw err;
  }

  // ------------------------------------------------------------ actions

  function goalReached(s, accountId) {
    const goal = (s.config && s.config.dailyGoal) || DEFAULTS.dailyGoal;
    return countsFor(s, accountId).follows >= goal;
  }

  /** Builds the outbox item + local log entry for a result on the profile on screen. */
  function resultRecords(s, target, status, notes) {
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
    return {
      item: { ...makeItem({ kind: 'updateStatus', payload, accountId: target.account_id, now: now() }), label: `@${target.username}` },
      entry: logEntry({
        activity_id: id,
        account_id: target.account_id,
        account_username: acc ? acc.username : '',
        target_username: target.username,
        activity_type: { FOLLOWED: 'FOLLOW', SKIPPED: 'SKIP', ERROR: 'FLAG_ERROR' }[status],
        activity_status: status === 'ERROR' ? 'ATTEMPTED' : 'COMPLETED',
        source: 'target',
        created_at: iso,
      }),
    };
  }

  /** Shows the next reserve profile immediately, if there is one. */
  function promoteReserve(s) {
    const list = reserveOf(s);
    if (!list.length) return null;
    return { currentTarget: { ...list[0], lastHeartbeatAt: new Date(now()).toISOString() }, ...withReserve(list.slice(1)), queueEmptyAt: null };
  }

  /** Reserve profiles that belong to another account (or all of them): handed back. */
  function releaseReserve(f, keep = () => false) {
    const list = reserveOf(f);
    const gone = list.filter((t) => !keep(t));
    if (!gone.length) return null;
    return { pendingReleases: [...(f.pendingReleases || []), ...gone.map((t) => t.target_id)], ...withReserve(list.filter(keep)) };
  }

  /**
   * Loads a profile when none was waiting in reserve. If a top-up is already
   * on its way, its reply brings the profile, so wait for it rather than
   * queueing a second request behind it. Reports failures as a notice.
   */
  async function loadProfile(accountId, lite) {
    try {
      const inFlight = refillRunning && refillRunning.accountId === accountId ? refillRunning.promise : null;
      if (inFlight) {
        await inFlight.catch(() => {});
        const s = await store.getAll();
        if (s.currentTarget || s.session.state !== 'ACTIVE') return;
      }
      await refill(accountId, { lite });
    } catch (err) {
      await mutate(() => ({ notice: { kind: 'warning', text: `Couldn\u2019t load the next profile: ${err.message}` } }));
    }
  }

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
      await mutate((f) => {
        const changedOperator = !f.config || f.config.operatorId !== config.operatorId;
        const patch = {
          config,
          operator: pinged.operator,
          sync: { ...f.sync, held: null, lastError: null },
          notice: { kind: 'success', text: `Connected as ${pinged.operator.operator_name}.` },
        };
        if (changedOperator) {
          // A different operator on this profile: don't carry over the previous one's local data.
          Object.assign(patch, { accounts: [], selectedAccountId: null, currentTarget: null, ...withReserve([]), pendingReleases: [], serverCounts: { localDay: null, serverDay: null, counts: {} }, session: { state: 'IDLE', startedAt: null, pausedAt: null }, localLog: [] });
          if (f.outbox.length) patch.notice = { kind: 'warning', text: `Connected as ${pinged.operator.operator_name}. ${f.outbox.length} unsaved record(s) from the previous operator were kept and will be retried.` };
        }
        return patch;
      });
      kickSync();
      return store.getAll();
    },

    async syncNow() {
      return userSync();
    },

    async dismissNotice() {
      return mutate(() => ({ notice: null }));
    },

    async selectAccount({ accountId }) {
      let released = false;
      const s = await mutate((f) => {
        if (!f.accounts.some((a) => a.account_id === accountId)) throw new UserError('NOT_FOUND', 'That account is not in your list.');
        if (f.currentTarget && f.currentTarget.account_id !== accountId) {
          throw new UserError('TARGET_OPEN', `Finish or give back @${f.currentTarget.username} before switching accounts.`);
        }
        const patch = { selectedAccountId: accountId, queueEmptyAt: null };
        // Reserve profiles for the old account: hand them back.
        const back = releaseReserve(f, (t) => t.account_id === accountId);
        if (back) {
          Object.assign(patch, back);
          released = true;
        }
        return patch;
      });
      if (released) kickSync();
      // Get a reserve ready for the new account straight away.
      if (s.session.state === 'ACTIVE' && !s.currentTarget) loadProfile(accountId, true);
      return s;
    },

    async addAccount({ username }) {
      const s = await store.getAll();
      requireConfigured(s);
      const u = normalizeUsername(username);
      if (!u) throw new UserError('BAD_REQUEST', 'Enter a valid Instagram username (letters, numbers, periods and underscores).');
      const r = await api(s.config, 'registerAccount', { username: u });
      return mutate((f) => ({
        accounts: [...f.accounts.filter((a) => a.account_id !== r.account.account_id), r.account],
        selectedAccountId: f.selectedAccountId || r.account.account_id,
        notice: { kind: 'success', text: r.created ? `Added @${u}.` : `@${u} is already in your list.` },
      }));
    },

    async setAccountStatus({ accountId, status }) {
      const s = await store.getAll();
      requireConfigured(s);
      if (!['ACTIVE', 'PAUSED', 'REMOVED'].includes(status)) throw new UserError('BAD_REQUEST', 'Unknown status.');
      if (status !== 'ACTIVE' && s.currentTarget && s.currentTarget.account_id === accountId) {
        throw new UserError('TARGET_OPEN', `Finish or give back @${s.currentTarget.username} first.`);
      }
      const r = await api(s.config, 'updateAccount', { account_id: accountId, status });
      return mutate((f) => {
        let accounts = f.accounts.map((a) => (a.account_id === accountId ? r.account : a));
        let selectedAccountId = f.selectedAccountId;
        const patch = {};
        if (status === 'REMOVED') {
          accounts = accounts.filter((a) => a.account_id !== accountId);
          if (selectedAccountId === accountId) selectedAccountId = (accounts.find((a) => a.status === 'ACTIVE') || accounts[0] || {}).account_id || null;
        }
        if (status !== 'ACTIVE') Object.assign(patch, releaseReserve(f, (t) => t.account_id !== accountId) || {});
        return { ...patch, accounts, selectedAccountId };
      });
    },

    /** next: also load the first profile (and a reserve), so Start is a single click. */
    async startSession({ next } = {}) {
      const s = await mutate((f) => {
        requireConfigured(f);
        const acc = selectedAccount(f);
        if (!acc) throw new UserError('NO_ACCOUNT', 'Add or select an Instagram account first.');
        if (acc.status !== 'ACTIVE') throw new UserError('ACCOUNT_INACTIVE', `@${acc.username} is paused. Set it to active first.`);
        const iso = new Date(now()).toISOString();
        const patch = { session: { state: 'ACTIVE', startedAt: f.session.state === 'ACTIVE' ? f.session.startedAt : iso, pausedAt: null } };
        if (next && !f.currentTarget) Object.assign(patch, promoteReserve(f) || {});
        return patch;
      });
      if (next && !s.currentTarget) await loadProfile(s.selectedAccountId, false);
      else if (next && reserveOf(s).length < RESERVE_SIZE) refill(s.selectedAccountId).catch(() => {});
      return store.getAll();
    },

    async pauseSession() {
      const s = await mutate((f) => {
        const ids = [f.currentTarget, ...reserveOf(f)].filter(Boolean).map((t) => t.target_id);
        const patch = { session: { ...f.session, state: 'PAUSED', pausedAt: new Date(now()).toISOString() }, currentTarget: null, ...withReserve([]) };
        if (ids.length) patch.pendingReleases = [...(f.pendingReleases || []), ...ids];
        // Pausing means stepping away: hand the profiles back so the other operator can take them.
        if (f.currentTarget) patch.notice = { kind: 'info', text: `Session paused. @${f.currentTarget.username} was returned to the queue.` };
        return patch;
      });
      if ((s.pendingReleases || []).length) kickSync({ force: true });
      return s;
    },

    /** Get next target: shows the reserve instantly, otherwise loads one. */
    async claimNext() {
      const s = await mutate((f) => {
        requireConfigured(f);
        if (f.session.state !== 'ACTIVE') throw new UserError('NO_SESSION', 'Start a session first.');
        if (f.currentTarget) return null;
        if (!selectedAccount(f)) throw new UserError('NO_ACCOUNT', 'Select an Instagram account first.');
        return promoteReserve(f);
      });
      if (!s.currentTarget) await loadProfile(s.selectedAccountId, true);
      else if (reserveOf(s).length < RESERVE_SIZE) refill(s.selectedAccountId).catch(() => {});
      return store.getAll();
    },

    /**
     * Operator reports what they did with the profile on screen. With next,
     * the reserve profile appears immediately; the result and a new reserve go
     * to the server together in the background.
     */
    async completeTarget({ status, notes, next }) {
      if (!FINAL_STATUSES.includes(status)) throw new UserError('BAD_REQUEST', 'Unknown result.');
      let accountId = null;
      let release = false;
      const s = await mutate((f) => {
        requireConfigured(f);
        const target = f.currentTarget;
        if (!target) throw new UserError('NO_TARGET', 'There is no profile on screen.');
        accountId = target.account_id;
        const { item, entry } = resultRecords(f, target, status, notes);
        const patch = {
          outbox: enqueue(f.outbox, item), localLog: pushLog(f.localLog, entry), currentTarget: null,
          doneIds: [target.target_id, ...(f.doneIds || [])].slice(0, 200), // never shown again
        };
        if (next && f.session.state === 'ACTIVE') {
          Object.assign(patch, promoteReserve(f) || {});
        } else if (reserveOf(f).length) {
          // Goal reached (no next): give the reserve back.
          Object.assign(patch, releaseReserve(f));
          release = true;
        }
        return patch;
      });
      if (next && s.session.state === 'ACTIVE') {
        if (s.currentTarget) sendResult(accountId).catch(() => {}); // instant: result + new reserve in the background
        else await loadProfile(accountId, true); // no reserve yet: one request does both
      } else {
        if (running) saveNow();
        kickSync(release ? { force: true } : undefined);
      }
      return store.getAll();
    },

    /** Give this profile back: the reserve takes its place immediately. */
    async releaseTarget() {
      let name = null;
      const s = await mutate((f) => {
        if (!f.currentTarget) return null;
        name = f.currentTarget.username;
        const patch = {
          pendingReleases: [...(f.pendingReleases || []), f.currentTarget.target_id],
          // Don't offer it straight back to this operator while other profiles are waiting.
          givenBack: [f.currentTarget.target_id, ...(f.givenBack || [])].slice(0, 20),
          currentTarget: null,
          notice: { kind: 'info', text: `@${name} was returned to the queue.` },
        };
        if (f.session.state === 'ACTIVE') Object.assign(patch, promoteReserve(f) || {});
        return patch;
      });
      if (name === null) return s;
      if (s.session.state === 'ACTIVE') {
        if (s.currentTarget) refill(s.currentTarget.account_id).catch(() => {});
        else await loadProfile(s.selectedAccountId, true);
      } else {
        kickSync({ force: true });
      }
      return store.getAll();
    },

    /** Activity done outside the target workflow, entered by the operator. */
    async recordManual({ activityType, targetUsername, notes, accountId }) {
      if (!ACTIVITY_TYPES.includes(activityType)) throw new UserError('BAD_REQUEST', 'Choose what you did.');
      let username = '';
      if (targetUsername) {
        username = normalizeUsername(targetUsername);
        if (!username) throw new UserError('BAD_REQUEST', 'That Instagram username is not valid.');
      }
      const s = await mutate((f) => {
        requireConfigured(f);
        const acc = f.accounts.find((a) => a.account_id === (accountId || f.selectedAccountId));
        if (!acc) throw new UserError('NO_ACCOUNT', 'Select an Instagram account first.');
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
        return {
          outbox: enqueue(f.outbox, item),
          localLog: pushLog(f.localLog, logEntry({
            activity_id: id, account_id: acc.account_id, account_username: acc.username, target_username: username,
            activity_type: activityType, activity_status: 'RECORDED', source: 'manual', created_at: iso,
          })),
        };
      });
      kickSync();
      return s;
    },

    async retryFailed({ id }) {
      const s = await mutate((f) => {
        const item = f.failed.find((x) => x.id === id);
        if (!item) return null;
        return {
          failed: f.failed.filter((x) => x.id !== id),
          outbox: enqueue(f.outbox, { ...item, attempts: 0, nextAttemptAt: now(), lastError: null }),
          localLog: updateLog(f.localLog, id, { sync: 'pending', error: null }),
        };
      });
      kickSync();
      return s;
    },

    async dismissFailed({ id }) {
      return mutate((f) => ({ failed: f.failed.filter((x) => x.id !== id) }));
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

  /** On-screen actions answer from local state and never wait behind requests. */
  const LOCAL_ACTIONS = new Set(['dismissNotice', 'selectAccount', 'startSession', 'pauseSession', 'claimNext', 'completeTarget', 'releaseTarget', 'recordManual', 'retryFailed', 'dismissFailed']);

  // ----------------------------------------------------- alarm handlers

  async function heartbeatTick() {
    const s = await store.getAll();
    const target = s.currentTarget || reserveOf(s)[0];
    if (!target || s.session.state !== 'ACTIVE' || !isConfigured(s.config)) {
      await ensureAlarms(s);
      return;
    }
    try {
      const r = await api(s.config, 'heartbeat', { target_id: target.target_id }, { timeoutMs: DEFAULTS.heartbeatTimeoutMs });
      const held = r.heldClaims || [r.target];
      await mutate((f) => {
        const byId = new Map(held.map((t) => [t.target_id, t]));
        const patch = {};
        if (f.currentTarget && byId.has(f.currentTarget.target_id)) patch.currentTarget = { ...f.currentTarget, claim_expires_at: byId.get(f.currentTarget.target_id).claim_expires_at, lastHeartbeatAt: new Date(now()).toISOString() };
        const list = reserveOf(f);
        if (list.length) Object.assign(patch, withReserve(list.map((t) => (byId.has(t.target_id) ? { ...t, claim_expires_at: byId.get(t.target_id).claim_expires_at } : t))));
        return patch;
      });
    } catch (err) {
      if (err.code === 'CLAIM_LOST' || err.code === 'NOT_FOUND') {
        await mutate((f) => {
          if (f.currentTarget && f.currentTarget.target_id === target.target_id) {
            return { currentTarget: null, notice: { kind: 'warning', text: `Your hold on @${target.username} ran out and it was picked up elsewhere. Get the next target to continue.` } };
          }
          const list = reserveOf(f);
          if (list.some((t) => t.target_id === target.target_id)) return withReserve(list.filter((t) => t.target_id !== target.target_id));
          return null;
        });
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
      if (LOCAL_ACTIONS.has(type)) return runAction(fn, msg);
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
    async whenIdle() {
      for (let i = 0; i < 5; i++) {
        await queue;
        await stateLock;
        await new Promise((r) => setTimeout(r, 0));
      }
    },
  };
}
