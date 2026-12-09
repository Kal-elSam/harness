// S123: the startRun gate validates a reused directive with the core's one binding rule (the same rule the hook copies), never takes a
// resolver failure for "no project", never degrades an unbound envelope to legacy, and the two measuring tools keep the exact provider and
// model they were asked to measure. Tests 1-4 and 6 go through the real startRun gate with a stub spawn; test 5 goes through the real
// role-aptitude-invoke and kairobench-runner call sites. PATH is reduced to git, so no provider CLI can start. Scratch only; no model runs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, symlinkSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { mkdtemp, mkdir, readdir, readFile, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { matrixWorld, V1, SOL, SONNET, WORKTREE, runCore } from './helpers.js';
import { guardActiveCheckouts } from '../core-hook-t0/guard.js';

guardActiveCheckouts();

const { startRun } = await import(new URL('../../src/global/runtime/run-manager.js', import.meta.url).href);
const { resolveExecutionAdapter } = await import(new URL('../../src/global/runtime/execution-adapters/index.js', import.meta.url).href);
const { createRunInvokeAdapter } = await import(new URL('../../src/global/intelligence/role-aptitude-invoke.js', import.meta.url).href);
const { runKairoBenchTask } = await import(new URL('../../src/global/intelligence/kairobench-runner.js', import.meta.url).href);
const core = await import(new URL('../../src/global/team/launch-decision.js', import.meta.url).href);
const { verifyClaudeReadOnlySandbox } = await import(new URL('../../src/global/runtime/readonly-containment.js', import.meta.url).href);
const hook = await import(pathToFileURL(join(WORKTREE, 'integrations', 'claude-code', 'kairo-router', 'hooks', 'launch-protocol.ts')).href);

const ENABLED = { schema: 'kairo.admission-contract/v1', contract: 1, enabled: true, activatedAt: '2026-11-06T00:00:00.000Z', coreCommit: 'fixture', pluginVersion: 'fixture' };
async function effective(label, options) {
  const w = await matrixWorld(label, options);
  await w.setContract(ENABLED);
  const r = runCore(w.dirs, ['team', 'admission', 'activate', '--cwd', w.dirs.project, '--json', '--hook-protocol', V1]);
  assert.equal(r.status, 0, r.stderr);
  return w;
}
const GIT_ONLY = mkdtempSync(join(tmpdir(), 'kairo-s123-path-'));
for (const tool of ['git', 'which']) symlinkSync(execFileSync('which', [tool], { encoding: 'utf8' }).trim(), join(GIT_ONLY, tool));
process.on('exit', () => rmSync(GIT_ONLY, { recursive: true, force: true }));
// Stub provider CLIs (exit 0) in front of git: the adapters find a CLI, and a run that is wrongly allowed can only run a stub, never a model.
const STUBS = mkdtempSync(join(tmpdir(), 'kairo-s123-stubs-'));
for (const name of ['claude', 'codex']) { writeFileSync(join(STUBS, name), name === 'codex' ? '#!/bin/sh\nif [ "$1" = "login" ] && [ "$2" = "status" ]; then echo "Logged in using ChatGPT"; fi\nexit 0\n' : '#!/bin/sh\nexit 0\n'); chmodSync(join(STUBS, name), 0o755); }
process.on('exit', () => rmSync(STUBS, { recursive: true, force: true }));
const NO_CLI = async fn => { const saved = process.env.PATH; process.env.PATH = `${STUBS}:${GIT_ONLY}`; try { return await fn(); } finally { process.env.PATH = saved; } };
const runsOn = async w => (await readdir(join(w.dirs.harness, '.harness', 'runs')).catch(() => [])).filter(name => !name.startsWith('.'));
const runAgents = async w => Promise.all((await runsOn(w)).map(async id => { const meta = JSON.parse(await readFile(join(w.dirs.harness, '.harness', 'runs', id, 'state.json'), 'utf8').catch(() => '{}')); return [meta.agentId, meta.model]; }));
const noopPreflight = id => ({ ...resolveExecutionAdapter(id), preflight: async () => ({ ok: true }) });
/** A stub spawn that records every provider process that would have started. */
function stub() {
  const spawns = [];
  return { spawns, spawnImpl: (command, args) => { spawns.push({ command, args }); const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.stdin = { end() {}, write() {} };
    setImmediate(() => child.emit('close', 0)); return child; } };
}
const REVIEW_TASK = 'Review it.\nKairo-Task-Id: task-1\n';
const launch = (w, extra, s = stub()) => NO_CLI(() => startRun({ homeDir: w.dirs.harness, agentId: 'claude', model: 'sonnet', cwd: w.dirs.project, task: REVIEW_TASK, role: 'Reviewer', wait: true,
  resolveAdapterImpl: noopPreflight, spawnImpl: s.spawnImpl, ...extra }).then(async r => { await r.completion?.catch(() => {}); return { ok: true, runId: r.runId }; }, error => ({ ok: false, error }))).then(r => ({ ...r, spawns: s.spawns }));
