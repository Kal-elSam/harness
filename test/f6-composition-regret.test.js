import test from "node:test";
import assert from "node:assert/strict";
import { buildAiTeam as buildAiTeamPolicy, buildEfficientTeam as buildEfficientTeamPolicy } from "../src/global/intelligence/model-intelligence.js";
import { ROLE_REGISTRY } from "../src/global/intelligence/role-registry.js";
import { providerPriceTiers } from "../src/global/intelligence/price-tier.js";
import { capIdentity } from "../src/global/intelligence/model-identity-equivalence.js";
import { roleDemandFloor } from "../src/global/intelligence/role-demand.js";
import { TECHNICAL_ROLES } from "../src/global/intelligence/model-intelligence.js";
import { ROLE_CAPABILITIES } from "../src/global/intelligence/role-profiles.js";
import { PINNED_TEAM_ROLE_CAPABILITIES } from "./helpers/legacy-default-team.js";
import { buildProjectStrategy } from "../src/global/team/project-strategy.js";

// F6 (owner decision): composition regret and price band preference. A light, cost-sensitive role takes a qualified candidate
// inside its price band before any aptitude regret measured against a model of a higher band; a higher band is allowed only
// with a recorded, measurable justification. Hard constraints (two roles per cap bucket, Reviewer provider independence,
// floors, coverage) never give way. These tests pin the same mechanics the live fixture of test/role-weighted-selection.test.js
// runs under: the pinned legacy role set and a catalog without the cell-lead restriction.
const MECHANICS_CATALOG = { registry: Object.fromEntries(Object.entries(ROLE_REGISTRY).map(([role, entry]) => [role, { ...entry, cellLead: false }])) };
const eligibility = { claude: { ok: true }, codex: { ok: true } };
const quality = (models, options = {}, capabilities = PINNED_TEAM_ROLE_CAPABILITIES) =>
  buildAiTeamPolicy(models, eligibility, null, capabilities, { roleCatalog: MECHANICS_CATALOG, ...options });
const efficient = (models, options = {}, capabilities = PINNED_TEAM_ROLE_CAPABILITIES) =>
  buildEfficientTeamPolicy(models, eligibility, null, { roleCapabilities: capabilities, roleCatalog: MECHANICS_CATALOG, ...options });
const BUILDS = { quality, efficient };
const seat = (team, role) => team.find(entry => entry.role === role);
const modelOf = (team, role) => seat(team, role)?.primary?.modelId ?? null;

// Real snapshot 2026-10-15 (claude and codex scored rows, AA prices) and Sam's live quotas, as in test/role-weighted-selection.test.js.
const LIVE_SEVEN = [
  {"adapterId":"codex","modelId":"gpt-6.1-sol","intelligenceIndex":51.8,"priceInputPerMTok":2,"priceOutputPerMTok":10,"hle":0.529,"sciCode":0.542,"slug":"gpt-6-1-sol","displayName":"GPT-6.1-Sol","name":"GPT-6.1 Sol (Max)","evidenceStatus":"scored","candidateKey":"codex::gpt-6.1-sol","accessMode":"automatic"},
  {"adapterId":"codex","modelId":"gpt-6-astra","intelligenceIndex":52.7,"codingIndex":76.9,"priceInputPerMTok":10,"priceOutputPerMTok":50,"gpqa":0.961,"hle":0.547,"sciCode":0.565,"terminalBenchV2":0.883895131086142,"tauBanking":0.414432989690722,"slug":"gpt-6-astra","displayName":"GPT-6-Astra","name":"GPT-6 Astra (Max)","evidenceStatus":"scored","candidateKey":"codex::gpt-6-astra","accessMode":"automatic"},
  {"adapterId":"codex","modelId":"gpt-6-luna","intelligenceIndex":38.1,"priceInputPerMTok":0.1,"priceOutputPerMTok":0.5,"hle":0.385,"sciCode":0.546,"slug":"gpt-6-luna","displayName":"GPT-6-Luna","name":"GPT-6 Luna (Max)","evidenceStatus":"scored","candidateKey":"codex::gpt-6-luna","accessMode":"automatic"},
  {"adapterId":"codex","modelId":"gpt-5.6-terra","intelligenceIndex":42.1,"codingIndex":76.7,"priceInputPerMTok":2,"priceOutputPerMTok":12,"gpqa":0.925,"hle":0.429,"sciCode":0.55,"ifBench":0.712244897959184,"terminalBenchHard":0.575757575757576,"terminalBenchV2":0.880149812734082,"tau2":0.862573099415205,"tauBanking":0.402061855670103,"slug":"gpt-5-6-terra","displayName":"GPT-5.6-Terra","name":"GPT-5.6 Terra (Max)","evidenceStatus":"scored","candidateKey":"codex::gpt-5.6-terra","accessMode":"automatic"},
  {"adapterId":"claude","modelId":"claude-opus-5-5","intelligenceIndex":57.6,"priceInputPerMTok":4,"priceOutputPerMTok":20,"hle":0.614,"sciCode":0.669,"slug":"claude-opus-5-5","displayName":"Claude Opus 5.5","name":"Claude Opus 5.5 (Max, Default Fallback)","evidenceStatus":"scored","candidateKey":"claude::claude-opus-5-5","accessMode":"automatic"},
  {"adapterId":"claude","modelId":"claude-sonnet-5-5","intelligenceIndex":56,"priceInputPerMTok":2,"priceOutputPerMTok":10,"hle":0.55,"sciCode":0.61,"slug":"claude-sonnet-5-5","displayName":"Claude Sonnet 5.5","name":"Claude Sonnet 5.5 (Max, Default Fallback)","evidenceStatus":"scored","candidateKey":"claude::claude-sonnet-5-5","accessMode":"automatic"},
  {"adapterId":"claude","modelId":"claude-haiku-4-5","intelligenceIndex":15.4,"priceInputPerMTok":1,"priceOutputPerMTok":5,"gpqa":0.646,"hle":0.042,"ifBench":0.420408163265306,"terminalBenchHard":0.272727272727273,"tau2":0.324561403508772,"mmluPro":0.8,"liveCodeBench":0.511,"mathIndex":39,"slug":"claude-4-5-haiku","displayName":"Claude Haiku 4.5","name":"Claude 4.5 Haiku (Non-reasoning)","evidenceStatus":"scored","candidateKey":"claude::claude-haiku-4-5","accessMode":"automatic"}
];
const LIVE_CAPACITY = { codex: { adapterId: "codex", quotaRemainingPercent: 29, quotaPaceFactor: 0.8317900798267229 },
  claude: { adapterId: "claude", quotaRemainingPercent: 36, quotaPaceFactor: 0.9715005446307157 } };
