// B1: a filesystem write that throws after the apply started goes through the same failed-install report as a
// step that returns a failed receipt. Real permissions in a temporary home, no real credential or network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { describeInstallEffects, installGlobalHarness } from '../src/global/global-installer.js';

const repo = resolve(import.meta.dirname, '..');
const bin = join(repo, 'bin/kairo.js');
const skip = process.platform !== 'win32' && process.getuid?.() !== 0 ? false : 'permission bits are not enforced here (Windows or root)';
const scratch = [];
test.after(async () => {
  for (const dir of scratch) {
    for (const path of ['home/.codex', 'home/.config/opencode', 'home/.codex/AGENTS.md', 'home/.harness', 'home/.harness/history.jsonl', 'home/.harness/components/sdd-core', 'home/.harness/integrations/sdd-core']) {
      await chmod(join(dir, path), path.endsWith('.md') || path.endsWith('.jsonl') ? 0o644 : 0o755).catch(() => {});
    }
    await rm(dir, { recursive: true, force: true });
  }
});

async function world({ hooks = true } = {}) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'kairo-write-failure-')));
  scratch.push(dir);
  const home = join(dir, 'home');
  const project = join(dir, 'project');
  await mkdir(join(home, '.codex'), { recursive: true });
  await mkdir(project, { recursive: true });
  await writeFile(join(home, '.codex/AGENTS.md'), '# my own codex rules\n');
  if (hooks) await writeFile(join(home, '.codex/hooks.json'), '{}\n');
  return { dir, home, project, codex: join(home, '.codex') };
}

function cli(w, args) {
  // The write-failure scenarios must not depend on the live npm registry: pin the latest version, older than any
  // running version, which is the path upgrade takes today while the registry answers with an older release.
  const env = { HOME: w.home, HARNESS_HOME: w.home, PATH: dirOfGit(), NODE_NO_WARNINGS: '1', HARNESS_TEST_LATEST_VERSION: '0.0.1' };
  const run = spawnSync(process.execPath, [bin, ...args], { cwd: w.project, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000 });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr, all: `${run.stdout}\n${run.stderr}` };
}
function dirOfGit() {
  const git = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim();
  return git ? git.replace(/\/git$/, '') : '/usr/bin';
}
const history = async w => {
  const path = join(w.home, '.harness/history.jsonl');
  if (!existsSync(path)) return [];
  return (await readFile(path, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line));
};
const lastJson = text => JSON.parse(text.trim().split('\n').filter(line => line.startsWith('{')).at(-1));

const sha = async path => createHash('sha256').update(await readFile(path)).digest('hex');
const line = (run, prefix) => run.stdout.split('\n').find(entry => entry.startsWith(prefix));

/** A Codex home where hooks.json is created, then writing AGENTS.md fails (a read-only file in a writable directory). */
async function hooksThenAgentsFails() {
  const w = await world({ hooks: false });
  await chmod(join(w.codex, 'AGENTS.md'), 0o444);
  return w;
}
const restore = w => chmod(join(w.codex, 'AGENTS.md'), 0o644);

function assertReport(run, w, command) {
  assert.equal(run.status, 1, run.all);
  assert.match(run.all, command === 'setup' ? /harness setup: failed — managed harness configuration failed: EACCES/ : new RegExp(`${command} failed: managed harness configuration`));
  assert.ok(run.all.includes(join(w.codex, 'AGENTS.md')), `the original error path is kept:\n${run.all}`);
  const applied = line(run, 'Applied: ');
  const notApplied = line(run, 'Not applied: ');
  // hooks.json was created before AGENTS.md failed, and no backup can show a creation: the report names it.
  assert.match(applied, /managed harness configuration \(written: [^)]*\.codex\/hooks\.json/);
  assert.doesNotMatch(applied, /AGENTS\.md/);
  assert.match(notApplied, /managed harness configuration \(failed: EACCES[^)]*not written: [^)]*\.codex\/AGENTS\.md/);
  const backups = line(run, 'Backups taken by this run: ');
  assert.ok(backups && !/none/.test(backups), run.stdout);
  for (const path of backups.slice('Backups taken by this run: '.length).split(', ')) assert.ok(existsSync(path), `backup exists: ${path}`);
  assert.match(run.stdout, /kairo rollback --to .* --apply/);
  assert.match(run.stdout, /After you fix the cause, run kairo setup again/);
}

