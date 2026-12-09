// Official Team Readiness T9 (G1, C4): `kairo team default --json` composes the nine official roles through the shared selector
// (buildAiTeam via the bootstrap), never hides a role, labels each seat recommended, provisional or unavailable with the existing
// evidence rules, carries the native agent of each seat or no_native_agent, keeps at most two roles per physical model and keeps
// review independent of the Builder provider. Frontier Authority, Execution Coordinator and Delivery Coordinator are not seats (D-A1).
// Offline: scratch HOME fixtures only (test/helpers/official-team-world.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { aa, runDefault } from './helpers/official-team-world.js';
import { BOOTSTRAP_RESPONSIBILITIES } from '../src/global/team/default-team-bootstrap.js';
import { OFFICIAL_SEAT_ROLES } from '../src/global/team/native-agent-map.js';
import { ROLE_REGISTRY } from '../src/global/intelligence/role-registry.js';

const NINE = ['Technical Lead', 'Explorer', 'Builder', 'Documenter', 'Quality Lead', 'Test Repro Runner', 'Reviewer', 'Security Reviewer', 'Deliverer'];
const NOT_SEATS = ['Frontier Authority', 'Execution Coordinator', 'Delivery Coordinator'];
const TIERS = new Set(['recommended', 'provisional', 'unavailable']);

// Two providers, three models each: enough capacity for nine roles under the two-roles-per-model cap, with clear evidence gaps.
const WORLD = {
  claude: ['claude-haiku-8-1', 'claude-opus-8-2', 'claude-sonnet-8-3'],
  codex: ['gpt-c1', 'gpt-c2', 'gpt-c3'],
  aaModels: [aa('claude-haiku-8-1', 80), aa('claude-opus-8-2', 79), aa('claude-sonnet-8-3', 74), aa('gpt-c1', 60), aa('gpt-c2', 58), aa('gpt-c3', 56)]
};

test('the bootstrap responsibilities are the nine official seats, by registry name', () => {
  assert.deepEqual([...BOOTSTRAP_RESPONSIBILITIES].sort(), [...NINE].sort());
  assert.deepEqual([...BOOTSTRAP_RESPONSIBILITIES].sort(), [...OFFICIAL_SEAT_ROLES].sort());
  for (const role of NOT_SEATS) assert.equal(BOOTSTRAP_RESPONSIBILITIES.includes(role), false, `${role} is not an official seat`);
  assert.equal(BOOTSTRAP_RESPONSIBILITIES.includes('Test Runner'), false, 'the legacy id is not used');
});

test('kairo team default --json returns exactly the nine roles, each seated or unavailable with a reason, never hidden', async (t) => {
  const out = await runDefault(t, WORLD);
  assert.ok(Array.isArray(out.seats), 'a seats section lists every official role');
  assert.deepEqual(out.seats.map((seat) => seat.role).sort(), [...NINE].sort());
  for (const role of NOT_SEATS) assert.equal(out.seats.some((seat) => seat.role === role), false, role);
  for (const seat of out.seats) {
    assert.ok(TIERS.has(seat.tier), `${seat.role}: tier ${seat.tier}`);
    if (seat.available) {
      assert.notEqual(seat.tier, 'unavailable');
      assert.ok(seat.provider && seat.modelId, `${seat.role} names its seat`);
    } else {
      assert.equal(seat.tier, 'unavailable');
      assert.equal(seat.provider, null);
      assert.equal(seat.modelId, null);
      assert.ok(typeof seat.reason === 'string' && seat.reason, `${seat.role} says why it is unavailable`);
    }
  }
  // The physical tier of each seat is the section the existing evidence rules put it in: nothing is promoted by the nine-role view.
  // L8: the seat tier itself is the qualification of its seated configuration, so it is recommended only when both levels qualify.
  for (const seat of out.seats) {
    const listed = ['recommended', 'provisional', 'unavailable'].filter((section) => out[section].some((entry) => entry.role === seat.role));
    assert.deepEqual(listed, [seat.available ? seat.physicalTier : 'unavailable'], `${seat.role} is in exactly its own section`);
    if (seat.available) assert.equal(seat.tier, seat.physicalTier === 'recommended' && seat.configuration.tier === 'qualified' ? 'recommended' : 'provisional', seat.role);
  }
  assert.deepEqual(out.launchability.map((row) => row.role).sort(), [...NINE].sort());
});