// The shape that produced the F6 case before F7 merged the dated Haiku copy: the same snapshot with a second, distinct Haiku model,
// so the pool holds eight different models and the scaled cap is one role per model until the composition search runs.
const haiku = LIVE_SEVEN.find(model => model.modelId === "claude-haiku-4-5");
const LIVE_EIGHT = [...LIVE_SEVEN, { ...haiku, modelId: "claude-haiku-4-6", displayName: "Claude Haiku 4.6", slug: "claude-4-6-haiku", candidateKey: "claude::claude-haiku-4-6" }];

// The snapshot exactly as the live fixture and the S41 golden carry it: the dated Haiku copy is part of the pool (F7 counts it with the undated id).
const LIVE_REAL = [...LIVE_SEVEN, { ...haiku, modelId: "claude-haiku-4-5-20251001", candidateKey: "claude::claude-haiku-4-5-20251001" }];

const priceTier = (models, modelId) => providerPriceTiers(models).get(`${models.find(model => model.modelId === modelId).adapterId}/${modelId}`);

// Invariants no composition may relax: two roles per cap bucket, Reviewer provider independent of every Builder, every seat at or above its floor.
const BUILDERS = ["Builder", "Debugger (fix)"];
function assertHardInvariants(team, models) {
  const buckets = new Map();
  for (const entry of team.filter(peer => peer.primary)) {
    const key = capIdentity(entry.primary, models);
    buckets.set(key, (buckets.get(key) ?? 0) + 1);
  }
  for (const [key, count] of buckets) assert.ok(count <= 2, `${key} holds ${count} roles`);
  const builderProviders = new Set(team.filter(entry => BUILDERS.includes(entry.role) && entry.primary).map(entry => entry.primary.adapterId));
  assert.ok(builderProviders.size <= 1, `Builders span ${[...builderProviders]}`);
  const reviewer = seat(team, "Reviewer");
  if (reviewer?.primary) assert.ok(!builderProviders.has(reviewer.primary.adapterId), "Reviewer shares a Builder provider");
  for (const entry of team.filter(peer => peer.primary && peer.selection?.evaluated)) {
    const chosen = entry.selection.evaluated.find(row => row.adapterId === entry.primary.adapterId && row.modelId === entry.primary.modelId);
    assert.ok(chosen && chosen.gapValue >= roleDemandFloor(entry.role) - 1e-9, `${entry.role} is seated below its aptitude floor`);
  }
}

for (const [name, build] of Object.entries(BUILDS)) {
  test(`${name} F6 task 1a: Test Runner no longer ends on an out-of-band expensive model when qualified light-band candidates have room`, () => {
    const team = build(LIVE_EIGHT, { providerCapacity: LIVE_CAPACITY });
    // RED on the base: the composition repair moved Test Runner from GPT-6-Luna to claude-opus-5-5 (a standard-band model) because
    // its aptitude regret was measured against the best eligible fit (GPT-5.6-Terra, also out of band), which made Opus look
    // closer in regret than Haiku.
    assert.notEqual(modelOf(team, "Test Runner"), "claude-opus-5-5");
    assert.equal(priceTier(LIVE_EIGHT, modelOf(team, "Test Runner")), "light", "Test Runner sits in its light price band");
    assert.equal(priceTier(LIVE_EIGHT, modelOf(team, "Explorer")), "light", "Explorer sits in its light price band");
    assert.ok(team.every(entry => entry.primary), "coverage: every role keeps a seat");
    assertHardInvariants(team, LIVE_EIGHT);
  });
}

// The same snapshot with every light-band model (Haiku, Luna) measured below the light floor: no candidate of the light band is
// qualified, so the preferred band legitimately spills to the nearest one.
const WEAK_LIGHT = LIVE_EIGHT.map(model => ["claude-haiku-4-5", "claude-haiku-4-6"].includes(model.modelId)
  ? { ...model, liveCodeBench: .15, terminalBenchHard: .1, mmluPro: .4, hle: .01, gpqa: .3 }
  : model.modelId === "gpt-6-luna" ? { ...model, sciCode: .15, hle: .1 } : model);

