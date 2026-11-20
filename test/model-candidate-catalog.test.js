import test from "node:test";
import assert from "node:assert/strict";
import {
  buildAutomaticExecutionPool, buildCompleteCandidateCatalog, buildGenerationInventory, buildRecommendationPool, buildScoredCandidatePools,
  resolveLineage, stripDisplayVariant, stripLineageSuffixes
} from "../src/global/intelligence/model-candidate-catalog.js";
import { buildAiTeam, scoreAvailableModels } from "../src/global/intelligence/model-intelligence.js";
import { ROLE_REGISTRY } from "../src/global/intelligence/role-registry.js";
import { ENTITLEMENT } from "../src/global/observability/claude-model-entitlement.js";

test("stripDisplayVariant strips real trailing effort/context tokens, never touching a model's own real name", () => {
  assert.deepEqual(stripDisplayVariant("Claude Opus 4.7 1M High Thinking Fast"), { modelName: "Claude Opus 4.7", variant: "1M High Thinking Fast" });
  assert.deepEqual(stripDisplayVariant("Codex 5.3 Low Fast"), { modelName: "Codex 5.3", variant: "Low Fast" });
  assert.deepEqual(stripDisplayVariant("GPT-5.6 Sol 1M None Fast"), { modelName: "GPT-5.6 Sol", variant: "1M None Fast" });
  assert.deepEqual(stripDisplayVariant("Claude Fable 5.1 1M Extra High Thinking (NO ZDR)"), {
    modelName: "Claude Fable 5.1", variant: "1M Extra High Thinking (NO ZDR)"
  });
});

test("stripDisplayVariant leaves real product-tier names alone — Mini/Nano/Flash/Sol/Code are real, distinct models, never stripped as if they were effort settings", () => {
  // Real audited counter-example: GLM-5.3 and GLM-5.3-Flash are genuinely
  // different OpenCode Go models (1.4/4.4 vs 0.15/0.5 real cost) — Flash
  // must never be treated as a variant of GLM-5.3.
  assert.deepEqual(stripDisplayVariant("GLM-5.3-Flash"), { modelName: "GLM-5.3-Flash", variant: null });
  assert.deepEqual(stripDisplayVariant("GPT-5.4 Mini Extra High"), { modelName: "GPT-5.4 Mini", variant: "Extra High" });
  assert.deepEqual(stripDisplayVariant("Gemini 3.6 Flash Minimal"), { modelName: "Gemini 3.6 Flash", variant: "Minimal" });
  assert.deepEqual(stripDisplayVariant("Kimi K2.7 Code"), { modelName: "Kimi K2.7 Code", variant: null });
});

test("stripDisplayVariant is a no-op for a name with no trailing variant tokens — idempotent, never invents a split", () => {
  assert.deepEqual(stripDisplayVariant("GPT-6-Astra"), { modelName: "GPT-6-Astra", variant: null });
  assert.deepEqual(stripDisplayVariant("Claude Opus 5"), { modelName: "Claude Opus 5", variant: null });
});

test("buildCompleteCandidateCatalog includes every real model from every provider given, UNSCORED ones included, never dropped for lack of evidence", () => {
  const providerCatalogs = [
    { adapterId: "codex", models: [{ id: "gpt-6-astra", displayName: "GPT-6-Astra" }] },
    { adapterId: "cursor", models: [{ id: "gpt-5.3-codex-low", displayName: "Codex 5.3 Low" }, { id: "auto", displayName: "Auto (current, default)" }] },
    { adapterId: "opencode-go", models: [{ id: "glm-5.3-flash", displayName: "GLM-5.3-Flash", costInputPerMTok: 0.15, costOutputPerMTok: 0.5 }] }
  ];
  const aaModels = [
    { slug: "gpt-6-astra", name: "GPT-6 Astra", intelligenceIndex: 52.8, codingIndex: 76.9 }
    // gpt-5.3-codex-low and glm-5.3-flash have no real AA match here.
  ];
  const catalog = buildCompleteCandidateCatalog(providerCatalogs, aaModels);
  assert.equal(catalog.length, 4);

  const astra = catalog.find((c) => c.candidateKey === "codex::gpt-6-astra");
  assert.equal(astra.modelName, "GPT-6-Astra");
  assert.equal(astra.accessMode, "automatic");
  assert.equal(astra.evidenceStatus, "scored");

  const codexLow = catalog.find((c) => c.candidateKey === "cursor::gpt-5.3-codex-low");
  assert.equal(codexLow.modelName, "Codex 5.3");
  assert.equal(codexLow.rawDisplayName, "Codex 5.3 Low");
  assert.equal(codexLow.accessMode, "automatic", "a real, named Cursor model is a real automatic candidate now — same as Codex/Claude");

  const cursorAuto = catalog.find((c) => c.candidateKey === "cursor::auto");
  assert.equal(cursorAuto.accessMode, "manual", "Cursor's own opaque 'auto' router model stays manual — Kairo can't attribute it to a real scored model");
  // No real AA match for this exact id in this fixture — UNSCORED, never guessed.
  assert.equal(codexLow.evidenceStatus, "unscored");

  const glmFlash = catalog.find((c) => c.candidateKey === "opencode-go::glm-5.3-flash");
  assert.equal(glmFlash.modelName, "GLM-5.3-Flash");
  assert.equal(glmFlash.accessMode, "automatic", "a real, named OpenCode Go model is a real automatic candidate now");
  assert.deepEqual(glmFlash.resourceCost, { inputPerMTok: 0.15, outputPerMTok: 0.5 });
});

test("buildCompleteCandidateCatalog gives Cursor's Auto router an honest, opaque identity — never an assumed inner model", () => {
  const catalog = buildCompleteCandidateCatalog(
    [{ adapterId: "cursor", models: [{ id: "auto", displayName: "Auto (current, default)" }] }], []
  );
  const auto = catalog[0];
  assert.equal(auto.candidateKey, "cursor::auto");
  assert.equal(auto.modelName, "Cursor Auto");
  assert.equal(auto.accessMode, "manual");
  assert.equal(auto.evidenceStatus, "unscored");
  assert.equal(auto.lifecycle, "unknown");
});

