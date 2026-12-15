// Official Team Readiness, L14: a stored approval goes stale when a declared limit of an authorized model changes (D-OD1, C8).
// Reviewer finding, verbatim: "P2 — src/global/team/official-team-approval.js:143–150 — Newly fingerprinted declared limits lack
// corresponding stale evaluation. Declaration changes leave existing approval valid. Compare relevant approved/current declarations during
// evaluation, require reapproval for material limit changes, and add stored-approval regression tests for effort/context drift. Preserve
// valid adaptation within unchanged limits."
// Owner (D-OD1): "Cambio de esfuerzo dentro de los límites autorizados: No" (no new approval).
// Offline: scratch HOME fixtures only; no provider CLI, no network, no inference.
import test from 'node:test';
import assert from 'node:assert/strict';
import { NOW, aa, scratch, seedWorld, serviceFor, terminalBenchFor } from './helpers/official-team-world.js';
import { runTeamCli } from '../src/global/team/team-cli.js';
import { appendUsageSamples } from '../src/global/observability/usage-samples.js';

/** One `kairo team ...` call through the public CLI entry on the seeded account world of `home`. */
async function team(home, world, options, { env = {} } = {}) {
  const lines = [];
  const previous = process.exitCode;
  process.exitCode = undefined;
  const result = await runTeamCli({ json: true, cwd: home, ...options }, {
    homeDir: home, log: (line) => lines.push(line), getService: async () => serviceFor(home, world.claude ?? []), now: () => NOW, env, userHome: home,
    resolveRoot: async () => home, defaultPresetEvidence: { officialSnapshots: [], independentSnapshots: terminalBenchFor(world) }
  });
  const exitCode = process.exitCode ?? 0;
  process.exitCode = previous;
  const text = lines.join('\n');
  return { result, exitCode, text, out: options.json === false ? null : JSON.parse(text) };
}

const SONNET_SNAPSHOT = 'claude-sonnet-8-3-20261001';
const SONNET_ALIAS = 'claude-sonnet-8-3';
const SONNET_KEY = `claude::${SONNET_ALIAS}`;
// The reviewer's world: the Builder seat is the alias, its snapshot declares efforts high, max and a 200000 context window.
const declaredWorld = ({ efforts = ['high', 'max'], contextWindow = 200000 } = {}) => ({
  claude: [SONNET_ALIAS, 'claude-opus-8-2', 'claude-haiku-8-1'],
  codex: ['gpt-c1', 'gpt-c2', 'gpt-c3'],
  aaModels: [aa(SONNET_ALIAS, 95), aa('claude-opus-8-2', 70), aa('claude-haiku-8-1', 68), aa('gpt-c1', 60), aa('gpt-c2', 58), aa('gpt-c3', 56)],
  published: { entries: [{ id: SONNET_SNAPSHOT, alias: SONNET_ALIAS, displayName: 'Claude Sonnet 8.3', efforts, defaultEffort: efforts.at(-1), contextWindow }], lifecycle: [] }
});

/** A scratch home with the official team approved under `world` (preview, then `--yes --fingerprint`). */
async function approvedHome(t, world) {
  const home = await scratch(t, 'kairo-declared-limits-');
  await seedWorld(home, world);
  const shown = (await team(home, world, { teamAction: 'default', defaultAction: 'approve' })).out;
  const confirmed = await team(home, world, { teamAction: 'default', defaultAction: 'approve', yes: true, fingerprint: shown.approvalFingerprint });
  assert.equal(confirmed.exitCode, 0, JSON.stringify(confirmed.out));
  return { home, shown };
}

const declaredEvents = (approval) => (approval.staleEvents ?? []).filter((event) => event.event === 'declared_limits_changed');

test('L14: a stored approval goes stale when the declared efforts of an authorized model change (high, max to high)', async (t) => {
  const { home } = await approvedHome(t, declaredWorld());
  const drifted = declaredWorld({ efforts: ['high'] });
  await seedWorld(home, drifted);
  const { out } = await team(home, drifted, { teamAction: 'default' });
  assert.equal(out.seats.find((seat) => seat.role === 'Builder').physicalKey, SONNET_KEY, 'the same model still holds the Builder seat');
  assert.equal(out.approval.state, 'stale', JSON.stringify(out.approval));
  const events = declaredEvents(out.approval);
  assert.equal(events.length, 1, JSON.stringify(out.approval.staleEvents));
  assert.equal(events[0].physicalKey, SONNET_KEY);
  assert.deepEqual(events[0].changes, { efforts: { approved: ['high', 'max'], current: ['high'] } });
  assert.match(events[0].detail, new RegExp(`${SONNET_KEY}: declared efforts high, max changed to high`));
  assert.equal(out.authorization.granted, false);
  const text = (await team(home, drifted, { teamAction: 'default', json: false, details: true })).text;
  assert.match(text, /^approval: stale \(declared_limits_changed\)/m, text);
});

