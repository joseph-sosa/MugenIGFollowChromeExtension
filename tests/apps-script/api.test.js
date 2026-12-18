import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from './harness.js';

function setup() {
  const h = createHarness();
  h.g.setupSheets_();
  const a = h.g.addOperator_('Alex');
  const b = h.g.addOperator_('Bri');
  const alex = h.client(a);
  const bri = h.client(b);
  const accA = alex('registerAccount', { username: '@Mugen.Alex' }).data.account;
  const accB = bri('registerAccount', { username: 'mugen_bri' }).data.account;
  return { h, a, b, alex, bri, accA, accB };
}

describe('setup', () => {
  test('creates all four tabs with name columns shown and id columns hidden; idempotent', () => {
    const h = createHarness();
    h.g.setupSheets_();
    assert.deepEqual(h.sheet('Targets').data[0], ['target_id', 'username', 'status', 'assigned_account', 'assigned_operator', 'claimed_by', 'claimed_at', 'claim_expires_at', 'updated_at', 'assigned_account_id', 'claimed_by_id']);
    assert.deepEqual(h.sheet('ActivityLog').data[0].slice(0, 4), ['activity_id', 'operator', 'account', 'target']);
    assert.deepEqual(h.sheet('InstagramAccounts').data[0].slice(0, 3), ['account_id', 'operator', 'username']);
    assert.deepEqual(h.sheet('Targets').hiddenHeaders(), ['assigned_account_id', 'claimed_by_id']);
    assert.deepEqual(h.sheet('ActivityLog').hiddenHeaders(), ['operator_id', 'account_id', 'target_id']);
    assert.deepEqual(h.sheet('InstagramAccounts').hiddenHeaders(), ['operator_id']);
    const again = h.g.setupSheets_();
    assert.match(again[0], /already in place/);
  });

  test('adds missing columns, keeps the owner\u2019s extra columns (moved to the end) and their data', () => {
    const h = createHarness();
    const s = h.spreadsheet.insertSheet('Targets');
    s.data.push(['my notes', 'username']);
    s.data.push(['keep me', 'someone']);
    h.g.setupSheets_();
    const header = s.data[0];
    assert.equal(header[header.length - 1], 'my notes');
    assert.equal(s.data[1][header.indexOf('my notes')], 'keep me');
    assert.equal(s.data[1][header.indexOf('username')], 'someone');
  });

  test('migrates sheets from the previous version (ids in claimed_by, no name columns)', () => {
    const h = createHarness();
    const ops = h.spreadsheet.insertSheet('Operators');
    ops.data.push(['operator_id', 'operator_name', 'status', 'created_at', 'updated_at']);
    ops.data.push(['op_0123456789abcdef', 'Sarah', 'ACTIVE', '', '']);
    const acc = h.spreadsheet.insertSheet('InstagramAccounts');
    acc.data.push(['account_id', 'operator_id', 'username', 'status', 'created_at', 'updated_at']);
    acc.data.push(['acc_1111111111111111', 'op_0123456789abcdef', 'nknknk', 'ACTIVE', '', '']);
    const tg = h.spreadsheet.insertSheet('Targets');
    tg.data.push(['target_id', 'username', 'status', 'claimed_by', 'claimed_at', 'claim_expires_at', 'updated_at']);
    tg.data.push(['tgt_2222222222222222', 'dj_nova', 'FOLLOWED', 'op_0123456789abcdef', '', '', '']);
    tg.data.push(['tgt_3333333333333333', 'bass_queen', 'PENDING', '', '', '', '']);
    const log = h.spreadsheet.insertSheet('ActivityLog');
    log.data.push(['activity_id', 'operator_id', 'account_id', 'target_id', 'activity_type', 'activity_status', 'created_at', 'notes']);
    log.data.push(['a-0000001', 'op_0123456789abcdef', 'acc_1111111111111111', 'tgt_2222222222222222', 'FOLLOW', 'COMPLETED', '', '']);
    h.g.setupSheets_();
    assert.equal(h.rows('InstagramAccounts')[0].operator, 'Sarah');
    const t = h.rows('Targets');
    assert.equal(t[0].claimed_by, 'Sarah');
    assert.equal(t[0].claimed_by_id, 'op_0123456789abcdef');
    assert.equal(t[1].assigned_account, 'nknknk', 'pending target assigned during setup');
    assert.equal(t[1].assigned_operator, 'Sarah');
    const a = h.rows('ActivityLog')[0];
    assert.deepEqual([a.operator, a.account, a.target], ['Sarah', 'nknknk', 'dj_nova']);
    assert.equal(a.operator_id, 'op_0123456789abcdef');
  });
});

