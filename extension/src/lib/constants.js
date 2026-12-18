// Shared constants for the extension (service worker, popup and options page).

export const ALARMS = {
  SYNC: 'mugen-sync',
  HEARTBEAT: 'mugen-heartbeat',
  RETRY: 'mugen-retry',
};

export const DEFAULTS = {
  dailyGoal: 20,
  syncIntervalMinutes: 5,
  requestTimeoutMs: 15000,
  backgroundTimeoutMs: 15000,
  heartbeatTimeoutMs: 10000,
  /** "Update now" answers within this time; slower work continues in the background. */
  updateDeadlineMs: 3000,
  claimTtlMinutes: 15,
};

export const LIMITS = {
  maxSyncBatch: 50,
  localLogSize: 100,
  maxBackoffMs: 30 * 60 * 1000,
  baseBackoffMs: 30 * 1000,
  minAlarmDelayMs: 60 * 1000,
};

/** Fresh local state. Nothing here is ever an Instagram credential. */
export function defaultState() {
  return {
    schemaVersion: 1,
    config: null, // { apiUrl, operatorId, token, dailyGoal, syncIntervalMinutes }
    operator: null, // { operator_id, operator_name, status }
    accounts: [], // [{ account_id, username, status, ... }]
    selectedAccountId: null,
    session: { state: 'IDLE', startedAt: null, pausedAt: null },
    queueEmptyAt: null, // set when Get next target found nothing
    reserve: [], // the next few profiles, already held, shown instantly after a result
    upNext: null, // (older versions) a single reserve profile; read once, then moved into reserve
    pendingReleases: [], // target ids being handed back (sent with the next request)
    doneIds: [], // target ids answered on this profile (recent), never shown again
    givenBack: [], // recently given-back target ids, offered again only when nothing else is left
    currentTarget: null, // { target_id, username, account_id, claimed_at, claim_expires_at, lastHeartbeatAt }
    claimTtlMinutes: DEFAULTS.claimTtlMinutes,
    serverCounts: { localDay: null, serverDay: null, counts: {} },
    outbox: [], // records waiting to sync
    failed: [], // records the server rejected (kept until dismissed)
    localLog: [], // recent activity from this profile, newest first
    sync: { lastSyncAt: null, lastAttemptAt: null, lastError: null, held: null },
    notice: null, // one-off message for the popup
  };
}

/** Error codes that mean "a person needs to fix settings"; stop retrying until they do. */
export const HOLD_CODES = ['SERVER_OUTDATED', 'UNAUTHORIZED', 'FORBIDDEN', 'NOT_CONFIGURED', 'DEPLOYMENT_ACCESS', 'HTTP_401', 'HTTP_403', 'HTTP_404'];
/** Error codes that mean "this record will never be accepted as-is". */
export const FAIL_CODES = ['BAD_REQUEST', 'NOT_FOUND', 'CONFLICT'];
