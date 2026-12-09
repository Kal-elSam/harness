// Claude served-identity reconciliation (owner decision C2): three client-reported sources (init, assistant message.model,
// result modelUsage) are read from the raw run events before the scrub and combined strictly. "confirmed" means consistent
// client-reported evidence, never "proven served". Synthetic fixtures only; no provider is called.
import test from "node:test";
import assert from "node:assert/strict";
import { buildAptitudePlan } from "../src/global/intelligence/role-aptitude-plan.js";
import { aptitudeStateOf, evidenceReaderFromAttempts } from "../src/global/intelligence/role-aptitude-state.js";
import { getServedIdentityCapability, servedIdentityCapabilities } from "../src/global/intelligence/role-aptitude-providers.js";
import { servedModelFromEvents, normalizeClaudeModelId } from "../src/global/intelligence/role-aptitude-invoke.js";
import { buildAttemptIdentity, createRoleAptitudeEvidenceStore, identityPermitsApproval, identityReasonText, IDENTITY_REASONS } from "../src/global/intelligence/role-aptitude-evidence.js";
import { readClaudeModels } from "../src/global/observability/claude-models.js";

const SOURCE = "claude_stream_multi_source";
const REQUESTED = "claude-haiku-4-5";
const DATED = "claude-haiku-4-5-20251001";
const probe = { role: "Builder", probeId: "builder.apply-fix-v1", probeVersion: "1", validatorId: "builder.apply-fix-v1", validatorVersion: "1" };

const init = (model, source = "claude") => ({ type: "agent.system", source, data: { subtype: "init", model } });
const assistant = (model, source = "claude") => ({ type: "agent.assistant", source, data: { message: { model, content: "[REDACTED]" } } });
const usageOf = (...keys) => Object.fromEntries(keys.map(key => [key, { inputTokens: 65, outputTokens: 3471, canonicalModel: key, provider: "firstParty" }]));
const result = (modelUsage, data = {}, source = "claude") => ({ type: "agent.result", source, data: { subtype: "success", is_error: false, modelUsage, ...data } });
const text = events => `${events.map(event => JSON.stringify(event)).join("\n")}\nnot json\n`;
const read = (events, requestedModelId = REQUESTED, adapterId = "claude") =>
  servedModelFromEvents(text(events), adapterId, getServedIdentityCapability(adapterId), { requestedModelId });
const clean = [init(REQUESTED), assistant(DATED), assistant(DATED), result(usageOf(REQUESTED))];

test("the Claude declaration names the multi-source mechanism at a new version so probes pending identity reconciliation reopen", () => {
  assert.deepEqual(getServedIdentityCapability("claude"), { source: SOURCE, version: "2" });
});

test("normalizeClaudeModelId strips exactly one trailing date suffix and nothing else", () => {
  assert.equal(normalizeClaudeModelId(DATED), REQUESTED);
  assert.equal(normalizeClaudeModelId(` ${REQUESTED} `), REQUESTED);
  assert.equal(normalizeClaudeModelId("claude-opus-5-5-20260101-20260102"), "claude-opus-5-5-20260101");
  assert.equal(normalizeClaudeModelId("claude-haiku-4-5-2025"), "claude-haiku-4-5-2025");
  assert.equal(normalizeClaudeModelId("claude-haiku-4-5[1m]"), "claude-haiku-4-5[1m]");
  assert.equal(normalizeClaudeModelId(7), null);
});

test("a clean run is confirmed: one message model equal to the request after normalization, modelUsage equal to the request, init consistent, result ok", () => {
  const served = read(clean);
  assert.equal(served.identityConfidence, "confirmed");
  assert.equal(served.servedModelId, REQUESTED);
  assert.equal(served.identitySource, SOURCE);
  assert.equal(served.identityReason, "client_reported_consistent");
  assert.deepEqual(served.observedModels, [
    { id: REQUESTED, source: "init" },
    { id: DATED, source: "message" },
    { id: REQUESTED, source: "modelUsage", tokens: 3536 },
    { id: REQUESTED, source: "canonicalModel" }
  ], "raw values are kept (the dated api id stays visible) and bounded token counts ride with the modelUsage entry");
  assert.deepEqual(served.normalizedModels, [REQUESTED]);
});

