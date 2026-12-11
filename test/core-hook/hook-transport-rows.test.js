// Rows X1 to X7 and the malformed, expired, other-attempt and tampered directive cases, through the real core and the real hook.
// Faulty answers are produced by mutating or replacing the REAL core answer of one numbered route call, so a tampered directive
// still carries the attempt id this hook generated: the hook must reject it for what is wrong with it, not for a stale id.
import test from 'node:test';
import assert from 'node:assert/strict';
import { matrixWorld, BUILDER_TEAM, ACTIVE, V1 } from './helpers.js';
import { guardActiveCheckouts } from '../core-hook-t0/guard.js';
import { drive, agentEvent, reviewPrompt, negotiated, routeArgvs, directivesOf, ran, assertLaunchedUnchanged, assertDenied, assertNoAccounting } from './live/support.js';

guardActiveCheckouts();

const TIMEOUT = [{ sub: 'route', nth: 1, mode: 'timeout' }];
const timeoutOn = nth => [{ sub: 'route', nth, mode: 'timeout' }];
const ENABLED_NO_RECORD = { ...ACTIVE, activation: undefined };
const DISABLED = { schema: 'kairo.admission-contract/v1', contract: 1, enabled: false };
const reviewer = agentEvent('review-risk', { prompt: reviewPrompt() });
const builder = agentEvent('team-builder');
const builderCodex = agentEvent('team-builder-codex');
// L1: row X7 fails closed for a native Claude subagent (see x7-fail-closed.test.js): with no directive it is denied, never launched unchanged.
const assertX7Denied = (out, index, message = '') => assertDenied(out, index, 'CONTAINMENT_UNVERIFIED', 'X7', message);
const noLegacyRoute = out => assert.equal(routeArgvs(out).length, negotiated(out).length, 'no legacy route read happened');

// ---- X1 to X7, one file/cache/channel situation each
test('X1: a disabled contract keeps the legacy launch for a task-marked reviewer, whatever the channel did', async () => {
  const w = await matrixWorld('x1');
  await w.setContract(DISABLED);
  const out = drive(w, { events: [reviewer], faults: TIMEOUT });
  assertLaunchedUnchanged(out, 0, reviewer);
  assert.ok(ran(out, 'admission').length >= 1, 'stage 1 read the contract state');
});

// L7 (F2): X1 is the legacy route for a wrapper or a gentle-ai actor. A native Claude subagent never takes it: with a failed channel next to a disabled contract it meets the closed
// rows, so the cached restriction is kept (X6) instead of being dropped by the disablement.
test('X1 precedes X6 for a wrapper: a valid, current disablement drops a cached restriction', async () => {
  const w = await matrixWorld('x1-k', { team: BUILDER_TEAM });
  await w.registerAgents('kairo-codex');
  await w.exhaust('codex', 'sol');
  const wrapper = agentEvent('kairo-codex');
  const out = drive(w, { events: [wrapper, { op: 'write', path: w.contractPath, content: DISABLED }, wrapper], faults: timeoutOn(2) });
  const launches = out.outcomes.filter(o => !o.op);
  assertDenied(out, 0, 'WAIT_FOR_AVAILABLE_PROVIDER', 'P16', 'the first launch had a directive: the exhausted provider has no alternative for the wrapper itself');
  // L47: the disablement still drops the cached restriction (X1 precedes X6: the denial is not WAIT_FOR_AVAILABLE_PROVIDER), but the wrapper then meets the inactive contract and is denied
  // before dispatch with `handover_unavailable` instead of launching on the legacy route.
  assert.match(launches[1].denied, /^Launch denied \(handover_unavailable\): kairo-codex runs only a task hand-over/, 'the second launch is denied by the inactive contract, not by the cached restriction');
  assert.doesNotMatch(launches[1].denied, /WAIT_FOR_AVAILABLE_PROVIDER/);
  assert.equal(launches[1].launchedOnHost, 0, 'the wrapper is not launched');
});

