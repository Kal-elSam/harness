// Correction batch after the Codex cross-review of da4056085..b057038fa (five blockers). Each test failed on b057038fa.
import test from 'node:test';
import assert from 'node:assert/strict';
import { matrixWorld, BUILDER_TEAM, runCore, V1 } from './helpers.js';
import { guardActiveCheckouts } from '../core-hook-t0/guard.js';
import { drive, agentEvent, reviewPrompt, negotiated, directivesOf, ran, assertDenied } from './live/support.js';

guardActiveCheckouts();

// L1: a native Claude subagent with no valid directive is the X7 denial (it fails closed), not a launch unchanged.
const assertX7Denied = (out, index, message = '') => assertDenied(out, index, 'CONTAINMENT_UNVERIFIED', 'X7', message);

test('1. a declared Reviewer that the core classified admission-bound is still a task-marked reviewer when the next route read fails (OD-C1)', async () => {
  const w = await matrixWorld('cr-1');
  await w.writer('codex', 'sol');
  const event = agentEvent('team-reviewer-codex', { prompt: reviewPrompt() });
  const out = drive(w, { events: [event, event], faults: [{ sub: 'route', nth: 2, mode: 'timeout' }] });
  assert.equal(directivesOf(out)[0].row, 'P12');
  assert.equal(directivesOf(out)[0].identity.admissionBound, true);
  assertDenied(out, 1, 'ADMISSION_UNAVAILABLE', 'X2');
  assert.equal(ran(out, 'record-launch').length, 1, 'the denied launch wrote nothing');
});

test('1b. the retained state binds to task and agent, restricts only, and expires with the core stamp', async () => {
  const w = await matrixWorld('cr-1b');
  await w.writer('codex', 'sol');
  const first = agentEvent('team-reviewer-codex', { prompt: reviewPrompt() });
  const otherTask = agentEvent('team-reviewer-codex', { prompt: reviewPrompt('ghost-task') });
  const otherAgent = agentEvent('team-builder', { prompt: reviewPrompt() });
  const out = drive(w, { events: [first, otherTask, otherAgent, { op: 'clock', offsetMs: 6 * 60_000 }, first],
    faults: [2, 3, 4].map(nth => ({ sub: 'route', nth, mode: 'timeout' })) });
  assertX7Denied(out, 1, 'another task:');
  assertX7Denied(out, 2, 'another agent:');
  assertX7Denied(out, 3, 'after the core TTL:');
});

test('2. the first directive of a session is checked against the core-reported project key: a foreign directive authorizes nothing', async () => {
  const w = await matrixWorld('cr-2', { team: BUILDER_TEAM });
  const event = agentEvent('team-builder');
  const out = drive(w, { events: [event], faults: [{ sub: 'route', nth: 1, mode: 'mutate', name: 'other-project' }] });
  assertX7Denied(out, 0, 'foreign project on first observation:');
});

test('2b. when the core cannot report the project key, no directive is accepted for the binding; with it, one status query per session', async () => {
  const w = await matrixWorld('cr-2b', { team: BUILDER_TEAM });
  const event = agentEvent('team-builder');
  const broken = drive(w, { events: [event], faults: [{ sub: 'status', mode: 'crash' }] });
  assertX7Denied(broken, 0, 'no project key:');
  const ok = drive(await matrixWorld('cr-2b-ok', { team: BUILDER_TEAM }), { events: [event, event] });
  assert.equal(ran(ok, 'admission').length, 1, 'the key is asked once per session');
  assert.equal(ok.launches.length, 2);
  assert.notDeepEqual(ok.launches[0], event, 'a valid directive for this project is applied');
});

test('3. a schema-valid body edit that breaks the directive\'s own evidence is invalid: target model changed to opus', async () => {
  const w = await matrixWorld('cr-3', { team: BUILDER_TEAM });
  await w.exhaust('codex', 'sol'); // the real target is claude/sonnet
  const event = agentEvent('team-builder');
  const out = drive(w, { events: [event], faults: [{ sub: 'route', nth: 1, mode: 'mutate', name: 'target-model-opus' }] });
  assert.equal(directivesOf(out)[0].target.model, 'sonnet');
  assertX7Denied(out, 0, 'tampered model:');
  assert.ok(!out.launches.some(l => l.model === 'opus'));
});

test('4. freshness is rechecked after the reply: a directive that expired while the reply was in flight authorizes nothing', async () => {
  const w = await matrixWorld('cr-4', { team: BUILDER_TEAM });
  const event = agentEvent('team-builder');
  const out = drive(w, { events: [event], faults: [{ sub: 'route', nth: 1, mode: 'advance', ms: 6 * 60_000 }] });
  assertX7Denied(out, 0, 'expired during the reply:');
});

test('5. --launch-protocol is accepted only where it means something: admission status, route and exec', async () => {
  const w = await matrixWorld('cr-5', { team: BUILDER_TEAM });
  for (const argv of [['team', 'admission', 'disable', '--json'], ['team', 'admission', 'enable'], ['team', 'show', '--json'], ['team', 'providers', '--json']]) {
    const ranOne = runCore(w.dirs, [...argv, '--cwd', w.dirs.project, '--launch-protocol', 'kairo.launch-directive/v9']);
    assert.notEqual(ranOne.status, 0, argv.join(' '));
    assert.match(ranOne.stdout + ranOne.stderr, /Unknown option/, argv.join(' '));
  }
  const status = runCore(w.dirs, ['team', 'admission', 'status', '--json', '--cwd', w.dirs.project, '--launch-protocol', 'kairo.launch-directive/v9']);
  assert.notEqual(status.status, 0);
  assert.match(status.stderr + status.stdout, /Unsupported launch protocol/);
  assert.equal(runCore(w.dirs, ['team', 'admission', 'status', '--json', '--cwd', w.dirs.project, '--launch-protocol', V1]).status, 0);
});