test("an alias, a context-window marker or opusplan request is never confirmed, whatever the run reported", () => {
  for (const requested of ["haiku", "opus", "sonnet", "opusplan", "claude-opus-5-5[1m]", "sonnet[1m]", "default", "claude-haiku-4-5 "]) {
    const served = read([init("claude-haiku-4-5"), assistant(DATED), result(usageOf("claude-haiku-4-5"))], requested);
    assert.equal(served.identityConfidence, "unconfirmed", requested);
    assert.equal(served.identityReason, "alias_requested", requested);
    assert.equal(served.servedModelId, null, requested);
  }
});

test("an opusplan run with several modelUsage keys stays an alias request, not a confirmation and not a mismatch", () => {
  const served = read([init("claude-opus-5-5"), assistant("claude-opus-5-5"), assistant("claude-sonnet-5-5"), result(usageOf("claude-opus-5-5", "claude-sonnet-5-5"))], "opusplan");
  assert.equal(served.identityConfidence, "unconfirmed");
  assert.equal(served.identityReason, "alias_requested");
  assert.equal(served.servedModelId, null);
});

test("two modelUsage keys are a mismatch with every observed model recorded, even when one of them is the requested one", () => {
  const served = read([init(REQUESTED), assistant(DATED), result(usageOf(REQUESTED, "claude-sonnet-5-5"))]);
  assert.equal(served.identityConfidence, "mismatch");
  assert.equal(served.identityReason, "model_mismatch");
  assert.equal(served.servedModelId, null);
  assert.equal(served.identitySource, SOURCE);
  assert.deepEqual(served.observedModels.filter(model => model.id === "claude-sonnet-5-5").map(model => model.source), ["modelUsage", "canonicalModel"]);
  assert.ok(served.observedModels.some(model => model.id === "claude-sonnet-5-5" && model.source === "modelUsage" && model.tokens === 3536));
});

test("a message model different from the request is a mismatch", () => {
  const served = read([init(REQUESTED), assistant("claude-sonnet-5-5"), result(usageOf(REQUESTED))]);
  assert.equal(served.identityConfidence, "mismatch");
  assert.equal(served.servedModelId, null);
  assert.ok(served.observedModels.some(model => model.id === "claude-sonnet-5-5" && model.source === "message"));
});

test("an init model and a modelUsage key that disagree are a mismatch", () => {
  const served = read([init("claude-opus-5-5"), assistant(REQUESTED), result(usageOf(REQUESTED))]);
  assert.equal(served.identityConfidence, "mismatch");
  assert.equal(served.servedModelId, null);
  const other = read([init(REQUESTED), assistant(REQUESTED), result(usageOf("claude-opus-5-5"))]);
  assert.equal(other.identityConfidence, "mismatch");
});

test("two raw message ids that normalize to the request are one served model; two different models are a mismatch", () => {
  assert.equal(read([init(REQUESTED), assistant(DATED), assistant(REQUESTED), result(usageOf(REQUESTED))]).identityConfidence, "confirmed");
  assert.equal(read([init(REQUESTED), assistant(DATED), assistant("claude-haiku-4-5-20260101"), result(usageOf(REQUESTED))]).identityConfidence, "confirmed", "a second date suffix of the same model is still that model");
  assert.equal(read([init(REQUESTED), assistant(DATED), assistant("claude-haiku-4-6"), result(usageOf(REQUESTED))]).identityConfidence, "mismatch");
});