test('X1 does not drop a cached restriction for a native Claude subagent: the second launch is denied (X6), never launched on the legacy route', async () => {
  const w = await matrixWorld('x1-k-native', { team: BUILDER_TEAM });
  await w.exhaust('codex', 'sol');
  const out = drive(w, { events: [builderCodex, { op: 'write', path: w.contractPath, content: DISABLED }, builderCodex], faults: timeoutOn(2) });
  const launches = out.outcomes.filter(o => !o.op);
  assert.equal(launches[0].denied, null, 'the first launch had a valid directive');
  assertDenied(out, 1, 'WAIT_FOR_AVAILABLE_PROVIDER', 'X6');
  noLegacyRoute(out);
});

test('X2: task-marked reviewer, contract effective, no directive: denied ADMISSION_UNAVAILABLE, never claiming the core evaluated the task', async () => {
  const w = await matrixWorld('x2');
  const out = drive(w, { events: [reviewer], faults: TIMEOUT });
  assertDenied(out, 0, 'ADMISSION_UNAVAILABLE', 'X2');
  assert.match(out.outcomes[0].denied, /not evaluated/);
  noLegacyRoute(out);
});

test('X3: task-marked reviewer and a corrupt contract file: denied ADMISSION_STATE_UNKNOWN; corrupt is never disabled', async () => {
  const w = await matrixWorld('x3');
  await w.setContract('{broken');
  const out = drive(w, { events: [reviewer, builder] });
  assertDenied(out, 0, 'ADMISSION_STATE_UNKNOWN', 'X3');
  assertX7Denied(out, 1, 'a native Builder (not task-marked reviewer) in a corrupt state fails closed:');
  assert.equal(directivesOf(out)[0].state, 'contract_corrupt');
});

test('X4: task-marked reviewer, contract file gone but a current cached directive: denied ADMISSION_STATE_UNKNOWN', async () => {
  const w = await matrixWorld('x4');
  const out = drive(w, { events: [reviewer, { op: 'rm', path: w.contractPath }, reviewer], faults: timeoutOn(2) });
  assert.equal(directivesOf(out)[0].row, 'P12g', 'the first launch got a valid directive and cached it');
  assertDenied(out, 1, 'ADMISSION_STATE_UNKNOWN', 'X4');
});

test('X5: task-marked reviewer, file enabled but not effective, with a current cached directive: denied (conflict)', async () => {
  const w = await matrixWorld('x5');
  const out = drive(w, { events: [reviewer, { op: 'write', path: w.contractPath, content: ENABLED_NO_RECORD }, reviewer], faults: timeoutOn(2) });
  assertDenied(out, 1, 'ADMISSION_STATE_UNKNOWN', 'X5');
});

test('X6: a known confirmed restriction on the original provider denies and never redirects, even for a Builder', async () => {
  const w = await matrixWorld('x6', { team: BUILDER_TEAM });
  await w.exhaust('codex', 'sol');
  const out = drive(w, { events: [builderCodex, builderCodex], faults: timeoutOn(2) });
  assert.equal(directivesOf(out)[0].restrictions.confirmed[0].provider, 'codex');
  assertDenied(out, 1, 'WAIT_FOR_AVAILABLE_PROVIDER', 'X6');
  assert.equal(out.launches.length, 1, 'only the first launch (redirected away from codex) reached the host');
  assert.ok(!out.launches.some(l => /kairo-model: sol/.test(l.prompt ?? '')), 'codex was never launched');
});

test('X7: a native Builder, effective contract, no directive: denied (fails closed), no accounting, reason reported', async () => {
  const w = await matrixWorld('x7', { team: BUILDER_TEAM });
  const out = drive(w, { events: [builder], faults: TIMEOUT });
  assertX7Denied(out, 0);
  assert.match(out.outcomes[0].denied, /cannot be shown to keep the restrictions of its role/);
  assertNoAccounting(out);
  noLegacyRoute(out);
});

