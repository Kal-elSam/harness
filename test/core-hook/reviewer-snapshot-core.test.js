// kairo.reviewer-snapshot/v1, core side (S114, S115). The snapshot is built only from the approved strategy and the admission
// contract with its activation record, lives at <HARNESS_HOME || HOME>/.harness/reviewer-snapshots.json, is valid for at most 24
// hours from the moment the core generated it, and is written under a lock so concurrent writers never lose another project's
// entry. Everything runs in scratch HOME, HARNESS_HOME and repositories; no model runs and the real harness home is untouched.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile, readdir, rm, utimes, stat } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { join, dirname } from 'node:path';
import { matrixWorld, BUILDER_TEAM, REVIEWER_TEAM, ACTIVE, initRepo, addWorktree, runCore } from './helpers.js';
import { guardActiveCheckouts } from '../core-hook-t0/guard.js';

guardActiveCheckouts();

const mod = await import(new URL('../../src/global/team/reviewer-snapshot.js', import.meta.url).href);
const store = await import(new URL('../../src/global/team/project-strategy-store.js', import.meta.url).href);
const contractMod = await import(new URL('../../src/global/team/admission-contract.js', import.meta.url).href);
const keyMod = await import(new URL('../../src/global/next/project-key.js', import.meta.url).href);

const { registerRoleAgents } = await import(new URL('../../src/global/team/roles-init.js', import.meta.url).href);
const hookJudge = await import(new URL('../../integrations/claude-code/kairo-router/hooks/reviewer-snapshot.ts', import.meta.url).href);

const DAY = 24 * 3600_000;
const DISABLED = { schema: 'kairo.admission-contract/v1', contract: 1, enabled: false };
const ENABLED_NO_RECORD = { ...ACTIVE, activation: undefined };
const refresh = (w, options = {}) => mod.refreshReviewerSnapshot(w.dirs.harness, w.dirs.project, options);
const snapshotFile = w => mod.reviewerSnapshotPath(w.dirs.harness);
const readEntries = async w => JSON.parse(await readFile(snapshotFile(w), 'utf8')).entries;
const exists = path => stat(path).then(() => true, () => false);

/** Another project in the same harness home, with an approved team and an enabled, effective contract. */
async function addProject(w, name, { contract = ACTIVE, team = REVIEWER_TEAM } = {}) {
  const root = join(w.dirs.root, name);
  await initRepo(root);
  const strategy = { status: 'active', approvedAt: '2026-10-23T10:00:00Z', profileFingerprint: 'fp', projectTeam: team.map(([role, model]) => ({ role, model, assignmentSource: 'recommended' })) };
  await store.writeProjectStrategy(w.dirs.harness, root, strategy);
  const path = contractMod.admissionContractPath(w.dirs.harness, root);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(contract));
  return root;
}

test('the entry carries exactly the specified fields, built from the approved strategy and the activation record', async () => {
  const w = await matrixWorld('snap-fields');
  const at = Date.parse('2026-11-09T12:00:00.000Z');
  const out = await refresh(w, { trigger: 'approval', now: () => at });
  assert.equal(out.action, 'written');
  const entry = (await readEntries(w))[w.projectKey];
  assert.deepEqual(Object.keys(entry).sort(), ['admissionEffective', 'approvalRef', 'expiresAt', 'issuedAt', 'projectKey', 'reviewers', 'roots', 'schema']);
  assert.equal(entry.schema, 'kairo.reviewer-snapshot/v1');
  assert.equal(entry.projectKey, w.projectKey);
  assert.deepEqual(entry.roots, [w.dirs.project]);
  assert.deepEqual(entry.approvalRef, { approvedAt: '2026-10-22T10:00:00Z' });
  assert.deepEqual(entry.reviewers, ['Reviewer', 'kairo-reviewer', 'team-reviewer-codex']);
  assert.equal(entry.admissionEffective, true);
  assert.equal(entry.issuedAt, '2026-11-09T12:00:00.000Z');
  assert.equal(entry.expiresAt, new Date(at + DAY).toISOString(), 'validity is 24 hours from the moment the core generated the evidence');
  assert.equal(JSON.parse(await readFile(snapshotFile(w), 'utf8')).schema, 'kairo.reviewer-snapshot/v1');
});

