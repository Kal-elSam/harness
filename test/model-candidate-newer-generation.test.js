import test from "node:test";
import assert from "node:assert/strict";
import { buildCompleteCandidateCatalog } from "../src/global/intelligence/model-candidate-catalog.js";
import { ENTITLEMENT } from "../src/global/observability/claude-model-entitlement.js";

function catalogOf(models, entitlement) {
  return buildCompleteCandidateCatalog(
    [{ adapterId: "claude", models: models.map((id) => ({ id, displayName: id })) }],
    [],
    { modelEntitlement: { claude: entitlement } }
  );
}
const byId = (catalog, id) => catalog.find((c) => c.modelId === id);
const allowed = { status: ENTITLEMENT.ALLOWED };
const unverified = { status: ENTITLEMENT.UNVERIFIED };

test("an unverified newer generation is known but does not retire the allowed older one", () => {
  const catalog = catalogOf(["claude-opus-4-7", "claude-opus-5-5"], {
    "claude-opus-4-7": allowed,
    "claude-opus-5-5": unverified
  });
  assert.equal(byId(catalog, "claude-opus-4-7").lifecycle, "current");
  assert.equal(byId(catalog, "claude-opus-4-7").newerGenerationKnown, true);
  assert.equal(byId(catalog, "claude-opus-5-5").newerGenerationKnown, false);
});

test("an allowed newer generation still supersedes and is also known", () => {
  const catalog = catalogOf(["claude-opus-4-7", "claude-opus-5-5"], {
    "claude-opus-4-7": allowed,
    "claude-opus-5-5": allowed
  });
  assert.equal(byId(catalog, "claude-opus-4-7").lifecycle, "superseded");
  assert.equal(byId(catalog, "claude-opus-4-7").newerGenerationKnown, true);
});

test("a null lineage never reports a newer generation", () => {
  const catalog = catalogOf(["claude-mystery-model", "claude-opus-5-5"], {
    "claude-mystery-model": allowed,
    "claude-opus-5-5": allowed
  });
  assert.equal(byId(catalog, "claude-mystery-model").lineageKey, null);
  assert.equal(byId(catalog, "claude-mystery-model").newerGenerationKnown, false);
});

test("a dated Haiku id sees a newer unverified Haiku generation", () => {
  const catalog = catalogOf(["claude-haiku-4-5-20251001", "claude-haiku-5-5"], {
    "claude-haiku-4-5-20251001": allowed,
    "claude-haiku-5-5": unverified
  });
  assert.equal(byId(catalog, "claude-haiku-4-5-20251001").newerGenerationKnown, true);
  assert.equal(byId(catalog, "claude-haiku-4-5-20251001").lifecycle, "current");
});
