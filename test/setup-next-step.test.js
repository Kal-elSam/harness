// MA30: the step setup recommends works in the user's state, and setup never verifies model access itself.
// Every test uses a temporary home, an injected analyst discovery and stubbed detection: no provider process, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createFakeRunner } from './helpers/fake-connection-runner.js';
import { createProviderConnections } from '../src/global/provider-connections/service.js';
import { STATUS_ARGV } from '../src/global/provider-connections/allowlist.js';
import { runGlobalSetup } from '../src/global/global-cli.js';
import { runSetupBootstrap } from '../src/global/team/setup-bootstrap.js';
import { runTeamCli } from '../src/global/team/team-cli.js';
import { storeKey } from '../src/global/observability/artificial-analysis-key.js';
import { readClaudeModels } from '../src/global/observability/claude-models.js';

const repo = resolve(import.meta.dirname, '..');
const manifest = JSON.parse(await readFile(join(repo, 'package.json'), 'utf8'));
const base = await mkdtemp(join(tmpdir(), 'kairo-next-step-'));
const stubBin = join(base, 'bin');
await mkdir(stubBin, { recursive: true });
const gitPath = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim();
await writeFile(join(stubBin, 'git'), `#!/bin/sh\nexec '${gitPath}' "$@"\n`);
await chmod(join(stubBin, 'git'), 0o755);
process.env.PATH = stubBin;
delete process.env.ARTIFICIAL_ANALYSIS_API_KEY;
globalThis.fetch = async () => { throw new Error('network blocked'); };
test.after(() => rm(base, { recursive: true, force: true }));

async function world() {
  const dir = await mkdtemp(join(base, 'w-'));
  const home = join(dir, 'home'), project = join(dir, 'project');
  await mkdir(join(home, '.claude'), { recursive: true });
  await mkdir(project, { recursive: true });
  assert.equal(spawnSync('git', ['init', '-q', project]).status, 0);
  process.env.HARNESS_HOME = home;
  process.env.HOME = home;
  return { dir, home, project };
}

const claudeModels = n => Array.from({ length: n }, (_, i) => ({ modelId: `claude-model-${i + 1}`, provider: 'claude' }));
const UNVERIFIED = { ok: true, action: 'analysts', analysts: [], emptyReason: 'access_unverified', unverified: claudeModels(13) };
const NO_PROVIDER = { ok: true, action: 'analysts', analysts: [], emptyReason: 'no_usable_provider', unverified: [] };
const LISTED = { ok: true, action: 'analysts', analysts: [{ modelId: 'codex-model', provider: 'codex' }] };
// The refresh probes the whole Claude catalog, whatever the models' cached state.
const CATALOG_SIZE = (readClaudeModels().models ?? []).filter(m => m.id).length;
const COST = `About to verify ${CATALOG_SIZE} Claude models: models your plan denies cost $0; allowed ones cost about one cent each.`;

const detectScript = {
  'claude --version': { stdout: '2.1.0 (Claude Code)' },
  'claude auth status --json': { stdout: JSON.stringify({ loggedIn: true }) },
  'codex --version': { stdout: 'codex-cli 0.5.0' },
  'codex login status': { stdout: 'Logged in using ChatGPT' }
};