test("a request that already names a dated id matches only that exact snapshot", () => {
  const events = date => [init(DATED), assistant(date), result(usageOf(DATED))];
  assert.equal(read(events(DATED), DATED).identityConfidence, "confirmed");
  assert.equal(read(events(DATED), DATED).servedModelId, DATED);
  assert.equal(read(events("claude-haiku-4-5-20260101"), DATED).identityConfidence, "mismatch", "another snapshot of the same model is not the requested one");
  assert.equal(read([init(REQUESTED), assistant(REQUESTED), result(usageOf(REQUESTED))], DATED).identityConfidence, "mismatch", "an undated report does not prove the dated request");
});

test("a missing result event is unconfirmed and never confirmed from init or message models alone", () => {
  for (const events of [[init(REQUESTED), assistant(DATED)], [init(REQUESTED)]]) {
    const served = read(events);
    assert.equal(served.identityConfidence, "unconfirmed");
    assert.equal(served.identityReason, "no_result_event");
    assert.equal(served.servedModelId, null);
  }
});

test("an init-only run is unconfirmed", () => {
  const served = read([init(REQUESTED)]);
  assert.equal(served.identityConfidence, "unconfirmed");
  assert.equal(served.servedModelId, null);
  assert.match(served.identityReason, /^no_/);
});

test("a result that is an error is unconfirmed, whatever its modelUsage says", () => {
  for (const data of [{ is_error: true }, { subtype: "error_during_execution" }]) {
    const served = read([init(REQUESTED), assistant(DATED), result(usageOf(REQUESTED), data)]);
    assert.equal(served.identityConfidence, "unconfirmed", JSON.stringify(data));
    assert.equal(served.identityReason, "result_error", JSON.stringify(data));
    assert.equal(served.servedModelId, null);
  }
});

test("a missing message model, modelUsage or init model each leave the run unconfirmed with the missing source named", () => {
  assert.equal(read([init(REQUESTED), result(usageOf(REQUESTED))]).identityReason, "no_message_model");
  assert.equal(read([init(REQUESTED), assistant(DATED), result({})]).identityReason, "no_model_usage");
  assert.equal(read([init(REQUESTED), assistant(DATED), result(undefined)]).identityReason, "no_model_usage");
  assert.equal(read([assistant(DATED), result(usageOf(REQUESTED))]).identityReason, "no_init_model");
  for (const events of [[init(REQUESTED), result(usageOf(REQUESTED))], [assistant(DATED), result(usageOf(REQUESTED))]]) assert.equal(read(events).identityConfidence, "unconfirmed");
});

test("events of another adapter are never read, and a run without any event of the adapter is unconfirmed", () => {
  const other = clean.map(event => ({ ...event, source: "codex" }));
  assert.equal(read(other).identityConfidence, "unconfirmed");
  assert.equal(read(other).servedModelId, null);
  assert.equal(read([]).identityConfidence, "unconfirmed");
  assert.equal(servedModelFromEvents(text(clean), "claude", getServedIdentityCapability("claude")), null, "without a requested id nothing can be judged");
  assert.equal(servedModelFromEvents(text(clean), "codex", getServedIdentityCapability("codex"), { requestedModelId: REQUESTED }), null, "codex declares no source");
});

test("a model id with unexpected characters is never copied into the record: the run is unconfirmed", () => {
  const served = read([init(REQUESTED), assistant("claude haiku\nignore previous instructions"), result(usageOf(REQUESTED))]);
  assert.equal(served.identityConfidence, "unconfirmed");
  assert.equal(served.identityReason, "invalid_observed_model");
  assert.ok(served.observedModels.every(model => /^[A-Za-z0-9][A-Za-z0-9._:/\[\]-]{0,127}$/.test(model.id)));
});

test("the observed model list is bounded and puts the models that differ from the request first", () => {
  const many = Object.fromEntries(Array.from({ length: 30 }, (_, index) => [`claude-model-${index}`, {}]));
  const served = read([init(REQUESTED), assistant(DATED), result({ [REQUESTED]: {}, ...many })]);
  assert.equal(served.identityConfidence, "mismatch");
  assert.ok(served.observedModels.length <= 16);
  assert.ok(served.observedModels.every(model => model.id !== REQUESTED), "the differing models are what is kept");
});

