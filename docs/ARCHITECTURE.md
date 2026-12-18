# Architecture

## Components

**Google Sheet** — the shared data store (four tabs; see README).

**Apps Script Web App** (`apps-script/src`)

| File | Role |
| --- | --- |
| `Code.js` | `doPost` router, JSON envelope, error mapping. `doGet` is a data-free health check. |
| `Auth.js` | Operator access keys (issue, hash, revoke) and per-request authentication. |
| `Api.js` | Endpoint handlers. |
| `Sheets.js` | Header-based table access and `withLock_` (wraps `LockService.getScriptLock()`). |
| `Validation.js` | `ApiError`, username normalization, input checks, formula-injection guard. |
| `Config.js` | Constants and Script Properties. |
| `Setup.js` | Owner menu: set up tabs, check targets, manage operators, claim cleanup trigger. |
| `Assign.js` | Splits targets across active accounts (balanced on import, minimal-move rebalance when accounts change) and keeps the readable name columns in step with the hidden id columns. |
| `Import.js` + `ImportDialog.html` | Menu → Import usernames from CSV: parses the file, validates and de-duplicates usernames, previews, then appends to InstagramAccounts (for one operator) or Targets in one locked batch. Reachable only from the sheet menu, not the Web App. |

**Chrome extension** (`extension/`)

| Part | Role |
| --- | --- |
| `background/service-worker.js` | Registers Chrome listeners (messages, alarms, start-up) and wires real dependencies. |
| `background/controller.js` | All logic: session, claims, heartbeats, outbox, sync, view model. Dependency-injected so it runs in Node tests. |
| `lib/api-client.js` | `fetch` wrapper: timeout, error codes, no cookies. |
| `lib/outbox.js` | Pending-record queue helpers: classify errors, back-off. |
| `popup/` | Today / Accounts / History UI. Only talks to the service worker. |
| `options/` | Settings page (URL, operator ID, key, daily goal, sync interval). |

## API

`POST <web app url>` with body (sent as `text/plain` to avoid a CORS preflight):

```json
{ "action": "claimNext", "operatorId": "op_…", "token": "…", "requestId": "…", "payload": { … } }
```

Response: `{ "ok": true, "data": …, "timing" }` or `{ "ok": false, "error": { "code", "message" }, "timing" }`. `timing` = `{ serverMs, lockWaitMs, upgradeMs, readMs: { <tab>: ms } }`, used to explain slow updates.

| Action | Payload | Notes |
| --- | --- | --- |
| `ping` | — | Auth check. |
| `registerOperator` | `operator_name?` | Confirms identity; optionally sets display name. Operators are created by the owner. |
| `registerAccount` | `username` | Idempotent. `CONFLICT` if another operator owns it. Re-activates a removed account. |
| `updateAccount` | `account_id`, `status?`, `username?` | `ACTIVE` / `PAUSED` / `REMOVED`. |
| `claimNext` | `account_id` | Locked. Returns the operator's existing live claim if any (one at a time); otherwise the first `PENDING` (or expired) target assigned to this account, else the first one with no active owner. Never another active account's target. Skips invalid and duplicate usernames. |
| `heartbeat` | `target_id` | Locked. Extends the claim; re-claims if it lapsed and nobody took it; `CLAIM_LOST` otherwise. |
| `releaseClaim` | `target_id` | Locked. Returns your claim to `PENDING`. |
| `updateStatus` | `target_id`, `status`, `account_id`, `activity_id`, `notes?`, `created_at?` | Locked. Sets `FOLLOWED`/`SKIPPED`/`ERROR` and writes the activity row in one step. Idempotent on `activity_id`. If the claim was lost the activity is still recorded and the target left alone (`targetUpdated: false, reason`). |
| `syncActivity` | `records[]` (≤50) | Locked. Manually recorded activity. Per-record `accepted` / `duplicates` / `rejected`. |
| `sync` | `statusUpdates[]`, `records[]` (≤50 each) | What **Update now** and automatic updates use: target results, manual activity and fresh state in **one request and one lock**, each tab read once. Per-item `statusResults`; empty payload = plain refresh (no lock). |
| `getState` | — | Operator, accounts, today's counts per account (script time zone), current claim. |
| `listActivity` | `account_id?`, `limit?` | Newest first. |

Error codes: `BAD_REQUEST`, `UNAUTHORIZED`, `FORBIDDEN`, `NOT_FOUND`, `CONFLICT`, `CLAIM_LOST`, `BUSY`, `CONFIG_ERROR`, `INTERNAL`.

## Names and hidden ids

Each tab shows readable names (`operator`, `account`, `target`, `claimed_by`, `assigned_*`) and keeps the ids that link the tabs in hidden `*_id` columns. All logic uses the ids; names are copies written alongside them and refreshed after renames (operator names are unique). "Set up sheets" migrates older sheets: it moves operator ids out of `Targets.claimed_by` into `claimed_by_id`, puts columns in the standard order (extra owner columns go last), hides the id columns and fills in the names.

## Automatic upgrades

`SCHEMA_VERSION` (Config.js) is bumped whenever `HEADERS` change. `ensureSchema_()` compares it with the `SCHEMA_VERSION` script property and, if it is behind, runs `setupSheets_()` under the script lock (which records the new version). It runs after authentication on every API request, in `onOpen`, and in the claim-cleanup trigger; when nothing is needed it costs one property read.

## Deployment

`npm run deploy` (scripts/deploy.js) runs the tests, then clasp: `push --force` from `apps-script/` (`.clasp.json` has `rootDir: "src"`, so remote file names match the editor) and `update-deployment <id>`, which creates a version and repoints the existing deployment. The script and deployment ids live in git-ignored `apps-script/.clasp.json` and `apps-script/.deployment.json`.

