// Official Team Readiness T8 (slice 10 minimum, C2): ordinary selection excludes superseded configurations. The published lifecycle
// comes first (an Anthropic deprecation state, a Codex `upgrade`), the catalog lineage second (a newer generation of the same lineage on
// the same provider with access proof). A superseded model is kept only when the existing generation state machine finds it
// justified_legacy for the role; upgrade_pending_qualification is not a free pass. An excluded candidate stays visible with gate
// `generation` failed and its reason. The generation inventory reaches the default preset and the Master advisory of `team show`.
// Offline: scratch HOME fixtures only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { aa, runDefault } from './helpers/official-team-world.js';
import { runTeamCli } from '../src/global/team/team-cli.js';
import { writeProjectStrategy } from '../src/global/team/project-strategy-store.js';
import { scoreAvailableModels } from '../src/global/intelligence/model-intelligence.js';
import { buildCompleteCandidateCatalog, buildScoredCandidatePools } from '../src/global/intelligence/model-candidate-catalog.js';
import { harnessHomePaths } from '../src/global/paths.js';

const held = (out, modelId) => out.seats.filter((seat) => seat.available && seat.modelId === modelId).map((seat) => seat.role);
const exclusion = (out, modelId) => (out.excluded ?? []).find((entry) => entry.modelId === modelId && entry.gate === 'generation');

// gpt-5.6-luna is a lineage predecessor of gpt-6-luna with nothing to justify it (same scores, same price); claude-sonnet-8-3 is
// published deprecated (its replacement is not in this catalog); gpt-c9 lists a Codex upgrade. Each would lead its roles otherwise.
const PUBLISHED = {
  entries: [{ id: 'claude-sonnet-8-3', displayName: 'Claude Sonnet 8.3', lifecycleState: 'deprecated', replacement: 'claude-sonnet-9-0' }],
  lifecycle: [{ id: 'claude-sonnet-8-3', lifecycleState: 'deprecated', retirementDate: '2027-03-01', replacement: 'claude-sonnet-9-0' }]
};
const WORLD = {
  claude: ['claude-haiku-8-1', 'claude-opus-8-2', 'claude-sonnet-8-3'],
  codex: ['gpt-5.6-luna', 'gpt-6-luna', { id: 'gpt-c9', upgrade: 'gpt-c10' }, 'gpt-c1'],
  aaModels: [aa('claude-haiku-8-1', 70), aa('claude-opus-8-2', 69), aa('claude-sonnet-8-3', 90), aa('gpt-5.6-luna', 66), aa('gpt-6-luna', 66), aa('gpt-c9', 80), aa('gpt-c1', 60)],
  published: PUBLISHED
};

test('C2: kairo team default --json seats no superseded model; each is listed with gate generation failed and its reason', async (t) => {
  const out = await runDefault(t, WORLD);
  for (const modelId of ['gpt-5.6-luna', 'claude-sonnet-8-3', 'gpt-c9']) {
    assert.deepEqual(held(out, modelId), [], `${modelId} holds no seat`);
    assert.equal([...out.recommended, ...out.provisional].some((seat) => seat.modelId === modelId), false, `${modelId} is neither recommended nor provisional`);
    const entry = exclusion(out, modelId);
    assert.ok(entry, `${modelId} stays visible as excluded`);
    assert.equal(entry.passed, false);
    assert.equal(entry.reason, 'generation_superseded');
    assert.ok(entry.detail && typeof entry.detail === 'string', `${modelId} says why`);
    assert.ok(entry.roles.length > 0, `${modelId} names the roles it is excluded from`);
  }
  // Published lifecycle first: the Anthropic deprecation state and the Codex upgrade are the basis, with their replacement.
  const deprecated = exclusion(out, 'claude-sonnet-8-3').supersession;
  assert.equal(deprecated.basis, 'published_lifecycle');
  assert.equal(deprecated.state, 'deprecated');
  assert.equal(deprecated.replacement, 'claude-sonnet-9-0');
  const upgraded = exclusion(out, 'gpt-c9').supersession;
  assert.equal(upgraded.basis, 'published_lifecycle');
  assert.equal(upgraded.replacement, 'gpt-c10');
  // Lineage second: a newer generation of the same lineage on the same provider with access proof.
  const lineage = exclusion(out, 'gpt-5.6-luna');
  assert.equal(lineage.supersession.basis, 'lineage');
  assert.equal(lineage.supersession.successor, 'gpt-6-luna');
  // Upgrade pending qualification is not a free pass: the existing state machine says pending, and the model stays excluded.
  for (const role of lineage.roles) assert.equal(lineage.statuses[role], 'upgrade_pending_qualification', role);
  // The successor and the current models compete as before.
  assert.ok(held(out, 'gpt-6-luna').length > 0, 'the successor is seated');
});