for (const [name, build] of Object.entries(BUILDS)) {
  test(`${name} F6 task 1b: a light role whose band holds no qualified candidate may use a higher band, only with a justification in the trace`, () => {
    const team = build(WEAK_LIGHT, { providerCapacity: LIVE_CAPACITY });
    // RED on the base: the composition repair moved Explorer from Claude Sonnet 5.5 (nearest band) to Claude Opus 5.5 (the demanding band).
    assert.notEqual(modelOf(team, "Explorer"), "claude-opus-5-5", "the nearest band is used, not the most expensive model");
    assert.equal(priceTier(WEAK_LIGHT, modelOf(team, "Explorer")), "standard");
    assert.equal(priceTier(WEAK_LIGHT, modelOf(team, "Test Runner")), "standard");
    const trace = team.composition;
    assert.equal(trace.adopted, true);
    for (const role of ["Explorer", "Test Runner"]) {
      const item = trace.bandJustifications.find(entry => entry.role === role);
      assert.ok(item, `${role} outside its band carries a justification`);
      assert.equal(item.kind, "floor_not_met");
      assert.equal(item.preferredBand, "light");
      assert.equal(item.bandTier, "standard");
      assert.match(item.reason, /no light-band model clears the .* floor \(0\.35\)/);
    }
    assertHardInvariants(team, WEAK_LIGHT);
    // Coverage: the seats the base covers stay covered (Test Designer is the only seat the cap leaves incomplete).
    assert.deepEqual(team.filter(entry => !entry.primary).map(entry => entry.role), ["Test Designer"]);
  });

  test(`${name} F6 task 1a: a seat in its band carries no band justification and coverage, floors and the cap are untouched`, () => {
    const team = build(LIVE_EIGHT, { providerCapacity: LIVE_CAPACITY });
    assert.deepEqual(team.composition.bandJustifications, []);
    assert.equal(team.filter(entry => entry.primary).length, 8);
  });
}

// Synthetic single-provider pool (four models): the cheapest model (m3) is the only light-band one and holds just Explorer. The cap leaves
// three seats incomplete, so the composition search runs; Test Runner may take m3 as its second role.
const SYNTHETIC_FOUR = [
  { adapterId: "codex", modelId: "codex-m0", intelligenceIndex: 31, codingIndex: 26, priceInputPerMTok: 1.9, priceOutputPerMTok: 5.7, accessMode: "automatic" },
  { adapterId: "codex", modelId: "codex-m1", intelligenceIndex: 53, codingIndex: 51, priceInputPerMTok: 3.6, priceOutputPerMTok: 10.8, terminalBenchHard: 0.5, accessMode: "automatic" },
  { adapterId: "codex", modelId: "codex-m2", intelligenceIndex: 62, codingIndex: 68, priceInputPerMTok: 4.4, priceOutputPerMTok: 13.2, terminalBenchHard: 0.85, accessMode: "automatic" },
  { adapterId: "codex", modelId: "codex-m3", intelligenceIndex: 54, codingIndex: 51, priceInputPerMTok: 0.2, priceOutputPerMTok: 0.6, tau2: 0.35, accessMode: "automatic" }
];
for (const [name, build] of Object.entries(BUILDS)) {
  test(`${name} F6 task 1a (synthetic): Test Runner stays on the light-band model that has room instead of moving to a standard-band one`, () => {
    const team = build(SYNTHETIC_FOUR);
    // RED on the base: "Composition repair: moved Test Runner from codex-m3 to codex-m1" although codex-m3 (light band) held only Explorer.
    assert.equal(priceTier(SYNTHETIC_FOUR, "codex-m3"), "light");
    assert.equal(modelOf(team, "Explorer"), "codex-m3");
    assert.equal(modelOf(team, "Test Runner"), "codex-m3");
    assert.equal(team.composition.adopted, true);
    assert.deepEqual(team.composition.bandJustifications, []);
    assertHardInvariants(team, SYNTHETIC_FOUR);
  });
}

// F6 task 2: an efficient Builder choice must not leave the Reviewer without an independent provider when a qualified alternative
// Builder exists. Two roles, so no Builder provider reservation applies: a1 (claude, cheap) is the only model that clears the
// Reviewer floor (0.60); b1 (codex) clears the Builder floor (0.55) only.
const row = (adapterId, modelId, score, input, output) => ({ adapterId, modelId, intelligenceIndex: score, codingIndex: score, priceInputPerMTok: input, priceOutputPerMTok: output, accessMode: "automatic" });
const BUILDER_REVIEWER = { Builder: { required: ["reasoning"] }, Reviewer: { required: ["reasoning"] } };
for (const [name, build] of Object.entries(BUILDS)) {
  test(`${name} F6 task 2: the Builder takes the provider that leaves the Reviewer an independent qualified candidate`, () => {
    const models = [row("claude", "a1", 62, 1, 5), row("codex", "b1", 56, 4, 20)];
    const team = build(models, {}, BUILDER_REVIEWER);
    // RED on the base: Builder a1 (cheapest qualified) and Reviewer left without any seat ("none is available, eligible and near-equivalent").
    assert.equal(modelOf(team, "Builder"), "b1");
    assert.equal(modelOf(team, "Reviewer"), "a1");
    assert.notEqual(seat(team, "Builder").primary.adapterId, seat(team, "Reviewer").primary.adapterId);
    for (const entry of team) assert.ok(entry.selection.evaluated.find(row => row.modelId === entry.primary.modelId).gapValue >= roleDemandFloor(entry.role));
  });

  test(`${name} F6 task 2: a third model on the Builder's provider keeps the same feasible team`, () => {
    const models = [row("claude", "a1", 62, 1, 5), row("codex", "b1", 56, 4, 20), row("codex", "b2", 57, 5, 25)];
    const team = build(models, {}, BUILDER_REVIEWER);
    assert.equal(modelOf(team, "Reviewer"), "a1");
    assert.equal(seat(team, "Builder").primary.adapterId, "codex");
  });

  test(`${name} F6 task 2: with no qualified alternative Builder the Reviewer gap is reported explicitly, not hidden`, () => {
    // b1 (0.40) clears neither the Builder floor (0.55) nor the Reviewer floor (0.60): the only qualified Builder is a1, so independence cannot be met.
    const models = [row("claude", "a1", 62, 1, 5), row("codex", "b1", 40, 4, 20)];
    const team = build(models, {}, BUILDER_REVIEWER);
    assert.equal(modelOf(team, "Builder"), "a1");
    const reviewer = seat(team, "Reviewer");
    assert.equal(reviewer.primary, null);
    assert.equal(reviewer.failureCode, "reviewer_independence");
    assert.match(reviewer.reason, /needs a different provider than the Builder/);
  });

  test(`${name} F6 task 2: when the Builder's provider is already independent of every qualified Reviewer nothing changes`, () => {
    const models = [row("claude", "a1", 62, 1, 5), row("codex", "b1", 61, 4, 20)];
    const team = build(models, {}, BUILDER_REVIEWER);
    assert.equal(modelOf(team, "Builder"), "a1");
    assert.equal(modelOf(team, "Reviewer"), "b1");
  });
}

