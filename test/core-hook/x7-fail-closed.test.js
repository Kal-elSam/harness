// L1: row X7 fails closed for a native Claude subagent. With no valid directive the hook cannot prove a native Claude subagent keeps the
// restrictions of its role (write containment, independence, permissions), so it is denied with a remedy instead of launched unchanged.
// What is preserved: the kairo-* transport wrappers (team exec decides again), gentle-ai actors, X1 (a disabled contract is the legacy
// route) and every other row. A missing, malformed or expired snapshot never authorizes anything. Real core, real hook, scratch state.
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { matrixWorld, BUILDER_TEAM, WORKTREE } from './helpers.js';
import { guardActiveCheckouts } from '../core-hook-t0/guard.js';
import { drive, agentEvent, reviewPrompt, negotiated, routeArgvs, assertLaunchedUnchanged, assertDenied, assertNoAccounting } from './live/support.js';

guardActiveCheckouts();

const snapshotModule = await import(new URL('../../src/global/team/reviewer-snapshot.js', import.meta.url).href);
const hookSnapshot = await import(pathToFileURL(join(WORKTREE, 'integrations', 'claude-code', 'kairo-router', 'hooks', 'reviewer-snapshot.ts')).href);
const hookProtocol = await import(pathToFileURL(join(WORKTREE, 'integrations', 'claude-code', 'kairo-router', 'hooks', 'launch-protocol.ts')).href);

const DOWN = [{ sub: 'route', mode: 'down' }, { sub: 'status', mode: 'down' }];
const TIMEOUT = [{ sub: 'route', nth: 1, mode: 'timeout' }];
const DISABLED = { schema: 'kairo.admission-contract/v1', contract: 1, enabled: false };
const HOUR = 3600_000;
const noLegacyRoute = out => assert.equal(routeArgvs(out).length, negotiated(out).length, 'no legacy route read happened');

/** The launch was denied as X7 with the containment code and a remedy; nothing reached the host and nothing was recorded as a launch. */
function assertContainmentDenied(out, index = 0, message = '') {
  assertDenied(out, index, 'CONTAINMENT_UNVERIFIED', 'X7', message);
  const text = out.outcomes.filter(o => !o.op)[index].denied;
  assert.match(text, /cannot be shown to keep the restrictions/, `${message} says why`);
  assert.match(text, /Fix: launch it through its kairo-\* wrapper \(kairo-claude runs `kairo team exec` under srt\)/, `${message} gives the remedy`);
  assert.match(text, /Nothing was launched/);
  assert.equal(out.launches.length, 0, `${message} the host launch never happened`);
  assertNoAccounting(out, message);
  noLegacyRoute(out);
  assert.ok(out.traces.some(t => t.routingDecision?.kind === 'denied' && t.routingDecision?.code === 'CONTAINMENT_UNVERIFIED'), `${message} a denied trace was recorded`);
}

test('X7: a native Claude subagent is denied when the core is unreachable, whatever its name', async () => {
  for (const name of ['team-builder', 'team-explorer', 'team-test-runner', 'team-reviewer-codex', 'kairo-explorer', 'kairo-builder', 'general-purpose']) {
    const w = await matrixWorld('x7-down', { team: BUILDER_TEAM });
    assertContainmentDenied(drive(w, { events: [agentEvent(name)], faults: DOWN }), 0, `${name}:`);
  }
});

test('X7: the same denial when only the route answer is lost and the contract is effective, with and without a task marker', async () => {
  for (const event of [agentEvent('team-builder'), agentEvent('team-explorer', { prompt: reviewPrompt() })]) {
    const w = await matrixWorld('x7-timeout', { team: BUILDER_TEAM });
    assertContainmentDenied(drive(w, { events: [event], faults: TIMEOUT }), 0, `${event.subagent_type}:`);
  }
});

