import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHarness } from './harness.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const SAMPLE = fs.readFileSync(path.join(here, '../fixtures/usernames-sample.csv'), 'utf8');
const plain = (v) => JSON.parse(JSON.stringify(v)); // values from the vm realm

function setup() {
  const h = createHarness();
  h.g.setupSheets_();
  const alex = h.g.addOperator_('Alex');
  const bri = h.g.addOperator_('Bri');
  return { h, alex, bri };
}

describe('CSV extraction', () => {
  test('skips the "login" header, BOM and blank lines; normalizes and de-duplicates', () => {
    const { h } = setup();
    const r = plain(h.g.extractUsernamesFromCsv_(SAMPLE, {}));
    assert.equal(r.headerSkipped, true);
    assert.equal(r.columnName, 'login');
    assert.deepEqual(r.usernames, ['sample.user1', 'sample_user_2', 'sample.user3', 'sample_user4', 'sample_user_5']);
    assert.deepEqual(r.duplicatesInFile, ['sample.user1']);
    assert.deepEqual(r.invalid.map((x) => x.line), [7, 8]);
  });

  test('handles CRLF, quotes and a username column that is not first', () => {
    const { h } = setup();
    const csv = 'full name,"Username",followers\r\n"Doe, Jane",jane.doe,10\r\nJohn,"@John_Smith",5\r\n';
    const r = plain(h.g.extractUsernamesFromCsv_(csv, {}));
    assert.equal(r.column, 2);
    assert.deepEqual(r.usernames, ['jane.doe', 'john_smith']);
  });

  test('without a header, the first row is data', () => {
    const { h } = setup();
    assert.deepEqual(plain(h.g.extractUsernamesFromCsv_('alpha\nbravo\n', {})).usernames, ['alpha', 'bravo']);
    // Forcing "has header" skips the first row even if it isn't a known header name.
    assert.deepEqual(plain(h.g.extractUsernamesFromCsv_('alpha\nbravo\n', { hasHeader: true })).usernames, ['bravo']);
    // And unticking the box keeps "login" as data (it is a valid username).
    assert.deepEqual(plain(h.g.extractUsernamesFromCsv_('login\nbravo\n', { hasHeader: false })).usernames, ['login', 'bravo']);
  });

  test('empty file gives an empty result; huge input is refused', () => {
    const { h } = setup();
    assert.equal(h.g.extractUsernamesFromCsv_('', {}).usernames.length, 0);
    assert.throws(() => h.g.extractUsernamesFromCsv_('a\n'.repeat(20002), { hasHeader: false }), /more than 20000 rows/);
  });
});

describe('import into InstagramAccounts', () => {
  test('adds every new username for the chosen operator in one write', () => {
    const { h, alex } = setup();
    const sheet = h.sheet('InstagramAccounts');
    const writesBefore = sheet.writes;
    const res = plain(h.g.importCsv(SAMPLE, { tab: 'InstagramAccounts', operatorId: alex.operator_id }));
    assert.equal(res.ok, true, res.error);
    assert.equal(res.data.written, 5);
    assert.equal(sheet.writes - writesBefore, 1, 'batched append');
    const rows = h.rows('InstagramAccounts');
    assert.deepEqual(rows.map((r) => r.username), ['sample.user1', 'sample_user_2', 'sample.user3', 'sample_user4', 'sample_user_5']);
    rows.forEach((r) => {
      assert.equal(r.operator_id, alex.operator_id);
      assert.equal(r.status, 'ACTIVE');
      assert.match(r.account_id, /^acc_[a-f0-9]{16}$/);
    });
    assert.equal(h.lockState.held, false);
  });

  test('imported accounts work with the extension API', () => {
    const { h, alex } = setup();
    h.g.importCsv(SAMPLE, { tab: 'InstagramAccounts', operatorId: alex.operator_id });
    const state = h.client(alex)('getState').data;
    assert.equal(state.accounts.length, 5);
  });

  test('re-importing the same file adds nothing', () => {
    const { h, alex } = setup();
    h.g.importCsv(SAMPLE, { tab: 'InstagramAccounts', operatorId: alex.operator_id });
    const again = plain(h.g.importCsv(SAMPLE, { tab: 'InstagramAccounts', operatorId: alex.operator_id })).data;
    assert.equal(again.written, 0);
    assert.equal(again.alreadyThere, 5);
    assert.equal(h.rows('InstagramAccounts').length, 5);
  });

  test('skips accounts another operator already registered; reactivates removed ones', () => {
    const { h, alex, bri } = setup();
    const briClient = h.client(bri);
    briClient('registerAccount', { username: 'sample_user_2' });
    const alexClient = h.client(alex);
    const acc = alexClient('registerAccount', { username: 'sample.user3' }).data.account;
    alexClient('updateAccount', { account_id: acc.account_id, status: 'REMOVED' });
    const res = plain(h.g.importCsv(SAMPLE, { tab: 'InstagramAccounts', operatorId: alex.operator_id })).data;
    assert.equal(res.otherOwner, 1);
    assert.deepEqual(res.sampleOtherOwner, ['sample_user_2']);
    assert.equal(res.written, 4);
    const rows = h.rows('InstagramAccounts');
    assert.equal(rows.filter((r) => r.username === 'sample.user3').length, 1, 'reactivated, not duplicated');
    assert.equal(rows.find((r) => r.username === 'sample.user3').status, 'ACTIVE');
  });

  test('requires an active operator', () => {
    const { h, alex } = setup();
    assert.match(plain(h.g.importCsv(SAMPLE, { tab: 'InstagramAccounts' })).error, /Choose which operator/);
    h.g.setOperatorStatus_(alex.operator_id, 'DISABLED');
    assert.match(plain(h.g.importCsv(SAMPLE, { tab: 'InstagramAccounts', operatorId: alex.operator_id })).error, /disabled/);
    assert.equal(h.rows('InstagramAccounts').length, 0);
  });

  test('preview reports counts and writes nothing', () => {
    const { h, alex } = setup();
    const p = plain(h.g.previewCsvImport(SAMPLE, { tab: 'InstagramAccounts', operatorId: alex.operator_id })).data;
    assert.equal(p.toAdd, 5);
    assert.equal(p.duplicatesInFile, 1);
    assert.equal(p.invalid, 2);
    assert.equal(p.sampleAdd[0], 'sample.user1');
    assert.equal(h.rows('InstagramAccounts').length, 0);
  });
});

describe('import into Targets', () => {
  test('adds PENDING targets that the extension can claim, skipping existing ones', () => {
    const { h, alex } = setup();
    h.addTargets(['sample_user4']);
    const res = plain(h.g.importCsv(SAMPLE, { tab: 'Targets' })).data;
    assert.equal(res.written, 4);
    assert.equal(res.alreadyThere, 1);
    const rows = h.rows('Targets');
    assert.equal(rows.length, 5);
    assert.ok(rows.slice(1).every((r) => r.status === 'PENDING' && /^tgt_/.test(r.target_id)));
    const c = h.client(alex);
    const acc = c('registerAccount', { username: 'mugen.alex' }).data.account;
    assert.equal(c('claimNext', { account_id: acc.account_id }).data.target.username, 'sample_user4');
  });

  test('rejects unknown tabs', () => {
    const { h } = setup();
    assert.match(plain(h.g.importCsv(SAMPLE, { tab: 'Operators' })).error, /must be one of/);
  });
});
