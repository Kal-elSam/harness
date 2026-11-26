// MA4 (F9): auxiliary model prompts (quick-ask, Claude/Cursor entitlement probes, Cursor auth probe) stay outside decideLaunch, but must
// not spawn a provider with a confirmed current exhaustion marker in their resolvable scope. Real exported functions, injected spawn stub,
// scratch home and project, marker written with the existing ledger helper (matrixWorld.exhaust). No model runs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { matrixWorld } from './helpers.js';
import { proposalWorld } from '../helpers/team-proposal-world.js';
import { guardActiveCheckouts } from '../core-hook-t0/guard.js';

guardActiveCheckouts();

const load = path => import(new URL(`../../src/global/${path}`, import.meta.url).href);
const { askProvider } = await load('intelligence/quick-ask.js');
const { probeClaudeModelEntitlement, ENTITLEMENT } = await load('observability/claude-model-entitlement.js');
const { probeCursorPoolAccess, CURSOR_ACCESS_STATUS } = await load('observability/cursor-entitlement.js');
const { probeCursorAuth } = await load('observability/cursor-auth.js');
const { createBootstrapAnalyzerAdapter } = await load('team/bootstrap-analyzer-adapters.js');

/** A spawn stub that records every call and fails the child at once (the call count and argv are what the tests read). */
function stub() {
  const calls = [];
  const spawn = (command, args, options) => {
    calls.push({ command, args, options });
    const child = new EventEmitter();
    child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = () => true; child.pid = undefined;
    process.nextTick(() => child.emit('error', new Error('stub child')));
    return child;
  };
  return { spawn, calls };
}
const envOf = w => ({ ...process.env, HARNESS_HOME: w.dirs.harness });
// Billing (slice 1, L6 and L8): a Claude quick ask needs an explicit included model, and a Codex one a model the account catalog lists
// (the last good model/list in the world's Kairo home). These rows test the exhaustion marker, so they name included models.
const CLAUDE_MODEL = 'claude-sonnet-5-5', CODEX_MODEL = 'gpt-6.2-sol';
async function seedCodexCatalog(w) {
  const { harnessHomePaths, resolveHomeDir } = await load('paths.js');
  const path = harnessHomePaths(resolveHomeDir({ HARNESS_HOME: w.dirs.harness })).codexModelsLastGoodPath;
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify({ savedAt: Date.now(), models: [{ id: CODEX_MODEL, displayName: 'GPT-6.2 Sol', isDefault: true, hidden: false }] }));
}

const rows = [
  ['quick-ask claude', 'claude', 'claude', w => { const s = stub(); return { s, run: () => askProvider({ provider: 'claude', question: 'q', model: CLAUDE_MODEL, cwd: w.dirs.project, spawn: s.spawn, sourceEnv: envOf(w) }) }; },
    r => r.status === 'error' && /confirmed exhaustion/i.test(r.error)],
  ['quick-ask codex', 'codex', 'codex', w => { const s = stub(); return { s, run: async () => { await seedCodexCatalog(w); return askProvider({ provider: 'codex', question: 'q', model: CODEX_MODEL, cwd: w.dirs.project, spawn: s.spawn, sourceEnv: envOf(w) }); } }; },
    r => r.status === 'error' && /confirmed exhaustion/i.test(r.error)],
  ['quick-ask cursor', 'cursor', 'cursor', w => { const s = stub(); return { s, run: () => askProvider({ provider: 'cursor', question: 'q', cwd: w.dirs.project, spawn: s.spawn, sourceEnv: envOf(w) }) }; },
    r => r.status === 'error' && /confirmed exhaustion/i.test(r.error)],
  ['quick-ask opencode-go', 'opencode-go', 'opencode-go', w => { const s = stub(); return { s, run: () => askProvider({ provider: 'opencode-go', question: 'q', model: 'glm', cwd: w.dirs.project, spawn: s.spawn, sourceEnv: envOf(w) }) }; },
    r => r.status === 'error' && /confirmed exhaustion/i.test(r.error)],
  ['quick-ask opencode-zen', 'opencode-zen', 'opencode-zen', w => { const s = stub(); return { s, run: () => askProvider({ provider: 'opencode-zen', question: 'q', model: 'glm', cwd: w.dirs.project, spawn: s.spawn, sourceEnv: envOf(w) }) }; },
    r => r.status === 'error' && /confirmed exhaustion/i.test(r.error)],
  ['claude entitlement', 'claude', 'claude', w => { const s = stub(); return { s, run: () => probeClaudeModelEntitlement({ modelId: 'sonnet', cwd: w.dirs.project, env: envOf(w), spawn: s.spawn }) }; },
    r => r.status === ENTITLEMENT.UNVERIFIED && /confirmed exhaustion/i.test(r.reason)],
  ['cursor entitlement', 'cursor', 'cursor', w => { const s = stub(); return { s, run: () => probeCursorPoolAccess({ pool: 'p', modelId: 'm', cwd: w.dirs.project, env: envOf(w), spawn: s.spawn }) }; },
    r => r.status === CURSOR_ACCESS_STATUS.UNVERIFIED && /confirmed exhaustion/i.test(r.reason)],
  ['cursor auth', 'cursor', 'cursor', w => { const s = stub(); return { s, run: () => probeCursorAuth({ cwd: w.dirs.project, env: envOf(w), spawn: s.spawn }) }; },
    r => r.authenticated === false && r.status === 'unknown' && /confirmed exhaustion/i.test(r.reason)]
];