test('a generated Reviewer name is listed once roles sync registered it, and the hook judges it exactly like kairo-reviewer', async () => {
  const w = await matrixWorld('snap-generated-reviewer');
  const at = Date.parse('2026-11-09T12:00:00.000Z');
  await refresh(w, { trigger: 'approval', now: () => at });
  assert.deepEqual((await readEntries(w))[w.projectKey].reviewers, ['Reviewer', 'kairo-reviewer', 'team-reviewer-codex'], 'not registered: not listed');
  const registered = await registerRoleAgents({ projectRoot: w.dirs.project, entries: [{ role: 'Reviewer', name: 'reviewer', adapterId: 'claude' }], yes: true });
  assert.deepEqual(registered.names, ['reviewer']);
  await refresh(w, { trigger: 'approval', now: () => at });
  assert.deepEqual((await readEntries(w))[w.projectKey].reviewers, ['Reviewer', 'kairo-reviewer', 'reviewer', 'team-reviewer-codex']);
  const text = await readFile(snapshotFile(w), 'utf8');
  const judge = agent => hookJudge.judgeSnapshot(text, { cwd: w.dirs.project, agent, now: at + 1000 });
  assert.equal(judge('reviewer').kind, 'deny');
  assert.deepEqual(judge('reviewer'), judge('kairo-reviewer'));
  assert.equal(judge('builder').kind, 'not_reviewer');
});

test('roots list the toplevel the core resolved plus every linked worktree it can enumerate, never a foreign path', async () => {
  const w = await matrixWorld('snap-roots');
  const linked = addWorktree(w.dirs.project, join(w.dirs.root, 'linked-wt'), 'feature-x');
  await refresh(w, { trigger: 'approval' });
  const roots = (await readEntries(w))[w.projectKey].roots;
  assert.deepEqual(roots, [w.dirs.project, linked].sort());
  // The same project asked from the linked worktree resolves the same key and lists the same roots.
  const fromLinked = await mod.refreshReviewerSnapshot(w.dirs.harness, linked, { trigger: 'route' });
  assert.equal(fromLinked.action, 'unchanged');
});

test('Builder-only team: no reviewers; contract without activation record: admissionEffective false', async () => {
  const w = await matrixWorld('snap-builder', { team: BUILDER_TEAM });
  await refresh(w, { trigger: 'approval' });
  assert.deepEqual((await readEntries(w))[w.projectKey].reviewers, []);
  const w2 = await matrixWorld('snap-norecord');
  await w2.setContract(ENABLED_NO_RECORD);
  await refresh(w2, { trigger: 'enable' });
  assert.equal((await readEntries(w2))[w2.projectKey].admissionEffective, false);
});

test('never written for a project that never enabled admission (no file, or disabled with no entry)', async () => {
  const w = await matrixWorld('snap-never');
  await rm(w.contractPath, { force: true });
  assert.deepEqual({ ...(await refresh(w)), entry: undefined }, { action: 'skipped', reason: 'never_enabled', trigger: 'unspecified', entry: undefined });
  await w.setContract(DISABLED);
  assert.equal((await refresh(w)).action, 'skipped');
  assert.equal(await exists(snapshotFile(w)), false, 'no snapshot file was created');
});

test('explicit disablement invalidates the entry (admissionEffective false, no reviewers); re-enable restores it', async () => {
  const w = await matrixWorld('snap-disable');
  await refresh(w, { trigger: 'enable' });
  await w.setContract(DISABLED);
  assert.equal((await refresh(w, { trigger: 'disable' })).action, 'written');
  const off = (await readEntries(w))[w.projectKey];
  assert.equal(off.admissionEffective, false);
  assert.deepEqual(off.reviewers, []);
  await w.setContract(ACTIVE);
  await refresh(w, { trigger: 'enable' });
  assert.equal((await readEntries(w))[w.projectKey].admissionEffective, true);
});

test('an approval change updates the entry; an unchanged answer leaves the bytes alone (a read or a route never renews the TTL)', async () => {
  const w = await matrixWorld('snap-approval');
  const t0 = Date.parse('2026-11-09T12:00:00.000Z');
  await refresh(w, { trigger: 'approval', now: () => t0 });
  const first = await readFile(snapshotFile(w), 'utf8');
  const again = await refresh(w, { trigger: 'route', now: () => t0 + 3600_000 });
  assert.equal(again.action, 'unchanged');
  assert.equal(await readFile(snapshotFile(w), 'utf8'), first, 'the file is byte-identical: issuedAt and expiresAt did not move');
  // New approval: a Builder-only team has no reviewers.
  await store.writeProjectStrategy(w.dirs.harness, w.dirs.project, { status: 'active', approvedAt: '2026-11-09T13:00:00Z', profileFingerprint: 'fp2',
    projectTeam: BUILDER_TEAM.map(([role, model]) => ({ role, model, assignmentSource: 'recommended' })) });
  const changed = await refresh(w, { trigger: 'approval', now: () => t0 + 2 * 3600_000 });
  assert.equal(changed.action, 'written');
  const entry = (await readEntries(w))[w.projectKey];
  assert.deepEqual(entry.reviewers, []);
  assert.equal(entry.approvalRef.approvedAt, '2026-11-09T13:00:00Z');
  assert.equal(entry.issuedAt, new Date(t0 + 2 * 3600_000).toISOString());
});

