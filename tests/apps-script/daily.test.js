import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from './harness.js';

// Times are UTC; the script's time zone is America/Chicago (UTC-6 in December).
function setup(start = '2026-12-23T20:00:00.000Z') {
  const h = createHarness({ start });
  h.g.setupSheets_();
  return h;
}

/** Appends ActivityLog rows: [account, operator, type, status, created_at]. */
function log(h, rows) {
  const s = h.sheet('ActivityLog');
  const header = s.data[0];
  rows.forEach(([account, operator, type, status, at], i) => {
    const row = new Array(header.length).fill('');
    const set = (k, v) => { row[header.indexOf(k)] = v; };
    set('activity_id', `00000000-0000-4000-8000-${String(s.data.length + i).padStart(12, '0')}`);
    set('account', account); set('operator', operator); set('activity_type', type);
    set('activity_status', status); set('created_at', at);
    s.data.push(row);
  });
}

/** What the tab's formulas receive: ActivityLog columns A..K as values. */
function logValues(h) {
  return h.sheet('ActivityLog').data.map((r) => Array.from({ length: 11 }, (_, i) => (r[i] === undefined ? '' : r[i])));
}
const serial = (ymd) => { const [y, m, d] = ymd.split('-').map(Number); return (Date.UTC(y, m - 1, d) - Date.UTC(1899, 11, 30)) / 86400000; };

const on = (h, day, v) => { const r = h.g.dailyFollows_(day, v); return r.message || r.total; };