const MAX_TECHNICAL = 3;
// F6 task 3: the provider technical target (three roles per provider) is soft, and every seat that takes a provider past it carries the
// trace in the FINAL team, including seats the cap repair or the composition search placed there.
const technicalHeld = team => {
  const held = {};
  for (const entry of team) if (entry.primary && TECHNICAL_ROLES.includes(entry.role)) (held[entry.primary.adapterId] ??= []).push(entry.role);
  return held;
};
const REPAIRED = new Set(["cap-repair", "evidence-gap-repair", "builder-light-exchange"]);
function assertExcessTrace(team, label) {
  const held = technicalHeld(team);
  const overProviders = Object.keys(held).filter(provider => held[provider].length > MAX_TECHNICAL);
  assert.ok(overProviders.length > 0, `${label}: the fixture must exceed the provider target`);
  for (const entry of team.filter(peer => peer.primary && TECHNICAL_ROLES.includes(peer.role))) {
    const provider = entry.primary.adapterId;
    const trace = entry.selection?.providerCapExcess;
    if (held[provider].length <= MAX_TECHNICAL) { assert.equal(trace, undefined, `${label}: ${entry.role} on ${provider} carries a stale trace`); continue; }
    if (REPAIRED.has(entry.selection.reasonKind)) assert.ok(trace, `${label}: ${entry.role} (placed by ${entry.selection.reasonKind}) on ${provider} has no providerCapExcess`);
    if (trace) {
      assert.equal(trace.target, MAX_TECHNICAL);
      assert.ok(trace.providerRolesAfter > MAX_TECHNICAL && trace.providerRolesAfter <= held[provider].length);
      assert.match(trace.reason, /Soft provider target of 3 technical roles exceeded/);
      assert.ok(Array.isArray(trace.alternatives));
    }
  }
  for (const provider of overProviders) {
    const traced = team.filter(entry => entry.primary?.adapterId === provider && entry.selection?.providerCapExcess).length;
    assert.ok(traced >= held[provider].length - MAX_TECHNICAL, `${label}: ${provider} holds ${held[provider].length} technical roles but only ${traced} seats are traced`);
  }
}
const GOLDEN_ROLES = ["Explorer", "Architect", "Builder", "Debugger (fix)", "Test Runner", "Reviewer"];
const GOLDEN_CAPABILITIES = Object.fromEntries(GOLDEN_ROLES.map(role => [role, ROLE_CAPABILITIES[role]]));
for (const [name, build] of Object.entries({
  quality: models => buildAiTeamPolicy(models, eligibility, null, GOLDEN_CAPABILITIES, { providerCapacity: LIVE_CAPACITY }),
  efficient: models => buildEfficientTeamPolicy(models, eligibility, null, { providerCapacity: LIVE_CAPACITY, roleCapabilities: GOLDEN_CAPABILITIES })
})) {
  test(`${name} F6 task 3: golden scenario 1 (Codex holds four technical roles) traces the seat the repair placed there`, () => {
    const team = build(LIVE_REAL);
    // RED on the base: Codex held Architect, Builder, Debugger and Test Runner (four) and no seat carried providerCapExcess.
    assert.equal(technicalHeld(team).codex.length, 4);
    assertExcessTrace(team, "golden scenario 1");
  });
}
for (const [name, build] of Object.entries(BUILDS)) {
  test(`${name} F6 task 3: the live fixture traces every seat that contributes to the Codex excess`, () => {
    const team = build(LIVE_REAL, { providerCapacity: LIVE_CAPACITY });
    assert.ok(technicalHeld(team).codex.length >= 5);
    assertExcessTrace(team, "live fixture");
  });
}

