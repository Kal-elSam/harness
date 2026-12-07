import test from "node:test";
import assert from "node:assert/strict";
import { buildAiTeam, buildEfficientTeam } from "../src/global/intelligence/model-intelligence.js";

// D1 (S13 R3/R4, cost-diversified-team S2): a light role takes the cheapest floor-qualified resource with room,
// and a resource that already holds one role has room for a second. Synthetic Inversion-shaped input, invented names.
const eligibility = { codex: { ok: true }, claude: { ok: true } };
const row = (adapterId, modelId, score, price) => ({ adapterId, modelId,
  intelligenceIndex: score, codingIndex: score, agenticIndex: score,
  priceInputPerMTok: price / 2, priceOutputPerMTok: price / 2, accessMode: "automatic" });
// codex: mid-price measured model plus a below-floor cheap one. claude: top-price model plus a below-floor cheap one.
const midCodex = row("codex", "a-mid", 80, 12);
const topClaude = row("claude", "b-top", 60, 30);
const lowClaude = row("claude", "b-low", 5, 2);
const lowCodex = row("codex", "a-low", 5, 1);
const providerCapacity = {
  codex: { quotaRemainingPercent: 95, quotaPaceFactor: 1 },
  claude: { quotaRemainingPercent: 30, quotaPaceFactor: 1 }
};
const CODING = ["coding", "agenticExecution"];
const rolesOf = names => Object.fromEntries(names.map(name => [name, { required: name === "Reviewer" ? ["reasoning", "coding"] : CODING }]));
const build = (models, names) => buildAiTeam(models, eligibility, null, rolesOf(names), { strictModelCap: true, providerCapacity });
const seat = (team, role) => team.find(entry => entry.role === role);
const blockOf = (entry, modelId) => entry.selection.evaluated.find(candidate => candidate.modelId === modelId).blockedBy;
const holdersOf = team => {
  const counts = {};
  for (const entry of team) counts[entry.primary.modelId] = (counts[entry.primary.modelId] ?? 0) + 1;
  return counts;
};
const models = () => [midCodex, topClaude, lowClaude, lowCodex];

test("D1: a light role takes a second role on the cheaper qualified model before a pricier free one", () => {
  const team = build(models(), ["Builder", "Deliverer"]);
  const builder = seat(team, "Builder");
  const deliverer = seat(team, "Deliverer");
  assert.equal(builder.primary.modelId, "a-mid");
  assert.equal(builder.primary.adapterId, "codex");
  assert.equal(deliverer.primary.modelId, "a-mid");
  assert.equal(deliverer.primary.adapterId, "codex");
  assert.equal(team.some(entry => entry.primary.modelId === "b-top"), false);
  assert.deepEqual(holdersOf(team), { "a-mid": 2 });
  // The cheaper model holding one role is not reported as blocked by the model cap.
  for (const modelId of ["a-mid", "b-top", "b-low", "a-low"]) assert.equal(blockOf(deliverer, modelId), null, modelId);
  assert.match(deliverer.selection.capReason, /Light role took a second role on a cheaper qualified model/);
  assert.doesNotMatch(deliverer.selection.capReason, /exceeded/);
});

test("D1: reviewer independence from the Builder provider and the two-role limit still hold", () => {
  const team = build(models(), ["Builder", "Deliverer", "Reviewer"]);
  assert.equal(seat(team, "Builder").primary.adapterId, "codex");
  assert.equal(seat(team, "Reviewer").primary.adapterId, "claude");
  assert.equal(seat(team, "Reviewer").primary.modelId, "b-top");
  assert.equal(seat(team, "Deliverer").primary.modelId, "a-mid");
  assert.equal(Math.max(...Object.values(holdersOf(team))), 2);
});

test("D1: a third role never lands on a model already holding two roles", () => {
  const team = build(models(), ["Builder", "Deliverer", "Test Repro Runner", "Explorer"]);
  assert.equal(seat(team, "Builder").primary.modelId, "a-mid");
  assert.equal(seat(team, "Deliverer").primary.modelId, "a-mid");
  assert.equal(seat(team, "Test Repro Runner").primary.modelId, "b-top");
  assert.equal(seat(team, "Explorer").primary.modelId, "b-top");
  assert.deepEqual(holdersOf(team), { "a-mid": 2, "b-top": 2 });
  assert.equal(blockOf(seat(team, "Test Repro Runner"), "a-mid"), "model_cap");
  assert.equal(blockOf(seat(team, "Explorer"), "a-mid"), "model_cap");
});

