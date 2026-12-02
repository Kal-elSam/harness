import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough, Readable } from "node:stream";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { probeClaudeModelEntitlement, ENTITLEMENT } from "../src/global/observability/claude-model-entitlement.js";
import { createConversationService, buildAccessVerificationPlan } from "../src/global/team/service.js";
import { buildAutomaticExecutionPool, buildCompleteCandidateCatalog } from "../src/global/intelligence/model-candidate-catalog.js";
import { standardCandidates } from "../src/global/intelligence/standard-team.js";
import { buildDefaultTeamBootstrap } from "../src/global/team/default-team-bootstrap.js";
import { accessExclusionReason, resolveProjectRoute, PROJECT_ROUTE_DECISION } from "../src/global/team/project-router.js";
import { isTeamModelExecutable, runTeamExecCli } from "../src/global/team/team-exec.js";
import { routingInputCachePath } from "../src/global/team/routing-input-cache.js";
import { runTeamCli } from "../src/global/team/team-cli.js";
import { writeProjectStrategy } from "../src/global/team/project-strategy-store.js";
import { scoreAvailableModels } from "../src/global/intelligence/model-intelligence.js";
import { buildSingleCallAuthorization } from "../src/global/intelligence/role-aptitude-authorization.js";
import { createScriptedOperationalBridge, scriptedReceiptsForClaim } from "../src/global/intelligence/role-aptitude-bridge.js";
import { EVIDENCE } from "./helpers/synthetic-evidence.js";
import { createRoleAptitudeEvidenceStore } from "../src/global/intelligence/role-aptitude-evidence.js";
import { asTestDoubleInvokeAdapter, runOperationalProbe } from "../src/global/intelligence/role-aptitude-runner.js";
import { billingWorld } from "./helpers/billing-world.js";

// Slice 1, charge prevention: every enforcement point refuses Fable and unknown Claude lines before any spawn or probe,
// even with a cached entitlement of `allowed` (an entitlement never proves subscription inclusion).

const FABLE = "claude-fable-5-1";
const SONNET = "claude-sonnet-5-5";
const allowed = { status: "allowed", reason: null, probedAt: new Date().toISOString() };

function spawnRecorder() {
  const calls = [];
  const spawn = (command, args) => { calls.push({ command, args }); throw new Error("must not spawn"); };
  return { calls, spawn };
}

test("probe boundary: Fable and an unknown Claude line are never probed (zero spawns), reported as blocked by billing", async () => {
  for (const [modelId, state] of [[FABLE, "conditional_subscription"], ["claude-mythos-1", "unknown"]]) {
    const { calls, spawn } = spawnRecorder();
    const result = await probeClaudeModelEntitlement({ modelId, spawn, env: {}, cwd: tmpdir() });
    assert.equal(calls.length, 0, modelId);
    assert.equal(result.status, ENTITLEMENT.UNVERIFIED);
    assert.equal(result.cause, "skipped");
    assert.equal(result.reasonCode, "billing_blocked");
    assert.equal(result.billing.state, state);
    assert.match(result.reason, new RegExp(`${modelId} is blocked by billing \\(${state}\\)`));
  }
});

