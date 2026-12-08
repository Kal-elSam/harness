import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ROLE_CAPABILITIES } from "../src/global/intelligence/role-profiles.js";
import { buildAiTeam, buildEfficientTeam } from "../src/global/intelligence/model-intelligence.js";

const eligibility = { claude: { ok: true }, codex: { ok: true } };
const row = (adapterId, modelId, score, price, extra = {}) => ({ adapterId, modelId,
  intelligenceIndex: score, codingIndex: score, agenticIndex: score,
  priceInputPerMTok: price / 2, priceOutputPerMTok: price / 2, accessMode: "automatic", ...extra });
const pool = () => [
  row("claude", "claude-haiku-5-5", 60, 2),
  row("claude", "claude-sonnet-5-5", 70, 12),
  row("claude", "claude-opus-5-5", 90, 30)
];
const healthy = { claude: { quotaRemainingPercent: 90, quotaPaceFactor: 1 } };
const capabilities = {
  Builder: { required: ["coding", "agenticExecution"] },
  "Test Repro Runner": { required: ["coding", "agenticExecution"] }
};
const seat = (team, role) => team.find(entry => entry.role === role);
const builders = {
  quality: (models, roles = capabilities, options = {}) => buildAiTeam(models, eligibility, null, roles,
    { strictModelCap: true, providerCapacity: healthy, ...options }),
  efficient: (models, roles = capabilities, options = {}) => buildEfficientTeam(models, eligibility, null,
    { strictModelCap: true, providerCapacity: healthy, roleCapabilities: roles, ...options })
};
for (const [mode, build] of Object.entries(builders)) {
  test(`${mode}: S13 seats Builder and light work in their role price bands`, () => {
    const team = build(pool());
    assert.equal(seat(team, "Builder").primary.modelId, "claude-sonnet-5-5");
    assert.equal(seat(team, "Test Repro Runner").primary.modelId, "claude-haiku-5-5");
  });

  test(`${mode}: S13 exchanges an inverted light seat when both role floors remain satisfied`, () => {
    const models = pool().map(model => model.modelId.includes("haiku")
      ? { ...model, codingIndex: 80, agenticIndex: 80 } : model);
    const team = build(models);
    assert.equal(seat(team, "Builder").primary.modelId, "claude-haiku-5-5");
    // R3 / S13: share the cheapest qualified resource before moving up.
    assert.equal(seat(team, "Test Repro Runner").primary.modelId, "claude-haiku-5-5");
    assert.equal(team.every(entry => !entry.evidenceGap && entry.primary.available), true);
  });

  test(`${mode}: S13 the provider maximum never displaces a qualified standard Builder`, () => {
    const team = build(pool(), { Builder: capabilities.Builder });
    assert.equal(team[0].primary.modelId, "claude-sonnet-5-5");
    assert.notEqual(team[0].primary.modelId, "claude-opus-5-5");
  });

  test(`${mode}: S14 a measured resource takes a second role before a relative coding gap`, () => {
    const models = [...pool(), row("codex", "x-light", 40, 1),
      row("codex", "x-measured", 80, 12), row("codex", "x-gap", 95, 14, { codingIndex: null }),
      row("codex", "x-frontier", 95, 60, { codingIndex: null })];
    const roles = { ...capabilities, Reviewer: { required: ["reasoning", "coding"] },
      "Quality Lead": { required: ["reasoning", "coding"] } };
    const team = build(models, roles);
    const quality = seat(team, "Quality Lead");
    assert.equal(seat(team, "Builder").primary.adapterId, "claude");
    assert.equal(quality.primary.modelId, "x-measured");
    assert.equal(seat(team, "Reviewer").primary.modelId, "x-measured");
    assert.equal(Object.hasOwn(quality, "evidenceGap"), false);
    assert.equal(team.filter(entry => entry.primary?.modelId === "x-measured").length, 2);
  });

  test(`${mode}: S14 keeps the gap marker when independence prevents measured reuse`, () => {
    const models = [...pool(), row("codex", "x-gap", 85, 12, { codingIndex: null }),
      row("codex", "x-top", 90, 60, { codingIndex: null })];
    const team = build(models, { Builder: capabilities.Builder, "Quality Lead": { required: ["reasoning", "coding"] } });
    const quality = seat(team, "Quality Lead");
    assert.equal(quality.primary.adapterId, "codex");
    assert.equal(quality.evidenceGap.capability, "coding");
    assert.equal(quality.evidenceGap.kind, "relative");
  });

  test(`${mode}: S13 quota reserve downshifts Builder to a cheaper qualified alternative`, () => {
    const models = pool();
    const normal = build(models, { Builder: capabilities.Builder });
    const pressured = build(models, { Builder: capabilities.Builder }, { providerCapacity: {
      claude: { quotaRemainingPercent: 5, quotaPaceFactor: .1 }
    } });
    assert.equal(normal[0].primary.modelId, "claude-sonnet-5-5");
    assert.equal(pressured[0].primary.modelId, "claude-haiku-5-5");
    assert.match(pressured[0].reason, /reserve|pressure/i);
  });
}