test("evidenceStatus distinguishes a real AA match with thin evidence (partial) from no match at all (unscored)", () => {
  const providerCatalogs = [{ adapterId: "codex", models: [{ id: "thin-model", displayName: "Thin Model" }] }];
  const aaModels = [{ slug: "thin-model", name: "Thin Model", intelligenceIndex: null, codingIndex: null }];
  const catalog = buildCompleteCandidateCatalog(providerCatalogs, aaModels);
  assert.equal(catalog[0].evidenceStatus, "partial");
});

test("an unrecognized modelId pattern always gets lineageKey/generation/lifecycle null/null/unknown — never guessed", () => {
  const catalog = buildCompleteCandidateCatalog(
    [{ adapterId: "opencode-go", models: [{ id: "kimi-k2.7-code", displayName: "Kimi K2.7 Code" }, { id: "deepseek-v4.1-flash", displayName: "DeepSeek V4.1 Flash" }] }],
    []
  );
  for (const candidate of catalog) {
    assert.equal(candidate.lineageKey, null);
    assert.equal(candidate.generation, null);
    assert.equal(candidate.lifecycle, "unknown");
  }
});

test("resolveLineage recognizes Claude's own opus/sonnet/fable/haiku naming — real generations verified against this session's live audit", () => {
  assert.deepEqual(resolveLineage("claude-opus-5"), { lineageKey: "claude-opus", generation: 5 });
  assert.deepEqual(resolveLineage("claude-opus-4-8"), { lineageKey: "claude-opus", generation: 4.8 });
  assert.deepEqual(resolveLineage("claude-fable-5-1"), { lineageKey: "claude-fable", generation: 5.1 });
  assert.deepEqual(resolveLineage("claude-fable-5"), { lineageKey: "claude-fable", generation: 5 });
  // A real Cursor-style effort-suffixed id resolves to the SAME real
  // lineage/generation as its bare id — a variant never changes what
  // generation a model actually is (see stripLineageSuffixes).
  assert.deepEqual(resolveLineage("claude-opus-5-thinking-high"), { lineageKey: "claude-opus", generation: 5 });
});

test("REGRESSION: resolveLineage never treats a real Cursor effort suffix (low/medium/high/xhigh/max/none/fast/thinking) as a DIFFERENT real product tier — a real bug this session's live-catalog verification caught: it invented fake lineages like \"gpt-low\"/\"glm-high\" that wrongly compared unrelated base generations sharing the same effort word", () => {
  for (const suffix of ["low", "medium", "high", "xhigh", "max", "none", "fast"]) {
    assert.deepEqual(resolveLineage(`gpt-5.4-${suffix}`), { lineageKey: "gpt", generation: 5.4 }, `gpt-5.4-${suffix} should resolve to the bare gpt lineage, not a fake "gpt-${suffix}" one`);
    assert.deepEqual(resolveLineage(`glm-5.2-${suffix}`), { lineageKey: "glm", generation: 5.2 }, `glm-5.2-${suffix} should resolve to the bare glm lineage, not a fake "glm-${suffix}" one`);
  }
  // The real regression scenario: without the fix, gpt-5.1-low and
  // gpt-5.4-low shared a fake "gpt-low" lineage — a DIFFERENT bug from
  // "unrelated ids sharing a real bare lineage" (which IS correct: both
  // really are bare "gpt" generation 5.1 and 5.4, and 5.1 genuinely is
  // older). The fix must reject the FAKE tier split, not the real
  // lineage match itself.
  const catalog = buildCompleteCandidateCatalog([{
    adapterId: "cursor",
    models: [{ id: "gpt-5.1-low", displayName: "GPT-5.1 Low" }, { id: "gpt-5.4-low", displayName: "GPT-5.4 Low" }]
  }], []);
  const byId = Object.fromEntries(catalog.map((c) => [c.modelId, c]));
  assert.equal(byId["gpt-5.1-low"].lineageKey, "gpt");
  assert.equal(byId["gpt-5.4-low"].lineageKey, "gpt");
  assert.equal(byId["gpt-5.1-low"].lifecycle, "superseded");
  assert.equal(byId["gpt-5.4-low"].lifecycle, "current");
});

test("REGRESSION: a variant suffix never produces a false unknown — a real, genuinely-superseded old generation's Cursor variant must still resolve its true lineage and get marked superseded, exactly like the bare id would", () => {
  const catalog = buildCompleteCandidateCatalog([{
    adapterId: "cursor",
    models: [
      { id: "claude-sonnet-4-6-thinking-high", displayName: "Claude Sonnet 4.6 1M Thinking High" },
      { id: "claude-sonnet-5", displayName: "Claude Sonnet 5" }
    ]
  }], []);
  const byId = Object.fromEntries(catalog.map((c) => [c.modelId, c]));
  assert.equal(byId["claude-sonnet-4-6-thinking-high"].lineageKey, "claude-sonnet");
  assert.equal(byId["claude-sonnet-4-6-thinking-high"].lifecycle, "superseded");
  assert.equal(byId["claude-sonnet-5"].lifecycle, "current");
  // The real modelId used for scoring/execution/candidateKey must stay
  // completely untouched — lineageSubjectId is internal to resolveLineage.
  assert.equal(byId["claude-sonnet-4-6-thinking-high"].modelId, "claude-sonnet-4-6-thinking-high");
  assert.equal(byId["claude-sonnet-4-6-thinking-high"].candidateKey, "cursor::claude-sonnet-4-6-thinking-high");
});

test("stripLineageSuffixes strips real, verified variant tokens (thinking/high/fast/1m and the two-token \"no-zdr\" privacy marker) without touching a real base id", () => {
  assert.equal(stripLineageSuffixes("claude-fable-5-1-1m-thinking-no-zdr"), "claude-fable-5-1");
  assert.equal(stripLineageSuffixes("gpt-5.6-sol-high-fast"), "gpt-5.6-sol");
  assert.equal(stripLineageSuffixes("claude-opus-5"), "claude-opus-5");
});

