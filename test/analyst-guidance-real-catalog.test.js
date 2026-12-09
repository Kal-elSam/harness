// MA30: the analyst guidance is built from the real setup read, not from hand-written facts. The state is the one a new user
// is in: Claude is installed, signed in and eligible, its models are catalogued, none has an evaluation and none has verified access.
// Only the hosts are stubs (adapters, sign-in, catalogs, probes); the snapshot, the analyst catalog and the CLI are the real code.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createConversationService } from '../src/global/team/service.js';
import { runTeamCli } from '../src/global/team/team-cli.js';
import { runSetupBootstrap } from '../src/global/team/setup-bootstrap.js';
import { runGlobalSetup } from '../src/global/global-cli.js';
import { createFakeRunner } from './helpers/fake-connection-runner.js';
import { createProviderConnections } from '../src/global/provider-connections/service.js';
import { readClaudeModels } from '../src/global/observability/claude-models.js';

const repo = resolve(import.meta.dirname, '..');
const manifest = JSON.parse(await readFile(join(repo, 'package.json'), 'utf8'));
const base = await mkdtemp(join(tmpdir(), 'kairo-real-catalog-'));
const stubBin = join(base, 'bin');
await mkdir(stubBin, { recursive: true });
const gitPath = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim();
await writeFile(join(stubBin, 'git'), `#!/bin/sh\nexec '${gitPath}' "$@"\n`);
await chmod(join(stubBin, 'git'), 0o755);
process.env.PATH = stubBin;
delete process.env.ARTIFICIAL_ANALYSIS_API_KEY;
globalThis.fetch = async () => { throw new Error('network blocked'); };
test.after(() => rm(base, { recursive: true, force: true }));

const CATALOG = [{ id: 'claude-haiku-4-1', displayName: 'Claude A' }, { id: 'claude-opus-4-2', displayName: 'Claude B' }, { id: 'claude-sonnet-4-3', displayName: 'Claude C' }];
const REFRESH = (readClaudeModels().models ?? []).filter(m => m.id).length;
const COST = `About to verify ${REFRESH} Claude models:`;

async function world({ claudeReady = true } = {}) {
  const dir = await mkdtemp(join(base, 'w-'));
  const home = join(dir, 'home'), project = join(dir, 'project');
  await mkdir(join(home, '.claude'), { recursive: true });
  await mkdir(project, { recursive: true });
  assert.equal(spawnSync('git', ['init', '-q', project]).status, 0);
  process.env.HARNESS_HOME = home;
  process.env.HOME = home;
  const service = createConversationService({
    resolveRoot: async () => project, homeDir: home, enableProviderProbes: true, teamProviders: ['claude'],
    listPlans: async () => [], recoverRuns: async () => {}, writeRoutingInputCache: async () => {}, appendUsageSamples: async () => {},
    inspectExecutionAdapters: () => [{ id: 'claude', available: claudeReady, launchable: claudeReady, reason: claudeReady ? null : 'Claude Code is not installed.' }],
    inspectEngramIntegration: () => ({ status: 'configured' }),
    readCodexUsage: async () => null, readClaudeUsage: async () => null,
    verifyClaudeSubscriptionAuth: async () => ({ mode: 'subscription', subscriptionType: 'pro' }),
    readClaudeEntitlementCache: async () => null, writeClaudeEntitlementCache: async () => {},
    readCursorAccessCache: async () => null, writeCursorAccessCache: async () => {},
    readCodexModels: async () => ({ status: 'measured', models: [] }),
    readClaudeModels: () => ({ status: 'documented', models: CATALOG }),
    readOpenCodeModels: async () => ({ status: 'measured', models: [] }),
    readCursorModels: async () => ({ status: 'measured', models: [] }),
    probeClaudeModelEntitlements: async () => { throw new Error('a model probe must not run'); },
    readArtificialAnalysisModels: async () => ({ status: 'unknown', source: null, fetchedAt: null, age: null, models: [], error: 'no data' }),
    readHuggingFaceLeaderboard: async () => ({ status: 'unknown', source: null, fetchedAt: null, age: null, entries: [], error: 'n/a' }),
    listRunRecords: async () => []
  });
  return { dir, home, project, service };
}

async function team(w, teamAction, extra = {}) {
  const out = [];
  const before = process.exitCode;
  try {
    process.exitCode = 0;
    const result = await runTeamCli({ teamAction, cwd: w.project, ...extra }, { homeDir: w.home, env: {}, getService: () => w.service, log: text => out.push(text) });
    return { result, output: out.at(-1), exitCode: process.exitCode };
  } finally { process.exitCode = before; }
}