for (const [mode, build] of Object.entries(builders)) {
  test(`${mode}: S13 recheck shares haiku after measured Builder improvement`, () => {
    const models = [row("claude", "haiku", 60, 2, { codingIndex: 80, agenticIndex: 80 }),
      row("claude", "sonnet", 70, 12), row("claude", "opus", 90, 30)];
    const team = build(models);
    assert.equal(seat(team, "Builder").primary.modelId, "haiku");
    assert.equal(seat(team, "Test Repro Runner").primary.modelId, "haiku");
    assert.equal(team.filter(entry => entry.primary.modelId === "haiku").length, 2);
    assert.equal(team.every(entry => entry.primary.available && !entry.evidenceGap), true);
  });

  test(`${mode}: S13 below-margin Builder improvement leaves band preference intact`, () => {
    const models = pool().map(model => model.modelId.includes("haiku")
      ? { ...model, codingIndex: 71, agenticIndex: 71 } : model);
    const team = build(models);
    assert.equal(seat(team, "Builder").primary.modelId, "claude-sonnet-5-5");
    assert.equal(seat(team, "Test Repro Runner").primary.modelId, "claude-haiku-5-5");
  });

  test(`${mode}: B2 pressured demanding work spills to standard before light`, () => {
    const models = [...pool(), row("codex", "xl", 58, 1),
      row("codex", "xs", 72, 13), row("codex", "xo", 92, 40)];
    const team = build(models, { ...capabilities, Reviewer: { required: ["reasoning", "coding"] } }, {
      providerCapacity: { claude: { quotaRemainingPercent: 90, quotaPaceFactor: .3 },
        codex: { quotaRemainingPercent: 90, quotaPaceFactor: 1 } }
    });
    assert.equal(seat(team, "Reviewer").primary.modelId, "claude-sonnet-5-5");
    assert.notEqual(seat(team, "Reviewer").primary.adapterId, seat(team, "Builder").primary.adapterId);
  });
}

for (const [mode, build] of Object.entries(builders)) {
  test(`${mode}: B4 S14 measured reuse stops at two roles before a third relative gap`, () => {
    const models = [...pool(), row("codex", "x-light", 40, 1),
      row("codex", "x-measured", 80, 12), row("codex", "x-gap", 95, 14, { codingIndex: null }),
      row("codex", "x-frontier", 95, 60, { codingIndex: null })];
    const roles = { ...capabilities, Reviewer: { required: ["reasoning", "coding"] },
      "Quality Lead": { required: ["reasoning", "coding"] },
      "Security Reviewer": { required: ["reasoning", "coding"] } };
    const team = build(models, roles);
    assert.equal(team.filter(entry => entry.primary?.modelId === "x-measured").length, 2);
    const remaining = seat(team, "Security Reviewer");
    assert.notEqual(remaining.primary.modelId, "x-measured");
    assert.equal(remaining.evidenceGap.kind, "relative");
    assert.equal(remaining.evidenceGap.capability, "coding");
    assert.notEqual(seat(team, "Reviewer").primary.adapterId, seat(team, "Builder").primary.adapterId);
    for (const entry of team.filter(entry => /Evidence\/band reuse/.test(entry.reason))) {
      assert.ok(team.filter(peer => peer.primary?.modelId === entry.primary.modelId).length <= 2);
    }
  });

  test(`${mode}: B4 single-provider pools keep qualified Builder and light bands`, () => {
    const team = build(pool());
    assert.equal(team.every(entry => entry.primary.adapterId === "claude"), true);
    assert.equal(seat(team, "Builder").primary.modelId, "claude-sonnet-5-5");
    assert.equal(seat(team, "Test Repro Runner").primary.modelId, "claude-haiku-5-5");
    assert.equal(team.every(entry => entry.primary.available && !entry.evidenceGap), true);
  });

  test(`${mode}: B4 two providers with standard resources keep review independent`, () => {
    const models = [...pool(), row("codex", "x-light", 45, 1),
      row("codex", "x-standard", 80, 12), row("codex", "x-top", 95, 60)];
    const team = build(models, { Builder: capabilities.Builder, "Quality Lead": { required: ["reasoning", "coding"] } });
    assert.equal(seat(team, "Builder").primary.modelId, "claude-sonnet-5-5");
    assert.equal(seat(team, "Quality Lead").primary.modelId, "x-standard");
    assert.notEqual(seat(team, "Quality Lead").primary.adapterId, seat(team, "Builder").primary.adapterId);
    assert.equal(team.every(entry => entry.primary.available && !entry.evidenceGap), true);
  });
}

