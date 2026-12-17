# Spreadsheet sharing and operator access

There are **two separate access controls**. Changing one never changes the other.

| | Spreadsheet sharing | Extension / API access |
| --- | --- | --- |
| Controls | Who can open and edit the Google Sheet directly | Who can use the extension against the sheet |
| Managed with | The sheet's **Share** button | The **Mugen IG Follow** menu (Add / Disable / Re-enable / Reset key) |
| Checked by | Google Drive | Apps Script, on every API request (operator ID + access key + `status = ACTIVE`) |

The Web App runs **as the owner**, so the extension works even if an operator has no spreadsheet access at all. Spreadsheet permissions are never treated as permission to use the API.

## Recommended setup

- **Owner** — owns the sheet and the Apps Script project.
- **Operators** — no spreadsheet access, or **Viewer** if they want to look at the data. They work through the extension.
- **Commenter / Editor** — only for people who genuinely need to annotate or maintain the sheet (for example, someone who adds targets). Editors can also open the Apps Script project, so keep that list short.

Editing the `Targets` tab by hand (adding usernames) is fine. Avoid hand-editing `ActivityLog`, `InstagramAccounts` or claim columns while operators are working.

## Add or remove a spreadsheet collaborator

1. Open the sheet → **Share**.
2. Add their Google account and choose **Viewer**, **Commenter** or **Editor**; or click their role → **Remove access**.
3. Optional: in Share → ⚙️ settings, turn off "Editors can change permissions and share" and "Viewers and commenters can see the option to download, print, and copy".

This has no effect on whether they can use the extension.

## Authorize an operator to use the API

1. **Mugen IG Follow → Add operator…** → enter a name.
2. Copy the **Operator ID** and **Access key** from the dialog (the key is shown once).
3. Send them privately to the operator together with the Web App URL, or as a filled-in copy of `config/operator-config.example.json`.
4. The operator enters them in the extension's Settings page in their own Chrome profile.

## Revoke or rotate API access

| Goal | Do this | Effect |
| --- | --- | --- |
| Stop someone using the extension | **Disable operator…** | Key revoked, status `DISABLED`, their claims returned to the queue. Their history stays. |
| Let them back in | **Re-enable operator…** | Status `ACTIVE` and a new key issued. |
| Key leaked or lost | **Reset operator access key…** | Old key stops working immediately; give them the new one. |

No extension reinstall or code change is needed for any of these. Records an operator made offline while their key was invalid stay in their extension and sync once a valid key is entered.

## Deployment settings are separate too

The Web App's own settings (**Deploy → Manage deployments**: *Execute as* and *Who has access*) are a third, independent layer. See [SECURITY.md](SECURITY.md) for what each choice means.
