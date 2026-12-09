// MA1 (identity and reuse, F1 F2 F3 F4 F8): a reused launch directive is bound to the full effective decision (role, original provider and
// model, plus the task, project and attempt of S123); the directive is revalidated and carried to the spawn, so an expired or inconsistent
// one launches nothing. Everything goes through the real startRun / supervisePreparedRun gate with a stub spawn and real core directives.
// PATH is reduced to stub CLIs and git, so no model runs. Scratch only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, symlinkSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { matrixWorld, V1, WORKTREE, runCore, SOL, SONNET } from './helpers.js';
import { guardActiveCheckouts } from '../core-hook-t0/guard.js';

guardActiveCheckouts();

const { startRun } = await import(new URL('../../src/global/runtime/run-manager.js', import.meta.url).href);
const { supervisePreparedRun } = await import(new URL('../../src/global/runtime/run-supervisor.js', import.meta.url).href);
const { resolveExecutionAdapter } = await import(new URL('../../src/global/runtime/execution-adapters/index.js', import.meta.url).href);
const { readTeamRoute } = await import(new URL('../../src/global/team/routing-input-cache.js', import.meta.url).href);
const core = await import(new URL('../../src/global/team/launch-decision.js', import.meta.url).href);
const hook = await import(pathToFileURL(join(WORKTREE, 'integrations', 'claude-code', 'kairo-router', 'hooks', 'launch-protocol.ts')).href);

const ENABLED = { schema: 'kairo.admission-contract/v1', contract: 1, enabled: true, activatedAt: '2026-11-06T00:00:00.000Z', coreCommit: 'fixture', pluginVersion: 'fixture' };
async function effective(label, options) {
  const w = await matrixWorld(label, options);
  await w.setContract(ENABLED);
  const r = runCore(w.dirs, ['team', 'admission', 'activate', '--cwd', w.dirs.project, '--json', '--hook-protocol', V1]);
  assert.equal(r.status, 0, r.stderr);
  return w;
}
const GIT_ONLY = mkdtempSync(join(tmpdir(), 'kairo-ma1-path-'));
for (const tool of ['git', 'which']) symlinkSync(execFileSync('which', [tool], { encoding: 'utf8' }).trim(), join(GIT_ONLY, tool));
process.on('exit', () => rmSync(GIT_ONLY, { recursive: true, force: true }));
const STUBS = mkdtempSync(join(tmpdir(), 'kairo-ma1-stubs-'));
for (const name of ['claude', 'codex']) { writeFileSync(join(STUBS, name), '#!/bin/sh\nexit 0\n'); chmodSync(join(STUBS, name), 0o755); }
process.on('exit', () => rmSync(STUBS, { recursive: true, force: true }));
const NO_CLI = async fn => { const saved = process.env.PATH; process.env.PATH = `${STUBS}:${GIT_ONLY}`; try { return await fn(); } finally { process.env.PATH = saved; } };
const sleep = ms => new Promise(done => setTimeout(done, ms));
const runsDir = w => join(w.dirs.harness, '.harness', 'runs');
const runsOn = async w => (await readdir(runsDir(w)).catch(() => [])).filter(name => !name.startsWith('.'));
const runState = async (w, id) => JSON.parse(await readFile(join(runsDir(w), id, 'state.json'), 'utf8'));
const ledgerText = async w => readFile(w.ledgerPath, 'utf8').catch(() => '');
const adapterWith = (delayMs = 0) => id => ({ ...resolveExecutionAdapter(id), preflight: async () => { if (delayMs) await sleep(delayMs); return { ok: true }; } });
function stub() {
  const spawns = [];
  return { spawns, spawnImpl: (command, args) => { spawns.push({ command, args }); const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.stdin = { end() {}, write() {} };
    setImmediate(() => child.emit('close', 0)); return child; } };
}
/** A route reader that counts the questions put to the core and delegates to the real one. */
function countingRoute() { const calls = []; return { calls, readTeamRoute: async (input, deps) => { calls.push(input); return readTeamRoute(input, deps); } }; }
const REVIEW_TASK = 'Review it.\nKairo-Task-Id: task-1\n';
/** Real startRun; reports the admission error, the completion error, the spawns and the run ids. */
async function launch(w, extra = {}) {
  const s = stub();
  const out = await NO_CLI(async () => {
    try {
      const r = await startRun({ homeDir: w.dirs.harness, agentId: 'claude', model: 'sonnet', cwd: w.dirs.project, task: REVIEW_TASK, role: 'Reviewer', wait: true,
        resolveAdapterImpl: adapterWith(), spawnImpl: s.spawnImpl, ...extra });
      try { await r.completion; return { ok: true, runId: r.runId }; } catch (error) { return { ok: false, phase: 'spawn', runId: r.runId, error }; }
    } catch (error) { return { ok: false, phase: 'admission', error }; }
  });
  return { ...out, spawns: s.spawns };
}
const realDirective = (w, attemptId, facts = {}) => runCore(w.dirs, ['team', 'route', '--role', 'Reviewer', '--cwd', w.dirs.project, '--json', '--host', 'claude-code', '--launch-protocol', V1,
  '--launch-facts', JSON.stringify({ role: 'Reviewer', originalProvider: 'claude', model: 'sonnet', task: { id: 'task-1' }, attemptId, ...facts })]).json;