// F3: the independent Reviewer cannot participate in a Builder/light exchange.
// Use the unchanged S41 inputs so reason repairs remain covered by that contract.
for (const [mode, form] of Object.entries({
  quality: (models, eligible, roles, providerCapacity) => buildAiTeam(models, eligible, null, roles, { providerCapacity }),
  efficient: (models, eligible, roles, providerCapacity) => buildEfficientTeam(models, eligible, null, { providerCapacity, roleCapabilities: roles })
})) {
  test(`${mode}: F3 Reviewer classReason describes only the class guard on S41 inputs`, () => {
    const golden = JSON.parse(readFileSync(new URL("./fixtures/role-registry-golden.json", import.meta.url)));
    const roles = Object.fromEntries(["Explorer", "Architect", "Builder", "Debugger (fix)", "Test Runner", "Reviewer"]
      .map(role => [role, ROLE_CAPABILITIES[role]]));
    const team = form(golden.inputs.models, golden.inputs.eligibility, roles, golden.inputs.scenarios[0]);
    const reviewer = seat(team, "Reviewer");
    assert.ok(reviewer.primary?.available);
    assert.doesNotMatch(reviewer.selection.classReason ?? "", /Role price band preference/);
  });
}

for (const [mode, build] of Object.entries(builders)) {
  test(`${mode}: F3 band-neutral seats keep their baseline reason`, () => {
    const models = [row("claude", "single", 75, 2)];
    const team = build(models, { Explorer: { required: ["reasoning"] } });
    assert.doesNotMatch(team[0].reason, /Role price band preference|Builder\/light-role exchange/);
    assert.equal(team[0].selection.classReason, undefined);
  });
}

for (const [mode, build] of Object.entries(builders)) {
  for (const [condition, quota] of Object.entries({ exhausted: { quotaRemainingPercent: 0, quotaPaceFactor: 0 },
    reserve: { quotaRemainingPercent: 5, quotaPaceFactor: .1 }, unknown: {} })) {
    test(`${mode}: F1 exchange avoids ${condition} quota while healthy light work is feasible`, () => {
      const models = [...pool().map(model => model.modelId.includes("haiku")
        ? { ...model, codingIndex: 80, agenticIndex: 80 } : model), row("codex", "cheap", 65, .1)];
      const team = build(models, capabilities, { providerCapacity: { ...healthy, codex: quota } });
      assert.equal(seat(team, "Builder").primary.modelId, "claude-haiku-5-5");
      assert.equal(seat(team, "Test Repro Runner").primary.modelId, "claude-haiku-5-5");
      assert.match(seat(team, "Test Repro Runner").reason, /Builder\/light-role exchange/);
    });
  }
}

for (const [mode, build] of Object.entries(builders)) {
  test(`${mode}: F2 exchanged seats explain their final resources and bounded occupancy`, () => {
    const models = pool().map(model => model.modelId.includes("haiku")
      ? { ...model, codingIndex: 80, agenticIndex: 80 } : model);
    const team = build(models);
    for (const entry of team) {
      assert.equal(entry.selection.reasonKind, entry.role === "Builder"
        ? mode === "efficient" ? "only-adequate-floor" : null : "builder-light-exchange");
      assert.equal(entry.selection.modelRoleCap ?? 2, 2);
      assert.doesNotMatch(entry.reason, /Strict model cap \(1\) moved/);
      if (entry.role === "Builder") {
        // F3: this Builder already used Haiku at c0668a79a; its exact reason stays stable.
        // D1 (2026-12-07): the Builder volume-adjusted weights (.10/.90, as before S25) and the efficiency explanation.
        // Frontier labor policy (2026-12-07): claude-opus-5-5 is a frontier model, so the Builder never evaluates it and it is no longer discarded here.
        const prefix = mode === "efficient" ? "Meets absolute demand floor 0.55 — " : "";
        assert.equal(entry.reason, `${prefix}Best capability/cost trade-off for a standard role (capability weight 0.10, cost weight 0.90) among models meeting this role's quality floor; unknown cost ranks last. Role weights: coding 0.60, agenticExecution 0.40. Relative volume weight 1; pressure shift 0.00 (effective capability weight 0.10, cost weight 0.90). Builder choice: evidence-based quality 0.800 meets the role quality floor; among the eligible candidates it has the best efficiency, the role trade-off of quality and quota-adjusted cost (quota-adjusted cost 2, per-task cost unreported; capability weight 0.10, cost weight 0.90); quota pressure shift 0.00 moves the weights toward cost, never below the floor. Discarded alternatives: claude-sonnet-5-5 (quality 0.700, quota-adjusted cost 12, per-task cost unreported, lower efficiency (quality/quota-adjusted cost trade-off)).`);
      } else assert.doesNotMatch(entry.reason, /Best capability\/cost trade-off/);
      assert.notEqual(entry.fallback?.candidateKey, entry.primary.candidateKey);
      const selected = entry.selection.evaluated.find(candidate => candidate.modelId === entry.primary.modelId);
      assert.equal(selected.blockedBy, null);
      if (entry.role !== "Builder") assert.match(entry.reason, /Builder\/light-role exchange/);
    }
  });
}

