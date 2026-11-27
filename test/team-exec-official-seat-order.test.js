// Governed first run, step 2 (L15): the deferred official-seat executability check of team exec. A role launch with the official team
// selected and no routing-cache evidence waits for its task identity before the "not executable" refusal; these tests pin what may and may
// not reach that deferral, and the refusal order it keeps. Scratch HOME and project only; the route, the stdin and the spawn are injected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { writeTeamSelection } from '../src/global/team/team-selection.js';
import { launchLedgerPath } from '../src/global/team/launch-ledger.js';
import { routingTracePath } from '../src/global/team/routing-trace.js';
import { launchBillingGate } from '../src/global/intelligence/billing-policy.js';
import { runTeamExecCli } from '../src/global/team/team-exec.js';

const SEAT = { provider: 'claude', modelId: 'claude-opus-5-5' };
const NOT_EXECUTABLE = model => new RegExp(`^Model "${model}" is not executable for claude; refresh with kairo team route --refresh\\.`);
const rows = async path => (await readFile(path, 'utf8').catch(error => { if (error.code === 'ENOENT') return ''; throw error; }))
  .split('\n').filter(Boolean);

async function world(t) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'kairo-official-seat-order-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const home = join(base, 'home'), root = join(base, 'project');
  await mkdir(home); await mkdir(root);
  execFileSync('git', ['init', '-q', root], { env: { HOME: home, PATH: '/usr/bin:/bin' } });
  const taskDir = join(root, '.ai', 'tasks', 'task-1');
  await mkdir(taskDir, { recursive: true });
  await writeFile(join(taskDir, 'task.md'), '# Task\n\nImplement the fixture.\n');
  await writeFile(join(taskDir, 'status.json'), JSON.stringify({ schema: 'kairo.architect-task/v1', taskId: 'task-1', projectRoot: root,
    baseHead: 'a'.repeat(40), state: 'draft', createdAt: new Date().toISOString(),
    artifacts: { task: '.ai/tasks/task-1/task.md', plan: '.ai/tasks/task-1/plan.md' } }));
  await writeTeamSelection({ homeDir: home, projectRoot: root, scope: 'project', team: 'default' });
  return { home, root };
}

/** A stdin that never ends: a read waits forever, so a refusal deferred past the read shows up as a hang. */
function endlessStdin(probe) {
  return { [Symbol.asyncIterator]() { return { next() { probe.reads++; return new Promise(() => {}); } }; } };
}

/** The official seat route the deferred check reads (decision ROUTED from the selected official team, execution authorized). */
const officialRoute = () => ({ decision: 'ROUTED', provider: SEAT.provider, model: { adapterId: SEAT.provider, modelId: SEAT.modelId },
  teamSelection: { team: 'default' }, officialTeam: { execution: { authorized: true }, seat: { available: true, tier: 'provisional', ...SEAT } } });

async function exec(w, options, { stdin, env = {}, route = officialRoute, timeoutMs = 10000 } = {}) {
  const probe = { reads: 0, routes: 0, spawns: 0 }, errors = [], previous = process.exitCode;
  const run = runTeamExecCli({ provider: 'claude', role: 'Builder', cwd: w.root, ...options }, {
    homeDir: w.home, env: { HOME: w.home, PATH: '/usr/bin:/bin', ...env }, resolveRoot: async () => w.root,
    stdin: stdin === 'endless' ? endlessStdin(probe) : Readable.from([stdin ?? 'Implement the fixture.\n']),
    stdout: { write() {} }, stderr: { write: text => errors.push(String(text)) },
    isModelExecutable: async () => false, isCatalogModelExecutable: async () => false, requireSubscriptionSession: false,
    readTeamRoute: async () => { probe.routes++; return route(); },
    spawn: () => { probe.spawns++; throw new Error('no spawn expected'); }
  });
  let timer;
  try {
    const code = await Promise.race([run, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`team exec did not refuse within ${timeoutMs} ms (stdin reads: ${probe.reads}, route reads: ${probe.routes})`)), timeoutMs); })]);
    return { code, errors: errors.join(''), ...probe, ledger: await rows(launchLedgerPath(w.home, w.root)), trace: await rows(routingTracePath(w.home, w.root)) };
  } finally { clearTimeout(timer); process.exitCode = previous; }
}

