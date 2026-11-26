// T46 (A): attempt-aware planning. The planner separates capability uncertainty, identity uncertainty, evidence already
// acquired and the information another probe could still bring. No provider is ever called by these tests.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildAptitudePlan } from "../src/global/intelligence/role-aptitude-plan.js";
import { buildAptitudeAuthorizationRequest, executeAuthorizedAptitudeRun } from "../src/global/intelligence/role-aptitude-run.js";
import { aptitudeStateOf, evidenceReaderFromAttempts, identityConditionChange, stableDigest } from "../src/global/intelligence/role-aptitude-state.js";
import { OPERATIONAL_PROVIDER_POLICY, getServedIdentityCapability, servedIdentityCapabilities } from "../src/global/intelligence/role-aptitude-providers.js";
import { servedModelFromEvents } from "../src/global/intelligence/role-aptitude-invoke.js";
import { asRealBridgeInvokeAdapter, asTestDoubleInvokeAdapter } from "../src/global/intelligence/role-aptitude-runner.js";
import { buildSingleCallAuthorization } from "../src/global/intelligence/role-aptitude-authorization.js";
import { createScriptedOperationalBridge, scriptedReceiptsForClaim } from "../src/global/intelligence/role-aptitude-bridge.js";
import { createRoleAptitudeEvidenceStore } from "../src/global/intelligence/role-aptitude-evidence.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const price = (adapterId, modelId, cost = 1, input = 1, output = 5) => ({ adapterId, modelId, costPerTask: cost, priceInputPerMTok: input, priceOutputPerMTok: output });
const probe = { role: "Builder", probeId: "builder.apply-fix-v1", probeVersion: "1", validatorId: "builder.apply-fix-v1", validatorVersion: "1" };
const SOURCE = "stream_init_event";
const declared = (version = "1", extra = {}) => ({ source: SOURCE, version, ...extra });
const undeclared = (version = "1") => ({ source: null, version, reason: "cli_exposes_no_served_model_field" });

const row = (adapterId, modelId, over = {}) => ({
  adapterId, modelId, accountKey: "default", role: "Builder", probeId: probe.probeId, probeVersion: "1",
  verdict: "pass", origin: "operational", executionKind: "real-bridge", validatorId: probe.validatorId, validatorVersion: "1",
  startedAt: "2026-10-20T17:00:00.000Z", finishedAt: "2026-10-20T17:00:17.000Z", durationMs: 1, failedChecks: [], ...over
});
const unconfirmed = (adapterId, modelId, condition, over = {}) => row(adapterId, modelId, {
  identity: { requestedModelId: modelId, servedModelId: null, identitySource: "none", identityConfidence: "unconfirmed", provider: adapterId,
    adapterVersion: "v1", probeId: probe.probeId, probeVersion: "1", ...(condition === undefined ? {} : { identityCondition: condition }) }, ...over
});
const reader = rows => evidenceReaderFromAttempts(rows);
const keyOf = model => `${model.adapterId}::${model.modelId}`;
const entry = (plan, key) => plan.roles[0].criteria.find(item => item.key === key);
const planned = plan => [...plan.roles[0].stage1, ...plan.roles[0].stage2.map(item => item.model)].map(keyOf);

const codexModels = ["luna-hist", "sol-a", "astra-a", "luna-b"].map(id => price("codex", id));
const claudeModels = [price("claude", "claude-haiku-1-1", 2), price("claude", "claude-opus-1-2", 3)];
const realCaps = servedIdentityCapabilities(["claude", "codex"]);
const mixed = { probes: [probe], candidates: [...codexModels, ...claudeModels], capabilityByRole: { Builder: new Map() }, providerCapacity: {}, identityCapabilities: realCaps };

