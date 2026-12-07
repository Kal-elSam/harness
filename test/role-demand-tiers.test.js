import test from "node:test";
import assert from "node:assert/strict";
import { computeRoleGapValue } from "../src/global/intelligence/capability-scoring.js";
import { ensureRegistry, buildAiTeam, buildEfficientTeam } from "../src/global/intelligence/model-intelligence.js";
import { buildProjectStrategy } from "../src/global/team/project-strategy.js";

// Synthetic reasoning/coding aptitude is independent from frontier classification.
const eligibility = { claude: { ok: true }, codex: { ok: true }, other: { ok: true } };
const row = (adapterId, score, price) => ({ adapterId, modelId: `${adapterId}-${score}`, intelligenceIndex: Math.min(score, 54.4), codingIndex: score, gpqa: score / 100, hle: score / 100, priceInputPerMTok: price, priceOutputPerMTok: price, accessMode: "automatic" });
const capabilities = role => ({ [role]: { required: ["reasoning"] } });
const builders = {
  quality: (rows, role, options = {}) => buildAiTeam(rows, eligibility, null, capabilities(role), options),
  efficient: (rows, role, options = {}) => buildEfficientTeam(rows, eligibility, null, { ...options, roleCapabilities: capabilities(role) })
};
for (const [name, build] of Object.entries(builders)) {
  test(`${name}: absolute demand tiers separate strong, standard and cheap roles`, () => {
    const rows = [row("codex", 58, .1), row("claude", 70, 2)];
    for (const role of ["Architect", "Debugger (diagnosis)", "Reviewer"]) assert.equal(build(rows, role)[0].primary.adapterId, "claude");
    for (const role of ["Explorer", "Test Runner", "Debugger (fix)"]) assert.equal(build(rows, role)[0].primary.adapterId, "codex");
    // S25: .62 against .70 is comparable quality, so cost still decides inside it and the cheap codex stays.
    assert.equal(build([row("codex", 62, .1), row("claude", 70, 2)], "Builder")[0].primary.adapterId, "codex");
    assert.equal(build([row("codex", 40, .1), row("claude", 70, 2)], "Builder")[0].primary.adapterId, "claude");
  });
  test(`${name}: floor miss keeps best model and explains fallback`, () => {
    const entry = build([row("codex", 52, .1), row("claude", 55, 2)], "Architect")[0];
    assert.equal(entry.primary.adapterId, "claude");
    assert.match(entry.reason, /no candidate meets.*absolute.*floor.*capability\/cost trade-off.*near-equivalence band/i);
  });
  test(`${name}: floor-miss Reviewer blocks instead of using under-floor independent advice`, () => {
    const roles = { Builder: { required: ["reasoning"] }, Reviewer: { required: ["reasoning"] } };
    const rows = [row("codex", 52, 2), row("claude", 50, 1)];
    const team = name === "quality" ? buildAiTeam(rows, eligibility, null, roles)
      : buildEfficientTeam(rows, eligibility, null, { roleCapabilities: roles });
    // Both Builder candidates miss the S34 .55 floor but are within 6%; the cheaper
    // Claude now wins the trade-off, so independence requires Codex.
    assert.equal(team.find(entry => entry.role === "Builder").primary.adapterId, "claude");
    const reviewer = team.find(entry => entry.role === "Reviewer");
    assert.equal(reviewer.primary, null);
    assert.equal(reviewer.assignmentState, "blocked");
    assert.equal(reviewer.failureCode, "reviewer_independence");
    assert.match(reviewer.reason, /different provider/i);
  });
  test(`${name}: S34 multi-capability Builder at .56 meets the .55 floor and efficiency chooses it over the pricier .70 model`, () => {
    const roles = { Builder: { required: ["reasoning", "coding"] } };
    const rows = [row("codex", 56, .1), row("claude", 70, 2)];
    const entry = name === "quality" ? buildAiTeam(rows, eligibility, null, roles)[0]
      : buildEfficientTeam(rows, eligibility, null, { roleCapabilities: roles })[0];
    // D1 (2026-12-07): the floor sets quality, efficiency chooses among the eligible candidates; the .56 model is qualified
    // and far cheaper, so it wins (S25 expectation was claude).
    assert.equal(entry.primary.adapterId, "codex", entry.reason);
    assert.doesNotMatch(entry.reason ?? "", /No candidate meets/i);
  });
  test(`${name}: unknown quota is last resort only after role qualification`, () => {
    const providerCapacity = { claude: { quotaRemainingPercent: 90, quotaPaceFactor: 1 }, codex: { status: "unknown" } };
    assert.equal(build([row("codex", 80, .1), row("claude", 70, 2)], "Architect", { providerCapacity })[0].primary.adapterId, "claude");
    assert.equal(build([row("codex", 80, .1), row("claude", 59, 2)], "Architect", { providerCapacity })[0].primary.adapterId, "codex");
  });
  test(`${name}: default provider allowlist excludes other providers; explicit list enables them`, () => {
    const rows = [row("other", 95, .01), row("claude", 70, 2)];
    assert.equal(build(rows, "Architect")[0].primary.adapterId, "claude");
    assert.equal(build(rows, "Architect", { teamProviders: ["other", "claude"] })[0].primary.adapterId, "other");
  });
}
test("project team uses the same configurable allowlist without replacing manual analyst", () => {
  const profile = { fingerprint: "tiers", roleRequirements: [{ role: "Architect", capabilities: ["reasoning"] }] };
  const analyst = { adapterId: "codex", modelId: "manual" };
  const context = { scoredAll: [row("other", 95, .01), row("claude", 70, 2)], eligibility };
  assert.equal(buildProjectStrategy(profile, context, { model: analyst }).projectTeam[0].model.adapterId, "claude");
  const custom = buildProjectStrategy(profile, { ...context, teamProviders: ["other", "claude"] }, { model: analyst });
  assert.equal(custom.projectTeam[0].model.adapterId, "other");
  assert.deepEqual(custom.bootstrapAnalyst, analyst);
});

