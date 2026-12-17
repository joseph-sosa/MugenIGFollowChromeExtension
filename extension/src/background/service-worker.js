// Manifest V3 service worker. Chrome may stop this worker at any time; all
// listeners are registered synchronously at the top level so Chrome can wake
// it for alarms and messages, and all state is kept in chrome.storage.local.

import { createController } from './controller.js';
import { createStore } from '../lib/store.js';
import { callApi } from '../lib/api-client.js';

const controller = createController({
  store: createStore(chrome.storage.local),
  callApi: (config, action, payload, opts = {}) => callApi({
    fetchImpl: (...args) => fetch(...args),
    config,
    action,
    payload,
    requestId: crypto.randomUUID(),
    timeoutMs: opts.timeoutMs,
    onMeta: opts.onMeta,
  }),
  alarms: {
    get: (name) => chrome.alarms.get(name),
    create: (name, info) => chrome.alarms.create(name, info),
    clear: (name) => chrome.alarms.clear(name),
  },
  uuid: () => crypto.randomUUID(),
  setBadge: async ({ text, color }) => {
    await chrome.action.setBadgeText({ text });
    if (text) await chrome.action.setBadgeBackgroundColor({ color });
  },
});

chrome.runtime.onInstalled.addListener((details) => {
  controller.init();
  if (details.reason === 'install') chrome.runtime.openOptionsPage();
});

chrome.runtime.onStartup.addListener(() => {
  // Browser (re)start: alarms may have been cleared, and pending records may be waiting.
  controller.init().then(() => controller.startupSync());
});

chrome.alarms.onAlarm.addListener((alarm) => {
  controller.handleAlarm(alarm.name);
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // Only accept messages from this extension's own pages.
  if (sender.id !== chrome.runtime.id || (sender.url && !sender.url.startsWith(chrome.runtime.getURL('')))) return false;
  controller.handleMessage(msg).then(sendResponse);
  return true; // keep the channel open for the async response
});

// Also run on every wake-up (cheap): makes sure alarms exist after an update or crash.
controller.init();