function serviceHarness({ claudeModels, cache, askProvider } = {}) {
  const probed = [];
  const service = createConversationService({
    resolveRoot: async () => "/repo", homeDir: "/home/nobody", enableProviderProbes: true, now: () => Date.now(),
    listPlans: async () => [], recoverRuns: async () => {},
    inspectExecutionAdapters: () => ["claude", "codex"].map((id) => ({ id, available: true, launchable: true, reason: null })),
    inspectEngramIntegration: () => ({ status: "configured" }),
    readCodexUsage: async () => null, readClaudeUsage: async () => null,
    verifyClaudeSubscriptionAuth: async () => ({ mode: "subscription", subscriptionType: "max" }),
    readClaudeEntitlementCache: async () => cache ?? null, writeClaudeEntitlementCache: async () => {},
    readCursorAccessCache: async () => null, writeCursorAccessCache: async () => {},
    readCodexModels: async () => ({ status: "measured", models: [] }),
    readClaudeModels: () => ({ status: "documented", models: claudeModels }),
    readOpenCodeModels: async () => ({ status: "measured", models: [] }),
    readCursorModels: async () => ({ status: "measured", models: [] }),
    probeClaudeModelEntitlements: async ({ modelIds }) => { probed.push(...modelIds); return modelIds.map((modelId) => ({ modelId, ...allowed })); },
    readArtificialAnalysisModels: async () => ({ status: "unknown", models: [] }),
    readHuggingFaceLeaderboard: async () => ({ status: "unknown", source: null, fetchedAt: null, age: null, entries: [], error: "not mocked" }),
    listRunRecords: async () => [],
    ...(askProvider ? { askProvider } : {})
  });
  return { service, probed };
}

test("verify-access --refresh and the verification plan never include Fable or an unknown Claude line", async () => {
  const claudeModels = [{ id: SONNET }, { id: FABLE }, { id: "claude-mythos-1" }];
  const { service, probed } = serviceHarness({ claudeModels });
  await service.verifyTeamAccess({ cwd: "/repo", refresh: true, providerIds: ["claude"] });
  assert.deepEqual(probed, [SONNET]);
  const plan = buildAccessVerificationPlan({ eligibility: { claude: { ok: true } }, claudeModels, teamProviders: ["claude"] });
  assert.deepEqual(plan.subscriptions[0].checks.map((check) => check.modelId), [SONNET]);
});

test("verifyAnalystAccess refuses a billing-blocked Claude analyst without probing; an included one is still probed", async () => {
  const { service, probed } = serviceHarness({ claudeModels: [{ id: FABLE }, { id: SONNET }] });
  const blocked = await service.verifyAnalystAccess({ cwd: "/repo", model: { adapterId: "claude", modelId: FABLE } });
  assert.deepEqual(probed, []);
  assert.equal(blocked.status, ENTITLEMENT.UNVERIFIED);
  assert.equal(blocked.billing.state, "conditional_subscription");
  assert.match(blocked.reason, /blocked by billing/);
  const included = await service.verifyAnalystAccess({ cwd: "/repo", model: { adapterId: "claude", modelId: SONNET } });
  assert.deepEqual(probed, [SONNET]);
  assert.equal(included.status, ENTITLEMENT.ALLOWED);
});

test("analyst catalog: a cached-allowed Fable stays listed but is not available and never the default; the analysis refuses to launch it", async () => {
  const cache = { fetchedAt: new Date().toISOString(), subscriptionType: "max", models: { [FABLE]: allowed, [SONNET]: allowed } };
  let asked = 0;
  const { service, probed } = serviceHarness({ claudeModels: [{ id: FABLE }, { id: SONNET }], cache, askProvider: async () => { asked += 1; return ""; } });
  const preflight = await service.preflightProject({ cwd: "/repo", mode: "catalog" });
  const fable = preflight.analystCatalog.models.find((model) => model.modelId === FABLE);
  assert.ok(fable, "Fable stays visible in the analyst catalog");
  assert.equal(fable.available, false);
  assert.equal(fable.selectable, false);
  assert.equal(fable.cause, "billing_blocked");
  assert.equal(fable.billing.state, "conditional_subscription");
  assert.notEqual(preflight.analystCatalog.recommendedModel?.candidateKey, `claude::${FABLE}`);
  await assert.rejects(service.runBootstrapAnalysis({ cwd: "/repo", profile: {}, candidates: {}, analyst: { model: { adapterId: "claude", modelId: FABLE } } }),
    /claude-fable-5-1 is blocked by billing \(conditional_subscription\)/);
  assert.equal(asked, 0);
  assert.deepEqual(probed, []);
});

const candidate = (adapterId, modelId, extra = {}) => ({ adapterId, modelId, candidateKey: `${adapterId}::${modelId}`, accessMode: "automatic", entitlement: "allowed", ...extra });