// S12 (supersedes MA2 F5): with the core unreachable (route and status both down) the contract state cannot be read (S2), so the scope of a kairo-* wrapper or a gentle-ai actor
// is unresolvable and the launch is denied (X3) instead of kept unchanged (the old degraded X7 keep). The X7 keep remains only for a contract that is not effective (S5, S7),
// and X1 (a disabled contract, a valid contract_inactive envelope) stays the legacy route.
test('S12: a kairo-* transport wrapper is denied (X3) when the core is unreachable and the scope cannot be resolved, with no accounting', async () => {
  for (const name of ['kairo-claude', 'kairo-codex', 'kairo-gemini', 'kairo-opencode-go']) {
    const w = await matrixWorld('x7-wrapper', { team: BUILDER_TEAM });
    await w.registerAgents(name);
    const out = drive(w, { events: [agentEvent(name)], faults: DOWN });
    assertDenied(out, 0, 'ADMISSION_STATE_UNKNOWN', 'X3', `${name}:`);
    assert.match(out.outcomes.filter(o => !o.op)[0].denied, /Fix: run `kairo team admission status --json`/, `${name}: remedy`);
    assert.equal(out.launches.length, 0, `${name}: the host launch never happened`);
    assertNoAccounting(out, `${name}:`);
  }
});

test('S12: a gentle-ai actor is denied (X3) when the scope cannot be resolved, and a kairo-* wrapper is denied before dispatch when the contract is disabled (X1, L47)', async () => {
  const w = await matrixWorld('x7-gentle');
  const gentleOut = drive(w, { events: [agentEvent('review-risk')], faults: DOWN });
  assertDenied(gentleOut, 0, 'ADMISSION_STATE_UNKNOWN', 'X3', 'gentle actor:');
  assert.equal(gentleOut.launches.length, 0);
  const legacy = await matrixWorld('x7-x1', { team: BUILDER_TEAM });
  await legacy.setContract(DISABLED);
  await legacy.registerAgents('kairo-claude');
  const wrapper = agentEvent('kairo-claude');
  const x1 = drive(legacy, { events: [wrapper], faults: TIMEOUT });
  // L47: an inactive contract is not UNGOVERNED; the wrapper runs only a hand-over, which exists only under an effective activation, so it is denied before dispatch with the activation command.
  assert.match(x1.outcomes[0].denied, /^Launch denied \(handover_unavailable\): kairo-claude runs only a task hand-over/, 'X1: a wrapper is denied before dispatch');
  assert.match(x1.outcomes[0].denied, /kairo team admission activate --hook-protocol kairo\.launch-directive\/v1/, 'X1: the denial names the activation command');
  assert.equal(x1.outcomes[0].launchedOnHost, 0, 'X1: a wrapper is not launched');
});

// ---- L7 F2: the legacy fallback never authorizes an unverified native launch -----------------------------------------------------------------------
// Every path without a valid directive reaches the same fail-closed decision for a native Claude subagent: an incompatible negotiation, an older core,
// a disabled contract read next to a failed route (X1), a timeout, a transport error and a malformed answer. Only a valid contract_inactive envelope is a
// legitimate legacy route. A kairo-* wrapper and a gentle-ai actor keep the legacy route they always had.
const ENABLED = null;
const CHANNEL_FAULTS = {
  'an incompatible negotiation (protocol_unsupported envelope)': [{ sub: 'route', nth: 1, mode: 'raw', name: 'unsupported-envelope' }],
  'an older core that does not know the negotiation flags': [{ sub: 'route', mode: 'old-core', option: '--launch-protocol' }],
  'a route timeout': TIMEOUT,
  'a transport error (the route process crashed)': [{ sub: 'route', nth: 1, mode: 'crash' }],
  'a malformed answer': [{ sub: 'route', nth: 1, mode: 'raw', name: 'garbage' }],
  'an unknown schema': [{ sub: 'route', nth: 1, mode: 'raw', name: 'unknown-schema' }],
};
for (const [contract, label] of [[ENABLED, 'an effective contract'], [DISABLED, 'a disabled contract (X1)']]) for (const [fault, faults] of Object.entries(CHANNEL_FAULTS)) {
  test(`F2: ${fault} with ${label} denies a native Claude subagent, whatever its role, and never launches it unchanged`, async () => {
    for (const name of ['team-explorer', 'team-test-runner', 'team-reviewer-codex', 'team-builder']) {
      const w = await matrixWorld('x7-f2', { team: BUILDER_TEAM });
      if (contract) await w.setContract(contract);
      const out = drive(w, { events: [agentEvent(name)], faults });
      assertContainmentDenied(out, 0, `${name}:`);
      assert.equal(out.toasts.some(text => /launching unchanged/.test(text)), false, `${name}: no "launching unchanged" notice`);
    }
  });
}

