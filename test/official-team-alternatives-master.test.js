// Official Team Readiness, deliverable 3: T12 (slice 13 minimum, dynamic alternatives compatible with the whole composition),
// T13 (G3, one shared Master section in `team default` and `team show`) and two carry-overs of deliverable 2 (the Reviewer
// ordering rule inside the composition search, the per-role rank position of each seat).
//
// Owner text: "Las alternativas deben ser compatibles con la composición completa. Respetar el máximo de dos roles por modelo
// físico, independencia de revisión y restricciones heredadas. Los niveles de esfuerzo no crean identidades físicas diferentes."
// "T13 debe utilizar el resultado final del ranking y la política generacional, no únicamente el filtro inicial de T6."
// Offline: scratch HOME fixtures only (test/helpers/official-team-world.js); no process, no network, no inference.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { aa, runDefault } from './helpers/official-team-world.js';
import { buildSynthetic } from './helpers/composition-priority-world.js';
import { runTeamCli } from '../src/global/team/team-cli.js';
import { formatDefaultPreset } from '../src/global/team/default-preset.js';
import { writeProjectStrategy } from '../src/global/team/project-strategy-store.js';
import { scoreAvailableModels } from '../src/global/intelligence/model-intelligence.js';
import { standardCandidates } from '../src/global/intelligence/standard-team.js';
import { currentRegistry } from '../src/global/intelligence/role-registry.js';

const PUBLISHED = { entries: [{ id: 'claude-opus-8-2', displayName: 'Claude Opus 8.2', efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'high', contextWindow: 1000000 }], lifecycle: [] };
const WORLD = {
  claude: ['claude-haiku-8-1', 'claude-opus-8-2', 'claude-sonnet-8-3'],
  codex: [{ id: 'gpt-c1', supportedReasoningEfforts: ['low', 'medium', 'high'], defaultReasoningEffort: 'medium', contextWindow: 400000 }, 'gpt-c2', 'gpt-c3'],
  aaModels: [aa('claude-haiku-8-1', 80), aa('claude-opus-8-2', 79), aa('claude-sonnet-8-3', 74), aa('gpt-c1', 60), aa('gpt-c2', 58), aa('gpt-c3', 56)],
  published: PUBLISHED
};
const seated = (out) => out.seats.filter((seat) => seat.available);
const physical = (provider, modelId) => `${provider}::${modelId}`;
const isBuilderRole = (role) => currentRegistry()[role]?.builder === true;
const isReviewRole = (role) => currentRegistry()[role]?.independentReview === true;

/** The whole composition with `role` substituted by `alternative`: every hard gate the composer enforces must still hold. */
function assertCompatible(out, role, alternative) {
  const team = seated(out).map((seat) => (seat.role === role ? { role, provider: alternative.provider, modelId: alternative.modelId } : seat));
  const load = new Map();
  for (const seat of team) load.set(physical(seat.provider, seat.modelId), (load.get(physical(seat.provider, seat.modelId)) ?? 0) + 1);
  for (const [key, count] of load) assert.ok(count <= 2, `${role} -> ${alternative.modelId}: ${key} would hold ${count} roles`);
  const builders = new Set(team.filter((seat) => isBuilderRole(seat.role)).map((seat) => seat.provider));
  assert.ok(builders.size <= 1, `${role} -> ${alternative.modelId}: Builders span ${[...builders]}`);
  for (const seat of team.filter((entry) => isReviewRole(entry.role))) {
    assert.ok(!builders.has(seat.provider), `${role} -> ${alternative.modelId}: ${seat.role} would share the Builder provider`);
  }
}

// ---------- T12: alternatives compatible with the whole composition ----------

