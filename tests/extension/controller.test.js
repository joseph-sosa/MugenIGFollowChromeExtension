import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from '../apps-script/harness.js';
import { bridge, fakeStorageArea, makeController, settle, API_URL } from './fakes.js';
import { ALARMS } from '../../extension/src/lib/constants.js';

/** One sheet, one operator profile, connected and with one account. */
async function ready({ targets = ['alpha', 'bravo', 'charlie'] } = {}) {
  const h = createHarness();
  h.g.setupSheets_();
  h.addTargets(targets);
  const op = h.g.addOperator_('Alex');
  const { net, callApi } = bridge(h);
  const area = fakeStorageArea();
  const parts = makeController({ area, callApi, clock: h.clock });
  const c = parts.controller;
  const settings = { apiUrl: API_URL, operatorId: op.operator_id, token: op.token, dailyGoal: 10 };
  let r = await settle(c, { type: 'saveSettings', settings });
  assert.equal(r.ok, true, JSON.stringify(r.error));
  r = await settle(c, { type: 'addAccount', username: '@mugen.alex' });
  assert.equal(r.ok, true);
  return { h, op, net, callApi, area, c, ...parts, settings };
}

describe('settings', () => {
  test('wrong key is rejected and nothing is saved', async () => {
    const h = createHarness();
    h.g.setupSheets_();
    const op = h.g.addOperator_('Alex');
    const { callApi } = bridge(h);
    const area = fakeStorageArea();
    const { controller } = makeController({ area, callApi, clock: h.clock });
    const r = await controller.handleMessage({ type: 'saveSettings', settings: { apiUrl: API_URL, operatorId: op.operator_id, token: 'f'.repeat(64) } });
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'UNAUTHORIZED');
    assert.equal(area.data().config, undefined);
  });

  test('invalid fields are reported before any request', async () => {
    const h = createHarness();
    const { net, callApi } = bridge(h);
    const { controller } = makeController({ area: fakeStorageArea(), callApi, clock: h.clock });
    const r = await controller.handleMessage({ type: 'saveSettings', settings: { apiUrl: 'https://evil.example/exec', operatorId: 'x', token: 'y' } });
    assert.equal(r.error.code, 'INVALID_SETTINGS');
    assert.ok(r.error.fields.apiUrl && r.error.fields.operatorId && r.error.fields.token);
    assert.equal(net.calls.length, 0);
  });

  test('the view never exposes the access key', async () => {
    const { c, op } = await ready();
    const r = await c.handleMessage({ type: 'getView' });
    assert.equal(r.view.settings.hasToken, true);
    assert.ok(!JSON.stringify(r.view).includes(op.token));
  });

  test('sync alarm is created once configured', async () => {
    const { alarms } = await ready();
    assert.equal(alarms.map.get(ALARMS.SYNC).periodInMinutes, 5);
  });
});

