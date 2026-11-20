/**
 * Owned-evidence competition applies the same identity rule as the generation policy (identityPermitsApproval):
 * a real-bridge pass whose served model is not confirmed as the requested one never competes for a seat.
 * Offline only; no provider calls.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createRoleAptitudeEvidenceStore, buildAttemptIdentity, identityPermitsApproval } from "../src/global/intelligence/role-aptitude-evidence.js";
import { collectOwnedEvidenceCompetitors, buildOwnedEvidenceExclusionLines, currentProbeForRole, isRoleCapabilityVerified } from "../src/global/intelligence/role-aptitude-selection.js";
import { aptitudeLookupFromStore } from "../src/global/intelligence/generation-competitiveness.js";
import { buildAiTeam, buildEfficientTeam } from "../src/global/intelligence/model-intelligence.js";
import { qualifiedRolePool } from "../src/global/team/project-strategy.js";

const ROLE = "Builder";
const probe = currentProbeForRole(ROLE);
const eligibility = { codex: { ok: true } };
const model = modelId => ({ adapterId: "codex", modelId, displayName: modelId, accessMode: "automatic", entitlement: "not_applicable", intelligenceIndex: 40, codingIndex: 70, gpqa: .6, hle: .6,
  priceInputPerMTok: 1, priceOutputPerMTok: 1 });
const confirmed = id => buildAttemptIdentity({ requestedModelId: id, provider: "codex", probeId: probe.probeId, probeVersion: probe.probeVersion, served: { servedModelId: id, identitySource: "provider_output" } });
const unconfirmed = id => buildAttemptIdentity({ requestedModelId: id, provider: "codex", probeId: probe.probeId, probeVersion: probe.probeVersion });
// A mismatch is only storable through the real multi-source path: observed models that contradict the request.
const mismatch = id => buildAttemptIdentity({ requestedModelId: id, provider: "codex", probeId: probe.probeId, probeVersion: probe.probeVersion,
  served: { servedModelId: null, identitySource: "claude_stream_multi_source", identityConfidence: "mismatch", identityReason: "model_mismatch",
    observedModels: [{ source: "init", id }, { source: "message", id: "other-model" }, { source: "modelUsage", id }] } });
const record = (store, modelId, extra = {}) => store.recordAttempt({ adapterId: "codex", modelId, accountKey: "default", role: probe.role, probeId: probe.probeId, probeVersion: probe.probeVersion,
  verdict: "pass", origin: "operational", executionKind: "real-bridge", cost: null, durationMs: 1000, validatorId: probe.validatorId, validatorVersion: probe.validatorVersion, ...extra });
const competitorsOf = (store, ids) => collectOwnedEvidenceCompetitors({ models: ids.map(model), eligibility, store, role: ROLE }).competitors.map(item => item.model.modelId);
const policyState = (store, id) => aptitudeLookupFromStore({ store })(ROLE, { adapterId: "codex", modelId: id }).state;

test("I0 fixture sanity: the identities are what the tests claim", () => {
  assert.equal(identityPermitsApproval(confirmed("m")), true);
  assert.equal(identityPermitsApproval(unconfirmed("m")), false);
  assert.equal(mismatch("m").identityConfidence, "mismatch", "the denied fixture is a real mismatch, not a downgraded unconfirmed");
  assert.equal(identityPermitsApproval(mismatch("m")), false);
  assert.equal(identityPermitsApproval(undefined), true);
});

test("I1 a real-bridge pass with a confirmed identity competes; unconfirmed and mismatched identities do not", () => {
  const store = createRoleAptitudeEvidenceStore();
  record(store, "ok", { identity: confirmed("ok") });
  record(store, "unconfirmed", { identity: unconfirmed("unconfirmed") });
  record(store, "mismatch", { identity: mismatch("mismatch") });
  assert.deepEqual(competitorsOf(store, ["ok", "unconfirmed", "mismatch"]), ["ok"]);
});

test("I2 historical rows without identity keep competing, exactly as the generation policy already reads them (no new exception)", () => {
  const store = createRoleAptitudeEvidenceStore();
  record(store, "historical");
  assert.deepEqual(competitorsOf(store, ["historical"]), ["historical"]);
  assert.equal(policyState(store, "historical"), "QUALIFIED", "the policy accepts the same historical row");
});

test("I3 a pass that is not real-bridge never competes whatever its identity", () => {
  const store = createRoleAptitudeEvidenceStore();
  record(store, "test-double", { identity: confirmed("test-double"), executionKind: "test-double" });
  record(store, "synthetic", { identity: confirmed("synthetic"), origin: "synthetic" });
  assert.deepEqual(competitorsOf(store, ["test-double", "synthetic"]), []);
});

test("I4 the competition and the generation policy agree on every identity case", () => {
  const store = createRoleAptitudeEvidenceStore();
  record(store, "ok", { identity: confirmed("ok") });
  record(store, "unconfirmed", { identity: unconfirmed("unconfirmed") });
  record(store, "mismatch", { identity: mismatch("mismatch") });
  record(store, "historical");
  const ids = ["ok", "unconfirmed", "mismatch", "historical", "never-probed"];
  const competing = new Set(competitorsOf(store, ids));
  for (const id of ids) assert.equal(competing.has(id), policyState(store, id) === "QUALIFIED", `${id}: ${policyState(store, id)}`);
});

test("I5 an unconfirmed pass no longer verifies a capability, and the exclusion line says why", () => {
  const store = createRoleAptitudeEvidenceStore();
  record(store, "unconfirmed", { identity: unconfirmed("unconfirmed") });
  record(store, "ok", { identity: confirmed("ok") });
  const unscored = id => ({ ...model(id), evidenceStatus: "unscored" });
  assert.equal(isRoleCapabilityVerified(unscored("unconfirmed"), ROLE, { store }), false);
  assert.equal(isRoleCapabilityVerified(unscored("ok"), ROLE, { store }), true);
  const lines = buildOwnedEvidenceExclusionLines({ models: [model("unconfirmed"), model("ok")], eligibility, store, role: ROLE });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /unconfirmed/);
  assert.match(lines[0], /identidad/i);
});

for (const [name, build] of [["quality", buildAiTeam], ["efficient", (models, el, reg, caps, options) => buildEfficientTeam(models, el, reg, { ...options, roleCapabilities: caps })]]) {
  test(`I6 ${name}: an unconfirmed owned pass does not displace the model that is confirmed; a confirmed one still wins the seat`, () => {
    const pool = [model("rival"), model("unconfirmed")];
    const caps = { [ROLE]: { required: ["coding"] } };
    const seatOf = store => build(pool, eligibility, null, caps, { ownedEvidenceStore: store, accountKey: "default", teamProviders: ["codex"] }).find(entry => entry.role === ROLE);
    const only = createRoleAptitudeEvidenceStore();
    record(only, "unconfirmed", { identity: unconfirmed("unconfirmed") });
    assert.notEqual(seatOf(only).decisionEvidence?.decisionType, "owned-evidence", "the unconfirmed pass does not open the owned-evidence path");
    const both = createRoleAptitudeEvidenceStore();
    record(both, "unconfirmed", { identity: unconfirmed("unconfirmed") });
    record(both, "rival", { identity: confirmed("rival") });
    const seat = seatOf(both);
    assert.equal(seat.primary.modelId, "rival");
    assert.equal(seat.decisionEvidence.decisionType, "owned-evidence");
  });
}

test("I7 qualifiedRolePool never carries an unconfirmed owned pass into a role pool as owned evidence", () => {
  const models = [model("rival"), model("unconfirmed")];
  const store = createRoleAptitudeEvidenceStore();
  record(store, "unconfirmed", { identity: unconfirmed("unconfirmed") });
  const pool = qualifiedRolePool({ role: ROLE, models, eligibility, registry: null, ownedEvidenceStore: store, accountKey: "default" });
  assert.ok(!/Evidencia propia|owned/i.test(pool.note ?? ""), pool.note);
  assert.ok(pool.pool.some(row => row.modelId === "rival"), "the other model stays in the pool");
  const withConfirmed = createRoleAptitudeEvidenceStore();
  record(withConfirmed, "unconfirmed", { identity: unconfirmed("unconfirmed") });
  record(withConfirmed, "rival", { identity: confirmed("rival") });
  const owned = qualifiedRolePool({ role: ROLE, models, eligibility, registry: null, ownedEvidenceStore: withConfirmed, accountKey: "default" });
  assert.deepEqual(owned.pool.map(row => row.modelId), ["rival"], "only the confirmed owned pass competes");
});