test('an expired entry is renewed only by a core write, with a fresh issuedAt; the validity never exceeds 24 hours', async () => {
  const w = await matrixWorld('snap-expiry');
  const t0 = Date.parse('2026-11-09T12:00:00.000Z');
  await refresh(w, { now: () => t0 });
  const renewed = await refresh(w, { trigger: 'route', now: () => t0 + DAY + 1 });
  assert.equal(renewed.action, 'written');
  const entry = (await readEntries(w))[w.projectKey];
  assert.equal(entry.issuedAt, new Date(t0 + DAY + 1).toISOString());
  assert.equal(Date.parse(entry.expiresAt) - Date.parse(entry.issuedAt), DAY);
});

test('other projects\' entries survive a write; expired entries of others are pruned; a corrupt file is replaced by a valid one', async () => {
  const w = await matrixWorld('snap-others');
  const other = await addProject(w, 'other-repo');
  await mod.refreshReviewerSnapshot(w.dirs.harness, other, { trigger: 'approval' });
  await refresh(w, { trigger: 'approval' });
  const entries = await readEntries(w);
  assert.deepEqual(Object.keys(entries).sort(), [w.projectKey, keyMod.projectKeyForPath(other)].sort());
  await writeFile(snapshotFile(w), '{broken');
  assert.equal((await refresh(w, { now: () => Date.now() + 5 })).action, 'written');
  assert.deepEqual(Object.keys(await readEntries(w)), [w.projectKey]);
});

test('an unparseable admission contract writes nothing and leaves an existing entry untouched', async () => {
  const w = await matrixWorld('snap-corrupt-contract');
  await refresh(w, { trigger: 'enable' });
  const before = await readFile(snapshotFile(w), 'utf8');
  await w.setContract('{broken');
  assert.deepEqual({ ...(await refresh(w)) }, { action: 'skipped', reason: 'contract_invalid', trigger: 'unspecified' });
  assert.equal(await readFile(snapshotFile(w), 'utf8'), before);
});

test('concurrent writers: eight processes writing different projects at once lose no entry', async () => {
  const w = await matrixWorld('snap-concurrent');
  const roots = [w.dirs.project];
  for (let i = 0; i < 7; i++) roots.push(await addProject(w, `proj-${i}`));
  const startAt = Date.now() + 1500;
  const url = new URL('../../src/global/team/reviewer-snapshot.js', import.meta.url).href;
  const child = new URL('./reviewer-snapshot-child.mjs', import.meta.url).pathname;
  const results = await Promise.all(roots.map(root => new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [child, url, w.dirs.harness, root, String(startAt), 'approval'], { env: { PATH: process.env.PATH, HOME: w.dirs.home, TMPDIR: w.dirs.tmp } });
    let out = '', err = '';
    proc.stdout.on('data', d => { out += d; });
    proc.stderr.on('data', d => { err += d; });
    proc.on('close', code => code === 0 ? resolve(JSON.parse(out.trim().split('\n').at(-1))) : reject(new Error(`child ${code}: ${err}`)));
  })));
  assert.deepEqual(results.map(r => r.action), Array(8).fill('written'), JSON.stringify(results));
  const entries = await readEntries(w);
  assert.deepEqual(Object.keys(entries).sort(), roots.map(root => keyMod.projectKeyForPath(root)).sort(), 'every project kept its entry');
  assert.equal(await exists(`${snapshotFile(w)}.lock`), false, 'the lock was released');
  assert.deepEqual((await readdir(dirname(snapshotFile(w)))).filter(name => name.includes('.tmp')), [], 'no temp file left behind');
});

test('a stale lock left by a crashed writer is recovered; a live lock is never stolen', async () => {
  const w = await matrixWorld('snap-lock');
  const lock = `${snapshotFile(w)}.lock`;
  await mkdir(lock, { recursive: true });
  await writeFile(join(lock, 'owner'), 'crashed-writer');
  const old = new Date(Date.now() - 60_000);
  await utimes(lock, old, old);
  assert.equal((await refresh(w, { trigger: 'approval' })).action, 'written', 'the stale lock did not block the write');
  assert.equal(await exists(lock), false);
  // A fresh lock of a live writer: the new writer gives up after its wait and writes nothing.
  await rm(snapshotFile(w), { force: true });
  await mkdir(lock, { recursive: true });
  await writeFile(join(lock, 'owner'), 'live-writer');
  const busy = await refresh(w, { trigger: 'route', lockWaitMs: 150 });
  assert.equal(busy.action, 'busy');
  assert.equal(await exists(snapshotFile(w)), false);
  assert.equal(await readFile(join(lock, 'owner'), 'utf8'), 'live-writer', 'the live lock stays untouched');
});

