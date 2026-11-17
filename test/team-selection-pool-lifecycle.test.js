import test from "node:test";
import assert from "node:assert/strict";
import { buildCompleteCandidateCatalog, buildRecommendationPool, buildTeamSelectionPool } from "../src/global/intelligence/model-candidate-catalog.js";
import { scoreAvailableModels } from "../src/global/intelligence/model-intelligence.js";
import { ENTITLEMENT } from "../src/global/observability/claude-model-entitlement.js";

const DATED_HAIKU = "claude-haiku-4-5-20251001";

function pools(models, entitlement) {
  const catalogs = [{ adapterId: "claude", models: models.map((id) => ({ id, displayName: id })) }];
  const catalog = buildCompleteCandidateCatalog(catalogs, [], { modelEntitlement: { claude: entitlement } });
  const scored = scoreAvailableModels(catalogs, []);
  return {
    catalog,
    team: buildTeamSelectionPool(scored, catalog).map((c) => c.modelId),
    recommendation: buildRecommendationPool(scored, catalog).map((c) => c.modelId)
  };
}

const allowed = { status: ENTITLEMENT.ALLOWED };

test("an unscored superseded automatic identity is not in the team selection pool", () => {
  const { catalog, team } = pools(["claude-haiku-4-5", "claude-haiku-5-5"], {
    "claude-haiku-4-5": allowed,
    "claude-haiku-5-5": allowed
  });
  assert.equal(catalog.find((c) => c.modelId === "claude-haiku-4-5").lifecycle, "superseded");
  assert.equal(team.includes("claude-haiku-4-5"), false);
  assert.equal(team.includes("claude-haiku-5-5"), true);
});

test("an unscored current identity is still admitted", () => {
  const { catalog, team } = pools(["claude-haiku-5-5"], { "claude-haiku-5-5": allowed });
  assert.equal(catalog[0].lifecycle, "current");
  assert.deepEqual(team, ["claude-haiku-5-5"]);
});

test("an unscored unknown-lifecycle identity is still admitted", () => {
  const { catalog, team } = pools(["claude-mystery-model"], { "claude-mystery-model": allowed });
  assert.equal(catalog[0].lifecycle, "unknown");
  assert.deepEqual(team, ["claude-mystery-model"]);
});

test("denied and non-automatic unscored identities stay excluded", () => {
  const { team } = pools(["claude-haiku-5-5", "claude-opus-5", "claude-sonnet-5-5"], {
    "claude-haiku-5-5": allowed,
    "claude-opus-5": { status: ENTITLEMENT.DENIED }
  });
  assert.equal(team.includes("claude-opus-5"), false);
  assert.equal(team.includes("claude-sonnet-5-5"), false);
  assert.equal(team.includes("claude-haiku-5-5"), true);
});

test("the recommendation pool is unaffected by unscored identities", () => {
  const { recommendation } = pools(["claude-haiku-4-5", "claude-haiku-5-5"], {
    "claude-haiku-4-5": allowed,
    "claude-haiku-5-5": allowed
  });
  assert.deepEqual(recommendation, []);
});

test("the dated Haiku 4.5 id never re-enters team selection beside an allowed Haiku 5.5", () => {
  const { team } = pools([DATED_HAIKU, "claude-haiku-5-5"], {
    [DATED_HAIKU]: allowed,
    "claude-haiku-5-5": allowed
  });
  assert.equal(team.includes(DATED_HAIKU), false);
  assert.deepEqual(team, ["claude-haiku-5-5"]);
});