describe('target workflow', () => {
  test('a session starts with one click (no VPN confirmation) and is required to claim', async () => {
    const { c } = await ready();
    assert.equal((await c.handleMessage({ type: 'claimNext' })).error.code, 'NO_SESSION');
    assert.equal((await c.handleMessage({ type: 'startSession' })).view.session.state, 'ACTIVE');
  });

  test('"Recently followed" shows only the selected account\u2019s follows', async () => {
    const { c } = await ready();
    const view = (await settle(c, { type: 'addAccount', username: 'second.acct' })).view;
    const first = view.accounts.find((a) => a.username === 'mugen.alex').account_id;
    const second = view.accounts.find((a) => a.username === 'second.acct').account_id;

    await c.handleMessage({ type: 'selectAccount', accountId: first });
    await c.handleMessage({ type: 'startSession' });
    await c.handleMessage({ type: 'claimNext' });
    await settle(c, { type: 'completeTarget', status: 'FOLLOWED' }); // alpha, on account 1
    await c.handleMessage({ type: 'claimNext' });
    await settle(c, { type: 'completeTarget', status: 'SKIPPED' }); // bravo skipped: not a follow
    await settle(c, { type: 'recordManual', activityType: 'FOLLOW', targetUsername: 'walk_in' });

    let r = await c.handleMessage({ type: 'getView' });
    assert.deepEqual(r.view.recentFollows.map((e) => e.target_username), ['walk_in', 'alpha']);

    r = await c.handleMessage({ type: 'selectAccount', accountId: second });
    assert.deepEqual(r.view.recentFollows, [], 'account 2 must not see account 1\u2019s follows');
    await c.handleMessage({ type: 'claimNext' });
    r = await settle(c, { type: 'completeTarget', status: 'FOLLOWED' }); // charlie, on account 2
    assert.deepEqual(r.view.recentFollows.map((e) => e.target_username), ['charlie']);

    r = await c.handleMessage({ type: 'selectAccount', accountId: first });
    assert.deepEqual(r.view.recentFollows.map((e) => e.target_username), ['walk_in', 'alpha']);
  });

  test('claim -> followed updates the sheet and today\u2019s progress', async () => {
    const { h, c, alarms } = await ready();
    await c.handleMessage({ type: 'startSession' });
    let r = await c.handleMessage({ type: 'claimNext' });
    assert.equal(r.view.currentTarget.username, 'alpha');
    assert.ok(alarms.map.has(ALARMS.HEARTBEAT), 'heartbeat runs while a target is held');
    r = await settle(c, { type: 'completeTarget', status: 'FOLLOWED' });
    assert.equal(r.ok, true);
    assert.equal(r.view.currentTarget, null);
    assert.equal(r.view.sync.pending, 0);
    assert.equal(r.view.selectedAccount.today.follows, 1);
    assert.equal(r.view.selectedAccount.today.targetsLeft, 2, 'bravo and charlie are still in this account\u2019s list');
    assert.equal(r.view.recentFollows[0].sync, 'synced');
    assert.equal(h.rows('Targets')[0].status, 'FOLLOWED');
    assert.equal(h.rows('ActivityLog').length, 1);
    assert.ok(!alarms.map.has(ALARMS.HEARTBEAT));
  });

  test('double-clicking "Get next target" shows one profile and fills the reserve, no more', async () => {
    const { h, c } = await ready();
    await c.handleMessage({ type: 'startSession' });
    const [a, b] = await Promise.all([c.handleMessage({ type: 'claimNext' }), c.handleMessage({ type: 'claimNext' })]);
    assert.equal(a.view.currentTarget.target_id, b.view.currentTarget.target_id);
    await c.whenIdle();
    const v = (await c.handleMessage({ type: 'getView' })).view;
    // Only three targets exist: the one on screen and the other two in reserve, each held once.
    assert.equal(h.rows('Targets').filter((t) => t.status === 'CLAIMED').length, 3, 'profile on screen + reserve');
    assert.equal(v.reserveCount, 2);
    assert.notEqual(v.upNext.username, v.currentTarget.username);
  });

  test('two operators in separate profiles get different targets', async () => {
    const one = await ready();
    const op2 = one.h.g.addOperator_('Bri');
    const { controller: c2 } = makeController({ area: fakeStorageArea(), callApi: one.callApi, clock: one.h.clock });
    await settle(c2, { type: 'saveSettings', settings: { apiUrl: API_URL, operatorId: op2.operator_id, token: op2.token } });
    await settle(c2, { type: 'addAccount', username: 'mugen_bri' });
    await one.c.handleMessage({ type: 'startSession' });
    await c2.handleMessage({ type: 'startSession' });
    const [a, b] = await Promise.all([one.c.handleMessage({ type: 'claimNext' }), c2.handleMessage({ type: 'claimNext' })]);
    assert.notEqual(a.view.currentTarget.target_id, b.view.currentTarget.target_id);
  });

  test('pausing hands the profile and the reserve back to the queue', async () => {
    const { h, c } = await ready();
    await settle(c, { type: 'startSession', next: true });
    assert.equal(h.rows('Targets').filter((t) => t.status === 'CLAIMED').length, 3);
    const r = await c.handleMessage({ type: 'pauseSession' });
    assert.equal(r.view.currentTarget, null, 'instant on screen');
    await c.whenIdle();
    assert.equal(h.rows('Targets').filter((t) => t.status === 'CLAIMED').length, 0);
  });

  test('cannot switch accounts while holding a target', async () => {
    const { c } = await ready();
    const second = await settle(c, { type: 'addAccount', username: 'second.acct' });
    const otherId = second.view.accounts.find((a) => a.username === 'second.acct').account_id;
    await c.handleMessage({ type: 'startSession' });
    await c.handleMessage({ type: 'claimNext' });
    assert.equal((await c.handleMessage({ type: 'selectAccount', accountId: otherId })).error.code, 'TARGET_OPEN');
  });

  test('heartbeat keeps the hold alive; CLAIM_LOST clears it with a notice', async () => {
    const one = await ready();
    const { h, c } = one;
    await c.handleMessage({ type: 'startSession' });
    await c.handleMessage({ type: 'claimNext' });
    h.advanceMinutes(10);
    await c.handleAlarm(ALARMS.HEARTBEAT);
    let v = (await c.handleMessage({ type: 'getView' })).view;
    assert.equal(Date.parse(v.currentTarget.claim_expires_at), h.clock.now + 15 * 60000);
    // Lose it: the hold expires and the target ends up with another operator's account.
    h.advanceMinutes(20);
    const op2 = h.g.addOperator_('Bri');
    const bri = h.client(op2);
    const acc = bri('registerAccount', { username: 'mugen_bri' }).data.account;
    const tg = h.sheet('Targets');
    tg.data[1][tg.data[0].indexOf('assigned_account_id')] = acc.account_id; // e.g. owner reassigned it
    assert.equal(bri('claimNext', { account_id: acc.account_id }).data.target.username, 'alpha');
    await c.handleAlarm(ALARMS.HEARTBEAT);
    v = (await c.handleMessage({ type: 'getView' })).view;
    assert.equal(v.currentTarget, null);
    assert.equal(v.notice.kind, 'warning');
  });
});

