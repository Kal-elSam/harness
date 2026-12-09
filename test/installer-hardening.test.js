// Release hardening of the installer: a symbolic link is never overwritten or followed (A), and a failed nested
// receipt makes the whole run fail (B). Every test uses a temporary home (HOME and HARNESS_HOME), a stubbed PATH
// and no real credential or network; assertions compare what is on disk, not only what is printed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { chmod, link, lstat, mkdir, mkdtemp, open, readFile, readdir, readlink, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createFakeRunner } from './helpers/fake-connection-runner.js';
import { createProviderConnections } from '../src/global/provider-connections/service.js';
import { runGlobalSetup } from '../src/global/global-cli.js';
import { runHarnessSetup } from '../src/global/setup.js';
import { runSetupBootstrap } from '../src/global/team/setup-bootstrap.js';
import { collectInstallFailures, installGlobalHarness, installRecoveryLines } from '../src/global/global-installer.js';
import * as componentInstaller from '../src/global/component-installer.js';
import { buildStatusReport } from '../src/global/status.js';
import { buildControlPlaneJson } from '../src/global/json-output.js';
import { runHarnessSync } from '../src/global/sync.js';
import { runHarnessUpgrade } from '../src/global/upgrade.js';
import { blockedBeforeWrite } from '../src/global/global-installer.js';
import { harnessHomePaths } from '../src/global/paths.js';

const { installComponentAssets } = componentInstaller;
const repo = resolve(import.meta.dirname, '..');
const bin = join(repo, 'bin/kairo.js');
const manifest = JSON.parse(await readFile(join(repo, 'package.json'), 'utf8'));
const POSIX = process.platform !== 'win32';
const skipWindows = POSIX ? false : 'symbolic links and mode bits are not portable on Windows';
const skipUnlessEnforced = POSIX && process.getuid?.() !== 0 ? false : 'permission bits are not enforced here (Windows or root)';
const RESOLUTION = /remove or replace the link with a regular file or directory, then run kairo setup again/;
const SUCCESS = /Setup complete|harness setup: done|global configured|Stored the Artificial/;
const scratch = [];
const base = await realpath(await mkdtemp(join(tmpdir(), 'kairo-hardening-')));
scratch.push(base);

const stubBin = join(base, 'bin');
await mkdir(stubBin, { recursive: true });
const git = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim();
const mkfifo = spawnSync('which', ['mkfifo'], { encoding: 'utf8' }).stdout.trim();
await writeFile(join(stubBin, 'git'), `#!/bin/sh\nexec '${git}' "$@"\n`);
await chmod(join(stubBin, 'git'), 0o755);
process.env.PATH = stubBin;
for (const name of ['ARTIFICIAL_ANALYSIS_API_KEY', 'OPENROUTER_API_KEY', 'OPENCODE_API_KEY', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'CURSOR_API_KEY']) delete process.env[name];
globalThis.fetch = async () => { throw new Error('network blocked'); };
test.after(() => Promise.all(scratch.map(dir => rm(dir, { recursive: true, force: true }))));

// ------------------------------------------------------------------ helpers

/** Signature of every path under the roots, links not followed. */
async function tree(roots) {
  const out = new Map();
  const walk = async dir => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const info = await lstat(path);
      if (info.isSymbolicLink()) out.set(path, `l:${await readlink(path)}`);
      else if (info.isDirectory()) { out.set(path, 'd'); await walk(path); } else out.set(path, `f:${createHash('sha256').update(await readFile(path)).digest('hex')}`);
    }
  };
  for (const root of roots) await walk(root);
  return out;
}

async function world({ codex = true } = {}) {
  const dir = await realpath(await mkdtemp(join(base, 'w-')));
  const home = join(dir, 'home');
  const project = join(dir, 'project');
  const extra = join(dir, 'mine');
  for (const path of [home, project, extra]) await mkdir(path, { recursive: true });
  if (codex) await mkdir(join(home, '.codex'), { recursive: true });
  return { dir, home, project, extra, harness: join(home, '.harness'), components: join(home, '.harness/components') };
}

const cliEnv = w => ({ HOME: w.home, HARNESS_HOME: w.home, PATH: stubBin, NODE_NO_WARNINGS: '1' });
// sdd-core is optional: the fixtures that exercise SDD files select it explicitly, as the product expects.
const withSddSelected = args => (['setup', 'install'].includes(args[0]) && !args.includes('--components') ? [...args, '--components', 'orchestrator,sdd-core'] : args);
function cli(w, args, extraEnv = {}) {
  return cliPlain(w, withSddSelected(args), extraEnv);
}
function cliPlain(w, args, extraEnv = {}) {
  const run = spawnSync(process.execPath, [bin, ...args], { cwd: w.project, env: { ...cliEnv(w), ...extraEnv }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000 });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr, all: `${run.stdout}\n${run.stderr}` };
}
const lastJson = text => JSON.parse(text.trim().split('\n').filter(line => line.startsWith('{')).at(-1));

async function history(w) {
  const file = join(w.harness, 'history.jsonl');
  if (!existsSync(file)) return [];
  return (await readFile(file, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line));
}
const setupEvents = async w => (await history(w)).filter(event => event.command === 'setup');
const hasState = w => existsSync(join(w.harness, 'state.json'));

/** The guided flow in-process, with injected prompts and stubbed detection. */
async function guided(w, { answers = [], setupHarness = null } = {}) {
  const queue = [...answers];
  const asked = [];
  const createPrompt = () => {
    const prompt = async question => {
      asked.push(question);
      return queue.length ? queue.shift() : (/Apply these changes/.test(question) ? 'y' : 'n');
    };
    prompt.close = async () => {};
    return prompt;
  };
  const runner = createFakeRunner({ 'codex --version': { stdout: 'codex-cli 0.5.0' }, 'codex login status': { stdout: 'Logged in using ChatGPT' } });
  const lines = [];
  const errors = [];
  const log = console.log;
  const error = console.error;
  console.log = (...args) => lines.push(args.join(' '));
  console.error = (...args) => errors.push(args.join(' '));
  process.env.HARNESS_HOME = w.home;
  process.env.HOME = w.home;
  process.exitCode = 0;
  try {
    await runSetupBootstrap({
      cwd: w.project, adapters: null, components: ['orchestrator', 'sdd-core'], noDefaultComponents: false, dryRun: false, yes: false, confirm: false,
      preflight: true, preflightExplicit: false, yesExplicit: false, confirmExplicit: false, json: false, interactive: true, simple: false, analyst: null
    }, {
      setupHarness: setupHarness ?? (opts => runGlobalSetup(opts, manifest, repo)),
      shouldRunClaudeSetup: () => false,
      setupClaudeKit: async () => {},
      packageRoot: repo, manifest, createPrompt,
      readKey: async () => { throw new Error('must not read a key'); },
      fetchImpl: async () => { throw new Error('network must not be called'); },
      env: { PATH: stubBin },
      detect: {
        findExecutable: name => (name === 'codex' ? '/stub/bin/codex' : null),
        createConnections: options => createProviderConnections({ ...options, runner, statusTimeoutMs: 50 })
      }
    });
  } finally { console.log = log; console.error = error; }
  const exitCode = process.exitCode ?? 0;
  process.exitCode = 0;
  return { text: lines.join('\n'), errors: errors.join('\n'), exitCode, asked };
}

// ------------------------------------------------------------------ A: symbolic links

const ORCH = 'orchestrator/orchestrator.md';
/** One kind of link under the Kairo home components directory, with the bytes that must survive. */
async function linkFixture(kind) {
  const w = await world();
  const asset = join(w.components, ORCH);
  let link;
  let targetFile = null;
  let content = null;
  if (kind === 'file-outside') {
    link = asset; targetFile = join(w.extra, 'my-own-rules.md'); content = '# my own rules, not a Kairo file\n';
    await mkdir(dirname(asset), { recursive: true });
    await writeFile(targetFile, content);
    await symlink(targetFile, link);
  } else if (kind === 'directory-outside') {
    link = join(w.components, 'orchestrator'); targetFile = join(w.extra, 'my-orchestrator', 'orchestrator.md'); content = '# my own directory\n';
    await mkdir(w.components, { recursive: true });
    await mkdir(dirname(targetFile), { recursive: true });
    await writeFile(targetFile, content);
    await symlink(dirname(targetFile), link);
  } else if (kind === 'components-root') {
    link = w.components; targetFile = join(w.extra, 'my-components', 'orchestrator', 'orchestrator.md'); content = '# my own components directory\n';
    await mkdir(w.harness, { recursive: true });
    await mkdir(dirname(targetFile), { recursive: true });
    await writeFile(targetFile, content);
    await symlink(join(w.extra, 'my-components'), link);
  } else if (kind === 'file-inside') {
    link = asset; targetFile = join(w.harness, 'keep-me.md'); content = '# a file of mine inside the Kairo home\n';
    await mkdir(dirname(asset), { recursive: true });
    await writeFile(targetFile, content);
    await symlink(targetFile, link);
  } else {
    link = asset; targetFile = join(w.extra, 'not-there.md');
    await mkdir(dirname(asset), { recursive: true });
    await symlink(targetFile, link);
  }
  const linkText = await readlink(link);
  return { w, link, linkText, targetFile, content, before: await tree([w.extra, w.home]) };
}

/** What must hold after any run that met the link: link, target bytes and its neighbors exactly as they were. */
async function assertLinkIntact(fixture) {
  const { w, link, linkText, targetFile, content, before } = fixture;
  assert.ok((await lstat(link)).isSymbolicLink(), 'the link is still a link');
  assert.equal(await readlink(link), linkText, 'the link text did not change');
  if (content === null) assert.equal(existsSync(targetFile), false, 'a link that points to nothing is not created through');
  else assert.equal(await readFile(targetFile, 'utf8'), content, 'the bytes of the target are identical');
  const after = await tree([w.extra, w.home]);
  // Nothing at all was added, changed or removed anywhere in the home (the preflight stops the run before any write).
  assert.deepEqual([...after.keys()].sort(), [...before.keys()].sort(), 'the home has exactly the same paths as before the run');
  for (const [path, signature] of before) assert.equal(after.get(path), signature, `unchanged: ${path}`);
  const temp = /kairo-backup|\.tmp|\.bak|\.new$|~$|\.swp$/;
  for (const path of after.keys()) {
    if (before.has(path)) continue;
    assert.ok(!temp.test(basename(path)), `no backup or temp file: ${path}`);
    assert.ok(!path.startsWith(`${w.extra}/`), `nothing new beside the target outside the Kairo home: ${path}`);
    assert.ok(!path.startsWith(`${link}/`), `nothing created through the link: ${path}`);
    assert.ok(dirname(path) !== dirname(link) || dirname(link) === w.components, `nothing new next to the link: ${path}`);
  }
}

function assertLinkFailure(run, fixture) {
  assert.notEqual(run.status, 0, run.all);
  assert.ok(run.all.includes(fixture.link), `the diagnostic names the link path:\n${run.all}`);
  assert.match(run.all, /orchestrator/);
  assert.match(run.all, RESOLUTION);
  assert.doesNotMatch(run.all, SUCCESS);
  assert.ok(!run.all.includes(fixture.content ?? 'no-content'), 'the content of the target is never printed');
}

for (const kind of ['file-outside', 'directory-outside', 'components-root', 'file-inside', 'dangling']) {
  test(`A1 plain setup with the yes flag leaves a component ${kind} link and its target untouched and fails naming the link`, { skip: skipWindows }, async () => {
    const fixture = await linkFixture(kind);
    const run = cli(fixture.w, ['setup', '--yes']);
    assertLinkFailure(run, fixture);
    await assertLinkIntact(fixture);
    assert.match(run.stdout, /Applied: nothing/);
    assert.match(run.stdout, /Not applied: [^\n]*component files \(not installed: orchestrator, sdd-core\)/);
    assert.match(run.all, /No file was written by this run, not even for components without a link/);
    // The preflight stops the run before any write: not even a history line, and never a recorded installation.
    assert.deepEqual(await setupEvents(fixture.w), []);
    assert.equal(hasState(fixture.w), false, 'no successful installation is recorded in the state');
  });
}

