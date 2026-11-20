import test from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { buildAiTeam, buildEfficientTeam } from "../src/global/intelligence/model-intelligence.js";
import { createCapabilityRegistry } from "../src/global/intelligence/model-capability-registry.js";
import { createRoleAptitudeEvidenceStore } from "../src/global/intelligence/role-aptitude-evidence.js";
import { currentProbeForRole, isSeatCapabilityVerified, isRoleCapabilityVerified } from "../src/global/intelligence/role-aptitude-selection.js";
import { assertCompatibleProjectTeam, applyProjectTeamOverride, resetProjectTeamAssignment } from "../src/global/team/project-strategy.js";
import { isCapabilityAcknowledged } from "../src/global/intelligence/role-aptitude-selection.js";
import { buildRoleTelemetry, MIN_ROLE_RUNS } from "../src/global/intelligence/role-telemetry.js";
import { readProjectStrategy } from "../src/global/team/project-strategy-store.js";
import { runTeamCli } from "../src/global/team/team-cli.js";
import { harness } from "./helpers/setup-harness.js";
import { confirmedIdentity } from "./helpers/confirmed-identity.js";

// S3: primary-capability evidence guard. Offline synthetic pools only; no network, no real home directory.
const eligibility = { claude: { ok: true }, codex: { ok: true } };
const row = (adapterId, modelId, extra = {}) => ({
  adapterId, modelId, intelligenceIndex: 50, priceInputPerMTok: 1, priceOutputPerMTok: 1, accessMode: "automatic", ...extra
});
const roles = { Builder: { required: ["coding", "agenticExecution"] }, Reviewer: { required: ["reasoning", "coding"] } };
const builders = {
  quality: (rows, options = {}, registry = null, roleCapabilities = roles) => buildAiTeam(rows, eligibility, registry, roleCapabilities, options),
  efficient: (rows, options = {}, registry = null, roleCapabilities = roles) => buildEfficientTeam(rows, eligibility, registry, { roleCapabilities, ...options })
};
const seatFor = (team, role) => team.find(entry => entry.role === role);
function registryWith(...evidence) {
  const registry = createCapabilityRegistry();
  for (const [adapterId, modelId, metric, value] of evidence) {
    registry.addEvidence(registry.registerIdentity(adapterId, modelId, null), {
      metric, value, source: "test-source", scale: null, benchmarkVersion: null, date: "2026-01-01", verified: false
    });
  }
  return registry;
}

// Builder is a non-frontier model on claude; the only codex candidates are frontier-level reviewers.
const claudeBuilder = row("claude", "c-build", { codingIndex: 70, agenticIndex: 70, intelligenceIndex: 54 });
const claudeReviewer = row("claude", "c-rev", { codingIndex: 70, agenticIndex: 70, intelligenceIndex: 70 });
const codexGap = row("codex", "x-gap", { agenticIndex: 70, intelligenceIndex: 80 });
const codexFull = row("codex", "x-ok", { codingIndex: 66, agenticIndex: 70, intelligenceIndex: 66, priceInputPerMTok: 3, priceOutputPerMTok: 3 });