// F6 task 3 (soft balance): among compositions of equal coverage, aptitude and price band, the one that keeps every provider at or below
// the technical target wins. Seven models, four of them on Codex: Explorer and Test Runner share the cheapest Codex model (light band) with
// Builder and Debugger (diagnosis) on the strong one, so Codex would hold four technical seats; Claude has a light-band model with room.
const BALANCE_POOL = [
  { adapterId: "claude", modelId: "claude-m0", intelligenceIndex: 42, codingIndex: 34, priceInputPerMTok: 2.8, priceOutputPerMTok: 8.4, accessMode: "automatic" },
  { adapterId: "codex", modelId: "codex-m1", intelligenceIndex: 44, codingIndex: 48, priceInputPerMTok: 0.1, priceOutputPerMTok: 0.3, accessMode: "automatic" },
  { adapterId: "codex", modelId: "codex-m2", intelligenceIndex: 37, priceInputPerMTok: 3.3, priceOutputPerMTok: 9.9, terminalBenchHard: 0.63, tau2: 0.44, accessMode: "automatic" },
  { adapterId: "codex", modelId: "codex-m3", intelligenceIndex: 46, codingIndex: 45, priceInputPerMTok: 2.9, priceOutputPerMTok: 8.7, tau2: 0.97, accessMode: "automatic" },
  { adapterId: "claude", modelId: "claude-m4", intelligenceIndex: 42, codingIndex: 49, priceInputPerMTok: 3.7, priceOutputPerMTok: 11.1, tau2: 1, accessMode: "automatic" },
  { adapterId: "codex", modelId: "codex-m5", intelligenceIndex: 60, codingIndex: 67, priceInputPerMTok: 6.4, priceOutputPerMTok: 19.2, terminalBenchHard: 0.44, tau2: 0.37, accessMode: "automatic" },
  { adapterId: "claude", modelId: "claude-m6", intelligenceIndex: 40, codingIndex: 37, priceInputPerMTok: 9.4, priceOutputPerMTok: 28.2, terminalBenchHard: 0.45, tau2: 0.73, accessMode: "automatic" }
];
const BALANCE_CAPACITY = { claude: { quotaRemainingPercent: 36, quotaPaceFactor: 0.6273358992766589 }, codex: { quotaRemainingPercent: 22, quotaPaceFactor: 1.49568462674506 } };
for (const [name, build] of Object.entries(BUILDS)) {
  test(`${name} F6 task 3 (soft balance): a light seat moves to a qualified in-band model of a provider with room instead of pushing Codex past the target`, () => {
    const team = build(BALANCE_POOL, { providerCapacity: BALANCE_CAPACITY });
    // RED on the base: Explorer stayed on codex-m1, so Codex held Explorer, Builder, Test Runner and Debugger (diagnosis).
    assert.ok(technicalHeld(team).codex.length <= MAX_TECHNICAL, JSON.stringify(technicalHeld(team)));
    assert.equal(modelOf(team, "Explorer"), "claude-m0");
    assert.equal(priceTier(BALANCE_POOL, "claude-m0"), "light", "the balance never leaves the price band");
    assert.deepEqual(team.filter(entry => entry.primary).map(entry => entry.role).sort(),
      ["Builder", "Debugger (diagnosis)", "Explorer", "Test Runner"], "coverage is the one the cap allows, unchanged");
    assertHardInvariants(team, BALANCE_POOL);
  });
}

// F6 task 4: a signal one model alone measures is measured, not missing. The seat reason must not say "Missing coding evidence, scored on
// reasoning only" for it: the coding magnitude is part of the score (it changes the gap value), only the cohort to rank it against is absent.
const evidenceRow = (adapterId, modelId, intelligenceIndex, codingIndex) => ({ adapterId, modelId, intelligenceIndex, codingIndex, priceInputPerMTok: 1, priceOutputPerMTok: 1, accessMode: "automatic" });
for (const [name, build] of Object.entries({
  quality: models => buildAiTeamPolicy(models, eligibility, null, { Architect: { required: ["reasoning", "coding"] } }),
  efficient: models => buildEfficientTeamPolicy(models, eligibility, null, { roleCapabilities: { Architect: { required: ["reasoning", "coding"] } } })
})) {
  test(`${name} F6 task 4: a single-observation measured signal is reported as measured without a comparable cohort`, () => {
    const models = [evidenceRow("claude", "solo", 70, 70), evidenceRow("codex", "p", 60, null), evidenceRow("codex", "q", 50, null)];
    const entry = build(models)[0];
    assert.equal(entry.primary.modelId, "solo");
    assert.doesNotMatch(entry.reason, /Missing coding evidence/);
    assert.doesNotMatch(entry.reason, /scored on reasoning only/);
    assert.ok(entry.reason.includes("Measured coding without a comparable cohort in the pool (too few observations to rank it against peers): scored on reasoning, coding by magnitude, with -0.05 coverage penalty for the missing cohort."), entry.reason);
    // The score does include the measured coding magnitude: a higher coding value raises the gap value.
    const low = build([evidenceRow("claude", "solo", 70, 30), evidenceRow("codex", "p", 60, null), evidenceRow("codex", "q", 50, null)])[0];
    assert.ok(entry.selection.evaluated.find(row => row.modelId === "solo").gapValue > low.selection.evaluated.find(row => row.modelId === "solo").gapValue);
    // A peer that does not measure coding keeps the imputed wording of F5.
    const peer = build([evidenceRow("claude", "solo", 40, 70), evidenceRow("codex", "p", 60, null), evidenceRow("codex", "q", 50, null)])[0];
    assert.equal(peer.primary.modelId, "p");
    assert.match(peer.reason, /Missing coding evidence, scored on reasoning plus a provisional pool-based estimate for coding/);
  });
}

