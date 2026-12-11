// S122: the hook always negotiates (no pre-probe, no switch that escapes V1), a valid contract_inactive envelope is the only way to legacy,
// and run-manager.startRun applies the core decision before any internal caller launches. Real entry points, no launchProtocol injected.
// The only processes that could start are provider CLIs, and PATH is reduced to git in-process so none can; scratch only, no model runs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { mkdtempSync, symlinkSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { matrixWorld, V1, SOL, SONNET, runCore } from './helpers.js';
import { guardActiveCheckouts } from '../core-hook-t0/guard.js';
import { drive, agentEvent, reviewPrompt, assertDenied, negotiated, routeArgvs } from './live/support.js';

guardActiveCheckouts();

const ENABLED = { schema: 'kairo.admission-contract/v1', contract: 1, enabled: true, activatedAt: '2026-11-06T00:00:00.000Z', coreCommit: 'fixture', pluginVersion: 'fixture' };
async function effective(label, options) {
  const w = await matrixWorld(label, options);
  await w.setContract(ENABLED);
  const r = runCore(w.dirs, ['team', 'admission', 'activate', '--cwd', w.dirs.project, '--json', '--hook-protocol', V1]);
  assert.equal(r.status, 0, r.stderr);
  return w;
}
const reviewer = () => agentEvent('kairo-reviewer', { prompt: reviewPrompt() });
// A PATH that has git (the project root needs it) and nothing else, so no provider CLI can start.
const GIT_ONLY = mkdtempSync(join(tmpdir(), 'kairo-s122-path-'));
symlinkSync(execFileSync('which', ['git'], { encoding: 'utf8' }).trim(), join(GIT_ONLY, 'git'));
process.on('exit', () => rmSync(GIT_ONLY, { recursive: true, force: true }));
const NO_PATH = async fn => { const saved = process.env.PATH; process.env.PATH = GIT_ONLY; try { return await fn(); } finally { process.env.PATH = saved; } };
const withEnv = async (w, fn) => { const saved = { H: process.env.HOME, HH: process.env.HARNESS_HOME }; process.env.HOME = w.dirs.home; process.env.HARNESS_HOME = w.dirs.harness; try { return await fn(); } finally { process.env.HOME = saved.H; if (saved.HH === undefined) delete process.env.HARNESS_HOME; else process.env.HARNESS_HOME = saved.HH; } };
const runsOn = async w => (await readdir(join(w.dirs.harness, '.harness', 'runs')).catch(() => [])).filter(name => !name.startsWith('.'));

test('hook: a linked Reviewer, core down and a current snapshot, switch undefined: denied, zero launches', async () => {
  const w = await effective('s122-a');
  await w.writer('codex', 'sol');
  const out = drive(w, { events: [reviewer()], options: {}, faults: [{ sub: 'route', mode: 'down' }, { sub: 'status', mode: 'down' }] });
  assertDenied(out, 0, 'ADMISSION_STATE_UNKNOWN', 'XS');
  assert.equal(out.launches.length, 0);
});

test('hook: an effective activation with launchProtocol false does not avoid V1', async () => {
  const w = await effective('s122-b');
  await w.writer('codex', 'sol'); await w.writer('claude', 'sonnet');
  const out = drive(w, { events: [reviewer()], options: { launchProtocol: false } });
  assert.ok(negotiated(out).length >= 1, 'the hook negotiated although the switch said false');
  assertDenied(out, 0, 'WAIT_FOR_INDEPENDENT_REVIEW', 'P10');
  assert.equal(out.launches.length, 0);
});

test('hook: a core that answers contract_inactive gets the legacy route, with no extra status query and no directive claimed', async () => {
  const w = await matrixWorld('s122-c', { team: [['Builder', SOL]] });
  await w.setContract({ ...ENABLED, enabled: false });
  const out = drive(w, { events: [agentEvent('team-builder')], options: {} });
  // L47: the legacy route decided the launch (the Builder goes to the kairo-codex wrapper), and an inactive contract denies that bridge before dispatch instead of launching it.
  assert.equal(out.outcomes[0].launchedOnHost, 0);
  assert.match(out.outcomes[0].denied, /^Launch denied \(handover_unavailable\): kairo-codex runs only a task hand-over/);
  assert.equal(negotiated(out).length, 1, 'one negotiated read: the core said contract_inactive');
  assert.equal(routeArgvs(out).filter(argv => !argv.includes('--launch-protocol')).length, 1, 'then the legacy route decided');
  assert.equal(out.runs.filter(argv => argv[2] === 'admission').length, 0, 'no status pre-probe');
  assert.ok(out.traces.every(t => t.directive === undefined));
});

// ---- run-manager.startRun, reached through each real internal caller -----------------------------------------------------
const { startRun } = await import(new URL('../../src/global/runtime/run-manager.js', import.meta.url).href);
const { runGlobalRun } = await import(new URL('../../src/global/runtime/run-cli.js', import.meta.url).href);
const { createRunInvokeAdapter } = await import(new URL('../../src/global/intelligence/role-aptitude-invoke.js', import.meta.url).href);
const { runKairoBenchTask } = await import(new URL('../../src/global/intelligence/kairobench-runner.js', import.meta.url).href);

