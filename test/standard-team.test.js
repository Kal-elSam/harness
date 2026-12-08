import test from "node:test";
import assert from "node:assert/strict";
import { rm, readFile } from "node:fs/promises";
import { join } from "node:path";
import { buildAiTeam, buildEfficientTeam } from "../src/global/intelligence/model-intelligence.js";
import { loadStandardTeam, normalizeStandardTeam, validateStandardTeam, shippedStandardTeam } from "../src/global/intelligence/standard-team.js";
import { isSeatCapabilityVerified } from "../src/global/intelligence/role-aptitude-selection.js";
import { assertCompatibleProjectTeam, buildProjectStrategy } from "../src/global/team/project-strategy.js";
import { readProjectStrategy, writeProjectStrategy } from "../src/global/team/project-strategy-store.js";
import { runStructuralReform, structuralSnapshot } from "../src/global/team/team-recovery.js";
import { runTeamCli } from "../src/global/team/team-cli.js";
import { createCapabilityRegistry } from "../src/global/intelligence/model-capability-registry.js";
import { harness } from "./helpers/setup-harness.js";
import { ROLE_REGISTRY } from "../src/global/intelligence/role-registry.js";

// S6 standard team. Offline: injected lists and synthetic rows only; no network, no real home directory, no git history.
const eligibility = { claude: { ok: true }, codex: { ok: true } };
const unscored = (adapterId, modelId) => ({ adapterId, modelId, displayName: modelId, evidenceStatus: "unscored", accessMode: "automatic" });
const scored = (adapterId, modelId, extra = {}) => ({ adapterId, modelId, intelligenceIndex: 50, priceInputPerMTok: 1, priceOutputPerMTok: 1, accessMode: "automatic", ...extra });
const ref = (adapterId, modelId) => ({ adapterId, modelId });
const list = (roles, version = "2026.11.14") => ({ schemaVersion: 1, version, generatedAt: "2026-11-14T00:00:00.000Z", source: "Kairo maintainers", roles });
// Instruction following is measured by no source, so a role that requires only it has no evidence for any model.
const noEvidence = (...roles) => Object.fromEntries(roles.map(role => [role, { required: ["instructionFollowing"] }]));
// No team any test forms may hold an independent-review seat on a Builder's own model. Owner decision 2026-12-07 (independence ladder):
// another provider is preferred, but with none qualifying a different model of the Builder's provider may review.
function assertIndependent(team) {
  const builders = team.filter(seat => seat.primary && ROLE_REGISTRY[seat.role]?.builder).map(seat => `${seat.primary.adapterId}/${seat.primary.modelId}`);
  for (const seat of team.filter(entry => entry.primary && ROLE_REGISTRY[entry.role]?.independentReview)) {
    assert.equal(builders.includes(`${seat.primary.adapterId}/${seat.primary.modelId}`), false, `${seat.role} is the Builder's own model ${seat.primary.modelId}`);
  }
  return team;
}
const builders = {
  quality: (rows, standardTeam, roleCapabilities, options = {}) => assertIndependent(buildAiTeam(rows, eligibility, null, roleCapabilities, { standardTeam, ...options })),
  efficient: (rows, standardTeam, roleCapabilities, options = {}) => assertIndependent(buildEfficientTeam(rows, eligibility, null, { roleCapabilities, standardTeam, ...options }))
};
const seatFor = (team, role) => team.find(entry => entry.role === role);
const pool = [unscored("claude", "claude-sonnet-2-6"), unscored("claude", "claude-sonnet-2-7"), unscored("codex", "x1"), unscored("codex", "x2")];