describe('authorization', () => {
  test('rejects missing, wrong and revoked keys', () => {
    const { h, a } = setup();
    assert.equal(h.post({ action: 'ping' }).error.code, 'UNAUTHORIZED');
    assert.equal(h.post({ action: 'ping', operatorId: a.operator_id, token: 'x'.repeat(64) }).error.code, 'UNAUTHORIZED');
    assert.equal(h.post({ action: 'ping', operatorId: a.operator_id, token: a.token }).ok, true);
    h.g.revokeOperatorToken_(a.operator_id);
    assert.equal(h.post({ action: 'ping', operatorId: a.operator_id, token: a.token }).error.code, 'UNAUTHORIZED');
  });

  test('stores only a hash of the access key', () => {
    const { h, a } = setup();
    const stored = h.props.get('OPKEY_' + a.operator_id);
    assert.match(stored, /^[a-f0-9]{64}$/);
    assert.notEqual(stored, a.token);
    const sheetText = JSON.stringify([...h.spreadsheet.sheets.values()].map((s) => s.data));
    assert.ok(!sheetText.includes(a.token), 'key must never be written to the spreadsheet');
  });

  test('disabled operator is forbidden and their claims are released', () => {
    const { h, a, alex, accA } = setup();
    h.addTargets(['t1']);
    alex('claimNext', { account_id: accA.account_id });
    h.g.setOperatorStatus_(a.operator_id, 'DISABLED');
    assert.equal(h.rows('Targets')[0].status, 'PENDING');
    assert.equal(alex('ping').error.code, 'UNAUTHORIZED'); // key revoked on disable
  });

  test('a disabled operator with a still-valid key gets FORBIDDEN', () => {
    const { h, a, alex } = setup();
    const s = h.sheet('Operators');
    const statusCol = s.data[0].indexOf('status');
    const row = s.data.findIndex((r) => r[0] === a.operator_id);
    s.data[row][statusCol] = 'DISABLED';
    assert.equal(alex('ping').error.code, 'FORBIDDEN');
  });

  test('unknown action and bad JSON are rejected cleanly', () => {
    const { h, a } = setup();
    assert.equal(h.post({ action: 'deleteEverything', operatorId: a.operator_id, token: a.token }).error.code, 'BAD_REQUEST');
    assert.equal(h.post('{not json').error.code, 'BAD_REQUEST');
    assert.equal(h.post('[]').error.code, 'BAD_REQUEST');
  });

  test('registerOperator sets the display name', () => {
    const { alex } = setup();
    assert.equal(alex('registerOperator', { operator_name: 'Alex R.' }).data.operator.operator_name, 'Alex R.');
    assert.equal(alex('registerOperator', {}).data.operator.operator_name, 'Alex R.');
  });
});

describe('accounts', () => {
  test('register is idempotent and normalizes usernames', () => {
    const { alex, accA } = setup();
    assert.equal(accA.username, 'mugen.alex');
    const again = alex('registerAccount', { username: 'https://www.instagram.com/mugen.alex/' }).data;
    assert.equal(again.created, false);
    assert.equal(again.account.account_id, accA.account_id);
  });

  test('cannot register an account another operator owns', () => {
    const { bri } = setup();
    assert.equal(bri('registerAccount', { username: 'mugen.alex' }).error.code, 'CONFLICT');
  });

  test('rejects invalid usernames', () => {
    const { alex } = setup();
    for (const u of ['', 'has space', 'a'.repeat(31), '.dot', 'dot.', 'two..dots', '=cmd()']) {
      assert.equal(alex('registerAccount', { username: u }).error.code, 'BAD_REQUEST', u);
    }
  });

  test('operators cannot touch each other\'s accounts', () => {
    const { bri, accA } = setup();
    assert.equal(bri('updateAccount', { account_id: accA.account_id, status: 'PAUSED' }).error.code, 'NOT_FOUND');
  });

  test('remove then re-register reactivates the same account', () => {
    const { alex, accA } = setup();
    assert.equal(alex('updateAccount', { account_id: accA.account_id, status: 'REMOVED' }).data.account.status, 'REMOVED');
    const re = alex('registerAccount', { username: 'mugen.alex' }).data;
    assert.equal(re.account.account_id, accA.account_id);
    assert.equal(re.account.status, 'ACTIVE');
  });

  test('getState lists only the caller\'s live accounts', () => {
    const { alex, bri, accA } = setup();
    alex('registerAccount', { username: 'second_acct' });
    const s = alex('getState').data;
    assert.equal(s.accounts.length, 2);
    assert.ok(s.accounts.some((x) => x.account_id === accA.account_id));
    assert.equal(bri('getState').data.accounts.length, 1);
  });
});