for (const [mode, build] of Object.entries(builders)) {
  test(`${mode}: F4 widening a cap does not claim reuse on the resource's first seat`, () => {
    const models = [row("claude", "haiku", 60, 2), row("claude", "sonnet", 70, 12), row("claude", "opus", 90, 30), row("codex", "x-light", 40, 1), row("codex", "x-measured", 80, 12),
      row("codex", "x-gap", 95, 14, { codingIndex: null }), row("codex", "x-frontier", 95, 60, { codingIndex: null })];
    const team = build(models.map(({ accessMode, ...model }) => model), { ...capabilities, Reviewer: { required: ["reasoning", "coding"] },
      "Quality Lead": { required: ["reasoning", "coding"] } });
    const shared = team.filter(entry => entry.primary.modelId === "x-measured");
    assert.equal(shared.length, 2);
    const first = shared.find(entry => (entry.selection.providerVolumeBefore.codex ?? 0) === 0);
    assert.ok(first);
    assert.doesNotMatch(first.reason, /Evidence\/band reuse/);
    const second = shared.find(entry => entry !== first);
    assert.match(second.reason, /Evidence\/band reuse: this qualified resource holds a second role/);
  });
}

const exchangeAcrossProviders = () => [row("claude", "low", 50, 2), row("claude", "mid", 70, 12),
  row("claude", "top", 90, 30), row("codex", "xlow", 60, 1, { codingIndex: 85, agenticIndex: 85 }),
  row("codex", "xmid", 80, 15), row("codex", "xtop", 95, 50)];

// F6 (restored coverage, owner decision of 2026-11-17): the phase workload delta guard of the Builder/light exchange.
// The Builder's greedy seat is "mid" on claude; the light role sits on the stronger codex "xlow" (fit 85 against 80, past the margin).
// The ordinary run exchanges them. A phased run may not move workload onto codex (delta above zero), so the exchange is rejected.
const phaseGuardPool = () => [row("claude", "low", 50, 2), row("claude", "mid", 80, 12), row("claude", "top", 90, 30),
  row("codex", "xlow", 60, 1, { codingIndex: 85, agenticIndex: 85 }), row("codex", "xmid", 80, 15), row("codex", "xtop", 95, 50)];
const exchanged = team => seat(team, "Test Repro Runner").selection.reasonKind === "builder-light-exchange";

test("efficient: F6 phase workload delta rejects an otherwise feasible cross-provider exchange (rejected case)", () => {
  const models = phaseGuardPool();
  const ordinary = builders.efficient(models, capabilities, { providerCapacity: {} });
  const phased = builders.efficient(models, capabilities, { phaseProviders: ["claude", "codex"], providerCapacity: {} });
  // Ordinary run: the exchange happens, the Builder takes the stronger codex model and the runner shares it.
  assert.equal(exchanged(ordinary), true);
  assert.equal(seat(ordinary, "Builder").primary.modelId, "xlow");
  assert.equal(seat(ordinary, "Test Repro Runner").primary.modelId, "xlow");
  // Phased run: the same feasible exchange would raise codex workload, so it is rejected and the greedy seats stay.
  assert.equal(exchanged(phased), false);
  assert.equal(seat(phased, "Builder").primary.modelId, "mid");
  assert.equal(seat(phased, "Test Repro Runner").primary.modelId, "xlow");
  assert.doesNotMatch(seat(phased, "Builder").reason, /Builder\/light-role exchange/);
});

test("efficient: F6 phase workload delta allows an exchange that moves no provider workload (allowed case)", () => {
  // One provider only: every exchanged seat stays on claude, so the net provider workload delta is zero and the guard allows it.
  const models = [row("claude", "haiku", 60, 1, { codingIndex: 85, agenticIndex: 85 }), row("claude", "sonnet", 70, 12), row("claude", "opus", 90, 30)];
  const ordinary = builders.efficient(models, capabilities, { providerCapacity: {} });
  const phased = builders.efficient(models, capabilities, { phaseProviders: ["claude"], providerCapacity: {} });
  assert.equal(exchanged(ordinary), true);
  assert.equal(exchanged(phased), true, "the exchange is not rejected when the provider delta is zero");
  for (const team of [ordinary, phased]) {
    assert.equal(seat(team, "Builder").primary.modelId, "haiku");
    assert.equal(seat(team, "Test Repro Runner").primary.modelId, "haiku");
  }
});

for (const [mode, build] of Object.entries(builders)) {
  test(`${mode}: F6 no priced feasible light candidate falls back to the former Builder`, () => {
    const models = [row("claude", "weak", 50, null, { codingIndex: 70, agenticIndex: 70, costPerTask: 1 }),
      row("claude", "strong", 50, null, { codingIndex: 90, agenticIndex: 90, costPerTask: 10 })]
      .map(({ priceInputPerMTok, priceOutputPerMTok, ...model }) => model);
    const team = build(models);
    assert.equal(seat(team, "Builder").primary.modelId, "strong");
    assert.equal(seat(team, "Test Repro Runner").primary.modelId, "weak");
    // D1 (2026-12-07): the efficient Builder seats the cheap model first, so the exchange explanation returns (as before S25).
    assert.equal(team.every(entry => /Builder\/light-role exchange/.test(entry.reason)), true);
    assert.equal(team.every(entry => !entry.evidenceGap && entry.primary.available), true);
  });

  test(`${mode}: F6 multiple Builders preserve provider unity and independent review during exchange`, () => {
    const team = build(exchangeAcrossProviders(), { ...capabilities, "Debugger (fix)": capabilities.Builder,
      Reviewer: { required: ["reasoning", "coding"] } }, { providerCapacity: {} });
    for (const role of ["Builder", "Debugger (fix)"]) {
      assert.equal(seat(team, role).primary.modelId, "mid");
      assert.notEqual(seat(team, role).primary.adapterId, seat(team, "Reviewer").primary.adapterId);
    }
    assert.equal(seat(team, "Test Repro Runner").primary.modelId, "xlow");
    assert.equal(team.every(entry => !/Builder\/light-role exchange/.test(entry.reason)), true);
    for (const entry of team) assert.ok(team.filter(peer => peer.primary.modelId === entry.primary.modelId).length <= 2);
  });
}

