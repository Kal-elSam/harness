import test from "node:test";
import assert from "node:assert/strict";
import { createCapabilityRegistry, bestEvidence } from "../src/global/intelligence/model-capability-registry.js";
import { ingestArtificialAnalysisEvidence, ingestHuggingFaceLeaderboardEvidence, matchHuggingFaceEntries } from "../src/global/intelligence/model-capability-registry-sources.js";

const AA_MODELS = [
  { slug: "gpt-6-astra", name: "GPT-6 Astra", intelligenceIndex: 52.8, codingIndex: 76.9, mathIndex: null, priceInputPerMTok: 10, outputTokensPerSecond: 67.4 },
  { slug: "claude-fable-5-1", name: "Claude Fable 5.1", intelligenceIndex: 53.4, codingIndex: 81.6, mathIndex: null, priceInputPerMTok: 10, outputTokensPerSecond: 67.1 }
];

test("ingestArtificialAnalysisEvidence registers only real, matched models — never an unmatched catalog entry", () => {
  const registry = createCapabilityRegistry();
  ingestArtificialAnalysisEvidence(registry, [
    { adapterId: "codex", models: [{ id: "gpt-6-astra", displayName: "GPT-6 Astra" }, { id: "totally-unreleased-model" }] }
  ], AA_MODELS, { fetchedAt: "2026-09-12" });
  const identities = registry.listIdentities();
  assert.equal(identities.length, 1);
  assert.equal(identities[0].modelId, "gpt-6-astra");
});

test("ingestArtificialAnalysisEvidence records one evidence entry per real, non-null metric, never a fabricated value for a missing one", () => {
  const registry = createCapabilityRegistry();
  const aa = [{ slug: "partial-model", name: "Partial", intelligenceIndex: 40, codingIndex: null, mathIndex: null, priceInputPerMTok: 2, outputTokensPerSecond: null }];
  ingestArtificialAnalysisEvidence(registry, [{ adapterId: "codex", models: [{ id: "partial-model" }] }], aa, { fetchedAt: "2026-09-12" });
  const id = registry.registerIdentity("codex", "partial-model");
  const metrics = registry.getEvidence(id).map((e) => e.metric).sort();
  assert.deepEqual(metrics, ["intelligenceIndex", "priceInputPerMTok"]);
});

test("ingestArtificialAnalysisEvidence handles Cursor's plain-string catalog shape too", () => {
  const registry = createCapabilityRegistry();
  ingestArtificialAnalysisEvidence(registry, [{ adapterId: "cursor", models: ["gpt-6-astra"] }], AA_MODELS, { fetchedAt: "2026-09-12" });
  const identity = registry.listIdentities().find((i) => i.adapterId === "cursor");
  assert.equal(identity.modelId, "gpt-6-astra");
});

test("ingestArtificialAnalysisEvidence marks every entry unverified — AA's free tier never independently verifies a result", () => {
  const registry = createCapabilityRegistry();
  ingestArtificialAnalysisEvidence(registry, [{ adapterId: "codex", models: [{ id: "gpt-6-astra" }] }], AA_MODELS, { fetchedAt: "2026-09-12" });
  const id = registry.registerIdentity("codex", "gpt-6-astra");
  for (const entry of registry.getEvidence(id)) assert.equal(entry.verified, false);
});

test("a later, independently-verified source can be layered on top without disturbing AA's own evidence", () => {
  const registry = createCapabilityRegistry();
  ingestArtificialAnalysisEvidence(registry, [{ adapterId: "codex", models: [{ id: "gpt-6-astra" }] }], AA_MODELS, { fetchedAt: "2026-09-12" });
  const id = registry.registerIdentity("codex", "gpt-6-astra");
  registry.addEvidence(id, { metric: "codingIndex", value: 75.0, source: "huggingface-leaderboard", date: "2026-09-12", verified: true });
  assert.equal(registry.getEvidence(id, "codingIndex").length, 2);
  assert.equal(bestEvidence(registry, id, "codingIndex").source, "huggingface-leaderboard");
});