test("D1: a standard role seats as before and carries no second-role explanation", () => {
  const builder = seat(build(models(), ["Builder", "Deliverer"]), "Builder");
  assert.equal(builder.primary.modelId, "a-mid");
  assert.equal(builder.primary.adapterId, "codex");
  assert.equal(blockOf(builder, "b-top"), null);
  assert.equal(builder.selection.capReason, undefined);
  // D1 (2026-12-07): the Builder uses its volume-adjusted weights (.10/.90, as before S25) and the reason states the efficiency rationale.
  assert.equal(builder.reason, "Best capability/cost trade-off for a standard role (capability weight 0.10, cost weight 0.90) among models meeting this role's quality floor; unknown cost ranks last. Role weights: coding 0.60, agenticExecution 0.40. Relative volume weight 1; pressure shift 0.00 (effective capability weight 0.10, cost weight 0.90). Builder choice: evidence-based quality 0.800 meets the role quality floor; among the eligible candidates it has the best efficiency, the lowest quota-adjusted cost per accepted task for its quality (per-task cost unreported; capability weight 0.10, cost weight 0.90); quota pressure shift 0.00 moves the weights toward cost, never below the floor. Discarded alternatives: b-top (quality 0.600, per-task cost unreported, lower efficiency (quality/quota-adjusted cost trade-off)); b-low (quality 0.050, per-task cost unreported, lower efficiency (quality/quota-adjusted cost trade-off)); a-low (quality 0.050, per-task cost unreported, lower efficiency (quality/quota-adjusted cost trade-off)).");
});

test("D1: a demanding role seats as before", () => {
  const team = build(models(), ["Builder", "Deliverer", "Technical Lead"]);
  const lead = seat(team, "Technical Lead");
  assert.equal(lead.primary.modelId, "a-mid");
  assert.equal(lead.primary.adapterId, "codex");
  // Explanation as produced before D1.
  assert.equal(lead.reason, "Best capability/cost trade-off for a demanding role (capability weight 0.90, cost weight 0.10) among models meeting this role's quality floor; unknown cost ranks last. Role weights: coding 0.50, agenticExecution 0.50. Relative volume weight 0.2; pressure shift 0.00 (effective capability weight 0.90, cost weight 0.10).");
  assert.equal(seat(team, "Deliverer").primary.modelId, "b-top");
  assert.equal(Math.max(...Object.values(holdersOf(team))), 2);
});

test("D1: a light role with a free cheapest qualified model seats there without a second role", () => {
  const cheap = row("claude", "b-cheap", 40, 1);
  const team = build([midCodex, topClaude, cheap, lowCodex], ["Builder", "Deliverer"]);
  const deliverer = seat(team, "Deliverer");
  assert.equal(deliverer.primary.modelId, "b-cheap");
  assert.equal(deliverer.primary.adapterId, "claude");
  assert.equal(blockOf(deliverer, "a-mid"), "model_cap");
  assert.doesNotMatch(deliverer.selection.capReason ?? "", /second role/);
  assert.deepEqual(holdersOf(team), { "a-mid": 1, "b-cheap": 1 });
});

const SECOND_ROLE = /Light role took a second role on a cheaper qualified model/;
const efficient = (modelRows, names, extra = {}) => buildEfficientTeam(modelRows, eligibility, null,
  { strictModelCap: true, providerCapacity, roleCapabilities: rolesOf(names), ...extra });

test("D1: efficient mode gives the light role a second role on the cheaper qualified model", () => {
  const team = efficient(models(), ["Builder", "Deliverer"]);
  assert.equal(seat(team, "Builder").primary.modelId, "a-mid");
  assert.equal(seat(team, "Deliverer").primary.modelId, "a-mid");
  assert.equal(seat(team, "Deliverer").primary.adapterId, "codex");
  assert.equal(blockOf(seat(team, "Deliverer"), "a-mid"), null);
  assert.match(seat(team, "Deliverer").selection.capReason, SECOND_ROLE);
  assert.deepEqual(holdersOf(team), { "a-mid": 2 });
});