test("the loader rejects a malformed file and the shipped list is valid", () => {
  const good = list({ Builder: [ref("claude", "claude-sonnet-2-6")] });
  assert.equal(normalizeStandardTeam(good), good);
  for (const [bad, pattern] of [
    [{ ...good, schemaVersion: 2 }, /unsupported schemaVersion/],
    [{ ...good, roles: { "Not A Role": [ref("claude", "claude-sonnet-2-6")] } }, /unknown role id/],
    [{ ...good, roles: { Builder: [{ adapterId: "claude" }] } }, /needs a non-empty adapterId and modelId/],
    [{ ...good, roles: { Builder: [ref("claude", "claude-sonnet-2-6"), ref("claude", "claude-sonnet-2-6")] } }, /duplicate candidate/],
    [{ ...good, version: "" }, /version must be a non-empty string/],
    [{ ...good, roles: [] }, /roles must be an object/]
  ]) {
    assert.equal(validateStandardTeam(bad).valid, false);
    assert.throws(() => normalizeStandardTeam(bad), error => error.code === "standard_team_invalid" && pattern.test(error.message));
  }
  assert.throws(() => loadStandardTeam({ read: () => "{ not json" }), /Invalid standard team/);
  assert.equal(loadStandardTeam({ read: () => JSON.stringify(good) }).version, "2026.11.14");
  const shipped = shippedStandardTeam();
  assert.equal(shipped.schemaVersion, 1);
  assert.ok(Object.keys(shipped.roles).length > 0);
});