test("automatic execution pool and standard candidates drop Fable at read time; the complete catalog still lists it", () => {
  const pool = [candidate("claude", FABLE), candidate("claude", SONNET), candidate("codex", "gpt-6.2-sol", { entitlement: "not_applicable" })];
  assert.deepEqual(buildAutomaticExecutionPool(pool, { claude: { ok: true }, codex: { ok: true } }).map((row) => row.modelId), [SONNET, "gpt-6.2-sol"]);
  const list = { roles: { Builder: [{ adapterId: "claude", modelId: FABLE }, { adapterId: "claude", modelId: SONNET }] } };
  assert.deepEqual(standardCandidates(list, "Builder", pool).map((row) => row.modelId), [SONNET]);
  const catalog = buildCompleteCandidateCatalog([{ adapterId: "claude", models: [{ id: FABLE }, { id: SONNET }] }], [], { modelEntitlement: { claude: { [FABLE]: allowed } } });
  assert.ok(catalog.some((row) => row.modelId === FABLE), "Fable stays visible in the catalog");
});

const scored = (adapterId, modelId, score) => ({ adapterId, modelId, displayName: modelId, accessMode: "automatic", intelligenceIndex: score, codingIndex: score + 30,
  gpqa: score / 62.5, hle: score / 62.5, priceInputPerMTok: 1, priceOutputPerMTok: 1 });

test("default bootstrap (official preset formation) excludes Fable as blocked by billing with its state and reason", () => {
  const models = [scored("codex", "gpt-6.2-sol", 50), scored("codex", "gpt-6.1-terra", 50), scored("claude", SONNET, 49), scored("claude", FABLE, 95)];
  const built = buildDefaultTeamBootstrap({ models, eligibility: { codex: { ok: true }, claude: { ok: true } } });
  assert.ok(!built.team.some((seat) => seat.modelId === FABLE));
  const [excluded] = built.excluded.filter((item) => item.modelId === FABLE);
  assert.equal(excluded.reason, "billing_blocked");
  assert.equal(excluded.billingState, "conditional_subscription");
  assert.equal(typeof excluded.billingReason, "string");
});

test("project router: an approved Fable seat with a cached allowed entitlement is never routed, fallbacks exclude it", () => {
  // The seat carries benchmark evidence the scorer qualifies, so the block under test is the billing one (03B: an approved seat is not a qualified model).
  const fable = candidate("claude", FABLE, { displayName: "Fable 5.1", ...EVIDENCE.qualified });
  assert.equal(accessExclusionReason(fable, { claude: { ok: true } }, { claude: { [FABLE]: allowed } }), "billing_blocked");
  assert.equal(accessExclusionReason(candidate("claude", SONNET), { claude: { ok: true } }, { claude: { [SONNET]: allowed } }), null);
  const route = resolveProjectRoute({ role: "Builder", strategy: { status: "active", profileFingerprint: "fp", projectTeam: [{ role: "Builder", model: fable, assignmentSource: "recommended" }] },
    eligibility: { claude: { ok: true } }, models: [fable], modelEntitlement: { claude: { [FABLE]: allowed } } });
  assert.notEqual(route.model?.modelId, FABLE);
  assert.equal(route.decision, PROJECT_ROUTE_DECISION.WAIT_FOR_PROJECT_TEAM);
  assert.match(route.why, /blocked by billing \(conditional_subscription\)/);
});