for (const [name] of Object.entries(builders)) {
  const roles = { Builder: { required: ["coding"] }, Reviewer: { required: ["reasoning", "coding"] } };
  const build = (rows, options = {}) => name === "quality" ? buildAiTeam(rows, eligibility, null, roles, options)
    : buildEfficientTeam(rows, eligibility, null, { ...options, roleCapabilities: roles });
  // Pin changed by F6 (commit 909d6b848, first failing commit; the failure reproduced on a git archive of it and of HEAD): with
  // the Builder/Reviewer feasibility clause on (the default), the first Builder avoids the provider that would leave the Reviewer with
  // no floor-qualified independent candidate, when a qualified Builder exists on another provider. Here Codex (.615, above the
  // demanding floor) reviews and the Builder moves to Claude (.58 clears the standard floor), so a Reviewer is seated instead of
  // blocked. The original contract (a below-floor independent candidate is never borrowed into the Reviewer seat) is still pinned
  // below with the clause off (`builderReviewerFeasibility: false`, the documented diagnostic option), and the clause never seats
  // a below-floor Reviewer.
  test(`${name}: Reviewer rejects below-floor independent evidence instead of borrowing Builder qualification`, () => {
    const rows = [row("codex", 61.5, .1), row("claude", 59.5, 2), row("claude", 58, 1)];
    const team = build(rows, { builderReviewerFeasibility: false });
    assert.equal(team.find(entry => entry.role === "Builder").primary.adapterId, "codex");
    const reviewer = team.find(entry => entry.role === "Reviewer");
    assert.equal(reviewer.primary, null);
    assert.equal(reviewer.fallback, null);
    assert.equal(reviewer.assignmentState, "blocked");
    assert.equal(reviewer.failureCode, "reviewer_independence");
    assert.match(reviewer.reason, /different provider/i);
  });
  test(`${name}: F6 keeps the Reviewer on the floor-qualified independent provider and never seats a below-floor one`, () => {
    const team = build([row("codex", 61.5, .1), row("claude", 59.5, 2), row("claude", 58, 1)]);
    const builder = team.find(entry => entry.role === "Builder");
    const reviewer = team.find(entry => entry.role === "Reviewer");
    assert.equal(builder.primary.adapterId, "claude");
    assert.match(builder.reason, /Reviewer feasibility/);
    assert.equal(reviewer.primary.modelId, "codex-61.5");
    assert.notEqual(reviewer.primary.adapterId, builder.primary.adapterId);
  });
  test(`${name}: Reviewer retains eligible provisional independent evidence`, () => {
    const rows = [
      { ...row("codex", 80, .1), gpqa: .961, hle: .547, sciCode: .7 },
      { ...row("claude", 64, 2), gpqa: null, hle: .614, sciCode: .669 }
    ];
    const reviewer = build(rows).find(entry => entry.role === "Reviewer");
    assert.equal(reviewer.primary?.adapterId, "claude");
    assert.ok(reviewer.selection.evaluated.some(entry => entry.modelId === reviewer.primary.modelId),
      "the independent provisional winner must appear in selection evidence");
    assert.match(reviewer.reason, /independent/i);
  });
  test(`${name}: Reviewer blocks when no eligible other-provider candidate exists`, () => {
    const reviewer = build([row("codex", 80, .1)]).find(entry => entry.role === "Reviewer");
    assert.equal(reviewer.primary, null);
    assert.equal(reviewer.fallback, null);
    assert.equal(reviewer.selection.reasonKind, "reviewer_independence");
    assert.match(reviewer.reason, /needs a different provider/i);
  });
}