test('T12: each seated role lists alternatives, each with a reason, and every one keeps the whole composition valid', async (t) => {
  const out = await runDefault(t, WORLD);
  const withAlternatives = seated(out).filter((seat) => Array.isArray(seat.alternatives) && seat.alternatives.length);
  assert.ok(withAlternatives.length > 0, JSON.stringify(seated(out).map((seat) => [seat.role, seat.alternatives])));
  for (const seat of seated(out)) {
    assert.ok(Array.isArray(seat.alternatives), `${seat.role} has an alternatives list`);
    assert.ok(Array.isArray(seat.blockedSubstitutions), `${seat.role} lists its blocked substitutions`);
    for (const alternative of seat.alternatives) {
      assert.equal(typeof alternative.reason, 'string');
      assert.ok(alternative.reason.length > 20, alternative.reason);
      assert.notEqual(physical(alternative.provider, alternative.modelId), physical(seat.provider, seat.modelId), 'the seated model is not its own alternative');
      assertCompatible(out, seat.role, alternative);
    }
  }
});

test('T12: a rejected substitution names its blocking cause from the composer (reviewer independence, model cap)', async (t) => {
  const out = await runDefault(t, WORLD);
  const reviewer = out.seats.find((seat) => seat.role === 'Reviewer');
  const builder = out.seats.find((seat) => seat.role === 'Builder');
  assert.ok(reviewer.available && builder.available);
  const onBuilderProvider = reviewer.blockedSubstitutions.filter((row) => row.provider === builder.provider);
  assert.ok(onBuilderProvider.length > 0, JSON.stringify(reviewer.blockedSubstitutions));
  for (const row of onBuilderProvider) {
    // The composer's own check order: the cap first, then provider independence (compositionBlockCause), after the eligibility gates.
    assert.ok(['model_cap', 'reviewer_independence', 'below_role_floor', 'evidence_gap', 'class_restriction', 'quota_exhausted'].includes(row.cause), JSON.stringify(row));
    assert.equal(typeof row.detail, 'string');
  }
  // D1 (2026-12-07): the efficient composition fills every Builder-provider model to the cap, so the Reviewer's own rows name the cap.
  // Independence is proven on the other side, never by the cap: a Builder substitution onto the Reviewer's provider, on a model that
  // still has room (fewer than two seats), is blocked by reviewer_independence.
  const load = new Map();
  for (const seat of seated(out)) load.set(physical(seat.provider, seat.modelId), (load.get(physical(seat.provider, seat.modelId)) ?? 0) + 1);
  const independence = builder.blockedSubstitutions.filter((row) => row.provider === reviewer.provider && row.cause === 'reviewer_independence');
  assert.ok(independence.length > 0, JSON.stringify(builder.blockedSubstitutions));
  for (const row of independence) {
    assert.ok((load.get(row.physicalKey) ?? 0) < 2, `${row.physicalKey} has room: independence, not the cap, blocks it`);
    assert.match(row.detail, /independ|Reviewer|provider/i, row.detail);
  }
  // Every blocked row of every seat carries a cause and a detail; none of them is also offered as an alternative.
  const causes = new Set();
  for (const seat of seated(out)) {
    for (const row of seat.blockedSubstitutions) {
      assert.ok(typeof row.cause === 'string' && row.cause, JSON.stringify(row));
      causes.add(row.cause);
      assert.ok(!seat.alternatives.some((alternative) => alternative.provider === row.provider && alternative.modelId === row.modelId), `${seat.role}: ${row.modelId} both offered and blocked`);
    }
  }
  assert.ok(causes.has('model_cap'), `some substitution is blocked by the two-roles-per-model cap: ${[...causes]}`);
});

