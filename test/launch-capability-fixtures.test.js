// Launch capability: a `kairo-*` agent launches only when a native agent is registered for it through the host's own discovery
// (`readUserAgentNames`: <home>/.claude/agents and <project>/.claude/agents). The fixtures register the agents a scenario launches in the
// scratch world; a world without them keeps the denial. Everything here goes through the real hook runner (drive) and the real
// `kairo team check-agent` / `kairo team guard` CLIs, in scratch worlds outside the worktree. No model and no provider CLI runs.
//
// Not covered here: the router table state called "unlaunchable" lives in integrations/claude-code/kairo-router/hooks/register.ts and can only be
// run by the real plugin runner (test/routing-trace.test.js), which this file does not run. What is asserted instead is the
// two inputs that state is built from: the check-agent verdict and the hook's own denial at launch.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { matrixWorld as baseMatrixWorld, registerAgents, runCore, V1, KAIRO_BIN, coreEnv, scratch } from './core-hook/helpers.js';
import { guardActiveCheckouts } from './core-hook-t0/guard.js';
import { drive, agentEvent, reviewPrompt, directivesOf, assertLaunchedUnchanged, assertDenied, assertNoAccounting } from './core-hook/live/support.js';
import { DEFAULT_PARENT_MODEL } from './core-hook/live/drive.js';
import { assistantMessage, writeTranscript } from './helpers/claude-transcript.js';

// Billing (L8, L11): check-agent resolves the model a native agent runs; a model-less agent runs the inherited parent model, read from
// the exact parent message of the Agent call in the session transcript. drive() writes that transcript with an included parent model
// (DEFAULT_PARENT_MODEL), so these launches keep their prior verdicts.
const matrixWorld = baseMatrixWorld;

guardActiveCheckouts();

