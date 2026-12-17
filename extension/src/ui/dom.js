// Tiny DOM helpers. Text is always set with textContent (never innerHTML), so
// values from the sheet can't inject markup.

export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'text') el.textContent = v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

export function clear(el) {
  while (el.firstChild) el.removeChild(el.firstChild);
  return el;
}

/** Sends a request to the service worker. */
export async function send(type, data = {}) {
  try {
    const res = await chrome.runtime.sendMessage({ type, ...data });
    return res || { ok: false, error: { message: 'No response from the extension. Try reopening it.' } };
  } catch (err) {
    return { ok: false, error: { message: 'The extension is restarting. Try again in a second.' } };
  }
}

export const STATUS_LABELS = {
  COMPLETED: 'Confirmed',
  ATTEMPTED: 'Attempted',
  RECORDED: 'Logged manually',
};

export const TYPE_LABELS = {
  FOLLOW: 'Followed',
  SKIP: 'Skipped',
  FLAG_ERROR: 'Problem',
  OTHER: 'Other',
};
