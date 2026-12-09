import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";

async function temporaryHome(t) {
  const homeDir = await mkdtemp(join(tmpdir(), "aptitude-cli-"));
  t.after(() => rm(homeDir, { recursive: true, force: true }));
  return homeDir;
}
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "../src/cli.js";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const kairoBin = join(packageRoot, "bin/kairo.js");

// Test fixture only: declares a served-identity source for the adapters used by planner/authorization tests, so they
// exercise planning rather than the adapter-level identity blocker. The real default (Codex declares no source) is
// pinned through the CLI in test/role-aptitude-attempt-aware.test.js, where no declarations are injected.
const DECLARED = Object.freeze({
  codex: Object.freeze({ source: "stream_init_event", version: "1" }),
  claude: Object.freeze({ source: "stream_init_event", version: "1" })
});

function runKairo(args, { env = process.env } = {}) {
  return spawnSync(process.execPath, [kairoBin, ...args], {
    cwd: packageRoot,
    encoding: "utf8",
    env: {
      ...env,
      HARNESS_INK: "0",
      OPENROUTER_API_KEY: "",
      OLLAMA_HOST: "http://127.0.0.1:9"
    }
  });
}

test("intelligence command parses subactions and flags", () => {
  const { command, options } = parseArgs([
    "intelligence",
    "ask",
    "--prompt",
    "hello",
    "--cloud-consent",
    "--paths",
    "src/cli.js,.env",
    "--include-private"
  ]);

  assert.equal(command, "intelligence");
  assert.equal(options.intelligenceAction, "ask");
  assert.equal(options.intelligencePrompt, "hello");
  assert.equal(options.cloudConsent, true);
  assert.equal(options.includePrivate, true);
  assert.deepEqual(options.intelligencePaths, ["src/cli.js", ".env"]);
});

test("intelligence status works in diagnostics mode without backends", () => {
  const result = runKairo(["intelligence", "status", "--json"]);
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.readOnly, true);
  assert.ok(Array.isArray(payload.backends));
  assert.equal(payload.routing.canInvoke, false);
});

test("intelligence route is read-only and explains privacy", () => {
  const result = runKairo(["intelligence", "route", "--task", "explain architecture", "--json"]);
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.readOnly, true);
  assert.ok(payload.routing.reason);
  assert.ok(payload.estimatedTokens >= 0);
});

test("intelligence ask without backend stays diagnostics-safe", () => {
  const result = runKairo(["intelligence", "ask", "--prompt", "ping", "--json"]);
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ok, false);
  assert.equal(payload.diagnosticsOnly, true);
});

