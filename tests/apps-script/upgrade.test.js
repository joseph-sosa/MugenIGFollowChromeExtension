import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHarness } from './harness.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/** A sheet exactly as the previous release left it (ids everywhere, no name columns). */
function oldSheet() {
  const h = createHarness();
  const ops = h.spreadsheet.insertSheet('Operators');
  ops.data.push(['operator_id', 'operator_name', 'status', 'created_at', 'updated_at']);
  ops.data.push(['op_0123456789abcdef', 'Sarah', 'ACTIVE', '', '']);
  const acc = h.spreadsheet.insertSheet('InstagramAccounts');
  acc.data.push(['account_id', 'operator_id', 'username', 'status', 'created_at', 'updated_at']);
  acc.data.push(['acc_1111111111111111', 'op_0123456789abcdef', 'nknknk', 'ACTIVE', '', '']);
  const tg = h.spreadsheet.insertSheet('Targets');
  tg.data.push(['target_id', 'username', 'status', 'claimed_by', 'claimed_at', 'claim_expires_at', 'updated_at']);
  tg.data.push(['tgt_2222222222222222', 'dj_nova', 'PENDING', '', '', '', '']);
  const log = h.spreadsheet.insertSheet('ActivityLog');
  log.data.push(['activity_id', 'operator_id', 'account_id', 'target_id', 'activity_type', 'activity_status', 'created_at', 'notes']);
  const token = h.g.issueOperatorToken_('op_0123456789abcdef');
  return { h, op: { operator_id: 'op_0123456789abcdef', token } };
}

describe('automatic sheet upgrade', () => {
  test('the first API request after a deploy upgrades an old sheet, then works normally', () => {
    const { h, op } = oldSheet();
    assert.equal(h.props.get('SCHEMA_VERSION'), undefined);
    const c = h.client(op);
    const state = c('getState');
    assert.equal(state.ok, true, JSON.stringify(state.error));
    assert.equal(h.props.get('SCHEMA_VERSION'), '3');
    assert.equal(h.rows('InstagramAccounts')[0].operator, 'Sarah');
    assert.equal(h.rows('Targets')[0].assigned_account, 'nknknk');
    const t = c('claimNext', { account_id: 'acc_1111111111111111' });
    assert.equal(t.data.target.username, 'dj_nova');
    assert.equal(h.rows('Targets')[0].claimed_by, 'Sarah');
  });

  test('an unauthenticated request does not trigger the upgrade', () => {
    const { h } = oldSheet();
    h.post({ action: 'getState', operatorId: 'op_0123456789abcdef', token: 'x'.repeat(64) });
    assert.equal(h.props.get('SCHEMA_VERSION'), undefined);
  });

  test('once upgraded, requests skip the upgrade (no extra writes)', () => {
    const { h, op } = oldSheet();
    const c = h.client(op);
    c('getState');
    const writes = () => [...h.spreadsheet.sheets.values()].reduce((n, s) => n + s.writes, 0);
    const before = writes();
    c('getState');
    c('getState');
    assert.equal(writes(), before);
  });

  test('opening the sheet upgrades it too, even if building the menu fails', () => {
    const { h } = oldSheet();
    try { h.g.onOpen(); } catch { /* no SpreadsheetApp.getUi() in tests */ }
    assert.equal(h.props.get('SCHEMA_VERSION'), '3');
  });
});

describe('npm run deploy safety checks', () => {
  test('refuses to run without apps-script/.clasp.json and explains what to do', () => {
    const r = spawnSync(process.execPath, ['scripts/deploy.js', '--skip-tests'], { cwd: root, encoding: 'utf8', env: { ...process.env, clasp_config_project: '' } });
    if (r.status === 0) return; // a configured developer machine; nothing to check here
    assert.match(r.stderr, /\.clasp\.json|deployment\.json/);
  });
});