for (const [name, build] of Object.entries(builders)) {
  const caps = noEvidence("Builder", "Reviewer");
  const standard = list({ Builder: [ref("claude", "claude-sonnet-2-6"), ref("codex", "x1")], Reviewer: [ref("claude", "claude-sonnet-2-7"), ref("codex", "x2")] });

  test(`${name}: a project with no evidence forms a complete cross-provider team from the standard lists`, () => {
    const team = build(pool, standard, caps);
    const builder = seatFor(team, "Builder");
    const reviewer = seatFor(team, "Reviewer");
    assert.equal(builder.primary.modelId, "claude-sonnet-2-6");
    assert.equal(reviewer.primary.modelId, "x2", "the first Reviewer candidate shares the Builder provider and is skipped");
    assert.notEqual(reviewer.primary.adapterId, builder.primary.adapterId);
    assert.equal(builder.primary.available, true);
    assert.equal(reviewer.primary.available, true);
  });

  test(`${name}: a role that evidence seats keeps its evidence seat`, () => {
    const evidence = [scored("claude", "claude-haiku-2-1", { codingIndex: 70, agenticIndex: 70, intelligenceIndex: 54 }),
      scored("claude", "claude-opus-2-4", { codingIndex: 70, agenticIndex: 70, intelligenceIndex: 70 }),
      scored("codex", "x-ok", { codingIndex: 66, agenticIndex: 70, intelligenceIndex: 66 }), unscored("codex", "x-std")];
    const roles = { Builder: { required: ["coding", "agenticExecution"] }, Reviewer: { required: ["reasoning", "coding"] }, ...noEvidence("Explorer") };
    const withList = list({ Builder: [ref("codex", "x-std")], Reviewer: [ref("codex", "x-std")], Explorer: [ref("codex", "x-std")] });
    const team = build(evidence, withList, roles);
    const without = build(evidence, null, roles);
    for (const role of ["Builder", "Reviewer"]) {
      // The standard Explorer takes part in the same assignment, so the evidence seat's usage snapshot and reason text may differ; the seat itself does not.
      for (const field of ["primary", "fallback", "coverage", "confidence"]) {
        assert.deepEqual(seatFor(team, role)[field], seatFor(without, role)[field], `${role} keeps its evidence ${field}`);
      }
      assert.equal(Object.hasOwn(seatFor(team, role), "standard"), false);
    }
    assert.equal(seatFor(team, "Explorer").primary.modelId, "x-std");
    assert.equal(Object.hasOwn(seatFor(without, "Explorer") ?? {}, "standard"), false);
  });

  test(`${name}: a standard model the user cannot access is skipped for the next one in the list`, () => {
    const withMissing = list({ Builder: [ref("claude", "claude-sonnet-2-8"), ref("codex", "x1"), ref("claude", "claude-sonnet-2-6")] });
    const team = build(pool, withMissing, noEvidence("Builder"));
    assert.equal(seatFor(team, "Builder").primary.modelId, "x1");
    const codexDown = buildAiTeamOrEfficient(name, pool, withMissing, noEvidence("Builder"), { claude: { ok: true }, codex: { ok: false } });
    assert.equal(seatFor(codexDown, "Builder").primary.modelId, "claude-sonnet-2-6", "a provider the user cannot use is skipped too");
  });

  test(`${name}: the cross-provider rule, the frontier restriction and the model cap hold for standard seats`, () => {
    const frontier = scored("claude", "claude-haiku-2-3", { intelligenceIndex: 100, priceInputPerMTok: 100, priceOutputPerMTok: 100 });
    const listWithFrontier = list({ Builder: [ref("claude", "claude-haiku-2-3"), ref("claude", "claude-sonnet-2-6")], Reviewer: [ref("claude", "claude-sonnet-2-7"), ref("codex", "x2")] });
    const team = build([frontier, ...pool], listWithFrontier, caps);
    assert.equal(seatFor(team, "Builder").primary.modelId, "claude-sonnet-2-6", "a frontier model never takes a labor seat");
    assert.equal(seatFor(team, "Reviewer").primary.adapterId, "codex", "review stays off the Builder provider");
    // Four roles, four models, strict cap of one role per model: every seat gets its own model.
    const roles = noEvidence("Builder", "Reviewer", "Explorer", "Test Runner");
    const everyRole = ["Builder", "Reviewer", "Explorer", "Test Runner"].map(role => [role, [ref("claude", "claude-sonnet-2-6"), ref("claude", "claude-sonnet-2-7"), ref("codex", "x1"), ref("codex", "x2")]]);
    const capped = build(pool, list(Object.fromEntries(everyRole)), roles, { strictModelCap: true });
    const models = ["Builder", "Reviewer", "Explorer", "Test Runner"].map(role => seatFor(capped, role).primary.modelId);
    assert.equal(new Set(models).size, 4, `the cap spreads the roles: ${models.join(", ")}`);
    assert.notEqual(seatFor(capped, "Reviewer").primary.adapterId, seatFor(capped, "Builder").primary.adapterId);
  });

  test(`${name}: a standard seat carries the marker with the list version and date, no evidence gap, and is not capability verified`, () => {
    const seat = seatFor(build(pool, standard, caps), "Builder");
    assert.deepEqual(seat.standard, { version: "2026.11.14", generatedAt: "2026-11-14T00:00:00.000Z" });
    assert.equal(Object.hasOwn(seat, "evidenceGap"), false);
    assert.match(seat.reason, /Standard team list 2026\.11\.14/);
    const model = pool.find(candidate => candidate.modelId === seat.primary.modelId);
    assert.equal(isSeatCapabilityVerified(seat, model, "Builder"), false);
  });

  test(`${name}: the lookahead keeps working when the Builder is a standard candidate`, () => {
    // Reviewer is seated by evidence on claude; a standard Builder on claude would leave review without another provider.
    const rows = [scored("claude", "claude-opus-2-4", { codingIndex: 70, agenticIndex: 70, intelligenceIndex: 70 }), unscored("claude", "claude-sonnet-2-6"), unscored("codex", "x1")];
    const roles = { Builder: { required: ["instructionFollowing"] }, Reviewer: { required: ["reasoning", "coding"] } };
    const team = build(rows, list({ Builder: [ref("claude", "claude-sonnet-2-6"), ref("codex", "x1")] }), roles);
    assert.equal(seatFor(team, "Reviewer").primary.modelId, "claude-opus-2-4");
    assert.equal(Object.hasOwn(seatFor(team, "Reviewer"), "standard"), false);
    assert.equal(seatFor(team, "Builder").primary.modelId, "x1", "the Builder moves to the other provider");
  });

  test(`${name}: B1 a reviewer that evidence cannot seat independently becomes a standard seat on the other provider`, () => {
    // The Builder is on claude and the only floor-qualified reviewer is on claude too: evidence cannot seat an independent one.
    const rows = [scored("claude", "claude-haiku-2-1", { codingIndex: 70, agenticIndex: 70, intelligenceIndex: 54 }),
      scored("claude", "claude-opus-2-4", { codingIndex: 70, agenticIndex: 70, intelligenceIndex: 70 }), unscored("codex", "x-std")];
    const roles = { Builder: { required: ["coding", "agenticExecution"] }, Reviewer: { required: ["reasoning", "coding"] } };
    const team = build(rows, list({ Reviewer: [ref("codex", "x-std")] }), roles);
    assert.equal(seatFor(team, "Builder").primary.adapterId, "claude");
    const reviewer = seatFor(team, "Reviewer");
    assert.equal(reviewer.primary.modelId, "x-std");
    assert.equal(reviewer.primary.adapterId, "codex");
    assert.equal(reviewer.standard.version, "2026.11.14");
  });

  test(`${name}: B1 a Builder whose evidence primary is unavailable becomes a standard seat on an accessible model`, () => {
    const rows = [scored("claude", "claude-haiku-2-2", { codingIndex: 70, agenticIndex: 70, intelligenceIndex: 54 }), unscored("codex", "x-b")];
    const team = buildAiTeamOrEfficient(name, rows, list({ Builder: [ref("codex", "x-b")] }), { Builder: { required: ["coding", "agenticExecution"] } },
      { claude: { ok: false }, codex: { ok: true } });
    const builder = seatFor(team, "Builder");
    assert.equal(builder.primary.modelId, "x-b");
    assert.equal(builder.primary.available, true);
    assert.ok(builder.standard);
  });

  test(`${name}: B2 standard roles are part of the model cap reservation`, () => {
    const rows = [scored("claude", "claude-sonnet-2-6", { intelligenceIndex: 50 }), unscored("claude", "claude-sonnet-2-7"), unscored("codex", "x1"), unscored("codex", "x2")];
    const roles = { Explorer: { required: ["reasoning"] }, ...noEvidence("Documenter", "Test Runner") };
    const team = build(rows, list({ Documenter: [ref("claude", "claude-sonnet-2-7"), ref("codex", "x2")], "Test Runner": [ref("claude", "claude-sonnet-2-6"), ref("claude", "claude-sonnet-2-7")] }), roles, { strictModelCap: true });
    assert.deepEqual(["Explorer", "Documenter", "Test Runner"].map(role => seatFor(team, role).primary.modelId), ["claude-sonnet-2-6", "x2", "claude-sonnet-2-7"]);
    assert.equal(Object.hasOwn(seatFor(team, "Explorer"), "standard"), false, "the Explorer keeps its evidence seat");
  });

  test(`${name}: B3 the formation coordinates a standard Builder with an evidence Reviewer instead of emitting two claude seats`, () => {
    const rows = [scored("claude", "claude-opus-2-4", { codingIndex: 72, agenticIndex: 70, intelligenceIndex: 72 }),
      scored("codex", "x-rev", { codingIndex: 68, agenticIndex: 70, intelligenceIndex: 68 }), unscored("claude", "claude-opus-2-5")];
    const roles = { Builder: { required: ["instructionFollowing"] }, Reviewer: { required: ["reasoning", "coding"] } };
    const team = build(rows, list({ Builder: [ref("claude", "claude-opus-2-5")] }), roles);
    assert.equal(seatFor(team, "Builder").primary.modelId, "claude-opus-2-5");
    assert.ok(seatFor(team, "Builder").standard);
    const reviewer = seatFor(team, "Reviewer");
    assert.equal(reviewer.primary.modelId, "x-rev", "the codex reviewer that also qualifies takes the seat");
    assert.equal(Object.hasOwn(reviewer, "standard"), false);
  });

  test(`${name}: a candidate measured below the role floor is never a standard candidate; one with a primary evidence gap still is`, () => {
    const roles = { Builder: { required: ["coding", "agenticExecution"] }, Reviewer: { required: ["reasoning", "coding"] } };
    const claude = [scored("claude", "claude-haiku-2-1", { codingIndex: 70, agenticIndex: 70, intelligenceIndex: 54 }), scored("claude", "claude-opus-2-4", { codingIndex: 70, agenticIndex: 70, intelligenceIndex: 70 })];
    const standardReviewer = list({ Reviewer: [ref("codex", "x-low")] });
    // Evidence in both primary capabilities (reasoning and coding) and a fit far below the floor: measured insufficient.
    const measured = build([...claude, scored("codex", "x-low", { codingIndex: 25, agenticIndex: 25, intelligenceIndex: 25 })], standardReviewer, roles);
    // Owner decision 2026-12-07 (independence ladder): the below-floor standard candidate is still never seated; a different model of the
    // Builder's provider that clears the floor takes the Reviewer seat (alternative independence), from the evidence and not the standard list.
    const seated = seatFor(measured, "Reviewer");
    assert.equal(seated.primary.modelId, "claude-opus-2-4", "a different model of the Builder's provider takes the seat, never x-low");
    assert.notEqual(seated.primary.modelId, seatFor(measured, "Builder").primary.modelId);
    assert.match(seated.reason, /Independence level: alternative/);
    assert.equal(Object.hasOwn(seated, "standard"), false);
    assert.match(measured.standardDiagnosis.Reviewer, /No accessible standard candidate exists for Reviewer\./);
    assert.match(measured.standardDiagnosis.Reviewer, /x-low breaks .*measured below the role floor/);
    // The same candidate without coding evidence has a gap in a primary capability: the standard team may seat it.
    const gap = build([...claude, scored("codex", "x-low", { agenticIndex: 25, intelligenceIndex: 25 })], standardReviewer, roles);
    const filled = seatFor(gap, "Reviewer");
    assert.equal(filled.primary.modelId, "x-low");
    assert.ok(filled.standard, "seated from the standard list");
  });
}