for (const [name, build] of Object.entries(builders)) {
  test(`${name}: a role with one top weight has one primary capability`, () => {
    // Builder weights coding .45, agenticExecution .30: only coding is primary.
    const noAgentic = seatFor(build([row("claude", "c-coding", { codingIndex: 70, intelligenceIndex: 54 })]), "Builder");
    assert.equal(noAgentic.primary.modelId, "c-coding");
    assert.equal(Object.hasOwn(noAgentic, "evidenceGap"), false, "a gap in a secondary capability is not a gap");
    const noCoding = seatFor(build([row("claude", "c-agentic", { agenticIndex: 70, intelligenceIndex: 54 })]), "Builder");
    assert.equal(noCoding.primary.modelId, "c-agentic");
    assert.equal(noCoding.evidenceGap.capability, "coding");
    assert.equal(noCoding.evidenceGap.kind, "unmeasured", "nobody in this pool has coding evidence");
    assert.equal(noCoding.evidenceGap.role, "Builder");
  });

  test(`${name}: a role whose top weights tie has all of them as primary`, () => {
    // Reviewer weights coding .50 and reasoning .50: a gap in either capability is a gap.
    const reviewerOnly = { Reviewer: roles.Reviewer };
    const noReasoning = seatFor(build([row("claude", "c-code-only", { intelligenceIndex: null, codingIndex: 72 })], {}, null, reviewerOnly), "Reviewer");
    assert.equal(noReasoning.primary.modelId, "c-code-only");
    assert.equal(noReasoning.evidenceGap.capability, "reasoning");
    assert.equal(noReasoning.evidenceGap.kind, "unmeasured");
    const noCoding = seatFor(build([row("claude", "c-reason-only", { intelligenceIndex: 72 })], {}, null, reviewerOnly), "Reviewer");
    assert.equal(noCoding.primary.modelId, "c-reason-only");
    assert.equal(noCoding.evidenceGap.capability, "coding");
    assert.equal(noCoding.evidenceGap.kind, "unmeasured");
  });

  test(`${name}: a candidate with a gap is excluded when a floor-qualified candidate without a gap is feasible`, () => {
    const team = build([claudeBuilder, claudeReviewer, codexGap, codexFull]);
    const reviewer = seatFor(team, "Reviewer");
    assert.equal(reviewer.primary.modelId, "x-ok");
    assert.equal(reviewer.primary.adapterId, "codex");
    assert.equal(Object.hasOwn(reviewer, "evidenceGap"), false);
    assert.equal(seatFor(team, "Builder").primary.modelId, "c-build");
  });

  test(`${name}: the guard never removes the only feasible independent reviewer`, () => {
    // Claude Builder, a claude reviewer with full evidence, a codex reviewer with a gap.
    const team = build([claudeBuilder, claudeReviewer, codexGap]);
    const builder = seatFor(team, "Builder");
    const reviewer = seatFor(team, "Reviewer");
    assert.equal(builder.primary.adapterId, "claude");
    assert.equal(Object.hasOwn(builder, "evidenceGap"), false, "the marker is emitted only on affected seats");
    assert.equal(reviewer.primary.modelId, "x-gap");
    assert.equal(reviewer.primary.adapterId, "codex");
    assert.equal(reviewer.primary.available, true);
    assert.deepEqual(Object.keys(reviewer.evidenceGap).sort(), ["capability", "kind", "reason", "role"]);
    assert.equal(reviewer.evidenceGap.role, "Reviewer");
    assert.equal(reviewer.evidenceGap.capability, "coding");
    assert.equal(reviewer.evidenceGap.kind, "relative", "another candidate has coding evidence");
    assert.match(reviewer.evidenceGap.reason, /coding/);
  });

  test(`${name}: when every feasible candidate has a gap the best one is seated with the marker`, () => {
    const gapLow = row("codex", "x-gap-low", { agenticIndex: 70, intelligenceIndex: 66 });
    // Both reviewers occupy the top price level, so neither can consume the Builder seat.
    const reviewer = seatFor(build([codexGap, gapLow].map(model => ({ ...model, priceInputPerMTok: 100, priceOutputPerMTok: 100 }))), "Reviewer");
    assert.equal(reviewer.primary.modelId, "x-gap");
    assert.deepEqual(Object.keys(reviewer.evidenceGap).sort(), ["capability", "kind", "reason", "role"]);
    assert.equal(reviewer.evidenceGap.role, "Reviewer");
    assert.equal(reviewer.evidenceGap.capability, "coding");
    assert.equal(reviewer.evidenceGap.kind, "unmeasured", "no candidate in this pool has coding evidence");
    assert.equal(typeof reviewer.evidenceGap.reason, "string");
  });

  test(`${name}: sparse evidence, one model with one component value, does not empty the role`, () => {
    // Only a-thin has a component benchmark; the composite-only peers keep no absolute fit. The role still seats.
    const rows = [row("claude", "a-thin", { intelligenceIndex: 80 }), row("codex", "b-comp", { intelligenceIndex: 80 }), row("codex", "c-comp", { intelligenceIndex: 78 })];
    const seat = seatFor(build(rows, {}, registryWith(["claude", "a-thin", "gpqa", 0.5]), { Architect: { required: ["reasoning"] } }), "Architect");
    assert.equal(seat.primary.modelId, "a-thin");
    assert.equal(seat.primary.available, true);
    assert.notEqual(seat.assignmentState, "blocked");
    assert.equal(Object.hasOwn(seat, "evidenceGap"), false, "composite evidence counts as evidence for every pool member");
  });

  test(`${name}: a band-qualified candidate absent from the narrowed ranking gets the same treatment`, () => {
    // a-gap lacks coding evidence; b-thin has both but thin reasoning evidence, so the near-equivalence ranking drops
    // it and only the broad evidence ranking holds it. Project bands list both.
    const bandRows = [row("codex", "a-gap", { intelligenceIndex: null }), row("claude", "b-thin", { intelligenceIndex: null, codingIndex: 66 })];
    const registry = () => registryWith(["codex", "a-gap", "gpqa", 0.72], ["codex", "a-gap", "hle", 0.72], ["claude", "b-thin", "gpqa", 0.66]);
    const reviewerOnly = { Reviewer: { required: ["reasoning", "coding"] } };
    for (const options of [{}, { roleBandPools: { Reviewer: bandRows } }]) {
      const reviewer = seatFor(build(bandRows, options, registry(), reviewerOnly), "Reviewer");
      assert.equal(reviewer.primary.modelId, "b-thin");
      assert.equal(Object.hasOwn(reviewer, "evidenceGap"), false);
    }
  });
}

