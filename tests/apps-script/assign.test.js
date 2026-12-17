import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from './harness.js';

const plain = (v) => JSON.parse(JSON.stringify(v));
const csv = (names) => 'login\n' + names.join('\n') + '\n';
const names = (n, prefix = 'person') => Array.from({ length: n }, (_, i) => `${prefix}_${String(i + 1).padStart(4, '0')}`);

/** Two operators: Alex with two accounts, Bri with one. */
function setup() {
  const h = createHarness();
  h.g.setupSheets_();
  const alexOp = h.g.addOperator_('Alex');
  const briOp = h.g.addOperator_('Bri');
  const alex = h.client(alexOp);
  const bri = h.client(briOp);
  const a1 = alex('registerAccount', { username: 'alex_one' }).data.account;
  const a2 = alex('registerAccount', { username: 'alex_two' }).data.account;
  const b1 = bri('registerAccount', { username: 'bri_one' }).data.account;
  return { h, alexOp, briOp, alex, bri, a1, a2, b1 };
}

function perAccount(h) {
  const out = {};
  h.rows('Targets').filter((t) => t.status === 'PENDING').forEach((t) => { out[t.assigned_account || '(none)'] = (out[t.assigned_account || '(none)'] || 0) + 1; });
  return out;
}

describe('splitting imported targets across accounts', () => {
  test('divides Z targets evenly over every active account of every operator', () => {
    const { h } = setup();
    const res = plain(h.g.importCsv(csv(names(10)), { tab: 'Targets' })).data;
    assert.equal(res.written, 10);
    assert.deepEqual(perAccount(h), { alex_one: 4, alex_two: 3, bri_one: 3 });
    assert.deepEqual(res.split.map((s) => [s.username, s.operator_name, s.add]), [['alex_one', 'Alex', 4], ['alex_two', 'Alex', 3], ['bri_one', 'Bri', 3]]);
    const row = h.rows('Targets')[0];
    assert.equal(row.assigned_operator, 'Alex');
    assert.match(row.assigned_account_id, /^acc_/);
  });

  test('1,000 targets over 4 accounts: 250 each, written in one batch', () => {
    const { h, bri } = setup();
    bri('registerAccount', { username: 'bri_two' });
    const sheet = h.sheet('Targets');
    const before = sheet.writes;
    plain(h.g.importCsv(csv(names(1000)), { tab: 'Targets' }));
    assert.equal(sheet.writes - before, 1);
    assert.deepEqual(perAccount(h), { alex_one: 250, alex_two: 250, bri_one: 250, bri_two: 250 });
  });

  test('a second import tops up the accounts with the fewest waiting', () => {
    const { h, alex, a1 } = setup();
    h.g.importCsv(csv(names(6)), { tab: 'Targets' }); // 2 / 2 / 2
    for (let i = 0; i < 2; i++) { // alex_one works through two
      const t = alex('claimNext', { account_id: a1.account_id }).data.target;
      alex('updateStatus', { target_id: t.target_id, status: 'FOLLOWED', account_id: a1.account_id, activity_id: `done-${i}-xxxxx` });
    }
    // Waiting now: alex_one 0, alex_two 2, bri_one 2. Four new ones even it out to 3 / 3 / 2.
    const res = plain(h.g.importCsv(csv(names(4, 'more')), { tab: 'Targets' })).data;
    assert.deepEqual(res.split.map((s) => s.add), [3, 1, 0]);
    assert.deepEqual(perAccount(h), { alex_one: 3, alex_two: 3, bri_one: 2 });
  });

  test('preview shows the split and writes nothing', () => {
    const { h } = setup();
    const p = plain(h.g.previewCsvImport(csv(names(9)), { tab: 'Targets' })).data;
    assert.deepEqual(p.split.map((s) => s.add), [3, 3, 3]);
    assert.equal(p.unassigned, 0);
    assert.equal(h.rows('Targets').length, 0);
  });

  test('can import without splitting', () => {
    const { h } = setup();
    const res = plain(h.g.importCsv(csv(names(3)), { tab: 'Targets', split: false })).data;
    assert.equal(res.unassigned, 3);
    assert.deepEqual(perAccount(h), { '(none)': 3 });
  });

  test('with no active accounts, targets stay unassigned and are split later', () => {
    const h = createHarness();
    h.g.setupSheets_();
    const op = h.g.addOperator_('Alex');
    const res = plain(h.g.importCsv(csv(names(4)), { tab: 'Targets' })).data;
    assert.equal(res.unassigned, 4);
    h.client(op)('registerAccount', { username: 'first_acct' });
    assert.deepEqual(perAccount(h), { first_acct: 4 });
  });
});

