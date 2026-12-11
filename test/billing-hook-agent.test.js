// Correction batch of slice 1 (odd/tasks/model-intelligence-design.md, L8), driven through the UNMODIFIED kairo-router hook and the real
// core (test/core-hook/live): "Agent nativo con model: fable: Bloquear si está gobernado por Kairo". The hook only relays the core's
// verdict (kairo team check-agent); the core resolves the effective model and applies the central billing policy. No model runs: the
// host launch is a recorder.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { matrixWorld } from './core-hook/helpers.js';
import { guardActiveCheckouts } from './core-hook-t0/guard.js';
import { drive, agentEvent, ran } from './core-hook/live/support.js';
import { SESSION_ID } from './core-hook/live/drive.js';

guardActiveCheckouts();

async function world(label, { agentModel = null } = {}) {
  const w = await matrixWorld(label);
  await mkdir(join(w.dirs.home, '.claude', 'agents'), { recursive: true });
  // A model-less launch inherits the parent message's model: drive() writes an included one (DEFAULT_PARENT_MODEL).
  await writeFile(join(w.dirs.home, '.claude', 'agents', 'kairo-builder.md'),
    `---\nname: kairo-builder\ndescription: Registered by the test world\n${agentModel ? `model: ${agentModel}\n` : ''}---\nFixture agent.\n`);
  return w;
}
const outcomeOf = out => out.outcomes.filter(o => !o.op)[0];

test('hook: an Agent launch with an explicit Fable model is denied by billing, whatever its case, and nothing reaches the host', async () => {
  for (const model of ['fable', 'FABLE', 'claude-fable-5-2']) {
    const w = await world(`bh-explicit-${model.toLowerCase()}`);
    const out = drive(w, { events: [agentEvent('kairo-builder', { model })] });
    const outcome = outcomeOf(out);
    assert.equal(outcome.launchedOnHost, 0, model);
    assert.match(outcome.denied ?? '', /Kairo billing denied this launch: .*blocked by billing/, model);
    assert.deepEqual(out.launches, [], `${model}: no launch, and no other model in its place`);
    assert.ok(ran(out, 'check-agent').some(argv => argv.includes('--model') && argv[argv.indexOf('--model') + 1] === model), 'the hook hands the explicit model to the core');
  }
});

test('hook: an included explicit model and a model-less launch still reach the host', async () => {
  const w = await world('bh-included');
  const out = drive(w, { events: [agentEvent('kairo-builder', { model: 'sonnet' }), agentEvent('kairo-builder')] });
  for (const outcome of out.outcomes.filter(o => !o.op)) {
    assert.equal(outcome.denied ?? null, null);
    assert.equal(outcome.launchedOnHost, 1);
  }
});

test('hook: an agent whose own definition names Fable is denied when the launch would run that definition unchanged', async () => {
  const w = await world('bh-frontmatter', { agentModel: 'claude-fable-5-1' });
  const out = drive(w, { events: [agentEvent('kairo-builder')] });
  assert.equal(outcomeOf(out).launchedOnHost, 0);
  assert.match(outcomeOf(out).denied ?? '', /claude-fable-5-1 is blocked by billing/);
});

// L12 changed this expectation: the model-less launch used to keep the fail-open legacy path; the owner closed it ("Kairo no disponible:
// Bloquear"), so both launches are denied. L10 ("Enforce now") then moved a native Claude subagent to the X7 contract (an admission denial
// that is not a billing decision); a kairo-* wrapper keeps the availability diagnostic of check-agent.
test('hook: with the core gate unavailable, a native launch that names a model and a model-less one are both denied through X7 (fail closed)', async () => {
  const w = await world('bh-unavailable');
  const core = join(w.dirs.root, 'failing-core.mjs');
  await writeFile(core, 'process.exit(1);\n');
  const out = drive(w, { kairoBin: core, events: [agentEvent('kairo-builder', { model: 'sonnet' }), agentEvent('kairo-builder')] });
  const [named, bare] = out.outcomes.filter(o => !o.op);
  for (const outcome of [named, bare]) {
    assert.equal(outcome.launchedOnHost, 0);
    assert.match(outcome.denied ?? '', /^Kairo admission denied this launch \(CONTAINMENT_UNVERIFIED, X7\): .*\[transport_error: route exited 1\]$/s);
    assert.doesNotMatch(outcome.denied ?? '', /billing/i, 'an availability denial is not a billing decision');
  }
  assert.deepEqual(out.launches, []);
});

