# Decisions

Short records of choices that shape the project. Newest last.

### 1. Plain JavaScript, no build step
The extension loads unpacked straight from `extension/`. Non-technical operators (or whoever installs for them) don't need Node or a bundler; ES modules work natively in MV3 service workers and extension pages. Node is only needed to run tests.

### 2. Operator access keys instead of Google sign-in
The Web App runs as the owner with "Anyone" access, and every request is authorized by an operator ID + access key checked in Apps Script. This keeps API access independent of spreadsheet sharing (PRD §4.3), lets the owner revoke an operator without touching the extension, and avoids OAuth setup for operators. Keys are stored hashed. Trade-off: the `/exec` URL is publicly reachable; see SECURITY.md. A future option is adding `chrome.identity` Google sign-in and deploying as "Anyone with a Google account", keeping the key check.

### 3. Operators are created by the owner, not self-registered
`registerOperator` confirms identity (and can set a display name) but can't create operators. Otherwise anyone with the URL could mint themselves access.

### 4. One script lock for all writes
`LockService.getScriptLock()` guards every write, not just `claimNext`. With two operators the contention is negligible, and it removes a whole class of interleaving bugs (e.g. duplicate activity ids from concurrent syncs).

### 5. `updateStatus` records the activity even when the claim was lost
If an operator followed someone after their claim expired and someone else took the target, the follow still happened. The activity row is written (notes say `[target not changed: CLAIM_LOST]`) and the target row is left to its current holder.

### 6. One claim per operator at a time
`claimNext` returns the operator's live claim instead of a new one. This prevents hoarding and makes retried requests harmless. Switching Instagram account is blocked while a target is held, so every activity row has the right `account_id`.

### 7. No content scripts
Nothing the PRD requires needs access to Instagram pages, so the extension has none. "Open profile" loads the profile in the current tab (`chrome.tabs.update`, which only sets the address and needs no permission). This keeps permissions minimal and makes it impossible for the extension to read Instagram session data.

### 8. Local outbox with server-side de-duplication
Records are written to `chrome.storage.local` before any network call and carry a client-generated UUID. Retrying is always safe, so the extension can retry aggressively after crashes, suspensions and network failures.

### 9. Timestamps stored as ISO-8601 text
Setup formats all columns as plain text so Sheets doesn't convert ids or dates. "Today" is computed in the Apps Script project's time zone (`appsscript.json`).

### 10. CSV import runs inside the sheet, not the extension
Usernames are imported from the spreadsheet menu (an Apps Script dialog), because the people adding names are working in the sheet and the extension's API deliberately can't create rows for other operators. Parsing happens server-side so one tested code path handles every file. Imports into InstagramAccounts require choosing an operator, because every account row must belong to one.

### 11. No VPN step; plain-language save status
Operators open the extension in a browser that is already on a VPN, so the VPN reminder and checkbox were removed and Start session is one click. The UI says "saved", "waiting to save" and "Update now" instead of "sync". The Today tab's recent list is per account ("Recently followed on @account") and shows follows only, so one account's activity never appears under another.

### 12. Show names, keep ids hidden
The owner asked for names instead of ids in the sheet. Names can change and could repeat, so ids remain the keys in hidden columns and names are written next to them (and rewritten on rename). Operator names are required to be unique so the visible names are never ambiguous.

### 13. Targets are split per Instagram account
Each target is assigned to one active account so every account has its own daily list (N accounts × goal per day per operator). Assignment is balanced on import and rebalanced automatically — moving only pending targets, as few as possible — when the set of active accounts changes. Accounts don't take each other's targets; ownerless targets are shared so nothing gets stuck.

### 14. Deploy with clasp; sheets upgrade themselves
Copying files into the editor and redeploying by hand was slow and easy to get wrong. `npm run deploy` uploads with clasp and updates the existing deployment (same URL). Sheet layout changes are applied by the code itself on first use (`ensureSchema_`), so a deploy never leaves the API facing an old sheet. clasp is pinned to an exact version because its command names changed between major versions.

### 15. Out of scope (v2.1)
The discount follow-up feature, any automated following/messaging, randomized timing, and anything aimed at Instagram's anti-abuse systems.
