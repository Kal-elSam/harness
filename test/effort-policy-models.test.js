// Slice 7 (official-team-readiness T7): per-model efforts from discovery are the
// source of allowed efforts; the static provider list stays the fallback; an
// unsupported effort is refused with a reason.
import test from "node:test";
import assert from "node:assert/strict";
import { PROVIDER_EFFORT_LEVELS, allowedEfforts, checkEffort, chooseEffort } from "../src/global/team/effort-policy.js";

const ASTRA = ["low", "medium", "high", "xhigh", "ultra"];
const HAIKU = ["low", "medium", "high"];

test("the model's own effort list is the source; the static provider list is the fallback", () => {
  assert.deepEqual(allowedEfforts({ provider: "codex", supportedEfforts: ASTRA }), { levels: ASTRA, source: "model" });
  assert.deepEqual(allowedEfforts({ provider: "claude", supportedEfforts: ["max", "low", "high", "medium"] }), { levels: ["low", "medium", "high", "max"], source: "model" });
  assert.deepEqual(allowedEfforts({ provider: "codex" }), { levels: [...PROVIDER_EFFORT_LEVELS.codex], source: "provider_fallback" });
  assert.deepEqual(allowedEfforts({ provider: "claude", supportedEfforts: ["turbo"] }), { levels: [...PROVIDER_EFFORT_LEVELS.claude], source: "provider_fallback" });
  assert.deepEqual(allowedEfforts({ provider: "opencode" }), { levels: [], source: "none" });
  // The fallback itself is unchanged.
  assert.deepEqual(PROVIDER_EFFORT_LEVELS, { codex: ["low", "medium", "high"], claude: ["low", "medium", "high"] });
});

test("an unsupported effort is refused with a reason; a listed one is allowed", () => {
  assert.deepEqual(checkEffort({ provider: "codex", modelId: "gpt-6-astra", effort: "ultra", supportedEfforts: ASTRA }), { allowed: true, effort: "ultra", source: "model" });
  const refused = checkEffort({ provider: "claude", modelId: "claude-haiku-5-5", effort: "xhigh", supportedEfforts: HAIKU });
  assert.equal(refused.allowed, false);
  assert.equal(refused.reason, "effort_unsupported");
  assert.equal(refused.effort, "xhigh");
  assert.match(refused.detail, /xhigh is not a supported effort of claude-haiku-5-5 \(supported: low, medium, high; source: model\)/);
  // Without a model list only the static levels pass: ultra is refused, never sent.
  assert.equal(checkEffort({ provider: "codex", modelId: "gpt-x", effort: "ultra" }).reason, "effort_unsupported");
  assert.equal(checkEffort({ provider: "codex", modelId: "gpt-x", effort: "high" }).allowed, true);
  assert.equal(checkEffort({ provider: "opencode", modelId: "m", effort: "low" }).reason, "effort_unsupported");
});

test("chooseEffort only returns a level the model lists", () => {
  // Demanding role on a model without high: the nearest listed level at or above the base.
  assert.equal(chooseEffort({ role: "Reviewer", tier: "demanding", provider: "codex", supportedEfforts: ["low", "xhigh"] }).effort, "xhigh");
  assert.equal(chooseEffort({ role: "Builder", tier: "standard", provider: "claude", supportedEfforts: HAIKU, risk: "high" }).effort, "high");
  assert.equal(chooseEffort({ role: "Builder", tier: "standard", provider: "codex", supportedEfforts: ["low", "medium"], quotaRemainingPercent: 10 }).effort, "low");
  // No list: the existing tier rule on the static levels, unchanged.
  assert.equal(chooseEffort({ role: "Reviewer", tier: "demanding", provider: "codex", risk: "high" }).effort, "high");
});
