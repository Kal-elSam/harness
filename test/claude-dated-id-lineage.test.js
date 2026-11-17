import test from "node:test";
import assert from "node:assert/strict";
import { buildCompleteCandidateCatalog, resolveLineage } from "../src/global/intelligence/model-candidate-catalog.js";
import { ENTITLEMENT } from "../src/global/observability/claude-model-entitlement.js";

const DATED_HAIKU = "claude-haiku-4-5-20251001";

function buildClaude(models, entitlement) {
  const catalog = buildCompleteCandidateCatalog(
    [{ adapterId: "claude", models: models.map((id) => ({ id, displayName: id })) }],
    [],
    { modelEntitlement: { claude: entitlement } }
  );
  return Object.fromEntries(catalog.map((c) => [c.modelId, c]));
}

test("a dated Claude id resolves to the same family and generation as its undated form", () => {
  assert.deepEqual(resolveLineage(DATED_HAIKU), { lineageKey: "claude-haiku", generation: 4.5 });
  assert.deepEqual(resolveLineage(DATED_HAIKU), resolveLineage("claude-haiku-4-5"));
  assert.deepEqual(resolveLineage("claude-sonnet-5-20261101"), { lineageKey: "claude-sonnet", generation: 5 });
});

test("a dated Claude id is superseded by a newer allowed generation of the same family", () => {
  const byId = buildClaude([DATED_HAIKU, "claude-haiku-5-5"], {
    [DATED_HAIKU]: { status: ENTITLEMENT.ALLOWED },
    "claude-haiku-5-5": { status: ENTITLEMENT.ALLOWED }
  });
  assert.equal(byId[DATED_HAIKU].lifecycle, "superseded");
  assert.equal(byId["claude-haiku-5-5"].lifecycle, "current");
});

test("a newer peer without access proof never retires the dated id", () => {
  const byId = buildClaude([DATED_HAIKU, "claude-haiku-5-5"], {
    [DATED_HAIKU]: { status: ENTITLEMENT.ALLOWED }
  });
  assert.equal(byId[DATED_HAIKU].lifecycle, "current");
});

test("a dated id alone is current with its family and generation", () => {
  const byId = buildClaude([DATED_HAIKU], { [DATED_HAIKU]: { status: ENTITLEMENT.ALLOWED } });
  assert.equal(byId[DATED_HAIKU].lifecycle, "current");
  assert.equal(byId[DATED_HAIKU].lineageKey, "claude-haiku");
  assert.equal(byId[DATED_HAIKU].generation, 4.5);
});

test("effort suffixes and non-date suffixes still resolve to unknown", () => {
  // Previous behavior: stripLineageSuffixes peels the known effort tokens, so this
  // id already resolved to the undated family; the date rule must not change that.
  assert.deepEqual(resolveLineage("claude-opus-5-thinking-high"), { lineageKey: "claude-opus", generation: 5 });
  assert.equal(resolveLineage("claude-opus-5-ultra"), null);
  assert.equal(resolveLineage("claude-haiku-4-5-2025"), null);
  assert.equal(resolveLineage("claude-haiku-4-5-202510011"), null);
  assert.equal(resolveLineage("claude-haiku-4-5-beta"), null);
  assert.equal(resolveLineage("claude-haiku-4-5-20251001-extra"), null);
});

test("a dated id of another family does not interact with a different family", () => {
  const byId = buildClaude([DATED_HAIKU, "claude-opus-5"], {
    [DATED_HAIKU]: { status: ENTITLEMENT.ALLOWED },
    "claude-opus-5": { status: ENTITLEMENT.ALLOWED }
  });
  assert.equal(byId[DATED_HAIKU].lifecycle, "current");
  assert.equal(byId["claude-opus-5"].lifecycle, "current");
});
