import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "../src/cli.js";
import { runPaths } from "../src/global/paths.js";
import { buildAptitudePlan } from "../src/global/intelligence/role-aptitude-plan.js";
import { buildAptitudeAuthorizationRequest, executeAuthorizedAptitudeRun, stage1SnapshotMaterialChanges, buildStage1Snapshot } from "../src/global/intelligence/role-aptitude-run.js";
import { asTestDoubleInvokeAdapter } from "../src/global/intelligence/role-aptitude-runner.js";
import { buildSingleCallAuthorization } from "../src/global/intelligence/role-aptitude-authorization.js";
import { createScriptedOperationalBridge, scriptedReceiptsForClaim } from "../src/global/intelligence/role-aptitude-bridge.js";
import { createRoleAptitudeEvidenceStore } from "../src/global/intelligence/role-aptitude-evidence.js";
import { listRoleAptitudeProbes, materializeProbeWorkspace } from "../src/global/intelligence/role-aptitude-probes.js";
import { createRunInvokeAdapter } from "../src/global/intelligence/role-aptitude-invoke.js";
import { evidenceReaderFromAttempts } from "../src/global/intelligence/role-aptitude-state.js";

const LIMITS = { absoluteTimeoutMs: 600000, maxOutputBytes: 2097152 };

// ---- planner: the owner-approved grant limits enter the plan, its fingerprint and the authorization binding ----
const price = (adapterId, modelId, cost, input, output) => ({ adapterId, modelId, costPerTask: cost, priceInputPerMTok: input, priceOutputPerMTok: output });
const probe = { role: "Builder", probeId: "builder.apply-fix-v1", probeVersion: "1", validatorId: "builder.apply-fix-v1", validatorVersion: "1" };
const candidates = [price("codex", "luna-current", .152, .1, .5), price("codex", "sol-mid", 2.4658, 2, 10), price("claude", "haiku-new", .411, .1, .5)];
const planArgs = { probes: [probe], candidates, capabilityByRole: { Builder: new Map() }, providerCapacity: { codex: { quotaRemainingPercent: 50, quotaPaceFactor: 1 }, claude: { quotaRemainingPercent: 50, quotaPaceFactor: 1 } },
  experimentScope: { providers: ["codex"] } };

test("grant limits set limits.absoluteTimeoutMs/maxOutputBytes values and enter the fingerprint and the request binding", () => {
  const unbound = buildAptitudePlan(planArgs);
  const bound = buildAptitudePlan({ ...planArgs, grantLimits: LIMITS });
  assert.equal(bound.limits.absoluteTimeoutMs.value, 600000);
  assert.equal(bound.limits.maxOutputBytes.value, 2097152);
  assert.equal(bound.fingerprintInputs.limits.absoluteTimeoutMs.value, 600000);
  assert.equal(bound.fingerprintInputs.limits.maxOutputBytes.value, 2097152);
  assert.notEqual(bound.fingerprint, unbound.fingerprint);
  assert.equal(buildAptitudePlan({ ...planArgs, grantLimits: LIMITS }).fingerprint, bound.fingerprint, "same inputs, same fingerprint");
  assert.notEqual(buildAptitudePlan({ ...planArgs, grantLimits: { ...LIMITS, absoluteTimeoutMs: 600001 } }).fingerprint, bound.fingerprint);
  assert.notEqual(buildAptitudePlan({ ...planArgs, grantLimits: { ...LIMITS, maxOutputBytes: 2097153 } }).fingerprint, bound.fingerprint);
  assert.notEqual(buildAptitudePlan({ ...planArgs, grantLimits: { absoluteTimeoutMs: 600000 } }).fingerprint, unbound.fingerprint, "one limit alone binds too");
  const request = buildAptitudeAuthorizationRequest({ plan: bound });
  const unboundRequest = buildAptitudeAuthorizationRequest({ plan: unbound });
  assert.notEqual(request.planFingerprint, unboundRequest.planFingerprint);
  assert.equal(request.planDigest, bound.fingerprint);
  assert.deepEqual(request.grantLimits, { absoluteTimeoutMs: 600000, maxOutputBytes: 2097152 });
  assert.equal("grantLimits" in unboundRequest, false, "an unbound binding keeps its previous shape");
});