test('T12: effort variants are one physical model for the cap (effort never creates another physical identity)', async (t) => {
  // gpt-c1-high is the high-effort spelling of gpt-c1: when gpt-c1 already holds two seats, gpt-c1-high is blocked by the cap.
  const out = await runDefault(t, { claude: ['claude-haiku-8-1'], codex: ['gpt-c1', 'gpt-c1-high'],
    aaModels: [aa('claude-haiku-8-1', 80), aa('gpt-c1', 60), aa('gpt-c1-high', 59)] });
  const load = new Map();
  for (const seat of seated(out)) load.set(seat.modelId.replace(/-high$/, ''), (load.get(seat.modelId.replace(/-high$/, '')) ?? 0) + 1);
  for (const [model, count] of load) assert.ok(count <= 2, `${model} family holds ${count} seats`);
  for (const seat of seated(out)) {
    const family = seat.modelId.replace(/-high$/, '');
    const others = seated(out).filter((peer) => peer.role !== seat.role && peer.modelId.replace(/-high$/, '') === 'gpt-c1').length;
    for (const alternative of seat.alternatives) {
      if (alternative.modelId.replace(/-high$/, '') === 'gpt-c1' && family !== 'gpt-c1') assert.ok(others < 2, `${seat.role}: ${alternative.modelId} offered while gpt-c1 holds ${others} seats`);
    }
    for (const row of seat.blockedSubstitutions.filter((entry) => entry.cause === 'model_cap')) assert.match(row.detail, /roles/);
  }
  // gpt-c1 holds two seats, so its effort spelling gpt-c1-high is blocked by the cap for a seat on another model, and offered to a
  // seat that gpt-c1 itself holds (the substitution frees that seat).
  const holders = seated(out).filter((seat) => seat.modelId === 'gpt-c1');
  assert.equal(holders.length, 2, JSON.stringify(seated(out).map((seat) => [seat.role, seat.modelId])));
  const other = seated(out).find((seat) => seat.modelId !== 'gpt-c1' && seat.blockedSubstitutions.some((row) => row.modelId === 'gpt-c1-high'));
  assert.ok(other, 'a seat on another model sees gpt-c1-high blocked');
  const row = other.blockedSubstitutions.find((entry) => entry.modelId === 'gpt-c1-high');
  assert.equal(row.cause, 'model_cap');
  for (const holder of holders) assert.match(row.detail, new RegExp(holder.role));
  assert.ok(holders.some((seat) => seat.alternatives.some((alternative) => alternative.modelId === 'gpt-c1-high')), 'a gpt-c1 seat may swap to its own effort spelling');
});

test('T12: alternatives carry their own two-level tier; a provisional one is never presented as qualified', async (t) => {
  const out = await runDefault(t, WORLD);
  let count = 0;
  for (const seat of seated(out)) {
    for (const alternative of seat.alternatives) {
      count += 1;
      assert.ok(['recommended', 'provisional'].includes(alternative.physicalTier), JSON.stringify(alternative));
      assert.ok(['qualified', 'provisional'].includes(alternative.configuration?.tier), JSON.stringify(alternative));
      assert.match(alternative.configurationKey, /^[a-z-]+::[^:]+::/);
      const qualified = alternative.physicalTier === 'recommended' && alternative.configuration.tier === 'qualified';
      assert.equal(alternative.tier, qualified ? 'recommended' : 'provisional', JSON.stringify(alternative));
      if (!qualified) {
        assert.ok(alternative.provisionalReason?.code, JSON.stringify(alternative));
        assert.ok(['physical', 'configuration'].includes(alternative.provisionalReason.level));
      }
      assert.equal(alternative.routable, false, 'an alternative is never routable by itself');
      assert.ok(Number.isInteger(alternative.rankPosition) && alternative.rankPosition >= 1, JSON.stringify(alternative));
    }
  }
  assert.ok(count > 0);
});

test('T12: alternatives are recomputed on every read: changed evidence changes them, with no assignment edit', async (t) => {
  const first = await runDefault(t, WORLD);
  const changed = await runDefault(t, { ...WORLD, aaModels: [aa('claude-haiku-8-1', 80), aa('claude-opus-8-2', 79), aa('claude-sonnet-8-3', 74), aa('gpt-c1', 56), aa('gpt-c2', 58), aa('gpt-c3', 66)] });
  const view = (out) => JSON.stringify(seated(out).map((seat) => [seat.role, seat.modelId, seat.alternatives.map((row) => [row.modelId, row.rankPosition])]));
  assert.notEqual(view(first), view(changed));
});

