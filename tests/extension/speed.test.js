import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from '../apps-script/harness.js';
import { bridge, fakeStorageArea, makeController, settle, API_URL } from './fakes.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const names = (n) => Array.from({ length: n }, (_, i) => `person_${String(i + 1).padStart(3, '0')}`);

/** A profile whose API takes `delayMs` per request, like Apps Script. */
async function ready({ targets = names(10), delayMs = 0, goal } = {}) {
  const h = createHarness();
  h.g.setupSheets_();
  h.addTargets(targets);
  const op = h.g.addOperator_('Alex');
  const base = bridge(h);
  const net = base.net;
  net.delayMs = delayMs;
  net.active = 0;
  net.maxActive = 0;
  net.savedAt = {}; // activity_id -> when it reached the sheet
  const callApi = async (config, action, payload, opts) => {
    net.active++;
    net.maxActive = Math.max(net.maxActive, net.active);
    try {
      if (net.delayMs) await sleep(net.delayMs);
      const data = await base.callApi(config, action, payload, opts);
      ((payload && payload.statusUpdates) || []).forEach((u) => { if (!net.savedAt[u.activity_id]) net.savedAt[u.activity_id] = Date.now(); });
      return data;
    } finally {
      net.active--;
    }
  };
  const { controller: c } = makeController({ area: fakeStorageArea(), callApi, clock: h.clock });
  const saved = net.delayMs;
  net.delayMs = 0;
  await settle(c, { type: 'saveSettings', settings: { apiUrl: API_URL, operatorId: op.operator_id, token: op.token, dailyGoal: goal || 50 } });
  await settle(c, { type: 'addAccount', username: 'mugen.alex' });
  await settle(c, { type: 'startSession', next: true });
  net.delayMs = saved;
  return { h, net, c, op };
}

const claimed = (h) => h.rows('Targets').filter((t) => t.status === 'CLAIMED').map((t) => t.username);

describe('instant next profile', () => {
  test('each "I followed them" shows the next profile without waiting for the server', async () => {
    const { h, c } = await ready({ delayMs: 300 });
    const seen = [];
    for (let i = 0; i < 5; i++) {
      const t0 = Date.now();
      const r = await c.handleMessage({ type: 'completeTarget', status: 'FOLLOWED', next: true });
      const took = Date.now() - t0;
      seen.push(r.view.currentTarget && r.view.currentTarget.username);
      if (i === 0) assert.ok(took < 100, `first click took ${took} ms`);
      // Give the background refill time to land before the next click (a fast operator).
      await sleep(350);
    }
    await c.whenIdle();
    assert.deepEqual(seen, ['person_002', 'person_003', 'person_004', 'person_005', 'person_006']);
    const followed = h.rows('Targets').filter((t) => t.status === 'FOLLOWED').map((t) => t.username);
    assert.deepEqual(followed, ['person_001', 'person_002', 'person_003', 'person_004', 'person_005']);
    assert.equal(h.rows('ActivityLog').length, 5, 'every result saved exactly once');
  });

  test('clicking faster than the server keeps every result and never shows a profile twice', async () => {
    const { h, c } = await ready({ delayMs: 200 });
    const seen = [];
    for (let i = 0; i < 4; i++) {
      const r = await c.handleMessage({ type: 'completeTarget', status: 'FOLLOWED', next: true });
      seen.push(r.view.currentTarget && r.view.currentTarget.username);
    }
    await c.whenIdle();
    const v = (await c.handleMessage({ type: 'getView' })).view;
    const shown = seen.filter(Boolean);
    assert.equal(new Set(shown).size, shown.length, `no repeats: ${seen}`);
    assert.equal(h.rows('ActivityLog').length, 4);
    assert.equal(v.sync.pending, 0);
    assert.ok(v.currentTarget, 'a profile is on screen once the refills land');
    assert.ok(!h.rows('Targets').some((t) => t.status === 'FOLLOWED' && [v.currentTarget.username, v.upNext && v.upNext.username].includes(t.username)), 'answered profiles never come back');
  });

  test('a burst of quick follows never waits on the server (reserve of four)', async () => {
    const { h, c } = await ready({ targets: names(20), delayMs: 400 });
    const times = [];
    const seen = [];
    for (let i = 0; i < 4; i++) {
      const t0 = Date.now();
      const r = await c.handleMessage({ type: 'completeTarget', status: 'FOLLOWED', next: true });
      times.push(Date.now() - t0);
      seen.push(r.view.currentTarget && r.view.currentTarget.username);
      await sleep(60); // much faster than one 400 ms round trip
    }
    assert.ok(times.every((ms) => ms < 100), `every click answered at once: ${times}`);
    assert.deepEqual(seen, ['person_002', 'person_003', 'person_004', 'person_005']);
    await c.whenIdle();
    assert.equal(h.rows('ActivityLog').length, 4, 'every result saved exactly once');
  });

  test('steady follows faster than the server never wait, and each reaches the sheet within about one round trip', async () => {
    const { h, net, c } = await ready({ targets: names(40), delayMs: 300 });
    net.maxActive = 0;
    const times = [];
    const clickedAt = [];
    for (let i = 0; i < 10; i++) {
      const t0 = Date.now();
      const r = await c.handleMessage({ type: 'completeTarget', status: 'FOLLOWED', next: true });
      times.push(Date.now() - t0);
      clickedAt.push({ at: t0, id: r.view.recentFollows[0].activity_id });
      assert.ok(r.view.currentTarget, `profile ready on click ${i + 1}`);
      await sleep(150); // a follow every 150 ms against a 300 ms server
    }
    await c.whenIdle();
    await sleep(700); // let the side save finish too
    assert.ok(times.every((ms) => ms < 100), `every click answered at once: ${times}`);
    assert.equal(h.rows('ActivityLog').length, 10, 'every result saved exactly once');
    const lags = clickedAt.map(({ at, id }) => net.savedAt[id] - at);
    // One round trip is 300 ms; a follow never waits behind a queue of requests.
    assert.ok(lags.every((ms) => ms < 700), `click -> in the sheet (ms): ${lags}`);
    assert.ok(net.maxActive <= 2, `at most two requests at once, saw ${net.maxActive}`);
  });

  test('a side save that lands late never brings back a profile or drops the reserve', async () => {
    const { h, c } = await ready({ targets: names(20), delayMs: 250 });
    for (let i = 0; i < 6; i++) {
      await c.handleMessage({ type: 'completeTarget', status: 'FOLLOWED', next: true });
      await sleep(90);
    }
    await c.whenIdle();
    await sleep(600);
    const v = (await c.handleMessage({ type: 'getView' })).view;
    const followed = new Set(h.rows('Targets').filter((t) => t.status === 'FOLLOWED').map((t) => t.username));
    assert.equal(followed.size, 6);
    assert.ok(!followed.has(v.currentTarget.username), 'answered profile not back on screen');
    assert.equal(v.reserveCount, 4, 'reserve full again');
    assert.equal(v.sync.pending, 0);
    assert.equal(h.rows('ActivityLog').length, 6);
  });

  test('a refresh that was already in flight cannot bring back a profile just answered', async () => {
    const { c } = await ready({ delayMs: 250 });
    const before = (await c.handleMessage({ type: 'getView' })).view.currentTarget.username;
    c.handleMessage({ type: 'backgroundSync' }); // starts a refresh that will report current + reserve as held
    await sleep(20);
    await c.handleMessage({ type: 'completeTarget', status: 'FOLLOWED', next: true });
    await c.whenIdle();
    const v = (await c.handleMessage({ type: 'getView' })).view;
    assert.notEqual(v.currentTarget.username, before);
    assert.notEqual(v.upNext && v.upNext.username, before);
  });

  test('give back shows the reserve instantly and returns the profile to the queue', async () => {
    const { h, c } = await ready({ delayMs: 200 });
    const t0 = Date.now();
    const r = await c.handleMessage({ type: 'releaseTarget' });
    assert.ok(Date.now() - t0 < 100);
    assert.equal(r.view.currentTarget.username, 'person_002');
    await c.whenIdle();
    assert.equal(h.rows('Targets')[0].status, 'PENDING');
    // person_001 went back; the profile on screen + four in reserve are held.
    assert.deepEqual(claimed(h).sort(), ['person_002', 'person_003', 'person_004', 'person_005', 'person_006']);
  });

  test('pause and Get next target answer instantly', async () => {
    const { c } = await ready({ delayMs: 300 });
    let t0 = Date.now();
    await c.handleMessage({ type: 'pauseSession' });
    assert.ok(Date.now() - t0 < 100);
    await c.whenIdle();
    await settle(c, { type: 'startSession', next: true });
    await c.whenIdle();
    t0 = Date.now();
    await c.handleMessage({ type: 'releaseTarget' });
    const r = await c.handleMessage({ type: 'claimNext' });
    assert.ok(Date.now() - t0 < 100);
    assert.ok(r.view.currentTarget);
    await c.whenIdle();
  });
});

