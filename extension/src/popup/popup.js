import { h, clear, send, STATUS_LABELS, TYPE_LABELS } from '../ui/dom.js';
import { timeAgo, minutesUntil } from '../lib/dates.js';

const $ = (id) => document.getElementById(id);
let view = null;
let activeTab = 'today';
let busy = false;
let problemOpen = false;
let historyAccount = '';
let manualOpen = false;

/** True while the operator is typing, so background updates don't wipe their input. */
function isEditing() {
  const el = document.activeElement;
  return !!el && ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName) && el.type !== 'checkbox';
}

// --------------------------------------------------------------- plumbing

async function act(type, data) {
  if (busy) return null;
  busy = true;
  document.body.style.cursor = 'progress';
  render();
  const res = await send(type, data);
  busy = false;
  document.body.style.cursor = '';
  if (res.view) view = res.view;
  if (!res.ok) showError(res.error && res.error.message, res.error && res.error.trace, res.error && res.error.code);
  render();
  return res;
}

let errorText = null;
let errorTrace = null;
let slowUpdatePending = false;
function showError(text, trace, code) {
  errorText = text || 'Something went wrong.';
  errorTrace = Array.isArray(trace) && trace.length ? trace : null;
  slowUpdatePending = code === 'UPDATE_SLOW';
}

/** A slow update's "taking longer" banner is replaced by its final result. */
function clearSlowBannerIfDone() {
  if (slowUpdatePending && view && view.notice && /^Update (finished|failed)/.test(view.notice.text)) {
    errorText = null;
    errorTrace = null;
    slowUpdatePending = false;
  }
}

/** "Details" block for slow/failed updates, with a copy button for sharing. */
function traceBlock(trace) {
  if (!trace) return null;
  const text = trace.join('\n');
  return h('details', { class: 'trace' },
    h('summary', {}, 'What happened'),
    h('ol', {}, trace.map((line) => h('li', {}, line))),
    h('button', { class: 'link small', onclick: async (e) => {
      try { await navigator.clipboard.writeText(text); e.target.textContent = 'Copied'; } catch { e.target.textContent = 'Copy failed'; }
    } }, 'Copy details'));
}

function renderNotice() {
  const box = clear($('notice'));
  const items = [];
  if (errorText) items.push({ kind: 'error', text: errorText, trace: errorTrace, close: () => { errorText = null; errorTrace = null; render(); } });
  if (view && view.notice) items.push({ kind: view.notice.kind, text: view.notice.text, trace: view.notice.trace, close: () => act('dismissNotice') });
  box.classList.toggle('hidden', !items.length);
  items.forEach((n) => box.append(h('div', { class: `banner ${n.kind}`, role: n.kind === 'error' ? 'alert' : 'status' },
    h('div', { class: 'grow' }, h('div', { text: n.text }), traceBlock(n.trace)),
    h('button', { class: 'link small', onclick: n.close, 'aria-label': 'Dismiss' }, 'Dismiss'))));
}

// ------------------------------------------------------------------ today

function accountPicker() {
  const sel = h('select', {
    'aria-label': 'Instagram account',
    disabled: busy || !!view.currentTarget,
    onchange: (e) => act('selectAccount', { accountId: e.target.value }),
  });
  view.accounts.forEach((a) => sel.append(h('option', { value: a.account_id, selected: a.account_id === (view.selectedAccount && view.selectedAccount.account_id) }, `@${a.username}${a.status !== 'ACTIVE' ? ' (paused)' : ''}`)));
  return sel;
}

