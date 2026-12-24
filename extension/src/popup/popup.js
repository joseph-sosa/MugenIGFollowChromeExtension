import { h, clear, send, STATUS_LABELS, TYPE_LABELS } from '../ui/dom.js';
import { timeAgo, minutesUntil } from '../lib/dates.js';

const $ = (id) => document.getElementById(id);
let view = null;
let activeTab = 'today';
let busy = false; // an instant action (follow, skip, start...) is being handled: a few ms
let waitingOn = null; // the slower request in progress, if any (see SLOW_ACTIONS)
let problemOpen = false;
let historyAccount = '';
let manualOpen = false;

/** True while the operator is typing, so background updates don't wipe their input. */
function isEditing() {
  const el = document.activeElement;
  return !!el && ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName) && el.type !== 'checkbox';
}

// --------------------------------------------------------------- plumbing

/**
 * These wait for Google (seconds). They lock only each other, never the
 * follow buttons, so an operator can keep working while one runs.
 */
const SLOW_ACTIONS = ['syncNow', 'addAccount', 'setAccountStatus'];

async function act(type, data) {
  const slow = SLOW_ACTIONS.includes(type);
  if (slow ? waitingOn : busy) return null;
  if (slow) waitingOn = type; else busy = true;
  render();
  const res = await send(type, data);
  if (slow) waitingOn = null; else busy = false;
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

/** Don't start or switch to an account while it may be getting paused or removed. */
function accountsLocked() {
  return busy || waitingOn === 'setAccountStatus';
}

/** A slow update's "taking longer" banner is replaced by its final result. */
function clearSlowBannerIfDone() {
  if (slowUpdatePending && view && view.notice && /^Update (finished|failed)/.test(view.notice.text)) {
    errorText = null;
    errorTrace = null;
    slowUpdatePending = false;
  }
}

/** "What happened" block for slow/failed updates, with a copy button. */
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

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

// ----------------------------------------------------------------- header

/** The account switcher lives in the header, so it's always one click away. */
function renderHeader() {
  const slot = clear($('account-slot'));
  $('operator').textContent = view.operator ? view.operator.operator_name : '';
  if (!view.configured || !view.accounts.length) {
    slot.append(h('strong', {}, 'Mugen IG Follow'));
    return;
  }
  const locked = !!view.currentTarget;
  const sel = h('select', {
    class: 'account-select',
    'aria-label': 'Instagram account you are using',
    title: locked ? 'Finish or give back the current profile to switch accounts' : 'Switch Instagram account',
    disabled: accountsLocked() || locked,
    onchange: (e) => act('selectAccount', { accountId: e.target.value }),
  });
  view.accounts.forEach((a) => sel.append(h('option', { value: a.account_id, selected: a.account_id === (view.selectedAccount && view.selectedAccount.account_id) },
    `@${a.username}${a.status !== 'ACTIVE' ? ' (paused)' : ''}`)));
  slot.append(sel);
}

// ------------------------------------------------------------------ today

function goalReached() {
  const acc = view.selectedAccount;
  return !!acc && acc.today.follows >= view.dailyGoal;
}

function progressRow() {
  const acc = view.selectedAccount;
  const goal = view.dailyGoal;
  const t = acc ? acc.today : { follows: 0, syncedFollows: 0, pendingFollows: 0, targetsLeft: null };
  const r = 22;
  const c = 2 * Math.PI * r;
  const done = Math.min(1, t.follows / goal);
  const svgNs = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNs, 'svg');
  svg.setAttribute('width', '52');
  svg.setAttribute('height', '52');
  svg.setAttribute('aria-hidden', 'true');
  const circle = (color, dash) => {
    const el = document.createElementNS(svgNs, 'circle');
    el.setAttribute('cx', '26'); el.setAttribute('cy', '26'); el.setAttribute('r', String(r));
    el.setAttribute('fill', 'none'); el.setAttribute('stroke', color); el.setAttribute('stroke-width', '6');
    el.setAttribute('stroke-linecap', 'round');
    if (dash !== undefined) el.setAttribute('stroke-dasharray', `${dash} ${c}`);
    return el;
  };
  svg.append(circle('#ebe8f5'));
  if (done > 0) svg.append(circle(done >= 1 ? '#1f8a4c' : '#6d4aff', Math.max(0.01, done * c)));

  const subParts = [];
  if (t.targetsLeft !== null && t.targetsLeft !== undefined) subParts.push(`${plural(t.targetsLeft, 'profile', 'profiles')} waiting for @${acc.username}`);
  if (t.pendingFollows) subParts.push(`${t.pendingFollows} waiting to save`);
  if (view.accounts.length > 1) subParts.push(`${plural(view.totals.follows, 'follow', 'follows')} today on your ${view.accounts.length} accounts`);
  return h('div', { class: 'progress-row', role: 'group', 'aria-label': `${t.follows} of ${goal} follows today` },
    h('div', { class: 'ring' }, svg, h('div', { class: 'count' }, h('div', {}, String(t.follows), h('small', {}, `of ${goal}`)))),
    h('div', { class: 'progress-text' },
      h('div', { class: 'headline' }, done >= 1 ? 'Daily goal reached' : 'follows today'),
      h('div', { class: 'sub' }, subParts.join(' \u00b7 ') || ' ')));
}