test('F2: the legacy route stays for gentle-ai actors on every failed channel; what the contract inactive envelope says (a valid, attempt-bound envelope) and a wrapper are denied before dispatch (L47)', async () => {
  const w = await matrixWorld('x7-f2-legacy', { team: BUILDER_TEAM });
  await w.setContract(DISABLED);
  const inactive = agentEvent('team-builder');
  const valid = drive(w, { events: [inactive] });
  // L47: the valid contract_inactive envelope still selects the legacy route, but that route is the bridge wrapper (kairo-codex), which is denied before dispatch while the contract is inactive.
  assert.match(valid.outcomes[0].denied, /^Launch denied \(handover_unavailable\): kairo-codex runs only a task hand-over/, 'the valid contract_inactive envelope reaches the legacy route, whose wrapper is denied');
  assert.equal(valid.outcomes[0].launchedOnHost, 0);
  for (const [fault, faults] of Object.entries(CHANNEL_FAULTS)) {
    const world = await matrixWorld('x7-f2-keep', { team: BUILDER_TEAM });
    await world.setContract(DISABLED);
    await world.registerAgents('kairo-claude');
    for (const name of ['kairo-claude', 'review-risk']) {
      const out = drive(world, { events: [agentEvent(name)], faults });
      if (name === 'kairo-claude') {
        // L47: the wrapper runs only a hand-over; with the contract inactive it is denied before dispatch on every channel, whatever the channel answered.
        assert.match(out.outcomes[0].denied, /^Launch denied \(handover_unavailable\): kairo-claude runs only a task hand-over/, `${name} / ${fault}: denied before dispatch`);
        assert.equal(out.outcomes[0].launchedOnHost, 0, `${name} / ${fault}: not launched`);
        continue;
      }
      assert.equal(out.outcomes[0].denied, null, `${name} / ${fault}: not denied`);
      assert.equal(out.outcomes[0].launchedOnHost, 1, `${name} / ${fault}: launched`);
    }
  }
});

test('X7 preserves the other rows: a known restriction is still X6 and a task-marked Reviewer is still X2 (not X7)', async () => {
  const w = await matrixWorld('x7-rows', { team: BUILDER_TEAM });
  await w.exhaust('codex', 'sol');
  const x6 = drive(w, { events: [agentEvent('team-builder-codex'), agentEvent('team-builder-codex')], faults: [{ sub: 'route', nth: 2, mode: 'timeout' }] });
  assertDenied(x6, 1, 'WAIT_FOR_AVAILABLE_PROVIDER', 'X6');
  const r = await matrixWorld('x7-x2');
  assertDenied(drive(r, { events: [agentEvent('review-risk', { prompt: reviewPrompt() })], faults: TIMEOUT }), 0, 'ADMISSION_UNAVAILABLE', 'X2');
});

// ---- the snapshot never authorizes anything -------------------------------------------------------------------------------------------------------
const snapshotFile = w => snapshotModule.reviewerSnapshotPath(w.dirs.harness);
const seed = w => {
  const answer = w.directive('team-reviewer-codex', { agent: 'team-reviewer-codex', originalProvider: 'claude', sessionId: 'seed', attemptId: 'attempt-seed-1', attemptKind: 'initial' });
  assert.equal(answer.status, 0, answer.stderr);
};
const native = agentEvent('team-explorer', { prompt: reviewPrompt() });

test('X7 + snapshot: a missing, malformed or wrong-schema snapshot denies a native subagent and never grants', async () => {
  const w = await matrixWorld('x7-snap-missing');
  assertContainmentDenied(drive(w, { events: [native], faults: DOWN }), 0, 'missing:');
  for (const [name, body] of Object.entries({ 'not JSON': '{broken', 'wrong schema': JSON.stringify({ schema: 'kairo.reviewer-snapshot/v9', entries: {} }), empty: '' })) {
    const world = await matrixWorld('x7-snap-bad');
    seed(world);
    await writeFile(snapshotFile(world), body);
    assertContainmentDenied(drive(world, { events: [native], faults: DOWN }), 0, `${name}:`);
  }
});