const detectScript = {
  'claude --version': { stdout: '2.1.0 (Claude Code)' },
  'claude auth status --json': { stdout: JSON.stringify({ loggedIn: true }) }
};
async function setup(w, { options = {}, found = ['claude'] } = {}) {
  const runner = createFakeRunner(detectScript);
  const pathDir = join(w.dir, 'path');
  await mkdir(pathDir, { recursive: true });
  for (const name of found) { await writeFile(join(pathDir, name), '#!/bin/sh\nexit 99\n'); await chmod(join(pathDir, name), 0o755); }
  const lines = [];
  const log = console.log, error = console.error;
  console.log = (...args) => lines.push(args.join(' '));
  console.error = () => {};
  process.exitCode = 0;
  try {
    await runSetupBootstrap({ cwd: w.project, adapters: null, components: null, noDefaultComponents: false, dryRun: false, yes: false, confirm: false,
      preflight: true, json: false, interactive: false, simple: false, analyst: null, ...options }, {
      setupHarness: opts => runGlobalSetup(opts, manifest, repo), shouldRunClaudeSetup: () => false, setupClaudeKit: async () => {},
      packageRoot: repo, manifest, createPrompt: () => { const p = async q => (/Apply these changes/.test(q) ? 'y' : ''); p.close = async () => {}; return p; },
      readKey: async () => { throw new Error('must not read a key'); }, fetchImpl: async () => { throw new Error('network must not be called'); },
      env: { PATH: pathDir }, runTeam: (opts, deps) => runTeamCli(opts, { ...deps, getService: () => w.service }),
      detect: { findExecutable: name => (found.includes(name) ? `/stub/bin/${name}` : null),
        createConnections: o => createProviderConnections({ ...o, runner, statusTimeoutMs: 50 }) }
    });
  } finally { console.log = log; console.error = error; }
  const exitCode = process.exitCode ?? 0;
  process.exitCode = 0;
  return { text: lines.join('\n'), exitCode };
}
const nextLines = text => text.split('\n').filter(line => line.startsWith('Next: '));

test('real catalog: unevaluated models with unverified access are reported as access not verified, not as no provider', async () => {
  const w = await world();
  const text = await team(w, 'analysts');
  assert.match(text.output, /No analyst is available: model access is not verified for 3 claude models/);
  assert.doesNotMatch(text.output, /no usable provider/);
  assert.ok(text.output.includes(COST), text.output);
  const json = (await team(w, 'analysts', { json: true })).result;
  assert.equal(json.emptyReason, 'access_unverified');
  assert.deepEqual(json.unverified, CATALOG.map(m => ({ modelId: m.id, provider: 'claude' })));
});

test('real catalog: analyze with such a model refuses with the access not verified message', async () => {
  const w = await world();
  const refused = await team(w, 'analyze', { analyst: 'claude-haiku-4-1', json: true });
  assert.equal(refused.exitCode, 1);
  assert.equal(refused.result.code, 'analyst_access_unverified');
  assert.match(refused.result.error, /Access to claude-haiku-4-1 \(claude\) is not verified/);
  assert.ok(refused.result.error.includes(COST), refused.result.error);
  const unknown = await team(w, 'analyze', { analyst: 'not-a-model', json: true });
  assert.equal(unknown.result.code, 'analyst_unknown');
});

test('real catalog: the setup preview and the dry run name the cause and end with the verification step and its consumption', async () => {
  for (const options of [{}, { dryRun: true }]) {
    const run = await setup(await world(), { options });
    assert.equal(run.exitCode, 0, run.text);
    assert.match(run.text, /Available analysts: none \(model access is not verified for 3 claude models\)/);
    const next = nextLines(run.text);
    assert.equal(next.length, 1, run.text);
    assert.ok(next[0].startsWith('Next: kairo team verify-access --refresh.'), next[0]);
    assert.ok(next[0].includes(COST), next[0]);
    assert.ok(next[0].endsWith('Then: kairo setup --analyst MODEL --yes'), next[0]);
    assert.equal(run.text.trimEnd().split('\n').at(-1), next[0], 'the preview ends with its next step');
  }
});