/**
 * Loads the profile in the tab you're on instead of opening a new one.
 * tabs.update only sets the address; it needs no extra permission and the
 * extension still can't read what's on the page.
 */
async function openProfile(username) {
  const url = `https://www.instagram.com/${encodeURIComponent(username)}/`;
  try {
    await chrome.tabs.update({ url }); // the active tab in this window
  } catch {
    await chrome.tabs.create({ url }); // no usable tab (rare): fall back to a new one
  }
}

/** Start = start the session and load the first profile, in one click. */
function startFlow() {
  return act('startSession', { next: !goalReached() });
}

/** After a result, the next profile loads by itself (until the goal is reached). */
function finish(status, notes) {
  problemOpen = false;
  const acc = view.selectedAccount;
  const followsAfter = (acc ? acc.today.follows : 0) + (status === 'FOLLOWED' ? 1 : 0);
  return act('completeTarget', { status, notes, next: followsAfter < view.dailyGoal });
}

function mainCard() {
  const s = view.session;
  const acc = view.selectedAccount;
  const t = view.currentTarget;

  if (acc && acc.status !== 'ACTIVE') {
    return h('div', { class: 'hero-card' },
      h('h2', { class: 'title' }, `@${acc.username} is paused`),
      h('p', { class: 'muted' }, 'Resume it on the Accounts tab, or switch account at the top.'));
  }

  if (s.state !== 'ACTIVE') {
    return h('div', { class: 'hero-card' },
      h('h2', { class: 'title' }, s.state === 'PAUSED' ? 'Paused' : 'Ready when you are'),
      h('p', { class: 'muted' }, 'You\u2019ll get one profile at a time. Follow it on Instagram, then tell us how it went.'),
      h('button', { class: 'primary block', disabled: accountsLocked(), onclick: startFlow }, s.state === 'PAUSED' ? 'Resume' : 'Start'));
  }

  const eyebrow = (left) => h('div', { class: 'eyebrow' }, h('span', {}, left),
    h('button', { class: 'text', disabled: busy, onclick: () => act('pauseSession') }, 'Pause'));

  if (!t) {
    const reached = goalReached();
    const empty = view.queueEmpty;
    return h('div', { class: 'hero-card' },
      eyebrow('Session on'),
      h('h2', { class: 'title' }, reached ? 'Nice work \u2014 goal reached!' : empty ? 'Your list is empty' : 'Ready for the next one'),
      h('p', { class: 'muted' }, reached
        ? `That\u2019s ${view.dailyGoal} follows on @${acc.username} today. You can keep going or pause.`
        : empty ? 'No profiles are waiting for this account right now. Check again later.' : 'Load the next profile when you\u2019re ready.'),
      h('button', { class: reached || empty ? 'block' : 'primary block', disabled: accountsLocked(), onclick: () => act('claimNext') }, 'Get next target'));
  }

  const mins = minutesUntil(t.claim_expires_at, view.now);
  const hold = mins === null ? 'Held for you' : mins > 0 ? `Held for you \u00b7 ${mins} min` : 'Hold expired \u2014 you can still answer';
  const notes = h('textarea', { rows: 2, placeholder: 'What went wrong? (optional)', maxlength: 500 });
  return h('div', { class: 'hero-card' },
    eyebrow(hold),
    h('div', { class: 'handle' }, `@${t.username}`),
    h('ol', { class: 'steps' },
      h('li', {}, h('span', { class: 'n' }, '1'),
        h('button', { class: 'block', onclick: () => openProfile(t.username) }, 'Open profile')),
      h('li', {}, h('span', { class: 'n' }, '2'), h('span', {}, 'Follow them on Instagram')),
      h('li', {}, h('span', { class: 'n' }, '3'),
        h('button', { class: 'good block', disabled: busy, onclick: () => finish('FOLLOWED') }, 'I followed them'))),
    h('div', { class: 'split' },
      h('button', { disabled: busy, onclick: () => finish('SKIPPED') }, 'Skip'),
      h('button', { disabled: busy, onclick: () => { problemOpen = !problemOpen; render(); } }, 'Problem\u2026')),
    problemOpen ? h('div', { class: 'problem' }, notes,
      h('button', { class: 'danger', disabled: busy, onclick: () => finish('ERROR', notes.value) }, 'Mark as problem')) : null,
    h('div', { class: 'center' }, h('button', { class: 'text', disabled: busy, onclick: () => act('releaseTarget') }, 'Give this profile back')));
}