test('X7 + snapshot: an expired snapshot denies a native subagent (a current one for another agent does not authorize it either)', async () => {
  const w = await matrixWorld('x7-snap-expired');
  seed(w);
  // A current, effective snapshot that lists no such reviewer authorizes nothing for this agent: X7 denial, not a keep.
  assertContainmentDenied(drive(w, { events: [native], faults: DOWN }), 0, 'current snapshot, other agent:');
  const late = drive(w, { events: [{ op: 'clock', offsetMs: 24 * HOUR + 60_000 }, native], faults: DOWN });
  const outcome = late.outcomes.filter(o => !o.op)[0];
  assert.match(outcome.denied ?? '', /CONTAINMENT_UNVERIFIED, X7/);
  assert.equal(late.launches.length, 0);
  const entry = JSON.parse(await readFile(snapshotFile(w), 'utf8')).entries[w.projectKey];
  assert.equal(Date.parse(entry.expiresAt) - Date.parse(entry.issuedAt), 24 * HOUR, 'the hook never renews the snapshot');
});

test('X7 + snapshot: a current snapshot still denies a known Reviewer (XS, unchanged); it is a denial source only, never an authorization', async () => {
  const w = await matrixWorld('x7-snap-known');
  seed(w);
  assertDenied(drive(w, { events: [agentEvent('team-reviewer-codex', { prompt: reviewPrompt() })], faults: DOWN }), 0, 'ADMISSION_STATE_UNKNOWN', 'XS');
});

test('judgeSnapshot never grants: missing, unreadable, malformed and expired snapshots are incomplete coverage, never an allow', () => {
  const now = Date.now();
  for (const text of [undefined, null, 5, '', '{broken', '[]', JSON.stringify({ schema: 'kairo.reviewer-snapshot/v1', entries: {} })]) {
    const verdict = hookSnapshot.judgeSnapshot(text, { cwd: '/repo', agent: 'team-explorer', now });
    assert.equal(verdict.kind, 'incomplete', JSON.stringify(text));
    assert.equal(Object.keys(verdict).some(key => /allow|grant|authoriz/i.test(key)), false);
  }
});

test('stage2: only a native Claude subagent turns X7 into a denial; every other row and every wrapper keeps its previous result', () => {
  const { stage2, isNativeClaudeSubagent } = hookProtocol;
  assert.deepEqual(stage2('S5', false, false), { row: 'X7', action: 'keep', detail: 'no valid directive and nothing restricts this launch: launched unchanged, no credit' });
  const denied = stage2('S5', false, false, true);
  assert.deepEqual([denied.row, denied.action, denied.code], ['X7', 'deny', 'CONTAINMENT_UNVERIFIED']);
  // L7 (F2): X1 is the legacy route for a wrapper or a gentle-ai actor (native false); a native Claude subagent never takes it and meets the closed X7.
  assert.deepEqual([stage2('S1', false, false).row, stage2('S1', false, false).action], ['X1', 'keep'], 'X1 is unchanged for a non-native launch');
  const x1Native = stage2('S1', false, false, true);
  assert.deepEqual([x1Native.row, x1Native.action, x1Native.code], ['X7', 'deny', 'CONTAINMENT_UNVERIFIED']);
  assert.equal(stage2('S1', false, true, true).row, 'X6', 'a native launch with a known restriction in S1 is X6 (the disablement does not drop it for a native launch)');
  assert.deepEqual(stage2('S3', true, false, true), stage2('S3', true, false), 'X2 is unchanged');
  // S12: an unresolvable scope (S2, S3, S4, S6) is denied for a wrapper or a gentle-ai actor with no task marker too; S5 and S7 keep the X7 keep.
  for (const [state, row] of [['S2', 'X3'], ['S3', 'X2'], ['S6', 'X4'], ['S4', 'X5']]) assert.deepEqual([stage2(state, false, false).row, stage2(state, false, false).action], [row, 'deny'], state);
  for (const state of ['S5', 'S7']) assert.deepEqual([stage2(state, false, false).row, stage2(state, false, false).action], ['X7', 'keep'], state);
  assert.deepEqual(stage2('S5', false, true, true), stage2('S5', false, true), 'X6 is unchanged');
  for (const [name, gentle, expected] of [['team-builder', false, true], ['kairo-explorer', false, true], ['team-reviewer-codex', false, true], ['kairo-claude', false, false], ['kairo-codex', false, false],
    ['review-risk', true, false], ['', false, false], [undefined, false, false]]) assert.equal(isNativeClaudeSubagent(name, gentle), expected, String(name));
});
