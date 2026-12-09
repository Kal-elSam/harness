// 03A launch 1 (S19): `kairo team admission activate-isolated` activates admission and the launch authority ONLY for an isolated Kairo
// home. It reuses the existing writers and readers (the enable record, setActivationRecord, readLaunchAuthorityActive,
// readEffectiveActivation), validates the scope first, keeps the --yes and interactive-terminal requirement of `admission enable` and fails
// closed. The real home is a temporary stand-in passed as `realHome`; nothing here starts a provider.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { admissionContractPath, readEffectiveActivation, runAdmissionCli } from '../src/global/team/admission-contract.js';
import { LAUNCH_AUTHORITY_PROTOCOL, launchAuthorityRequirement, readLaunchAuthorityActive } from '../src/global/team/launch-gate.js';
import { buildClaudeLaunch } from '../src/global/runtime/execution-adapters/claude.js';

const DIRECTIVE = 'kairo.launch-directive/v1';
const fresh = prefix => realpathSync(mkdtempSync(join(tmpdir(), prefix)));
function listFiles(root) {
  const out = [];
  const walk = dir => { for (const name of readdirSync(dir)) { const path = join(dir, name); statSync(path).isDirectory() ? walk(path) : out.push(relative(root, path)); } };
  if (existsSync(root)) walk(root);
  return out.sort();
}

function fixture() {
  const realHome = fresh('iso-act-real-');
  mkdirSync(join(realHome, '.harness'));
  const isolated = fresh('iso-act-home-');
  chmodSync(isolated, 0o700);
  const root = fresh('iso-act-repo-');
  assert.equal(spawnSync('git', ['init', '-q', root]).status, 0);
  const run = async (options, { env = { HARNESS_HOME: isolated }, tty = true, homeDir } = {}) => {
    const out = [], errors = [];
    const saved = process.exitCode; process.exitCode = undefined;
    const result = await runAdmissionCli({ cwd: root, admissionAction: 'activate-isolated', ...options }, {
      env, ...(homeDir ? { homeDir } : {}), scopeOptions: { realHome }, resolveRoot: async () => root, coreCommit: 'candidate', pluginVersion: 'candidate',
      log: line => out.push(line), error: line => errors.push(line), isInteractive: () => tty });
    const exitCode = process.exitCode ?? 0; process.exitCode = saved;
    return { result, out, errors, exitCode };
  };
  return { realHome, isolated, root, run };
}

test('activate-isolated refuses an unset, real, real-harness, shared or mismatched home and writes nothing', async () => {
  const f = fixture();
  const before = { real: listFiles(f.realHome), isolated: listFiles(f.isolated) };
  const cases = [
    [{}, /harness_home_unset/],
    [{ HARNESS_HOME: f.realHome }, /harness_home_is_real_home/],
    [{ HARNESS_HOME: join(f.realHome, '.harness') }, /harness_home_is_real_harness/],
    [{ HARNESS_HOME: 'relative' }, /harness_home_not_absolute/]
  ];
  for (const [env, pattern] of cases) {
    const ran = await f.run({ yes: true, hookProtocol: DIRECTIVE, json: true }, { env });
    assert.equal(ran.exitCode, 1, JSON.stringify(env));
    assert.equal(ran.result, null);
    assert.match(ran.errors.join('\n'), pattern);
    assert.match(ran.errors.join('\n'), /activate-isolated only activates an isolated Kairo home; nothing was written/);
  }
  const shared = fresh('iso-act-shared-');
  chmodSync(shared, 0o777);
  const sharedRun = await f.run({ yes: true, hookProtocol: DIRECTIVE }, { env: { HARNESS_HOME: shared } });
  assert.equal(sharedRun.exitCode, 1);
  assert.match(sharedRun.errors.join('\n'), /harness_home_shared/);
  assert.deepEqual(listFiles(shared), []);
  // A caller-supplied home that is not the scope's home is refused too (the writer never follows a second path).
  const mismatch = await f.run({ yes: true, hookProtocol: DIRECTIVE }, { homeDir: f.realHome });
  assert.equal(mismatch.exitCode, 1);
  assert.match(mismatch.errors.join('\n'), /is not the isolated home/);
  assert.deepEqual(listFiles(f.realHome), before.real);
  assert.deepEqual(listFiles(f.isolated), before.isolated);
});