test('every seat carries its native agent or no_native_agent', async (t) => {
  const out = await runDefault(t, WORLD);
  for (const seat of out.seats) {
    assert.ok(seat.nativeAgent && typeof seat.nativeAgent === 'object', `${seat.role} has a nativeAgent entry`);
    if (seat.nativeAgent.agent) assert.equal(seat.nativeAgent.reasonCode, null);
    else assert.equal(seat.nativeAgent.reasonCode, seat.available ? 'no_native_agent' : 'no_seat', `${seat.role}: ${JSON.stringify(seat.nativeAgent)}`);
    for (const provider of ['claude', 'codex']) {
      const entry = seat.nativeAgentCoverage[provider];
      assert.ok(entry.nativeAgent || entry.reasonCode === 'no_native_agent', `${seat.role} on ${provider}`);
    }
  }
  const builder = out.seats.find((seat) => seat.role === 'Builder');
  assert.ok(builder.available, 'the Builder is seated in this world');
  assert.equal(builder.nativeAgent.agent, builder.provider === 'claude' ? 'team-builder' : 'team-builder-codex');
  const explorer = out.seats.find((seat) => seat.role === 'Explorer');
  if (explorer.available) assert.equal(explorer.nativeAgent.reasonCode, 'no_native_agent', 'Explorer has no native agent (T5)');
});

test('at most two roles per physical model, and review stays independent of the Builder provider', async (t) => {
  const out = await runDefault(t, WORLD);
  const held = out.seats.filter((seat) => seat.available);
  assert.ok(held.length >= 3, `the world seats several roles (${held.length})`);
  const counts = new Map();
  for (const seat of held) counts.set(`${seat.provider}::${seat.modelId}`, (counts.get(`${seat.provider}::${seat.modelId}`) ?? 0) + 1);
  for (const [model, count] of counts) assert.ok(count <= 2, `${model} holds ${count} roles`);
  const builder = held.find((seat) => seat.role === 'Builder');
  for (const seat of held.filter((entry) => ROLE_REGISTRY[entry.role]?.independentReview === true)) {
    assert.notEqual(seat.provider, builder.provider, `${seat.role} is independent of the Builder provider`);
  }
});

test('a world too small for nine roles shows the missing roles as unavailable with a reason, never a third role on one model', async (t) => {
  const out = await runDefault(t, { claude: ['claude-haiku-8-1'], codex: ['gpt-c1'], aaModels: [aa('claude-haiku-8-1', 80), aa('gpt-c1', 60)] });
  assert.equal(out.seats.length, 9);
  const held = out.seats.filter((seat) => seat.available);
  assert.ok(held.length <= 4, `two models hold at most four roles (${held.length})`);
  const unavailable = out.seats.filter((seat) => !seat.available);
  assert.ok(unavailable.length >= 5);
  for (const seat of unavailable) {
    assert.ok(out.unavailable.some((entry) => entry.role === seat.role && entry.reason), `${seat.role} is listed unavailable with a reason`);
  }
});

test('recommended needs qualifying evidence for the role: nine rows never mean nine qualified candidates', async (t) => {
  const out = await runDefault(t, WORLD);
  const roles = out.capabilityEvidence.roles ?? {};
  for (const seat of out.seats.filter((entry) => entry.tier === 'recommended')) {
    assert.ok((roles[seat.role]?.meetingThreshold ?? 0) > 0, `${seat.role} is recommended only with a candidate meeting the evidence threshold`);
    assert.equal(seat.evidence?.tier, 'recommended');
  }
  for (const seat of out.seats.filter((entry) => entry.tier === 'provisional')) assert.equal(seat.routable, false);
});

test('no model id appears in the preset or bootstrap source', async () => {
  for (const file of ['src/global/team/default-preset.js', 'src/global/team/default-team-bootstrap.js']) {
    const source = await readFile(file, 'utf8');
    assert.doesNotMatch(source, /\b(?:claude-(?:opus|sonnet|haiku|fable)-\d|gpt-\d|o\d-(?:mini|pro))/i, `${file} names no model`);
  }
});