test('justified_legacy is reported as a recommendation but does not keep a superseded model in ordinary selection', async (t) => {
  // The predecessor is much cheaper by list price than its successor: a material efficiency advantage the state machine records as
  // justified_legacy. That is a classification, not an authorization (B3.1a): the predecessor stays excluded and says so (justifiedFor).
  const out = await runDefault(t, {
    claude: ['claude-haiku-8-1', 'claude-opus-8-2'],
    codex: ['gpt-5.6-luna', 'gpt-6-luna', 'gpt-c1'],
    aaModels: [aa('claude-haiku-8-1', 70), aa('claude-opus-8-2', 69), aa('gpt-5.6-luna', 66, { price: [1, 1] }), aa('gpt-6-luna', 66, { price: [20, 20] }), aa('gpt-c1', 60)]
  });
  const entry = exclusion(out, 'gpt-5.6-luna');
  assert.ok(entry && entry.roles.length > 0, JSON.stringify(entry));
  assert.ok(entry.justifiedFor.length > 0, 'the classification is reported');
  for (const role of entry.justifiedFor) assert.equal(entry.statuses[role], 'justified_legacy', role);
  assert.deepEqual(entry.justifiedFor.filter((role) => !entry.roles.includes(role)), [], 'the row is excluded from every role it is recommended for');
  assert.deepEqual(held(out, 'gpt-5.6-luna'), [], 'the economically justified predecessor is not seated');
});

test('an unverified successor never retires an accessible predecessor (lineage needs access proof)', async (t) => {
  const out = await runDefault(t, {
    claude: ['claude-haiku-8-1', 'claude-opus-8-2'],
    codex: ['gpt-c1', 'gpt-c3'],
    aaModels: [aa('claude-haiku-8-1', 70), aa('claude-opus-8-2', 69), aa('claude-opus-9-1', 95), aa('gpt-c1', 60), aa('gpt-c3', 58)]
  });
  // claude-opus-9-1 is not in the entitlement cache at all: no access proof, so claude-opus-8-2 is not superseded.
  assert.equal(exclusion(out, 'claude-opus-8-2'), undefined);
});

// ---------- the Master advisory of `team show` ----------

async function showMaster(t, { claude = [], codex = [], aaModels = [], codexRows = null, env }) {
  const home = await mkdtemp(join(tmpdir(), 'kairo-master-generation-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await writeProjectStrategy(home, home, { status: 'active', approvedAt: '2026-11-01T00:00:00Z', projectTeam: [] });
  if (codexRows) await writeFile(harnessHomePaths(home).codexModelsLastGoodPath, JSON.stringify({ savedAt: Date.now(), models: codexRows }));
  const catalogs = [{ adapterId: 'claude', models: claude.map((id) => ({ id })) }, { adapterId: 'codex', models: codex.map((id) => ({ id })) }];
  const modelEntitlement = { claude: Object.fromEntries(claude.map((id) => [id, { status: 'allowed', reason: null }])) };
  const complete = buildCompleteCandidateCatalog(catalogs, aaModels, { modelEntitlement });
  const { recommendationPool: scoredAll } = buildScoredCandidatePools(scoreAvailableModels(catalogs, aaModels), complete);
  const deps = { homeDir: home, env, resolveRoot: async () => home, log: () => {},
    getService: async () => ({ pendingTeamProposal: async () => null, snapshot: async () => ({ modelIntelligence: {
      scoredAll, modelEntitlement, eligibility: { claude: { ok: true }, codex: { ok: true } }, status: 'live', age: '<1h' } }) }) };
  const json = await runTeamCli({ teamAction: 'show', json: true, cwd: home }, deps);
  return json.suggestedMasterOrchestrator;
}

test('the Master advisory never names a lineage-superseded model', async (t) => {
  const master = await showMaster(t, { codex: ['gpt-5.6-luna', 'gpt-6-luna'], aaModels: [aa('gpt-5.6-luna', 66), aa('gpt-6-luna', 66)], env: { CODEX_THREAD_ID: 'thread-1' } });
  assert.ok(master.model, JSON.stringify(master));
  assert.equal(master.model.modelId, 'gpt-6-luna');
});

test('the Master advisory never names a model with a published Codex upgrade', async (t) => {
  const master = await showMaster(t, { codex: ['gpt-c9', 'gpt-c1'], aaModels: [aa('gpt-c9', 80), aa('gpt-c1', 70)],
    codexRows: [{ id: 'gpt-c9', upgrade: 'gpt-c10' }, { id: 'gpt-c1' }], env: { CODEX_THREAD_ID: 'thread-1' } });
  assert.ok(master.model, JSON.stringify(master));
  assert.equal(master.model.modelId, 'gpt-c1');
});
