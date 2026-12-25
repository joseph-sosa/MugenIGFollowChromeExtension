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
    assert.match(rule.formula, /B3>=B8/);
    assert.equal(rule.allowInvalid, false);
    h.g.setupSheets_();
    assert.deepEqual(h.triggers.list, [{ handler: 'scheduledRefreshDailyFollows', minutes: 10 }], 'never a second timer');
  });

  test('a new follow changes nothing until the timer runs', () => {
    const h = setup();
    const s = h.sheet('Daily Follows');
    log(h, [follow('2026-12-23T18:00:00.000Z')]);
    const writes = s.writes;
    assert.equal(s.data[4][1], 'Nothing logged yet.');
    assert.equal(s.writes, writes);
    h.g.scheduledRefreshDailyFollows();
    assert.equal(s.data[4][1], 1);
    assert.equal(s.data[7][1], serial('2026-12-23'));
    assert.deepEqual(s.data[12].slice(0, 3), ['@mugenvip1', 'Alex', 1]);
  });

  test('changing the day refreshes at once and clears leftover rows; other edits do nothing', () => {
    const h = setup();
    const s = h.sheet('Daily Follows');
    log(h, [follow('2026-12-22T18:00:00.000Z'), follow('2026-12-23T18:00:00.000Z'), follow('2026-12-23T18:01:00.000Z', 'mugenvip2', 'Bri')]);
    h.g.scheduledRefreshDailyFollows();
    assert.equal(s.data[13][0], '@mugenvip2');
    s.data[15] = ['my own note'];
    s.data[2][1] = serial('2026-12-22');
    const writes = s.writes;
    h.g.onEdit({ source: h.spreadsheet, range: s.getRange('A1') });
    h.g.onEdit({ source: h.spreadsheet, range: h.sheet('Targets').getRange('B3') });
    assert.equal(s.writes, writes);
    h.g.onEdit({ source: h.spreadsheet, range: s.getRange('B3') });
    assert.equal(s.data[4][1], 1);
    assert.deepEqual(s.data[12].slice(0, 3), ['@mugenvip1', 'Alex', 1]);
    assert.equal(s.data[13][0], '', 'leftover row cleared');
    assert.equal(s.data[15][0], 'my own note');
  });

  for (const [label, count, start] of [
    ['formula', '=FOLLOWS_ON(N(B3), ActivityLog!A:K)', '=TRACKING_START(ActivityLog!A:K)'],
    ['plain-number', 7, 46000],
  ]) {
    test(`the ${label} version moves to the new layout, keeping the day and notes, even if the timer is refused`, () => {
      const h = setup();
      h.g.addOperator_('Alex');
      const s = h.sheet('Daily Follows');
      log(h, [follow('2026-12-20T18:00:00.000Z')]);
      s.data = [
        ['Follows per day'], [], ['Day', serial('2026-12-20')], ['People followed', count], ['Last updated', 'x'],
        ['Tracking started', start], [], ['old note'], ['By account'], ['Account', 'Operator', 'Follows'], ['@old', 'Old', 7], [], ['my own note'],
      ];
      h.props.set('DAILY_TABLE_ROWS', '2');
      h.triggers.list.length = 0;
      h.triggers.denied = true;
      assert.equal(h.g.refreshDailyFollows_(h.spreadsheet), false, 'never writes into the old layout');
      h.props.set('SCHEMA_VERSION', '6');
      h.props.delete('SCHEMA_UPGRADE_TRIED_AT');
      assert.equal(h.g.ensureSchema_(), true);
      assert.equal(hasFormula(s), false);
      assert.deepEqual(s.data.slice(2, 8).map((r) => r[0]), ['Day', 'Operator', 'People followed', 'Time following', 'Last updated', 'Tracking started']);
      assert.equal(s.data[2][1], serial('2026-12-20'));
      assert.equal(s.data[3][1], 'All operators');
      assert.equal(s.data[4][1], 1);
      assert.equal(s.data[5][1], 'under 1 min');
      assert.deepEqual(s.data[12].slice(0, 3), ['@mugenvip1', 'Alex', 1]);
      assert.equal(s.data[14][0], 'my own note');
      h.g.setupSheets_();
      assert.equal(s.data[14][0], 'my own note', 'running it again moves nothing');
      h.triggers.denied = false;
      assert.equal(h.g.ensureDailyTrigger_(), true);
      assert.equal(h.triggers.list.length, 1);
    });
  }

  const at = (hms, day = '2026-12-23') => `${day}T${hms}.000Z`;
  const time = (h, name, day = '2026-12-23') => h.g.dailyFollows_(serial(day), logValues(h), name).ms / 60000;

  test('time: gaps up to 5 minutes count, longer breaks do not, and a new follow restarts the clock', () => {
    const h = setup();
    log(h, [
      follow(at('15:00:00')), follow(at('15:04:00')), follow(at('15:09:00')), // 9 min (a gap of exactly 5 counts)
      follow(at('15:14:01')), // 5:01 later: new stretch
      follow(at('15:16:01')), // 2 min
      follow(at('18:00:00')), // on its own: 0
    ]);
    assert.equal(time(h, 'Alex'), 11);
  });

  test('time: skips keep the clock running but never start it; two accounts at once are not double counted', () => {
    const h = setup();
    const skip = (t) => ['mugenvip1', 'Alex', 'SKIP', 'COMPLETED', t];
    log(h, [
      skip(at('14:00:00')), skip(at('14:03:00')), // no follow yet: 0
      follow(at('15:04:00'), 'mugenvip2'), follow(at('15:00:00')), skip(at('15:08:00')), follow(at('15:12:00')), // out of order in the log
    ]);
    assert.equal(time(h, 'Alex'), 12);
  });

  test('time: a stretch across Central midnight is shared between the two days', () => {
    const h = setup();
    log(h, [follow(at('05:55:00')), follow(at('05:58:00')), follow(at('06:01:00')), follow(at('06:05:00'))]);
    assert.equal(time(h, 'Alex', '2026-12-22'), 6);
    assert.equal(time(h, 'Alex', '2026-12-23'), 4);
  });

  test('the operator dropdown narrows everything to one person; All operators adds the time up', () => {
    const h = setup();
    ['Bri', 'Alex', 'Cy'].forEach((n) => h.g.addOperator_(n));
    log(h, [
      follow(at('15:00:00')), follow(at('15:04:00')),
      follow(at('15:00:00'), 'mugenvip2', 'Bri'), follow(at('15:05:00'), 'mugenvip2', 'Bri'), follow(at('15:10:00'), 'mugenvip2', 'Bri'),
    ]);
    const s = h.sheet('Daily Follows');
    h.g.scheduledRefreshDailyFollows();
    assert.deepEqual(s.validations['4,2'].list, ['All operators', 'Alex', 'Bri', 'Cy']);
    assert.equal(s.validations['4,2'].allowInvalid, false);
    assert.equal(s.data[4][1], 5);
    assert.equal(s.data[5][1], '14 min');
    assert.deepEqual(s.data.slice(11, 19).map((r) => r.slice(4, 9)), [
      ['Operator', 'Started', 'Ended', 'Time following', 'Follows'],
      ['Bri', '9:00 AM', '9:10 AM', '10 min', 3],
      ['Alex', '9:00 AM', '9:04 AM', '4 min', 2],
      ['', '', '', '', ''],
      ['Each time they were following', '', '', '', ''],
      ['Operator', 'Started', 'Ended', 'Time following', 'Follows'],
      ['Alex', '9:00 AM', '9:04 AM', '4 min', 2],
      ['Bri', '9:00 AM', '9:10 AM', '10 min', 3],
    ]);
    const pick = (name) => { s.data[3][1] = name; h.g.onEdit({ source: h.spreadsheet, range: s.getRange('B4') }); };
    pick('Alex');
    assert.equal(s.data[4][1], 2);
    assert.equal(s.data[5][1], '4 min');
    assert.deepEqual(s.data[12].slice(4, 9), ['Alex', '9:00 AM', '9:04 AM', '4 min', 2]);
    assert.equal(s.data[18][4], '', 'leftover rows cleared');
    pick('Cy');
    assert.equal(s.data[4][1], 0);
    assert.equal(s.data[5][1], 'None');
    pick('Nobody');
    assert.equal(s.data[4][1], 'Pick an operator from the list.');
    pick('');
    assert.equal(s.data[3][1], 'All operators');
    assert.equal(s.data[4][1], 5);
  });

  test('start and end times: one row per stretch, and the day runs from first start to last end', () => {
    const h = setup();
    log(h, [
      follow(at('15:00:00')), follow(at('15:04:00')), // 9:00-9:04
      follow(at('17:30:00')), ['mugenvip1', 'Alex', 'SKIP', 'COMPLETED', at('17:33:00')], // 11:30-11:33, a skip ends it
      follow(at('19:00:00')), // on its own
    ]);
    const r = JSON.parse(JSON.stringify(h.g.dailyFollows_(serial('2026-12-23'), logValues(h))));
    const show = (x) => [h.g.clockTime_(x.start), h.g.clockTime_(x.end), x.follows];
    assert.deepEqual(r.stretches.map(show), [['9:00 AM', '9:04 AM', 2], ['11:30 AM', '11:33 AM', 1], ['1:00 PM', '1:00 PM', 1]]);
    assert.deepEqual(r.perOperator.map(show), [['9:00 AM', '1:00 PM', 4]]);
    assert.equal(r.ms / 60000, 7, 'breaks are not counted');
  });

  test('a stretch across midnight ends on one day exactly where it starts on the next', () => {
    const h = setup();
    log(h, [follow(at('05:55:00')), follow(at('05:58:00')), follow(at('06:01:00')), follow(at('06:05:00'))]);
    const [a] = h.g.dailyFollows_(serial('2026-12-22'), logValues(h)).stretches;
    const [b] = h.g.dailyFollows_(serial('2026-12-23'), logValues(h)).stretches;
    assert.deepEqual([h.g.clockTime_(a.start), h.g.clockTime_(a.end), a.follows], ['11:55 PM', '12:01 AM', 2]);
    assert.deepEqual([h.g.clockTime_(b.start), h.g.clockTime_(b.end), b.follows], ['12:01 AM', '12:05 AM', 2]);
  });

  test('durations read naturally', () => {
    const h = setup();
    assert.deepEqual([20e3, 60e3, 59 * 60e3, 60 * 60e3, 125 * 60e3].map((ms) => h.g.formatDuration_(ms)), ['under 1 min', '1 min', '59 min', '1h 0m', '2h 5m']);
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