const realDirective = (w, attemptId) => runCore(w.dirs, ['team', 'route', '--role', 'Reviewer', '--cwd', w.dirs.project, '--json', '--host', 'claude-code', '--launch-protocol', V1,
  '--launch-facts', JSON.stringify({ role: 'Reviewer', originalProvider: 'claude', model: 'sonnet', task: { id: 'task-1' }, attemptId })]).json;

const MUTATIONS = {
  future: d => ({ ...d, stamps: { ...d.stamps, issuedAt: new Date(Date.now() + 86_400_000).toISOString(), expiresAt: new Date(Date.now() + 86_400_000 + 48 * 3600_000).toISOString() } }),
  'window of 48 h': d => ({ ...d, stamps: { ...d.stamps, expiresAt: new Date(Date.now() + 48 * 3600_000).toISOString() } }),
  expired: d => ({ ...d, stamps: { ...d.stamps, issuedAt: new Date(Date.now() - 600_000).toISOString(), expiresAt: new Date(Date.now() - 300_000).toISOString() } }),
  'other attempt': d => ({ ...d, stamps: { ...d.stamps, attemptId: 'attempt-of-another-launch' } }),
  'other project': d => ({ ...d, stamps: { ...d.stamps, projectKey: 'f'.repeat(64) } }),
  'other task': d => ({ ...d, identity: { ...d.identity, taskId: 'task-2' } }),
  tampered: d => ({ ...d, action: 'deny' }),
};

test('1. a tampered, future, expired or other-attempt directive launches nothing without a new valid authorization', async () => {
  for (const [name, mutate] of Object.entries(MUTATIONS)) {
    const w = await effective(`s123-1-${name.replace(/\W/g, '')}`);
    await w.writer('codex', 'sol');
    const directive = realDirective(w, 'att-1');
    assert.ok(['P12', 'P12g'].includes(directive.row), directive.row);
    // The world now conflicts: current evidence is P10, so a reused directive would be a launch the core no longer allows.
    await w.writer('claude', 'sonnet');
    const result = await launch(w, { launchDirective: mutate(directive), attemptId: 'att-1' });
    assert.equal(result.spawns.length, 0, `${name}: zero launches`);
    assert.equal(result.ok, false, name);
    assert.match(result.error.message, /WAIT_FOR_INDEPENDENT_REVIEW, P10/, `${name}: the discarded directive was replaced by a fresh core decision`);
    assert.deepEqual(await runsOn(w), [], `${name}: no run was prepared`);
  }
  // Control: the untouched directive bound to the same attempt is the one valid authorization and is reused (no second negotiation).
  const w = await effective('s123-1-control');
  await w.writer('codex', 'sol');
  const directive = realDirective(w, 'att-1');
  await w.writer('claude', 'sonnet');
  const reused = await launch(w, { launchDirective: directive, attemptId: 'att-1' });
  assert.equal(reused.ok, true, reused.error?.message);
  assert.equal(reused.spawns.length, 1);
});