// L126 re-pin: strictModelCap false no longer selects a looser rule, so it seats the same models and carries the same second-role explanation as strict.
test("D1: strictModelCap false takes the strict path: same models, same second-role explanation", () => {
  for (const team of [
    buildAiTeam(models(), eligibility, null, rolesOf(["Builder", "Deliverer"]), { strictModelCap: false, providerCapacity }),
    efficient(models(), ["Builder", "Deliverer"], { strictModelCap: false })
  ]) {
    assert.equal(seat(team, "Builder").primary.modelId, "a-mid");
    assert.equal(seat(team, "Deliverer").primary.modelId, "a-mid");
    assert.match(seat(team, "Deliverer").selection.capReason, SECOND_ROLE);
    assert.deepEqual(holdersOf(team), { "a-mid": 2 });
  }
});

// Exchange guard. Synthetic unpriced models on one provider, ranked by measured cost per task.
const measured = (modelId, index, cost) => ({ adapterId: "claude", modelId, codingIndex: index, agenticIndex: index,
  costPerTask: cost, accessMode: "automatic" });
const oneProvider = { claude: { quotaRemainingPercent: 90, quotaPaceFactor: 1 } };
const buildOne = (rows, names) => buildAiTeam(rows, eligibility, null, rolesOf(names), { strictModelCap: true, providerCapacity: oneProvider });

test("D1: the Builder/light exchange still happens when the stronger model beats the Builder fit by the margin", () => {
  const team = buildOne([measured("weak", 80, 1), measured("strong", 90, 10)], ["Builder", "Deliverer"]);
  assert.equal(seat(team, "Builder").primary.modelId, "strong");
  assert.equal(seat(team, "Deliverer").primary.modelId, "weak");
  // D1 (2026-12-07): the efficient Builder weights seat the cheap model first, so the exchange runs again (as before S25).
  for (const entry of team) assert.match(entry.selection.capReason, /Builder\/light-role exchange/);
  assert.doesNotMatch(seat(team, "Deliverer").selection.capReason, SECOND_ROLE);
});

test("D1: just below the Builder fit margin the light role takes the second role", () => {
  const team = buildOne([measured("weak", 86, 1), measured("strong", 90, 10)], ["Builder", "Deliverer"]);
  assert.equal(seat(team, "Builder").primary.modelId, "weak");
  assert.equal(seat(team, "Deliverer").primary.modelId, "weak");
  assert.match(seat(team, "Deliverer").selection.capReason, SECOND_ROLE);
  assert.deepEqual(holdersOf(team), { weak: 2 });
});

test("D1: a Builder listed after the light role leaves no model with three roles", () => {
  // D2 (2026-12-07): with equally many alternatives a Builder role claims before the other roles (enumeration-order invariance),
  // so the Builder listed after the light role is seated before it and takes the efficient model (old: Builder third,
  // Test Repro Runner weak on a second role). The light role then shares that model; no model holds three roles.
  const rows = [measured("weak", 88, 1), measured("strong", 90, 10), measured("third", 89, 5)];
  const pair = buildOne(rows, ["Deliverer", "Builder"]);
  assert.equal(seat(pair, "Deliverer").primary.modelId, "weak");
  assert.equal(seat(pair, "Builder").primary.modelId, "weak");
  assert.match(seat(pair, "Deliverer").selection.capReason, SECOND_ROLE);
  const team = buildOne(rows, ["Deliverer", "Builder", "Test Repro Runner"]);
  assert.equal(seat(team, "Deliverer").primary.modelId, "weak");
  assert.equal(seat(team, "Builder").primary.modelId, "weak");
  assert.equal(seat(team, "Test Repro Runner").primary.modelId, "strong");
  assert.deepEqual(holdersOf(team), { weak: 2, strong: 1 });
  assert.match(seat(team, "Deliverer").selection.capReason, SECOND_ROLE);
});