test("without grant limits the plan keeps null limit values and the previous fingerprint", () => {
  const plan = buildAptitudePlan(planArgs);
  assert.equal(plan.limits.absoluteTimeoutMs.value, null);
  assert.equal(plan.limits.maxOutputBytes.value, null);
  assert.deepEqual(plan.fingerprintInputs.limits, {
    maxCalls: { value: 1, enforced: true, requiredInGrant: false },
    absoluteTimeoutMs: { value: null, enforced: true, requiredInGrant: true },
    maxOutputBytes: { value: null, enforced: true, requiredInGrant: true },
    tokens: { enforced: false }
  });
  assert.equal(buildAptitudePlan({ ...planArgs, grantLimits: undefined }).fingerprint, plan.fingerprint);
  assert.equal(buildAptitudePlan({ ...planArgs, grantLimits: {} }).fingerprint, plan.fingerprint);
  // Pinned on the commit before this change: the fingerprint of this fixed plan must not drift for unbound plans.
  assert.equal(plan.fingerprint, "e5ddb5deda3c440deb8285a8b4cc7bd4f6407b32723cdba9afc804d10c6d9f81");
});

test("invalid grant limits are refused by the planner", () => {
  for (const bad of [0, -1, 1.5, "600000", NaN, Infinity, null, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => buildAptitudePlan({ ...planArgs, grantLimits: { absoluteTimeoutMs: bad } }), /absoluteTimeoutMs/, String(bad));
    assert.throws(() => buildAptitudePlan({ ...planArgs, grantLimits: { maxOutputBytes: bad } }), /maxOutputBytes/, String(bad));
  }
});

test("plan limit labels state truthfully which captured output the byte bound covers", () => {
  const plan = buildAptitudePlan({ ...planArgs, grantLimits: LIMITS });
  const label = plan.limits.maxOutputBytes.enforcedAs;
  assert.match(label, /transcript/);
  assert.match(label, /Builder/);
  assert.match(label, /Test Runner/);
  assert.match(label, /event/);
  assert.match(label, /not a cap on what the provider generates/);
});

test("identity reason codes have explicit uncertainty entries that keep the previous value", async () => {
  const row = (modelId, identity) => ({
    adapterId: "codex", modelId, accountKey: "default", role: "Builder", probeId: probe.probeId, probeVersion: "1", verdict: "pass", origin: "operational",
    executionKind: "real-bridge", validatorId: probe.validatorId, validatorVersion: "1", startedAt: "2026-10-20T17:00:00.000Z", finishedAt: "2026-10-20T17:00:17.000Z",
    durationMs: 1, failedChecks: [], identity: { requestedModelId: modelId, provider: "codex", adapterVersion: "1", probeId: probe.probeId, probeVersion: "1", ...identity }
  });
  const evidence = evidenceReaderFromAttempts([
    row("luna-current", { servedModelId: null, identitySource: "none", identityConfidence: "unconfirmed" }),
    row("sol-mid", { servedModelId: "other", identitySource: "provider_output", identityConfidence: "confirmed" })
  ]);
  const plan = buildAptitudePlan({ ...planArgs, evidence: await evidence, capabilityByRole: { Builder: new Map(candidates.map(model => [`${model.adapterId}::${model.modelId}`, .5])) } });
  const byKey = Object.fromEntries(plan.roles[0].criteria.map(item => [item.key, item]));
  assert.equal(byKey["codex::luna-current"].reason, "identity_unconfirmed");
  assert.equal(byKey["codex::sol-mid"].reason, "identity_mismatch");
  assert.equal(byKey["codex::luna-current"].uncertainty, .6);
  assert.equal(byKey["codex::sol-mid"].uncertainty, .6);
});