for (const [name, provider, adapterId, make, isSkipped] of rows) {
  test(`${name}: confirmed exhaustion of the provider -> zero spawns and a typed reason`, async () => {
    const w = await matrixWorld('ma4-marker');
    await w.exhaust(adapterId, 'm');
    const { s, run } = make(w);
    const result = await run();
    assert.equal(s.calls.length, 0, `spawned ${provider} despite a confirmed marker`);
    assert.ok(isSkipped(result), JSON.stringify(result));
  });

  test(`${name}: a marker of ANOTHER provider and no marker keep the previous spawn`, async () => {
    const w = await matrixWorld('ma4-none');
    const { s, run } = make(w);
    await run();
    assert.equal(s.calls.length, 1, 'no marker: one spawn as before');
    const other = adapterId === 'codex' ? 'claude' : 'codex';
    await w.exhaust(other, 'm');
    const again = make(w);
    await again.run();
    assert.equal(again.s.calls.length, 1, 'marker of another provider: one spawn as before');
    assert.equal(again.s.calls[0].command, s.calls[0].command, 'previous command');
    assert.deepEqual(again.s.calls[0].args.map(a => String(a).replace(/\/[^ ]*kairo-[^ ]*/g, '<tmp>')), s.calls[0].args.map(a => String(a).replace(/\/[^ ]*kairo-[^ ]*/g, '<tmp>')), 'previous argv');
  });

  test(`${name}: unreadable marker source behaves as before (one spawn)`, async () => {
    const w = await matrixWorld('ma4-unreadable');
    await w.exhaust(adapterId, 'm');
    await w.breakLedger();
    const { s, run } = make(w);
    await run();
    assert.equal(s.calls.length, 1, 'unreadable source must not block');
  });
}

test('no resolvable project scope (cwd outside any repository, no originating project): previous behaviour, uncovered by design', async () => {
  const w = await matrixWorld('ma4-noscope');
  await w.exhaust('cursor', 'm');
  await w.exhaust('claude', 'm');
  const s = stub();
  await probeCursorAuth({ env: envOf(w), spawn: s.spawn });
  const c = stub();
  await probeClaudeModelEntitlement({ modelId: 'sonnet', cwd: w.dirs.tmp, env: envOf(w), spawn: c.spawn });
  assert.equal(s.calls.length, 1, 'cursor auth default cwd (tmpdir) and no project has no scope');
  assert.equal(c.calls.length, 1, 'cwd outside a repository has no scope');
});

// MA4b (1, 4a, 4b): the bootstrap flow holds the real project; the auxiliary run keeps its own cwd (temp or snapshot directory).
test('bootstrap Cursor Auto: confirmed Cursor marker of the originating project -> auth probe not spawned, typed skip', async () => {
  const w = await matrixWorld('ma4b-cursor-auto');
  await w.exhaust('cursor', 'm');
  const s = stub();
  let isolationReached = false;
  const adapter = createBootstrapAnalyzerAdapter('cursor', {
    modelId: 'cursor:auto', projectRoot: w.dirs.project,
    deps: { probeCursorAuth: args => probeCursorAuth({ ...args, spawn: s.spawn, env: envOf(w) }), getCursorIsolationStatus: async () => { isolationReached = true; return { available: true }; } }
  });
  const eligibility = await adapter.checkEligibility();
  assert.equal(s.calls.length, 0, 'cursor-agent was spawned despite a confirmed marker');
  assert.equal(eligibility.eligible, false);
  assert.match(eligibility.reason, /confirmed exhaustion of cursor/i);
  assert.equal(isolationReached, false, 'no later gate ran');
});