test('hook: with the core gate unavailable, a kairo-* wrapper launch that names a model and a model-less one are both denied with the availability diagnostic (fail closed)', async () => {
  const w = await world('bh-unavailable-wrapper');
  await w.registerAgents('kairo-codex');
  const core = join(w.dirs.root, 'failing-core.mjs');
  await writeFile(core, 'process.exit(1);\n');
  const out = drive(w, { kairoBin: core, events: [agentEvent('kairo-codex', { model: 'sonnet' }), agentEvent('kairo-codex')] });
  const [named, bare] = out.outcomes.filter(o => !o.op);
  for (const outcome of [named, bare]) {
    assert.equal(outcome.launchedOnHost, 0);
    // S12 (supersedes MA2 F5): with no readable contract state the scope of the wrapper launch cannot be resolved, so the transport row denies it (X3) before the
    // availability check runs; it used to keep the launch (X7 keep) and be denied by the check-agent diagnostic. Still denied, still not a billing decision.
    assert.match(outcome.denied ?? '', /^Kairo admission denied this launch \(ADMISSION_STATE_UNKNOWN, X3\): .*Fix: run `kairo team admission status --json`/s);
    assert.doesNotMatch(outcome.denied ?? '', /billing/i, 'an availability denial is not a billing decision');
  }
  assert.deepEqual(out.launches, []);
});

// ---- Second correction batch (L10): bypasses the independent recheck reproduced through the real hook and core. ----

async function bareWorld(label, { settingsModel = 'sonnet', agents = {} } = {}) {
  const w = await matrixWorld(label);
  await mkdir(join(w.dirs.home, '.claude', 'agents'), { recursive: true });
  await writeFile(join(w.dirs.home, '.claude', 'settings.json'), JSON.stringify({ model: settingsModel }));
  for (const [name, text] of Object.entries(agents)) await writeFile(join(w.dirs.home, '.claude', 'agents', `${name}.md`), text);
  return w;
}
const enforcementOff = { launchProtocol: true, enforceAgents: false };
const outcomesOf = out => out.outcomes.filter(o => !o.op);
const deniedForBilling = (outcome, pattern = /blocked by billing/) => outcome.launchedOnHost === 0 && pattern.test(outcome.denied ?? '');

test('hook: a gentle-ai actor with a blocked explicit or definition model is denied by billing; its routing stays untouched', async () => {
  const w = await bareWorld('bh-gentle', { agents: { 'jd-judge-a': '---\nname: jd-judge-a\nmodel: claude-fable-5-1\n---\nJudge.\n' } });
  const out = drive(w, { events: [agentEvent('review-risk', { model: 'fable' }), agentEvent('jd-judge-a'), agentEvent('review-refuter', { model: 'sonnet' })] });
  const [explicit, definition, included] = outcomesOf(out);
  assert.ok(deniedForBilling(explicit, /fable is blocked by billing/), JSON.stringify(explicit));
  assert.ok(deniedForBilling(definition, /claude-fable-5-1 is blocked by billing/), JSON.stringify(definition));
  assert.equal(included.denied ?? null, null);
  assert.equal(included.launchedOnHost, 1);
  assert.deepEqual(out.launches, [agentEvent('review-refuter', { model: 'sonnet' })], 'an included gentle launch reaches the host unchanged');
  assert.deepEqual(ran(out, 'record-launch'), [], 'no ledger row for a gentle actor');
  assert.deepEqual(out.runs.filter(argv => argv[2] === 'route' && !argv.includes('--launch-protocol')), [], 'no legacy route read for a gentle actor');
});

test('hook: a model-less gentle-ai actor follows the inherited-model rule', async () => {
  // L11: the inherited model is the parent message's, never the settings model (here an included settings model under a Fable parent).
  const w = await bareWorld('bh-gentle-inherit', { settingsModel: 'sonnet' });
  const out = drive(w, { events: [agentEvent('review-risk')], parentModel: 'claude-fable-5-2' });
  assert.ok(deniedForBilling(outcomesOf(out)[0]), JSON.stringify(outcomesOf(out)[0]));
});