async function execWorld(t) {
  const home = await mkdtemp(join(tmpdir(), "billing-exec-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const calls = [], errors = [];
  return { home, calls, errors, deps: {
    homeDir: home, resolveRoot: async () => home, env: { ...process.env, CODEX_HOME: join(home, "codex-home") },
    stdin: Readable.from(["task\n"]), stdout: { write: () => {} }, stderr: { write: (x) => errors.push(String(x)) },
    isModelExecutable: async () => true, readCatalogs: async () => [], requireSubscriptionSession: false,
    spawn: (command, args) => {
      calls.push({ command, args });
      const child = new EventEmitter();
      child.stdout = new PassThrough(); child.stderr = new PassThrough();
      queueMicrotask(() => { child.stdout.end(""); child.stderr.end("ERROR: Selected model is at capacity. Please try a different model.\n"); child.emit("close", 17, null); });
      return child;
    }
  } };
}

test("team exec: a cached-allowed Fable is not executable and its launch is refused with zero spawns", async (t) => {
  const f = await execWorld(t);
  const path = routingInputCachePath(f.home, f.home);
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, JSON.stringify({ schema: "kairo.routing-input-cache/v2", generatedAt: 10_000_000, eligibility: { claude: { ok: true } },
    models: [{ adapterId: "claude", modelId: FABLE, accessMode: "automatic" }, { adapterId: "claude", modelId: SONNET, accessMode: "automatic" }],
    modelEntitlement: { claude: { [FABLE]: allowed, [SONNET]: allowed } } }));
  assert.equal(await isTeamModelExecutable({ homeDir: f.home, projectRoot: f.home, provider: "claude", model: FABLE, now: () => 10_000_000 }), false);
  assert.equal(await isTeamModelExecutable({ homeDir: f.home, projectRoot: f.home, provider: "claude", model: SONNET, now: () => 10_000_000 }), true);
  const code = await runTeamExecCli({ provider: "claude", model: FABLE, cwd: f.home, role: "odd-worker" }, f.deps);
  assert.equal(code, 1);
  assert.equal(f.calls.length, 0);
  assert.match(f.errors.join(""), /claude-fable-5-1 is blocked by billing \(conditional_subscription\).*nothing was launched/i);
});

test("team exec: an automatic alternative to Fable or a model-less Claude launch (host default) is never spawned", async (t) => {
  for (const next of [{ provider: "claude", model: { modelId: FABLE } }, { provider: "claude", model: { modelId: null } }]) {
    const f = await execWorld(t);
    const code = await runTeamExecCli({ provider: "codex", model: "gpt-test", cwd: f.home, noRecord: true }, { ...f.deps, nextExecRoute: async () => next });
    assert.equal(code, 17);
    assert.equal(f.calls.length, 1, JSON.stringify(next));
    assert.equal(f.calls[0].command, "codex");
    assert.match(f.errors.join(""), /blocked by billing/);
  }
});

test("team show: the Master suggestion never names Fable even when it is the best scored, cached-allowed model", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "billing-show-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await writeProjectStrategy(home, home, { status: "active", approvedAt: "2026-11-01T00:00:00Z", projectTeam: [] });
  const fable = { adapterId: "claude", modelId: FABLE, displayName: "Fable", intelligenceIndex: 54.5, codingIndex: 80, accessMode: "automatic" };
  const sonnet = { ...fable, modelId: SONNET, displayName: "Sonnet", intelligenceIndex: 54.2, codingIndex: 79 };
  const scoredAll = scoreAvailableModels([{ adapterId: "claude", models: [{ id: FABLE }, { id: SONNET }] }],
    [fable, sonnet].map((row) => ({ ...row, slug: row.modelId, name: row.modelId })));
  // A Claude Code session: the Master pool is the Claude models, so Fable is a real candidate the billing gate must remove.
  const deps = { homeDir: home, env: { CLAUDECODE: "1" }, resolveRoot: async () => home, log: () => {},
    getService: async () => ({ pendingTeamProposal: async () => null, snapshot: async () => ({ modelIntelligence: {
      scoredAll, eligibility: { claude: { ok: true } }, modelEntitlement: { claude: { [FABLE]: allowed, [SONNET]: allowed } }, status: "cached", age: "1h" } }) }) };
  const json = await runTeamCli({ teamAction: "show", json: true, cwd: home }, deps);
  assert.equal(json.suggestedMasterOrchestrator.host, "claude-code");
  assert.notEqual(json.suggestedMasterOrchestrator.model?.modelId, FABLE);
  assert.equal(json.suggestedMasterOrchestrator.model?.modelId, SONNET, "the next Claude model is suggested instead of Fable");
});