test('L14: a stored approval goes stale when the declared context window of an authorized model changes (200000 to 1000000)', async (t) => {
  const { home } = await approvedHome(t, declaredWorld());
  const drifted = declaredWorld({ contextWindow: 1000000 });
  await seedWorld(home, drifted);
  const { out } = await team(home, drifted, { teamAction: 'default' });
  assert.equal(out.approval.state, 'stale', JSON.stringify(out.approval));
  const events = declaredEvents(out.approval);
  assert.equal(events.length, 1, JSON.stringify(out.approval.staleEvents));
  assert.equal(events[0].physicalKey, SONNET_KEY);
  assert.deepEqual(events[0].changes, { contextWindow: { approved: 200000, current: 1000000 } });
  assert.match(events[0].detail, new RegExp(`${SONNET_KEY}: declared context window 200000 changed to 1000000`));
  // team show with the official team selected shows the same stale event.
  await team(home, drifted, { teamAction: 'use', useTarget: 'default', global: true });
  const shown = await team(home, drifted, { teamAction: 'show' });
  assert.equal(shown.exitCode, 0, JSON.stringify(shown.out));
  assert.equal(shown.out.officialTeam.approval.state, 'stale');
  assert.deepEqual(declaredEvents(shown.out.officialTeam.approval), events);
  const text = (await team(home, drifted, { teamAction: 'show', json: false })).text;
  assert.match(text, /^approval: stale \(declared_limits_changed\)/m, text);
});

test('L14 (D-OD1): an effort chosen within unchanged declared limits keeps the stored approval valid', async (t) => {
  const world = declaredWorld({ efforts: ['low', 'medium', 'high', 'max'] });
  const { home } = await approvedHome(t, world);
  const approvedEffort = (await team(home, world, { teamAction: 'default' })).out.seats.find((seat) => seat.role === 'Builder').configuration.effort;
  // A tight Claude quota moves the Builder effort within its declared low, medium, high, max; the declarations themselves are unchanged.
  // D1 re-pin (2026-12-07): the Builder quota exception is gone, so a tight quota on Claude alone moves the Builder to the more
  // efficient Codex seat. Both providers are tight here: the Builder seat stays and only its effort moves within the declared limits.
  await appendUsageSamples(home, 'claude', { status: 'measured', windows: [
    { label: 'Current session', usedPercent: 80, remainingPercent: 20, resetsAt: new Date(NOW + 3 * 3_600_000).toISOString() },
    { label: 'Current week (all models)', usedPercent: 80, remainingPercent: 20, resetsAt: new Date(NOW + 4 * 86_400_000).toISOString() }] }, { now: () => NOW - 60_000 });
  await appendUsageSamples(home, 'codex', { status: 'measured', windows: [
    { label: 'Current session', usedPercent: 80, remainingPercent: 20, resetsAt: new Date(NOW + 3 * 3_600_000).toISOString() },
    { label: 'Current week (all models)', usedPercent: 80, remainingPercent: 20, resetsAt: new Date(NOW + 4 * 86_400_000).toISOString() }] }, { now: () => NOW - 60_000 });
  const { out } = await team(home, world, { teamAction: 'default' });
  const builder = out.seats.find((seat) => seat.role === 'Builder');
  assert.equal(builder.physicalKey, SONNET_KEY);
  assert.notEqual(builder.configuration.effort, approvedEffort, 'the effort moved (the fixture discriminates)');
  assert.ok(['low', 'medium', 'high', 'max'].includes(builder.configuration.effort), builder.configuration.effort);
  assert.equal(out.approval.state, 'valid', JSON.stringify(out.approval));
  assert.equal(out.approval.compositionChanged, true);
  assert.deepEqual(out.approval.staleEvents, []);
});