async function runSetup(w, discovered, { options = {}, answers = [], confirmAnswer = 'y', found = ['claude', 'codex'], script = detectScript } = {}) {
  const runner = createFakeRunner(script);
  // The executables found on PATH, which the confirmed run without an analyst reads without running any of them.
  const pathDir = join(w.dir, 'path');
  await mkdir(pathDir, { recursive: true });
  for (const name of found) { await writeFile(join(pathDir, name), '#!/bin/sh\nexit 99\n'); await chmod(join(pathDir, name), 0o755); }
  const teamCalls = [];
  const runTeam = async opts => {
    teamCalls.push({ action: opts.teamAction, refresh: opts.refresh === true });
    if (opts.teamAction === 'analysts') return discovered;
    // The cached access display: unverified models stay unverified, nothing is probed.
    if (opts.teamAction === 'verify-access') return { ok: true, providers: [{ providerId: 'claude', error: null,
      models: (discovered.unverified ?? []).map(m => ({ modelId: m.modelId, status: 'unverified' })) }] };
    return { ok: true };
  };
  const createPrompt = () => {
    const prompt = async question => (answers.length ? answers.shift() : /Apply these changes/.test(question) ? confirmAnswer : '');
    prompt.close = async () => {};
    return prompt;
  };
  const lines = [];
  const log = console.log, error = console.error;
  console.log = (...args) => lines.push(args.join(' '));
  console.error = () => {};
  process.exitCode = 0;
  try {
    await runSetupBootstrap({ cwd: w.project, adapters: null, components: null, noDefaultComponents: false, dryRun: false, yes: false, confirm: false,
      preflight: true, json: false, interactive: false, simple: false, analyst: null, ...options }, {
      setupHarness: opts => runGlobalSetup(opts, manifest, repo), shouldRunClaudeSetup: () => false, setupClaudeKit: async () => {},
      packageRoot: repo, manifest, createPrompt, readKey: async () => { throw new Error('must not read a key'); },
      fetchImpl: async () => { throw new Error('network must not be called'); }, env: { PATH: pathDir }, runTeam,
      detect: { findExecutable: name => (found.includes(name) ? `/stub/bin/${name}` : null),
        createConnections: o => createProviderConnections({ ...o, runner, statusTimeoutMs: 50 }) }
    });
  } finally { console.log = log; console.error = error; }
  const exitCode = process.exitCode ?? 0;
  process.exitCode = 0;
  return { text: lines.join('\n'), exitCode, teamCalls, runner };
}
const nextLines = text => text.split('\n').filter(line => line.startsWith('Next: '));

test('MA30 R3 preview with unverified access prints the cause and a Next that verifies first, with its consumption', async () => {
  const w = await world();
  const run = await runSetup(w, UNVERIFIED);
  assert.equal(run.exitCode, 0);
  assert.match(run.text, /Available analysts: none \(model access is not verified for 13 claude models\)/);
  assert.doesNotMatch(run.text, /none available/);
  const [next] = nextLines(run.text);
  assert.equal(nextLines(run.text).length, 1);
  assert.ok(next.startsWith('Next: kairo team verify-access --refresh.'), next);
  assert.match(next, new RegExp(`one model call per model in the Claude catalog \\(${CATALOG_SIZE}\\)`));
  assert.ok(next.includes(COST), next);
  assert.ok(next.endsWith('Then: kairo setup --analyst MODEL --yes'), next);
});

test('MA30 R3 preview with no usable provider says so and Next names a command that works there', async () => {
  const run = await runSetup(await world(), NO_PROVIDER);
  assert.match(run.text, /Available analysts: none \(no usable provider was found\)/);
  assert.deepEqual(nextLines(run.text), ['Next: kairo team providers to see what is missing. Then: kairo setup --analyst MODEL --yes']);
});

test('MA30 R3 preview with listed analysts is unchanged', async () => {
  const run = await runSetup(await world(), LISTED);
  assert.match(run.text, /^Available analysts: codex-model \(codex\)$/m);
  assert.deepEqual(nextLines(run.text), ['Next: kairo setup --analyst MODEL --yes']);
  assert.doesNotMatch(run.text, /verify-access|not verified/);
});

