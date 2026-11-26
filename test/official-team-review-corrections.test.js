// Official Team Readiness, independent review correction batch (L13). Three reviewer blockers, each reproduced through the public CLI
// entry exactly as reported, then pinned:
//   1. P1 published aliases bypassed generation exclusion: lifecycle metadata was indexed only by the dated snapshot id.
//   2. P2 alias configurations ignored the snapshot's declared efforts and context window, in the seat configuration and in the approval
//      scope, so a change of the declared efforts left the Approval Fingerprint unchanged.
//   3. P2 `kairo team show` with the official team selected and no project strategy returned no Master section (C6).
// The alias relation is the one published alias map (aliasEquivalenceFromPublished over the stored Anthropic pages); no second resolver.
// Offline: scratch HOME fixtures only; no provider CLI, no network, no inference.
import test from 'node:test';
import assert from 'node:assert/strict';
import { NOW, aa, scratch, seedWorld, serviceFor, terminalBenchFor } from './helpers/official-team-world.js';
import { runTeamCli } from '../src/global/team/team-cli.js';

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

async function seeded(t, world) {
  const home = await scratch(t, 'kairo-review-fix-');
  await seedWorld(home, world);
  return home;
}

const seatsOf = (out, modelId) => out.seats.filter((seat) => seat.available && seat.modelId === modelId).map((seat) => seat.role);

// ---------- Blocker 1: a published deprecation reaches the undated alias ----------

// The reviewer's world: the dated snapshot is published deprecated and the account catalog lists only its undated alias, which would
// otherwise lead Builder and Deliverer.
const HAIKU_SNAPSHOT = 'claude-haiku-4-5-20251001';
const HAIKU_ALIAS = 'claude-haiku-4-5';
const deprecatedAliasWorld = () => ({
  claude: [HAIKU_ALIAS, 'claude-opus-8-2', 'claude-sonnet-8-1'],
  codex: ['gpt-c1', 'gpt-c2', 'gpt-c3'],
  aaModels: [aa(HAIKU_ALIAS, 95), aa('claude-opus-8-2', 70), aa('claude-sonnet-8-1', 68), aa('gpt-c1', 60), aa('gpt-c2', 58), aa('gpt-c3', 56)],
  published: {
    entries: [{ id: HAIKU_SNAPSHOT, alias: HAIKU_ALIAS, displayName: 'Claude Haiku 4.5', lifecycleState: 'deprecated', replacement: 'claude-haiku-8-0' }],
    lifecycle: [{ id: HAIKU_SNAPSHOT, lifecycleState: 'deprecated', retirementDate: '2027-02-01', replacement: 'claude-haiku-8-0' }]
  }
});

test('blocker 1: a published deprecated snapshot excludes its undated alias from ordinary selection, with gate generation failed', async (t) => {
  const home = await seeded(t, deprecatedAliasWorld());
  const { out, exitCode } = await team(home, deprecatedAliasWorld(), { teamAction: 'default' });
  assert.equal(exitCode, 0);
  assert.deepEqual(seatsOf(out, HAIKU_ALIAS), [], `the alias holds no seat: ${JSON.stringify(seatsOf(out, HAIKU_ALIAS))}`);
  assert.equal([...out.recommended, ...out.provisional].some((seat) => seat.modelId === HAIKU_ALIAS), false);
  const entry = out.excluded.find((row) => row.gate === 'generation' && row.modelId === HAIKU_ALIAS);
  assert.ok(entry, `the alias stays visible as excluded: ${JSON.stringify(out.excluded)}`);
  assert.equal(entry.passed, false);
  assert.equal(entry.reason, 'generation_superseded');
  assert.equal(entry.supersession.basis, 'published_lifecycle');
  assert.equal(entry.supersession.state, 'deprecated');
  assert.equal(entry.supersession.replacement, 'claude-haiku-8-0');
  assert.equal(entry.supersession.aliasOf, HAIKU_SNAPSHOT, 'the lifecycle reached the alias through the published alias map');
  assert.match(entry.detail, new RegExp(HAIKU_SNAPSHOT));
  const candidate = out.candidates.find((row) => row.modelId === HAIKU_ALIAS);
  assert.equal(candidate.dimensions.eligible.gates.generation.ok, false, JSON.stringify(candidate.dimensions.eligible));
  // The Master section is ordinary selection too: it never names the deprecated alias for any host.
  for (const entryByHost of out.suggestedMasterOrchestrator.byHost) assert.notEqual(entryByHost.recommendation?.modelId, HAIKU_ALIAS, entryByHost.host);
});

