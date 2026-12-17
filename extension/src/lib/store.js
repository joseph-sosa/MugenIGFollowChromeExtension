// Thin wrapper over chrome.storage.local. All state lives here, never only in
// memory, so a suspended or restarted service worker picks up where it left off.

import { defaultState } from './constants.js';

export function createStore(area) {
  return {
    async getAll() {
      const defaults = defaultState();
      const saved = await area.get(null);
      return { ...defaults, ...saved, session: { ...defaults.session, ...(saved.session || {}) }, sync: { ...defaults.sync, ...(saved.sync || {}) } };
    },
    async set(patch) {
      await area.set(patch);
    },
    async clear() {
      await area.clear();
    },
  };
}