## Target assignment

Targets carry `assigned_account_id`. Accounts that can receive targets are `ACTIVE` and belong to an `ACTIVE` operator. Imports assign each new target to the account with the fewest open targets. Rebalancing (on account add/pause/resume/remove, operator disable/enable, account import, and from the menu) gives each account ⌊P/N⌋ or ⌈P/N⌉ of the P pending targets, keeping existing assignments where possible. `getState` returns `targetsLeft` per account.

## Claims

- A claim sets `status=CLAIMED`, `claimed_by`, `claimed_at`, `claim_expires_at = now + CLAIM_TTL_MINUTES`.
- `claimNext`, `heartbeat`, `releaseClaim`, `updateStatus` and `syncActivity` run under `LockService.getScriptLock()`, so a read-then-write can't interleave with another request. If the lock isn't free within 10 s the call returns `BUSY` and the extension retries.
- Expired claims are claimable immediately by `claimNext`, and a 15-minute trigger also resets them to `PENDING`.
- While a session is active the extension sends a heartbeat every ~5 minutes (a third of the TTL).

## Extension state and reliability

Everything is in `chrome.storage.local`; the service worker keeps no state in memory that matters.

```
completeTarget / recordManual
        │
        ▼
   outbox (storage) ──flush──► Apps Script ──ack──► removed from outbox, log entry "Synced"
        │                         │
        │ network / BUSY          │ BAD_REQUEST / NOT_FOUND / CONFLICT
        ▼                         ▼
  retry with back-off        moved to "Not saved" (Retry / Dismiss in the popup)
  (30 s → 30 min)
        │ UNAUTHORIZED / FORBIDDEN / deployment problems
        ▼
  sync "held" until settings are saved — records kept
```

- **Duplicate prevention:** every record gets a UUID `activity_id` when created; the server ignores ids it has seen. The outbox also refuses duplicate ids. All controller operations run through one queue, so a double click or an alarm firing mid-click can't send two requests.
- **Service worker suspension / browser restart:** listeners are registered at top level; `onStartup` and every wake-up recreate alarms and resume syncing; the session and current target are restored from storage; `getState` re-adopts a claim the sheet says this operator holds.
- **Alarms:** `mugen-sync` (every N minutes, default 5), `mugen-retry` (one-shot at the next back-off time), `mugen-heartbeat` (only while holding a target in an active session).

## Speed: the reserve

- The operator holds up to **five** claims while working: the profile on screen and four in reserve (`claimNext`/`sync` take `want: 5`, capped by `MAX_HELD_CLAIMS`; an older server caps it at 2 and the extension just keeps one in reserve). **I followed them**, **Skip**, **Problem**, **Give this profile back** and **Get next target** show the next reserve profile instantly (no network wait). Four in reserve means an operator can follow several profiles quicker than one Apps Script round trip (2–5 s) without ever waiting.
- The controller has two lanes: `mutate()` — a short read-modify-write on storage for on-screen actions, which answer at once — and `serialize()` — the main network queue. `runSync` merges its reply into the state *as it is when the reply lands*, so actions taken meanwhile are never overwritten, and a reply can never bring back a profile already answered (`doneIds`, the outbox) or being given back (`pendingReleases`).
- **No pile-ups.** At most one "save + top up" request runs and one waits; a new result *joins* the waiting one (`refill`) instead of queueing another, and the waiting one picks up every result given since. If the reserve runs dry, the click waits for the request already on its way rather than queueing a second one behind it.
- **The sheet stays current.** A result given while a request is already out is also sent at once in a small side save (`saveNow`), in parallel. Records on their way are tracked (`inFlight`) so no request carries one twice, and the side save only updates totals, never the reserve (its view of held claims may be out of date).
- Releases (pause, give back, account switch, goal reached) are queued in `pendingReleases` and sent with the next main request (`sync.release`). Given-back profiles go to `claimNext.avoid` so they aren't offered straight back while others are waiting.
- After a result, the reply is `lite`: no ActivityLog scan; the extension adds the accepted follows to its own totals. Full refreshes (alarm, popup open, Update now) recount.
- Server reads stay cheap as the sheet grows: duplicate checks read only the `activity_id` column; today's counts and History read ActivityLog from the bottom and stop at rows older than the 7-day backdating window. Heartbeats extend every held claim.

Measured in Chrome against a stand-in server taking 1.5 s per request, with a follow every 0.6 s (much faster than a person): before, every second click froze for ~2.4 s; after, clicks show the next profile in ~10 ms and each follow is in the sheet within about one round trip.

## Update now

- Nothing waiting to save → answers immediately and refreshes quietly in the background.
- Otherwise one `sync` request. The popup waits at most **3 seconds** (`DEFAULTS.updateDeadlineMs`); if it's slower it shows *What happened* — what it was waiting for (another task by name, or Apps Script), the last reply's breakdown (lock wait, per-tab read time, upgrade time, network/start-up overhead) and the likely cause — and the request finishes in the background, replacing the banner with the final result.
- `getView` and `backgroundSync` never wait in the task queue, so opening the popup is instant. Results of **I followed them**, **Log it** and **Retry** are saved locally and sent in the background, so those buttons don't wait for the network either.
- If the Apps Script is older than the extension (`sync` unknown), updates pause with `SERVER_OUTDATED` and records are kept.

## Daily progress

`getState` returns today's counts per account from `ActivityLog` (follows = `FOLLOW` that isn't `ATTEMPTED`). The popup adds records still waiting in the outbox and shows them separately ("3 saved · 1 waiting to save"). The "Recently followed on @account" list comes from this profile's local log, filtered to the selected account's follows. The daily goal is a per-profile setting.
