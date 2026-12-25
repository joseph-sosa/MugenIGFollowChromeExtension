import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from './harness.js';

function setup() {
  const h = createHarness();
  h.g.setupSheets_();
  const alex = h.client(h.g.addOperator_('Alex'));
  const acc = alex('registerAccount', { username: 'mugenvip1' }).data.account;
  h.addTargets(['p1', 'p2', 'p3', 'p4', 'p5', 'p6']);
  h.g.checkTargets_();
  const finish = (status) => {
    h.advanceMinutes(1);
    const t = alex('claimNext', { account_id: acc.account_id }).data.target;
    const r = alex('updateStatus', { target_id: t.target_id, account_id: acc.account_id, status, activity_id: crypto.randomUUID() });
    assert.equal(r.ok, true);
    return t.username;
  };
  return { h, alex, acc, finish, names: () => h.rows('Targets').map((t) => t.username) };
}

describe('sort targets by most recent', () => {
  test('finished targets go on top newest first; the waiting order, and who is next, do not change', () => {
    const { h, finish, names } = setup();
    finish('FOLLOWED'); finish('SKIPPED'); finish('FOLLOWED');
    const before = h.rows('Targets');
    assert.equal(h.g.sortTargetsByRecent_(), 3);
    assert.deepEqual(names(), ['p3', 'p2', 'p1', 'p4', 'p5', 'p6']);
    const byName = (rows) => Object.fromEntries(rows.map((r) => [r.username, r]));
    assert.deepEqual(byName(h.rows('Targets')), byName(before), 'every row kept intact');
    assert.equal(finish('FOLLOWED'), 'p4', 'same person next as without the sort');
    h.g.sortTargetsByRecent_();
    assert.deepEqual(names(), ['p4', 'p3', 'p2', 'p1', 'p5', 'p6']);
  });

  test('extra columns travel with their row and the temporary column is gone afterwards', () => {
    const { h, finish } = setup();
    finish('FOLLOWED'); finish('FOLLOWED');
    const s = h.sheet('Targets');
    const col = s.data[0].length;
    s.data[0][col] = 'my notes';
    s.data[1][col] = 'note for p1';
    h.g.sortTargetsByRecent_();
    assert.equal(h.rows('Targets').find((t) => t.username === 'p1')['my notes'], 'note for p1');
    assert.equal(s.getLastColumn(), col + 1);
  });

  test('a claim taken before a sort can still be saved after it', () => {
    const { h, alex, acc, finish } = setup();
    finish('FOLLOWED');
    const open = alex('claimNext', { account_id: acc.account_id }).data.target;
    h.g.sortTargetsByRecent_();
    const r = alex('updateStatus', { target_id: open.target_id, account_id: acc.account_id, status: 'FOLLOWED', activity_id: crypto.randomUUID() });
    assert.equal(r.data.targetUpdated, true);
    assert.deepEqual(h.rows('Targets').filter((t) => t.status === 'FOLLOWED').map((t) => t.username).sort(), ['p1', 'p2']);
  });

  test('nothing finished: nothing moves. A filter in the way: clear message, no leftovers', () => {
    const { h, finish, names } = setup();
    assert.equal(h.g.sortTargetsByRecent_(), 0);
    finish('FOLLOWED'); finish('FOLLOWED');
    const s = h.sheet('Targets');
    const width = s.getLastColumn();
    s.filtered = true;
    assert.throws(() => h.g.sortTargetsByRecent_(), /remove it/);
    assert.deepEqual(names(), ['p1', 'p2', 'p3', 'p4', 'p5', 'p6']);
    assert.equal(s.getLastColumn(), width);
    assert.equal(h.lockState.held, false);
  });

  test('every locked write is flushed before the lock opens', () => {
    const { h, finish } = setup();
    h.lockState.flushedWhileHeld = false;
    finish('FOLLOWED');
    assert.equal(h.lockState.flushedWhileHeld, true);
  });
});