function buildAiTeamOrEfficient(name, rows, standardTeam, roleCapabilities, eligible) {
  return assertIndependent(name === "quality"
    ? buildAiTeam(rows, eligible, null, roleCapabilities, { standardTeam })
    : buildEfficientTeam(rows, eligible, null, { roleCapabilities, standardTeam }));
}

// ---- project strategy, gates, service ------------------------------------------------------------------------

const profile = () => ({ fingerprint: "fp-1", roleRequirements: [
  { role: "Builder", capabilities: ["instructionFollowing"], reason: "" }, { role: "Reviewer", capabilities: ["instructionFollowing"], reason: "" }] });
const strategyFor = (standardTeam, scoredAll = pool, extra = {}) => buildProjectStrategy(profile(),
  { scoredAll, eligibility, registry: createCapabilityRegistry(), providerCapacity: null, standardTeam, ...extra }, { choice: "quality", model: { adapterId: "claude", modelId: "claude-sonnet-2-6" } });

test("a newer list version changes the next rebuild and never an already approved team", async t => {
  const first = strategyFor(list({ Builder: [ref("claude", "claude-sonnet-2-6")], Reviewer: [ref("codex", "x1")] }, "2026.11.14"));
  const second = strategyFor(list({ Builder: [ref("codex", "x2")], Reviewer: [ref("claude", "claude-sonnet-2-7")] }, "2026.12.01"));
  assert.equal(first.projectTeam.find(seat => seat.role === "Builder").standard.version, "2026.11.14");
  assert.equal(second.projectTeam.find(seat => seat.role === "Builder").standard.version, "2026.12.01");
  assert.equal(second.projectTeam.find(seat => seat.role === "Builder").model.modelId, "x2");
  // The seat stores the list it came from, and an approved document is only read, never rebuilt by a show.
  const h = await harness({ git: true, diskStrategy: true, serviceDeps: { recoverRuns: async () => {} } });
  t.after(async () => { await rm(h.root, { recursive: true, force: true }); await rm(h.home, { recursive: true, force: true }); });
  await writeProjectStrategy(h.home, h.root, { ...first, status: "active", approvedAt: "2026-11-14T00:00:00.000Z" });
  const before = JSON.stringify(await readProjectStrategy(h.home, h.root));
  const lines = [];
  for (const json of [true, false]) await runTeamCli({ teamAction: "show", cwd: h.root, json }, { homeDir: h.home, getService: () => h.service, env: {}, log: text => lines.push(text) });
  assert.equal(JSON.stringify(await readProjectStrategy(h.home, h.root)), before);
  const stored = await readProjectStrategy(h.home, h.root);
  assert.equal(stored.projectTeam.find(seat => seat.role === "Builder").standard.version, "2026.11.14");
});

