// Generation-competitiveness policy (approved: soft partition, no automatic exclusion).
// Frontier labor policy (2026-12-07): these fixtures seat the successor and predecessor in routine labor roles (Builder, Explorer, ...), where the
// frontier cohort models (claude-opus-5-5, gpt-6.1-sol) are no longer eligible. The fixtures use the non-cohort stand-ins claude-opus-5-6 (successor) and
// gpt-6.0-sol (predecessor); lineage, dominance and cap behavior are unchanged.
//
// An older generation of a model lineage is never excluded and a newer one is never promoted. For every (role, model) the team result
// carries an additive `generation` object, on each `selection.evaluated` row and on the `selection.generationDiagnostics` rows of the
// models the candidate list does not hold (those rows are `diagnostic: true, candidate: false` and can never be seated):
//   status: dominated_by_verified_successor | upgrade_pending_qualification | justified_legacy | no_successor
//   pendingReasons[]: { code, successor: {adapterId, modelId}, evidence } (one structured format)
//   code: access_unverified | aptitude_unqualified | evidence_incomplete | variant_unmatched | quota_restricted | owner_consent
// The same policy holds for every adapter. Capability, access, aptitude and operational eligibility stay separate: a role floor is
// never an aptitude, only a QUALIFIED aptitude lets a successor dominate, and a role without a probe can never be QUALIFIED.
//
// Seams the tests rely on (named once here):
//   - src/global/intelligence/generation-competitiveness.js: classifyGenerations (pure), partitionSorter, accessUpgradeRows.
//   - options.generationInventory: every non-denied catalog row, a view separate from the executable `models` argument.
//   - an AA effort variant is read from the row's `slug`; QUALIFIED comes from the owned evidence store of the role probe.
import test from "node:test";
import assert from "node:assert/strict";
import { buildAiTeam, buildEfficientTeam } from "../src/global/intelligence/model-intelligence.js";
import { resolveLineage } from "../src/global/intelligence/model-candidate-catalog.js";
import { capIdentity } from "../src/global/intelligence/model-identity-equivalence.js";
import { confirmedIdentity } from "./helpers/confirmed-identity.js";
import { createRoleAptitudeEvidenceStore } from "../src/global/intelligence/role-aptitude-evidence.js";
import { currentProbeForRole } from "../src/global/intelligence/role-aptitude-selection.js";
import { buildAptitudePlan } from "../src/global/intelligence/role-aptitude-plan.js";
import { evidenceReaderFromAttempts } from "../src/global/intelligence/role-aptitude-state.js";
import { buildAccessVerificationPlan } from "../src/global/team/service.js";

const INVENTORY_OPTION = "generationInventory";
const NOT_IMPLEMENTED = "generation-competitiveness policy not implemented";
const PROVIDERS = ["claude", "codex", "acme"];
const eligibility = { claude: { ok: true }, codex: { ok: true }, acme: { ok: true } };
const healthy = { claude: { quotaRemainingPercent: 90, quotaPaceFactor: 1 }, codex: { quotaRemainingPercent: 90, quotaPaceFactor: 1 },
  acme: { quotaRemainingPercent: 90, quotaPaceFactor: 1 } };
const CODING = ["coding", "agenticExecution"];
const rolesOf = (names, required = CODING) => Object.fromEntries(names.map(name => [name, { required }]));
const SELECTABLE = new Set(["allowed", "not_applicable"]);

/** A pool row. `price` is [input, output] per MTok. `lineage` undefined resolves from the id, null means no lineage. */
const row = (adapterId, modelId, index, price, extra = {}) => {
  const { lineage, ...rest } = extra;
  const resolved = lineage === undefined ? resolveLineage(modelId) : lineage;
  return { adapterId, modelId, intelligenceIndex: index, codingIndex: index, agenticIndex: index,
    priceInputPerMTok: price[0], priceOutputPerMTok: price[1], accessMode: "automatic", entitlement: "allowed",
    lineageKey: resolved?.lineageKey ?? null, generation: resolved?.generation ?? null, ...rest };
};

const MODES = ["quality", "efficient"];
/** The executable pool is the selectable subset of the inventory; the inventory itself goes in through the explicit option. */
function build(mode, inventory, names, options = {}) {
  const { capacity = healthy, required = CODING, roleCapabilities = rolesOf(names, required), ...rest } = options;
  const models = inventory.filter(model => SELECTABLE.has(model.entitlement));
  const shared = { providerCapacity: capacity, teamProviders: PROVIDERS, [INVENTORY_OPTION]: inventory, ...rest };
  return mode === "quality"
    ? buildAiTeam(models, eligibility, null, roleCapabilities, shared)
    : buildEfficientTeam(models, eligibility, null, { ...shared, roleCapabilities });
}
const seatOf = entry => entry.primary ?? entry.model ?? null;
const seats = team => team.map(entry => [entry.role, seatOf(entry)?.modelId ?? null]);
const holders = (team, modelId) => team.filter(entry => seatOf(entry)?.modelId === modelId);
const evaluatedRows = (team, modelId, role = null) => team.filter(entry => role == null || entry.role === role)
  .flatMap(entry => entry.selection?.evaluated ?? []).filter(item => item.modelId === modelId);
const diagnosticRows = (team, modelId, role = null) => team.filter(entry => role == null || entry.role === role)
  .flatMap(entry => entry.selection?.generationDiagnostics ?? []).filter(item => item.modelId === modelId);