test("C1: the second-role allowance never reaches a pricier model that already holds a role", () => {
  const rows = [
    { adapterId: "codex", modelId: "cheap", codingIndex: 80, agenticIndex: 80, costPerTask: 1, accessMode: "automatic" },
    { adapterId: "claude", modelId: "occupied", codingIndex: 95, agenticIndex: 40, costPerTask: 2.1, accessMode: "automatic" },
    { adapterId: "claude", modelId: "free", codingIndex: 40, agenticIndex: 5, costPerTask: 2, accessMode: "automatic" }
  ];
  const roles = { "Technical Lead": { required: ["coding"] }, Builder: { required: ["agenticExecution"] }, Deliverer: { required: ["coding"] } };
  const healthy = { codex: { quotaRemainingPercent: 90, quotaPaceFactor: 1 }, claude: { quotaRemainingPercent: 90, quotaPaceFactor: 1 } };
  for (const team of [
    buildAiTeam(rows, eligibility, null, roles, { strictModelCap: true, providerCapacity: healthy }),
    buildEfficientTeam(rows, eligibility, null, { strictModelCap: true, providerCapacity: healthy, roleCapabilities: roles })
  ]) {
    assert.equal(seat(team, "Technical Lead").primary.modelId, "occupied");
    assert.equal(seat(team, "Builder").primary.modelId, "cheap");
    const deliverer = seat(team, "Deliverer");
    assert.equal(deliverer.primary.modelId, "free");
    assert.equal(blockOf(deliverer, "occupied"), "model_cap");
    assert.doesNotMatch(deliverer.selection.capReason, SECOND_ROLE);
    assert.match(deliverer.selection.capReason, /moved this role to the next qualified model with room/);
    assert.deepEqual(holdersOf(team), { occupied: 1, cheap: 1, free: 1 });
  }
});

test("C2: an unmeasured primary capability does not hide the cheaper qualified model from the light role", () => {
  const roles = names => Object.fromEntries(names.map(name => [name,
    { required: name === "Builder" ? CODING : ["coding", "terminalExecution"] }]));
  const form = names => buildAiTeam(models(), eligibility, null, roles(names), { strictModelCap: true, providerCapacity });
  const free = seat(form(["Deliverer"]), "Deliverer");
  const shared = form(["Builder", "Deliverer"]);
  assert.equal(free.primary.modelId, "a-mid");
  assert.equal(free.evidenceGap.capability, "terminalExecution");
  assert.equal(seat(shared, "Builder").primary.modelId, "a-mid");
  const deliverer = seat(shared, "Deliverer");
  assert.equal(deliverer.primary.modelId, "a-mid");
  assert.equal(deliverer.evidenceGap.capability, "terminalExecution");
  assert.equal(deliverer.evidenceGap.kind, free.evidenceGap.kind);
  assert.match(deliverer.selection.capReason, SECOND_ROLE);
  assert.equal(blockOf(deliverer, "a-mid"), null);
});

// Advisories left by the native review of D1 (T21). A2 reproduced; A1, A3, A4 and A5 are pins on the observed behavior.
const roleCapabilities = names => Object.fromEntries(names.map(name => [name, { required: CODING }]));
const both = (rows, names, capacity, extra = {}) => [
  buildAiTeam(rows, eligibility, null, roleCapabilities(names), { strictModelCap: true, providerCapacity: capacity, ...extra }),
  buildEfficientTeam(rows, eligibility, null, { strictModelCap: true, providerCapacity: capacity, roleCapabilities: roleCapabilities(names), ...extra })
];