test("no accessible standard combination produces the named failure", () => {
  // Only claude models are accessible; the Reviewer list names codex models only, so no cross-provider review exists.
  const claudeOnly = [unscored("claude", "claude-sonnet-2-6"), unscored("claude", "claude-sonnet-2-7")];
  const standard = list({ Builder: [ref("claude", "claude-sonnet-2-6")], Reviewer: [ref("codex", "x1"), ref("claude", "claude-sonnet-2-7")] });
  assert.throws(() => strategyFor(standard, claudeOnly), error => error.code === "reviewer_independence" && error.role === "Reviewer"
    && /No accessible standard candidate exists for Reviewer\./.test(error.message));
});

test("approval accepts a standard seat on an unscored model without acknowledgement; any other unscored seat is refused as before", () => {
  const model = unscored("claude", "claude-sonnet-2-6");
  const seat = { role: "Builder", model: ref("claude", "claude-sonnet-2-6"), fallback: null, decisionEvidence: null, assignmentState: "ready", assignmentSource: "recommended", overrideEvidence: null };
  const gate = (entry, options) => { try { assertCompatibleProjectTeam({ projectTeam: [entry] }, [model], null, null, "default", ["claude", "codex"], options); return null; } catch (error) { return error; } };
  assert.equal(gate(seat)?.code, "capability_unverified", "a non-standard unscored seat behaves as today");
  const standard = { ...seat, standard: { version: "2026.11.14", generatedAt: "2026-11-14T00:00:00.000Z" } };
  assert.equal(gate(standard), null);
  assert.equal(gate(standard, { evidenceGapGate: false }), null, "formation accepts it too");
  assert.equal(isSeatCapabilityVerified(standard, model, "Builder"), false, "the displayed verified flag stays false");
});

