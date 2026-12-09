// T42 item 5: immutable stage-1 snapshot so stage 2 continues from the decisions and evidence that were authorized.
// Everything here uses injected fake stores, test-double adapters and scripted bridges: no provider is ever run.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm, readdir, stat, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildAptitudePlan } from "../src/global/intelligence/role-aptitude-plan.js";
import * as run from "../src/global/intelligence/role-aptitude-run.js";
import { stableDigest, evidenceReaderFromAttempts } from "../src/global/intelligence/role-aptitude-state.js";
import { createRoleAptitudeEvidenceStore } from "../src/global/intelligence/role-aptitude-evidence.js";
import { asTestDoubleInvokeAdapter } from "../src/global/intelligence/role-aptitude-runner.js";
import { buildSingleCallAuthorization } from "../src/global/intelligence/role-aptitude-authorization.js";
import { createScriptedOperationalBridge, scriptedReceiptsForClaim } from "../src/global/intelligence/role-aptitude-bridge.js";
import { listRoleAptitudeProbes } from "../src/global/intelligence/role-aptitude-probes.js";
import { harnessHomePaths } from "../src/global/paths.js";

const { buildAptitudeAuthorizationRequest, buildStage1Snapshot, verifyStage1Snapshot, createStage1SnapshotStore,
  planFromStage1Snapshot, stage1SnapshotMaterialChanges, stageOneResultsFromEvidence, executeAuthorizedAptitudeRun } = run;

const builder = listRoleAptitudeProbes().find(item => item.role === "Builder");
const price = (adapterId, modelId, cost) => ({ adapterId, modelId, costPerTask: cost, priceInputPerMTok: 1, priceOutputPerMTok: 5 });
const pool = [price("pa", "a", 1), price("pa", "near", 4), price("pb", "b", 2)];
const capability = { Builder: new Map([["pa::a", .6], ["pa::near", .61], ["pb::b", .59]]) };
const args = { probes: [builder], candidates: pool, capabilityByRole: capability, teamProviders: ["pa", "pb"] };
const keyOf = model => `${model.adapterId}::${model.modelId}`;
const row = (model, over = {}) => ({ ...model, accountKey: "default", role: "Builder", probeId: builder.probeId, probeVersion: builder.probeVersion,
  verdict: "pass", origin: "operational", executionKind: "real-bridge", validatorId: builder.validatorId, validatorVersion: builder.validatorVersion,
  startedAt: "2026-11-01T10:00:00.000Z", finishedAt: "2026-11-01T10:00:10.000Z", durationMs: 100, failedChecks: [], ...over });
const planOf = (extra = {}) => buildAptitudePlan({ ...args, ...extra });
const tempHome = async t => { const dir = await mkdtemp(join(tmpdir(), "aptitude-snapshot-")); t.after(() => rm(dir, { recursive: true, force: true })); return dir; };

test("stage-1 authorization request carries a content-addressed snapshot of the decisions and evidence being authorized", () => {
  const plan = planOf();
  assert.deepEqual(plan.roles[0].stage1.map(keyOf).sort(), ["pa::a", "pb::b"]);
  assert.deepEqual(plan.roles[0].stage2.map(item => keyOf(item.model)), ["pa::near"]);
  const request = buildAptitudeAuthorizationRequest({ plan });
  const snapshot = request.stage1Snapshot;
  assert.equal(snapshot.schema, "role-aptitude-stage1-snapshot/v1");
  assert.equal(snapshot.criteriaVersion, plan.criteriaVersion);
  assert.equal(snapshot.experimentScope, null);
  assert.equal(snapshot.planFingerprint, plan.fingerprint);
  assert.deepEqual(snapshot.stage1Calls, request.calls);
  assert.deepEqual(snapshot.stage2Decisions.map(item => [item.role, item.adapterId, item.modelId, item.reason, item.probes]),
    [["Builder", "pa", "near", "within-near-equivalence-band", [builder.probeId]]]);
  assert.deepEqual(snapshot.inputs, plan.fingerprintInputs);
  for (const key of ["candidates", "contracts", "calls"]) assert.ok(key in snapshot.inputs.roles[0], key);
  for (const key of ["explorationBudget", "limits", "evidence", "weights"]) assert.ok(key in snapshot.inputs, key);
  assert.match(snapshot.snapshotDigest, /^[0-9a-f]{64}$/);
  const { snapshotDigest, ...body } = snapshot;
  assert.equal(stableDigest(body), snapshotDigest);
  assert.equal(request.snapshotDigest, snapshotDigest, "the authorization binding carries the snapshot digest");
  assert.equal(buildAptitudeAuthorizationRequest({ plan: planOf() }).snapshotDigest, snapshotDigest, "deterministic");
  assert.notEqual(buildAptitudeAuthorizationRequest({ plan: planOf({ experimentScope: { providers: ["pa"] } }) }).snapshotDigest, snapshotDigest);
  assert.doesNotMatch(JSON.stringify(snapshot), /secret|password|bearer|apiKey|token(?!s)/i);
  // The snapshot is part of the binding hash: a request without it cannot stand in for one with it.
  assert.equal(buildAptitudeAuthorizationRequest({ plan: { ...plan, fingerprintInputs: undefined } }).snapshotDigest, undefined);
});