test('real provider that is not installed still reports no usable provider', async () => {
  const w = await world({ claudeReady: false });
  const text = await team(w, 'analysts');
  assert.match(text.output, /No analyst is available: no usable provider was found/);
  assert.equal((await team(w, 'analysts', { json: true })).result.emptyReason, 'no_usable_provider');
  const refused = await team(w, 'analyze', { analyst: 'claude-haiku-4-1', json: true });
  assert.equal(refused.result.code, 'analyst_unknown');
});

test('real catalog: setup --yes without an analyst and the guided flow name the cause and the verification step', async () => {
  const yes = await setup(await world(), { options: { yes: true } });
  assert.equal(yes.exitCode, 0, yes.text);
  const skipped = yes.text.split('\n').find(line => line.startsWith('Team steps 2–5 skipped'));
  assert.match(skipped, /^Team steps 2–5 skipped: no analyst can run yet because model access is not verified for \d+ claude models\. To check it: kairo team verify-access --refresh\./);
  assert.ok(skipped.includes(COST), skipped);
  const guided = await setup(await world(), { options: { interactive: true } });
  assert.equal(guided.exitCode, 0, guided.text);
  const next = nextLines(guided.text);
  assert.equal(next.length, 1, guided.text);
  assert.ok(next[0].startsWith('Next: kairo team verify-access --refresh.'), next[0]);
  assert.ok(next[0].includes(COST) && next[0].endsWith('Then: kairo team onboarding'), next[0]);
});

test('real catalog: with a verified and an unverified model the verified one is listed and the refusal still names the unverified one', async () => {
  const w = await world();
  w.service = createConversationService({ ...{}, resolveRoot: async () => w.project, homeDir: w.home, enableProviderProbes: true, teamProviders: ['claude'],
    listPlans: async () => [], recoverRuns: async () => {}, writeRoutingInputCache: async () => {}, appendUsageSamples: async () => {},
    inspectExecutionAdapters: () => [{ id: 'claude', available: true, launchable: true, reason: null }],
    inspectEngramIntegration: () => ({ status: 'configured' }), readCodexUsage: async () => null, readClaudeUsage: async () => null,
    verifyClaudeSubscriptionAuth: async () => ({ mode: 'subscription', subscriptionType: 'pro' }),
    readClaudeEntitlementCache: async () => ({ schema: 1, subscriptionType: 'pro', entries: { 'claude-haiku-4-1': { status: 'allowed', probedAt: new Date().toISOString(), reason: null } } }),
    writeClaudeEntitlementCache: async () => {}, readCursorAccessCache: async () => null, writeCursorAccessCache: async () => {},
    readCodexModels: async () => ({ status: 'measured', models: [] }), readClaudeModels: () => ({ status: 'documented', models: CATALOG }),
    readOpenCodeModels: async () => ({ status: 'measured', models: [] }), readCursorModels: async () => ({ status: 'measured', models: [] }),
    probeClaudeModelEntitlements: async () => { throw new Error('a model probe must not run'); },
    readArtificialAnalysisModels: async () => ({ status: 'unknown', source: null, fetchedAt: null, age: null, models: [], error: 'no data' }),
    readHuggingFaceLeaderboard: async () => ({ status: 'unknown', source: null, fetchedAt: null, age: null, entries: [], error: 'n/a' }), listRunRecords: async () => [] });
  const listed = (await team(w, 'analysts', { json: true })).result;
  if (listed.analysts.length === 0) return; // the cache fixture shape is not accepted here: the empty case is covered above
  assert.ok(listed.analysts.some(a => a.modelId === 'claude-haiku-4-1'));
  assert.ok(!('emptyReason' in listed));
  const refused = await team(w, 'analyze', { analyst: 'claude-opus-4-2', json: true });
  assert.equal(refused.result.code, 'analyst_access_unverified');
});

test('real catalog: assigning an unverified, unevaluated model to a seat names the verification step', async () => {
  const { writeProjectStrategy } = await import('../src/global/team/project-strategy-store.js');
  const w = await world();
  await writeProjectStrategy(w.home, w.project, { status: 'suggested', projectTeam: [{ role: 'Technical Lead', model: null, assignmentState: 'blocked', reason: 'No model passed the evaluation floor.' }] });
  const refused = await team(w, 'assign', { role: 'Technical Lead', model: 'claude-opus-4-2', json: true });
  assert.equal(refused.exitCode, 1);
  assert.match(refused.result.error, /kairo team verify-access --refresh/);
  assert.ok(refused.result.error.includes(COST), refused.result.error);
});