test("help documents intelligence command", () => {
  const result = runKairo(["help", "--all"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /intelligence/);
  assert.match(result.stdout, /OPENROUTER_API_KEY/);
});

test("aptitude actions parse and help documents authorization", () => {
  for (const action of ["aptitude-plan", "aptitude-run"]) {
    assert.equal(parseArgs(["intelligence", action, "--json"]).options.intelligenceAction, action);
  }
  const parsed = parseArgs(["intelligence", "aptitude-run", "--authorization", "{}"]);
  assert.equal(parsed.options.aptitudeAuthorization, "{}");
  const help = runKairo(["help", "--all"]);
  assert.match(help.stdout, /aptitude-plan/);
  assert.match(help.stdout, /aptitude-run/);
  assert.match(help.stdout, /--authorization/);
});

test("aptitude-run refuses without authorization and never invokes a runner", async () => {
  const { runIntelligenceCli } = await import("../src/global/intelligence-cli.js");
  let invokes = 0;
  await assert.rejects(runIntelligenceCli({ intelligenceAction: "aptitude-run", cwd: packageRoot }, {}, {
    runOperationalProbe: () => { invokes++; }
  }), /explicit operational authorization/);
  assert.equal(invokes, 0);
  const result = runKairo(["intelligence", "aptitude-run", "--json"]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /explicit operational authorization/);
});

test("aptitude plan uses service preflight test double without running models", async (t) => {
  const { runIntelligenceCli } = await import("../src/global/intelligence-cli.js");
  let preflights = 0;
  let invokes = 0;
  t.mock.method(console, "log", () => {});
  const plan = await runIntelligenceCli({ intelligenceAction: "aptitude-plan", cwd: packageRoot, json: true }, {}, {
    readAgentSessionTelemetry: async () => ({ records: [] }),
    listRunRecords: async () => [],
    identityCapabilities: DECLARED, preflightProject: async ({ cwd, mode }) => {
      preflights++;
      assert.equal(cwd, packageRoot);
      assert.equal(mode, "catalog");
      return { candidates: { scoredAll: [{ adapterId: "codex", modelId: "offline", costPerTask: 1, priceInputPerMTok: 1, priceOutputPerMTok: 2 }], providerCapacity: { codex: { quotaRemainingPercent: 80, quotaPaceFactor: 1 } } } };
    },
    runOperationalProbe: () => { invokes++; }
  });
  assert.equal(preflights, 1);
  assert.equal(invokes, 0);
  assert.equal(plan.roles.length, 8);
  assert.equal(plan.headroomProvider, "codex");
});

test("aptitude plan combines injected session and Kairo telemetry for measured median tokens", async (t) => {
  const { runIntelligenceCli } = await import("../src/global/intelligence-cli.js");
  const homeDir = join(packageRoot, "offline-home");
  const logs = [];
  t.mock.method(console, "log", line => logs.push(line));
  let reads = 0;
  const plan = await runIntelligenceCli({ intelligenceAction: "aptitude-plan", cwd: packageRoot }, {}, {
    homeDir,
    identityCapabilities: DECLARED, preflightProject: async () => ({ candidates: { scoredAll: [
      { adapterId: "codex", modelId: "offline", costPerTask: 1, priceInputPerMTok: 1, priceOutputPerMTok: 2 }
    ] } }),
    readAgentSessionTelemetry: async options => {
      reads++;
      assert.equal(options.projectsDir, join(homeDir, ".claude", "projects"));
      assert.equal(options.sessionsDir, join(process.env.CODEX_HOME ?? join(homeDir, ".codex"), "sessions"));
      return { records: [100, 300, 500].map(total => ({
        provider: "codex", model: "offline", role: "Builder", outcome: "completed",
        completedAt: "2026-10-19T00:00:00Z", tokens: { input: total, output: 0, total }
      })) };
    },
    listRunRecords: async home => {
      reads++;
      assert.equal(home, homeDir);
      return [700, 900].map(total => ({
        agentId: "codex", model: "offline", role: "Builder", state: "completed",
        completedAt: "2026-10-19T00:00:00Z", tokenUsage: { input: total, output: 0, total }
      }));
    }
  });
  assert.equal(reads, 2);
  const builder = plan.roles.find(entry => entry.role === "Builder");
  const estimate = builder.estimate["codex::offline"];
  assert.equal(estimate.tokenSource, "measured");
  assert.equal(estimate.tokens, builder.probes.length * 500);
  assert.ok(logs.some(line => line.includes(`tokens=${estimate.tokens} (measured)`)));
});

test("aptitude plan prints defaults when injected telemetry readers throw", async (t) => {
  const { runIntelligenceCli } = await import("../src/global/intelligence-cli.js");
  const logs = [];
  t.mock.method(console, "log", line => logs.push(line));
  let reads = 0;
  const fail = async () => { reads++; throw new Error("telemetry unavailable"); };
  const plan = await runIntelligenceCli({ intelligenceAction: "aptitude-plan", cwd: packageRoot }, {}, {
    identityCapabilities: DECLARED, preflightProject: async () => ({ candidates: { scoredAll: [
      { adapterId: "codex", modelId: "offline", costPerTask: 1, priceInputPerMTok: 1, priceOutputPerMTok: 2 }
    ] } }),
    readAgentSessionTelemetry: fail,
    listRunRecords: fail
  });
  assert.equal(reads, 2);
  for (const role of plan.roles) {
    const estimate = role.estimate["codex::offline"];
    assert.equal(estimate.tokenSource, "default");
    assert.equal(estimate.tokens, role.probes.length * plan.defaults.tokensPerCall);
  }
  assert.ok(logs.some(line => /tokens=\d+ \(default\)/.test(line)));
  assert.ok(logs.some(line => line.trimStart().startsWith("Totals:")));
});

test("aptitude-run rejects an unbound authorization before discovery", async () => {
  const { runIntelligenceCli } = await import("../src/global/intelligence-cli.js");
  let invokes = 0;
  await assert.rejects(runIntelligenceCli({ intelligenceAction: "aptitude-run", aptitudeAuthorization: {} }, {}, {
    preflightProject: () => { invokes++; throw new Error("must not discover"); }
  }), /authorization/);
  assert.equal(invokes, 0);
});

test("authorization request equals the exact binding checked at run time", async t => {
  const { runIntelligenceCli } = await import("../src/global/intelligence-cli.js");
  const { buildAptitudeAuthorizationRequest } = await import("../src/global/intelligence/role-aptitude-run.js");
  t.mock.method(console, "log", () => {});
  const deps = {
    readAgentSessionTelemetry: async () => ({ records: [] }), listRunRecords: async () => [],
    identityCapabilities: DECLARED, preflightProject: async () => ({ candidates: { scoredAll: [
      { adapterId: "codex", modelId: "offline", costPerTask: 1 }
    ] } }),
    createRealBridgeInvokeAdapter: () => assert.fail("tests must never construct a real bridge adapter")
  };
  const plan = await runIntelligenceCli({ intelligenceAction: "aptitude-plan", json: true }, {}, deps);
  const request = await runIntelligenceCli({ intelligenceAction: "aptitude-plan", aptitudeAuthorization: "request", json: true }, {}, deps);
  assert.deepEqual(request, buildAptitudeAuthorizationRequest({ plan }));
  assert.equal(parseArgs(["intelligence", "aptitude-plan", "--authorization", "request"]).options.aptitudeAuthorization, "request");
});

test("CLI executes request-bound authorization through only an injected test double", async t => {
  const { runIntelligenceCli } = await import("../src/global/intelligence-cli.js");
  const { asTestDoubleInvokeAdapter } = await import("../src/global/intelligence/role-aptitude-runner.js");
  const { buildSingleCallAuthorization } = await import("../src/global/intelligence/role-aptitude-authorization.js");
  const { createScriptedOperationalBridge, scriptedReceiptsForClaim } = await import("../src/global/intelligence/role-aptitude-bridge.js");
  t.mock.method(console, "log", () => {});
  let invokes = 0;
  const deps = {
    homeDir: await temporaryHome(t),
    readAgentSessionTelemetry: async () => ({ records: [] }), listRunRecords: async () => [],
    identityCapabilities: DECLARED, preflightProject: async () => ({ candidates: { scoredAll: [{ adapterId: "codex", modelId: "offline", costPerTask: 1 }] } }),
    invokeAdapter: asTestDoubleInvokeAdapter(() => { invokes++; return { structured: {} }; }),
    createRealBridgeInvokeAdapter: () => assert.fail("no real adapter construction in tests")
  };
  assert.equal(deps.invokeAdapter.executionKind, "test-double");
  const request = await runIntelligenceCli({ intelligenceAction: "aptitude-plan", aptitudeAuthorization: "request" }, {}, deps);
  const grant = buildSingleCallAuthorization({
    provider: "codex", modelId: "offline", accountKey: "test",
    roles: [...new Set(request.calls.map(call => call.role))], maxCalls: request.maxCalls,
    absoluteTimeoutMs: 1000, maxOutputBytes: 1000
  });
  deps.authorizationContext = { bridge: createScriptedOperationalBridge(scriptedReceiptsForClaim(grant)) };
  const report = await runIntelligenceCli({
    intelligenceAction: "aptitude-run", aptitudeAuthorization: JSON.stringify({ ...request, grants: [grant] })
  }, {}, deps);
  assert.equal(report.planFingerprint, request.planFingerprint);
  assert.equal(invokes, request.maxCalls);
  assert.equal(report.calls, request.maxCalls);
});

test("CLI lazily constructs runtime adapter only after exact authorization checks", async t => {
  const { runIntelligenceCli } = await import("../src/global/intelligence-cli.js");
  const { createRunInvokeAdapter } = await import("../src/global/intelligence/role-aptitude-invoke.js");
  const { buildSingleCallAuthorization } = await import("../src/global/intelligence/role-aptitude-authorization.js");
  const { createScriptedOperationalBridge, scriptedReceiptsForClaim } = await import("../src/global/intelligence/role-aptitude-bridge.js");
  const childProcess = (await import("node:child_process")).default;
  const spawn = t.mock.method(childProcess, "spawn", () => assert.fail("no real CLI may spawn"));
  t.mock.method(console, "log", () => {});
  let constructed = 0;
  const calls = [];
  const deps = {
    homeDir: await temporaryHome(t),
    readAgentSessionTelemetry: async () => ({ records: [] }), listRunRecords: async () => [],
    identityCapabilities: DECLARED, preflightProject: async () => ({ candidates: { scoredAll: [{ adapterId: "codex", modelId: "offline", costPerTask: 1 }] } }),
    createRunInvokeAdapter: args => { constructed++; return createRunInvokeAdapter(args); },
    startRun: async args => {
      calls.push(args);
      return { runId: "offline", completion: Promise.resolve({ state: "completed", tokenUsage: { total: 29 }, startedAt: "2026-10-19T00:00:00Z", completedAt: "2026-10-19T00:00:03Z" }) };
    }
  };
  await assert.rejects(runIntelligenceCli({ intelligenceAction: "aptitude-run" }, {}, deps), /authorization/);
  assert.equal(constructed, 0);
  const request = await runIntelligenceCli({ intelligenceAction: "aptitude-plan", aptitudeAuthorization: "request" }, {}, deps);
  const grant = buildSingleCallAuthorization({ provider: "codex", modelId: "offline", accountKey: "test", roles: [...new Set(request.calls.map(call => call.role))], maxCalls: request.maxCalls, absoluteTimeoutMs: 1000, maxOutputBytes: 1000 });
  deps.authorizationContext = { bridge: createScriptedOperationalBridge(scriptedReceiptsForClaim(grant)) };
  const authorization = { ...request, grants: [grant] };
  await assert.rejects(runIntelligenceCli({ intelligenceAction: "aptitude-run", aptitudeAuthorization: { ...authorization, planFingerprint: "wrong" } }, {}, deps), /binding/);
  assert.equal(constructed, 0);
  assert.equal(calls.length, 0);
  const report = await runIntelligenceCli({ intelligenceAction: "aptitude-run", aptitudeAuthorization: authorization }, {}, deps);
  assert.equal(constructed, 1);
  assert.equal(calls.length, request.maxCalls);
  assert.deepEqual(calls.map(call => [call.role, call.agentId, call.model]), request.calls.map(call => [call.role, call.provider, call.modelId]));
  assert.ok(report.results.every(row => row.tokens === 29 && row.durationMs === 3000));
  const { createPersistentRoleAptitudeEvidenceStore } = await import("../src/global/intelligence/role-aptitude-evidence.js");
  const persisted = await createPersistentRoleAptitudeEvidenceStore({ homeDir: deps.homeDir });
  const { getRoleAptitudeProbe } = await import("../src/global/intelligence/role-aptitude-probes.js");
  for (const call of request.calls) {
    const stored = persisted.getLastAttempt({ adapterId: call.provider, modelId: call.modelId,
      accountKey: "test", role: call.role, probeId: call.probeId, probeVersion: getRoleAptitudeProbe(call.probeId).probeVersion });
    assert.equal(stored.tokens, 29);
    assert.equal(stored.durationMs, 3000);
  }
  assert.equal(spawn.mock.callCount(), 0);
});

test("stage 2 authorization request is resolved from stored stage 1 results", async t => {
  const { runIntelligenceCli } = await import("../src/global/intelligence-cli.js");
  const { buildAptitudeAuthorizationRequest } = await import("../src/global/intelligence/role-aptitude-run.js");
  const { createRoleAptitudeEvidenceStore } = await import("../src/global/intelligence/role-aptitude-evidence.js");
  t.mock.method(console, "log", () => {});
  const stage1 = { adapterId: "codex", modelId: "offline" };
  const near = { adapterId: "codex", modelId: "offline-near" };
  const strong = { adapterId: "codex", modelId: "offline-strong" };
  const probeId = "explorer.find-symbol-v1";
  const mixedPlan = { roles: [{ role: "Explorer", probes: [probeId], stage1: [stage1], stage2: [
    { model: near, reason: "within-near-equivalence-band" }, { model: strong, reason: "fallback-if-stage1-fails" }] }] };
  const record = (store, verdict) => store.recordAttempt({ ...stage1, role: "Explorer", probeId, probeVersion: "1", verdict });
  const base = {
    readAgentSessionTelemetry: async () => ({ records: [] }), listRunRecords: async () => [],
    identityCapabilities: DECLARED, preflightProject: async () => ({ candidates: { scoredAll: [] } }),
    buildAptitudePlan: () => mixedPlan
  };
  const options = { intelligenceAction: "aptitude-plan", aptitudeAuthorization: "request-stage-2" };
  await assert.rejects(runIntelligenceCli(options, {}, { ...base, evidenceStore: createRoleAptitudeEvidenceStore() }), /no stage 1 results/);
  const passed = createRoleAptitudeEvidenceStore();
  record(passed, "pass");
  const requestPass = await runIntelligenceCli(options, {}, { ...base, evidenceStore: passed });
  assert.deepEqual(requestPass.calls.map(call => call.modelId), ["offline-near"]);
  const failed = createRoleAptitudeEvidenceStore();
  record(failed, "fail");
  const requestFail = await runIntelligenceCli(options, {}, { ...base, evidenceStore: failed });
  assert.deepEqual(requestFail.calls.map(call => call.modelId), ["offline-near", "offline-strong"]);
  const rows = [{ role: "Explorer", provider: "codex", modelId: "offline", probeId, verdict: "fail" }];
  assert.deepEqual(requestFail, buildAptitudeAuthorizationRequest({ plan: mixedPlan, stage: 2, stageOneResults: rows }));
  const stage1Request = await runIntelligenceCli({ ...options, aptitudeAuthorization: "request" }, {}, { ...base, evidenceStore: failed });
  assert.equal(stage1Request.stage, 1);
});


test("CLI stage 2 request reads stage 1 evidence from an earlier persistent instance", async t => {
  const { runIntelligenceCli } = await import("../src/global/intelligence-cli.js");
  const evidence = await import("../src/global/intelligence/role-aptitude-evidence.js");
  t.mock.method(console, "log", () => {});
  const homeDir = await temporaryHome(t);
  const first = await evidence.createPersistentRoleAptitudeEvidenceStore({ homeDir });
  const stage1 = { adapterId: "codex", modelId: "offline" };
  const probeId = "explorer.find-symbol-v1";
  first.recordAttempt({ ...stage1, role: "Explorer", probeId, probeVersion: "1", verdict: "pass" });
  await first.flush();
  const request = await runIntelligenceCli({ intelligenceAction: "aptitude-plan", aptitudeAuthorization: "request-stage-2" }, {}, {
    homeDir, readAgentSessionTelemetry: async () => ({ records: [] }), listRunRecords: async () => [],
    identityCapabilities: DECLARED, preflightProject: async () => ({ candidates: { scoredAll: [] } }),
    buildAptitudePlan: () => ({ roles: [{ role: "Explorer", probes: [probeId], stage1: [stage1], stage2: [
      { model: { adapterId: "codex", modelId: "near" }, reason: "within-near-equivalence-band" },
      { model: { adapterId: "codex", modelId: "strong" }, reason: "fallback-if-stage1-fails" }
    ] }] })
  });
  assert.equal(request.stage, 2);
  assert.deepEqual(request.calls.map(call => call.modelId), ["near"]);
});

async function cliRunFixture(t, evidenceStoreFor) {
  const { runIntelligenceCli } = await import("../src/global/intelligence-cli.js");
  const { asTestDoubleInvokeAdapter } = await import("../src/global/intelligence/role-aptitude-runner.js");
  const { buildSingleCallAuthorization } = await import("../src/global/intelligence/role-aptitude-authorization.js");
  const { createScriptedOperationalBridge, scriptedReceiptsForClaim } = await import("../src/global/intelligence/role-aptitude-bridge.js");
  t.mock.method(console, "log", () => {});
  const deps = {
    homeDir: await temporaryHome(t),
    readAgentSessionTelemetry: async () => ({ records: [] }), listRunRecords: async () => [],
    identityCapabilities: DECLARED, preflightProject: async () => ({ candidates: { scoredAll: [{ adapterId: "codex", modelId: "offline", costPerTask: 1 }] } }),
    invokeAdapter: asTestDoubleInvokeAdapter(() => ({ structured: {} })),
    createRealBridgeInvokeAdapter: () => assert.fail("no real adapter construction in tests")
  };
  const request = await runIntelligenceCli({ intelligenceAction: "aptitude-plan", aptitudeAuthorization: "request" }, {}, deps);
  const grant = buildSingleCallAuthorization({
    provider: "codex", modelId: "offline", accountKey: "test",
    roles: [...new Set(request.calls.map(call => call.role))], maxCalls: request.maxCalls,
    absoluteTimeoutMs: 1000, maxOutputBytes: 1000
  });
  deps.authorizationContext = { bridge: createScriptedOperationalBridge(scriptedReceiptsForClaim(grant)) };
  if (evidenceStoreFor) deps.evidenceStore = await evidenceStoreFor(deps);
  const run = () => runIntelligenceCli({
    intelligenceAction: "aptitude-run", aptitudeAuthorization: JSON.stringify({ ...request, grants: [grant] })
  }, {}, deps);
  return { run, deps };
}

test("aptitude-run persists evidence to disk before returning", async t => {
  const { createPersistentRoleAptitudeEvidenceStore } = await import("../src/global/intelligence/role-aptitude-evidence.js");
  const { run, deps } = await cliRunFixture(t);
  const report = await run();
  assert.equal(report.evidencePersisted, true);
  const reopened = await createPersistentRoleAptitudeEvidenceStore({ homeDir: deps.homeDir });
  assert.equal(reopened.getLastAttempt({ adapterId: "codex", modelId: "offline", accountKey: "test", role: "Explorer", probeId: "explorer.find-symbol-v1", probeVersion: "1" })?.executionKind, "test-double");
  const { readFile } = await import("node:fs/promises");
  const { harnessHomePaths } = await import("../src/global/paths.js");
  const text = await readFile(harnessHomePaths(deps.homeDir).roleAptitudeEvidencePath, "utf8");
  assert.ok(JSON.parse(text).attempts.length > 0);
});

test("aptitude-run exits non-zero when evidence cannot be flushed", async t => {
  const { createRoleAptitudeEvidenceStore } = await import("../src/global/intelligence/role-aptitude-evidence.js");
  const { run } = await cliRunFixture(t, async () => ({
    ...createRoleAptitudeEvidenceStore(), flush: async () => { throw new Error("disk full"); }
  }));
  await assert.rejects(run(), /evidence was not persisted.*disk full/i);
});

test("CLI default path uses the subscription bridge with injected readers", async t => {
  const { runIntelligenceCli } = await import("../src/global/intelligence-cli.js");
  const { asTestDoubleInvokeAdapter } = await import("../src/global/intelligence/role-aptitude-runner.js");
  const { buildSingleCallAuthorization } = await import("../src/global/intelligence/role-aptitude-authorization.js");
  t.mock.method(console, "log", () => {});
  let invokes = 0;
  const readers = {
    readClaudeAuthStatus: async () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "pro" }),
    readCodexLoginStatus: async () => "Logged in using ChatGPT"
  };
  const deps = {
    homeDir: await temporaryHome(t),
    readAgentSessionTelemetry: async () => ({ records: [] }), listRunRecords: async () => [],
    identityCapabilities: DECLARED, preflightProject: async () => ({ candidates: { scoredAll: [{ adapterId: "codex", modelId: "offline", costPerTask: 1 }] } }),
    invokeAdapter: asTestDoubleInvokeAdapter(() => { invokes++; return { structured: {} }; }),
    subscriptionBridgeOptions: { ...readers, env: {} }
  };
  const request = await runIntelligenceCli({ intelligenceAction: "aptitude-plan", aptitudeAuthorization: "request" }, {}, deps);
  const grant = buildSingleCallAuthorization({
    provider: "codex", modelId: "offline", accountKey: "test",
    roles: [...new Set(request.calls.map(call => call.role))], maxCalls: request.maxCalls,
    absoluteTimeoutMs: 1000, maxOutputBytes: 1000
  });
  const report = await runIntelligenceCli({
    intelligenceAction: "aptitude-run", aptitudeAuthorization: JSON.stringify({ ...request, grants: [grant] })
  }, {}, deps);
  assert.equal(report.calls, request.maxCalls);
  assert.equal(invokes, request.maxCalls);
});