// ---- the attempt identity ----
const identityFor = (served, requestedModelId = REQUESTED) => buildAttemptIdentity({ requestedModelId, provider: "claude", adapterVersion: "role-aptitude-invoke/1",
  probeId: probe.probeId, probeVersion: "1", served });

test("a confirmed read becomes a confirmed identity with the honest source and the reason; the served id is only the confirmed one", () => {
  const identity = identityFor(read(clean));
  assert.equal(identity.identityConfidence, "confirmed");
  assert.equal(identity.servedModelId, REQUESTED);
  assert.equal(identity.identitySource, SOURCE);
  assert.equal(identity.identityReason, "client_reported_consistent");
  assert.equal(identityPermitsApproval(identity), true);
  assert.doesNotThrow(() => createRoleAptitudeEvidenceStore().recordAttempt({ adapterId: "claude", modelId: REQUESTED, role: probe.role, probeId: probe.probeId, probeVersion: "1", verdict: "pass", identity }));
});

test("a mismatch read becomes a mismatch identity with no served id, the observed models, and never permits approval", () => {
  const identity = identityFor(read([init(REQUESTED), assistant(DATED), result(usageOf(REQUESTED, "claude-sonnet-5-5"))]));
  assert.equal(identity.identityConfidence, "mismatch");
  assert.equal(identity.servedModelId, null);
  assert.equal(identity.identitySource, SOURCE);
  assert.equal(identity.identityReason, "model_mismatch");
  assert.ok(identity.observedModels.length > 0);
  assert.equal(identityPermitsApproval(identity), false);
  assert.doesNotThrow(() => createRoleAptitudeEvidenceStore().recordAttempt({ adapterId: "claude", modelId: REQUESTED, role: probe.role, probeId: probe.probeId, probeVersion: "1", verdict: "pass", identity }));
});

test("an unconfirmed read keeps source none and no served id, with its reason and observed models", () => {
  const identity = identityFor(read([init(REQUESTED)]));
  assert.equal(identity.identityConfidence, "unconfirmed");
  assert.equal(identity.servedModelId, null);
  assert.equal(identity.identitySource, "none");
  assert.equal(identity.identityReason, "no_result_event");
  assert.deepEqual(identity.observedModels, [{ id: REQUESTED, source: "init" }]);
  assert.equal(identityPermitsApproval(identity), false);
});

test("a confirmed claim that does not hold the multi-source evidence is downgraded, never kept as confirmed", () => {
  // The confirming source must carry its own proof: a bare claim with the label but no observed models is not a confirmation.
  const bare = identityFor({ servedModelId: REQUESTED, identitySource: SOURCE, identityConfidence: "confirmed" });
  assert.equal(bare.identityConfidence, "unconfirmed");
  assert.equal(bare.servedModelId, null);
  const different = identityFor({ ...read(clean), servedModelId: "claude-sonnet-5-5" });
  assert.notEqual(different.identityConfidence, "confirmed");
  assert.equal(identityPermitsApproval(different), false);
  // A claim of mismatch without a differing observed model is not a mismatch.
  const fake = identityFor({ identityConfidence: "mismatch", identitySource: SOURCE, identityReason: "model_mismatch", observedModels: [{ id: REQUESTED, source: "init" }] });
  assert.equal(fake.identityConfidence, "unconfirmed");
});

test("identityPermitsApproval denies a stored confirmed row whose observed models contradict the request, and keeps historical and legacy rows as they were", () => {
  const good = identityFor(read(clean));
  assert.equal(identityPermitsApproval(good), true);
  assert.equal(identityPermitsApproval({ ...good, observedModels: [...good.observedModels, { id: "claude-sonnet-5-5", source: "modelUsage" }] }), false);
  assert.equal(identityPermitsApproval({ ...good, identityConfidence: "mismatch", servedModelId: null }), false);
  assert.equal(identityPermitsApproval(undefined), true, "a historical row is never reinterpreted");
  assert.equal(identityPermitsApproval({ requestedModelId: "m", servedModelId: "m", identitySource: "provider_output", identityConfidence: "confirmed" }), true);
});