for (const [name, build] of Object.entries(builders)) {
  test(`${name}: excluding a Builder candidate with a gap never leaves a later independent reviewer unseatable`, () => {
    // Claude Builder candidate with a coding gap (still the best Builder after F5: its missing coding is imputed from the
    // pool and penalised, and it stays above both rivals), Codex Builder candidate with complete evidence (fit .60), and
    // the only qualified Reviewer on Codex: the gap candidate stays, with the marker, and the Reviewer is seated.
    // F5 repin: the Reviewer-only candidate used to be coding 90 / agentic 60. A partial candidate is no longer an
    // automatic winner (the owner's rule), so against that stronger Builder (.78 vs the partial .678) the full-evidence
    // model wins the Builder seat and no independent Reviewer remains; the companion test below pins that rule. Here the
    // Reviewer-only model is a weak Builder (coding 75 / agentic 40, fit .61) but still a strong Reviewer, so the gap
    // candidate dominates the Builder role even after imputation and the coverage penalty and the guard is exercised as before.
    const claudeGapBuilder = row("claude", "c-gap-build", { agenticIndex: 92, intelligenceIndex: 54 });
    const codexFullBuilder = row("codex", "x-full-build", { codingIndex: 60, agenticIndex: 60, intelligenceIndex: 50 });
    const codexOnlyReviewer = row("codex", "x-only-rev", { codingIndex: 75, agenticIndex: 40, intelligenceIndex: 90 });
    const team = build([claudeGapBuilder, codexFullBuilder, codexOnlyReviewer]);
    const builder = seatFor(team, "Builder");
    const reviewer = seatFor(team, "Reviewer");
    assert.equal(builder.primary.modelId, "c-gap-build");
    assert.equal(builder.primary.adapterId, "claude");
    assert.equal(builder.evidenceGap.capability, "coding");
    assert.equal(builder.evidenceGap.kind, "relative");
    assert.equal(reviewer.primary.modelId, "x-only-rev");
    assert.equal(reviewer.primary.adapterId, "codex");
    assert.equal(reviewer.primary.available, true);
    assert.notEqual(reviewer.assignmentState, "blocked");
  });

  test(`${name}: a partial Builder candidate does not outrank a dominant fully evidenced one (F5 imputation, companion of the guard above)`, () => {
    // Same pool as the guard above but the Reviewer-only model is also a strong Builder (coding 90 / agentic 60: .78). The
    // partial candidate's agentic 92 no longer carries the whole role: its missing coding is imputed and penalised (.678).
    const claudeGapBuilder = row("claude", "c-gap-build", { agenticIndex: 92, intelligenceIndex: 54 });
    const codexFullBuilder = row("codex", "x-full-build", { codingIndex: 60, agenticIndex: 60, intelligenceIndex: 50 });
    const codexStrong = row("codex", "x-only-rev", { codingIndex: 90, agenticIndex: 60, intelligenceIndex: 90 });
    const builder = seatFor(build([claudeGapBuilder, codexFullBuilder, codexStrong]), "Builder");
    const gap = candidate => builder.selection.evaluated.find(row => row.modelId === candidate).gapValue;
    assert.ok(gap("c-gap-build") < gap("x-only-rev"), `partial ${gap("c-gap-build")} vs full ${gap("x-only-rev")}`);
    assert.ok(gap("c-gap-build") > gap("x-full-build"), "the partial candidate still beats the weaker fully evidenced one");
    assert.equal(builder.selection.evidenceCoverage["claude::c-gap-build"].imputed, true);
  });

  test(`${name}: primary capabilities come from the original requirements, independent of pool-aware demotion`, () => {
    // Documenter weights instructionFollowing .5 (top), coding .3, responseTime .2. The pool has coding evidence only.
    const documenter = { Documenter: { required: ["coding", "instructionFollowing", "responseTime"] } };
    const seat = seatFor(build([row("claude", "c-docs", { codingIndex: 70, intelligenceIndex: 50 })], {}, null, documenter), "Documenter");
    assert.equal(seat.primary.modelId, "c-docs");
    assert.equal(seat.evidenceGap.role, "Documenter");
    assert.equal(seat.evidenceGap.capability, "instructionFollowing");
    assert.equal(seat.evidenceGap.kind, "unmeasured");
  });

  test(`${name}: a primary capability nobody in the pool has is a gap, not an exemption`, () => {
    // Execution Coordinator ties reasoning and agenticExecution; no model in the pool reports agentic evidence.
    const coordinator = { "Execution Coordinator": { required: ["reasoning", "agenticExecution", "instructionFollowing"] } };
    const seat = seatFor(build([row("claude", "c-coord", { intelligenceIndex: 54 })], {}, null, coordinator), "Execution Coordinator");
    assert.equal(seat.primary.modelId, "c-coord");
    assert.equal(seat.evidenceGap.role, "Execution Coordinator");
    assert.equal(seat.evidenceGap.capability, "agenticExecution");
    assert.equal(seat.evidenceGap.kind, "unmeasured");
  });

  test(`${name}: the gap kind is decided from the original pool, not from who the guard or independence leaves`, () => {
    // Both candidates with coding evidence sit on the Builder provider and cannot review; the pool still has them.
    const reviewer = seatFor(build([claudeBuilder, claudeReviewer, codexGap]), "Reviewer");
    assert.equal(reviewer.primary.modelId, "x-gap");
    assert.equal(reviewer.evidenceGap.kind, "relative");
  });

  // Deliverer ties terminalExecution and instructionFollowing; no source measures instructionFollowing for anyone.
  const deliverer = { Deliverer: { required: ["terminalExecution", "instructionFollowing", "responseTime"] } };
  const delivererSeat = rows => seatFor(build(rows, {}, null, deliverer), "Deliverer");

  test(`${name}: a candidate with only unmeasured gaps is never excluded for them and does not count as having a gap`, () => {
    // x-a also lacks terminal evidence, which x-b has (relative gap): x-a goes, x-b stays with an unmeasured marker.
    const seat = delivererSeat([row("codex", "x-a", { endToEndSeconds: 5 }), row("codex", "x-b", { terminalBenchV2: 0.6, endToEndSeconds: 20 })]);
    assert.equal(seat.primary.modelId, "x-b");
    assert.equal(seat.evidenceGap.kind, "unmeasured");
    assert.equal(seat.evidenceGap.capability, "instructionFollowing");
    assert.equal(seat.selection.evaluated.find(candidate => candidate.modelId === "x-a").blockedBy, "evidence_gap");
    assert.notEqual(seat.selection.evaluated.find(candidate => candidate.modelId === "x-b").blockedBy, "evidence_gap");
  });

  test(`${name}: a seat with both kinds reports the relative one and its reason names every capability with its kind`, () => {
    // x-b has terminal evidence but sits below the floor, so x-a is seated with a relative and an unmeasured gap.
    const seat = delivererSeat([row("codex", "x-a", { endToEndSeconds: 5 }), row("codex", "x-b", { terminalBenchV2: 0.05, endToEndSeconds: 50 })]);
    assert.equal(seat.primary.modelId, "x-a");
    assert.equal(seat.evidenceGap.kind, "relative");
    assert.equal(seat.evidenceGap.capability, "terminalExecution");
    assert.match(seat.evidenceGap.reason, /terminalExecution \(relative\)/);
    assert.match(seat.evidenceGap.reason, /instructionFollowing \(unmeasured\)/);
  });

  test(`${name}: disabling the only provider with coding evidence keeps the gap relative and the seat unverified`, () => {
    const builderOnly = { Builder: roles.Builder };
    const claudeGapBuilder = row("claude", "c-gap-build", { agenticIndex: 92, intelligenceIndex: 54 });
    const codexFullBuilder = row("codex", "x-full-build", { codingIndex: 60, agenticIndex: 60, intelligenceIndex: 50 });
    for (const teamProviders of [["claude", "codex"], ["claude"]]) {
      const seat = seatFor(build([claudeGapBuilder, codexFullBuilder], { teamProviders }, null, builderOnly), "Builder");
      assert.equal(seat.primary.modelId, "c-gap-build");
      assert.equal(seat.evidenceGap.kind, "relative", `providers ${teamProviders.join("+")}: coding is measurable, only the evidenced model is unavailable`);
      assert.equal(isSeatCapabilityVerified(seat, claudeGapBuilder, "Builder"), false);
    }
  });

  test(`${name}: a capability no model in the whole catalog has stays unmeasured after a provider is disabled`, () => {
    const builderOnly = { Builder: roles.Builder };
    const claudeModel = row("claude", "c-agentic", { agenticIndex: 70, intelligenceIndex: 54 });
    const codexModel = row("codex", "x-agentic", { agenticIndex: 60, intelligenceIndex: 50 });
    for (const teamProviders of [["claude", "codex"], ["claude"]]) {
      const seat = seatFor(build([claudeModel, codexModel], { teamProviders }, null, builderOnly), "Builder");
      assert.equal(seat.primary.modelId, "c-agentic");
      assert.equal(seat.evidenceGap.kind, "unmeasured");
      assert.equal(isSeatCapabilityVerified(seat, claudeModel, "Builder"), true);
    }
  });

  test(`${name}: measured telemetry does not clear an evidence gap`, () => {
    const gapModel = row("claude", "c-measured", { agenticIndex: 70, intelligenceIndex: 54 });
    const records = Array.from({ length: MIN_ROLE_RUNS }, () => ({ source: "outcome", role: "Builder", adapterId: "claude", modelId: "c-measured",
      status: "completed", at: new Date().toISOString(), result: "pass" }));
    const roleTelemetry = buildRoleTelemetry(records, [gapModel]);
    const seat = seatFor(build([gapModel], { roleTelemetry }, null, { Builder: roles.Builder }), "Builder");
    assert.equal(seat.primary.modelId, "c-measured");
    assert.ok(seat.reason.includes("Measured success rate"), "the seat is scored on measured quality");
    assert.equal(seat.evidenceGap.capability, "coding");
    assert.equal(seat.evidenceGap.kind, "unmeasured");
  });

  test(`${name}: candidates removed by the guard stay in selection.evaluated with an evidence-gap exclusion reason`, () => {
    const excluded = seatFor(build([claudeBuilder, claudeReviewer, codexGap, codexFull]), "Reviewer");
    const gapRow = excluded.selection.evaluated.find(candidate => candidate.modelId === "x-gap");
    assert.ok(gapRow, "the original cohort is kept");
    assert.equal(gapRow.inBand, false);
    assert.equal(gapRow.blockedBy, "evidence_gap");
    assert.equal(gapRow.evidenceGap.capability, "coding");
    assert.match(gapRow.evidenceGap.reason, /coding/);
    assert.equal(excluded.selection.evaluated.some(candidate => candidate.modelId === "x-ok"), true);
    // Nothing excluded: no row carries an evidence-gap field.
    const kept = seatFor(build([claudeBuilder, claudeReviewer, codexGap]), "Reviewer");
    assert.equal(kept.selection.evaluated.some(candidate => Object.hasOwn(candidate, "evidenceGap") || candidate.blockedBy === "evidence_gap"), false);
  });
}