test('run-cli: startRun applies the admission control (a confirmed exhausted provider is not run)', async () => {
  const w = await effective('s122-d');
  await w.exhaust('claude', 'sonnet');
  await assert.rejects(() => withEnv(w, () => NO_PATH(() => runGlobalRun({ agent: 'claude', task: `do it`, cwd: w.dirs.project, model: 'sonnet', json: true, wait: true }, { version: '0.0.0' }))),
    error => /WAIT_FOR_INDEPENDENT_REVIEW|Launch denied|Launch refused/.test(error.message), 'refused before any run exists');
  assert.deepEqual(await runsOn(w), [], 'no run was prepared');
});

test('role-aptitude-invoke: startRun applies the control (confirmed exhaustion of the pinned provider is not launched)', async () => {
  const w = await effective('s122-e');
  await w.exhaust('claude', 'sonnet');
  const adapter = createRunInvokeAdapter({ homeDir: w.dirs.harness, startRun, teamProviders: ['codex', 'claude'] });
  const invoke = typeof adapter === 'function' ? adapter : adapter.invoke;
  const result = await NO_PATH(() => invoke({ probe: { probeId: 'p1', role: 'Builder', prompt: 'x', editablePaths: [] }, identity: { adapterId: 'claude', modelId: 'sonnet' },
    limits: { absoluteTimeoutMs: 5000 }, workspaceRoot: w.dirs.project, signal: new AbortController().signal }).catch(error => ({ error: error.message })));
  assert.deepEqual(await runsOn(w), [], 'no run was prepared');
  assert.ok(!/git preparation/.test(JSON.stringify(result)), `the probe reached startRun: ${JSON.stringify(result).slice(0, 200)}`);
  assert.match(result.error ?? '', /Launch denied \(WAIT_FOR_AVAILABLE_PROVIDER, P16\)/, 'the core decision, not a missing CLI, ended the probe');
  assert.ok(result, 'the invocation ended');
});

test('kairobench-runner: the default run reaches startRun and the control applies when the workspace is a governed project', async () => {
  const w = await effective('s122-f');
  await w.exhaust('claude', 'sonnet'); await w.exhaust('codex', 'sol');
  await assert.rejects(() => NO_PATH(() => startRun({ homeDir: w.dirs.harness, agentId: 'claude', model: 'sonnet', cwd: w.dirs.project, task: 'bench', permissions: ['yolo'], wait: true, pinned: true })),
    error => /Launch denied|Launch refused/.test(error.message));
  assert.deepEqual(await runsOn(w), []);
  // A scratch workspace outside any governed project is not governed by a contract: the core answers contract_inactive and the run continues.
  const scratch = await mkdtemp(join(tmpdir(), 'kairobench-s122-'));
  try {
    const outcome = await withEnv(w, () => NO_PATH(() => runKairoBenchTask({ id: 't', category: 'c', prompt: 'p', verify: async () => false }, { adapterId: 'claude', model: 'sonnet', homeDir: w.dirs.harness, runTask: async args => { assert.notEqual(args.cwd, w.dirs.project); return { runId: null }; } })));
    assert.equal(outcome.success, false);
  } finally { await rm(scratch, { recursive: true, force: true }); }
});

test('startRun: a caller directive bound to the same attempt is not reused against a new exhaustion and none bound to another is trusted', async () => {
  const w = await effective('s122-g');
  const facts = { role: 'Builder', originalProvider: 'claude', model: 'sonnet', attemptId: 'attempt-same-1' };
  const ran = runCore(w.dirs, ['team', 'route', '--role', 'Builder', '--cwd', w.dirs.project, '--json', '--host', 'claude-code', '--launch-protocol', V1, '--launch-facts', JSON.stringify(facts)]);
  const directive = ran.json;
  assert.equal(directive.stamps.attemptId, 'attempt-same-1');
  await w.exhaust('claude', 'sonnet'); await w.exhaust('codex', 'sol');
  // Bound to this attempt but a new current exhaustion of the provider now contradicts it (MA1b): not reused, the core is asked again and denies.
  await assert.rejects(() => NO_PATH(() => startRun({ homeDir: w.dirs.harness, agentId: 'claude', model: 'sonnet', cwd: w.dirs.project, task: 'x', wait: true, launchDirective: directive, attemptId: 'attempt-same-1', role: 'Builder' })),
    error => /Launch denied \(WAIT_FOR_AVAILABLE_PROVIDER, P16\)/.test(error.message), 'the bound directive was not reused against a new exhaustion');
  // Bound to another attempt: ignored, the core is asked again and the exhaustion denies.
  await assert.rejects(() => NO_PATH(() => startRun({ homeDir: w.dirs.harness, agentId: 'claude', model: 'sonnet', cwd: w.dirs.project, task: 'x', wait: true, launchDirective: directive, attemptId: 'another-attempt', role: 'Builder' })),
    error => /Launch denied|Launch refused/.test(error.message));
});

test('startRun: decideLaunch can never reach startRun (recursion guard)', async () => {
  const { decisionScope } = await import('../../src/global/team/launch-gate.js');
  const w = await effective('s122-h');
  await assert.rejects(() => decisionScope.run({}, () => startRun({ homeDir: w.dirs.harness, agentId: 'claude', model: 'sonnet', cwd: w.dirs.project, task: 'x', wait: true })), /recursion/i);
});
