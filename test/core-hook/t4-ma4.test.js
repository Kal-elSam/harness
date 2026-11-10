// MA4 (F9): auxiliary model prompts (quick-ask, Claude/Cursor entitlement probes, Cursor auth probe) stay outside decideLaunch, but must
// not spawn a provider with a confirmed current exhaustion marker in their resolvable scope. Real exported functions, injected spawn stub,
// scratch home and project, marker written with the existing ledger helper (matrixWorld.exhaust). No model runs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { matrixWorld } from './helpers.js';
import { guardActiveCheckouts } from '../core-hook-t0/guard.js';

guardActiveCheckouts();

const load = path => import(new URL(`../../src/global/${path}`, import.meta.url).href);
const { askProvider } = await load('intelligence/quick-ask.js');
const { probeClaudeModelEntitlement, ENTITLEMENT } = await load('observability/claude-model-entitlement.js');
const { probeCursorPoolAccess, CURSOR_ACCESS_STATUS } = await load('observability/cursor-entitlement.js');
const { probeCursorAuth } = await load('observability/cursor-auth.js');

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

const rows = [
  ['quick-ask claude', 'claude', 'claude', w => { const s = stub(); return { s, run: () => askProvider({ provider: 'claude', question: 'q', cwd: w.dirs.project, spawn: s.spawn, sourceEnv: envOf(w) }) }; },
    r => r.status === 'error' && /confirmed exhaustion/i.test(r.error)],
  ['quick-ask codex', 'codex', 'codex', w => { const s = stub(); return { s, run: () => askProvider({ provider: 'codex', question: 'q', cwd: w.dirs.project, spawn: s.spawn, sourceEnv: envOf(w) }) }; },
    r => r.status === 'error' && /confirmed exhaustion/i.test(r.error)],
  ['quick-ask cursor', 'cursor', 'cursor', w => { const s = stub(); return { s, run: () => askProvider({ provider: 'cursor', question: 'q', cwd: w.dirs.project, spawn: s.spawn, sourceEnv: envOf(w) }) }; },
    r => r.status === 'error' && /confirmed exhaustion/i.test(r.error)],
  ['quick-ask opencode-go', 'opencode-go', 'opencode-go', w => { const s = stub(); return { s, run: () => askProvider({ provider: 'opencode-go', question: 'q', model: 'glm', cwd: w.dirs.project, spawn: s.spawn, sourceEnv: envOf(w) }) }; },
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

test('no resolvable project scope (cwd outside any repository): previous behaviour, uncovered by design', async () => {
  const w = await matrixWorld('ma4-noscope');
  await w.exhaust('claude', 'm');
  const s = stub();
  await probeCursorAuth({ env: envOf(w), spawn: s.spawn });
  const c = stub();
  await probeClaudeModelEntitlement({ modelId: 'sonnet', cwd: w.dirs.tmp, env: envOf(w), spawn: c.spawn });
  assert.equal(s.calls.length, 1, 'cursor auth default cwd (tmpdir) has no scope');
  assert.equal(c.calls.length, 1, 'cwd outside a repository has no scope');
});
