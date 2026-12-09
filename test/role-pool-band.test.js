import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { bandFirstPool } from "../src/global/intelligence/price-tier.js";
import { scoreAvailableModels, annotateWithRegistryEvidence } from "../src/global/intelligence/model-intelligence.js";
import { createCapabilityRegistry } from "../src/global/intelligence/model-capability-registry.js";
import { ingestArtificialAnalysisEvidence } from "../src/global/intelligence/model-capability-registry-sources.js";
import { ingestOfficialSnapshotEvidence } from "../src/global/intelligence/official-benchmark-snapshots.js";
import { ROLE_CAPABILITIES } from "../src/global/intelligence/role-profiles.js";
import { qualifiedRolePool } from "../src/global/team/service.js";
import { buildAiTeam as buildAiTeamPolicy, buildEfficientTeam as buildEfficientTeamPolicy } from '../src/global/intelligence/model-intelligence.js';
import { LEGACY_DEFAULT_ROLE_CAPABILITIES } from './helpers/legacy-default-team.js';
import { EVIDENCE, withEvidence } from './helpers/synthetic-evidence.js';
// S4 flipped the default team to the v2 roles; these fixtures pin the legacy role set so the selection mechanics they assert stay unchanged.
const buildAiTeam = (models, eligibility, registry, capabilities = LEGACY_DEFAULT_ROLE_CAPABILITIES, options) => buildAiTeamPolicy(models, eligibility, registry, capabilities, options);
const buildEfficientTeam = (models, eligibility, registry, options = {}) => buildEfficientTeamPolicy(models, eligibility, registry, { roleCapabilities: LEGACY_DEFAULT_ROLE_CAPABILITIES, ...options });
import { resolveProjectRoute } from './helpers/claude-access.js';
import { projectDemand, roleDemandFloor } from '../src/global/intelligence/role-demand.js';
import { withRoleCatalog, ROLE_REGISTRY } from '../src/global/intelligence/role-registry.js';

const m = (adapterId, modelId, input, output) => ({ adapterId, modelId, priceInputPerMTok: input, priceOutputPerMTok: output });
// Real Codex list prices: Luna light, Sol and Terra standard, Astra demanding.
const luna = m("codex", "gpt-6-luna", .1, .5), sol = m("codex", "gpt-6.1-sol", 2, 10);
const terra = m("codex", "gpt-5.6-terra", 2, 12), astra = m("codex", "gpt-6-astra", 10, 50);
const sonnet = m("claude", "claude-sonnet-5-5", 2, 10), haiku = m("claude", "claude-haiku-5-5", .1, .5), opus = m("claude", "claude-opus-5-5", 4, 20);
const CATALOG = [luna, sol, terra, astra, haiku, sonnet, opus];
const ids = pool => pool.map(row => row.modelId).sort();

test("a standard role keeps the standard Codex band when only Astra clears the floor", () => {
  const rescue = band => band;
  const { pool } = bandFirstPool([astra, sonnet], CATALOG, "standard", rescue);
  assert.deepEqual(ids(pool), ["claude-sonnet-5-5", "gpt-5.6-terra", "gpt-6.1-sol"]);
});

test("floor-qualified members of the band are kept and rescue is not consulted", () => {
  const { pool } = bandFirstPool([sol, astra, sonnet], CATALOG, "standard", () => { throw new Error("no rescue needed"); });
  assert.deepEqual(ids(pool), ["claude-sonnet-5-5", "gpt-6.1-sol"]);
});

test("a demanding role still gets Astra", () => {
  const { pool, note } = bandFirstPool([astra, opus, sol], CATALOG, "demanding", () => []);
  assert.deepEqual(ids(pool), ["claude-opus-5-5", "gpt-6-astra"]);
  assert.equal(note, null);
});