test('A2 the guided flow with an explicit yes stops at the link, fails and leaves link and target untouched', { skip: skipWindows }, async () => {
  const fixture = await linkFixture('file-outside');
  const run = await guided(fixture.w, { answers: ['codex'] });
  assert.equal(run.exitCode, 1, run.errors + run.text);
  assert.ok(`${run.text}\n${run.errors}`.includes(fixture.link), 'the diagnostic names the link path');
  assert.match(`${run.text}\n${run.errors}`, RESOLUTION);
  assert.match(run.errors, /harness setup: failed — component files failed/);
  assert.doesNotMatch(run.text, /Step 4 of 4|Setup complete|harness setup: done/);
  assert.match(run.text, /Will not be written \(conflict/);
  assert.match(run.text, /Applied: nothing/);
  assert.match(run.text, /Not applied: [^\n]*component files \(not installed: orchestrator, sdd-core\)/);
  await assertLinkIntact(fixture);
  assert.equal(hasState(fixture.w), false);
  assert.deepEqual(await setupEvents(fixture.w), []);
});

test('A3 the explicit-adapter path leaves the link and its target untouched and fails naming the link', { skip: skipWindows }, async () => {
  const fixture = await linkFixture('file-outside');
  const run = cli(fixture.w, ['setup', '--adapters', 'codex', '--yes']);
  assertLinkFailure(run, fixture);
  await assertLinkIntact(fixture);
  assert.match(run.stdout, /Applied: nothing/);
  assert.match(run.stdout, /Not applied: [^\n]*component files \(not installed: orchestrator, sdd-core\)/);
  assert.deepEqual(await setupEvents(fixture.w), []);
  assert.equal(hasState(fixture.w), false);
});

test('A4 a component with no link is not installed in a run that has a conflict: nothing is written and the output says so', { skip: skipWindows }, async () => {
  const fixture = await linkFixture('file-outside');
  const run = cli(fixture.w, ['setup', '--yes']);
  assert.notEqual(run.status, 0);
  assert.equal(existsSync(join(fixture.w.components, 'sdd-core')), false, 'the component without a link was not written either');
  assert.match(run.stdout, /Applied: nothing/);
  assert.match(run.stdout, /Not applied: [^\n]*component files \(not installed: orchestrator, sdd-core\)/);
  assert.match(run.all, /not even for components without a link/);
  await assertLinkIntact(fixture);
});

test('A5 after the link is replaced with a regular file a second run succeeds and records success', { skip: skipWindows }, async () => {
  const fixture = await linkFixture('file-outside');
  const failed = cliPlain(fixture.w, ['setup', '--yes']);
  assert.notEqual(failed.status, 0);
  await rm(fixture.link);
  await writeFile(fixture.link, 'a regular file now\n');
  const targetBefore = await readFile(fixture.targetFile, 'utf8');
  const run = cliPlain(fixture.w, ['setup', '--yes']);
  assert.equal(run.status, 0, run.all);
  assert.match(run.stdout, /harness setup: done/);
  assert.equal(await readFile(fixture.targetFile, 'utf8'), targetBefore, 'the former target is not touched');
  assert.ok(!(await lstat(fixture.link)).isSymbolicLink());
  assert.equal(hasState(fixture.w), true);
  assert.deepEqual((await setupEvents(fixture.w)).map(event => event.action), ['applied']);
});

test('A6 the installer reports the conflict in its result, writes no state and never writes at or through the link (also in a dry run)', { skip: skipWindows }, async () => {
  const fixture = await linkFixture('directory-outside');
  const { w } = fixture;
  const options = { packageRoot: repo, packageName: manifest.name, cliVersion: manifest.version, homeDir: w.home, components: ['orchestrator', 'sdd-core'] };
  const dry = await installGlobalHarness({ ...options, agents: ['codex'], dryRun: true });
  assert.equal(dry.integrations.components.status, 'failed');
  await assertLinkIntact(fixture);
  const result = await installGlobalHarness({ ...options, agents: ['codex'] });
  const step = result.integrations.components;
  assert.equal(step.status, 'failed');
  assert.deepEqual(step.conflicts.map(({ component, path }) => ({ component, path })), [{ component: 'orchestrator', path: fixture.link }]);
  assert.deepEqual(step.installed, []);
  assert.deepEqual(step.notInstalled, ['orchestrator', 'sdd-core']);
  assert.equal(step.blockedBeforeWrite, true);
  assert.deepEqual(collectInstallFailures(result).map(failure => failure.label), ['component files']);
  assert.equal(result.coreFiles.some(file => file.startsWith('components/orchestrator/')), false);
  assert.equal(existsSync(harnessHomePaths(w.home).statePath), false);
  await assertLinkIntact(fixture);
  // The asset installer alone behaves the same way.
  const conflicts = [];
  const written = await installComponentAssets({ packageRoot: repo, paths: harnessHomePaths(w.home), components: [{ id: 'orchestrator', assetFiles: ['orchestrator.md'] }], conflicts });
  assert.deepEqual(written, {});
  assert.equal(conflicts.length, 1);
  await assertLinkIntact(fixture);
});

// ------------------------------------------------------------------ B: nested failed receipts

/** A home where the SDD skills step returns a failed receipt (readable, not writable agents directory, no skills). */
async function failingWorld() {
  const w = await world();
  const own = '# my own codex rules\n';
  await writeFile(join(w.home, '.codex/AGENTS.md'), own);
  const agents = join(w.home, '.agents');
  await mkdir(agents);
  await chmod(agents, 0o555);
  test.after(() => chmod(agents, 0o755).catch(() => {}));
  return { w, agents, own };
}
const unblock = agents => chmod(agents, 0o755);

function assertRecovery(w, run, own) {
  const line = run.stdout.split('\n').find(entry => entry.startsWith('Backups taken by this run: '));
  assert.ok(line, run.stdout);
  const paths = line.slice('Backups taken by this run: '.length).split(', ');
  assert.ok(paths.length >= 1);
  for (const path of paths) assert.ok(existsSync(path), `the named backup exists: ${path}`);
  const agentsBackup = paths.find(path => path.endsWith('.codex__AGENTS.md'));
  assert.equal(readFileSyncText(agentsBackup), own, 'the backup holds the file as it was before the run');
  const stamp = dirname(agentsBackup).split('/').at(-1);
  assert.match(run.stdout, new RegExp(`kairo rollback --to ${stamp} --apply restores the managed instruction files, the Codex hook file and the OpenCode plugin from the backups under ~/\\.harness/backups`));
  assert.match(run.stdout, /does not delete files this run created/);
  assert.match(run.stdout, /kairo setup again/);
}
const readFileSyncText = path => readFileSync(path, 'utf8');

// Old rule (before SDD was retired as a default): the plain yes flag ran the SDD skills step, and a failed receipt stopped the run.
// New rule: plain setup is the new-install path and has no SDD step, so the same unwritable agents directory is never met.
// The failure coverage lives on the explicit selection path: B3 (text and JSON) and B4 select sdd-core through the `cli` helper.
const sddIntegrations = w => join(w.harness, 'integrations');
const installedComponentIds = async w => JSON.parse(await readFile(join(w.harness, 'state.json'), 'utf8')).components.map(entry => entry.id);

test('B1 the plain yes flag runs no SDD step: the same unwritable agents directory is never met, exit code 0, orchestrator only, no SDD receipt', { skip: skipUnlessEnforced }, async () => {
  const { w, agents, own } = await failingWorld();
  const run = cliPlain(w, ['setup', '--yes']);
  assert.equal(run.status, 0, run.all);
  assert.match(run.stdout, /harness setup: done/);
  assert.doesNotMatch(run.all, /SDD skills|SDD receipt/);
  assert.doesNotMatch(run.all, /harness setup: failed|Not applied: |Backups taken by this run/);
  assert.match(run.stdout, /Components: orchestrator\n/);
  assert.match(await readFile(join(w.home, '.codex/AGENTS.md'), 'utf8'), /harness:managed:start/);
  assert.ok((await readFile(join(w.home, '.codex/AGENTS.md'), 'utf8')).includes(own.trim()));
  assert.equal(existsSync(join(agents, 'skills')), false);
  assert.equal(existsSync(sddIntegrations(w)), false, 'no SDD receipt directory');
  assert.equal(existsSync(join(w.harness, 'components/sdd-core')), false, 'no sdd-core component files');
  const events = await setupEvents(w);
  assert.deepEqual(events.map(event => event.action), ['applied']);
  assert.equal('failed' in events[0], false);
  assert.equal(events[0].wrote, true);
  assert.equal(hasState(w), true);
  assert.deepEqual(await installedComponentIds(w), ['orchestrator']);
});

test('B2 the JSON variant of the plain yes flag reports success with no SDD step and exit code 0, and keeps every existing field', { skip: skipUnlessEnforced }, async () => {
  const { w } = await failingWorld();
  const run = cliPlain(w, ['setup', '--yes', '--json']);
  assert.equal(run.status, 0, run.all);
  const report = lastJson(run.stdout);
  assert.deepEqual(Object.keys(report).sort(), ['mode', 'steps']);
  assert.equal(report.mode, 'run');
  assert.deepEqual(report.steps.map(step => step.status), ['done', 'skipped', 'skipped']);
  assert.doesNotMatch(run.all, /SDD skills|SDD receipt|"failed"/);
  assert.equal(existsSync(sddIntegrations(w)), false, 'no SDD receipt directory');
  assert.equal(hasState(w), true);
  assert.deepEqual(await installedComponentIds(w), ['orchestrator']);
  assert.deepEqual((await setupEvents(w)).map(event => event.action), ['applied']);
});

test('B3 the explicit-adapter path stops on the same nested failure, in text and in JSON', { skip: skipUnlessEnforced }, async () => {
  const { w, agents, own } = await failingWorld();
  const run = cli(w, ['setup', '--adapters', 'codex', '--yes']);
  assert.notEqual(run.status, 0, run.all);
  assert.match(run.stderr, /SDD skills failed: /);
  assert.doesNotMatch(run.all, SUCCESS);
  assert.doesNotMatch(run.stdout, /Configs created: /);
  assert.match(run.stdout, /Applied: managed harness configuration \(1 file\(s\) written/);
  assert.match(run.stdout, /Not applied: SDD skills \(failed: /);
  assert.equal(existsSync(join(agents, 'skills')), false);
  assertRecovery(w, run, own);
  assert.deepEqual((await setupEvents(w)).map(event => event.action), ['failed']);
  assert.equal(hasState(w), false);
  // JSON on the same path.
  const second = await failingWorld();
  const json = cli(second.w, ['setup', '--adapters', 'codex', '--yes', '--json']);
  assert.notEqual(json.status, 0, json.all);
  const report = lastJson(json.stdout);
  assert.equal(report.ok, false);
  assert.equal(report.status, 'failed');
  assert.equal(report.command, 'setup');
  assert.equal(report.exitCode, 1);
  assert.equal(report.failed[0].operation, 'SDD skills');
  assert.ok(report.notApplied.some(entry => /SDD skills/.test(entry)));
  assert.doesNotMatch(json.stdout, /Setup complete/);
  assert.equal(hasState(second.w), false);
});

test('B4 once the cause is removed a second run succeeds, records success and writes the skills', { skip: skipUnlessEnforced }, async () => {
  for (const args of [['setup', '--yes'], ['setup', '--adapters', 'codex', '--yes']]) {
    const { w, agents } = await failingWorld();
    assert.notEqual(cli(w, args).status, 0);
    await unblock(agents);
    const run = cli(w, args);
    assert.equal(run.status, 0, run.all);
    assert.doesNotMatch(run.stdout, /Applied: /);
    assert.ok(existsSync(join(agents, 'skills')));
    assert.equal(hasState(w), true);
    assert.deepEqual((await setupEvents(w)).map(event => event.action), ['failed', 'applied']);
  }
});

test('B5 a partial receipt is a failure too, with the written and unwritten counts and the same recovery text', async () => {
  const w = await world();
  const backup = join(w.dir, '.harness/backups/20260101T000000Z/.codex__AGENTS.md');
  await mkdir(dirname(backup), { recursive: true });
  await writeFile(backup, 'x');
  const result = {
    configsCreated: ['a'], configsUpdated: [], configsRepaired: [], configsUnchanged: [], backups: [backup],
    integrations: { sdd: { status: 'partial', partial: true, receipt: { partial: true, files: [{ applied: true }, { applied: true }, { applied: false }], failed: { error: 'disk full' } } } }
  };
  const [failure] = collectInstallFailures(result);
  assert.equal(failure.label, 'SDD skills');
  assert.equal(failure.state, 'partial');
  assert.equal(failure.detail, 'disk full');
  assert.equal(failure.applied, 'SDD skills (2 of 3 file(s) written)');
  assert.equal(failure.notApplied, 'SDD skills (partial: disk full)');
  assert.match(installRecoveryLines(result)[0], /\.codex__AGENTS\.md/);
  assert.match(installRecoveryLines(result)[1], /kairo rollback --to 20260101T000000Z --apply/);
  // A returned status that is not failed or partial is not a failure.
  for (const status of ['applied', 'skipped', 'planned', 'noop']) assert.deepEqual(collectInstallFailures({ integrations: { sdd: { status } } }), []);
});

test('B6 the guided flow keeps stopping on a nested failure and now also names the recovery', { skip: skipUnlessEnforced }, async () => {
  const { w, agents } = await failingWorld();
  const run = await guided(w, { answers: ['codex'] });
  assert.equal(run.exitCode, 1, run.errors + run.text);
  assert.match(run.errors, /harness setup: failed — SDD skills failed: /);
  assert.match(run.text, /Backups taken by this run: /);
  assert.doesNotMatch(run.text, /Step 4 of 4|Setup complete/);
  assert.equal(existsSync(join(agents, 'skills')), false);
  assert.equal(hasState(w), false);
  assert.deepEqual((await setupEvents(w)).map(event => event.action), ['failed']);
});

// ------------------------------------------------------------------ D: correction batch (race, preflight, convergence, truthful report)

const setHooks = hooks => componentInstaller.setComponentWriteHooksForTests?.(hooks);
const ORCH_COMPONENT = { id: 'orchestrator', assetFiles: ['orchestrator.md'] };

/** A component file that exists as a regular file at check time, and a file of the user outside the Kairo home. */
async function raceWorld() {
  const w = await world();
  const paths = harnessHomePaths(w.home);
  const dir = join(paths.root, 'components/orchestrator');
  const asset = join(dir, 'orchestrator.md');
  await mkdir(dir, { recursive: true });
  await writeFile(asset, 'old regular file at check time\n');
  const outside = join(w.extra, 'mine.md');
  const outsideText = '# a file of mine that no installer may touch\n';
  await writeFile(outside, outsideText);
  return { w, paths, dir, asset, outside, outsideText };
}
const installOne = (paths, conflicts) => installComponentAssets({ packageRoot: repo, paths, components: [ORCH_COMPONENT], conflicts });

test('D1 a component file replaced by a link after the check is never written through: target and link stay, no temporary file remains', { skip: skipWindows }, async () => {
  const f = await raceWorld();
  let fired = false;
  setHooks({ afterCheck: async () => { fired = true; await rm(f.asset); await symlink(f.outside, f.asset); } });
  const conflicts = [];
  try { await installOne(f.paths, conflicts); } finally { setHooks(null); }
  assert.equal(fired, true, 'the race window was exercised');
  assert.equal(await readFile(f.outside, 'utf8'), f.outsideText, 'the target bytes are identical');
  assert.ok((await lstat(f.asset)).isSymbolicLink());
  assert.equal(await readlink(f.asset), f.outside);
  assert.deepEqual(await readdir(f.dir), ['orchestrator.md'], 'no temporary file remains');
  assert.deepEqual(conflicts.map(entry => entry.path), [f.asset]);
});

test('D2 a component directory replaced by a link after the check: nothing is created or written through it', { skip: skipWindows }, async () => {
  const f = await raceWorld();
  const outsideDir = join(f.w.extra, 'my-orchestrator');
  await mkdir(outsideDir);
  await writeFile(join(outsideDir, 'orchestrator.md'), f.outsideText);
  let fired = false;
  setHooks({ afterCheck: async () => { fired = true; await rm(f.dir, { recursive: true }); await symlink(outsideDir, f.dir); } });
  const conflicts = [];
  try { await installOne(f.paths, conflicts); } finally { setHooks(null); }
  assert.equal(fired, true);
  assert.equal(await readFile(join(outsideDir, 'orchestrator.md'), 'utf8'), f.outsideText);
  assert.deepEqual(await readdir(outsideDir), ['orchestrator.md']);
  assert.ok((await lstat(f.dir)).isSymbolicLink());
  assert.equal(conflicts.length, 1);
});

test('D3 a directory replaced after its own check is detected at the last check: conflict, target intact, temporary file removed', { skip: skipWindows }, async () => {
  const f = await raceWorld();
  const outsideDir = join(f.w.extra, 'my-orchestrator');
  await mkdir(outsideDir);
  await writeFile(join(outsideDir, 'orchestrator.md'), f.outsideText);
  let fired = false;
  setHooks({ afterDirectories: async () => { fired = true; await rm(f.dir, { recursive: true }); await symlink(outsideDir, f.dir); } });
  const conflicts = [];
  try { await installOne(f.paths, conflicts); } finally { setHooks(null); }
  assert.equal(fired, true);
  assert.equal(await readFile(join(outsideDir, 'orchestrator.md'), 'utf8'), f.outsideText, 'the file of the user outside is not overwritten');
  assert.deepEqual(await readdir(outsideDir), ['orchestrator.md'], 'the temporary file was removed');
  assert.equal(conflicts.length, 1);
});

test('D4 a link placed at the final path in the last window is replaced by the rename and its target is never written', { skip: skipWindows }, async () => {
  const f = await raceWorld();
  let fired = false;
  setHooks({ beforeRename: async () => { fired = true; await rm(f.asset); await symlink(f.outside, f.asset); } });
  const conflicts = [];
  try { await installOne(f.paths, conflicts); } finally { setHooks(null); }
  assert.equal(fired, true);
  assert.equal(await readFile(f.outside, 'utf8'), f.outsideText, 'the target bytes are identical');
  assert.ok(!(await lstat(f.asset)).isSymbolicLink(), 'the path now holds a regular file');
  assert.deepEqual(await readdir(f.dir), ['orchestrator.md']);
  assert.deepEqual(conflicts, []);
});

test('D5 a normal install writes through a temporary file and leaves only the component files', async () => {
  const w = await world();
  const paths = harnessHomePaths(w.home);
  const written = await installComponentAssets({ packageRoot: repo, paths, components: [ORCH_COMPONENT], conflicts: [] });
  assert.deepEqual(Object.keys(written), ['components/orchestrator/orchestrator.md']);
  assert.deepEqual(await readdir(join(paths.root, 'components/orchestrator')), ['orchestrator.md']);
});

for (const [name, args] of [['yes flag', ['setup', '--yes']], ['explicit adapters', ['setup', '--adapters', 'codex', '--yes']]]) {
  test(`D6 preflight (${name}): a link conflict writes nothing at all, in a home that has a managed file of the user`, { skip: skipWindows }, async () => {
    const fixture = await linkFixture('file-outside');
    await writeFile(join(fixture.w.home, '.codex/AGENTS.md'), '# my own codex rules\n');
    fixture.before = await tree([fixture.w.extra, fixture.w.home]);
    const run = cli(fixture.w, args);
    assertLinkFailure(run, fixture);
    await assertLinkIntact(fixture);
    assert.equal(existsSync(join(fixture.w.home, '.agents')), false, 'no SDD skills directory');
    assert.equal(await readFile(join(fixture.w.home, '.codex/AGENTS.md'), 'utf8'), '# my own codex rules\n');
    assert.match(run.stdout, /Applied: nothing/);
    assert.match(run.stdout, /Recovery: nothing was written/);
  });
}

test('D7 preflight (guided flow with an explicit yes): the home tree is identical and nothing is applied', { skip: skipWindows }, async () => {
  const fixture = await linkFixture('dangling');
  const run = await guided(fixture.w, { answers: ['codex'] });
  assert.equal(run.exitCode, 1, run.errors + run.text);
  await assertLinkIntact(fixture);
  assert.match(run.text, /Applied: nothing/);
  assert.match(run.text, /not even for components without a link|Recovery: nothing was written/);
});

const SKILLS = ['sdd-init', 'sdd-explore', 'sdd-propose', 'sdd-spec', 'sdd-design', 'sdd-tasks', 'sdd-apply', 'sdd-verify', 'sdd-archive'];
const sha = text => createHash('sha256').update(text).digest('hex');
const skillFile = (w, id) => join(w.home, '.agents/skills', id, 'SKILL.md');
const printedBackups = stdout => {
  const line = stdout.split('\n').find(entry => entry.startsWith('Backups taken by this run: '));
  return !line || /none/.test(line) ? [] : line.slice('Backups taken by this run: '.length).split(', ');
};
async function newestSddReceipt(w) {
  const dir = join(w.harness, 'integrations/sdd-core');
  const names = (await readdir(dir)).filter(name => name.endsWith('.json')).sort();
  return JSON.parse(await readFile(join(dir, names.at(-1)), 'utf8'));
}
/** Paths that differ between two trees, keyed by path. */
const changedPaths = (before, after) => [...after.keys()].filter(path => before.get(path) !== after.get(path));

/** A home where the SDD step writes some skills and fails on the fourth (its directory is not writable). */
async function partialWorld() {
  const w = await world();
  const blocked = join(w.home, '.agents/skills/sdd-spec');
  await mkdir(blocked, { recursive: true });
  await chmod(blocked, 0o555);
  test.after(() => chmod(blocked, 0o755).catch(() => {}));
  return { w, blocked };
}

test('D8 a partial SDD run: Applied lists every effect found in the tree, backups exist, recovery names only valid commands, no success is recorded', { skip: skipUnlessEnforced }, async () => {
  const { w } = await partialWorld();
  await writeFile(join(w.home, '.codex/AGENTS.md'), '# my own codex rules\n');
  const before = await tree([w.home]);
  const run = cli(w, ['setup', '--yes']);
  assert.notEqual(run.status, 0, run.all);
  assert.doesNotMatch(run.all, SUCCESS);
  const after = await tree([w.home]);
  const changed = changedPaths(before, after);
  const applied = run.stdout.split('\n').find(line => line.startsWith('Applied: '));
  // Every kind of effect in the tree is in the Applied list.
  assert.ok(changed.some(path => path.startsWith(`${w.components}/`)), 'the component files were written');
  assert.match(applied, /component files \(installed: orchestrator, sdd-core\)/);
  assert.ok(changed.includes(join(w.home, '.codex/AGENTS.md')));
  assert.match(applied, /managed harness configuration/);
  const receipt = await newestSddReceipt(w);
  const appliedFiles = receipt.files.filter(file => file.applied);
  assert.ok(appliedFiles.length > 0 && appliedFiles.length < receipt.files.length, 'some skill files were written and some were not');
  for (const file of receipt.files) assert.equal(existsSync(file.destinationPath), file.applied, `the tree agrees with the receipt: ${file.destinationPath}`);
  assert.ok(changed.includes(appliedFiles[0].destinationPath));
  assert.match(applied, new RegExp(`SDD skills \\(${appliedFiles.length} of ${receipt.files.length} file\\(s\\) written\\)`));
  assert.match(run.stdout, /Not applied: [^\n]*SDD skills \(partial: /);
  // Backups: each one printed exists; the recovery names only commands that work in the state the run left.
  const backups = printedBackups(run.stdout);
  assert.ok(backups.length >= 1);
  for (const path of backups) assert.ok(existsSync(path), `the named backup exists: ${path}`);
  assert.equal(hasState(w), false);
  assert.doesNotMatch(run.stdout, /kairo components rollback/, 'that command is refused without an installed state, so it is not suggested');
  const stamp = dirname(backups.find(path => path.endsWith('.codex__AGENTS.md'))).split('/').at(-1);
  assert.equal(cli(w, ['rollback', '--to', stamp]).status, 0, 'the suggested rollback is accepted');
  // History and status.
  assert.deepEqual((await setupEvents(w)).map(event => event.action), ['failed']);
  const report = await buildStatusReport(w.home, { packageRoot: repo, workspaceRoot: w.project });
  assert.notEqual(report.overall, 'ok');
  assert.equal(report.overall, 'missing', 'the status report does not call this a completed installation');
});

test('D9 after a partial run the retry converges with ownership and no conflict on files Kairo wrote, and a third run changes nothing', { skip: skipUnlessEnforced }, async () => {
  const { w, blocked } = await partialWorld();
  const failed = cli(w, ['setup', '--yes']);
  assert.notEqual(failed.status, 0, failed.all);
  assert.match(failed.stdout, /kairo setup again/);
  assert.ok((await newestSddReceipt(w)).files.some(file => file.applied), 'the failed run wrote some skill files');
  await chmod(blocked, 0o755);
  const retry = cli(w, ['setup', '--yes']);
  assert.equal(retry.status, 0, retry.all);
  assert.doesNotMatch(retry.all, /conflict/i);
  const receipt = await newestSddReceipt(w);
  assert.equal(receipt.ok, true);
  assert.deepEqual(receipt.conflicts, [], 'no conflict on files written by the failed run');
  assert.ok(receipt.files.every(file => file.outcome !== 'conflict'));
  // Ownership: every skill is tracked in the state with the hash on disk.
  const state = JSON.parse(await readFile(join(w.harness, 'state.json'), 'utf8'));
  assert.equal(state.sdd.files.length, receipt.files.length);
  for (const file of state.sdd.files) assert.equal(file.hash, sha(await readFile(file.destinationPath)));
  assert.equal(hasState(w), true);
  assert.deepEqual((await setupEvents(w)).map(event => event.action), ['failed', 'applied']);
  // A third run changes nothing outside the history, the receipts, the backups and the state timestamps.
  const quiet = map => new Map([...map].filter(([path]) => !/\/\.harness\/(history\.jsonl|integrations|backups|state\.json)/.test(path)));
  const second = quiet(await tree([w.home]));
  const third = cli(w, ['setup', '--yes']);
  assert.equal(third.status, 0, third.all);
  assert.deepEqual(changedPaths(second, quiet(await tree([w.home]))), []);
  assert.deepEqual((await newestSddReceipt(w)).conflicts, []);
  const stateAfter = JSON.parse(await readFile(join(w.harness, 'state.json'), 'utf8'));
  assert.deepEqual(stateAfter.sdd.files.map(file => [file.destinationPath, file.hash]), state.sdd.files.map(file => [file.destinationPath, file.hash]));
});

test('D10 a failed run leaves a state file that existed before byte-identical, and the nested backup is named with a command that works', { skip: skipUnlessEnforced }, async () => {
  const w = await world();
  assert.equal(cli(w, ['setup', '--yes']).status, 0);
  // One managed skill is drifted but tracked (the update takes a backup), and a later one is missing in a read-only directory.
  const statePath = join(w.harness, 'state.json');
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  const drifted = skillFile(w, 'sdd-init');
  await writeFile(drifted, 'an older managed copy\n');
  state.sdd.files.find(file => file.destinationPath === drifted).hash = sha('an older managed copy\n');
  await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`);
  await rm(skillFile(w, 'sdd-spec'));
  await chmod(join(w.home, '.agents/skills/sdd-spec'), 0o555);
  test.after(() => chmod(join(w.home, '.agents/skills/sdd-spec'), 0o755).catch(() => {}));
  const stateBefore = await readFile(statePath);
  const run = cli(w, ['setup', '--yes']);
  assert.notEqual(run.status, 0, run.all);
  assert.deepEqual(await readFile(statePath), stateBefore, 'the state file is byte-identical');
  const backups = printedBackups(run.stdout);
  const nested = backups.filter(path => path.includes('/integrations/sdd-core/backups/'));
  assert.equal(nested.length, 1, `the backup recorded inside the nested receipt is listed: ${backups}`);
  for (const path of backups) assert.ok(existsSync(path), `the named backup exists: ${path}`);
  assert.equal(await readFile(nested[0], 'utf8'), 'an older managed copy\n');
  const command = run.stdout.match(/kairo components rollback sdd-core --receipt (sdd-[A-Za-z0-9-]+)/);
  assert.ok(command, run.stdout);
  assert.equal(cli(w, ['components', 'rollback', 'sdd-core', '--receipt', command[1], '--dry-run']).status, 0, 'the suggested command is accepted');
});

test('D11 without an installed state the nested backups are restored by hand: the text names the backup and where to copy it, and no refused command', async () => {
  const w = await world();
  const real = join(w.dir, 'backup-of-skill.md');
  await writeFile(real, 'old\n');
  const result = {
    configsCreated: [], configsUpdated: [], configsRepaired: [], configsUnchanged: [], backups: [], priorComponentIds: [],
    integrations: { sdd: { status: 'partial', partial: true, receipt: {
      id: 'sdd-test', partial: true, failed: { error: 'disk full' }, files: [{ applied: true }, { applied: false }],
      backups: [{ path: '/dest/sdd-init/SKILL.md', backupPath: real }, { path: '/dest/sdd-spec/SKILL.md', backupPath: join(w.dir, 'missing-backup.md') }]
    } } }
  };
  const lines = installRecoveryLines(result).join('\n');
  assert.ok(lines.includes(real));
  assert.ok(!lines.includes('missing-backup.md'), 'a backup that does not exist is not printed');
  assert.ok(lines.includes(`copy ${real} to /dest/sdd-init/SKILL.md`));
  assert.doesNotMatch(lines, /kairo components rollback/);
  const withState = installRecoveryLines({ ...result, priorComponentIds: ['sdd-core'] }).join('\n');
  assert.match(withState, /kairo components rollback sdd-core --receipt sdd-test/);
});

test('D12 kairo upgrade and sync report the same conflict for a linked component and fail (MA25b: no longer a success with a skipped component)', { skip: skipWindows }, async () => {
  const w = await world();
  assert.equal(cli(w, ['setup', '--yes']).status, 0);
  const asset = join(w.components, ORCH);
  const mine = join(w.extra, 'mine.md');
  await writeFile(mine, 'mine\n');
  await rm(asset);
  await symlink(mine, asset);
  const upgrade = cli(w, ['upgrade', '--yes'], { HARNESS_TEST_LATEST_VERSION: manifest.version });
  const sync = cli(w, ['sync', '--yes']);
  assert.equal(await readFile(mine, 'utf8'), 'mine\n');
  assert.notEqual(upgrade.status, 0, upgrade.all);
  assert.notEqual(sync.status, 0, sync.all);
  assert.match(upgrade.stderr, /component orchestrator: [^\n]*orchestrator\.md is a symbolic link/);
  assert.match(sync.stderr, /component orchestrator: [^\n]*orchestrator\.md is a symbolic link/);
});

// ------------------------------------------------------------------ E: second correction (adoption, late parent swap, preview)

test('E1 a forged receipt that claims a foreign file as applied does not make Kairo adopt it: the bytes survive the retry and a further run', { skip: skipWindows }, async () => {
  const w = await world();
  const foreign = skillFile(w, 'sdd-init');
  await mkdir(dirname(foreign), { recursive: true });
  await writeFile(foreign, 'FOREIGN bytes of the user\n');
  const dir = join(w.harness, 'integrations/sdd-core');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'sdd-2020-01-01T00-00-00-000Z.json'), JSON.stringify({
    id: 'sdd-2020-01-01T00-00-00-000Z', ok: false, partial: true,
    files: [{ outcome: 'applied', applied: true, afterHash: sha('FOREIGN bytes of the user\n'), destinationPath: foreign, skillId: 'sdd-init', relativePath: 'SKILL.md', agentIds: ['codex'] }]
  }));
  for (let run = 1; run <= 3; run += 1) {
    const result = cli(w, ['setup', '--yes']);
    assert.equal(result.status, 0, result.all);
    assert.equal(await readFile(foreign, 'utf8'), 'FOREIGN bytes of the user\n', `foreign bytes identical after run ${run}`);
  }
  const receipt = await newestSddReceipt(w);
  assert.ok(receipt.conflicts.some(entry => entry.destinationPath === foreign), 'reported as a conflict, as the SDD rules do for foreign files');
  const state = JSON.parse(await readFile(join(w.harness, 'state.json'), 'utf8'));
  assert.equal(state.sdd.files.some(file => file.destinationPath === foreign), false);
});

test('E2 a receipt that is a symbolic link is ignored: a file already identical to the canonical copy stays a conflict, a regular receipt adopts it', { skip: skipWindows }, async () => {
  const source = await world();
  assert.equal(cli(source, ['setup', '--yes']).status, 0);
  const canonical = await readFile(skillFile(source, 'sdd-init'));
  for (const kind of ['link', 'regular']) {
    const w = await world();
    const file = skillFile(w, 'sdd-init');
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, canonical);
    const dir = join(w.harness, 'integrations/sdd-core');
    await mkdir(dir, { recursive: true });
    const body = JSON.stringify({ id: 'sdd-2020-01-01T00-00-00-000Z', ok: false, files: [{ outcome: 'applied', afterHash: sha(canonical), destinationPath: file, skillId: 'sdd-init', relativePath: 'SKILL.md', agentIds: ['codex'] }] });
    const receipt = join(dir, 'sdd-2020-01-01T00-00-00-000Z.json');
    if (kind === 'link') { await writeFile(join(w.extra, 'receipt.json'), body); await symlink(join(w.extra, 'receipt.json'), receipt); } else await writeFile(receipt, body);
    assert.equal(cli(w, ['setup', '--yes']).status, 0);
    const conflicted = (await newestSddReceipt(w)).conflicts.some(entry => entry.destinationPath === file);
    assert.equal(conflicted, kind === 'link', kind === 'link' ? 'the linked receipt is ignored' : 'a regular receipt for a byte-identical file adopts it');
  }
});

test('E3 a file the user edited between the failed run and the retry is not adopted and not overwritten', { skip: skipUnlessEnforced }, async () => {
  const { w, blocked } = await partialWorld();
  assert.notEqual(cli(w, ['setup', '--yes']).status, 0);
  const receipt = await newestSddReceipt(w);
  const edited = receipt.files.find(file => file.applied).destinationPath;
  await writeFile(edited, `${await readFile(edited, 'utf8')}\nmy edit\n`);
  const editedBytes = await readFile(edited);
  await chmod(blocked, 0o755);
  for (let run = 0; run < 2; run += 1) {
    assert.equal(cli(w, ['setup', '--yes']).status, 0);
    assert.deepEqual(await readFile(edited), editedBytes, 'the edited file is untouched');
  }
  assert.ok((await newestSddReceipt(w)).conflicts.some(entry => entry.destinationPath === edited));
});

test('E4 the parent directory replaced after the last check: the rename failure is the conflict outcome, no success, the new directory stays empty', { skip: skipWindows }, async () => {
  const f = await raceWorld();
  let fired = false;
  setHooks({ beforeRename: async () => { fired = true; await rename(f.dir, `${f.dir}.moved`); await mkdir(f.dir); } });
  const conflicts = [];
  try { await installOne(f.paths, conflicts); } finally { setHooks(null); }
  assert.equal(fired, true);
  assert.equal(conflicts.length, 1, 'the conflict outcome, not an error');
  assert.deepEqual(await readdir(f.dir), [], 'nothing was written into the replacement and no temporary file is left there');
});

test('E5 the staging directory moved out and the parent replaced by a link before the last check: conflict, the outside directory is as it was', { skip: skipWindows }, async () => {
  const f = await raceWorld();
  const outsideDir = join(f.w.extra, 'outside');
  await mkdir(outsideDir);
  await writeFile(join(outsideDir, 'orchestrator.md'), f.outsideText);
  let fired = false;
  setHooks({ beforeFinalCheck: async ({ stage }) => {
    fired = true;
    await rename(stage, join(outsideDir, basename(stage)));
    await rm(f.dir, { recursive: true });
    await symlink(outsideDir, f.dir);
  } });
  const conflicts = [];
  try { await installOne(f.paths, conflicts); } finally { setHooks(null); }
  assert.equal(fired, true);
  assert.equal(conflicts.length, 1);
  assert.deepEqual(await readdir(outsideDir), ['orchestrator.md']);
  assert.equal(await readFile(join(outsideDir, 'orchestrator.md'), 'utf8'), f.outsideText);
});

test('E6 the temporary file replaced by another file before the last check is a conflict, and that file is never unlinked', { skip: skipWindows }, async () => {
  const f = await raceWorld();
  let planted;
  setHooks({ beforeFinalCheck: async ({ temp }) => { planted = temp; await rm(temp); await writeFile(temp, 'planted\n'); } });
  const conflicts = [];
  try { await installOne(f.paths, conflicts); } finally { setHooks(null); }
  assert.equal(conflicts.length, 1);
  assert.equal(await readFile(f.asset, 'utf8'), 'old regular file at check time\n');
  assert.equal(await readFile(planted, 'utf8'), 'planted\n', 'the entry that does not match the created file is left in place');
  assert.deepEqual(await siblingNames(f.dir), [basename(dirname(planted)), 'orchestrator.md'].sort(), 'only the staging directory holding that entry remains');
});

test('F1 a staging directory replaced before cleanup is never removed: the replacement and its sentinel file survive', { skip: skipWindows }, async () => {
  const f = await raceWorld();
  let stage;
  setHooks({ beforeFinalCheck: async (where) => {
    stage = where.stage;
    await rename(stage, `${stage}.moved`);
    await mkdir(stage, { mode: 0o700 });
    await writeFile(join(stage, 'sentinel.txt'), 'mine\n');
  } });
  const conflicts = [];
  try { await installOne(f.paths, conflicts); } finally { setHooks(null); }
  assert.equal(conflicts.length, 1);
  assert.equal(await readFile(f.asset, 'utf8'), 'old regular file at check time\n');
  assert.equal(await readFile(join(stage, 'sentinel.txt'), 'utf8'), 'mine\n', 'the sentinel survives: nothing is removed recursively');
  assert.ok(existsSync(join(`${stage}.moved`, 'orchestrator.md')), 'the original staging directory is not touched by the cleanup of its replacement');
});

/** Hooks of the write path receive the staging paths: `stage` is the private directory, `temp` the file inside it. */
const siblingNames = async dir => (await readdir(dir)).sort();
/** Names next to the destination other than the component file itself: a staging directory left in place. */
const stagingLeftovers = async dir => (await siblingNames(dir)).filter(name => name !== 'orchestrator.md');

test('E6a the temporary file edited in place (same inode, different bytes) before the last check is a conflict and nothing is installed', { skip: skipWindows }, async () => {
  const f = await raceWorld();
  let before;
  let after;
  setHooks({ beforeFinalCheck: async ({ temp }) => {
    before = await lstat(temp);
    await writeFile(temp, 'planted\n');
    after = await lstat(temp);
  } });
  const conflicts = [];
  try { await installOne(f.paths, conflicts); } finally { setHooks(null); }
  assert.equal(after.ino, before.ino, 'the edit kept the same inode: only the bytes differ');
  assert.equal(conflicts.length, 1);
  assert.equal(await readFile(f.asset, 'utf8'), 'old regular file at check time\n', 'the destination keeps its old content');
  assert.deepEqual(await siblingNames(f.dir), ['orchestrator.md'], 'the staging directory was removed');
});

test('E6b the temporary file replaced by different bytes under the same device and inode (a hard link kept the original inode alive) before the last check is a conflict', { skip: skipWindows }, async () => {
  const f = await raceWorld();
  let before;
  let after;
  setHooks({ beforeFinalCheck: async ({ temp }) => {
    const held = join(f.w.dir, 'held-temp');
    before = await lstat(temp);
    await link(temp, held);
    await rm(temp);
    await writeFile(held, 'planted\n');
    await rename(held, temp);
    after = await lstat(temp);
  } });
  const conflicts = [];
  try { await installOne(f.paths, conflicts); } finally { setHooks(null); }
  assert.equal(after.dev, before.dev);
  assert.equal(after.ino, before.ino, 'the path holds the same inode the installer created, with other bytes');
  assert.equal(conflicts.length, 1);
  assert.equal(await readFile(f.asset, 'utf8'), 'old regular file at check time\n', 'the destination keeps its old content');
  assert.deepEqual(await siblingNames(f.dir), ['orchestrator.md'], 'the staging directory was removed');
});

// E6c-E6h plant their case at the beforeRename seam, after the last lstat check: only the read-back can catch them.
async function plantAtRename(f, plant) {
  let fired = false;
  setHooks({ beforeRename: async ctx => { fired = true; await plant(ctx.temp, ctx); } });
  const conflicts = [];
  try { await installOne(f.paths, conflicts); } finally { setHooks(null); }
  assert.equal(fired, true, 'the race window was exercised');
  return conflicts;
}

test('E6c a link planted at the temporary path after the last check, to a file holding the very bytes being installed, is a conflict and its target is never written', { skip: skipWindows }, async () => {
  const f = await raceWorld();
  const twin = join(f.w.extra, 'twin.md');
  let twinText;
  await chmod(f.asset, 0o640);
  const conflicts = await plantAtRename(f, async temp => {
    twinText = await readFile(temp);
    await writeFile(twin, twinText);
    await chmod(twin, 0o600);
    await rm(temp);
    await symlink(twin, temp);
  });
  assert.equal(conflicts.length, 1);
  assert.deepEqual(await readFile(twin), twinText, 'the link target is untouched');
  assert.equal((await lstat(twin)).mode & 0o777, 0o600, 'the link target keeps its permissions');
  assert.ok((await lstat(f.asset)).isFile(), 'the destination is still a regular file, not the planted link');
  assert.equal(await readFile(f.asset, 'utf8'), 'old regular file at check time\n', 'the destination keeps its old content');
  const leftovers = await stagingLeftovers(f.dir);
  assert.equal(leftovers.length, 1, 'the staging directory is left in place: it holds an entry that does not match what was created');
  assert.ok((await lstat(join(f.dir, leftovers[0], 'orchestrator.md'))).isSymbolicLink(), 'the planted link is not removed');
});

/** Runs the installer in a child process under a hard deadline, with a FIFO planted at the temporary path. */
const FIFO_CHILD = `
import { rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
const { installComponentAssets, setComponentWriteHooksForTests } = await import(process.env.FIFO_INSTALLER);
const { root, repo, mkfifo } = JSON.parse(process.env.FIFO_CASE);
setComponentWriteHooksForTests({ beforeRename: async ({ temp }) => { await rm(temp); execFileSync(mkfifo, [temp]); } });
const conflicts = [];
await installComponentAssets({ packageRoot: repo, paths: { root }, components: [{ id: 'orchestrator', assetFiles: ['orchestrator.md'] }], conflicts });
console.log(JSON.stringify({ conflicts }));
`;

test('E6d a FIFO planted at the temporary path after the last check is a conflict and does not block the installer (child process under a hard deadline)', { skip: skipWindows || (mkfifo ? false : 'mkfifo is not available') }, async () => {
  const f = await raceWorld();
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', FIFO_CHILD], {
    encoding: 'utf8',
    timeout: 20_000,
    killSignal: 'SIGKILL',
    env: {
      PATH: stubBin,
      HOME: f.w.home,
      FIFO_INSTALLER: pathToFileURL(join(repo, 'src/global/component-installer.js')).href,
      FIFO_CASE: JSON.stringify({ root: f.paths.root, repo, mkfifo })
    }
  });
  assert.equal(run.error, undefined, `the installer child did not finish before its deadline: ${run.error}`);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout.trim().split('\n').pop()).conflicts.length, 1);
  assert.ok((await lstat(f.asset)).isFile(), 'the destination is still a regular file, not the planted FIFO');
  assert.equal(await readFile(f.asset, 'utf8'), 'old regular file at check time\n', 'the destination keeps its old content');
  const leftovers = await stagingLeftovers(f.dir);
  assert.equal(leftovers.length, 1, 'the staging directory is left in place: it holds an entry that does not match what was created');
  assert.ok((await lstat(join(f.dir, leftovers[0], 'orchestrator.md'))).isFIFO(), 'the planted FIFO is not removed');
});

test('E6e a temporary file of the same length and different bytes written in place at the last window is a conflict', { skip: skipWindows }, async () => {
  const f = await raceWorld();
  let before;
  let after;
  let original;
  let planted;
  const conflicts = await plantAtRename(f, async temp => {
    original = await readFile(temp);
    planted = Buffer.from(original.map(byte => byte ^ 0x01));
    before = await lstat(temp);
    await writeFile(temp, planted);
    after = await lstat(temp);
  });
  assert.equal(planted.length, original.length);
  assert.notDeepEqual(planted, original);
  assert.equal(after.ino, before.ino, 'the same inode: only the byte comparison can tell');
  assert.equal(after.size, before.size, 'the same length: only the byte comparison can tell');
  assert.equal(conflicts.length, 1);
  assert.equal(await readFile(f.asset, 'utf8'), 'old regular file at check time\n', 'the destination keeps its old content');
  assert.deepEqual(await siblingNames(f.dir), ['orchestrator.md'], 'no staging directory remains');
});

/** A package with one 8 MiB component file, and an old regular file of the same name in the Kairo home. */
async function bigWorld() {
  const w = await world();
  const packageRoot = join(w.dir, 'package');
  const templateDir = join(packageRoot, 'global-template/components/orchestrator');
  const size = 8 * 1024 * 1024;
  const content = Buffer.alloc(size, 0x61);
  await mkdir(templateDir, { recursive: true });
  await writeFile(join(templateDir, 'big.md'), content);
  const paths = harnessHomePaths(w.home);
  const dir = join(paths.root, 'components/orchestrator');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'big.md'), 'old regular file at check time\n');
  const install = conflicts => installComponentAssets({ packageRoot, paths, components: [{ id: 'orchestrator', assetFiles: ['big.md'] }], conflicts });
  return { w, size, content, dir, install };
}

test('E6f an 8 MiB temporary file whose last byte is flipped in place at the last window is a conflict', { skip: skipWindows }, async () => {
  const b = await bigWorld();
  let before;
  let after;
  let fired = false;
  setHooks({ beforeRename: async ({ temp }) => {
    fired = true;
    before = await lstat(temp);
    assert.equal(before.size, b.size);
    const handle = await open(temp, 'r+');
    try { await handle.write(Buffer.from([0x62]), 0, 1, b.size - 1); } finally { await handle.close(); }
    after = await lstat(temp);
  } });
  const conflicts = [];
  try { await b.install(conflicts); } finally { setHooks(null); }
  assert.equal(fired, true, 'the race window was exercised');
  assert.equal(after.ino, before.ino, 'the same inode: only the byte comparison can tell');
  assert.equal(after.size, before.size, 'the same length: only the byte comparison can tell');
  assert.equal(conflicts.length, 1);
  assert.equal(await readFile(join(b.dir, 'big.md'), 'utf8'), 'old regular file at check time\n', 'the destination keeps its old content');
  assert.deepEqual(await siblingNames(b.dir), ['big.md'], 'no staging directory remains');
});

test('E6k an unmodified 8 MiB component file installs: the read-back reads all of it and reports no conflict', { skip: skipWindows }, async () => {
  const b = await bigWorld();
  const conflicts = [];
  await b.install(conflicts);
  assert.deepEqual(conflicts, []);
  assert.ok((await readFile(join(b.dir, 'big.md'))).equals(b.content), 'the destination holds exactly the 8 MiB written');
  assert.deepEqual(await siblingNames(b.dir), ['big.md'], 'no staging directory remains');
});

test('E6g the temporary file edited in place (same inode, different bytes) at the last window is a conflict and nothing is installed', { skip: skipWindows }, async () => {
  const f = await raceWorld();
  let before;
  let after;
  const conflicts = await plantAtRename(f, async temp => {
    before = await lstat(temp);
    await writeFile(temp, 'planted\n');
    after = await lstat(temp);
  });
  assert.equal(after.ino, before.ino, 'the edit kept the same inode: only the bytes differ');
  assert.equal(conflicts.length, 1);
  assert.equal(await readFile(f.asset, 'utf8'), 'old regular file at check time\n', 'the destination keeps its old content');
  assert.deepEqual(await siblingNames(f.dir), ['orchestrator.md'], 'the staging directory was removed');
});

test('E6h a link planted at the temporary path after the read-back never changes the permissions of its target; the substituted file is reported, not hidden', { skip: skipWindows }, async () => {
  // What remains, and is not claimed away: a process of the same user that reaches the private staging directory in this
  // window makes the rename install what it planted. It must not also reach the permissions of an unrelated file.
  const f = await raceWorld();
  await chmod(f.asset, 0o640);
  const twin = join(f.w.extra, 'twin.md');
  await writeFile(twin, 'twin\n');
  await chmod(twin, 0o600);
  let fired = false;
  setHooks({ afterValidation: async ({ temp }) => { fired = true; await rm(temp); await symlink(twin, temp); } });
  const conflicts = [];
  try { await installOne(f.paths, conflicts); } finally { setHooks(null); }
  assert.equal(fired, true, 'the race window was exercised');
  assert.equal((await lstat(twin)).mode & 0o777, 0o600, 'the permissions of the link target did not change');
  assert.equal(await readFile(twin, 'utf8'), 'twin\n', 'the bytes of the link target did not change');
  assert.equal(conflicts.length, 1, 'the substituted destination is reported as a conflict');
  assert.deepEqual(await siblingNames(f.dir), ['orchestrator.md'], 'no staging directory remains');
});

test('E6j the install stages in a private 0700 directory inside the component directory, keeps the destination mode and leaves nothing behind', { skip: skipWindows }, async () => {
  const f = await raceWorld();
  await chmod(f.asset, 0o640);
  let seen;
  setHooks({ beforeFinalCheck: async ({ stage, temp }) => {
    seen = { stage, temp, mode: (await lstat(stage)).mode & 0o777, tempParent: dirname(temp), stageParent: dirname(stage) };
  } });
  const conflicts = [];
  try { await installOne(f.paths, conflicts); } finally { setHooks(null); }
  assert.deepEqual(conflicts, []);
  assert.equal(seen.mode, 0o700, 'the staging directory is private to the owner');
  assert.equal(seen.tempParent, seen.stage, 'the temporary file lives in the staging directory');
  assert.equal(seen.stageParent, f.dir, 'the staging directory is in the component directory, on the destination filesystem');
  assert.equal((await lstat(f.asset)).mode & 0o777, 0o640, 'the destination keeps its mode');
  assert.deepEqual(await siblingNames(f.dir), ['orchestrator.md'], 'no staging directory remains');
  assert.equal(await readFile(f.asset, 'utf8') === 'old regular file at check time\n', false, 'the new content was installed');
});

// mkdtemp applies the umask: 0277 gives the staging directory 0500 and 0477 gives 0300 (not 0700). Such a staging directory
// is refused before any write: no chmod is attempted, the destination is untouched and the empty directory is removed.
for (const mask of [0o277, 0o477]) {
  const oct = mask.toString(8).padStart(4, '0');
  test(`E6i under umask ${oct} the staging directory is not mode 0700: a clean refusal (ComponentLinkConflict), nothing written, no false success`, { skip: skipWindows }, async () => {
    const f = await raceWorld();
    await chmod(f.asset, 0o640);
    let reached = false;
    const previous = process.umask(mask);
    const conflicts = [];
    try {
      setHooks({ beforeFinalCheck: () => { reached = true; } });
      await installOne(f.paths, conflicts);
    } finally { process.umask(previous); setHooks(null); }
    assert.equal(conflicts.length, 1, 'the refusal is reported as a conflict');
    assert.equal(conflicts[0].path, f.dir);
    assert.equal(reached, false, 'nothing is written past the refusal');
    assert.equal((await lstat(f.asset)).mode & 0o777, 0o640, 'the destination keeps its mode');
    assert.equal(await readFile(f.asset, 'utf8'), 'old regular file at check time\n', 'the destination keeps its content');
    assert.deepEqual(await siblingNames(f.dir), ['orchestrator.md'], 'the empty staging directory is removed by its identity');
  });
}

// A staging directory with special bits (setgid 02700, sticky 01700) is not "exactly 0700": the check reads the full mode
// (0o7777), so it is refused like a umask-narrowed one. The bits are set through the afterStageCreated seam.
for (const bits of [0o2700, 0o1700]) {
  const oct = bits.toString(8).padStart(4, '0');
  test(`E6n a staging directory with special bits (mode ${oct}) is refused: a clean conflict, nothing written, nothing left behind`, { skip: skipWindows }, async () => {
    const f = await raceWorld();
    await chmod(f.asset, 0o640);
    let reached = false;
    const conflicts = [];
    try {
      setHooks({
        afterStageCreated: async ({ stage }) => { await chmod(stage, bits); },
        beforeFinalCheck: () => { reached = true; },
      });
      await installOne(f.paths, conflicts);
    } finally { setHooks(null); }
    assert.equal(conflicts.length, 1, 'the refusal is reported as a conflict');
    assert.equal(conflicts[0].path, f.dir);
    assert.equal(reached, false, 'nothing is written past the refusal');
    assert.equal(await readFile(f.asset, 'utf8'), 'old regular file at check time\n', 'the destination keeps its content');
    assert.deepEqual(await siblingNames(f.dir), ['orchestrator.md'], 'the staging directory is removed by its identity');
  });
}

test('E6l under umask 0477 the staging directory cannot be private (0300): the existing file keeps its mode and bytes, no false success', { skip: skipWindows }, async () => {
  const f = await raceWorld();
  await chmod(f.asset, 0o640);
  const previous = process.umask(0o477);
  const conflicts = [];
  try { await installOne(f.paths, conflicts); } finally { process.umask(previous); }
  assert.equal(conflicts.length, 1);
  assert.equal((await lstat(f.asset)).mode & 0o777, 0o640);
  assert.equal(await readFile(f.asset, 'utf8'), 'old regular file at check time\n');
  assert.deepEqual(await siblingNames(f.dir), ['orchestrator.md']);
});

test('E6m an existing file keeps its mode under umask 0077 (the staging directory stays 0700): no false conflict', { skip: skipWindows }, async () => {
  const f = await raceWorld();
  const template = await readFile(join(repo, 'global-template/components/orchestrator/orchestrator.md'));
  await chmod(f.asset, 0o640);
  const previous = process.umask(0o077);
  const conflicts = [];
  try { await installOne(f.paths, conflicts); } finally { process.umask(previous); }
  assert.deepEqual(conflicts, []);
  assert.equal((await lstat(f.asset)).mode & 0o777, 0o640);
  assert.ok((await readFile(f.asset)).equals(template), 'the template bytes are installed');
  assert.deepEqual(await siblingNames(f.dir), ['orchestrator.md']);
});

test('F3 an unmodified install under umask 0022 succeeds: no conflict, template bytes installed, nothing left behind', { skip: skipWindows }, async () => {
  const f = await raceWorld();
  const template = await readFile(join(repo, 'global-template/components/orchestrator/orchestrator.md'));
  const previous = process.umask(0o022);
  const conflicts = [];
  try { await installOne(f.paths, conflicts); } finally { process.umask(previous); }
  assert.deepEqual(conflicts, []);
  assert.ok((await readFile(f.asset)).equals(template), 'the template bytes are installed');
  assert.deepEqual(await siblingNames(f.dir), ['orchestrator.md']);
});

/** Output of an in-process run of the plain setup with explicit adapters and an injected confirmation prompt. */
async function plainSetup(w, { dryRun = false } = {}) {
  const asked = [];
  const createPrompt = () => { const prompt = async question => { asked.push(question); return 'y'; }; prompt.close = async () => {}; return prompt; };
  const lines = [];
  const log = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  let result;
  try {
    result = await runHarnessSetup({
      packageRoot: repo, packageName: manifest.name, cliVersion: manifest.version, homeDir: w.home, workspaceRoot: w.project,
      agents: ['codex'], components: null, noDefaultComponents: false, dryRun, yes: false, confirm: false, preflight: true,
      json: false, interactive: true, createPrompt, env: { PATH: stubBin }
    });
  } finally { console.log = log; }
  return { text: lines.join('\n'), asked, result };
}

test('E7 plain setup with explicit adapters states a component link conflict before any confirmation: path, nothing written, resolution; no question; the run fails', { skip: skipWindows }, async () => {
  const fixture = await linkFixture('file-outside');
  const run = await plainSetup(fixture.w);
  assert.deepEqual(run.asked, [], 'there is nothing to apply, so no confirmation is asked');
  assert.ok(run.text.includes(fixture.link), run.text);
  assert.match(run.text, /Nothing will be written/);
  assert.match(run.text, RESOLUTION);
  assert.doesNotMatch(run.text, /No managed changes planned/);
  assert.equal(collectInstallFailures(run.result.result).length, 1, 'the caller turns it into a failed setup (non-zero exit)');
  await assertLinkIntact(fixture);
  const cliRun = cli(fixture.w, ['setup', '--adapters', 'codex', '--yes']);
  assert.notEqual(cliRun.status, 0);
  assert.match(cliRun.stdout, /Nothing will be written/);
  assert.doesNotMatch(cliRun.stdout, /No managed changes planned/);
  const dry = cli(fixture.w, ['setup', '--adapters', 'codex', '--dry-run']);
  assert.equal(dry.status, 0, dry.all);
  assert.match(dry.stdout, /Nothing would be written/);
  await assertLinkIntact(fixture);
});

test('E8 plain setup with explicit adapters and no conflict still asks once and prints no conflict statement', async () => {
  const w = await world();
  const run = await plainSetup(w);
  assert.equal(run.asked.length, 1);
  assert.doesNotMatch(run.text, /Nothing will be written|symbolic link|conflict/i);
  assert.match(run.text, /Planned managed changes/);
  assert.equal(collectInstallFailures(run.result.result).length, 0);
});

// ------------------------------------------------------------------ compatibility: a clean run behaves as before

test('C1 a clean run on the yes flag path prints and records exactly what it did before', async () => {
  const w = await world();
  const run = cliPlain(w, ['setup', '--yes']);
  assert.equal(run.status, 0, run.all);
  assert.match(run.stdout, /Kairo Runtime global configured \(scope: agent-global\)/);
  assert.match(run.stdout, /harness setup: done/);
  assert.match(run.stdout, /Team steps 2–5 skipped: project is not a Git repository/);
  assert.doesNotMatch(run.all, /Applied: |Not applied: |Backups taken by this run|failed/);
  const events = await setupEvents(w);
  assert.deepEqual(events.map(event => event.action), ['applied']);
  assert.equal(events[0].wrote, true);
  assert.equal('failed' in events[0], false);
  assert.equal(hasState(w), true);
  const json = lastJson(cliPlain(await world(), ['setup', '--yes', '--json']).stdout);
  assert.deepEqual(Object.keys(json).sort(), ['mode', 'steps']);
  assert.deepEqual(json.steps.map(step => step.status), ['done', 'skipped', 'skipped']);
});

test('C2 a clean run on the explicit-adapter path prints and records exactly what it did before', async () => {
  const w = await world();
  const run = cli(w, ['setup', '--adapters', 'codex', '--yes']);
  assert.equal(run.status, 0, run.all);
  assert.match(run.stdout, /Kairo Runtime global configured \(scope: agent-global\)/);
  assert.match(run.stdout, /Configs created: /);
  assert.match(run.stdout, /State tracked in ~\/\.harness\/state\.json/);
  assert.doesNotMatch(run.all, /Applied: |Not applied: |Backups taken by this run|failed/);
  const events = await setupEvents(w);
  assert.deepEqual(events.map(event => event.action), ['applied']);
  assert.equal('failed' in events[0], false);
  assert.equal(hasState(w), true);
});

test('C3 a clean run of the guided flow still finishes with the four steps and records success', async () => {
  const w = await world();
  const run = await guided(w, { answers: ['codex'] });
  assert.equal(run.exitCode, 0, run.errors + run.text);
  assert.match(run.text, /Step 4 of 4: Verify/);
  assert.doesNotMatch(run.text, /Will not be written|Backups taken by this run/);
  assert.deepEqual((await setupEvents(w)).map(event => event.action), ['applied']);
  assert.equal(hasState(w), true);
});

// ------------------------------------------------------------------ F (MA25b): upgrade, sync and doctor meet a linked component

const LABELS = { 'file-outside': 'UNSAFE_TARGET', 'file-inside': 'CONFLICT', dangling: 'CONFLICT', 'dir-outside': 'UNSAFE_TARGET', 'components-outside': 'UNSAFE_TARGET' };

/**
 * An installed home where a component path is then replaced by a link. `canonical` puts a byte-identical copy of
 * what Kairo installed at the target, so the link looks healthy to a check that follows it.
 */
async function installedLink(kind, { canonical = false } = {}) {
  const w = await world();
  assert.equal(cli(w, ['setup', '--yes']).status, 0);
  const asset = join(w.components, ORCH);
  const real = await readFile(asset);
  const mine = '# a file of mine, not a Kairo file\n';
  let link;
  let targetFile = null;
  if (kind === 'file-outside' || kind === 'file-inside') {
    link = asset;
    targetFile = join(kind === 'file-outside' ? w.extra : w.harness, 'kept.md');
    await writeFile(targetFile, canonical ? real : mine);
    await rm(asset);
    await symlink(targetFile, link);
  } else if (kind === 'dangling') {
    link = asset; targetFile = join(w.extra, 'not-there.md');
    await rm(asset);
    await symlink(targetFile, link);
  } else if (kind === 'dir-outside') {
    link = join(w.components, 'orchestrator'); targetFile = join(w.extra, 'my-orchestrator', 'orchestrator.md');
    await mkdir(dirname(targetFile), { recursive: true });
    await writeFile(targetFile, canonical ? real : mine);
    await rm(link, { recursive: true });
    await symlink(dirname(targetFile), link);
  } else {
    link = w.components; targetFile = join(w.extra, 'my-components', 'orchestrator', 'orchestrator.md');
    await mkdir(dirname(targetFile), { recursive: true });
    await writeFile(targetFile, canonical ? real : mine);
    await rm(w.components, { recursive: true });
    await symlink(join(w.extra, 'my-components'), link);
  }
  const content = targetFile && existsSync(targetFile) ? await readFile(targetFile, 'utf8') : null;
  const fixture = { w, link, linkText: await readlink(link), targetFile, content, before: await tree([w.extra, w.home]) };
  fixture.stateBytes = await readFile(join(w.harness, 'state.json'), 'utf8');
  return fixture;
}

/** The home is exactly as before the run, except for the history file. */
async function assertHomeUnchanged(fixture, { allowHistory = true } = {}) {
  const { w, link, linkText, targetFile, content, before, stateBytes } = fixture;
  assert.ok((await lstat(link)).isSymbolicLink(), 'the link is still a link');
  assert.equal(await readlink(link), linkText);
  if (content !== null) assert.equal(await readFile(targetFile, 'utf8'), content, 'the bytes of the target are identical');
  else assert.equal(existsSync(targetFile), false, 'nothing was created through the dangling link');
  const after = await tree([w.extra, w.home]);
  const ignored = path => allowHistory && path === join(w.harness, 'history.jsonl');
  assert.deepEqual([...after.keys()].filter(path => !ignored(path)).sort(), [...before.keys()].filter(path => !ignored(path)).sort(), 'no path was added or removed');
  for (const [path, signature] of before) if (!ignored(path)) assert.equal(after.get(path), signature, `unchanged: ${path}`);
  assert.equal(await readFile(join(w.harness, 'state.json'), 'utf8'), stateBytes, 'the state was not rewritten');
}

const commandEvents = async (w, command) => (await history(w)).filter(event => event.command === command);
const RUNS = {
  upgrade: { args: ['upgrade', '--yes'], env: { HARNESS_TEST_LATEST_VERSION: manifest.version }, success: /Applied upgrade/, ok: 'applied' },
  sync: { args: ['sync', '--yes'], env: {}, success: /Applied repairs|Ecosystem already in sync/, ok: 'repaired' }
};

for (const command of ['upgrade', 'sync']) {
  for (const kind of ['file-outside', 'dir-outside', 'dangling']) {
    test(`F1 ${command} --yes meets a ${kind} link: fails, names the link and the resolution, records failed, writes nothing`, { skip: skipWindows }, async () => {
      const fixture = await installedLink(kind);
      const eventsBefore = (await commandEvents(fixture.w, command)).length;
      const run = cli(fixture.w, RUNS[command].args, RUNS[command].env);
      assert.notEqual(run.status, 0, run.all);
      assert.ok(run.all.includes(fixture.link), `the diagnostic names the link:\n${run.all}`);
      assert.match(run.all, /orchestrator/);
      assert.match(run.all, RESOLUTION);
      assert.doesNotMatch(run.all, RUNS[command].success);
      assert.doesNotMatch(run.all, /Applied upgrade|Applied repairs/);
      assert.ok(!run.all.includes('a file of mine'), 'the content of the target is never printed');
      assert.match(run.stdout, /Applied: nothing/);
      assert.match(run.stdout, /Not applied: [^\n]*component files \(not installed: orchestrator, sdd-core\)/);
      const events = (await commandEvents(fixture.w, command)).slice(eventsBefore);
      assert.deepEqual(events.map(event => event.action), ['failed']);
      assert.equal(events[0].wrote, false);
      assert.equal(events[0].failed[0].operation, 'component files');
      assert.equal(events[0].failed[0].state, 'failed');
      await assertHomeUnchanged(fixture);
    });
  }

  test(`F2 ${command} --yes --json carries the failed status, the operation and a non-zero exit`, { skip: skipWindows }, async () => {
    const fixture = await installedLink('file-outside');
    const run = cli(fixture.w, [...RUNS[command].args, '--json'], RUNS[command].env);
    assert.notEqual(run.status, 0, run.all);
    const json = lastJson(run.stdout);
    assert.equal(json.ok, false);
    assert.equal(json.status, 'failed');
    assert.equal(json.failed[0].operation, 'component files');
    assert.ok(json.failed[0].reason.includes(fixture.link));
    assert.deepEqual((await commandEvents(fixture.w, command)).at(-1).action, 'failed');
    await assertHomeUnchanged(fixture);
  });

  test(`F3 after the link is replaced with a regular file a second ${command} succeeds and records success`, { skip: skipWindows }, async () => {
    const fixture = await installedLink('file-outside');
    assert.notEqual(cli(fixture.w, RUNS[command].args, RUNS[command].env).status, 0);
    await rm(fixture.link);
    await writeFile(fixture.link, 'a regular file now\n');
    const run = cli(fixture.w, RUNS[command].args, RUNS[command].env);
    assert.equal(run.status, 0, run.all);
    assert.match(run.stdout, RUNS[command].success);
    assert.equal(await readFile(fixture.targetFile, 'utf8'), fixture.content);
    assert.ok(!(await lstat(fixture.link)).isSymbolicLink());
    assert.equal((await commandEvents(fixture.w, command)).at(-1).action, command === 'upgrade' ? 'applied' : 'repaired');
    assert.equal(cli(fixture.w, ['doctor']).status, 0);
  });
}

test('F4 a clean upgrade and a clean sync print, exit and record exactly what they did before', async () => {
  const w = await world();
  assert.equal(cli(w, ['setup', '--yes']).status, 0);
  const upgrade = cli(w, RUNS.upgrade.args, RUNS.upgrade.env);
  assert.equal(upgrade.status, 0, upgrade.all);
  assert.match(upgrade.stdout, /Applied upgrade with the current CLI package\./);
  assert.match(upgrade.stdout, /Kairo Runtime global updated \(scope: agent-global\)/);
  assert.doesNotMatch(upgrade.all, /Component files not written|failed/);
  const upgradeEvent = (await commandEvents(w, 'upgrade')).at(-1);
  assert.equal(upgradeEvent.action, 'applied');
  assert.equal(upgradeEvent.wrote, true);
  assert.equal('failed' in upgradeEvent, false);
  const noop = cli(w, RUNS.sync.args);
  assert.equal(noop.status, 0, noop.all);
  assert.match(noop.stdout, /Ecosystem already in sync\. No changes needed\./);
  await rm(join(w.components, ORCH));
  const sync = cli(w, RUNS.sync.args);
  assert.equal(sync.status, 0, sync.all);
  assert.match(sync.stdout, /Applied repairs:/);
  assert.doesNotMatch(sync.all, /Component files not written|failed/);
  const syncEvent = (await commandEvents(w, 'sync')).at(-1);
  assert.equal(syncEvent.action, 'repaired');
  assert.equal('failed' in syncEvent, false);
  assert.ok(existsSync(join(w.components, ORCH)));
});

test('F5 the yes flag never overwrites a link: upgrade and sync with every consent flag leave the link and its target as they were', { skip: skipWindows }, async () => {
  const fixture = await installedLink('file-outside');
  for (const args of [['upgrade', '--yes', '--confirm'], ['upgrade', '--yes', '--no-preflight'], ['sync', '--yes', '--confirm'], ['sync', '--yes', '--no-preflight']]) {
    const run = cli(fixture.w, args, RUNS.upgrade.env);
    assert.notEqual(run.status, 0, `${args.join(' ')}\n${run.all}`);
    await assertHomeUnchanged(fixture);
  }
});

test('F6 sync with a drift elsewhere does not write it either when a component is linked: nothing at all is written', { skip: skipWindows }, async () => {
  const fixture = await installedLink('file-outside');
  const agents = join(fixture.w.home, '.codex/AGENTS.md');
  const stale = (await readFile(agents, 'utf8')).replace(/Kairo|Harness/g, 'Changed');
  await writeFile(agents, stale);
  fixture.before = await tree([fixture.w.extra, fixture.w.home]);
  const run = cli(fixture.w, ['sync', '--yes']);
  assert.notEqual(run.status, 0, run.all);
  assert.equal(await readFile(agents, 'utf8'), stale, 'the adapter configuration was not repaired either');
  await assertHomeUnchanged(fixture);
});

test('F7 an interactive upgrade and sync do not ask for a confirmation when a component is linked', { skip: skipWindows }, async () => {
  const fixture = await installedLink('file-outside');
  const { runHarnessUpgrade } = await import('../src/global/upgrade.js');
  const { runHarnessSync } = await import('../src/global/sync.js');
  const questions = [];
  const createPrompt = () => { const prompt = async question => { questions.push(question); return 'y'; }; prompt.close = async () => {}; return prompt; };
  const options = { packageRoot: repo, packageName: manifest.name, cliVersion: manifest.version, homeDir: fixture.w.home, interactive: true, createPrompt };
  const log = console.log;
  console.log = () => {};
  let upgrade;
  let sync;
  try {
    upgrade = await runHarnessUpgrade({ ...options, yes: true, fetchVersion: async () => manifest.version });
    sync = await runHarnessSync({ ...options, yes: true });
  } finally { console.log = log; }
  assert.deepEqual(questions, []);
  assert.deepEqual(collectInstallFailures(upgrade.result).map(failure => failure.label), ['component files']);
  assert.deepEqual(collectInstallFailures(sync.result).map(failure => failure.label), ['component files']);
  assert.equal(sync.action, 'failed');
  assert.equal(upgrade.wrote, false);
  await assertHomeUnchanged(fixture, { allowHistory: false });
});

// F8 doctor and status

function assertDoctorLinked(fixture, label) {
  const { w, link } = fixture;
  const doctor = cli(w, ['doctor']);
  assert.notEqual(doctor.status, 0, doctor.all);
  assert.ok(doctor.stdout.split('\n').some(line => line.startsWith(`[${label}`) && line.includes(link)), `a ${label} line names the link:\n${doctor.stdout}`);
  assert.match(doctor.stdout, RESOLUTION);
  assert.doesNotMatch(doctor.stdout, /Status: OK/);
  assert.doesNotMatch(doctor.stdout, /orchestrator\s+healthy/);
  assert.ok(!doctor.all.includes('a file of mine'), 'the content of the target is never printed');
  const json = lastJson(cli(w, ['doctor', '--json']).stdout);
  assert.equal(json.ok, false);
  const entry = json.checks.find(check => check.status === label);
  assert.ok(entry, `a ${label} check is in the JSON`);
  assert.equal(entry.componentId, 'orchestrator');
  assert.ok(entry.detail.includes(link));
  const health = json.componentHealth.find(item => item.id === 'orchestrator');
  assert.equal(health.status, label);
  assert.equal(json.componentHealth.find(item => item.id === 'sdd-core').status, 'healthy');
  return json;
}

for (const [kind, canonical] of [['file-outside', true], ['file-outside', false], ['file-inside', true], ['file-inside', false], ['dangling', false], ['dir-outside', true], ['components-outside', true]]) {
  test(`F8 doctor and status never report a linked component healthy (${kind}, ${canonical ? 'canonical' : 'different'} content): ${LABELS[kind]}`, { skip: skipWindows }, async () => {
    const fixture = await installedLink(kind, { canonical });
    const label = LABELS[kind];
    const before = await tree([fixture.w.extra, fixture.w.home]);
    const doctorJson = kind === 'components-outside' ? null : assertDoctorLinked(fixture, label);
    if (kind === 'components-outside') {
      const json = lastJson(cli(fixture.w, ['doctor', '--json']).stdout);
      assert.equal(json.ok, false);
      assert.ok(json.checks.some(check => check.status === label));
      assert.notEqual(cli(fixture.w, ['doctor']).status, 0);
    }
    const status = cli(fixture.w, ['status', '--json']);
    assert.notEqual(status.status, 0, status.all);
    const report = lastJson(status.stdout);
    assert.equal(report.ok, false);
    assert.equal(report.overall, 'failed');
    assert.ok(report.checks.some(check => check.status === label));
    assert.ok(report.components.every(component => component.id !== 'orchestrator' || component.status === label));
    assert.match(report.nextAction, /symbolic link/);
    assert.ok(doctorJson === null || doctorJson.checks.every(check => check.status !== 'ok' || !check.detail.includes(fixture.link)));
    // Doctor and status are read-only: the home is byte-identical, history included.
    const after = await tree([fixture.w.extra, fixture.w.home]);
    assert.deepEqual([...after.entries()], [...before.entries()]);
  });
}

test('F9 doctor and status on a home with no link keep their names, statuses and exit code', async () => {
  const w = await world();
  assert.equal(cli(w, ['setup', '--yes']).status, 0);
  const doctor = cli(w, ['doctor']);
  assert.equal(doctor.status, 0, doctor.all);
  assert.match(doctor.stdout, /Status: OK/);
  assert.match(doctor.stdout, /orchestrator\s+healthy/);
  assert.doesNotMatch(doctor.stdout, /CONFLICT|UNSAFE_TARGET/);
  const json = lastJson(cli(w, ['doctor', '--json']).stdout);
  assert.equal(json.ok, true);
  assert.ok(json.checks.every(check => ['ok', 'warning'].includes(check.status)));
  assert.ok(json.checks.some(check => check.name === '~/.harness/components/orchestrator/orchestrator.md' && check.status === 'ok'));
  assert.deepEqual(json.componentHealth.map(item => item.status), ['healthy', 'healthy']);
  const status = cli(w, ['status', '--json']);
  assert.equal(status.status, 0, status.all);
  assert.equal(lastJson(status.stdout).overall, 'ok');
});

test('F10 a doctor or status run is silent about links for a component that is a link to nothing Kairo installed and is not part of the state', { skip: skipWindows }, async () => {
  const w = await world();
  assert.equal(cli(w, ['setup', '--yes']).status, 0);
  // A link in the components directory for a component Kairo does not manage is not Kairo's business.
  await symlink(join(w.extra, 'else'), join(w.components, 'not-managed'));
  const doctor = cli(w, ['doctor']);
  assert.equal(doctor.status, 0, doctor.all);
  assert.doesNotMatch(doctor.stdout, /CONFLICT|UNSAFE_TARGET/);
});

// ------------------------------------------------------------------ G (MA25b correction batch)

const typeOf = value => (Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value);

test('G1 a moved components directory with a link in its place: every component is non-healthy with the right label, in text and JSON', { skip: skipWindows }, async () => {
  const fixture = await installedLink('components-outside');
  const before = await tree([fixture.w.extra, fixture.w.home]);
  const doctor = cli(fixture.w, ['doctor']);
  assert.notEqual(doctor.status, 0, doctor.all);
  assert.match(doctor.stdout, /orchestrator\s+UNSAFE_TARGET/);
  assert.match(doctor.stdout, /sdd-core\s+UNSAFE_TARGET/);
  assert.doesNotMatch(doctor.stdout, /\bhealthy\b/);
  assert.doesNotMatch(doctor.stdout, /Status: OK/);
  const json = lastJson(cli(fixture.w, ['doctor', '--json']).stdout);
  assert.equal(json.ok, false);
  assert.deepEqual(json.componentHealth.map(item => item.id), ['orchestrator', 'sdd-core']);
  for (const item of json.componentHealth) {
    assert.equal(item.status, 'UNSAFE_TARGET', item.id);
    assert.ok(item.checks.some(check => check.status === 'UNSAFE_TARGET'), `${item.id} lists the link check`);
  }
  const status = lastJson(cli(fixture.w, ['status', '--json']).stdout);
  assert.equal(status.ok, false);
  assert.ok(status.components.length >= 2);
  for (const component of status.components) assert.equal(component.status, 'UNSAFE_TARGET', component.id);
  for (const item of status.componentHealth) assert.equal(item.status, 'UNSAFE_TARGET', item.id);
  assert.deepEqual([...(await tree([fixture.w.extra, fixture.w.home])).entries()], [...before.entries()]);
});

test('G1b the same moved directory with a dangling or inside target gives CONFLICT or UNSAFE_TARGET to every component, never ok', { skip: skipWindows }, async () => {
  const w = await world();
  assert.equal(cli(w, ['setup', '--yes']).status, 0);
  await rm(w.components, { recursive: true });
  await symlink(join(w.harness, 'not-there'), w.components);
  const json = lastJson(cli(w, ['doctor', '--json']).stdout);
  assert.equal(json.ok, false);
  assert.ok(json.componentHealth.length >= 2);
  for (const item of json.componentHealth) assert.equal(item.status, 'CONFLICT', item.id);
  assert.ok(json.checks.every(check => check.status !== 'ok' || !String(check.name).includes('components/')));
});

test('G2 a link under one component leaves the other component healthy and labels only the affected one', { skip: skipWindows }, async () => {
  const fixture = await installedLink('dir-outside');
  const json = lastJson(cli(fixture.w, ['doctor', '--json']).stdout);
  assert.equal(json.componentHealth.find(item => item.id === 'orchestrator').status, 'UNSAFE_TARGET');
  assert.equal(json.componentHealth.find(item => item.id === 'sdd-core').status, 'healthy');
});

test('G3 a failed sync keeps every pre-existing JSON key with its type and puts the backups of the run under a new field', { skip: skipWindows }, async () => {
  const good = await world();
  assert.equal(cli(good, ['setup', '--yes']).status, 0);
  await writeFile(join(good.components, ORCH), 'tampered\n');
  const ok = cli(good, ['sync', '--yes', '--json']);
  assert.equal(ok.status, 0, ok.all);
  const okJson = lastJson(ok.stdout);
  const fixture = await installedLink('file-outside');
  // One snapshot exists before the failed run: the numeric `backups` field is its count, not the run's list.
  await mkdir(join(fixture.w.harness, 'backups', '2026-01-01T00-00-00-000Z'), { recursive: true });
  await writeFile(join(fixture.w.harness, 'backups', '2026-01-01T00-00-00-000Z', 'kept.md'), 'an older snapshot\n');
  const snapshots = lastJson(cli(fixture.w, ['status', '--json']).stdout).backups;
  const bad = cli(fixture.w, ['sync', '--yes', '--json']);
  assert.notEqual(bad.status, 0, bad.all);
  const badJson = lastJson(bad.stdout);
  for (const key of Object.keys(okJson)) {
    if (!(key in badJson)) continue;
    assert.equal(typeOf(badJson[key]), typeOf(okJson[key]), `type of ${key}`);
  }
  assert.equal(typeof badJson.backups, 'number');
  assert.ok(snapshots >= 1, 'one snapshot exists before the failed run');
  assert.equal(badJson.backups, snapshots);
  assert.ok(Array.isArray(badJson.backupsOfRun), 'the backups of the run are a separate array field');
  assert.equal(badJson.ok, false);
  assert.equal(badJson.status, 'failed');
});

test('G4 a failed upgrade JSON report has the typed failure fields', { skip: skipWindows }, async () => {
  const fixture = await installedLink('file-outside');
  const run = cli(fixture.w, [...RUNS.upgrade.args, '--json'], RUNS.upgrade.env);
  assert.notEqual(run.status, 0, run.all);
  const json = lastJson(run.stdout);
  const types = { ok: 'boolean', status: 'string', command: 'string', failed: 'array', exitCode: 'number', applied: 'array', notApplied: 'array', backups: 'array', recovery: 'array' };
  for (const [key, type] of Object.entries(types)) assert.equal(typeOf(json[key]), type, key);
  assert.equal(json.command, 'upgrade');
});

test('G5 the guided flow with a component link conflict never asks Apply these changes, writes nothing and exits non-zero', { skip: skipWindows }, async () => {
  const fixture = await linkFixture('file-outside');
  const run = await guided(fixture.w, { answers: ['codex'] });
  assert.equal(run.exitCode, 1, run.errors + run.text);
  assert.equal(run.asked.some(question => /Apply these changes/.test(question)), false, `asked: ${run.asked.join(' | ')}`);
  const all = `${run.text}\n${run.errors}`;
  assert.ok(all.includes(fixture.link), 'the link path is printed');
  assert.match(all, RESOLUTION);
  assert.match(all, /Nothing will be written/);
  assert.doesNotMatch(all, /Step 4 of 4|harness setup: done/);
  await assertLinkIntact(fixture);
  assert.equal(hasState(fixture.w), false);
});

test('G6 the guided flow without a conflict asks Apply these changes exactly once and finishes as before', async () => {
  const w = await world();
  const run = await guided(w, { answers: ['codex'] });
  assert.equal(run.exitCode, 0, run.errors + run.text);
  assert.equal(run.asked.filter(question => /Apply these changes/.test(question)).length, 1);
  assert.match(run.text, /Step 4 of 4: Verify/);
});

test('G7 the preflight summary of upgrade and sync states the link conflict and never says clean or no planned changes', { skip: skipWindows }, async () => {
  for (const command of ['upgrade', 'sync']) {
    const fixture = await installedLink('file-outside');
    const run = cli(fixture.w, RUNS[command].args, RUNS[command].env);
    assert.notEqual(run.status, 0, run.all);
    const summary = run.stdout.slice(0, run.stdout.indexOf(`${command} failed`));
    assert.match(summary, /Component link conflict/, command);
    assert.ok(summary.includes(fixture.link), `${command}: the preflight names the link`);
    assert.doesNotMatch(summary, /No managed changes|Planned managed changes: none/, command);
  }
});

test('G8 the preflight summary of a clean home keeps its text', async () => {
  const w = await world();
  assert.equal(cli(w, ['setup', '--yes']).status, 0);
  const run = cli(w, RUNS.upgrade.args, RUNS.upgrade.env);
  assert.equal(run.status, 0, run.all);
  assert.match(run.stdout, /Summary: No managed changes\./);
  assert.match(run.stdout, /Planned managed changes: none/);
  assert.doesNotMatch(run.stdout, /Component link conflict/);
});

// ------------------------------------------------------------------ H (MA25b second correction): a skipped question is never consent

test('H1 guided flow, conflict detected: the apply is never called, nothing is written, no question is asked, the exit is non-zero', { skip: skipWindows }, async () => {
  const fixture = await linkFixture('file-outside');
  const calls = [];
  const run = await guided(fixture.w, {
    answers: ['codex'],
    // The link disappears as soon as anything is asked to apply: a regression would write without a yes.
    setupHarness: async opts => {
      calls.push(opts);
      await rm(fixture.link, { force: true });
      return runGlobalSetup(opts, manifest, repo);
    }
  });
  assert.deepEqual(calls, [], 'the apply (the setup of the harness) is never called on a detected conflict');
  assert.equal(run.exitCode, 1, run.errors + run.text);
  assert.equal(run.asked.some(question => /Apply these changes/.test(question)), false);
  const all = `${run.text}\n${run.errors}`;
  assert.ok(all.includes(fixture.link));
  assert.match(all, RESOLUTION);
  assert.match(all, /Nothing will be written/);
  assert.doesNotMatch(all, /Step 4 of 4|harness setup: done/);
  assert.match(run.text, /Applied: nothing/);
  assert.match(run.text, /Not applied: [^\n]*component files/);
  await assertLinkIntact(fixture);
  assert.equal(hasState(fixture.w), false);
});

function interactiveArgs(w, extra = {}) {
  const asked = [];
  const createPrompt = () => { const prompt = async question => { asked.push(question); return 'y'; }; prompt.close = async () => {}; return prompt; };
  return { asked, args: { packageRoot: repo, packageName: manifest.name, cliVersion: manifest.version, homeDir: w.home, workspaceRoot: w.project, yes: false, confirm: false, preflight: false, interactive: true, createPrompt, ...extra } };
}

test('H2 interactive sync with a detected conflict never calls the apply: failed result, no question, no write', { skip: skipWindows }, async () => {
  const fixture = await installedLink('file-outside');
  const { asked, args } = interactiveArgs(fixture.w);
  const outcome = await runHarnessSync(args);
  assert.equal(outcome.action, 'failed');
  assert.equal(outcome.wrote, false);
  assert.deepEqual(asked, []);
  assert.equal(outcome.failures[0].label, 'component files');
  assert.equal(blockedBeforeWrite(outcome.result), false, 'the result is the read-only plan, not the result of an apply that stopped in its preflight');
  await assertHomeUnchanged(fixture, { allowHistory: false });
});

test('H3 interactive upgrade with the yes flag and a detected conflict never calls the apply', { skip: skipWindows }, async () => {
  const fixture = await installedLink('file-outside');
  const { asked, args } = interactiveArgs(fixture.w, { yes: true, fetchVersion: async () => manifest.version });
  const outcome = await runHarnessUpgrade(args);
  assert.equal(outcome.wrote, false);
  assert.deepEqual(asked, []);
  assert.equal(outcome.failures[0].label, 'component files');
  assert.equal(blockedBeforeWrite(outcome.result), false, 'the result is the read-only plan, not the result of an apply that stopped in its preflight');
  await assertHomeUnchanged(fixture, { allowHistory: false });
});

test('H4 interactive sync and upgrade without a conflict still ask once and apply', async () => {
  const w = await world();
  assert.equal(cli(w, ['setup', '--yes']).status, 0);
  await rm(join(w.components, ORCH));
  const sync = interactiveArgs(w);
  const synced = await runHarnessSync(sync.args);
  assert.equal(synced.action, 'repaired');
  assert.equal(sync.asked.length, 1);
  const up = interactiveArgs(w, { yes: true, fetchVersion: async () => manifest.version });
  const upgraded = await runHarnessUpgrade(up.args);
  assert.equal(upgraded.wrote, true);
  assert.equal(up.asked.length, 1);
});

test('H5 the control-plane envelope keys win over extras; only ok false is a deliberate override; other outputs are byte-identical', () => {
  const report = { ok: true, overall: 'ok', agents: [], components: [], componentHealth: [], checks: [], backups: 2, nextAction: 'x', policy: {} };
  const baseline = (r, extras) => JSON.stringify({ ok: r.ok, overall: r.overall, agents: r.agents, components: r.components, componentHealth: r.componentHealth ?? r.components, checks: r.checks, backups: r.backups, nextAction: r.nextAction, policy: r.policy, cliVersion: '1', ...extras });
  const plain = { action: 'noop', wrote: false, repairs: [] };
  assert.equal(JSON.stringify(buildControlPlaneJson(report, { cliVersion: '1', extras: plain })), baseline(report, plain), 'no collision: byte-identical');
  assert.equal(JSON.stringify(buildControlPlaneJson(report, { cliVersion: '1' })), baseline(report, {}));
  const failedReport = { ...report, ok: false, overall: 'failed' };
  const failure = { action: 'failed', ok: false, status: 'failed' };
  assert.equal(JSON.stringify(buildControlPlaneJson(failedReport, { cliVersion: '1', extras: failure })), baseline(failedReport, failure), 'the ok false override keeps today\'s bytes');
  const mixed = buildControlPlaneJson(report, { cliVersion: '1', extras: { backups: [], overall: 'hijacked', nextAction: 'y', cliVersion: '9', ok: false, more: 1 } });
  assert.equal(mixed.backups, 2);
  assert.equal(mixed.overall, 'ok');
  assert.equal(mixed.nextAction, 'x');
  assert.equal(mixed.cliVersion, '1');
  assert.equal(mixed.ok, false);
  assert.equal(mixed.more, 1);
  assert.equal(buildControlPlaneJson(report, { cliVersion: '1', extras: { ok: true } }).ok, true);
  assert.equal(buildControlPlaneJson({ ...report, ok: false }, { cliVersion: '1', extras: { ok: true } }).ok, false, 'only false overrides');
});
