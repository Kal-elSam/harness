// MA30-A: the ledger rows of a launch through the acknowledged manual seat carry two additive markers written by the core. Every other row
// keeps the exact shape it had, and an old ledger file stays readable.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendLaunchRecord, appendOutcomeRecord, readOutcomeRecords, launchLedgerPath, isOperationalLedgerRow } from '../src/global/team/launch-ledger.js';

const EXEC = '11111111-1111-4111-8111-111111111111';
const NOW = Date.parse('2026-11-11T12:00:00.000Z');
async function world(t) {
  const root = await mkdtemp(join(tmpdir(), 'kairo-ledger-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'home'), project = join(root, 'project');
  await mkdir(project, { recursive: true });
  return { home, project };
}
const rows = async (w) => (await readFile(launchLedgerPath(w.home, w.project), 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line));
const base = { role: 'Reviewer', agent: 'team-reviewer-codex', adapterId: 'codex', modelId: 'sol', executionId: EXEC };

test('a launch and its outcome without markers keep exactly the row shape they always had, for every launch class', async t => {
  for (const launchClass of [undefined, 'evidence', 'operational', 'continuity']) {
    const w = await world(t);
    await appendLaunchRecord(w.home, w.project, { ...base, ...(launchClass ? { launchClass } : {}) }, { now: () => NOW });
    await appendOutcomeRecord(w.home, w.project, { ...base, status: 'completed' }, { now: () => NOW });
    const [launch, outcome] = await rows(w);
    assert.deepEqual(Object.keys(launch), ['at', 'role', 'agent', 'adapterId', 'modelId', 'source', 'taskId', 'taskIdStatus', 'executionId', ...(launchClass ? ['launchClass'] : [])], String(launchClass));
    assert.deepEqual(Object.keys(outcome), ['at', 'role', 'agent', 'adapterId', 'modelId', 'source', 'taskId', 'taskIdStatus', 'executionId', 'status'], String(launchClass));
    assert.equal('override' in launch || 'capabilityUsed' in launch, false, String(launchClass));
    assert.equal('override' in outcome || 'capabilityUsed' in outcome, false, String(launchClass));
  }
});

test('the markers are written only for override true together with capabilityUsed unverified, on the launch row and inherited by its outcome rows', async t => {
  const w = await world(t);
  await appendLaunchRecord(w.home, w.project, { ...base, launchClass: 'operational', override: true, capabilityUsed: 'unverified' }, { now: () => NOW });
  await appendOutcomeRecord(w.home, w.project, { ...base, status: 'completed' }, { now: () => NOW });
  const [launch, outcome] = await rows(w);
  assert.deepEqual([launch.override, launch.capabilityUsed, outcome.override, outcome.capabilityUsed], [true, 'unverified', true, 'unverified']);
  assert.equal(isOperationalLedgerRow(launch), true);
  for (const forged of [{ override: true }, { capabilityUsed: 'unverified' }, { override: 'true', capabilityUsed: 'unverified' }, { override: true, capabilityUsed: 'verified' }]) {
    const other = await world(t);
    await appendLaunchRecord(other.home, other.project, { ...base, ...forged }, { now: () => NOW });
    const [row] = await rows(other);
    assert.equal('override' in row || 'capabilityUsed' in row, false, JSON.stringify(forged));
  }
});

test('an outcome never takes markers from a launch of another execution, and an old ledger file stays readable next to new rows', async t => {
  const w = await world(t);
  const old = { at: new Date(NOW - 1000).toISOString(), role: 'Reviewer', agent: 'team-reviewer-codex', adapterId: 'codex', modelId: 'sol', source: 'launch', taskIdStatus: 'absent', taskId: null, executionId: EXEC };
  await mkdir(join(launchLedgerPath(w.home, w.project), '..'), { recursive: true });
  await writeFile(launchLedgerPath(w.home, w.project), JSON.stringify(old) + '\n');
  const other = '22222222-2222-4222-8222-222222222222';
  await appendLaunchRecord(w.home, w.project, { ...base, executionId: other, launchClass: 'operational', override: true, capabilityUsed: 'unverified' }, { now: () => NOW });
  await appendOutcomeRecord(w.home, w.project, { ...base, status: 'completed' }, { now: () => NOW });
  const all = await rows(w);
  assert.equal(all.length, 3);
  assert.deepEqual(all[0], old);
  assert.equal('override' in all[2], false, 'the outcome of the old, unmarked launch stays unmarked');
});

test('S23: an outcome keeps its consumption next to status and reason, and nothing else about the row changes', async t => {
  const w = await world(t);
  await appendLaunchRecord(w.home, w.project, base, { now: () => NOW });
  await appendOutcomeRecord(w.home, w.project, { ...base, status: 'failed', reason: 'timeout', consumption: { tokens: 123 } }, { now: () => NOW });
  const [, outcome] = await rows(w);
  assert.deepEqual(Object.keys(outcome), ['at', 'role', 'agent', 'adapterId', 'modelId', 'source', 'taskId', 'taskIdStatus', 'executionId', 'status', 'reason', 'consumption']);
  assert.deepEqual(outcome.consumption, { tokens: 123 });
  assert.deepEqual((await readOutcomeRecords(w.home, w.project))[0].consumption, { tokens: 123 });
});

test('S23: a missing or malformed consumption adds nothing, and an old record without it reads the same', async t => {
  const w = await world(t);
  await appendLaunchRecord(w.home, w.project, base, { now: () => NOW });
  for (const consumption of [undefined, null, 7, 'x', [1]]) {
    await appendOutcomeRecord(w.home, w.project, { ...base, status: 'completed', consumption }, { now: () => NOW });
  }
  assert.equal((await rows(w)).slice(1).some(row => 'consumption' in row), false);
  const before = await readOutcomeRecords(w.home, w.project);
  assert.ok(before.length >= 1 && before.every(row => !('consumption' in row)));
});