const reviewerWorld = async (label, options) => { const w = await effective(label, options); await w.writer('codex', 'sol'); return w; };
/** After the directive is issued the world changes: a fresh core decision for the claude reviewer is now P10. */
const conflict = w => w.writer('claude', 'sonnet');

test('1. F1: a reused directive issued for another role or another original provider/model is rejected and the fresh core decision is used', async () => {
  const cases = {
    // Builder has an authorized route in this team (a role with no seat would now be denied P17, see the test after this one).
    'another role': { directive: { role: 'Builder' }, launch: {}, world: { team: [['Reviewer', SONNET], ['Builder', SOL]] } },
    'another original model': { directive: { model: null }, launch: {} },
    'another original provider': { directive: { originalProvider: 'codex', model: 'sol' }, launch: {} },
  };
  for (const [name, c] of Object.entries(cases)) {
    const w = await reviewerWorld(`ma1-1-${name.replace(/\W/g, '')}`, c.world);
    const directive = realDirective(w, 'att-1', c.directive);
    assert.notEqual(directive.action, 'deny', `${name}: ${directive.row}`);
    await conflict(w);
    const ledgerBefore = await ledgerText(w);
    const route = countingRoute();
    const result = await launch(w, { launchDirective: directive, attemptId: 'att-1', admissionDeps: { readTeamRoute: route.readTeamRoute }, ...c.launch });
    assert.equal(result.spawns.length, 0, `${name}: zero launches`);
    assert.equal(result.ok, false, name);
    assert.equal(result.error.code, 'LAUNCH_REFUSED', name);
    assert.equal(route.calls.length, 1, `${name}: the directive was discarded and the core asked again`);
    assert.match(result.error.message, /WAIT_FOR_INDEPENDENT_REVIEW, P10/, `${name}: the fresh core decision replaced the reused directive`);
    assert.deepEqual(await runsOn(w), [], `${name}: no run was prepared`);
    assert.equal(await ledgerText(w), ledgerBefore, `${name}: no ledger row was written`);
  }
});

test('1b. F1 with MA31: a role with no authorized route is denied P17 for a linked task, and that deny cannot be replayed for another launch', async () => {
  const w = await reviewerWorld('ma1-1b');
  const directive = realDirective(w, 'att-1', { role: 'Architect' });
  assert.deepEqual({ row: directive.row, action: directive.action, reasonCode: directive.reasonCode }, { row: 'P17', action: 'deny', reasonCode: 'NO_AUTHORIZED_ROUTE' });
  await conflict(w);
  const route = countingRoute();
  const result = await launch(w, { launchDirective: directive, attemptId: 'att-1', admissionDeps: { readTeamRoute: route.readTeamRoute } });
  assert.equal(result.spawns.length, 0);
  assert.equal(route.calls.length, 1, 'the directive for another role was discarded and the core asked again');
  assert.match(result.error.message, /WAIT_FOR_INDEPENDENT_REVIEW, P10/);
});

test('2. F2: a directive that expires between the gate and the spawn launches nothing and the refusal is typed', async () => {
  const w = await reviewerWorld('ma1-2');
  const issued = realDirective(w, 'att-2');
  const soon = Date.now() + 900;
  const directive = { ...issued, stamps: { ...issued.stamps, issuedAt: new Date(soon - 60_000).toISOString(), expiresAt: new Date(soon).toISOString() } };
  await conflict(w);
  const ledgerBefore = await ledgerText(w);
  const route = countingRoute();
  // The directive is valid at the gate (reused, no second negotiation); preparation then takes longer than its remaining window.
  const result = await launch(w, { launchDirective: directive, attemptId: 'att-2', admissionDeps: { readTeamRoute: route.readTeamRoute }, resolveAdapterImpl: adapterWith(1300) });
  assert.equal(route.calls.length, 0, 'admitted at the gate by reuse');
  assert.equal(result.spawns.length, 0, 'zero launches');
  assert.equal(result.ok, false);
  assert.equal(result.phase, 'spawn', 'the gate admitted it; the spawn refused it');
  assert.equal(result.error.code, 'LAUNCH_REFUSED');
  assert.match(result.error.message, /directive expired/);
  const state = await runState(w, result.runId);
  assert.equal(state.state, 'failed');
  assert.match(state.error, /directive expired/);
  assert.equal(await ledgerText(w), ledgerBefore, 'no ledger row was written');
});

