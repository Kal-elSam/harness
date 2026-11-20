/**
 * Historical owned evidence without a served-model identity (rows written before identity capture) is kept for analysis but is not a
 * QUALIFIED operational proof for a new assignment, a new approval or an automatic launch. Approved teams keep their seats, models and
 * strategy file untouched; their capability may read as unverified. Access, quota and aptitude stay separate. Offline; no provider calls.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRoleAptitudeEvidenceStore, createPersistentRoleAptitudeEvidenceStore, buildAttemptIdentity, identityPermitsApproval } from "../src/global/intelligence/role-aptitude-evidence.js";
import { collectOwnedEvidenceCompetitors, currentProbeForRole, isSeatCapabilityVerified, isRoleCapabilityVerified } from "../src/global/intelligence/role-aptitude-selection.js";
import { aptitudeLookupFromStore } from "../src/global/intelligence/generation-competitiveness.js";
import { assertCompatibleProjectTeam } from "../src/global/team/project-strategy.js";
import { createConversationService } from "../src/global/team/service.js";
import { writeProjectStrategy } from "../src/global/team/project-strategy-store.js";
import { acknowledgedSeatLaunch } from "../src/global/team/launch-ledger.js";
import { writeRoutingInputCache } from "../src/global/team/routing-input-cache.js";

const ROLE = "Explorer";
const probe = currentProbeForRole(ROLE);
const eligibility = { codex: { ok: true } };
const local = { adapterId: "codex", modelId: "local", accessMode: "automatic", utility: 1, evidenceStatus: "unscored", intelligenceIndex: null };
const confirmed = id => buildAttemptIdentity({ requestedModelId: id, provider: "codex", probeId: probe.probeId, probeVersion: probe.probeVersion, served: { servedModelId: id, identitySource: "provider_output" } });
const unconfirmed = id => buildAttemptIdentity({ requestedModelId: id, provider: "codex", probeId: probe.probeId, probeVersion: probe.probeVersion });
const attempt = (modelId, extra = {}) => ({ adapterId: "codex", modelId, accountKey: "default", role: probe.role, probeId: probe.probeId, probeVersion: probe.probeVersion,
  verdict: "pass", origin: "operational", executionKind: "real-bridge", cost: null, durationMs: 1000, validatorId: probe.validatorId, validatorVersion: probe.validatorVersion, ...extra });
const storeWith = (...rows) => { const store = createRoleAptitudeEvidenceStore(); for (const row of rows) store.recordAttempt(row); return store; };
const legacyStore = () => storeWith(attempt("local"));
const confirmedStore = () => storeWith(attempt("local", { identity: confirmed("local") }));
const competes = (store, id = "local", state = eligibility) => collectOwnedEvidenceCompetitors({ models: [{ ...local, modelId: id }], eligibility: state, store, role: ROLE, accountKey: "default" }).competitors.length === 1;
const seatOf = (extra = {}) => ({ role: ROLE, model: local, assignmentSource: "recommended", ...extra });
const acknowledgedSeat = () => seatOf({ assignmentSource: "override", overrideEvidence: { capabilityAcknowledged: true, acknowledgedModel: { role: ROLE, adapterId: "codex", modelId: "local" } } });
const strategyOf = seat => ({ status: "active", approvedAt: "2026-11-01T00:00:00.000Z", profileFingerprint: "fp", roleCapabilities: { [ROLE]: { required: ["reasoning"] } }, projectTeam: [seat] });
const approve = (seat, store) => assertCompatibleProjectTeam(strategyOf(seat), [local], null, store, "default");
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");

test("L1 new assignment: a historical row without identity is kept but is not a competitor, and reads as pending (never failed)", () => {
  const store = legacyStore();
  assert.equal(competes(store), false);
  assert.ok(store.getValidatedVerdict({ adapterId: "codex", modelId: "local", accountKey: "default", role: probe.role, probeId: probe.probeId, probeVersion: probe.probeVersion }), "the row is conserved");
  assert.equal(store.listHistory({ adapterId: "codex", modelId: "local", accountKey: "default", role: probe.role, probeId: probe.probeId, probeVersion: probe.probeVersion }).length, 1);
  assert.equal(aptitudeLookupFromStore({ store })(ROLE, local).state, "PENDING_QUALIFICATION");
  const result = collectOwnedEvidenceCompetitors({ models: [local], eligibility, store, role: ROLE });
  assert.equal(result.failed.size, 0, "legacy evidence is pending, not a failure: it never blocks the public path");
  assert.equal(result.path, "public");
  assert.equal(competes(confirmedStore()), true, "a confirmed identity still qualifies");
});

test("L2 new approval: legacy evidence cannot certify an AA-unmatched seat; confirmed evidence can", () => {
  assert.throws(() => approve(seatOf(), legacyStore()), error => error.code === "capability_unverified");
  assert.throws(() => approve(seatOf(), createRoleAptitudeEvidenceStore()), error => error.code === "capability_unverified");
  assert.doesNotThrow(() => approve(seatOf(), confirmedStore()));
  // The shape persisted before executionKind existed (no adapterId, modelId or executionKind) proves neither the bridge nor the identity.
  const { adapterId, modelId, executionKind, role, ...baseline } = attempt("local");
  assert.throws(() => approve(seatOf({ decisionEvidence: { ownedEvidence: { ...baseline, cost: null } } }), createRoleAptitudeEvidenceStore()), error => error.code === "capability_unverified");
});

test("L3 an approved seat keeps its model and strategy untouched, reads as unverified and gets no capability certification", () => {
  for (const seat of [seatOf(), acknowledgedSeat()]) {
    assert.equal(isSeatCapabilityVerified(seat, local, ROLE, { store: legacyStore(), accountKey: "default" }), false, seat.assignmentSource);
    assert.equal(isSeatCapabilityVerified(seat, local, ROLE, { store: confirmedStore(), accountKey: "default" }), true, seat.assignmentSource);
  }
  // A scored model never needed an owned proof, so legacy evidence is irrelevant to it.
  assert.equal(isRoleCapabilityVerified({ ...local, evidenceStatus: "scored" }, ROLE, { store: legacyStore() }), true);
});

async function routeFor(seat, store) {
  const strategy = strategyOf(seat);
  const before = digest(strategy);
  const service = createConversationService({ homeDir: "/unused", resolveRoot: async () => "/repo", readProjectStrategy: async () => strategy, listRunRecords: async () => [], ownedEvidenceStore: store, ownedEvidenceAccountKey: "default" });
  service.snapshot = async () => ({ modelIntelligence: { eligibility, scoredAll: [local], providerCapacity: {} } });
  const route = await service.routeProjectExecution(ROLE, "/repo");
  assert.equal(digest(strategy), before, "routing never rewrites the approved strategy");
  assert.equal(strategy.projectTeam[0].model.modelId, "local", "the approved seat keeps its model");
  return route;
}

test("L4 launch cannot bypass the identity gate: legacy evidence neither routes a recommended seat nor removes the unverified marker of an acknowledged one", async () => {
  const recommended = await routeFor(seatOf(), legacyStore());
  assert.notEqual(recommended.decision, "ROUTED", JSON.stringify(recommended));
  assert.equal((await routeFor(seatOf(), confirmedStore())).decision, "ROUTED");
  const manual = await routeFor(acknowledgedSeat(), legacyStore());
  assert.equal(manual.decision, "ROUTED", "the acknowledged manual assignment is conserved");
  assert.equal(manual.capability, "unverified");
  assert.equal(manual.manualAssignment, true);
  const verified = await routeFor(acknowledgedSeat(), confirmedStore());
  assert.equal(verified.decision, "ROUTED");
  assert.notEqual(verified.capability, "unverified");
});

test("L5 the launch marker follows the persisted evidence: legacy rows keep the launch unverified, confirmed rows verify it", async t => {
  const base = await mkdtemp(join(tmpdir(), "kairo-legacy-launch-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const home = join(base, "home"), root = join(base, "repo");
  await writeProjectStrategy(home, root, strategyOf(acknowledgedSeat()));
  await writeRoutingInputCache(home, root, { generatedAt: Date.now(), models: [], unscoredModels: [{ adapterId: "codex", modelId: "local" }], eligibility, modelEntitlement: {}, providerCapacity: {}, registry: [], roles: {} });
  const persist = async (row) => { const store = await createPersistentRoleAptitudeEvidenceStore({ homeDir: home }); store.recordAttempt(row); await store.flush(); };
  const args = { role: ROLE, adapterId: "codex", modelId: "local" };
  await persist(attempt("local"));
  assert.equal(await acknowledgedSeatLaunch(home, root, args), true, "a legacy row does not verify the seat");
  await persist(attempt("local", { identity: confirmed("local"), finishedAt: new Date().toISOString() }));
  assert.equal(await acknowledgedSeatLaunch(home, root, args), false, "a confirmed pass verifies it");
});

test("L6 the competition and the generation policy agree for every kind of row, including historical ones", () => {
  const store = storeWith(attempt("confirmed", { identity: confirmed("confirmed") }), attempt("unconfirmed", { identity: unconfirmed("unconfirmed") }), attempt("legacy"),
    attempt("double", { identity: confirmed("double"), executionKind: "test-double" }));
  for (const id of ["confirmed", "unconfirmed", "legacy", "double", "never-probed"]) {
    assert.equal(competes(store, id), aptitudeLookupFromStore({ store })(ROLE, { adapterId: "codex", modelId: id }).state === "QUALIFIED", id);
  }
  assert.equal(identityPermitsApproval(undefined), true, "identityPermitsApproval itself is unchanged: the historical row is still readable as before");
});

test("L7 access, quota and aptitude stay separate", () => {
  const blocked = { codex: { ok: false, cause: "quota_exhausted" } };
  const frozen = JSON.stringify(blocked);
  assert.equal(competes(confirmedStore(), "local", blocked), false, "a confirmed pass does not override a blocked provider");
  assert.equal(JSON.stringify(blocked), frozen);
  assert.equal(competes(legacyStore(), "local", blocked), false);
  // Pending legacy aptitude does not turn into an access or quota verdict.
  assert.equal(collectOwnedEvidenceCompetitors({ models: [local], eligibility: blocked, store: legacyStore(), role: ROLE }).failed.size, 0);
});

test("L8 evidence is invalidated by a changed probe or validator, and never by age", () => {
  const store = storeWith(attempt("local", { identity: confirmed("local"), startedAt: "2020-01-01T00:00:00.000Z", finishedAt: "2020-01-01T00:00:01.000Z" }));
  assert.equal(competes(store), true, "an old confirmed row still counts: there is no TTL");
  const rotated = storeWith(attempt("local", { identity: confirmed("local"), validatorVersion: "0-old" }));
  assert.equal(competes(rotated), false, "another validator version is another contract");
  const other = storeWith(attempt("local", { identity: confirmed("local"), probeVersion: "0-old" }));
  assert.equal(competes(other), false, "another probe version is another contract");
});

// The four active strategies of the owner's home, reduced to their seat structure (role, model, source, acknowledgement, evidence status).
const STRATEGIES = JSON.parse(readFileSync(new URL("./fixtures/legacy-evidence-active-strategies.json", import.meta.url), "utf8"));
const ROWS = JSON.parse(readFileSync(new URL("./fixtures/legacy-evidence-rows.json", import.meta.url), "utf8"));
const rowsOnly = () => { const store = createRoleAptitudeEvidenceStore(); for (const row of ROWS) store.recordAttempt(row); return store; };

test("L9 the four active strategies keep every seat, and no seat is certified by a historical row", () => {
  assert.equal(STRATEGIES.length, 4);
  const legacy = rowsOnly(), empty = createRoleAptitudeEvidenceStore();
  const before = digest(STRATEGIES);
  let seats = 0;
  for (const strategy of STRATEGIES) for (const seat of strategy.seats) {
    seats += 1;
    const entry = { role: seat.role, model: { adapterId: seat.adapterId, modelId: seat.modelId }, assignmentSource: seat.assignmentSource,
      ...(seat.hasEvidenceGap ? { evidenceGap: { kind: "relative" } } : {}) };
    const model = { adapterId: seat.adapterId, modelId: seat.modelId, evidenceStatus: seat.evidenceStatus === "unscored" ? "unscored" : "scored" };
    const withRows = isSeatCapabilityVerified(entry, model, seat.role, { store: legacy, accountKey: "default" });
    const without = isSeatCapabilityVerified(entry, model, seat.role, { store: empty, accountKey: "default" });
    assert.equal(withRows, without, `${strategy.id} ${seat.role} ${seat.modelId}: a historical row changed a verification`);
  }
  assert.equal(seats, 38);
  assert.equal(digest(STRATEGIES), before, "reading never rewrites a strategy");
});

test("L10 the evidence file and the strategies are never written by any read of the policy", async t => {
  const base = await mkdtemp(join(tmpdir(), "kairo-legacy-file-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const home = join(base, "home");
  const seeded = await createPersistentRoleAptitudeEvidenceStore({ homeDir: home });
  for (const row of ROWS) seeded.recordAttempt(row);
  await seeded.flush();
  const file = join(home, ".harness", "role-aptitude-evidence.json");
  const before = await readFile(file, "utf8");
  const store = await createPersistentRoleAptitudeEvidenceStore({ homeDir: home });
  for (const row of ROWS) {
    collectOwnedEvidenceCompetitors({ models: [{ adapterId: row.adapterId, modelId: row.modelId }], eligibility: { codex: { ok: true }, claude: { ok: true } }, store, role: "Builder" });
    aptitudeLookupFromStore({ store })("Builder", { adapterId: row.adapterId, modelId: row.modelId });
  }
  await store.flush();
  assert.equal(await readFile(file, "utf8"), before);
  assert.equal(JSON.parse(before).attempts.length, 23, "all 23 historical rows are conserved");
});