test('a write failure never throws: it is reported and the caller carries on', async () => {
  const w = await matrixWorld('snap-failure');
  await mkdir(snapshotFile(w), { recursive: true });
  const out = await refresh(w, { trigger: 'approval' });
  assert.equal(out.action, 'failed');
});

// ---- triggers wired into the core
test('team approval writes the entry (writeProjectStrategy of an active team in a project with an enabled contract)', async () => {
  const w = await matrixWorld('snap-trigger-approval');
  await store.writeProjectStrategy(w.dirs.harness, w.dirs.project, { status: 'active', approvedAt: '2026-11-09T09:00:00Z', profileFingerprint: 'fp3',
    projectTeam: REVIEWER_TEAM.map(([role, model]) => ({ role, model, assignmentSource: 'recommended' })) });
  const entry = (await readEntries(w))[w.projectKey];
  assert.equal(entry.approvalRef.approvedAt, '2026-11-09T09:00:00Z');
  // A suggested draft is not an approval and writes nothing new.
  const before = await readFile(snapshotFile(w), 'utf8');
  await store.writeProjectStrategy(w.dirs.harness, w.dirs.project, { status: 'suggested', approvedAt: '2026-11-09T10:00:00Z', projectTeam: [] });
  assert.equal(await readFile(snapshotFile(w), 'utf8'), before);
});

test('approving a team in a project that never enabled admission creates no snapshot file', async () => {
  const w = await matrixWorld('snap-trigger-never');
  await rm(w.contractPath, { force: true });
  await store.writeProjectStrategy(w.dirs.harness, w.dirs.project, { status: 'active', approvedAt: '2026-11-09T09:00:00Z', projectTeam: [] });
  assert.equal(await exists(snapshotFile(w)), false);
});

test('admission enable and disable (kairo team admission) write and invalidate the entry', async () => {
  const w = await matrixWorld('snap-trigger-cli');
  await rm(w.contractPath, { force: true });
  const logs = [];
  const deps = { homeDir: w.dirs.harness, resolveRoot: async () => w.dirs.project, isInteractive: () => true, log: line => logs.push(line), error: () => {}, now: () => new Date('2026-11-09T12:00:00.000Z') };
  await contractMod.runAdmissionCli({ admissionAction: 'enable', yes: true, cwd: w.dirs.project }, deps);
  const enabled = (await readEntries(w))[w.projectKey];
  assert.equal(enabled.admissionEffective, false, 'enabled but no activation record yet: configured, not effective');
  assert.deepEqual(enabled.reviewers, ['Reviewer', 'kairo-reviewer', 'team-reviewer-codex']);
  await contractMod.runAdmissionCli({ admissionAction: 'disable', cwd: w.dirs.project }, deps);
  const disabled = (await readEntries(w))[w.projectKey];
  assert.equal(disabled.admissionEffective, false);
  assert.deepEqual(disabled.reviewers, []);
});

const routeCli = (w, agent, extra = []) => runCore(w.dirs, ['team', 'route', '--agent', agent, '--cwd', w.dirs.project, '--json', '--host', 'claude-code', ...extra]);
const negotiate = (w, agent) => w.directive(agent, { agent, originalProvider: 'claude', sessionId: 's1', attemptId: 'attempt-snap-1', attemptKind: 'initial' });

test('a successful negotiated route answer writes the entry once; a repeat leaves the bytes unchanged; a plain route writes nothing', async () => {
  const w = await matrixWorld('snap-trigger-route');
  routeCli(w, 'team-reviewer-codex');
  assert.equal(await exists(snapshotFile(w)), false, 'the legacy route never writes the snapshot');
  const first = negotiate(w, 'team-reviewer-codex');
  assert.equal(first.status, 0, first.stderr);
  const bytes = await readFile(snapshotFile(w), 'utf8');
  const entry = JSON.parse(bytes).entries[w.projectKey];
  assert.equal(entry.admissionEffective, true);
  assert.deepEqual(entry.roots, [w.dirs.project]);
  await new Promise(resolve => setTimeout(resolve, 30));
  negotiate(w, 'team-reviewer-codex');
  assert.equal(await readFile(snapshotFile(w), 'utf8'), bytes, 'a second answer did not renew the validity');
});

test('the snapshot path uses the core home precedence: HARNESS_HOME first, else the home directory', async () => {
  const { resolveHomeDir } = await import(new URL('../../src/global/paths.js', import.meta.url).href);
  assert.equal(mod.reviewerSnapshotPath(resolveHomeDir({ HARNESS_HOME: '/h' })), '/h/.harness/reviewer-snapshots.json');
  assert.equal(mod.reviewerSnapshotPath(resolveHomeDir({})), join(resolveHomeDir({}), '.harness', 'reviewer-snapshots.json'));
});
