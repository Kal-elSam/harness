// First adapter cut for `kairo team exec`: --sandbox, --cwd validation, --no-git-check, --output-file, --search, TMPDIR validation and
// argument-override protection. Offline: every provider process is an injected fake, isModelExecutable is a stub, and home, project,
// ledger and temporary directories live in a scratch directory. No model is called. This cut prepares the Codex adapter only; it does
// not add grants, admission or routing changes.
// Ported from afcc2ea78 onto the governed-first-run base: a legacy role launch needs a ROUTED seat (test/exec-route-gate-repro.test.js
// pins that gate), so every role launch here reads a route whose seat is the launched model; a governed role launch adds
// --ignore-user-config and a review role is read-only by itself, so the expected argv of role launches follows the base adapter.
import test from 'node:test';
import { containedClaudeArgv, containmentFake } from './helpers/containment-fake.mjs';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile, lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { runTeamExecCli } from '../src/global/team/team-exec.js';
import { launchLedgerPath } from '../src/global/team/launch-ledger.js';
import { projectKeyForPath } from '../src/global/next/project-key.js';
import { parseArgs } from '../src/cli.js';
import codex from '../src/global/runtime/execution-adapters/codex.js';
import { assertSafeTempEnv, resolveScopedOutputFile } from '../src/global/runtime/provider-env.js';

const rowsOf = async path => (await readFile(path, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line));

/** Scratch world: a real (canonical) base with project, home, codex home and a controlled temp dir. git:false leaves the project outside any repository. */
async function world(t, { git = true } = {}) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'kairo-exec-adapter-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'project'), home = join(base, 'home'), codexHome = join(base, 'codex-home'), tmp = join(base, 'tmp');
  for (const dir of [root, home, codexHome, tmp]) await mkdir(dir);
  if (git) execFileSync('git', ['init', '-q', root]);
  return { base, root, home, codexHome, tmp, env: { PATH: process.env.PATH, HOME: home, CODEX_HOME: codexHome, TMPDIR: tmp } };
}

/** exec through its public entry: fake spawn, stubbed executability, no real provider. Records spawns, trace calls and ledger rows. */
async function exec(w, options, { task = 'do the work\n', deps = {}, root = w.root } = {}) {
  const errors = [], spawns = [], traces = [], saved = process.exitCode;
  const launched = { provider: 'codex', model: 'gpt-any', cwd: root, ...options };
  const code = await runTeamExecCli(launched,
    { homeDir: w.home, env: w.env, stdin: Readable.from([task]), stdout: { write() {} }, stderr: { write: x => errors.push(String(x)) },
      readTeamRoute: async args => ({ decision: 'ROUTED', role: args.role, provider: launched.provider, model: { modelId: launched.model } }),
      isModelExecutable: async () => true, readCatalogs: async () => [], requireSubscriptionSession: false,
     containmentDeps: containmentFake(), verifyClaudeReadOnlySandbox: async () => ({ verified: true }), verifyCodexReadOnlySandbox: async () => ({ verified: true }), // B2 test seam: a Reviewer launch never runs a real sandbox canary here (the canary has its own tests)
      appendRoutingTrace: async (home, projectRoot, entry) => { traces.push({ projectRoot, entry }); },
      spawn: (command, args, spawnOptions) => { spawns.push({ command, args, options: spawnOptions }); const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
        queueMicrotask(() => { child.stdout.end('ok\n'); child.stderr.end(''); child.emit('close', 0, null); }); return child; }, ...deps });
  process.exitCode = saved;
  return { code, errors: errors.join(''), spawns, traces, ledger: await rowsOf(launchLedgerPath(w.home, w.root)) };
}
/** A refused launch: exit 1, a clear message, nothing spawned, no ledger row, no trace. */
function assertRefused(ran, pattern) {
  assert.equal(ran.code, 1);
  assert.match(ran.errors, pattern);
  assert.equal(ran.spawns.length, 0, 'nothing was spawned');
  assert.deepEqual(ran.ledger, [], 'no ledger row');
  assert.deepEqual(ran.traces, [], 'no routing trace');
}
const flagCount = (args, flag) => args.filter(arg => arg === flag).length;
const execArgs = args => args.slice(args.indexOf('exec'));

// ---------- CLI parsing ----------

