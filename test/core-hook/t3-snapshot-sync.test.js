// T3.0 (S116): enabling or disabling admission updates or invalidates the reviewer snapshot as part of that successful
// operation, never through a later query, and a failed update never extends the previous validity. Scratch only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { matrixWorld } from './helpers.js';
import { guardActiveCheckouts } from '../core-hook-t0/guard.js';

guardActiveCheckouts();

const snap = await import(new URL('../../src/global/team/reviewer-snapshot.js', import.meta.url).href);
const contractMod = await import(new URL('../../src/global/team/admission-contract.js', import.meta.url).href);

const entryOf = async w => JSON.parse(await readFile(snap.reviewerSnapshotPath(w.dirs.harness), 'utf8')).entries[w.projectKey];
const cli = (w, action, extra = {}, options = {}) => {
  const logs = [], errors = [];
  const deps = { homeDir: w.dirs.harness, resolveRoot: async () => w.dirs.project, isInteractive: () => true, log: line => logs.push(line), error: line => errors.push(line),
    now: () => new Date('2026-11-09T12:00:00.000Z'), ...extra };
  return contractMod.runAdmissionCli({ admissionAction: action, cwd: w.dirs.project, json: true, ...options }, deps).then(result => ({ result, logs, errors }));
};

test('disable invalidates the entry inside the same successful operation: no later query is needed', async t => {
  const w = await matrixWorld('t3-0-sync');
  await snap.refreshReviewerSnapshot(w.dirs.harness, w.dirs.project, { trigger: 'approval' });
  assert.equal((await entryOf(w)).admissionEffective, true);
  process.exitCode = 0;
  const { result } = await cli(w, 'disable');
  assert.equal(result.applied, true);
  assert.equal(result.snapshot?.action, 'written', 'the CLI result states what happened to the snapshot');
  assert.equal(process.exitCode ?? 0, 0);
  const entry = await entryOf(w);
  assert.equal(entry.admissionEffective, false);
  assert.deepEqual(entry.reviewers, []);
});

test('a failed disable-time invalidation is reported (exit 1, structured) and never extends the previous validity', async t => {
  const w = await matrixWorld('t3-0-busy');
  const at = Date.parse('2026-11-09T11:00:00.000Z');
  await snap.refreshReviewerSnapshot(w.dirs.harness, w.dirs.project, { trigger: 'approval', now: () => at });
  const before = await entryOf(w);
  assert.equal(before.admissionEffective, true);
  // Another writer holds the snapshot lock, so the invalidation cannot be written.
  await mkdir(`${snap.reviewerSnapshotPath(w.dirs.harness)}.lock`, { recursive: true });
  t.after(() => rm(`${snap.reviewerSnapshotPath(w.dirs.harness)}.lock`, { recursive: true, force: true }));
  process.exitCode = 0;
  const { result, errors } = await cli(w, 'disable', { snapshotOptions: { lockWaitMs: 50 } });
  const code = process.exitCode; process.exitCode = 0;
  assert.equal(code, 1, 'the operation does not report plain success when the snapshot could not be invalidated');
  assert.equal(result.applied, true, 'the contract disablement itself is the rollback and stays applied');
  assert.equal(result.snapshot.action, 'busy');
  assert.equal(result.snapshot.invalidated, false);
  assert.match(errors.join('\n'), /snapshot/i);
  const after = await entryOf(w);
  assert.equal(after.expiresAt, before.expiresAt, 'the previous validity is not extended');
  assert.equal(after.issuedAt, before.issuedAt);
});

test('a failed enable-time update is reported the same way and writes no entry', async t => {
  const w = await matrixWorld('t3-0-enable-busy');
  await rm(w.contractPath, { force: true });
  await mkdir(`${snap.reviewerSnapshotPath(w.dirs.harness)}.lock`, { recursive: true });
  t.after(() => rm(`${snap.reviewerSnapshotPath(w.dirs.harness)}.lock`, { recursive: true, force: true }));
  process.exitCode = 0;
  const { result } = await cli(w, 'enable', { snapshotOptions: { lockWaitMs: 50 } }, { yes: true });
  const code = process.exitCode; process.exitCode = 0;
  assert.equal(code, 1);
  assert.equal(result.snapshot.action, 'busy');
  await assert.rejects(readFile(snap.reviewerSnapshotPath(w.dirs.harness), 'utf8'), { code: 'ENOENT' });
});

test('disable on a project whose contract file vanished still invalidates an existing entry', async () => {
  const w = await matrixWorld('t3-0-absent');
  await snap.refreshReviewerSnapshot(w.dirs.harness, w.dirs.project, { trigger: 'approval' });
  await rm(w.contractPath, { force: true });
  process.exitCode = 0;
  const { result } = await cli(w, 'disable');
  assert.equal(result.applied, false);
  assert.equal(result.snapshot.action, 'written');
  assert.equal((await entryOf(w)).admissionEffective, false);
});
