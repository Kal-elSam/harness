import test from "node:test";
import assert from "node:assert/strict";
import { buildCompleteCandidateCatalog, buildRecommendationPool, buildTeamSelectionPool } from "../src/global/intelligence/model-candidate-catalog.js";
import { scoreAvailableModels, buildAiTeam } from "../src/global/intelligence/model-intelligence.js";
import { traceAnalystRanking } from "../src/global/team/analyst-ranking-trace.js";
import { computeBootstrapAnalystCatalog, computeProjectTeamEditCatalog } from "../src/global/team/project-strategy.js";
import { isCatalogModelExecutable } from "../src/global/team/team-exec.js";
import { resolveProjectRoute, PROJECT_ROUTE_DECISION } from "../src/global/team/project-router.js";
import { ENTITLEMENT } from "../src/global/observability/claude-model-entitlement.js";
import { EVIDENCE } from "./helpers/synthetic-evidence.js";

// Owner policy: "superseded" is lineage information, never a verdict of ineligibility. A newer generation
// competes on demonstrated aptitude, availability and cost; the older one stays eligible while it is accessible.
const allowed = { status: ENTITLEMENT.ALLOWED };
const models = ids => ids.map(id => ({ id, displayName: id }));
const aaRow = (slug, level, price) => ({ slug, name: slug, intelligenceIndex: level, codingIndex: level, agenticIndex: level, gpqa: .6, hle: .1,
  priceInputPerMTok: price, priceOutputPerMTok: price * 5 });

test("selection: recommendation pool, team selection pool and analyst list agree on a scored superseded model", () => {
  const catalogs = [{ adapterId: "claude", models: models(["claude-haiku-4-5", "claude-haiku-5-5"]) }];
  const aa = [aaRow("claude-haiku-4-5", 38, 1), aaRow("claude-haiku-5-5", 40, 1)];
  const modelEntitlement = { claude: { "claude-haiku-4-5": allowed, "claude-haiku-5-5": allowed } };
  const catalog = buildCompleteCandidateCatalog(catalogs, aa, { modelEntitlement });
  const old = catalog.find(row => row.modelId === "claude-haiku-4-5");
  assert.equal(old.lifecycle, "superseded");
  assert.equal(old.newerGenerationKnown, true);
  const scored = scoreAvailableModels(catalogs, aa);
  assert.ok(buildRecommendationPool(scored, catalog).some(row => row.modelId === "claude-haiku-4-5"));
  assert.ok(buildTeamSelectionPool(scored, catalog).some(row => row.modelId === "claude-haiku-4-5"));
  const trace = traceAnalystRanking({ providerCatalogs: catalogs, aaModels: aa, modelEntitlement });
  const row = trace.rows.find(entry => entry.modelId === "claude-haiku-4-5");
  assert.doesNotMatch(row.reason ?? "", /superseded/);
  assert.notEqual(row.stage, "excluded");
});

test("selection: an unscored superseded model enters the team pool, the analyst list and the edit catalog", () => {
  const catalogs = [{ adapterId: "claude", models: models(["claude-haiku-4-5-20251001", "claude-haiku-5-5"]) }];
  const aa = [aaRow("claude-haiku-5-5", 40, 1)];
  const modelEntitlement = { claude: { "claude-haiku-4-5-20251001": allowed, "claude-haiku-5-5": allowed } };
  const catalog = buildCompleteCandidateCatalog(catalogs, aa, { modelEntitlement });
  assert.equal(catalog.find(row => row.modelId === "claude-haiku-4-5-20251001").lifecycle, "superseded");
  const pool = buildTeamSelectionPool(scoreAvailableModels(catalogs, aa), catalog);
  assert.ok(pool.some(row => row.modelId === "claude-haiku-4-5-20251001"));
  const trace = traceAnalystRanking({ providerCatalogs: catalogs, aaModels: aa, modelEntitlement });
  const row = trace.rows.find(entry => entry.modelId === "claude-haiku-4-5-20251001");
  assert.doesNotMatch(row.reason ?? "", /superseded/);
  const unscoredModels = pool.filter(candidate => candidate.evidenceStatus === "unscored");
  const analyst = computeBootstrapAnalystCatalog({ scoredAll: [], manualSelectionScoredPool: [], eligibility: { claude: { ok: true } }, registry: null, providerCapacity: null,
    unscoredModels, teamProviders: ["claude"] });
  assert.ok(analyst.models.some(entry => entry.modelId === "claude-haiku-4-5-20251001"));
  const edit = computeProjectTeamEditCatalog("Documenter", { scoredAll: [], eligibility: { claude: { ok: true } }, unscoredModels, teamProviders: ["claude"] });
  assert.ok(edit.models.some(entry => entry.modelId === "claude-haiku-4-5-20251001"));
});

