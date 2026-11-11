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
const COST = 'About to verify 13 Claude models: models your plan denies cost $0; allowed ones cost about one cent each.';

const detectScript = {
  'claude --version': { stdout: '2.1.0 (Claude Code)' },
  'claude auth status --json': { stdout: JSON.stringify({ loggedIn: true }) },
  'codex --version': { stdout: 'codex-cli 0.5.0' },
  'codex login status': { stdout: 'Logged in using ChatGPT' }
};

async function runSetup(w, discovered, { options = {}, answers = [], confirmAnswer = 'y', found = ['claude', 'codex'], script = detectScript } = {}) {
  const runner = createFakeRunner(script);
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
      fetchImpl: async () => { throw new Error('network must not be called'); }, env: { PATH: stubBin }, runTeam,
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
  assert.match(next, /one model call per Claude model \(13 here\)/);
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
  const unverified = await runSetup(await world(), UNVERIFIED, { options: { yes: true } });
  const line = unverified.text.split('\n').find(l => l.startsWith('Team steps 2–5 skipped'));
  assert.match(line, /^Team steps 2–5 skipped: no analyst can run yet because model access is not verified for 13 claude models\. To check it: kairo team verify-access --refresh\./);
  assert.ok(line.includes(COST), line);
  assert.ok(line.endsWith('Then: kairo setup --analyst MODEL --yes'), line);
  const none = await runSetup(await world(), NO_PROVIDER, { options: { yes: true } });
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
    await runSetup(await world(), UNVERIFIED, { options: { yes: true } }),
    await runSetup(await world(), UNVERIFIED, { options: { interactive: true }, found: ['claude'] }),
    await runSetup(await world(), NO_PROVIDER, {}),
    await runSetup(await world(), NO_PROVIDER, { options: { yes: true } }),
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