test("approval through the service accepts a team with a standard seat, shows it as standard and provisional, and records no acknowledgement", async t => {
  const h = await harness({ git: true, diskStrategy: true, serviceDeps: { recoverRuns: async () => {} } });
  t.after(async () => { await rm(h.root, { recursive: true, force: true }); await rm(h.home, { recursive: true, force: true }); });
  const lines = [];
  const run = async (teamAction, extra = {}) => {
    const before = process.exitCode;
    try {
      process.exitCode = 0;
      const result = await runTeamCli({ teamAction, cwd: h.root, ...extra }, { homeDir: h.home, getService: () => h.service, env: {}, log: text => lines.push(text) });
      return { result, output: lines.at(-1), exitCode: process.exitCode };
    } finally { process.exitCode = before; }
  };
  const analyst = (await h.ops.setup()).analyzers.find(entry => entry.recommended && entry.available);
  await run("analyze", { yes: true, analyst: analyst.modelId });
  const stored = await readProjectStrategy(h.home, h.root);
  const marker = { version: "2026.11.14", generatedAt: "2026-11-14T00:00:00.000Z" };
  await writeProjectStrategy(h.home, h.root, { ...stored, projectTeam: stored.projectTeam.map((entry, index) => index === 0 ? { ...entry, standard: marker } : entry) });
  const standardRole = stored.projectTeam[0].role;
  const shown = await run("show", { json: true });
  assert.ok(shown.result.team, JSON.stringify(shown.result));
  const row = shown.result.team.find(entry => entry.role === standardRole);
  assert.match(row.status, /\(standard, provisional\)/);
  assert.deepEqual(row.standard, marker);
  assert.equal(shown.result.team.filter(entry => entry.role !== standardRole).some(entry => /standard/.test(entry.status) || Object.hasOwn(entry, "standard")), false);
  assert.match((await run("show")).output, new RegExp(`${standardRole}: standard team list 2026\\.11\\.14 \\(2026-11-14T00:00:00\\.000Z\\); seat not backed by evidence`));
  const approved = await run("approve", { yes: true, json: true });
  assert.equal(approved.exitCode, 0);
  const active = await readProjectStrategy(h.home, h.root);
  assert.equal(active.status, "active");
  assert.equal(active.projectTeam.some(entry => entry.overrideEvidence?.capabilityAcknowledged === true), false);
  assert.deepEqual(active.projectTeam[0].standard, marker);
});