test('parseArgs accepts the new team exec options, both spellings, and rejects repeats', () => {
  const o = parseArgs(['team', 'exec', '--provider', 'codex', '--model', 'm', '--sandbox', 'read-only', '--no-git-check', '--output-file', '/tmp/out.md', '--search']).options;
  assert.deepEqual([o.sandbox, o.noGitCheck, o.outputFile, o.search], ['read-only', true, '/tmp/out.md', true]);
  const eq = parseArgs(['team', 'exec', '--sandbox=workspace-write', '--output-file=/tmp/out.md']).options;
  assert.deepEqual([eq.sandbox, eq.outputFile], ['workspace-write', '/tmp/out.md']);
  const plain = parseArgs(['team', 'exec', '--provider', 'codex', '--model', 'm']).options;
  assert.deepEqual([plain.sandbox, plain.noGitCheck, plain.outputFile, plain.search], [undefined, undefined, undefined, undefined]);
  assert.throws(() => parseArgs(['team', 'exec', '--sandbox', 'read-only', '--sandbox', 'workspace-write']), /Repeated --sandbox/);
  assert.throws(() => parseArgs(['team', 'exec', '--sandbox=read-only', '--sandbox=read-only']), /Repeated --sandbox/);
  assert.throws(() => parseArgs(['team', 'exec', '--output-file', '/a', '--output-file', '/b']), /Repeated --output-file/);
  assert.throws(() => parseArgs(['team', 'exec', '--search', '--search']), /Repeated --search/);
  assert.throws(() => parseArgs(['team', 'exec', '--no-git-check', '--no-git-check']), /Repeated --no-git-check/);
  assert.throws(() => parseArgs(['team', 'exec', '--sandbox']), /Missing value for --sandbox/);
  assert.throws(() => parseArgs(['team', 'exec', '--output-file']), /Missing value for --output-file/);
});

test('the new options belong to team exec only and extra input never passes through to Codex', () => {
  assert.throws(() => parseArgs(['team', 'route', '--sandbox', 'read-only']), /Unknown option "--sandbox"/);
  assert.throws(() => parseArgs(['team', 'route', '--search']), /Unknown option "--search"/);
  assert.throws(() => parseArgs(['team', 'exec', '--provider', 'codex', '--model', 'm', '--approve-for-me']), /Unknown option "--approve-for-me"/);
  assert.throws(() => parseArgs(['team', 'exec', '--provider', 'codex', '--model', 'm', '--', '--sandbox', 'danger-full-access']), /Unknown option "--"/);
  assert.throws(() => parseArgs(['team', 'exec', '--provider', 'codex', '--model', 'm', 'extra']), /Unknown option "extra"/);
});

// ---------- 1. --sandbox ----------

test('S1 --sandbox read-only launches through the read-only path: one --sandbox read-only, no --approve-for-me', async t => {
  // A roleless launch and a Builder launch are writable by default, so only the explicit option makes them read-only.
  for (const role of [undefined, 'Builder']) {
    const w = await world(t);
    const ran = await exec(w, { ...(role ? { role } : {}), sandbox: 'read-only' });
    assert.deepEqual([ran.code, ran.errors, ran.spawns.length], [0, '', 1]);
    const { args } = ran.spawns[0];
    assert.deepEqual(execArgs(args), ['exec', '--json', '--sandbox', 'read-only', '--ignore-user-config', 'do the work\n']);
    assert.equal(flagCount(args, '--sandbox'), 1);
    assert.equal(args.includes('--approve-for-me'), false);
    assert.equal(args.includes('--dangerously-bypass-approvals-and-sandbox'), false);
    assert.equal(ran.spawns[0].options.cwd, w.root);
    assert.deepEqual(ran.ledger.map(row => [row.source, row.role, row.status ?? null]), [['launch', role ?? 'task', null], ['outcome', role ?? 'task', 'completed']]);
  }
});

test('S1 --sandbox workspace-write (Builder) keeps the existing permissions path and equals the default launch', async t => {
  const w = await world(t);
  const explicit = await exec(w, { role: 'Builder', sandbox: 'workspace-write' });
  const w2 = await world(t);
  const implicit = await exec(w2, { role: 'Builder' });
  assert.deepEqual([explicit.code, explicit.errors], [0, '']);
  // A governed (role) launch ignores the user config on the base; the permissions path stays --approve-for-me.
  assert.deepEqual(execArgs(explicit.spawns[0].args), ['exec', '--json', '--approve-for-me', '--ignore-user-config', 'do the work\n']);
  assert.equal(flagCount(explicit.spawns[0].args, '--sandbox'), 0);
  // The default is the existing one: workspace-write through --approve-for-me. Making a sandbox mandatory belongs to the later grant gate.
  assert.deepEqual(execArgs(implicit.spawns[0].args), execArgs(explicit.spawns[0].args));
});

