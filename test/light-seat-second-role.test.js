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
  // Explanation as produced before D1.
  assert.equal(builder.reason, "Best capability/cost trade-off for a standard role (capability weight 0.10, cost weight 0.90) among models meeting this role's quality floor; unknown cost ranks last. Role weights: coding 0.60, agenticExecution 0.40. Relative volume weight 1; pressure shift 0.00 (effective capability weight 0.10, cost weight 0.90).");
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

test("D1: non-strict mode seats the same models and needs no second-role explanation", () => {
  for (const team of [
    buildAiTeam(models(), eligibility, null, rolesOf(["Builder", "Deliverer"]), { strictModelCap: false, providerCapacity }),
    efficient(models(), ["Builder", "Deliverer"], { strictModelCap: false })
  ]) {
    assert.equal(seat(team, "Builder").primary.modelId, "a-mid");
    assert.equal(seat(team, "Deliverer").primary.modelId, "a-mid");
    assert.equal(seat(team, "Deliverer").selection.capReason, undefined);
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

test("D1: a Builder seated after the light role leaves no model with three roles", () => {
  const rows = [measured("weak", 88, 1), measured("strong", 90, 10), measured("third", 89, 5)];
  const pair = buildOne(rows, ["Deliverer", "Builder"]);
  assert.equal(seat(pair, "Deliverer").primary.modelId, "weak");
  assert.equal(seat(pair, "Builder").primary.modelId, "third");
  const team = buildOne(rows, ["Deliverer", "Builder", "Test Repro Runner"]);
  assert.equal(seat(team, "Deliverer").primary.modelId, "weak");
  assert.equal(seat(team, "Builder").primary.modelId, "third");
  assert.equal(seat(team, "Test Repro Runner").primary.modelId, "weak");
  assert.deepEqual(holdersOf(team), { weak: 2, third: 1 });
  assert.match(seat(team, "Test Repro Runner").selection.capReason, SECOND_ROLE);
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