test("A1: a relative-gap candidate and a once-used pricier model never earn the light role a second role on the pricier one", () => {
  const rows = [
    { adapterId: "codex", modelId: "cheap", codingIndex: 80, agenticIndex: 80, costPerTask: 1, accessMode: "automatic" },
    { adapterId: "claude", modelId: "occupied", codingIndex: 95, agenticIndex: 40, costPerTask: 2.1, accessMode: "automatic" },
    { adapterId: "claude", modelId: "free", codingIndex: 40, agenticIndex: 5, costPerTask: 2, accessMode: "automatic" },
    { adapterId: "claude", modelId: "gapped", codingIndex: null, agenticIndex: 90, costPerTask: 3, accessMode: "automatic" }
  ];
  const roles = { "Technical Lead": { required: ["coding"] }, Builder: { required: ["agenticExecution"] }, Deliverer: { required: ["coding"] } };
  const healthy = { codex: { quotaRemainingPercent: 90, quotaPaceFactor: 1 }, claude: { quotaRemainingPercent: 90, quotaPaceFactor: 1 } };
  for (const team of [
    buildAiTeam(rows, eligibility, null, roles, { strictModelCap: true, providerCapacity: healthy }),
    buildEfficientTeam(rows, eligibility, null, { strictModelCap: true, providerCapacity: healthy, roleCapabilities: roles })
  ]) {
    assert.equal(seat(team, "Technical Lead").primary.modelId, "occupied");
    assert.equal(seat(team, "Builder").primary.modelId, "cheap");
    const deliverer = seat(team, "Deliverer");
    assert.equal(deliverer.primary.modelId, "free");
    assert.equal(blockOf(deliverer, "occupied"), "model_cap");
    assert.equal(Boolean(deliverer.evidenceGap), false);
    assert.doesNotMatch(deliverer.selection.capReason, SECOND_ROLE);
    assert.deepEqual(holdersOf(team), { occupied: 1, cheap: 1, free: 1 });
  }
});

test("A2: the evidence/band widening keeps owning a seat whose candidates are all full, the light allowance does not narrow it", () => {
  const unmeasured = (adapterId, modelId, intelligence, agentic, price) => ({ adapterId, modelId, intelligenceIndex: intelligence,
    codingIndex: null, agenticIndex: agentic, priceInputPerMTok: price / 2, priceOutputPerMTok: price / 2, accessMode: "automatic" });
  const rows = [unmeasured("codex", "a-low", 44, 25, 6.2), unmeasured("codex", "a-top", 94, 65, 26.2), unmeasured("claude", "b-mid", 66, 28, 13.3)];
  const capacity = { codex: { quotaRemainingPercent: 54, quotaPaceFactor: 1 }, claude: { quotaRemainingPercent: 38, quotaPaceFactor: 1 } };
  const roles = { "Technical Lead": { required: CODING }, "Test Repro Runner": { required: CODING }, Reviewer: { required: ["reasoning", "coding"] } };
  for (const team of [
    buildAiTeam(rows, eligibility, null, roles, { strictModelCap: true, providerCapacity: capacity }),
    buildEfficientTeam(rows, eligibility, null, { strictModelCap: true, providerCapacity: capacity, roleCapabilities: roles })
  ]) {
    const runner = seat(team, "Test Repro Runner");
    assert.equal(runner.primary.modelId, "a-top");
    assert.equal(seat(team, "Technical Lead").primary.modelId, "a-top");
    assert.equal(seat(team, "Reviewer").primary.modelId, "b-mid");
    // Both models hold one role when this seat is assigned: the widening gives both room, as before D1.
    assert.equal(blockOf(runner, "a-top"), null);
    assert.equal(blockOf(runner, "b-mid"), null);
    assert.doesNotMatch(runner.selection.capReason, SECOND_ROLE);
  }
});

test("A3: the second-role sentence only explains a light role seated on a model that holds a second role", () => {
  let state = 20260101;
  const next = () => (state = (state * 1664525 + 1013904223) % 4294967296) / 4294967296;
  const light = new Set(["Deliverer", "Explorer", "Test Repro Runner"]);
  let sentences = 0;
  for (let index = 0; index < 150; index++) {
    const rows = Array.from({ length: 3 + Math.floor(next() * 3) }, (_, k) => row(next() < 0.5 ? "codex" : "claude", `m${k}`,
      Math.round(5 + next() * 90), Math.round((1 + next() * 30) * 10) / 10));
    const names = ["Builder", "Deliverer", "Technical Lead", "Test Repro Runner", "Explorer"].filter(() => next() < 0.6);
    if (!names.includes("Deliverer")) names.push("Deliverer");
    const capacity = { codex: { quotaRemainingPercent: 20 + Math.floor(next() * 80), quotaPaceFactor: 1 },
      claude: { quotaRemainingPercent: 20 + Math.floor(next() * 80), quotaPaceFactor: 1 } };
    for (const team of both(rows, names, capacity)) {
      const holders = holdersOf(team.filter(entry => entry.primary));
      for (const entry of team) {
        const reason = entry.selection?.capReason ?? "";
        if (!SECOND_ROLE.test(reason)) continue;
        sentences++;
        assert.equal(light.has(entry.role), true, `${entry.role} is not a light role`);
        assert.equal(holders[entry.primary.modelId] >= 2, true, `${entry.role} seated on ${entry.primary.modelId} holding one role`);
        assert.doesNotMatch(reason, /exceeded|Evidence\/band reuse/);
      }
    }
  }
  assert.equal(sentences > 0, true);
});