test("an explicit acknowledgement bound to the same role and model survives a reset to the same model", () => {
  const seat = gapSeat();
  const candidate = { adapterId: seat.model.adapterId, modelId: seat.model.modelId, capabilityAcknowledged: true };
  const strategy = { status: "suggested", projectTeam: [{ ...seat, recommendedAssignment: { model: seat.model, fallback: null, decisionEvidence: seat.decisionEvidence,
    reason: null, assignmentState: "ready", evidenceGap: seat.evidenceGap } }] };
  const acknowledged = applyProjectTeamOverride(strategy, "Reviewer", candidate).projectTeam[0];
  assert.equal(isCapabilityAcknowledged(acknowledged), true, "the acknowledgement is not swallowed by the same-model reset");
  assert.equal(acknowledged.evidenceGap.capability, "coding", "the seat keeps showing its gap");
  assert.equal(acknowledged.model.modelId, seat.model.modelId);
  // Without an acknowledgement the same-model choice is still a plain reset (the marker comes back).
  const reset = applyProjectTeamOverride({ status: "suggested", projectTeam: [acknowledged] }, "Reviewer", { adapterId: seat.model.adapterId, modelId: seat.model.modelId }).projectTeam[0];
  assert.equal(isCapabilityAcknowledged(reset), false);
  assert.equal(reset.assignmentSource, "recommended");
  assert.equal(reset.evidenceGap.capability, "coding");
  assert.equal(resetProjectTeamAssignment({ status: "suggested", projectTeam: [acknowledged] }, "Reviewer").projectTeam[0].evidenceGap.capability, "coding");
});