test("verifyStage1Snapshot rejects tampering, another schema and inputs that do not hash to the plan fingerprint", () => {
  const snapshot = buildAptitudeAuthorizationRequest({ plan: planOf() }).stage1Snapshot;
  assert.deepEqual(verifyStage1Snapshot(snapshot), { ok: true });
  const mutate = fn => { const copy = structuredClone(snapshot); fn(copy); return verifyStage1Snapshot(copy); };
  assert.equal(mutate(copy => { copy.stage1Calls[0].modelId = "other"; }).code, "digest_mismatch");
  assert.equal(mutate(copy => { copy.inputs.roles[0].candidates[0].state = "QUALIFIED"; }).code, "digest_mismatch");
  assert.equal(mutate(copy => { copy.schema = "x/v9"; }).code, "schema_mismatch");
  for (const bad of [null, "text", [], {}]) assert.equal(verifyStage1Snapshot(bad).ok, false);
  const forged = structuredClone(snapshot);
  forged.inputs.criteriaVersion = "99";
  const { snapshotDigest, ...body } = forged;
  forged.snapshotDigest = stableDigest(body);
  assert.equal(verifyStage1Snapshot(forged).code, "fingerprint_mismatch");
});

test("the snapshot store is content-addressed, write-once, read-verified and confined to its directory", async t => {
  const homeDir = await tempHome(t);
  const store = createStage1SnapshotStore({ homeDir });
  const snapshot = buildAptitudeAuthorizationRequest({ plan: planOf() }).stage1Snapshot;
  assert.deepEqual(await store.read(snapshot.snapshotDigest), { ok: false, code: "missing", detail: "no stored snapshot with this digest" });
  const first = await store.write(snapshot);
  assert.equal(first.written, true);
  assert.equal(first.path, join(dirname(harnessHomePaths(homeDir).roleAptitudeEvidencePath), "role-aptitude-snapshots", `${snapshot.snapshotDigest}.json`));
  assert.equal(((await stat(first.path)).mode & 0o222), 0, "stored read-only");
  const read = await store.read(snapshot.snapshotDigest);
  assert.equal(read.ok, true);
  assert.deepEqual(read.snapshot, snapshot);
  assert.deepEqual(await store.write(snapshot), { written: false, existed: true, path: first.path }, "identical content is not an overwrite");
  // Another content cannot take the same address: the digest binds it, and a corrupted file is refused, not replaced.
  await chmod(first.path, 0o600);
  const original = await readFile(first.path, "utf8");
  await writeFile(first.path, original.replace(/"modelId": "a"/, '"modelId": "x"'));
  await assert.rejects(store.write(snapshot), /refus|exists|differs/i);
  assert.equal((await store.read(snapshot.snapshotDigest)).code, "digest_mismatch");
  await writeFile(first.path, "{broken");
  assert.equal((await store.read(snapshot.snapshotDigest)).code, "corrupt");
  assert.equal((await readFile(first.path, "utf8")), "{broken", "never overwritten");
  for (const bad of ["../x", "short", "G".repeat(64), `${snapshot.snapshotDigest}/..`]) assert.equal((await store.read(bad)).code, "invalid_digest");
  assert.deepEqual(await readdir(dirname(first.path)), [`${snapshot.snapshotDigest}.json`]);
  await assert.rejects(store.write({ ...snapshot, snapshotDigest: "0".repeat(64) }), /digest/i);
});

