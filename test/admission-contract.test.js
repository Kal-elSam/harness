import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { launchLedgerPath } from '../src/global/team/launch-ledger.js';
import {
  admissionContractPath, readAdmissionContract, resolveAdmissionState, runAdmissionCli,
} from '../src/global/team/admission-contract.js';

async function fixture(t) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'kairo-admission-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'project'), home = join(base, 'home');
  await mkdir(root, { recursive: true }); await mkdir(home, { recursive: true });
  const spawn = spawnSync('git', ['init', '-q', root]);
  assert.equal(spawn.status, 0);
  const path = admissionContractPath(home, root);
  const write = async value => { await mkdir(dirname(path), { recursive: true }); await writeFile(path, typeof value === 'string' ? value : JSON.stringify(value)); };
  const valid = (extra = {}) => ({ schema: 'kairo.admission-contract/v1', contract: 1, enabled: true,
    activatedAt: '2026-11-06T00:00:00.000Z', coreCommit: 'abc', pluginVersion: '0.8.0', ...extra });
  const cli = (...args) => spawnSync(process.execPath, [resolve('bin/kairo.js'), 'team', 'admission', ...args, '--cwd', root],
    { encoding: 'utf8', env: { ...process.env, HARNESS_HOME: home } });
  // In-process run with an injectable terminal check: spawned children have no TTY, so this is the only way to apply enable.
  const run = async (options, { tty = true, stdinTty = tty, stdoutTty = tty } = {}) => {
    const out = [], errors = [];
    const saved = process.exitCode; process.exitCode = undefined;
    const result = await runAdmissionCli({ cwd: root, ...options }, { homeDir: home, resolveRoot: async () => root, log: line => out.push(line), error: line => errors.push(line),
      isInteractive: () => stdinTty && stdoutTty });
    const exitCode = process.exitCode ?? 0; process.exitCode = saved;
    return { result, out, errors, exitCode };
  };
  return { base, root, home, path, write, valid, cli, run };
}

test('the file sits beside the launch ledger and an absent file is inactive', async t => {
  const f = await fixture(t);
  assert.equal(f.path, join(dirname(launchLedgerPath(f.home, f.root)), 'admission-contract.json'));
  assert.deepEqual(await readAdmissionContract(f.home, f.root), { state: 'inactive', reason: 'absent' });
});

test('a valid file with enabled false is inactive and distinct from absent', async t => {
  const f = await fixture(t);
  await f.write(f.valid({ enabled: false }));
  const read = await readAdmissionContract(f.home, f.root);
  assert.equal(read.state, 'inactive'); assert.equal(read.reason, 'disabled');
});

test('a valid enabled file is active and exposes its records', async t => {
  const f = await fixture(t);
  await f.write(f.valid());
  const read = await readAdmissionContract(f.home, f.root);
  assert.equal(read.state, 'active'); assert.equal(read.reason, 'enabled');
  assert.equal(read.coreCommit, 'abc'); assert.equal(read.pluginVersion, '0.8.0');
});

test('corrupt, unreadable, unknown schema and unknown contract are invalid', async t => {
  const f = await fixture(t);
  for (const [content, reason] of [
    ['{not json', 'corrupt'], ['[]', 'corrupt'], [f.valid({ enabled: 'yes' }), 'corrupt'],
    [f.valid({ schema: 'other/v9' }), 'unknown_schema'], [f.valid({ contract: 2 }), 'unknown_contract'],
  ]) {
    await f.write(content);
    assert.deepEqual(await readAdmissionContract(f.home, f.root), { state: 'invalid', reason }, reason);
  }
  await rm(f.path, { force: true }); await mkdir(f.path);
  assert.deepEqual(await readAdmissionContract(f.home, f.root), { state: 'invalid', reason: 'unreadable' });
});

test('the flag alone and the file alone stay inactive; both are required', async t => {
  const f = await fixture(t);
  assert.equal((await resolveAdmissionState(f.home, f.root, { declared: true })).state, 'inactive');
  await f.write(f.valid());
  assert.equal((await resolveAdmissionState(f.home, f.root, { declared: false })).state, 'inactive');
  assert.equal((await resolveAdmissionState(f.home, f.root, {})).reason, 'capability_not_declared');
  assert.equal((await resolveAdmissionState(f.home, f.root, { declared: true })).state, 'active');
  await f.write('{broken');
  assert.deepEqual(await resolveAdmissionState(f.home, f.root, { declared: true }), { state: 'invalid', reason: 'corrupt' });
});

test('an environment variable never activates the contract', async t => {
  const f = await fixture(t);
  const saved = process.env.KAIRO_ADMISSION_CONTRACT; process.env.KAIRO_ADMISSION_CONTRACT = '1';
  t.after(() => { if (saved === undefined) delete process.env.KAIRO_ADMISSION_CONTRACT; else process.env.KAIRO_ADMISSION_CONTRACT = saved; });
  assert.equal((await resolveAdmissionState(f.home, f.root, { declared: true })).state, 'inactive');
});

