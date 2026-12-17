import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { callApi } from '../../extension/src/lib/api-client.js';
import { normalizeUsername, validateConfig, isValidApiUrl, parseConfigFile } from '../../extension/src/lib/validation.js';
import { backoffMs, classifyError, enqueue, makeItem } from '../../extension/src/lib/outbox.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const config = { apiUrl: 'https://script.google.com/macros/s/AKfycbxTESTTESTTESTTESTTEST123/exec', operatorId: 'op_0123456789abcdef', token: 'a'.repeat(64) };

function respond(status, text) {
  return async () => ({ ok: status >= 200 && status < 300, status, text: async () => text });
}

describe('api client', () => {
  test('sends the key in the body, omits cookies, and returns data', async () => {
    let seen;
    const fetchImpl = async (url, init) => { seen = { url, init }; return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, data: { x: 1 } }) }; };
    const data = await callApi({ fetchImpl, config, action: 'ping' });
    assert.deepEqual(data, { x: 1 });
    assert.equal(seen.url, config.apiUrl);
    assert.ok(!seen.url.includes(config.token), 'key never in the URL');
    assert.equal(seen.init.credentials, 'omit');
    assert.equal(seen.init.headers['Content-Type'], 'text/plain;charset=utf-8');
    assert.equal(JSON.parse(seen.init.body).token, config.token);
  });

  test('maps failures to clear error codes', async () => {
    await assert.rejects(callApi({ fetchImpl: respond(200, '<html>Sign in</html>'), config, action: 'ping' }), { code: 'DEPLOYMENT_ACCESS' });
    await assert.rejects(callApi({ fetchImpl: respond(503, ''), config, action: 'ping' }), { code: 'SERVER_UNAVAILABLE' });
    await assert.rejects(callApi({ fetchImpl: respond(404, ''), config, action: 'ping' }), { code: 'HTTP_404' });
    await assert.rejects(callApi({ fetchImpl: async () => { throw new TypeError('Failed to fetch'); }, config, action: 'ping' }), { code: 'NETWORK' });
    await assert.rejects(callApi({ fetchImpl: respond(200, JSON.stringify({ ok: false, error: { code: 'BUSY', message: 'busy' } })), config, action: 'ping' }), { code: 'BUSY' });
    await assert.rejects(callApi({ fetchImpl: respond(200, '{}'), config: null, action: 'ping' }), { code: 'NOT_CONFIGURED' });
  });

  test('times out slow requests', async () => {
    const fetchImpl = (url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
    await assert.rejects(callApi({ fetchImpl, config, action: 'ping', timeoutMs: 10 }), { code: 'TIMEOUT' });
  });
});

describe('validation', () => {
  test('normalizes usernames and profile links', () => {
    assert.equal(normalizeUsername('@Mugen.Houston'), 'mugen.houston');
    assert.equal(normalizeUsername('https://www.instagram.com/mugen_htx/?hl=en'), 'mugen_htx');
    for (const bad of ['', ' ', 'two words', 'a..b', '.a', 'a.', 'x'.repeat(31), null]) assert.equal(normalizeUsername(bad), null, String(bad));
  });

  test('only accepts Apps Script /exec URLs', () => {
    assert.ok(isValidApiUrl(config.apiUrl));
    assert.ok(isValidApiUrl('https://script.google.com/a/macros/mugen.com/s/AKfycbxTESTTESTTESTTESTTEST123/exec'));
    assert.ok(!isValidApiUrl('https://script.google.com/macros/s/AKfycbxTESTTESTTESTTESTTEST123/dev'));
    assert.ok(!isValidApiUrl('http://script.google.com/macros/s/AKfycbxTESTTESTTESTTESTTEST123/exec'));
    assert.ok(!isValidApiUrl('https://script.google.com.evil.io/macros/s/AKfycbxTESTTESTTESTTESTTEST123/exec'));
  });

  test('blank key keeps the saved key; numbers are clamped', () => {
    const { config: c, errors } = validateConfig({ ...config, token: '', dailyGoal: '9999', syncIntervalMinutes: '0' }, { token: 'b'.repeat(64) });
    assert.deepEqual(errors, {});
    assert.equal(c.token, 'b'.repeat(64));
    assert.equal(c.dailyGoal, 500);
    assert.equal(c.syncIntervalMinutes, 1);
  });

  test('reads the operator settings file template', () => {
    const text = fs.readFileSync(path.join(root, 'config/operator-config.example.json'), 'utf8');
    const parsed = parseConfigFile(text);
    assert.equal(typeof parsed.apiUrl, 'string');
    assert.throws(() => parseConfigFile('nope'), /not valid JSON/);
  });
});

describe('outbox', () => {
  test('classifies errors', () => {
    assert.equal(classifyError({ code: 'UNAUTHORIZED' }), 'hold');
    assert.equal(classifyError({ code: 'DEPLOYMENT_ACCESS' }), 'hold');
    assert.equal(classifyError({ code: 'BAD_REQUEST' }), 'fail');
    assert.equal(classifyError({ code: 'NETWORK' }), 'retry');
    assert.equal(classifyError({ code: 'BUSY' }), 'retry');
  });

  test('exponential backoff capped at 30 minutes', () => {
    assert.equal(backoffMs(1), 30000);
    assert.equal(backoffMs(2), 60000);
    assert.equal(backoffMs(20), 30 * 60000);
  });

  test('enqueue ignores duplicates', () => {
    const item = makeItem({ kind: 'activity', payload: { activity_id: 'abc12345' }, accountId: 'acc', now: 0 });
    assert.equal(enqueue(enqueue([], item), item).length, 1);
  });
});

describe('manifest and data handling', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'extension/manifest.json'), 'utf8'));

  test('requests only the permissions it uses', () => {
    assert.equal(manifest.manifest_version, 3);
    assert.deepEqual(manifest.permissions, ['storage', 'alarms']);
    assert.deepEqual(manifest.host_permissions, ['https://script.google.com/*', 'https://script.googleusercontent.com/*']);
    assert.equal(manifest.content_scripts, undefined, 'no scripts run on Instagram pages');
  });

  test('every file the manifest references exists', () => {
    const refs = [manifest.action.default_popup, manifest.options_ui.page, manifest.background.service_worker,
      ...Object.values(manifest.icons), ...Object.values(manifest.action.default_icon)];
    refs.forEach((r) => assert.ok(fs.existsSync(path.join(root, 'extension', r)), r));
  });

  test('source never touches cookies, passwords or Instagram sessions', () => {
    const files = [];
    const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).forEach((e) => {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p); else if (/\.(js|html)$/.test(e.name)) files.push(p);
    });
    walk(path.join(root, 'extension/src'));
    for (const f of files) {
      const src = fs.readFileSync(f, 'utf8');
      assert.ok(!/chrome\.cookies|document\.cookie|webRequest|sessionid|type="password"[^>]*instagram/i.test(src), f);
    }
  });
});