test("a provider with no standard model falls back down to its light band, never up (S6)", () => {
  const catalog = [luna, astra, haiku, sonnet];
  const { pool, note } = bandFirstPool([luna, astra, sonnet], catalog, "standard", () => []);
  // Claude has only haiku (light) and sonnet (demanding) here: it also steps down to haiku, which is not
  // floor-qualified, and the empty rescue yields nothing, so sonnet (demanding) is never taken.
  assert.deepEqual(ids(pool), ["gpt-6-luna"]);
  assert.match(note, /codex has no standard model; using its light band/);
});

test("an empty band after the floor yields to rescue, never to a pricier band", () => {
  const { pool, note } = bandFirstPool([], CATALOG, "standard", band => band.filter(row => row.adapterId === "codex" && row.modelId !== "gpt-5.6-terra"));
  assert.deepEqual(ids(pool), ["gpt-6.1-sol"]);
  assert.equal(note, null);
});

test("light roles keep Luna and Haiku", () => {
  const { pool } = bandFirstPool([luna, haiku, astra], CATALOG, "light", () => []);
  assert.deepEqual(ids(pool), ["claude-haiku-5-5", "gpt-6-luna"]);
});

// End to end through the pool builder `kairo team route` uses.
const fixture = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "fixtures", "team-selection-repro-dfd018.json"), "utf8"));
function world() {
  const catalogs = [{ adapterId: "codex", models: fixture.catalogs.codex.models }, { adapterId: "claude", models: fixture.catalogs.claude.models }];
  const registry = createCapabilityRegistry();
  ingestOfficialSnapshotEvidence(registry);
  ingestArtificialAnalysisEvidence(registry, catalogs, fixture.aa.models);
  return { registry, models: annotateWithRegistryEvidence(scoreAvailableModels(catalogs, fixture.aa.models), registry),
    eligibility: { codex: { ok: true }, claude: { ok: true } }, roleCapabilities: ROLE_CAPABILITIES };
}
const codexOf = pool => pool.filter(row => row.adapterId === "codex").map(row => row.modelId).sort();

test("pool builder: capability-qualified models remain eligible regardless of role price tier", () => {
  const w = world();
  assert.ok(codexOf(qualifiedRolePool({ role: "Reviewer", ...w }).pool).includes("gpt-6-astra"));
  const planner = qualifiedRolePool({ role: "Planner", ...w });
  assert.ok(codexOf(planner.pool).includes("gpt-6-astra"));
  // S9: even below the old index cutoff, the top catalog price cannot execute labor.
  assert.deepEqual(codexOf(qualifiedRolePool({ role: "Explorer", ...w }).pool), [
    "gpt-5.4", "gpt-5.5", "gpt-5.6-sol", "gpt-5.6-terra"
  ]);
});

test("rescue supplies the band's best models even when the whole band is below the floor", () => {
  const { pool, note } = bandFirstPool([astra, sonnet], CATALOG, "standard", band => band.filter(row => row.adapterId === "codex"));
  assert.deepEqual(ids(pool), ["claude-sonnet-5-5", "gpt-5.6-terra", "gpt-6.1-sol"]);
  assert.equal(note, null);
});

// Synthetic scored world, no registry: Sol and Terra sit far below Astra.
const scored = (id, index, input, output) => ({ adapterId: "codex", modelId: id, accessMode: "automatic",
  intelligenceIndex: index, codingIndex: index, agenticIndex: index, priceInputPerMTok: input, priceOutputPerMTok: output });
const weakStandard = [scored("gpt-6-luna", 10, .1, .5), scored("gpt-6.1-sol", 30, 2, 10), scored("gpt-5.6-terra", 29, 2, 12), scored("gpt-6-astra", 60, 10, 50)];
const poolFor = role => qualifiedRolePool({ role, models: weakStandard, eligibility: { codex: { ok: true } }, registry: null, roleCapabilities: ROLE_CAPABILITIES });