/** The generation object of one model for one role: its evaluated row when it is a candidate, else its diagnostic row. */
const generationOf = (team, modelId, role) => {
  const found = [...evaluatedRows(team, modelId, role), ...diagnosticRows(team, modelId, role)].find(item => item.generation);
  assert.ok(found, `${NOT_IMPLEMENTED}: no evaluated or diagnostic row with a generation for ${modelId} in ${role}`);
  return found.generation;
};
const codesOf = generation => (generation.pendingReasons ?? []).map(reason => reason.code);
const reasonOf = (generation, code, modelId = null) => (generation.pendingReasons ?? []).find(reason => reason.code === code && (modelId == null || reason.successor.modelId === modelId));
const bucketMax = (team, models) => {
  const counts = new Map();
  for (const entry of team) {
    const model = seatOf(entry);
    if (!model) continue;
    const key = capIdentity(model, models);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return Math.max(0, ...counts.values());
};
/** Records an operational real-bridge pass of the role probe: the owned QUALIFIED evidence of one model. */
const qualify = (store, adapterId, modelId, role) => {
  const probe = currentProbeForRole(role);
  assert.ok(probe, `the ${role} probe exists`);
  store.recordAttempt({ adapterId, modelId, accountKey: "default", role: probe.role, probeId: probe.probeId, probeVersion: probe.probeVersion,
    verdict: "pass", origin: "operational", executionKind: "real-bridge", cost: null, durationMs: 1000, validatorId: probe.validatorId, validatorVersion: probe.validatorVersion,
    identity: confirmedIdentity({ adapterId, modelId, probe }) });
  return probe;
};
const storeFor = (models, roles, adapterId = "claude") => {
  const store = createRoleAptitudeEvidenceStore();
  for (const modelId of models) for (const role of roles) qualify(store, adapterId, modelId, role);
  return store;
};

const P = "claude-opus-4-6";
const S = "claude-opus-5-6";
const PROBE_ROLES = ["Builder", "Explorer", "Debugger (fix)"];

test("T0 the generation-competitiveness module exists and exports its pure functions", async () => {
  let module = null;
  try {
    module = await import("../src/global/intelligence/generation-competitiveness.js");
  } catch {
    assert.fail("generation-competitiveness module not implemented");
  }
  for (const name of ["classifyGenerations", "partitionSorter", "accessUpgradeRows"]) assert.equal(typeof module[name], "function", `${name} is not exported`);
});

for (const mode of MODES) {
  test(`T1 ${mode}: a verified, qualified, better and cheaper successor dominates; without a QUALIFIED aptitude it never does`, () => {
    const inventory = [row("claude", P, 70, [5, 25]), row("claude", S, 80, [4, 20])];
    const store = storeFor([P, S], ["Builder"]);
    const team = build(mode, inventory, ["Builder", "Deliverer"], { ownedEvidenceStore: store });
    const dominated = generationOf(team, P, "Builder");
    assert.equal(dominated.status, "dominated_by_verified_successor");
    assert.deepEqual(dominated.successor, { adapterId: "claude", modelId: S, generation: 5.6 });
    assert.equal(dominated.evidence.aptitude.state, "QUALIFIED");
    assert.equal(holders(team, S).filter(entry => entry.role === "Builder").length, 1, "the successor takes the seat");
    assert.equal(holders(team, P).length, 0, "the dominated predecessor holds nothing while a non-dominated candidate exists");
    // Deliverer has no probe: its successor can never be QUALIFIED, however good and cheap it looks.
    const deliverer = generationOf(team, P, "Deliverer");
    assert.equal(deliverer.status, "upgrade_pending_qualification");
    assert.equal(reasonOf(deliverer, "aptitude_unqualified", S).evidence.detail, "no_probe");
    // The same pool without any owned evidence: the role floor is not an aptitude.
    const bare = build(mode, inventory, ["Builder", "Deliverer"]);
    const pending = generationOf(bare, P, "Builder");
    assert.equal(pending.status, "upgrade_pending_qualification");
    assert.equal(reasonOf(pending, "aptitude_unqualified", S).evidence.detail, "pending");
    assert.notEqual(pending.status, "dominated_by_verified_successor");
  });

  test(`T1b ${mode}: a qualified successor that costs more does not dominate; the cheaper predecessor is justified by efficiency`, () => {
    const inventory = [row("claude", P, 70, [4, 20]), row("claude", S, 80, [5, 25])];
    const team = build(mode, inventory, ["Builder"], { ownedEvidenceStore: storeFor([P, S], ["Builder"]) });
    const generation = generationOf(team, P, "Builder");
    assert.equal(generation.status, "justified_legacy");
    assert.equal(generation.basis, "efficiency");
  });
}

for (const mode of MODES) {
  test(`T2 ${mode}: an unverified successor never dominates; it is a diagnostic row, never a candidate, and access is the pending reason`, () => {
    const inventory = [row("claude", P, 70, [5, 25]), row("claude", S, 80, [4, 20], { entitlement: "unverified" })];
    const team = build(mode, inventory, ["Builder", "Deliverer"]);
    assert.equal(holders(team, P).length, 2, "the predecessor keeps the seats");
    assert.equal(holders(team, S).length, 0, "an unverified successor is never seated");
    assert.equal(evaluatedRows(team, S).length, 0, "an unverified successor is never an evaluated candidate");
    for (const role of ["Builder", "Deliverer"]) {
      const generation = generationOf(team, P, role);
      assert.equal(generation.status, "upgrade_pending_qualification");
      assert.deepEqual(reasonOf(generation, "access_unverified", S).successor, { adapterId: "claude", modelId: S, generation: 5.6 });
      assert.equal(reasonOf(generation, "access_unverified", S).evidence.candidate, false);
    }
    const diagnostic = diagnosticRows(team, S, "Builder")[0];
    assert.ok(diagnostic, "the filtered successor is reported as a diagnostic row");
    assert.equal(diagnostic.diagnostic, true);
    assert.equal(diagnostic.candidate, false);
    assert.equal(diagnostic.filteredBy, "access_unverified");
  });
}

test("T2 access plan: the access probe of a pending successor survives the probe cap and leads the pending checks", () => {
  const unrelated = Array.from({ length: 12 }, (_, index) => ({ id: `claude-${index % 2 ? "sonnet" : "haiku"}-0-${Math.floor(index / 2)}` }));
  const claudeModels = [{ id: P }, ...unrelated, { id: S }];
  const plan = buildAccessVerificationPlan({ eligibility: { claude: { ok: true } }, claudeModels,
    claudeEntitlement: { [P]: { status: "allowed", age: "1h" } }, teamProviders: ["claude"] });
  const pending = plan.subscriptions[0].checks.filter(check => check.state === "pending");
  assert.ok(pending.some(check => check.modelId === S), `the successor access probe is cut by the probe cap: ${pending.map(check => check.modelId)}`);
  assert.equal(pending[0].modelId, S, `the missing successor evidence is not prioritized: ${pending.map(check => check.modelId)}`);
  assert.equal(pending.length, 12, "the total probe cap still holds");
  assert.equal(plan.pendingCount, 12);
});

test("T2 access plan: a pool without a pending upgrade keeps its exact order and cap", () => {
  const unrelated = Array.from({ length: 14 }, (_, index) => ({ id: `claude-${index % 2 ? "sonnet" : "haiku"}-0-${Math.floor(index / 2)}` }));
  const plan = buildAccessVerificationPlan({ eligibility: { claude: { ok: true } }, claudeModels: unrelated, claudeEntitlement: {}, teamProviders: ["claude"] });
  assert.deepEqual(plan.subscriptions[0].checks.map(check => check.modelId), unrelated.slice(0, 12).map(model => model.id));
});

test("T5 access plan: an owner-consent family is never queued ahead of other checks, and never reserved a probe", () => {
  const unrelated = Array.from({ length: 12 }, (_, index) => ({ id: `claude-${index % 2 ? "sonnet" : "haiku"}-0-${Math.floor(index / 2)}` }));
  const claudeModels = [{ id: "claude-fable-5-1" }, ...unrelated, { id: "claude-fable-5-2" }];
  const plan = buildAccessVerificationPlan({ eligibility: { claude: { ok: true } }, claudeModels,
    claudeEntitlement: { "claude-fable-5-1": { status: "allowed", age: "1h" } }, teamProviders: ["claude"] });
  const pending = plan.subscriptions[0].checks.filter(check => check.state === "pending").map(check => check.modelId);
  assert.ok(!pending.includes("claude-fable-5-2"), `an owner-consent successor was reserved a probe: ${pending}`);
  assert.deepEqual(pending, unrelated.map(model => model.id), "the plan keeps its existing order for everything else");
});

for (const mode of MODES) {
  test(`T3 ${mode}: a predecessor with an owned qualified pass stays, justified by that pass and its probe`, () => {
    const probe = currentProbeForRole("Builder");
    const store = storeFor([P], ["Builder"]);
    const inventory = [row("claude", P, 70, [5, 25]), row("claude", S, 80, [4, 20])];
    const team = build(mode, inventory, ["Builder"], { ownedEvidenceStore: store });
    assert.equal(holders(team, P).length, 1, "the owned pass keeps the predecessor seated");
    assert.equal(holders(team, S).length, 0, "the successor with no owned evidence is never promoted");
    const generation = generationOf(team, P, "Builder");
    assert.equal(generation.status, "justified_legacy");
    assert.equal(generation.basis, "owned_aptitude");
    assert.equal(generation.evidence.probeId, probe.probeId);
    assert.ok(codesOf(generation).includes("aptitude_unqualified"), "the successor's missing evidence is still listed");
  });
}

for (const mode of MODES) {
  test(`T4 ${mode}: a predecessor with no evidence and a qualified, more efficient, verified successor is dominated and not presented as the best option`, () => {
    const inventory = [row("claude", P, 70, [5, 25]), row("claude", S, 74, [2, 10])];
    const team = build(mode, inventory, ["Builder", "Explorer"], { ownedEvidenceStore: storeFor([S], ["Builder", "Explorer"]) });
    assert.equal(holders(team, S).length, 2);
    assert.equal(holders(team, P).length, 0);
    for (const role of ["Builder", "Explorer"]) {
      const generation = generationOf(team, P, role);
      assert.equal(generation.status, "dominated_by_verified_successor");
      assert.equal(generation.successor.modelId, S);
      assert.equal(diagnosticRows(team, P, role)[0].candidate, false);
    }
  });
}

for (const mode of MODES) {
  test(`T5 ${mode}: a successor in an owner-consent credit family never dominates, is never queued by the policy and the predecessor is not excluded`, () => {
    const fable51 = row("claude", "claude-fable-5-1", 70, [5, 25]);
    const consent = { probePolicy: "owner_consent" };
    // In the pool with verified access and a QUALIFIED aptitude: consent is still required.
    const inPool = [fable51, row("claude", "claude-fable-5-2", 80, [4, 20], consent)];
    const team = build(mode, inPool, ["Builder", "Explorer"], { ownedEvidenceStore: storeFor(["claude-fable-5-1", "claude-fable-5-2"], ["Builder", "Explorer"]) });
    const generation = generationOf(team, "claude-fable-5-1", "Builder");
    assert.notEqual(generation.status, "dominated_by_verified_successor");
    assert.ok(codesOf(generation).includes("owner_consent"), JSON.stringify(generation.pendingReasons));
    assert.equal(reasonOf(generation, "owner_consent").evidence.probePolicy, "owner_consent");
    for (const item of evaluatedRows(team, "claude-fable-5-1")) assert.notEqual(item.blockedBy, "generation", "never hard-excluded");
    // Discovered only: never seated, never an evaluated candidate.
    const inventoryOnly = [fable51, row("claude", "claude-fable-5-2", 80, [4, 20], { ...consent, entitlement: "unverified" })];
    const other = build(mode, inventoryOnly, ["Builder", "Explorer"]);
    assert.equal(holders(other, "claude-fable-5-2").length, 0);
    assert.equal(evaluatedRows(other, "claude-fable-5-2").length, 0);
    assert.ok(codesOf(generationOf(other, "claude-fable-5-1", "Builder")).includes("owner_consent"));
    assert.ok(holders(other, "claude-fable-5-1").length >= 1, "the predecessor still holds the seats");
  });

  test(`T5b ${mode}: a provider-level quota restriction blocks dominance, is attributed to the provider, and the predecessor is kept`, () => {
    const inventory = [row("claude", P, 70, [5, 25]), row("claude", S, 80, [4, 20])];
    const capacity = { ...healthy, claude: { quotaRemainingPercent: 0, quotaPaceFactor: 1 } };
    const store = storeFor([P, S], PROBE_ROLES);
    const team = build(mode, inventory, PROBE_ROLES, { capacity, ownedEvidenceStore: store });
    assert.ok(holders(team, P).length >= 1, "the predecessor is not excluded");
    const generation = generationOf(team, P, "Builder");
    assert.notEqual(generation.status, "dominated_by_verified_successor");
    const restriction = reasonOf(generation, "quota_restricted", S);
    assert.ok(restriction, JSON.stringify(generation.pendingReasons));
    assert.equal(restriction.evidence.attribution, "provider");
    assert.equal(restriction.evidence.provider, "claude");
    // The observed quota stays a provider fact: no model row grows a quota field of its own.
    for (const item of [...evaluatedRows(team, P), ...evaluatedRows(team, S)]) assert.equal(Object.hasOwn(item, "quotaRemainingPercent"), false);
    for (const model of inventory) assert.equal(Object.hasOwn(model, "quotaRemainingPercent"), false);
  });
}

for (const mode of MODES) {
  test(`T6 ${mode}: a dominated predecessor that is the only candidate left is still seated, and the trace says why`, () => {
    const inventory = [row("claude", P, 70, [5, 25]), row("claude", S, 80, [4, 20])];
    const team = build(mode, inventory, PROBE_ROLES, { ownedEvidenceStore: storeFor([P, S], PROBE_ROLES) });
    assert.equal(holders(team, S).length, 2, "the successor holds the two seats the cap of two allows");
    const heldByP = holders(team, P);
    assert.equal(heldByP.length, 1, "the cap of two on the successor leaves one seat to the predecessor");
    assert.equal(generationOf(team, P, heldByP[0].role).status, "dominated_by_verified_successor");
    const trace = heldByP[0].selection.generationTrace;
    assert.equal(trace.code, "no_qualified_non_dominated");
    assert.equal(trace.successor.modelId, S);
    assert.ok(trace.checked.length > 0 && trace.checked.every(item => item.blockedBy != null || item.inBand === false), JSON.stringify(trace.checked));
    assert.ok(bucketMax(team, inventory) <= 2);
    // No seat that is not held by a dominated predecessor carries the trace: it is never a default.
    for (const entry of team.filter(item => seatOf(item)?.modelId !== P)) assert.equal(entry.selection?.generationTrace, undefined);
  });

  test(`T6b ${mode}: the partition is the whole effect on selection: with equal capability and price the successor takes the two seats the cap allows, not the predecessor`, () => {
    const inventory = [row("claude", P, 72, [4, 20]), row("claude", S, 72, [4, 20])];
    const store = storeFor([P, S], PROBE_ROLES);
    const team = build(mode, inventory, PROBE_ROLES, { ownedEvidenceStore: store });
    const baseline = build(mode, inventory, PROBE_ROLES, { ownedEvidenceStore: store, [INVENTORY_OPTION]: undefined });
    assert.equal(holders(baseline, P).length, 2, "without the policy an exact tie falls to the predecessor (the id order), the behavior the partition changes");
    assert.equal(holders(team, S).length, 2, "the non-dominated successor goes first");
    assert.equal(holders(team, P).length, 1, "the predecessor keeps the seat the cap leaves, never excluded");
    assert.ok(bucketMax(team, inventory) <= 2);
    for (const entry of team) assert.ok(seatOf(entry), `${entry.role} keeps its seat`);
  });
}

for (const mode of MODES) {
  test(`T7 ${mode}: a more modern successor stays PENDING with no owned evidence and never displaces an owned qualified predecessor`, () => {
    const probe = currentProbeForRole("Builder");
    const store = storeFor([P], ["Builder"]);
    const inventory = [row("claude", P, 70, [5, 25]), row("claude", S, 90, [2, 10])];
    const plan = buildAptitudePlan({ probes: [probe], candidates: inventory, teamProviders: ["claude"], evidence: evidenceReaderFromAttempts([]) });
    const successor = plan.roles[0].criteria.find(item => item.key === `claude::${S}`);
    assert.equal(successor.state, "PENDING_QUALIFICATION", "newer is never QUALIFIED by itself");
    assert.equal(successor.attempts, 0, "no owned attempt is invented for the successor");
    assert.equal(successor.latestVerdict ?? null, null, "no owned verdict is invented for the successor");
    const team = build(mode, inventory, ["Builder"], { ownedEvidenceStore: store });
    assert.equal(holders(team, S).length, 0, "the pending successor is not promoted");
    const generation = generationOf(team, P, "Builder");
    assert.equal(generation.status, "justified_legacy");
    assert.notEqual(generation.status, "dominated_by_verified_successor");
  });
}

for (const mode of MODES) {
  test(`T8 ${mode}: opus-like lineage never dominates a measured predecessor, lists the missing access and coding evidence, and keeps the baseline seats`, () => {
    const opus46 = row("claude", "claude-opus-4-6", 70, [5, 25]);
    const opus47 = row("claude", "claude-opus-4-7", 75, [4.5, 22], { codingIndex: null });
    const opus55 = row("claude", "claude-opus-5-6", 82, [4, 20], { entitlement: "unverified" });
    const names = ["Builder", "Explorer"];
    const team = build(mode, [opus46, opus47, opus55], names);
    const baseline = build(mode, [{ ...opus46, lineageKey: null, generation: null }, { ...opus47, lineageKey: null, generation: null },
      { ...opus55, lineageKey: null, generation: null }], names, { [INVENTORY_OPTION]: undefined });
    assert.deepEqual(seats(team), seats(baseline), "pending successors never change the seats");
    const generation = generationOf(team, "claude-opus-4-6", "Builder");
    assert.equal(generation.status, "upgrade_pending_qualification");
    assert.equal(reasonOf(generation, "access_unverified", "claude-opus-5-6").successor.modelId, "claude-opus-5-6", "the access probe is for 5.5");
    assert.equal(reasonOf(generation, "evidence_incomplete", "claude-opus-4-7").evidence.capability, "coding", "the missing signal of 4.7 is named");
    assert.equal(reasonOf(generation, "aptitude_unqualified", "claude-opus-4-7").evidence.detail, "pending", "no QUALIFIED aptitude is invented for 4.7");
    assert.ok(codesOf(generation).indexOf("access_unverified") >= 0 && codesOf(generation).every(code => code !== "owner_consent"));
    // Newest generation first, then the fixed code order: deterministic.
    const successors = generation.pendingReasons.map(reason => reason.successor.modelId);
    assert.deepEqual(successors, [...successors].sort((a, b) => (a === b ? 0 : a < b ? 1 : -1)));
    for (const entry of team) assert.equal(entry.selection?.generationTrace, undefined, "no_qualified_non_dominated is never a default");
  });
}

// Effort variants are part of the measurement: the pair is comparable only when both rows are measured at the same variant class.
// `matched` puts both rows at the same variant (`-reasoning-high`); the default leaves the predecessor unlabeled, as AA publishes it.
const haiku45 = (matched = false) => row("claude", "claude-haiku-4-5", 55, [1, 5], { slug: matched ? "claude-4-5-haiku-reasoning-high" : "claude-4-5-haiku", gpqa: .5, hle: .1, endToEndSeconds: 6.3 });
const haiku55 = () => row("claude", "claude-haiku-5-5", 70, [.1, .5], { slug: "claude-5-5-haiku-reasoning-high", gpqa: .7, hle: .2, endToEndSeconds: 335 });
for (const mode of MODES) {
  test(`T9 ${mode}: haiku-like successor at another effort variant is variant_unmatched for latency; for reasoning it dominates only with a QUALIFIED aptitude`, () => {
    const inventory = [haiku45(), haiku55()];
    const latency = build(mode, inventory, ["Test Runner"], { required: ["responseTime"], ownedEvidenceStore: storeFor(["claude-haiku-5-5"], ["Test Runner"]) });
    const pending = generationOf(latency, "claude-haiku-4-5", "Test Runner");
    assert.notEqual(pending.status, "dominated_by_verified_successor", "5.5 at another variant is not comparable on response time");
    assert.notEqual(pending.status, "justified_legacy", "no owned or task basis justifies the legacy model");
    assert.equal(pending.status, "upgrade_pending_qualification");
    assert.equal(reasonOf(pending, "variant_unmatched", "claude-haiku-5-5").evidence.capability, "responseTime");
    const matched = [haiku45(true), haiku55()];
    const reasoning = build(mode, matched, ["Explorer"], { required: ["reasoning"], ownedEvidenceStore: storeFor(["claude-haiku-5-5"], ["Explorer"]) });
    assert.equal(generationOf(reasoning, "claude-haiku-4-5", "Explorer").status, "dominated_by_verified_successor", "same effort variant, same benchmarks, qualified: dominated");
    const crossVariant = build(mode, inventory, ["Explorer"], { required: ["reasoning"], ownedEvidenceStore: storeFor(["claude-haiku-5-5"], ["Explorer"]) });
    const crossed = generationOf(crossVariant, "claude-haiku-4-5", "Explorer");
    assert.equal(crossed.status, "upgrade_pending_qualification", "an unlabeled row and a high row are not the same variant: not comparable on reasoning either");
    assert.equal(reasonOf(crossed, "variant_unmatched", "claude-haiku-5-5").evidence.capability, "reasoning");
    const unqualified = build(mode, matched, ["Explorer"], { required: ["reasoning"] });
    assert.equal(generationOf(unqualified, "claude-haiku-4-5", "Explorer").status, "upgrade_pending_qualification");
  });

  test(`T9b ${mode}: a demanding role under quota reserve keeps the cheaper qualified successor and marks the predecessor dominated`, () => {
    const inventory = [haiku45(true), haiku55()];
    const reserve = { claude: { quotaRemainingPercent: 40, quotaPaceFactor: .5 }, codex: { quotaRemainingPercent: 40, quotaPaceFactor: .5 } };
    const team = build(mode, inventory, ["Debugger (fix)"], { capacity: reserve, ownedEvidenceStore: storeFor(["claude-haiku-4-5", "claude-haiku-5-5"], ["Debugger (fix)"]) });
    assert.equal(holders(team, "claude-haiku-5-5").length, 1, "the cheaper, better successor holds the seat");
    assert.equal(generationOf(team, "claude-haiku-4-5", "Debugger (fix)").status, "dominated_by_verified_successor");
  });

  test(`T9c ${mode}: haiku-like predecessor for Security Reviewer is upgrade_pending_qualification, never dominated (no probe, no QUALIFIED)`, () => {
    const inventory = [haiku45(), haiku55()];
    const team = build(mode, inventory, ["Security Reviewer"], { required: ["reasoning"] });
    const generation = generationOf(team, "claude-haiku-4-5", "Security Reviewer");
    assert.equal(generation.status, "upgrade_pending_qualification");
    assert.equal(reasonOf(generation, "aptitude_unqualified", "claude-haiku-5-5").evidence.detail, "no_probe");
    assert.notEqual(generation.status, "dominated_by_verified_successor");
  });
}

for (const mode of MODES) {
  test(`T9d ${mode}: passing a role floor is not QUALIFIED: opus 4.6 clearing the Quality Lead floor does not make it the qualified model`, () => {
    const inventory = [row("claude", P, 70, [5, 25]), row("claude", S, 80, [4, 20])];
    const team = build(mode, inventory, ["Quality Lead"]);
    for (const modelId of [P, S]) {
      const generation = generationOf(team, modelId, "Quality Lead");
      assert.notEqual(generation.status, "dominated_by_verified_successor");
    }
    const generation = generationOf(team, P, "Quality Lead");
    assert.equal(generation.status, "upgrade_pending_qualification");
    assert.equal(reasonOf(generation, "aptitude_unqualified", S).evidence.state, "PENDING_QUALIFICATION");
    for (const entry of team) assert.equal(entry.selection?.generationTrace, undefined);
  });
}

// T10: the same policy for every adapter, with and without a lineage.
const FAMILIES = [
  { name: "claude", adapter: "claude", entitlement: "allowed", p: "claude-opus-4-6", s: "claude-opus-5-6", lineage: undefined },
  { name: "codex", adapter: "codex", entitlement: "not_applicable", p: "gpt-6.0-sol", s: "gpt-6.2-sol", lineage: undefined },
  { name: "acme", adapter: "acme", entitlement: "allowed", p: "acme-forge-one", s: "acme-forge-two", lineage: { one: { lineageKey: "acme-forge", generation: 1 }, two: { lineageKey: "acme-forge", generation: 2 } } }
];
// Equal list prices: the dominance rule is S <= P, so a cheaper successor is not needed to show the policy; a strictly pricier predecessor
// of an adapter outside claude/codex is covered by the diagnostic-row test below.
const familyRows = (family, { successorEntitlement = family.entitlement, withLineage = true } = {}) => {
  const lineageOf = key => (withLineage ? family.lineage?.[key] : null);
  return [row(family.adapter, family.p, 70, [4, 20], { entitlement: family.entitlement, ...(family.lineage || !withLineage ? { lineage: lineageOf("one") ?? null } : {}) }),
    row(family.adapter, family.s, 80, [4, 20], { entitlement: successorEntitlement, ...(family.lineage || !withLineage ? { lineage: lineageOf("two") ?? null } : {}) })];
};
for (const mode of MODES) {
  test(`T10 ${mode}: provider generality, identical statuses for claude, codex and an invented adapter`, () => {
    const verified = FAMILIES.map(family => generationOf(build(mode, familyRows(family), ["Builder"],
      { ownedEvidenceStore: storeFor([family.p, family.s], ["Builder"], family.adapter) }), family.p, "Builder").status);
    assert.deepEqual(verified, Array(3).fill("dominated_by_verified_successor"), JSON.stringify(verified));
    const pendingTeams = FAMILIES.map(family => build(mode, familyRows(family, { successorEntitlement: "unverified" }), ["Builder", "Deliverer"]));
    const pending = pendingTeams.map((team, index) => generationOf(team, FAMILIES[index].p, "Builder"));
    assert.deepEqual(pending.map(item => item.status), Array(3).fill("upgrade_pending_qualification"));
    for (const item of pending) assert.ok(codesOf(item).includes("access_unverified"), JSON.stringify(item.pendingReasons));
  });

  test(`T10b ${mode}: a null lineage is no_successor on every adapter (classified next to a real lineage pair), and a pool with no relation at all is untouched`, () => {
    for (const family of FAMILIES) {
      const inventory = [...familyRows(family, { withLineage: false }), row("claude", "claude-haiku-4-5", 55, [1, 5]), row("claude", "claude-haiku-5-5", 70, [.5, 2.5])];
      const team = build(mode, inventory, ["Builder", "Deliverer"]);
      for (const modelId of [family.p, family.s]) {
        const rows = evaluatedRows(team, modelId, "Builder");
        for (const item of rows) assert.equal(item.generation.status, "no_successor", `${family.name}/${modelId}`);
      }
    }
    const lone = FAMILIES.map(family => build(mode, familyRows(family, { withLineage: false }), ["Builder", "Deliverer"]));
    for (const team of lone) for (const item of team.flatMap(entry => entry.selection?.evaluated ?? [])) assert.equal(Object.hasOwn(item, "generation"), false);
  });

  test(`T10c ${mode}: a pricier predecessor outside claude/codex that the frontier filter or price pruning removes stays visible as a diagnostic row`, () => {
    const family = FAMILIES[2];
    const inventory = [row(family.adapter, family.p, 70, [9, 45], { lineage: family.lineage.one }), row(family.adapter, family.s, 80, [2, 10], { lineage: family.lineage.two }),
      row("claude", "claude-haiku-4-5", 55, [1, 5]), row("claude", "claude-haiku-5-5", 70, [.5, 2.5])];
    const team = build(mode, inventory, ["Builder", "Deliverer"], { ownedEvidenceStore: storeFor([family.p, family.s], ["Builder"], family.adapter) });
    for (const role of ["Builder", "Deliverer"]) {
      const generation = generationOf(team, family.p, role);
      assert.ok(["dominated_by_verified_successor", "upgrade_pending_qualification"].includes(generation.status), `${role}: ${generation.status}`);
      for (const item of diagnosticRows(team, family.p, role)) {
        assert.equal(item.diagnostic, true);
        assert.equal(item.candidate, false);
        assert.ok(typeof item.filteredBy === "string" && item.filteredBy.length > 0);
      }
    }
    for (const entry of team) assert.notEqual(seatOf(entry)?.modelId, undefined);
  });
}

// T11: F7 twins (a dated and an undated id of one model) plus a successor.
const M45 = "claude-haiku-4-5";
const M45D = "claude-haiku-4-5-20251001";
const M55 = "claude-haiku-5-5";
for (const mode of MODES) {
  test(`T11 ${mode}: dated and undated twins are never each other's successor and share one cap bucket`, () => {
    const inventory = [row("claude", M45, 60, [1, 5]), row("claude", M45D, 60, [1, 5]), row("claude", M55, 75, [.5, 2.5])];
    const names = ["Builder", "Deliverer", "Explorer", "Debugger (fix)", "Documenter", "Test Runner"];
    const team = build(mode, inventory, names);
    assert.ok(bucketMax(team, inventory) <= 2, "the cap of two roles per model holds");
    const twins = [M45, M45D].map(modelId => generationOf(team, modelId, "Deliverer"));
    for (const generation of twins) {
      assert.equal(generation.status, "upgrade_pending_qualification");
      assert.deepEqual([...new Set(generation.pendingReasons.map(reason => reason.successor.modelId))], [M55], "the only successor is the next generation, never a twin");
    }
    assert.equal(twins[0].status, twins[1].status, "the twins are classified alike");
  });

  test(`T11b ${mode}: with no later generation twins are no_successor in the pure classification and the cap still counts them once`, async () => {
    const { classifyGenerations } = await import("../src/global/intelligence/generation-competitiveness.js");
    const inventory = [row("claude", M45, 60, [1, 5]), row("claude", M45D, 60, [1, 5])];
    assert.equal(classifyGenerations({ inventory, pool: inventory, roles: [{ role: "Builder", required: CODING }],
      measurementsOf: () => new Map(), aptitudeOf: () => ({ state: "no_probe" }) }).active, false, "no relation means the policy is inactive");
    const team = build(mode, inventory, ["Builder", "Deliverer", "Explorer"]);
    assert.ok(bucketMax(team, inventory) <= 2);
    for (const item of team.flatMap(entry => entry.selection?.evaluated ?? [])) assert.equal(Object.hasOwn(item, "generation"), false);
  });
}

// T12: the hard cap of two and Reviewer independence are unaffected by the policy.
for (const mode of MODES) {
  test(`T12 ${mode}: cap and Reviewer independence hold while a dominated predecessor still takes the one seat nothing else can`, () => {
    const inventory = [row("codex", "gpt-6.0-sol", 95, [8, 40], { entitlement: "not_applicable" }), row("claude", P, 70, [5, 25]), row("claude", S, 80, [4, 20])];
    const names = ["Builder", "Explorer", "Debugger (fix)", "Reviewer", "Test Runner"];
    const store = storeFor([P, S], names);
    for (const role of names) qualify(store, "codex", "gpt-6.0-sol", role);
    const team = build(mode, inventory, names, { ownedEvidenceStore: store });
    const builder = seatOf(team.find(entry => entry.role === "Builder"));
    const reviewer = seatOf(team.find(entry => entry.role === "Reviewer"));
    assert.ok(builder && reviewer, JSON.stringify(seats(team)));
    assert.notEqual(reviewer.adapterId, builder.adapterId, "the Reviewer provider differs from the Builder provider");
    assert.ok(bucketMax(team, inventory) <= 2, "no model holds more than two roles");
    for (const entry of team) assert.ok(seatOf(entry), `${entry.role} keeps its seat`);
    const heldByP = holders(team, P);
    assert.equal(heldByP.length, 1, "the predecessor takes the single seat the cap leaves it");
    assert.equal(heldByP[0].selection.generationTrace.code, "no_qualified_non_dominated");
    assert.equal(holders(team, S).length, 2);
  });
}

// T13: byte-identical guards.
for (const mode of MODES) {
  test(`T13 ${mode}: guard - a pool without lineage relations is byte-identical with the policy inventory on and off`, () => {
    const inventory = [row("claude", "claude-sonnet-5-5", 75, [6, 6], { lineage: null }), row("codex", "gpt-6-sol", 70, [3, 3], { lineage: null, entitlement: "not_applicable" }),
      row("claude", "claude-haiku-5-5", 60, [1, 1], { lineage: null })];
    const names = ["Builder", "Deliverer", "Explorer", "Reviewer"];
    const on = build(mode, inventory, names);
    const off = build(mode, inventory, names, { [INVENTORY_OPTION]: undefined });
    assert.equal(JSON.stringify(on), JSON.stringify(off));
    for (const item of on.flatMap(entry => entry.selection?.evaluated ?? [])) assert.equal(Object.hasOwn(item, "generation"), false);
  });

  test(`T13b ${mode}: guard - the executable pool is byte-identical with or without the inventory when no seat is affected by a dominated model`, () => {
    // Lineage relations exist (the policy is active) but none is dominated: the seats, reasons and candidate order are the baseline's.
    const inventory = [row("claude", P, 70, [5, 25]), row("claude", S, 80, [4, 20], { entitlement: "unverified" }), row("codex", "gpt-6-sol", 70, [3, 3], { lineage: null, entitlement: "not_applicable" })];
    const names = ["Builder", "Deliverer", "Explorer", "Reviewer"];
    const on = build(mode, inventory, names);
    const off = build(mode, inventory, names, { [INVENTORY_OPTION]: undefined });
    assert.deepEqual(seats(on), seats(off));
    assert.deepEqual(on.map(entry => entry.reason), off.map(entry => entry.reason));
    const strip = team => JSON.stringify(team.map(entry => ({ ...entry, selection: entry.selection && { ...entry.selection, generationDiagnostics: undefined,
      evaluated: entry.selection.evaluated.map(({ generation, ...rest }) => rest) } })));
    assert.equal(strip(on), strip(off));
  });
}

// T14: cost-source consistency. List price orders models without a task cost; a task cost is compared only for the same variant with both measured.
for (const mode of MODES) {
  test(`T14 ${mode}: guard - a model with costPerTask and one without keep their list-price order in the cost trade-off`, () => {
    for (const scpt of [.05, .5, 5, 50]) for (const xcpt of [.02, .5, 5, 50]) {
      const withTask = [row("claude", "claude-opus-4-6", 75, [15, 15]), row("claude", "claude-sonnet-5-5", 75, [6, 6], { costPerTask: scpt, costPerTaskVariant: "high" }),
        row("codex", "gpt-6-sol", 50, [5, 5], { costPerTask: xcpt, entitlement: "not_applicable" })];
      for (const names of [["Explorer"], ["Builder"]]) {
        const winner = seatOf(build(mode, withTask, names)[0]);
        assert.notEqual(winner.modelId, "claude-opus-4-6", `list 30 beat list 12 with sonnet costPerTask ${scpt} and codex ${xcpt}`);
      }
    }
  });

  test(`T14b ${mode}: the list price is a mandatory dominance condition; costPerTask is only an additional check, for the same variant with both measured`, () => {
    const generation = (predecessor, successor) => {
      const inventory = [row("claude", P, 70, predecessor.price, predecessor.extra), row("claude", S, 80, successor.price, successor.extra)];
      return generationOf(build(mode, inventory, ["Builder"], { ownedEvidenceStore: storeFor([P, S], ["Builder"]) }), P, "Builder");
    };
    const high = cost => ({ costPerTask: cost, costPerTaskVariant: "high" });
    // The successor list price is lower and the task costs are not comparable: the list price decides, the successor dominates.
    assert.equal(generation({ price: [15, 15], extra: high(.5) }, { price: [6, 6], extra: {} }).status, "dominated_by_verified_successor", "unmeasured successor task cost");
    assert.equal(generation({ price: [15, 15], extra: high(.5) }, { price: [6, 6], extra: { costPerTask: .9, costPerTaskVariant: "low" } }).status, "dominated_by_verified_successor", "different variants");
    assert.equal(generation({ price: [15, 15], extra: high(.5) }, { price: [6, 6], extra: high(.2) }).status, "dominated_by_verified_successor", "comparable and cheaper on both");
    // A list price that is higher blocks dominance whatever the task cost says (it never substitutes for the list price).
    const pricier = generation({ price: [12, 12], extra: high(.5) }, { price: [15, 15], extra: high(.1) });
    assert.notEqual(pricier.status, "dominated_by_verified_successor", "successor list price 30 > 24: never dominated, even with a lower measured task cost");
    assert.equal(pricier.status, "justified_legacy");
    assert.deepEqual(pricier.evidence.measured.map(item => item.basis), ["listPrice"], "the advantage is the measured list price, the only comparable measure of the predecessor");
    // The additional check: cheaper by list but costlier per measured task at the same variant is not dominated; the justification is the
    // measured task cost and the evidence still shows the list-price relation.
    const mixed = generation({ price: [15, 15], extra: high(.1) }, { price: [12, 12], extra: high(.2) });
    assert.notEqual(mixed.status, "dominated_by_verified_successor", "same variant, both measured, successor costlier per task");
    assert.equal(mixed.status, "justified_legacy");
    assert.equal(mixed.basis, "efficiency");
    assert.deepEqual(mixed.evidence.measured.map(item => item.basis), ["costPerTask"]);
    assert.deepEqual(mixed.evidence.listPrice, { predecessor: 30, successor: 24 });
  });
}

// The pure module: the contract independent of the selector.
test("T15 pure classification: structured pending reasons, stable order, no executable effect and the partition keeps every candidate", async () => {
  const { classifyGenerations, partitionSorter, accessUpgradeRows } = await import("../src/global/intelligence/generation-competitiveness.js");
  const inventory = [row("claude", P, 70, [5, 25]), row("claude", S, 80, [4, 20], { entitlement: "unverified" })];
  const measurementsOf = () => new Map([["composite:codingIndex", new Map([[null, .5]])]]);
  const result = classifyGenerations({ inventory, pool: [inventory[0]], roles: [{ role: "Builder", required: CODING }], measurementsOf, aptitudeOf: () => ({ state: "QUALIFIED", probeId: "p" }) });
  const generation = result.byRole.get("Builder").get(`claude::${P}`);
  assert.equal(generation.status, "upgrade_pending_qualification");
  assert.deepEqual(generation.pendingReasons.map(reason => Object.keys(reason).sort()), [["code", "evidence", "successor"]]);
  const sorter = candidates => [...candidates];
  const dominated = new Set([`claude::${P}`]);
  const ordered = partitionSorter(sorter, dominated)([{ model: inventory[0] }, { model: inventory[1] }]);
  assert.deepEqual(ordered.map(item => item.model.modelId), [S, P], "dominated candidates go last");
  assert.equal(partitionSorter(sorter, new Set()), sorter, "nothing dominated: the sorter itself");
  const rows = [{ adapterId: "claude", modelId: "a-1", lineageKey: "a", generation: 1, accessVerified: true }, { adapterId: "claude", modelId: "a-2", lineageKey: "a", generation: 2, accessVerified: false },
    { adapterId: "claude", modelId: "a-3", lineageKey: "a", generation: 3, accessVerified: false, probePolicy: "owner_consent" }, { adapterId: "claude", modelId: "b-9", lineageKey: "b", generation: 9, accessVerified: false }];
  assert.deepEqual(accessUpgradeRows(rows).map(item => item.modelId), ["a-2"], "only the next generation of a verified lineage, never an owner-consent family");
});

test("T16 a legacy compact id is never a successor, even if an older inventory annotated it as generation 35", async () => {
  const { classifyGenerations } = await import("../src/global/intelligence/generation-competitiveness.js");
  const oldLineage = { lineageKey: "claude-sonnet", generation: 35 };
  const inventory = [row("claude", "claude-sonnet-5-5", 75, [3, 15]),
    row("claude", "claude-sonnet-35", 40, [3, 15], { entitlement: "unverified", lineage: oldLineage })];
  assert.equal(classifyGenerations({ inventory, pool: [inventory[0]], roles: [{ role: "Builder", required: CODING }],
    measurementsOf: () => new Map(), aptitudeOf: () => ({ state: "QUALIFIED" }) }).active, false);
  const unrelated = Array.from({ length: 12 }, (_, index) => ({ id: `claude-${index % 2 ? "sonnet" : "haiku"}-0-${Math.floor(index / 2)}` }));
  const plan = buildAccessVerificationPlan({ eligibility: { claude: { ok: true } }, claudeModels: [{ id: "claude-sonnet-5-5" }, ...unrelated, { id: "claude-sonnet-35" }],
    claudeEntitlement: { "claude-sonnet-5-5": { status: "allowed", age: "1h" } }, teamProviders: ["claude"] });
  assert.deepEqual(plan.subscriptions[0].checks.filter(check => check.state === "pending").map(check => check.modelId), unrelated.map(model => model.id));
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Review blockers (cross-vendor review): each case is a reproduction of a reported defect.

const OPUS46 = "claude-opus-4-6";
const OPUS47 = "claude-opus-4-7";
const OPUS55 = "claude-opus-5-6";

for (const mode of MODES) {
  test(`B2 ${mode}: scores measured at different effort variants are variant_unmatched: no dominance and no advantage across them`, () => {
    const at = (modelId, slug, index) => row("claude", modelId, index, [4, 20], { slug });
    // Predecessor High 70, successor Max 80, QUALIFIED, verified, equal price: the older claim "dominated" compared incompatible variants.
    const inventory = [at(OPUS46, "claude-opus-4-6-high", 70), at(OPUS55, "claude-opus-5-6-max", 80)];
    const team = build(mode, inventory, ["Explorer"], { required: ["coding"], ownedEvidenceStore: storeFor([OPUS46, OPUS55], ["Explorer"]) });
    const generation = generationOf(team, OPUS46, "Explorer");
    assert.notEqual(generation.status, "dominated_by_verified_successor");
    assert.equal(generation.status, "upgrade_pending_qualification");
    const unmatched = reasonOf(generation, "variant_unmatched", OPUS55);
    assert.ok(unmatched, JSON.stringify(generation.pendingReasons));
    assert.equal(unmatched.evidence.capability, "coding");
    assert.deepEqual([unmatched.evidence.predecessorVariants, unmatched.evidence.successorVariants], [["high"], ["max"]]);
    // Reversed scores, no qualification: a lower successor score across variants is not an advantage of the predecessor either.
    const reversed = build(mode, [at(OPUS46, "claude-opus-4-6-high", 80), at(OPUS55, "claude-opus-5-6-max", 70)], ["Explorer"], { required: ["coding"] });
    const pending = generationOf(reversed, OPUS46, "Explorer");
    assert.notEqual(pending.status, "justified_legacy", "an advantage across incompatible variants is not an advantage");
    assert.ok(codesOf(pending).includes("variant_unmatched"));
    // The same pair at the same variant is comparable again.
    const same = build(mode, [at(OPUS46, "claude-opus-4-6-high", 70), at(OPUS55, "claude-opus-5-6-high", 80)], ["Explorer"], { required: ["coding"], ownedEvidenceStore: storeFor([OPUS46, OPUS55], ["Explorer"]) });
    assert.equal(generationOf(same, OPUS46, "Explorer").status, "dominated_by_verified_successor");
  });

  test(`B3 ${mode}: different benchmarks are never compared: an aggregate over unlike benchmarks is not a demonstrated advantage`, () => {
    const bare = (modelId, extra) => row("claude", modelId, 70, [4, 20], { codingIndex: null, ...extra });
    // The predecessor measured only LiveCodeBench, the successor only SciCode; a peer measures both (so a cohort exists for each).
    const inventory = [bare(OPUS46, { liveCodeBench: .8 }), bare(OPUS55, { sciCode: .4 }), row("codex", "gpt-6-sol", 70, [4, 20], { codingIndex: null, liveCodeBench: .5, sciCode: .5, entitlement: "not_applicable" })];
    const team = build(mode, inventory, ["Quality Lead"], { required: ["coding"] });
    const generation = generationOf(team, OPUS46, "Quality Lead");
    assert.notEqual(generation.status, "justified_legacy", JSON.stringify(generation));
    assert.equal(generation.status, "upgrade_pending_qualification");
    const missing = reasonOf(generation, "evidence_incomplete", OPUS55);
    assert.equal(missing.evidence.capability, "coding");
    assert.equal(missing.evidence.benchmark, "livecodebench", "the benchmark the successor lacks is named");
    assert.ok(!(generation.successorResults ?? []).some(result => (result.bases ?? []).some(basis => basis.basis === "task_signal")), "no advantage is claimed");
  });

  test(`B4 ${mode}: evidence is bound to its own successor: an advantage over 4.7 is not an advantage over an unmeasured 5.5`, () => {
    const at = (modelId, index) => row("claude", modelId, index, [4, 20], { codingIndex: index });
    const inventory = [at(OPUS46, 80), at(OPUS47, 70), row("claude", OPUS55, 90, [4, 20], { codingIndex: null })];
    const team = build(mode, inventory, ["Quality Lead"], { required: ["coding"] });
    const generation = generationOf(team, OPUS46, "Quality Lead");
    assert.notEqual(generation.status, "justified_legacy", "justified against 4.7 only: 5.5 is unresolved");
    assert.equal(generation.status, "upgrade_pending_qualification");
    const results = Object.fromEntries(generation.successorResults.map(result => [result.successor.modelId, result]));
    assert.deepEqual(Object.keys(results).sort(), [OPUS47, OPUS55]);
    assert.equal(results[OPUS47].outcome, "justified");
    assert.deepEqual(results[OPUS47].bases.map(basis => basis.basis), ["task_signal"]);
    assert.deepEqual(results[OPUS47].bases[0].measured.map(item => [item.predecessor, item.successor]), [[.8, .7]], "the .7 is the measure of 4.7");
    assert.equal(results[OPUS55].outcome, "pending");
    assert.equal(results[OPUS55].bases, undefined, "nothing is claimed against the unmeasured successor");
    assert.ok(results[OPUS55].pendingCodes.includes("evidence_incomplete"));
    // Once every successor is measured and lower, the predecessor is justified against each, with per-successor evidence.
    const resolved = build(mode, [at(OPUS46, 80), at(OPUS47, 70), at(OPUS55, 60)], ["Quality Lead"], { required: ["coding"] });
    const justified = generationOf(resolved, OPUS46, "Quality Lead");
    assert.equal(justified.status, "justified_legacy");
    const per = Object.fromEntries(justified.successorResults.map(result => [result.successor.modelId, result.bases[0].measured[0].successor]));
    assert.deepEqual(per, { [OPUS47]: .7, [OPUS55]: .6 });
  });
}

test("B5 an owner-consent family is recognized from its id family, with no probePolicy annotation, in the classification, the inventory and both plans", async () => {
  const { classifyGenerations } = await import("../src/global/intelligence/generation-competitiveness.js");
  for (const successor of ["claude-fable-5-2", "claude-fable-latest"]) {
    // 1. classification: a row of the credit-billing family is owner_consent without any annotation on it.
    const lineage = successor === "claude-fable-5-2" ? undefined : { lineageKey: "claude-fable", generation: 5.9 };
    const inventory = [row("claude", "claude-fable-5-1", 70, [5, 25]), row("claude", successor, 80, [4, 20], lineage ? { lineage } : {})];
    const result = classifyGenerations({ inventory, pool: inventory, roles: [{ role: "Builder", required: CODING }], measurementsOf: () => new Map([["composite:codingIndex", new Map([[null, .5]])]]),
      aptitudeOf: () => ({ state: "QUALIFIED", probeId: "p" }) });
    const generation = result.byRole.get("Builder").get("claude::claude-fable-5-1");
    assert.notEqual(generation.status, "dominated_by_verified_successor", successor);
    assert.ok(generation.pendingReasons.some(reason => reason.code === "owner_consent"), `${successor}: ${JSON.stringify(generation.pendingReasons)}`);
  }
  // 2. the aptitude plan never lists a Fable successor (resolved lineage, no probePolicy, empty evidence).
  const probe = currentProbeForRole("Builder");
  const candidates = ["claude-fable-5-1", "claude-fable-5-2", "claude-fable-latest", P, S].map(modelId => ({ ...row("claude", modelId, 70, [4, 20]), costPerTask: 1 }));
  const plan = buildAptitudePlan({ probes: [probe], candidates, teamProviders: ["claude"], evidence: evidenceReaderFromAttempts([]) });
  const listed = (plan.roles[0].upgrades ?? []).map(item => item.key);
  assert.deepEqual(listed, [`claude::${S}`], `an owner-consent family was queued: ${listed}`);
  // 3. the access plan never reserves a probe for a Fable id, however it is spelled.
  const unrelated = Array.from({ length: 12 }, (_, index) => ({ id: `claude-${index % 2 ? "sonnet" : "haiku"}-0-${Math.floor(index / 2)}` }));
  const accessPlan = buildAccessVerificationPlan({ eligibility: { claude: { ok: true } }, teamProviders: ["claude"],
    claudeModels: [{ id: "claude-fable-5-1" }, ...unrelated, { id: "claude-fable-5-2" }, { id: "claude-fable-latest" }],
    claudeEntitlement: { "claude-fable-5-1": { status: "allowed", age: "1h" } } });
  const pending = accessPlan.subscriptions[0].checks.filter(check => check.state === "pending").map(check => check.modelId);
  assert.deepEqual(pending, unrelated.map(model => model.id));
});

test("B5b the inventory builder flags an owner-consent family from its id family", async () => {
  const { buildGenerationInventory } = await import("../src/global/intelligence/model-candidate-catalog.js");
  const catalog = ["claude-fable-5-1", "claude-fable-5-2", "claude-fable-latest", P].map(modelId => ({ candidateKey: `claude::${modelId}`, adapterId: "claude", modelId, modelName: modelId,
    entitlement: "unverified", accessMode: "automatic", evidenceStatus: "unscored", lineageKey: resolveLineage(modelId)?.lineageKey ?? null, generation: resolveLineage(modelId)?.generation ?? null }));
  const flagged = Object.fromEntries(buildGenerationInventory([], catalog).map(item => [item.modelId, item.probePolicy ?? null]));
  assert.deepEqual(flagged, { "claude-fable-5-1": "owner_consent", "claude-fable-5-2": "owner_consent", "claude-fable-latest": "owner_consent", [P]: null });
});

test("B7 pending upgrades reserve at most half of the probe cap: an unrelated unverified model is never starved", () => {
  // 13 verified predecessors (generation 1.k), each with a pending next generation (2.k), and one unrelated unverified model.
  const pairs = Array.from({ length: 13 }, (_, index) => ({ lower: `claude-${["opus", "sonnet", "haiku"][index % 3]}-1-${Math.floor(index / 3)}`,
    upper: `claude-${["opus", "sonnet", "haiku"][index % 3]}-2-${Math.floor(index / 3)}` }));
  assert.equal(new Set(pairs.flatMap(item => [item.lower, item.upper])).size, 26);
  const uppers = new Set(pairs.map(item => item.upper));
  const plan = buildAccessVerificationPlan({ eligibility: { claude: { ok: true } }, teamProviders: ["claude"],
    claudeEntitlement: Object.fromEntries(pairs.map(item => [item.lower, { status: "allowed", age: "1h" }])),
    claudeModels: [...pairs.map(item => ({ id: item.lower })), { id: "claude-haiku-0-9" }, ...pairs.map(item => ({ id: item.upper }))] });
  const pending = plan.subscriptions[0].checks.filter(check => check.state === "pending").map(check => check.modelId);
  assert.equal(pending.length, 12, "the total probe cap holds");
  assert.ok(pending.includes("claude-haiku-0-9"), `the unrelated model was starved: ${pending}`);
  assert.ok(pending.slice(0, 6).every(id => uppers.has(id)), "the reserved half leads: pending upgrades, deterministic order");
  assert.equal(pending[6], "claude-haiku-0-9", "after the reserved half, everything else keeps its order ahead of the leftover upgrades");
  assert.deepEqual(pending, buildAccessVerificationPlan({ eligibility: { claude: { ok: true } }, teamProviders: ["claude"],
    claudeEntitlement: Object.fromEntries(pairs.map(item => [item.lower, { status: "allowed", age: "1h" }])),
    claudeModels: [...pairs.map(item => ({ id: item.lower })), { id: "claude-haiku-0-9" }, ...pairs.map(item => ({ id: item.upper }))] })
    .subscriptions[0].checks.filter(check => check.state === "pending").map(check => check.modelId), "deterministic");
});

test("B6 a project strategy built with the lineage inventory carries the generation statuses; without it no generation key exists", async () => {
  const { buildProjectStrategy } = await import("../src/global/team/project-strategy.js");
  const inventory = [row("claude", P, 72, [5, 25]), row("claude", S, 80, [4, 20], { entitlement: "unverified" }), row("codex", "gpt-6-sol", 70, [3, 3], { lineage: null, entitlement: "not_applicable" })];
  const pool = inventory.filter(model => SELECTABLE.has(model.entitlement));
  const profile = { fingerprint: "f", roleRequirements: [{ role: "Builder", capabilities: ["reasoning"], reason: "" }, { role: "Reviewer", capabilities: ["reasoning"], reason: "" }] };
  const build = extra => buildProjectStrategy(profile, { scoredAll: pool, eligibility, registry: null, providerCapacity: healthy, now: Date.parse("2026-01-01T00:00:00Z"), ...extra },
    { model: { adapterId: "claude", modelId: P } });
  const withInventory = build({ [INVENTORY_OPTION]: inventory });
  const without = build({});
  const rowsOf = strategy => [...strategy.qualityTeam, ...strategy.efficientTeam].flatMap(entry => entry.selection?.evaluated ?? []);
  assert.ok(rowsOf(withInventory).some(item => item.generation), "the proposal carries the statuses");
  const builder = withInventory.qualityTeam.find(entry => entry.role === "Builder");
  assert.equal(builder.selection.generationDiagnostics.find(item => item.modelId === S).filteredBy, "access_unverified");
  assert.ok(!JSON.stringify(without).includes('"generation":{'), "no inventory: no generation evidence anywhere");
  assert.ok(!JSON.stringify(without).includes("generationDiagnostics"));
  assert.deepEqual(withInventory.projectTeam.map(entry => [entry.role, entry.model?.modelId]), without.projectTeam.map(entry => [entry.role, entry.model?.modelId]), "the policy never changes the proposed seats here");
});

for (const mode of MODES) {
  for (const [side, field] of [["successor", "priceOutputPerMTok"], ["predecessor", "priceOutputPerMTok"],
    ["successor", "priceInputPerMTok"], ["predecessor", "priceInputPerMTok"]]) {
    test(`incomplete list price ${mode}: missing ${side} ${field} cannot prove dominance or price efficiency`, () => {
      const inventory = [row("claude", P, 70, [15, 15]), row("claude", S, 80, [12, 12])];
      inventory[side === "predecessor" ? 0 : 1][field] = null;
      const team = build(mode, inventory, ["Builder"], { ownedEvidenceStore: storeFor([P, S], ["Builder"]) });
      const generation = generationOf(team, P, "Builder");
      assert.equal(generation.status, "upgrade_pending_qualification");
      const reason = reasonOf(generation, "evidence_incomplete", S);
      assert.equal(reason.evidence.capability, "listPrice");
      assert.ok(reason.evidence.missingFields[side].includes(field));
      assert.ok(!(generation.bases ?? []).some(basis => basis.measured?.some(item => item.basis === "listPrice")));
    });
  }
  test(`complete list price ${mode}: 30 versus 24 still proves dominance`, () => {
    const inventory = [row("claude", P, 70, [15, 15]), row("claude", S, 80, [12, 12])];
    const team = build(mode, inventory, ["Builder"], { ownedEvidenceStore: storeFor([P, S], ["Builder"]) });
    assert.equal(generationOf(team, P, "Builder").status, "dominated_by_verified_successor");
  });
}

// ---- justified_legacy needs a MATERIAL, comparable advantage relevant to the role ----
// Cases from the 2026-11-20 diagnosis of the current team: a predecessor was justified_legacy by a 0.013 deficit on one signal, by a 0.0025
// deficit next to a cheaper successor, and by response time at a max effort that measures thinking budget, not aptitude.
// Materiality: every measurement is already a 0-1 magnitude (higher is better; benchmarkMeasurements converts each scale the way the gap
// math does), the unit in which the selector compares a role score with `(best - score) / |best| <= nearEquivalenceBandFor(role)`. The same
// relative test is applied to one signal, so a shortfall inside the role's own band is no demonstrated advantage. Dominance stays strict.
import { nearEquivalenceBandFor } from "../src/global/intelligence/role-demand.js";
import { currentRegistry } from "../src/global/intelligence/role-registry.js";

const status = generation => generation.status;
const claimsBasis = (generation, basis) => (generation.successorResults ?? []).some(result => (result.bases ?? []).some(item => item.basis === basis))
  || (generation.bases ?? []).some(item => item.basis === basis);
const notMaterial = (generation, successor = S) => reasonOf(generation, "advantage_not_material", successor);

for (const mode of MODES) {
  test(`M1 ${mode}: Execution Coordinator, a 0.013 deficit on one agentic signal (1.7%, inside the role band) is not a demonstrated advantage`, () => {
    const inventory = [row("claude", "claude-opus-4-8", 76.6, [5, 25]), row("claude", S, 75.3, [4, 20])];
    const team = build(mode, inventory, ["Execution Coordinator"], { required: ["agenticExecution"] });
    const generation = generationOf(team, "claude-opus-4-8", "Execution Coordinator");
    assert.ok(0.013 / 0.766 < nearEquivalenceBandFor("Execution Coordinator"), "the fixture sits inside the role's band");
    assert.notEqual(status(generation), "justified_legacy", JSON.stringify(generation.successorResults));
    assert.equal(status(generation), "upgrade_pending_qualification");
    assert.ok(!claimsBasis(generation, "task_signal"), "no task_signal basis is claimed");
    const reason = notMaterial(generation);
    assert.ok(reason, JSON.stringify(generation.pendingReasons));
    assert.equal(reason.evidence.band, nearEquivalenceBandFor("Execution Coordinator"));
    assert.deepEqual(reason.evidence.signals.map(item => [item.capability, item.reason]), [["agenticExecution", "within_role_band"]]);
  });

  test(`M2 ${mode}: Delivery Coordinator, a 0.0025 reasoning deficit and a 3.4% agentic deficit next to a cheaper successor do not justify the older generation`, () => {
    const claudeP = (modelId, price, extra) => row("codex", modelId, 69.7, price, { entitlement: "not_applicable", ...extra });
    const inventory = [claudeP("gpt-5.6-luna", [.2, 1.2], { intelligenceIndex: 87.6, costPerTask: .3313, costPerTaskVariant: "max" }),
      { ...claudeP("gpt-6-luna", [.1, .5], { intelligenceIndex: 87.35, costPerTask: .152, costPerTaskVariant: "max" }), agenticIndex: 67.3 }];
    const team = build(mode, inventory, ["Delivery Coordinator"], { required: ["reasoning", "agenticExecution"] });
    const generation = generationOf(team, "gpt-5.6-luna", "Delivery Coordinator");
    assert.ok(0.024 / 0.697 < nearEquivalenceBandFor("Delivery Coordinator"));
    assert.notEqual(status(generation), "justified_legacy", JSON.stringify(generation.successorResults));
    assert.equal(status(generation), "upgrade_pending_qualification");
    assert.ok(!claimsBasis(generation, "task_signal"));
    assert.ok(!claimsBasis(generation, "efficiency"), "a cheaper successor is never an efficiency basis of the predecessor");
    assert.ok(notMaterial(generation, "gpt-6-luna"), JSON.stringify(generation.pendingReasons));
  });

  test(`M3 ${mode}: a cheaper successor of equivalent capability does not leave the dearer predecessor justified by a marginal score lead`, () => {
    const inventory = [row("claude", P, 70, [5, 25]), row("claude", S, 69, [2, 10])];
    const team = build(mode, inventory, ["Builder"], { required: ["coding"], ownedEvidenceStore: storeFor([P, S], ["Builder"]) });
    const generation = generationOf(team, P, "Builder");
    assert.notEqual(status(generation), "justified_legacy", JSON.stringify(generation.successorResults));
    assert.notEqual(status(generation), "dominated_by_verified_successor", "dominance stays strict: any shortfall, however small, still blocks it");
    assert.equal(status(generation), "upgrade_pending_qualification");
    assert.ok(notMaterial(generation));
  });

  test(`M4 ${mode}: response time at the same max effort variant measures thinking budget, not aptitude: it never justifies the faster predecessor`, () => {
    const at = (modelId, seconds) => row("claude", modelId, 60, [5, 25], { slug: `${modelId}-max`, endToEndSeconds: seconds });
    const alone = build(mode, [at("claude-opus-4-7", 34), at(S, 720)], ["Deliverer"], { required: ["responseTime"] });
    const generation = generationOf(alone, "claude-opus-4-7", "Deliverer");
    assert.notEqual(status(generation), "justified_legacy", JSON.stringify(generation.successorResults));
    assert.equal(status(generation), "upgrade_pending_qualification");
    assert.ok(!claimsBasis(generation, "task_signal"));
    assert.deepEqual(notMaterial(generation).evidence.signals.map(item => [item.capability, item.reason]), [["responseTime", "speed_not_aptitude"]]);
    // Next to a material quality deficit the predecessor is justified by that quality signal only: the latency is not listed as a basis.
    const rows = [row("claude", "claude-opus-4-7", 80, [5, 25], { slug: "claude-opus-4-7-max", endToEndSeconds: 34 }),
      row("claude", S, 60, [5, 25], { slug: `${S}-max`, endToEndSeconds: 720 })];
    const both = generationOf(build(mode, rows, ["Deliverer"], { required: ["coding", "responseTime"] }), "claude-opus-4-7", "Deliverer");
    assert.equal(status(both), "justified_legacy");
    assert.deepEqual([...new Set(both.evidence.measured.map(item => item.capability))], ["coding"]);
  });
}

// Guards: a real, material advantage still justifies the older generation, exactly at the band edge, for any role band.
for (const mode of MODES) {
  test(`M5 ${mode}: a deficit beyond the role band still justifies the older generation; one inside it does not; dominance is unchanged`, () => {
    const band = nearEquivalenceBandFor("Builder");
    const at = (predecessor, successor) => build(mode, [row("claude", P, predecessor, [4, 20]), row("claude", S, successor, [4, 20])], ["Builder"],
      { required: ["coding"], ownedEvidenceStore: storeFor([P, S], ["Builder"]) });
    const over = generationOf(at(70, 70 * (1 - band) - 1), P, "Builder");
    assert.equal(status(over), "justified_legacy");
    assert.equal(over.basis, "task_signal");
    const inside = generationOf(at(70, 70 * (1 - band) + 1), P, "Builder");
    assert.equal(status(inside), "upgrade_pending_qualification");
    const level = generationOf(at(70, 70), P, "Builder");
    assert.equal(status(level), "dominated_by_verified_successor", "an equal, qualified, not dearer successor still dominates");
    assert.equal(notMaterial(level), undefined);
  });

  test(`M6 ${mode}: a materially cheaper predecessor and an owned qualified pass still justify the older generation`, () => {
    const cheap = generationOf(build(mode, [row("claude", P, 70, [3, 15]), row("claude", S, 70, [5, 25])], ["Builder"], { ownedEvidenceStore: storeFor([P, S], ["Builder"]) }), P, "Builder");
    assert.equal(status(cheap), "justified_legacy");
    assert.equal(cheap.basis, "efficiency");
    const owned = generationOf(build(mode, [row("claude", P, 70, [5, 25]), row("claude", S, 80, [5, 25])], ["Builder"], { ownedEvidenceStore: storeFor([P], ["Builder"]) }), P, "Builder");
    assert.equal(status(owned), "justified_legacy");
    assert.equal(owned.basis, "owned_aptitude");
  });
}

for (const mode of MODES) {
  test(`M7 ${mode}: a predecessor that is only marginally cheaper (2% by list price) is not justified by efficiency`, () => {
    const team = build(mode, [row("claude", P, 70, [4.9, 24.5]), row("claude", S, 70, [5, 25])], ["Builder"], { ownedEvidenceStore: storeFor([P, S], ["Builder"]) });
    const generation = generationOf(team, P, "Builder");
    assert.notEqual(status(generation), "justified_legacy");
    assert.ok(!claimsBasis(generation, "efficiency"));
    assert.deepEqual(notMaterial(generation).evidence.signals.map(item => [item.capability, item.reason]), [["listPrice", "within_role_band"]]);
  });
}