test("A4: seats and exchange decision do not depend on candidate row order when two models tie for the cheapest", () => {
  const rows = [measured("weak", 80, 1), measured("weak-twin", 80, 1), measured("strong", 90, 10)];
  for (const ordered of [rows, [...rows].reverse(), [rows[1], rows[2], rows[0]]]) {
    const team = buildOne(ordered, ["Builder", "Deliverer"]);
    // D1 (2026-12-07): the efficient Builder takes one of the tied cheapest pair and the light role the other (as before S25).
    assert.equal(seat(team, "Builder").primary.modelId, "weak");
    assert.equal(seat(team, "Deliverer").primary.modelId, "weak-twin");
    for (const entry of team) assert.doesNotMatch(entry.selection.capReason ?? "", /Builder\/light-role exchange|second role/);
    assert.deepEqual(holdersOf(team), { weak: 1, "weak-twin": 1 });
  }
});

test("A5: a reserve flag on the cheaper model's provider keeps the light role off the reserved models", () => {
  for (const capacity of [
    { codex: { quotaRemainingPercent: 8, quotaPaceFactor: 0.1 }, claude: { quotaRemainingPercent: 90, quotaPaceFactor: 1 } },
    { codex: { quotaRemainingPercent: 30, quotaPaceFactor: 0.5 }, claude: { quotaRemainingPercent: 90, quotaPaceFactor: 1 } }
  ]) {
    for (const team of both(models(), ["Builder", "Deliverer"], capacity)) {
      assert.equal(seat(team, "Builder").primary.modelId, "b-top");
      const deliverer = seat(team, "Deliverer");
      assert.equal(deliverer.primary.modelId, "b-top");
      assert.deepEqual(deliverer.selection.evaluated.filter(candidate => candidate.reserve).map(candidate => candidate.modelId).sort(), ["a-low", "a-mid"]);
      assert.doesNotMatch(deliverer.selection.capReason, SECOND_ROLE);
      assert.deepEqual(holdersOf(team), { "b-top": 2 });
    }
  }
});

test("A5: a reserve flag on the pricier provider leaves the second role on the cheaper model, explained by the evidence/band widening", () => {
  for (const capacity of [
    { codex: { quotaRemainingPercent: 95, quotaPaceFactor: 1 }, claude: { quotaRemainingPercent: 8, quotaPaceFactor: 0.1 } },
    { codex: { quotaRemainingPercent: 60, quotaPaceFactor: 1 }, claude: { quotaRemainingPercent: 25, quotaPaceFactor: 0.6 } }
  ]) {
    for (const team of both(models(), ["Builder", "Deliverer"], capacity)) {
      assert.equal(seat(team, "Builder").primary.modelId, "a-mid");
      const deliverer = seat(team, "Deliverer");
      assert.equal(deliverer.primary.modelId, "a-mid");
      assert.equal(blockOf(deliverer, "a-mid"), null);
      assert.deepEqual(deliverer.selection.evaluated.filter(candidate => candidate.reserve).map(candidate => candidate.modelId).sort(), ["b-low", "b-top"]);
      assert.match(deliverer.selection.capReason, /Evidence\/band reuse/);
      assert.doesNotMatch(deliverer.selection.capReason, SECOND_ROLE);
      assert.deepEqual(holdersOf(team), { "a-mid": 2 });
    }
  }
});
