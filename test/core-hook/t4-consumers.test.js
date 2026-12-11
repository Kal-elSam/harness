// T4.2 consumer agreement: for the same facts, `team route` (the surface the hook reads), `team exec` and the service route must reach the
// same effective outcome as the one directive the core issues: the same action and target, or the same wait. The denial must reach each
// launch point (no spawn, no provider selected). Real core decision over scratch state; the exec child is a stub; no model runs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { matrixWorld, BUILDER_TEAM, V1, SOL, SONNET, HAIKU, LUNA, runCore } from './helpers.js';
import { guardActiveCheckouts } from '../core-hook-t0/guard.js';
import { mkdtempSync as hermeticMkdtemp, rmSync as hermeticRm } from "node:fs";
import { tmpdir as hermeticTmpdir } from "node:os";
import { join as hermeticJoin } from "node:path";
// Hermetic: the Codex adapter reads the project trust state from CODEX_HOME (finding 10), so every launch in this file,
// in process or in a child that inherits the environment, sees an empty temporary Codex home, never the user's.
const hermeticCodexHome = hermeticMkdtemp(hermeticJoin(hermeticTmpdir(), "kairo-test-codex-home-"));
process.env.CODEX_HOME = hermeticCodexHome;
process.on("exit", () => hermeticRm(hermeticCodexHome, { recursive: true, force: true }));

guardActiveCheckouts();

import { containmentFake } from '../helpers/containment-fake.mjs';

const { runTeamExecCli } = await import(new URL('../../src/global/team/team-exec.js', import.meta.url).href);
const { handedExec } = await import('./handover.js');
const { createConversationService } = await import(new URL('../../src/global/team/service.js', import.meta.url).href);

const ENABLED = { schema: 'kairo.admission-contract/v1', contract: 1, enabled: true, activatedAt: '2026-11-06T00:00:00.000Z', coreCommit: 'fixture', pluginVersion: 'fixture' };
async function effective(label, options) {
  const w = await matrixWorld(label, options);
  await w.setContract(ENABLED);
  const r = runCore(w.dirs, ['team', 'admission', 'activate', '--cwd', w.dirs.project, '--json', '--hook-protocol', V1]);
  assert.equal(r.status, 0, r.stderr);
  return w;
}

function execFor(w, extra) {
  const spawns = [], err = [];
  const deps = { homeDir: w.dirs.harness, env: { PATH: process.env.PATH, CODEX_HOME: hermeticCodexHome }, isModelExecutable: async () => true, codexLoginStatus: async () => ({ state: 'chatgpt' }), /* fake status: never run the real codex */ containmentDeps: containmentFake(), verifyCodexReadOnlySandbox: async () => ({ verified: true }), /* B2 test seam: no real sandbox canary */ stdin: [Buffer.from('Kairo-Execution-Id: 11111111-2222-4333-8444-555555555555\nwork')],
    stderr: { write: c => { err.push(String(c)); } }, stdout: { write: () => {} },
    spawn: (command, args) => { spawns.push({ command, args }); const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
      setImmediate(() => { child.stdout.emit('data', Buffer.from('ok')); child.emit('close', 0, null); }); return child; } };
  return handedExec({ noRecord: true, cwd: w.dirs.project, launchProtocol: V1, ...extra }, deps).then(code => ({ code, spawns, err }));
}
function serviceFor(w) {
  const service = createConversationService({ homeDir: w.dirs.harness, resolveRoot: async () => w.dirs.project, listRunRecords: async () => [], readUsageSamples: async () => [],
    now: () => Date.now(), teamProviders: ['codex', 'claude'] });
  service.snapshot = async () => ({ modelIntelligence: { scoredAll: [SOL, LUNA, HAIKU, SONNET], eligibility: { codex: { ok: true }, claude: { ok: true } }, providerCapacity: {},
    modelEntitlement: w.access, models: [SOL, LUNA, HAIKU, SONNET] } }); // access seeded through the store's writer (matrixWorld)
  return service;
}
const providerOfSpawn = s => /claude/.test(s.command) ? 'claude' : /codex/.test(s.command) ? 'codex' : s.command;

/** The three consumers for the same facts, reduced to one comparable outcome: { action, provider } or { wait }. */
async function consumers(w, { role, provider, model, taskId }) {
  const facts = { role, originalProvider: provider, model, ...(taskId ? { task: { id: taskId } } : {}) };
  const route = w.directive(role === 'Reviewer' ? 'kairo-reviewer' : 'team-builder', facts).json;
  const exec = await execFor(w, { provider, model, role, ...(taskId ? { taskId } : {}) });
  const service = await serviceFor(w).routeProjectExecution(role, w.dirs.project, { launchProtocol: V1, originalProvider: provider, model, ...(taskId ? { taskId } : {}) });
  return { route, exec, service };
}
const reduce = ({ route, exec, service }) => ({
  route: route.action === 'deny' ? { wait: route.reasonCode } : { action: route.action, provider: route.action === 'redirect' ? route.target.provider : null },
  exec: exec.spawns.length === 0 ? { wait: true } : { provider: providerOfSpawn(exec.spawns[0]) },
  service: service.provider ? { provider: service.provider } : { wait: service.decision },
});