describe('reliability', () => {
  test('offline work is kept, survives a service worker restart, and syncs once', async () => {
    const { h, net, area, c, callApi } = await ready();
    await c.handleMessage({ type: 'startSession' });
    await c.handleMessage({ type: 'claimNext' });
    net.online = false;
    let r = await settle(c, { type: 'completeTarget', status: 'FOLLOWED' });
    assert.equal(r.ok, true);
    assert.equal(r.view.sync.pending, 1);
    assert.equal(r.view.recentFollows[0].sync, 'pending');
    assert.equal(r.view.selectedAccount.today.follows, 1, 'pending work still counts toward today');
    assert.equal(r.view.selectedAccount.today.pendingFollows, 1);
    r = await settle(c, { type: 'recordManual', activityType: 'FOLLOW', targetUsername: 'walkin', notes: 'met at event' });
    assert.equal(r.view.sync.pending, 2);
    assert.equal(h.rows('ActivityLog').length, 0);

    // Chrome kills the worker; a fresh one starts with the same storage.
    net.online = true;
    const { controller: c2, alarms: alarms2 } = makeController({ area, callApi, clock: h.clock });
    await c2.init();
    assert.ok(alarms2.map.has(ALARMS.SYNC), 'alarms recreated on wake-up');
    h.advanceMinutes(5);
    await c2.handleAlarm(ALARMS.SYNC);
    r = await c2.handleMessage({ type: 'getView' });
    assert.equal(r.view.sync.pending, 0);
    assert.equal(h.rows('ActivityLog').length, 2);
    assert.equal(h.rows('Targets')[0].status, 'FOLLOWED');
    assert.equal(r.view.selectedAccount.today.follows, 2);
    assert.equal(r.view.selectedAccount.today.pendingFollows, 0);

    // A second sync sends nothing more.
    await c2.handleAlarm(ALARMS.SYNC);
    assert.equal(h.rows('ActivityLog').length, 2);
  });

  test('a retry after a crash mid-sync does not duplicate records', async () => {
    const { h, area, c, callApi } = await ready();
    await c.handleMessage({ type: 'startSession' });
    await c.handleMessage({ type: 'claimNext' });
    // Simulate: request reached the server, but the worker died before clearing the outbox.
    let sentOnce = false;
    const crashing = async (config, action, payload) => {
      const out = await callApi(config, action, payload);
      if (action === 'sync' && payload.statusUpdates.length && !sentOnce) { sentOnce = true; throw Object.assign(new Error('Worker stopped'), { code: 'NETWORK' }); }
      return out;
    };
    const { controller: cc } = makeController({ area, callApi: crashing, clock: h.clock });
    await settle(cc, { type: 'completeTarget', status: 'FOLLOWED' });
    assert.equal((await cc.handleMessage({ type: 'getView' })).view.sync.pending, 1);
    assert.equal(h.rows('ActivityLog').length, 1);
    h.advanceMinutes(2);
    await settle(cc, { type: 'syncNow' });
    assert.equal((await cc.handleMessage({ type: 'getView' })).view.sync.pending, 0);
    assert.equal(h.rows('ActivityLog').length, 1, 'server de-duplicated by activity_id');
  });

  test('backs off between retries while offline', async () => {
    const { h, net, c } = await ready();
    net.online = false;
    await settle(c, { type: 'recordManual', activityType: 'OTHER' });
    const sends = () => net.log.filter((x) => x.action === 'sync' && x.payload.records.length).length;
    const before = sends();
    await c.handleAlarm(ALARMS.SYNC); // not due yet (30 s backoff)
    assert.equal(sends(), before);
    h.advanceMinutes(1);
    await c.handleAlarm(ALARMS.SYNC);
    assert.equal(sends(), before + 1);
  });

  test('a revoked key stops syncing until settings are fixed, without losing records', async () => {
    const { h, op, net, c, settings, badge } = await ready();
    h.g.revokeOperatorToken_(op.operator_id);
    let r = await settle(c, { type: 'recordManual', activityType: 'FOLLOW' });
    assert.equal(r.view.sync.held.code, 'UNAUTHORIZED');
    assert.equal(r.view.sync.pending, 1);
    assert.equal(badge.last.text, '!');
    const before = net.calls.length;
    h.advanceMinutes(60);
    await c.handleAlarm(ALARMS.SYNC);
    assert.equal(net.calls.length, before, 'no requests while held');
    // Owner issues a new key; operator saves it.
    const token = h.g.issueOperatorToken_(op.operator_id);
    r = await settle(c, { type: 'saveSettings', settings: { ...settings, token } });
    assert.equal(r.ok, true);
    assert.equal(r.view.sync.held, null);
    assert.equal(r.view.sync.pending, 0);
    assert.equal(h.rows('ActivityLog').length, 1);
  });

  test('records the server rejects move to "not saved" and can be dismissed', async () => {
    const { h, c } = await ready();
    const accId = (await c.handleMessage({ type: 'getView' })).view.selectedAccount.account_id;
    // Remove the account in the sheet behind the extension's back.
    const s = h.sheet('InstagramAccounts');
    s.data[1][s.data[0].indexOf('status')] = 'REMOVED';
    let r = await settle(c, { type: 'recordManual', activityType: 'FOLLOW', accountId: accId });
    assert.equal(r.view.sync.failed, 1);
    assert.equal(r.view.sync.pending, 0);
    r = await c.handleMessage({ type: 'dismissFailed', id: r.view.failed[0].id });
    assert.equal(r.view.sync.failed, 0);
  });

  test('a claim this profile forgot about is recovered from the sheet', async () => {
    const { h, area, c, callApi } = await ready();
    await c.handleMessage({ type: 'startSession' });
    const claimed = (await c.handleMessage({ type: 'claimNext' })).view.currentTarget;
    await area.set({ currentTarget: null }); // e.g. storage write lost in a crash
    const { controller: c2 } = makeController({ area, callApi, clock: h.clock });
    await c2.startupSync();
    const v = (await c2.handleMessage({ type: 'getView' })).view;
    assert.equal(v.currentTarget.target_id, claimed.target_id);
    assert.equal(v.session.state, 'ACTIVE', 'session survives a browser restart');
  });

  test('history shows unsynced local items and synced server items', async () => {
    const { net, c } = await ready();
    await settle(c, { type: 'recordManual', activityType: 'FOLLOW', targetUsername: 'synced_one' });
    net.online = false;
    await settle(c, { type: 'recordManual', activityType: 'FOLLOW', targetUsername: 'waiting_one' });
    net.online = true;
    const r = await c.handleMessage({ type: 'getHistory' });
    assert.equal(r.data.history.local.length, 1);
    assert.equal(r.data.history.local[0].target_username, 'waiting_one');
    assert.equal(r.data.history.server.length, 1);
    assert.equal(r.data.history.server[0].activity_status, 'RECORDED');
  });
});