test("REGRESSION: resolveLineage also recognizes Cursor's own reordered claude-{version}-{tier} id form as the SAME lineage as claude-{tier}-{version} — a real gap this session's own live integration verification caught: Cursor re-exposes Sonnet 4/4.5/4.6 as \"claude-4-sonnet\"/\"claude-4.6-sonnet\", never \"claude-sonnet-4\"", () => {
  assert.deepEqual(resolveLineage("claude-4-sonnet"), { lineageKey: "claude-sonnet", generation: 4 });
  assert.deepEqual(resolveLineage("claude-4.6-sonnet"), { lineageKey: "claude-sonnet", generation: 4.6 });
  // Same lineageKey as the tier-first form — genuinely comparable.
  assert.equal(resolveLineage("claude-4-sonnet").lineageKey, resolveLineage("claude-sonnet-5").lineageKey);

  const catalog = buildCompleteCandidateCatalog([{
    adapterId: "cursor",
    models: [
      { id: "claude-4-sonnet", displayName: "Claude Sonnet 4" },
      { id: "claude-4.6-sonnet-medium", displayName: "Claude Sonnet 4.6 1M" }
    ]
  }, {
    adapterId: "claude",
    models: [{ id: "claude-sonnet-5", displayName: "Claude Sonnet 5" }]
  }], [], {
    modelEntitlement: {
      claude: { "claude-sonnet-5": { status: ENTITLEMENT.ALLOWED } }
    }
  });
  const byId = Object.fromEntries(catalog.map((c) => [c.modelId, c]));
  assert.equal(byId["claude-4-sonnet"].lifecycle, "superseded");
  assert.equal(byId["claude-4.6-sonnet-medium"].lifecycle, "superseded");
  assert.equal(byId["claude-sonnet-5"].lifecycle, "current");
});

test("resolveLineage treats a GLM tier suffix as a DIFFERENT lineage, never a generation of the bare line — verified against real, differently-priced siblings", () => {
  assert.deepEqual(resolveLineage("glm-5.3"), { lineageKey: "glm", generation: 5.3 });
  assert.deepEqual(resolveLineage("glm-5.3-flash"), { lineageKey: "glm-flash", generation: 5.3 });
  assert.notEqual(resolveLineage("glm-5.3").lineageKey, resolveLineage("glm-5.3-flash").lineageKey);
});

test("resolveLineage treats a Codex persona name as a DIFFERENT lineage too — astra/sol/terra/luna are real, distinct products, never comparable generations", () => {
  assert.deepEqual(resolveLineage("gpt-6-astra"), { lineageKey: "gpt-astra", generation: 6 });
  assert.deepEqual(resolveLineage("gpt-5.6-sol"), { lineageKey: "gpt-sol", generation: 5.6 });
  assert.deepEqual(resolveLineage("gpt-5.5"), { lineageKey: "gpt", generation: 5.5 });
});

test("buildCompleteCandidateCatalog marks a real, strictly older Claude generation superseded when its real successor is also in the catalog", () => {
  const catalog = buildCompleteCandidateCatalog([{
    adapterId: "claude",
    models: [
      { id: "claude-opus-4-6", displayName: "Claude Opus 4.6" },
      { id: "claude-opus-4-8", displayName: "Claude Opus 4.8" },
      { id: "claude-opus-5", displayName: "Claude Opus 5" },
      { id: "claude-sonnet-5", displayName: "Claude Sonnet 5" }
    ]
  }], [], {
    modelEntitlement: {
      claude: {
        "claude-opus-4-6": { status: ENTITLEMENT.ALLOWED },
        "claude-opus-4-8": { status: ENTITLEMENT.ALLOWED },
        "claude-opus-5": { status: ENTITLEMENT.ALLOWED },
        "claude-sonnet-5": { status: ENTITLEMENT.ALLOWED }
      }
    }
  });
  const byId = Object.fromEntries(catalog.map((c) => [c.modelId, c]));
  assert.equal(byId["claude-opus-4-6"].lifecycle, "superseded");
  assert.equal(byId["claude-opus-4-8"].lifecycle, "superseded");
  assert.equal(byId["claude-opus-5"].lifecycle, "current");
  // Sonnet is its own lineage — the only sonnet present, so it's current
  // even though it never competed against any opus generation.
  assert.equal(byId["claude-sonnet-5"].lifecycle, "current");
});

test("buildCompleteCandidateCatalog never marks a candidate superseded just because a NEWER-NAMED sibling exists at a DIFFERENT persona/tier lineage", () => {
  // Real Codex catalog shape: gpt-6-astra (newest generation number) does
  // NOT supersede gpt-5.6-sol/terra/luna (different persona) or bare
  // gpt-5.5 (no persona at all, no matching-tier successor exists).
  const catalog = buildCompleteCandidateCatalog([{
    adapterId: "codex",
    models: [
      { id: "gpt-6-astra", displayName: "GPT-6-Astra" },
      { id: "gpt-5.6-sol", displayName: "GPT-5.6-Sol" },
      { id: "gpt-5.6-terra", displayName: "GPT-5.6-Terra" },
      { id: "gpt-5.6-luna", displayName: "GPT-5.6-Luna" },
      { id: "gpt-5.5", displayName: "GPT-5.5" }
    ]
  }], []);
  for (const candidate of catalog) assert.equal(candidate.lifecycle, "current", `${candidate.modelId} should stay current — no real same-lineage successor exists`);
});

test("resourceCost is null when the provider reports no real cost — never estimated or borrowed from another model", () => {
  const catalog = buildCompleteCandidateCatalog(
    [{ adapterId: "cursor", models: [{ id: "gpt-5.3-codex", displayName: "Codex 5.3" }] }], []
  );
  assert.equal(catalog[0].resourceCost, null);
});