describe('claims', () => {
  let ctx;
  beforeEach(() => {
    ctx = setup();
    ctx.h.addTargets(['target_one', '@Target_Two', 'bad name!', 'target_one', 'target_three']);
  });

  test('two operators never receive the same target', () => {
    const { alex, bri, accA, accB } = ctx;
    const t1 = alex('claimNext', { account_id: accA.account_id }).data.target;
    const t2 = bri('claimNext', { account_id: accB.account_id }).data.target;
    assert.equal(t1.username, 'target_one');
    assert.equal(t2.username, 'target_two'); // normalized
    assert.notEqual(t1.target_id, t2.target_id);
  });

  test('every claim runs under the script lock and releases it', () => {
    const { h, alex, accA } = ctx;
    const before = h.lockState.acquired;
    alex('claimNext', { account_id: accA.account_id });
    assert.equal(h.lockState.acquired, before + 1);
    assert.equal(h.lockState.held, false);
  });

  test('returns BUSY when the lock cannot be acquired', () => {
    const { h, alex, accA } = ctx;
    h.lockState.failNext = true;
    assert.equal(alex('claimNext', { account_id: accA.account_id }).error.code, 'BUSY');
    assert.equal(h.rows('Targets').filter((t) => t.status === 'CLAIMED').length, 0);
  });

  test('releases the lock even when the handler throws', () => {
    const { h, alex } = ctx;
    h.spreadsheet.sheets.delete('ActivityLog');
    const res = alex('syncActivity', { records: [{ activity_id: 'abcdefgh1', account_id: 'acc_x', activity_type: 'OTHER' }] });
    assert.equal(res.error.code, 'CONFIG_ERROR');
    assert.equal(h.lockState.held, false);
  });

  test('a repeated claim returns the same target (no hoarding)', () => {
    const { alex, accA } = ctx;
    const t1 = alex('claimNext', { account_id: accA.account_id }).data;
    const t2 = alex('claimNext', { account_id: accA.account_id }).data;
    assert.equal(t2.reused, true);
    assert.equal(t1.target.target_id, t2.target.target_id);
  });

  test('skips invalid and duplicate usernames', () => {
    const { h, alex, bri, accA, accB } = ctx;
    const seen = [];
    for (let i = 0; i < 4; i++) {
      const client = i % 2 ? bri : alex;
      const acc = i % 2 ? accB : accA;
      const r = client('claimNext', { account_id: acc.account_id }).data;
      if (!r.target) break;
      seen.push(r.target.username);
      client('updateStatus', { target_id: r.target.target_id, status: 'FOLLOWED', account_id: acc.account_id, activity_id: 'act' + i + 'xxxxxx' });
    }
    assert.deepEqual(seen, ['target_one', 'target_two', 'target_three']);
    assert.equal(h.rows('Targets')[2].status, ''); // invalid row untouched
  });

  test('expired claims return to the queue for the other operator', () => {
    const { h, alex, bri, accA, accB } = ctx;
    const t1 = alex('claimNext', { account_id: accA.account_id }).data.target;
    bri('claimNext', { account_id: accB.account_id }); // takes target_two
    bri('updateStatus', { target_id: h.rows('Targets')[1].target_id, status: 'SKIPPED', account_id: accB.account_id, activity_id: 'skip-0001' });
    h.advanceMinutes(16); // default TTL is 15
    const t3 = bri('claimNext', { account_id: accB.account_id }).data.target;
    assert.equal(t3.target_id, t1.target_id, 'expired claim is recovered first');
  });

  test('releaseExpiredClaims_ sweeps lapsed claims', () => {
    const { h, alex, accA } = ctx;
    alex('claimNext', { account_id: accA.account_id });
    assert.equal(h.g.releaseExpiredClaims_(), 0);
    h.advanceMinutes(20);
    assert.equal(h.g.releaseExpiredClaims_(), 1);
    assert.equal(h.rows('Targets')[0].status, 'PENDING');
    assert.equal(h.rows('Targets')[0].claimed_by, '');
  });

  test('CLAIM_TTL_MINUTES is configurable', () => {
    const { h, alex, accA } = ctx;
    h.props.set('CLAIM_TTL_MINUTES', '5');
    const r = alex('claimNext', { account_id: accA.account_id }).data;
    assert.equal(r.claimTtlMinutes, 5);
    assert.equal(Date.parse(r.target.claim_expires_at) - h.clock.now, 5 * 60000);
  });

  test('heartbeat extends the claim; CLAIM_LOST once someone else has it', () => {
    const { h, alex, bri, accA, accB } = ctx;
    const t = alex('claimNext', { account_id: accA.account_id }).data.target;
    h.advanceMinutes(10);
    const hb = alex('heartbeat', { target_id: t.target_id }).data.target;
    assert.equal(Date.parse(hb.claim_expires_at), h.clock.now + 15 * 60000);
    h.advanceMinutes(16);
    bri('claimNext', { account_id: accB.account_id }); // bri picks the expired target
    assert.equal(alex('heartbeat', { target_id: t.target_id }).error.code, 'CLAIM_LOST');
  });

  test('heartbeat re-claims a lapsed target nobody took', () => {
    const { h, alex, accA } = ctx;
    const t = alex('claimNext', { account_id: accA.account_id }).data.target;
    h.advanceMinutes(30);
    h.g.releaseExpiredClaims_();
    assert.equal(alex('heartbeat', { target_id: t.target_id }).data.target.status, 'CLAIMED');
  });

  test('releaseClaim only releases your own claim', () => {
    const { h, alex, bri, accA } = ctx;
    const t = alex('claimNext', { account_id: accA.account_id }).data.target;
    assert.equal(bri('releaseClaim', { target_id: t.target_id }).data.released, false);
    assert.equal(alex('releaseClaim', { target_id: t.target_id }).data.released, true);
    assert.equal(h.rows('Targets')[0].status, 'PENDING');
  });

  test('claimNext requires an active account you own', () => {
    const { alex, accA, accB } = ctx;
    assert.equal(alex('claimNext', { account_id: accB.account_id }).error.code, 'NOT_FOUND');
    alex('updateAccount', { account_id: accA.account_id, status: 'PAUSED' });
    assert.equal(alex('claimNext', { account_id: accA.account_id }).error.code, 'BAD_REQUEST');
  });

  test('returns target:null when the queue is empty', () => {
    const { h, alex, accA } = ctx;
    h.sheet('Targets').data.length = 1;
    assert.equal(alex('claimNext', { account_id: accA.account_id }).data.target, null);
  });
});