// ---- the declaration is the single source of truth ----
test("every operational provider declares its served-identity capability; claude names a source, codex declares none with a reason", () => {
  for (const [provider, policy] of Object.entries(OPERATIONAL_PROVIDER_POLICY)) {
    assert.equal(typeof policy.servedIdentity.version, "string", provider);
    assert.ok(policy.servedIdentity.version.length > 0, provider);
    assert.ok(policy.servedIdentity.source === null || typeof policy.servedIdentity.source === "string", provider);
    if (policy.servedIdentity.source === null) assert.match(policy.servedIdentity.reason, /\S/, provider);
  }
  assert.equal(typeof getServedIdentityCapability("claude").source, "string");
  assert.deepEqual(getServedIdentityCapability("codex"), { source: null, version: "1", reason: "cli_exposes_no_served_model_field" });
  assert.equal(getServedIdentityCapability("unknown-provider"), null, "an unregistered provider declares nothing");
  assert.deepEqual(Object.keys(servedIdentityCapabilities(["codex", "claude", "unknown-provider"])).sort(), ["claude", "codex"]);
});

test("the invoke bridge reads the served model through the declaration: claude confirmed, codex never, a declared custom source works, an unknown source reads nothing", () => {
  const init = adapterId => `${JSON.stringify({ type: "agent.system", source: adapterId, data: { subtype: "init", model: " served-x " } })}\nnot json\n`;
  // Claude reads three client-reported sources (see test/role-aptitude-claude-identity.test.js): an init event alone is never a confirmation.
  const claudeInit = servedModelFromEvents(init("claude"), "claude", getServedIdentityCapability("claude"), { requestedModelId: "claude-haiku-4-5" });
  assert.equal(claudeInit.servedModelId, null);
  assert.equal(claudeInit.identityConfidence, "mismatch", "the init model (served-x) differs from the requested id");
  assert.equal(servedModelFromEvents(init("claude"), "claude", getServedIdentityCapability("claude")), null, "without a requested id nothing can be judged");
  assert.equal(servedModelFromEvents(init("codex"), "codex", getServedIdentityCapability("codex")), null);
  assert.deepEqual(servedModelFromEvents(init("alpha"), "alpha", declared()), { servedModelId: "served-x", identitySource: "provider_output" });
  assert.equal(servedModelFromEvents(init("alpha"), "alpha", { source: "unrecognised_source", version: "1" }), null);
  assert.equal(servedModelFromEvents(init("alpha"), "alpha", null), null);
  assert.equal(servedModelFromEvents(init("other"), "alpha", declared()), null, "an event of another adapter is never taken");
  assert.equal(servedModelFromEvents("", "claude", getServedIdentityCapability("claude")), null);
});

// ---- (a) adapter-level blocker ----
test("(a) an adapter without a served-identity source is a blocker: zero probes for it, other candidates are not promoted, request and run refuse", async () => {
  const plan = buildAptitudePlan({ ...mixed, experimentScope: { providers: ["codex"] }, evidence: reader([]) });
  assert.equal(plan.totals.calls, 0);
  assert.deepEqual([plan.roles[0].stage1, plan.roles[0].stage2], [[], []]);
  assert.equal(plan.blockers.length, 1);
  const [blocker] = plan.blockers;
  assert.equal(blocker.scope, "adapter");
  assert.equal(blocker.adapterId, "codex");
  assert.equal(blocker.code, "identity_mechanism_unavailable");
  assert.equal(blocker.reason, "cli_exposes_no_served_model_field");
  assert.deepEqual(blocker.declaration, { source: null, version: "1" });
  assert.deepEqual(blocker.affectedCandidates, codexModels.map(keyOf).sort());
  assert.match(blocker.detail, /no probe of this adapter can be confirmed/);
  assert.match(blocker.resolution, /declare a reliable served-model source for this adapter, then replan/);
  assert.deepEqual(plan.roles[0].excluded.map(item => item.reason), Array(codexModels.length).fill("adapter_identity_blocked"));
  assert.equal(entry(plan, "codex::astra-a").selection, "excluded");
  assert.throws(() => buildAptitudeAuthorizationRequest({ plan }), /no probe is planned.*identity_mechanism_unavailable.*codex.*resolve it before planning more probes/si);
  let calls = 0;
  const invokeAdapter = asTestDoubleInvokeAdapter(() => { calls++; return { structured: {} }; });
  await assert.rejects(executeAuthorizedAptitudeRun({ plan, stage: 1, authorization: { stage: 1, maxCalls: 1, planFingerprint: "x", calls: [], grants: [] },
    invokeAdapter, evidenceStore: createRoleAptitudeEvidenceStore() }), /identity_mechanism_unavailable/);
  assert.equal(calls, 0);
});