test('S1 with no new option the Codex argv is exactly the existing one', async t => {
  const w = await world(t);
  const ran = await exec(w, { role: 'Builder', effort: 'high' });
  assert.equal(ran.code, 0);
  const { args } = ran.spawns[0];
  assert.deepEqual(args.slice(0, 2), ['-c', 'model_reasoning_effort="high"']);
  assert.deepEqual(execArgs(args), ['exec', '--json', '--approve-for-me', '--ignore-user-config', 'do the work\n']);
  assert.deepEqual(args.slice(args.indexOf('--model'), args.indexOf('--model') + 2), ['--model', 'gpt-any']);
  for (const flag of ['--', '-o', '--search', '--sandbox']) assert.equal(args.includes(flag), false, flag);
  const w2 = await world(t);
  const roleless = await exec(w2, {});
  assert.deepEqual(execArgs(roleless.spawns[0].args), ['exec', '--json', '--approve-for-me', 'do the work\n']);
});

test('S1 an unknown --sandbox value is refused before any spawn, ledger row or trace', async t => {
  const w = await world(t);
  for (const sandbox of ['danger-full-access', 'READ-ONLY', '', 'read-only,workspace-write', 'workspace-write ']) {
    assertRefused(await exec(w, { sandbox }), /Invalid --sandbox .*Use read-only or workspace-write\./);
  }
});

test('S1 every new option is rejected for a non-Codex provider before any spawn, ledger row or trace', async t => {
  const w = await world(t);
  const out = join(w.tmp, 'out.md');
  for (const provider of ['claude', 'opencode', 'cursor', 'pi', 'gemini']) {
    assertRefused(await exec(w, { provider, model: 'm', sandbox: 'read-only' }), /Explicit --sandbox is only supported for codex\./);
    assertRefused(await exec(w, { provider, model: 'm', outputFile: out }), /Explicit --output-file is only supported for codex\./);
    assertRefused(await exec(w, { provider, model: 'm', search: true }), /Explicit --search is only supported for codex\./);
  }
});

// ---------- 2. --cwd ----------

test('S2 --cwd must exist and be a directory: a missing path, a file and a dangling link are refused before any spawn', async t => {
  const w = await world(t);
  const file = join(w.base, 'a-file'); await writeFile(file, 'x');
  const dangling = join(w.base, 'dangling'); await symlink(join(w.base, 'nowhere'), dangling);
  assertRefused(await exec(w, {}, { root: join(w.base, 'missing') }), /--cwd does not exist or cannot be resolved: .*missing/);
  assertRefused(await exec(w, {}, { root: file }), /--cwd is not a directory: .*a-file/);
  assertRefused(await exec(w, {}, { root: dangling }), /--cwd does not exist or cannot be resolved: .*dangling/);
});

test('S2 a --cwd symlink resolves to its target: spawn, ledger and trace use the real path', async t => {
  const w = await world(t);
  const link = join(w.base, 'link-to-project'); await symlink(w.root, link);
  const ran = await exec(w, { sandbox: 'read-only' }, { root: link });
  assert.deepEqual([ran.code, ran.errors], [0, '']);
  assert.equal(ran.spawns[0].options.cwd, w.root);
  assert.equal(ran.ledger.length, 2, 'the ledger is keyed by the real path');
  assert.ok(ran.traces.length >= 1);
  assert.ok(ran.traces.every(entry => entry.projectRoot === w.root));
});

test('S2 inside a git repository --cwd keeps the git-root resolution (a subdirectory launches at the repository root)', async t => {
  const w = await world(t);
  const sub = join(w.root, 'src', 'deep'); await mkdir(sub, { recursive: true });
  const ran = await exec(w, { sandbox: 'read-only' }, { root: sub });
  assert.deepEqual([ran.code, ran.errors], [0, '']);
  assert.equal(ran.spawns[0].options.cwd, w.root);
});

// ---------- 3. --no-git-check ----------

