# Testing

## Automated

```bash
npm test
```

- `tests/apps-script/` — loads the real `apps-script/src/*.js` into a Node `vm` with fakes for `SpreadsheetApp`, `LockService`, `PropertiesService`, `Utilities`, `ContentService`, and calls `doPost` exactly as the Web App would. Covers setup, auth (bad/revoked keys, disabled operators, key hashing), account ownership, claim locking and `BUSY`, lock release on error, expiry and recovery, heartbeat and `CLAIM_LOST`, idempotent `updateStatus`/`syncActivity`, formula-injection sanitizing, timestamp validation, daily counts.
- `tests/extension/` — drives the real extension controller with fake `chrome.storage` and `chrome.alarms`, wired straight into the Apps Script harness (end-to-end contract). Covers settings validation, the full claim → follow flow, double-click protection, two operators, pause/release, offline queueing, worker restart, crash-mid-sync de-duplication, back-off, held sync after key revocation, rejected records, claim recovery, history. Also checks the manifest's permissions and that the source never touches cookies.

## Manual checks in Chrome

Use two Chrome profiles (Operator A and B) with the extension loaded unpacked and a test copy of the sheet.

| # | Check | Expected |
| --- | --- | --- |
| 1 | Settings with a wrong key | "Not saved: The operator ID or access key is not valid." |
| 2 | A and B press **Get next target** at the same moment | Different targets. Sheet shows each `claimed_by`. |
| 3 | A claims, closes Chrome for 20 min, B gets next | B receives A's expired target first. |
| 4 | A claims, then **Pause** | Target back to `PENDING` in the sheet immediately. |
| 5 | **Service worker suspension:** `chrome://extensions` → Mugen IG Follow → *service worker* link → in DevTools *Application → Service workers* click **Stop**. Then open the popup. | Popup works; session and current target unchanged; worker restarts. |
| 6 | **Browser restart** with an active target and a record waiting to sync | After reopening: session still active, same target, record syncs within a minute. |
| 7 | **Offline:** DevTools on the service worker → *Network* → Offline. Mark a target followed and log a manual record. | Both show *Waiting to save*; badge shows 2; "Couldn't update — will retry automatically". Go online → **Update now** → *Saved*; exactly one ActivityLog row each. |
| 8 | Owner runs **Disable operator** on A | A's popup: "Updates stopped: …disabled…" and badge `!`; unsynced records kept. Re-enable + enter new key → they sync. |
| 9 | Owner removes A's spreadsheet sharing | A's extension keeps working (API access is separate). |
| 10 | Add `@Some.User` and `https://instagram.com/some.user` | Second shows "already in your list". |
| 11 | Put `=1+1` in a manual note | Stored as `'=1+1` (text, not a formula). |
| 12 | Menu → **Import usernames from CSV…** with a file whose first row is `login` | `login` is not imported; preview counts match the file; importing again adds 0. Imported accounts appear in that operator's extension after **Update now**. |
| 11b | Click **Update now** with nothing waiting | Button returns at once ("Everything is up to date"). With records waiting and a slow sheet: answer within ~3 s; if slower, *What happened* lists the cause, and the banner is replaced when it finishes. |
| 12a | Import a CSV into **Targets** with 2 operators × 3 accounts | Preview lists each account's share; after import `assigned_account`/`assigned_operator` are filled and each account only gets its own targets. Pause one account → its pending targets move to the others. |
| 12c | Look at the tabs | Names (not ids) in `operator`, `account`, `target`, `claimed_by`; id columns hidden. Rename an operator → every tab updates. |
| 12b | Follow a target on account 1, switch to account 2 | "Recently followed on @account2" doesn't list account 1's follow; switching back shows it again. |
| 13 | Check `chrome://extensions` → Details → Permissions | Only "Read and change your data on script.google.com and script.googleusercontent.com"; no access to Instagram. |

## Updating the Apps Script after code changes

Re-paste changed files (or `npx @google/clasp push`), then **Deploy → Manage deployments → edit → New version**. Run `npm test` before every deploy.