function assertRefused(ran, refusal, label) {
  assert.equal(ran.code, 1, `${label}: ${ran.errors}`);
  assert.match(ran.errors, refusal, label);
  assert.deepEqual([ran.spawns, ran.ledger, ran.trace], [0, [], []], label);
}

// Blocker (owner rule g): a model billing does not admit is refused exactly as before the deferral, before any stdin read and before any
// route read (the route read is the only input of officialSeatExecutable), with a stdin that never ends.
for (const [label, model] of [['a billing-blocked model', 'claude-fable-5-1'], ['an unknown Claude id', 'claude-unknown-9-9']]) {
  test(`deferred official seat: ${label} is refused as not executable before any stdin read or route read`, async t => {
    assert.ok(launchBillingGate({ provider: 'claude', model }), `${model} must be billing-blocked for this test to mean anything`);
    const w = await world(t);
    for (const taskId of ['task-1', undefined]) {
      const ran = await exec(w, { model, ...(taskId ? { taskId } : {}) }, { stdin: 'endless', timeoutMs: 5000 });
      assertRefused(ran, NOT_EXECUTABLE(model), `${label}, task ${taskId}`);
      assert.deepEqual([ran.reads, ran.routes], [0, 0], `${label}, task ${taskId}`);
    }
  });
}

// Refusal order (advisory): for a deferred launch, "not executable" keeps precedence over an invalid timeout and over a conflicting
// kairo-role, exactly as for a launch refused before the deferral.
test('deferred official seat: with --task-id, "not executable" comes before an invalid timeout and a conflicting kairo-role, with no stdin read', async t => {
  const w = await world(t);
  const offSeat = 'claude-sonnet-5-5';
  const invalidTimeout = await exec(w, { model: offSeat, taskId: 'task-1' }, { stdin: 'endless', env: { KAIRO_EXEC_TIMEOUT_MS: 'not-a-number' } });
  assertRefused(invalidTimeout, NOT_EXECUTABLE(offSeat), 'invalid timeout');
  assert.deepEqual([invalidTimeout.reads, invalidTimeout.routes], [0, 1]);
  const conflicting = await exec(w, { model: offSeat, taskId: 'task-1' }, { stdin: 'kairo-role: Reviewer\nkairo-role: Builder\nDo it.\n' });
  assertRefused(conflicting, NOT_EXECUTABLE(offSeat), 'conflicting kairo-role');
  const mismatch = await exec(w, { model: offSeat, taskId: 'task-1' }, { stdin: 'kairo-role: Reviewer\nDo it.\n' });
  assertRefused(mismatch, NOT_EXECUTABLE(offSeat), 'kairo-role other than --role');
});

test('deferred official seat: with the task marker only, "not executable" comes before an invalid timeout and a conflicting kairo-role', async t => {
  const w = await world(t);
  const offSeat = 'claude-sonnet-5-5';
  const marked = text => `Kairo-Task-Id: task-1\n${text}`;
  assertRefused(await exec(w, { model: offSeat }, { stdin: marked('Do it.\n'), env: { KAIRO_EXEC_TIMEOUT_MS: 'not-a-number' } }), NOT_EXECUTABLE(offSeat), 'invalid timeout');
  assertRefused(await exec(w, { model: offSeat }, { stdin: marked('kairo-role: Reviewer\nkairo-role: Builder\n') }), NOT_EXECUTABLE(offSeat), 'conflicting kairo-role');
});

test('deferred official seat: the seat itself passes the deferral, then an invalid timeout and a conflicting kairo-role refuse with their own reasons', async t => {
  const w = await world(t);
  assertRefused(await exec(w, { model: SEAT.modelId, taskId: 'task-1' }, { env: { KAIRO_EXEC_TIMEOUT_MS: 'not-a-number' } }), /KAIRO_EXEC_TIMEOUT_MS/, 'invalid timeout');
  assertRefused(await exec(w, { model: SEAT.modelId, taskId: 'task-1' }, { stdin: 'kairo-role: Reviewer\nkairo-role: Builder\n' }),
    /conflicting kairo-role lines; nothing was launched/, 'conflicting kairo-role');
});