test('blocker 1: team show (Master advisory) never names a published deprecated alias', async (t) => {
  const world = deprecatedAliasWorld();
  const home = await seeded(t, world);
  await team(home, world, { teamAction: 'use', useTarget: 'default', global: true });
  const { out, exitCode } = await team(home, world, { teamAction: 'show' }, { env: { CLAUDECODE: '1' } });
  assert.equal(exitCode, 0, JSON.stringify(out));
  const master = out.suggestedMasterOrchestrator;
  assert.ok(master?.model, JSON.stringify(out).slice(0, 600));
  assert.notEqual(master.model.modelId, HAIKU_ALIAS);
});

test('blocker 1 regression: a published alias whose snapshot is current stays seatable', async (t) => {
  const world = deprecatedAliasWorld();
  world.published = { entries: [{ id: HAIKU_SNAPSHOT, alias: HAIKU_ALIAS, displayName: 'Claude Haiku 4.5', lifecycleState: 'active' }], lifecycle: [] };
  const home = await seeded(t, world);
  const { out } = await team(home, world, { teamAction: 'default' });
  assert.equal(out.excluded.some((row) => row.gate === 'generation' && row.modelId === HAIKU_ALIAS), false, JSON.stringify(out.excluded));
  assert.ok(seatsOf(out, HAIKU_ALIAS).length > 0, 'the current alias competes and is seated');
});

// ---------- Blocker 2: the alias carries its snapshot's declared efforts and context window ----------

const SONNET_SNAPSHOT = 'claude-sonnet-8-3-20261001';
const SONNET_ALIAS = 'claude-sonnet-8-3';
const declaredAliasWorld = ({ efforts = ['high', 'max'], contextWindow = 200000 } = {}) => ({
  claude: [SONNET_ALIAS, 'claude-opus-8-2', 'claude-haiku-8-1'],
  codex: ['gpt-c1', 'gpt-c2', 'gpt-c3'],
  aaModels: [aa(SONNET_ALIAS, 95), aa('claude-opus-8-2', 70), aa('claude-haiku-8-1', 68), aa('gpt-c1', 60), aa('gpt-c2', 58), aa('gpt-c3', 56)],
  published: { entries: [{ id: SONNET_SNAPSHOT, alias: SONNET_ALIAS, displayName: 'Claude Sonnet 8.3', efforts, defaultEffort: efforts.at(-1), contextWindow }], lifecycle: [] }
});

test('blocker 2: an alias seat runs only at its snapshot\'s declared efforts and shows its declared context window', async (t) => {
  const world = declaredAliasWorld();
  const home = await seeded(t, world);
  const { out } = await team(home, world, { teamAction: 'default' });
  const builder = out.seats.find((seat) => seat.role === 'Builder');
  assert.equal(builder.modelId, SONNET_ALIAS, JSON.stringify(builder).slice(0, 300));
  assert.ok(['high', 'max'].includes(builder.configuration.effort), `unsupported effort ${builder.configuration.effort} (declared: high, max)`);
  assert.equal(builder.configuration.effortSource, 'model');
  const candidate = out.candidates.find((row) => row.modelId === SONNET_ALIAS);
  assert.deepEqual(candidate.efforts.listed, ['high', 'max']);
  assert.equal(candidate.efforts.aliasOf, SONNET_SNAPSHOT);
  assert.equal(candidate.contextWindow.value, 200000);
  assert.equal(candidate.contextWindow.label, 'declared');
  assert.equal(candidate.dimensions.published.state, true, 'the alias is published through its snapshot');
  // One configuration per declared effort, none unlisted (no low or medium).
  const efforts = candidate.configurations.map((row) => row.effort).filter(Boolean).sort();
  assert.deepEqual(efforts, ['high', 'max'], JSON.stringify(candidate.configurations.map((row) => row.configurationKey)));
});