for (const [mode, build] of Object.entries(builders)) {
  test(`${mode}: F3 band reasons appear only when the cost-only pick changes`, () => {
    // D1 (2026-12-07): the efficient Builder weights restore the pre-S25 case: on the shared pool the cost-only pick differs
    // from the banded pick, so the band reasons appear (S25 split this into a clear-gap pool and a near-equal pool).
    const team = build(pool());
    assert.equal(seat(team, "Builder").selection.bandReason, "Role price band preference: standard.");
    assert.equal(seat(team, "Builder").selection.classReason, undefined);
    // Cost-only spends the light resource on Builder and spills the runner;
    // both seats therefore change when role bands are enabled.
    assert.equal(seat(team, "Test Repro Runner").selection.bandReason, "Role price band preference: light.");
    const neutral = build([row("claude", "single", 75, 2)], { Explorer: { required: ["reasoning"] } });
    assert.equal(neutral[0].selection.bandReason, undefined);
    assert.doesNotMatch(neutral[0].reason, /Role price band preference/);
  });

  test(`${mode}: F2 cross-provider exchange rebuilds both fallback identities`, () => {
    const team = build(exchangeAcrossProviders(), capabilities, { providerCapacity: {} });
    for (const entry of team) {
      assert.equal(entry.primary.adapterId, "codex");
      assert.equal(entry.fallback?.adapterId, "claude");
      assert.notEqual(`${entry.fallback?.adapterId}/${entry.fallback?.modelId}`,
        `${entry.primary.adapterId}/${entry.primary.modelId}`);
      assert.equal(entry.selection.reasonKind, entry.role === "Builder"
        ? mode === "efficient" ? "only-adequate-floor" : null : "builder-light-exchange");
    }
  });
}

// R-a (T12c): formation and activation agree. Nine resources, two providers, one measured terminalExecution
// resource (gpt-6-terminal) on a provider under quota pressure; the healthy provider holds every other candidate.
const terminalPool = () => {
  const measured = (adapterId, modelId, score, price, extra) => row(adapterId, modelId, score, price, { endToEndSeconds: 20, ...extra });
  return [measured("claude", "claude-haiku-4-5", 60, 2), measured("claude", "claude-sonnet-4-5", 72, 12),
    measured("claude", "claude-opus-4-5", 88, 30), measured("claude", "claude-sonnet-5-5", 76, 14),
    measured("codex", "gpt-5.6-mini", 55, 1.5), measured("codex", "gpt-5.6-sol", 75, 13),
    measured("codex", "gpt-5.6-sol-x", 80, 18), measured("codex", "gpt-6-terminal", 90, 40, { terminalBenchV2: 0.579 }),
    measured("codex", "gpt-6-nova", 70, 10)];
};
const terminalRoles = {
  Builder: { required: ["coding", "terminalExecution", "agenticExecution"] }, Reviewer: { required: ["reasoning", "coding"] },
  "Test Repro Runner": { required: ["coding", "terminalExecution"] },
  Verifier: { required: ["terminalExecution", "instructionFollowing", "responseTime"] },
  Deliverer: { required: ["terminalExecution", "instructionFollowing", "responseTime"] }
};
const pressureOnCodex = { codex: { quotaRemainingPercent: 8, quotaPaceFactor: .1 }, claude: { quotaRemainingPercent: 90, quotaPaceFactor: 1 } };

for (const [mode, build] of Object.entries(builders)) {
  test(`${mode}: R-a the only measured terminal resource takes a second role under reserve pressure instead of leaving a relative gap`, () => {
    const team = build(terminalPool(), terminalRoles, { providerCapacity: pressureOnCodex });
    const deliverer = seat(team, "Deliverer");
    assert.equal(deliverer.primary.modelId, "gpt-6-terminal");
    assert.notEqual(deliverer.evidenceGap?.kind, "relative");
    assert.equal(team.filter(entry => entry.evidenceGap?.kind === "relative" && entry.evidenceGap.capability === "terminalExecution").length, 0);
    for (const entry of team) assert.ok(team.filter(peer => peer.primary.modelId === entry.primary.modelId).length <= 2);
  });
}

