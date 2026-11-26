// Slice 7 (official-team-readiness T7): configuration identity. The key is
// adapterId::modelId::effort; an old adapterId::modelId key means effort
// unspecified; effort never creates another physical model identity.
import test from "node:test";
import assert from "node:assert/strict";
import {
  buildCompleteCandidateCatalog, configurationKey, modelConfigurations, parseConfigurationKey, physicalModelKey
} from "../src/global/intelligence/model-candidate-catalog.js";

test("the configuration key is adapterId::modelId::effort and an old key means effort unspecified", () => {
  assert.equal(configurationKey({ adapterId: "codex", modelId: "gpt-6.1-sol", effort: "xhigh" }), "codex::gpt-6.1-sol::xhigh");
  assert.equal(configurationKey({ adapterId: "claude", modelId: "claude-opus-5-5", effort: null }), "claude::claude-opus-5-5");
  assert.deepEqual(parseConfigurationKey("codex::gpt-6.1-sol::xhigh"), { adapterId: "codex", modelId: "gpt-6.1-sol", effort: "xhigh" });
  assert.deepEqual(parseConfigurationKey("claude::claude-opus-5-5"), { adapterId: "claude", modelId: "claude-opus-5-5", effort: null });
  for (const bad of ["", "codex", "codex::", "::gpt", "codex::gpt::high::x", "codex::gpt::HIGH", null, 42]) {
    assert.equal(parseConfigurationKey(bad), null, String(bad));
  }
  assert.throws(() => configurationKey({ adapterId: "codex", modelId: "gpt-6.1-sol", effort: "Very High" }), /effort/);
});

test("effort never creates another physical model identity", () => {
  const keys = ["codex::gpt-6.1-sol", "codex::gpt-6.1-sol::low", "codex::gpt-6.1-sol::xhigh"];
  assert.deepEqual([...new Set(keys.map(physicalModelKey))], ["codex::gpt-6.1-sol"]);
  assert.equal(physicalModelKey({ adapterId: "claude", modelId: "claude-opus-5-5", effort: "max" }), "claude::claude-opus-5-5");
  // The physical key equals the catalog candidateKey the max-two-roles cap already counts.
  const [identity] = buildCompleteCandidateCatalog([{ adapterId: "codex", models: [{ id: "gpt-6.1-sol" }] }], []);
  assert.equal(physicalModelKey("codex::gpt-6.1-sol::high"), identity.candidateKey);
});

test("one configuration per listed effort, none unlisted; no list keeps the single unspecified configuration", () => {
  const listed = modelConfigurations({ adapterId: "codex", modelId: "gpt-6-astra", supportedEfforts: ["low", "medium", "ultra"] });
  assert.deepEqual(listed.map((c) => c.configurationKey), ["codex::gpt-6-astra::low", "codex::gpt-6-astra::medium", "codex::gpt-6-astra::ultra"]);
  assert.deepEqual([...new Set(listed.map((c) => c.physicalKey))], ["codex::gpt-6-astra"]);
  assert.deepEqual(modelConfigurations({ adapterId: "claude", modelId: "claude-haiku-5-5" }),
    [{ configurationKey: "claude::claude-haiku-5-5", physicalKey: "claude::claude-haiku-5-5", adapterId: "claude", modelId: "claude-haiku-5-5", effort: null }]);
});

test("catalog identities carry the efforts, default effort and context window their source lists", () => {
  const catalog = buildCompleteCandidateCatalog([
    { adapterId: "codex", models: [
      { id: "gpt-6-astra", supportedReasoningEfforts: ["low", "medium", "high", "ultra"], defaultReasoningEffort: "low", contextWindow: 400000 },
      { id: "gpt-5.6-luna" }
    ] },
    { adapterId: "claude", models: [{ id: "claude-haiku-5-5", efforts: ["low", "medium", "high"], defaultEffort: "high", contextWindow: 200000 }] }
  ], []);
  const byId = Object.fromEntries(catalog.map((identity) => [identity.modelId, identity]));
  assert.deepEqual([byId["gpt-6-astra"].supportedEfforts, byId["gpt-6-astra"].defaultEffort, byId["gpt-6-astra"].contextWindow], [["low", "medium", "high", "ultra"], "low", 400000]);
  assert.deepEqual([byId["claude-haiku-5-5"].supportedEfforts, byId["claude-haiku-5-5"].defaultEffort, byId["claude-haiku-5-5"].contextWindow], [["low", "medium", "high"], "high", 200000]);
  // A row without them keeps the previous identity shape.
  for (const field of ["supportedEfforts", "defaultEffort", "contextWindow"]) assert.equal(field in byId["gpt-5.6-luna"], false, field);
});