test("an automatic re-form keeps working with standard seats", async () => {
  const models = [unscored("claude", "claude-sonnet-2-6"), unscored("codex", "x1")];
  const formed = strategyFor(list({ Builder: [ref("claude", "claude-sonnet-2-6")], Reviewer: [ref("codex", "x1")] }), models, { teamShape: true });
  assert.ok(formed.projectTeam.every(seat => seat.standard));
  const ok = { claude: { ok: true, reason: null } };
  const before = structuralSnapshot({ roles: ["Builder"], teamProviders: ["claude", "codex"], eligibility: ok, models: [{ adapterId: "claude" }] });
  const after = structuralSnapshot({ roles: ["Builder", "Reviewer"], teamProviders: ["claude", "codex"], eligibility: ok, models: [{ adapterId: "claude" }] });
  const state = { strategy: { status: "active", approvedAt: "2026-10-26T10:00:00.000Z", structure: before, projectTeam: [formed.projectTeam[0]] } };
  const result = await runStructuralReform({
    readStrategy: async () => state.strategy, writeStrategy: async value => { state.strategy = value; }, readLog: async () => ({ entries: [] }), writeLog: async () => {},
    acquireLock: async () => ({ acquired: true }), currentStructure: async () => after, form: async () => ({ structure: after, projectTeam: formed.projectTeam }),
    carryOver: async ({ rebuilt }) => ({ strategy: rebuilt, dropped: [] }),
    validate: async strategy => assertCompatibleProjectTeam(strategy, models, null, null, "default", ["claude", "codex"])
  });
  assert.equal(result.outcome, "reformed");
  assert.ok(state.strategy.projectTeam.every(seat => seat.standard));
});

test("B5 a Builder that neither evidence nor the standard list can fill is reported with its role and the actual reason", () => {
  const models = [unscored("claude", "claude-sonnet-2-6"), unscored("claude", "claude-sonnet-2-7")];
  const standard = list({ Builder: [ref("codex", "x-not-accessible")], Reviewer: [ref("claude", "claude-sonnet-2-7")] });
  const strategy = strategyFor(standard, models);
  assert.deepEqual(strategy.projectTeam.map(seat => seat.role), ["Reviewer"]);
  const missing = strategy.unseatedRoles.find(entry => entry.role === "Builder");
  assert.match(missing.reason, /No accessible standard candidate exists for Builder\./);
  assert.match(missing.reason, /None of the 1 models the standard team list 2026\.11\.14 names for it is accessible to you/);
});

test("B5 a reviewer that every accessible standard candidate cannot take names the rule they break", () => {
  const models = [unscored("claude", "claude-sonnet-2-6"), unscored("claude", "claude-sonnet-2-7")];
  const standard = list({ Builder: [ref("claude", "claude-sonnet-2-6")], Reviewer: [ref("claude", "claude-sonnet-2-7")] });
  assert.throws(() => strategyFor(standard, models), error => error.code === "reviewer_independence" && error.role === "Reviewer"
    && /No accessible standard candidate exists for Reviewer\./.test(error.message)
    && /claude-sonnet-2-7 breaks provider independence/.test(error.message));
});

// ---- S6 diagnosis for an absent or empty list, and the actual cause on a standard seat ------------------------------