function progressCard() {
  const acc = view.selectedAccount;
  const goal = view.dailyGoal;
  const t = acc ? acc.today : { follows: 0, syncedFollows: 0, pendingFollows: 0 };
  const pctDone = Math.min(100, (t.syncedFollows / goal) * 100);
  const pctWait = Math.min(100 - pctDone, (t.pendingFollows / goal) * 100);
  return h('div', { class: 'card stack' },
    h('div', { class: 'row' },
      h('div', { class: 'grow' }, h('span', { class: 'big' }, String(t.follows)), h('span', { class: 'muted' }, ` of ${goal} follows today`)),
      acc ? h('span', { class: `pill ${acc.status}` }, acc.status) : null),
    h('div', { class: 'progress', role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': goal, 'aria-valuenow': t.follows },
      h('div', { class: 'done', style: `width:${pctDone}%` }),
      h('div', { class: 'waiting', style: `width:${pctWait}%` })),
    h('div', { class: 'small muted' },
      t.pendingFollows ? `${t.syncedFollows} saved · ${t.pendingFollows} waiting to save` : 'All of today\u2019s activity is up to date',
      view.accounts.length > 1 ? ` · ${view.totals.follows} across all accounts` : ''),
    acc && acc.today.targetsLeft !== null
      ? h('div', { class: 'small muted' }, acc.today.targetsLeft === 1 ? '1 target left in this account\u2019s list' : `${acc.today.targetsLeft} targets left in this account\u2019s list`)
      : null);
}

function sessionCard() {
  const s = view.session;
  if (s.state === 'ACTIVE') {
    return h('div', { class: 'row card' },
      h('div', { class: 'grow' },
        h('div', {}, h('span', { class: 'pill ACTIVE' }, 'Session active')),
        h('div', { class: 'small muted' }, `Started ${timeAgo(s.startedAt, view.now)}`)),
      h('button', { disabled: busy, onclick: () => act('pauseSession') }, 'Pause'));
  }
  return h('div', { class: 'row card' },
    h('div', { class: 'grow muted' }, s.state === 'PAUSED' ? 'Session paused.' : 'Ready when you are.'),
    h('button', { class: 'primary', disabled: busy, onclick: () => act('startSession') }, s.state === 'PAUSED' ? 'Resume session' : 'Start session'));
}

function targetCard() {
  if (view.session.state !== 'ACTIVE') return null;
  const t = view.currentTarget;
  if (!t) {
    return h('div', { class: 'card stack' },
      h('div', { class: 'muted' }, 'No target in progress.'),
      h('button', { class: 'primary', disabled: busy || !view.selectedAccount || view.selectedAccount.status !== 'ACTIVE', onclick: () => act('claimNext') }, 'Get next target'));
  }
  const mins = minutesUntil(t.claim_expires_at, view.now);
  const holdText = mins === null ? '' : mins > 0 ? `Held for you for ${mins} more min` : 'Hold may have expired \u2014 you can still record the result';
  const notes = h('textarea', { rows: 2, placeholder: 'What went wrong? (optional)', maxlength: 500 });
  return h('div', { class: 'card stack' },
    h('div', { class: 'small muted' }, `Current target for @${(view.accounts.find((a) => a.account_id === t.account_id) || {}).username || '?'}`),
    h('div', { class: 'target-name' }, `@${t.username}`),
    h('div', { class: 'small muted' }, holdText),
    h('div', { class: 'actions' },
      h('button', { class: 'wide', onclick: () => chrome.tabs.create({ url: `https://www.instagram.com/${encodeURIComponent(t.username)}/` }) }, 'Open profile in a new tab'),
      h('button', { class: 'good wide', disabled: busy, onclick: () => act('completeTarget', { status: 'FOLLOWED' }) }, 'I followed them'),
      h('button', { disabled: busy, onclick: () => act('completeTarget', { status: 'SKIPPED' }) }, 'Skip'),
      h('button', { disabled: busy, onclick: () => { problemOpen = !problemOpen; render(); } }, 'Problem\u2026'),
      h('button', { class: 'wide link small', disabled: busy, onclick: () => act('releaseTarget') }, 'Give this target back to the queue')),
    problemOpen ? h('div', { class: 'stack' }, notes,
      h('button', { class: 'danger', disabled: busy, onclick: () => { problemOpen = false; act('completeTarget', { status: 'ERROR', notes: notes.value }); } }, 'Mark as problem')) : null);
}

function manualForm() {
  const type = h('select', { 'aria-label': 'What did you do?' },
    h('option', { value: 'FOLLOW' }, 'Followed someone'),
    h('option', { value: 'SKIP' }, 'Skipped someone'),
    h('option', { value: 'OTHER' }, 'Something else'));
  const user = h('input', { placeholder: 'Their username (optional)', maxlength: 60 });
  const notes = h('input', { placeholder: 'Note (optional)', maxlength: 500 });
  const details = h('details', { open: manualOpen, ontoggle: (e) => { manualOpen = e.target.open; } },
    h('summary', {}, 'Log activity manually'),
    h('div', { class: 'stack', style: 'margin-top:8px' },
      h('div', { class: 'small muted' }, `For something you did outside the target list. Logged for @${view.selectedAccount ? view.selectedAccount.username : '?'} and marked \u201clogged manually\u201d.`),
      type, user, notes,
      h('button', {
        disabled: busy || !view.selectedAccount,
        onclick: async () => {
          const r = await act('recordManual', { activityType: type.value, targetUsername: user.value, notes: notes.value });
          if (r && r.ok) { user.value = ''; notes.value = ''; }
        },
      }, 'Log it')));
  return details;
}

function activityRow(e, synced, { showAccount = true } = {}) {
  const state = synced ? 'synced' : e.sync;
  const stateLabel = { synced: 'Saved', pending: 'Waiting to save', failed: 'Couldn\u2019t save' }[state];
  return h('li', {},
    h('div', { class: 'grow' },
      h('div', {}, `${TYPE_LABELS[e.activity_type] || e.activity_type}${e.target_username ? ` @${e.target_username}` : ''}`),
      h('div', { class: 'small muted' },
        `${STATUS_LABELS[e.activity_status] || e.activity_status} · ${timeAgo(e.created_at, view.now)}${showAccount && e.account_username ? ` · as @${e.account_username}` : ''}`),
      e.note ? h('div', { class: 'small muted' }, e.note) : null,
      e.notes ? h('div', { class: 'small muted' }, e.notes) : null,
      e.error && state !== 'synced' ? h('div', { class: 'small', style: 'color:var(--bad)' }, e.error) : null),
    e.activity_status === 'RECORDED' ? h('span', { class: 'pill manual' }, 'Manual') : null,
    h('span', { class: `pill ${state}` }, stateLabel));
}

function recentCard() {
  const acc = view.selectedAccount;
  if (!acc) return null;
  return h('div', {}, h('h2', { style: 'text-transform:none;letter-spacing:0;font-size:13px' }, `Recently followed on @${acc.username}`),
    view.recentFollows.length
      ? h('ul', { class: 'list' }, view.recentFollows.slice(0, 5).map((e) => activityRow(e, false, { showAccount: false })))
      : h('div', { class: 'small muted' }, 'No follows from this account yet.'));
}

function failedCard() {
  if (!view.failed.length) return null;
  return h('div', { class: 'card stack' },
    h('h2', {}, 'Couldn\u2019t save to the sheet'),
    h('ul', { class: 'list' }, view.failed.map((f) => h('li', {},
      h('div', { class: 'grow' }, h('div', {}, f.label || f.id), h('div', { class: 'small muted' }, f.error ? f.error.message : '')),
      h('button', { class: 'small', disabled: busy, onclick: () => act('retryFailed', { id: f.id }) }, 'Retry'),
      h('button', { class: 'small', disabled: busy, onclick: () => act('dismissFailed', { id: f.id }) }, 'Dismiss')))));
}

function renderToday() {
  const el = clear($('tab-today'));
  if (!view.accounts.length) {
    el.append(h('div', { class: 'card stack' },
      h('div', {}, 'Add the Instagram accounts you work from to get started.'),
      h('button', { class: 'primary', onclick: () => switchTab('accounts') }, 'Add an account')));
    return;
  }
  el.append(...[accountPicker(), progressCard(), sessionCard(), targetCard(), failedCard(), manualForm(), recentCard()].filter(Boolean));
}

// --------------------------------------------------------------- accounts

function renderAccounts() {
  const el = clear($('tab-accounts'));
  const input = h('input', { placeholder: 'Instagram username, e.g. mugen.houston', maxlength: 80, 'aria-label': 'Instagram username' });
  const add = async () => {
    const r = await act('addAccount', { username: input.value });
    if (r && r.ok) input.value = '';
  };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') add(); });
  el.append(
    h('div', { class: 'small muted' }, 'Log in to Instagram yourself as usual. The extension never asks for or stores Instagram passwords.'),
    h('div', { class: 'row' }, h('div', { class: 'grow' }, input), h('button', { class: 'primary', disabled: busy, onclick: add }, 'Add')));
  if (!view.accounts.length) {
    el.append(h('div', { class: 'muted' }, 'No accounts yet.'));
    return;
  }
  el.append(h('ul', { class: 'list' }, view.accounts.map((a) => {
    const selected = view.selectedAccount && view.selectedAccount.account_id === a.account_id;
    return h('li', {},
      h('div', { class: 'grow' },
        h('div', {}, h('strong', {}, `@${a.username}`), selected ? h('span', { class: 'small muted' }, ' \u2014 selected') : null),
        h('div', { class: 'small muted' }, `${a.today.follows} / ${view.dailyGoal} follows today${a.today.pending ? ` (${a.today.pending} waiting to save)` : ''}`)),
      h('span', { class: `pill ${a.status}` }, a.status),
      selected ? null : h('button', { class: 'small', disabled: busy || !!view.currentTarget, onclick: () => act('selectAccount', { accountId: a.account_id }) }, 'Use'),
      h('button', { class: 'small', disabled: busy, onclick: () => act('setAccountStatus', { accountId: a.account_id, status: a.status === 'ACTIVE' ? 'PAUSED' : 'ACTIVE' }) }, a.status === 'ACTIVE' ? 'Pause' : 'Resume'),
      h('button', {
        class: 'small danger',
        disabled: busy,
        onclick: () => { if (confirm(`Remove @${a.username} from your list? Its history stays in the sheet.`)) act('setAccountStatus', { accountId: a.account_id, status: 'REMOVED' }); },
      }, 'Remove'));
  })));
}

// ---------------------------------------------------------------- history

let historyData = null;
let historyLoading = false;

async function loadHistory() {
  historyLoading = true;
  render();
  const res = await send('getHistory', { accountId: historyAccount || undefined });
  historyLoading = false;
  if (res.view) view = res.view;
  if (!res.ok) showError(res.error && res.error.message);
  historyData = res.ok ? res.data.history : null;
  render();
}

function renderHistory() {
  const el = clear($('tab-history'));
  const sel = h('select', { 'aria-label': 'Account', onchange: (e) => { historyAccount = e.target.value; loadHistory(); } },
    h('option', { value: '' }, 'All my accounts'),
    view.accounts.map((a) => h('option', { value: a.account_id, selected: a.account_id === historyAccount }, `@${a.username}`)));
  el.append(h('div', { class: 'row' }, h('div', { class: 'grow' }, sel), h('button', { class: 'small', disabled: historyLoading, onclick: loadHistory }, 'Refresh')));
  if (historyLoading) { el.append(h('div', { class: 'muted' }, 'Loading\u2026')); return; }
  if (!historyData) { el.append(h('div', { class: 'muted' }, 'Open this tab to load your history from the sheet.')); return; }
  const names = Object.fromEntries(view.accounts.map((a) => [a.account_id, a.username]));
  if (historyData.local.length) {
    el.append(h('h2', {}, 'Waiting to save'), h('ul', { class: 'list' }, historyData.local.map((e) => activityRow(e, false))));
  }
  if (historyData.error) el.append(h('div', { class: 'banner error' }, h('div', { class: 'grow', text: `Could not load history from the sheet: ${historyData.error}` })));
  el.append(h('h2', {}, 'Saved in the sheet'));
  if (!historyData.server.length) el.append(h('div', { class: 'muted' }, 'Nothing yet.'));
  else el.append(h('ul', { class: 'list' }, historyData.server.map((e) => activityRow({ ...e, account_username: names[e.account_id] }, true))));
}

// ------------------------------------------------------------------- sync

function renderSync() {
  const s = view.sync;
  const el = clear($('sync'));
  let status;
  if (s.held) status = h('div', { style: 'color:var(--bad)' }, `Updates stopped: ${s.held.message}`);
  else if (s.lastError && s.pending) status = h('div', { style: 'color:var(--warn)' }, `Couldn\u2019t update \u2014 will retry automatically. (${s.lastError.message})`);
  else if (justUpdated) status = h('div', { style: 'color:var(--ok)' }, 'Everything is up to date');
  else status = h('div', { class: 'muted' }, `Last updated ${timeAgo(s.lastSyncAt, view.now)}`);
  el.append(h('div', { class: 'row' },
    h('div', { class: 'grow' }, status,
      h('div', { class: 'muted' }, s.pending ? `${s.pending} record(s) waiting to save` : 'Everything is up to date', s.failed ? ` · ${s.failed} couldn\u2019t save` : '')),
    h('button', { class: 'small', disabled: busy, onclick: updateNow }, updating ? 'Updating\u2026' : 'Update now')));
}

let updating = false;
let justUpdated = false;
let justUpdatedTimer = null;
async function updateNow() {
  if (busy) return;
  updating = true;
  justUpdated = false;
  errorText = null;
  errorTrace = null;
  const res = await act('syncNow');
  updating = false;
  if (res && res.ok) {
    justUpdated = true;
    clearTimeout(justUpdatedTimer);
    justUpdatedTimer = setTimeout(() => { justUpdated = false; render(); }, 4000);
  }
  render();
}

// ----------------------------------------------------------------- render

function switchTab(tab) {
  activeTab = tab;
  if (tab === 'history' && !historyData && !historyLoading) loadHistory();
  render();
}

function render() {
  if (!view) return;
  clearSlowBannerIfDone();
  renderNotice();
  $('operator').textContent = view.operator ? `Operator: ${view.operator.operator_name}` : 'Not connected';
  $('setup').classList.toggle('hidden', view.configured);
  $('app').classList.toggle('hidden', !view.configured);
  if (!view.configured) return;
  document.querySelectorAll('.tabs button').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === activeTab)));
  ['today', 'accounts', 'history'].forEach((t) => $(`tab-${t}`).classList.toggle('hidden', t !== activeTab));
  if (activeTab === 'today') renderToday();
  if (activeTab === 'accounts') renderAccounts();
  if (activeTab === 'history') renderHistory();
  renderSync();
}

document.querySelectorAll('.tabs button').forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tab)));
$('open-settings').addEventListener('click', () => chrome.runtime.openOptionsPage());
$('setup-go').addEventListener('click', () => chrome.runtime.openOptionsPage());

// Re-render when the service worker changes state (sync finished, heartbeat, etc.).
let refreshTimer = null;
chrome.storage.onChanged.addListener((_, area) => {
  if (area !== 'local' || busy || isEditing()) return;
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(async () => {
    const res = await send('getView');
    if (res.view) { view = res.view; render(); }
  }, 150);
});
setInterval(() => { if (view && !busy && !isEditing()) { view.now = Date.now(); render(); } }, 30000);

(async () => {
  const res = await send('getView');
  view = res.view || null;
  if (!res.ok) showError(res.error && res.error.message);
  render();
  // Opening the popup is a good moment to catch up quietly. This returns at
  // once; the view refreshes when the background update lands.
  if (view && view.configured && !view.sync.held) send('backgroundSync');
})();