for (const [name, setup, between] of [
  ['S5 configured only (enabled, no activation record)', w => w.setContract(ENABLED_NO_RECORD), []],
  ['S7 no evidence (no file, no cache)', async () => {}, 'rm'],
]) test(`X7: a task-marked reviewer in ${name} keeps the launch unchanged`, async () => {
  const w = await matrixWorld('x7-tr');
  await setup(w);
  const events = between === 'rm' ? [{ op: 'rm', path: w.contractPath }, reviewer] : [reviewer];
  const out = drive(w, { events, faults: TIMEOUT });
  assertLaunchedUnchanged(out, 0, reviewer);
  assertNoAccounting(out);
});

// ---- cache bindings
test('a cached restriction from another session never restricts', async () => {
  const w = await matrixWorld('cache-session', { team: BUILDER_TEAM });
  await w.exhaust('codex', 'sol');
  const out = drive(w, { events: [builderCodex, { op: 'session' }, builderCodex], faults: timeoutOn(2) });
  assertX7Denied(out, 1, 'new session (not the cached restriction, X6):');
});

test('an expired cached restriction and an expired cached directive restrict nothing', async () => {
  const w = await matrixWorld('cache-expired', { team: BUILDER_TEAM });
  await w.exhaust('codex', 'sol');
  const k = drive(w, { events: [builderCodex, { op: 'clock', offsetMs: 6 * 3600_000 }, builderCodex], faults: timeoutOn(2) });
  assertX7Denied(k, 1, 'cached restriction past its own expiry (X7, not X6):');
  const w2 = await matrixWorld('cache-expired-s5');
  const s5 = drive(w2, { events: [reviewer, { op: 'write', path: w2.contractPath, content: ENABLED_NO_RECORD }, { op: 'clock', offsetMs: 6 * 60_000 }, reviewer], faults: timeoutOn(2) });
  assertLaunchedUnchanged(s5, 1, reviewer, 'cached directive past the expiry the core stamped (S5, not S4):');
});

test('a directive for another project is rejected once the session has a bound project', async () => {
  const w = await matrixWorld('cache-project');
  const out = drive(w, { events: [reviewer, reviewer], faults: [{ sub: 'route', nth: 2, mode: 'mutate', name: 'other-project' }] });
  assert.equal(directivesOf(out)[0].row, 'P12g');
  assertDenied(out, 1, 'ADMISSION_UNAVAILABLE', 'X2');
  assert.ok(out.launches.length === 1);
});

test('a cached restriction is not renewed by re-reading: the hook sends the core expiry back unchanged', async () => {
  const w = await matrixWorld('cache-no-renew', { team: BUILDER_TEAM });
  await w.exhaust('codex', 'sol');
  const out = drive(w, { events: [builderCodex, { op: 'clock', offsetMs: 10 * 60_000 }, builderCodex, builderCodex] });
  const facts = negotiated(out).map(argv => JSON.parse(argv[argv.indexOf('--launch-facts') + 1]));
  const first = directivesOf(out)[0].restrictions.confirmed.find(r => r.provider === 'codex');
  const sent = facts.slice(1).flatMap(f => f.cachedRestrictions ?? []);
  assert.ok(sent.length >= 2, 'the cache is declared on later launches');
  assert.ok(sent.every(r => r.expiresAt === first.expiresAt), 'every re-declaration carries the core marker\'s own expiry');
});