test('S3 outside git: refused without --no-git-check, accepted with it using the validated real directory', async t => {
  const w = await world(t, { git: false });
  assertRefused(await exec(w, { sandbox: 'read-only' }), /^Architect requires a Git repository: .*project\n$/);
  const ran = await exec(w, { sandbox: 'read-only', noGitCheck: true });
  assert.deepEqual([ran.code, ran.errors], [0, '']);
  assert.equal(ran.spawns.length, 1);
  assert.equal(ran.spawns[0].options.cwd, w.root);
  // Ledger and session directory are keyed by the validated real directory, exactly like any project.
  assert.equal(launchLedgerPath(w.home, w.root).includes(projectKeyForPath(w.root)), true);
  assert.deepEqual(ran.ledger.map(row => row.source), ['launch', 'outcome']);
  assert.ok(ran.traces.every(entry => entry.projectRoot === w.root));
});

test('S3 --no-git-check relaxes only the git requirement: invalid sandbox, bad cwd and non-Codex options still refuse', async t => {
  const w = await world(t, { git: false });
  assertRefused(await exec(w, { noGitCheck: true, sandbox: 'danger-full-access' }), /Invalid --sandbox/);
  assertRefused(await exec(w, { noGitCheck: true }, { root: join(w.base, 'missing') }), /--cwd does not exist/);
  assertRefused(await exec(w, { noGitCheck: true, provider: 'claude', model: 'm', sandbox: 'read-only' }), /only supported for codex/);
  assertRefused(await exec(w, { noGitCheck: true, outputFile: `${w.tmp}/../x` }), /--output-file/);
  assertRefused(await exec({ ...w, env: { ...w.env, TMPDIR: w.home } }, { noGitCheck: true }), /TMPDIR/);
});

test('S3 inside a git repository --no-git-check changes nothing', async t => {
  const w = await world(t);
  const plain = await exec(w, { sandbox: 'read-only' });
  const w2 = await world(t);
  const checked = await exec(w2, { sandbox: 'read-only', noGitCheck: true });
  assert.deepEqual(checked.spawns[0].args, plain.spawns[0].args);
  assert.equal(checked.spawns[0].options.cwd, w2.root);
});

test('S3 --no-git-check follows a symlinked directory and only a missing git repository is relaxed (other resolution errors stay)', async t => {
  const w = await world(t, { git: false });
  const link = join(w.base, 'plain-link'); await symlink(w.root, link);
  const ran = await exec(w, { noGitCheck: true }, { root: link });
  assert.equal(ran.spawns[0].options.cwd, await realpath(link));
  const boom = await exec(w, { noGitCheck: true }, { deps: { resolveRoot: async () => { throw new Error('Resolved cwd is outside the Git project root.'); } } });
  assert.equal(boom.code, 1);
  assert.match(boom.errors, /outside the Git project root/);
});

// ---------- 4. --output-file ----------

test('S4 --output-file inside the temp root passes Codex native -o once, adapter-built, and Kairo never creates the file', async t => {
  const w = await world(t);
  const out = join(w.tmp, 'last.md');
  const ran = await exec(w, { role: 'Reviewer', sandbox: 'read-only', outputFile: out });
  assert.deepEqual([ran.code, ran.errors], [0, '']);
  const { args } = ran.spawns[0];
  assert.deepEqual(execArgs(args), ['exec', '--json', '-o', out, '--sandbox', 'read-only', '--ignore-user-config', 'do the work\n']);
  assert.equal(flagCount(args, '-o'), 1);
  await assert.rejects(stat(out), { code: 'ENOENT' });
});

test('S4 --output-file is resolved through its real parent directory', async t => {
  const w = await world(t);
  const alias = join(w.base, 'tmp-alias'); await symlink(w.tmp, alias);
  const ran = await exec(w, { sandbox: 'read-only', outputFile: join(alias, 'last.md') });
  assert.equal(ran.code, 0);
  assert.equal(ran.spawns[0].args[ran.spawns[0].args.indexOf('-o') + 1], join(w.tmp, 'last.md'));
});

test('S4 --output-file outside the allowed temp roots is refused before any spawn', async t => {
  const w = await world(t);
  assertRefused(await exec(w, { outputFile: '/usr/kairo-out.md' }), /--output-file .*outside the allowed temporary roots/);
  assertRefused(await exec(w, { outputFile: '/' }), /--output-file/);
});

