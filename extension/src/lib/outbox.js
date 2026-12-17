// Pure helpers for the pending-sync queue (no chrome.* calls; unit tested).

import { FAIL_CODES, HOLD_CODES, LIMITS } from './constants.js';

/** 'hold' (stop until settings change), 'fail' (record will never be accepted) or 'retry'. */
export function classifyError(err) {
  const code = err && err.code;
  if (HOLD_CODES.includes(code)) return 'hold';
  if (FAIL_CODES.includes(code)) return 'fail';
  return 'retry';
}

export function backoffMs(attempts) {
  const n = Math.max(1, attempts);
  return Math.min(LIMITS.maxBackoffMs, LIMITS.baseBackoffMs * 2 ** (n - 1));
}

export function makeItem({ kind, payload, accountId, now }) {
  return {
    id: payload.activity_id,
    kind, // 'updateStatus' | 'activity'
    payload,
    account_id: accountId,
    createdAt: new Date(now).toISOString(),
    attempts: 0,
    nextAttemptAt: now,
    lastError: null,
  };
}

/** Adds an item unless one with the same id is already queued (prevents duplicates). */
export function enqueue(outbox, item) {
  if (outbox.some((i) => i.id === item.id)) return outbox;
  return [...outbox, item];
}

export function dueItems(outbox, now, force) {
  return outbox.filter((i) => force || i.nextAttemptAt <= now);
}

export function withRetry(item, err, now) {
  const attempts = item.attempts + 1;
  return { ...item, attempts, nextAttemptAt: now + backoffMs(attempts), lastError: { code: err.code, message: err.message } };
}

export function nextDueAt(outbox) {
  if (!outbox.length) return null;
  return Math.min(...outbox.map((i) => i.nextAttemptAt));
}

/** True when the queued record counts as a follow toward the daily goal. */
export function isFollow(item) {
  if (item.kind === 'updateStatus') return item.payload.status === 'FOLLOWED';
  return item.payload.activity_type === 'FOLLOW' && item.payload.activity_status !== 'ATTEMPTED';
}