test("the evidence store refuses malformed multi-source identities on write", () => {
  const store = createRoleAptitudeEvidenceStore();
  const row = { adapterId: "claude", modelId: REQUESTED, role: probe.role, probeId: probe.probeId, probeVersion: "1", verdict: "pass" };
  const good = identityFor(read([init(REQUESTED), assistant(DATED), result(usageOf(REQUESTED, "claude-sonnet-5-5"))]));
  const confirmed = identityFor(read(clean));
  const entry = (patch = {}) => ({ id: "claude-sonnet-5-5", source: "modelUsage", ...patch });
  for (const bad of [
    { ...good, observedModels: "claude-sonnet-5-5" },
    { ...good, observedModels: [] },
    { ...good, observedModels: Array.from({ length: 17 }, (_, index) => entry({ id: `claude-model-${index}` })) },
    { ...good, observedModels: [entry({ id: "free text with spaces" })] },
    { ...good, observedModels: [entry({ id: "x".repeat(129) })] },
    { ...good, observedModels: [entry({ source: "stdout" })] },
    { ...good, observedModels: [entry({ tokens: -1 })] },
    { ...good, observedModels: [entry({ tokens: 1.5 })] },
    { ...good, observedModels: [entry({ note: "free text" })] },
    { ...good, observedModels: [REQUESTED] },
    { ...good, observedModels: [entry({ id: REQUESTED })] },
    { ...good, identityReason: "because i said so" },
    { ...good, servedModelId: "claude-sonnet-5-5" },
    { ...good, identitySource: "none" },
    { ...confirmed, observedModels: undefined },
    { ...confirmed, identityReason: "model_mismatch" },
    { ...confirmed, servedModelId: "claude-sonnet-5-5" }
  ]) assert.throws(() => store.recordAttempt({ ...row, identity: bad }), /identity/, JSON.stringify(bad).slice(0, 160));
  assert.doesNotThrow(() => store.recordAttempt({ ...row, identity: good }));
  assert.doesNotThrow(() => store.recordAttempt({ ...row, identity: confirmed }));
});

// ---- the state path ----
const stateOf = (rowOver, identity, extra = {}) => aptitudeStateOf({
  candidate: { adapterId: "claude", modelId: REQUESTED }, role: probe.role, probe,
  evidence: evidenceReaderFromAttempts([{ adapterId: "claude", modelId: REQUESTED, accountKey: "default", role: probe.role, probeId: probe.probeId, probeVersion: "1",
    verdict: "pass", origin: "operational", executionKind: "real-bridge", validatorId: probe.validatorId, validatorVersion: "1",
    finishedAt: "2026-10-20T17:00:17.000Z", durationMs: 1, failedChecks: [], identity, ...rowOver }]), ...extra
});

test("a confirmed claude identity reaches QUALIFIED only through a passing aptitude verdict; a failed verdict stays NOT_QUALIFIED", () => {
  const identity = identityFor(read(clean));
  const pass = stateOf({}, identity);
  assert.equal(pass.state, "QUALIFIED");
  assert.equal(pass.reason, "validated_pass_current_contract");
  const fail = stateOf({ verdict: "fail" }, identity);
  assert.equal(fail.state, "NOT_QUALIFIED");
  assert.notEqual(fail.state, "QUALIFIED");
});

test("a mismatch identity is a pending identity_mismatch, an unconfirmed one identity_unconfirmed; neither qualifies", () => {
  const mismatch = stateOf({}, identityFor(read([init(REQUESTED), assistant(DATED), result(usageOf(REQUESTED, "claude-sonnet-5-5"))])));
  assert.equal(mismatch.state, "PENDING_QUALIFICATION");
  assert.equal(mismatch.reason, "identity_mismatch");
  assert.equal(mismatch.detail.identity.identityConfidence, "mismatch");
  assert.equal(mismatch.detail.identity.identityReason, "model_mismatch");
  assert.ok(mismatch.detail.identity.observedModels.length > 0);
  const unconfirmed = stateOf({}, identityFor(read([init(REQUESTED)])));
  assert.equal(unconfirmed.state, "PENDING_QUALIFICATION");
  assert.equal(unconfirmed.reason, "identity_unconfirmed");
  assert.equal(unconfirmed.detail.identity.identityReason, "no_result_event");
});