// Shaped exactly like real entries verified live against HF's HLE/GPQA
// leaderboards for OpenCode Go's real, HF-hosted open-weight models.
const HF_HLE_ENTRIES = [
  { rank: 2, value: 62.5, modelId: "zai-org/GLM-5.3", notes: "With tools.", verified: false },
  { rank: 4, value: 56, modelId: "moonshotai/Kimi-K3", verified: false },
  // A real duplicate: the same model can legitimately appear twice with a
  // different real config/harness — never averaged, never dropped.
  { rank: 31, value: 58.2, modelId: "zai-org/GLM-5.3", notes: "Without tools.", verified: true }
];

test("matchHuggingFaceEntries strips the org prefix and matches Kairo's bare catalog id", () => {
  const matches = matchHuggingFaceEntries("glm-5.3", HF_HLE_ENTRIES);
  assert.equal(matches.length, 2);
});

test("matchHuggingFaceEntries returns an empty array, never a guess, when nothing matches", () => {
  assert.deepEqual(matchHuggingFaceEntries("some-unreleased-model", HF_HLE_ENTRIES), []);
});

test("ingestHuggingFaceLeaderboardEvidence records every real duplicate submission as its own evidence entry, never averaged or deduplicated", () => {
  const registry = createCapabilityRegistry();
  ingestHuggingFaceLeaderboardEvidence(
    registry, [{ adapterId: "opencode-go", models: [{ id: "glm-5.3", displayName: "GLM 5.3" }] }],
    HF_HLE_ENTRIES, { metric: "hle", fetchedAt: "2026-09-12" }
  );
  const id = registry.registerIdentity("opencode-go", "glm-5.3");
  const entries = registry.getEvidence(id, "hle");
  assert.equal(entries.length, 2);
  assert.deepEqual(entries.map((e) => e.value).sort(), [58.2, 62.5]);
});

test("ingestHuggingFaceLeaderboardEvidence preserves HF's real per-entry verified flag, unlike AA's always-false", () => {
  const registry = createCapabilityRegistry();
  ingestHuggingFaceLeaderboardEvidence(
    registry, [{ adapterId: "opencode-go", models: [{ id: "glm-5.3" }] }],
    HF_HLE_ENTRIES, { metric: "hle", fetchedAt: "2026-09-12" }
  );
  const id = registry.registerIdentity("opencode-go", "glm-5.3");
  const best = bestEvidence(registry, id, "hle");
  assert.equal(best.verified, true);
  assert.equal(best.value, 58.2);
});

test("ingestHuggingFaceLeaderboardEvidence never registers an identity for a model with no real leaderboard match", () => {
  const registry = createCapabilityRegistry();
  ingestHuggingFaceLeaderboardEvidence(
    registry, [{ adapterId: "codex", models: [{ id: "gpt-6-astra" }] }],
    HF_HLE_ENTRIES, { metric: "hle", fetchedAt: "2026-09-12" }
  );
  assert.equal(registry.listIdentities().length, 0);
});