test("(a) a mixed plan plans the unblocked adapter only, keeps the blocker visible and still reuses historical QUALIFIED rows", () => {
  const evidence = reader([row("codex", "luna-hist")]);
  const plan = buildAptitudePlan({ ...mixed, evidence });
  assert.deepEqual(planned(plan).map(key => key.split("::")[0]), ["claude"]);
  assert.equal(plan.blockers.length, 1);
  assert.equal(plan.blockers[0].adapterId, "codex");
  assert.ok(!plan.blockers[0].affectedCandidates.includes("codex::luna-hist"), "a QUALIFIED candidate is not blocked");
  assert.equal(entry(plan, "codex::luna-hist").state, "QUALIFIED");
  assert.equal(plan.roles[0].excluded.find(item => item.key === "codex::luna-hist").reason, "evidence_reused");
  const request = buildAptitudeAuthorizationRequest({ plan });
  assert.equal(request.calls.length, 1);
  assert.equal(request.calls[0].provider, "claude");
});

test("(a) a blocked adapter whose every candidate is already settled produces no blocker", () => {
  const evidence = reader(codexModels.map(model => row("codex", model.modelId)));
  const plan = buildAptitudePlan({ ...mixed, evidence });
  assert.equal(plan.blockers, undefined);
});

// ---- (b) a declared source is unaffected ----
test("(b) an adapter with a declared source stays plannable and has no blocker", () => {
  const plan = buildAptitudePlan({ ...mixed, experimentScope: { providers: ["claude"] }, evidence: reader([]) });
  assert.equal(plan.blockers, undefined);
  assert.equal(plan.totals.calls, 1);
  assert.equal(buildAptitudeAuthorizationRequest({ plan }).calls.length, 1);
});

// ---- (c) a repeat of an unchanged identity-blocked probe adds no information ----
const alphaPool = [price("alpha", "q-hist", 1), price("alpha", "m1", 1), price("alpha", "m2", 1)];
const alphaArgs = { probes: [probe], candidates: alphaPool, capabilityByRole: { Builder: new Map() }, providerCapacity: {}, teamProviders: ["alpha"], identityCapabilities: { alpha: declared("1", { adapterVersion: "v1" }) } };
const sameCondition = { source: SOURCE, version: "1" };

test("(c) an unconfirmed pass under an unchanged capability is pending identity reconciliation: not planned again, no score penalty", () => {
  const evidence = reader([row("alpha", "q-hist"), unconfirmed("alpha", "m1", sameCondition)]);
  const plan = buildAptitudePlan({ ...alphaArgs, evidence });
  const m1 = entry(plan, "alpha::m1");
  const twin = entry(plan, "alpha::m2");
  assert.deepEqual([m1.state, m1.reason, m1.latestVerdict, m1.attempts], ["PENDING_QUALIFICATION", "identity_unconfirmed", "pass", 1], "the state machine output is unchanged");
  assert.equal(m1.selection, "excluded");
  assert.equal(m1.excluded.reason, "identity_reconciliation_pending");
  assert.deepEqual(m1.missingProbes, []);
  assert.ok(!planned(plan).includes("alpha::m1"));
  assert.deepEqual(planned(plan), ["alpha::m2"], "the other candidate of the adapter is the one planned: no budget is consumed to stay busy");
  assert.equal(m1.identityReconciliation.pending, true);
  assert.equal(m1.identityReconciliation.reason, "identity_unconfirmed");
  assert.deepEqual(m1.identityReconciliation.probes, [probe.probeId]);
  assert.equal(m1.identityReconciliation.condition.unchanged, true);
  assert.equal(m1.identityReconciliation.condition.sourceAtAttempt, SOURCE);
  assert.equal(m1.identityReconciliation.condition.currentSource, SOURCE);
  assert.equal(m1.information.expectedNewInformation, "none");
  assert.equal(m1.information.capability, "acquired");
  assert.equal(m1.information.identity, "open");
  assert.equal(twin.information.expectedNewInformation, "capability");
  // No penalty: every scoring term and the score equal those of an identical model without the attempt.
  for (const term of ["utility", "uncertainty", "costNorm", "headroom", "coverage", "score", "cost"]) assert.equal(m1[term], twin[term], term);
  assert.equal(entry(plan, "alpha::q-hist").state, "QUALIFIED");
  assert.equal(plan.blockers, undefined);
});