describe('updateStatus and activity', () => {
  let ctx;
  beforeEach(() => {
    ctx = setup();
    ctx.h.addTargets(['target_one', 'target_two']);
  });

  test('finishes the target and logs COMPLETED activity', () => {
    const { h, alex, accA } = ctx;
    const t = alex('claimNext', { account_id: accA.account_id }).data.target;
    const r = alex('updateStatus', { target_id: t.target_id, status: 'FOLLOWED', account_id: accA.account_id, activity_id: 'a-0000001' }).data;
    assert.equal(r.targetUpdated, true);
    const row = h.rows('Targets')[0];
    assert.equal(row.status, 'FOLLOWED');
    assert.equal(row.claim_expires_at, '');
    const log = h.rows('ActivityLog');
    assert.equal(log.length, 1);
    assert.equal(log[0].activity_type, 'FOLLOW');
    assert.equal(log[0].activity_status, 'COMPLETED');
    assert.equal(log[0].account_id, accA.account_id);
  });

  test('ERROR is logged as ATTEMPTED, not COMPLETED', () => {
    const { h, alex, accA } = ctx;
    const t = alex('claimNext', { account_id: accA.account_id }).data.target;
    alex('updateStatus', { target_id: t.target_id, status: 'ERROR', account_id: accA.account_id, activity_id: 'a-0000002', notes: 'profile private' });
    assert.equal(h.rows('ActivityLog')[0].activity_status, 'ATTEMPTED');
    assert.equal(h.rows('ActivityLog')[0].activity_type, 'FLAG_ERROR');
  });

  test('retries with the same activity_id are ignored', () => {
    const { h, alex, accA } = ctx;
    const t = alex('claimNext', { account_id: accA.account_id }).data.target;
    const body = { target_id: t.target_id, status: 'FOLLOWED', account_id: accA.account_id, activity_id: 'a-0000003' };
    alex('updateStatus', body);
    const again = alex('updateStatus', body).data;
    assert.equal(again.duplicate, true);
    assert.equal(h.rows('ActivityLog').length, 1);
  });

  test('records activity but leaves the target alone when the claim was lost', () => {
    const { h, alex, bri, accA, accB } = ctx;
    const t = alex('claimNext', { account_id: accA.account_id }).data.target;
    h.advanceMinutes(16);
    // bri is offered the expired target first
    const tb = bri('claimNext', { account_id: accB.account_id }).data.target;
    assert.equal(tb.target_id, t.target_id);
    const r = alex('updateStatus', { target_id: t.target_id, status: 'FOLLOWED', account_id: accA.account_id, activity_id: 'a-0000004' }).data;
    assert.equal(r.targetUpdated, false);
    assert.equal(r.reason, 'CLAIM_LOST');
    assert.equal(h.rows('Targets')[0].claimed_by_id, ctx.b.operator_id);
    assert.equal(h.rows('Targets')[0].claimed_by, 'Bri');
    assert.match(h.rows('ActivityLog')[0].notes, /CLAIM_LOST/);
  });

  test('cannot log against another operator\'s account', () => {
    const { alex, accA, accB } = ctx;
    const t = alex('claimNext', { account_id: accA.account_id }).data.target;
    assert.equal(alex('updateStatus', { target_id: t.target_id, status: 'FOLLOWED', account_id: accB.account_id, activity_id: 'a-0000005' }).error.code, 'NOT_FOUND');
  });

  test('syncActivity accepts, dedupes and rejects per record', () => {
    const { h, alex, accA, accB } = ctx;
    const res = alex('syncActivity', {
      records: [
        { activity_id: 'm-0000001', account_id: accA.account_id, activity_type: 'FOLLOW', activity_status: 'RECORDED', target_username: '@Someone', notes: 'from phone' },
        { activity_id: 'm-0000001', account_id: accA.account_id, activity_type: 'FOLLOW' },
        { activity_id: 'm-0000002', account_id: accB.account_id, activity_type: 'FOLLOW' },
        { activity_id: 'm-0000003', account_id: accA.account_id, activity_type: 'HACK' },
        { activity_id: 'm-0000004', account_id: accA.account_id, activity_type: 'OTHER', notes: '=IMPORTXML("http://evil")' },
      ],
    }).data;
    assert.deepEqual(res.accepted, ['m-0000001', 'm-0000004']);
    assert.deepEqual(res.duplicates, ['m-0000001']);
    assert.deepEqual(res.rejected.map((r) => r.activity_id), ['m-0000002', 'm-0000003']);
    const log = h.rows('ActivityLog');
    assert.equal(log[0].target, 'someone');
    assert.equal(log[0].notes, 'from phone');
    assert.equal(log[0].operator, 'Alex');
    assert.equal(log[0].account, 'mugen.alex');
    assert.equal(log[0].activity_status, 'RECORDED');
    assert.ok(log[1].notes.startsWith("'="), 'formula injection neutralized');
    // A second sync of the same batch writes nothing new.
    const again = alex('syncActivity', { records: [{ activity_id: 'm-0000004', account_id: accA.account_id, activity_type: 'OTHER' }] }).data;
    assert.deepEqual(again.duplicates, ['m-0000004']);
    assert.equal(h.rows('ActivityLog').length, 2);
  });

  test('syncActivity keeps plausible client timestamps and replaces implausible ones', () => {
    const { h, alex, accA } = ctx;
    const oneHourAgo = new Date(h.clock.now - 3600e3).toISOString();
    alex('syncActivity', {
      records: [
        { activity_id: 'ts-000001', account_id: accA.account_id, activity_type: 'FOLLOW', created_at: oneHourAgo },
        { activity_id: 'ts-000002', account_id: accA.account_id, activity_type: 'FOLLOW', created_at: '2099-01-01T00:00:00Z' },
      ],
    });
    const log = h.rows('ActivityLog');
    assert.equal(log[0].created_at, oneHourAgo);
    assert.equal(log[1].created_at, new Date(h.clock.now).toISOString());
  });

  test('syncActivity enforces the batch limit', () => {
    const { alex, accA } = ctx;
    const records = Array.from({ length: 51 }, (_, i) => ({ activity_id: 'b-' + String(i).padStart(7, '0'), account_id: accA.account_id, activity_type: 'OTHER' }));
    assert.equal(alex('syncActivity', { records }).error.code, 'BAD_REQUEST');
  });

  test('getState counts today\'s activity per account and reports the current claim', () => {
    const { alex, accA } = ctx;
    const t = alex('claimNext', { account_id: accA.account_id }).data.target;
    alex('updateStatus', { target_id: t.target_id, status: 'FOLLOWED', account_id: accA.account_id, activity_id: 'c-0000001' });
    alex('syncActivity', { records: [{ activity_id: 'c-0000002', account_id: accA.account_id, activity_type: 'FOLLOW', activity_status: 'RECORDED' }] });
    const t2 = alex('claimNext', { account_id: accA.account_id }).data.target;
    const s = alex('getState').data;
    assert.deepEqual(s.todayCounts[accA.account_id], { follows: 2, skips: 0, attempted: 0, recorded: 1, total: 2 });
    assert.equal(s.currentClaim.target_id, t2.target_id);
  });

  test('listActivity returns newest first with target usernames', () => {
    const { h, alex, accA } = ctx;
    const t = alex('claimNext', { account_id: accA.account_id }).data.target;
    alex('updateStatus', { target_id: t.target_id, status: 'FOLLOWED', account_id: accA.account_id, activity_id: 'l-0000001' });
    h.advanceMinutes(1);
    alex('syncActivity', { records: [{ activity_id: 'l-0000002', account_id: accA.account_id, activity_type: 'OTHER' }] });
    const list = alex('listActivity', { account_id: accA.account_id }).data.activity;
    assert.deepEqual(list.map((r) => r.activity_id), ['l-0000002', 'l-0000001']);
    assert.equal(list[1].target_username, 'target_one');
  });
});