describe('one-click flow', () => {
  test('Start with next loads the first profile in the same step', async () => {
    const { c } = await ready();
    const r = await c.handleMessage({ type: 'startSession', next: true });
    assert.equal(r.view.session.state, 'ACTIVE');
    assert.equal(r.view.currentTarget.username, 'alpha');
  });

  test('a result with next shows the reserve instantly, then saves + refills in one request', async () => {
    const { h, c, net } = await ready();
    await settle(c, { type: 'startSession', next: true });
    const before = net.calls.length;
    const r = await c.handleMessage({ type: 'completeTarget', status: 'FOLLOWED', next: true });
    assert.equal(r.view.currentTarget.username, 'bravo', 'reserve shown without waiting');
    assert.equal(r.view.sync.pending, 1, 'answered before the result was sent');
    await c.whenIdle();
    assert.deepEqual(net.calls.slice(before), ['sync'], 'one background request for result + new reserve');
    assert.equal(h.rows('Targets')[0].status, 'FOLLOWED');
    const v = (await c.handleMessage({ type: 'getView' })).view;
    assert.equal(v.sync.pending, 0);
    assert.equal(v.upNext.username, 'charlie');
    assert.equal(v.selectedAccount.today.follows, 1);
    assert.equal((await c.handleMessage({ type: 'getView' })).view.sync.pending, 0);
  });

  test('an empty list shows as a state, not a banner', async () => {
    const { c } = await ready({ targets: ['only_one'] });
    await c.handleMessage({ type: 'startSession', next: true });
    const r = await c.handleMessage({ type: 'completeTarget', status: 'SKIPPED', next: true });
    assert.equal(r.view.currentTarget, null);
    assert.equal(r.view.queueEmpty, true);
    assert.ok(!r.view.notice || !/target|profile/i.test(r.view.notice.text), 'no banner about the empty list');
  });
});