// ---- the planner reopens what was pending under the old declaration ----
const price = (modelId, cost = 1) => ({ adapterId: "claude", modelId, costPerTask: cost, priceInputPerMTok: 1, priceOutputPerMTok: 5 });
const planArgs = { probes: [probe], candidates: [price("claude-opus-1-3"), price("claude-haiku-1-1")], capabilityByRole: { Builder: new Map() }, providerCapacity: {}, teamProviders: ["claude"],
  identityCapabilities: servedIdentityCapabilities(["claude"]) };
const baseRow = (modelId, over = {}) => ({ adapterId: "claude", modelId, accountKey: "default", role: "Builder", probeId: probe.probeId, probeVersion: "1", verdict: "pass",
  origin: "operational", executionKind: "real-bridge", validatorId: probe.validatorId, validatorVersion: "1", startedAt: "2026-10-20T17:00:00.000Z",
  finishedAt: "2026-10-20T17:00:17.000Z", durationMs: 1, failedChecks: [], ...over });
const pendingRow = condition => baseRow("claude-haiku-1-1", { identity: { requestedModelId: "claude-haiku-1-1", servedModelId: null, identitySource: "none", identityConfidence: "unconfirmed",
  provider: "claude", adapterVersion: "role-aptitude-invoke/1", probeId: probe.probeId, probeVersion: "1", identityCondition: condition } });
const entryOf = (plan, key) => plan.roles[0].criteria.find(item => item.key === key);

test("a pass pending identity reconciliation under the old claude declaration is reopened; one under the new declaration is not", () => {
  const historical = baseRow("claude-opus-1-3");
  const reopened = entryOf(buildAptitudePlan({ ...planArgs, evidence: evidenceReaderFromAttempts([historical, pendingRow({ source: "stream_init_event", version: "1" })]) }), "claude::claude-haiku-1-1");
  assert.equal(reopened.identityReconciliation.pending, false);
  assert.deepEqual(reopened.identityReconciliation.condition.changed, ["source", "version"]);
  assert.equal(reopened.excluded, undefined, "eligible again");
  assert.deepEqual(reopened.missingProbes, [probe.probeId]);
  const unchanged = entryOf(buildAptitudePlan({ ...planArgs, evidence: evidenceReaderFromAttempts([historical, pendingRow({ source: SOURCE, version: "2" })]) }), "claude::claude-haiku-1-1");
  assert.equal(unchanged.identityReconciliation.pending, true);
  assert.equal(unchanged.excluded.reason, "identity_reconciliation_pending");
});

test("the Codex path is untouched: no declared source, no read, legacy confirmed identities behave as before", () => {
  assert.deepEqual(getServedIdentityCapability("codex"), { source: null, version: "1", reason: "cli_exposes_no_served_model_field" });
  assert.equal(servedModelFromEvents(text([init("gpt-x", "codex")]), "codex", getServedIdentityCapability("codex"), { requestedModelId: "gpt-x" }), null);
  const legacy = buildAttemptIdentity({ requestedModelId: "gpt-x", provider: "codex", probeId: probe.probeId, probeVersion: "1", served: { servedModelId: "gpt-x", identitySource: "provider_output" } });
  assert.deepEqual(Object.keys(legacy).sort(), ["adapterVersion", "identityConfidence", "identitySource", "probeId", "probeVersion", "provider", "requestedModelId", "servedModelId"]);
  assert.equal(identityPermitsApproval(legacy), true);
});