test("(c) without a recorded declaration the condition counts as unchanged (the historical Sol-style row)", () => {
  const evidence = reader([row("alpha", "q-hist"), unconfirmed("alpha", "m1", undefined)]);
  const m1 = entry(buildAptitudePlan({ ...alphaArgs, evidence }), "alpha::m1");
  assert.equal(m1.selection, "excluded");
  assert.equal(m1.identityReconciliation.condition.recorded, false);
  assert.equal(m1.identityReconciliation.condition.unchanged, true);
});

test("(c) a planner without any declaration still never re-plans an unchanged identity-blocked attempt", () => {
  const { identityCapabilities, ...noDeclaration } = alphaArgs;
  const plan = buildAptitudePlan({ ...noDeclaration, evidence: reader([row("alpha", "q-hist"), unconfirmed("alpha", "m1", undefined)]) });
  assert.deepEqual(planned(plan), ["alpha::m2"]);
  assert.equal(plan.blockers, undefined);
});

// ---- (d) a changed condition re-opens eligibility ----
test("(d) a changed capability version, source, adapter version or probe contract digest re-opens the probe", () => {
  const plain = reader([row("alpha", "q-hist"), unconfirmed("alpha", "m1", sameCondition)]);
  const stale = reader([row("alpha", "q-hist"), unconfirmed("alpha", "m1", { ...sameCondition, contractDigest: "0".repeat(64) })]);
  const cases = [
    ["version", { ...alphaArgs, identityCapabilities: { alpha: declared("2", { adapterVersion: "v1" }) } }, plain],
    ["source", { ...alphaArgs, identityCapabilities: { alpha: { source: "bridge_receipt_source", version: "1", adapterVersion: "v1" } } }, plain],
    ["adapterVersion", { ...alphaArgs, identityCapabilities: { alpha: declared("1", { adapterVersion: "v2" }) } }, plain],
    ["contractDigest", alphaArgs, stale]
  ];
  for (const [name, args, evidence] of cases) {
    const m1 = entry(buildAptitudePlan({ ...args, evidence }), "alpha::m1");
    assert.equal(m1.identityReconciliation.pending, false, name);
    assert.equal(m1.identityReconciliation.condition.unchanged, false, name);
    assert.deepEqual(m1.identityReconciliation.condition.changed, [name], name);
    assert.equal(m1.excluded, undefined, `${name}: eligible again`);
    assert.deepEqual(m1.missingProbes, [probe.probeId], name);
    assert.equal(m1.information.expectedNewInformation, "identity", name);
  }
  const reopened = buildAptitudePlan({ ...alphaArgs, identityCapabilities: { alpha: declared("2", { adapterVersion: "v1" }) }, evidence: plain });
  assert.ok(reopened.roles[0].criteria.some(item => item.key === "alpha::m1" && item.rank !== null));
  // An adapter that gained a source after the attempt re-opens it even though the row recorded none.
  const gained = buildAptitudePlan({ ...alphaArgs, identityCapabilities: { alpha: declared("2") },
    evidence: reader([row("alpha", "q-hist"), unconfirmed("alpha", "m1", { source: null, version: "1" })]) });
  assert.deepEqual(entry(gained, "alpha::m1").identityReconciliation.condition.changed, ["source", "version"]);
});

