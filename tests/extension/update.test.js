import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from '../apps-script/harness.js';
import { bridge, fakeStorageArea, makeController, settle, API_URL } from './fakes.js';
import { ApiRequestError } from '../../extension/src/lib/api-client.js';
import { ALARMS } from '../../extension/src/lib/constants.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Connected profile whose API can be made slow or outdated on demand.
 * net.delayMs delays every call; net.timing is reported through onMeta.
 */
async function ready({ deadline = 300 } = {}) {
  const h = createHarness();
  h.g.setupSheets_();
  h.addTargets(['alpha', 'bravo', 'charlie']);
  const op = h.g.addOperator_('Alex');
  const base = bridge(h);
  const net = base.net;
  net.delayMs = 0;
  net.timing = null;
  net.outdated = false;
  const callApi = async (config, action, payload, opts = {}) => {
    const t0 = Date.now();
    if (net.delayMs) await sleep(net.delayMs);
    if (net.outdated && action === 'sync') throw new ApiRequestError('BAD_REQUEST', 'Unknown action.');
    const out = await base.callApi(config, action, payload);
    if (opts.onMeta) opts.onMeta({ ms: Date.now() - t0 + (net.extraMs || 0), timing: net.timing });
    return out;
  };
  const area = fakeStorageArea();
  const { controller: c } = makeController({ area, callApi, clock: h.clock, updateDeadlineMs: deadline });
  await settle(c, { type: 'saveSettings', settings: { apiUrl: API_URL, operatorId: op.operator_id, token: op.token } });
  await settle(c, { type: 'addAccount', username: 'mugen.alex' });
  return { h, net, c };
}

describe('Update now', () => {
  test('returns immediately when nothing is waiting, even if the server is slow', async () => {
    const { net, c } = await ready();
    net.delayMs = 2000;
    const t0 = Date.now();
    const r = await c.handleMessage({ type: 'syncNow' });
    assert.ok(Date.now() - t0 < 100, `took ${Date.now() - t0} ms`);
    assert.equal(r.ok, true);
    assert.equal(r.data.upToDate, true);
    net.delayMs = 0;
    await c.whenIdle();
  });

  test('sends everything waiting in one request', async () => {
    const { net, c } = await ready();
    await settle(c, { type: 'startSession' });
    await settle(c, { type: 'claimNext' });
    net.online = false;
    await settle(c, { type: 'completeTarget', status: 'FOLLOWED' });
    await settle(c, { type: 'recordManual', activityType: 'FOLLOW', targetUsername: 'walk_in' });
    await settle(c, { type: 'recordManual', activityType: 'OTHER' });
    net.online = true;
    const before = net.calls.length;
    const r = await c.handleMessage({ type: 'syncNow' });
    assert.equal(r.ok, true, JSON.stringify(r.error));
    assert.deepEqual(net.calls.slice(before), ['sync']);
    assert.equal(r.view.sync.pending, 0);
  });

  test('answers within the time limit with a trace when Apps Script is slow, then finishes in the background', async () => {
    const { net, c } = await ready({ deadline: 200 });
    await settle(c, { type: 'recordManual', activityType: 'OTHER' }); // saved
    net.online = false;
    await settle(c, { type: 'recordManual', activityType: 'FOLLOW' }); // waiting
    net.online = true;
    net.delayMs = 600;
    const t0 = Date.now();
    const r = await c.handleMessage({ type: 'syncNow' });
    const took = Date.now() - t0;
    assert.ok(took < 400, `answered after ${took} ms`);
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'UPDATE_SLOW');
    assert.ok(r.error.trace.some((l) => /no reply from Google Apps Script/.test(l)), r.error.trace.join('\n'));
    assert.ok(r.error.trace.some((l) => /safe on this computer/.test(l)));
    await c.whenIdle();
    await sleep(50);
    const v = (await c.handleMessage({ type: 'getView' })).view;
    assert.equal(v.sync.pending, 0, 'the slow request still completed');
    assert.match(v.notice.text, /Update finished after/);
  });

  test('the trace explains a slow sheet lock using the last server timing', async () => {
    const { net, c } = await ready({ deadline: 150 });
    net.timing = { serverMs: 3200, lockWaitMs: 2600, upgradeMs: 0, readMs: { Targets: 300, ActivityLog: 200 } };
    net.extraMs = 3800;
    await settle(c, { type: 'recordManual', activityType: 'OTHER' }); // records that timing
    net.online = false;
    await settle(c, { type: 'recordManual', activityType: 'FOLLOW' });
    net.online = true;
    net.delayMs = 400;
    const r = await c.handleMessage({ type: 'syncNow' });
    const text = r.error.trace.join('\n');
    assert.match(text, /2\.6 s waiting for the sheet lock/);
    assert.match(text, /another request .* was using the sheet/);
    await c.whenIdle();
  });

  test('the trace names the task it is waiting behind', async () => {
    const { h, net, c } = await ready({ deadline: 150 });
    await settle(c, { type: 'startSession' });
    await settle(c, { type: 'claimNext' });
    net.online = false;
    await settle(c, { type: 'recordManual', activityType: 'FOLLOW' });
    net.online = true;
    net.delayMs = 500;
    h.advanceMinutes(5);
    const hb = c.handleAlarm(ALARMS.HEARTBEAT); // slow heartbeat in progress
    await sleep(20);
    const r = await c.handleMessage({ type: 'syncNow' });
    assert.ok(r.error.trace.some((l) => /keeping your target held/.test(l)), r.error.trace.join('\n'));
    await hb;
    await c.whenIdle();
  });

  test('opening the popup never waits behind a slow task', async () => {
    const { net, c } = await ready();
    await settle(c, { type: 'startSession' });
    net.delayMs = 500;
    const slow = c.handleMessage({ type: 'claimNext' });
    await sleep(20);
    const t0 = Date.now();
    await c.handleMessage({ type: 'getView' });
    await c.handleMessage({ type: 'backgroundSync' });
    assert.ok(Date.now() - t0 < 100);
    await slow;
    net.delayMs = 0;
    await c.whenIdle();
  });

  test('failures come back fast with a trace', async () => {
    const { net, c } = await ready();
    net.online = false;
    await settle(c, { type: 'recordManual', activityType: 'FOLLOW' });
    const r = await c.handleMessage({ type: 'syncNow' });
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'NETWORK');
    assert.ok(r.error.trace.some((l) => /NETWORK/.test(l)));
  });

  test('an Apps Script older than the extension pauses updates without losing records', async () => {
    const { net, c } = await ready();
    net.online = false;
    await settle(c, { type: 'recordManual', activityType: 'FOLLOW' });
    net.online = true;
    net.outdated = true;
    const r = await c.handleMessage({ type: 'syncNow' });
    assert.equal(r.error.code, 'SERVER_OUTDATED');
    assert.equal(r.view.sync.pending, 1);
    assert.equal(r.view.sync.failed, 0);
    assert.equal(r.view.sync.held.code, 'SERVER_OUTDATED');
  });
});