test('T12: standardCandidates passes the billing and the generation gates at read time', () => {
  const list = { version: 'v', generatedAt: '2026-11-01', roles: { Builder: [{ adapterId: 'codex', modelId: 'gpt-old' }, { adapterId: 'codex', modelId: 'gpt-new' }, { adapterId: 'claude', modelId: 'claude-fable-5-2' }] } };
  const models = [{ adapterId: 'codex', modelId: 'gpt-old' }, { adapterId: 'codex', modelId: 'gpt-new' }, { adapterId: 'claude', modelId: 'claude-fable-5-2' }];
  assert.deepEqual(standardCandidates(list, 'Builder', models, { generationExcluded: new Set(['codex::gpt-old']) }).map((model) => model.modelId), ['gpt-new']);
  // Without a generation set, the billing gate alone (unchanged behavior).
  assert.deepEqual(standardCandidates(list, 'Builder', models).map((model) => model.modelId), ['gpt-old', 'gpt-new']);
});

// ---------- carry-over: the per-role rank position of each seat ----------

test('carry-over: each seat shows its physical rank position in the shared selector ranking of its role', async (t) => {
  const out = await runDefault(t, WORLD);
  for (const seat of seated(out)) {
    assert.ok(Number.isInteger(seat.rankPosition) && seat.rankPosition >= 1, `${seat.role}: ${seat.rankPosition}`);
    for (const alternative of seat.alternatives) assert.notEqual(alternative.rankPosition, seat.rankPosition, `${seat.role}: two candidates share one rank`);
  }
});

// ---------- carry-over: the Reviewer ordering rule inside the composition search ----------

test('carry-over: at equal coverage the composition search seats the Reviewer before an equal-criticality review role', () => {
  // One model (two seats); the greedy pass seats the two low roles first, so the composition search runs and adopts a composition
  // with strictly more coverage. Reviewer, Security Reviewer and Technical Lead tie on criticality: before this rule the stable key
  // left the Reviewer out and seated the Security Reviewer.
  const team = buildSynthetic(['Explorer', 'Documenter', 'Reviewer', 'Security Reviewer', 'Technical Lead'], { modelCount: 1 });
  assert.equal(team.composition?.adopted, true, 'the search path is taken');
  const criticality = team.composition.criticality;
  assert.equal(criticality.Reviewer, criticality['Security Reviewer']);
  const reviewer = team.find((entry) => entry.role === 'Reviewer');
  assert.ok(reviewer.primary, JSON.stringify(team.map((entry) => [entry.role, entry.primary?.modelId ?? null])));
  // The cap still holds and coverage is unchanged: two seats on the one model.
  assert.equal(team.filter((entry) => entry.primary).length, 2);
  assert.equal(team.find((entry) => entry.role === 'Security Reviewer').primary, null, 'the other review role keeps the existing order among the rest');
});

// ---------- T13: one shared Master section ----------

const MASTER_KEYS = ['advisory', 'host', 'model', 'reasonCode', 'reason', 'sessionModel', 'criterion', 'recommendation', 'recommendedVsSession', 'byHost'];

function assertHostEntry(entry, host, provider) {
  assert.equal(entry.host, host);
  assert.ok(entry.recommendation, JSON.stringify(entry));
  assert.equal(entry.recommendation.provider, provider, JSON.stringify(entry));
  assert.equal(entry.model.adapterId, provider);
  assert.match(entry.recommendation.configurationKey, new RegExp(`^${provider}::${entry.recommendation.modelId.replace(/[.]/g, '\\.')}::`));
  assert.ok(typeof entry.recommendation.effort === 'string' && entry.recommendation.effort, JSON.stringify(entry.recommendation));
  assert.ok('contextWindow' in entry.recommendation);
  assert.ok(Number.isInteger(entry.recommendation.rankPosition) && entry.recommendation.rankPosition >= 1);
  assert.equal(entry.recommendation.aptitude.status, 'not_measured');
}