test("identityConditionChange: missing information on either side never counts as a change", () => {
  const identity = { adapterVersion: "v1", identityCondition: { source: SOURCE, version: "1", contractDigest: "d" } };
  assert.equal(identityConditionChange(identity, { source: SOURCE, version: "1", adapterVersion: "v1", contractDigest: "d" }).unchanged, true);
  assert.equal(identityConditionChange(identity, {}).unchanged, true);
  assert.equal(identityConditionChange({}, { source: SOURCE, version: "9", adapterVersion: "z", contractDigest: "d" }).unchanged, true);
  assert.deepEqual(identityConditionChange(identity, { source: null, version: "2", adapterVersion: "v1", contractDigest: "x" }).changed, ["source", "version", "contractDigest"]);
});

test("a probe or validator version change is not hidden by the reconciliation: the state itself leaves identity_unconfirmed", () => {
  const evidence = reader([row("alpha", "q-hist"), unconfirmed("alpha", "m1", sameCondition)]);
  const bumped = { ...probe, probeVersion: "2" };
  const plan = buildAptitudePlan({ ...alphaArgs, probes: [bumped], evidence });
  const m1 = entry(plan, "alpha::m1");
  assert.equal(m1.reason, "stale_probe_version");
  assert.equal(m1.identityReconciliation, undefined);
  assert.ok(planned(plan).length > 0);
});

// ---- (e) historical QUALIFIED reuse ----
test("(e) historical QUALIFIED rows (no identity object) stay QUALIFIED and reusable, even on a blocked adapter", () => {
  const evidence = reader([row("codex", "luna-hist")]);
  const state = aptitudeStateOf({ candidate: { adapterId: "codex", modelId: "luna-hist" }, role: "Builder", probe, evidence });
  assert.deepEqual([state.state, state.reason], ["QUALIFIED", "validated_pass_current_contract"]);
  const plan = buildAptitudePlan({ ...mixed, experimentScope: { providers: ["codex"] }, evidence });
  assert.equal(entry(plan, "codex::luna-hist").state, "QUALIFIED");
  assert.equal(entry(plan, "codex::luna-hist").reusedProbes.length, 1);
  assert.equal(entry(plan, "codex::luna-hist").identityReconciliation, undefined);
});

// ---- (f) fingerprint ----
test("(f) the fingerprint covers the declarations and the blockers", () => {
  const evidence = reader([]);
  const blocked = buildAptitudePlan({ ...mixed, evidence });
  assert.equal(stableDigest(blocked.fingerprintInputs), blocked.fingerprint);
  assert.deepEqual(blocked.fingerprintInputs.blockers.map(item => item.adapterId), ["codex"]);
  assert.deepEqual(Object.keys(blocked.fingerprintInputs.identityCapabilities), ["claude", "codex"]);
  const none = buildAptitudePlan({ ...mixed, identityCapabilities: undefined, evidence });
  assert.notEqual(blocked.fingerprint, none.fingerprint);
  const newVersion = buildAptitudePlan({ ...mixed, identityCapabilities: { ...realCaps, claude: { ...realCaps.claude, version: "3" } }, evidence });
  assert.notEqual(newVersion.fingerprint, blocked.fingerprint, "a changed declaration changes the fingerprint");
  const resolved = buildAptitudePlan({ ...mixed, identityCapabilities: { ...realCaps, codex: { source: SOURCE, version: "2" } }, evidence });
  assert.equal(resolved.blockers, undefined);
  assert.notEqual(resolved.fingerprint, blocked.fingerprint);
  assert.deepEqual(planned(resolved).map(key => key.split("::")[0]).sort(), ["claude", "codex"], "the block lifts when a source is declared");
  assert.equal(buildAptitudePlan({ ...mixed, evidence }).fingerprint, blocked.fingerprint, "same inputs, same fingerprint");
  const withAttempt = buildAptitudePlan({ ...alphaArgs, evidence: reader([row("alpha", "q-hist"), unconfirmed("alpha", "m1", sameCondition)]) });
  const noAttempt = buildAptitudePlan({ ...alphaArgs, evidence: reader([row("alpha", "q-hist")]) });
  assert.notEqual(withAttempt.fingerprint, noAttempt.fingerprint);
});

