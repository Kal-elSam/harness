// T2 acceptance rows (S113), integrated core -> hook -> simulated launch. The real bin/kairo.js answers every `kairo` process the
// hook runs (scratch HOME, HARNESS_HOME and TMPDIR); register.ts is loaded unmodified through the T0 resolver and a host stub; the
// host launch is a recorder, so no model ever runs. Each test asserts the EFFECTIVE launch, not only the directive received.
import test from 'node:test';
import assert from 'node:assert/strict';
import { matrixWorld, BUILDER_TEAM, SOL, ACTIVE } from './helpers.js';
import { guardActiveCheckouts } from '../core-hook-t0/guard.js';
import { drive, agentEvent, reviewPrompt, negotiated, routeArgvs, factsOf, directivesOf, ran, assertLaunchedUnchanged, assertDenied, assertNoAccounting, handedTask } from './live/support.js';

guardActiveCheckouts();

const EXHAUSTED = { result: { content: "ERROR: You've hit your usage limit. Try again later", isError: true } };
const PROVIDER_ERROR = { result: { content: 'Internal server error', isError: true } };

test('valid current directive: applied exactly once, with one negotiated query and no second query', async () => {
  const w = await matrixWorld('acc-valid', { team: BUILDER_TEAM });
  const event = agentEvent('team-builder');
  const out = drive(w, { events: [event] });
  const [directive] = directivesOf(out);
  assert.equal(directive.row, 'P14');
  // Effective launch: exactly the core's target (codex/sol through the transport wrapper), one host launch.
  assert.deepEqual({ provider: directive.target.provider, model: directive.target.model, agent: directive.target.agent }, { provider: 'codex', model: 'sol', agent: null });
  assert.equal(out.launches.length, 1);
  assert.equal(out.launches[0].subagent_type, 'kairo-codex');
  const attempt = factsOf(negotiated(out)[0]).attemptId;
  // L2 U1 (S10 R1): the hook hands the task over as data, so two reference lines follow the route lines and the launched prompt carries NO task text; the hand-over bytes are
  // the role and execution id lines followed by the task unchanged.
  assert.match(out.launches[0].prompt, /kairo-effort: medium\nkairo-task-file: \/[^\n]+\nkairo-task-sha256: [0-9a-f]{64}\nkairo-role: Builder/);
  assert.equal(out.launches[0].prompt.replace(/kairo-task-file: [^\n]+\nkairo-task-sha256: [0-9a-f]{64}\n/, ''), `kairo-model: sol\nkairo-provider: codex\nkairo-effort: medium\nkairo-role: Builder\nKairo-Execution-Id: ${attempt}\n`);
  assert.equal(handedTask(out.launches[0]), `kairo-role: Builder\nKairo-Execution-Id: ${attempt}\n${event.prompt}`);
  // One negotiated query, no legacy route read, no status query: a valid complete directive needs nothing else.
  assert.equal(negotiated(out).length, 1);
  assert.equal(routeArgvs(out).length, 1);
  assert.equal(ran(out, 'admission').length, 1, 'the project key is asked once, for the session, not per launch');
  // The directive is bound to this project, session and attempt: the facts the hook sent are what the core stamped.
  const facts = factsOf(negotiated(out)[0]);
  assert.equal(directive.stamps.attemptId, facts.attemptId);
  assert.equal(directive.stamps.sessionId, facts.sessionId);
  assert.equal(directive.stamps.projectKey, w.projectKey);
  // The attempt id is the execution id of the launch the accounting recorded.
  assert.ok(ran(out, 'record-launch')[0].includes(facts.attemptId));
});

test('a directive is never reused: replaying the first answer for a second launch authorizes nothing and the native launch is the X7 denial', async () => {
  const w = await matrixWorld('acc-replay', { team: BUILDER_TEAM });
  const event = agentEvent('team-builder');
  const out = drive(w, { events: [event, event], faults: [{ sub: 'route', nth: 2, mode: 'replay', of: 1 }] });
  assert.equal(out.launches[0].subagent_type, 'kairo-codex', 'the first launch applied its directive');
  assertDenied(out, 1, 'CONTAINMENT_UNVERIFIED', 'X7', 'second launch (a replayed answer is no directive, and a native subagent without one fails closed):');
  const facts = negotiated(out).map(factsOf);
  assert.notEqual(facts[0].attemptId, facts[1].attemptId, 'every launch declares a new attempt');
  assert.match(out.outcomes[1].denied ?? '', /another attempt/, 'the reason the directive was refused is reported in the denial');
});