test('S4 --output-file refuses relative, dotdot, NUL, missing parent, directory and symlinked targets', async t => {
  const w = await world(t);
  assertRefused(await exec(w, { outputFile: 'out.md' }), /--output-file must be an absolute path/);
  assertRefused(await exec(w, { outputFile: `${w.tmp}/a/../out.md` }), /--output-file must not contain a \.\. segment/);
  assertRefused(await exec(w, { outputFile: `${w.tmp}/out\0.md` }), /--output-file must not contain a NUL/);
  assertRefused(await exec(w, { outputFile: join(w.tmp, 'no-such-dir', 'out.md') }), /--output-file parent directory does not exist/);
  await mkdir(join(w.tmp, 'a-dir'));
  assertRefused(await exec(w, { outputFile: join(w.tmp, 'a-dir') }), /--output-file is not a regular file/);
  await writeFile(join(w.base, 'victim'), 'keep');
  await symlink(join(w.base, 'victim'), join(w.tmp, 'link.md'));
  assertRefused(await exec(w, { outputFile: join(w.tmp, 'link.md') }), /--output-file is a symbolic link/);
  assert.equal(await readFile(join(w.base, 'victim'), 'utf8'), 'keep');
  await symlink('/usr', join(w.tmp, 'escape'));
  assertRefused(await exec(w, { outputFile: join(w.tmp, 'escape', 'out.md') }), /outside the allowed temporary roots/);
  assertRefused(await exec(w, { outputFile: 5 }), /--output-file must be an absolute path/);
});

test('S4 an existing regular file under the temp root is accepted (Codex overwrites it)', async t => {
  const w = await world(t);
  const out = join(w.tmp, 'again.md'); await writeFile(out, 'old');
  const ran = await exec(w, { outputFile: out });
  assert.equal(ran.code, 0);
  assert.equal(await readFile(out, 'utf8'), 'old', 'Kairo does not touch the file');
  assert.equal((await lstat(out)).isFile(), true);
});

// ---------- 5. --search ----------

test('S5 --search is explicit, off by default, and placed before exec as a top-level Codex flag', async t => {
  const w = await world(t);
  const off = await exec(w, { role: 'Researcher', sandbox: 'read-only' });
  assert.equal(off.spawns[0].args.includes('--search'), false);
  const w2 = await world(t);
  const on = await exec(w2, { role: 'Researcher', sandbox: 'read-only', search: true, effort: 'high' });
  assert.deepEqual([on.code, on.errors], [0, '']);
  const { args } = on.spawns[0];
  assert.equal(flagCount(args, '--search'), 1);
  assert.ok(args.indexOf('--search') < args.indexOf('exec'), '--search precedes exec');
  assert.deepEqual(execArgs(args), ['exec', '--json', '--sandbox', 'read-only', '--ignore-user-config', 'do the work\n']);
});

test('S5 --search cannot be combined with --verify-provider (the verified launch puts exec first): refused, never dropped', async t => {
  const w = await world(t);
  assertRefused(await exec(w, { search: true, verifyProvider: true }), /--search cannot be combined with --verify-provider/);
});

test('S5 a non-boolean --search or --no-git-check value is refused', async t => {
  const w = await world(t);
  assertRefused(await exec(w, { search: 'yes' }), /Invalid --search/);
  assertRefused(await exec(w, { noGitCheck: 'yes' }), /Invalid --no-git-check/);
});

// ---------- 6. TMPDIR ----------

test('S6 a valid TMPDIR passes through unchanged and an unset TMPDIR is fine', async t => {
  const w = await world(t);
  const ran = await exec(w, { sandbox: 'read-only' });
  assert.equal(ran.code, 0);
  assert.equal(ran.spawns[0].options.env.TMPDIR, w.tmp);
  const { TMPDIR, ...withoutTmp } = w.env;
  const unset = await exec({ ...w, env: withoutTmp }, { sandbox: 'read-only' });
  assert.deepEqual([unset.code, unset.errors], [0, '']);
  assert.equal(Object.hasOwn(unset.spawns[0].options.env, 'TMPDIR'), false);
});

test('S6 TMPDIR, TMP and TEMP pointing at home, the work dir, inside the work dir, a file, a missing path or a relative path are refused before spawn', async t => {
  const w = await world(t);
  const file = join(w.base, 'afile'); await writeFile(file, 'x');
  await mkdir(join(w.root, 'scratch'));
  const bad = { home: w.home, work: w.root, 'inside work': join(w.root, 'scratch'), file, missing: join(w.base, 'missing'), relative: 'tmp', empty: '' };
  for (const [name, value] of Object.entries(bad)) {
    for (const key of ['TMPDIR', 'TMP', 'TEMP']) {
      assertRefused(await exec({ ...w, env: { ...w.env, [key]: value } }, { sandbox: 'read-only' }), new RegExp(`${key} `));
    }
  }
});

