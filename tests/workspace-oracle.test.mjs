import test from 'node:test';
import assert from 'node:assert/strict';
import {WorkspaceOracle} from './workspace-oracle.mjs';

test('split opens a single right pane and keeps the chosen pane after confirmed close', () => {
  const workspace = new WorkspaceOracle(['A']);
  assert.equal(workspace.splitWith('B'), true);
  assert.equal(workspace.activeId, 'B');
  assert.equal(workspace.splitWith('C'), false);
  assert.deepEqual(workspace.visible(), ['A', 'B']);
  assert.equal(workspace.setActive('A'), true);
  assert.equal(workspace.otherId(workspace.activeId), 'B');
  assert.equal(workspace.removeConfirmed('B'), true);
  assert.deepEqual(workspace.visible(), ['A']);
  assert.equal(workspace.split, false);
  assert.deepEqual(workspace.checkInvariants(), []);
});

test('pane snapshots contain only their own metadata and waiting count', () => {
  const workspace = new WorkspaceOracle(['A', 'B'], ['C', 'D']);
  workspace.update('B', {title: 'secret\u202e.hwp', dirty: true, encrypted: true, ready: true});
  assert.equal(workspace.snapshot('B').title, 'secret .hwp');
  assert.equal(workspace.snapshot('A').title, '새 문서');
  assert.equal(workspace.snapshot('B').encrypted, true);
  assert.equal(workspace.snapshot('A').encrypted, false);
  assert.equal(workspace.snapshot('A').pendingRecovery, 2);
  assert.equal(workspace.setActive('C'), false);
  assert.equal(workspace.update('D', {title: 'no'}), false);
});

test('waiting recovery changes only after a confirmed replacement and preserves the other pane', () => {
  const workspace = new WorkspaceOracle(['A', 'B'], ['C', 'D', 'E']);
  workspace.setActive('B');
  assert.equal(workspace.removeConfirmed('B', 'X'), false);
  assert.deepEqual(workspace.waiting, ['C', 'D', 'E']);
  assert.equal(workspace.removeConfirmed('B', 'D'), true);
  assert.equal(workspace.activeId, 'D');
  assert.deepEqual(workspace.visible(), ['A', 'D']);
  assert.deepEqual(workspace.waiting, ['C', 'E']);
  assert.deepEqual(workspace.checkInvariants(), []);
});