test('legacy decision sites do not run with a valid directive: no model verdict, no pacing downgrade, no excluded or exhausted rejection', async () => {
  const w = await matrixWorld('acc-no-legacy', { team: BUILDER_TEAM });
  // An explicit opus model on a Claude agent would run explicitModelVerdict and the pacing downgrade on the legacy path.
  const out = drive(w, { events: [agentEvent('team-builder', { model: 'opus' })] });
  const [directive] = directivesOf(out);
  assert.equal(directive.schema, 'kairo.launch-directive/v1');
  assert.equal(negotiated(out)[0] && factsOf(negotiated(out)[0]).model, 'opus', 'the explicit model is a declared fact');
  assert.equal(routeArgvs(out).length, 1, 'the hook asked once and never ran its own selection');
  assert.equal(ran(out, 'pacing').length, 0);
});

test('reviewer UNLINKED and qualified: redirected operationally, without credit', async () => {
  const w = await matrixWorld('acc-unlinked');
  const out = drive(w, { events: [agentEvent('team-reviewer-codex', { prompt: reviewPrompt('ghost-task') })] });
  const [directive] = directivesOf(out);
  assert.equal(directive.row, 'P14');
  assert.deepEqual(directive.credit, { selection: 'none', independence: 'none' });
  assert.equal(directive.traceClass, 'operational');
  assert.equal(directive.identity.state, 'unlinked');
  assert.equal(out.launches.length, 1);
  assert.deepEqual({ provider: directive.target.provider, model: directive.target.model, agent: directive.target.agent }, { provider: 'claude', model: 'sonnet', agent: null });
  // L1: the read-only Reviewer on Claude is contained, so it runs through kairo-claude (team exec under srt) instead of a native subagent.
  assert.equal(directive.target.containment, 'read-only');
  assert.equal(out.launches[0].subagent_type, 'kairo-claude', 'a contained redirect: the wrapper runs team exec under srt');
  assert.match(out.launches[0].prompt, /^kairo-model: sonnet$/m, 'effective launch is the core target');
  assert.equal('model' in out.launches[0], false);
});

test('linked Reviewer with the contract active: redirected to the independent provider with provisional credit only', async () => {
  const w = await matrixWorld('acc-linked');
  await w.writer('codex', 'sol');
  const out = drive(w, { events: [agentEvent('team-reviewer-codex', { prompt: reviewPrompt() })] });
  const [directive] = directivesOf(out);
  assert.equal(directive.row, 'P12');
  assert.equal(directive.credit.selection, 'provisional');
  assert.equal(out.launches.length, 1);
  // L1: the linked Reviewer on Claude is contained too (admission, credit and independence unchanged): it runs through kairo-claude under srt.
  assert.equal(directive.target.containment, 'read-only');
  assert.equal(out.launches[0].subagent_type, 'kairo-claude');
  assert.match(out.launches[0].prompt, /^kairo-model: sonnet$/m, 'effective launch is the core target');
  assert.match(handedTask(out.launches[0]), /^Kairo-Task-Id: /m, 'the task identity travels with the contained launch (in the hand-over bytes, never in the wrapper prompt)');
  assert.equal(ran(out, 'record-launch').length, 1);
});

