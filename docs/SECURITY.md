# Security notes

## Instagram data

- The extension never asks for, reads, stores or sends Instagram passwords, cookies or session tokens.
- It requests only `storage` and `alarms`, plus host access to `script.google.com` / `script.googleusercontent.com` (where the Apps Script Web App lives). It has **no** `cookies`, `webRequest`, `tabs`, `scripting` permission and **no content scripts** — it can't see Instagram pages at all. "Open profile" just sets the current tab's address (`chrome.tabs.update`), which needs no permission and gives no access to the page.
- API requests are sent with `credentials: 'omit'`, so no browser cookies (Google or otherwise) go with them.
- A test (`tests/extension/lib.test.js`) fails if the manifest gains permissions or the source starts using cookie APIs.

## Apps Script deployment configuration

The Web App is deployed **Execute as: Me (owner)** and **Who has access: Anyone**.

**What this means**

- Anyone who has the `/exec` URL can send requests to it. Every request except the empty health check (`GET`) must carry a valid operator ID **and** access key, or it's rejected with `UNAUTHORIZED` before any data is read.
- Requests run with the owner's permissions, but the script's OAuth scope is `spreadsheets.currentonly` — it can only touch the spreadsheet it's bound to, not the rest of the owner's Drive.
- Operators don't need a Google account or spreadsheet access to use the extension.

**Why not "Anyone with a Google account" or "Only myself"?** Those require the extension to obtain a Google OAuth token for each operator (`chrome.identity`, a Google Cloud project and OAuth consent screen). That's more setup for non-technical operators and ties API access to spreadsheet sharing, which the PRD asks to keep separate. Operator-level authorization is enforced in the script instead. If you later want Google sign-in as an extra layer, see [DECISIONS.md](DECISIONS.md).

**Owner responsibilities**

- Treat the Web App URL as semi-private and each access key as a password. Send them one-to-one.
- Rotate a key (menu → Reset operator access key) if it may have leaked; disable operators who leave.
- Anyone with **Editor** access to the sheet can open the Apps Script project and change code, so keep editors to trusted people. Script Properties (where key hashes live) are visible to editors of the script, but they contain only SHA-256 hashes.
- After editing code, deploy a **new version** of the existing deployment (keeps the URL) rather than creating new deployments that leave old ones live. Archive deployments you no longer use.

## Authorization model

- Access keys: 128-bit random ×2 (two UUIDv4s), shown once, stored only as SHA-256 hashes in Script Properties, compared in constant time.
- Each request is checked for: valid key → operator exists → operator `ACTIVE`. Then each handler checks that the Instagram account / claim belongs to that operator (`NOT_FOUND` otherwise, so other operators' ids aren't revealed).
- Owner-only actions (creating operators, issuing keys, setup) exist only in the spreadsheet menu and are not reachable through the Web App.

## Input validation

- Requests: JSON object, ≤100 KB, known action, typed fields, enums checked, ids pattern-checked, batch size ≤50.
- Usernames: normalized (`@name`, profile links) and checked against Instagram's character rules.
- Free text: control characters stripped, length capped, and values starting with `= + - @` are prefixed with `'` so they can't run as spreadsheet formulas.
- Client timestamps are accepted only within the last 7 days (and not in the future); otherwise server time is used.
- Data read back from the sheet is validated too: rows with invalid usernames, unknown statuses or duplicates are skipped by `claimNext` and reported by **Check targets**.

## Local configuration

- The Web App URL, operator ID and access key are entered in the Settings page and stored in `chrome.storage.local` of that Chrome profile — never in source files. The popup never receives the key back.
- `config/operator-config.example.json` is a template; real files (`*.operator-config.json`, `config/*.local.json`) and clasp credentials are git-ignored.
- Remove an operator's local settings by removing the extension from their profile.

## Abuse-resistance boundaries

The extension has no VPN feature — operators use a browser that is already on their VPN. It does not hide automation, rotate identities, randomize timing, or try to get around Instagram's limits — it doesn't automate Instagram actions at all.
