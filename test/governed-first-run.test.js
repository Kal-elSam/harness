// Governed first run, step 2 (S2, T2) and T3 (S3, L3 replacement): the whole governed run without providers, through the public CLI
// (`node bin/kairo.js` as a child process, as the T16 acceptance checks C1 to C10 run it). Approve the official preset, select it, enable
// admission, open a linked task, route and run Builder and an independent Reviewer with `team exec --role R --task-id T`,
// record the verdict, read the task state and collect the per-launch consumption. Every child gets a scratch HOME and HARNESS_HOME, the
// fixture fetch preload (no URL is routed, so any fetch is refused and logged) and fake `claude` and `codex` binaries first on PATH that
// record their argv; `codex exec` and `claude -p` answer with a fake stream (and, for codex, a rollout with token counts under the
// scratch CODEX_HOME, plus Claude session transcripts under the scratch home). No network, no real provider binary, no inference.
// One step is not a CLI child: `team admission enable --yes` requires an interactive terminal on stdin and stdout, so it runs through
// its CLI runner with the documented terminal seam (isInteractive), the way the owner runs it by hand in step 4.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { aa, scratch, seedWorld } from './helpers/official-team-world.js';
import { recordingProviderBins, isInferenceCall } from './helpers/recording-provider-bins.js';
import { runAdmissionCli } from '../src/global/team/admission-contract.js';
import { launchLedgerPath } from '../src/global/team/launch-ledger.js';
import { validateConsumptionRow } from '../src/global/team/launch-consumption.js';
import { routingTracePath } from '../src/global/team/routing-trace.js';
import { approvalFingerprintOf, officialTeamApprovalPath } from '../src/global/team/official-team-approval.js';
import { readTeamRoute } from '../src/global/team/routing-input-cache.js';
import { runTeamExecCli } from '../src/global/team/team-exec.js';
import { Readable } from 'node:stream';