// ---- (g) previous behavior without attempts or declarations ----
test("(g) with no attempts and no declarations the plan has the previous shape (no blockers, no capability inputs)", () => {
  const { identityCapabilities, ...legacy } = mixed;
  const plan = buildAptitudePlan({ ...legacy, evidence: reader([]) });
  assert.equal("blockers" in plan, false);
  assert.equal("identityCapabilities" in plan.fingerprintInputs, false);
  assert.equal("blockers" in plan.fingerprintInputs, false);
  assert.equal(plan.roles[0].criteria.some(item => "identityReconciliation" in item), false);
  assert.deepEqual(planned(plan).map(key => key.split("::")[0]).sort(), ["claude", "codex"]);
  // Declaring a usable source for every adapter changes nothing about the selection.
  const declaredAll = buildAptitudePlan({ ...legacy, identityCapabilities: { claude: declared(), codex: declared() }, evidence: reader([]) });
  assert.deepEqual(declaredAll.roles[0].stage1.map(keyOf), plan.roles[0].stage1.map(keyOf));
  assert.deepEqual(declaredAll.roles[0].criteria.map(item => [item.key, item.score, item.rank]), plan.roles[0].criteria.map(item => [item.key, item.score, item.rank]));
});

test("an invalid declaration is rejected", () => {
  for (const bad of [{ alpha: { source: "", version: "1" } }, { alpha: { source: SOURCE } }, { alpha: { source: 5, version: "1" } }, { alpha: null }]) {
    assert.throws(() => buildAptitudePlan({ ...alphaArgs, identityCapabilities: bad }), /Invalid aptitude identity capability/);
  }
});

// ---- (h) no provider literals in the planner and state logic; invoke derives from the declaration ----
test("(h) planner and state carry no provider literals and no declaration text; invoke does not hardcode the confirming adapter", () => {
  const literal = /claude|anthropic|codex|openai|gemini|gpt|haiku|opus|sonnet|fable|luna|terra|astra|\bsol\b|\bo[134]-|cli_exposes/i;
  for (const file of ["role-aptitude-state.js", "role-aptitude-plan.js"]) {
    assert.doesNotMatch(readFileSync(join(root, "src/global/intelligence", file), "utf8"), literal, file);
  }
  assert.doesNotMatch(readFileSync(join(root, "src/global/intelligence/role-aptitude-invoke.js"), "utf8"), /adapterId\s*!==\s*"claude"|source\s*===\s*"claude"/);
});

// ---- run records the condition on new rows ----
test("a new row records the identity condition in force (declaration and probe contract digest); historical rows are untouched", async () => {
  const model = { adapterId: "codex", modelId: "offline" };
  const plan = { roles: [{ role: "Explorer", probes: ["explorer.find-symbol-v1"], stage1: [model], stage2: [] }] };
  const request = buildAptitudeAuthorizationRequest({ plan });
  const grant = buildSingleCallAuthorization({ provider: "codex", modelId: "offline", accountKey: "test", roles: ["Explorer"], maxCalls: 1, absoluteTimeoutMs: 1000, maxOutputBytes: 1000 });
  const evidenceStore = createRoleAptitudeEvidenceStore();
  const invokeAdapter = asTestDoubleInvokeAdapter(() => ({ structured: { definitionPath: "src/compute-total.js", emptyArrayBehavior: "throws TypeError", citations: [{ path: "src/compute-total.js", line: 1 }] } }));
  await executeAuthorizedAptitudeRun({ plan, stage: 1, authorization: { ...request, grants: [grant] }, invokeAdapter, evidenceStore, bridge: createScriptedOperationalBridge(scriptedReceiptsForClaim(grant)) });
  const stored = evidenceStore.getLastAttempt({ ...model, accountKey: "test", role: "Explorer", probeId: "explorer.find-symbol-v1", probeVersion: "1" });
  assert.equal(stored.identity.identityCondition.source, null);
  assert.equal(stored.identity.identityCondition.version, "1");
  assert.match(stored.identity.identityCondition.contractDigest, /^[0-9a-f]{64}$/);
  assert.equal(stored.identity.identityConfidence, "unconfirmed");
});

