// T4.1 coordinated activation: the activation record is written only by the core, only when every relevant consumer reports
// kairo.launch-directive/v1 support, and only on top of an enabled contract. Real bin/kairo.js, scratch HOME and HARNESS_HOME only:
// nothing here activates a real project, and no model runs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { matrixWorld, V1, runCore } from './helpers.js';
import { guardActiveCheckouts } from '../core-hook-t0/guard.js';
import { readReviewerSnapshots, reviewerSnapshotPath } from '../../src/global/team/reviewer-snapshot.js';
import { evaluateActivationGate, KNOWN_CONSUMERS } from '../../src/global/team/admission-contract.js';

guardActiveCheckouts();

const ENABLED = { schema: 'kairo.admission-contract/v1', contract: 1, enabled: true, activatedAt: '2026-11-06T00:00:00.000Z', coreCommit: 'fixture', pluginVersion: 'fixture' };
const activate = (w, ...extra) => runCore(w.dirs, ['team', 'admission', 'activate', '--cwd', w.dirs.project, '--json', ...extra]);
const status = w => runCore(w.dirs, ['team', 'admission', 'status', '--cwd', w.dirs.project, '--json', '--launch-protocol', V1]).json;
const fileOf = async w => JSON.parse(await readFile(w.contractPath, 'utf8'));
const snapshotEntry = async w => (await readReviewerSnapshots(w.dirs.harness)).entries?.[w.projectKey];

test('the gate passes only when every relevant consumer reports the protocol', () => {
  const all = Object.fromEntries(KNOWN_CONSUMERS.map(name => [name, [V1]]));
  assert.deepEqual(evaluateActivationGate(all), { pass: true, pending: [] });
  assert.deepEqual(evaluateActivationGate({ ...all, hook: [] }), { pass: false, pending: ['hook'] });
  assert.deepEqual(evaluateActivationGate({ ...all, hook: ['kairo.launch-directive/v9'] }), { pass: false, pending: ['hook'] });
  assert.deepEqual(evaluateActivationGate({}), { pass: false, pending: [...KNOWN_CONSUMERS] });
  assert.deepEqual(evaluateActivationGate(undefined), { pass: false, pending: [...KNOWN_CONSUMERS] });
});

test('a configured contract is not effective until the gate passes; then the record and the snapshot show it', async () => {
  const w = await matrixWorld('t4-act-pass');
  await w.setContract(ENABLED);
  assert.equal(status(w).effective, false, 'configured, not effective');
  const before = await fileOf(w);
  const ran = activate(w, '--hook-protocol', V1);
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.json.effective, true);
  const after = await fileOf(w);
  assert.deepEqual(after.activation.protocolVersions, [V1]);
  assert.deepEqual([...after.activation.consumers].sort(), ['hook', 'service-route', 'team-exec']);
  for (const key of Object.keys(before)) assert.deepEqual(after[key], before[key], `the v1 field ${key} is untouched`);
  assert.equal(status(w).effective, true);
  assert.equal((await snapshotEntry(w))?.admissionEffective, true, 'the known-reviewer snapshot follows the activation');
});

test('the hook declaration is required: without it nothing becomes effective, the pending consumer is named and the exit code is 1', async () => {
  const w = await matrixWorld('t4-act-pending');
  await w.setContract(ENABLED);
  const ran = activate(w);
  assert.equal(ran.status, 1);
  assert.equal(ran.json.effective, false);
  assert.deepEqual(ran.json.pendingConsumers, ['hook']);
  assert.equal((await fileOf(w)).activation, undefined);
  assert.equal(status(w).effective, false);
  const unsupported = activate(w, '--hook-protocol', 'kairo.launch-directive/v9');
  assert.equal(unsupported.status, 1);
  assert.equal((await fileOf(w)).activation, undefined);
});

test('a gate that stops passing clears an existing record, and activation never enables a contract', async () => {
  const w = await matrixWorld('t4-act-clear');
  await w.setContract(ENABLED);
  assert.equal(activate(w, '--hook-protocol', V1).status, 0);
  assert.equal(status(w).effective, true);
  const cleared = activate(w);
  assert.equal(cleared.status, 1);
  assert.equal((await fileOf(w)).activation, undefined, 'the stale record is removed');
  assert.equal((await fileOf(w)).enabled, true, 'the contract itself is unchanged');
  assert.equal(status(w).effective, false);
  for (const contract of [{ ...ENABLED, enabled: false }, '{not json', null]) {
    const x = await matrixWorld('t4-act-not-enabled');
    if (contract !== null) await x.setContract(contract); else { const { rm } = await import('node:fs/promises'); await rm(x.contractPath, { force: true }); }
    const ranX = activate(x, '--hook-protocol', V1);
    assert.equal(ranX.status, 1, `contract ${typeof contract === 'string' ? 'corrupt' : contract?.enabled === false ? 'disabled' : 'absent'}`);
    const text = await readFile(x.contractPath, 'utf8').catch(() => null);
    assert.equal(text === null ? null : (JSON.parse(text.startsWith('{not') ? '{}' : text).activation), text === null ? null : undefined, 'nothing was written');
  }
});

test('disable restores legacy and drops the record; ledger and trace history are kept', async () => {
  const w = await matrixWorld('t4-act-disable');
  await w.setContract(ENABLED);
  assert.equal(activate(w, '--hook-protocol', V1).status, 0);
  await w.writer('codex', 'sol');
  const ledgerBefore = await readFile(w.ledgerPath, 'utf8');
  const ran = runCore(w.dirs, ['team', 'admission', 'disable', '--cwd', w.dirs.project, '--json']);
  assert.equal(ran.status, 0, ran.stderr);
  const file = await fileOf(w);
  assert.equal(file.enabled, false);
  assert.equal(file.activation, undefined);
  assert.equal(status(w).effective, false);
  assert.equal(await readFile(w.ledgerPath, 'utf8'), ledgerBefore, 'history is preserved');
  assert.equal((await snapshotEntry(w))?.admissionEffective, false);
  assert.ok(reviewerSnapshotPath(w.dirs.harness));
});