test('S6 a TMPDIR symlink that escapes the allowed temp roots is refused, one that stays inside is accepted', async t => {
  const w = await world(t);
  const escape = join(w.tmp, 'escape'); await symlink('/usr', escape);
  assertRefused(await exec({ ...w, env: { ...w.env, TMPDIR: escape } }, {}), /TMPDIR .*outside the allowed temporary roots/);
  const inside = join(w.base, 'tmp-alias'); await symlink(w.tmp, inside);
  const ran = await exec({ ...w, env: { ...w.env, TMPDIR: inside } }, {});
  assert.equal(ran.code, 0);
});

test('S6 TMPDIR outside every allowed temp root is refused (home-like directory)', async t => {
  const w = await world(t);
  assertRefused(await exec({ ...w, env: { ...w.env, TMPDIR: '/usr' } }, {}), /TMPDIR .*outside the allowed temporary roots/);
});

test('S6 assertSafeTempEnv: ownership is enforced, the shared /tmp roots need the sticky bit, other variables are ignored', async t => {
  const w = await world(t);
  assert.doesNotThrow(() => assertSafeTempEnv({ TMPDIR: w.tmp }, { workDir: w.root }));
  assert.throws(() => assertSafeTempEnv({ TMPDIR: w.tmp }, { workDir: w.root, uid: (process.getuid?.() ?? 0) + 1 }), /not owned by the current user/);
  assert.doesNotThrow(() => assertSafeTempEnv({ TMPDIR: '/tmp' }, { workDir: w.root }), 'the shared sticky /tmp root is accepted although root owns it');
  assert.doesNotThrow(() => assertSafeTempEnv({ PATH: '/nonexistent', HOME: '/nonexistent' }, { workDir: w.root }));
  assert.doesNotThrow(() => assertSafeTempEnv({}, {}));
});

test('S6 the Codex adapter itself refuses an unsafe TMPDIR and an unsafe output file, whoever calls buildLaunch', async t => {
  const w = await world(t);
  // catalogAdmittedModel: the base billing gate (L8) needs the model's catalog listing, which team exec verifies before buildLaunch.
  const base = { task: 'x', cwd: w.root, model: 'm', env: w.env, permissions: ['read-only'], catalogAdmittedModel: 'm' };
  assert.doesNotThrow(() => codex.buildLaunch(base));
  assert.throws(() => codex.buildLaunch({ ...base, env: { ...w.env, TMPDIR: w.home } }), /TMPDIR/);
  assert.throws(() => codex.buildLaunch({ ...base, outputFile: '/usr/x' }), /--output-file/);
  assert.throws(() => resolveScopedOutputFile('relative'), /absolute/);
});

test('S6 TMPDIR validation applies to Codex only: another provider launches unchanged', async t => {
  const w = await world(t);
  const ran = await exec({ ...w, env: { ...w.env, TMPDIR: w.home } }, { provider: 'claude', model: 'claude-sonnet-5-5' });
  assert.deepEqual([ran.code, ran.errors, ran.spawns.length], [0, '', 1]);
});

// ---------- 7. argument override protection ----------

test('S7 a task that looks like flags appears only after -- and exactly one sandbox setting exists', async t => {
  const w = await world(t);
  const task = '--sandbox danger-full-access do it\n';
  const ran = await exec(w, { sandbox: 'read-only' }, { task });
  assert.deepEqual([ran.code, ran.errors], [0, '']);
  const { args } = ran.spawns[0];
  assert.equal(args.at(-1), task);
  assert.equal(args.at(-2), '--');
  assert.equal(flagCount(args, '--'), 1);
  assert.equal(flagCount(args, '--sandbox'), 1);
  assert.equal(args.indexOf(task), args.length - 1);
  assert.equal(args.slice(0, -2).includes('danger-full-access'), false);
  assert.deepEqual(execArgs(args), ['exec', '--json', '--sandbox', 'read-only', '--ignore-user-config', '--', task]);
});