test('activate-isolated needs the directive hook protocol, --yes and an interactive terminal; the preview writes nothing', async () => {
  const f = fixture();
  const missing = await f.run({ yes: true });
  assert.equal(missing.exitCode, 1);
  assert.match(missing.errors.join('\n'), /needs --hook-protocol kairo\.launch-directive\/v1/);
  const preview = await f.run({ hookProtocol: DIRECTIVE, json: true });
  assert.equal(preview.exitCode, 0);
  assert.equal(preview.result.applied, false);
  assert.deepEqual(preview.result.activation.protocolVersions, [DIRECTIVE, LAUNCH_AUTHORITY_PROTOCOL]);
  assert.match(preview.out.join('\n'), /"applied":false/);
  const noTerminal = await f.run({ yes: true, hookProtocol: DIRECTIVE }, { tty: false });
  assert.equal(noTerminal.exitCode, 1);
  assert.match(noTerminal.errors.join('\n'), /interactive terminal/);
  assert.deepEqual(listFiles(f.isolated), [], 'nothing was written by a refusal or a preview');
});

test('activate-isolated on an isolated home connects admission and the launch authority that the existing gate reads', async () => {
  const f = fixture();
  const before = listFiles(f.realHome);
  const ran = await f.run({ yes: true, hookProtocol: DIRECTIVE, json: true });
  assert.equal(ran.exitCode, 0, ran.errors.join('\n'));
  assert.equal(ran.result.applied, true);
  assert.equal(ran.result.home, f.isolated);
  assert.equal(ran.result.admissionEffective, true);
  assert.equal(ran.result.authorityActive, true);
  // Persisted data: the canonical contract file with the enable record and the activation record, plus the isolated-home marker.
  const contractPath = admissionContractPath(f.isolated, f.root);
  const file = JSON.parse(readFileSync(contractPath, 'utf8'));
  assert.equal(file.schema, 'kairo.admission-contract/v1');
  assert.equal(file.enabled, true);
  assert.equal(file.coreCommit, 'candidate');
  assert.deepEqual(file.activation.protocolVersions, [DIRECTIVE, LAUNCH_AUTHORITY_PROTOCOL]);
  assert.deepEqual(file.activation.consumers, ['hook', 'team-exec', 'service-route']);
  const marker = JSON.parse(readFileSync(join(f.isolated, '.harness', 'isolated-home.json'), 'utf8'));
  assert.deepEqual({ schema: marker.schema, home: marker.home }, { schema: 'kairo.isolated-home/v1', home: f.isolated });
  // The existing gate readers see it: effective admission, active launch authority, a proceed launch requires a grant.
  assert.equal(await readEffectiveActivation(f.isolated, f.root), true);
  assert.equal(await readLaunchAuthorityActive(f.isolated, f.root), true);
  assert.deepEqual(await launchAuthorityRequirement({ homeDir: f.isolated, projectRoot: f.root, decided: { kind: 'proceed' } }), { required: true, reason: 'authority_active' });
  // The marked home is the one the Claude adapter isolates children in.
  const launchOptions = { task: 't', cwd: f.root, model: 'claude-sonnet-1-2', env: { HOME: f.realHome, PATH: '/usr/bin', HARNESS_HOME: f.isolated },
    isolationDeps: { scopeOptions: { realHome: f.realHome } } };
  const launch = buildClaudeLaunch({ ...launchOptions, permissions: [] });
  assert.ok(launch.args.includes('--setting-sources'));
  // A read-only launch has no allow-default profile any more: with no contained srt profile it is refused (nothing built), never launched uncontained.
  assert.throws(() => buildClaudeLaunch({ ...launchOptions, permissions: ['read-only'] }), error => error.code === 'isolation_unavailable');
  assert.deepEqual(listFiles(f.realHome), before, 'the real home stand-in is untouched');
  // Idempotent: running it again keeps the same records.
  const again = await f.run({ yes: true, hookProtocol: DIRECTIVE, json: true });
  assert.equal(again.exitCode, 0);
  assert.deepEqual(JSON.parse(readFileSync(contractPath, 'utf8')).activation.protocolVersions, [DIRECTIVE, LAUNCH_AUTHORITY_PROTOCOL]);
});

