# Mugen IG Follow — Chrome Extension

A Chrome extension (Manifest V3) that lets two Mugen operators coordinate Instagram outreach from a shared Google Sheet. Each operator works in their own Chrome profile, registers the Instagram accounts they work from, takes targets one at a time from a shared queue, and records what they did. Google Apps Script sits between the extension and the sheet and makes sure two operators never get the same target.

**What it does not do:** it never asks for, reads or stores Instagram passwords, cookies or session tokens; it does not run any script on Instagram pages; it does not follow, message or click anything automatically. Operators log in to Instagram and do every action themselves; the extension tracks and coordinates the work.

```
Chrome profile (operator A) ─┐                        ┌─ Operators
                             ├─► Apps Script Web App ─┼─ InstagramAccounts
Chrome profile (operator B) ─┘   (auth + locking)     ├─ Targets
                                                      └─ ActivityLog   (Google Sheet)
```

## Contents

- [Repository layout](#repository-layout)
- [1. Spreadsheet setup](#1-spreadsheet-setup)
- [2. Apps Script deployment](#2-apps-script-deployment)
  - [Import usernames from a CSV file](#import-usernames-from-a-csv-file)
- [3. Add operators](#3-add-operators)
- [4. Install the extension](#4-install-the-extension)
- [5. Configure each operator's profile](#5-configure-each-operators-profile)
- [Daily use](#daily-use)
- [Development and tests](#development-and-tests)
- [GitHub setup](#github-setup)
- More docs: [Architecture](docs/ARCHITECTURE.md) · [Spreadsheet sharing & operator access](docs/SHEETS_ACCESS.md) · [Security](docs/SECURITY.md) · [Testing](docs/TESTING.md) · [Decisions](docs/DECISIONS.md)

## Repository layout

```
MugenIGFollowChromeExtension/
├── extension/                 Load this folder in chrome://extensions
│   ├── manifest.json
│   ├── public/icons/
│   └── src/
│       ├── background/        Service worker + controller (sync, claims, outbox)
│       ├── lib/               API client, validation, outbox, storage helpers
│       ├── popup/             Toolbar popup (Today / Accounts / History)
│       ├── options/           Settings page
│       └── ui/                Shared styles and DOM helpers
├── apps-script/               Google Apps Script API (bound to the sheet)
│   ├── .clasp.json.example    Copy to .clasp.json (git-ignored) for npm run deploy
│   └── src/                   appsscript.json + Config, Validation, Sheets, Auth, Api,
│                              Code, Setup, Assign, Import + ImportDialog.html, DailyFollows,
│                              SortTargets
├── config/
│   └── operator-config.example.json   Template for an operator's settings file
├── docs/
├── scripts/
│   ├── deploy.js              `npm run deploy` — test, upload, publish a new Web App version
│   └── check-syntax.js        `npm run check` — parses every source file
├── tests/                     Node tests: API, CSV import, splitting, upgrades, daily counts, extension logic
├── package.json
└── README.md
```

## 1. Spreadsheet setup

1. In Google Drive, create a new Google Sheet, for example **Mugen IG Follow**. You (the project owner) own it.
2. Leave it empty for now — the script creates the tabs.

The script creates four tabs with these columns (you may add extra columns of your own; the API finds columns by name and keeps anything else you add):

| Tab | Columns |
| --- | --- |
| Operators | operator_id, operator_name, status, created_at, updated_at |
| InstagramAccounts | account_id, **operator** (name), username, status, created_at, updated_at · *hidden:* operator_id |
| Targets | target_id, username, status, **assigned_account**, **assigned_operator**, **claimed_by** (name), claimed_at, claim_expires_at, updated_at · *hidden:* assigned_account_id, claimed_by_id |
| ActivityLog | activity_id, **operator**, **account**, **target** (names/usernames), activity_type, activity_status, created_at, notes · *hidden:* operator_id, account_id, target_id |

The sheet shows names and usernames instead of ids. The real ids are kept in hidden columns at the end of each tab (right-click a column header → *Unhide* to see them): they're what links the tabs together, so renaming an operator or an account never breaks anything — the script rewrites the names everywhere. Operator names must be unique. If you edit a name by hand, run **Mugen IG Follow → Refresh names**.

Target statuses: `PENDING`, `CLAIMED`, `FOLLOWED`, `SKIPPED`, `ERROR`.
Activity status: `COMPLETED` (operator confirmed it in the target workflow), `ATTEMPTED` (tried but hit a problem), `RECORDED` (logged manually by the operator).

## 2. Apps Script deployment

### Copy the code (no tools needed)

1. In the sheet: **Extensions → Apps Script**. Name the project **Mugen IG Follow API**.
2. **Project Settings** (gear) → tick **Show "appsscript.json" manifest file in editor**. Open `appsscript.json` and replace its contents with [`apps-script/src/appsscript.json`](apps-script/src/appsscript.json). Change `timeZone` if you're not on US Central time — it decides when "today" starts for daily totals.
3. Delete the default `Code.gs`. For each `.js` file in [`apps-script/src/`](apps-script/src) create a script file with the same name (`Config`, `Validation`, `Sheets`, `Auth`, `Api`, `Code`, `Setup`, `Import`, `Assign`) and paste its contents. Then **＋ → HTML**, name it `ImportDialog`, and paste in `ImportDialog.html`. Click **Save**.
4. Go back to the sheet and reload it. A **Mugen IG Follow** menu appears (it can take a few seconds).
5. **Mugen IG Follow → Set up sheets**. Google asks you to authorize the script the first time — it only requests access to *this* spreadsheet, its menus and its triggers.
6. **Mugen IG Follow → Install automatic claim cleanup** (returns abandoned targets to the queue every 15 minutes).

After the first setup you never need to paste files again — see [Deploying Apps Script changes](#deploying-apps-script-changes).

### Deploy the Web App

1. In the Apps Script editor: **Deploy → New deployment → Select type: Web app**.
2. **Execute as: Me**. **Who has access: Anyone**. (Why "Anyone" is acceptable and what it means: [docs/SECURITY.md](docs/SECURITY.md).)
3. **Deploy**, then copy the **Web app URL** (ends in `/exec`).

### Deploying Apps Script changes

`npm run deploy` runs the tests, uploads every file in `apps-script/src/` to your Apps Script project ([clasp](https://github.com/google/clasp) `push`), and publishes it as a new version of your existing Web App deployment — the `/exec` URL stays the same, so operators don't change anything. If the tests fail, nothing is uploaded.

One-time setup on your computer:

1. Turn on **Google Apps Script API** at <https://script.google.com/home/usersettings>.
2. `npm install`, then `npx clasp login` — a browser window opens; sign in with the Google account that owns the script and allow access.
3. Copy `apps-script/.clasp.json.example` to `apps-script/.clasp.json` and paste your **Script ID** (Apps Script → Project Settings → IDs).
4. `npm run deploy -- --setup` — finds your Web App deployment and saves its id to `apps-script/.deployment.json`.

`.clasp.json`, `.deployment.json` and clasp's login file stay on your computer (git-ignored). Other commands: `npm run deploy:push` uploads without publishing; `npm run deploy -- --skip-tests` skips the tests.

**The sheet upgrades itself.** When a release changes the sheet layout, the first request from the extension (or the owner opening the sheet) runs the same upgrade as **Mugen IG Follow → Set up sheets**: it adds new columns, moves ids into hidden columns, fills in names and splits pending targets. It never deletes data, and the menu item is still there if you want to run it by hand.

**The first `npm run deploy` replaces every file in the Apps Script project** with the files from `apps-script/src/` (that's how clasp works). If you added your own script files in the editor, copy them into `apps-script/src/` first.

### Optional script properties

Project Settings → Script Properties:

| Property | Default | Meaning |
| --- | --- | --- |
| `CLAIM_TTL_MINUTES` | 15 | How long a target stays held without a heartbeat (2–240). |
| `SPREADSHEET_ID` | (bound sheet) | Only if the script is *not* bound to the sheet. Also change the scope `spreadsheets.currentonly` to `spreadsheets` in `apps-script/src/appsscript.json`. |

`OPKEY_…` properties are created by the menu — don't edit them by hand.

### Add targets

Paste Instagram usernames (or profile links) into the `username` column of **Targets**, one per row. Then run **Mugen IG Follow → Check targets**: it fills in `target_id` and `PENDING`, tidies usernames, and lists rows the extension will skip (invalid usernames, duplicates).

### Import usernames from a CSV file

Instead of pasting names one by one, use **Mugen IG Follow → Import usernames from CSV…**:

1. Choose the `.csv` file. It should have one username per row; a header row such as `login` or `username` is detected and skipped (untick **First row is a header** if your file has none). If the file has several columns, the one with a username-style header is used, otherwise the first.
2. Choose where the names go:
   - **Targets** (people to follow): rows get a `target_id` and `PENDING`. With **Split them evenly across every active Instagram account** ticked (the default), each new target is assigned to an account — see below.
   - **InstagramAccounts:** pick the operator who owns these accounts. Each row gets an `account_id`, that operator, and `ACTIVE`, so it shows up in that operator's extension right away.
3. The dialog shows what will happen: how many names are new, already in the tab, repeated in the file, registered to another operator, or not valid usernames — and for Targets, how many each account gets and roughly how many days of work that is at your daily goal. Then press **Import**.

   **Duplicates are always ignored.** A name already in the tab (whatever its status, even already followed) or repeated in the file is never added twice, however it's written (`Foo`, `@foo` or `instagram.com/foo/`). When the import finishes, the dialog says how many duplicates were ignored. If you upload the same file twice by accident, it says every name is already there and adds nothing.

Importing the same file twice adds nothing new. Up to 20,000 rows (5 MB) per file; all new rows are written in one batch.

### How targets are split across accounts

Every **ACTIVE** Instagram account of every **ACTIVE** operator gets its own list of targets, shown in the `assigned_account` / `assigned_operator` columns. With Z targets and N accounts in total, each account gets about Z ÷ N (for example 1,000 targets over 2 operators × 3 accounts = about 167 each; at 50 follows per account per day that's 300 a day in total, about 4 days).

- New targets always go to the accounts with the fewest waiting, so later imports keep things even.
- When an account is added, paused, resumed or removed, or an operator is disabled or re-enabled, **pending** targets are re-split automatically with as few moves as possible. Targets being worked on or already finished never move.
- **Get next target** gives an account its own targets first. Targets with no active owner (pasted by hand, or left over from a paused account) can be picked up by any account. An account never takes another active account's targets.
- **Mugen IG Follow → Split targets evenly across accounts** re-splits on demand and shows the totals per account.
- The extension shows how many targets are left in the selected account's list.

### See how many people were followed on a day

The **Daily Follows** tab appears by itself after a deploy (or run **Mugen IG Follow → Set up sheets**).

- **Day** (B3): double-click it and pick a day from the calendar. It only accepts days from when tracking started up to today; anything else is rejected.
- **Operator** (B4): a dropdown with everyone in the Operators tab, or **All operators**. Picking one person narrows everything below to them.
- **People followed**: the total for that day. It updates every 10 minutes, and right away when you change the day or operator.
- **Time following**: how long was spent actively following. The clock starts at a follow and keeps running while the next click (follow, skip or problem, on any of that person's accounts) comes within 5 minutes. After a longer break it stops at the last click, so the break isn't counted, and starts again at the next follow. **All operators** adds everyone's time together. It's worked out from the click times in ActivityLog, so past days work too.
- **Last updated**: when the numbers were last counted.
- **Tracking started**: the first day anything was logged.
- **By account**: the same day's follows per Instagram account, busiest first.
- **By operator**: each person's first start time, last end time, time following and follows for that day. The time leaves out breaks, so it can be shorter than the gap between start and end.
- **Each time they were following**: one row per stretch, with when it started and ended. A new row begins after a break of more than 5 minutes.

### Sort targets by most recent

**Mugen IG Follow → Sort targets: most recent first** moves everyone already followed, skipped or marked as a problem to the top of **Targets**, newest first. People still waiting stay below in the order they had, so it doesn't change who the extension shows next. Run it again whenever you want the latest results at the top.

It counts the same way the extension counts "follows today": follows confirmed in the extension or logged by hand, but not tries that didn't go through, grouped into days by Central time (the script's time zone). The script writes plain numbers, so nothing recalculates while people are following. The 10-minute timer is started by **Mugen IG Follow → Set up sheets**, which confirms that it's running.

## 3. Add operators

For each person: **Mugen IG Follow → Add operator…**, enter their name. A dialog shows an **Operator ID** and an **Access key** — the key is shown once (only a hash is stored). Send the Web App URL, Operator ID and Access key to that operator privately — never in a group chat or a shared doc. You can fill in a copy of [`config/operator-config.example.json`](config/operator-config.example.json) and send that file instead; name it `something.operator-config.json` so Git ignores it.

To revoke or rotate access: **Disable operator…**, **Re-enable operator…** or **Reset operator access key…**. These are independent of spreadsheet sharing — see [docs/SHEETS_ACCESS.md](docs/SHEETS_ACCESS.md).

## 4. Install the extension

On each operator's computer, in **their own Chrome profile**:

1. Get the `extension` folder (clone the repo, or copy the folder).
2. Open `chrome://extensions`, turn on **Developer mode** (top right).
3. **Load unpacked** → choose the `extension` folder.
4. Pin **Mugen IG Follow** from the puzzle-piece menu so it's always visible.

The Settings page opens automatically after install. To update later, replace the folder's files and press the ↻ reload button on the extension's card.

## 5. Configure each operator's profile

In the Settings page (or popup → **Settings**): paste the Web App URL, Operator ID and Access key — or use **Load settings file…** — then **Test connection and save**. The access key is stored only in this Chrome profile (`chrome.storage.local`) and isn't shown again; leave the field blank later to keep it.

## Daily use

1. **Accounts** tab: add the Instagram accounts you work from (username only). Tap an account to work from it, or switch at any time with the **@account** menu at the top.
2. **Today** tab: press **Start**. The first profile loads right away.
3. Follow the three steps on the card: **Open profile** (it loads in the tab you're on), follow them on Instagram yourself, then press **I followed them** (or **Skip** / **Problem…**). The next profile loads by itself, until you reach your daily goal. **Give this profile back** returns it to the queue.
4. **Pause** (top right of the card) when you step away: your current profile goes back to the queue for the other operator.
5. Did something outside the list? **+ Log something you did outside the list** at the bottom; it's marked *Manual*.

The ring at the top shows today's follows against your goal and how many profiles are left in this account's list. Below the card, **Recently followed on @account** shows only the account you're on.

Work is saved on your computer first and then saved to the sheet. The footer shows **Up to date** (green), or how many records are waiting (amber) — they retry on their own, or press **Update now**. Nothing is lost if Chrome closes. The toolbar badge shows how many records are waiting, or **!** if something needs attention.

## Development and tests

Requires Node.js 18+ (no npm packages needed).

```bash
npm test
```

The tests load the real Apps Script files into Node with in-memory fakes of SpreadsheetApp, LockService, etc., and drive the real extension controller against them: claim locking, claim expiry and recovery, authorization, de-duplication, offline queueing, service-worker restarts, and permission checks. Manual checks in Chrome (restart, worker suspension) are in [docs/TESTING.md](docs/TESTING.md).

## GitHub setup

The local repository is initialized and committed. No GitHub remote has been configured — that needs your authorization. To publish it:

1. Create an empty **private** repository on GitHub (no README/license), e.g. `MugenIGFollowChromeExtension`.
2. Sign in to GitHub from your machine with a proper flow — `gh auth login` (GitHub CLI) or Git Credential Manager, which comes with Git for Windows. Never paste a password or token into a chat or commit it.
3. From this folder:

   ```bash
   git remote add origin https://github.com/<your-username>/MugenIGFollowChromeExtension.git
   git push -u origin main
   ```

Never commit `apps-script/.clasp.json`, `.clasprc.json`, operator settings files or access keys — `.gitignore` already excludes them.