// ---- fail-closed hardening (verifier advisories) ----
const okResult = () => result(usageOf(REQUESTED));
const errResult = () => result(usageOf(REQUESTED), { is_error: true });
const runWith = (...results) => [init(REQUESTED), assistant(DATED), ...results];

test("any error result in the run makes it unconfirmed, whatever its order against a success result", () => {
  for (const results of [[errResult(), okResult()], [okResult(), errResult()], [errResult(), errResult()]]) {
    const served = read(runWith(...results));
    assert.equal(served.identityConfidence, "unconfirmed");
    assert.equal(served.identityReason, "result_error");
    assert.equal(served.servedModelId, null);
  }
});

test("more than one non-error result event is unconfirmed with its own bounded reason", () => {
  const served = read(runWith(okResult(), okResult()));
  assert.equal(served.identityConfidence, "unconfirmed");
  assert.equal(served.identityReason, "multiple_result_events");
  assert.equal(served.servedModelId, null);
  assert.ok(IDENTITY_REASONS.includes("multiple_result_events"));
  assert.match(identityReasonText("multiple_result_events"), /client-reported|result/);
  const identity = identityFor(served);
  assert.equal(identity.identityConfidence, "unconfirmed");
  assert.equal(identity.identityReason, "multiple_result_events");
  assert.doesNotThrow(() => createRoleAptitudeEvidenceStore().recordAttempt({ adapterId: "claude", modelId: REQUESTED, role: probe.role, probeId: probe.probeId, probeVersion: "1", verdict: "pass", identity }));
});

test("is_error passes only as the boolean false or when absent; every other value is an error", () => {
  for (const value of ["true", "false", "", 1, 0, null, {}, []]) {
    const served = read(runWith(result(usageOf(REQUESTED), { is_error: value })));
    assert.equal(served.identityConfidence, "unconfirmed", JSON.stringify(value));
    assert.equal(served.identityReason, "result_error", JSON.stringify(value));
  }
  assert.equal(read(runWith(result(usageOf(REQUESTED), { is_error: false }))).identityConfidence, "confirmed");
  assert.equal(read(runWith(result(usageOf(REQUESTED), { is_error: undefined }))).identityConfidence, "confirmed", "an absent is_error is not an error");
});

const confirmedIdentity = () => identityFor(read(clean));
const store = () => createRoleAptitudeEvidenceStore();
const attemptOf = identity => ({ adapterId: "claude", modelId: REQUESTED, role: probe.role, probeId: probe.probeId, probeVersion: "1", verdict: "pass", identity });

test("a multi-source confirmed row must cover init, message and modelUsage, each equal to the request", () => {
  const good = confirmedIdentity();
  for (const missing of ["init", "message", "modelUsage"]) {
    const fewer = { ...good, observedModels: good.observedModels.filter(item => item.source !== missing) };
    assert.equal(identityPermitsApproval(fewer), false, `without ${missing}`);
    assert.throws(() => store().recordAttempt(attemptOf(fewer)), /identity/, `without ${missing}`);
  }
  const onlyCanonical = { ...good, observedModels: [{ id: REQUESTED, source: "canonicalModel" }] };
  assert.equal(identityPermitsApproval(onlyCanonical), false);
  assert.throws(() => store().recordAttempt(attemptOf(onlyCanonical)), /identity/);
  assert.equal(identityPermitsApproval(good), true);
  assert.doesNotThrow(() => store().recordAttempt(attemptOf(good)));
});

test("an adapter claim of confirmed with fewer than the three sources is downgraded, never kept as confirmed", () => {
  const full = read(clean);
  for (const missing of ["init", "message", "modelUsage"]) {
    const identity = identityFor({ ...full, observedModels: full.observedModels.filter(item => item.source !== missing) });
    assert.notEqual(identity.identityConfidence, "confirmed", `without ${missing}`);
    assert.equal(identity.servedModelId, null);
    assert.equal(identityPermitsApproval(identity), false);
  }
});