test('MA30 R4 setup --yes without an analyst explains the skipped team steps from the same cause', async () => {
  const unverified = await runSetup(await world(), UNVERIFIED, { options: { yes: true }, found: ['claude'] });
  const line = unverified.text.split('\n').find(l => l.startsWith('Team steps 2–5 skipped'));
  assert.match(line, /^Team steps 2–5 skipped: no analyst can run yet because model access is not verified for 13 claude models\. To check it: kairo team verify-access --refresh\./);
  assert.ok(line.includes(COST), line);
  assert.ok(line.endsWith('Then: kairo setup --analyst MODEL --yes'), line);
  const none = await runSetup(await world(), NO_PROVIDER, { options: { yes: true }, found: [] });
  assert.match(none.text, /^Team steps 2–5 skipped: no usable provider was found\. Run kairo team providers to see what is missing, then run kairo setup --analyst MODEL --yes$/m);
  const listed = await runSetup(await world(), LISTED, { options: { yes: true } });
  assert.match(listed.text, /^Team steps 2–5 skipped: run kairo setup --analyst MODEL --yes$/m);
});

test('MA30 R5 guided Next names the verification step with its consumption when no team exists and access is unverified', async () => {
  const run = await runSetup(await world(), UNVERIFIED, { options: { interactive: true }, found: ['claude'] });
  assert.equal(run.exitCode, 0, run.text);
  assert.match(run.text, /Paid model access is not checked by setup because it calls the providers' models\. To check it yourself: kairo team verify-access --refresh/);
  const [next] = nextLines(run.text);
  assert.equal(nextLines(run.text).length, 1);
  assert.ok(next.startsWith('Next: kairo team verify-access --refresh.'), next);
  assert.ok(next.includes(COST), next);
  assert.ok(next.endsWith('Then: kairo team onboarding'), next);
});

test('MA30 R5 guided Next is unchanged when access is not the blocker', async () => {
  for (const discovered of [LISTED, NO_PROVIDER]) {
    const run = await runSetup(await world(), discovered, { options: { interactive: true }, found: ['claude'] });
    assert.deepEqual(nextLines(run.text), ['Next: kairo team onboarding']);
  }
  // Another ready provider can run an analyst, so access to Claude models is not the blocker.
  const both = await runSetup(await world(), UNVERIFIED, { options: { interactive: true } });
  assert.deepEqual(nextLines(both.text), ['Next: kairo team onboarding']);
});

test('MA30 R4 guided apply step states the same cause as the --yes path, and is unchanged when analysts are available', async () => {
  const skipped = run => run.text.split('\n').find(l => l.startsWith('Team steps 2–5 skipped'));
  const unverified = await runSetup(await world(), UNVERIFIED, { options: { interactive: true }, found: ['claude'] });
  const flat = await runSetup(await world(), UNVERIFIED, { options: { yes: true }, found: ['claude'] });
  assert.equal(skipped(unverified), skipped(flat));
  assert.match(skipped(unverified), /^Team steps 2–5 skipped: no analyst can run yet because model access is not verified for 13 claude models\. To check it: kairo team verify-access --refresh\./);
  const none = await runSetup(await world(), NO_PROVIDER, { options: { interactive: true }, found: ['claude'],
    script: { ...detectScript, 'claude auth status --json': { stdout: JSON.stringify({ loggedIn: false }) } } });
  assert.equal(skipped(none), 'Team steps 2–5 skipped: no usable provider was found. Run kairo team providers to see what is missing, then run kairo setup --analyst MODEL --yes');
  const listed = await runSetup(await world(), LISTED, { options: { interactive: true }, found: ['claude'] });
  assert.equal(skipped(listed), 'Team steps 2–5 skipped: run kairo setup --analyst MODEL --yes');
});

test('MA30-B no setup path offers "kairo setup --analyst MODEL --yes" as the only next step when no analyst can run', async () => {
  const bare = /^(Next: |Team steps 2–5 skipped: )(run |Choose an analyst: )?kairo setup --analyst MODEL --yes$/;
  const notLoggedIn = { ...detectScript, 'claude auth status --json': { stdout: JSON.stringify({ loggedIn: false }) } };
  const runs = [
    await runSetup(await world(), UNVERIFIED, {}),
    await runSetup(await world(), UNVERIFIED, { options: { yes: true }, found: ['claude'] }),
    await runSetup(await world(), UNVERIFIED, { options: { interactive: true }, found: ['claude'] }),
    await runSetup(await world(), NO_PROVIDER, {}),
    await runSetup(await world(), NO_PROVIDER, { options: { yes: true }, found: [] }),
    await runSetup(await world(), NO_PROVIDER, { options: { interactive: true }, found: ['claude'], script: notLoggedIn })
  ];
  for (const run of runs) {
    const offending = run.text.split('\n').filter(line => bare.test(line));
    assert.deepEqual(offending, [], run.text);
  }
});

test('MA30 R6 setup only discovers: it never verifies access and never runs a model call', async () => {
  const allowed = new Set(Object.values(STATUS_ARGV).flatMap(entry => [entry.version.join(' '), entry.auth.join(' ')]));
  for (const options of [{}, { yes: true }, { interactive: true }]) {
    const run = await runSetup(await world(), UNVERIFIED, { options, found: ['claude'] });
    assert.ok(run.teamCalls.every(call => ['analysts', 'verify-access'].includes(call.action) && !call.refresh), `team actions: ${JSON.stringify(run.teamCalls)}`);
    for (const call of run.runner.calls) assert.ok(allowed.has(call.argv.join(' ')), call.argv.join(' '));
  }
});

// ---------------------------------------------------------------- MA30 correction: no network-capable discovery without a confirmed apply
const AA_PAYLOAD = { data: [{ slug: 'codex-model', name: 'Codex Model', model_creator: { slug: 'openai' },
  evaluations: { artificial_analysis_intelligence_index: 50, artificial_analysis_coding_index: 40, artificial_analysis_math_index: null } }] };

async function withFetchLog(action) {
  const original = globalThis.fetch;
  const urls = [];
  globalThis.fetch = async url => {
    urls.push(String(url));
    if (/artificialanalysis\.ai/.test(String(url))) return { ok: true, status: 200, json: async () => AA_PAYLOAD };
    throw new Error('network blocked');
  };
  try { await action(); } finally { globalThis.fetch = original; }
  return urls.filter(url => /artificialanalysis\.ai/.test(url)).length;
}

async function teamCall(w, teamAction, extra = {}) {
  const before = process.exitCode;
  try { process.exitCode = 0; await runTeamCli({ teamAction, cwd: w.project, ...extra }, { homeDir: w.home, env: { PATH: stubBin }, log: () => {} }); } finally { process.exitCode = before; }
}

test('MA30-B3 preview and read-only team commands never request Artificial Analysis data, even with a key', async () => {
  const w = await world();
  await storeKey({ homeDir: w.home, key: 'aa_test_0123456789abcdef' });
  const requests = await withFetchLog(async () => {
    await teamCall(w, 'analysts');
    await teamCall(w, 'analysts', { json: true });
    await teamCall(w, 'analyze', { analyst: 'none' });
    await teamCall(w, 'show');
  });
  assert.equal(requests, 0);
});

test('MA30-B3 applying commands refresh Artificial Analysis data once and reuse it, with real persistence', async () => {
  const w = await world();
  await storeKey({ homeDir: w.home, key: 'aa_test_0123456789abcdef' });
  let first = 0;
  const total = await withFetchLog(async () => {
    await teamCall(w, 'analyze', { yes: true });
    first = 1;
    await teamCall(w, 'analyze', { yes: true });
  });
  const single = await withFetchLog(async () => { await teamCall(await world().then(async x => { await storeKey({ homeDir: x.home, key: 'aa_test_0123456789abcdef' }); return x; }), 'analyze', { yes: true }); });
  assert.ok(first && single > 0);
  assert.equal(total, single, 'two applying calls make the requests of one refresh');
});

// ---------------------------------------------------------------- the confirmed setup without an analyst is local only

async function yesFixture() {
  const dir = await mkdtemp(join(base, 'yes-'));
  const home = join(dir, 'home'), project = join(dir, 'project'), tools = join(dir, 'tools');
  for (const path of [home, project, tools, join(home, '.claude')]) await mkdir(path, { recursive: true });
  assert.equal(spawnSync('git', ['init', '-q', project]).status, 0);
  const calls = join(dir, 'calls.jsonl'), fetches = join(dir, 'fetches.jsonl');
  await writeFile(join(tools, 'git'), `#!/bin/sh\nexec '${gitPath}' "$@"\n`);
  await writeFile(join(tools, 'claude'), `#!${process.execPath}
const fs = require('node:fs'); const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + '\\n');
if (args[0] === '--version') console.log('2.1.0 (Claude Code)');
else if (args[0] === 'auth') console.log(JSON.stringify({ loggedIn: true }));
else if (args[0] === 'plugin') process.exitCode = 0;
else process.exitCode = 9;
`);
  for (const tool of ['git', 'claude']) await chmod(join(tools, tool), 0o755);
  const preload = join(dir, 'fetch.mjs');
  await writeFile(preload, `import { appendFileSync } from 'node:fs';
globalThis.fetch = async url => { appendFileSync(${JSON.stringify(fetches)}, String(url) + '\\n'); throw new Error('network blocked'); };`);
  const env = { HOME: home, HARNESS_HOME: home, PATH: tools, TMPDIR: dir, NODE_NO_WARNINGS: '1', LANG: 'en_US.UTF-8' };
  return { dir, home, project, calls, fetches, preload, env };
}
const lines = async path => { try { return (await readFile(path, 'utf8')).trim().split('\n').filter(Boolean); } catch { return []; } };

test('MA30-B4 setup --yes without an analyst makes no network-capable discovery and no model call', async () => {
  const f = await yesFixture();
  const p = spawnSync(process.execPath, ['--import', f.preload, resolve(repo, 'bin/kairo.js'), 'setup', '--yes'], { cwd: f.project, env: f.env, encoding: 'utf8', timeout: 90000 });
  assert.equal(p.status, 0, p.stderr + p.stdout);
  const skipped = p.stdout.split('\n').find(line => line.startsWith('Team steps 2–5 skipped'));
  assert.match(skipped, /model access is not verified for \d+ claude models\. To check it: kairo team verify-access --refresh\./);
  // The only request is the documented local Ollama model list of the apply; no leaderboard, no Artificial Analysis, no remote host.
  assert.deepEqual([...new Set(await lines(f.fetches))], ['http://127.0.0.1:11434/api/tags']);
  // This path runs no detection command: the host executable is run only for the router plugin commands of the apply, never for a prompt or usage call.
  const allowed = new Set(['plugin marketplace add Kal-elSam/harness', 'plugin install kairo-router@kairo']);
  for (const call of await lines(f.calls)) assert.ok(allowed.has(JSON.parse(call).join(' ')), `unexpected host call: ${call}`);
});

test('MA30-B3 team assign --yes decides on the evidence on disk: two runs make no Artificial Analysis request', async () => {
  const { writeProjectStrategy } = await import('../src/global/team/project-strategy-store.js');
  const w = await world();
  await storeKey({ homeDir: w.home, key: 'aa_test_0123456789abcdef' });
  await writeProjectStrategy(w.home, w.project, { status: 'suggested', projectTeam: [{ role: 'Technical Lead', model: null, assignmentState: 'blocked', reason: 'No model passed the evaluation floor.' }] });
  const requests = await withFetchLog(async () => {
    await teamCall(w, 'assign', { role: 'Technical Lead', model: 'no-such-model', yes: true });
    await teamCall(w, 'assign', { role: 'Technical Lead', model: 'no-such-model', yes: true });
  });
  assert.equal(requests, 0);
});