test("the evidence store validates the optional identity condition shape", () => {
  const store = createRoleAptitudeEvidenceStore();
  const base = { adapterId: "alpha", modelId: "m", accountKey: "k", role: "Builder", probeId: probe.probeId, probeVersion: "1", verdict: "pass", origin: "operational" };
  const identity = { requestedModelId: "m", servedModelId: null, identitySource: "none", identityConfidence: "unconfirmed", provider: "alpha", adapterVersion: null, probeId: probe.probeId, probeVersion: "1" };
  assert.doesNotThrow(() => store.recordAttempt({ ...base, identity: { ...identity, identityCondition: { source: null, version: "1", contractDigest: "d" } } }));
  assert.doesNotThrow(() => store.recordAttempt({ ...base, identity }));
  for (const bad of [{ source: "", version: "1" }, { source: null }, "x", { source: null, version: "1", contractDigest: "" }]) {
    assert.throws(() => store.recordAttempt({ ...base, identity: { ...identity, identityCondition: bad } }), /invalid identity/);
  }
});

// ---- (i) CLI over injected fixtures (never the real store) ----
const cliDeps = homeDir => ({
  homeDir, readAgentSessionTelemetry: async () => ({ records: [] }), listRunRecords: async () => [], teamProviders: ["claude", "codex"],
  preflightProject: async () => ({ candidates: { scoredAll: [{ adapterId: "codex", modelId: "cx-a", costPerTask: 1 }, { adapterId: "codex", modelId: "cx-b", costPerTask: 2 },
    { adapterId: "claude", modelId: "claude-haiku-1-1", costPerTask: 2 }] } }),
  evidenceReader: reader([]), evidenceStore: createRoleAptitudeEvidenceStore(), authorizationContext: {}
});
const limits = { aptitudeAbsoluteTimeoutMs: 600000, aptitudeMaxOutputBytes: 2097152 };
async function withHome(t) {
  const homeDir = await mkdtemp(join(tmpdir(), "kairo-attempt-aware-"));
  t.after(() => rm(homeDir, { recursive: true, force: true }));
  return homeDir;
}

test("(i) aptitude-plan --providers codex reports the adapter blocker; request and run refuse; human output asks to resolve it first", async t => {
  const { runIntelligenceCli } = await import("../src/global/intelligence-cli.js");
  const lines = [];
  t.mock.method(console, "log", (...args) => { lines.push(args.join(" ")); });
  const deps = cliDeps(await withHome(t));
  const options = { intelligenceAction: "aptitude-plan", aptitudeProviders: ["codex"], aptitudeRoles: ["Builder"], ...limits };
  const plan = await runIntelligenceCli({ ...options, json: true }, {}, deps);
  assert.equal(plan.totals.calls, 0);
  assert.deepEqual(plan.blockers.map(item => [item.adapterId, item.code]), [["codex", "identity_mechanism_unavailable"]]);
  assert.deepEqual(plan.blockers[0].affectedCandidates, ["codex::cx-a", "codex::cx-b"]);
  assert.deepEqual(plan.roles[0].stage1, []);
  await assert.rejects(runIntelligenceCli({ ...options, aptitudeAuthorization: "request" }, {}, deps), /identity_mechanism_unavailable.*codex/s);
  await assert.rejects(runIntelligenceCli({ intelligenceAction: "aptitude-run", aptitudeProviders: ["codex"], aptitudeRoles: ["Builder"], ...limits,
    aptitudeAuthorization: JSON.stringify({ stage: 1, maxCalls: 1, planFingerprint: "x", calls: [], grants: [] }) }, {}, deps), /identity_mechanism_unavailable.*codex/s);
  lines.length = 0;
  await runIntelligenceCli(options, {}, deps);
  const text = lines.join("\n");
  assert.match(text, /Blocker.*identity_mechanism_unavailable.*codex/s);
  assert.match(text, /codex::cx-a/);
  assert.match(text, /resolve (it|them) before planning more probes/i);
  assert.match(text, /declare a reliable served-model source for this adapter, then replan/);
  // A mixed plan still plans the unblocked adapter.
  const mixedPlan = await runIntelligenceCli({ intelligenceAction: "aptitude-plan", aptitudeRoles: ["Builder"], json: true }, {}, deps);
  assert.deepEqual(mixedPlan.roles[0].stage1.map(model => model.adapterId), ["claude"]);
  assert.equal(mixedPlan.blockers.length, 1);
});