// T12d (S14): gap repair with lookahead. An earlier role may hold the only measured resource while a gap-free
// replacement exists for it; the gap seat then gets the measured resource and the earlier role moves.
const measuredRow = (adapterId, modelId, score, price, extra) => row(adapterId, modelId, score, price, { endToEndSeconds: 20, ...extra });
const bothHealthy = { claude: { quotaRemainingPercent: 90, quotaPaceFactor: 1 }, codex: { quotaRemainingPercent: 90, quotaPaceFactor: 1 } };
const relativeGaps = team => team.filter(entry => entry.evidenceGap?.kind === "relative");
const holdsAtMostTwo = team => team.every(entry => team.filter(peer => peer.primary.modelId === entry.primary.modelId).length <= 2);
const terminalRepairPool = () => [
  measuredRow("claude", "claude-haiku-4-5", 60, 2), measuredRow("claude", "claude-sonnet-4-5", 72, 12),
  measuredRow("claude", "claude-opus-4-5", 88, 30), measuredRow("claude", "claude-sonnet-5-5", 76, 14),
  measuredRow("codex", "gpt-5.6-mini", 55, 1.5), measuredRow("codex", "gpt-5.6-sol", 75, 13),
  measuredRow("codex", "gpt-5.6-sol-x", 80, 18), measuredRow("codex", "gpt-6-terminal", 90, 40, { terminalBenchV2: 0.579 }),
  measuredRow("codex", "gpt-6-nova", 70, 10)];
const terminalRepairRoles = {
  Builder: { required: ["coding", "agenticExecution"] }, "Technical Lead": { required: ["reasoning", "coding"] },
  Reviewer: { required: ["reasoning", "coding"] },
  Deliverer: { required: ["terminalExecution", "instructionFollowing", "responseTime"] }
};
const codingRepairPool = () => terminalRepairPool().map(model => model.modelId === "gpt-6-terminal"
  ? model : { ...model, codingIndex: null, terminalBenchV2: undefined });
const codingRepairRoles = {
  Builder: { required: ["agenticExecution"] }, "Technical Lead": { required: ["reasoning"] },
  Reviewer: { required: ["reasoning"] }, "Quality Lead": { required: ["reasoning", "coding"] }
};
const noReplacementPool = () => [measuredRow("claude", "claude-haiku-4-5", 35, 2), measuredRow("claude", "claude-sonnet-4-5", 45, 12),
  measuredRow("codex", "gpt-5.6-mini", 30, 1.5), measuredRow("codex", "gpt-6-terminal", 90, 40, { terminalBenchV2: 0.579 })];
const noReplacementRoles = {
  "Technical Lead": { required: ["reasoning", "coding"] }, Reviewer: { required: ["reasoning", "coding"] },
  Deliverer: { required: ["terminalExecution", "instructionFollowing", "responseTime"] }
};

for (const [mode, build] of Object.entries(builders)) {
  test(`${mode}: T12d the measured terminal resource moves to Deliverer and an earlier role takes a gap-free replacement`, () => {
    const team = build(terminalRepairPool(), terminalRepairRoles, { providerCapacity: bothHealthy });
    assert.equal(seat(team, "Deliverer").primary.modelId, "gpt-6-terminal");
    assert.equal(relativeGaps(team).length, 0);
    assert.ok(holdsAtMostTwo(team));
    const builder = seat(team, "Builder").primary.adapterId;
    assert.equal(team.filter(entry => entry.role === "Reviewer" && entry.primary.adapterId === builder).length, 0);
    const moved = ["Technical Lead", "Reviewer"].map(role => seat(team, role)).find(entry => entry.primary.modelId !== "gpt-6-terminal");
    assert.ok(moved, "one of the earlier roles moved off the measured resource");
    assert.match(moved.reason, /Evidence gap repair: .*Deliverer/);
    assert.match(seat(team, "Deliverer").reason, /Evidence gap repair: .*terminalExecution/);
  });

  test(`${mode}: T12d the measured coding resource moves to Quality Lead and an earlier role takes a gap-free replacement`, () => {
    const team = build(codingRepairPool(), codingRepairRoles, { providerCapacity: bothHealthy });
    assert.equal(seat(team, "Quality Lead").primary.modelId, "gpt-6-terminal");
    assert.equal(relativeGaps(team).length, 0);
    assert.ok(holdsAtMostTwo(team));
    const builder = seat(team, "Builder").primary.adapterId;
    assert.equal(team.filter(entry => entry.role === "Reviewer" && entry.primary.adapterId === builder).length, 0);
    assert.match(seat(team, "Quality Lead").reason, /Evidence gap repair: .*coding/);
  });

  test(`${mode}: T12d without a gap-free replacement the gap stays and no seat moves`, () => {
    const team = build(noReplacementPool(), noReplacementRoles, { providerCapacity: bothHealthy });
    assert.equal(seat(team, "Technical Lead").primary.modelId, "gpt-6-terminal");
    assert.equal(seat(team, "Reviewer").primary.modelId, "gpt-6-terminal");
    const gaps = relativeGaps(team);
    assert.deepEqual(gaps.map(entry => entry.role), ["Deliverer"]);
    assert.equal(gaps[0].evidenceGap.capability, "terminalExecution");
    for (const entry of team) assert.doesNotMatch(entry.reason, /Evidence gap repair/);
    assert.ok(holdsAtMostTwo(team));
  });
}