// F6 task 2 follow-up (verifier B1): the Builder/Reviewer feasibility clause is a strict improvement or a no-op. Minimal pools extracted from the
// verifier's reproductions (perturbed evidence, two to five models, default role set): the clause used to (1) empty the Builder seat when the
// Builder came from the standard list, and (2) move the Builder to a provider whose independent models the other roles' demand had already capped,
// leaving the Reviewer blocked on model_cap although the baseline seated it.
const FEAS_MIN = {
 models: [
  {"adapterId":"claude","modelId":"claude-haiku-4-5","intelligenceIndex":13.1772,"priceInputPerMTok":1,"priceOutputPerMTok":5,"gpqa":0.6531,"hle":0.0342,"ifBench":0.466,"tau2":0.1993,"mmluPro":0.4997,"liveCodeBench":0.4191,"mathIndex":36.2851,"accessMode":"automatic"},
  {"adapterId":"codex","modelId":"gpt-5.6-terra","intelligenceIndex":31.9324,"codingIndex":68.0918,"priceInputPerMTok":2,"priceOutputPerMTok":12,"gpqa":1.0652,"hle":0.3819,"sciCode":0.6372,"ifBench":0.9558,"terminalBenchHard":0.4715,"terminalBenchV2":0.6714,"tau2":0.5434,"tauBanking":0.4376,"accessMode":"automatic"}
 ],
 eligibility: {"claude":{"ok":true},"codex":{"ok":true}},
 providerCapacity: {"claude":{"adapterId":"claude","quotaRemainingPercent":26,"quotaPaceFactor":1.03},"codex":{"adapterId":"codex","quotaRemainingPercent":82,"quotaPaceFactor":0.67}}
};
const FEAS_G4 = {
 models: [
  {"adapterId":"codex","modelId":"gpt-6-luna-8","intelligenceIndex":36.205,"priceInputPerMTok":0.1,"priceOutputPerMTok":0.5,"hle":0.3681,"sciCode":0.536,"accessMode":"automatic"},
  {"adapterId":"claude","modelId":"claude-sonnet-5-5","intelligenceIndex":57.0664,"priceInputPerMTok":2,"priceOutputPerMTok":10,"hle":0.5291,"sciCode":0.6117,"accessMode":"automatic"},
  {"adapterId":"claude","modelId":"claude-haiku-4-5","intelligenceIndex":15.9742,"priceInputPerMTok":1,"priceOutputPerMTok":5,"gpqa":0.6498,"hle":0.0415,"ifBench":0.4285,"tau2":0.3338,"mmluPro":0.7628,"mathIndex":37.0601,"accessMode":"automatic"},
  {"adapterId":"codex","modelId":"gpt-6-luna-8-20251001","priceInputPerMTok":10.25,"priceOutputPerMTok":37.54,"hle":0.3734,"sciCode":0.5367,"accessMode":"automatic"},
  {"adapterId":"codex","modelId":"gpt-5.6-terra","intelligenceIndex":44.0911,"codingIndex":77.3813,"priceInputPerMTok":3.59,"priceOutputPerMTok":15.25,"gpqa":0.9357,"hle":0.4418,"sciCode":0.5437,"ifBench":0.7037,"terminalBenchHard":0.548,"terminalBenchV2":0.9136,"tau2":0.8521,"tauBanking":0.3915,"accessMode":"automatic"}
 ],
 eligibility: {"claude":{"ok":true},"codex":{"ok":true}},
 providerCapacity: undefined
};
const FEAS_F2B = {
 models: [
  {"adapterId":"codex","modelId":"gpt-5.6-terra-9","codingIndex":66.8341,"priceInputPerMTok":2,"priceOutputPerMTok":12,"gpqa":0.7205,"hle":0.3229,"sciCode":0.6179,"ifBench":0.5504,"terminalBenchV2":1.2274,"tauBanking":0.4491,"accessMode":"automatic"},
  {"adapterId":"claude","modelId":"claude-opus-5-5","priceInputPerMTok":4.42,"priceOutputPerMTok":17.79,"hle":0.6469,"sciCode":0.6986,"accessMode":"automatic"},
  {"adapterId":"codex","modelId":"gpt-6.1-sol","intelligenceIndex":40.6973,"priceInputPerMTok":2,"priceOutputPerMTok":10,"hle":0.4735,"accessMode":"automatic"}
 ],
 eligibility: {"claude":{"ok":true},"codex":{"ok":true}},
 providerCapacity: {"claude":{"adapterId":"claude","quotaRemainingPercent":90,"quotaPaceFactor":1.14},"codex":{"adapterId":"codex","quotaRemainingPercent":27,"quotaPaceFactor":0.57}}
};
const FEAS_STRATEGY = {
 models: [
  {"adapterId":"codex","modelId":"gpt-5.6-terra","intelligenceIndex":41.1234,"codingIndex":74.5152,"priceInputPerMTok":10.47,"priceOutputPerMTok":68.79,"gpqa":0.9071,"hle":0.4275,"sciCode":0.5338,"ifBench":0.7131,"terminalBenchHard":0.5741,"terminalBenchV2":0.9105,"tau2":0.8757,"tauBanking":0.3831,"accessMode":"automatic"},
  {"adapterId":"codex","modelId":"gpt-5.6-terra-20251001","intelligenceIndex":39.9344,"priceInputPerMTok":1.6,"priceOutputPerMTok":12.53,"hle":0.4483,"sciCode":0.542,"accessMode":"automatic","codingIndex":74.1392,"gpqa":0.8857,"ifBench":0.7431,"terminalBenchV2":0.8695,"tau2":0.8525},
  {"adapterId":"claude","modelId":"claude-sonnet-5-5","intelligenceIndex":55.2434,"priceInputPerMTok":2,"priceOutputPerMTok":10,"hle":0.5716,"sciCode":0.6003,"accessMode":"automatic"},
  {"adapterId":"claude","modelId":"claude-haiku-4-5","intelligenceIndex":14.8618,"priceInputPerMTok":1,"priceOutputPerMTok":5,"gpqa":0.6252,"hle":0.041,"ifBench":0.408,"terminalBenchHard":0.2791,"tau2":0.3405,"mmluPro":0.7885,"liveCodeBench":0.5034,"mathIndex":40.4231,"accessMode":"automatic"}
 ],
 eligibility: {"claude":{"ok":true},"codex":{"ok":true}},
 providerCapacity: {"claude":{"adapterId":"claude","quotaRemainingPercent":1,"quotaPaceFactor":0.55},"codex":{"adapterId":"codex","quotaRemainingPercent":55,"quotaPaceFactor":0.52}}
};