test('blocker 2: the approval scope authorizes only the alias\'s declared efforts and records its declared limits', async (t) => {
  const world = declaredAliasWorld();
  const home = await seeded(t, world);
  const { out } = await team(home, world, { teamAction: 'default', defaultAction: 'approve' });
  assert.deepEqual(out.scope.efforts.Builder[`claude::${SONNET_ALIAS}`], ['high', 'max'], 'never the provider fallback low, medium, high');
  assert.deepEqual(out.scope.declared[`claude::${SONNET_ALIAS}`], { efforts: ['high', 'max'], contextWindow: 200000 });
});

test('blocker 2: changing the declared efforts or the context window of an approved model changes the Approval Fingerprint', async (t) => {
  const fingerprintOf = async (world) => {
    const home = await seeded(t, world);
    return (await team(home, world, { teamAction: 'default', defaultAction: 'approve' })).out.approvalFingerprint;
  };
  const base = await fingerprintOf(declaredAliasWorld());
  assert.equal(await fingerprintOf(declaredAliasWorld()), base, 'the same declarations give the same fingerprint');
  assert.notEqual(await fingerprintOf(declaredAliasWorld({ efforts: ['medium', 'high', 'max'] })), base, 'declared efforts are part of the approved scope');
  assert.notEqual(await fingerprintOf(declaredAliasWorld({ contextWindow: 1000000 })), base, 'the declared context window is part of the approved scope');
});

// ---------- Blocker 3: team show renders the official team's Master section without a project strategy ----------

const firstRunWorld = () => declaredAliasWorld();

test('blocker 3: team show with the official team selected globally and no project strategy shows the shared Master section', async (t) => {
  const world = firstRunWorld();
  const home = await seeded(t, world);
  await team(home, world, { teamAction: 'use', useTarget: 'default', global: true });
  for (const [host, env, provider] of [['claude-code', { CLAUDECODE: '1' }, 'claude'], ['codex', { CODEX_THREAD_ID: 'x' }, 'codex']]) {
    const fromDefault = (await team(home, world, { teamAction: 'default' }, { env })).out.suggestedMasterOrchestrator;
    const { out, exitCode } = await team(home, world, { teamAction: 'show' }, { env });
    assert.equal(exitCode, 0, JSON.stringify(out));
    assert.equal(out.strategyStatus, 'none');
    assert.ok(out.officialTeam, 'the official team in effect is shown');
    const master = out.suggestedMasterOrchestrator;
    assert.ok(master, `no Master section: ${JSON.stringify(Object.keys(out))}`);
    assert.equal(master.host, host);
    assert.equal(master.model?.adapterId, provider);
    assert.ok(master.recommendation.configurationKey.startsWith(`${provider}::`));
    assert.deepEqual(master.byHost.map((entry) => entry.host), ['claude-code', 'codex']);
    assert.equal(master.recommendedVsSession.sessionChanged, false);
    assert.deepEqual(master, fromDefault, `${host}: the same section team default renders`);
    const text = (await team(home, world, { teamAction: 'show', json: false }, { env })).text;
    assert.match(text, /Master Orchestrator suggestion \(advisory\): /, text);
    assert.match(text, /^Master for claude-code: /m);
    assert.match(text, /^Team in effect: official default team/m);
  }
  const unknown = (await team(home, world, { teamAction: 'show' })).out.suggestedMasterOrchestrator;
  assert.equal(unknown.model, null);
  assert.equal(unknown.reasonCode, 'host_unknown');
});