test("CLI default subscription bridge refuses when an API key is in the environment", async t => {
  const { runIntelligenceCli } = await import("../src/global/intelligence-cli.js");
  const { buildSingleCallAuthorization } = await import("../src/global/intelligence/role-aptitude-authorization.js");
  t.mock.method(console, "log", () => {});
  const deps = {
    homeDir: await temporaryHome(t),
    subscriptionBridgeOptions: {
      readClaudeAuthStatus: async () => null,
      readCodexLoginStatus: async () => "Logged in using ChatGPT",
      env: { OPENAI_API_KEY: "x" }
    }
  };
  const grant = buildSingleCallAuthorization({
    provider: "codex", modelId: "offline", accountKey: "test", roles: ["Explorer"], maxCalls: 1,
    absoluteTimeoutMs: 1000, maxOutputBytes: 1000
  });
  await assert.rejects(
    runIntelligenceCli({
      intelligenceAction: "aptitude-run",
      aptitudeAuthorization: JSON.stringify({ planFingerprint: "x", grants: [grant] })
    }, {}, deps),
    /api_key_present/
  );
});

test("aptitude-run warns about retained transcripts and never prints model-controlled text", async t => {
  const { runIntelligenceCli } = await import("../src/global/intelligence-cli.js");
  const { buildSingleCallAuthorization } = await import("../src/global/intelligence/role-aptitude-authorization.js");
  const { createScriptedOperationalBridge, scriptedReceiptsForClaim } = await import("../src/global/intelligence/role-aptitude-bridge.js");
  const { runPaths } = await import("../src/global/paths.js");
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const lines = [];
  t.mock.method(console, "log", (...args) => lines.push(args.join(" ")));
  const secret = "MODEL-CONTROLLED-9f3a/../etc/passwd";
  const homeDir = await temporaryHome(t);
  const deps = {
    homeDir,
    readAgentSessionTelemetry: async () => ({ records: [] }), listRunRecords: async () => [],
    identityCapabilities: DECLARED, preflightProject: async () => ({ candidates: { scoredAll: [{ adapterId: "codex", modelId: "offline", costPerTask: 1 }] } }),
    startRun: async () => {
      const { runDir, eventsPath, transcriptPath } = runPaths(homeDir, "stuck");
      mkdirSync(join(eventsPath, "x"), { recursive: true });
      mkdirSync(runDir, { recursive: true });
      const structured = { definitionPath: secret, emptyArrayBehavior: secret, citations: [{ path: secret, line: 1 }] };
      writeFileSync(transcriptPath, JSON.stringify({ type: "run.transcript", data: { result: JSON.stringify({ structured }) } }) + "\n");
      return { runId: "stuck", completion: Promise.resolve({ state: "completed", startedAt: "2026-10-19T00:00:00Z", completedAt: "2026-10-19T00:00:01Z" }) };
    }
  };
  const request = await runIntelligenceCli({ intelligenceAction: "aptitude-plan", aptitudeAuthorization: "request" }, {}, deps);
  const grant = buildSingleCallAuthorization({ provider: "codex", modelId: "offline", accountKey: "test", roles: [...new Set(request.calls.map(call => call.role))], maxCalls: request.maxCalls, absoluteTimeoutMs: 1000, maxOutputBytes: 1000 });
  deps.authorizationContext = { bridge: createScriptedOperationalBridge(scriptedReceiptsForClaim(grant)) };
  lines.length = 0;
  const report = await runIntelligenceCli({ intelligenceAction: "aptitude-run", aptitudeAuthorization: { ...request, grants: [grant] } }, {}, deps);
  const output = lines.join("\n");
  assert.ok(report.results.every(row => row.transcriptRetained === true));
  assert.match(output, /WARNING: .*transcript.*retained/i);
  assert.ok(!output.includes("MODEL-CONTROLLED"), "model-controlled text must not reach stdout");
  assert.ok(report.results.some(row => row.errorCode));
});