test('bootstrap ASK over a snapshot directory: confirmed marker of the originating project -> nothing prompted (claude and opencode-go)', async () => {
  for (const [adapterId, modelId, deps] of [['claude', 'sonnet', {}], ['opencode-go', 'glm', {}]]) {
    const w = await matrixWorld(`ma4b-ask-${adapterId}`);
    await w.exhaust(adapterId, 'm');
    const s = stub();
    const adapter = createBootstrapAnalyzerAdapter(adapterId, {
      modelId, projectRoot: w.dirs.project,
      deps: { ...deps, askProvider: args => askProvider({ ...args, spawn: s.spawn, sourceEnv: envOf(w) }) }
    });
    const result = await adapter.analyze({ question: 'q', snapshotRoot: w.dirs.tmp, timeoutMs: 1000 });
    assert.equal(s.calls.length, 0, `${adapterId}: prompted despite a confirmed marker`);
    assert.equal(result.status, 'error');
    assert.equal(result.answer, null);
    assert.match(result.error, /confirmed exhaustion of /i);
  }
});

test('bootstrap callers without a confirmed marker keep the previous spawn (cwd stays the snapshot / temp directory)', async () => {
  const w = await matrixWorld('ma4b-pin');
  const s = stub();
  const claude = createBootstrapAnalyzerAdapter('claude', {
    modelId: 'sonnet', projectRoot: w.dirs.project, deps: { askProvider: args => askProvider({ ...args, spawn: s.spawn, sourceEnv: envOf(w) }) }
  });
  await claude.analyze({ question: 'q', snapshotRoot: w.dirs.tmp, timeoutMs: 1000 });
  const c = stub();
  const cursor = createBootstrapAnalyzerAdapter('cursor', {
    modelId: 'cursor:auto', projectRoot: w.dirs.project, deps: { probeCursorAuth: args => probeCursorAuth({ ...args, spawn: c.spawn, env: envOf(w) }), getCursorIsolationStatus: async () => ({ available: false, reason: 'stop' }) }
  });
  await cursor.checkEligibility();
  assert.equal(s.calls.length, 1);
  assert.equal(s.calls[0].options.cwd, w.dirs.tmp, 'ASK keeps the snapshot cwd');
  assert.equal(c.calls.length, 1);
  assert.equal(c.calls[0].options.cwd, tmpdir(), 'auth probe keeps the temp cwd');
});

test('a caller naming another project than its cwd resolves to cannot avoid a confirmed marker (either side)', async () => {
  const a = await matrixWorld('ma4b-spoof-a');
  const b = await matrixWorld('ma4b-spoof-b');
  await a.exhaust('claude', 'm');
  const env = envOf(a);
  const s = stub();
  // cwd in the clean project, originating project is the exhausted one
  const one = await askProvider({ provider: 'claude', question: 'q', model: CLAUDE_MODEL, cwd: b.dirs.project, projectRoot: a.dirs.project, spawn: s.spawn, sourceEnv: env });
  // cwd in the exhausted project, caller names the clean one
  const two = await askProvider({ provider: 'claude', question: 'q', model: CLAUDE_MODEL, cwd: a.dirs.project, projectRoot: b.dirs.project, spawn: s.spawn, sourceEnv: env });
  assert.equal(s.calls.length, 0);
  assert.match(one.error, /confirmed exhaustion/i);
  assert.match(two.error, /confirmed exhaustion/i);
});