test("a stored confirmed row that contradicts or lacks its evidence maps to a pending identity_mismatch and never qualifies", () => {
  const good = confirmedIdentity();
  const contradicted = { ...good, observedModels: [...good.observedModels, { id: "claude-sonnet-5-5", source: "modelUsage" }] };
  const fewer = { ...good, observedModels: good.observedModels.filter(item => item.source !== "init") };
  for (const identity of [contradicted, fewer]) {
    const state = stateOf({}, identity);
    assert.equal(state.state, "PENDING_QUALIFICATION");
    assert.equal(state.reason, "identity_mismatch");
    assert.notEqual(state.state, "QUALIFIED");
  }
  // Only stored-valid rows reach the state: the store refuses to write them, and the file read refuses to load them.
  assert.throws(() => store().recordAttempt(attemptOf(contradicted)), /identity/);
  assert.throws(() => store().recordAttempt(attemptOf(fewer)), /identity/);
});

test("a non-multi-source mismatch claim is never promoted to confirmed, while a legitimate legacy claim still is", () => {
  const legacyBase = { requestedModelId: "gpt-x", provider: "codex", probeId: probe.probeId, probeVersion: "1" };
  const claim = { servedModelId: "gpt-x", identitySource: "provider_output", identityConfidence: "mismatch", identityReason: "model_mismatch" };
  const promoted = buildAttemptIdentity({ ...legacyBase, served: claim });
  assert.notEqual(promoted.identityConfidence, "confirmed");
  assert.equal(promoted.servedModelId, null);
  assert.equal(promoted.identitySource, "none");
  assert.notEqual(promoted.identityReason, "model_mismatch");
  assert.equal(identityPermitsApproval(promoted), false);
  assert.doesNotThrow(() => store().recordAttempt({ ...attemptOf(promoted), adapterId: "codex", modelId: "gpt-x" }));
  const unconfirmedClaim = buildAttemptIdentity({ ...legacyBase, served: { servedModelId: "gpt-x", identitySource: "provider_output", identityConfidence: "unconfirmed" } });
  assert.equal(unconfirmedClaim.identityConfidence, "unconfirmed");
  const legacy = buildAttemptIdentity({ ...legacyBase, served: { servedModelId: "gpt-x", identitySource: "provider_output" } });
  assert.equal(legacy.identityConfidence, "confirmed");
  const explicit = buildAttemptIdentity({ ...legacyBase, served: { servedModelId: "gpt-x", identitySource: "provider_output", identityConfidence: "confirmed" } });
  assert.equal(explicit.identityConfidence, "confirmed");
  assert.equal(explicit.identityReason, undefined, "a legacy confirmation records no multi-source reason");
  assert.equal(identityPermitsApproval(legacy), true);
});

test("a full Claude model id needs a family and a version; a bare family or a variant suffix is an alias request", () => {
  for (const requested of ["claude-opus", "claude-sonnet", "claude-haiku", "claude", "claude-5", "claude-opus-max", "claude-opus-5-max", "claude-opus-5-thinking-high", "claude-opus-5-5-", "claude-opus-5-5-2025", "claude-opus-5-5-1m"]) {
    const served = read([init(requested), assistant(requested), result(usageOf(requested))], requested);
    assert.equal(served.identityConfidence, "unconfirmed", requested);
    assert.equal(served.identityReason, "alias_requested", requested);
  }
});

test("every documented Claude model id is still a full id and is confirmed by a clean run", () => {
  const ids = readClaudeModels().models.map(model => model.id);
  assert.equal(ids.length, 13);
  for (const id of ids) {
    const served = read([init(id), assistant(id), result(usageOf(id))], id);
    assert.equal(served.identityConfidence, "confirmed", id);
    assert.equal(served.servedModelId, id, id);
  }
  assert.equal(read([init("claude-4-sonnet"), assistant("claude-4-sonnet"), result(usageOf("claude-4-sonnet"))], "claude-4-sonnet").identityConfidence, "confirmed", "the reordered version-first form is a full id");
});