test("--roles and --read-only-roles parse and are documented", () => {
  assert.deepEqual(parseArgs(["intelligence", "aptitude-plan", "--roles", "Explorer,Architect"]).options.aptitudeRoles, ["Explorer", "Architect"]);
  assert.deepEqual(parseArgs(["intelligence", "aptitude-plan", "--roles=Reviewer"]).options.aptitudeRoles, ["Reviewer"]);
  assert.equal(parseArgs(["intelligence", "aptitude-plan", "--read-only-roles"]).options.aptitudeReadOnlyRoles, true);
  const help = runKairo(["help", "--all"]);
  assert.match(help.stdout, /--roles/);
  assert.match(help.stdout, /--read-only-roles/);
});

test("--read-only-roles plans only probes without editable paths", async t => {
  const { runIntelligenceCli } = await import("../src/global/intelligence-cli.js");
  t.mock.method(console, "log", () => {});
  const deps = {
    readAgentSessionTelemetry: async () => ({ records: [] }), listRunRecords: async () => [],
    identityCapabilities: DECLARED, preflightProject: async () => ({ candidates: { scoredAll: [{ adapterId: "codex", modelId: "offline", costPerTask: 1 }] } })
  };
  const { listRoleAptitudeProbes } = await import("../src/global/intelligence/role-aptitude-probes.js");
  const { isAvailableAptitudeRole } = await import("../src/global/intelligence/role-aptitude-plan.js");
  const expected = listRoleAptitudeProbes().filter(p => p.editablePaths.length === 0 && !isAvailableAptitudeRole(p.role)).map(p => p.probeId).sort();
  const plan = await runIntelligenceCli({ intelligenceAction: "aptitude-plan", aptitudeReadOnlyRoles: true, json: true }, {}, deps);
  assert.deepEqual(plan.roles.flatMap(r => r.probes).sort(), expected);
  assert.deepEqual(plan.roles.map(r => r.role).sort(), ["Architect", "Debugger (diagnosis)", "Explorer", "Reviewer", "Test Designer"]);
  await assert.rejects(runIntelligenceCli({ intelligenceAction: "aptitude-plan", aptitudeRoles: ["Bogus"], json: true }, {}, deps), /Bogus/);
});