// MA4b (3): the guard module cannot load (simulated EACCES through a module resolve hook, in a child process). Each entry point must return
// its typed refusal / unverified result, never throw, never spawn.
test('guard module fails to load: every entry point returns its typed result, no throw, zero spawns', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ma4b-import-'));
  const hooks = join(dir, 'hooks.mjs');
  const register = join(dir, 'register.mjs');
  const script = join(dir, 'run.mjs');
  await writeFile(hooks, "export async function resolve(spec, ctx, next) { if (spec.endsWith('launch-gate.js')) throw Object.assign(new Error('EACCES: simulated'), { code: 'EACCES' }); return next(spec, ctx); }\n");
  await writeFile(register, `import { register } from 'node:module'; register(${JSON.stringify(pathToFileURL(hooks).href)});\n`);
  const src = p => pathToFileURL(fileURLToPath(new URL(`../../src/global/${p}`, import.meta.url))).href;
  await writeFile(script, `
import { EventEmitter } from 'node:events';
import { askProvider } from ${JSON.stringify(src('intelligence/quick-ask.js'))};
import { probeClaudeModelEntitlement } from ${JSON.stringify(src('observability/claude-model-entitlement.js'))};
import { probeCursorPoolAccess } from ${JSON.stringify(src('observability/cursor-entitlement.js'))};
import { probeCursorAuth } from ${JSON.stringify(src('observability/cursor-auth.js'))};
const cwd = process.argv[2];
let spawns = 0;
const spawn = () => { spawns += 1; const c = new EventEmitter(); c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); c.kill = () => true; process.nextTick(() => c.emit('error', new Error('stub'))); return c; };
const out = {};
const run = async (name, fn) => { try { out[name] = { result: await fn() }; } catch (e) { out[name] = { threw: String(e?.message ?? e) }; } };
await run('ask', () => askProvider({ provider: 'claude', question: 'q', cwd, spawn }));
await run('claudeEntitlement', () => probeClaudeModelEntitlement({ modelId: 'sonnet', cwd, spawn }));
await run('cursorEntitlement', () => probeCursorPoolAccess({ pool: 'p', modelId: 'm', cwd, spawn }));
await run('cursorAuth', () => probeCursorAuth({ projectRoot: cwd, spawn }));
console.log(JSON.stringify({ out, spawns }));
`);
  const w = await matrixWorld('ma4b-import');
  const stdout = await new Promise((resolve, reject) => execFile(process.execPath, ['--import', pathToFileURL(register).href, script, w.dirs.project], { env: envOf(w) },
    (error, out, err) => (error ? reject(new Error(`${error.message}\n${err}`)) : resolve(out))));
  const { out, spawns } = JSON.parse(stdout.trim().split('\n').pop());
  for (const [name, entry] of Object.entries(out)) assert.equal(entry.threw, undefined, `${name} threw: ${entry.threw}`);
  assert.equal(spawns, 0, 'a provider was prompted although the guard could not load');
  assert.equal(out.ask.result.status, 'error');
  assert.match(out.ask.result.error, /ASK refused/);
  assert.equal(out.claudeEntitlement.result.status, ENTITLEMENT.UNVERIFIED);
  assert.equal(out.cursorEntitlement.result.status, CURSOR_ACCESS_STATUS.UNVERIFIED);
  assert.deepEqual([out.cursorAuth.result.authenticated, out.cursorAuth.result.status], [false, 'unknown']);
});

// MA4b closure ("auxiliary runs receive the originating project and respect its confirmed exhaustion"): the production call site in
// the conversation service must hand its project root to the adapter factory. The real factory and the real askProvider run; only
// the spawn is a stub, so a spawn would be counted.
async function serviceBootstrap(label, { exhaustClaude }) {
  const w = await matrixWorld(label);
  if (exhaustClaude) await w.exhaust('claude', 'm');
  const s = stub();
  const received = [];
  const analyst = { model: { adapterId: 'claude', modelId: 'sonnet', displayName: 'sonnet' }, selectionSource: 'manual', recommendationTags: [], choice: null };
  const world = proposalWorld({ strategy: null });
  const service = world.createService({
    resolveRoot: async () => w.dirs.project,
    createBootstrapAnalyzerAdapter: (adapterId, options) => {
      received.push({ adapterId, projectRoot: options.projectRoot });
      return createBootstrapAnalyzerAdapter(adapterId, {
        ...options, deps: { ...options.deps, askProvider: args => askProvider({ ...args, spawn: s.spawn, sourceEnv: envOf(w) }), verifyClaudeSubscriptionAuth: async () => ({ ok: true }), readClaudeModels: () => ({ models: [{ id: 'sonnet' }] }) }
      });
    }
  });
  const preflight = await service.preflightProject({ cwd: w.dirs.project });
  let outcome;
  try { outcome = { value: await service.runBootstrapAnalysis({ cwd: w.dirs.project, ...preflight, analyst }) }; } catch (error) { outcome = { error }; }
  return { w, s, received, outcome, world };
}

test('service bootstrap analysis passes the originating projectRoot to the adapter: confirmed marker -> nothing prompted', async () => {
  const { w, s, received, outcome, world } = await serviceBootstrap('ma4b-service-marker', { exhaustClaude: true });
  assert.deepEqual(received, [{ adapterId: 'claude', projectRoot: w.dirs.project }]);
  assert.equal(s.calls.length, 0, 'a provider was spawned despite a confirmed marker');
  assert.equal(outcome.value, undefined, 'the analysis must not succeed');
  assert.match(outcome.error.message, /did not answer: .*confirmed exhaustion of claude/i);
  assert.equal(world.store.strategyWrites, 0, 'nothing persisted');
});

test('service bootstrap analysis without a marker still reaches the adapter and spawns once as before', async () => {
  const { s, received, outcome } = await serviceBootstrap('ma4b-service-nomarker', { exhaustClaude: false });
  assert.deepEqual(received.map(r => r.adapterId), ['claude']);
  assert.equal(s.calls.length, 1, 'the adapter reached the provider spawn');
  assert.match(outcome.error.message, /did not answer/);
  assert.doesNotMatch(outcome.error.message, /confirmed exhaustion/i);
});