describe('claiming respects the split', () => {
  test('an account only gets its own targets, then unassigned ones — never another account\u2019s', () => {
    const { h, alex, bri, a1, b1 } = setup();
    h.g.importCsv(csv(names(3)), { tab: 'Targets' }); // one each
    h.addTargets(['loose_one']); // pasted by hand: unassigned
    const mine = h.rows('Targets').find((t) => t.assigned_account === 'bri_one').username;
    const first = bri('claimNext', { account_id: b1.account_id }).data.target;
    assert.equal(first.username, mine);
    bri('updateStatus', { target_id: first.target_id, status: 'FOLLOWED', account_id: b1.account_id, activity_id: 'b-done-0001' });
    assert.equal(bri('claimNext', { account_id: b1.account_id }).data.target.username, 'loose_one');
    bri('releaseClaim', { target_id: h.rows('Targets')[3].target_id });
    // alex_one claims; it must not get bri's (now finished) or alex_two's target.
    const a = alex('claimNext', { account_id: a1.account_id }).data.target;
    assert.equal(h.rows('Targets').find((t) => t.target_id === a.target_id).assigned_account, 'alex_one');
  });

  test('when its list is finished an account gets nothing from other accounts\u2019 lists', () => {
    const { h, alex, a1 } = setup();
    h.g.importCsv(csv(names(3)), { tab: 'Targets' });
    const t = alex('claimNext', { account_id: a1.account_id }).data.target;
    alex('updateStatus', { target_id: t.target_id, status: 'SKIPPED', account_id: a1.account_id, activity_id: 'skip-a-0001' });
    assert.equal(alex('claimNext', { account_id: a1.account_id }).data.target, null);
  });

  test('getState reports how many targets are left in each account\u2019s list', () => {
    const { h, alex, a1, a2 } = setup();
    h.g.importCsv(csv(names(7)), { tab: 'Targets' }); // 3 / 2 / 2
    const s = alex('getState').data;
    assert.equal(s.targetsLeft[a1.account_id], 3);
    assert.equal(s.targetsLeft[a2.account_id], 2);
  });
});

describe('rebalancing when accounts change', () => {
  test('pausing an account hands its pending targets to the others; claimed ones stay put', () => {
    const { h, alex, a2 } = setup();
    h.g.importCsv(csv(names(9)), { tab: 'Targets' }); // 3 / 3 / 3
    const held = alex('claimNext', { account_id: a2.account_id }).data.target;
    alex('releaseClaim', { target_id: held.target_id });
    const claimed = alex('claimNext', { account_id: a2.account_id }).data.target;
    alex('updateAccount', { account_id: a2.account_id, status: 'PAUSED' });
    const counts = perAccount(h);
    assert.equal(counts.alex_two, undefined);
    assert.equal(counts.alex_one + counts.bri_one, 8);
    assert.ok(Math.abs(counts.alex_one - counts.bri_one) <= 1);
    const stillClaimed = h.rows('Targets').find((t) => t.target_id === claimed.target_id);
    assert.equal(stillClaimed.status, 'CLAIMED');
    assert.equal(stillClaimed.assigned_account, 'alex_two');
  });

  test('a new account takes an even share with the fewest possible moves', () => {
    const { h, bri } = setup();
    h.g.importCsv(csv(names(9)), { tab: 'Targets' }); // 3 / 3 / 3
    const before = Object.fromEntries(h.rows('Targets').map((t) => [t.username, t.assigned_account]));
    bri('registerAccount', { username: 'bri_two' });
    const after = h.rows('Targets');
    const counts = perAccount(h);
    assert.equal(counts.bri_two, 2);
    assert.equal(after.filter((t) => before[t.username] !== t.assigned_account).length, 2, 'only two targets move');
  });

  test('disabling an operator moves their accounts\u2019 pending targets to active operators', () => {
    const { h, briOp } = setup();
    h.g.importCsv(csv(names(6)), { tab: 'Targets' });
    h.g.setOperatorStatus_(briOp.operator_id, 'DISABLED');
    assert.deepEqual(perAccount(h), { alex_one: 3, alex_two: 3 });
  });

  test('importing accounts from CSV also rebalances', () => {
    const { h, briOp } = setup();
    h.g.importCsv(csv(names(8)), { tab: 'Targets' });
    h.g.importCsv(csv(['bri_new']), { tab: 'InstagramAccounts', operatorId: briOp.operator_id });
    assert.deepEqual(Object.values(perAccount(h)).sort(), [2, 2, 2, 2]);
  });
});