function failedRows() {
  if (!view.failed.length) return null;
  return view.failed.map((f) => h('div', { class: 'warn-row' },
    h('div', { class: 'grow' }, h('strong', {}, `Couldn\u2019t save ${f.label || 'a record'}`), h('div', {}, f.error ? f.error.message : '')),
    h('button', { class: 'small', disabled: busy, onclick: () => act('retryFailed', { id: f.id }) }, 'Retry'),
    h('button', { class: 'text', disabled: busy, onclick: () => act('dismissFailed', { id: f.id }) }, 'Dismiss')));
}

function feedRow(e, synced, { showAccount = false } = {}) {
  const state = synced ? 'synced' : e.sync;
  const stateLabel = { synced: 'Saved', pending: 'Waiting to save', failed: 'Couldn\u2019t save' }[state];
  const what = `${TYPE_LABELS[e.activity_type] || e.activity_type}${e.target_username ? ` @${e.target_username}` : ''}`;
  const meta = [STATUS_LABELS[e.activity_status] !== 'Confirmed' ? STATUS_LABELS[e.activity_status] : null, showAccount && e.account_username ? `as @${e.account_username}` : null, e.note || e.notes || null, e.error && state !== 'synced' ? e.error : null].filter(Boolean).join(' \u00b7 ');
  return h('li', { title: stateLabel },
    h('span', { class: `dot ${state === 'synced' ? '' : state}`, 'aria-label': stateLabel }),
    h('div', { class: 'what' }, h('div', {}, what), meta ? h('div', { class: 'meta' }, meta) : null),
    e.activity_status === 'RECORDED' ? h('span', { class: 'tag' }, 'Manual') : null,
    h('span', { class: 'when' }, timeAgo(e.created_at, view.now)));
}

function recentList() {
  const acc = view.selectedAccount;
  if (!acc) return null;
  return h('div', {},
    h('div', { class: 'section-title' }, h('span', {}, `Recently followed on @${acc.username}`)),
    view.recentFollows.length
      ? h('ul', { class: 'feed' }, view.recentFollows.slice(0, 3).map((e) => feedRow(e, false)))
      : h('div', { class: 'empty' }, 'Nothing yet today.'));
}

function manualForm() {
  const type = h('select', { 'aria-label': 'What did you do?' },
    h('option', { value: 'FOLLOW' }, 'Followed someone'),
    h('option', { value: 'SKIP' }, 'Skipped someone'),
    h('option', { value: 'OTHER' }, 'Something else'));
  const user = h('input', { placeholder: 'Their username (optional)', maxlength: 60 });
  const notes = h('input', { placeholder: 'Note (optional)', maxlength: 500 });
  return h('details', { class: 'more', open: manualOpen, ontoggle: (e) => { manualOpen = e.target.open; } },
    h('summary', {}, 'Log something you did outside the list'),
    h('div', { class: 'stack' },
      type, user, notes,
      h('button', {
        disabled: busy || !view.selectedAccount,
        onclick: async () => {
          const r = await act('recordManual', { activityType: type.value, targetUsername: user.value, notes: notes.value });
          if (r && r.ok) { user.value = ''; notes.value = ''; }
        },
      }, 'Log it')));
}

