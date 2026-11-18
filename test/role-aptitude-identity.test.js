/**
 * New aptitude evidence rows carry the model identity that was requested and, only when the provider confirms it,
 * the model that was served. Offline fakes only; no real provider call, no network.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { harnessHomePaths, runPaths } from "../src/global/paths.js";
import { buildSingleCallAuthorization } from "../src/global/intelligence/role-aptitude-authorization.js";
import { createScriptedOperationalBridge, scriptedReceiptsForClaim } from "../src/global/intelligence/role-aptitude-bridge.js";
import {
  buildAttemptIdentity, createPersistentRoleAptitudeEvidenceStore, createRoleAptitudeEvidenceStore, readEvidenceFile
} from "../src/global/intelligence/role-aptitude-evidence.js";
import { asRealBridgeInvokeAdapter, runOperationalProbe, runSyntheticProbe } from "../src/global/intelligence/role-aptitude-runner.js";
import { resolveStageTwo, stageOneResultsFromEvidence } from "../src/global/intelligence/role-aptitude-run.js";
import { createRunInvokeAdapter } from "../src/global/intelligence/role-aptitude-invoke.js";
import { aptitudeStateOf, evidenceReaderFromAttempts } from "../src/global/intelligence/role-aptitude-state.js";
import { getRoleAptitudeProbe, materializeProbeWorkspace } from "../src/global/intelligence/role-aptitude-probes.js";

const PROBE_ID = "explorer.find-symbol-v1";
const probe = getRoleAptitudeProbe(PROBE_ID);
const FIELDS = ["requestedModelId", "servedModelId", "identitySource", "identityConfidence", "provider", "adapterVersion", "probeId", "probeVersion"];
const candidate = { adapterId: "codex", modelId: "gpt-ops" };

const grant = (overrides = {}) => buildSingleCallAuthorization({
  provider: "codex", modelId: "gpt-ops", accountKey: "acct-a", roles: [probe.role],
  absoluteTimeoutMs: 5_000, maxOutputBytes: 64_000, ...overrides
});
const PASS = {
  structured: {
    definitionPath: "src/compute-total.js",
    emptyArrayBehavior: "throws TypeError (Reduce of empty array with no initial value)",
    citations: [{ path: "src/compute-total.js", line: 6 }]
  },
  cost: null
};

async function runOps({ adapter, store = createRoleAptitudeEvidenceStore(), authorization = grant() }) {
  const outcome = await runOperationalProbe({
    probeId: PROBE_ID, authorization, store, invokeAdapter: adapter,
    bridge: createScriptedOperationalBridge(scriptedReceiptsForClaim(authorization))
  });
  return { outcome, store };
}

const stateOfRow = (row, extra = {}) => aptitudeStateOf({
  candidate, role: probe.role, probe,
  evidence: evidenceReaderFromAttempts([row], { accountKey: "acct-a" }), ...extra
});

test("a new real-bridge row stores the exact identity fields when the provider confirms the served model", async () => {
  const adapter = asRealBridgeInvokeAdapter(async () => ({ ...PASS, servedModel: { servedModelId: "gpt-ops", identitySource: "provider_output" } }), { adapterVersion: "fake-adapter/7" });
  const { outcome } = await runOps({ adapter });
  assert.equal(outcome.verdict, "pass");
  assert.deepEqual(outcome.attempt.identity, {
    requestedModelId: "gpt-ops", servedModelId: "gpt-ops", identitySource: "provider_output", identityConfidence: "confirmed",
    provider: "codex", adapterVersion: "fake-adapter/7", probeId: PROBE_ID, probeVersion: probe.probeVersion
  });
  assert.deepEqual(Object.keys(outcome.attempt.identity).sort(), [...FIELDS].sort());
});

test("without a reliable confirmation servedModelId is null and the requested id is never copied into it", async () => {
  const { outcome } = await runOps({ adapter: asRealBridgeInvokeAdapter(async () => PASS) });
  assert.equal(outcome.attempt.identity.requestedModelId, "gpt-ops");
  assert.equal(outcome.attempt.identity.servedModelId, null);
  assert.equal(outcome.attempt.identity.identitySource, "none");
  assert.equal(outcome.attempt.identity.identityConfidence, "unconfirmed");
  assert.equal(outcome.attempt.identity.adapterVersion, null);
  assert.equal(outcome.attempt.identity.provider, "codex");
});

test("a served model without a recognised source or with an empty id is not a confirmation", () => {
  const base = { requestedModelId: "m", provider: "p", adapterVersion: "1", probeId: "x", probeVersion: "1" };
  for (const served of [{ servedModelId: "m" }, { servedModelId: "m", identitySource: "guess" }, { servedModelId: "  ", identitySource: "provider_output" },
    { servedModelId: 7, identitySource: "provider_output" }, { identitySource: "provider_output" }, null, undefined, "m"]) {
    const identity = buildAttemptIdentity({ ...base, served });
    assert.equal(identity.servedModelId, null, JSON.stringify(served));
    assert.equal(identity.identityConfidence, "unconfirmed");
    assert.equal(identity.identitySource, "none");
  }
});

test("a confirmed served id different from the requested id is recorded, never hidden or normalized", async () => {
  const adapter = asRealBridgeInvokeAdapter(async () => ({ ...PASS, servedModel: { servedModelId: "gpt-ops-mini", identitySource: "provider_output" } }));
  const { outcome } = await runOps({ adapter });
  assert.equal(outcome.attempt.modelId, "gpt-ops");
  assert.equal(outcome.attempt.identity.requestedModelId, "gpt-ops");
  assert.equal(outcome.attempt.identity.servedModelId, "gpt-ops-mini");
  const state = stateOfRow(outcome.attempt);
  assert.equal(state.state, "PENDING_QUALIFICATION");
  assert.equal(state.reason, "identity_mismatch");
});

test("a real-bridge pass with an unconfirmed identity is persisted but never QUALIFIED", async () => {
  const { outcome } = await runOps({ adapter: asRealBridgeInvokeAdapter(async () => PASS) });
  assert.equal(outcome.attempt.verdict, "pass");
  const state = stateOfRow(outcome.attempt);
  assert.equal(state.state, "PENDING_QUALIFICATION");
  assert.equal(state.reason, "identity_unconfirmed");
  const confirmed = await runOps({ adapter: asRealBridgeInvokeAdapter(async () => ({ ...PASS, servedModel: { servedModelId: "gpt-ops", identitySource: "provider_output" } })) });
  assert.equal(stateOfRow(confirmed.outcome.attempt).state, "QUALIFIED");
});

test("a timed out attempt keeps its evidence with the requested identity and does not qualify", async () => {
  const adapter = asRealBridgeInvokeAdapter(ctx => new Promise((_, reject) => ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason))));
  const { outcome, store } = await runOps({ adapter, authorization: grant({ absoluteTimeoutMs: 50 }) });
  assert.equal(outcome.verdict, "error");
  assert.equal(outcome.errorKind, "timeout");
  const rows = store.listHistory({ ...candidate, accountKey: "acct-a", role: probe.role, probeId: PROBE_ID, probeVersion: probe.probeVersion });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].identity.servedModelId, null);
  assert.equal(rows[0].identity.requestedModelId, "gpt-ops");
  const state = stateOfRow(rows[0]);
  assert.notEqual(state.state, "QUALIFIED");
  assert.equal(state.reason, "timeout");
});

test("a truncated transcript is persisted as an error attempt and does not qualify", async t => {
  const homeDir = mkdtempSync(join(tmpdir(), "identity-trunc-"));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const adapter = createRunInvokeAdapter({ homeDir, materializeWorkspace: id => { const w = materializeProbeWorkspace(id); t.after(w.dispose); return w; },
    startRun: async () => {
      const { transcriptPath } = runPaths(homeDir, "trunc-run");
      mkdirSync(dirname(transcriptPath), { recursive: true });
      writeFileSync(transcriptPath, JSON.stringify({ type: "run.transcript", data: { result: "x".repeat(5_000) } }) + "\n");
      return { runId: "trunc-run", completion: Promise.resolve({ state: "completed", tokenUsage: { total: 1 }, startedAt: "2026-10-19T00:00:00Z", completedAt: "2026-10-19T00:00:01Z" }) };
    } });
  const { outcome } = await runOps({ adapter, authorization: grant({ maxOutputBytes: 1_000 }) });
  assert.equal(outcome.verdict, "error");
  assert.equal(outcome.attempt.verdict, "error");
  assert.equal(outcome.attempt.identity.servedModelId, null);
  assert.equal(outcome.attempt.identity.adapterVersion, adapter.adapterVersion);
  assert.match(adapter.adapterVersion, /\S/);
  assert.notEqual(stateOfRow(outcome.attempt).state, "QUALIFIED");
});

async function invokeWithEvents(t, { adapterId, events }) {
  const homeDir = mkdtempSync(join(tmpdir(), "identity-events-"));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const adapter = createRunInvokeAdapter({ homeDir, teamProviders: [adapterId], materializeWorkspace: id => { const w = materializeProbeWorkspace(id); t.after(w.dispose); return w; },
    startRun: async () => {
      const paths = runPaths(homeDir, "events-run");
      mkdirSync(dirname(paths.transcriptPath), { recursive: true });
      writeFileSync(paths.transcriptPath, JSON.stringify({ type: "run.transcript", data: { result: "```json\n" + JSON.stringify(PASS) + "\n```" } }) + "\n");
      writeFileSync(paths.eventsPath, events.map(event => JSON.stringify(event)).join("\n") + "\n");
      return { runId: "events-run", completion: Promise.resolve({ state: "completed", tokenUsage: { total: 1 }, startedAt: "2026-10-19T00:00:00Z", completedAt: "2026-10-19T00:00:01Z" }) };
    } });
  return adapter({ probe, identity: { adapterId, modelId: "requested-id" }, limits: { absoluteTimeoutMs: 1000, maxOutputBytes: 4000 } });
}

test("the Claude system init event is the only served-model source the invoke adapter reads", async t => {
  const init = { type: "agent.system", source: "claude", data: { subtype: "init", model: "claude-served-1" } };
  const claude = await invokeWithEvents(t, { adapterId: "claude", events: [init] });
  assert.deepEqual(claude.servedModel, { servedModelId: "claude-served-1", identitySource: "provider_output" });
  const noInit = await invokeWithEvents(t, { adapterId: "claude", events: [{ type: "agent.assistant", source: "claude", data: { model: "claude-served-1" } }] });
  assert.equal(noInit.servedModel ?? null, null);
  // Codex exec --json exposes no served model: even an event that mentions one is not trusted.
  const codex = await invokeWithEvents(t, { adapterId: "codex", events: [{ type: "agent.system", source: "codex", data: { subtype: "init", model: "gpt-served" } }] });
  assert.equal(codex.servedModel ?? null, null);
});

test("synthetic runner rows carry an unconfirmed identity", async () => {
  const store = createRoleAptitudeEvidenceStore();
  const result = await runSyntheticProbe({ probeId: PROBE_ID, identity: { adapterId: "synthetic", modelId: "fake" }, store, execute: async () => PASS });
  assert.equal(result.attempt.identity.requestedModelId, "fake");
  assert.equal(result.attempt.identity.servedModelId, null);
  assert.equal(result.attempt.identity.identityConfidence, "unconfirmed");
});

test("identity round-trips through the persistent store and historical rows get no identity", async t => {
  const homeDir = mkdtempSync(join(tmpdir(), "identity-store-"));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const path = harnessHomePaths(homeDir).roleAptitudeEvidencePath;
  const historical = {
    adapterId: "codex", modelId: "gpt-old", accountKey: "default", role: probe.role, probeId: PROBE_ID, probeVersion: probe.probeVersion,
    verdict: "pass", origin: "operational", executionKind: "real-bridge", startedAt: "2026-10-20T17:00:00.000Z",
    finishedAt: "2026-10-20T17:00:17.000Z", durationMs: 1, cost: null, failedChecks: [], validatorId: probe.validatorId, validatorVersion: probe.validatorVersion
  };
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ schemaVersion: 1, attempts: [historical] }));
  const before = readFileSync(path, "utf8");

  const read = await readEvidenceFile(path);
  assert.equal(read.ok, true);
  assert.equal(Object.hasOwn(read.attempts[0], "identity"), false);

  const store = await createPersistentRoleAptitudeEvidenceStore({ homeDir });
  assert.equal(Object.hasOwn(store.listHistory({ ...candidate, modelId: "gpt-old", role: probe.role, probeId: PROBE_ID, probeVersion: probe.probeVersion })[0], "identity"), false);
  const identity = buildAttemptIdentity({ requestedModelId: "gpt-new", provider: "codex", adapterVersion: "a/1", probeId: PROBE_ID, probeVersion: probe.probeVersion,
    served: { servedModelId: "gpt-new", identitySource: "provider_output" } });
  store.recordAttempt({ ...historical, modelId: "gpt-new", identity });
  await store.flush();
  const after = JSON.parse(readFileSync(path, "utf8")).attempts;
  assert.equal(after.length, 2);
  // The store's normalization on rewrite (pre-existing) adds tokens:null; every stored field survives and no identity is added.
  assert.deepEqual({ ...after[0], tokens: undefined }, { ...JSON.parse(before).attempts[0], tokens: undefined });
  assert.equal(Object.hasOwn(after[0], "identity"), false);
  assert.deepEqual(after[1].identity, identity);
});

test("a row whose identity is malformed or contradictory is refused on write and on read", async t => {
  const store = createRoleAptitudeEvidenceStore();
  const row = { adapterId: "codex", modelId: "m", role: probe.role, probeId: PROBE_ID, probeVersion: "1", verdict: "pass" };
  const good = buildAttemptIdentity({ requestedModelId: "m", provider: "codex", adapterVersion: null, probeId: PROBE_ID, probeVersion: "1", served: null });
  for (const bad of [
    "confirmed", { ...good, identityConfidence: "maybe" }, { ...good, servedModelId: "m" }, { ...good, identityConfidence: "confirmed" },
    { ...good, identitySource: "guess" }, { ...good, requestedModelId: "" }, { ...good, provider: 3 }
  ]) assert.throws(() => store.recordAttempt({ ...row, identity: bad }), /identity/, JSON.stringify(bad));
  assert.doesNotThrow(() => store.recordAttempt({ ...row, identity: good }));

  const homeDir = mkdtempSync(join(tmpdir(), "identity-bad-"));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const path = join(homeDir, "evidence.json");
  writeFileSync(path, JSON.stringify({ schemaVersion: 1, attempts: [{ ...row, accountKey: "default", identity: { ...good, servedModelId: "m" } }] }));
  const read = await readEvidenceFile(path);
  assert.equal(read.ok, false);
  assert.equal(read.code, "schema_mismatch");
});

test("historical rows keep their state and evidence digest; identity fields never act as alias or equivalence", () => {
  const historical = {
    adapterId: "codex", modelId: "gpt-ops", accountKey: "acct-a", role: probe.role, probeId: PROBE_ID, probeVersion: probe.probeVersion,
    verdict: "pass", origin: "operational", executionKind: "real-bridge", validatorId: probe.validatorId, validatorVersion: probe.validatorVersion,
    finishedAt: "2026-10-20T17:00:17.000Z", durationMs: 5
  };
  const result = stateOfRow(historical);
  assert.equal(result.state, "QUALIFIED");
  assert.equal(result.reason, "validated_pass_current_contract");
  assert.equal(Object.hasOwn(result.detail, "identity"), false);
  // A row served by another model id is never counted for the requested model by identity alone.
  const other = { ...historical, modelId: "gpt-other" };
  const reader = evidenceReaderFromAttempts([{ ...other, identity: buildAttemptIdentity({ requestedModelId: "gpt-other", provider: "codex", adapterVersion: null, probeId: PROBE_ID,
    probeVersion: probe.probeVersion, served: { servedModelId: "gpt-ops", identitySource: "provider_output" } }) }], { accountKey: "acct-a" });
  assert.equal(aptitudeStateOf({ candidate, role: probe.role, probe, evidence: reader }).state, "PENDING_QUALIFICATION");
  assert.equal(aptitudeStateOf({ candidate, role: probe.role, probe, evidence: reader }).reason, "no_evidence");
});

test("an unconfirmed-identity fail is still NOT_QUALIFIED evidence and a pass is never inferred from it", () => {
  const identity = buildAttemptIdentity({ requestedModelId: "gpt-ops", provider: "codex", adapterVersion: null, probeId: PROBE_ID, probeVersion: probe.probeVersion, served: null });
  const failing = { adapterId: "codex", modelId: "gpt-ops", accountKey: "acct-a", role: probe.role, probeId: PROBE_ID, probeVersion: probe.probeVersion,
    verdict: "fail", origin: "operational", executionKind: "real-bridge", validatorId: probe.validatorId, validatorVersion: probe.validatorVersion, identity };
  assert.equal(stateOfRow(failing).state, "NOT_QUALIFIED");
});

test("a stage-1 pass without a confirmed served model does not drop the fallback candidate", async () => {
  const plan = { roles: [{ role: probe.role, stage1: [candidate], stage2: [{ model: { adapterId: "claude", modelId: "fallback" }, reason: "fallback-if-stage1-fails" }] }] };
  const row = { role: probe.role, provider: "codex", modelId: "gpt-ops", probeId: PROBE_ID, verdict: "pass" };
  assert.equal(resolveStageTwo(plan, [row]).roles[0].stage2.length, 0, "historical shape: a pass still drops the fallback");
  assert.equal(resolveStageTwo(plan, [{ ...row, identityConfirmed: false }]).roles[0].stage2.length, 1);

  const { outcome, store } = await runOps({ adapter: asRealBridgeInvokeAdapter(async () => PASS) });
  const entry = { role: probe.role, stage1: [candidate], probes: [PROBE_ID] };
  const fromEvidence = stageOneResultsFromEvidence({ roles: [entry] }, store, { accountKey: "acct-a" });
  assert.equal(outcome.attempt.verdict, "pass");
  assert.equal(fromEvidence.length, 1);
  assert.equal(fromEvidence[0].verdict, "pass");
  assert.equal(fromEvidence[0].identityConfirmed, false);
});
