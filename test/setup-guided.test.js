// MA23: guided first-install setup. Every test uses a temporary home, stubbed
// executables or an injected runner, and no real credential.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createFakeRunner } from './helpers/fake-connection-runner.js';
import { createProviderConnections } from '../src/global/provider-connections/service.js';
import { STATUS_ARGV } from '../src/global/provider-connections/allowlist.js';
import { runGlobalSetup } from '../src/global/global-cli.js';
import { runHarnessSetup } from '../src/global/setup.js';
import { runSetupBootstrap } from '../src/global/team/setup-bootstrap.js';
import { initProjectRoles } from '../src/global/team/roles-init.js';
import { writeProjectStrategy } from '../src/global/team/project-strategy-store.js';
import { aaKeyPaths, readKeyFromInput, resolveArtificialAnalysisKey, storeKey } from '../src/global/observability/artificial-analysis-key.js';

const repo = resolve(import.meta.dirname, '..');
const bin = join(repo, 'bin/kairo.js');
const manifest = JSON.parse(await readFile(join(repo, 'package.json'), 'utf8'));
const KEY = 'aa_test_0123456789abcdef';
const POSIX = process.platform !== 'win32';
const skipWindows = POSIX ? false : 'mode bits are not enforced on Windows';
const scratch = [];
const base = await mkdtemp(join(tmpdir(), 'kairo-guided-'));
scratch.push(base);

// No ambient binaries, credentials or network for any in-process test.
const stubBin = join(base, 'bin');
await mkdir(stubBin, { recursive: true });
const git = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim();
await writeFile(join(stubBin, 'git'), `#!/bin/sh\nexec '${git}' "$@"\n`);
await chmod(join(stubBin, 'git'), 0o755);
process.env.PATH = stubBin;
for (const name of ['ARTIFICIAL_ANALYSIS_API_KEY', 'OPENROUTER_API_KEY', 'OPENCODE_API_KEY', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'CURSOR_API_KEY']) delete process.env[name];
const fetched = [];
globalThis.fetch = async url => { fetched.push(String(url)); throw new Error('network blocked'); };
test.after(() => Promise.all(scratch.map(dir => rm(dir, { recursive: true, force: true }))));

async function snapshot(root, skip = () => false, prefix = '') {
  const out = {};
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const rel = `${prefix}${entry.name}`;
    if (skip(rel)) continue;
    if (entry.isDirectory()) Object.assign(out, await snapshot(join(root, entry.name), skip, `${rel}/`));
    else out[rel] = (await readFile(join(root, entry.name))).toString('base64');
  }
  return out;
}

async function world({ claude = true, codex = false, cursor = false, git: repoDir = true } = {}) {
  const dir = await mkdtemp(join(base, 'w-'));
  const home = join(dir, 'home');
  const project = join(dir, 'project');
  for (const path of [home, project]) await mkdir(path, { recursive: true });
  if (claude) await mkdir(join(home, '.claude'), { recursive: true });
  if (codex) await mkdir(join(home, '.codex'), { recursive: true });
  if (cursor) await mkdir(join(home, '.cursor'), { recursive: true });
  if (repoDir) assert.equal(spawnSync('git', ['init', '-q', project]).status, 0);
  process.env.HARNESS_HOME = home;
  process.env.HOME = home;
  return { dir, home, project };
}

const ALL_FOUND = {
  'claude --version': { stdout: '2.1.0 (Claude Code)' },
  'claude auth status --json': { stdout: JSON.stringify({ loggedIn: true, email: 'dev@example.test' }) },
  'codex --version': { stdout: 'codex-cli 0.5.0' },
  'codex login status': { stdout: 'Logged in using ChatGPT' }
};

function detectDeps(script = ALL_FOUND, found = ['claude', 'codex'], timeoutMs = 50) {
  const runner = createFakeRunner(script);
  return {
    runner,
    deps: {
      findExecutable: name => (found.includes(name) ? `/stub/bin/${name}` : null),
      createConnections: options => createProviderConnections({ ...options, runner, statusTimeoutMs: timeoutMs })
    }
  };
}

function captureConsole() {
  const lines = [];
  const errors = [];
  const log = console.log;
  const error = console.error;
  console.log = (...args) => lines.push(args.join(' '));
  console.error = (...args) => errors.push(args.join(' '));
  return { lines, errors, restore: () => { console.log = log; console.error = error; } };
}

function baseOptions(w, extra = {}) {
  return {
    cwd: w.project, adapters: null, components: ['orchestrator', 'sdd-core'], noDefaultComponents: false, dryRun: false, yes: false, confirm: false,
    preflight: true, preflightExplicit: false, yesExplicit: false, confirmExplicit: false, json: false, interactive: true,
    simple: false, analyst: null, ...extra
  };
}

// Drives the guided flow in-process with injected prompts, key reader, network and detection.
async function guided(w, {
  answers = [], readKey, fetchImpl, detect = detectDeps(), setupClaudeKit = async () => {}, shouldRunClaudeSetup = () => false,
  options = {}, env = {}, confirmAnswer = 'y', buildStatus
} = {}) {
  const asked = [];
  // Exhausted answers: Enter everywhere, except the final confirmation, which needs an explicit yes (confirmAnswer).
  const createPrompt = () => {
    const prompt = async question => {
      asked.push(question);
      if (answers.length) return answers.shift();
      return /Apply these changes/.test(question) ? confirmAnswer : '';
    };
    prompt.close = async () => {};
    return prompt;
  };
  const capture = captureConsole();
  process.exitCode = 0;
  try {
    await runSetupBootstrap(baseOptions(w, options), {
      setupHarness: opts => runGlobalSetup(opts, manifest, repo),
      shouldRunClaudeSetup,
      setupClaudeKit,
      packageRoot: repo,
      manifest,
      createPrompt,
      readKey: readKey ?? (async () => { throw new Error('must not read a key'); }),
      fetchImpl: fetchImpl ?? (async () => { throw new Error('network must not be called'); }),
      env: { PATH: stubBin, ...env },
      detect: detect.deps,
      ...(buildStatus ? { buildStatus } : {})
    });
  } finally { capture.restore(); }
  const exitCode = process.exitCode ?? 0;
  process.exitCode = 0;
  return { text: capture.lines.join('\n'), errors: capture.errors.join('\n'), asked, exitCode, runner: detect.runner };
}