test("selection: denied and non-automatic entitlements stay excluded for a superseded model", () => {
  const catalogs = [{ adapterId: "claude", models: models(["claude-haiku-4-5", "claude-haiku-5-5"]) }];
  const aa = [aaRow("claude-haiku-4-5", 38, 1), aaRow("claude-haiku-5-5", 40, 1)];
  for (const status of [ENTITLEMENT.DENIED, ENTITLEMENT.UNVERIFIED]) {
    const catalog = buildCompleteCandidateCatalog(catalogs, aa, { modelEntitlement: { claude: { "claude-haiku-4-5": { status }, "claude-haiku-5-5": allowed } } });
    const scored = scoreAvailableModels(catalogs, aa);
    assert.equal(buildTeamSelectionPool(scored, catalog).some(row => row.modelId === "claude-haiku-4-5"), false, status);
    assert.equal(buildRecommendationPool(scored, catalog).some(row => row.modelId === "claude-haiku-4-5"), false, status);
  }
});

test("dispatch: a superseded Codex model with catalog evidence is executable", async () => {
  const readCatalogs = async () => [{ adapterId: "codex", models: models(["gpt-5.1", "gpt-5.2"]) }];
  assert.equal(await isCatalogModelExecutable({ provider: "codex", model: "gpt-5.1", readCatalogs }), true);
  assert.equal(await isCatalogModelExecutable({ provider: "codex", model: "gpt-unknown", readCatalogs }), false);
});

test("Haiku: an unscored allowed Haiku 4.5 never takes the Documenter or Deliverer seat from a scored allowed Haiku 5.5", () => {
  const catalogs = [{ adapterId: "claude", models: models(["claude-haiku-4-5-20251001", "claude-haiku-5-5", "claude-opus-5-5"]) }];
  const aa = [aaRow("claude-haiku-5-5", 40, 1), aaRow("claude-opus-5-5", 60, 5)];
  const modelEntitlement = { claude: Object.fromEntries(catalogs[0].models.map(model => [model.id, allowed])) };
  const catalog = buildCompleteCandidateCatalog(catalogs, aa, { modelEntitlement });
  const pool = buildTeamSelectionPool(scoreAvailableModels(catalogs, aa), catalog);
  assert.ok(pool.some(row => row.modelId === "claude-haiku-4-5-20251001"), "the older model competes in the pool");
  const roles = { Documenter: { required: ["reasoning"] }, Deliverer: { required: ["coding"] }, Builder: { required: ["coding"] } };
  const team = buildAiTeam(pool, { claude: { ok: true } }, null, roles,
    { strictModelCap: true, providerCapacity: { claude: { quotaRemainingPercent: 90, quotaPaceFactor: 1 } } });
  for (const role of ["Documenter", "Deliverer"]) {
    assert.equal(team.find(entry => entry.role === role).primary.modelId, "claude-haiku-5-5", role);
  }
});

test("Cursor: a re-exposed old Claude id is not excluded for being superseded; its access follows Cursor pool rules", () => {
  const catalogs = [
    { adapterId: "claude", models: models(["claude-sonnet-5-5"]) },
    { adapterId: "cursor", models: models(["claude-4-sonnet"]) }
  ];
  const aa = [aaRow("claude-4-sonnet", 30, 3), aaRow("claude-sonnet-5-5", 45, 3)];
  const check = cursorStatus => {
    const modelEntitlement = { claude: { "claude-sonnet-5-5": allowed }, cursor: { "claude-4-sonnet": { status: cursorStatus } } };
    const catalog = buildCompleteCandidateCatalog(catalogs, aa, { modelEntitlement });
    assert.equal(catalog.find(row => row.adapterId === "cursor").lifecycle, "superseded");
    return buildRecommendationPool(scoreAvailableModels(catalogs, aa), catalog).some(row => row.adapterId === "cursor" && row.modelId === "claude-4-sonnet");
  };
  assert.equal(check(ENTITLEMENT.ALLOWED), true);
  assert.equal(check(ENTITLEMENT.DENIED), false);
});

test("a stored approved seat whose model is superseded but allowed still routes", () => {
  // Stage 03B: an approved seat with no scorer evidence is qualification_unknown and blocks, so the superseded seat carries benchmark evidence.
  const seatModel = { candidateKey: "claude::claude-haiku-4-5", adapterId: "claude", modelId: "claude-haiku-4-5", displayName: "Haiku 4.5", accessMode: "automatic", lifecycle: "superseded", ...EVIDENCE.qualified };
  const route = resolveProjectRoute({
    role: "Documenter",
    strategy: { status: "active", profileFingerprint: "fp", projectTeam: [{ role: "Documenter", model: seatModel, assignmentSource: "recommended" }] },
    eligibility: { claude: { ok: true } }, models: [seatModel],
    modelEntitlement: { claude: { "claude-haiku-4-5": allowed } }
  });
  assert.equal(route.decision, PROJECT_ROUTE_DECISION.ROUTED);
  assert.equal(route.model.modelId, "claude-haiku-4-5");
});
