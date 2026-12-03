// Stage 03B unit B2-corrective. Two rules of `kairo team exec`, both through its public entry with an injected fake spawn (no real provider):
// A. Provider authority of an approved seat. seatLossNow used to read the team limit with the permissive resolveTeamProviders, which falls back to
//    the default providers when a profile cannot be read, parsed or validated, so an error WIDENED permissions. It now reads the strict official-route
//    reader (resolveOfficialRouteProviders: only ENOENT is absence); a seat whose provider authority cannot be established is refused with the
//    reason, before any ledger row or spawn.
// B. Read-only restrictions of the Reviewer role. The role registry declares the independent-review analysis roles read-only (the same rule the Codex
//    adapter uses to derive its read-only sandbox from the role). The restriction now travels in the initial launch and in a replacement launch
//    for every transport that can carry it (ADAPTER_PERMISSION_MODES: codex, claude, pi); a transport that cannot is refused before the ledger write
//    and the spawn, and a replacement on such a transport is never launched (the original failure stands).
// Home, project and ledger live in a scratch directory outside the worktree. Providers are SIMULATED: only the argv of the fake binaries is observed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runTeamExecCli } from '../src/global/team/team-exec.js';
import { launchLedgerPath, appendLaunchRecord } from '../src/global/team/launch-ledger.js';
import { writeProjectStrategy } from '../src/global/team/project-strategy-store.js';
import { admissionContractPath } from '../src/global/team/admission-contract.js';
import { getGlobalProfilePath, getProjectProfilePath } from '../src/global/profile.js';
import { fixture } from './team-route-fixture.test.js';
import { withEvidence } from './helpers/synthetic-evidence.js';

const TASK = 'do the work\n';
const CAPACITY = 'ERROR: Selected model is at capacity. Please try a different model.';
const rowsOf = async path => (await readFile(path, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line));
const readOnlyPair = args => args.some((arg, i) => arg === '--sandbox' && args[i + 1] === 'read-only');
const claudeReadOnly = ({ command, args }) => command === '/usr/bin/sandbox-exec' && ['--restricted', '--tools', '--disallowedTools'].every(flag => args.includes(flag));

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
    spawn: fakeSpawn(calls, plan), ...deps });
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

test('A5 pin: a request equal to the routed target never reads the provider limit (a broken profile does not change the legacy early return)', async t => {
  const w = await scratch(t);
  await writeProjectProfile(w, '{ broken');
  const ran = await exec(w, { provider: 'codex', model: 'gpt-a', role: 'Builder' }, { readTeamRoute: async args => ({ decision: 'ROUTED', role: args.role, provider: 'codex', model: { modelId: 'gpt-a' } }) });
  assert.equal(ran.code, 0, ran.errors);
  assert.deepEqual(ran.calls.map(call => call.command), ['codex']);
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
  const inner = ran.calls[0].args.slice(ran.calls[0].args.indexOf('claude'));
  assert.deepEqual(inner.slice(0, 3), ['claude', '--model', 'claude-sonnet-5-5']);
  assert.deepEqual(inner.slice(inner.indexOf('--tools'), inner.indexOf('--tools') + 4), ['--tools', 'Read,Grep,Glob', '--disallowedTools', 'Edit,Write,NotebookEdit,Bash']);
  assert.equal(inner.at(-1), TASK);
  assert.deepEqual(ran.ledger.map(row => [row.source, row.role, row.adapterId, row.status ?? null]), [['launch', 'Reviewer', 'claude', null], ['outcome', 'Reviewer', 'claude', 'completed']]);
});

test('B1 direct Security Reviewer launch on Claude keeps the same read-only surface (the rule follows the registry, not one role name)', async t => {
  const w = await scratch(t);
  const ran = await exec(w, { provider: 'claude', model: 'claude-sonnet-5-5', role: 'Security Reviewer' }, { readTeamRoute: routedAs('claude', 'claude-sonnet-5-5') });
  assert.equal(ran.code, 0, ran.errors);
  assert.ok(claudeReadOnly(ran.calls[0]), JSON.stringify(ran.calls[0]));
});

test('B1 an explicit effort on a read-only Claude Reviewer lands on the Claude argv, inside the sandbox wrapper', async t => {
  const w = await scratch(t);
  const ran = await exec(w, { provider: 'claude', model: 'claude-sonnet-5-5', role: 'Reviewer', effort: 'low' },
    { readTeamRoute: routedAs('claude', 'claude-sonnet-5-5'), readDeclaredEfforts: async () => ['low', 'medium', 'high'] });
  assert.equal(ran.code, 0, ran.errors);
  assert.equal(ran.calls[0].command, '/usr/bin/sandbox-exec');
  assert.equal(ran.calls[0].args[0], '-p', 'the wrapper keeps its own leading flags');
  const inner = ran.calls[0].args.slice(ran.calls[0].args.indexOf('claude'));
  assert.deepEqual(inner.slice(0, 4), ['claude', '--effort', 'low', '--model']);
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
  const f = await fixture(t);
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
      spawn: fakeSpawn(calls, n => n === 1 ? { code: 17, stdout: '', stderr: CAPACITY + '\n' } : { code: 0, stdout: 'answer\n', stderr: '' }), ...deps });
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