function ordered(text, parts) {
  let index = -1;
  for (const part of parts) { const next = text.indexOf(part, index + 1); assert.ok(next > index, `Missing or out of order: ${part}\n${text}`); index = next; }
}

const noKeyFile = w => !existsSync(aaKeyPaths(w.home).file);
// The installer appends a timestamped SDD lifecycle record on every apply (existing behavior), so records, history, backups and the state timestamp are excluded.
const managedSnapshot = w => snapshot(w.home, rel => ['.harness/backups', '.harness/history', '.harness/integrations'].some(prefix => rel.startsWith(prefix)) || rel === '.harness/state.json');

// ---------------------------------------------------------------- detection

test('D1 detection keeps executable, configuration and authentication as three separate facts', async () => {
  const { detectSetupFacts, hostReadiness } = await import('../src/global/team/setup-detect.js');
  const w = await world({ claude: true, codex: true, cursor: true });
  const script = {
    ...ALL_FOUND,
    'opencode --version': { stdout: '1.2.3' },
    'opencode auth list': { stdout: '0 credentials' },
    'cursor-agent --version': { stdout: '2025.1.2' },
    'cursor-agent status --format json': { stdout: JSON.stringify({ loggedIn: true, email: 'dev@example.test' }) }
  };
  const { deps, runner } = detectDeps(script, ['claude', 'opencode', 'cursor-agent']);
  const facts = await detectSetupFacts({ homeDir: w.home, projectRoot: w.project, env: { PATH: '' }, ...deps });
  const host = id => facts.hosts.find(entry => entry.id === id);
  assert.deepEqual(host('claude-code').executable, { state: 'found', name: 'claude', path: '/stub/bin/claude' });
  assert.equal(host('claude-code').configuration.state, 'detected');
  assert.ok(host('claude-code').configuration.evidence.length > 0);
  assert.equal(host('claude-code').authentication.state, 'verified');
  assert.equal(hostReadiness(host('claude-code')).state, 'ready');
  // A configuration directory without an executable is never ready and never authenticated.
  assert.equal(host('codex').configuration.state, 'detected');
  assert.equal(host('codex').executable.state, 'not-found');
  assert.equal(host('codex').authentication.state, 'not-checked');
  assert.equal(hostReadiness(host('codex')).state, 'not-installed');
  assert.ok(!runner.calls.some(call => call.argv[0] === 'codex'), 'a missing executable is never run');
  // Executable present, signed out.
  assert.equal(host('opencode').executable.state, 'found');
  assert.equal(host('opencode').authentication.state, 'not-signed-in');
  assert.equal(hostReadiness(host('opencode')).state, 'not-signed-in');
  // Advisory authentication is not verification.
  assert.equal(host('cursor').authentication.state, 'not-verifiable');
  assert.equal(hostReadiness(host('cursor')).state, 'not-verifiable');
  // Hosts without a known executable name are not checked, not absent.
  for (const id of ['gemini', 'kimi', 'pi']) {
    assert.equal(host(id).executable.state, 'not-checked');
    assert.equal(host(id).authentication.state, 'not-checked');
    assert.notEqual(hostReadiness(host(id)).state, 'ready');
  }
  assert.deepEqual(facts.providers.map(p => p.providerId), ['codex', 'claude', 'cursor', 'opencode-go']);
});

test('D2 a status call that times out or fails is not checked with its reason, never not signed in', async () => {
  const { detectSetupFacts, hostReadiness, formatDetectLines } = await import('../src/global/team/setup-detect.js');
  const w = await world();
  const { deps } = detectDeps({ ...ALL_FOUND, 'claude auth status --json': { hang: true }, 'codex login status': { errorCode: 'EACCES' } }, ['claude', 'codex']);
  const facts = await detectSetupFacts({ homeDir: w.home, projectRoot: w.project, env: {}, ...deps });
  const claude = facts.hosts.find(h => h.id === 'claude-code');
  assert.equal(claude.authentication.state, 'not-checked');
  assert.match(claude.authentication.reason, /timed out/);
  assert.equal(hostReadiness(claude).state, 'not-verifiable');
  const codex = facts.hosts.find(h => h.id === 'codex');
  assert.equal(codex.authentication.state, 'not-checked');
  assert.ok(codex.authentication.reason);
  const text = formatDetectLines(facts).join('\n');
  assert.doesNotMatch(text, /not signed in/i);
});