/** setup, then drift: hooks.json removed (to be created again) and AGENTS.md reset and made read-only. */
async function setupThenDrift(w) {
  assert.equal(cli(w, ['setup', '--yes']).status, 0);
  await unlink(join(w.codex, 'hooks.json'));
  await writeFile(join(w.codex, 'AGENTS.md'), '# my own codex rules\n');
  await chmod(join(w.codex, 'AGENTS.md'), 0o444);
}

test('setup --yes names the file written before the failure and the file that was not written, and converges on retry', { skip }, async () => {
  const w = await hooksThenAgentsFails();
  const run = cli(w, ['setup', '--yes']);
  assertReport(run, w, 'setup');
  assert.match(await readFile(join(w.codex, 'hooks.json'), 'utf8'), /codex-pacing-hook/, 'hooks.json really was written');
  assert.doesNotMatch(run.all, /Setup complete|global configured/);
  assert.deepEqual((await history(w)).map(event => event.action), ['failed']);
  assert.equal(existsSync(join(w.home, '.harness/state.json')), false, 'no installation is recorded');
  await restore(w);
  const again = cli(w, ['setup', '--yes']);
  assert.equal(again.status, 0, again.all);
});

test('setup --yes --json carries the failure fields and keeps the existing ones', { skip }, async () => {
  const w = await hooksThenAgentsFails();
  const run = cli(w, ['setup', '--yes', '--json']);
  await restore(w);
  assert.equal(run.status, 1, run.all);
  const report = lastJson(run.stdout);
  assert.equal(report.ok, false);
  assert.equal(report.status, 'failed');
  assert.equal(report.exitCode, 1);
  assert.match(JSON.stringify(report.failed), /managed harness configuration/);
  assert.match(report.applied.join('\n'), /written: [^)]*\.codex\/hooks\.json/);
  assert.match(report.notApplied.join('\n'), /not written: [^)]*\.codex\/AGENTS\.md/);
  assert.ok(report.backups.length > 0, JSON.stringify(report));
  assert.ok(report.recovery.length > 0, JSON.stringify(report));
});

test('upgrade --yes names the file written before the failure, keeps the state file and converges on retry', { skip }, async () => {
  const w = await world();
  await setupThenDrift(w);
  const before = await sha(join(w.home, '.harness/state.json'));
  const run = cli(w, ['upgrade', '--yes']);
  assertReport(run, w, 'upgrade');
  assert.doesNotMatch(run.all, /Applied upgrade/);
  assert.equal(await sha(join(w.home, '.harness/state.json')), before, 'the prior state file is unchanged');
  assert.equal((await history(w)).at(-1).action, 'failed');
  await restore(w);
  const again = cli(w, ['upgrade', '--yes']);
  assert.equal(again.status, 0, again.all);
});

test('sync --yes names the file written before the failure, keeps the state file and converges on retry', { skip }, async () => {
  const w = await world();
  await setupThenDrift(w);
  const before = await sha(join(w.home, '.harness/state.json'));
  const run = cli(w, ['sync', '--yes']);
  assertReport(run, w, 'sync');
  assert.equal(await sha(join(w.home, '.harness/state.json')), before, 'the prior state file is unchanged');
  assert.equal((await history(w)).at(-1).action, 'failed');
  await restore(w);
  const again = cli(w, ['sync', '--yes']);
  assert.equal(again.status, 0, again.all);
});