test('2. a failed renegotiation for a linked Reviewer launches nothing, and never the discarded directive', async () => {
  const w = await effective('s123-2');
  await w.writer('codex', 'sol');
  const directive = realDirective(w, 'att-1');
  const bad = MUTATIONS.expired(directive);
  const eio = async () => { throw Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' }); };
  const result = await launch(w, { launchDirective: bad, attemptId: 'att-1', admissionDeps: { readTeamRoute: eio } });
  assert.equal(result.spawns.length, 0);
  assert.equal(result.ok, false);
  assert.deepEqual(await runsOn(w), []);
});

test('3. an EIO of the root resolver is PROJECT_RESOLUTION_FAILED, never legacy or no project', async () => {
  const w = await effective('s123-3');
  const eio = async () => { throw Object.assign(new Error('EIO: i/o error, lstat'), { code: 'EIO' }); };
  const result = await launch(w, { admissionDeps: { resolveRoot: eio } });
  assert.equal(result.spawns.length, 0);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'LAUNCH_REFUSED');
  assert.match(result.error.message, /PROJECT_RESOLUTION_FAILED/);
  assert.doesNotMatch(result.error.message, /NO_PROJECT/);
  assert.deepEqual(await runsOn(w), []);
});

test('4. a contract_inactive envelope without a valid binding never activates legacy', async () => {
  const w = await effective('s123-4');
  for (const [name, envelope] of [['bare', { schema: 'kairo.launch-envelope/v1', state: 'contract_inactive' }],
    ['no protocol version', { schema: 'kairo.launch-envelope/v1', state: 'contract_inactive', sessionId: null, attemptId: 'att-4' }],
    ['other attempt', { schema: 'kairo.launch-envelope/v1', state: 'contract_inactive', protocolVersion: V1, sessionId: null, attemptId: 'another' }]]) {
    const result = await launch(w, { attemptId: 'att-4', admissionDeps: { readTeamRoute: async () => envelope } });
    assert.equal(result.spawns.length, 0, name);
    assert.equal(result.ok, false, name);
    assert.match(result.error.message, /not bound to this launch|Launch refused/, name);
  }
  // A bound envelope is the one that continues legacy.
  const bound = await launch(w, { attemptId: 'att-4', admissionDeps: { readTeamRoute: async () => ({ schema: 'kairo.launch-envelope/v1', state: 'contract_inactive', protocolVersion: V1, sessionId: null, attemptId: 'att-4' }) } });
  assert.equal(bound.ok, true, bound.error?.message);
  assert.equal(bound.spawns.length, 1);
});

// ---- 5. the real measuring call sites keep the provider and model they were asked to measure ---------------------------------
async function measuringWorld(label, builder) {
  // Both providers are in the pool so the requested pair is representable and the core's scorer picks the team's own model (a P14 redirect when it differs).
  return effective(label, { team: [['Builder', builder]], pools: { Builder: [builder, builder === SOL ? SONNET : SOL] } });
}
const incompatible = message => /MEASUREMENT_INCOMPATIBLE|Measurement incompatible/.test(message ?? '');

// A read-only probe runs the Claude read-only containment canary before the provider's own auth preflight. That canary has its own tests
// (readonly-containment.test.js); the subject of 5a is which provider is attempted, so it must not depend on the host platform. The existing preflight
// context seam (verifyReadOnlySandbox) supplies a verified canary, or the REAL canary on a platform without a verified write sandbox.
const VERIFIED_CONTAINMENT = async () => ({ verified: true });
const UNSUPPORTED_PLATFORM = options => verifyClaudeReadOnlySandbox({ ...options, platform: 'linux' });
const withContainment = verifyReadOnlySandbox => options => startRun({ ...options, resolveAdapterImpl: id => {
  const adapter = resolveExecutionAdapter(id);
  return { ...adapter, preflight: context => adapter.preflight({ ...context, verifyReadOnlySandbox }) };
} });