test("REGRESSION: Cursor exposing Claude Opus/Sonnet 5.5 must not supersede Claude's allowed Opus 5 / Sonnet 5 — lifecycle is per adapter, not global lineage", () => {
  // Live AA + Cursor catalogs surface claude-*-5-5* while Claude's own
  // documented catalog still offers allowed claude-opus-5 / claude-sonnet-5.
  // Cross-adapter max(generation) wrongly marked those allowed 5s as
  // superseded, so buildRecommendationPool dropped them and the analyst
  // picker showed only Haiku / Cursor 5.5 — never the permitted Claude 5s.
  const aa = [
    { slug: "claude-opus-5", name: "Claude Opus 5", intelligenceIndex: 50, codingIndex: 70 },
    { slug: "claude-sonnet-5", name: "Claude Sonnet 5", intelligenceIndex: 40, codingIndex: 65 },
    { slug: "claude-opus-5-5", name: "Claude Opus 5.5", intelligenceIndex: 55, codingIndex: 72 },
    { slug: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", intelligenceIndex: 48, codingIndex: 68 },
    { slug: "claude-opus-4-8", name: "Claude Opus 4.8", intelligenceIndex: 42, codingIndex: 60 }
  ];
  const providerCatalogs = [
    {
      adapterId: "claude",
      models: [
        { id: "claude-opus-5", displayName: "Claude Opus 5" },
        { id: "claude-sonnet-5", displayName: "Claude Sonnet 5" },
        { id: "claude-opus-4-8", displayName: "Claude Opus 4.8" }
      ]
    },
    {
      adapterId: "cursor",
      models: [
        { id: "claude-opus-5-5-thinking-high", displayName: "Claude Opus 5.5 Thinking High" },
        { id: "claude-sonnet-5-5-thinking-high", displayName: "Claude Sonnet 5.5 Thinking High" },
        { id: "claude-opus-5-thinking-high", displayName: "Claude Opus 5 Thinking High" }
      ]
    }
  ];
  const catalog = buildCompleteCandidateCatalog(providerCatalogs, aa, {
    modelEntitlement: {
      claude: {
        "claude-opus-5": { status: ENTITLEMENT.ALLOWED },
        "claude-sonnet-5": { status: ENTITLEMENT.ALLOWED },
        "claude-opus-4-8": { status: ENTITLEMENT.ALLOWED }
      },
      cursor: {
        "claude-opus-5-5-thinking-high": { status: ENTITLEMENT.ALLOWED },
        "claude-sonnet-5-5-thinking-high": { status: ENTITLEMENT.ALLOWED },
        "claude-opus-5-thinking-high": { status: ENTITLEMENT.ALLOWED }
      }
    }
  });
  const byKey = Object.fromEntries(catalog.map((c) => [c.candidateKey, c]));
  assert.equal(byKey["claude::claude-opus-5"].lifecycle, "current", "Claude's allowed Opus 5 stays current on Claude");
  assert.equal(byKey["claude::claude-sonnet-5"].lifecycle, "current", "Claude's allowed Sonnet 5 stays current on Claude");
  assert.equal(byKey["claude::claude-opus-4-8"].lifecycle, "superseded", "Claude 4.x still yields to Claude's own Opus 5");
  assert.equal(byKey["cursor::claude-opus-5-5-thinking-high"].lifecycle, "current");
  assert.equal(
    byKey["cursor::claude-opus-5-thinking-high"].lifecycle,
    "superseded",
    "within Cursor, 5.5 still supersedes Cursor's own Opus 5 re-exposure"
  );

  const scoredAll = scoreAvailableModels(providerCatalogs, aa);
  const pool = buildRecommendationPool(scoredAll, catalog);
  const keys = pool.map((c) => c.candidateKey);
  assert.ok(keys.includes("claude::claude-opus-5"), "allowed Claude Opus 5 must stay in the recommendation pool");
  assert.ok(keys.includes("claude::claude-sonnet-5"), "allowed Claude Sonnet 5 must stay in the recommendation pool");
  assert.ok(keys.includes("claude::claude-opus-4-8"), "Claude's own superseded 4.x stays in the pool: lifecycle is lineage information, not exclusion");
});

test("REGRESSION: cataloged Claude Opus/Sonnet 5.5 with no entitlement must stay unverified and must not supersede allowed Opus/Sonnet 5", () => {
  // Completing the inventory with CLI-verified 5.5 IDs must not retire the
  // allowed 5 generation until a 5.5 peer itself has access proof.
  const aa = [
    { slug: "claude-opus-5", name: "Claude Opus 5", intelligenceIndex: 50, codingIndex: 70 },
    { slug: "claude-sonnet-5", name: "Claude Sonnet 5", intelligenceIndex: 40, codingIndex: 65 },
    { slug: "claude-opus-5-5", name: "Claude Opus 5.5", intelligenceIndex: 55, codingIndex: 72 },
    { slug: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", intelligenceIndex: 48, codingIndex: 68 }
  ];
  const providerCatalogs = [{
    adapterId: "claude",
    models: [
      { id: "claude-opus-5", displayName: "Claude Opus 5" },
      { id: "claude-sonnet-5", displayName: "Claude Sonnet 5" },
      { id: "claude-opus-5-5", displayName: "Claude Opus 5.5" },
      { id: "claude-sonnet-5-5", displayName: "Claude Sonnet 5.5" }
    ]
  }];
  const catalog = buildCompleteCandidateCatalog(providerCatalogs, aa, {
    modelEntitlement: {
      claude: {
        "claude-opus-5": { status: ENTITLEMENT.ALLOWED },
        "claude-sonnet-5": { status: ENTITLEMENT.ALLOWED }
        // 5.5 deliberately absent → unverified inventory only
      }
    }
  });
  const byKey = Object.fromEntries(catalog.map((c) => [c.candidateKey, c]));
  assert.equal(byKey["claude::claude-opus-5-5"].entitlement, ENTITLEMENT.UNVERIFIED);
  assert.equal(byKey["claude::claude-sonnet-5-5"].entitlement, ENTITLEMENT.UNVERIFIED);
  assert.equal(byKey["claude::claude-opus-5-5"].lifecycle, "current", "unverified 5.5 stays cataloged as current inventory");
  assert.equal(byKey["claude::claude-sonnet-5-5"].lifecycle, "current");
  assert.equal(byKey["claude::claude-opus-5"].lifecycle, "current", "allowed Opus 5 is not retired by unverified 5.5");
  assert.equal(byKey["claude::claude-sonnet-5"].lifecycle, "current");

  const scoredAll = scoreAvailableModels(providerCatalogs, aa);
  const pool = buildRecommendationPool(scoredAll, catalog);
  const keys = pool.map((c) => c.candidateKey);
  assert.ok(keys.includes("claude::claude-opus-5"));
  assert.ok(keys.includes("claude::claude-sonnet-5"));
  assert.ok(!keys.includes("claude::claude-opus-5-5"), "unverified 5.5 is inventory, not recommendable");
  assert.ok(!keys.includes("claude::claude-sonnet-5-5"));
});

test("buildRecommendationPool admits every lifecycle value — superseded, current and unknown all stay recommendable while accessible", () => {
  const aa = [
    { slug: "claude-opus-4-6", name: "Claude Opus 4.6", intelligenceIndex: 40, codingIndex: 40 },
    { slug: "claude-opus-5", name: "Claude Opus 5", intelligenceIndex: 55, codingIndex: 55 },
    { slug: "kimi-k2.7-code", name: "Kimi K2.7 Code", intelligenceIndex: 45, codingIndex: 45 }
  ];
  const providerCatalogs = [
    { adapterId: "claude", models: [{ id: "claude-opus-4-6", displayName: "Claude Opus 4.6" }, { id: "claude-opus-5", displayName: "Claude Opus 5" }] },
    { adapterId: "opencode-go", models: [{ id: "kimi-k2.7-code", displayName: "Kimi K2.7 Code" }] }
  ];
  const scoredAll = scoreAvailableModels(providerCatalogs, aa);
  const catalog = buildCompleteCandidateCatalog(providerCatalogs, aa, {
    modelEntitlement: {
      claude: {
        "claude-opus-4-6": { status: ENTITLEMENT.ALLOWED },
        "claude-opus-5": { status: ENTITLEMENT.ALLOWED }
      }
    }
  });
  const pool = buildRecommendationPool(scoredAll, catalog);
  const keys = pool.map((c) => c.candidateKey);
  assert.ok(keys.includes("claude::claude-opus-4-6"), "the real, strictly older opus generation stays: superseded is lineage information");
  assert.ok(keys.includes("claude::claude-opus-5"), "the real current generation stays");
  // kimi-k2.7-code has no recognized lineage (unknown) — must NOT be excluded.
  assert.ok(keys.includes("opencode-go::kimi-k2.7-code"));
});

test("buildRecommendationPool keeps scoreAvailableModels' own real fields untouched and attaches identity fields alongside — resourceCost never blended with priceInputPerMTok", () => {
  const aa = [{ slug: "glm-5.3-flash", name: "GLM 5.3 Flash", intelligenceIndex: 40, codingIndex: 50, priceInputPerMTok: 0.15 }];
  const providerCatalogs = [{
    adapterId: "opencode-go",
    models: [{ id: "glm-5.3-flash", displayName: "GLM-5.3-Flash", costInputPerMTok: 0.15, costOutputPerMTok: 0.5 }]
  }];
  const scoredAll = scoreAvailableModels(providerCatalogs, aa);
  const catalog = buildCompleteCandidateCatalog(providerCatalogs, aa);
  const pool = buildRecommendationPool(scoredAll, catalog);
  const candidate = pool[0];
  assert.equal(candidate.intelligenceIndex, 40);
  assert.equal(candidate.codingIndex, 50);
  assert.equal(candidate.priceInputPerMTok, 0.15);
  assert.equal(candidate.modelName, "GLM-5.3-Flash");
  assert.equal(candidate.accessMode, "automatic", "a real, named OpenCode Go model is a real automatic candidate now");
  assert.deepEqual(candidate.resourceCost, { inputPerMTok: 0.15, outputPerMTok: 0.5 });
  assert.notEqual(candidate.resourceCost.inputPerMTok, undefined);
  // The two cost signals coexist, never merged into one another.
  assert.notEqual(candidate.priceInputPerMTok, candidate.resourceCost);
});

test("buildRecommendationPool keeps real manual-only candidates (OpenCode Zen, Cursor's own opaque 'auto') — a caller must never silently drop them", () => {
  const aa = [{ slug: "glm-5.3-flash", name: "GLM 5.3 Flash", intelligenceIndex: 50, codingIndex: 60 }];
  const providerCatalogs = [{ adapterId: "opencode-zen", models: [{ id: "glm-5.3-flash", displayName: "GLM-5.3-Flash" }] }];
  const scoredAll = scoreAvailableModels(providerCatalogs, aa);
  const catalog = buildCompleteCandidateCatalog(providerCatalogs, aa);
  const pool = buildRecommendationPool(scoredAll, catalog);
  assert.equal(pool.length, 1);
  assert.equal(pool[0].accessMode, "manual");
});

test("buildAutomaticExecutionPool requires BOTH accessMode automatic AND real current eligibility — never alters or drops the Recommendation Pool itself", () => {
  const aa = [
    { slug: "gpt-6-astra", name: "GPT-6 Astra", intelligenceIndex: 55, codingIndex: 70 },
    { slug: "glm-5.3-flash", name: "GLM 5.3 Flash", intelligenceIndex: 50, codingIndex: 60 }
  ];
  const providerCatalogs = [
    { adapterId: "codex", models: [{ id: "gpt-6-astra", displayName: "GPT-6-Astra" }] },
    { adapterId: "opencode-zen", models: [{ id: "glm-5.3-flash", displayName: "GLM-5.3-Flash" }] }
  ];
  const scoredAll = scoreAvailableModels(providerCatalogs, aa);
  const catalog = buildCompleteCandidateCatalog(providerCatalogs, aa);
  const recommendationPool = buildRecommendationPool(scoredAll, catalog);

  const bothEligible = { codex: { ok: true }, "opencode-zen": { ok: true } };
  const automaticPool = buildAutomaticExecutionPool(recommendationPool, bothEligible);
  // OpenCode Zen is manual-only until its own Go/Zen billing-attribution proof lands — never appears here even when eligible.
  assert.deepEqual(automaticPool.map((c) => c.candidateKey), ["codex::gpt-6-astra"]);
  // The Recommendation Pool itself is completely unaffected.
  assert.equal(recommendationPool.length, 2);

  const codexNotEligible = { codex: { ok: false, reason: "quota exhausted" }, "opencode-zen": { ok: true } };
  assert.deepEqual(buildAutomaticExecutionPool(recommendationPool, codexNotEligible), []);
});

test("buildAutomaticExecutionPool includes a real, named OpenCode Go model once eligible — Go is a real automatic candidate now, same as Codex/Claude/Cursor", () => {
  const aa = [{ slug: "kimi-k2.7-code", name: "Kimi K2.7 Code", intelligenceIndex: 50, codingIndex: 60 }];
  const providerCatalogs = [{ adapterId: "opencode-go", models: [{ id: "kimi-k2.7-code", displayName: "Kimi K2.7 Code" }] }];
  const scoredAll = scoreAvailableModels(providerCatalogs, aa);
  const catalog = buildCompleteCandidateCatalog(providerCatalogs, aa);
  const recommendationPool = buildRecommendationPool(scoredAll, catalog);
  const automaticPool = buildAutomaticExecutionPool(recommendationPool, { "opencode-go": { ok: true } });
  assert.deepEqual(automaticPool.map((c) => c.candidateKey), ["opencode-go::kimi-k2.7-code"]);
});

test("buildAutomaticExecutionPool includes a real, named Cursor model once eligible — Cursor is a real automatic candidate now, same as Codex/Claude", () => {
  const aa = [{ slug: "gpt-5.3-codex", name: "Codex 5.3", intelligenceIndex: 50, codingIndex: 60 }];
  const providerCatalogs = [{ adapterId: "cursor", models: [{ id: "gpt-5.3-codex", displayName: "Codex 5.3" }] }];
  const scoredAll = scoreAvailableModels(providerCatalogs, aa);
  const catalog = buildCompleteCandidateCatalog(providerCatalogs, aa);
  const recommendationPool = buildRecommendationPool(scoredAll, catalog);
  const automaticPool = buildAutomaticExecutionPool(recommendationPool, { cursor: { ok: true } });
  assert.deepEqual(automaticPool.map((c) => c.candidateKey), ["cursor::gpt-5.3-codex"]);
});

test("INTEGRATION: feeding the Recommendation Pool into buildAiTeam as its `models` argument lets a real superseded generation compete on its own evidence, with no change to buildAiTeam's own ranking logic", () => {
  const aa = [
    { slug: "claude-opus-4-6", name: "Claude Opus 4.6", intelligenceIndex: 90, codingIndex: 90 },
    { slug: "claude-opus-5", name: "Claude Opus 5", intelligenceIndex: 60, codingIndex: 60 }
  ];
  const providerCatalogs = [{
    adapterId: "claude",
    models: [{ id: "claude-opus-4-6", displayName: "Claude Opus 4.6" }, { id: "claude-opus-5", displayName: "Claude Opus 5" }]
  }];
  const scoredAll = scoreAvailableModels(providerCatalogs, aa);
  const catalog = buildCompleteCandidateCatalog(providerCatalogs, aa, {
    modelEntitlement: {
      claude: {
        "claude-opus-4-6": { status: ENTITLEMENT.ALLOWED },
        "claude-opus-5": { status: ENTITLEMENT.ALLOWED }
      }
    }
  });
  const recommendationPool = buildRecommendationPool(scoredAll, catalog);
  const eligibility = { claude: { ok: true } };

  // The older opus-4-6 scores higher; lifecycle no longer hides it.
  // S21 keeps frontier models off cell leads; this fixture pins lifecycle filtering, so it uses a registry without that restriction.
  const mechanics = { roleCatalog: { registry: Object.fromEntries(Object.entries(ROLE_REGISTRY).map(([role, entry]) => [role, { ...entry, cellLead: false }])) } };
  // T38: two Claude models hold at most four roles under the hard cap, and the composition search keeps the most critical seats;
  // the lifecycle assertion is about the Technical Lead, so only that role is built.
  const techLeadOnly = { "Technical Lead": ROLE_REGISTRY["Technical Lead"].capabilities };
  const teamFromRawScored = buildAiTeam(scoredAll, eligibility, undefined, techLeadOnly, mechanics);
  assert.equal(teamFromRawScored.find((t) => t.role === "Technical Lead").primary.modelId, "claude-opus-4-6");

  // The Recommendation Pool keeps it: the newer generation gets no automatic priority.
  const teamFromPool = buildAiTeam(recommendationPool, eligibility, undefined, techLeadOnly, mechanics);
  assert.equal(teamFromPool.find((t) => t.role === "Technical Lead").primary.modelId, "claude-opus-4-6");
});

test("Codex/Cursor/OpenCode-Go get entitlement not_applicable and stay in automatic when eligible", () => {
  const aa = [
    { slug: "gpt-6-astra", name: "GPT-6 Astra", intelligenceIndex: 55, codingIndex: 70 },
    { slug: "gpt-5.3-codex", name: "Codex 5.3", intelligenceIndex: 50, codingIndex: 60 },
    { slug: "kimi-k2.7-code", name: "Kimi K2.7 Code", intelligenceIndex: 45, codingIndex: 45 }
  ];
  const providerCatalogs = [
    { adapterId: "codex", models: [{ id: "gpt-6-astra", displayName: "GPT-6-Astra" }] },
    { adapterId: "cursor", models: [{ id: "gpt-5.3-codex", displayName: "Codex 5.3" }] },
    { adapterId: "opencode-go", models: [{ id: "kimi-k2.7-code", displayName: "Kimi K2.7 Code" }] }
  ];
  const catalog = buildCompleteCandidateCatalog(providerCatalogs, aa);
  for (const candidate of catalog) {
    assert.equal(candidate.entitlement, ENTITLEMENT.NOT_APPLICABLE);
    assert.equal(candidate.entitlementReason, null);
  }
  const scoredAll = scoreAvailableModels(providerCatalogs, aa);
  const recommendationPool = buildRecommendationPool(scoredAll, catalog);
  const automaticPool = buildAutomaticExecutionPool(recommendationPool, {
    codex: { ok: true }, cursor: { ok: true }, "opencode-go": { ok: true }
  });
  assert.deepEqual(
    automaticPool.map((c) => c.candidateKey).sort(),
    ["codex::gpt-6-astra", "cursor::gpt-5.3-codex", "opencode-go::kimi-k2.7-code"].sort()
  );
});

test("REGRESSION: claude-fable-5-1 with entitlement denied + eligibility.claude={ok:true} appears in NEITHER recommendation nor automatic pool", () => {
  const aa = [
    { slug: "claude-fable-5-1", name: "Claude Fable 5.1", intelligenceIndex: 90, codingIndex: 90 },
    { slug: "claude-opus-5", name: "Claude Opus 5", intelligenceIndex: 60, codingIndex: 60 }
  ];
  const providerCatalogs = [{
    adapterId: "claude",
    models: [
      { id: "claude-fable-5-1", displayName: "Claude Fable 5.1" },
      { id: "claude-opus-5", displayName: "Claude Opus 5" }
    ]
  }];
  const modelEntitlement = {
    claude: {
      "claude-fable-5-1": { status: ENTITLEMENT.DENIED, reason: "Credits required to use this model" },
      "claude-opus-5": { status: ENTITLEMENT.ALLOWED, reason: null }
    }
  };
  const catalog = buildCompleteCandidateCatalog(providerCatalogs, aa, { modelEntitlement });
  assert.equal(catalog.find((c) => c.modelId === "claude-fable-5-1").entitlement, ENTITLEMENT.DENIED);
  const scoredAll = scoreAvailableModels(providerCatalogs, aa);
  const recommendationPool = buildRecommendationPool(scoredAll, catalog);
  const keys = recommendationPool.map((c) => c.candidateKey);
  assert.ok(!keys.includes("claude::claude-fable-5-1"), "denied Fable must leave recommendation");
  assert.ok(keys.includes("claude::claude-opus-5"), "allowed sibling stays recommendable");
  const automaticPool = buildAutomaticExecutionPool(recommendationPool, { claude: { ok: true } });
  assert.ok(!automaticPool.some((c) => c.modelId === "claude-fable-5-1"));
  assert.ok(automaticPool.some((c) => c.modelId === "claude-opus-5"), "allowed Claude may auto-launch when eligible");
});

test("REGRESSION: Cursor's own real entitlement now gates recommendation/automatic pools — previously discarded by a Claude-only condition", () => {
  const aa = [{ slug: "claude-fable-5-1", name: "Claude Fable 5.1", intelligenceIndex: 90, codingIndex: 90 }];
  const providerCatalogs = [{
    adapterId: "cursor",
    models: [{ id: "claude-fable-5-1", displayName: "Claude Fable 5.1" }]
  }];
  const modelEntitlement = {
    cursor: { "claude-fable-5-1": { status: ENTITLEMENT.DENIED, reason: "Other Models quota exhausted" } }
  };
  const catalog = buildCompleteCandidateCatalog(providerCatalogs, aa, { modelEntitlement });
  assert.equal(catalog[0].entitlement, ENTITLEMENT.DENIED, "Cursor's real per-model entitlement must reach the Complete Candidate Catalog, not fall back to not_applicable");
  const scoredAll = scoreAvailableModels(providerCatalogs, aa);
  const recommendationPool = buildRecommendationPool(scoredAll, catalog);
  assert.deepEqual(recommendationPool, [], "a denied Cursor-proxied model must never be recommended");
  const automaticPool = buildAutomaticExecutionPool(recommendationPool, { cursor: { ok: true } });
  assert.deepEqual(automaticPool, [], "a denied Cursor-proxied model must never auto-launch even when Cursor itself is eligible");
});

test("REGRESSION: without entitlement data, Claude is manual-only — absent from recommendations but retained with metadata for explicit selection", () => {
  const aa = [
    { slug: "claude-fable-5-1", name: "Claude Fable 5.1", intelligenceIndex: 90, codingIndex: 90 },
    { slug: "claude-opus-5", name: "Claude Opus 5", intelligenceIndex: 60, codingIndex: 60 }
  ];
  const providerCatalogs = [{
    adapterId: "claude",
    models: [
      { id: "claude-fable-5-1", displayName: "Claude Fable 5.1" },
      { id: "claude-opus-5", displayName: "Claude Opus 5" }
    ]
  }];
  const catalog = buildCompleteCandidateCatalog(providerCatalogs, aa);
  for (const candidate of catalog) {
    assert.equal(candidate.entitlement, ENTITLEMENT.UNVERIFIED);
  }
  const scoredAll = scoreAvailableModels(providerCatalogs, aa);
  const { recommendationPool, manualSelectionPool } = buildScoredCandidatePools(scoredAll, catalog);
  assert.deepEqual(recommendationPool, [], "unverified Claude must never become a quality leader, orchestrator, fallback, or analyst recommendation");
  assert.equal(manualSelectionPool.length, 2);
  assert.ok(manualSelectionPool.every((c) => c.entitlement === ENTITLEMENT.UNVERIFIED));
  const automaticPool = buildAutomaticExecutionPool(recommendationPool, { claude: { ok: true } });
  assert.deepEqual(automaticPool, [], "unverified Claude must never auto-launch even when provider-eligible");
});

test("buildScoredCandidatePools excludes denied Claude from both recommendation and explicit manual selection", () => {
  const aa = [{ slug: "claude-fable-5-1", name: "Claude Fable 5.1", intelligenceIndex: 99, codingIndex: 99 }];
  const providerCatalogs = [{ adapterId: "claude", models: [{ id: "claude-fable-5-1", displayName: "Claude Fable 5.1" }] }];
  const catalog = buildCompleteCandidateCatalog(providerCatalogs, aa, {
    modelEntitlement: { claude: { "claude-fable-5-1": { status: ENTITLEMENT.DENIED, reason: "Credits required" } } }
  });
  const pools = buildScoredCandidatePools(scoreAvailableModels(providerCatalogs, aa), catalog);
  assert.deepEqual(pools.recommendationPool, []);
  assert.deepEqual(pools.manualSelectionPool, []);
  // T24: the denied candidate is kept apart as comparison evidence / exclusion cause, never a selectable pool.
  assert.deepEqual(pools.deniedPool.map((c) => [c.candidateKey, c.entitlement, c.entitlementReason]), [["claude::claude-fable-5-1", ENTITLEMENT.DENIED, "Credits required"]]);
});

test("buildScoredCandidatePools keeps a superseded denied candidate out of the selection pools and records it in the evidence-only denied pool", () => {
  const aa = [
    { slug: "claude-opus-4-8", name: "Claude Opus 4.8", intelligenceIndex: 50, codingIndex: 50 },
    { slug: "claude-opus-5", name: "Claude Opus 5", intelligenceIndex: 60, codingIndex: 60 }
  ];
  const providerCatalogs = [{ adapterId: "claude", models: [{ id: "claude-opus-4-8" }, { id: "claude-opus-5" }] }];
  const catalog = buildCompleteCandidateCatalog(providerCatalogs, aa, {
    modelEntitlement: { claude: { "claude-opus-4-8": { status: ENTITLEMENT.DENIED, reason: "x" }, "claude-opus-5": { status: ENTITLEMENT.ALLOWED, reason: null } } }
  });
  const pools = buildScoredCandidatePools(scoreAvailableModels(providerCatalogs, aa), catalog);
  assert.deepEqual(pools.deniedPool.map((c) => c.modelId), ["claude-opus-4-8"], "denied evidence is kept as comparison evidence whatever the lifecycle");
  assert.deepEqual(pools.manualSelectionPool.map((c) => c.modelId), ["claude-opus-5"]);
});

test("S28 automatic candidates collapse dated AA aliases deterministically without losing explicit dated selection", () => {
  const aa = [{ slug: "claude-4-5-haiku", name: "Claude Haiku 4.5", intelligenceIndex: 15.4, gpqa: .646, hle: .042, sciCode: null, codingIndex: null, priceInputPerMTok: 1, priceOutputPerMTok: 5 }];
  const ids = ["claude-haiku-4-5-20251001", "claude-haiku-4-5"];
  for (const ordered of [ids, [...ids].reverse()]) {
    const catalogs = [{ adapterId: "claude", models: ordered.map(id => ({ id })) }];
    const catalog = buildCompleteCandidateCatalog(catalogs, aa, {
      modelEntitlement: { claude: Object.fromEntries(ids.map(id => [id, { status: ENTITLEMENT.ALLOWED }])) }
    });
    const pools = buildScoredCandidatePools(scoreAvailableModels(catalogs, aa), catalog);
    assert.deepEqual(pools.recommendationPool.map(model => model.modelId), ["claude-haiku-4-5"]);
    assert.ok(pools.manualSelectionPool.some(model => model.modelId === ids[0]), "explicit overrides retain the exact dated CLI id");
    assert.ok(catalog.some(model => model.modelId === ids[0]));
  }
});

test("buildGenerationInventory holds every non-denied row (unverified and unscored included) without ever widening the executable pools", () => {
  const providerCatalogs = [{ adapterId: "claude", models: [{ id: "claude-opus-4-6" }, { id: "claude-opus-5-5" }, { id: "claude-opus-4-7" }, { id: "claude-unscored-9" }] }];
  const aaModels = [{ name: "Claude Opus 4.6", slug: "claude-opus-4-6", intelligenceIndex: 70, codingIndex: 70 }, { name: "Claude Opus 5.5", slug: "claude-opus-5-5", intelligenceIndex: 80, codingIndex: 80 },
    { name: "Claude Opus 4.7", slug: "claude-opus-4-7", intelligenceIndex: 75, codingIndex: 75 }];
  const modelEntitlement = { claude: { "claude-opus-4-6": { status: ENTITLEMENT.ALLOWED }, "claude-opus-4-7": { status: ENTITLEMENT.DENIED }, "claude-opus-5-5": { status: ENTITLEMENT.UNVERIFIED } } };
  const catalog = buildCompleteCandidateCatalog(providerCatalogs, aaModels, { modelEntitlement });
  const scored = aaModels.map((model) => ({ adapterId: "claude", modelId: model.slug, intelligenceIndex: model.intelligenceIndex, codingIndex: model.codingIndex, priceInputPerMTok: 1, priceOutputPerMTok: 5 }));
  const inventory = buildGenerationInventory(scored, catalog);
  const byId = Object.fromEntries(inventory.map((row) => [row.modelId, row]));
  assert.deepEqual(Object.keys(byId).sort(), ["claude-opus-4-6", "claude-opus-5-5", "claude-unscored-9"], "a denied model is not part of the inventory");
  assert.equal(byId["claude-opus-5-5"].entitlement, ENTITLEMENT.UNVERIFIED, "unverified access is kept as the fact it is");
  assert.equal(byId["claude-opus-5-5"].generation, 5.5);
  assert.equal(byId["claude-opus-5-5"].priceInputPerMTok, 1, "scored rows keep their signals");
  assert.equal(byId["claude-unscored-9"].intelligenceIndex, null, "an unscored row has no signals: never imputed");
  const { recommendationPool } = buildScoredCandidatePools(scored, catalog);
  assert.deepEqual(recommendationPool.map((row) => row.modelId), ["claude-opus-4-6"], "the inventory is a separate view: the executable pool still holds only verified access");
});

test("a fused Claude generation stays unknown in both catalog id orders", () => {
  for (const id of ["claude-sonnet-35", "claude-35-sonnet", "claude-sonnet-35-20251001", "claude-35-sonnet-thinking"]) {
    assert.equal(resolveLineage(id), null, id);
  }
});

test("an accessible compact Claude id cannot mark an actual generation superseded", () => {
  const compact = "claude-sonnet-35";
  const current = "claude-sonnet-5-5";
  const models = [compact, current].map(id => ({ id }));
  const catalog = buildCompleteCandidateCatalog([{ adapterId: "claude", models }], [], {
    modelEntitlement: { claude: Object.fromEntries(models.map(({ id }) => [id, { status: ENTITLEMENT.ALLOWED }])) }
  });
  const byId = Object.fromEntries(catalog.map(row => [row.modelId, row]));
  assert.equal(byId[compact].modelId, compact);
  assert.equal(byId[compact].entitlement, ENTITLEMENT.ALLOWED);
  assert.equal(byId[compact].lifecycle, "unknown");
  assert.equal(byId[current].lifecycle, "current");
  assert.equal(byId[current].newerGenerationKnown, false);
});