// Multi-variant ingestion (owner decision, data comparability): every AA effort row of a model is ingested for the
// variant-sensitive latency, each tagged with its effort-variant class; the single default row stays exactly as before.
const VARIANT_AA = [
  { slug: "claude-opus-4-6", name: "Claude Opus 4.6 (Non-reasoning, High)", intelligenceIndex: 40, codingIndex: 50, endToEndSeconds: 14.25, costPerTaskVariant: "claude-opus-4-6" },
  { slug: "claude-opus-4-6-adaptive", name: "Claude Opus 4.6 (Max)", intelligenceIndex: 46, codingIndex: 56, endToEndSeconds: 34.58 },
  { slug: "claude-opus-4-6-low", name: "Claude Opus 4.6 (Low)", intelligenceIndex: 41, codingIndex: 51, endToEndSeconds: 9.5 },
  { slug: "claude-opus-4-6-medium", name: "Claude Opus 4.6 (Medium)", intelligenceIndex: 43, codingIndex: 53, endToEndSeconds: null },
  { slug: "claude-opus-4-60", name: "Claude Opus 4.60 (Max)", endToEndSeconds: 1 },
  { slug: "claude-opus-5-5", name: "Claude Opus 5.5 (Max, Default Fallback)", intelligenceIndex: 60, endToEndSeconds: 758.34 },
  { slug: "claude-opus-5-5-medium", name: "Claude Opus 5.5 (Medium, Default Fallback)", endToEndSeconds: 27.25 },
  { slug: "claude-opus-5-5-xhigh", name: "Claude Opus 5.5 (Xhigh, Default Fallback)", endToEndSeconds: 142.93 },
  { slug: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High, Default Fallback)", endToEndSeconds: 42.06 },
  { slug: "gpt-6-luna", name: "GPT-6 Luna", intelligenceIndex: 30, endToEndSeconds: 104.21 }
];
const ingestVariants = (modelIds = ["claude-opus-4-6", "claude-opus-5-5", "gpt-6-luna"], rows = VARIANT_AA) => {
  const registry = createCapabilityRegistry();
  ingestArtificialAnalysisEvidence(registry, [{ adapterId: "claude", models: modelIds.map(id => ({ id })) }], rows, { fetchedAt: "2026-11-19" });
  return registry;
};
const latencyEntries = (registry, modelId) => registry.getEvidence(`claude:${modelId}`, "endToEndSeconds").map(e => [e.value, e.modelConfig]);

test("every AA effort row of a model is ingested for latency, tagged with its class; the default row comes first and stays untagged", () => {
  const registry = ingestVariants();
  assert.deepEqual(latencyEntries(registry, "claude-opus-4-6"), [[14.25, null], [34.58, "effort-variant:max"], [9.5, "effort-variant:low"]]);
  assert.deepEqual(latencyEntries(registry, "claude-opus-5-5"), [
    [758.34, null], [142.93, "effort-variant:xhigh"], [42.06, "effort-variant:high"], [27.25, "effort-variant:medium"]]);
});

test("variant rows never leak across models and rows with no latency are skipped", () => {
  const registry = ingestVariants();
  assert.equal(latencyEntries(registry, "claude-opus-4-6").some(([value]) => value === 1), false, "claude-opus-4-60 is another model");
  assert.equal(latencyEntries(registry, "claude-opus-4-6").some(([value]) => value === null), false, "the Medium row has no latency");
  assert.equal(latencyEntries(registry, "claude-opus-4-6").length, 3);
});

test("a model with no sibling rows keeps exactly its previous evidence", () => {
  const registry = ingestVariants();
  assert.deepEqual(latencyEntries(registry, "gpt-6-luna"), [[104.21, null]]);
});

test("the other metrics keep exactly their single default row: only latency is multiplied", () => {
  const withVariants = ingestVariants(["claude-opus-4-6"]);
  const defaultOnly = ingestVariants(["claude-opus-4-6"], [VARIANT_AA[0]]);
  for (const metric of ["intelligenceIndex", "codingIndex"]) {
    assert.deepEqual(withVariants.getEvidence("claude:claude-opus-4-6", metric), defaultOnly.getEvidence("claude:claude-opus-4-6", metric));
  }
  assert.deepEqual(withVariants.getEvidence("claude:claude-opus-4-6", "endToEndSeconds")[0], defaultOnly.getEvidence("claude:claude-opus-4-6", "endToEndSeconds")[0]);
});

test("the chosen sibling of a class does not depend on the order of the AA rows", () => {
  const twins = [
    { slug: "m", name: "M (Non-reasoning)", endToEndSeconds: 5 },
    { slug: "m-max", name: "M (Max)", endToEndSeconds: 90 },
    { slug: "m-adaptive", name: "M (Max)", endToEndSeconds: 80 }
  ];
  const forward = latencyEntries(ingestVariants(["m"], twins), "m");
  const backward = latencyEntries(ingestVariants(["m"], twins.slice().reverse()), "m");
  assert.deepEqual(forward, backward);
  assert.deepEqual(forward.filter(([, tag]) => tag), [[80, "effort-variant:max"]]);
});

test("the AA source declares measured provenance on its records", () => {
  const registry = ingestVariants();
  for (const entry of registry.getEvidence("claude:claude-opus-4-6")) assert.equal(entry.provenance, "measured");
});