test("pool builder: analysis keeps qualified frontier while labor never rescues below-floor peers", () => {
  assert.deepEqual(poolFor("Planner").pool.map(row => row.modelId), ["gpt-6-astra"]);
  assert.deepEqual(poolFor("Architect").pool.map(row => row.modelId), ["gpt-6-astra"]);
  assert.deepEqual(poolFor("Explorer").pool, []);
});

test("pool builder: AA-unmatched price peers cannot displace a verified qualified analyst", () => {
  const unscored = weakStandard.map(row => ["gpt-6.1-sol", "gpt-5.6-terra"].includes(row.modelId) ? { ...row, evidenceStatus: "unscored" } : row);
  const pool = qualifiedRolePool({ role: "Planner", models: unscored, eligibility: { codex: { ok: true } }, registry: null, roleCapabilities: ROLE_CAPABILITIES }).pool;
  assert.deepEqual(pool.map(row => row.modelId), ["gpt-6-astra"]);
  assert.equal(pool[0].utility, 1);
});


const buildRoles = ['Builder', 'Backend Builder', 'Frontend Builder', 'Refactorer', 'Test Runner'];
const highDemand = { floors: Object.fromEntries([...buildRoles, 'Technical Lead'].map(role => [role, .65])), reasons: {} };
for (const role of buildRoles) {
  test(`${role} ignores persisted project floor raises`, () => {
    assert.equal(roleDemandFloor(role, highDemand), role === 'Test Runner' ? .35 : .55);
  });
  for (const build of [buildAiTeam, buildEfficientTeam]) {
    test(`${build.name} ${role} excludes frontier even when only frontier clears the floor`, () => {
      const capabilities = { [role]: { required: ['coding'], optional: [] } };
      const team = build === buildAiTeam
        ? build(weakStandard, { codex: { ok: true } }, null, capabilities, { projectDemand: highDemand })
        : build(weakStandard, { codex: { ok: true } }, null, { roleCapabilities: capabilities, projectDemand: highDemand });
      assert.ok(team.length);
      assert.notEqual(team[0].primary?.modelId, 'gpt-6-astra');
      assert.notEqual(team[0].fallback?.modelId, 'gpt-6-astra');
    });
  }
  for (const mode of ['approved', 'fallback', 'manual', 'admission']) {
    test(`${role} ${mode} cannot reintroduce frontier at runtime`, () => {
      const [, middle, , top] = weakStandard;
      const now = Date.now();
      const model = mode === 'fallback' ? { ...middle, adapterId: 'claude', modelId: 'claude-sonnet-1-4' } : top;
      const strategy = { status: 'active', projectTeam: [{ role, model, fallback: top }] };
      // The approved seat of the fallback mode is a Claude row that the scorer qualifies (the subject is its unavailability, not its qualification).
      const result = resolveProjectRoute({ role, strategy, models: mode === 'fallback' ? [...weakStandard, withEvidence(model)] : weakStandard,
        pool: mode === 'fallback' ? [top] : [top, middle],
        eligibility: { codex: { ok: true }, claude: { ok: false } },
        ...(mode === 'manual' ? { manualPick: { adapterId: 'codex', model: top.modelId } } : {}),
        ...(mode === 'admission' ? { now, samples: [{ provider: 'codex', window: '5h', remainingPercent: 80, timestamp: now }], ledger: [], providerCapacity: { codex: { quotaRemainingPercent: 80, quotaWindows: [
          { kind: '5h', remainingPercent: 80, resetsAt: now + 3600000 },
          { kind: 'weekly', remainingPercent: 80, resetsAt: now + 86400000 }
        ] } } } : {}) });
      if (mode !== 'fallback') {
        assert.equal(result.decision, 'ROUTED', JSON.stringify(result));
        assert.equal(result.model.modelId, middle.modelId);
      }
      assert.notEqual(result.model?.modelId, top.modelId, JSON.stringify(result));
      assert.notEqual(result.suggestedAlternative?.model?.modelId, top.modelId);
      assert.deepEqual(result.priceBandExclusions, [{ provider: 'codex', modelId: top.modelId }]);
      if (mode === 'fallback') {
        assert.equal(result.decision, 'WAIT_FOR_PROJECT_TEAM');
        assert.equal(result.model, null);
        assert.match(result.why, /claude is not currently eligible/);
      } else {
        assert.match(result.why, /Frontier AA capability models cannot perform labor roles/);
      }
    });
  }
}