describe('readable names', () => {
  test('rows show operator and account names; ids are kept for the links', () => {
    const { h, alex, a1, alexOp } = setup();
    h.g.importCsv(csv(names(3)), { tab: 'Targets' });
    const t = alex('claimNext', { account_id: a1.account_id }).data.target;
    let row = h.rows('Targets').find((r) => r.target_id === t.target_id);
    assert.equal(row.claimed_by, 'Alex');
    assert.equal(row.claimed_by_id, alexOp.operator_id);
    alex('updateStatus', { target_id: t.target_id, status: 'FOLLOWED', account_id: a1.account_id, activity_id: 'name-00001' });
    const log = h.rows('ActivityLog')[0];
    assert.deepEqual([log.operator, log.account, log.target], ['Alex', 'alex_one', t.username]);
    assert.equal(h.rows('InstagramAccounts')[0].operator, 'Alex');
  });

  test('renaming an operator updates every tab', () => {
    const { h, alex, a1 } = setup();
    h.g.importCsv(csv(names(3)), { tab: 'Targets' });
    const t = alex('claimNext', { account_id: a1.account_id }).data.target;
    alex('updateStatus', { target_id: t.target_id, status: 'FOLLOWED', account_id: a1.account_id, activity_id: 'rename-0001' });
    alex('registerOperator', { operator_name: 'Alexandra' });
    assert.ok(h.rows('InstagramAccounts').filter((r) => r.operator_id === h.rows('Operators')[0].operator_id).every((r) => r.operator === 'Alexandra'));
    assert.equal(h.rows('ActivityLog')[0].operator, 'Alexandra');
    assert.ok(h.rows('Targets').filter((r) => r.assigned_account.startsWith('alex')).every((r) => r.assigned_operator === 'Alexandra'));
    assert.equal(h.rows('Targets').find((r) => r.target_id === t.target_id).claimed_by, 'Alexandra');
  });

  test('operator names must be unique', () => {
    const { h, alex } = setup();
    assert.throws(() => h.g.addOperator_('bri'), /already called/);
    assert.equal(alex('registerOperator', { operator_name: 'BRI' }).error.code, 'CONFLICT');
  });

  test('changing an account username updates the names shown elsewhere', () => {
    const { h, alex, a1 } = setup();
    h.g.importCsv(csv(names(3)), { tab: 'Targets' });
    alex('updateAccount', { account_id: a1.account_id, username: 'alex_renamed' });
    assert.ok(h.rows('Targets').some((r) => r.assigned_account === 'alex_renamed'));
    assert.ok(!h.rows('Targets').some((r) => r.assigned_account === 'alex_one'));
  });
});

describe('finished targets show the account that did them', () => {
  test('following an unassigned target records the account', () => {
    const { h, alex, a1 } = setup();
    h.addTargets(['loose_one']);
    h.g.importCsv(csv([]), { tab: 'Targets' });
    const t = alex('claimNext', { account_id: a1.account_id }).data.target;
    alex('updateStatus', { target_id: t.target_id, status: 'FOLLOWED', account_id: a1.account_id, activity_id: 'own-000001' });
    const row = h.rows('Targets').find((r) => r.target_id === t.target_id);
    assert.deepEqual([row.assigned_account, row.assigned_operator], ['alex_one', 'Alex']);
  });

  test('upgrade backfills older finished targets from the ActivityLog', () => {
    const { h, alex, a1 } = setup();
    h.addTargets(['old_follow']);
    const t = alex('claimNext', { account_id: a1.account_id }).data.target;
    alex('updateStatus', { target_id: t.target_id, status: 'FOLLOWED', account_id: a1.account_id, activity_id: 'old-000001' });
    // Simulate a row finished by the previous version: no account recorded.
    const s = h.sheet('Targets');
    const i = s.data.findIndex((r) => r[0] === t.target_id);
    ['assigned_account', 'assigned_operator', 'assigned_account_id'].forEach((c) => { s.data[i][s.data[0].indexOf(c)] = ''; });
    h.g.setupSheets_();
    const row = h.rows('Targets').find((r) => r.target_id === t.target_id);
    assert.deepEqual([row.assigned_account, row.assigned_operator], ['alex_one', 'Alex']);
  });
});

describe('upgrade retry cooldown', () => {
  test('a failing upgrade is not retried on every request', () => {
    const h = createHarness();
    h.g.setupSheets_();
    h.props.set('SCHEMA_VERSION', '1');
    const op = h.g.addOperator_('Alex');
    h.spreadsheet.sheets.delete('ActivityLog'); // makes the upgrade fail
    const c = h.client(op);
    c('ping');
    const tried = h.props.get('SCHEMA_UPGRADE_TRIED_AT');
    assert.ok(tried);
    h.advanceMinutes(2);
    assert.equal(c('ping').ok, true, 'within the cooldown the request goes through without retrying');
    assert.equal(h.props.get('SCHEMA_UPGRADE_TRIED_AT'), tried);
  });
});