describe('checkTargets_', () => {
  test('fills ids and statuses and reports problems', () => {
    const { h } = setup();
    h.addTargets(['Good.One', 'bad name', 'good.one', 'fine_two']);
    const r = h.g.checkTargets_();
    assert.equal(r.fixed, 2);
    assert.deepEqual([...r.invalid], [3]);
    assert.equal(r.duplicates.length, 1);
    const rows = h.rows('Targets');
    assert.equal(rows[0].username, 'good.one');
    assert.equal(rows[0].status, 'PENDING');
    assert.match(rows[0].target_id, /^tgt_/);
  });
});

describe('one-trip sync endpoint', () => {
  test('applies target results and activity in one lock and returns fresh state and timing', () => {
    const { h, alex, accA } = setup();
    h.addTargets(['target_one', 'target_two']);
    const t = alex('claimNext', { account_id: accA.account_id }).data.target;
    const locksBefore = h.lockState.acquired;
    const res = h.post({
      action: 'sync', operatorId: h.rows('Operators')[0].operator_id, token: undefined,
    });
    assert.equal(res.ok, false); // no token: rejected
    const r = alex('sync', {
      statusUpdates: [
        { target_id: t.target_id, status: 'FOLLOWED', account_id: accA.account_id, activity_id: 's-0000001' },
        { target_id: 'tgt_doesnotexist00', status: 'FOLLOWED', account_id: accA.account_id, activity_id: 's-0000002' },
      ],
      records: [{ activity_id: 's-0000003', account_id: accA.account_id, activity_type: 'OTHER' }],
    });
    assert.equal(r.ok, true, JSON.stringify(r.error));
    assert.equal(h.lockState.acquired - locksBefore, 1, 'one lock for the whole batch');
    assert.deepEqual(r.data.statusResults.map((x) => x.ok), [true, false]);
    assert.equal(r.data.statusResults[1].error.code, 'NOT_FOUND');
    assert.deepEqual(r.data.activity.accepted, ['s-0000003']);
    assert.equal(r.data.state.todayCounts[accA.account_id].follows, 1);
    const env = h.post({ action: 'sync', operatorId: h.rows('Operators')[0].operator_id, token: 'x'.repeat(64) });
    assert.ok('timing' in env);
  });

  test('an empty sync is a plain refresh and takes no lock', () => {
    const { h, alex } = setup();
    const before = h.lockState.acquired;
    const r = alex('sync', {});
    assert.equal(r.ok, true);
    assert.ok(r.data.state.accounts.length);
    assert.equal(h.lockState.acquired, before);
  });

  test('responses include a timing breakdown', () => {
    const { h, a } = setup();
    const res = h.post({ action: 'sync', operatorId: a.operator_id, token: a.token, payload: {} });
    assert.equal(typeof res.timing.serverMs, 'number');
    assert.equal(typeof res.timing.lockWaitMs, 'number');
    assert.ok(res.timing.readMs.InstagramAccounts >= 0);
  });
});