test('D3 detection runs only the allowlisted version and status commands, never a model call, and stays bounded', async () => {
  const { detectSetupFacts, DETECT_COMMANDS } = await import('../src/global/team/setup-detect.js');
  const w = await world();
  const hang = Object.fromEntries(Object.values(STATUS_ARGV).map(entry => [entry.auth.join(' '), { hang: true }]));
  const versions = Object.fromEntries(Object.values(STATUS_ARGV).map(entry => [entry.version.join(' '), { stdout: '1.0.0' }]));
  const { deps, runner } = detectDeps({ ...versions, ...hang }, ['claude', 'codex', 'opencode', 'cursor-agent'], 200);
  const started = Date.now();
  await detectSetupFacts({ homeDir: w.home, projectRoot: w.project, env: {}, ...deps });
  const elapsed = Date.now() - started;
  const allowed = new Set(Object.values(STATUS_ARGV).flatMap(entry => [entry.version.join(' '), entry.auth.join(' ')]));
  assert.equal(runner.calls.length, 8);
  for (const call of runner.calls) assert.ok(allowed.has(call.argv.join(' ')), call.argv.join(' '));
  assert.deepEqual(new Set(DETECT_COMMANDS.map(argv => argv.join(' '))), allowed);
  assert.ok(elapsed < 700, `four hanging providers must run concurrently, took ${elapsed}ms`);
  assert.deepEqual(fetched.filter(url => !/localhost|127\.0\.0\.1/.test(url)), []);
});

// ------------------------------------------------------------- guided flow

test('G1 first install on an empty home runs Detect, Configure, Review and apply, Verify and ends with one next command', async () => {
  const w = await world({ claude: false });
  const run = await guided(w);
  assert.equal(run.exitCode, 0, run.errors + run.text);
  ordered(run.text, ['Step 1 of 4: Detect', 'claude-code', 'Step 2 of 4: Configure', 'Step 3 of 4: Review and apply', 'Step 4 of 4: Verify']);
  assert.match(run.text, /claude-code[^\n]*executable: found \(\/stub\/bin\/claude\)[^\n]*authentication: verified/);
  assert.ok(existsSync(join(w.home, '.harness/state.json')));
  assert.match(run.text, /claude-code: ready/);
  assert.match(run.text, /Artificial Analysis key: none yet/);
  assert.match(run.text, /kairo team verify-access --refresh/);
  assert.equal(run.text.split('\n').filter(line => line.startsWith('Next: ')).length, 1);
  assert.match(run.text, /Next: kairo team onboarding/);
  assert.equal(run.asked.some(question => /model|governance/i.test(question)), false, 'no model or governance question');
  assert.ok(noKeyFile(w));
  // No model call and no paid probe anywhere in the guided path: only the allowlisted version and status commands ran.
  const allowed = new Set(Object.values(STATUS_ARGV).flatMap(entry => [entry.version.join(' '), entry.auth.join(' ')]));
  assert.ok(run.runner.calls.length > 0);
  for (const call of run.runner.calls) assert.ok(allowed.has(call.argv.join(' ')), call.argv.join(' '));
  assert.deepEqual(fetched.filter(url => !/localhost|127\.0\.0\.1/.test(url)), []);
});

test('G2 reinstall shows the current state, changes nothing that is current and keeps a stored key', async () => {
  const w = await world();
  await storeKey({ homeDir: w.home, key: KEY });
  const first = await guided(w);
  assert.equal(first.exitCode, 0, first.errors + first.text);
  const before = await managedSnapshot(w);
  const again = await guided(w);
  assert.equal(again.exitCode, 0, again.errors + again.text);
  assert.deepEqual(await managedSnapshot(w), before);
  assert.match(again.text, /Artificial Analysis key: set \(source: file\)/);
  assert.equal(again.asked.some(question => /Artificial Analysis key/.test(question)), false, 'a stored key is never asked for again');
  assert.equal((await resolveArtificialAnalysisKey({ homeDir: w.home, env: {} })).key, KEY);
  assert.match(again.text, /Step 4 of 4: Verify/);
});

test('G3 configuration of another tool is shown, kept and left byte-for-byte untouched', async () => {
  const w = await world({ cursor: true });
  await writeFile(join(w.home, '.cursor/AGENTS.md'), '# user-owned content\n');
  const before = await snapshot(join(w.home, '.cursor'));
  const run = await guided(w);
  assert.equal(run.exitCode, 0, run.errors + run.text);
  assert.match(run.text, /cursor[^\n]*executable: not found[^\n]*configuration: detected/);
  assert.doesNotMatch(run.text, /Integrations to set up: [^\n]*cursor/);
  assert.deepEqual(await snapshot(join(w.home, '.cursor')), before);
});

test('G4 cancelling at the confirmation applies nothing and stores nothing, including the key', async () => {
  const w = await world({ claude: false });
  const before = await snapshot(w.home);
  const run = await guided(w, { answers: ['', 'y', 'n', 'n'], readKey: async () => KEY });
  assert.equal(run.exitCode, 0);
  assert.match(run.text, /Setup cancelled\. Nothing was applied or stored\./);
  assert.doesNotMatch(run.text, /Step 4 of 4/);
  assert.deepEqual(await snapshot(w.home), before);
  assert.ok(noKeyFile(w));
  assert.ok(!existsSync(join(w.home, '.harness')));
});

test('G5 an interrupt at the key prompt restores the terminal and applies and stores nothing', async () => {
  const w = await world({ claude: false });
  const before = await snapshot(w.home);
  const stdin = new EventEmitter();
  const rawModes = [];
  Object.assign(stdin, { isTTY: true, setRawMode: mode => { rawModes.push(mode); if (mode) queueMicrotask(() => stdin.emit('data', '\u0003')); }, pause() {}, resume() {} });
  const stdout = { write() {} };
  const run = await guided(w, { answers: ['', 'y'], readKey: () => readKeyFromInput({ stdin, stdout }) });
  assert.deepEqual(rawModes, [true, false], 'raw mode is restored');
  assert.equal(stdin.listenerCount('data'), 0);
  assert.equal(run.exitCode, 130);
  assert.match(run.text, /Setup cancelled\. Nothing was applied or stored\./);
  assert.deepEqual(await snapshot(w.home), before);
});