test('T13: team default carries the Master section with a recommendation per supported host, each limited to its native provider', async (t) => {
  const out = await runDefault(t, WORLD, { env: { CLAUDECODE: '1' } });
  const master = out.suggestedMasterOrchestrator;
  assert.ok(master, Object.keys(out).join(','));
  for (const key of MASTER_KEYS) assert.ok(key in master, `missing ${key}`);
  assert.equal(master.host, 'claude-code');
  assert.equal(master.model.adapterId, 'claude');
  assert.equal(master.reasonCode, null);
  assert.deepEqual(master.byHost.map((entry) => entry.host), ['claude-code', 'codex']);
  assertHostEntry(master.byHost[0], 'claude-code', 'claude');
  assertHostEntry(master.byHost[1], 'codex', 'codex');
  // The context window is named when a stored source declares it.
  const opus = master.byHost[0].recommendation.modelId === 'claude-opus-8-2';
  if (opus) assert.equal(master.byHost[0].recommendation.contextWindow.value, 1000000);
  assert.equal(master.criterion.capabilitiesOf, 'Execution Coordinator');
  assert.match(master.criterion.limitation, /Master aptitude is not measured/);
});

test('T13: recommended by Kairo versus the session model: never changed, not accredited unless accredited', async (t) => {
  const out = await runDefault(t, WORLD, { env: { CODEX_THREAD_ID: 'thread-1' } });
  const master = out.suggestedMasterOrchestrator;
  assert.equal(master.host, 'codex');
  assert.equal(master.model.adapterId, 'codex');
  assert.equal(master.sessionModel, 'not accredited');
  assert.deepEqual(master.recommendedVsSession, { recommended: master.recommendation.configurationKey, recommendedBy: 'kairo', session: 'not accredited',
    sessionAccredited: false, sessionChanged: false });
});

test('T13: unknown host: host_unknown for the active slot, the per-host recommendations are still shown', async (t) => {
  const out = await runDefault(t, WORLD);
  const master = out.suggestedMasterOrchestrator;
  assert.equal(master.host, null);
  assert.equal(master.model, null);
  assert.equal(master.recommendation, null);
  assert.equal(master.reasonCode, 'host_unknown');
  assert.equal(master.sessionModel, 'not accredited');
  assertHostEntry(master.byHost.find((entry) => entry.host === 'claude-code'), 'claude-code', 'claude');
  assertHostEntry(master.byHost.find((entry) => entry.host === 'codex'), 'codex', 'codex');
});

test('T13: team default keeps working with two runtime host markers (previous behavior): the active slot is host_unknown', async (t) => {
  const out = await runDefault(t, WORLD, { env: { CLAUDECODE: '1', CODEX_THREAD_ID: 'thread-1' } });
  assert.equal(out.action, 'default');
  assert.equal(out.seats.length, 9);
  assert.equal(out.suggestedMasterOrchestrator.reasonCode, 'host_unknown');
  assert.match(out.suggestedMasterOrchestrator.reason, /^host_unknown: Multiple active CLI markers/);
  assert.equal(out.suggestedMasterOrchestrator.byHost.length, 2);
});

test('T13: the Master uses the final ranking with the generation policy: a superseded model is never recommended', async (t) => {
  // gpt-5.6-luna is a lineage predecessor of gpt-6-luna with nothing to justify it (same scores, same price): not justified_legacy.
  const out = await runDefault(t, { claude: ['claude-haiku-8-1'], codex: ['gpt-5.6-luna', 'gpt-6-luna'],
    aaModels: [aa('claude-haiku-8-1', 70), aa('gpt-5.6-luna', 66), aa('gpt-6-luna', 66)] }, { env: { CODEX_THREAD_ID: 'thread-1' } });
  const master = out.suggestedMasterOrchestrator;
  const codex = master.byHost.find((entry) => entry.host === 'codex');
  assert.equal(codex.recommendation?.modelId, 'gpt-6-luna', JSON.stringify(codex));
  assert.equal(master.recommendation.modelId, 'gpt-6-luna');
});