const BIN = resolve('bin/kairo.js');
const PRELOAD = resolve('test/helpers/fixture-fetch-preload.mjs');
// The account world of the T16 acceptance checks: real Claude ids (the CLI reads the shipped documented Claude catalog), fixture Codex
// rows with their declared efforts, one Artificial Analysis row each, and the published Anthropic pages with the Claude efforts.
const CODEX = [
  { id: 'gpt-c1', displayName: 'GPT C1', supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'], defaultReasoningEffort: 'medium', contextWindow: 400000 },
  { id: 'gpt-c2', displayName: 'GPT C2', supportedReasoningEfforts: ['low', 'medium', 'high'], defaultReasoningEffort: 'medium' },
  { id: 'gpt-c3', displayName: 'GPT C3' }
];
const PUBLISHED = {
  entries: [
    { id: 'claude-opus-5-5', displayName: 'Claude Opus 5.5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'medium', contextWindow: 1000000 },
    { id: 'claude-sonnet-5-5', displayName: 'Claude Sonnet 5.5', efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'medium', contextWindow: 1000000 },
    { id: 'claude-haiku-5-5', displayName: 'Claude Haiku 5.5', efforts: ['low', 'medium', 'high'], defaultEffort: 'high', contextWindow: 200000 }
  ],
  lifecycle: []
};
const WORLD = {
  claude: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'],
  codex: CODEX,
  aaModels: [aa('claude-opus-5-5', 80), aa('claude-sonnet-5-5', 74), aa('claude-haiku-5-5', 60), aa('gpt-c1', 79), aa('gpt-c2', 58), aa('gpt-c3', 56)],
  published: PUBLISHED
};
// The fake `codex app-server` lists the account's Codex models (the exec executability check reads model/list).
const CODEX_PAGES = [{ data: CODEX.map((row) => ({ ...row, isDefault: row.id === 'gpt-c1', hidden: false })) }];
const CODEX_TOKENS = { input: 1200, output: 300, cacheRead: 200, cacheWrite: 0, reasoning: 50 };
const CLAUDE_USAGE = { input_tokens: 800, output_tokens: 150, cache_read_input_tokens: 100, cache_creation_input_tokens: 20 };
const CLAUDE_TOKENS = { input: 800, output: 150, cacheRead: 100, cacheWrite: 20 };
const PROVISIONAL = { provisional: true, launchClass: 'operational', capabilityUsed: 'unverified' };

async function governedWorld(t) {
  const dir = await realpath(await scratch(t, 'kairo-governed-'));
  const home = join(dir, 'home');
  await mkdir(home, { recursive: true });
  await seedWorld(home, WORLD, { now: Date.now() });
  const codexHome = join(dir, 'codex-home');
  const bins = await recordingProviderBins(dir, { codexPages: CODEX_PAGES,
    answers: { codexSessionsDir: join(codexHome, 'sessions'), codexTokens: CODEX_TOKENS, claudeProjectsDir: join(home, '.claude', 'projects'), claudeUsage: CLAUDE_USAGE } });
  const routes = join(dir, 'fetch-routes.json'), fetchLog = join(dir, 'fetch.jsonl');
  await writeFile(routes, '[]');
  await writeFile(fetchLog, '');
  const cwd = join(dir, 'project');
  await mkdir(cwd);
  const git = (...args) => assert.equal(spawnSync('git', ['-C', cwd, ...args], { env: { HOME: home, PATH: '/usr/bin:/bin' } }).status, 0, args.join(' '));
  git('init', '-q');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'init');
  const env = {
    PATH: [bins.binDir, dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter), HOME: home, HARNESS_HOME: home, TMPDIR: process.env.TMPDIR,
    CODEX_HOME: codexHome, KAIRO_TEST_ISOLATION: process.env.KAIRO_TEST_ISOLATION ?? '', KAIRO_TEST_ISOLATION_ROOT: process.env.KAIRO_TEST_ISOLATION_ROOT ?? '',
    KAIRO_FIXTURE_FETCH_ROUTES: routes, KAIRO_FIXTURE_FETCH_LOG: fetchLog
  };
  const run = (args, { input } = {}) => {
    const out = spawnSync(process.execPath, ['--import', PRELOAD, BIN, ...args], { cwd, env, encoding: 'utf8', input, timeout: 120000 });
    let json = null;
    try { json = JSON.parse(out.stdout); } catch { /* text output */ }
    return { status: out.status, stdout: out.stdout, stderr: out.stderr, json };
  };
  const ledger = async () => (await readFile(launchLedgerPath(home, cwd), 'utf8').catch(() => '')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const fetches = async () => (await readFile(fetchLog, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
  return { dir, home, cwd, run, calls: bins.calls, ledger, fetches };
}

const answered = (calls) => calls.filter((call) => call.answered === true);
const pick = (row, keys) => Object.fromEntries(keys.map((key) => [key, row[key]]));

test('S2/T2+T3: approve the official preset, open a task, route and run Builder and an independent Reviewer, record the verdict, collect consumption', async (t) => {
  const w = await governedWorld(t);
  let taskId;
  const launches = {};

  await t.test('1. approve the official preset with the preview fingerprint, select it, enable admission', async () => {
    const preview = w.run(['team', 'default', 'approve', '--json']);
    assert.equal(preview.status, 0, preview.stderr);
    assert.equal(preview.json.applied, false);
    assert.match(preview.json.approvalFingerprint, /^sha256:[0-9a-f]{64}$/);
    const approved = w.run(['team', 'default', 'approve', '--yes', '--fingerprint', preview.json.approvalFingerprint, '--json']);
    assert.equal(approved.status, 0, approved.stderr + approved.stdout);
    const used = w.run(['team', 'use', 'default', '--cwd', w.cwd, '--json']);
    assert.equal(used.status, 0, used.stderr);
    assert.deepEqual([used.json.team, used.json.scope, used.json.analysisRun], ['default', 'project', false]);
    assert.equal(used.json.approval.state, 'valid');
    assert.equal(used.json.approval.approvalFingerprint, preview.json.approvalFingerprint);
    assert.deepEqual(used.json.approval.grants, { launch: false, write: false, delivery: false, projectStrategy: false });
    // Not yet authorized: no linked task and no active admission.
    assert.deepEqual(used.json.execution, { authorized: false, reasonCode: 'official_team_execution_not_authorized' });
    const logs = [], previous = process.exitCode;
    try {
      const enabled = await runAdmissionCli({ admissionAction: 'enable', yes: true, cwd: w.cwd, json: true },
        { homeDir: w.home, isInteractive: () => true, log: (line) => logs.push(line), error: (line) => logs.push(line) });
      assert.equal(process.exitCode, previous, logs.join('\n'));
      assert.deepEqual([enabled.applied, enabled.state, enabled.record.enabled, enabled.record.contract], [true, 'active', true, 1]);
    } finally { process.exitCode = previous; }
    const status = w.run(['team', 'admission', 'status', '--cwd', w.cwd, '--json']);
    assert.equal(status.status, 0, status.stderr);
    assert.deepEqual([status.json.state, status.json.reason], ['active', 'enabled']);
  });

  await t.test('2. open a linked task', async () => {
    const opened = w.run(['team', 'task', 'open', '--title', 'Fix the fixture', '--cwd', w.cwd, '--json']);
    assert.equal(opened.status, 0, opened.stderr);
    assert.equal(opened.json.state, 'draft');
    taskId = opened.json.taskId;
    assert.match(taskId, /fix-the-fixture/);
    const state = w.run(['team', 'task-state', '--task-id', taskId, '--cwd', w.cwd, '--json']);
    assert.equal(state.status, 0, state.stderr);
    assert.equal(state.json.authorship.taskIdStatus, 'linked');
    assert.equal(state.json.admissionContract.state, 'active');
  });

  // Steps 3 to 6: route the role, then exec exactly the routed seat with --role and --task-id. One spawn per launch; a launch and an
  // outcome row, both provisional with no verified credit.
  const routeAndRun = async (role, expected) => {
    const route = w.run(['team', 'route', '--role', role, '--task-id', taskId, '--admission-contract', '1', '--cwd', w.cwd, '--json']);
    assert.equal(route.status, 0, route.stderr);
    assert.equal(route.json.decision, 'ROUTED', JSON.stringify(route.json));
    assert.deepEqual([route.json.provider, route.json.model.modelId, route.json.targetAgent, route.json.effort],
      [expected.provider, expected.model, expected.agent, expected.effort]);
    assert.equal(route.json.teamSelection.team, 'default');
    assert.equal(route.json.officialTeam.execution.authorized, true);
    assert.equal(route.json.officialTeam.launchable, true);
    assert.equal(route.json.officialTeam.seat.tier, 'provisional');
    const before = await w.calls(), rowsBefore = (await w.ledger()).length;
    const ran = w.run(['team', 'exec', '--provider', route.json.provider, '--model', route.json.model.modelId, '--effort', route.json.effort,
      '--role', role, '--task-id', taskId, '--cwd', w.cwd], { input: `Do the fixture task as ${role}.\n` });
    assert.equal(ran.status, 0, ran.stderr + ran.stdout);
    const spawned = answered((await w.calls()).slice(before.length));
    assert.equal(spawned.length, 1, JSON.stringify(spawned));
    const rows = (await w.ledger()).slice(rowsBefore);
    assert.deepEqual(rows.map((row) => row.source), ['launch', 'outcome']);
    const [launch, outcome] = rows;
    assert.equal(launch.executionId, outcome.executionId);
    for (const row of rows) {
      assert.deepEqual(pick(row, ['role', 'agent', 'adapterId', 'modelId', 'taskId', 'taskIdStatus']),
        { role, agent: `kairo-${expected.provider}`, adapterId: expected.provider, modelId: expected.model, taskId, taskIdStatus: 'linked' });
      assert.deepEqual(pick(row, ['provisional', 'launchClass', 'capabilityUsed']), PROVISIONAL);
      assert.equal(row.override, undefined);
    }
    assert.equal(launch.effort, expected.effort);
    assert.deepEqual(pick(outcome.exec.sessionRef, ['threadId', 'threadIdState']), { threadId: spawned[0].threadId, threadIdState: 'captured' });
    assert.equal(outcome.status, 'completed');
    assert.deepEqual(pick(outcome.exec, ['state', 'provider', 'requestedModel', 'confirmedModel', 'exitCode']),
      { state: 'completed', provider: expected.provider, requestedModel: expected.model, confirmedModel: null, exitCode: 0 });
    launches[role] = { route: route.json, spawn: spawned[0], launch, outcome, stdout: ran.stdout };
    return launches[role];
  };

  await t.test('3+4. Builder: team route answers ROUTED from the official team; team exec --role --task-id runs one spawn', async () => {
    const { spawn, stdout } = await routeAndRun('Builder', { provider: 'claude', model: 'claude-sonnet-5-5', agent: 'team-builder', effort: 'medium' });
    assert.equal(spawn.bin, 'claude');
    assert.deepEqual(spawn.argv.slice(0, 6), ['--effort', 'medium', '--model', 'claude-sonnet-5-5', '--safe-mode', '-p']);
    assert.match(stdout, /fake claude: done/);
  });

  // Frontier labor policy (2026-12-07): with the Builder on claude-sonnet-5-5 (Opus is frontier, no routine seat) this world's preset seats the
  // Test Repro Runner on codex, where no native agent maps it (Test Repro Runner on Codex is no_native_agent). Its launch coverage is replaced by
  // the refusal itself: the route is blocked for that stated reason, and nothing spawns and no ledger row is written.
  await t.test('5. Test Repro Runner: its official seat is on codex, which has no native agent; the route is refused and nothing launches', async () => {
    const [callsBefore, rowsBefore] = [answered(await w.calls()).length, (await w.ledger()).length];
    const route = w.run(['team', 'route', '--role', 'Test Repro Runner', '--task-id', taskId, '--admission-contract', '1', '--cwd', w.cwd, '--json']);
    assert.equal(route.json.decision, 'OFFICIAL_TEAM_BLOCKED', JSON.stringify(route.json));
    assert.equal(route.json.reasonCode, 'no_native_agent');
    assert.equal(route.json.provider, null);
    assert.equal(route.json.officialTeam.seat.provider, 'codex');
    assert.equal(route.json.officialTeam.seat.nativeAgent.reasonCode, 'no_native_agent');
    assert.deepEqual([answered(await w.calls()).length, (await w.ledger()).length], [callsBefore, rowsBefore]);
  });

  await t.test('6. Reviewer: routed and run on a provider independent of the Builder', async () => {
    // The Builder wrote for the task on claude (only the Builder writes): the task's authorship excludes claude for the review.
    const authorship = w.run(['team', 'task-state', '--task-id', taskId, '--cwd', w.cwd, '--json']);
    assert.equal(authorship.status, 0, authorship.stderr);
    assert.deepEqual([authorship.json.authorship.writers, authorship.json.authorship.excludedProviders], [1, ['claude']]);
    const { route, spawn, outcome, stdout } = await routeAndRun('Reviewer', { provider: 'codex', model: 'gpt-c1', agent: 'kairo-codex', effort: 'high' }); // G1 correction: a Codex seat launches through the governed bridge, never a static wrapper
    assert.notEqual(route.provider, launches.Builder.route.provider);
    assert.equal(spawn.bin, 'codex');
    assert.deepEqual(spawn.argv.slice(0, 2), ['-c', 'model_reasoning_effort="high"']);
    const at = spawn.argv.indexOf('--model');
    assert.deepEqual(spawn.argv.slice(at), ['--model', 'gpt-c1', '-c', 'agents.enabled=false', '--disable', 'multi_agent', '--disable', 'multi_agent_v2', 'exec', // L2 S14: governed Codex argv disables multi-agent
      '--json', '--sandbox', 'read-only',
      '--ignore-user-config', 'Do the fixture task as Reviewer.\n']);
    assert.equal(spawn.argv.at(-1), 'Do the fixture task as Reviewer.\n');
    assert.equal(stdout, 'fake codex: done\n');
    assert.deepEqual(pick(outcome.exec.sessionRef, ['threadId', 'threadIdState']), { threadId: spawn.threadId, threadIdState: 'captured' });
  });

  await t.test('7. verdict in the ledger; the provisional review is not verified (provisional_review)', async () => {
    const reviewId = launches.Reviewer.launch.executionId;
    const verdict = w.run(['team', 'verdict', '--agent', 'kairo-codex', '--result', 'pass', '--execution-id', reviewId, '--cwd', w.cwd, '--json']);
    assert.equal(verdict.status, 0, verdict.stderr + verdict.stdout);
    const rows = (await w.ledger()).filter((row) => row.source === 'verdict');
    assert.equal(rows.length, 1);
    assert.deepEqual(pick(rows[0], ['executionId', 'taskId', 'result']), { executionId: reviewId, taskId, result: 'pass' });
    const state = w.run(['team', 'task-state', '--task-id', taskId, '--cwd', w.cwd, '--json']);
    assert.equal(state.status, 0, state.stderr);
    assert.equal(state.json.state, 'WAIT_FOR_INDEPENDENT_REVIEW', JSON.stringify(state.json));
    assert.equal(state.json.review, null);
    assert.deepEqual(state.json.reasons, ['no_review', 'provisional_review']);
    assert.deepEqual(state.json.provisionalReviews.map((review) => [review.executionId, review.provider, review.provisional]), [[reviewId, 'codex', true]]);
  });

  await t.test('8. team consumption collect: Claude transcripts and Codex rollouts join by exact id', async () => {
    const collected = w.run(['team', 'consumption', 'collect', '--cwd', w.cwd, '--json']);
    assert.equal(collected.status, 0, collected.stderr);
    const report = collected.json;
    assert.equal(report.added.length, 2);
    assert.deepEqual([report.unjoinable, report.artifactMissing], [0, 0]);
    const launchRows = (await w.ledger()).filter((row) => row.source === 'launch');
    assert.deepEqual(report.added.map((row) => row.executionId).sort(), launchRows.map((row) => row.executionId).sort());
    for (const row of report.added) assert.deepEqual(validateConsumptionRow(row), [], JSON.stringify(row));
    // The row a reader gets: model and role from the ledger launch row joined by execution id, the rest from kairo.consumption/v1.
    const joined = Object.fromEntries(['Builder', 'Reviewer'].map((role) => {
      const launch = launches[role].launch;
      const row = report.added.find((entry) => entry.executionId === launch.executionId);
      return [role, { role: launch.role, provider: row.provider, model: launch.modelId, reported: row.model.reported, tokens: row.tokens,
        tokenSource: row.tokenSource, measuredBy: row.measuredBy, attributionConfidence: row.attributionConfidence, durationBasis: row.durationBasis }];
    }));
    assert.deepEqual(joined.Reviewer, { role: 'Reviewer', provider: 'codex', model: 'gpt-c1', reported: null, tokens: CODEX_TOKENS,
      tokenSource: 'observed_usage', measuredBy: 'codex_rollout', attributionConfidence: 'exact', durationBasis: 'process_exit' });
    assert.match(report.added.find((row) => row.executionId === launches.Reviewer.launch.executionId).evidenceRef, new RegExp(`^rollout-.+-${launches.Reviewer.spawn.threadId}\\.jsonl$`));
    assert.deepEqual(joined.Builder, { role: 'Builder', provider: 'claude', model: 'claude-sonnet-5-5', reported: 'claude-sonnet-5-5', tokens: CLAUDE_TOKENS,
      tokenSource: 'observed_usage', measuredBy: 'claude_subagent_transcript', attributionConfidence: 'exact', durationBasis: 'process_exit' });
    assert.deepEqual(report.summary, { exact: 2, concurrent_ambiguous: 0, none: 0 });
    // Effort is optional launch metadata, not a token estimate or a consumption schema change.
    for (const role of Object.keys(launches)) {
      assert.ok(launches[role].spawn.argv.some((arg) => arg.includes(launches[role].route.effort)));
      assert.equal(launches[role].launch.effort, launches[role].route.effort);
      assert.equal(JSON.stringify(report.added.find((row) => row.executionId === launches[role].launch.executionId)).includes('effort'), false);
    }
    const view = w.run(['team', 'consumption', '--cwd', w.cwd, '--json']);
    assert.equal(view.status, 0, view.stderr);
    assert.equal(view.json.length, 2);
  });

  await t.test('no network and no inference beyond the two answered launches', async () => {
    assert.deepEqual(await w.fetches(), []);
    const calls = await w.calls();
    assert.deepEqual(answered(calls).map((call) => call.bin), ['claude', 'codex']);
    assert.deepEqual(calls.filter(isInferenceCall).filter((call) => call.answered !== true), []);
  });
});

// The piece fixed for step 2 (team-exec.js officialSeatExecutable) is narrow: only the role's official seat on its ROUTED answer for a
// linked task passes the executability check without a routing cache. Every other launch keeps the earlier refusal, before any spawn or row.
test('S2 fix: without a routing cache, an unlinked, off-seat or role-less launch is still refused as not executable, with no spawn and no row', async (t) => {
  const w = await governedWorld(t);
  const preview = w.run(['team', 'default', 'approve', '--json']);
  assert.equal(w.run(['team', 'default', 'approve', '--yes', '--fingerprint', preview.json.approvalFingerprint, '--json']).status, 0);
  assert.equal(w.run(['team', 'use', 'default', '--cwd', w.cwd, '--json']).status, 0);
  const previous = process.exitCode;
  try {
    await runAdmissionCli({ admissionAction: 'enable', yes: true, cwd: w.cwd, json: true }, { homeDir: w.home, isInteractive: () => true, log: () => {}, error: () => {} });
  } finally { process.exitCode = previous; }
  const taskId = w.run(['team', 'task', 'open', '--title', 'Fix the fixture', '--cwd', w.cwd, '--json']).json.taskId;
  const exec = (args) => w.run(['team', 'exec', '--provider', 'claude', '--effort', 'medium', '--cwd', w.cwd, ...args], { input: 'Do the fixture task.\n' });
  const traces = async () => (await readFile(routingTracePath(w.home, w.cwd), 'utf8').catch(() => '')).split('\n').filter(Boolean);
  // Each refused case: exit 1 with its refusal, and no spawn, no ledger row and no trace row of its own.
  const refused = async (label, run, refusal) => {
    const [callsBefore, rowsBefore, tracesBefore] = [answered(await w.calls()).length, (await w.ledger()).length, (await traces()).length];
    const ran = await run();
    assert.equal(ran.status, 1, `${label}: ${ran.stderr}`);
    assert.match(ran.stderr, refusal, label);
    assert.deepEqual([answered(await w.calls()).length, (await w.ledger()).length, (await traces()).length], [callsBefore, rowsBefore, tracesBefore], label);
  };
  const seatRun = () => exec(['--model', 'claude-sonnet-5-5', '--role', 'Builder', '--task-id', taskId]);
  const seatRefusal = /Model "claude-sonnet-5-5" is not executable for claude/;
  for (const [label, args, refusal] of [
    ['unlinked (no --task-id)', ['--model', 'claude-sonnet-5-5', '--role', 'Builder'], /Model "claude-sonnet-5-5" is not executable for claude/],
    ['not the official seat', ['--model', 'claude-opus-5-5', '--role', 'Builder', '--task-id', taskId], /Model "claude-opus-5-5" is not executable for claude/],
    ['another role\'s seat', ['--model', 'claude-haiku-5-5', '--role', 'Builder', '--task-id', taskId], /Model "claude-haiku-5-5" is not executable for claude/],
    ['no --role', ['--model', 'claude-sonnet-5-5', '--task-id', taskId], /Model "claude-sonnet-5-5" is not executable for claude/],
    // Billing-blocked (owner rule g) and unknown Claude ids never reach the deferred official-seat check.
    ['billing-blocked model', ['--model', 'claude-fable-5-1', '--role', 'Builder', '--task-id', taskId], /Model "claude-fable-5-1" is not executable for claude/],
    ['unknown Claude id', ['--model', 'claude-unknown-9-9', '--role', 'Builder', '--task-id', taskId], /Model "claude-unknown-9-9" is not executable for claude/]
  ]) {
    await refused(label, async () => exec(args), refusal);
  }
  // Inactive admission: the official seat itself is refused (the route is not execution-authorized), then admission is enabled again.
  const disabled = w.run(['team', 'admission', 'disable', '--cwd', w.cwd, '--json']);
  assert.equal(disabled.status, 0, disabled.stderr);
  assert.equal(disabled.json.state, 'inactive');
  await refused('inactive admission', async () => seatRun(), seatRefusal);
  try {
    await runAdmissionCli({ admissionAction: 'enable', yes: true, cwd: w.cwd, json: true }, { homeDir: w.home, isInteractive: () => true, log: () => {}, error: () => {} });
  } finally { process.exitCode = previous; }
  // Invalid and stale approval: the stored record is edited (invalid: the fingerprint no longer identifies the scope; stale: a re-fingerprinted
  // scope without the Builder seat in its authorized set), the seat is refused, then the approved record is restored.
  const approvalPath = officialTeamApprovalPath(w.home);
  const approvedText = await readFile(approvalPath, 'utf8');
  const approved = JSON.parse(approvedText);
  const narrowed = { ...approved.scope, alternatives: { ...approved.scope.alternatives, Builder: approved.scope.alternatives.Builder.filter((key) => key !== 'claude::claude-sonnet-5-5') } };
  assert.notDeepEqual(narrowed.alternatives.Builder, approved.scope.alternatives.Builder);
  for (const [label, record, state] of [
    ['invalid approval', { ...approved, scope: narrowed }, 'invalid'],
    ['stale approval', { ...approved, scope: narrowed, approvalFingerprint: approvalFingerprintOf(narrowed) }, 'stale']
  ]) {
    await writeFile(approvalPath, JSON.stringify(record));
    assert.equal(w.run(['team', 'use', 'default', '--cwd', w.cwd, '--json']).json.approval.state, state, label);
    await refused(label, async () => seatRun(), seatRefusal);
    await writeFile(approvalPath, approvedText);
  }
  // Unverifiable approval (the official team cannot be composed to check it): in process, over the same scratch HOME, project, task and
  // stores, with only the official-team state of the route injected, as the routing tests inject it.
  const unverifiable = { approval: { state: 'unverifiable', approvalFingerprint: approved.approvalFingerprint }, preset: null };
  const blocked = await readTeamRoute({ role: 'Builder', cwd: w.cwd, homeDir: w.home, taskId, admissionContract: 1 }, { officialTeamState: unverifiable, env: { HOME: w.home } });
  assert.deepEqual([blocked.decision, blocked.reasonCode], ['OFFICIAL_TEAM_BLOCKED', 'official_team_approval_unverifiable']);
  await refused('unverifiable approval', async () => {
    const errors = [], spawns = [], before = process.exitCode;
    try {
      const status = await runTeamExecCli({ provider: 'claude', model: 'claude-sonnet-5-5', effort: 'medium', role: 'Builder', taskId, cwd: w.cwd }, {
        homeDir: w.home, env: { HOME: w.home, HARNESS_HOME: w.home, PATH: '/usr/bin:/bin' }, stdin: Readable.from(['Do the fixture task.\n']),
        stdout: { write() {} }, stderr: { write: (text) => errors.push(String(text)) }, isCatalogModelExecutable: async () => false,
        readTeamRoute: (input, routingDeps = {}) => readTeamRoute(input, { ...routingDeps, officialTeamState: unverifiable, env: { HOME: w.home } }),
        spawn: (...args) => { spawns.push(args); throw new Error('no spawn expected'); }
      });
      assert.deepEqual(spawns, []);
      return { status, stderr: errors.join('') };
    } finally { process.exitCode = before; }
  }, seatRefusal);
  assert.deepEqual(answered(await w.calls()), []);
  assert.deepEqual(await w.ledger(), []);
  assert.deepEqual(await traces(), []);
  // The seat itself, linked, still runs.
  assert.equal(exec(['--model', 'claude-sonnet-5-5', '--role', 'Builder', '--task-id', taskId]).status, 0);
  assert.deepEqual(answered(await w.calls()).map((call) => call.bin), ['claude']);
});