for (const [name, setup, event, row, code] of [
  ['P12g: original eligible, never redirected, no credit', async () => {}, agentEvent('review-risk', { prompt: reviewPrompt() }), 'P12g', null],
  ['P4: not admission-bound, unchanged', async () => {}, agentEvent('jd-judge-a'), 'P4', null],
  ['P4: review-* actor with an UNLINKED task identity', async () => {}, agentEvent('review-resilience', { prompt: reviewPrompt('ghost-task') }), 'P4', null],
  ['P10: original provider is S5-excluded', async w => { await w.writer('claude', 'sonnet'); }, agentEvent('review-risk', { prompt: reviewPrompt() }), 'P10', 'WAIT_FOR_INDEPENDENT_REVIEW'],
  ['P3: original provider confirmed exhausted', async w => { await w.exhaust('claude', 'sonnet'); }, agentEvent('review-risk', { prompt: reviewPrompt() }), 'P3', 'WAIT_FOR_AVAILABLE_PROVIDER'],
]) test(`Gentle AI actor ${name}`, async () => {
  const w = await matrixWorld('acc-gentle');
  await setup(w);
  const out = drive(w, { events: [event] });
  const [directive] = directivesOf(out);
  assert.equal(directive.row, row);
  assert.deepEqual(directive.credit, { selection: 'none', independence: 'none' }, 'no credit, implicit or explicit');
  if (code) assertDenied(out, 0, code, row);
  else assertLaunchedUnchanged(out, 0, event);
  assert.equal(out.launches.length, code ? 0 : 1, 'a Gentle AI actor is never rewritten: it launches as written or not at all');
  assertNoAccounting(out);
});

test('Gentle AI actor: a redirect directive for it is not applicable and never rewrites the launch', async () => {
  const w = await matrixWorld('acc-gentle-redirect');
  const event = agentEvent('review-risk', { prompt: reviewPrompt() });
  const out = drive(w, { events: [event], faults: [{ sub: 'route', nth: 1, mode: 'mutate', name: 'gentle-redirect' }] });
  assert.equal(directivesOf(out)[0].row, 'P12g', 'the real answer was a keep');
  assert.equal(out.launches.length, 0, 'the tampered redirect did not launch anything');
  assertDenied(out, 0, 'ADMISSION_UNAVAILABLE', 'X2');
  assert.ok(!out.launches.some(l => l.subagent_type !== 'review-risk'));
});

test('confirmed exhausted provider does not come back through the handover', async () => {
  const w = await matrixWorld('acc-exhausted', { team: BUILDER_TEAM });
  await w.exhaust('codex', 'sol');
  const event = agentEvent('team-builder');
  const out = drive(w, { events: [event], results: [EXHAUSTED] });
  const answers = directivesOf(out);
  assert.equal(answers[0].row, 'P14');
  assert.equal(answers[0].target.provider, 'claude', 'codex is confirmed exhausted: the first target is claude');
  assert.equal(out.launches.length, 1, 'claude then stopped on quota; no replacement launches');
  assert.equal(answers[1].row, 'P16', 'the handover decision denies: both providers are restricted');
  assert.ok(!out.launches.some(l => /codex/.test(l.subagent_type ?? '') || /kairo-model: sol/.test(l.prompt ?? '')), 'codex never appears again');
  // Only negotiated reads: the hook never fell back to its own route read or candidate ordering.
  assert.equal(routeArgvs(out).length, negotiated(out).length);
  const handover = factsOf(negotiated(out)[1]);
  assert.equal(handover.attemptKind, 'handover');
  assert.equal(handover.handover.priorProvider, 'claude');
  assert.equal(handover.handover.failureCategory, 'capacity');
});

test('Builder handover is a new decision (attempt kind handover) and launches only the core target', async () => {
  const w = await matrixWorld('acc-builder-handover', { team: BUILDER_TEAM });
  const event = agentEvent('team-builder');
  const out = drive(w, { events: [event], results: [EXHAUSTED] });
  const answers = directivesOf(out);
  assert.equal(answers[0].target.provider, 'codex');
  assert.equal(answers[1].attempt.kind, 'handover');
  assert.equal(answers[1].target?.provider, 'claude', 'codex stopped on quota, so the core redirects the handover to claude');
  assert.equal(out.launches.length, 2);
  assert.equal(out.launches[1].model, 'sonnet');
  assert.match(out.launches[1].prompt, /Previous codex provider stopped on quota/);
  const [first, second] = negotiated(out).map(factsOf);
  assert.notEqual(first.attemptId, second.attemptId, 'the handover is its own attempt');
  assert.equal(second.handover.priorProvider, 'codex');
  assert.ok(ran(out, 'record-launch').some(argv => argv.includes(second.attemptId)), 'the replacement is accounted under its own attempt');
});