test('hook: Claude Code helper agents are gated on their explicit model', async () => {
  const w = await bareWorld('bh-helpers');
  const out = drive(w, { events: [agentEvent('claude-code-guide', { model: 'fable' }), agentEvent('statusline-setup', { model: 'fable' }), agentEvent('claude-code-guide')] });
  const [guide, status, plain] = outcomesOf(out);
  assert.ok(deniedForBilling(guide), JSON.stringify(guide));
  assert.ok(deniedForBilling(status), JSON.stringify(status));
  assert.equal(plain.launchedOnHost, 1, 'a helper without an explicit or definition model runs its own built-in model');
});

test('hook: with enforceAgents false billing still runs: no subagent_type, a definition model and an inherited model are gated', async () => {
  const noName = await bareWorld('bh-off-noname');
  const a = drive(noName, { options: enforcementOff, events: [{ tool: 'Agent', description: 'w', prompt: 'p', model: 'fable' }] });
  assert.ok(deniedForBilling(outcomesOf(a)[0]), JSON.stringify(outcomesOf(a)[0]));
  const definition = await bareWorld('bh-off-def', { agents: { 'kairo-builder': '---\nname: kairo-builder\nmodel: claude-fable-5-1\n---\nx\n' } });
  const b = drive(definition, { options: enforcementOff, events: [agentEvent('kairo-builder')] });
  assert.ok(deniedForBilling(outcomesOf(b)[0]), JSON.stringify(outcomesOf(b)[0]));
  const inherited = await bareWorld('bh-off-inherit', { agents: { 'kairo-builder': '---\nname: kairo-builder\n---\nx\n' } });
  const c = drive(inherited, { options: enforcementOff, events: [agentEvent('kairo-builder')], parentModel: 'claude-fable-5-2' });
  assert.ok(deniedForBilling(outcomesOf(c)[0]), JSON.stringify(outcomesOf(c)[0]));
  // Name enforcement stays off: an unregistered agent with an included model still launches.
  const off = await bareWorld('bh-off-name');
  const d = drive(off, { options: enforcementOff, events: [agentEvent('not-registered-agent', { model: 'sonnet' })] });
  assert.equal(outcomesOf(d)[0].denied ?? null, null);
  assert.equal(outcomesOf(d)[0].launchedOnHost, 1);
});

test('hook: a definition model written on the line after model: is read, never treated as inherited', async () => {
  for (const text of ['---\nname: kairo-builder\nmodel:\n  fable\n---\nx\n', '---\nname: kairo-builder\nmodel: >-\n  claude-fable-5-1\n---\nx\n', '---\nname: kairo-builder\nmodel:\n---\nx\n']) {
    const w = await bareWorld('bh-yaml', { agents: { 'kairo-builder': text } });
    const out = drive(w, { events: [agentEvent('kairo-builder')] });
    assert.ok(deniedForBilling(outcomesOf(out)[0]), `${JSON.stringify(text)}: ${JSON.stringify(outcomesOf(out)[0])}`);
  }
});

// ---- Slice 1 continuation, Unit B (L11): the inherited model is read from the exact parent message of the Agent call ----

test('hook: the check-agent call names the session, its transcript and the tool_use id of the launch', async () => {
  const w = await bareWorld('bh-parent-args');
  const out = drive(w, { events: [agentEvent('review-risk', { tool_use_id: 'toolu_named_1' })] });
  const argv = ran(out, 'check-agent')[0];
  assert.equal(argv[argv.indexOf('--tool-use-id') + 1], 'toolu_named_1');
  assert.equal(argv[argv.indexOf('--session-id') + 1], SESSION_ID);
  assert.match(argv[argv.indexOf('--transcript-path') + 1] ?? '', /\.claude\/projects\/.+\.jsonl$/);
  assert.deepEqual(out.launches.map(launch => Object.hasOwn(launch, 'tool_use_id')), [false], 'the recorder sees the tool input');
});

test('hook: a model-less launch under an included parent message launches even when the settings name Fable', async () => {
  const w = await bareWorld('bh-parent-wins', { settingsModel: 'fable', agents: { 'kairo-builder': '---\nname: kairo-builder\n---\nx\n' } });
  const out = drive(w, { events: [agentEvent('review-risk'), agentEvent('kairo-builder')] });
  for (const outcome of outcomesOf(out)) assert.deepEqual([outcome.denied ?? null, outcome.launchedOnHost], [null, 1], JSON.stringify(outcome));
});