// T12e (S14): verifier follow-ups. Pools come from replayed formation runs; the five roles below are the shared set.
const followUpRoles = {
  Builder: { required: ["coding", "agenticExecution"] }, Reviewer: { required: ["reasoning", "coding"] },
  "Quality Lead": { required: ["reasoning", "coding"] },
  Deliverer: { required: ["terminalExecution", "instructionFollowing", "responseTime"] },
  "Technical Lead": { required: ["reasoning", "coding"] }
};
const poolOf = rows => rows.map(([adapterId, modelId, score, coding, terminal, price]) =>
  measuredRow(adapterId, modelId, score, price, { codingIndex: coding, ...(terminal != null ? { terminalBenchV2: terminal } : {}) }));
// C1: claude-m4 holds the only usable coding evidence among the claude resources and sits on Quality Lead while Reviewer
// is left on claude-m3 (coding gap). The class restriction must come from the gap-free list, as the guard derives it.
const classRepairPool = () => poolOf([["claude", "claude-m0", 61, null, null, 40], ["codex", "codex-m1", 84, null, 0.5, 10],
  ["claude", "claude-m2", 54, 54, null, 16], ["claude", "claude-m3", 94, null, null, 5],
  ["claude", "claude-m4", 60, 60, null, 40], ["codex", "codex-m5", 79, 79, null, 9]]);
// C2: codex-m3 is the only codex resource with coding evidence and is repaired onto Builder.
// Dispersion-floor owner decision (conservative 0.10 spread below three observations of a signal): with ONE coding observation
// the other resources' imputed coding is now the pool median minus 0.10, so at codex-m3 = 81 the evidenced resource wins on
// merit and no repair is needed (pinned separately below as staleReasonDirectPool). The repair path this test exists for is
// kept by lowering codex-m3 to 70, which leaves the rivals' stronger agentic evidence ahead of it again.
const staleReasonPool = () => poolOf([["codex", "codex-m0", 83, null, 0.5, 38], ["codex", "codex-m1", 84, null, null, 19],
  ["codex", "codex-m2", 80, null, 0.5, 20], ["codex", "codex-m3", 70, 70, null, 26]]);
const staleReasonDirectPool = () => poolOf([["codex", "codex-m0", 83, null, 0.5, 38], ["codex", "codex-m1", 84, null, null, 19],
  ["codex", "codex-m2", 80, null, 0.5, 20], ["codex", "codex-m3", 81, 81, null, 26]]);
// Same decision: with TWO coding observations (both 0.63) claude-m3's imputed coding drops from 0.63 to 0.53, so at reasoning 74
// it no longer outranks the fully evidenced codex-m0 for Technical Lead (pinned below as selfBlockFlooredPool). Reasoning 80 keeps
// the repair path (claude-m3 repaired onto Technical Lead to free claude-m2 for Reviewer) that C2 and C3 exercise.
const selfBlockPool = () => poolOf([["codex", "codex-m0", 63, 63, null, 31], ["claude", "claude-m1", 42, null, 0.5, 3],
  ["claude", "claude-m2", 63, 63, 0.5, 26], ["claude", "claude-m3", 80, null, null, 8]]);
const selfBlockFlooredPool = () => poolOf([["codex", "codex-m0", 63, 63, null, 31], ["claude", "claude-m1", 42, null, 0.5, 3],
  ["claude", "claude-m2", 63, 63, 0.5, 26], ["claude", "claude-m3", 74, null, null, 8]]);
// C4: only the T12c cap widening resolves Deliverer here (codex-m1 holds Builder and the only terminal evidence in range).
const wideningOnlyPool = () => poolOf([["codex", "codex-m0", 47, 47, null, 37], ["codex", "codex-m1", 76, 76, 0.5, 14],
  ["codex", "codex-m2", 64, 64, null, 1], ["claude", "claude-m3", 87, null, 0.5, 29], ["claude", "claude-m4", 42, null, null, 17]]);
// C4: claude-m2 holds Builder and Technical Lead and has the only terminal evidence; a third seat would resolve Deliverer.
const threeRolePool = () => poolOf([["claude", "claude-m0", 50, null, null, 30], ["codex", "codex-m1", 62, null, null, 34],
  ["claude", "claude-m2", 72, 72, 0.5, 13], ["claude", "claude-m3", 46, null, null, 37]]);