// ---- CLI options ----
test("aptitude-plan and aptitude-run accept --absolute-timeout-ms and --max-output-bytes as strict positive integers", () => {
  for (const action of ["aptitude-plan", "aptitude-run"]) {
    const spaced = parseArgs(["intelligence", action, "--absolute-timeout-ms", "600000", "--max-output-bytes", "2097152"]).options;
    assert.equal(spaced.aptitudeAbsoluteTimeoutMs, 600000);
    assert.equal(spaced.aptitudeMaxOutputBytes, 2097152);
    const joined = parseArgs(["intelligence", action, "--absolute-timeout-ms=600000", "--max-output-bytes=2097152"]).options;
    assert.equal(joined.aptitudeAbsoluteTimeoutMs, 600000);
    assert.equal(joined.aptitudeMaxOutputBytes, 2097152);
    const none = parseArgs(["intelligence", action]).options;
    assert.equal(none.aptitudeAbsoluteTimeoutMs, undefined);
    assert.equal(none.aptitudeMaxOutputBytes, undefined);
  }
  for (const bad of ["0", "-5", "abc", "12abc", "1.5", "", "1e6", "99999999999999999999"]) {
    assert.throws(() => parseArgs(["intelligence", "aptitude-plan", "--absolute-timeout-ms", bad]), /absolute-timeout-ms/, bad);
    assert.throws(() => parseArgs(["intelligence", "aptitude-plan", `--max-output-bytes=${bad}`]), /max-output-bytes/, bad);
  }
  assert.throws(() => parseArgs(["intelligence", "aptitude-plan", "--absolute-timeout-ms"]), /absolute-timeout-ms/);
});

test("the CLI threads the limit options into the plan, the request binding and the aptitude-run recomputation", async t => {
  const { runIntelligenceCli } = await import("../src/global/intelligence-cli.js");
  t.mock.method(console, "log", () => {});
  const deps = {
    readAgentSessionTelemetry: async () => ({ records: [] }), listRunRecords: async () => [],
    preflightProject: async () => ({ candidates: { scoredAll: [{ adapterId: "codex", modelId: "offline", costPerTask: 1 }] } }),
    teamProviders: ["codex"], evidenceReader: evidenceReaderFromAttempts([]),
    // The real Codex declaration has no served-identity source, which blocks planning (T46); this test is about limits,
    // so it injects an adapter that declares one.
    identityCapabilities: { codex: { source: "stream_init_event", version: "1" } },
    createRealBridgeInvokeAdapter: () => assert.fail("tests must never construct a real bridge adapter")
  };
  const options = { intelligenceAction: "aptitude-plan", json: true, aptitudeRoles: ["Builder"], aptitudeProviders: ["codex"] };
  const plain = await runIntelligenceCli(options, {}, deps);
  const bound = await runIntelligenceCli({ ...options, aptitudeAbsoluteTimeoutMs: 600000, aptitudeMaxOutputBytes: 2097152 }, {}, deps);
  assert.equal(plain.limits.absoluteTimeoutMs.value, null);
  assert.equal(bound.limits.absoluteTimeoutMs.value, 600000);
  assert.equal(bound.limits.maxOutputBytes.value, 2097152);
  assert.notEqual(bound.fingerprint, plain.fingerprint);
  const again = await runIntelligenceCli({ ...options, aptitudeAbsoluteTimeoutMs: 600000, aptitudeMaxOutputBytes: 2097152 }, {}, deps);
  assert.equal(again.fingerprint, bound.fingerprint);
  const request = await runIntelligenceCli({ ...options, aptitudeAuthorization: "request", aptitudeAbsoluteTimeoutMs: 600000, aptitudeMaxOutputBytes: 2097152 }, {}, deps);
  assert.deepEqual(request, buildAptitudeAuthorizationRequest({ plan: bound }));
  assert.deepEqual(request.grantLimits, LIMITS);
});

