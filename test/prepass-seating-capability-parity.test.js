import test from "node:test";
import assert from "node:assert/strict";
import { buildAiTeam } from "../src/global/intelligence/model-intelligence.js";
import { qualifiedRolePool } from "../src/global/team/project-strategy.js";
import { routingCacheInputs } from "../src/global/team/service.js";

// D2 (S13): the pool pre-pass (qualifiedRolePool) and the seating pass (buildAiTeam) qualify a role with the same
// effective capabilities. A required capability with no usable evidence in the eligible pool is optional in seating, so
// it must not drop a model from the pre-pass. Synthetic input, invented names; floors and prices are the real ones.
const eligibility = { codex: { ok: true }, claude: { ok: true } };
// Rows carry only a coding index (plus an optional intelligence index), so "reasoning" has evidence only when given.
const row = (adapterId, modelId, coding, price, intelligence) => ({ adapterId, modelId, codingIndex: coding,
  ...(intelligence == null ? {} : { intelligenceIndex: intelligence }),
  priceInputPerMTok: price / 2, priceOutputPerMTok: price / 2, accessMode: "automatic" });
const roleCapabilities = { Builder: { required: ["coding"] }, Deliverer: { required: ["coding", "reasoning"] } };
const poolOf = (models, role = "Deliverer") => qualifiedRolePool({ role, models, eligibility, roleCapabilities }).pool;
const seatFor = (models) => {
  const roleBandPools = { Builder: poolOf(models, "Builder"), Deliverer: poolOf(models) };
  return buildAiTeam(models, eligibility, null, roleCapabilities, { strictModelCap: true, roleBandPools });
};
const seat = (team, role) => team.find(entry => entry.role === role);
const candidate = (entry, modelId) => entry.selection.evaluated.find(item => item.modelId === modelId);

// No model has reasoning evidence; the cheap model clears the light floor on coding alone.
const noReasoning = () => [row("codex", "a-top", 90, 20), row("codex", "a-cheap", 36, 1), row("claude", "b-mid", 70, 10)];

test("D2: a capability seating treats as optional does not drop a floor-qualified model from the pre-pass pool", () => {
  const models = noReasoning();
  assert.deepEqual(poolOf(models).map(entry => entry.modelId).sort(), ["a-cheap", "a-top", "b-mid"]);
  const deliverer = seat(seatFor(models), "Deliverer");
  const cheap = candidate(deliverer, "a-cheap");
  assert.ok(cheap, "the cheap model is evaluated for the light role");
  assert.notEqual(cheap.blockedBy, "outside_band");
  assert.equal(cheap.blockedBy ?? null, null);
  assert.equal(deliverer.primary.modelId, "a-cheap");
  assert.equal(deliverer.primary.adapterId, "codex");
});

test("D2: previous behavior holds where the transformation does not apply", () => {
  // Reasoning has usable evidence on every model, so it stays required: the cheap model's weak reasoning keeps it out.
  const measured = [row("codex", "a-top", 90, 20, 90), row("codex", "a-cheap", 36, 1, 5), row("claude", "b-mid", 70, 10, 70)];
  assert.equal(poolOf(measured).some(entry => entry.modelId === "a-cheap"), false);
  // D1 (2026-12-07): the efficient Builder weights restore the Builder/light-role exchange, whose evidence lists only the exchanged
  // seats, so a-cheap is not a seating row (S25: listed as outside_band). Its rejection evidence is the seating output itself: the
  // composer's substitution check names it blocked below the Deliverer floor. It is still never seated.
  assert.equal(candidate(seat(seatFor(measured), "Deliverer"), "a-cheap"), undefined);
  const deliverer = seat(buildAiTeam(measured, eligibility, null, roleCapabilities, { strictModelCap: true, alternatives: true }), "Deliverer");
  const rejection = deliverer.substitutions.blocked.find(row => row.modelId === "a-cheap");
  assert.equal(rejection?.cause, "below_role_floor", JSON.stringify(deliverer.substitutions));
  assert.equal(deliverer.substitutions.admitted.some(row => row.modelId === "a-cheap"), false);
  assert.notEqual(seat(seatFor(measured), "Deliverer").primary.modelId, "a-cheap");
  // A model below the floor under the seating capabilities too is still dropped.
  const belowFloor = [row("codex", "a-top", 90, 20), row("codex", "a-cheap", 30, 1), row("claude", "b-mid", 70, 10)];
  assert.equal(poolOf(belowFloor).some(entry => entry.modelId === "a-cheap"), false);
  assert.notEqual(seat(seatFor(belowFloor), "Deliverer").primary.modelId, "a-cheap");
});

// The stored strategy carries the formation-time assessment (`demandAssessment`, with its `levels`). A project that rates
// realtimeConcurrency 4 adds terminalExecution to the Builder; with no usable evidence it is optional in seating, so the
// routing cache pool (a later pre-pass over the same strategy) must qualify the cheap model exactly like seating does.
test("D2: the routing cache pool uses the stored project demand the strategy was formed with", () => {
  const models = [row("codex", "a-top", 90, 20), row("codex", "a-cheap", 58, 1), row("claude", "b-mid", 70, 10)];
  const strategyFor = demandAssessment => ({ approvedAt: null, projectTeam: [{ role: "Builder", model: models[0] }],
    roleCapabilities: { Builder: { required: ["coding", "terminalExecution"] } }, ...(demandAssessment ? { demandAssessment } : {}) });
  const poolFor = strategy => routingCacheInputs({ strategy, teamSelectionPool: models, eligibility, registry: null, scoredAll: models })
    .roles.Builder.pool.map(entry => entry.modelId).sort();
  assert.deepEqual(poolFor(strategyFor({ levels: { realtimeConcurrency: 4 } })), ["a-cheap", "a-top", "b-mid"]);
  assert.deepEqual(poolFor(strategyFor(null)), ["a-top", "b-mid"]);
});