describe('Daily Follows tab', () => {
  const follow = (at, account = 'mugenvip1', operator = 'Alex') => [account, operator, 'FOLLOW', 'COMPLETED', at];
  const hasFormula = (s) => s.data.some((r) => (r || []).some((v) => typeof v === 'string' && v.startsWith('=')));

  test('set up adds the tab with plain numbers, a limited day picker and one 10-minute timer', () => {
    const h = setup();
    const s = h.sheet('Daily Follows');
    assert.equal(s.data[2][1], serial('2026-12-23'), 'starts on today (Central)');
    assert.equal(hasFormula(s), false, 'no formulas, so nothing reloads on every follow');
    const rule = s.validations['3,2'];
    assert.match(rule.formula, /B3<=TODAY\(\)/);
    assert.match(rule.formula, /B3>=B6/);
    assert.equal(rule.allowInvalid, false);
    h.g.setupSheets_();
    assert.deepEqual(h.triggers.list, [{ handler: 'scheduledRefreshDailyFollows', minutes: 10 }], 'never a second timer');
  });

  test('a new follow changes nothing until the timer runs', () => {
    const h = setup();
    const s = h.sheet('Daily Follows');
    log(h, [follow('2026-12-23T18:00:00.000Z')]);
    const writes = s.writes;
    assert.equal(s.data[3][1], 'Nothing logged yet.');
    assert.equal(s.writes, writes);
    h.g.scheduledRefreshDailyFollows();
    assert.equal(s.data[3][1], 1);
    assert.equal(s.data[5][1], serial('2026-12-23'));
    assert.deepEqual(s.data[10].slice(0, 3), ['@mugenvip1', 'Alex', 1]);
  });

  test('changing the day refreshes at once and clears leftover rows; other edits do nothing', () => {
    const h = setup();
    const s = h.sheet('Daily Follows');
    log(h, [follow('2026-12-22T18:00:00.000Z'), follow('2026-12-23T18:00:00.000Z'), follow('2026-12-23T18:01:00.000Z', 'mugenvip2', 'Bri')]);
    h.g.scheduledRefreshDailyFollows();
    assert.equal(s.data[11][0], '@mugenvip2');
    s.data[13] = ['my own note'];
    s.data[2][1] = serial('2026-12-22');
    const writes = s.writes;
    h.g.onEdit({ source: h.spreadsheet, range: s.getRange('A1') });
    h.g.onEdit({ source: h.spreadsheet, range: h.sheet('Targets').getRange('B3') });
    assert.equal(s.writes, writes);
    h.g.onEdit({ source: h.spreadsheet, range: s.getRange('B3') });
    assert.equal(s.data[3][1], 1);
    assert.deepEqual(s.data[10].slice(0, 3), ['@mugenvip1', 'Alex', 1]);
    assert.equal(s.data[11][0], '', 'leftover row cleared');
    assert.equal(s.data[13][0], 'my own note');
  });

  test('the formula version upgrades to numbers, keeps the day, and survives a refused timer', () => {
    const h = setup();
    const s = h.sheet('Daily Follows');
    log(h, [follow('2026-12-20T18:00:00.000Z')]);
    s.data[2][1] = serial('2026-12-20');
    s.data[3][1] = '=FOLLOWS_ON(N(B3), ActivityLog!A:K)';
    s.data[5][1] = '=TRACKING_START(ActivityLog!A:K)';
    s.data[9] = ['=FOLLOWS_BY_ACCOUNT(N(B3), ActivityLog!A:K)'];
    h.triggers.list.length = 0;
    h.triggers.denied = true;
    h.props.set('SCHEMA_VERSION', '5');
    h.props.delete('SCHEMA_UPGRADE_TRIED_AT');
    assert.equal(h.g.ensureSchema_(), true);
    assert.equal(hasFormula(s), false);
    assert.equal(s.data[2][1], serial('2026-12-20'));
    assert.equal(s.data[3][1], 1);
    assert.equal(h.g.ensureDailyTrigger_(), false);
    h.triggers.denied = false;
    assert.equal(h.g.ensureDailyTrigger_(), true);
    assert.equal(h.triggers.list.length, 1);
  });

  test('counts confirmed follows on the chosen Central-time day, like the extension', () => {
    const h = setup();
    log(h, [
      ['mugenvip1', 'Alex', 'FOLLOW', 'COMPLETED', '2026-12-21T23:30:00.000Z'], // Dec 21 5:30pm Central
      ['mugenvip1', 'Alex', 'FOLLOW', 'COMPLETED', '2026-12-22T05:59:00.000Z'], // Dec 21 11:59pm Central
      ['mugenvip1', 'Alex', 'FOLLOW', 'COMPLETED', '2026-12-22T06:00:00.000Z'], // Dec 22 midnight Central
      ['mugenvip2', 'Bri', 'FOLLOW', 'COMPLETED', '2026-12-22T15:00:00.000Z'],
      ['mugenvip2', 'Bri', 'FOLLOW', 'RECORDED', '2026-12-22T16:00:00.000Z'],   // logged by hand: counts
      ['mugenvip2', 'Bri', 'FOLLOW', 'ATTEMPTED', '2026-12-22T17:00:00.000Z'],  // didn't go through
      ['mugenvip2', 'Bri', 'SKIP', 'COMPLETED', '2026-12-22T18:00:00.000Z'],    // not a follow
      ['mugenvip1', 'Alex', 'FOLLOW', 'COMPLETED', new Date('2026-12-23T01:00:00.000Z')], // a real date cell: Dec 22 7pm Central
    ]);
    const v = logValues(h);
    assert.equal(on(h, serial('2026-12-21'), v), 2);
    assert.equal(on(h, serial('2026-12-22'), v), 4);
    assert.equal(on(h, serial('2026-12-23'), v), 0);
    assert.deepEqual(JSON.parse(JSON.stringify(h.g.dailyFollows_(serial('2026-12-22'), v).perAccount)), [
      { account: '@mugenvip1', operator: 'Alex', follows: 2 },
      { account: '@mugenvip2', operator: 'Bri', follows: 2 },
    ]);
  });

  test('a future day or a day before tracking started gives a message, not a number', () => {
    const h = setup();
    log(h, [['mugenvip1', 'Alex', 'FOLLOW', 'COMPLETED', '2026-12-16T15:00:00.000Z']]);
    const v = logValues(h);
    assert.equal(h.g.trackingStartDay_(h.g.readLog_(v)), '2026-12-16');
    assert.equal(on(h, serial('2026-12-24'), v), 'That day hasn\u2019t happened yet.');
    assert.equal(on(h, serial('2026-12-15'), v), 'Tracking started on Dec 16, 2026. Pick that day or later.');
    assert.equal(on(h, serial('2026-12-16'), v), 1);
    assert.equal(on(h, '', v), 'Pick a day.');
  });

  test('an empty log says so', () => {
    const h = setup();
    const v = logValues(h);
    assert.equal(on(h, serial('2026-12-23'), v), 'Nothing logged yet.');
  });

  test('follows logged through the extension are counted', () => {
    const h = setup();
    const alex = h.g.addOperator_('Alex');
    const c = h.client(alex);
    const acc = c('registerAccount', { username: 'mugenvip1' }).data.account;
    h.addTargets(['p_one', 'p_two']);
    h.g.checkTargets_();
    for (let i = 0; i < 2; i++) {
      const t = c('claimNext', { account_id: acc.account_id }).data.target;
      c('updateStatus', { target_id: t.target_id, account_id: acc.account_id, status: 'FOLLOWED', activity_id: `a1b2c3d4-0000-4000-8000-00000000000${i}` });
    }
    assert.equal(on(h, serial('2026-12-23'), logValues(h)), 2);
  });

  test('1 year of follows (20,000 rows) still counts quickly', () => {
    const h = setup();
    const rows = [];
    for (let i = 0; i < 20000; i++) rows.push(['mugenvip1', 'Alex', 'FOLLOW', 'COMPLETED', new Date(Date.parse('2025-12-23T15:00:00Z') + i * 1577000).toISOString()]);
    log(h, rows);
    const v = logValues(h);
    const t0 = Date.now();
    const n = on(h, serial('2026-06-01'), v);
    assert.ok(typeof n === 'number' && n > 0);
    assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0} ms`);
  });
});