test('3. F3: the admitted directive and decision travel to the spawn; a handoff whose pair is not the admitted one launches nothing', async () => {
  const w = await reviewerWorld('ma1-3');
  const directive = realDirective(w, 'att-3');
  const s = stub();
  const started = await NO_CLI(() => startRun({ homeDir: w.dirs.harness, agentId: 'claude', model: 'sonnet', cwd: w.dirs.project, task: REVIEW_TASK, role: 'Reviewer', wait: false,
    launchDirective: directive, attemptId: 'att-3', resolveAdapterImpl: adapterWith(), spawnImpl: s.spawnImpl, forkDetachedSupervisorImpl: () => 4242 }));
  const handoffPath = join(runsDir(w), started.runId, 'handoff.json');
  const handoff = JSON.parse(await readFile(handoffPath, 'utf8'));
  assert.ok(handoff.admission, 'the handoff carries the admission');
  assert.deepEqual(handoff.admission.directive, directive, 'the exact admitted directive');
  assert.equal(handoff.admission.kind, 'proceed');
  assert.equal(handoff.admission.role, 'Reviewer');
  assert.deepEqual([handoff.admission.originalProvider, handoff.admission.originalModel], ['claude', 'sonnet']);
  assert.deepEqual([handoff.agentId, handoff.model], ['claude', 'sonnet']);
  // The spawn side checks that what it is about to run is what was admitted.
  await writeFile(handoffPath, `${JSON.stringify({ ...handoff, model: 'haiku' })}\n`);
  const refused = await NO_CLI(() => supervisePreparedRun({ homeDir: w.dirs.harness, runId: started.runId, spawnImpl: s.spawnImpl, resolveAdapterImpl: adapterWith() }).then(() => null, error => error));
  assert.ok(refused, 'refused');
  assert.equal(refused.code, 'LAUNCH_REFUSED');
  assert.equal(s.spawns.length, 0, 'zero launches');
  assert.equal((await runState(w, started.runId)).state, 'failed');
});

test('4. F4: zero tolerance for a directive issued in the future (MA1b): issuedAt = now + 1 ms is rejected in the core and in the hook copy', () => {
  const now = Date.parse('2026-11-09T12:00:00.000Z');
  const stamps = at => ({ projectKey: 'p'.repeat(64), sessionId: 's', attemptId: 'a', issuedAt: new Date(at).toISOString(), expiresAt: new Date(at + 60_000).toISOString() });
  for (const [at, rejected] of [[now, false], [now + 1, true], [now + 60_000, true]]) {
    const coreVerdict = core.stampBindingError(stamps(at), { projectKey: 'p'.repeat(64), sessionId: 's', attemptId: 'a', now });
    const hookVerdict = hook.bindingError({ ...hook.newSessionState('s'), projectKey: 'p'.repeat(64) }, stamps(at), { sessionId: 's', attemptId: 'a', now });
    assert.equal(coreVerdict, hookVerdict);
    assert.equal(Boolean(coreVerdict), rejected, `issued ${at - now} ms ahead`);
  }
});

test('5. previous behavior holds: a valid same-role same-pair reuse is admitted without a second negotiation and spawns the admitted pair', async () => {
  const w = await reviewerWorld('ma1-5');
  const directive = realDirective(w, 'att-5');
  await conflict(w);
  const route = countingRoute();
  const result = await launch(w, { launchDirective: directive, attemptId: 'att-5', admissionDeps: { readTeamRoute: route.readTeamRoute } });
  assert.equal(result.ok, true, result.error?.message);
  assert.equal(route.calls.length, 0, 'reused: the core was not asked again');
  assert.equal(result.spawns.length, 1);
  assert.equal((await runState(w, result.runId)).model, 'sonnet');
});

test('6. previous behavior holds: a launch in a project without an effective activation stays legacy and carries no admission', async () => {
  const w = await matrixWorld('ma1-6');
  await w.setContract({ ...ENABLED, enabled: false });
  const s = stub();
  const started = await NO_CLI(() => startRun({ homeDir: w.dirs.harness, agentId: 'claude', model: 'sonnet', cwd: w.dirs.project, task: REVIEW_TASK, role: 'Reviewer', wait: false,
    attemptId: 'att-6', resolveAdapterImpl: adapterWith(), spawnImpl: s.spawnImpl, forkDetachedSupervisorImpl: () => 4242 }));
  const handoff = JSON.parse(await readFile(join(runsDir(w), started.runId, 'handoff.json'), 'utf8'));
  assert.equal(handoff.admission, undefined, 'no directive, no admission: the legacy handoff is unchanged');
  await NO_CLI(() => supervisePreparedRun({ homeDir: w.dirs.harness, runId: started.runId, spawnImpl: s.spawnImpl, resolveAdapterImpl: adapterWith() }));
  assert.equal(s.spawns.length, 1, 'the legacy launch ran');
});