test('a component write that throws part way names the component files already written', { skip }, async () => {
  const w = await world();
  const blocked = join(w.home, '.harness/components/sdd-core');
  await mkdir(blocked, { recursive: true });
  await chmod(blocked, 0o555);
  const run = cli(w, ['setup', '--yes', '--components', 'orchestrator,sdd-core']);
  await chmod(blocked, 0o755);
  assert.equal(run.status, 1, run.all);
  assert.match(run.all, /EACCES/);
  const applied = line(run, 'Applied: ');
  assert.match(applied, /component files \(written: components\/orchestrator\//);
  assert.notEqual(applied, 'Applied: nothing');
  assert.match(line(run, 'Not applied: '), /component files \(failed: EACCES/);
  assert.match(line(run, 'Not applied: '), /managed harness configuration \(not written\)/);
  assert.equal(existsSync(join(w.home, '.harness/components/orchestrator')), true);
});

test('a state file write that throws names the managed state as not written and the rest as applied', { skip }, async () => {
  const w = await world();
  assert.equal(cli(w, ['setup', '--yes']).status, 0);
  const before = await sha(join(w.home, '.harness/state.json'));
  await chmod(join(w.home, '.harness/state.json'), 0o444);
  const run = cli(w, ['upgrade', '--yes']);
  await chmod(join(w.home, '.harness/state.json'), 0o644);
  assert.equal(run.status, 1, run.all);
  assert.match(line(run, 'Not applied: '), /managed state \(failed: EACCES[^)]*not written: \.harness\/state\.json/);
  assert.match(line(run, 'Applied: '), /managed harness configuration \(\d+ file\(s\) written/);
  assert.equal(await sha(join(w.home, '.harness/state.json')), before);
});

test('a history write that fails does not hide the failure report', { skip }, async () => {
  const w = await world();
  await setupThenDrift(w);
  await chmod(join(w.home, '.harness/history.jsonl'), 0o444);
  const run = cli(w, ['upgrade', '--yes']);
  assertReport(run, w, 'upgrade');
  assert.match(run.stdout, /The history entry could not be written: .*EACCES/);
});

test('an SDD receipt write that fails becomes the SDD step failure of the report', { skip }, async () => {
  const w = await world();
  const receipts = join(w.home, '.harness/integrations/sdd-core');
  await mkdir(receipts, { recursive: true });
  await chmod(receipts, 0o555);
  const run = cli(w, ['setup', '--yes', '--components', 'orchestrator,sdd-core']);
  await chmod(receipts, 0o755);
  assert.equal(run.status, 1, run.all);
  assert.match(run.all, /SDD skills (failed|partial): [^\n]*SDD receipt could not be written: [^\n]*EACCES/);
  assert.match(line(run, 'Not applied: '), /SDD skills \(/);
  assert.match(run.stdout, /Backups taken by this run:/);
});

test('a state write that changes the file before it throws is reported as possibly partial', { skip }, async () => {
  // In process, with the real installer. The only simulated part is the failure itself: `writeFile` is replaced for
  // the state file by a version that writes the first half of the text and then throws ENOSPC, the way a full disk
  // truncates a direct write. Every other write is the real one. The patch is removed in the finally block.
  const w = await world();
  const options = { packageRoot: repo, packageName: '@kal-elsam/kairo-runtime', cliVersion: '0.0.0', homeDir: w.home, agents: ['codex'] };
  await installGlobalHarness(options);
  const statePath = join(w.home, '.harness/state.json');
  const before = await readFile(statePath, 'utf8');
  const original = fsPromises.writeFile;
  fsPromises.writeFile = async (path, data, ...rest) => {
    if (String(path) !== statePath) return original(path, data, ...rest);
    await original(path, String(data).slice(0, Math.floor(String(data).length / 2)), ...rest);
    throw Object.assign(new Error(`ENOSPC: no space left on device, write '${path}'`), { code: 'ENOSPC', path });
  };
  syncBuiltinESMExports();
  let result;
  try { result = await installGlobalHarness({ ...options, cliVersion: '0.0.1' }); } finally {
    fsPromises.writeFile = original;
    syncBuiltinESMExports();
  }
  assert.notEqual(await readFile(statePath, 'utf8'), before, 'the state file really changed before the failure');
  assert.equal(result.integrations.writeState.targets[0].state, 'possibly partial');
  const { applied, notApplied } = describeInstallEffects(result);
  assert.match(applied.join('\n'), /managed state \(possibly partial, content not verified: \.harness\/state\.json\)/);
  assert.doesNotMatch(notApplied.join('\n'), /not written: \.harness\/state\.json/);
});

test('an existing empty hooks.json that is unchanged after the failure is reported as not written', { skip }, async () => {
  const w = await world({ hooks: false });
  await writeFile(join(w.codex, 'hooks.json'), '');
  await chmod(w.codex, 0o555);
  const run = cli(w, ['setup', '--yes']);
  await chmod(w.codex, 0o755);
  assert.equal(run.status, 1, run.all);
  assert.equal(await readFile(join(w.codex, 'hooks.json'), 'utf8'), '');
  assert.match(line(run, 'Not applied: '), /not written: [^)]*\.codex\/hooks\.json/);
  assert.doesNotMatch(line(run, 'Applied: '), /possibly partial/);
});

test('setup --yes with a failed history write prints the report first, then the history line, and JSON carries historyError', { skip }, async () => {
  const unwritableHistory = async () => {
    const w = await hooksThenAgentsFails();
    await mkdir(join(w.home, '.harness'), { recursive: true });
    await writeFile(join(w.home, '.harness/history.jsonl'), '');
    await chmod(join(w.home, '.harness/history.jsonl'), 0o444);
    return w;
  };
  const w = await unwritableHistory();
  const human = cli(w, ['setup', '--yes']);
  await restore(w);
  const w2 = await unwritableHistory();
  const json = cli(w2, ['setup', '--yes', '--json']);
  await restore(w2);
  assert.equal(human.status, 1, human.all);
  const lines = human.all.split('\n');
  const report = lines.findIndex(entry => entry.startsWith('Not applied: '));
  const recovery = lines.findIndex(entry => entry.startsWith('After you fix the cause'));
  const history = lines.findIndex(entry => entry.startsWith('The history entry could not be written: '));
  assert.ok(report >= 0 && recovery > report && history > recovery, `report, recovery, then history line:\n${human.all}`);
  assert.equal(json.status, 1, json.all);
  const body = lastJson(json.stdout);
  assert.equal(body.status, 'failed');
  assert.match(body.historyError, /EACCES/);
  assert.match(body.applied.join('\n'), /written: [^)]*\.codex\/hooks\.json/);
});

/**
 * A set-up home where Codex only needs its hook file (missing, so the run creates it; AGENTS.md stays identical) and
 * OpenCode then fails: its plugin directory cannot be created because the parent is read-only.
 */
async function hookOnlyThenOpenCodeFails() {
  const w = await world();
  await mkdir(join(w.home, '.config/opencode'), { recursive: true });
  assert.equal(cli(w, ['setup', '--yes']).status, 0);
  await unlink(join(w.codex, 'hooks.json'));
  await rm(join(w.home, '.config/opencode/plugins'), { recursive: true, force: true });
  await chmod(join(w.home, '.config/opencode'), 0o555);
  w.agentsHash = await sha(join(w.codex, 'AGENTS.md'));
  return w;
}
const reopen = w => chmod(join(w.home, '.config/opencode'), 0o755);

function assertHookOnlyReport(run, w) {
  assert.equal(run.status, 1, run.all);
  const applied = line(run, 'Applied: ');
  const notApplied = line(run, 'Not applied: ');
  assert.match(applied, /managed harness configuration \(written: [^)]*\.codex\/hooks\.json/);
  assert.doesNotMatch(applied, /\.codex\/AGENTS\.md/);
  assert.match(notApplied, /not written: [^)]*\.config\/opencode\/plugins\/kairo-pacing\.js/);
}

test('upgrade --yes lists only the files an earlier adapter really wrote', { skip }, async () => {
  const w = await hookOnlyThenOpenCodeFails();
  const run = cli(w, ['upgrade', '--yes']);
  await reopen(w);
  assertHookOnlyReport(run, w);
  assert.equal(await sha(join(w.codex, 'AGENTS.md')), w.agentsHash, 'AGENTS.md was not changed');
  assert.match(await readFile(join(w.codex, 'hooks.json'), 'utf8'), /codex-pacing-hook/);
});

test('sync --yes lists only the files an earlier adapter really wrote', { skip }, async () => {
  const w = await hookOnlyThenOpenCodeFails();
  const run = cli(w, ['sync', '--yes']);
  await reopen(w);
  assertHookOnlyReport(run, w);
  assert.equal(await sha(join(w.codex, 'AGENTS.md')), w.agentsHash);
});

test('upgrade --yes --json carries the same applied and not applied entries', { skip }, async () => {
  const w = await hookOnlyThenOpenCodeFails();
  const run = cli(w, ['upgrade', '--yes', '--json']);
  await reopen(w);
  assert.equal(run.status, 1, run.all);
  const body = lastJson(run.stdout);
  assert.match(body.applied.join('\n'), /written: [^)]*\.codex\/hooks\.json/);
  assert.doesNotMatch(body.applied.join('\n'), /\.codex\/AGENTS\.md/);
  assert.match(body.notApplied.join('\n'), /not written: [^)]*\.config\/opencode\/plugins\/kairo-pacing\.js/);
});

test('setup --yes on a set-up home lists only the files an earlier adapter really wrote', { skip }, async () => {
  const w = await hookOnlyThenOpenCodeFails();
  const run = cli(w, ['setup', '--yes']);
  await reopen(w);
  assertHookOnlyReport(run, w);
  assert.equal(await sha(join(w.codex, 'AGENTS.md')), w.agentsHash);
});

test('a usage error before any write is unchanged', { skip }, async () => {
  const w = await world();
  const run = cli(w, ['upgrade', '--yes', '--dry-run']);
  assert.notEqual(run.status, 0);
  assert.match(run.all, /Use either --dry-run or --yes, not both\./);
  assert.doesNotMatch(run.all, /failed: managed/);
});