test('the existing activate keeps its previous record: directive only, the launch authority stays not activated', async () => {
  const f = fixture();
  assert.equal((await f.run({ yes: true, hookProtocol: DIRECTIVE, json: true })).exitCode, 0);
  const plain = await f.run({ admissionAction: 'activate', hookProtocol: DIRECTIVE, json: true }, { homeDir: f.isolated });
  assert.equal(plain.exitCode, 0, plain.errors.join('\n'));
  const file = JSON.parse(readFileSync(admissionContractPath(f.isolated, f.root), 'utf8'));
  assert.deepEqual(file.activation.protocolVersions, [DIRECTIVE]);
  assert.equal(await readLaunchAuthorityActive(f.isolated, f.root), false);
  assert.equal(await readEffectiveActivation(f.isolated, f.root), true);
});

test('the CLI parses activate-isolated and help documents it; an unset HARNESS_HOME is refused before any write', () => {
  const root = fresh('iso-act-cli-');
  assert.equal(spawnSync('git', ['init', '-q', root]).status, 0);
  const env = { ...process.env };
  delete env.HARNESS_HOME;
  const ran = spawnSync(process.execPath, [resolve('bin/kairo.js'), 'team', 'admission', 'activate-isolated', '--hook-protocol', DIRECTIVE, '--yes', '--cwd', root, '--json'],
    { encoding: 'utf8', env });
  assert.equal(ran.status, 1);
  assert.match(ran.stderr, /harness_home_unset/);
  assert.equal(existsSync(join(env.HOME, '.harness', 'sessions')), false, 'nothing under the default home');
  const help = spawnSync(process.execPath, [resolve('bin/kairo.js'), 'help'], { encoding: 'utf8' }).stdout;
  assert.ok(help.includes('team admission activate-isolated --hook-protocol kairo.launch-directive/v1 [--yes]'), 'help names the command');
  assert.match(help, /only for an isolated Kairo home/);
});

// ---- links inside the isolated home (R2 isolation correction): activation never writes through a symlink out of the home ----------

const outsideDir = () => fresh('iso-act-outside-');
const activate = (f, extra = {}) => f.run({ yes: true, hookProtocol: DIRECTIVE, json: true, ...extra });

test('activate-isolated refuses a .harness that is a symlink to an outside directory and writes nothing outside', async () => {
  const f = fixture();
  const outside = outsideDir();
  symlinkSync(outside, join(f.isolated, '.harness'));
  const ran = await activate(f);
  assert.equal(ran.exitCode, 1);
  assert.equal(ran.result, null);
  assert.match(ran.errors.join('\n'), /harness_dir_not_plain/);
  assert.deepEqual(listFiles(outside), []);
});

test('activate-isolated refuses a .harness/sessions that is a symlink to an outside directory and writes nothing outside', async () => {
  const f = fixture();
  const outside = outsideDir();
  mkdirSync(join(f.isolated, '.harness'), { mode: 0o700 });
  symlinkSync(outside, join(f.isolated, '.harness', 'sessions'));
  const ran = await activate(f);
  assert.equal(ran.exitCode, 1);
  assert.equal(ran.result, null);
  assert.match(ran.errors.join('\n'), /harness_tree_symlink/);
  assert.deepEqual(listFiles(outside), []);
  assert.equal(existsSync(join(f.isolated, '.harness', 'isolated-home.json')), false, 'no marker either');
});

test('activate-isolated refuses a project session directory that is a symlink to an outside directory', async () => {
  const f = fixture();
  const outside = outsideDir();
  const projectDir = dirname(admissionContractPath(f.isolated, f.root));
  mkdirSync(dirname(projectDir), { recursive: true });
  symlinkSync(outside, projectDir);
  const ran = await activate(f);
  assert.equal(ran.exitCode, 1);
  assert.equal(ran.result, null);
  assert.match(ran.errors.join('\n'), /harness_tree_symlink/);
  assert.deepEqual(listFiles(outside), []);
});