const defaultTeam = (input, build = "quality", options = {}) => {
  const base = { providerCapacity: input.providerCapacity, ...options };
  return build === "quality" ? buildAiTeamPolicy(input.models, input.eligibility, null, undefined, base)
    : buildEfficientTeamPolicy(input.models, input.eligibility, null, base);
};
const seatedModel = (team, role) => team.find(entry => entry.role === role)?.primary?.modelId ?? null;
for (const build of ["quality", "efficient"]) {
  test(`${build} F6 B1 (a): a Builder seated from the standard list is never dropped by the feasibility clause`, () => {
    const team = defaultTeam(FEAS_MIN, build);
    // RED on the first F6 build: the Builder entry vanished (absent from the team) and the Reviewer stayed blocked.
    assert.ok(team.find(entry => entry.role === "Builder"), "the Builder entry is present");
    assert.equal(seatedModel(team, "Builder"), seatedModel(defaultTeam(FEAS_MIN, build, { builderReviewerFeasibility: false }), "Builder"));
    assert.deepEqual(team.map(entry => entry.role), defaultTeam(FEAS_MIN, build, { builderReviewerFeasibility: false }).map(entry => entry.role));
  });
  test(`${build} F6 B1 (b): a Reviewer seated at baseline stays seated (perturbed pool, cap loaded by Technical Lead and Quality Lead)`, () => {
    const baseline = defaultTeam(FEAS_G4, build, { builderReviewerFeasibility: false });
    const team = defaultTeam(FEAS_G4, build);
    if (seatedModel(baseline, "Reviewer")) assert.ok(seatedModel(team, "Reviewer"), "Reviewer is seated");
  });
  test(`${build} F6 B1 (c): a Reviewer seated at baseline stays seated (three-model pool)`, () => {
    const baseline = defaultTeam(FEAS_F2B, build, { builderReviewerFeasibility: false });
    const team = defaultTeam(FEAS_F2B, build);
    if (seatedModel(baseline, "Reviewer")) assert.ok(seatedModel(team, "Reviewer"), "Reviewer is seated");
    assert.ok(seatedRoles(team).size >= seatedRoles(baseline).size);
  });
}
test("quality F6 B1 (b): the g4 repro keeps its Reviewer (Claude Haiku) and Builder on Terra", () => {
  const team = defaultTeam(FEAS_G4, "quality");
  assert.equal(seatedModel(team, "Reviewer"), "claude-haiku-4-5");
  assert.equal(seatedModel(team, "Builder"), "gpt-5.6-terra");
});
test("quality F6 B1 (c): the three-model repro keeps its Reviewer", () => {
  const team = defaultTeam(FEAS_F2B, "quality");
  assert.equal(seatedModel(team, "Reviewer"), "gpt-6.1-sol");
  assert.equal(seatedModel(team, "Builder"), "claude-opus-5-5");
});
test("F6 B1 (d): buildProjectStrategy builds where the baseline built (pool of two Terra ids, Sonnet and Haiku)", () => {
  const strategy = buildProjectStrategy({ fingerprint: "f", roleRequirements: ["Builder", "Technical Lead", "Reviewer", "Test Repro Runner", "Quality Lead", "Explorer"]
    .map(role => ({ role, capabilities: ["reasoning"], reason: "" })), architecture: { pattern: "Layered or Clean Architecture" }, risks: [] },
  { scoredAll: FEAS_STRATEGY.models, eligibility: FEAS_STRATEGY.eligibility, registry: null, providerCapacity: FEAS_STRATEGY.providerCapacity, now: Date.parse("2026-01-01T00:00:00Z") },
  { model: { adapterId: "claude", modelId: "claude-opus-5-5" } });
  assert.equal(strategy.projectTeam.length, 6);
  assert.ok(strategy.projectTeam.every(row => row.model), "every requested seat is built");
});