test("authorization for filtered roles is refused by a run with a different role set", async t => {
  const { runIntelligenceCli } = await import("../src/global/intelligence-cli.js");
  const { asTestDoubleInvokeAdapter } = await import("../src/global/intelligence/role-aptitude-runner.js");
  const { buildSingleCallAuthorization } = await import("../src/global/intelligence/role-aptitude-authorization.js");
  const { createScriptedOperationalBridge, scriptedReceiptsForClaim } = await import("../src/global/intelligence/role-aptitude-bridge.js");
  t.mock.method(console, "log", () => {});
  let invokes = 0;
  const deps = {
    homeDir: await temporaryHome(t),
    readAgentSessionTelemetry: async () => ({ records: [] }), listRunRecords: async () => [],
    identityCapabilities: DECLARED, preflightProject: async () => ({ candidates: { scoredAll: [{ adapterId: "codex", modelId: "offline", costPerTask: 1 }] } }),
    invokeAdapter: asTestDoubleInvokeAdapter(() => { invokes++; return { structured: {} }; }),
    createRealBridgeInvokeAdapter: () => assert.fail("no real adapter construction in tests")
  };
  const filtered = { aptitudeReadOnlyRoles: true };
  const request = await runIntelligenceCli({ intelligenceAction: "aptitude-plan", aptitudeAuthorization: "request", ...filtered }, {}, deps);
  const grant = buildSingleCallAuthorization({
    provider: "codex", modelId: "offline", accountKey: "test",
    roles: [...new Set(request.calls.map(call => call.role))], maxCalls: request.maxCalls,
    absoluteTimeoutMs: 1000, maxOutputBytes: 1000
  });
  deps.authorizationContext = { bridge: createScriptedOperationalBridge(scriptedReceiptsForClaim(grant)) };
  const authorization = JSON.stringify({ ...request, grants: [grant] });
  await assert.rejects(runIntelligenceCli({ intelligenceAction: "aptitude-run", aptitudeAuthorization: authorization }, {}, deps));
  await assert.rejects(runIntelligenceCli({ intelligenceAction: "aptitude-run", aptitudeAuthorization: authorization, aptitudeRoles: ["Explorer"] }, {}, deps));
  assert.equal(invokes, 0);
  const report = await runIntelligenceCli({ intelligenceAction: "aptitude-run", aptitudeAuthorization: authorization, ...filtered }, {}, deps);
  assert.equal(report.planFingerprint, request.planFingerprint);
  assert.equal(invokes, request.maxCalls);
});