// ---- approval is seat-aware -----------------------------------------------------------------------------------

function gapSeat() {
  const reviewer = seatFor(builders.efficient([claudeBuilder, claudeReviewer, codexGap]), "Reviewer");
  return {
    role: "Reviewer", model: { adapterId: reviewer.primary.adapterId, modelId: reviewer.primary.modelId }, fallback: null,
    decisionEvidence: reviewer.decisionEvidence, evidenceGap: reviewer.evidenceGap, assignmentState: "ready",
    assignmentSource: "recommended", overrideEvidence: null
  };
}
const catalog = [claudeBuilder, claudeReviewer, codexGap];
const gate = (seat, store = null, options = {}) => {
  try { assertCompatibleProjectTeam({ projectTeam: [seat] }, catalog, null, store, "default", ["claude", "codex"], options); return null; } catch (error) { return error; }
};

test("approval is seat-aware: a seat with an evidence gap is not capability verified and needs an acknowledgement or a local proof", () => {
  const seat = gapSeat();
  const model = catalog.find(candidate => candidate.modelId === seat.model.modelId);
  assert.equal(isRoleCapabilityVerified(model, "Reviewer"), true, "the catalog model alone looks verified");
  assert.equal(isSeatCapabilityVerified(seat, model, "Reviewer"), false);
  assert.equal(isSeatCapabilityVerified({ ...seat, evidenceGap: undefined }, model, "Reviewer"), true);
  const refused = gate(seat);
  assert.equal(refused.code, "capability_unverified");
  assert.equal(refused.role, "Reviewer");
  assert.match(refused.message, /Reviewer: capability_unverified/);
  assert.match(refused.message, /coding/);
  assert.equal(gate({ ...seat, evidenceGap: undefined }), null, "a seat without the marker is accepted as before");
  assert.equal(gate(seat, null, { evidenceGapGate: false }), null, "formation may carry the marker");

  // Seat-specific acknowledgement: accepted, and never recorded as benchmark verification.
  const acknowledged = { ...seat, assignmentSource: "override",
    overrideEvidence: { capabilityAcknowledged: true, acknowledgedModel: { role: "Reviewer", adapterId: seat.model.adapterId, modelId: seat.model.modelId } } };
  assert.equal(gate(acknowledged), null);
  assert.equal(isSeatCapabilityVerified(acknowledged, model, "Reviewer"), false);
  assert.equal(acknowledged.decisionEvidence.ownedEvidence, undefined);
  assert.equal(gate({ ...acknowledged, model: { adapterId: "claude", modelId: "c-rev" } })?.code, "capability_unverified",
    "an acknowledgement never covers another model");

  // A validated local proof for this model and role also accepts the seat.
  const store = createRoleAptitudeEvidenceStore();
  const probe = currentProbeForRole("Reviewer");
  store.recordAttempt({ adapterId: seat.model.adapterId, modelId: seat.model.modelId, accountKey: "default", role: "Reviewer",
    probeId: probe.probeId, probeVersion: probe.probeVersion, verdict: "pass", origin: "operational", executionKind: "real-bridge",
    cost: null, durationMs: 1000, validatorId: probe.validatorId, validatorVersion: probe.validatorVersion,
    identity: confirmedIdentity({ adapterId: seat.model.adapterId, modelId: seat.model.modelId, probe }) });
  assert.equal(gate(seat, store), null);
  assert.equal(isSeatCapabilityVerified(seat, model, "Reviewer", { store }), true);
});

