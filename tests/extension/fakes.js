// Fakes for chrome.* pieces used by the controller, plus a bridge that sends
// API calls straight into the Apps Script harness (end-to-end contract test).
import { createStore } from '../../extension/src/lib/store.js';
import { createController } from '../../extension/src/background/controller.js';
import { ApiRequestError } from '../../extension/src/lib/api-client.js';
import crypto from 'node:crypto';

export function fakeStorageArea() {
  let data = {};
  return {
    data: () => data,
    async get() { return structuredClone(data); },
    async set(patch) { data = { ...data, ...structuredClone(patch) }; },
    async clear() { data = {}; },
  };
}

export function fakeAlarms() {
  const map = new Map();
  return {
    map,
    async get(name) { return map.get(name); },
    async create(name, info) { map.set(name, { name, ...info }); },
    async clear(name) { return map.delete(name); },
  };
}

/** Network switch + call counter around the harness. */
export function bridge(h) {
  const net = { online: true, calls: [], log: [] };
  const callApi = async (config, action, payload) => {
    net.calls.push(action);
    net.log.push({ action, payload });
    if (!net.online) throw new ApiRequestError('NETWORK', 'Could not reach the server.');
    await new Promise((r) => setImmediate(r)); // behave asynchronously like fetch
    const res = h.post({ action, operatorId: config.operatorId, token: config.token, payload: payload || {} });
    if (!res.ok) throw new ApiRequestError(res.error.code, res.error.message);
    return res.data;
  };
  return { net, callApi };
}

export function makeController({ area, callApi, clock, ...extra }) {
  const alarms = fakeAlarms();
  const badge = { last: null };
  const controller = createController({
    store: createStore(area),
    callApi,
    alarms,
    now: () => clock.now,
    uuid: () => crypto.randomUUID(),
    setBadge: async (b) => { badge.last = b; },
    ...extra,
  });
  return { controller, alarms, badge };
}

export const API_URL = 'https://script.google.com/macros/s/AKfycbxTESTTESTTESTTESTTEST123/exec';

/** Sends a message, waits for any background update it started, returns the fresh view. */
export async function settle(c, msg) {
  const r = await c.handleMessage(msg);
  await c.whenIdle();
  const v = await c.handleMessage({ type: 'getView' });
  return { ...r, view: v.view };
}
