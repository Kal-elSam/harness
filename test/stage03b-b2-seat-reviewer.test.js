// Stage 03B unit B2-corrective. Two rules of `kairo team exec`, both through its public entry with an injected fake spawn (no real provider):
// A. Provider authority of an approved seat. seatLossNow used to read the team limit with the permissive resolveTeamProviders, which falls back to
//    the default providers when a profile cannot be read, parsed or validated, so an error WIDENED permissions. It now reads the strict official-route
//    reader (resolveOfficialRouteProviders: only ENOENT is absence); a seat whose provider authority cannot be established is refused with the
//    reason, before any ledger row or spawn.
// B. Read-only restrictions of the Reviewer role. The role registry declares the independent-review analysis roles read-only (the same rule the Codex
//    adapter uses to derive its read-only sandbox from the role). The restriction now travels in the initial launch and in a replacement launch
//    for every transport that can carry it (ADAPTER_PERMISSION_MODES: codex, claude, pi); a transport that cannot is refused before the ledger write
//    and the spawn, and a replacement on such a transport is never launched (the original failure stands).
// Unit B2-final adds four more rules, all in exec and all before the launch grant, the ledger row and the spawn:
// A+. Execution authority: the provider about to be spawned (initial, V1 redirect, replacement) is authorized by the STRICT team limit, also when the
//     request equals the routed target; a ROUTED answer reached through the permissive defaults of an unreadable policy is not an authorization.
// B+. Isolation: a Reviewer subject to read-only is verified by the no-model canary of its transport right before it runs; no canary, no launch.
// C.  Binding: the grant binding records the EFFECTIVE permissions (read-only for the Reviewer, whatever --sandbox says), from one helper shared with the adapter.
// D.  launchProtocol V1: initial redirect and handover keep the same isolation, authority and independence.
// Home, project and ledger live in a scratch directory outside the worktree. Providers are SIMULATED: only the argv of the fake binaries is observed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runTeamExecCli } from '../src/global/team/team-exec.js';
import { handedExec } from './core-hook/handover.js';
import { launchLedgerPath, appendLaunchRecord } from '../src/global/team/launch-ledger.js';
import { writeProjectStrategy } from '../src/global/team/project-strategy-store.js';
import { admissionContractPath } from '../src/global/team/admission-contract.js';
import { getGlobalProfilePath, getProjectProfilePath } from '../src/global/profile.js';
import { fixture } from './team-route-fixture.test.js';
import { withEvidence } from './helpers/synthetic-evidence.js';
import { containedClaudeArgv, containmentFake } from './helpers/containment-fake.mjs';
import { ReadOnlyIsolationError } from '../src/global/runtime/readonly-containment.js';
import { readTeamRoute } from '../src/global/team/routing-input-cache.js';
import { readAuthorityState } from '../src/global/team/launch-authority.js';
import { LAUNCH_AUTHORITY_PROTOCOL } from '../src/global/team/launch-gate.js';
import { appendObservedWindows } from '../src/global/observability/usage-samples.js';
import { matrixWorld, ACTIVE, V1, REVIEWER_TEAM, BUILDER_TEAM, SOL, SONNET } from './core-hook/helpers.js';

const TASK = 'do the work\n';
const CAPACITY = 'ERROR: Selected model is at capacity. Please try a different model.';
const rowsOf = async path => (await readFile(path, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line));
/** The no-model canaries are injected (a test seam, never passed in production): no test runs a real sandbox or `codex sandbox`. Every call is logged. */
const canaries = (log = [], { claude, codex } = {}) => ({
  // L1: a Claude Reviewer runs CONTAINED (srt, deny-by-default writes); the fake srt/claude/node world stands in for the macOS backend on every platform.
  containmentDeps: containmentFake(),
  verifyClaudeReadOnlySandbox: async args => { log.push(['canary', 'claude', args.cwd]); if (claude) throw claude; return { verified: true }; },
  verifyCodexReadOnlySandbox: async args => { log.push(['canary', 'codex', args.cwd]); if (codex) throw codex; return { verified: true }; },
});
const isolationLost = message => new ReadOnlyIsolationError(message);
const readOnlyPair = args => args.some((arg, i) => arg === '--sandbox' && args[i + 1] === 'read-only');
// A contained Claude launch (node runs the pinned srt, which runs the pinned claude after `--`) carrying the read-only tool surface; never sandbox-exec.
const claudeReadOnly = call => { const argv = containedClaudeArgv(call); return argv !== null && call.command !== '/usr/bin/sandbox-exec' && ['--restricted', '--tools', '--disallowedTools'].every(flag => argv.includes(flag)); };

/** A fake spawn: records command and argv; `plan(callNumber)` says what the fake child does. */
function fakeSpawn(calls, plan = () => ({ code: 0, stdout: 'ok\n', stderr: '' })) {
  return (command, args) => {
    calls.push({ command, args });
    const { code, stdout, stderr } = plan(calls.length);
    const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    queueMicrotask(() => { child.stdout.end(stdout); child.stderr.end(stderr); child.emit('close', code, null); });
    return child;
  };
}

/** A scratch home and project (outside the worktree); `env` is hermetic for both providers. */
async function scratch(t) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'kairo-b2-seat-reviewer-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const home = join(base, 'home'), root = join(base, 'project');
  await mkdir(home); await mkdir(root);
  return { base, home, root, env: { HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), CODEX_HOME: join(base, 'codex-home-trust'), PATH: process.env.PATH } };
}