test('5a. role-aptitude-invoke: a directive that would change the measured provider or model stops the measurement with an explicit incompatibility', async () => {
  const w = await measuringWorld('s123-5a', SOL);
  const adapter = createRunInvokeAdapter({ homeDir: w.dirs.harness, startRun: withContainment(VERIFIED_CONTAINMENT), teamProviders: ['codex', 'claude'] });
  const invoke = typeof adapter === 'function' ? adapter : adapter.invoke;
  const result = await NO_CLI(() => invoke({ probe: { probeId: 'p5a', role: 'Builder', prompt: 'x', editablePaths: [] }, identity: { adapterId: 'claude', modelId: 'sonnet' },
    limits: { absoluteTimeoutMs: 5000 }, workspaceRoot: w.dirs.project, signal: new AbortController().signal }));
  assert.ok(incompatible(result.error), `explicit incompatibility, not a substituted run: ${JSON.stringify(result).slice(0, 300)}`);
  assert.deepEqual(await runsOn(w), [], 'the alternative model was never run');
  // Control: when the directive agrees with the requested pair, the measurement runs the requested provider (here it stops at the missing CLI of claude).
  const same = await measuringWorld('s123-5a-same', SONNET);
  const ok = await NO_CLI(() => invoke({ probe: { probeId: 'p5a2', role: 'Builder', prompt: 'x', editablePaths: [] }, identity: { adapterId: 'claude', modelId: 'sonnet' },
    limits: { absoluteTimeoutMs: 5000 }, workspaceRoot: same.dirs.project, signal: new AbortController().signal }));
  // The stub CLI has no login, so the run ends at Claude's own auth preflight: that is the requested provider being attempted, and no other.
  assert.doesNotMatch(ok.error ?? '', /Launch (denied|refused)|incompatib/i);
  // L1: a read-only Claude run on the direct run path has no allow-default sandbox-exec profile any more: it is refused before auth, with the contained-profile
  // message. The requested provider is still the one attempted (never a substituted run, never a directive-chosen one).
  assert.match(ok.error ?? '', /Read-only Claude launches need the contained srt profile/, 'the requested provider (claude) was the one attempted, and stopped at the contained-profile refusal');
  assert.doesNotMatch(ok.error ?? '', /Claude auth status/, 'the refusal comes before the provider auth preflight');
});

test('5a-fail-closed. role-aptitude-invoke: a read-only probe without verified write containment is refused before auth, with nothing launched', async () => {
  const same = await measuringWorld('s123-5a-nocontain', SONNET);
  const adapter = createRunInvokeAdapter({ homeDir: same.dirs.harness, startRun: withContainment(UNSUPPORTED_PLATFORM), teamProviders: ['codex', 'claude'] });
  const invoke = typeof adapter === 'function' ? adapter : adapter.invoke;
  const result = await NO_CLI(() => invoke({ probe: { probeId: 'p5a3', role: 'Builder', prompt: 'x', editablePaths: [] }, identity: { adapterId: 'claude', modelId: 'sonnet' },
    limits: { absoluteTimeoutMs: 5000 }, workspaceRoot: same.dirs.project, signal: new AbortController().signal }));
  assert.match(result.error ?? '', /Read-only Claude launches need the contained srt profile/, JSON.stringify(result).slice(0, 300));
  assert.doesNotMatch(result.error ?? '', /Claude auth status/, 'the refusal comes before the provider auth preflight');
});