const ENABLED = { schema: 'kairo.admission-contract/v1', contract: 1, enabled: true, activatedAt: '2026-11-06T00:00:00.000Z', coreCommit: 'fixture', pluginVersion: 'fixture' };
/** A world whose contract was enabled and then made effective by the core's own coordinated gate (as in t4-e2e). */
async function effective(label, options) {
  const w = await matrixWorld(label, options);
  await w.setContract(ENABLED);
  const r = runCore(w.dirs, ['team', 'admission', 'activate', '--cwd', w.dirs.project, '--json', '--hook-protocol', V1]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.json.effective, true);
  return w;
}
/** The real `kairo team check-agent` CLI under the world's scratch HOME. */
const checkAgent = (w, agent) => {
  // A model-less launch inherits the parent model: the call names its session, transcript and tool_use id, as the hook passes them.
  const sessionId = '0c0c0c0c-0000-4000-8000-0000000000c4', toolUseId = `toolu_check_${agent}`;
  const transcriptPath = writeTranscript(w.dirs.home, sessionId, [assistantMessage({ sessionId, model: DEFAULT_PARENT_MODEL, toolUseIds: [toolUseId] })], { project: '-check-agent' });
  const r = runCore(w.dirs, ['team', 'check-agent', '--agent', agent, '--cwd', w.dirs.project, '--session-id', sessionId, '--transcript-path', transcriptPath, '--tool-use-id', toolUseId, '--json']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
  return r.json;
};
const denialOf = (out, index = 0) => out.outcomes.filter(o => !o.op)[index].denied ?? '';

test('registered agent: the world file is discovered, check-agent allows it and the launch reaches the host unchanged', async () => {
  const w = await matrixWorld('lc-registered');
  assert.deepEqual(await readdir(join(w.dirs.home, '.claude', 'agents')).catch(() => []), [], 'a world registers no agent by default');
  await w.registerAgents('kairo-builder');
  assert.ok((await readdir(join(w.dirs.home, '.claude', 'agents'))).includes('kairo-builder.md'), 'the agent file lives in the scratch HOME');
  assert.deepEqual(checkAgent(w, 'kairo-builder'), { allowed: true });
  const event = agentEvent('kairo-builder');
  const out = drive(w, { events: [event] });
  assert.equal(directivesOf(out)[0].row, 'P15');
  assertLaunchedUnchanged(out, 0, event);
  assert.equal(out.outcomes.filter(o => !o.op)[0].launchedOnHost, 1);
});

test('registered agent: a file whose frontmatter name matches registers it, and only that name', async () => {
  const w = await matrixWorld('lc-frontmatter');
  await registerAgents(w.dirs, ['kairo-reviewer']);
  assert.deepEqual(checkAgent(w, 'kairo-reviewer'), { allowed: true });
  const other = checkAgent(w, 'kairo-quality-lead');
  assert.equal(other.allowed, false, 'registering one agent never registers another kairo-* name');
});

test('nonexistent agent name: the launch is rejected with the denial reason and nothing reaches the host', async () => {
  const w = await matrixWorld('lc-nonexistent');
  const verdict = checkAgent(w, 'no-such-agent');
  assert.equal(verdict.allowed, false);
  assert.equal(typeof verdict.reason, 'string');
  assert.ok(verdict.reason.includes('no-such-agent'), verdict.reason);
  const out = drive(w, { events: [agentEvent('no-such-agent')] });
  const outcome = out.outcomes.filter(o => !o.op)[0];
  assert.equal(outcome.launchedOnHost, 0, 'nothing reached the host launch');
  assert.ok(outcome.denied, 'a denial text reached the orchestrator');
  assert.ok(outcome.denied.includes(verdict.reason), `the denial carries the check-agent reason: ${outcome.denied}`);
  assert.equal(out.launches.length, 0);
});

for (const [agent, role] of [['kairo-builder', 'Builder'], ['kairo-quality-lead', 'Quality Lead'], ['kairo-reviewer', 'Reviewer']]) {
  test(`role recommended without a registered agent (${agent}): check-agent names the role and the hook does not launch it`, async () => {
    const w = await matrixWorld(`lc-unregistered-${agent}`);
    const verdict = checkAgent(w, agent);
    assert.equal(verdict.allowed, false);
    assert.ok(verdict.reason.startsWith(`${role}: no native agent is registered for '${agent}'`), verdict.reason);
    assert.match(verdict.reason, /kairo team roles sync/, 'the reason names the resolving command');
    const out = drive(w, { events: [agentEvent(agent)] });
    const outcome = out.outcomes.filter(o => !o.op)[0];
    assert.equal(outcome.launchedOnHost, 0, 'the hook does not launch it');
    assert.ok(denialOf(out).includes(verdict.reason), `the denial names the role: ${denialOf(out)}`);
    assert.equal(out.launches.length, 0);
    // Registering exactly this agent through the discovery mechanism is what makes it launchable.
    await w.registerAgents(agent);
    assert.deepEqual(checkAgent(w, agent), { allowed: true });
  });
}

test('operational authorization is unchanged: a registered agent still cannot launch when the routing denies it (S5 conflict, P10)', async () => {
  const w = await effective('lc-p10');
  await w.registerAgents('kairo-reviewer');
  assert.deepEqual(checkAgent(w, 'kairo-reviewer'), { allowed: true }, 'the agent file exists and is discovered');
  await w.writer('codex', 'sol'); await w.writer('claude', 'sonnet');
  const out = drive(w, { events: [agentEvent('kairo-reviewer', { prompt: reviewPrompt() })] });
  assertDenied(out, 0, 'WAIT_FOR_INDEPENDENT_REVIEW', 'P10');
  assert.equal(out.launches.length, 0, 'zero launches reached the host');
});

test('operational authorization is unchanged: a registered agent with no authorized route for a linked task is still denied (P17)', async () => {
  const w = await matrixWorld('lc-p17');
  await w.registerAgents('kairo-builder');
  assert.deepEqual(checkAgent(w, 'kairo-builder'), { allowed: true });
  const out = drive(w, { events: [agentEvent('kairo-builder', { prompt: 'Build it.\nKairo-Task-Id: task-1\n' })] });
  assert.equal(directivesOf(out)[0].row, 'P17');
  assertDenied(out, 0, 'NO_AUTHORIZED_ROUTE', 'P17');
  assert.equal(out.launches.length, 0);
  assertNoAccounting(out);
});

// L7: the containment guard only converts what would have been a keep. An unlaunchable (unregistered) native agent keeps its specific name-enforcement denial, and a REGISTERED
// contained role with no authorized route is now denied with the P17 text instead of being launched unsandboxed.
test('L7: a contained role with no route in the approved team: unregistered keeps the name-enforcement denial; registered is denied by P17 and never launched', async () => {
  const w = await matrixWorld('lc-l7-contained');
  const unregistered = drive(w, { events: [agentEvent('kairo-quality-lead')] });
  assert.equal(unregistered.launches.length, 0);
  assert.match(denialOf(unregistered), /Quality Lead: no native agent is registered for 'kairo-quality-lead'/, 'the specific name-enforcement text is kept');
  assert.doesNotMatch(denialOf(unregistered), /P17/);
  await w.registerAgents('kairo-quality-lead');
  const registered = drive(w, { events: [agentEvent('kairo-quality-lead')] });
  assertDenied(registered, 0, 'NO_AUTHORIZED_ROUTE', 'P17');
  assert.equal(registered.launches.length, 0, 'nothing is launched unsandboxed');
  assertNoAccounting(registered);
});

// ---- Delivery permissions are untouched by agent registration -------------------------------------------------------------------------
/** The real `kairo team guard --json` with a JSON tool call on stdin, under the given scratch HOME. */
function guard(dirs, call) {
  const ran = spawnSync(process.execPath, [KAIRO_BIN, 'team', 'guard', '--json'], { cwd: dirs.project, env: coreEnv(dirs), input: JSON.stringify(call), encoding: 'utf8', timeout: 60000 });
  return { status: ran.status, stdout: ran.stdout, stderr: ran.stderr, decision: JSON.parse(ran.stdout) };
}

for (const command of ['git push', 'git push origin main', 'gh pr create --fill', 'gh release create v1']) {
  test(`delivery permissions unchanged: "${command}" by Builder is denied identically with and without a registered agent`, async () => {
    const bare = await matrixWorld('lc-guard-bare');
    const registered = await matrixWorld('lc-guard-registered');
    await registered.registerAgents(['kairo-builder', 'team-builder']);
    const call = { host: 'claude', role: 'Builder', tool: 'Bash', command };
    const before = guard(bare.dirs, call);
    const after = guard(registered.dirs, call);
    assert.equal(before.decision.allow, false);
    assert.equal(before.decision.reason, 'Delivery requires authorized-delivery permission');
    assert.equal(before.status, 1);
    assert.equal(before.stderr, '');
    assert.deepEqual({ status: after.status, stdout: after.stdout, stderr: after.stderr }, { status: before.status, stdout: before.stdout, stderr: before.stderr },
      'status, stdout and stderr are identical with a registered agent');
    // The role that holds the permission still passes the permission step; since L2 U5 (MA55) it is allowed only under a delivery authorization
    // record, which these projects do not have, so it stops at the record and not at the permission. The orchestrator is still denied.
    for (const dirs of [bare.dirs, registered.dirs]) {
      const deliverer = guard(dirs, { ...call, role: 'Deliverer' }).decision;
      assert.equal(deliverer.allow, false, 'Deliverer delivers only under an authorization record');
      assert.match(deliverer.reason, /Delivery is not authorized: no authorization exists for this project/, 'Deliverer keeps authorized-delivery and stops at the record');
      assert.equal(guard(dirs, { ...call, role: 'Master Orchestrator' }).decision.allow, false, 'the orchestrator never delivers');
    }
  });
}

test('delivery permissions unchanged: registering agents for every kairo role grants none of them a delivery command', async () => {
  const w = await matrixWorld('lc-guard-all');
  const names = ['kairo-builder', 'kairo-reviewer', 'kairo-quality-lead', 'kairo-technical-lead', 'kairo-explorer', 'kairo-documenter'];
  await w.registerAgents(names);
  for (const role of ['Builder', 'Reviewer', 'Quality Lead', 'Technical Lead', 'Explorer', 'Documenter']) {
    const decision = guard(w.dirs, { host: 'claude', role, tool: 'Bash', command: 'git push' }).decision;
    assert.equal(decision.allow, false, role);
    assert.equal(decision.reason, 'Delivery requires authorized-delivery permission', role);
  }
});

test('the scratch worlds of this file never write a real agents directory', async () => {
  const dirs = await scratch('lc-scratch');
  await mkdir(dirs.project, { recursive: true });
  const agents = await registerAgents(dirs, 'kairo-builder');
  assert.ok(agents.startsWith(dirs.root), `registered under the scratch root: ${agents}`);
});