// Seeded property test: perturbed evidence (numbers scaled, some signals dropped, dated twins, new versions, price changes), two to ten models.
// The feasibility clause is switched off with the diagnostic option `builderReviewerFeasibility: false`, which is exactly the pre-clause behavior.
function seededRandom(seed) { let state = seed >>> 0 || 1; return () => (state = (state * 1664525 + 1013904223) >>> 0) / 4294967296; }
const NUMERIC = ["intelligenceIndex", "codingIndex", "hle", "sciCode", "gpqa", "terminalBenchHard", "terminalBenchV2", "ifBench", "tau2", "mmluPro", "liveCodeBench", "mathIndex", "tauBanking"];
function perturbedPool(seed) {
  const random = seededRandom(seed * 7919 + 1);
  const pick = () => LIVE_SEVEN[Math.floor(random() * LIVE_SEVEN.length)];
  const count = 2 + Math.floor(random() * 9);
  const spread = random() < 0.5 ? 0.1 : 0.8;
  const out = [], used = new Set();
  for (let index = 0; index < count; index++) {
    const origin = pick();
    const model = JSON.parse(JSON.stringify(origin));
    const mode = random();
    if (mode < 0.2 && out.length) {
      const source = out[Math.floor(random() * out.length)];
      Object.assign(model, JSON.parse(JSON.stringify(source)), { modelId: `${source.modelId}-20251001`, candidateKey: `${source.adapterId}::${source.modelId}-20251001` });
    } else if (mode < 0.35) {
      model.modelId = `${origin.modelId}-${2 + Math.floor(random() * 8)}`;
      model.candidateKey = `${model.adapterId}::${model.modelId}`;
    }
    for (const key of NUMERIC) if (model[key] != null) model[key] = random() < 0.15 ? null : +(model[key] * (1 - spread / 2 + random() * spread)).toFixed(4);
    if (random() < 0.3) { model.priceInputPerMTok = +(0.1 + random() * 12).toFixed(2); model.priceOutputPerMTok = +(model.priceInputPerMTok * (3 + random() * 5)).toFixed(2); }
    const key = `${model.adapterId}/${model.modelId}`;
    if (used.has(key)) continue;
    used.add(key);
    out.push(model);
  }
  const providerCapacity = random() < 0.5 ? undefined : { claude: { adapterId: "claude", quotaRemainingPercent: Math.floor(random() * 100), quotaPaceFactor: +(0.5 + random()).toFixed(2) },
    codex: { adapterId: "codex", quotaRemainingPercent: random() < 0.15 ? 0 : Math.floor(random() * 100), quotaPaceFactor: +(0.5 + random()).toFixed(2) } };
  return { models: out, eligibility: { claude: { ok: true }, codex: { ok: true } }, providerCapacity };
}
// Seeds whose strategy (six requested roles, Layered profile on odd seeds) built at commit 4ae5d4601, before the Reviewer feasibility clause.
// Frontier labor policy (2026-12-07): seeds 1 and 135 are pools whose only qualified Builder was a frontier (cohort-listed) model. The Builder
// is a routine labor role, so those pools no longer build a strategy: the Quality Lead then has no Builder provider to be independent of.
const FRONTIER_ONLY_BUILDER_SEEDS = [1, 135];
const BASELINE_STRATEGY_SEEDS = [1, 2, 5, 7, 10, 14, 19, 20, 21, 22, 25, 29, 31, 33, 34, 37, 38, 43, 46, 49, 51, 63, 64, 65, 66, 67, 69, 71, 75, 79, 80, 81, 89, 94, 95, 96, 97, 106, 107, 108, 109, 110, 111, 117, 118, 120, 122, 124, 125, 126, 129, 132, 134, 135, 137, 138, 139, 140, 141, 148, 149, 150, 151, 153, 158, 161, 163, 165, 168, 170, 176, 178, 182, 183, 186, 190, 193, 195, 196, 197, 199].filter(seed => !FRONTIER_ONLY_BUILDER_SEEDS.includes(seed));
const POOLS = 150;
const seatedRoles = team => new Set(team.filter(entry => entry.primary && entry.assignmentState !== "blocked" && entry.primary.available !== false).map(entry => entry.role));
test("F6 B1 property: over perturbed pools the clause never unseats a baseline seat, never breaks the cap or independence, and strategies still build", () => {
  const STRATEGY_ROLES = ["Builder", "Technical Lead", "Reviewer", "Test Repro Runner", "Quality Lead", "Explorer"];
  const stats = { pools: 0, improved: 0, strategies: 0 };
  for (let seed = 1; seed <= POOLS; seed++) {
    const input = perturbedPool(seed);
    for (const build of ["quality", "efficient"]) {
      const now = defaultTeam(input, build);
      const before = defaultTeam(input, build, { builderReviewerFeasibility: false });
      const label = `seed ${seed} ${build}`;
      for (const role of seatedRoles(before)) assert.ok(seatedRoles(now).has(role), `${label}: ${role} seated at baseline is no longer seated`);
      if (seatedRoles(now).size > seatedRoles(before).size) stats.improved++;
      assert.ok(now.find(entry => entry.role === "Builder") || !before.find(entry => entry.role === "Builder"), `${label}: the Builder entry vanished`);
      const buckets = new Map();
      for (const entry of now.filter(peer => seatedRoles(now).has(peer.role))) {
        const key = capIdentity(entry.primary, input.models);
        buckets.set(key, (buckets.get(key) ?? 0) + 1);
      }
      for (const [key, count] of buckets) assert.ok(count <= 2, `${label}: ${key} holds ${count} roles`);
      const builderProviders = new Set(now.filter(entry => BUILDERS.includes(entry.role) && seatedRoles(now).has(entry.role)).map(entry => entry.primary.adapterId));
      const reviewer = seat(now, "Reviewer");
      // Updated 2026-12-07 (owner decision, independence ladder): a Reviewer on a Builder provider is allowed only as the labelled alternative level, a
      // different model than every Builder's (never its own); any other Reviewer still must not share a Builder provider.
      if (seatedRoles(now).has("Reviewer") && seatedRoles(before).has("Reviewer")) {
        if (reviewer.independence?.level === "alternative") {
          const builderModels = new Set(now.filter(entry => BUILDERS.includes(entry.role) && seatedRoles(now).has(entry.role)).map(entry => `${entry.primary.adapterId}::${entry.primary.modelId}`));
          assert.ok(!builderModels.has(`${reviewer.primary.adapterId}::${reviewer.primary.modelId}`), `${label}: the alternative Reviewer is a Builder's own model`);
        } else assert.ok(!builderProviders.has(reviewer.primary.adapterId), `${label}: Reviewer shares a Builder provider`);
      }
    }
    stats.pools++;
    // A strategy that built before F6 (seeds captured from the selection at commit 4ae5d4601, before the clause existed) must still build.
    if (BASELINE_STRATEGY_SEEDS.includes(seed)) {
      stats.strategies++;
      assert.doesNotThrow(() => buildProjectStrategy({ fingerprint: "f", roleRequirements: STRATEGY_ROLES.map(role => ({ role, capabilities: ["reasoning"], reason: "" })),
        architecture: { pattern: seed % 2 ? "Layered or Clean Architecture" : "To be documented" }, risks: [] },
      { scoredAll: input.models, eligibility: input.eligibility, registry: null, providerCapacity: input.providerCapacity, now: Date.parse("2026-01-01T00:00:00Z") },
      { model: { adapterId: "claude", modelId: "claude-opus-5-5" } }), `seed ${seed}: strategy throws where the baseline built`);
    }
  }
  assert.ok(stats.pools === POOLS && stats.strategies === BASELINE_STRATEGY_SEEDS.filter(seed => seed <= POOLS).length, JSON.stringify(stats));
});