for (const [mode, build] of Object.entries(builders)) {
  test(`${mode}: T12e C1 the repair takes its class restriction from the gap-free list`, () => {
    const team = build(classRepairPool(), followUpRoles, { providerCapacity: bothHealthy });
    assert.equal(relativeGaps(team).length, 0);
    assert.equal(seat(team, "Reviewer").primary.modelId, "claude-m4");
    assert.notEqual(seat(team, "Reviewer").primary.adapterId, seat(team, "Builder").primary.adapterId);
    assert.ok(holdsAtMostTwo(team));
  });

  test(`${mode}: T12e C2 a repaired seat reports incomplete evidence only for what its new resource lacks`, () => {
    const team = build(staleReasonPool(), followUpRoles, { providerCapacity: bothHealthy });
    const builderSeat = seat(team, "Builder");
    assert.equal(builderSeat.primary.modelId, "codex-m3");
    assert.match(builderSeat.reason, /Evidence gap repair: .*coding/);
    assert.doesNotMatch(builderSeat.reason, /Missing coding evidence/);
    const lacking = build(selfBlockPool(), followUpRoles, { providerCapacity: bothHealthy });
    const moved = seat(lacking, "Technical Lead");
    assert.equal(moved.primary.modelId, "claude-m3");
    // D2 (2026-12-07): without the demanding price band Technical Lead takes claude-m3 directly (old: through a repair
    // "moved from"); its reason still reports the coding evidence it lacks.
    assert.doesNotMatch(moved.reason, /Evidence gap repair/);
    assert.match(moved.reason, /Missing coding evidence/);
  });

  test(`${mode}: T12e C3 the selected resource of a repaired seat is never blocked from it`, () => {
    // D2 (2026-12-07): selfBlockPool no longer needs a repair (old: at least two repaired seats there); staleReasonPool still
    // repairs its Builder, so the property is checked on that repaired seat.
    const team = build(staleReasonPool(), followUpRoles, { providerCapacity: bothHealthy });
    const repaired = team.filter(entry => entry.selection?.reasonKind === "evidence-gap-repair");
    assert.ok(repaired.length >= 1);
    for (const entry of repaired) {
      const own = entry.selection.evaluated.find(candidate => candidate.modelId === entry.primary.modelId);
      assert.equal(own.blockedBy, null, `${entry.role} on ${entry.primary.modelId}`);
    }
  });

  test(`${mode}: T12e dispersion floor: a single coding observation seats the evidenced resource directly, without a repair`, () => {
    const team = build(staleReasonDirectPool(), followUpRoles, { providerCapacity: bothHealthy });
    const builderSeat = seat(team, "Builder");
    assert.equal(builderSeat.primary.modelId, "codex-m3");
    // D1 (2026-12-07): the efficient Builder weights first seat a cheaper rival with a coding gap, so the evidence guard repairs the
    // seat onto the evidenced resource (old: seated directly under S25's quality-first weights).
    assert.equal(builderSeat.selection.reasonKind, "evidence-gap-repair");
    // Owner decision 2026-12-07 (independence ladder): on this single-provider pool Reviewer and Quality Lead take a different model of the
    // Builder's provider (alternative independence), never the repaired Builder's own model; they no longer stay unseated.
    for (const role of ["Reviewer", "Quality Lead"]) assert.notEqual(seat(team, role).primary.modelId, builderSeat.primary.modelId, role);
    const seated = team.filter(entry => entry.primary);
    assert.ok(seated.every(entry => seated.filter(peer => peer.primary.modelId === entry.primary.modelId).length <= 2));
  });

  test(`${mode}: T12e dispersion floor: two coding observations no longer let a partial model displace a fully evidenced one`, () => {
    const team = build(selfBlockFlooredPool(), followUpRoles, { providerCapacity: bothHealthy });
    // Before the floor claude-m3 (reasoning 74, coding imputed at the 0.63 median) took Technical Lead through an evidence-gap
    // repair; with the floor its imputed coding is 0.53 and the fully evidenced codex-m0 holds the seat (a cap repair).
    assert.equal(seat(team, "Technical Lead").primary.modelId, "codex-m0");
    assert.equal(seat(team, "Reviewer").primary.modelId, "claude-m2");
    assert.equal(seat(team, "Quality Lead").primary.modelId, "claude-m2");
    assert.equal(seat(team, "Builder").primary.modelId, "codex-m0");
    assert.notEqual(seat(team, "Reviewer").primary.adapterId, seat(team, "Builder").primary.adapterId);
    assert.equal(team.filter(entry => entry.primary).length, Object.keys(followUpRoles).length, "no seat is lost");
    assert.ok(holdsAtMostTwo(team));
  });

  test(`${mode}: T12e C4 the cap widening alone resolves a gap the repair pass cannot`, () => {
    const team = build(wideningOnlyPool(), followUpRoles, { providerCapacity: bothHealthy });
    assert.equal(seat(team, "Deliverer").primary.modelId, "codex-m1");
    // D2 (2026-12-07): Technical Lead now takes codex-m1 (no demanding band), so the Builder holds codex-m2 (old: codex-m1).
    assert.equal(seat(team, "Builder").primary.modelId, "codex-m2");
    assert.equal(relativeGaps(team).some(entry => entry.role === "Deliverer"), false);
    assert.equal(team.filter(entry => entry.primary?.modelId === "codex-m1").length, 2);
  });

  test(`${mode}: T12e C4 a third role on one resource is refused even when it would resolve a gap`, () => {
    const team = build(threeRolePool(), followUpRoles, { providerCapacity: bothHealthy });
    assert.equal(team.filter(entry => entry.primary?.modelId === "claude-m2").length, 2);
    const deliverer = seat(team, "Deliverer");
    assert.notEqual(deliverer.primary.modelId, "claude-m2");
    assert.equal(deliverer.evidenceGap.kind, "relative");
    assert.equal(deliverer.evidenceGap.capability, "terminalExecution");
  });
}