test("CLI report carries error verdict, tokens and launch diagnostic for a failed Codex run", async t => {
  const { runIntelligenceCli } = await import("../src/global/intelligence-cli.js");
  const { buildSingleCallAuthorization } = await import("../src/global/intelligence/role-aptitude-authorization.js");
  const { createScriptedOperationalBridge, scriptedReceiptsForClaim } = await import("../src/global/intelligence/role-aptitude-bridge.js");
  const { runPaths } = await import("../src/global/paths.js");
  const { mkdirSync, writeFileSync } = await import("node:fs");
  t.mock.method(console, "log", () => {});
  const homeDir = await temporaryHome(t);
  const deps = {
    homeDir,
    readAgentSessionTelemetry: async () => ({ records: [] }), listRunRecords: async () => [],
    identityCapabilities: DECLARED, preflightProject: async () => ({ candidates: { scoredAll: [{ adapterId: "codex", modelId: "offline", costPerTask: 1 }] } }),
    startRun: async () => {
      const { runDir, eventsPath } = runPaths(homeDir, "cli-fail");
      mkdirSync(runDir, { recursive: true });
      writeFileSync(eventsPath, JSON.stringify({ type: "process.stdout", data: { line: "unexpected argument --nope" } }) + "\n");
      return { runId: "cli-fail", completion: Promise.resolve({ state: "failed", error: "Process exited with code 1", exitCode: 1, tokenUsage: { input: 7, output: 3, total: null }, startedAt: "2026-10-19T00:00:00Z", completedAt: "2026-10-19T00:00:01Z" }) };
    }
  };
  const request = await runIntelligenceCli({ intelligenceAction: "aptitude-plan", aptitudeAuthorization: "request" }, {}, deps);
  const grant = buildSingleCallAuthorization({ provider: "codex", modelId: "offline", accountKey: "test", roles: [...new Set(request.calls.map(call => call.role))], maxCalls: request.maxCalls, absoluteTimeoutMs: 1000, maxOutputBytes: 1000 });
  deps.authorizationContext = { bridge: createScriptedOperationalBridge(scriptedReceiptsForClaim(grant)) };
  const report = await runIntelligenceCli({ intelligenceAction: "aptitude-run", aptitudeAuthorization: { ...request, grants: [grant] } }, {}, deps);
  const row = report.results[0];
  assert.equal(row.verdict, "error");
  assert.equal(row.errorKind, "run_failed");
  assert.equal(row.tokens, 10);
  assert.deepEqual(row.tokenUsage, { input: 7, output: 3, total: 10 });
  assert.deepEqual(row.launchDiagnostic, { exitCode: 1, stderrFirstLine: "unexpected argument --nope" });
});

async function snapshotTree(dir) {
  const { readdir, readFile } = await import("node:fs/promises");
  const out = {};
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
    const path = join(entry.parentPath ?? entry.path, entry.name);
    out[path] = entry.isFile() ? await readFile(path, "utf8") : "<dir>";
  }
  return out;
}

async function planWithEvidenceFile(t, evidenceText) {
  const { runIntelligenceCli } = await import("../src/global/intelligence-cli.js");
  const { harnessHomePaths } = await import("../src/global/paths.js");
  const { mkdir, writeFile } = await import("node:fs/promises");
  const home = await temporaryHome(t);
  const path = harnessHomePaths(home).roleAptitudeEvidencePath;
  await mkdir(dirname(path), { recursive: true });
  if (evidenceText !== null) await writeFile(path, evidenceText);
  const before = await snapshotTree(home);
  const logs = [];
  t.mock.method(console, "log", line => logs.push(line));
  const plan = await runIntelligenceCli({ intelligenceAction: "aptitude-plan", cwd: packageRoot, aptitudeRoles: ["Builder"] }, {}, {
    homeDir: home, teamProviders: ["codex"],
    readAgentSessionTelemetry: async () => ({ records: [] }), listRunRecords: async () => [],
    identityCapabilities: DECLARED, preflightProject: async () => ({ candidates: { scoredAll: [
      { adapterId: "codex", modelId: "reused", costPerTask: 1, priceInputPerMTok: 1, priceOutputPerMTok: 2 },
      { adapterId: "codex", modelId: "fresh", costPerTask: 2, priceInputPerMTok: 1, priceOutputPerMTok: 2 }
    ] } })
  });
  assert.deepEqual(await snapshotTree(home), before, "planning must not write or create any file under the harness home");
  return { plan, logs };
}

test("aptitude plan reads own evidence read-only, reuses a valid pass and shows state, justification and fingerprint", async t => {
  const { probeForRole } = await import("../src/global/intelligence/role-aptitude-probes.js");
  const builder = probeForRole("Builder");
  const rows = [{ adapterId: "codex", modelId: "reused", accountKey: "default", role: "Builder", probeId: builder.probeId,
    probeVersion: builder.probeVersion, verdict: "pass", origin: "operational", executionKind: "real-bridge",
    validatorId: builder.validatorId, validatorVersion: builder.validatorVersion, finishedAt: "2026-10-20T17:00:00.000Z", durationMs: 1 }];
  const { plan, logs } = await planWithEvidenceFile(t, JSON.stringify({ schemaVersion: 1, attempts: rows }));
  const role = plan.roles[0];
  assert.deepEqual(role.excluded.map(item => [item.key, item.reason]), [["codex::reused", "evidence_reused"]]);
  assert.deepEqual(role.stage1.map(model => model.modelId), ["fresh"]);
  assert.match(plan.fingerprint, /^[0-9a-f]{64}$/);
  const text = logs.join("\n");
  assert.match(text, /planning is not authorization/);
  assert.match(text, /fingerprint [0-9a-f]{64}/);
  assert.match(text, /Stage 1: codex::fresh — rank 1\/1 .*state PENDING_QUALIFICATION\/no_evidence/);
  assert.match(text, /Excluded: codex::reused — evidence_reused \(QUALIFIED\)/);
  assert.match(text, /estimate \(not enforced by the execution mechanism\)/);
  assert.match(text, /billingCertainty=no_additional_charge; pay-as-you-go: no/);
});

test("aptitude plan with an unreadable evidence store is PENDING evidence_unreadable and leaves the file untouched", async t => {
  for (const text of ["{not json", JSON.stringify({ schemaVersion: 9, attempts: [] })]) {
    const { plan, logs } = await planWithEvidenceFile(t, text);
    assert.ok(plan.roles[0].criteria.every(item => item.state === "PENDING_QUALIFICATION" && item.reason === "evidence_unreadable"));
    assert.equal(plan.roles[0].excluded.length, 0);
    assert.match(logs.join("\n"), /UNREADABLE/);
  }
});

test("aptitude plan with no evidence file yet is PENDING no_evidence", async t => {
  const { plan } = await planWithEvidenceFile(t, null);
  assert.ok(plan.roles[0].criteria.every(item => item.reason === "no_evidence"));
});