function runFixture({ order, writeFails = false } = {}) {
  const plan = planOf({ candidates: [price("codex", "a", 1)], teamProviders: ["codex"], capabilityByRole: { Builder: new Map([["codex::a", .6]]) } });
  const request = buildAptitudeAuthorizationRequest({ plan });
  const grant = buildSingleCallAuthorization({ provider: "codex", modelId: "a", accountKey: "test", roles: ["Builder"], maxCalls: request.maxCalls, absoluteTimeoutMs: 1000, maxOutputBytes: 1000 });
  const written = [];
  const snapshotStore = { write: async snapshot => { order?.push("snapshot"); if (writeFails) throw new Error("disk full"); written.push(snapshot); return { written: true }; } };
  const invokeAdapter = asTestDoubleInvokeAdapter(() => { order?.push("call"); return { structured: {}, tokenUsage: { total: 1 } }; });
  return { plan, request, written, args: { plan, authorization: { ...request, grants: [grant] }, invokeAdapter, evidenceStore: createRoleAptitudeEvidenceStore(),
    bridge: createScriptedOperationalBridge(scriptedReceiptsForClaim(grant)), snapshotStore } };
}

test("an authorized stage-1 run persists the snapshot before its first call and reports its digest", async () => {
  const order = [];
  const f = runFixture({ order });
  const report = await executeAuthorizedAptitudeRun(f.args);
  assert.deepEqual(order.slice(0, 2), ["snapshot", "call"]);
  assert.equal(f.written.length, 1);
  assert.equal(f.written[0].snapshotDigest, f.request.snapshotDigest);
  assert.equal(report.snapshotDigest, f.request.snapshotDigest);
});

test("a plan with a snapshot binding refuses to run without a snapshot store or when the write fails, before any call", async () => {
  for (const [name, mutate, expected] of [
    ["no store", f => { delete f.args.snapshotStore; }, /snapshot store required/],
    ["write fails", () => {}, /snapshot could not be persisted.*disk full/]
  ]) {
    const order = [];
    const f = runFixture({ order, writeFails: name === "write fails" });
    mutate(f);
    await assert.rejects(executeAuthorizedAptitudeRun(f.args), expected, name);
    assert.deepEqual(order.filter(item => item === "call"), [], name);
  }
});

test("stage 2 is derived from the stored snapshot, never from a replan, and never reselects stage-1 members", () => {
  const plan = planOf();
  const snapshot = buildAptitudeAuthorizationRequest({ plan }).stage1Snapshot;
  const stage1 = plan.roles[0].stage1;
  const store = createRoleAptitudeEvidenceStore();
  for (const model of stage1) store.recordAttempt(row(model, { verdict: model.adapterId === "pa" ? "pass" : "fail" }));
  // Replanning after the new evidence is a different plan: the stage-1 group moves on.
  const replanned = planOf({ evidence: evidenceReaderFromAttempts(stage1.map(model => row(model, { verdict: model.adapterId === "pa" ? "pass" : "fail" }))) });
  assert.notEqual(replanned.fingerprint, plan.fingerprint);
  assert.notDeepEqual(replanned.roles[0].stage1.map(keyOf).sort(), stage1.map(keyOf).sort());
  assert.throws(() => buildAptitudeAuthorizationRequest({ plan: replanned, stage: 2, stageOneResults: stageOneResultsFromEvidence(replanned, store) }), /authorization refused/);
  // From the snapshot, stage 2 is exactly the snapshot's second-stage decision.
  const derived = planFromStage1Snapshot(snapshot);
  const results = stageOneResultsFromEvidence(derived, store);
  assert.deepEqual(results.map(item => [item.provider, item.modelId, item.verdict]).sort(), [["pa", "a", "pass"], ["pb", "b", "fail"]]);
  const request = buildAptitudeAuthorizationRequest({ plan: derived, stage: 2, stageOneResults: results });
  assert.equal(request.stage, 2);
  assert.deepEqual(request.calls.map(call => `${call.provider}::${call.modelId}`), ["pa::near"]);
  assert.equal(request.snapshotDigest, snapshot.snapshotDigest);
  assert.equal(request.stage1Snapshot, undefined, "stage 2 refers to the stored snapshot by digest only");
  const stage1Keys = new Set(stage1.map(keyOf));
  assert.ok(request.calls.every(call => !stage1Keys.has(`${call.provider}::${call.modelId}`)));
  // A fallback member is dropped when some stage-1 model passed, exactly as before.
  assert.ok(derived.roles[0].stage2.every(item => item.reason !== undefined));
});