test('hook: without a session transcript a model-less launch is denied; an explicit included model still launches', async () => {
  const w = await bareWorld('bh-no-transcript');
  const out = drive(w, { parentModel: null, events: [agentEvent('review-risk'), agentEvent('review-refuter', { model: 'sonnet' })] });
  const [inherited, explicit] = outcomesOf(out);
  assert.equal(inherited.launchedOnHost, 0);
  assert.match(inherited.denied ?? '', /Kairo billing denied this launch: .*the Agent tool call id was not given/);
  assert.deepEqual([explicit.denied ?? null, explicit.launchedOnHost], [null, 1]);
});

test('hook: the denial of an inherited Fable parent names the requested, resolved and served models and the transcript version', async () => {
  const w = await bareWorld('bh-parent-names');
  const out = drive(w, { events: [agentEvent('review-risk')], parentModel: 'claude-fable-5-2' });
  const [outcome] = outcomesOf(out);
  assert.equal(outcome.launchedOnHost, 0);
  assert.match(outcome.denied ?? '', /requested: none; resolved: claude-fable-5-2; served: claude-fable-5-2; parent message msg_\w+, transcript version 2\.1\.332/);
});

// ---- Owner decision L12: no fail-open. "Si Kairo está caído, excede el timeout, devuelve una respuesta inválida o no puede verificar el
// modelo efectivo, bloquear la ejecución gobernada." Every governed Agent launch without a usable check-agent verdict is denied, with a
// diagnostic that tells an availability block apart from a billing block. ----

const UNAVAILABLE = [
  ['timeout', [{ sub: 'check-agent', mode: 'timeout' }], /did not answer within/],
  ['kairo missing', [{ sub: 'check-agent', mode: 'missing' }], /could not be started.*kairo.*PATH/],
  ['malformed answer', [{ sub: 'check-agent', mode: 'raw', name: 'garbage' }], /no valid verdict/],
  ['answer without a boolean allowed', [{ sub: 'check-agent', mode: 'raw', name: 'array' }], /no valid verdict/],
  ['nonzero exit', [{ sub: 'check-agent', mode: 'crash' }], /exited with code 137/],
  ['older core', [{ sub: 'check-agent', mode: 'old-core', option: '--session-id' }], /does not support.*update the Kairo core/],
];
const availabilityBlock = /^Kairo is unavailable, so this Agent launch was blocked \(not a billing decision\)/;

for (const [name, faults, cause] of UNAVAILABLE) {
  test(`hook (L12): ${name} denies a model-less launch, whatever its parent model, with an availability diagnostic`, async () => {
    for (const parentModel of ['claude-fable-5-2', 'claude-sonnet-5-5']) {
      const w = await bareWorld(`bh-l12-${name.replace(/\W+/g, '-')}`);
      const out = drive(w, { events: [agentEvent('review-risk'), agentEvent('claude-code-guide', { model: 'sonnet' })], faults, parentModel });
      for (const outcome of outcomesOf(out)) {
        assert.equal(outcome.launchedOnHost, 0, `${name}, parent ${parentModel}: ${JSON.stringify(outcome)}`);
        assert.match(outcome.denied ?? '', availabilityBlock, `${name}, parent ${parentModel}`);
        assert.match(outcome.denied ?? '', cause, `${name}: the cause is named`);
        assert.doesNotMatch(outcome.denied ?? '', /Kairo billing denied/, 'an availability block never reads as a billing block');
      }
      assert.deepEqual(out.launches, [], 'nothing reaches the host, and nothing is launched in its place');
      assert.equal(ran(out, 'check-agent').filter(argv => !argv.includes('--session-id')).length, 0, 'no retry that drops the parent flags');
    }
  });
}

test('hook (L12): with a working core a Fable parent is a billing block, never an availability one; an allowed parent launches', async () => {
  const w = await bareWorld('bh-l12-working');
  const fable = outcomesOf(drive(w, { events: [agentEvent('review-risk')], parentModel: 'claude-fable-5-2' }))[0];
  assert.equal(fable.launchedOnHost, 0);
  assert.match(fable.denied ?? '', /^Kairo billing denied this launch: .*requested: none; resolved: claude-fable-5-2; served: claude-fable-5-2/);
  assert.doesNotMatch(fable.denied ?? '', /unavailable/);
  const allowed = outcomesOf(drive(w, { events: [agentEvent('review-risk')], parentModel: 'claude-sonnet-5-5' }))[0];
  assert.deepEqual([allowed.denied ?? null, allowed.launchedOnHost], [null, 1]);
});
