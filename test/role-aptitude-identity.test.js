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
  buildAttemptIdentity, createPersistentRoleAptitudeEvidenceStore, createRoleAptitudeEvidenceStore, identityPermitsApproval, readEvidenceFile
} from "../src/global/intelligence/role-aptitude-evidence.js";
import { asRealBridgeInvokeAdapter, runOperationalProbe, runSyntheticProbe } from "../src/global/intelligence/role-aptitude-runner.js";
import { resolveStageTwo, stageOneResultsFromEvidence, buildAptitudeAuthorizationRequest, executeAuthorizedAptitudeRun } from "../src/global/intelligence/role-aptitude-run.js";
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

async function invokeWithEvents(t, { adapterId, events, modelId = "requested-id" }) {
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
  return adapter({ probe, identity: { adapterId, modelId }, limits: { absoluteTimeoutMs: 1000, maxOutputBytes: 4000 } });
}

test("the Claude init event alone is never a confirmation; the three client-reported sources are read from the run events", async t => {
  const init = { type: "agent.system", source: "claude", data: { subtype: "init", model: "claude-served-1" } };
  const initOnly = await invokeWithEvents(t, { adapterId: "claude", events: [init], modelId: "claude-served-1" });
  assert.equal(initOnly.servedModel.identityConfidence, "unconfirmed");
  assert.equal(initOnly.servedModel.servedModelId, null);
  assert.equal(initOnly.servedModel.identityReason, "no_result_event");
  const full = await invokeWithEvents(t, { adapterId: "claude", modelId: "claude-served-1", events: [init,
    { type: "agent.assistant", source: "claude", data: { message: { model: "claude-served-1-20251001" } } },
    { type: "agent.result", source: "claude", data: { subtype: "success", is_error: false, modelUsage: { "claude-served-1": { inputTokens: 1, outputTokens: 2 } } } }] });
  assert.equal(full.servedModel.identityConfidence, "confirmed");
  assert.equal(full.servedModel.servedModelId, "claude-served-1");
  assert.equal(full.servedModel.identitySource, "claude_stream_multi_source");
  // An alias request (the probe's own request id here) is never confirmed.
  const alias = await invokeWithEvents(t, { adapterId: "claude", events: [init] });
  assert.equal(alias.servedModel.identityReason, "alias_requested");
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

// ---- sessionRef: private traceability of the provider session; never identity evidence ----
const THREAD = "0196a4c2-7b1e-7c3a-9d2f-4e5a6b7c8d9e";
const LINK = { runId: "run_abc_123", threadId: THREAD, threadIdState: "captured", providerCliVersion: "0.170.0", providerCliVersionSource: "probe" };
const identityBase = { requestedModelId: "gpt-ops", provider: "codex", adapterVersion: "a/1", probeId: PROBE_ID, probeVersion: probe.probeVersion };

test("buildAttemptIdentity adds a canonical sessionRef only for a valid link and never touches the identity fields", () => {
  const plain = buildAttemptIdentity(identityBase);
  assert.equal(Object.hasOwn(plain, "sessionRef"), false);
  const withRef = buildAttemptIdentity({ ...identityBase, sessionRef: LINK });
  assert.deepEqual(withRef.sessionRef, { adapterId: "codex", ...LINK });
  const { sessionRef, ...rest } = withRef;
  assert.deepEqual(rest, plain, "every other identity field is identical with and without sessionRef");
  for (const bad of [{ ...LINK, threadId: "not-a-uuid" }, { ...LINK, extra: 1 }, { ...LINK, runId: "../escape" }, { ...LINK, runId: "" }, "x", [], 7])
    assert.equal(Object.hasOwn(buildAttemptIdentity({ ...identityBase, sessionRef: bad }), "sessionRef"), false, JSON.stringify(bad));
  const none = buildAttemptIdentity({ ...identityBase, sessionRef: { ...LINK, threadId: null, threadIdState: "conflict" } });
  assert.equal(none.sessionRef.threadId, null);
  assert.equal(none.sessionRef.threadIdState, "conflict");
});

test("the store refuses a malformed sessionRef on write and on read, and keeps a valid one", async t => {
  const store = createRoleAptitudeEvidenceStore();
  const row = { adapterId: "codex", modelId: "gpt-ops", role: probe.role, probeId: PROBE_ID, probeVersion: probe.probeVersion, verdict: "pass" };
  const good = buildAttemptIdentity({ ...identityBase, sessionRef: LINK });
  assert.doesNotThrow(() => store.recordAttempt({ ...row, identity: good }));
  const ref = good.sessionRef;
  for (const bad of [{ ...ref, extra: "x" }, { ...ref, threadId: "bad" }, { ...ref, threadIdState: "other" }, { ...ref, threadId: null }, { ...ref, adapterId: "" },
    { ...ref, runId: "a b" }, { ...ref, providerCliVersion: "v".repeat(80) }, { ...ref, providerCliVersionSource: null }, null, "str", []])
    assert.throws(() => store.recordAttempt({ ...row, identity: { ...good, sessionRef: bad } }), /identity \(sessionRef/, JSON.stringify(bad));
  const homeDir = mkdtempSync(join(tmpdir(), "identity-session-"));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const path = join(homeDir, "evidence.json");
  writeFileSync(path, JSON.stringify({ schemaVersion: 1, attempts: [{ ...row, accountKey: "default", identity: { ...good, sessionRef: { ...ref, threadId: "bad" } } }] }));
  const read = await readEvidenceFile(path);
  assert.equal(read.ok, false);
  assert.equal(read.code, "schema_mismatch");
  writeFileSync(path, JSON.stringify({ schemaVersion: 1, attempts: [{ ...row, accountKey: "default", identity: good }] }));
  const ok = await readEvidenceFile(path);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.attempts[0].identity.sessionRef, ref);
});

test("a historical row is read without a sessionRef; reading never synthesizes one", async t => {
  const homeDir = mkdtempSync(join(tmpdir(), "identity-session-hist-"));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const path = join(homeDir, "evidence.json");
  const historical = { adapterId: "codex", modelId: "gpt-old", accountKey: "default", role: probe.role, probeId: PROBE_ID, probeVersion: probe.probeVersion, verdict: "pass", origin: "operational",
    executionKind: "real-bridge", startedAt: "x", finishedAt: "y", durationMs: 1, cost: null, failedChecks: [], validatorId: probe.validatorId, validatorVersion: probe.validatorVersion,
    identity: buildAttemptIdentity({ ...identityBase, requestedModelId: "gpt-old" }) };
  writeFileSync(path, JSON.stringify({ schemaVersion: 1, attempts: [{ ...historical, identity: undefined }, historical] }));
  const read = await readEvidenceFile(path);
  assert.equal(read.ok, true);
  assert.equal(Object.hasOwn(read.attempts[0], "identity"), false);
  assert.equal(Object.hasOwn(read.attempts[1].identity, "sessionRef"), false);
});

test("invariant: a sessionRef never changes confidence, approval, state or planner output (a thread id is not served-model evidence)", () => {
  const confirmedOps = buildAttemptIdentity({ ...identityBase, served: { servedModelId: "gpt-ops", identitySource: "provider_output" } });
  for (const served of [null, { servedModelId: "gpt-ops", identitySource: "provider_output" }, { servedModelId: "gpt-other", identitySource: "provider_output" }]) {
    const plain = buildAttemptIdentity({ ...identityBase, served });
    for (const link of [LINK, { ...LINK, threadId: null, threadIdState: "invalid" }]) {
      const withRef = buildAttemptIdentity({ ...identityBase, served, sessionRef: link });
      assert.equal(withRef.identityConfidence, plain.identityConfidence);
      assert.equal(withRef.servedModelId, plain.servedModelId);
      assert.equal(withRef.identitySource, plain.identitySource);
      assert.equal(identityPermitsApproval(withRef), identityPermitsApproval(plain));
      const rowOf = identity => ({ adapterId: "codex", modelId: "gpt-ops", accountKey: "acct-a", role: probe.role, probeId: PROBE_ID, probeVersion: probe.probeVersion, verdict: "pass", origin: "operational",
        executionKind: "real-bridge", validatorId: probe.validatorId, validatorVersion: probe.validatorVersion, finishedAt: "2026-11-19T00:00:00.000Z", durationMs: 5, identity });
      assert.deepEqual(stateOfRow(rowOf(withRef)), stateOfRow(rowOf(plain)), "aptitude state, reason and evidence digest are identical");
    }
  }
  assert.equal(stateOfRow({ adapterId: "codex", modelId: "gpt-ops", accountKey: "acct-a", role: probe.role, probeId: PROBE_ID, probeVersion: probe.probeVersion, verdict: "pass", origin: "operational",
    executionKind: "real-bridge", validatorId: probe.validatorId, validatorVersion: probe.validatorVersion, identity: { ...confirmedOps, sessionRef: { adapterId: "codex", ...LINK } } }).state, "QUALIFIED");
});

test("the runner records the adapter's sessionRef on success, on an adapter error and on timeout, and drops an invalid one without losing the attempt", async () => {
  const ok = await runOps({ adapter: asRealBridgeInvokeAdapter(async () => ({ ...PASS, sessionRef: LINK })) });
  assert.deepEqual(ok.outcome.attempt.identity.sessionRef, { adapterId: "codex", ...LINK });
  assert.equal(ok.outcome.attempt.identity.servedModelId, null, "a session link is never a served model");
  assert.equal(ok.outcome.attempt.identity.identityConfidence, "unconfirmed");
  const failed = await runOps({ adapter: asRealBridgeInvokeAdapter(async () => ({ errorKind: "run_failed", error: "exit 1", sessionRef: LINK })) });
  assert.equal(failed.outcome.verdict, "error");
  assert.deepEqual(failed.outcome.attempt.identity.sessionRef, { adapterId: "codex", ...LINK });
  const timedOut = await runOps({ authorization: grant({ absoluteTimeoutMs: 50 }),
    adapter: asRealBridgeInvokeAdapter(ctx => new Promise(resolve => ctx.signal.addEventListener("abort", () => resolve({ errorKind: "timeout", error: "timed out", sessionRef: LINK })))) });
  assert.equal(timedOut.outcome.errorKind, "timeout");
  assert.deepEqual(timedOut.outcome.attempt.identity.sessionRef, { adapterId: "codex", ...LINK }, "the link survives a timeout");
  const bad = await runOps({ adapter: asRealBridgeInvokeAdapter(async () => ({ ...PASS, sessionRef: { ...LINK, threadId: "junk" } })) });
  assert.equal(bad.outcome.verdict, "pass");
  assert.equal(Object.hasOwn(bad.outcome.attempt.identity, "sessionRef"), false);
});

test("the aptitude-run report never prints the thread id while the stored row keeps it", async () => {
  const model = { adapterId: "codex", modelId: "offline" };
  const plan = { roles: [{ role: "Explorer", probes: ["explorer.find-symbol-v1"], stage1: [model], stage2: [] }] };
  const request = buildAptitudeAuthorizationRequest({ plan });
  const authorization = buildSingleCallAuthorization({ provider: "codex", modelId: "offline", accountKey: "test", roles: ["Explorer"], maxCalls: 1, absoluteTimeoutMs: 1000, maxOutputBytes: 1000 });
  const evidenceStore = createRoleAptitudeEvidenceStore();
  const invokeAdapter = asRealBridgeInvokeAdapter(async () => ({ ...PASS, sessionRef: LINK }), { adapterVersion: "fake/1" });
  const report = await executeAuthorizedAptitudeRun({ plan, stage: 1, authorization: { ...request, grants: [authorization] }, invokeAdapter, evidenceStore,
    bridge: createScriptedOperationalBridge(scriptedReceiptsForClaim(authorization)) });
  const stored = evidenceStore.getLastAttempt({ ...model, accountKey: "test", role: "Explorer", probeId: "explorer.find-symbol-v1", probeVersion: "1" });
  assert.equal(stored.identity.sessionRef.threadId, THREAD);
  const text = JSON.stringify(report);
  assert.equal(text.includes(THREAD), false);
  assert.equal(/sessionRef|threadId/.test(text), false);
});