test("a snapshot whose second stage overlaps its first stage is refused", () => {
  const snapshot = buildAptitudeAuthorizationRequest({ plan: planOf() }).stage1Snapshot;
  const forged = structuredClone(snapshot);
  forged.stage2Decisions[0] = { ...forged.stage2Decisions[0], adapterId: "pa", modelId: "a" };
  forged.inputs.roles[0].calls.stage2[0] = { ...forged.inputs.roles[0].calls.stage2[0], key: "pa::a", adapterId: "pa", modelId: "a" };
  assert.throws(() => planFromStage1Snapshot(forged), /reselect|overlap/i);
});

test("material change detection: contracts, candidate set, scope, limits, budget, criteria, aliases and providers; not quota, cost or evidence", () => {
  const plan = planOf({ evidence: evidenceReaderFromAttempts([]) });
  const snapshot = buildAptitudeAuthorizationRequest({ plan }).stage1Snapshot;
  assert.deepEqual(stage1SnapshotMaterialChanges(snapshot, plan), []);
  // Not material: evidence of the stage-1 run itself, quota and cost drift.
  const evidence = evidenceReaderFromAttempts(plan.roles[0].stage1.map(model => row(model)));
  const drift = planOf({ evidence, providerCapacity: { pa: { quotaRemainingPercent: 3, quotaPaceFactor: .1 } },
    candidates: pool.map(model => ({ ...model, costPerTask: model.costPerTask * 3 })) });
  assert.deepEqual(stage1SnapshotMaterialChanges(snapshot, drift), []);
  const changed = fn => { const copy = structuredClone(plan); fn(copy.fingerprintInputs); return stage1SnapshotMaterialChanges(snapshot, copy); };
  assert.deepEqual(changed(value => { value.criteriaVersion = "2"; }), ["criteriaVersion"]);
  assert.deepEqual(changed(value => { value.weights.cheapness = .5; }), ["weights"]);
  assert.deepEqual(changed(value => { value.experimentScope = { providers: ["pa"], persisted: false }; }), ["experimentScope"]);
  assert.deepEqual(changed(value => { value.limits.absoluteTimeoutMs.enforced = false; }), ["limits"]);
  assert.deepEqual(changed(value => { value.explorationBudget.maxConsideredPerRole = 3; }), ["explorationBudget"]);
  assert.deepEqual(changed(value => { value.aliasTable = "0".repeat(64); }), ["aliasTable"]);
  assert.deepEqual(changed(value => { value.teamProviders = ["pa"]; }), ["teamProviders"]);
  assert.deepEqual(changed(value => { value.evidence.accountKey = "other"; }), ["evidenceAccount"]);
  assert.deepEqual(changed(value => { value.roles[0].contracts[0].contractDigest = "0".repeat(64); }), ["roleContracts"]);
  assert.deepEqual(changed(value => { value.roles[0].candidates.push({ key: "pc::new" }); }), ["candidateSet"]);
  assert.deepEqual(changed(value => { value.roles.pop(); }), ["roleSet"]);
  assert.deepEqual(stage1SnapshotMaterialChanges(snapshot, planOf({ evidence: evidenceReaderFromAttempts([]), candidates: [...pool, price("pc", "new", 1)], teamProviders: ["pa", "pb", "pc"] })).sort(), ["candidateSet", "teamProviders"]);
});