test("an unmeasured marker behaves like no marker for approval; a relative one still refuses", () => {
  const seat = gapSeat();
  const model = catalog.find(candidate => candidate.modelId === seat.model.modelId);
  const unmeasured = { ...seat, evidenceGap: { ...seat.evidenceGap, kind: "unmeasured" } };
  assert.equal(isSeatCapabilityVerified(unmeasured, model, "Reviewer"), true);
  assert.equal(gate(unmeasured), null);
  assert.equal(gate({ ...seat, evidenceGap: { ...seat.evidenceGap, kind: "relative" } })?.code, "capability_unverified");
});

test("an already approved team document is unchanged by a read that does not rebuild it", async t => {
  const h = await harness({ git: true, diskStrategy: true, serviceDeps: { recoverRuns: async () => {} } });
  t.after(async () => { await rm(h.root, { recursive: true, force: true }); await rm(h.home, { recursive: true, force: true }); });
  const outputs = [];
  const run = async (teamAction, extra = {}) => {
    const before = process.exitCode;
    try {
      process.exitCode = 0;
      await runTeamCli({ teamAction, cwd: h.root, ...extra }, { homeDir: h.home, getService: () => h.service, log: x => outputs.push(x) });
      return process.exitCode;
    } finally { process.exitCode = before; }
  };
  const analyst = (await h.ops.setup()).analyzers.find(a => a.recommended && a.available);
  await run("analyze", { yes: true, analyst: analyst.modelId });
  assert.equal(await run("approve", { yes: true, json: true }), 0);
  const approved = await readProjectStrategy(h.home, h.root);
  assert.equal(approved.status, "active");
  const before = JSON.stringify(approved);
  await run("show", { json: true });
  await run("show");
  const after = await readProjectStrategy(h.home, h.root);
  assert.equal(JSON.stringify(after), before);
  assert.equal(after.projectTeam.some(seat => Object.hasOwn(seat, "evidenceGap")), false);
});