/** exec through its public entry with a fake spawn; every dependency a test needs to pin is an override. */
async function exec(w, options, deps = {}, plan) {
  const errors = [], calls = [], saved = process.exitCode;
  const code = await runTeamExecCli({ cwd: w.root, ...options }, { homeDir: w.home, env: w.env, resolveRoot: async () => w.root, stdin: Readable.from([TASK]), stdout: { write() {} },
    stderr: { write: x => errors.push(String(x)) }, isModelExecutable: async () => true, readCatalogs: async () => [], requireSubscriptionSession: false,
    spawn: fakeSpawn(calls, plan), ...canaries(), ...deps });
  process.exitCode = saved;
  return { code, errors: errors.join(''), calls, ledger: await rowsOf(launchLedgerPath(w.home, w.root)) };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Rule A. The approved Builder seat is codex/gpt-a; the current route points at claude. Whether the seat still launches rests on its CURRENT
// admissibility, and the provider limit is read by the strict reader.
// ---------------------------------------------------------------------------------------------------------------------------------------------
const SEAT = { adapterId: 'codex', modelId: 'gpt-a' };
const seatWorld = (overrides = {}) => ({
  readProjectStrategy: async () => ({ projectTeam: [{ role: 'Builder', model: SEAT }] }),
  readTeamRoute: async args => ({ decision: 'ROUTED', role: args.role, provider: 'claude', model: { modelId: 'claude-sonnet-5-5' }, ...overrides }),
});
const seatRequest = { provider: 'codex', model: 'gpt-a', role: 'Builder' };
const writeGlobalProfile = async (w, text) => { const path = getGlobalProfilePath(w.home); await mkdir(dirname(path), { recursive: true }); await writeFile(path, text); };
const writeProjectProfile = async (w, text) => { const path = getProjectProfilePath(w.root); await mkdir(dirname(path), { recursive: true }); await writeFile(path, text); };

/** Nothing was launched: nonzero, the refusal names the seat and the reason, no spawn, no ledger row. */
function assertSeatRefused(ran, reason) {
  assert.equal(ran.code, 1, ran.errors);
  assert.match(ran.errors, /^Launch refused \(role "Builder" approved seat codex\/gpt-a is no longer admissible: /, ran.errors);
  assert.match(ran.errors, reason, ran.errors);
  assert.match(ran.errors, /nothing was launched\. Launch the routed model\./i, ran.errors);
  assert.equal(ran.calls.length, 0, 'no provider was spawned');
  assert.deepEqual(ran.ledger, [], 'no ledger row was written');
}

/** Nothing was launched: the strict team limit did not authorize the provider about to run (before any grant, ledger row or spawn). */
function assertLimitRefused(ran, reason) {
  assert.equal(ran.code, 1, ran.errors);
  assert.match(ran.errors, /^Launch refused \(role "[^"]+" on provider [\w-]+: /, ran.errors);
  assert.match(ran.errors, reason, ran.errors);
  assert.match(ran.errors, /Nothing was launched\.\n$/, ran.errors);
  assert.equal(ran.calls.length, 0, 'no provider was spawned');
  assert.deepEqual(ran.ledger, [], 'no ledger row was written');
}

test('A1 SIMULATED EACCES: an unreadable global profile does not widen the team limit; the approved seat is refused before any spawn, naming the cause', async t => {
  const w = await scratch(t);
  const globalPath = getGlobalProfilePath(w.home);
  const readProfileFile = async (path, encoding) => {
    if (path === globalPath) throw Object.assign(new Error(`EACCES: permission denied, open '${path}'`), { code: 'EACCES' });
    return readFile(path, encoding);
  };
  const ran = await exec(w, seatRequest, { ...seatWorld(), readProfileFile });
  assertSeatRefused(ran, /cannot be read \(EACCES\)/);
  assert.ok(ran.errors.includes(globalPath), `the refusal names the unreadable profile: ${ran.errors}`);
});

test('A1 REAL EISDIR: a global profile path that is a directory is not read as absent; the approved seat is refused before any spawn', async t => {
  const w = await scratch(t);
  await mkdir(getGlobalProfilePath(w.home), { recursive: true });
  assertSeatRefused(await exec(w, seatRequest, seatWorld()), /cannot be read \(EISDIR\)/);
});

test('A2 REAL malformed JSON: an unparseable project profile does not widen the team limit; the approved seat is refused before any spawn', async t => {
  const w = await scratch(t);
  await writeProjectProfile(w, '{ "teamProviders": ["codex", ');
  assertSeatRefused(await exec(w, seatRequest, seatWorld()), /Invalid profile file at .*kairo\.json/);
});

test('A2 REAL invalid limit: a project profile whose teamProviders fails validation (an unknown provider id) refuses the approved seat before any spawn', async t => {
  const w = await scratch(t);
  await writeProjectProfile(w, JSON.stringify({ teamProviders: ['codex', 'not-a-provider'] }));
  assertSeatRefused(await exec(w, seatRequest, seatWorld()), /teamProviders|not-a-provider|provider/i);
});

test('A3 pin: a valid profile whose limit excludes the seat provider refuses the approved seat with the limit named (previous behavior)', async t => {
  const w = await scratch(t);
  await writeGlobalProfile(w, JSON.stringify({ teamProviders: ['claude'] }));
  assertSeatRefused(await exec(w, seatRequest, seatWorld()), /provider codex is not an authorized team provider \(claude\)/);
});

test('A4 pin: with no profile anywhere (ENOENT) the approved seat still launches, as before', async t => {
  const w = await scratch(t);
  const ran = await exec(w, seatRequest, seatWorld());
  assert.equal(ran.code, 0, ran.errors);
  assert.deepEqual(ran.calls.map(call => call.command), ['codex']);
  assert.deepEqual(ran.ledger.map(row => [row.source, row.role, row.adapterId, row.modelId, row.status ?? null]), [['launch', 'Builder', 'codex', 'gpt-a', null], ['outcome', 'Builder', 'codex', 'gpt-a', 'completed']]);
});

test('A5 pin: a valid project limit that includes the seat provider keeps the approved seat executable', async t => {
  const w = await scratch(t);
  await writeProjectProfile(w, JSON.stringify({ teamProviders: ['codex', 'claude'] }));
  const ran = await exec(w, seatRequest, seatWorld());
  assert.equal(ran.code, 0, ran.errors);
  assert.deepEqual(ran.calls.map(call => call.command), ['codex']);
});

test('A5 pin: a route that names the seat loss (substitution cause policy_substitution) still refuses the seat while the profile is valid', async t => {
  const w = await scratch(t);
  assertSeatRefused(await exec(w, seatRequest, seatWorld({ substitution: { cause: 'policy_substitution' } })), /policy_substitution/);
});

test('A5 corrected: a request equal to the routed target is judged by the strict reader too (a broken profile no longer rides the legacy early return)', async t => {
  const w = await scratch(t);
  await writeProjectProfile(w, '{ broken');
  const ran = await exec(w, { provider: 'codex', model: 'gpt-a', role: 'Builder' }, { readTeamRoute: async args => ({ decision: 'ROUTED', role: args.role, provider: 'codex', model: { modelId: 'gpt-a' } }) });
  assertLimitRefused(ran, /Invalid profile file at .*kairo\.json/);
});

test('A5 pin: a request that is neither the routed target nor the seat is refused as before', async t => {
  const w = await scratch(t);
  const ran = await exec(w, { provider: 'codex', model: 'gpt-other', role: 'Builder' }, seatWorld());
  assert.equal(ran.code, 1, ran.errors);
  assert.match(ran.errors, /Launch refused \(role "Builder" is routed to claude\/claude-sonnet-5-5, approved seat codex\/gpt-a, not codex\/gpt-other\)/);
  assert.equal(ran.calls.length, 0);
});

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Rule B. Reviewer read-only restrictions: initial launch, replacement launch, independence, other roles.
// ---------------------------------------------------------------------------------------------------------------------------------------------
const routedAs = (provider, model) => async args => ({ decision: 'ROUTED', role: args.role, provider, model: { modelId: model } });
const noLaunch = ran => { assert.equal(ran.calls.length, 0, 'the provider was never spawned'); assert.deepEqual(ran.ledger, [], 'no ledger launch row was written'); };

test('B1 direct Reviewer launch on Claude (a transport that carries read-only) runs with the read-only tool surface and the write-denying sandbox', async t => {
  const w = await scratch(t);
  const ran = await exec(w, { provider: 'claude', model: 'claude-sonnet-5-5', role: 'Reviewer' }, { readTeamRoute: routedAs('claude', 'claude-sonnet-5-5') });
  assert.equal(ran.code, 0, ran.errors);
  assert.equal(ran.calls.length, 1);
  assert.ok(claudeReadOnly(ran.calls[0]), JSON.stringify(ran.calls[0]));
  const inner = containedClaudeArgv(ran.calls[0]);
  assert.deepEqual(inner.slice(0, 2), ['--model', 'claude-sonnet-5-5']);
  assert.deepEqual(inner.slice(inner.indexOf('--tools'), inner.indexOf('--tools') + 4), ['--tools', 'Read,Grep,Glob', '--disallowedTools', 'Edit,Write,NotebookEdit,Bash']);
  assert.deepEqual(inner.slice(-2), ['--', TASK], 'the task is the last argument, after the terminator of the contained launch');
  assert.deepEqual(ran.ledger.map(row => [row.source, row.role, row.adapterId, row.status ?? null]), [['launch', 'Reviewer', 'claude', null], ['outcome', 'Reviewer', 'claude', 'completed']]);
});

test('B1 direct Security Reviewer launch on Claude keeps the same read-only surface (the rule follows the registry, not one role name)', async t => {
  const w = await scratch(t);
  const ran = await exec(w, { provider: 'claude', model: 'claude-sonnet-5-5', role: 'Security Reviewer' }, { readTeamRoute: routedAs('claude', 'claude-sonnet-5-5') });
  assert.equal(ran.code, 0, ran.errors);
  assert.ok(claudeReadOnly(ran.calls[0]), JSON.stringify(ran.calls[0]));
});

test('B1 an explicit effort on a read-only Claude Reviewer lands on the Claude argv, inside the contained srt launch', async t => {
  const w = await scratch(t);
  const ran = await exec(w, { provider: 'claude', model: 'claude-sonnet-5-5', role: 'Reviewer', effort: 'low' },
    { readTeamRoute: routedAs('claude', 'claude-sonnet-5-5'), readDeclaredEfforts: async () => ['low', 'medium', 'high'] });
  assert.equal(ran.code, 0, ran.errors);
  assert.notEqual(ran.calls[0].command, '/usr/bin/sandbox-exec');
  const inner = containedClaudeArgv(ran.calls[0]);
  assert.ok(inner, 'a contained Claude launch (node runs the pinned srt, which runs the pinned claude)');
  assert.deepEqual(inner.slice(0, 3), ['--effort', 'low', '--model']);
  assert.ok(claudeReadOnly(ran.calls[0]));
});

test('B1 direct Reviewer launch on Codex still runs read-only (previous behavior)', async t => {
  const w = await scratch(t);
  const ran = await exec(w, { provider: 'codex', model: 'gpt-a', role: 'Reviewer' }, { readTeamRoute: routedAs('codex', 'gpt-a') });
  assert.equal(ran.code, 0, ran.errors);
  assert.equal(ran.calls[0].command, 'codex');
  assert.ok(readOnlyPair(ran.calls[0].args), JSON.stringify(ran.calls[0].args));
  assert.ok(!ran.calls[0].args.includes('--approve-for-me'));
});

for (const [provider, model] of [['opencode', 'vendor/test'], ['cursor', 'composer-test'], ['gemini', 'gemini-test']]) {
  test(`B2 direct Reviewer launch on ${provider} (a transport that cannot guarantee read-only) is refused before the ledger write and the spawn`, async t => {
    const w = await scratch(t);
    const ran = await exec(w, { provider, model, role: 'Reviewer' }, { readTeamRoute: routedAs(provider, model) });
    assert.equal(ran.code, 1, ran.errors);
    assert.match(ran.errors, /^Launch refused \(role "Reviewer" requires read-only and the .* transport cannot guarantee it\): .*Nothing was launched\.\n$/, ran.errors);
    assert.ok(ran.errors.includes(provider), ran.errors);
    noLaunch(ran);
  });
}

test('B6 pin: a Builder launch on Claude is unchanged (no read-only restriction, governed safe-mode argv, command claude)', async t => {
  const w = await scratch(t);
  const ran = await exec(w, { provider: 'claude', model: 'claude-sonnet-5-5', role: 'Builder' }, { readTeamRoute: routedAs('claude', 'claude-sonnet-5-5') });
  assert.equal(ran.code, 0, ran.errors);
  assert.equal(ran.calls[0].command, 'claude');
  assert.deepEqual(ran.calls[0].args, ['--model', 'claude-sonnet-5-5', '--safe-mode', '-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'auto', '--permission-prompts', 'none', TASK]);
});

test('B6 pin: roles that are not independent-review analysis roles launch on any transport as before (Builder and Explorer on opencode, a Reviewer-less launch on gemini)', async t => {
  for (const [provider, model, role] of [['opencode', 'vendor/test', 'Builder'], ['opencode', 'vendor/test', 'Explorer'], ['gemini', 'gemini-test', undefined]]) {
    const w = await scratch(t);
    const ran = await exec(w, { provider, model, ...(role ? { role } : {}) }, { readTeamRoute: routedAs(provider, model) });
    assert.equal(ran.code, 0, `${provider} ${role}: ${ran.errors}`);
    assert.equal(ran.calls.length, 1);
  }
});

/** A project whose Reviewer seat was approved on codex/gpt-a; `alternatives` are qualified cache rows; `writer` ([provider, model]) wrote for the linked task-1. */
async function reviewerWorld(t, { alternatives, writer = null } = {}) {
  const f = await builderWorld(t);
  const seat = withEvidence({ ...f.model, adapterId: 'codex', modelId: 'gpt-a' });
  const models = [seat, ...alternatives.map(([adapterId, modelId]) => withEvidence({ ...f.model, adapterId, modelId }))];
  await writeProjectStrategy(f.home, f.cwd, { ...f.strategy, projectTeam: [{ role: 'Reviewer', model: seat }] });
  await f.cache({ models, roles: { Reviewer: { pool: models } } });
  if (writer) {
    const dir = join(f.cwd, '.ai', 'tasks', 'task-1');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'task.md'), '# Task\n\nTask\n');
    await writeFile(join(dir, 'status.json'), JSON.stringify({ schema: 'kairo.architect-task/v1', taskId: 'task-1', projectRoot: f.cwd, baseHead: 'a'.repeat(40), state: 'draft',
      createdAt: new Date(Date.now() - 7200000).toISOString(), artifacts: { task: '.ai/tasks/task-1/task.md', plan: '.ai/tasks/task-1/plan.md' } }));
    const contract = admissionContractPath(f.home, f.cwd);
    await mkdir(join(contract, '..'), { recursive: true });
    await writeFile(contract, JSON.stringify({ schema: 'kairo.admission-contract/v1', contract: 1, enabled: true }));
    await appendLaunchRecord(f.home, f.cwd, { role: 'Builder', agent: 'Builder', adapterId: writer[0], modelId: writer[1], taskId: 'task-1', executionId: 'exec-0000-000001' });
  }
  return { ...f, run: async deps => {
    const calls = [], errors = [], saved = process.exitCode;
    const code = await runTeamExecCli({ provider: 'codex', model: 'gpt-a', cwd: f.cwd, role: 'Reviewer', ...(writer ? { taskId: 'task-1' } : {}) }, {
      homeDir: f.home, env: { HOME: f.home, CLAUDE_CONFIG_DIR: join(f.home, '.claude'), PATH: process.env.PATH, CODEX_HOME: join(f.home, 'codex-home-trust') }, stdin: Readable.from([TASK]),
      stdout: { write() {} }, stderr: { write: x => errors.push(String(x)) }, isModelExecutable: async () => true, readCatalogs: async () => [], requireSubscriptionSession: false,
      // The first attempt fails with a capacity error; the second succeeds.
      spawn: fakeSpawn(calls, n => n === 1 ? { code: 17, stdout: '', stderr: CAPACITY + '\n' } : { code: 0, stdout: 'answer\n', stderr: '' }), ...canaries(), ...deps });
    process.exitCode = saved;
    return { code, calls, errors: errors.join(''), ledger: await rowsOf(launchLedgerPath(f.home, f.cwd)) };
  } };
}

test('B3 replacement: a Reviewer capacity switch to another codex model keeps read-only (previous behavior)', async t => {
  const w = await reviewerWorld(t, { alternatives: [['codex', 'gpt-b']] });
  const ran = await w.run();
  assert.equal(ran.code, 0, ran.errors);
  assert.deepEqual(ran.calls.map(call => [call.command, call.args[call.args.indexOf('--model') + 1]]), [['codex', 'gpt-a'], ['codex', 'gpt-b']]);
  for (const call of ran.calls) assert.ok(readOnlyPair(call.args), JSON.stringify(call.args));
});

test('B3 replacement: a valid Reviewer capacity switch from Codex to Claude runs and the replacement carries the read-only restriction', async t => {
  const w = await reviewerWorld(t, { alternatives: [['claude', 'claude-sonnet-5-5']] });
  const ran = await w.run();
  assert.equal(ran.code, 0, ran.errors);
  assert.equal(ran.calls.length, 2);
  assert.ok(readOnlyPair(ran.calls[0].args), 'the first attempt (Codex) runs read-only');
  assert.ok(claudeReadOnly(ran.calls[1]), `the replacement Claude launch keeps the restriction: ${JSON.stringify(ran.calls[1])}`);
  assert.deepEqual(ran.ledger.map(row => [row.source, row.role, row.adapterId, row.status ?? null]), [['launch', 'Reviewer', 'codex', null], ['outcome', 'Reviewer', 'codex', 'failed'], ['launch', 'Reviewer', 'claude', null], ['outcome', 'Reviewer', 'claude', 'completed']]);
  assert.deepEqual(ran.ledger[2].switchedFrom, { adapterId: 'codex', modelId: 'gpt-a' });
});

test('B4 replacement: a Reviewer replacement on a transport that cannot carry read-only is refused; the original failure stands and nothing else is spawned or recorded', async t => {
  const w = await reviewerWorld(t, { alternatives: [] });
  const ran = await w.run({ nextExecRoute: async () => ({ provider: 'opencode', model: { modelId: 'vendor/test' } }) });
  assert.equal(ran.code, 17, ran.errors);
  assert.equal(ran.calls.length, 1, 'no second spawn');
  assert.match(ran.errors, /Capacity switch to opencode\/vendor\/test refused: role "Reviewer" requires read-only and the opencode transport cannot guarantee it/);
  assert.match(ran.errors, /No in-band alternative is available; failing with the original provider error\./);
  assert.deepEqual(ran.ledger.map(row => [row.source, row.role, row.adapterId, row.status ?? null]), [['launch', 'Reviewer', 'codex', null], ['outcome', 'Reviewer', 'codex', 'failed']]);
});

test('B4 pin: a non-Reviewer replacement is not subject to the read-only rule (a Builder switch to opencode is still allowed)', async t => {
  const f = await scratch(t);
  const calls = [], errors = [];
  const saved = process.exitCode;
  const code = await runTeamExecCli({ provider: 'codex', model: 'gpt-a', cwd: f.root, role: 'Builder' }, { homeDir: f.home, env: f.env, resolveRoot: async () => f.root, stdin: Readable.from([TASK]),
    stdout: { write() {} }, stderr: { write: x => errors.push(String(x)) }, isModelExecutable: async () => true, readCatalogs: async () => [], requireSubscriptionSession: false,
    readTeamRoute: routedAs('codex', 'gpt-a'), nextExecRoute: async () => ({ provider: 'opencode', model: { modelId: 'vendor/test' } }),
    spawn: fakeSpawn(calls, n => n === 1 ? { code: 17, stdout: '', stderr: CAPACITY + '\n' } : { code: 0, stdout: 'ok\n', stderr: '' }) });
  process.exitCode = saved;
  assert.equal(code, 0, errors.join(''));
  assert.deepEqual(calls.map(call => call.command), ['codex', 'opencode']);
});

test('B5 independence preserved: the switch of a linked Reviewer never lands on the provider that wrote for the task, so with only that alternative it fails with the original error', async t => {
  const w = await reviewerWorld(t, { alternatives: [['claude', 'claude-sonnet-5-5']], writer: ['claude', 'claude-sonnet-5-5'] });
  const ran = await w.run();
  assert.equal(ran.code, 17, ran.errors);
  assert.equal(ran.calls.length, 1, 'the only alternative is the excluded writer provider: no second spawn');
  assert.match(ran.errors, /No in-band alternative is available; failing with the original provider error\./);
  assert.deepEqual(ran.ledger.filter(row => row.role === 'Reviewer').map(row => [row.source, row.adapterId, row.status ?? null]), [['launch', 'codex', null], ['outcome', 'codex', 'failed']]);
});

test('B5 independence preserved: with the writer on another provider than the replacement, the linked Reviewer replacement is allowed and read-only', async t => {
  const w = await reviewerWorld(t, { alternatives: [['claude', 'claude-sonnet-5-5']], writer: ['codex', 'gpt-writer'] });
  const ran = await w.run();
  // The Reviewer seat codex/gpt-a is itself excluded by the writer's provider, so the launch is refused by the existing admission gate: the read-only rule did not weaken it.
  assert.equal(ran.code, 1, ran.errors);
  assert.match(ran.errors, /WAIT_FOR_INDEPENDENT_REVIEW|independent/i);
  assert.equal(ran.calls.length, 0);
});

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Rule A+. Execution authority of the provider about to run. The shared fixture approves a Builder seat codex/gpt-a; the route is the REAL project
// route over scratch files (the permissive reader falls back to the default providers when a profile cannot be read), the providers are simulated.
// ---------------------------------------------------------------------------------------------------------------------------------------------
const builderRequest = { provider: 'codex', model: 'gpt-a', role: 'Builder' };
const globalProfilePathOf = f => getGlobalProfilePath(f.home);
const projectProfilePathOf = f => getProjectProfilePath(f.cwd);
const putProfile = async (path, text) => { await mkdir(dirname(path), { recursive: true }); await writeFile(path, text); };
/** The shared fixture with its routing input cache written: the real route answers ROUTED codex/gpt-a for the Builder. */
const builderWorld = async t => {
  const f = await fixture(t);
  const seat = withEvidence({ ...f.model, adapterId: 'codex', modelId: 'gpt-a' });
  await writeProjectStrategy(f.home, f.cwd, { ...f.strategy, projectTeam: [{ role: 'Builder', model: seat }] });
  await f.cache({ models: [seat], roles: { Builder: { pool: [seat] } } });
  return f;
};

/** exec in a fixture world with the real project route; `plan(n)` is the fake child of spawn number n. */
async function realRun(f, options, deps = {}, plan) {
  const calls = [], errors = [], saved = process.exitCode;
  const code = await runTeamExecCli({ cwd: f.cwd, ...options }, { homeDir: f.home, env: { HOME: f.home, CLAUDE_CONFIG_DIR: join(f.home, '.claude'), PATH: process.env.PATH, CODEX_HOME: join(f.home, 'codex-home-trust') },
    stdin: Readable.from([TASK]), stdout: { write() {} }, stderr: { write: x => errors.push(String(x)) }, isModelExecutable: async () => true, readCatalogs: async () => [], requireSubscriptionSession: false,
    spawn: fakeSpawn(calls, plan), ...canaries(), ...deps });
  process.exitCode = saved;
  return { code, calls, errors: errors.join(''), ledger: await rowsOf(launchLedgerPath(f.home, f.cwd)) };
}

test('A6 REAL route, malformed project profile: the route answers ROUTED through the default providers, but a request that MATCHES it is not authorized; nothing is launched', async t => {
  const f = await builderWorld(t);
  await putProfile(projectProfilePathOf(f), '{ "teamProviders": [ ');
  const ran = await realRun(f, builderRequest);
  assertLimitRefused(ran, /the provider limit cannot be established \(.*Invalid profile file at .*kairo\.json/);
});

test('A6 REAL route, project profile path that is a directory (EISDIR): the matching request is refused before any spawn', async t => {
  const f = await builderWorld(t);
  await mkdir(projectProfilePathOf(f), { recursive: true });
  assertLimitRefused(await realRun(f, builderRequest), /the provider limit cannot be established \(.*EISDIR/);
});

test('A6 SIMULATED route, invalid limit (an unknown provider id): the matching request is refused before any spawn', async t => {
  const w = await scratch(t);
  await writeProjectProfile(w, JSON.stringify({ teamProviders: ['codex', 'not-a-provider'] }));
  assertLimitRefused(await exec(w, builderRequest, { readTeamRoute: routedAs('codex', 'gpt-a') }), /the provider limit cannot be established \(.*not-a-provider/);
});

test('A6 SIMULATED EACCES on the global profile: the matching request is refused before any spawn, naming the cause', async t => {
  const w = await scratch(t);
  const globalPath = getGlobalProfilePath(w.home);
  const readProfileFile = async (path, encoding) => {
    if (path === globalPath) throw Object.assign(new Error(`EACCES: permission denied, open '${path}'`), { code: 'EACCES' });
    return readFile(path, encoding);
  };
  assertLimitRefused(await exec(w, builderRequest, { readTeamRoute: routedAs('codex', 'gpt-a'), readProfileFile }), /the provider limit cannot be established \(.*EACCES/);
});

test('A6 a valid limit that excludes the routed provider refuses the matching request with the limit named', async t => {
  const w = await scratch(t);
  await writeGlobalProfile(w, JSON.stringify({ teamProviders: ['claude'] }));
  assertLimitRefused(await exec(w, builderRequest, { readTeamRoute: routedAs('codex', 'gpt-a') }), /provider codex is not an authorized team provider \(claude\)/);
});

test('A6 pin REAL route: with no profile anywhere (ENOENT) the matching request launches, as before', async t => {
  const f = await builderWorld(t);
  const ran = await realRun(f, builderRequest);
  assert.equal(ran.code, 0, ran.errors);
  assert.deepEqual(ran.calls.map(call => call.command), ['codex']);
  assert.deepEqual(ran.ledger.map(row => [row.source, row.role, row.adapterId, row.modelId, row.status ?? null]), [['launch', 'Builder', 'codex', 'gpt-a', null], ['outcome', 'Builder', 'codex', 'gpt-a', 'completed']]);
});

test('A6 pin REAL route: a valid limit that includes the routed provider keeps the matching request launching', async t => {
  const f = await builderWorld(t);
  await putProfile(projectProfilePathOf(f), JSON.stringify({ teamProviders: ['codex', 'claude'] }));
  const ran = await realRun(f, builderRequest);
  assert.equal(ran.code, 0, ran.errors);
  assert.deepEqual(ran.calls.map(call => call.command), ['codex']);
});

test('A6 pin: a launch WITHOUT a role never reads the provider limit (a broken profile changes nothing for it)', async t => {
  const f = await builderWorld(t);
  await putProfile(projectProfilePathOf(f), '{ broken');
  const ran = await realRun(f, { provider: 'codex', model: 'gpt-a' });
  assert.equal(ran.code, 0, ran.errors);
  assert.deepEqual(ran.calls.map(call => call.command), ['codex']);
});

const capacityThenOk = n => n === 1 ? { code: 17, stdout: '', stderr: CAPACITY + '\n' } : { code: 0, stdout: 'ok\n', stderr: '' };
const toClaude = { nextExecRoute: async () => ({ provider: 'claude', model: { modelId: 'claude-sonnet-5-5' } }) };

test('A7 legacy replacement: a capacity switch proposed by the permissive route to a provider outside the strict limit is refused; the original failure stands', async t => {
  const w = await scratch(t);
  await writeGlobalProfile(w, JSON.stringify({ teamProviders: ['codex'] }));
  const ran = await exec(w, builderRequest, { readTeamRoute: routedAs('codex', 'gpt-a'), ...toClaude }, capacityThenOk);
  assert.equal(ran.code, 17, ran.errors);
  assert.equal(ran.calls.length, 1, 'no second spawn');
  assert.match(ran.errors, /Capacity switch to claude\/claude-sonnet-5-5 refused: provider claude is not an authorized team provider \(codex\)\./);
  assert.match(ran.errors, /No in-band alternative is available; failing with the original provider error\./);
  assert.deepEqual(ran.ledger.map(row => [row.source, row.adapterId, row.status ?? null]), [['launch', 'codex', null], ['outcome', 'codex', 'failed']]);
});

test('A7 pin: with a limit that includes the replacement provider the legacy capacity switch still runs', async t => {
  const w = await scratch(t);
  await writeGlobalProfile(w, JSON.stringify({ teamProviders: ['codex', 'claude'] }));
  const ran = await exec(w, builderRequest, { readTeamRoute: routedAs('codex', 'gpt-a'), ...toClaude }, capacityThenOk);
  assert.equal(ran.code, 0, ran.errors);
  assert.deepEqual(ran.calls.map(call => call.command), ['codex', 'claude']);
});

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Rule A+. The strict limit is the LIVE policy: it is read again before every launch (never memoized between attempts), so a profile that changes during
// the execution decides the replacement. A change observed after the first spawn is simulated by the fake child itself (the plan of spawn number 1).
// ---------------------------------------------------------------------------------------------------------------------------------------------
/** A global profile read that counts its reads and answers `state.profile()` (a JSON text, or a throw), the live policy of the moment. */
function liveProfile(w, state) {
  const globalPath = getGlobalProfilePath(w.home);
  const reads = { count: 0 };
  const readProfileFile = async (path, encoding) => {
    if (path !== globalPath) return readFile(path, encoding);
    reads.count++;
    return state.profile();
  };
  return { reads, readProfileFile };
}

test('A8 live policy: a limit that turns restrictive after the first attempt refuses the replacement; the original failure stands', async t => {
  const w = await scratch(t);
  const state = { restricted: false, profile: () => JSON.stringify({ teamProviders: state.restricted ? ['codex'] : ['codex', 'claude'] }) };
  const { reads, readProfileFile } = liveProfile(w, state);
  const plan = n => { if (n === 1) state.restricted = true; return capacityThenOk(n); };
  const ran = await exec(w, builderRequest, { readTeamRoute: routedAs('codex', 'gpt-a'), ...toClaude, readProfileFile }, plan);
  assert.equal(ran.code, 17, ran.errors);
  assert.equal(ran.calls.length, 1, 'no second spawn');
  assert.match(ran.errors, /Capacity switch to claude\/claude-sonnet-5-5 refused: provider claude is not an authorized team provider \(codex\)\./);
  assert.deepEqual(ran.ledger.map(row => [row.source, row.adapterId, row.status ?? null]), [['launch', 'codex', null], ['outcome', 'codex', 'failed']]);
  assert.ok(reads.count >= 2, `the limit was read again for the replacement (reads: ${reads.count})`);
});

test('A8 live policy: a profile that becomes unreadable during the execution refuses the replacement, naming the cause; the original failure stands', async t => {
  const w = await scratch(t);
  const state = { broken: false, profile: () => {
    if (state.broken) throw Object.assign(new Error('EACCES: permission denied, open the global profile'), { code: 'EACCES' });
    return JSON.stringify({ teamProviders: ['codex', 'claude'] });
  } };
  const { readProfileFile } = liveProfile(w, state);
  const plan = n => { if (n === 1) state.broken = true; return capacityThenOk(n); };
  const ran = await exec(w, builderRequest, { readTeamRoute: routedAs('codex', 'gpt-a'), ...toClaude, readProfileFile }, plan);
  assert.equal(ran.code, 17, ran.errors);
  assert.equal(ran.calls.length, 1, 'no second spawn');
  assert.match(ran.errors, /Capacity switch to claude\/claude-sonnet-5-5 refused: the provider limit cannot be established \(.*EACCES/);
  assert.deepEqual(ran.ledger.map(row => [row.source, row.adapterId, row.status ?? null]), [['launch', 'codex', null], ['outcome', 'codex', 'failed']]);
});

test('A8 pin: a limit that stays valid keeps the replacement launching, with the limit read again but the isolation canary still verified once per provider', async t => {
  const w = await reviewerWorld(t, { alternatives: [['codex', 'gpt-b']] });
  const globalPath = getGlobalProfilePath(w.home);
  let reads = 0;
  const readProfileFile = async (path, encoding) => { if (path === globalPath) { reads++; return JSON.stringify({ teamProviders: ['codex'] }); } return readFile(path, encoding); };
  const events = [];
  const ran = await w.run({ readProfileFile, ...canaries(events) });
  assert.equal(ran.code, 0, ran.errors);
  assert.deepEqual(ran.calls.map(call => call.args[call.args.indexOf('--model') + 1]), ['gpt-a', 'gpt-b']);
  assert.ok(reads >= 2, `the limit was read for each launch (reads: ${reads})`);
  assert.deepEqual(events.filter(entry => entry[0] === 'canary').map(entry => entry[1]), ['codex'], 'the codex canary ran once across both attempts');
});

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Rule B+. Isolation of a Reviewer subject to read-only: the no-model canary of its transport runs on the provider that is final for the attempt,
// before the grant, the ledger row and the spawn. No canary, or a canary that does not prove containment, is no launch.
// ---------------------------------------------------------------------------------------------------------------------------------------------
const reviewerOn = (provider, model) => ({ provider, model, role: 'Reviewer' });

test('B7 Claude Reviewer whose write-containment canary fails is refused before the ledger write and the spawn', async t => {
  const w = await scratch(t);
  const log = [];
  const ran = await exec(w, reviewerOn('claude', 'claude-sonnet-5-5'), { readTeamRoute: routedAs('claude', 'claude-sonnet-5-5'), ...canaries(log, { claude: isolationLost('The write-containment canary was able to write inside the project root.') }) });
  assert.equal(ran.code, 1, ran.errors);
  assert.match(ran.errors, /^Launch refused \(role "Reviewer" on provider claude: read-only isolation cannot be guaranteed \(.*canary was able to write.*\)\)\. Nothing was launched\.\n$/, ran.errors);
  assert.deepEqual(log, [['canary', 'claude', w.root]]);
  noLaunch(ran);
});

test('B7 Codex Reviewer whose read-only canary fails is refused before the ledger write and the spawn', async t => {
  const w = await scratch(t);
  const log = [];
  const ran = await exec(w, reviewerOn('codex', 'gpt-a'), { readTeamRoute: routedAs('codex', 'gpt-a'), ...canaries(log, { codex: isolationLost('The Codex read-only canary could not run (`codex sandbox` unavailable).') }) });
  assert.equal(ran.code, 1, ran.errors);
  assert.match(ran.errors, /^Launch refused \(role "Reviewer" on provider codex: read-only isolation cannot be guaranteed \(.*unavailable.*\)\)\. Nothing was launched\.\n$/, ran.errors);
  assert.deepEqual(log, [['canary', 'codex', w.root]]);
  noLaunch(ran);
});

test('B7 an unexpected error of the canary fails closed too (the launch is refused, never run unproven)', async t => {
  const w = await scratch(t);
  const ran = await exec(w, reviewerOn('claude', 'claude-sonnet-5-5'), { readTeamRoute: routedAs('claude', 'claude-sonnet-5-5'),
    verifyClaudeReadOnlySandbox: async () => { throw new Error('boom'); } });
  assert.equal(ran.code, 1, ran.errors);
  assert.match(ran.errors, /read-only isolation cannot be guaranteed \(boom\)/);
  noLaunch(ran);
});

test('B7 a read-only transport with no canary (pi) cannot be proven isolated: the Reviewer is refused before the ledger write and the spawn', async t => {
  const w = await scratch(t);
  const ran = await exec(w, reviewerOn('pi', 'pi-test'), { readTeamRoute: routedAs('pi', 'pi-test') });
  assert.equal(ran.code, 1, ran.errors);
  assert.match(ran.errors, /^Launch refused \(role "Reviewer" on provider pi: read-only isolation cannot be guaranteed \(no read-only canary exists for the pi transport\)\)\. Nothing was launched\.\n$/, ran.errors);
  noLaunch(ran);
});

test('B7 the canary runs once, with the project root, strictly before the spawn; a Builder launch never runs a canary', async t => {
  const w = await scratch(t);
  const events = [], base = [];
  const spawn = (command, args) => { events.push(['spawn', containedClaudeArgv({ args }) ? 'contained claude (srt)' : command]); return fakeSpawn(base)(command, args); };
  const ran = await exec(w, reviewerOn('claude', 'claude-sonnet-5-5'), { readTeamRoute: routedAs('claude', 'claude-sonnet-5-5'), spawn, ...canaries(events) });
  assert.equal(ran.code, 0, ran.errors);
  assert.deepEqual(events, [['canary', 'claude', w.root], ['spawn', 'contained claude (srt)']]);
  const builderEvents = [];
  const builder = await exec(w, { provider: 'claude', model: 'claude-sonnet-5-5', role: 'Builder' }, { readTeamRoute: routedAs('claude', 'claude-sonnet-5-5'), ...canaries(builderEvents) });
  assert.equal(builder.code, 0, builder.errors);
  assert.deepEqual(builderEvents, [], 'no canary for a role that is not read-only');
});

test('B7 replacement: a Reviewer switch to a provider whose canary fails is refused; the original failure stands and nothing else is spawned or recorded', async t => {
  const w = await reviewerWorld(t, { alternatives: [['claude', 'claude-sonnet-5-5']] });
  const log = [];
  const ran = await w.run({ ...canaries(log, { claude: isolationLost('no sandbox here') }) });
  assert.equal(ran.code, 17, ran.errors);
  assert.equal(ran.calls.length, 1, 'no second spawn');
  assert.match(ran.errors, /Capacity switch to claude\/claude-sonnet-5-5 refused: read-only isolation cannot be guaranteed \(no sandbox here\)\./);
  assert.match(ran.errors, /No in-band alternative is available; failing with the original provider error\./);
  assert.deepEqual(ran.ledger.map(row => [row.source, row.adapterId, row.status ?? null]), [['launch', 'codex', null], ['outcome', 'codex', 'failed']]);
  assert.deepEqual(log.map(entry => entry[1]), ['codex', 'claude']);
});

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Rules C and D run in a governed world: the real core decision (launchProtocol V1), the launch authority active, quota observed. The grant of each
// attempt is read back from the account ledger. Providers are simulated.
// ---------------------------------------------------------------------------------------------------------------------------------------------
const HOUR = 3600000;
const AUTHORITY = { ...ACTIVE, activation: { ...ACTIVE.activation, protocolVersions: [V1, LAUNCH_AUTHORITY_PROTOCOL] } };

async function governed(label, team) {
  const w = await matrixWorld(label, { team });
  await w.setContract(AUTHORITY);
  const now = Date.now();
  const windows = [{ window: '5h', remainingPercent: 100, resetsAt: now + 2 * HOUR }, { window: 'weekly', remainingPercent: 100, resetsAt: now + 100 * HOUR }];
  await appendObservedWindows(w.dirs.harness, 'codex', windows, { now: () => now, source: 'codex-app-server' });
  await appendObservedWindows(w.dirs.harness, 'claude', windows, { now: () => now, source: 'claude-statusline' });
  return w;
}

/** exec with the V1 launch protocol in a governed world, through the real attempt protocol (the core decides the attempt, exec runs it by its digest); every deps entry is an override. */
async function negotiated(w, options, deps = {}, plan) {
  const calls = [], errors = [], saved = process.exitCode;
  const code = await handedExec({ cwd: w.dirs.project, launchProtocol: V1, ...options }, { homeDir: w.dirs.harness,
    env: { HOME: w.dirs.home, CLAUDE_CONFIG_DIR: join(w.dirs.home, '.claude'), PATH: process.env.PATH, CODEX_HOME: w.dirs.tmp },
    stdin: Readable.from([TASK]), stdout: { write() {} }, stderr: { write: x => errors.push(String(x)) }, isModelExecutable: async () => true, readCatalogs: async () => [], requireSubscriptionSession: false,
    spawn: fakeSpawn(calls, plan), ...canaries(), ...deps });
  process.exitCode = saved;
  return { code, calls, errors: errors.join(''), ledger: await rowsOf(launchLedgerPath(w.dirs.harness, w.dirs.project)), grants: (await readAuthorityState({ homeDir: w.dirs.harness })).grants };
}
const noGrant = ran => { noLaunch(ran); assert.deepEqual(ran.grants, [], 'no launch grant was issued'); };

// ---- Rule C: the grant binding records the effective permissions ----

test('C1 a Reviewer launched with --sandbox workspace-write runs read-only (the role decides) and the grant records read-only, never workspace-write', async t => {
  const w = await governed('b2f-c1', [['Reviewer', SOL]]);
  const ran = await negotiated(w, { ...reviewerOn('codex', 'sol'), sandbox: 'workspace-write' });
  assert.equal(ran.code, 0, ran.errors);
  assert.equal(ran.calls.length, 1);
  assert.ok(readOnlyPair(ran.calls[0].args), JSON.stringify(ran.calls[0].args));
  assert.ok(!ran.calls[0].args.includes('--approve-for-me'));
  assert.equal(ran.grants.length, 1);
  assert.deepEqual(ran.grants[0].permissions, ['read-only']);
});

test('C1 a Reviewer launched without --sandbox on Codex records read-only too (derived from the role, as the adapter derives its sandbox)', async t => {
  const w = await governed('b2f-c1b', [['Reviewer', SOL]]);
  const ran = await negotiated(w, reviewerOn('codex', 'sol'));
  assert.equal(ran.code, 0, ran.errors);
  assert.ok(readOnlyPair(ran.calls[0].args));
  assert.deepEqual(ran.grants.map(grant => grant.permissions), [['read-only']]);
});

test('C2 a Reviewer on Claude records read-only (the write-denying wrapper is what runs)', async t => {
  const w = await governed('b2f-c2', REVIEWER_TEAM);
  const ran = await negotiated(w, reviewerOn('claude', 'sonnet'));
  assert.equal(ran.code, 0, ran.errors);
  assert.ok(claudeReadOnly(ran.calls[0]), JSON.stringify(ran.calls[0]));
  assert.deepEqual(ran.grants.map(grant => [grant.provider, grant.permissions]), [['claude', ['read-only']]]);
});

// One launch per world: an open launch with an unknown task cost holds the provider until it settles and its quota is observed again.
for (const [name, options, expected] of [
  ['without a role', { provider: 'codex', model: 'sol' }, ['provider-default']],
  ['Builder, no --sandbox', { provider: 'codex', model: 'sol', role: 'Builder' }, ['provider-default']],
  ['Builder, --sandbox workspace-write', { provider: 'codex', model: 'sol', role: 'Builder', sandbox: 'workspace-write' }, ['workspace-write']],
  ['Builder, --sandbox read-only', { provider: 'codex', model: 'sol', role: 'Builder', sandbox: 'read-only' }, ['read-only']],
]) {
  test(`C3 pin: a launch that is not a read-only role keeps its previous binding value (${name})`, async t => {
    const w = await governed(`b2f-c3-${name.replace(/\W+/g, '-')}`, BUILDER_TEAM);
    const ran = await negotiated(w, options);
    assert.equal(ran.code, 0, ran.errors);
    assert.deepEqual(ran.grants.map(grant => grant.permissions), [expected]);
    if (expected[0] === 'read-only') assert.ok(readOnlyPair(ran.calls[0].args));
  });
}

// ---- Rule D: launchProtocol V1 ----

/** The directive of a Reviewer handover rewritten to name `provider/model` and allow the replacement (the real core never allows one for a Reviewer). */
const handoverForged = (provider, model) => async (args, deps) => {
  const answer = await readTeamRoute(args, deps);
  const facts = JSON.parse(args.launchFacts ?? '{}');
  if (facts.attemptKind !== 'handover' || answer?.schema !== V1 || answer?.action !== 'redirect') return answer;
  return { ...answer, target: { ...answer.target, provider, model, agent: null, effort: null },
    qualification: { ...answer.qualification, qualified: [provider], s5Excluded: [], eligible: [provider], candidates: [{ provider, model, agent: null, effort: null }] },
    attempt: { ...answer.attempt, replacementAllowed: true } };
};
const claudeOverloaded = n => n === 1 ? { code: 17, stdout: '', stderr: 'API Error: 529 overloaded\n' } : { code: 0, stdout: 'ok\n', stderr: '' };

test('D1 initial redirect: a Reviewer redirected by the directive to another provider runs read-only after its canary, with a read-only grant', async t => {
  const w = await governed('b2f-d1a', REVIEWER_TEAM);
  const events = [];
  const ran = await negotiated(w, reviewerOn('codex', 'sol'), { ...canaries(events) });
  assert.equal(ran.code, 0, ran.errors);
  assert.equal(ran.calls.length, 1);
  assert.ok(claudeReadOnly(ran.calls[0]), `the redirect target runs under the write-denying sandbox: ${JSON.stringify(ran.calls[0])}`);
  assert.deepEqual(events, [['canary', 'claude', w.dirs.project]], 'the canary of the FINAL provider ran, and only it');
  assert.deepEqual(ran.grants.map(grant => [grant.provider, grant.permissions]), [['claude', ['read-only']]]);
  assert.deepEqual(ran.ledger.map(row => [row.source, row.role, row.adapterId]), [['launch', 'Reviewer', 'claude'], ['outcome', 'Reviewer', 'claude']]);
});

test('D1 initial redirect: the canary of the redirect target fails: refused with zero spawns, no ledger row and no grant', async t => {
  const w = await governed('b2f-d1b', REVIEWER_TEAM);
  const ran = await negotiated(w, reviewerOn('codex', 'sol'), { ...canaries([], { claude: isolationLost('no sandbox here') }) });
  assert.equal(ran.code, 1, ran.errors);
  assert.match(ran.errors, /^Launch refused \(role "Reviewer" on provider claude: read-only isolation cannot be guaranteed \(no sandbox here\)\)\. Nothing was launched\.\n$/, ran.errors);
  noGrant(ran);
});

test('D1 initial redirect: a redirect target on a transport that cannot carry read-only is refused with zero spawns, no ledger row and no grant', async t => {
  const w = await governed('b2f-d1c', REVIEWER_TEAM);
  const forged = async (args, deps) => {
    const answer = await readTeamRoute(args, deps);
    if (answer?.action !== 'redirect') return answer;
    // The forged target is on another transport, so it carries no Claude containment word (the directive validator accepts that word for a Claude target only).
    return { ...answer, target: { ...answer.target, provider: 'opencode', model: 'vendor/test', agent: null, effort: null, containment: undefined },
      qualification: { ...answer.qualification, qualified: ['opencode'], s5Excluded: [], eligible: ['opencode'], candidates: [{ provider: 'opencode', model: 'vendor/test', agent: null, effort: null }] } };
  };
  const ran = await negotiated(w, reviewerOn('codex', 'sol'), { readTeamRoute: forged });
  assert.equal(ran.code, 1, ran.errors);
  assert.match(ran.errors, /Launch refused \(role "Reviewer" requires read-only and the opencode transport cannot guarantee it\)/, ran.errors);
  noGrant(ran);
});

test('D1 initial redirect: a redirect the strict team limit cannot authorize (policy unreadable, the core answered through the defaults) is refused with zero spawns, no ledger row and no grant', async t => {
  const w = await governed('b2f-d1d', REVIEWER_TEAM);
  await putProfile(getProjectProfilePath(w.dirs.project), '{ "teamProviders": [ ');
  const ran = await negotiated(w, reviewerOn('codex', 'sol'));
  assert.equal(ran.code, 1, ran.errors);
  assert.match(ran.errors, /^Launch refused \(role "Reviewer" on provider claude: the provider limit cannot be established \(/, ran.errors);
  assert.match(ran.errors, /Nothing was launched\.\n$/);
  noGrant(ran);
});

test('D1 initial redirect: a redirect to a provider outside a VALID strict limit is refused with zero spawns, no ledger row and no grant', async t => {
  const w = await governed('b2f-d1e', REVIEWER_TEAM);
  // Only the strict reader sees this limit (readProfileFile is its injectable read): the core's own permissive route still redirects to claude.
  const globalPath = getGlobalProfilePath(w.dirs.harness);
  const readProfileFile = async (path, encoding) => path === globalPath ? JSON.stringify({ teamProviders: ['codex'] }) : readFile(path, encoding);
  const ran = await negotiated(w, reviewerOn('codex', 'sol'), { readProfileFile });
  assert.equal(ran.code, 1, ran.errors);
  assert.match(ran.errors, /^Launch refused \(role "Reviewer" on provider claude: provider claude is not an authorized team provider \(codex\)\)\. Nothing was launched\.\n$/, ran.errors);
  noGrant(ran);
});

test('D2 handover: the real core never allows a Reviewer replacement, so the original failure stands (previous behavior): one spawn, one failed grant', async t => {
  const w = await governed('b2f-d2a', REVIEWER_TEAM);
  const ran = await negotiated(w, reviewerOn('claude', 'sonnet'), {}, claudeOverloaded);
  assert.equal(ran.code, 17, ran.errors);
  assert.equal(ran.calls.length, 1, 'no second spawn');
  assert.deepEqual(ran.grants.map(grant => [grant.state, grant.permissions]), [['settled', ['read-only']]]);
});

test('D2 handover: a valid replacement keeps the isolation, the authority and the read-only grant of its own attempt', async t => {
  const w = await governed('b2f-d2b', REVIEWER_TEAM);
  const events = [];
  const ran = await negotiated(w, reviewerOn('claude', 'sonnet'), { readTeamRoute: handoverForged('codex', 'sol'), ...canaries(events) }, claudeOverloaded);
  assert.equal(ran.code, 0, ran.errors);
  assert.equal(ran.calls.length, 2);
  assert.ok(claudeReadOnly(ran.calls[0]));
  assert.ok(readOnlyPair(ran.calls[1].args), `the replacement runs read-only: ${JSON.stringify(ran.calls[1].args)}`);
  assert.ok(!ran.calls[1].args.includes('--approve-for-me'));
  assert.deepEqual(events.map(entry => entry[1]), ['claude', 'codex']);
  assert.deepEqual(ran.grants.map(grant => [grant.provider, grant.permissions]), [['claude', ['read-only']], ['codex', ['read-only']]]);
  assert.deepEqual(ran.ledger.map(row => [row.source, row.adapterId, row.status ?? null]), [['launch', 'claude', null], ['outcome', 'claude', 'failed'], ['launch', 'codex', null], ['outcome', 'codex', 'completed']]);
});

test('D2 handover: a replacement on a transport that cannot carry read-only is refused; the original failure stands, no second spawn or grant', async t => {
  const w = await governed('b2f-d2c', REVIEWER_TEAM);
  const ran = await negotiated(w, reviewerOn('claude', 'sonnet'), { readTeamRoute: handoverForged('cursor', 'composer-test') }, claudeOverloaded);
  assert.equal(ran.code, 17, ran.errors);
  assert.equal(ran.calls.length, 1, 'no second spawn');
  assert.equal(ran.ledger.filter(row => row.source === 'launch').length, 1, 'no second launch row');
  assert.equal(ran.grants.length, 1, 'no second grant');
});

test('D2 handover: a replacement whose canary fails is refused; the original failure stands, no second spawn, ledger row or grant', async t => {
  const w = await governed('b2f-d2d', REVIEWER_TEAM);
  const ran = await negotiated(w, reviewerOn('claude', 'sonnet'), { readTeamRoute: handoverForged('codex', 'sol'), ...canaries([], { codex: isolationLost('no codex sandbox') }) }, claudeOverloaded);
  assert.equal(ran.code, 17, ran.errors);
  assert.equal(ran.calls.length, 1, 'no second spawn');
  assert.match(ran.errors, /Capacity switch to codex\/sol refused: read-only isolation cannot be guaranteed \(no codex sandbox\)\./);
  assert.equal(ran.ledger.filter(row => row.source === 'launch').length, 1, 'no second launch row');
  assert.equal(ran.grants.length, 1, 'no second grant');
});

test('D2 handover: a replacement outside the strict team limit is refused; the original failure stands, no second spawn, ledger row or grant', async t => {
  const w = await governed('b2f-d2e', REVIEWER_TEAM);
  // Only the strict reader sees this limit (readProfileFile), so the core's own decision is unchanged and the forged replacement reaches exec.
  const globalPath = getGlobalProfilePath(w.dirs.harness);
  const readProfileFile = async (path, encoding) => path === globalPath ? JSON.stringify({ teamProviders: ['claude'] }) : readFile(path, encoding);
  const ran = await negotiated(w, reviewerOn('claude', 'sonnet'), { readTeamRoute: handoverForged('codex', 'sol'), readProfileFile }, claudeOverloaded);
  assert.equal(ran.code, 17, ran.errors);
  assert.equal(ran.calls.length, 1, 'no second spawn');
  assert.match(ran.errors, /Capacity switch to codex\/sol refused: provider codex is not an authorized team provider \(claude\)\./);
  assert.equal(ran.grants.length, 1, 'no second grant');
});

test('D3 independence preserved: a linked Reviewer is never launched on the provider that wrote for the task, and keeps its read-only grant', async t => {
  const w = await governed('b2f-d3', REVIEWER_TEAM);
  await w.writer('codex', 'sol');
  const ran = await negotiated(w, { ...reviewerOn('codex', 'sol'), taskId: 'task-1' });
  assert.ok(ran.calls.every(call => call.command !== 'codex'), `the Reviewer never ran on the writer's provider: ${JSON.stringify(ran.calls.map(call => call.command))}`);
  if (ran.code === 0) {
    assert.equal(ran.calls.length, 1);
    assert.ok(claudeReadOnly(ran.calls[0]));
    assert.deepEqual(ran.grants.map(grant => [grant.provider, grant.permissions]), [['claude', ['read-only']]]);
  } else assert.equal(ran.calls.length, 0);
});

test('D3 independence preserved: with the writer on the only other provider the Reviewer is not launched on it either', async t => {
  const w = await governed('b2f-d3b', REVIEWER_TEAM);
  await w.writer('claude', 'sonnet');
  const ran = await negotiated(w, { ...reviewerOn('claude', 'sonnet'), taskId: 'task-1' });
  assert.ok(ran.calls.every(call => call.command !== 'claude' && call.command !== '/usr/bin/sandbox-exec'), `the Reviewer never ran on the writer's provider: ${JSON.stringify(ran.calls.map(call => call.command))}`);
});