// S21: Technical Lead leads the design cell, so it keeps the raised floor but resolves to a non-frontier model.
test('project architecture raises only decision roles; Technical Lead never takes frontier', () => {
  const demand = projectDemand({ architecture: { pattern: 'Layered or Clean Architecture' } });
  assert.equal(demand.floors.Builder, undefined);
  assert.equal(roleDemandFloor('Technical Lead', demand), .65);
  assert.equal(roleDemandFloor('Technical Lead', highDemand), .65);
  const team = buildAiTeam(weakStandard, { codex: { ok: true } }, null,
    { 'Technical Lead': { required: ['coding'], optional: [] } }, { projectDemand: highDemand });
  assert.equal(team[0].primary.modelId, 'gpt-6.1-sol');
});

test('high assessment raises demanding analysts, never a catalog-promoted Builder', () => {
  const catalog = { registry: { ...ROLE_REGISTRY,
    'Backend Builder': { ...ROLE_REGISTRY['Backend Builder'], tier: 'demanding', floor: .6 } } };
  withRoleCatalog(catalog, () => {
    const demand = projectDemand({ demandAssessment: { categories: {
      actionsAndSecurity: { level: 4 }, money: { level: 4 }, personalData: { level: 3 },
      realtimeConcurrency: { level: 3 }, aiIntegration: { level: 3 }, domainComplexity: { level: 3 }
    } } });
    assert.equal(roleDemandFloor('Technical Lead', demand), .65);
    assert.equal(demand.floors['Backend Builder'], undefined);
    assert.equal(roleDemandFloor('Backend Builder', highDemand), .55);
  });
});

for (const role of buildRoles) {
  test(`B2 ${role} accepts a manual standard replacement without a pool or fallback`, () => {
    const [, middle, , top] = weakStandard;
    // A manual pick is judged like any candidate (03B rule 8): the picked model carries the evidence that qualifies it; the other rows stay as they were.
    const result = resolveProjectRoute({ role, models: weakStandard.map(row => row === middle ? { ...row, ...EVIDENCE.measured } : row),
      strategy: { status: 'active', projectTeam: [{ role, model: top }] },
      eligibility: { codex: { ok: true } },
      manualPick: { adapterId: 'codex', model: middle.modelId } });
    assert.equal(result.decision, 'ROUTED', JSON.stringify(result));
    assert.equal(result.model.modelId, middle.modelId);
    assert.equal(result.assignmentSource, 'manual');
    assert.match(result.why, /Frontier AA capability models cannot perform labor roles/);
  });
  test(`B4 ${role} exposes frontier exclusions to launch adapters`, () => {
    // S9: the known higher-priced generation makes this catalog's former index-frontier resource non-frontier on price. Frontier labor policy
    // (2026-12-07): the capability cohort still classes claude-opus-5-5 (index 60) as frontier, so it is excluded from labor roles as well.
    const models = CATALOG.map(model => ({ ...model, ...EVIDENCE.qualified, accessMode: 'automatic',
      intelligenceIndex: [astra.modelId, opus.modelId].includes(model.modelId) ? 60 : 50 }));
    const result = resolveProjectRoute({ role, models,
      strategy: { status: 'active', projectTeam: [{ role, model: models.find(model => model.modelId === sonnet.modelId) }] },
      eligibility: { claude: { ok: true }, codex: { ok: true } } });
    assert.equal(result.decision, 'ROUTED');
    assert.deepEqual(result.priceBandExclusions, [
      { provider: 'codex', modelId: astra.modelId },
      { provider: 'claude', modelId: opus.modelId }
    ]);
  });
}