test('handover with a provider error and no different target keeps the original result', async () => {
  const w = await matrixWorld('acc-same-target', { team: BUILDER_TEAM, pools: { Builder: [SOL] } });
  const out = drive(w, { events: [agentEvent('team-builder')], results: [PROVIDER_ERROR] });
  assert.equal(out.launches.length, 1, 'the core offered the same target again: no replacement');
  assert.ok(out.toasts.some(text => /different launch target/.test(text)), out.toasts.join('|'));
});

test('Reviewer handover under an active contract: no automatic replacement; a manual relaunch is a new evaluation', async () => {
  const w = await matrixWorld('acc-reviewer-handover');
  await w.writer('codex', 'sol');
  const event = agentEvent('team-reviewer-codex', { prompt: reviewPrompt() });
  const out = drive(w, { events: [event, event], results: [PROVIDER_ERROR, undefined] });
  const answers = directivesOf(out);
  assert.equal(answers[1].attempt.kind, 'handover');
  assert.equal(answers[1].attempt.replacementAllowed, false, 'the core forbids an automatic replacement for a Reviewer');
  const launched = out.launches;
  assert.equal(launched.length, 2, 'one launch per event: the failed one has no automatic replacement, then the manual relaunch');
  assert.ok(!launched.some(l => /Previous .* provider/.test(l.prompt ?? '')), 'no handover prompt was ever launched');
  const kinds = negotiated(out).map(argv => factsOf(argv).attemptKind);
  assert.deepEqual(kinds, ['initial', 'handover', 'initial']);
  const ids = negotiated(out).map(argv => factsOf(argv).attemptId);
  assert.equal(new Set(ids).size, 3, 'the relaunch is a new evaluation with a new attempt id');
  assert.equal(answers[2].attempt.kind, 'initial');
});

test('Reviewer with the contract active and the core unreachable: OD-C1 denies, grants no credit and writes no accounting', async () => {
  for (const [label, faults, row, code] of [
    ['route times out, the contract is still readable', [{ sub: 'route', nth: 1, mode: 'timeout' }], 'X2', 'ADMISSION_UNAVAILABLE'],
    ['route crashes and the contract cannot be read either', [{ sub: 'route', nth: 1, mode: 'crash' }, { sub: 'status', mode: 'crash' }], 'X3', 'ADMISSION_STATE_UNKNOWN'],
  ]) {
    const w = await matrixWorld('acc-od-c1');
    await w.writer('codex', 'sol');
    const out = drive(w, { events: [agentEvent('review-risk', { prompt: reviewPrompt() })], faults });
    assertDenied(out, 0, code, row, label);
    assertNoAccounting(out, label);
    assert.ok(out.traces.some(t => t.routingDecision?.kind === 'denied'), `${label}: the denial is traced`);
    assert.ok(out.traces.every(t => !t.credit && t.routingDecision?.kind !== 'valid'), `${label}: no trace row confers evidence`);
  }
});

test('Reviewer named outside the gentle-ai set has no task-marked reviewer fact in the hook: with no directive it is not X2-denied (that is for task-marked reviewers) but, as a native subagent, fails closed in X7 and earns nothing', async () => {
  const w = await matrixWorld('acc-nonrr');
  await w.writer('codex', 'sol');
  const event = agentEvent('team-reviewer-codex', { prompt: reviewPrompt() });
  const out = drive(w, { events: [event], faults: [{ sub: 'route', nth: 1, mode: 'timeout' }] });
  assertDenied(out, 0, 'CONTAINMENT_UNVERIFIED', 'X7');
  assertNoAccounting(out);
});

test('S122: with no effective activation the hook still negotiates once; the core answers contract_inactive and the legacy route decides, with no status probe', async () => {
  const w = await matrixWorld('acc-default-off', { team: BUILDER_TEAM });
  await w.setContract({ ...ACTIVE, activation: undefined });
  const out = drive(w, { options: {}, events: [agentEvent('team-builder')] });
  assert.equal(negotiated(out).length, 1, 'one negotiated read, answered contract_inactive (configured_not_effective)');
  assert.equal(ran(out, 'admission').length, 0, 'no status probe');
  assert.equal(routeArgvs(out).length, 2, 'the negotiated read plus the legacy route that decides');
  assert.ok(routeArgvs(out).some(argv => argv.includes('--admission-contract')));
});