test('G6 an absent key is optional: declining the key step completes setup with none stored', async () => {
  const w = await world();
  const run = await guided(w, { answers: ['', 'n', 'y'] });
  assert.equal(run.exitCode, 0, run.errors + run.text);
  assert.ok(noKeyFile(w));
  assert.match(run.text, /Artificial Analysis key: none yet \(optional; add your own later with: kairo aa-key set\)/);
  assert.match(run.text, /Step 4 of 4: Verify/);
});

test('G7 a valid key is stored only after the apply succeeds, and an invalid key is refused with its explanation while setup completes', async () => {
  const w = await world();
  const seen = [];
  const ok = await guided(w, {
    answers: ['', 'y', 'y', 'y'], readKey: async () => KEY,
    fetchImpl: async (url, init) => { seen.push([url, init.headers['x-api-key']]); return { ok: true, status: 200, json: async () => ({ data: [] }) }; }
  });
  assert.equal(ok.exitCode, 0, ok.errors + ok.text);
  assert.equal(seen.length, 1);
  assert.equal((await resolveArtificialAnalysisKey({ homeDir: w.home, env: {} })).key, KEY);
  assert.ok(!ok.text.includes(KEY));
  assert.match(ok.text, /Artificial Analysis key: set \(source: file\)/);
  const w2 = await world();
  const bad = await guided(w2, {
    answers: ['', 'y', 'y', 'y'], readKey: async () => KEY,
    fetchImpl: async () => ({ ok: false, status: 401, json: async () => ({}) })
  });
  assert.equal(bad.exitCode, 0, bad.errors + bad.text);
  assert.match(bad.text, /rejected the key \(HTTP 401/);
  assert.match(bad.text, /Nothing was stored/);
  assert.ok(noKeyFile(w2));
  assert.ok(existsSync(join(w2.home, '.harness/state.json')), 'setup still completed');
  assert.ok(!bad.text.includes(KEY));
});

test('G8 a key location with unsafe permissions is reported with its fix and setup still completes', { skip: skipWindows }, async () => {
  const w = await world();
  await mkdir(join(w.home, '.harness/secrets'), { recursive: true });
  await chmod(join(w.home, '.harness/secrets'), 0o777);
  const run = await guided(w, { readKey: async () => { throw new Error('must not read a key into an unsafe location'); } });
  assert.equal(run.exitCode, 0, run.errors + run.text);
  assert.match(run.text, /stored key unusable \(Refusing to use the key location: [^\n]*secrets is writable by group or others\. Fix with: chmod go-w/);
  assert.equal(run.asked.some(question => /Artificial Analysis key/.test(question)), false);
  assert.ok(existsSync(join(w.home, '.harness/state.json')));
});

test('G9 an apply that fails part way reports applied and not applied, exits non-zero, stores no key and converges on the second run', async () => {
  const w = await world();
  let calls = 0;
  const failing = await guided(w, {
    answers: ['', 'y', 'n', 'y'], readKey: async () => KEY, shouldRunClaudeSetup: () => true,
    setupClaudeKit: async () => { calls += 1; throw new Error('simulated kit failure'); }
  });
  assert.equal(failing.exitCode, 1);
  assert.equal(calls, 1);
  assert.match(failing.errors, /harness setup: failed — simulated kit failure/);
  assert.match(failing.text, /Applied: /);
  assert.match(failing.text, /Not applied: /);
  assert.match(failing.text, /kairo rollback/);
  assert.match(failing.text, /kairo setup/);
  assert.doesNotMatch(failing.text, /Step 4 of 4/);
  assert.ok(noKeyFile(w), 'the key is stored only after a complete apply');
  const second = await guided(w, { answers: ['', 'n', 'y'] });
  assert.equal(second.exitCode, 0, second.errors + second.text);
  assert.match(second.text, /Step 4 of 4: Verify/);
  assert.match(second.text, /Doctor: ok/);
});

test('G10 the yes flag never runs detection, prompts or prints the guided steps', async () => {
  const w = await world();
  const detect = { deps: { findExecutable: () => { throw new Error('detection must not run'); }, createConnections: () => { throw new Error('detection must not run'); } } };
  const run = await guided(w, { options: { yes: true, interactive: false }, detect });
  assert.equal(run.exitCode, 0, run.errors + run.text);
  assert.equal(run.asked.length, 0);
  assert.doesNotMatch(run.text, /Step \d of 4/);
  assert.match(run.text, /harness setup: done/);
});

test('G11 the key step inside setup stores the key only after the apply succeeded and discards it when the plan is declined or the apply fails', async () => {
  const manifestArgs = { packageRoot: repo, packageName: manifest.name, cliVersion: manifest.version };
  const answersFor = list => () => { const prompt = async () => list.shift(); prompt.close = async () => {}; return prompt; };
  // json keeps the legacy line prompts reachable (a bare terminal run uses the wizard instead).
  const run = async (w, list, extra = {}) => {
    const capture = captureConsole();
    try {
      return await runHarnessSetup({ ...manifestArgs, ...extra, homeDir: w.home, interactive: true, json: true, env: {}, readKey: async () => KEY,
        fetchImpl: async () => { throw new Error('network must not be called'); }, createPrompt: answersFor(list) });
    } finally { capture.restore(); }
  };
  const declined = await world();
  assert.equal((await run(declined, ['claude', '', 'n'])).cancelled, true);
  assert.ok(noKeyFile(declined));
  const broken = await world();
  await assert.rejects(run(broken, ['claude', '', 'y', 'y', 'n'], { packageRoot: join(broken.dir, 'missing-package-root') }));
  assert.ok(noKeyFile(broken), 'an apply that fails stores no key');
  const applied = await world();
  assert.equal((await run(applied, ['claude', '', 'y', 'y', 'n'])).cancelled, false);
  assert.equal((await resolveArtificialAnalysisKey({ homeDir: applied.home, env: {} })).key, KEY);
});

test('G12 the explicit-adapter preview uses the shared key wording and explains a refused key location', { skip: skipWindows }, async () => {
  const w = await world();
  await mkdir(join(w.home, '.harness/secrets'), { recursive: true });
  await chmod(join(w.home, '.harness/secrets'), 0o777);
  const capture = captureConsole();
  try {
    await runHarnessSetup({ packageRoot: repo, packageName: manifest.name, cliVersion: manifest.version, homeDir: w.home,
      agents: ['claude'], noDefaultComponents: true, dryRun: true, interactive: false, env: {} });
  } finally { capture.restore(); }
  assert.match(capture.lines.join('\n'), /Artificial Analysis key: stored key unusable \(Refusing to use the key location: [^\n]*secrets is writable by group or others/);
});

// ------------------------------------------------- MA23 correction batch

const skipUnlessEnforced = POSIX && process.getuid?.() !== 0 ? false : 'permission bits are not enforced here (Windows or root)';
const sectionBetween = (text, from, to) => text.slice(text.indexOf(from), text.indexOf(to));
const treeFiles = async root => Object.keys(await snapshot(root));

test('G15 a step that returns a nested failed receipt stops the flow, stores no key and reports what was really written', { skip: skipUnlessEnforced }, async () => {
  const w = await world({ claude: false, codex: true });
  const agents = join(w.home, '.agents');
  await mkdir(agents);
  await chmod(agents, 0o555); // readable, not writable, no skills directory: the SDD step returns a failed receipt instead of throwing
  try {
    const run = await guided(w, { answers: ['codex', 'y', 'n', 'y'], readKey: async () => KEY });
    assert.equal(run.exitCode, 1, run.errors + run.text);
    assert.match(run.errors, /harness setup: failed/);
    assert.match(run.errors, /SDD skills/);
    assert.ok(noKeyFile(w), 'a failed apply never stores the typed key');
    assert.doesNotMatch(run.text, /Stored the Artificial Analysis key/);
    assert.doesNotMatch(run.text, /Step 4 of 4/);
    assert.ok(!run.text.includes(KEY) && !run.errors.includes(KEY));
    const applied = run.text.split('\n').find(line => line.startsWith('Applied: '));
    const notApplied = run.text.split('\n').find(line => line.startsWith('Not applied: '));
    // The managed configuration really was written; the skills really were not.
    assert.ok(existsSync(join(w.home, '.codex/AGENTS.md')));
    assert.match(applied, /managed harness configuration/);
    assert.match(notApplied, /SDD skills/);
    assert.doesNotMatch(applied, /SDD skills/);
    assert.ok(!existsSync(join(agents, 'skills')));
  } finally { await chmod(agents, 0o755); }
});

test('G16 a Codex-only selection never installs the Claude router or kit, and the Review lists only the Codex steps', async () => {
  const w = await world({ claude: true, codex: true });
  const tools = join(w.dir, 'tools');
  const calls = join(w.dir, 'claude-calls.txt');
  await mkdir(tools);
  await writeFile(join(tools, 'claude'), `#!/bin/sh\necho "$@" >> '${calls}'\nexit 0\n`);
  await chmod(join(tools, 'claude'), 0o755);
  let kitCalls = 0;
  const shouldRunClaudeSetup = options => !(Array.isArray(options.adapters) && !options.adapters.includes('claude')) && existsSync(join(w.home, '.claude'));
  const setupClaudeKit = async () => { kitCalls += 1; await writeFile(join(w.home, '.claude/kit-marker'), 'kit'); };
  const run = await guided(w, { answers: ['codex', 'n', 'y'], shouldRunClaudeSetup, setupClaudeKit, env: { PATH: tools } });
  assert.equal(run.exitCode, 0, run.errors + run.text);
  assert.equal(kitCalls, 0, 'the Claude kit is not part of a Codex-only selection');
  assert.ok(!existsSync(calls), 'the claude executable is never run for the router');
  assert.deepEqual(await treeFiles(join(w.home, '.claude')), [], 'nothing was written under the Claude directory');
  const review = sectionBetween(run.text, 'Step 3 of 4', 'Kairo Runtime setup');
  assert.match(review, /Agents: codex\n/);
  assert.match(review, /Steps that will run: managed harness configuration\n/);
  assert.doesNotMatch(review, /kairo-router|Claude Code kit/);
  assert.doesNotMatch(review, /\.claude/);
  assert.ok(existsSync(join(w.home, '.codex/AGENTS.md')));
});

test('G16b a selection that includes Claude lists the kit and the router in the Review and runs them', async () => {
  const w = await world({ claude: true });
  const tools = join(w.dir, 'tools');
  const calls = join(w.dir, 'claude-calls.txt');
  await mkdir(tools);
  await writeFile(join(tools, 'claude'), `#!/bin/sh\necho "$@" >> '${calls}'\nexit 0\n`);
  await chmod(join(tools, 'claude'), 0o755);
  let kitCalls = 0;
  const shouldRunClaudeSetup = options => !(Array.isArray(options.adapters) && !options.adapters.includes('claude')) && existsSync(join(w.home, '.claude'));
  const run = await guided(w, { answers: ['claude', 'n', 'y'], shouldRunClaudeSetup, setupClaudeKit: async () => { kitCalls += 1; }, env: { PATH: tools } });
  assert.equal(run.exitCode, 0, run.errors + run.text);
  assert.equal(kitCalls, 1);
  assert.match(sectionBetween(run.text, 'Step 3 of 4', 'Kairo Runtime setup'), /Steps that will run: managed harness configuration, Claude Code kit, kairo-router\n/);
  assert.match(await readFile(calls, 'utf8'), /plugin install kairo-router@kairo/);
});

test('G17 a failing sign-in status command is never verified, even when it printed a signed-in answer', async () => {
  const w = await world();
  const detect = detectDeps({ ...ALL_FOUND, 'claude auth status --json': { code: 1, stdout: JSON.stringify({ loggedIn: true, email: 'dev@example.test' }) } });
  const run = await guided(w, { detect });
  assert.equal(run.exitCode, 0, run.errors + run.text);
  assert.match(run.text, /claude-code[^\n]*authentication: not checked \(status command exited with code 1\)/);
  assert.match(run.text, /Claude — installed 2\.1\.0; authentication: not checked/);
  assert.doesNotMatch(run.text, /claude-code[^\n]*authentication: verified/);
  assert.doesNotMatch(run.text, /Claude — [^\n]*authentication: verified/);
  assert.doesNotMatch(run.text, /claude-code: ready/);
  assert.match(run.text, /claude-code: installed, authentication not verifiable/);
});

test('G17b a signed-out status that exits non-zero is still reported as not signed in', async () => {
  const w = await world();
  const detect = detectDeps({ ...ALL_FOUND, 'codex login status': { code: 1, stdout: 'Not logged in' } });
  const run = await guided(w, { detect });
  assert.match(run.text, /codex[^\n]*authentication: not signed in/);
});

test('G17c stored provider credentials are shown as stored, not as verified', async () => {
  const { detectSetupFacts, hostReadiness, formatDetectLines } = await import('../src/global/team/setup-detect.js');
  const w = await world();
  const listing = 'Credentials\n  OpenCode Go api\n1 credentials';
  const { deps } = detectDeps({ 'opencode --version': { stdout: '1.2.3' }, 'opencode auth list': { stdout: listing } }, ['opencode']);
  const facts = await detectSetupFacts({ homeDir: w.home, projectRoot: w.project, env: {}, ...deps });
  const opencode = facts.hosts.find(h => h.id === 'opencode');
  assert.equal(opencode.authentication.state, 'stored');
  assert.notEqual(hostReadiness(opencode).state, 'ready');
  const text = formatDetectLines(facts).join('\n');
  assert.match(text, /opencode[^\n]*authentication: credentials stored, not verified/);
  assert.doesNotMatch(text, /opencode[^\n]*authentication: verified/);
  assert.doesNotMatch(text, /OpenCode Go[^\n]*authentication: verified/);
});

test('G18 a host with a configuration directory but no executable is shown as such, is not preselected, and no host is applied by default', async () => {
  const none = await world({ claude: false, codex: true });
  const before = await snapshot(none.home);
  const empty = await guided(none, { detect: detectDeps(ALL_FOUND, []), answers: [''] });
  assert.equal(empty.exitCode, 0, empty.errors + empty.text);
  assert.match(empty.text, /codex[^\n]*executable: not found[^\n]*configuration: detected[^\n]*configuration detected, executable not found/);
  assert.match(empty.text, /No supported host executable was found on PATH/);
  assert.match(empty.text, /Install a host/);
  assert.doesNotMatch(empty.text, /Integrations to set up: [^\n]*codex/);
  assert.doesNotMatch(empty.text, /Step 3 of 4|Step 4 of 4/);
  assert.match(empty.text, /Nothing was applied or stored/);
  assert.equal(empty.asked.some(question => /Artificial Analysis key|Apply these changes/.test(question)), false);
  assert.deepEqual(await snapshot(none.home), before);
  // One executable found plus a configuration-only host: only the executable host is the default.
  const some = await world({ claude: false, codex: true });
  const run = await guided(some, { detect: detectDeps(ALL_FOUND, ['claude']) });
  assert.equal(run.exitCode, 0, run.errors + run.text);
  assert.match(run.asked[0], /\[claude\]/);
  assert.match(run.text, /Not preselected[^\n]*codex/);
  assert.match(sectionBetween(run.text, 'Step 3 of 4', 'Kairo Runtime setup'), /Agents: claude\n/);
  assert.ok(!existsSync(join(some.home, '.codex/AGENTS.md')), 'the configuration-only host is not touched');
});

test('G19 when the first adapter is written and a later one fails, the report names the first as applied', { skip: skipUnlessEnforced }, async () => {
  const w = await world({ claude: true, codex: true });
  const claudeDir = join(w.home, '.claude');
  await chmod(claudeDir, 0o555); // readable, so the Review passes; writing the Claude configuration fails at apply time
  try {
    const run = await guided(w, { answers: ['codex,claude', 'n', 'y'] });
    assert.equal(run.exitCode, 1, run.errors + run.text);
    assert.match(run.errors, /harness setup: failed/);
    assert.ok(existsSync(join(w.home, '.codex/AGENTS.md')), 'the first adapter was written');
    assert.ok(!existsSync(join(claudeDir, 'CLAUDE.md')));
    const applied = run.text.split('\n').find(line => line.startsWith('Applied: '));
    const notApplied = run.text.split('\n').find(line => line.startsWith('Not applied: '));
    assert.match(applied, /\.codex\/AGENTS\.md/);
    assert.doesNotMatch(applied, /\.claude\/CLAUDE\.md/);
    assert.match(notApplied, /\.claude\/CLAUDE\.md/);
    assert.doesNotMatch(applied, /^Applied: nothing/);
    assert.ok(noKeyFile(w));
  } finally { await chmod(claudeDir, 0o755); }
});

test('G20 Enter, anything but an explicit yes, and an unreadable answer apply nothing; yes and y apply', async () => {
  for (const answer of ['', '  ', 'sure', 'ok', 'nope', 'n']) {
    const w = await world({ claude: false });
    const before = await snapshot(w.home);
    const run = await guided(w, { answers: ['', 'n', answer] });
    assert.equal(run.exitCode, 0, `${JSON.stringify(answer)}: ${run.errors}${run.text}`);
    assert.match(run.text, /Setup cancelled\. Nothing was applied or stored\./, JSON.stringify(answer));
    assert.deepEqual(await snapshot(w.home), before, JSON.stringify(answer));
    assert.match(run.asked.at(-1), /Apply these changes\? \[y\/N\]/);
  }
  for (const answer of ['yes', 'Y', ' y ']) {
    const w = await world({ claude: false });
    const run = await guided(w, { answers: ['', 'n', answer] });
    assert.equal(run.exitCode, 0, run.errors + run.text);
    assert.ok(existsSync(join(w.home, '.harness/state.json')), JSON.stringify(answer));
    assert.match(run.text, /Step 4 of 4: Verify/);
  }
});

test('G20b a confirmation prompt that fails applies nothing and stores no key', async () => {
  const w = await world({ claude: false });
  const before = await snapshot(w.home);
  const capture = captureConsole();
  process.exitCode = 0;
  const asked = [];
  try {
    await runSetupBootstrap(baseOptions(w), {
      setupHarness: opts => runGlobalSetup(opts, manifest, repo), shouldRunClaudeSetup: () => false, setupClaudeKit: async () => {},
      packageRoot: repo, manifest, readKey: async () => KEY, fetchImpl: async () => { throw new Error('no network'); },
      createPrompt: () => {
        const prompt = async question => { asked.push(question); if (/Apply these changes/.test(question)) throw new Error('input closed'); return /Integrations/.test(question) ? '' : 'n'; };
        prompt.close = async () => {};
        return prompt;
      },
      env: { PATH: stubBin }, detect: detectDeps().deps
    });
  } finally { capture.restore(); }
  process.exitCode = 0;
  assert.match(capture.lines.join('\n'), /Setup cancelled\. Nothing was applied or stored\./);
  assert.deepEqual(await snapshot(w.home), before);
});

// ------------------------------------------------- spawned CLI (real routing)

async function cliFixture() {
  const dir = await mkdtemp(join(base, 'cli-'));
  const home = join(dir, 'home');
  const project = join(dir, 'project');
  const tools = join(dir, 'tools');
  for (const path of [home, project, tools, join(home, '.claude')]) await mkdir(path, { recursive: true });
  assert.equal(spawnSync('git', ['init', '-q', project]).status, 0);
  const calls = join(dir, 'calls.jsonl');
  await writeFile(join(tools, 'git'), `#!/bin/sh\nexec '${git}' "$@"\n`);
  await writeFile(join(tools, 'claude'), `#!${process.execPath}
const fs = require('node:fs'); const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + '\\n');
if (args[0] === '--version') console.log('2.1.0 (Claude Code)');
else if (args[0] === 'auth') console.log(JSON.stringify({ loggedIn: true, email: 'dev@example.test' }));
else process.exitCode = 9;
`);
  for (const tool of ['git', 'claude']) await chmod(join(tools, tool), 0o755);
  const env = { HOME: home, HARNESS_HOME: home, PATH: tools, TMPDIR: dir, NODE_NO_WARNINGS: '1', LANG: 'en_US.UTF-8' };
  return { dir, home, project, calls, env };
}

test('G13 off a terminal plain setup is a read-only preview with the Detect facts and the same next command, and never prompts', async () => {
  const f = await cliFixture();
  const before = await snapshot(f.home);
  const p = spawnSync(process.execPath, [bin, 'setup'], { cwd: f.project, env: f.env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000 });
  assert.equal(p.status, 0, p.stderr + p.stdout);
  assert.match(p.stdout, /Detect/);
  assert.match(p.stdout, /claude-code[^\n]*executable: found[^\n]*authentication: verified/);
  assert.match(p.stdout, /kairo setup --analyst MODEL --yes/);
  assert.doesNotMatch(p.stdout, /Step \d of 4|Apply these changes/);
  assert.deepEqual(await snapshot(f.home), before);
  const commands = (await readFile(f.calls, 'utf8')).trim().split('\n').map(line => JSON.parse(line).join(' '));
  // `auth status` and `-p /usage ...` come from the existing inventory and analyst discovery behind the preview (read-only status and usage reads that predate MA23); detection adds `--version` and `auth status --json`.
  const known = ['--version', 'auth status --json', 'auth status', '-p /usage --output-format json'];
  for (const command of commands) assert.ok(known.includes(command), `unexpected provider call: ${command}`);
  assert.ok(commands.includes('auth status --json') && commands.includes('--version'));
});

test('G14 plain setup on a terminal reaches the guided flow and cancelling at the confirmation changes nothing', async () => {
  const f = await cliFixture();
  const tty = join(f.dir, 'tty.mjs');
  await writeFile(tty, 'process.stdin.isTTY = true; process.stdout.isTTY = true;');
  const before = await snapshot(f.home);
  const child = spawn(process.execPath, ['--import', tty, bin, 'setup'], { cwd: f.project, env: f.env, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  const script = [[/Integrations to set up/, '\n'], [/Artificial Analysis key now/, 'n\n'], [/Apply these changes/, 'n\n']];
  child.stdout.on('data', chunk => {
    out += chunk;
    if (script.length && script[0][0].test(out)) { child.stdin.write(script[0][1]); out = ''; script.shift(); }
  });
  let all = '';
  child.stdout.on('data', chunk => { all += chunk; });
  const code = await new Promise(resolveExit => { const timer = setTimeout(() => child.kill('SIGKILL'), 60000); child.on('close', status => { clearTimeout(timer); resolveExit(status); }); });
  assert.equal(code, 0, all);
  assert.match(all, /Step 1 of 4: Detect/);
  assert.match(all, /Setup cancelled\. Nothing was applied or stored\./);
  assert.deepEqual(await snapshot(f.home), before);
  // The guided flow adds no analyst discovery: only the detection commands reached the stubbed host executable.
  const commands = (await readFile(f.calls, 'utf8')).trim().split('\n').map(line => JSON.parse(line).join(' '));
  for (const command of commands) assert.ok(['--version', 'auth status --json'].includes(command), `unexpected provider call: ${command}`);
});

// ---------------------------------------------------------------- roles init follows the confirmed selection

async function approvedWorld() {
  const w = await world({ claude: true, codex: true });
  await writeProjectStrategy(w.home, w.project, { status: 'active', projectTeam: [{ role: 'Builder' }] });
  const agents = join(w.project, '.claude/agents');
  await mkdir(agents, { recursive: true });
  await writeFile(join(agents, 'builder.md'), '---\nname: builder\ndescription: Builds\nmodel: sonnet\n---\nBuild things.\n');
  return w;
}
const claudeTrees = async w => ({ project: await snapshot(join(w.project, '.claude')), home: await snapshot(join(w.home, '.claude')) });
const rolesFile = w => join(w.project, '.kairo/roles.json');

test('G21 a Codex-only selection registers nothing for Claude in the shared roles file and writes nothing under the Claude directories', async () => {
  const w = await approvedWorld();
  const before = await claudeTrees(w);
  const run = await guided(w, { answers: ['codex', 'n', 'y'] });
  assert.equal(run.exitCode, 0, run.errors + run.text);
  assert.match(run.text, /roles init: done/);
  const roles = existsSync(rolesFile(w)) ? await readFile(rolesFile(w), 'utf8') : '';
  assert.doesNotMatch(roles, /builder|claude/i, 'no entry for the Claude agent');
  assert.deepEqual(await claudeTrees(w), before, 'nothing changed under the Claude directories');
  assert.doesNotMatch(sectionBetween(run.text, 'Step 3 of 4', 'Kairo Runtime setup'), /claude/i);
});

test('G21b a selection that includes Claude still registers the Claude agent in the roles file', async () => {
  const w = await approvedWorld();
  const run = await guided(w, { answers: ['claude', 'n', 'y'] });
  assert.equal(run.exitCode, 0, run.errors + run.text);
  const doc = JSON.parse(await readFile(rolesFile(w), 'utf8'));
  assert.deepEqual(doc.roles.find(role => role.id === 'Builder')?.agents, [{ name: 'builder', adapterId: 'claude' }]);
});

test('G21c roles init without a host filter discovers every host exactly as before', async () => {
  const w = await approvedWorld();
  const common = { projectRoot: w.project, homeDir: w.home, env: { PATH: stubBin } };
  const all = await initProjectRoles(common);
  assert.deepEqual(all.roles, [{ id: 'Builder', agents: [{ name: 'builder', adapterId: 'claude' }] }]);
  assert.equal(all.applied, false);
  assert.deepEqual(await initProjectRoles({ ...common, hostAdapters: undefined }), all);
  const none = await initProjectRoles({ ...common, hostAdapters: ['codex'] });
  assert.deepEqual(none.roles, []);
  assert.equal(none.changed, false);
  assert.ok(!existsSync(rolesFile(w)), 'a preview writes nothing');
});

test('G-LINK the Verify step lists a CONFLICT and an UNSAFE_TARGET check by name, with the stale and missing ones', async () => {
  const w = await world({ claude: false, codex: true });
  const buildStatus = async () => ({
    overall: 'failed',
    counts: { ok: 1, stale: 1, missing: 0, warning: 0 },
    checks: [
      { name: '~/.harness/components/orchestrator/orchestrator.md', status: 'CONFLICT' },
      { name: '~/.harness/components/sdd-core/README.md', status: 'UNSAFE_TARGET' },
      { name: '~/.codex/AGENTS.md', status: 'stale' },
      { name: '~/.harness/state.json', status: 'ok' }
    ]
  });
  const run = await guided(w, { answers: ['codex'], buildStatus });
  assert.match(run.text, /Step 4 of 4: Verify/);
  assert.match(run.text, /^ {2}~\/\.harness\/components\/orchestrator\/orchestrator\.md: CONFLICT$/m);
  assert.match(run.text, /^ {2}~\/\.harness\/components\/sdd-core\/README\.md: UNSAFE_TARGET$/m);
  assert.match(run.text, /^ {2}~\/\.codex\/AGENTS\.md: stale$/m);
  assert.doesNotMatch(run.text, /state\.json: ok/);
});