function renderToday() {
  const el = clear($('tab-today'));
  if (!view.accounts.length) {
    el.append(h('div', { class: 'hero-card' },
      h('h2', { class: 'title' }, 'Add your first account'),
      h('p', { class: 'muted' }, 'Add the Instagram accounts you work from. You log in to Instagram yourself \u2014 no passwords here.'),
      h('button', { class: 'primary block', onclick: () => switchTab('accounts') }, 'Add an account')));
    return;
  }
  el.append(...[progressRow(), mainCard(), ...(failedRows() || []), recentList(), manualForm()].filter(Boolean));
}

// --------------------------------------------------------------- accounts

function renderAccounts() {
  const el = clear($('tab-accounts'));
  const input = h('input', { placeholder: 'Add an Instagram username', maxlength: 80, 'aria-label': 'Instagram username' });
  const add = async () => {
    const r = await act('addAccount', { username: input.value });
    if (r && r.ok) input.value = '';
  };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') add(); });
  el.append(h('div', { class: 'add-row' }, h('div', { class: 'grow' }, input), h('button', { class: 'primary', disabled: !!waitingOn, onclick: add }, waitingOn === 'addAccount' ? 'Adding\u2026' : 'Add')));
  if (!view.accounts.length) {
    el.append(h('div', { class: 'empty' }, 'No accounts yet. You log in to Instagram yourself \u2014 the extension never asks for passwords.'));
    return;
  }
  el.append(h('div', { class: 'section-title' }, h('span', {}, 'Tap an account to work from it')));
  el.append(h('ul', { class: 'account-list' }, view.accounts.map((a) => {
    const selected = view.selectedAccount && view.selectedAccount.account_id === a.account_id;
    const canSelect = !selected && !accountsLocked() && !view.currentTarget;
    const pct = Math.min(100, (a.today.follows / view.dailyGoal) * 100);
    const left = a.today.targetsLeft;
    const stop = (fn) => (e) => { e.stopPropagation(); fn(); };
    return h('li', {
      class: `account${selected ? ' selected' : ''}`,
      role: selected ? undefined : 'button',
      tabindex: selected ? undefined : '0',
      'aria-current': selected ? 'true' : undefined,
      title: selected ? 'You are using this account' : view.currentTarget ? 'Finish or give back the current profile first' : 'Use this account',
      onclick: () => { if (canSelect) act('selectAccount', { accountId: a.account_id }); },
      onkeydown: (e) => { if ((e.key === 'Enter' || e.key === ' ') && canSelect) { e.preventDefault(); act('selectAccount', { accountId: a.account_id }); } },
    },
      h('div', { class: 'row1' },
        h('span', { class: 'name' }, `@${a.username}`),
        a.status !== 'ACTIVE' ? h('span', { class: 'paused' }, 'Paused') : null,
        selected ? h('span', { class: 'check' }, '\u2713 In use') : null),
      h('div', { class: 'bar' }, h('div', { style: `width:${pct}%` })),
      h('div', { class: 'row2' },
        h('span', {}, `${a.today.follows} of ${view.dailyGoal} follows today${left !== null && left !== undefined ? ` \u00b7 ${plural(left, 'profile', 'profiles')} waiting` : ''}`),
        h('span', { class: 'acts' },
          h('button', { class: 'text', disabled: !!waitingOn, onclick: stop(() => act('setAccountStatus', { accountId: a.account_id, status: a.status === 'ACTIVE' ? 'PAUSED' : 'ACTIVE' })) }, a.status === 'ACTIVE' ? 'Pause' : 'Resume'),
          h('button', {
            class: 'text',
            disabled: !!waitingOn,
            onclick: stop(() => { if (confirm(`Remove @${a.username} from your list? Its history stays in the sheet.`)) act('setAccountStatus', { accountId: a.account_id, status: 'REMOVED' }); }),
          }, 'Remove'))));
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

function dayLabel(iso) {
  const d = new Date(iso);
  const today = new Date(view.now);
  const yest = new Date(view.now - 86400000);
  if (d.toDateString() === today.toDateString()) return 'Today';
  if (d.toDateString() === yest.toDateString()) return 'Yesterday';
  return d.toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' });
}

function renderHistory() {
  const el = clear($('tab-history'));
  const sel = h('select', { 'aria-label': 'Account', onchange: (e) => { historyAccount = e.target.value; loadHistory(); } },
    h('option', { value: '' }, 'All my accounts'),
    view.accounts.map((a) => h('option', { value: a.account_id, selected: a.account_id === historyAccount }, `@${a.username}`)));
  el.append(h('div', { class: 'filter-row' }, h('div', { class: 'grow' }, sel), h('button', { class: 'small', disabled: historyLoading, onclick: loadHistory }, 'Refresh')));
  if (historyLoading) { el.append(h('div', { class: 'empty' }, 'Loading\u2026')); return; }
  if (!historyData) { el.append(h('div', { class: 'empty' }, 'Loading your history\u2026')); return; }
  const names = Object.fromEntries(view.accounts.map((a) => [a.account_id, a.username]));
  if (historyData.error) el.append(h('div', { class: 'banner error' }, h('div', { class: 'grow', text: `Couldn\u2019t load history from the sheet: ${historyData.error}` })));
  const rows = [
    ...historyData.local.map((e) => ({ e, synced: false })),
    ...historyData.server.map((e) => ({ e: { ...e, account_username: names[e.account_id] }, synced: true })),
  ].sort((a, b) => Date.parse(b.e.created_at) - Date.parse(a.e.created_at));
  if (!rows.length) { el.append(h('div', { class: 'empty' }, 'Nothing here yet.')); return; }
  let current = null;
  let list = null;
  rows.forEach(({ e, synced }) => {
    const label = dayLabel(e.created_at);
    if (label !== current) {
      current = label;
      list = h('ul', { class: 'feed' });
      el.append(h('div', { class: 'day' }, label), list);
    }
    list.append(feedRow(e, synced, { showAccount: !historyAccount }));
  });
}

// ------------------------------------------------------------------- sync

function renderSync() {
  const s = view.sync;
  const el = clear($('sync'));
  el.classList.toggle('hidden', !view.configured);
  let state;
  if (s.held) state = h('div', { class: 'state bad' }, h('span', { class: 'dot failed' }), `Updates stopped: ${s.held.message}`);
  else if (s.lastError && s.pending) state = h('div', { class: 'state warn' }, h('span', { class: 'dot pending' }), `${plural(s.pending, 'record', 'records')} waiting \u2014 retrying automatically`);
  else if (s.pending) state = h('div', { class: 'state' }, h('span', { class: 'dot pending' }), `${plural(s.pending, 'record', 'records')} waiting to save`);
  else state = h('div', { class: 'state' }, h('span', { class: 'dot' }), justUpdated ? 'Everything is up to date' : `Up to date \u00b7 ${timeAgo(s.lastSyncAt, view.now)}`);
  el.append(h('div', { class: 'grow' }, state, s.failed ? h('div', { class: 'state bad' }, `${s.failed} couldn\u2019t save`) : null),
    h('button', { class: 'small', disabled: !!waitingOn, onclick: updateNow }, updating ? 'Updating\u2026' : 'Update now'));
}

let updating = false;
let justUpdated = false;
let justUpdatedTimer = null;
async function updateNow() {
  if (waitingOn) return;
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
  renderHeader();
  $('setup').classList.toggle('hidden', view.configured);
  $('app').classList.toggle('hidden', !view.configured);
  $('tabs').classList.toggle('hidden', !view.configured);
  renderSync();
  if (!view.configured) return;
  document.querySelectorAll('.tabs button').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === activeTab)));
  ['today', 'accounts', 'history'].forEach((t) => $(`tab-${t}`).classList.toggle('hidden', t !== activeTab));
  if (activeTab === 'today') renderToday();
  if (activeTab === 'accounts') renderAccounts();
  if (activeTab === 'history') renderHistory();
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