describe('sync + claim in one request', () => {
  test('saves the result, then claims the next target for the account', () => {
    const { h, alex, accA } = setup();
    h.addTargets(['first_one', 'second_one']);
    const t = alex('claimNext', { account_id: accA.account_id }).data.target;
    const r = alex('sync', {
      statusUpdates: [{ target_id: t.target_id, status: 'FOLLOWED', account_id: accA.account_id, activity_id: 'sc-000001' }],
      claimNext: { account_id: accA.account_id },
    }).data;
    assert.equal(r.statusResults[0].ok, true);
    assert.equal(r.claim.target.username, 'second_one');
    assert.equal(r.state.currentClaim.username, 'second_one');
    assert.equal(h.rows('Targets')[0].status, 'FOLLOWED');
  });

  test('claim alone works and reports an empty list', () => {
    const { alex, accA } = setup();
    const r = alex('sync', { claimNext: { account_id: accA.account_id } }).data;
    assert.equal(r.claim.target, null);
  });
});

describe('reserve claims and cheap reads', () => {
  test('want=2 holds the profile plus one reserve; asking again reuses them', () => {
    const { h, alex, accA } = setup();
    h.addTargets(['p_one', 'p_two', 'p_three', 'p_four', 'p_five', 'p_six', 'p_seven']);
    const r = alex('claimNext', { account_id: accA.account_id, want: 2 }).data;
    assert.deepEqual(r.targets.map((t) => t.username), ['p_one', 'p_two']);
    const again = alex('claimNext', { account_id: accA.account_id, want: 2 }).data;
    assert.equal(again.reused, true);
    assert.deepEqual(again.targets.map((t) => t.username), ['p_one', 'p_two']);
    assert.equal(alex('claimNext', { account_id: accA.account_id, want: 9 }).data.targets.length, 5, 'capped at five');
  });

  test('sync can release, save and top up in one request', () => {
    const { h, alex, accA } = setup();
    h.addTargets(['p_one', 'p_two', 'p_three', 'p_four']);
    const [one, two] = alex('claimNext', { account_id: accA.account_id, want: 2 }).data.targets;
    const r = alex('sync', {
      release: [two.target_id],
      statusUpdates: [{ target_id: one.target_id, status: 'FOLLOWED', account_id: accA.account_id, activity_id: 'rv-000001' }],
      claimNext: { account_id: accA.account_id, want: 2 },
      lite: true,
    }).data;
    assert.deepEqual(r.released, [two.target_id]);
    assert.deepEqual(r.claim.targets.map((t) => t.username), ['p_three', 'p_four'], 'a profile released in the same request is not handed straight back');
    assert.equal(h.rows('Targets')[1].status, 'PENDING');
    assert.equal(r.state.lite, true);
    assert.equal(r.state.todayCounts, undefined, 'lite skips the ActivityLog scan');
    assert.deepEqual(r.state.heldClaims.map((t) => t.username), ['p_three', 'p_four']);
  });

  test('heartbeat keeps the reserve held too', () => {
    const { h, alex, accA } = setup();
    h.addTargets(['p_one', 'p_two']);
    const [one] = alex('claimNext', { account_id: accA.account_id, want: 2 }).data.targets;
    h.advanceMinutes(10);
    const r = alex('heartbeat', { target_id: one.target_id }).data;
    assert.equal(r.heldClaims.length, 2);
    r.heldClaims.forEach((t) => assert.equal(Date.parse(t.claim_expires_at), h.clock.now + 15 * 60000));
  });

  test('release all hands back every claim', () => {
    const { h, alex, accA } = setup();
    h.addTargets(['p_one', 'p_two']);
    alex('claimNext', { account_id: accA.account_id, want: 2 });
    assert.equal(alex('releaseClaim', { all: true }).data.releasedIds.length, 2);
    assert.equal(h.rows('Targets').filter((t) => t.status === 'CLAIMED').length, 0);
  });

  test('duplicate checks read only the activity_id column', () => {
    const { h, a, alex, accA } = setup();
    for (let i = 0; i < 30; i++) alex('syncActivity', { records: [{ activity_id: `bulk-${String(i).padStart(5, '0')}`, account_id: accA.account_id, activity_type: 'OTHER' }] });
    const env = h.post({ action: 'sync', operatorId: a.operator_id, token: a.token, payload: { lite: true, records: [{ activity_id: 'bulk-00001', account_id: accA.account_id, activity_type: 'OTHER' }] } });
    assert.equal(env.ok, true, JSON.stringify(env.error));
    assert.ok('ActivityLog.activity_id' in env.timing.readMs, JSON.stringify(env.timing));
    assert.equal(env.timing.readMs.ActivityLog, undefined, 'the full log was not read');
    assert.deepEqual(env.data.activity.duplicates, ['bulk-00001']);
  });

  test('today\u2019s counts ignore history older than the backdating window without reading it', () => {
    const { h, alex, accA } = setup();
    const s = h.sheet('ActivityLog');
    const hdr = s.data[0];
    const old = new Date(h.clock.now - 30 * 86400000).toISOString();
    const opId = h.rows('Operators')[0].operator_id;
    for (let i = 0; i < 500; i++) {
      const row = new Array(hdr.length).fill('');
      row[hdr.indexOf('activity_id')] = `old-${i}xxxxx`;
      row[hdr.indexOf('operator_id')] = opId;
      row[hdr.indexOf('account_id')] = accA.account_id;
      row[hdr.indexOf('activity_type')] = 'FOLLOW';
      row[hdr.indexOf('activity_status')] = 'COMPLETED';
      row[hdr.indexOf('created_at')] = old;
      s.data.push(row);
    }
    alex('syncActivity', { records: [{ activity_id: 'today-0001', account_id: accA.account_id, activity_type: 'FOLLOW' }] });
    const st = alex('getState').data;
    assert.equal(st.todayCounts[accA.account_id].follows, 1);
  });
});


describe('given-back profiles', () => {
  test('are skipped while other profiles are waiting, then offered again', () => {
    const { h, alex, accA } = setup();
    h.addTargets(['p_one', 'p_two']);
    const one = alex('claimNext', { account_id: accA.account_id }).data.target;
    const r = alex('sync', { release: [one.target_id], claimNext: { account_id: accA.account_id, want: 1 } }).data;
    assert.equal(r.claim.target.username, 'p_two');
    const r2 = alex('sync', { claimNext: { account_id: accA.account_id, want: 2, avoid: [one.target_id] } }).data;
    assert.deepEqual(r2.claim.targets.map((t) => t.username), ['p_two', 'p_one'], 'nothing else left, so it comes back last');
  });
});