test("(i) a declaration injected through the CLI dependencies lifts the block", async t => {
  const { runIntelligenceCli } = await import("../src/global/intelligence-cli.js");
  t.mock.method(console, "log", () => {});
  const deps = { ...cliDeps(await withHome(t)), identityCapabilities: { codex: declared(), claude: declared() } };
  const plan = await runIntelligenceCli({ intelligenceAction: "aptitude-plan", aptitudeProviders: ["codex"], aptitudeRoles: ["Builder"], json: true, ...limits }, {}, deps);
  assert.equal(plan.blockers, undefined);
  assert.equal(plan.totals.calls, 1);
});

test("(i) the CLI keeps the adapter version of the real-bridge adapter on the rows it records, together with the identity condition", async t => {
  const { runIntelligenceCli } = await import("../src/global/intelligence-cli.js");
  const { createPersistentRoleAptitudeEvidenceStore } = await import("../src/global/intelligence/role-aptitude-evidence.js");
  t.mock.method(console, "log", () => {});
  const homeDir = await withHome(t);
  const answer = { structured: { definitionPath: "src/compute-total.js", emptyArrayBehavior: "throws TypeError", citations: [{ path: "src/compute-total.js", line: 1 }] }, tokenUsage: { total: 3 } };
  const deps = { ...cliDeps(homeDir), evidenceStore: undefined, evidenceReader: undefined, accountKey: "test", teamProviders: ["codex"],
    identityCapabilities: { codex: { source: SOURCE, version: "1", adapterVersion: "test-adapter/9" } },
    preflightProject: async () => ({ candidates: { scoredAll: [{ adapterId: "codex", modelId: "cx-a", costPerTask: 1 }] } }),
    createRunInvokeAdapter: () => asRealBridgeInvokeAdapter(async () => answer, { adapterVersion: "test-adapter/9" }) };
  const planOptions = { intelligenceAction: "aptitude-plan", aptitudeRoles: ["Explorer"] };
  const request = await runIntelligenceCli({ ...planOptions, aptitudeAuthorization: "request" }, {}, deps);
  const grant = buildSingleCallAuthorization({ provider: "codex", modelId: "cx-a", accountKey: "test", roles: ["Explorer"], maxCalls: request.maxCalls, absoluteTimeoutMs: 1000, maxOutputBytes: 1000 });
  await runIntelligenceCli({ intelligenceAction: "aptitude-run", aptitudeRoles: ["Explorer"], aptitudeAuthorization: { ...request, grants: [grant] } }, {},
    { ...deps, authorizationContext: { bridge: createScriptedOperationalBridge(scriptedReceiptsForClaim(grant)) } });
  const stored = (await createPersistentRoleAptitudeEvidenceStore({ homeDir })).getLastAttempt({ adapterId: "codex", modelId: "cx-a", accountKey: "test",
    role: "Explorer", probeId: request.calls[0].probeId, probeVersion: "1" });
  assert.equal(stored.identity.adapterVersion, "test-adapter/9");
  assert.equal(stored.identity.identityCondition.version, "1");
});