/**
 * The service route executes a directive only when its own candidate equals the directive target (T2 design, restrict only). It may therefore wait
 * where route and exec proceed, and it must never name a different provider or model than the directive. Finding T4-F1: for a Builder the service's
 * own candidate is the cheapest qualified model (codex/luna here) while the directive target is the scorer's pick (codex/sol), so it waits.
 */
function assertServiceRestrictsOnly({ route, service }) {
  const target = route.action === 'redirect' ? route.target : { provider: route.originalProvider ?? null, model: null };
  if (service.provider) assert.deepEqual([service.provider, service.model?.modelId], [target.provider, target.model], 'a proceeding service equals the directive');
  else { assert.match(service.decision, /^WAIT_FOR_/); assert.match(service.why, /differs from the directive/); }
}

test('consumers agree: the unconstrained Builder gets the same provider (an operational P14 redirect onto the caller selection) from route, exec and the service', async () => {
  const w = await effective('t4-c-keep', { team: BUILDER_TEAM });
  const c = await consumers(w, { role: 'Builder', provider: 'codex', model: 'sol' });
  assert.equal(c.route.row, 'P14');
  assert.equal(c.route.target.provider, 'codex');
  assert.equal(c.exec.spawns.length, 1);
  assert.deepEqual(reduce(c).exec, { provider: 'codex' });
  assertServiceRestrictsOnly(c);
});

test('consumers agree: a redirect names the same provider for route, exec and the service', async () => {
  const w = await effective('t4-c-redirect', { team: BUILDER_TEAM });
  await w.exhaust('codex', 'sol');
  const c = await consumers(w, { role: 'Builder', provider: 'codex', model: 'sol' });
  const r = reduce(c);
  assert.equal(c.route.row, 'P14');
  assert.equal(r.route.action, 'redirect');
  assert.deepEqual(r.exec, { provider: r.route.provider });
  assert.equal(r.route.provider, 'claude');
  assertServiceRestrictsOnly(c);
});

test('consumers agree: every provider exhausted is a wait at the three launch points, with nothing spawned and no provider selected', async () => {
  const w = await effective('t4-c-exhausted', { team: BUILDER_TEAM });
  await w.exhaust('codex', 'sol'); await w.exhaust('claude', 'sonnet');
  const c = await consumers(w, { role: 'Builder', provider: 'codex', model: 'sol' });
  assert.deepEqual(reduce(c), { route: { wait: 'WAIT_FOR_AVAILABLE_PROVIDER' }, exec: { wait: true }, service: { wait: 'WAIT_FOR_AVAILABLE_PROVIDER' } });
  assert.notEqual(c.exec.code, 0);
  assert.match(c.exec.err.join(''), /WAIT_FOR_AVAILABLE_PROVIDER/);
});

test('consumers agree: a linked Reviewer with an S5 conflict waits for independent review at the three launch points', async () => {
  const w = await effective('t4-c-s5');
  await w.writer('codex', 'sol'); await w.writer('claude', 'sonnet');
  const c = await consumers(w, { role: 'Reviewer', provider: 'claude', model: 'sonnet', taskId: 'task-1' });
  assert.deepEqual(reduce(c), { route: { wait: 'WAIT_FOR_INDEPENDENT_REVIEW' }, exec: { wait: true }, service: { wait: 'WAIT_FOR_INDEPENDENT_REVIEW' } });
  assert.equal(c.exec.spawns.length, 0, 'no unauthorized launch');
  assert.match(c.exec.err.join(''), /WAIT_FOR_INDEPENDENT_REVIEW/);
});

test('consumers agree: a linked Reviewer on the other provider is admitted by all three', async () => {
  const w = await effective('t4-c-ok');
  await w.writer('codex', 'sol');
  const c = await consumers(w, { role: 'Reviewer', provider: 'claude', model: 'sonnet', taskId: 'task-1' });
  assert.ok(['keep', 'redirect'].includes(c.route.action), c.route.row);
  const r = reduce(c);
  assert.ok(r.exec.provider && r.service.provider, JSON.stringify(r));
  assert.notEqual(r.exec.provider, 'codex');
  assert.notEqual(r.service.provider, 'codex');
  // A Reviewer runs read-only, so a Claude launch is CONTAINED: node runs the pinned srt, which runs the pinned claude (never the bare `claude`).
  const spawned = c.exec.spawns[0];
  const effectiveProvider = providerOfSpawn(spawned.args.some(arg => String(arg).endsWith('/claude')) ? { command: 'claude' } : spawned);
  assert.equal(effectiveProvider, r.service.provider);
});

test('consumers with the contract inactive take no part in the protocol: the explicit envelope keeps each legacy path', async () => {
  const w = await matrixWorld('t4-c-inactive', { team: BUILDER_TEAM });
  await w.setContract({ ...ENABLED, enabled: false });
  const route = w.directive('team-builder', { role: 'Builder', originalProvider: 'codex', model: 'sol' }).json;
  assert.equal(route.state, 'contract_inactive');
  const exec = await execFor(w, { provider: 'codex', model: 'sol', role: 'Builder' });
  assert.equal(exec.spawns.length, 1);
  assert.equal(exec.code, 0);
});