test("aptitude runner: an operational probe granted for Fable is blocked by billing before any invocation", async () => {
  const authorization = buildSingleCallAuthorization({ provider: "claude", modelId: FABLE, accountKey: "acct-a", roles: ["Explorer"], absoluteTimeoutMs: 5_000, maxOutputBytes: 64_000 });
  let invoked = 0;
  const result = await runOperationalProbe({
    probeId: "explorer.find-symbol-v1", authorization, bridge: createScriptedOperationalBridge(scriptedReceiptsForClaim(authorization)),
    store: createRoleAptitudeEvidenceStore(), invokeAdapter: asTestDoubleInvokeAdapter(async () => { invoked += 1; return {}; })
  });
  assert.equal(invoked, 0);
  assert.equal(result.blocked, true);
  assert.equal(result.code, "billing_blocked");
  assert.equal(result.billing.state, "conditional_subscription");
});

// Item 1 (follow-up): the run-supervisor Claude adapter, quick ask and the aptitude planner intake pass the same policy.
import claudeAdapter from "../src/global/runtime/execution-adapters/claude.js";
import { askProvider } from "../src/global/intelligence/quick-ask.js";
import { buildAptitudePlan } from "../src/global/intelligence/role-aptitude-plan.js";

test("run-supervisor Claude adapter refuses a launch without an explicit model or with a blocked model; an included model still builds", (t) => {
  const world = billingWorld();
  t.after(world.cleanup);
  for (const model of [undefined, null, "", FABLE, "claude-mythos-1"]) {
    assert.throws(() => claudeAdapter.buildLaunch({ task: "t", cwd: world.project, model, env: world.env }), /blocked by billing/, String(model));
  }
  const launch = claudeAdapter.buildLaunch({ task: "t", cwd: world.project, model: SONNET, env: world.env });
  assert.equal(launch.command, "claude");
  assert.deepEqual(launch.args.slice(0, 2), ["--model", SONNET]);
});

test("quick ask refuses a Claude question without an explicit model or with a blocked model, with zero spawns; Codex without a model runs the validated catalog default", async (t) => {
  const world = billingWorld();
  t.after(world.cleanup);
  for (const model of [null, FABLE, "claude-mythos-1"]) {
    const { calls, spawn } = spawnRecorder();
    const answer = await askProvider({ provider: "claude", question: "q", model, cwd: world.project, spawn, sourceEnv: world.env });
    assert.equal(calls.length, 0, String(model));
    assert.equal(answer.status, "error");
    assert.match(answer.error, /^ASK refused: .*blocked by billing/);
  }
  // L8 supersedes A6: a Codex question without a model resolves its effective model, validates it and passes it explicitly.
  const codex = spawnRecorder();
  const answer = await askProvider({ provider: "codex", question: "q", model: null, cwd: world.project, spawn: codex.spawn, sourceEnv: world.env });
  assert.equal(codex.calls.length, 1, "a Codex question without a model reaches its spawn with the resolved model");
  assert.deepEqual(codex.calls[0].args.slice(0, 2), ["--model", "gpt-6.2-sol"]);
  assert.doesNotMatch(String(answer.error), /blocked by billing/);
});

test("aptitude planner intake never plans a billing-blocked model and reports it", () => {
  const candidates = [candidate("claude", FABLE), candidate("claude", SONNET)];
  const plan = buildAptitudePlan({ probes: [{ role: "Builder", probeId: "one" }], candidates, teamProviders: ["claude"] });
  const planned = plan.roles.flatMap((role) => [...role.stage1, ...role.stage2.map((item) => item.model), ...role.candidates]).map((model) => model.modelId);
  assert.ok(!planned.includes(FABLE), planned.join(","));
  assert.ok(planned.includes(SONNET));
  assert.deepEqual(plan.billingBlocked.map((row) => [row.modelId, row.reason, row.billingState]), [[FABLE, "billing_blocked", "conditional_subscription"]]);
});