test('T13: the text of team default shows the Master section with the per-host lines', async (t) => {
  // The Master section belongs to the full report (`--details`): format the same preset result with the full formatter.
  const text = formatDefaultPreset(await runDefault(t, WORLD, { env: { CLAUDECODE: '1' } }));
  assert.match(text, /Master Orchestrator suggestion \(advisory\): /);
  assert.match(text, /Session model: not accredited/);
  assert.match(text, /Starting criterion: Execution Coordinator capabilities; Master aptitude is not measured/);
  assert.match(text, /Master for claude-code: claude\/[^ ]+ effort [a-z]+/);
  assert.match(text, /Master for codex: codex\/[^ ]+ effort [a-z]+/);
});

const claudeRow = { adapterId: 'claude', modelId: 'claude-sonnet-5-5', displayName: 'Sonnet 5.5', intelligenceIndex: 54.2, codingIndex: 79, gpqa: .9, hle: .5, accessMode: 'automatic' };
const codexRow = { adapterId: 'codex', modelId: 'gpt-6.1-terra', displayName: 'GPT-6.1 Terra', intelligenceIndex: 58, codingIndex: 85, gpqa: .92, hle: .55, accessMode: 'automatic' };
const snapshotRows = () => scoreAvailableModels([{ adapterId: 'claude', models: [{ id: claudeRow.modelId }] }, { adapterId: 'codex', models: [{ id: codexRow.modelId }] }],
  [claudeRow, codexRow].map((row) => ({ ...row, slug: row.modelId, name: row.modelId })));

async function show(t, env, json = true) {
  const home = await mkdtemp(join(tmpdir(), 'kairo-master-section-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await writeProjectStrategy(home, home, { status: 'active', approvedAt: '2026-11-01T00:00:00Z', projectTeam: [] });
  const logs = [];
  const deps = { homeDir: home, env, resolveRoot: async () => home, log: (line) => logs.push(line),
    getService: async () => ({ pendingTeamProposal: async () => null, snapshot: async () => ({ modelIntelligence: { scoredAll: snapshotRows(), eligibility: { claude: { ok: true }, codex: { ok: true } }, status: 'live', age: '<1h' } }) }) };
  const result = await runTeamCli({ teamAction: 'show', json, cwd: home }, deps);
  return { master: result.suggestedMasterOrchestrator, text: logs.join('\n') };
}

test('T13: team show renders the same Master section (same fields, per-host recommendations, same text lines)', async (t) => {
  const { master, text } = await show(t, { CLAUDECODE: '1' }, false);
  for (const key of MASTER_KEYS) assert.ok(key in master, `missing ${key}`);
  assert.equal(master.host, 'claude-code');
  assertHostEntry(master.byHost.find((entry) => entry.host === 'claude-code'), 'claude-code', 'claude');
  assertHostEntry(master.byHost.find((entry) => entry.host === 'codex'), 'codex', 'codex');
  assert.match(text, /Master for claude-code: claude\/claude-sonnet-5-5 effort [a-z]+/);
  assert.match(text, /Master for codex: codex\/gpt-6\.1-terra effort [a-z]+/);
  const unknown = await show(t, {});
  assert.equal(unknown.master.reasonCode, 'host_unknown');
  assert.equal(unknown.master.model, null);
  assert.equal(unknown.master.byHost.length, 2);
  assert.ok(unknown.master.byHost.every((entry) => entry.recommendation), JSON.stringify(unknown.master.byHost));
});