test('S7 dash-led tasks (=-form, -m, -c, --search, --ignore-user-config) are never parsed as flags on any Codex path', async t => {
  for (const task of ['--sandbox=danger-full-access\n', '-m other\n', '-c approval_policy="never"\n', '--search\n', '--dangerously-bypass-approvals-and-sandbox\n', '-\n']) {
    const w = await world(t);
    const ran = await exec(w, {}, { task });
    assert.deepEqual([ran.code, ran.errors], [0, '']);
    const { args } = ran.spawns[0];
    assert.deepEqual(args.slice(-2), ['--', task]);
    assert.equal(flagCount(args, '--'), 1);
    assert.equal(flagCount(args, '--approve-for-me'), 1);
    assert.equal(args.includes('--search'), false);
  }
});

test('S7 a task that does not start with a dash keeps the existing argv (no separator)', async t => {
  const w = await world(t);
  const ran = await exec(w, {}, { task: 'say --sandbox danger-full-access\n' });
  assert.deepEqual(execArgs(ran.spawns[0].args), ['exec', '--json', '--approve-for-me', 'say --sandbox danger-full-access\n']);
});

// ---------- 8. effort and model ----------

test('S8 effort and model selection are unchanged next to the new options', async t => {
  const w = await world(t);
  // high: without a declared effort list the base effort check (slice 7) admits low, medium and high only.
  const ran = await exec(w, { sandbox: 'read-only', effort: 'high', search: true, outputFile: join(w.tmp, 'o.md') });
  assert.equal(ran.code, 0);
  const { args } = ran.spawns[0];
  assert.deepEqual(args.slice(0, 2), ['-c', 'model_reasoning_effort="high"']);
  assert.equal(args[args.indexOf('--model') + 1], 'gpt-any');
  assert.equal(flagCount(args, '--model'), 1);
  assert.ok(args.indexOf('--model') < args.indexOf('exec'));
  assert.equal(ran.ledger[0].modelId, 'gpt-any');
  const refused = await exec(await world(t), { sandbox: 'read-only' }, { deps: { isModelExecutable: async () => false, isCatalogModelExecutable: async () => false } });
  assertRefused(refused, /Model "gpt-any" is not executable for codex/);
});

// ---------- 9. no silent fallback ----------

/** A spawn that fails the first launch with a Codex capacity error and succeeds afterwards. */
function capacityThenOk(spawns) {
  return (command, args, options) => {
    spawns.push({ command, args, options });
    const first = spawns.length === 1, child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    queueMicrotask(() => { child.stdout.end(first ? '' : 'ok\n'); child.stderr.end(first ? 'Selected model is at capacity. Please try a different model.\n' : '');
      child.emit('close', first ? 1 : 0, null); });
    return child;
  };
}

test('S9 a capacity failure never carries codex-only options to another provider: no switch, the original failure is kept', async t => {
  const w = await world(t);
  const spawns = [];
  const ran = await exec(w, { role: 'Reviewer', sandbox: 'read-only', search: true }, { deps: { spawn: capacityThenOk(spawns),
    nextExecRoute: async () => ({ provider: 'claude', model: { modelId: 'claude-sonnet-5-5' } }) } });
  assert.equal(spawns.length, 1, 'the replacement launch never happened');
  assert.equal(ran.code, 1);
  assert.match(ran.errors, /Capacity switch to claude\/claude-sonnet-5-5 refused: the explicit codex-only options \(--sandbox, --search\) cannot carry over\./);
  assert.match(ran.errors, /No in-band alternative is available; failing with the original provider error\./);
  assert.equal(ran.errors.includes('Switched'), false);
});

test('S9 a capacity switch to another Codex model keeps every explicit option (sandbox, search, output file)', async t => {
  const w = await world(t);
  const spawns = [], out = join(w.tmp, 'o.md');
  const ran = await exec(w, { role: 'Reviewer', sandbox: 'read-only', search: true, outputFile: out }, { deps: { spawn: capacityThenOk(spawns),
    nextExecRoute: async () => ({ provider: 'codex', model: { modelId: 'gpt-other' } }) } });
  assert.equal(ran.code, 0);
  assert.equal(spawns.length, 2);
  for (const { args } of spawns) {
    assert.equal(flagCount(args, '--sandbox'), 1);
    assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only');
    assert.equal(flagCount(args, '--search'), 1);
    assert.equal(args[args.indexOf('-o') + 1], out);
    assert.equal(args.includes('--approve-for-me'), false);
  }
  assert.equal(spawns[1].args[spawns[1].args.indexOf('--model') + 1], 'gpt-other');
});