test("aptitude plan wiring never touches the router, strategy or approved-team modules", async () => {
  const { readFileSync } = await import("node:fs");
  const source = readFileSync(join(packageRoot, "src/global/intelligence-cli.js"), "utf8");
  const slice = source.slice(source.indexOf("async function printAptitudePlan"));
  assert.doesNotMatch(slice, /project-router|project-strategy|approvedTeam|writeAtomicJson|writeFile/);
});

// ---- T42: experiment scope (--providers), snapshot-bound stage 2, read-only planning ----
const scopeDeps = (homeDir, extra = {}) => ({
  homeDir, readAgentSessionTelemetry: async () => ({ records: [] }), listRunRecords: async () => [],
  teamProviders: ["claude", "codex"],
  identityCapabilities: DECLARED, preflightProject: async () => ({ candidates: { scoredAll: [
    { adapterId: "codex", modelId: "cx-a", costPerTask: 1 }, { adapterId: "codex", modelId: "cx-near", costPerTask: 4 },
    { adapterId: "claude", modelId: "cl-b", costPerTask: 2 }
  ] } }),
  createRealBridgeInvokeAdapter: () => assert.fail("tests must never construct a real bridge adapter"),
  ...extra
});
const withCapability = async () => {
  const { buildAptitudePlan } = await import("../src/global/intelligence/role-aptitude-plan.js");
  const caps = new Map([["codex::cx-a", .6], ["codex::cx-near", .61], ["claude::cl-b", .59]]);
  return args => buildAptitudePlan({ ...args, capabilityByRole: Object.fromEntries(["Explorer", "Builder"].map(role => [role, caps])) });
};

test("--providers and --snapshot parse as plan options and the help states the experiment scope; model pinning has no option", () => {
  assert.deepEqual(parseArgs(["intelligence", "aptitude-plan", "--providers", "codex,claude,codex"]).options.aptitudeProviders, ["codex", "claude"]);
  assert.deepEqual(parseArgs(["intelligence", "aptitude-run", "--providers=codex"]).options.aptitudeProviders, ["codex"]);
  assert.equal(parseArgs(["intelligence", "aptitude-plan", "--json"]).options.aptitudeProviders, undefined);
  assert.equal(parseArgs(["intelligence", "aptitude-plan", "--authorization", "request-stage-2", "--snapshot", "a".repeat(64)]).options.aptitudeSnapshot, "a".repeat(64));
  for (const bad of ["", "a b", "x/y", ","]) assert.throws(() => parseArgs(["intelligence", "aptitude-plan", "--providers", bad]), /--providers/);
  for (const pin of ["--candidate", "--pin", "--candidate-model"]) assert.throws(() => parseArgs(["intelligence", "aptitude-plan", pin, "m"]), /Unknown option/);
  // The pre-existing global --model flag is not read by any aptitude planning code.
  const aptitudeSource = readFileSync(join(packageRoot, "src/global/intelligence-cli.js"), "utf8");
  assert.doesNotMatch(aptitudeSource, /options\.model\b/);
  const help = runKairo(["help", "--all"]).stdout;
  assert.match(help, /--providers/);
  assert.match(help, /experiment scope/i);
  assert.match(help, /never persisted/i);
  assert.match(help, /--snapshot/);
});

test("aptitude-plan --providers restricts one plan, records the scope, selects by criteria and writes nothing anywhere", async t => {
  const { runIntelligenceCli } = await import("../src/global/intelligence-cli.js");
  const { readdir } = await import("node:fs/promises");
  t.mock.method(console, "log", () => {});
  const homeDir = await temporaryHome(t);
  const buildAptitudePlan = await withCapability();
  const deps = scopeDeps(homeDir, { buildAptitudePlan });
  const plan = await runIntelligenceCli({ intelligenceAction: "aptitude-plan", aptitudeProviders: ["codex"], aptitudeRoles: ["Builder"], json: true }, {}, deps);
  assert.deepEqual(plan.experimentScope, { providers: ["codex"], persisted: false });
  assert.deepEqual(plan.roles[0].stage1.map(model => model.adapterId), ["codex"]);
  assert.equal(plan.roles[0].criteria.every(item => item.adapterId === "codex"), true);
  assert.equal(plan.totals.calls, 1);
  const request = await runIntelligenceCli({ intelligenceAction: "aptitude-plan", aptitudeProviders: ["codex"], aptitudeRoles: ["Builder"], aptitudeAuthorization: "request" }, {}, deps);
  assert.equal(request.calls.length, 1);
  assert.equal(request.maxCalls, 1);
  assert.deepEqual(request.experimentScope, { providers: ["codex"], persisted: false });
  assert.equal(request.stage1Snapshot.snapshotDigest, request.snapshotDigest);
  const unscoped = await runIntelligenceCli({ intelligenceAction: "aptitude-plan", aptitudeRoles: ["Builder"], json: true }, {}, deps);
  assert.equal(unscoped.experimentScope, null);
  assert.notEqual(unscoped.fingerprint, plan.fingerprint);
  assert.deepEqual(await readdir(homeDir), [], "planning and requesting an authorization never write to the home directory");
  // The scope is applied to this plan only: nothing is remembered for the next call.
  const again = await runIntelligenceCli({ intelligenceAction: "aptitude-plan", aptitudeRoles: ["Builder"], json: true }, {}, deps);
  assert.equal(again.fingerprint, unscoped.fingerprint);
});

test("aptitude-plan rejects unknown experiment providers explicitly", async t => {
  const { runIntelligenceCli } = await import("../src/global/intelligence-cli.js");
  t.mock.method(console, "log", () => {});
  const homeDir = await temporaryHome(t);
  await assert.rejects(runIntelligenceCli({ intelligenceAction: "aptitude-plan", aptitudeProviders: ["nope"], json: true }, {}, scopeDeps(homeDir)), /Unknown aptitude experiment provider\(s\): nope/);
  await assert.rejects(runIntelligenceCli({ intelligenceAction: "aptitude-plan", aptitudeProviders: ["opencode"], json: true }, {}, scopeDeps(homeDir)), /Unknown aptitude experiment provider/);
});