// ---- malformed, expired, other-attempt and tampered directives never become permission
const MUTATIONS = [
  ['expired', { mode: 'mutate', name: 'expired' }], ['other attempt', { mode: 'mutate', name: 'other-attempt' }], ['other session', { mode: 'mutate', name: 'other-session' }],
  ['window longer than the protocol', { mode: 'mutate', name: 'long-window' }], ['no attempt stamp', { mode: 'mutate', name: 'no-attempt' }],
  ['credit on a row without credit', { mode: 'mutate', name: 'credit-on-keep' }], ['row that does not match the action', { mode: 'mutate', name: 'row-lie' }],
  ['unlisted combination', { mode: 'mutate', name: 'unlisted-combination' }], ['truncated', { mode: 'raw', name: 'truncate' }], ['garbage', { mode: 'raw', name: 'garbage' }],
  ['empty output', { mode: 'raw', name: 'empty' }], ['not an object', { mode: 'raw', name: 'array' }], ['unknown schema', { mode: 'raw', name: 'unknown-schema' }],
  ['crash (no reply)', { mode: 'crash' }],
];
for (const [name, fault] of MUTATIONS) {
  test(`bad answer, ${name}: a native Builder is denied (X7) with no accounting, a task-marked reviewer is denied (X2); neither is permission`, async () => {
    const w = await matrixWorld('bad-answer', { team: BUILDER_TEAM });
    const out = drive(w, { events: [builder, reviewer], faults: [{ sub: 'route', nth: 1, ...fault }, { sub: 'route', nth: 2, ...fault }] });
    assertX7Denied(out, 0, 'Builder:');
    assertDenied(out, 1, 'ADMISSION_UNAVAILABLE', 'X2', 'task-marked reviewer:');
    assertNoAccounting(out);
    noLegacyRoute(out);
    assert.equal(out.launches.length, 0);
  });
}

test('an envelope that names no negotiated version (H4) or answers another attempt is no directive: X7, never a return to legacy', async () => {
  for (const name of ['envelope-no-version', 'envelope-inactive-other-attempt']) {
    const w = await matrixWorld('bad-envelope', { team: BUILDER_TEAM });
    await w.setContract(ENABLED_NO_RECORD); // the real answer is a contract_inactive envelope
    const out = drive(w, { events: [builder], faults: [{ sub: 'route', nth: 1, mode: 'mutate', name }] });
    assert.equal(directivesOf(out)[0].state, 'contract_inactive', 'the real answer was an inactive envelope');
    assertX7Denied(out, 0, name);
    noLegacyRoute(out);
  }
});

test('H3, an envelope stating protocol_unsupported: older-core compatibility keeps the legacy launch for a wrapper; a native Claude subagent is denied (L7 F2)', async () => {
  const w = await matrixWorld('h3-envelope', { team: BUILDER_TEAM });
  await w.registerAgents('kairo-claude');
  const wrapper = agentEvent('kairo-claude');
  const legacy = drive(w, { events: [wrapper], faults: [{ sub: 'route', nth: 1, mode: 'raw', name: 'unsupported-envelope' }] });
  assert.equal(routeArgvs(legacy).length, 2, 'one negotiated read, then the legacy route read');
  assert.ok(routeArgvs(legacy)[1].includes('--admission-contract') && !routeArgvs(legacy)[1].includes('--launch-protocol'));
  assert.equal(legacy.outcomes[0].denied, null);
  assert.equal(legacy.outcomes[0].launchedOnHost, 1);
  const native = drive(await matrixWorld('h3-envelope-native', { team: BUILDER_TEAM }), { events: [builder], faults: [{ sub: 'route', nth: 1, mode: 'raw', name: 'unsupported-envelope' }] });
  assertX7Denied(native, 0, 'protocol_unsupported:');
  noLegacyRoute(native);
});

test('H6, a real contract_inactive envelope: the legacy route read runs and decides the launch', async () => {
  const w = await matrixWorld('h6', { team: BUILDER_TEAM });
  await w.setContract(DISABLED);
  const out = drive(w, { events: [builder] });
  assert.equal(directivesOf(out)[0].state, 'contract_inactive');
  assert.equal(routeArgvs(out).length, 2);
  assert.ok(!routeArgvs(out)[1].includes('--launch-protocol'));
  // L47: the legacy route decided the launch (the Builder goes to the kairo-codex wrapper), and an inactive contract denies that bridge before dispatch.
  assert.equal(out.launches.length, 0);
  assert.match(out.outcomes[0].denied, /^Launch denied \(handover_unavailable\): kairo-codex runs only a task hand-over/);
});