// Diagnosis guard: absent benchmark signals are omitted, never scored as zero.
test("role gap uses available evidence when one benchmark signal is missing", () => {
  const models = [
    { ...row("claude", 64, 2), gpqa: null, hle: .614, sciCode: .669, codingIndex: null },
    { ...row("codex", 80, 1), gpqa: .961, hle: .547, sciCode: .565 }
  ];
  const gaps = computeRoleGapValue(ensureRegistry(models), models, ["reasoning", "coding"]);
  assert.ok(Math.abs(gaps.get("claude::claude-64") - .6415) < 1e-12);
  assert.ok(Math.abs(gaps.get("codex::codex-80") - .6595) < 1e-12);
});

for (const [name, build] of Object.entries(builders)) {
  test(`${name}: demanding floor admits .60 and live .6415 evidence`, () => {
    for (const score of [60, 64.15]) {
      // S19: a stronger rival would win the weighted trade-off, so pair with a below-floor one to isolate floor admission.
      const result = build([row("codex", 55, .1), row("claude", score, 1)], "Architect")[0];
      assert.equal(result.primary.adapterId, "claude");
      assert.doesNotMatch(result.reason ?? "", /no candidate meets/i);
    }
  });
  // Pin changed by F6 (commit 909d6b848): the same feasibility clause moves the Builder to the qualified Claude model (.59 clears
  // the standard floor) so the strong Codex model reviews it; a below-floor Claude is still never the Reviewer. The original contract
  // is pinned with the clause off, and the new default outcome is asserted next to it.
  test(`${name}: Reviewer blocks a decisively worse below-floor independent candidate`, () => {
    const roles = { Builder: { required: ["reasoning"] }, Reviewer: { required: ["reasoning"] } };
    const rows = [row("codex", 90, 1), row("claude", 59, 2)];
    const run = options => name === "quality" ? buildAiTeam(rows, eligibility, null, roles, options)
      : buildEfficientTeam(rows, eligibility, null, { ...options, roleCapabilities: roles });
    assert.equal(run({ builderReviewerFeasibility: false }).find(entry => entry.role === "Reviewer").primary, null);
    const team = run({});
    assert.equal(team.find(entry => entry.role === "Builder").primary.adapterId, "claude");
    assert.equal(team.find(entry => entry.role === "Reviewer").primary.adapterId, "codex");
  });
}