// ---- executor: grants must match a bound plan exactly, before any call ----
const model = { adapterId: "codex", modelId: "offline" };
const other = { adapterId: "claude", modelId: "claude-sonnet-1-9" };
const boundPlan = (extra = {}) => ({
  roles: [{ role: "Explorer", probes: ["explorer.find-symbol-v1"], stage1: [model], stage2: [] }],
  limits: { maxCalls: { value: 1 }, absoluteTimeoutMs: { value: 1000 }, maxOutputBytes: { value: 1000 } }, ...extra
});
function fixture({ plan = boundPlan(), grantOver = {}, cap } = {}) {
  let invokes = 0;
  const request = buildAptitudeAuthorizationRequest({ plan, ...(cap ? { maxCalls: cap } : {}) });
  const grants = [...new Set(request.calls.map(call => call.modelId))].map(modelId => buildSingleCallAuthorization({
    provider: request.calls.find(call => call.modelId === modelId).provider, modelId, accountKey: "test", roles: ["Explorer"],
    maxCalls: request.maxCalls, absoluteTimeoutMs: 1000, maxOutputBytes: 1000, ...grantOver
  }));
  const bridges = new Map(grants.map(grant => [grant.modelId, createScriptedOperationalBridge(scriptedReceiptsForClaim(grant))]));
  const bridge = { verifyIdentity: claim => bridges.get(claim.modelId).verifyIdentity(claim), verifyBilling: claim => (bridges.get(claim.modelId) ?? [...bridges.values()][0]).verifyBilling(claim) };
  const invokeAdapter = asTestDoubleInvokeAdapter(() => { invokes++; return { structured: { definitionPath: "src/compute-total.js", emptyArrayBehavior: "throws TypeError", citations: [{ path: "src/compute-total.js", line: 1 }] }, tokenUsage: { total: 1 } }; });
  return { args: { plan, authorization: { ...request, grants }, invokeAdapter, evidenceStore: createRoleAptitudeEvidenceStore(), bridge }, count: () => invokes };
}

test("grants that match the bound plan limits run", async () => {
  const f = fixture();
  const report = await executeAuthorizedAptitudeRun(f.args);
  assert.equal(f.count(), 1);
  assert.equal(report.results[0].verdict, "pass");
});

for (const [label, over, pattern] of [
  ["a longer absoluteTimeoutMs", { absoluteTimeoutMs: 1001 }, /absoluteTimeoutMs.*1001.*1000/],
  ["a shorter absoluteTimeoutMs", { absoluteTimeoutMs: 999 }, /absoluteTimeoutMs/],
  ["a larger maxOutputBytes", { maxOutputBytes: 1001 }, /maxOutputBytes.*1001.*1000/],
  ["a smaller maxOutputBytes", { maxOutputBytes: 999 }, /maxOutputBytes/]
]) {
  test(`${label} than the bound plan limit refuses before any call`, async () => {
    const f = fixture({ grantOver: over });
    await assert.rejects(executeAuthorizedAptitudeRun(f.args), pattern);
    assert.equal(f.count(), 0);
  });
}

for (const name of ["absoluteTimeoutMs", "maxOutputBytes"]) {
  test(`a grant missing ${name} refuses against a bound plan, before any call`, async () => {
    const f = fixture();
    delete f.args.authorization.grants[0][name];
    await assert.rejects(executeAuthorizedAptitudeRun(f.args), new RegExp(name));
    assert.equal(f.count(), 0);
  });
}

test("a bound plan requires each grant maxCalls to equal the calls bound for its model, never more", async () => {
  const plan = boundPlan({ roles: [{ role: "Explorer", probes: ["explorer.find-symbol-v1"], stage1: [model, other], stage2: [] }], limits: { maxCalls: { value: 2 }, absoluteTimeoutMs: { value: 1000 }, maxOutputBytes: { value: 1000 } } });
  const refused = fixture({ plan });
  await assert.rejects(executeAuthorizedAptitudeRun(refused.args), /maxCalls/);
  assert.equal(refused.count(), 0);
  const exact = fixture({ plan, grantOver: { maxCalls: 1 } });
  const report = await executeAuthorizedAptitudeRun(exact.args);
  assert.equal(exact.count(), 2);
  assert.equal(report.calls, 2);
});