const builderOnlyProfile = () => ({ fingerprint: "fp-2", roleRequirements: [{ role: "Builder", capabilities: ["instructionFollowing"], reason: "" }] });
const builderOnlyStrategy = standardTeam => buildProjectStrategy(builderOnlyProfile(),
  { scoredAll: pool, eligibility, registry: createCapabilityRegistry(), providerCapacity: null, standardTeam }, { choice: "quality", model: { adapterId: "claude", modelId: "claude-sonnet-2-6" } });
const UNSEATED = "No model with a capability evaluation for this role is available.";

for (const [name, build] of Object.entries(builders)) {
  test(`${name}: a role the standard team has no list for reports that, and an empty list reports that it is empty`, () => {
    const caps = noEvidence("Builder");
    const absent = build(pool, list({ Reviewer: [ref("codex", "x1")] }), caps);
    assert.equal(seatFor(absent, "Builder"), undefined);
    assert.equal(absent.standardDiagnosis.Builder, "The standard team list 2026.11.14 has no list for Builder.");
    const empty = build(pool, list({ Builder: [] }), caps);
    assert.equal(empty.standardDiagnosis.Builder, "The standard team list 2026.11.14 has an empty list for Builder.");
  });

  test(`${name}: with the standard team switched off no standard diagnosis exists`, () => {
    const team = build(pool, null, noEvidence("Builder"));
    assert.equal(team.standardDiagnosis, undefined);
  });
}

test("the project strategy names the role and the reason for an absent list, an empty list, and nothing standard when switched off", () => {
  const absent = builderOnlyStrategy(list({ Reviewer: [ref("codex", "x1")] })).unseatedRoles.find(entry => entry.role === "Builder");
  assert.equal(absent.reason, `${UNSEATED} The standard team list 2026.11.14 has no list for Builder.`);
  const empty = builderOnlyStrategy(list({ Builder: [] })).unseatedRoles.find(entry => entry.role === "Builder");
  assert.equal(empty.reason, `${UNSEATED} The standard team list 2026.11.14 has an empty list for Builder.`);
  const off = builderOnlyStrategy(null).unseatedRoles.find(entry => entry.role === "Builder");
  assert.equal(off.reason, UNSEATED);
});

for (const [name, build] of Object.entries(builders)) {
  test(`${name}: a standard seat states the actual cause of the fallback`, () => {
    // Evidence cannot seat an independent Reviewer: the only floor-qualified reviewer shares the Builder's provider.
    const rows = [scored("claude", "claude-haiku-2-1", { codingIndex: 70, agenticIndex: 70, intelligenceIndex: 54 }),
      scored("claude", "claude-opus-2-4", { codingIndex: 70, agenticIndex: 70, intelligenceIndex: 70 }), unscored("codex", "x-std")];
    const roles = { Builder: { required: ["coding", "agenticExecution"] }, Reviewer: { required: ["reasoning", "coding"] } };
    const reviewer = seatFor(build(rows, list({ Reviewer: [ref("codex", "x-std")] }), roles), "Reviewer");
    assert.equal(reviewer.reason.startsWith("Standard team list 2026.11.14 (2026-11-14T00:00:00.000Z) seats x-std for Reviewer: no evidence model on a provider other than the Builder's clears this role's floor. Provisional"), true, reviewer.reason);

    // The evidence Builder's provider is not available.
    const down = [scored("claude", "claude-haiku-2-2", { codingIndex: 70, agenticIndex: 70, intelligenceIndex: 54 }), unscored("codex", "x-b")];
    const builder = seatFor(buildAiTeamOrEfficient(name, down, list({ Builder: [ref("codex", "x-b")] }), { Builder: { required: ["coding", "agenticExecution"] } },
      { claude: { ok: false }, codex: { ok: true } }), "Builder");
    assert.equal(builder.reason.startsWith("Standard team list 2026.11.14 (2026-11-14T00:00:00.000Z) seats x-b for Builder: the evidence model for this role is on a provider that is not available or accessible. Provisional"), true, builder.reason);
  });
}