describe('the reserve is handed back when it is not needed', () => {
  test('reaching the daily goal gives the reserve back', async () => {
    const { h, c } = await ready({ goal: 1 });
    await c.handleMessage({ type: 'completeTarget', status: 'FOLLOWED', next: false });
    await c.whenIdle();
    const v = (await c.handleMessage({ type: 'getView' })).view;
    assert.equal(v.currentTarget, null);
    assert.equal(v.upNext, null);
    assert.deepEqual(claimed(h), []);
  });

  test('switching accounts gives the old account\u2019s reserve back and loads one for the new account', async () => {
    const { h, c } = await ready();
    const second = (await settle(c, { type: 'addAccount', username: 'second.acct' })).view.accounts.find((a) => a.username === 'second.acct');
    await settle(c, { type: 'releaseTarget' });
    await c.whenIdle();
    // Give back the profile on screen too, so the switch is allowed.
    await c.handleMessage({ type: 'pauseSession' });
    await c.whenIdle();
    await settle(c, { type: 'startSession' });
    const r = await settle(c, { type: 'selectAccount', accountId: second.account_id });
    assert.equal(r.view.selectedAccount.username, 'second.acct');
    await c.whenIdle();
    const v = (await c.handleMessage({ type: 'getView' })).view;
    assert.ok(v.currentTarget, 'a profile is ready for the new account');
    assert.ok(claimed(h).length <= 2);
  });
});

describe('counts stay right without re-reading the whole log', () => {
  test('follows saved in the background are added to today\u2019s total', async () => {
    const { c } = await ready();
    for (let i = 0; i < 3; i++) await settle(c, { type: 'completeTarget', status: 'FOLLOWED', next: true });
    const v = (await c.handleMessage({ type: 'getView' })).view;
    assert.equal(v.selectedAccount.today.follows, 3);
    assert.equal(v.selectedAccount.today.pendingFollows, 0);
    // A full refresh agrees.
    await settle(c, { type: 'backgroundSync' });
    assert.equal((await c.handleMessage({ type: 'getView' })).view.selectedAccount.today.follows, 3);
  });
});