test('5b. kairobench-runner: the default run attempts exactly the requested provider, or stops with an explicit refusal', async () => {
  // The benchmark has no role, so the core never redirects it (keep, or deny): the exact pair is attempted or the measurement is refused.
  const run = async w => { const saved = process.env.TMPDIR; const inside = join(w.dirs.project, '.bench'); await mkdir(inside, { recursive: true }); process.env.TMPDIR = inside;
    try { return await NO_CLI(() => runKairoBenchTask({ id: 'b5', category: 'c', prompt: 'p', verify: async () => false }, { adapterId: 'claude', model: 'sonnet', homeDir: w.dirs.harness }).then(r => ({ ok: true, r }), error => ({ ok: false, error }))); }
    finally { process.env.TMPDIR = saved; } };
  const w = await measuringWorld('s123-5b', SOL);
  const ran = await run(w);
  assert.match(ran.error?.message ?? '', /Claude auth status/, 'the requested provider (claude) was the one attempted, not the codex the core prefers');
  assert.deepEqual(await runsOn(w), []);
  await w.exhaust('claude', 'sonnet');
  const refused = await run(w);
  assert.equal(refused.ok, false);
  assert.match(refused.error.message, /Launch denied|Launch refused/, 'a confirmed restriction stops the measurement explicitly');
});

test('6. legacy compatibility when the contract is demonstrably inactive (a valid bound envelope, or a verified non-project)', async () => {
  const w = await matrixWorld('s123-6');
  await w.setContract({ ...ENABLED, enabled: false });
  const viaCore = await launch(w, { attemptId: 'att-6' });
  assert.equal(viaCore.ok, true, viaCore.error?.message);
  assert.equal(viaCore.spawns.length, 1, 'the real core answered a valid contract_inactive and the run continued');
  const plain = await mkdtemp(join(tmpdir(), 'kairo-s123-plain-'));
  try {
    const none = await NO_CLI(() => startRun({ homeDir: w.dirs.harness, agentId: 'claude', model: 'sonnet', cwd: plain, task: 'x', wait: true, resolveAdapterImpl: noopPreflight, spawnImpl: stub().spawnImpl })
      .then(async r => { await r.completion?.catch(() => {}); return { ok: true }; }, error => ({ ok: false, error })));
    assert.equal(none.ok, true, none.error?.message);
  } finally { await rm(plain, { recursive: true, force: true }); }
});

// ---- one source of rules: the hook copy of the stamp binding is pinned to the core function ---------------------------------
test('the hook binding rule and the core binding rule give the same verdict for every case', () => {
  const now = Date.parse('2026-11-09T12:00:00.000Z');
  const base = { projectKey: 'p'.repeat(64), sessionId: 'sess', attemptId: 'att', issuedAt: new Date(now - 1000).toISOString(), expiresAt: new Date(now + 60_000).toISOString() };
  const cases = { valid: {}, 'other session': { sessionId: 'x' }, 'other attempt': { attemptId: 'x' }, 'other project': { projectKey: 'q'.repeat(64) },
    'no stamps': { issuedAt: 'nope' }, 'window too long': { expiresAt: new Date(now + 6 * 60_000).toISOString() }, 'exactly 5 minutes': { issuedAt: new Date(now - 1000).toISOString(), expiresAt: new Date(now - 1000 + 5 * 60_000).toISOString() },
    'future beyond skew': { issuedAt: new Date(now + 61_000).toISOString(), expiresAt: new Date(now + 120_000).toISOString() }, 'future by 1 ms (no skew, MA1b)': { issuedAt: new Date(now + 1).toISOString(), expiresAt: new Date(now + 60_000).toISOString() }, 'future within the former 60 s skew': { issuedAt: new Date(now + 30_000).toISOString(), expiresAt: new Date(now + 90_000).toISOString() },
    expired: { expiresAt: new Date(now - 1).toISOString() }, 'expires now': { expiresAt: new Date(now).toISOString() } };
  for (const [name, change] of Object.entries(cases)) {
    const stamps = { ...base, ...change };
    const hookVerdict = hook.bindingError({ ...hook.newSessionState('sess'), projectKey: base.projectKey }, stamps, { sessionId: 'sess', attemptId: 'att', now });
    const coreVerdict = core.stampBindingError(stamps, { projectKey: base.projectKey, sessionId: 'sess', attemptId: 'att', now });
    assert.equal(coreVerdict, hookVerdict, name);
    if (name.startsWith('future')) assert.match(coreVerdict ?? '', /issued in the future/, `${name}: zero tolerance`);
  }
});