test('admission enable previews without --yes, then records provenance with --yes in an interactive terminal', async t => {
  const f = await fixture(t);
  const preview = f.cli('enable', '--json');
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(JSON.parse(preview.stdout).applied, false);
  await assert.rejects(readFile(f.path), { code: 'ENOENT' });
  const applied = await f.run({ admissionAction: 'enable', yes: true, json: true });
  assert.deepEqual([applied.exitCode, applied.errors], [0, []]);
  const file = JSON.parse(await readFile(f.path, 'utf8'));
  assert.equal(file.schema, 'kairo.admission-contract/v1'); assert.equal(file.contract, 1); assert.equal(file.enabled, true);
  assert.ok(Number.isFinite(Date.parse(file.activatedAt))); assert.match(file.coreCommit, /^[0-9a-f]{40}$|^unknown$/);
  assert.match(file.pluginVersion, /^\d+\.\d+\.\d+/);
  assert.equal((await readAdmissionContract(f.home, f.root)).state, 'active');
});

test('admission disable is the rollback without a terminal and status reports every state', async t => {
  const f = await fixture(t);
  const status = () => JSON.parse(f.cli('status', '--json').stdout);
  assert.deepEqual([status().state, status().reason], ['inactive', 'absent']);
  assert.equal((await f.run({ admissionAction: 'enable', yes: true })).exitCode, 0);
  assert.deepEqual([status().state, status().reason], ['active', 'enabled']);
  // The spawned child has no TTY on stdin or stdout, and rollback still works.
  assert.equal(f.cli('disable').status, 0);
  assert.deepEqual([status().state, status().reason], ['inactive', 'disabled']);
  await f.write('{broken');
  const broken = f.cli('status', '--json');
  assert.deepEqual([JSON.parse(broken.stdout).state, JSON.parse(broken.stdout).reason], ['invalid', 'corrupt']);
  assert.match(broken.stderr, /invalid/i);
});

test('admission enable --yes needs an interactive terminal on stdin and stdout and writes nothing otherwise', async t => {
  const f = await fixture(t);
  // The real CLI as a spawned child (no TTY): refused with an explicit message, nothing written, nothing on stdout.
  const refused = f.cli('enable', '--yes', '--json');
  assert.notEqual(refused.status, 0);
  assert.equal(refused.stdout, '');
  assert.match(refused.stderr, /own terminal/i);
  assert.match(refused.stderr, /prevents accidents/i);
  await assert.rejects(readFile(f.path), { code: 'ENOENT' });
  // Each stream is required on its own.
  for (const flags of [{ stdinTty: false, stdoutTty: true }, { stdinTty: true, stdoutTty: false }, { tty: false }]) {
    const ran = await f.run({ admissionAction: 'enable', yes: true }, flags);
    assert.equal(ran.exitCode, 1, JSON.stringify(flags)); assert.equal(ran.result, null);
    assert.deepEqual(ran.out, []);
    assert.match(ran.errors.join('\n'), /own terminal/i);
    await assert.rejects(readFile(f.path), { code: 'ENOENT' });
  }
  // The preview never needs a terminal, so it stays available to any caller.
  const preview = await f.run({ admissionAction: 'enable', json: true }, { tty: false });
  assert.deepEqual([preview.exitCode, JSON.parse(preview.out[0]).applied], [0, false]);
  // A refusal over an existing active file leaves it untouched.
  await f.write(f.valid());
  const before = await readFile(f.path, 'utf8');
  assert.equal((await f.run({ admissionAction: 'enable', yes: true }, { tty: false })).exitCode, 1);
  assert.equal(await readFile(f.path, 'utf8'), before);
});

test('the TTY check is stated as accident prevention, not a barrier, in help and docs', async () => {
  const help = spawnSync(process.execPath, [resolve('bin/kairo.js'), 'help'], { encoding: 'utf8' }).stdout;
  assert.match(help, /enable needs --yes and an interactive terminal/);
  assert.match(help, /prevents accidents/);
  assert.match(help, /not a barrier against processes under the same user/);
  const docs = (await readFile(resolve('docs/cli-reference.md'), 'utf8')).replace(/\s+/g, ' ');
  assert.match(docs, /prevents accidents/);
  assert.match(docs, /not a barrier against processes under the same user/);
});

test('admission rejects an unknown action', async t => {
  const f = await fixture(t);
  const ran = f.cli('frobnicate');
  assert.notEqual(ran.status, 0);
});

test('help documents every new command and option', () => {
  const help = spawnSync(process.execPath, [resolve('bin/kairo.js'), 'help'], { encoding: 'utf8' }).stdout;
  for (const text of ['team task open --title TEXT', 'team task-state --task-id ID', 'team admission enable [--yes]|disable|status',
    '--task-id ID --admission-contract 1', '[--execution-id ID]', 'excludedProviders', 'WAIT_FOR_INDEPENDENT_REVIEW']) assert.ok(help.includes(text), text);
});