test("a plan with null limits keeps the previous grant behavior", async () => {
  const plan = boundPlan({ limits: { maxCalls: { value: 1 }, absoluteTimeoutMs: { value: null }, maxOutputBytes: { value: null } } });
  const f = fixture({ plan, grantOver: { absoluteTimeoutMs: 1234, maxOutputBytes: 4321 } });
  const report = await executeAuthorizedAptitudeRun(f.args);
  assert.equal(f.count(), 1);
  assert.equal(report.results[0].verdict, "pass");
  const noLimits = fixture({ plan: { roles: boundPlan().roles } });
  assert.equal((await executeAuthorizedAptitudeRun(noLimits.args)).results[0].verdict, "pass");
});

test("a changed limit value is a material change of the stored stage-1 snapshot", () => {
  const plan = buildAptitudePlan({ ...planArgs, grantLimits: LIMITS });
  const snapshot = buildStage1Snapshot(plan);
  assert.deepEqual(stage1SnapshotMaterialChanges(snapshot, plan), []);
  assert.ok(stage1SnapshotMaterialChanges(snapshot, buildAptitudePlan({ ...planArgs, grantLimits: { ...LIMITS, absoluteTimeoutMs: 1000 } })).includes("limits"));
  assert.ok(stage1SnapshotMaterialChanges(snapshot, buildAptitudePlan({ ...planArgs })).includes("limits"));
  const unbound = buildStage1Snapshot(buildAptitudePlan(planArgs));
  assert.deepEqual(stage1SnapshotMaterialChanges(unbound, buildAptitudePlan(planArgs)), []);
});

// ---- Builder and Test Runner capture no transcript: the byte bound covers the captured provider event stream ----
const doneRecord = { state: "completed", tokenUsage: { total: 5 }, startedAt: "2026-10-19T00:00:00Z", completedAt: "2026-10-19T00:00:01Z" };
for (const role of ["Builder", "Test Runner"]) {
  const builderProbe = listRoleAptitudeProbes().find(item => item.role === role);
  if (!builderProbe) continue;
  for (const [label, bytes, limit, exceeded] of [["within", 100, 2000, false], ["exactly at", 2000, 2000, false], ["over", 2001, 2000, true]]) {
    test(`${role}: captured provider events ${label} the output limit ${exceeded ? "are recorded as an error and never approved" : "are accepted"}`, async t => {
      const homeDir = mkdtempSync(join(tmpdir(), "invoke-limit-"));
      t.after(() => rmSync(homeDir, { recursive: true, force: true }));
      const workspace = materializeProbeWorkspace(builderProbe.probeId);
      t.after(workspace.dispose);
      const adapter = createRunInvokeAdapter({ homeDir, startRun: async () => {
        const { runDir, statePath, eventsPath } = runPaths(homeDir, "limit-run");
        mkdirSync(runDir, { recursive: true });
        writeFileSync(statePath, JSON.stringify({ runId: "limit-run", role, tokenUsage: { total: 5 } }));
        writeFileSync(eventsPath, "x".repeat(bytes));
        return { runId: "limit-run", completion: Promise.resolve(doneRecord) };
      } });
      const result = await adapter({ probe: builderProbe, workspaceRoot: workspace.workspaceRoot, identity: { adapterId: "codex", modelId: "offline" }, limits: { absoluteTimeoutMs: 1000, maxOutputBytes: limit } });
      if (exceeded) {
        assert.equal(result.errorKind, "unparsable_output");
        assert.match(result.error, /authorized output limit/);
      } else {
        assert.equal(result.errorKind, null);
      }
      assert.equal(result.transcriptRetained, false, "raw events are scrubbed on both paths");
      assert.equal(existsSync(runPaths(homeDir, "limit-run").eventsPath), false);
    });
  }
}