async function stageTwoFixture(t) {
  const { runIntelligenceCli } = await import("../src/global/intelligence-cli.js");
  const { asTestDoubleInvokeAdapter } = await import("../src/global/intelligence/role-aptitude-runner.js");
  const { buildSingleCallAuthorization } = await import("../src/global/intelligence/role-aptitude-authorization.js");
  const { createScriptedOperationalBridge, scriptedReceiptsForClaim } = await import("../src/global/intelligence/role-aptitude-bridge.js");
  t.mock.method(console, "log", () => {});
  const homeDir = await temporaryHome(t);
  const buildAptitudePlan = await withCapability();
  const answer = { structured: { definitionPath: "src/compute-total.js", emptyArrayBehavior: "throws TypeError", citations: [{ path: "src/compute-total.js", line: 1 }] }, tokenUsage: { total: 3 } };
  let invokes = 0;
  const base = scopeDeps(homeDir, { buildAptitudePlan, accountKey: "test", teamProviders: ["codex"],
    preflightProject: async () => ({ candidates: { scoredAll: [{ adapterId: "codex", modelId: "cx-a", costPerTask: 1 }, { adapterId: "codex", modelId: "cx-near", costPerTask: 4 }] } }),
    invokeAdapter: asTestDoubleInvokeAdapter(() => { invokes++; return answer; }) });
  const planOptions = { intelligenceAction: "aptitude-plan", aptitudeRoles: ["Explorer"] };
  const grantFor = (modelId, request) => buildSingleCallAuthorization({ provider: "codex", modelId, accountKey: "test", roles: ["Explorer"], maxCalls: request.maxCalls, absoluteTimeoutMs: 1000, maxOutputBytes: 1000 });
  const execute = (authorization, grant) => runIntelligenceCli({ intelligenceAction: "aptitude-run", aptitudeRoles: ["Explorer"], aptitudeAuthorization: JSON.stringify({ ...authorization, grants: [grant] }) }, {},
    { ...base, authorizationContext: { bridge: createScriptedOperationalBridge(scriptedReceiptsForClaim(grant)) } });
  return { runIntelligenceCli, homeDir, base, planOptions, grantFor, execute, invokes: () => invokes };
}

test("an authorized stage-1 run persists the snapshot and stage 2 continues from it, not from a replan", async t => {
  const f = await stageTwoFixture(t);
  const { readdir } = await import("node:fs/promises");
  const request = await f.runIntelligenceCli({ ...f.planOptions, aptitudeAuthorization: "request" }, {}, f.base);
  assert.deepEqual(request.calls.map(call => call.modelId), ["cx-a"]);
  const snapshotDir = (await import("../src/global/intelligence/role-aptitude-run.js")).createStage1SnapshotStore({ homeDir: f.homeDir }).directory;
  await assert.rejects(readdir(snapshotDir), /ENOENT/, "requesting writes nothing");
  const report = await f.execute(request, f.grantFor("cx-a", request));
  assert.equal(report.snapshotDigest, request.snapshotDigest);
  assert.deepEqual(await readdir(snapshotDir), [`${request.snapshotDigest}.json`]);
  // A fresh replan now sees the stage-1 evidence and moves on to other candidates: it is a different plan.
  const replanned = await f.runIntelligenceCli({ ...f.planOptions, json: true }, {}, f.base);
  assert.notEqual(replanned.fingerprint, request.planFingerprint);
  const request2 = await f.runIntelligenceCli({ ...f.planOptions, aptitudeAuthorization: "request-stage-2", aptitudeSnapshot: request.snapshotDigest }, {}, f.base);
  assert.equal(request2.stage, 2);
  assert.deepEqual(request2.calls.map(call => call.modelId), ["cx-near"]);
  assert.equal(request2.snapshotDigest, request.snapshotDigest);
  assert.equal(request2.stage1Snapshot, undefined);
  const before = f.invokes();
  const grant2 = f.grantFor("cx-near", request2);
  const report2 = await f.execute({ ...request2, stage1Report: { completedAt: report.completedAt, results: report.results }, issuedAt: new Date(Date.now() + 5000).toISOString() }, grant2);
  assert.equal(report2.stage, 2);
  assert.equal(f.invokes() - before, 1);
});

test("stage 2 is refused without a usable snapshot or after a material change, and demands replanning", async t => {
  const f = await stageTwoFixture(t);
  const { createStage1SnapshotStore } = await import("../src/global/intelligence/role-aptitude-run.js");
  const { writeFile, chmod } = await import("node:fs/promises");
  const request = await f.runIntelligenceCli({ ...f.planOptions, aptitudeAuthorization: "request" }, {}, f.base);
  const stage2 = (extra = {}, deps = f.base) => f.runIntelligenceCli({ ...f.planOptions, aptitudeAuthorization: "request-stage-2", ...extra }, {}, deps);
  await assert.rejects(stage2(), /request-stage-2 requires --snapshot/);
  await assert.rejects(stage2({ aptitudeSnapshot: "not-hex" }), /snapshot.*invalid_digest|64 lowercase hex/);
  await assert.rejects(stage2({ aptitudeSnapshot: request.snapshotDigest }), /snapshot unavailable \(missing\).*replan/i);
  const store = createStage1SnapshotStore({ homeDir: f.homeDir });
  await store.write(request.stage1Snapshot);
  // Without stage-1 results the continuation is refused, exactly as before.
  await assert.rejects(stage2({ aptitudeSnapshot: request.snapshotDigest }), /no stage 1 results/);
  const first = await f.execute(request, f.grantFor("cx-a", request)).catch(error => error);
  assert.equal(first instanceof Error, false, "stage 1 reruns idempotently against the already stored snapshot");
  const ok = await stage2({ aptitudeSnapshot: request.snapshotDigest });
  assert.deepEqual(ok.calls.map(call => call.modelId), ["cx-near"]);
  // Material changes: another candidate set, another scope, another provider set.
  const grown = { ...f.base, preflightProject: async () => ({ candidates: { scoredAll: [
    { adapterId: "codex", modelId: "cx-a", costPerTask: 1 }, { adapterId: "codex", modelId: "cx-near", costPerTask: 4 }, { adapterId: "codex", modelId: "cx-new", costPerTask: 1 }] } }) };
  await assert.rejects(stage2({ aptitudeSnapshot: request.snapshotDigest }, grown), /material change \(candidateSet\).*replan.*new authorization/i);
  await assert.rejects(stage2({ aptitudeSnapshot: request.snapshotDigest, aptitudeProviders: ["codex"] }), /material change \(experimentScope/i);
  // A damaged stored snapshot is refused, never repaired.
  await chmod(store.pathFor(request.snapshotDigest), 0o600);
  await writeFile(store.pathFor(request.snapshotDigest), "{broken");
  await assert.rejects(stage2({ aptitudeSnapshot: request.snapshotDigest }), /snapshot unavailable \(corrupt\)/);
});

test("a stage-2 run authorization without the snapshot binding is refused for a fingerprinted plan", async t => {
  const f = await stageTwoFixture(t);
  const request = await f.runIntelligenceCli({ ...f.planOptions, aptitudeAuthorization: "request" }, {}, f.base);
  const report = await f.execute(request, f.grantFor("cx-a", request));
  const unbound = { ...request, stage: 2, calls: [], issuedAt: new Date(Date.now() + 5000).toISOString(), stage1Report: { completedAt: report.completedAt, results: report.results } };
  delete unbound.snapshotDigest;
  delete unbound.stage1Snapshot;
  await assert.rejects(f.execute(unbound, f.grantFor("cx-near", request)), /stage 2 requires the stage-1 snapshot binding/);
});