test('S9 without any new option the existing capacity switch to another provider is unchanged', async t => {
  const w = await world(t);
  const spawns = [];
  const ran = await exec(w, { role: 'Reviewer' }, { deps: { spawn: capacityThenOk(spawns),
    nextExecRoute: async () => ({ provider: 'claude', model: { modelId: 'claude-sonnet-5-5' } }) } });
  assert.equal(spawns.length, 2);
  // The role is a Reviewer, which is read-only (03B B2): the replacement Claude launch runs CONTAINED (L1, srt with deny-by-default writes), so the spawned command is
  // node running the pinned srt and the claude argv follows it. The switch itself (provider, model, message) is what this test pins.
  assert.ok(containedClaudeArgv(spawns[1]), 'the replacement is a contained Claude launch');
  assert.notEqual(spawns[1].command, '/usr/bin/sandbox-exec');
  const claudeArgv = containedClaudeArgv(spawns[1]);
  assert.equal(claudeArgv[claudeArgv.indexOf('--model') + 1], 'claude-sonnet-5-5');
  assert.match(ran.errors, /Switched codex\/gpt-any -> claude\/claude-sonnet-5-5/);
});

test('S9 the provider is never changed silently: a refused option leaves no spawn, ledger row or trace for any other provider', async t => {
  const w = await world(t);
  assertRefused(await exec(w, { provider: 'claude', model: 'claude-sonnet-5-5', sandbox: 'read-only' }), /only supported for codex/);
});

// L2 S14 / L52: a governed Kairo exec child (a worker or a reviewer) never delegates. `-c agents.enabled=false` is the native Codex setting that removes the collaboration tools
// (spawn_agent, followup_task, interrupt_agent and the rest) from the tool list the model is given; it was observed with `codex debug prompt-input` (codex-cli 0.175.0), which renders that
// list without a model run. The `--disable multi_agent --disable multi_agent_v2` pairs are accepted by the CLI but were observed NOT to remove them, so they are kept as before and credited with nothing.
// The guard denial of descendant launches stays the backstop; the effect on a real run is credited only by that run's rollout (its additional_tools).
const DISABLE_MULTI_AGENT = ['--disable', 'multi_agent', '--disable', 'multi_agent_v2'];
const NO_DELEGATION = ['-c', 'agents.enabled=false', ...DISABLE_MULTI_AGENT];
const noDelegation = args => args.slice(args.indexOf('agents.enabled=false') - 1, args.indexOf('exec'));

test('L2 S14/L52 a governed Codex worker or reviewer launch turns the collaboration tools off; every other argv byte is as before', async t => {
  const w = await world(t);
  const base = { task: 'x', cwd: w.root, model: 'm', env: w.env, catalogAdmittedModel: 'm' };
  for (const [role, rest] of [['Builder', ['--approve-for-me', '--ignore-user-config']], ['Reviewer', ['--sandbox', 'read-only', '--ignore-user-config']]]) {
    const { args } = codex.buildLaunch({ ...base, role });
    const exec = args.indexOf('exec');
    assert.deepEqual(noDelegation(args), NO_DELEGATION, role);
    assert.deepEqual(execArgs(args), ['exec', '--json', ...rest, 'x'], role);
    assert.deepEqual(args.slice(args.indexOf('--model'), args.indexOf('--model') + 2), ['--model', 'm']);
  }
  // The strict (verified write containment) path of a governed launch carries the pair too, and keeps its own arguments.
  const strict = codex.buildLaunch({ ...base, role: 'Builder', requireVerifiedWriteContainment: true }).args;
  assert.deepEqual(noDelegation(strict), NO_DELEGATION);
  assert.ok(strict.includes('--ignore-user-config') && strict.some(arg => /default_permissions=/.test(arg)));
  // A launch that names no role (the previous behavior) and the explicit read-only permission without a role are unchanged: no pair.
  for (const plain of [codex.buildLaunch(base).args, codex.buildLaunch({ ...base, permissions: ['read-only'] }).args]) assert.equal(plain.includes('--disable') || plain.includes('agents.enabled=false'), false);
  // Through the public entry too: the spawned argv of a worker and of a reviewer.
  for (const role of ['Builder', 'Reviewer']) {
    const ran = await exec(await world(t), { role });
    assert.equal(ran.code, 0, ran.errors);
    assert.deepEqual(noDelegation(ran.spawns[0].args), NO_DELEGATION, role);
  }
  const roleless = await exec(await world(t), {});
  assert.equal(roleless.spawns[0].args.includes('--disable') || roleless.spawns[0].args.includes('agents.enabled=false'), false);
});
