import test from "node:test";
import { claudeAccessFor } from "./helpers/claude-access.js";
import { EVIDENCE, scoredSeats, withEvidence } from "./helpers/synthetic-evidence.js";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildClaudeEntitlementVerifyCostStatement,
  buildUnverifiedClaudePreflightNotice,
  createConversationService
} from "../src/global/team/service.js";
import { ENTITLEMENT } from "../src/global/observability/claude-model-entitlement.js";
import { DEFAULT_ENTITLEMENT_TTL_MS } from "../src/global/observability/claude-entitlement-store.js";


// runBootstrapAnalysis now takes the per-project analysis lock; these tests
// use a fake homeDir, so they grant it in memory.
const grantedLock = async () => ({ acquired: true, release: async () => {} });
test("conversation service projects a provider-neutral durable timeline", async () => {
  const calls = [];
  const status = {
    taskId: "task-id", state: "awaiting_approval", provider: "codex", model: null,
    baseHead: "a".repeat(40), createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:01Z",
    artifacts: { task: ".ai/tasks/task-id/task.md", plan: ".ai/tasks/task-id/plan.md" }
  };
  const service = createConversationService({
    resolveRoot: async () => "/repo",
    listPlans: async () => [status],
    createPlan: async (input) => { calls.push(input); return { status, reused: false }; },
    readPlan: async () => ({ status, taskMarkdown: "# Task", planMarkdown: "# Plan" }),
    transition: async (_root, _id, decision) => ({ status: { ...status, state: decision } }),
    recoverRuns: async () => {}, readExecution: async () => null,
    inspectExecutionAdapters: () => [],
    inspectEngramIntegration: () => ({ status: "unconfigured" })
  });
  const snapshot = await service.snapshot({ cwd: "/repo/subdir" });
  assert.equal(snapshot.schema, "kairo.conversation/v1");
  assert.equal(snapshot.governance.methodologyOwner, "gentle-ai");
  assert.equal(snapshot.governance.approvalIsExecutionConsent, false);
  assert.equal(snapshot.timeline[0].execution.state, "not_started");
  assert.equal(snapshot.timeline[0].planReady, true);

  await service.submitArchitecture({ cwd: "/repo", task: "Plan auth" });
  assert.equal(calls[0].cwd, "/repo");
  const shown = await service.showPlan({ cwd: "/repo", taskId: "task-id" });
  assert.equal(shown.planMarkdown, "# Plan");
  const approved = await service.decidePlan({ cwd: "/repo", taskId: "task-id", decision: "approved" });
  assert.equal(approved.approval, "approved");
  assert.equal(approved.execution.state, "not_started");
});

test("snapshot populates real provider and integration status instead of leaving them empty", async () => {
  const service = createConversationService({
    resolveRoot: async () => "/repo",
    listPlans: async () => [],
    recoverRuns: async () => {},
    inspectExecutionAdapters: ({ cwd }) => {
      assert.equal(cwd, "/repo");
      return [
        { id: "codex", label: "Codex", available: true, launchable: true, reason: null },
        { id: "opencode", label: "OpenCode", available: true, launchable: false, reason: "billing unverified" },
        { id: "cursor", label: "Cursor", available: false, launchable: false, reason: "Cursor CLI is not on PATH." }
      ];
    },
    inspectEngramIntegration: () => ({ status: "configured" }),
    // Hermetic: without this the default reads the REAL ~/.harness runs, so any real Kairo run
    // changes the provider line ("ENABLED · N tokens (...)") and breaks this exact-status assertion.
    listRunRecords: async () => []
  });

  const snapshot = await service.snapshot({ cwd: "/repo" });
  assert.equal(snapshot.providers.Codex.status, "ENABLED");
  assert.equal(snapshot.providers.OpenCode.status, "LIMITED · billing unverified");
  assert.equal(snapshot.providers.Cursor.status, "MISSING · Cursor CLI is not on PATH.");
  assert.equal(snapshot.integrations.engram.status, "configured");
});

test("snapshot aggregates real per-run token usage into the matching provider line", async () => {
  const service = createConversationService({
    resolveRoot: async () => "/repo",
    listPlans: async () => [],
    recoverRuns: async () => {},
    inspectExecutionAdapters: () => [
      { id: "codex", label: "Codex", available: true, launchable: true, reason: null }
    ],
    inspectEngramIntegration: () => ({ status: "configured" }),
    listRunRecords: async (homeDir, { limit }) => {
      assert.equal(limit, 50);
      return [
        { agentId: "codex", tokenUsage: { input: 100, output: 50, total: 150 } },
        { agentId: "codex", tokenUsage: { input: 20, output: 10, total: 30 } },
        { agentId: "claude", tokenUsage: { input: 5, output: 5, total: 10 } },
        { agentId: "codex", tokenUsage: null }
      ];
    }
  });

  const snapshot = await service.snapshot({ cwd: "/repo" });
  assert.equal(snapshot.providers.Codex.status, "ENABLED · 180 tokens (2 runs via Kairo)");
});

test("snapshot surfaces real Claude session/weekly usage percentages via /usage, at zero cost", async () => {
  const service = createConversationService({
    resolveRoot: async () => "/repo",
    enableProviderProbes: true,
    listPlans: async () => [],
    recoverRuns: async () => {},
    listRunRecords: async () => [],
    inspectExecutionAdapters: () => [],
    inspectEngramIntegration: () => ({ status: "available" }),
    readCodexUsage: async () => ({ status: "unknown" }),
    readClaudeUsage: async () => ({
      status: "measured",
      primary: { label: "Current session", usedPercent: 34, remainingPercent: 66, resetsAt: "Sep 11 at 8pm" },
      secondary: { label: "Current week (all models)", usedPercent: 61, remainingPercent: 39, resetsAt: "Sep 14 at 9am" }
    }),
    readCodexModels: async () => ({ status: "unknown", models: [] }),
    readOpenCodeModels: async () => ({ status: "unknown", models: [] }),
    readCursorModels: async () => ({ status: "unknown", models: [] }),
    readArtificialAnalysisModels: async () => ({ status: "unknown", source: null, age: null, models: [] }),
    readHuggingFaceLeaderboard: async () => ({ status: "unknown", source: null, fetchedAt: null, age: null, entries: [], error: "not mocked" })
  });

  const snapshot = await service.snapshot({ cwd: "/repo" });
  assert.equal(snapshot.providers.Claude.status, "Current session 66% left · Current week (all models) 39% left · measured");
  assert.equal(snapshot.usage.claude.primary.remainingPercent, 66);
});

test("approved plan execution reserves one detached run for the PROJECT TEAM-confirmed candidate and reuses it", async () => {
  const status = {
    taskId: "task-id", state: "approved", provider: "codex", model: null,
    baseHead: "a".repeat(40), artifacts: { task: ".ai/tasks/task-id/task.md", plan: ".ai/tasks/task-id/plan.md" }
  };
  const record = { status, planMarkdown: "# Approved plan" };
  const claudeModel = { candidateKey: "claude::claude-opus-5", adapterId: "claude", modelId: "claude-opus-5", displayName: "Claude Opus 5", accessMode: "automatic" };
  const strategy = activeStrategyWithBuilder({ model: claudeModel });
  let link = null;
  let launches = 0;
  const service = serviceWithEligibility({
    verifyExecution: async () => record,
    createRunId: () => "run_fixed",
    readExecution: async () => link,
    readRun: async () => link ? { state: "starting", startedAt: "now", updatedAt: "now" } : null,
    writeExecution: async (_root, _id, value) => { link = value; },
    updateExecution: async (_root, _id, value) => { link = value; },
    readProjectStrategy: async () => strategy,
    startRun: async (input) => {
      launches += 1;
      assert.equal(input.agentId, "claude");
      assert.deepEqual(input.permissions, []);
      assert.equal(input.allowUnsafePermissions, false);
      assert.equal(input.permissionSource, "cockpit");
      assert.equal(input.wait, false);
      assert.equal(input.captureTranscript, true, "real assistant/result content must flow into the run's own event log, since the cockpit tails it live via readRunTranscript");
      assert.match(input.task, /# Approved plan/);
      assert.equal(input.role, "Builder", "S45: the delegated role reaches the run record");
      return { metadata: { state: "starting", startedAt: "now", updatedAt: "now" } };
    }
  }, { claude: { ok: true } });
  const confirmationTarget = { role: "Builder", selection: "assigned", strategyFingerprint: "fp-1", candidateKey: "claude::claude-opus-5" };
  const first = await service.executePlan({ cwd: "/repo", taskId: "task-id", confirmationTarget });
  const retry = await service.executePlan({ cwd: "/repo", taskId: "task-id", confirmationTarget });
  assert.equal(first.execution.state, "starting");
  assert.equal(retry.reused, true);
  assert.equal(launches, 1);
});

test("planExecution rejects a missing role outright — PROJECT TEAM is the sole authority, role is never optional or inferred", async () => {
  const service = createConversationService({ resolveRoot: async () => "/repo", homeDir: "/home/test" });
  await assert.rejects(() => service.planExecution({ cwd: "/repo", taskId: "task-id" }), /requires an explicit role/);
  await assert.rejects(() => service.planExecution({ cwd: "/repo", taskId: "task-id", role: null }), /requires an explicit role/);
});

test("executePlan rejects a missing confirmationTarget outright — no free-form agentId/model bypass exists anymore", async () => {
  const record = { status: {}, planMarkdown: "# Plan" };
  const service = createConversationService({ resolveRoot: async () => "/repo", homeDir: "/home/test", verifyExecution: async () => record, readExecution: async () => null });
  await assert.rejects(
    () => service.executePlan({ cwd: "/repo", taskId: "task-id" }),
    /confirmationTarget from a fresh planExecution/
  );
  // Legacy free-form fields — intentionally ignored now, not honored as an override.
  await assert.rejects(
    () => service.executePlan({ cwd: "/repo", taskId: "task-id", agentId: "claude", model: "claude-opus-5" }),
    /confirmationTarget from a fresh planExecution/
  );
});

function fakeCandidates() {
  const aa = [
    { slug: "codex-model", name: "Codex Model", intelligenceIndex: 90, codingIndex: 40, mathIndex: null },
    { slug: "claude-opus-3-5", name: "Claude Model", intelligenceIndex: 40, codingIndex: 90, mathIndex: null }
  ];
  return { aa };
}

async function realScoredCandidates() {
  const { scoreAvailableModels } = await import("../src/global/intelligence/model-intelligence.js");
  const { createCapabilityRegistry } = await import("../src/global/intelligence/model-capability-registry.js");
  const { aa } = fakeCandidates();
  const scoredAll = scoreAvailableModels([
    { adapterId: "codex", models: [{ id: "codex-model" }] },
    { adapterId: "claude", models: [{ id: "claude-opus-3-5" }] }
  ], aa);
  return { scoredAll, eligibility: { codex: { ok: true }, claude: { ok: true } }, registry: createCapabilityRegistry(), providerCapacity: null };
}

test("recoverProjectTeam rebuilds an ACTIVE team hit by a provider limit into a proposal — never activating, never persisting over the active team", async () => {
  const base = await realScoredCandidates();
  const candidates = { ...base, scoredAll: base.scoredAll.map((model) => ({ ...model, accessMode: "automatic" })) };
  const goModel = { candidateKey: "opencode-go::glm", adapterId: "opencode-go", modelId: "glm-5-3", displayName: "GLM-5.3", accessMode: "automatic" };
  const active = { status: "active", profileFingerprint: "fp-1", approvedAt: "2026-09-01T00:00:00.000Z", projectTeam: [{ role: "Explorer", model: goModel, fallback: null, assignmentSource: "recommended" }] };
  const writes = [];
  const records = [];
  const lockOwners = [];
  const analyzedWith = [];
  const service = createConversationService({
    resolveRoot: async () => "/repo",
    homeDir: "/home/test",
    now: () => Date.parse("2026-09-23T12:00:00.000Z"),
    computeProjectProfile: async () => ({
      projectName: "repo", stack: ["Node.js"], architecture: { pattern: "x" },
      quality: { buildCommand: null, testCommand: null, lintCommand: null, typeCheckCommand: null },
      hotspots: [], workflowCapabilities: [], risks: [], fingerprint: "fp-2",
      roleRequirements: [{ role: "Explorer", capabilities: ["reasoning"], reason: "" }]
    }),
    readProjectStrategy: async () => writes.at(-1) ?? active,
    writeProjectStrategy: async (_home, _root, strategy) => { writes.push(strategy); return strategy; },
    readAvailabilityRecovery: async () => records.at(-1) ?? null,
    writeAvailabilityRecovery: async (_home, _root, record) => { records.push(record); return record; },
    acquireProjectAnalysisLock: async (_home, _root, { owner }) => { lockOwners.push(owner); return { acquired: true, release: async () => {} }; },
    buildSanitizedSnapshot: async () => ({ snapshotRoot: "/tmp/snap", filesCopied: 0, secretsRedacted: 0, copiedFiles: [], excludedPrivatePaths: [], cleanup: async () => {} }),
    createBootstrapAnalyzerAdapter: (adapterId, { modelId }) => ({
      checkEligibility: async () => ({ eligible: true, isolation: "verified" }),
      analyze: async () => {
        analyzedWith.push(`${adapterId}::${modelId}`);
        return { status: "answered", answer: JSON.stringify({ architectureTraits: [], complexitySignals: [], criticalAreas: [], contextNeeds: [], workflowNeeds: [], recommendedRoleNeeds: [], uncertainties: [], evidenceReferences: [] }) };
      }
    })
  });
  // Go is not in eligibility at all: unavailable, so the Go-assigned Explorer is affected.
  service.snapshot = async () => ({ modelIntelligence: candidates });

  // D3: without the human's pick recovery only suggests an analyst.
  const selection = await service.recoverProjectTeam({ cwd: "/repo", explicit: true });
  assert.equal(selection.outcome, "analyst_selection_required");
  assert.equal(analyzedWith.length, 0);
  assert.deepEqual(records, [], "no attempt is recorded for a mere suggestion");
  const row = selection.analystCatalog.models[0];
  const result = await service.recoverProjectTeam({
    cwd: "/repo",
    analyst: { model: { adapterId: row.adapterId, modelId: row.modelId, displayName: row.displayName }, selectionSource: "manual", recommendationTags: [], choice: null }
  });
  assert.equal(result.outcome, "proposed", result.reason);
  assert.deepEqual(lockOwners, ["automatic-recovery"]);
  assert.equal(analyzedWith.length, 1);
  assert.ok(!analyzedWith[0].startsWith("opencode-go"), "the analyst is available right now");
  assert.equal(writes.length, 0, "no strategy write: the proposal lives on the record, the active team is untouched");
  assert.ok(result.proposal.projectTeam.every((entry) => entry.model?.adapterId !== "opencode-go"), "no proposed assignment uses the unavailable provider");
  assert.deepEqual(records.map((record) => record.outcome), ["started", "proposed"]);

  const again = await service.recoverProjectTeam({ cwd: "/repo" });
  assert.equal(again.reason, "already-handled");
  assert.equal(analyzedWith.length, 1, "a refresh with the same availability never re-analyzes");
});

test("preflightProject computes a real read-only ProjectProfile and full analyst catalog, never touching persistence", async () => {
  let wrote = false;
  const service = createConversationService({
    resolveRoot: async () => "/repo",
    homeDir: "/home/test",
    computeProjectProfile: async ({ cwd }) => { assert.equal(cwd, "/repo"); return { fingerprint: "fp-1", roleRequirements: [] }; },
    writeProjectStrategy: async () => { wrote = true; }
  });
  service.snapshot = async () => ({ modelIntelligence: await realScoredCandidates() });
  const result = await service.preflightProject({ cwd: "/repo" });
  assert.equal(result.profile.fingerprint, "fp-1");
  assert.equal(wrote, false, "preflight must never persist a ProjectStrategy");
  assert.ok(result.analystCatalog, "preflight must expose the full real analyst catalog");
  assert.ok(result.analystCatalog.recommendedModel);
  assert.equal(result.analystCatalog.models.length, 2, "both real ask-supported candidates from realScoredCandidates() must appear");
});

test("REGRESSION (superseded for UNVERIFIED by T20): preflightProject recommends only entitlement-safe models; unverified Claude is a non-available selectable row", async () => {
  const candidates = await realScoredCandidates();
  const codex = candidates.scoredAll.find((model) => model.adapterId === "codex");
  const claude = {
    ...candidates.scoredAll.find((model) => model.adapterId === "claude"),
    candidateKey: "claude::claude-opus-3-5", entitlement: ENTITLEMENT.UNVERIFIED,
    entitlementReason: "Access has not been verified"
  };
  const service = createConversationService({
    resolveRoot: async () => "/repo", homeDir: "/home/test",
    computeProjectProfile: async () => ({ fingerprint: "fp-1", roleRequirements: [] })
  });
  service.snapshot = async () => ({
    modelIntelligence: {
      ...candidates, scoredAll: [codex], manualSelectionScoredPool: [codex, claude],
      unscoredModels: [], claudeEntitlement: { "claude-opus-3-5": { status: ENTITLEMENT.UNVERIFIED } }
    }
  });

  const result = await service.preflightProject({ cwd: "/repo" });
  assert.equal(result.analystCatalog.recommendedModel.adapterId, "codex");
  const claudeRow = result.analystCatalog.models.find((model) => model.adapterId === "claude");
  assert.equal(claudeRow?.available, false, "T20: unverified access is listed but never 'available'");
  assert.equal(claudeRow?.selectable, true);
});

test("preflightProject lists an unscored UNVERIFIED model as a manual candidate via analystUnscoredModels (the shared unscoredModels list stays filtered)", async () => {
  const candidates = await realScoredCandidates();
  const service = createConversationService({
    resolveRoot: async () => "/repo", homeDir: "/home/test",
    computeProjectProfile: async () => ({ fingerprint: "fp-1", roleRequirements: [] })
  });
  const both = { adapterId: "claude", modelId: "claude-sonnet-3-6", displayName: "Both", candidateKey: "claude::claude-sonnet-3-6", entitlement: ENTITLEMENT.UNVERIFIED };
  service.snapshot = async () => ({
    modelIntelligence: { ...candidates, unscoredModels: [], analystUnscoredModels: [both], claudeEntitlement: {} }
  });
  const result = await service.preflightProject({ cwd: "/repo" });
  const row = result.analystCatalog.models.find((model) => model.modelId === "claude-sonnet-3-6");
  assert.equal(row?.accessVerified, false);
  assert.equal(row?.selectable, true);
  assert.equal(row?.rank, null);
  assert.equal(row?.qualification, "no_evidence");
});

test("runBootstrapAnalysis refuses to start while another analysis holds the project lock, without touching the analyst", async () => {
  let analyzed = false;
  const service = createConversationService({
    resolveRoot: async () => "/repo",
    homeDir: "/home/test",
    acquireProjectAnalysisLock: async (homeDir, projectRoot, { owner }) => {
      assert.equal(projectRoot, "/repo");
      assert.equal(owner, "manual");
      return { acquired: false, holder: { owner: "automatic-recovery", startedAt: "2026-09-23T10:00:00.000Z" } };
    },
    buildSanitizedSnapshot: async () => { analyzed = true; throw new Error("must not snapshot"); },
    createBootstrapAnalyzerAdapter: () => { analyzed = true; throw new Error("must not create an analyst"); }
  });
  await assert.rejects(
    service.runBootstrapAnalysis({ cwd: "/repo", profile: {}, candidates: {}, analyst: { model: { adapterId: "claude", modelId: "claude-sonnet-5" } } }),
    /already running for this project.*2026-09-23T10:00:00\.000Z.*automatic-recovery/
  );
  assert.equal(analyzed, false);
});

test("runBootstrapAnalysis releases the project lock when the analysis fails", async () => {
  const events = [];
  const service = createConversationService({
    resolveRoot: async () => "/repo",
    homeDir: "/home/test",
    acquireProjectAnalysisLock: async () => {
      events.push("acquire");
      return { acquired: true, release: async () => { events.push("release"); } };
    },
    buildSanitizedSnapshot: async () => { events.push("snapshot"); throw new Error("snapshot failed"); }
  });
  await assert.rejects(
    service.runBootstrapAnalysis({ cwd: "/repo", profile: {}, candidates: {}, analyst: { model: { adapterId: "claude", modelId: "claude-sonnet-5" } } }),
    /snapshot failed/
  );
  assert.deepEqual(events, ["acquire", "snapshot", "release"]);
});

test("runBootstrapAnalysis runs the real chosen model read-only against a SANITIZED SNAPSHOT (never the real cwd), validates its response, and only then builds + persists a SUGGESTED ProjectStrategy genuinely re-scored per its real, evidence-backed findings", async () => {
  let written = null;
  const progress = [];
  const delay = () => new Promise((resolve) => setTimeout(resolve, 15));
  const askCalls = [];
  let cleanedUp = false;
  const service = createConversationService({
    resolveRoot: async () => "/repo",
    homeDir: "/home/test",
    // The real OS-level sandbox check (codex-sandbox.js) only reports
    // Codex eligible on real macOS with a real sandbox-exec binary — this
    // test exercises runBootstrapAnalysis's own logic, not platform
    // detection, so it simulates a macOS host with sandbox-exec present
    // rather than depending on whatever OS actually runs this suite (CI
    // runs on Linux).
    codexIsolationDeps: { platform: "darwin", access: async () => {} },
    acquireProjectAnalysisLock: grantedLock,
    buildSanitizedSnapshot: async (projectRoot) => {
      assert.equal(projectRoot, "/repo");
      assert.equal(progress.at(-1)?.stage, "preparing", "preparing surrounds real snapshot work");
      await delay();
      return {
        snapshotRoot: "/tmp/fake-snapshot", filesCopied: 1, secretsRedacted: 0,
        copiedFiles: ["src/app/api/chat/route.ts"], excludedPrivatePaths: [],
        cleanup: async () => { cleanedUp = true; }
      };
    },
    runCodexSandboxedBootstrap: async (args) => {
      assert.equal(progress.at(-1)?.stage, "consulting_analyst", "consulting surrounds the real adapter call");
      await delay();
      askCalls.push(args);
      return {
        status: "answered", error: null,
        answer: JSON.stringify({
          architectureTraits: [], complexitySignals: [], criticalAreas: [], contextNeeds: [], workflowNeeds: [],
          recommendedRoleNeeds: [{ role: "Technical Lead", capabilities: ["coding"], reason: "coding-heavy area found", evidence: ["src/app/api/chat/route.ts"] }],
          uncertainties: [], evidenceReferences: ["src/app/api/chat/route.ts"]
        })
      };
    },
    writeProjectStrategy: async (homeDir, projectRoot, strategy) => {
      assert.equal(homeDir, "/home/test");
      assert.equal(projectRoot, "/repo");
      assert.equal(progress.at(-1)?.stage, "building_team", "building surrounds actual team persistence");
      written = strategy;
      return strategy;
    }
  });
  const profile = {
    projectName: "repo", stack: ["Node.js"], architecture: { pattern: "x" },
    quality: { buildCommand: null, testCommand: null, lintCommand: null, typeCheckCommand: null },
    hotspots: [], workflowCapabilities: [], risks: [], fingerprint: "fp-1",
    roleRequirements: [{ role: "Explorer", capabilities: ["reasoning"], reason: "" }]
  };
  const candidates = await realScoredCandidates();
  const analyst = { choice: "quality", model: { adapterId: "codex", modelId: "codex-model" } };
  const result = await service.runBootstrapAnalysis({ cwd: "/repo", profile, candidates, analyst, onProgress: (event) => progress.push(event) });

  assert.deepEqual(progress.map((event) => event.stage), ["preparing", "consulting_analyst", "processing", "building_team"]);
  assert.ok(progress.every((event) => event.startedAt === progress[0].startedAt));
  assert.ok(progress[1].elapsedMs > progress[0].elapsedMs);
  assert.ok(progress[2].elapsedMs > progress[1].elapsedMs);
  assert.ok(progress[3].elapsedMs >= progress[2].elapsedMs);
  assert.ok(progress.every((event) => !("percent" in event)), "no invented percentages");
  assert.equal(askCalls[0].model, "codex-model");
  assert.equal(askCalls[0].snapshotRoot, "/tmp/fake-snapshot", "the analyst must run against the sanitized snapshot, never the real project directory");
  assert.equal(result.status, "suggested");
  assert.equal(result.bootstrapAnalyst.adapterId, "codex");
  assert.equal(result.bootstrapAnalystChoice, "quality");
  // S27: Architect (merged with the analyst's verified evidence) and Explorer
  // always stay; the analyst can add capabilities but never removes them.
  assert.deepEqual(result.activeRoles, ["Technical Lead", "Explorer"]);
  // S15: host session owns orchestration; Architect remains a subagent role.
  assert.deepEqual(result.orchestrator, { source: "host", model: null });
  assert.equal(written.status, "suggested", "the suggestion must actually be persisted, not just returned");
  assert.equal(cleanedUp, true, "the sanitized snapshot must always be cleaned up, never left on disk");
});

test("runBootstrapAnalysis drops the analyst's recommendedRoleNeeds when none of its evidenceReferences verify against a real file, but still cleans up the snapshot and persists the mechanical-floor strategy", async () => {
  let cleanedUp = false;
  const service = createConversationService({
    resolveRoot: async () => "/repo", homeDir: "/home/test",
    codexIsolationDeps: { platform: "darwin", access: async () => {} },
    acquireProjectAnalysisLock: grantedLock,
    buildSanitizedSnapshot: async () => ({
      snapshotRoot: "/tmp/fake-snapshot", filesCopied: 1, secretsRedacted: 0,
      copiedFiles: ["src/real.ts"], excludedPrivatePaths: [], cleanup: async () => { cleanedUp = true; }
    }),
    runCodexSandboxedBootstrap: async () => ({
      status: "answered", error: null,
      answer: JSON.stringify({
        architectureTraits: [], complexitySignals: [], criticalAreas: [], contextNeeds: [], workflowNeeds: [],
        recommendedRoleNeeds: [{ role: "Reviewer", capabilities: ["reasoning"], reason: "fabricated" }],
        uncertainties: [], evidenceReferences: ["src/made/up/path.ts"]
      })
    }),
    writeProjectStrategy: async (homeDir, projectRoot, strategy) => strategy
  });
  const profile = {
    projectName: "repo", stack: [], architecture: {}, quality: {}, hotspots: [], workflowCapabilities: [], risks: [], fingerprint: "fp-1",
    roleRequirements: [{ role: "Explorer", capabilities: ["reasoning"], reason: "baseline" }]
  };
  const candidates = await realScoredCandidates();
  const analyst = { choice: "quality", model: { adapterId: "codex", modelId: "codex-model" } };
  const result = await service.runBootstrapAnalysis({ cwd: "/repo", profile, candidates, analyst });
  assert.ok(!result.activeRoles.includes("Reviewer"), "Reviewer must be dropped — nothing the analyst cited was a real file");
  assert.equal(cleanedUp, true);
});

test("runBootstrapAnalysis never builds or persists a ProjectStrategy when the analyst's response fails validation, but still cleans up the sanitized snapshot", async () => {
  let wrote = false;
  let cleanedUp = false;
  const service = createConversationService({
    resolveRoot: async () => "/repo", homeDir: "/home/test",
    codexIsolationDeps: { platform: "darwin", access: async () => {} },
    acquireProjectAnalysisLock: grantedLock,
    buildSanitizedSnapshot: async () => ({
      snapshotRoot: "/tmp/fake-snapshot", filesCopied: 0, secretsRedacted: 0,
      copiedFiles: [], excludedPrivatePaths: [], cleanup: async () => { cleanedUp = true; }
    }),
    runCodexSandboxedBootstrap: async () => ({ status: "answered", error: null, answer: "not real json at all" }),
    writeProjectStrategy: async () => { wrote = true; }
  });
  const profile = { projectName: "repo", stack: [], architecture: {}, quality: {}, hotspots: [], workflowCapabilities: [], risks: [], fingerprint: "fp-1", roleRequirements: [] };
  const candidates = await realScoredCandidates();
  const analyst = { choice: "quality", model: { adapterId: "codex", modelId: "codex-model" } };
  await assert.rejects(() => service.runBootstrapAnalysis({ cwd: "/repo", profile, candidates, analyst }), /failed validation/);
  assert.equal(wrote, false);
  assert.equal(cleanedUp, true, "a failed analysis must never leave the sanitized snapshot on disk");
});

test("runBootstrapAnalysis never builds or persists a ProjectStrategy when the real provider call itself fails", async () => {
  let wrote = false;
  const service = createConversationService({
    resolveRoot: async () => "/repo", homeDir: "/home/test",
    acquireProjectAnalysisLock: grantedLock,
    codexIsolationDeps: { platform: "darwin", access: async () => {} },
    runCodexSandboxedBootstrap: async () => ({ status: "error", error: "codex -p timed out", answer: null }),
    writeProjectStrategy: async () => { wrote = true; }
  });
  const profile = { projectName: "repo", stack: [], architecture: {}, quality: {}, hotspots: [], workflowCapabilities: [], risks: [], fingerprint: "fp-1", roleRequirements: [] };
  const candidates = await realScoredCandidates();
  const analyst = { choice: "quality", model: { adapterId: "codex", modelId: "codex-model" } };
  await assert.rejects(() => service.runBootstrapAnalysis({ cwd: "/repo", profile, candidates, analyst }), /did not answer/);
  assert.equal(wrote, false);
});

test("runBootstrapAnalysis routes a Codex analyst through the real OS-level sandbox wrapper, never through plain askProvider", async () => {
  let sandboxCalled = false;
  let askProviderCalled = false;
  const service = createConversationService({
    resolveRoot: async () => "/repo", homeDir: "/home/test",
    codexIsolationDeps: { platform: "darwin", access: async () => {} },
    acquireProjectAnalysisLock: grantedLock,
    buildSanitizedSnapshot: async () => ({
      snapshotRoot: "/tmp/fake-snapshot", filesCopied: 0, secretsRedacted: 0,
      copiedFiles: [], excludedPrivatePaths: [], cleanup: async () => {}
    }),
    runCodexSandboxedBootstrap: async () => {
      sandboxCalled = true;
      return { status: "answered", error: null, answer: JSON.stringify({ architectureTraits: [], complexitySignals: [], criticalAreas: [], contextNeeds: [], workflowNeeds: [], recommendedRoleNeeds: [], uncertainties: [], evidenceReferences: [] }) };
    },
    askProvider: async () => { askProviderCalled = true; return { status: "answered", error: null, answer: "should never be called for codex" }; },
    writeProjectStrategy: async (homeDir, projectRoot, strategy) => strategy
  });
  const profile = { projectName: "repo", stack: [], architecture: {}, quality: {}, hotspots: [], workflowCapabilities: [], risks: [], fingerprint: "fp-1", roleRequirements: [] };
  const candidates = await realScoredCandidates();
  const analyst = { choice: "quality", model: { adapterId: "codex", modelId: "codex-model" } };
  await service.runBootstrapAnalysis({ cwd: "/repo", profile, candidates, analyst });
  assert.equal(sandboxCalled, true);
  assert.equal(askProviderCalled, false, "Codex Bootstrap Analysis must never fall back to the non-confining plain askProvider path");
});

test("runBootstrapAnalysis keeps a Claude analyst on the plain askProvider path — the OS sandbox wrapper is Codex-only", async () => {
  let askProviderCalled = false;
  let sandboxCalled = false;
  const service = createConversationService({
    resolveRoot: async () => "/repo", homeDir: "/home/test",
    acquireProjectAnalysisLock: grantedLock,
    buildSanitizedSnapshot: async () => ({
      snapshotRoot: "/tmp/fake-snapshot", filesCopied: 0, secretsRedacted: 0,
      copiedFiles: [], excludedPrivatePaths: [], cleanup: async () => {}
    }),
    verifyClaudeSubscriptionAuth: async () => ({ mode: "subscription", subscriptionType: "pro" }),
    readClaudeModels: () => ({ status: "documented", source: "test", models: [{ id: "claude-opus-3-5", displayName: "Claude Model" }], error: null }),
    askProvider: async (args) => {
      askProviderCalled = true;
      assert.equal(args.provider, "claude");
      return { status: "answered", error: null, answer: JSON.stringify({ architectureTraits: [], complexitySignals: [], criticalAreas: [], contextNeeds: [], workflowNeeds: [], recommendedRoleNeeds: [], uncertainties: [], evidenceReferences: [] }) };
    },
    runCodexSandboxedBootstrap: async () => { sandboxCalled = true; return { status: "error", error: "should never be called for claude", answer: null }; },
    writeProjectStrategy: async (homeDir, projectRoot, strategy) => strategy
  });
  const profile = { projectName: "repo", stack: [], architecture: {}, quality: {}, hotspots: [], workflowCapabilities: [], risks: [], fingerprint: "fp-1", roleRequirements: [] };
  const candidates = await realScoredCandidates();
  const analyst = { choice: "quality", model: { adapterId: "claude", modelId: "claude-opus-3-5" } };
  await service.runBootstrapAnalysis({ cwd: "/repo", profile, candidates, analyst });
  assert.equal(askProviderCalled, true);
  assert.equal(sandboxCalled, false);
});

test("runBootstrapAnalysis fails closed (never a silent fallback) when Codex's OS-level sandbox is unavailable on this platform", async () => {
  let wrote = false;
  let cleanedUp = false;
  const service = createConversationService({
    resolveRoot: async () => "/repo", homeDir: "/home/test",
    acquireProjectAnalysisLock: grantedLock,
    buildSanitizedSnapshot: async () => ({
      snapshotRoot: "/tmp/fake-snapshot", filesCopied: 0, secretsRedacted: 0,
      copiedFiles: [], excludedPrivatePaths: [], cleanup: async () => { cleanedUp = true; }
    }),
    codexIsolationDeps: { platform: "linux" },
    runCodexSandboxedBootstrap: async () => { throw new Error("must never be called — checkEligibility must gate before analyze"); },
    writeProjectStrategy: async () => { wrote = true; }
  });
  const profile = { projectName: "repo", stack: [], architecture: {}, quality: {}, hotspots: [], workflowCapabilities: [], risks: [], fingerprint: "fp-1", roleRequirements: [] };
  const candidates = await realScoredCandidates();
  const analyst = { choice: "quality", model: { adapterId: "codex", modelId: "codex-model" } };
  await assert.rejects(() => service.runBootstrapAnalysis({ cwd: "/repo", profile, candidates, analyst }), /not eligible/);
  assert.equal(wrote, false);
  assert.equal(cleanedUp, true);
});

test("runBootstrapAnalysis rejects an analyst adapterId with no real BootstrapAnalyzerAdapter implementation yet, never a silent guess", async () => {
  let wrote = false;
  const service = createConversationService({
    resolveRoot: async () => "/repo", homeDir: "/home/test",
    acquireProjectAnalysisLock: grantedLock,
    buildSanitizedSnapshot: async () => ({
      snapshotRoot: "/tmp/fake-snapshot", filesCopied: 0, secretsRedacted: 0,
      copiedFiles: [], excludedPrivatePaths: [], cleanup: async () => {}
    }),
    writeProjectStrategy: async () => { wrote = true; }
  });
  const profile = { projectName: "repo", stack: [], architecture: {}, quality: {}, hotspots: [], workflowCapabilities: [], risks: [], fingerprint: "fp-1", roleRequirements: [] };
  const candidates = await realScoredCandidates();
  const analyst = { choice: "quality", model: { adapterId: "opencode-go", modelId: "some-model" } };
  await assert.rejects(() => service.runBootstrapAnalysis({ cwd: "/repo", profile, candidates, analyst }), /not eligible/);
  assert.equal(wrote, false);
});

test("CANARY: runBootstrapAnalysis's real sanitized-snapshot pipeline (not mocked away) never lets a real secret reach what would be sent to the provider", async () => {
  // A real fixture project with a real-shaped fake secret — the exact
  // scenario the crm live-verification exposed. Only the analyst call
  // itself is mocked (a real provider can't be called in a unit test); the
  // sanitized-snapshot build is the REAL implementation, exercised
  // end-to-end, so this test would fail if that pipeline regressed.
  const CANARY = "abcd1234efgh5678ijkl9012mnop3456";
  const projectRoot = await mkdtemp(join(tmpdir(), "kairo-canary-project-"));
  await mkdir(join(projectRoot, "src/app/api/chat"), { recursive: true });
  await writeFile(
    join(projectRoot, "src/app/api/chat/route.ts"),
    `const AZURE_OPENAI_API_KEY = "${CANARY}";\nexport const handler = () => {};`,
    "utf8"
  );

  async function collectFileContents(dir) {
    const entries = await readdir(dir, { withFileTypes: true });
    let all = "";
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) all += await collectFileContents(full);
      else all += await readFile(full, "utf8").catch(() => "");
    }
    return all;
  }

  let seenCwd = null;
  let everythingTheProviderCouldRead = null;
  const service = createConversationService({
    resolveRoot: async () => projectRoot,
    homeDir: "/home/test",
    acquireProjectAnalysisLock: grantedLock,
    codexIsolationDeps: { platform: "darwin", access: async () => {} },
    // Inspect the real sanitized snapshot WHILE it still exists — the
    // real cleanup() runs in runBootstrapAnalysis's own `finally`, right
    // after this call returns, so the snapshot is gone by the time the
    // outer test code resumes.
    runCodexSandboxedBootstrap: async (args) => {
      seenCwd = args.snapshotRoot;
      everythingTheProviderCouldRead = await collectFileContents(args.snapshotRoot);
      return {
        status: "answered", error: null,
        answer: JSON.stringify({
          architectureTraits: [], complexitySignals: [], criticalAreas: [], contextNeeds: [], workflowNeeds: [],
          recommendedRoleNeeds: [], uncertainties: [], evidenceReferences: []
        })
      };
    },
    writeProjectStrategy: async (homeDir, projectRootArg, strategy) => strategy
  });
  const profile = {
    projectName: "canary", stack: [], architecture: {}, quality: {}, hotspots: [], workflowCapabilities: [], risks: [], fingerprint: "fp-1",
    roleRequirements: [{ role: "Explorer", capabilities: ["reasoning"], reason: "baseline" }]
  };
  const candidates = await realScoredCandidates();
  const analyst = { choice: "quality", model: { adapterId: "codex", modelId: "codex-model" } };
  await service.runBootstrapAnalysis({ cwd: projectRoot, profile, candidates, analyst });

  assert.ok(seenCwd, "askProvider must have been called");
  assert.notEqual(seenCwd, projectRoot, "the provider must never be pointed at the real project directory");
  assert.doesNotMatch(everythingTheProviderCouldRead, new RegExp(CANARY), "the real secret must never exist anywhere the provider could read it");
  assert.match(everythingTheProviderCouldRead, /\[REDACTED-SECRET\]/, "the redaction must have actually run, not just happened to omit the file");
});

test("approveProjectStrategy moves SUGGESTED -> ACTIVE and stamps a real approvedAt, but requires a real suggested strategy to exist first", async () => {
  const model = { adapterId: "codex", modelId: "gpt-6-terra", displayName: "GPT-6 Terra", accessMode: "automatic" };
  let stored = {
    schema: "kairo.project-strategy/v1",
    status: "suggested",
    profileFingerprint: "fp-1",
    bootstrapAnalyst: model,
    orchestrator: model,
    projectTeam: [{ role: "Builder", model, assignmentState: "ready", assignmentSource: "recommended" }]
  };
  const service = createConversationService({
    resolveRoot: async () => "/repo",
    homeDir: "/home/test",
    readProjectStrategy: async () => stored,
    writeProjectStrategy: async (homeDir, projectRoot, strategy) => { stored = strategy; return strategy; }
  });
  const approved = await service.approveProjectStrategy({ cwd: "/repo" });
  assert.equal(approved.ok, true);
  assert.equal(approved.status, "active");
  assert.ok(approved.approvedAt);

  const serviceNoStrategy = createConversationService({
    resolveRoot: async () => "/repo", homeDir: "/home/test",
    readProjectStrategy: async () => null
  });
  await assert.rejects(() => serviceNoStrategy.approveProjectStrategy({ cwd: "/repo" }));
});

test("T28: approveProjectStrategy refuses when an operational assignment is blocked — no mutation, no silent swap", async () => {
  const blocked = { adapterId: "claude", modelId: "claude-opus-5", displayName: "Opus", accessMode: "automatic" };
  let stored = {
    schema: "kairo.project-strategy/v1",
    status: "suggested",
    profileFingerprint: "fp-1",
    bootstrapAnalyst: blocked,
    orchestrator: blocked,
    projectTeam: [{ role: "Builder", model: blocked, assignmentState: "blocked", assignmentSource: "recommended" }]
  };
  let writes = 0;
  const service = createConversationService({
    resolveRoot: async () => "/repo",
    homeDir: "/home/test",
    readProjectStrategy: async () => stored,
    writeProjectStrategy: async (homeDir, projectRoot, strategy) => { writes += 1; stored = strategy; return strategy; }
  });
  const refused = await service.approveProjectStrategy({ cwd: "/repo" });
  assert.equal(refused.ok, false);
  assert.equal(refused.status, "suggested");
  assert.ok(Array.isArray(refused.reasons) && refused.reasons.length > 0);
  assert.equal(writes, 0, "refused approve must not mutate the strategy store");
  assert.equal(stored.status, "suggested");
});

test("refreshProjectStrategy marks an ACTIVE strategy STALE only when the real fingerprint actually changed, and preserves its previous approval/team otherwise", async () => {
  const activeStrategy = { schema: "kairo.project-strategy/v1", status: "active", profileFingerprint: "fp-1", activeRoles: ["Explorer"], approvedAt: "t0" };
  let written = null;
  const staleService = createConversationService({
    resolveRoot: async () => "/repo", homeDir: "/home/test",
    readProjectStrategy: async () => activeStrategy,
    computeProjectProfile: async () => ({ fingerprint: "fp-2", roleRequirements: [] }),
    writeProjectStrategy: async (homeDir, projectRoot, strategy) => { written = strategy; return strategy; }
  });
  const staleResult = await staleService.refreshProjectStrategy({ cwd: "/repo" });
  assert.equal(staleResult.status, "stale");
  assert.deepEqual(staleResult.activeRoles, ["Explorer"], "the previous team assignment must survive — refresh flags staleness, it never silently swaps the team");
  assert.equal(written.status, "stale");

  const freshService = createConversationService({
    resolveRoot: async () => "/repo", homeDir: "/home/test",
    readProjectStrategy: async () => activeStrategy,
    computeProjectProfile: async () => ({ fingerprint: "fp-1", roleRequirements: [] })
  });
  const freshResult = await freshService.refreshProjectStrategy({ cwd: "/repo" });
  assert.equal(freshResult.status, "active", "an unchanged real fingerprint must never be marked stale");
});

test("refreshProjectStrategy never silently re-runs a real provider call for a project that was never approved — nothing was a real commitment to go stale", async () => {
  let profileComputed = false;
  const service = createConversationService({
    resolveRoot: async () => "/repo", homeDir: "/home/test",
    readProjectStrategy: async () => null,
    computeProjectProfile: async () => { profileComputed = true; return { fingerprint: "fp-1", roleRequirements: [] }; }
  });
  const result = await service.refreshProjectStrategy({ cwd: "/repo" });
  assert.equal(result, null, "NOT_ANALYZED stays NOT_ANALYZED — refresh never auto-runs the interactive analyst flow");
  assert.equal(profileComputed, false);

  const suggestedStrategy = { schema: "kairo.project-strategy/v1", status: "suggested", profileFingerprint: "fp-1" };
  const suggestedService = createConversationService({
    resolveRoot: async () => "/repo", homeDir: "/home/test",
    readProjectStrategy: async () => suggestedStrategy,
    computeProjectProfile: async () => { profileComputed = true; return { fingerprint: "fp-2", roleRequirements: [] }; }
  });
  const suggestedResult = await suggestedService.refreshProjectStrategy({ cwd: "/repo" });
  assert.equal(suggestedResult, suggestedStrategy, "a merely-suggested strategy is left exactly as-is");
  assert.equal(profileComputed, false);
});

test("REGRESSION: setCursorManualQuota no longer exists — Cursor's real access is a real automatic probe now (cursor-entitlement.js), never a human toggle", () => {
  const service = createConversationService({ resolveRoot: async () => "/repo", homeDir: "/home/test" });
  assert.equal(service.setCursorManualQuota, undefined);
});

async function realTeamEditCandidates() {
  const { scoreAvailableModels } = await import("../src/global/intelligence/model-intelligence.js");
  const { createCapabilityRegistry } = await import("../src/global/intelligence/model-capability-registry.js");
  const scoredAll = scoreAvailableModels([
    { adapterId: "codex", models: [{ id: "codex-model" }] },
    { adapterId: "claude", models: [{ id: "claude-opus-3-5" }] },
    { adapterId: "cursor", models: [{ id: "cursor-model" }] }
  ], [
    { slug: "codex-model", name: "Codex Model", intelligenceIndex: 90, codingIndex: 40, mathIndex: null },
    { slug: "claude-opus-3-5", name: "Claude Model", intelligenceIndex: 40, codingIndex: 90, mathIndex: null },
    { slug: "cursor-model", name: "Cursor Model", intelligenceIndex: 70, codingIndex: 70, mathIndex: null }
  ]);
  return { scoredAll, eligibility: { codex: { ok: true }, claude: { ok: true }, cursor: { ok: true } }, registry: createCapabilityRegistry(), providerCapacity: null, unscoredModels: [] };
}

function suggestedStrategyWithExplorer(model) {
  return {
    schema: "kairo.project-strategy/v1", status: "suggested", profileFingerprint: "fp-1", activeRoles: ["Explorer"],
    projectTeam: [{
      role: "Explorer", model, fallback: null, decisionEvidence: null, assignmentSource: "recommended",
      recommendedAssignment: { model, fallback: null, decisionEvidence: null }, overrideEvidence: null
    }]
  };
}

test("getProjectTeamEditCatalog reads the real modelIntelligence pool and includes only active Claude/Codex adapters, read-only, no quota consumed", async () => {
  const service = createConversationService({ resolveRoot: async () => "/repo", homeDir: "/home/test" });
  service.snapshot = async () => ({ modelIntelligence: await realTeamEditCandidates() });
  const catalog = await service.getProjectTeamEditCatalog({ cwd: "/repo", role: "Explorer" });
  assert.deepEqual(new Set(catalog.models.map((m) => m.adapterId)), new Set(["codex", "claude"]));
});

test("setProjectTeamAssignment persists a real override that survives a store round-trip", async () => {
  const recommendedModel = { candidateKey: "codex::codex-model", adapterId: "codex", modelId: "codex-model", displayName: "Codex Model", accessMode: "automatic" };
  let stored = suggestedStrategyWithExplorer(recommendedModel);
  const service = createConversationService({
    resolveRoot: async () => "/repo", homeDir: "/home/test",
    readProjectStrategy: async () => stored,
    writeProjectStrategy: async (homeDir, projectRoot, strategy) => { stored = strategy; return strategy; }
  });
  service.snapshot = async () => ({ modelIntelligence: await realTeamEditCandidates() });
  const updated = await service.setProjectTeamAssignment({ cwd: "/repo", role: "Explorer", candidateKey: "claude::claude-opus-3-5" });
  const entry = updated.projectTeam.find((e) => e.role === "Explorer");
  assert.equal(entry.model.adapterId, "claude");
  assert.equal(entry.assignmentSource, "override");
  assert.deepEqual(entry.recommendedAssignment.model, recommendedModel, "the real original recommendation must survive the override");
  assert.equal(stored.projectTeam.find((e) => e.role === "Explorer").assignmentSource, "override", "the override must actually be persisted, not just returned");
});

test("setProjectTeamAssignment rejects a candidateKey that is no longer a real, current candidate (superseded or disappeared)", async () => {
  const recommendedModel = { candidateKey: "codex::codex-model", adapterId: "codex", modelId: "codex-model", displayName: "Codex Model", accessMode: "automatic" };
  const service = createConversationService({
    resolveRoot: async () => "/repo", homeDir: "/home/test",
    readProjectStrategy: async () => suggestedStrategyWithExplorer(recommendedModel)
  });
  service.snapshot = async () => ({ modelIntelligence: await realTeamEditCandidates() });
  await assert.rejects(
    () => service.setProjectTeamAssignment({ cwd: "/repo", role: "Explorer", candidateKey: "codex::gpt-long-gone" }),
    /not a real, current candidate/
  );
});

test("setProjectTeamAssignment refuses to edit an ACTIVE or STALE project strategy", async () => {
  const recommendedModel = { candidateKey: "codex::codex-model", adapterId: "codex", modelId: "codex-model", displayName: "Codex Model", accessMode: "automatic" };
  const activeStrategy = { ...suggestedStrategyWithExplorer(recommendedModel), status: "active" };
  const service = createConversationService({
    resolveRoot: async () => "/repo", homeDir: "/home/test",
    readProjectStrategy: async () => activeStrategy
  });
  service.snapshot = async () => ({ modelIntelligence: await realTeamEditCandidates() });
  await assert.rejects(
    () => service.setProjectTeamAssignment({ cwd: "/repo", role: "Explorer", candidateKey: "claude::claude-opus-3-5" }),
    /ACTIVE/
  );
});

test("setProjectTeamAssignment choosing the real recommended candidateKey again implicitly resets the override", async () => {
  const recommendedModel = { candidateKey: "codex::codex-model", adapterId: "codex", modelId: "codex-model", displayName: "Codex Model", accessMode: "automatic" };
  let stored = suggestedStrategyWithExplorer(recommendedModel);
  const service = createConversationService({
    resolveRoot: async () => "/repo", homeDir: "/home/test",
    readProjectStrategy: async () => stored,
    writeProjectStrategy: async (homeDir, projectRoot, strategy) => { stored = strategy; return strategy; }
  });
  service.snapshot = async () => ({ modelIntelligence: await realTeamEditCandidates() });
  await service.setProjectTeamAssignment({ cwd: "/repo", role: "Explorer", candidateKey: "claude::claude-opus-3-5" });
  const restored = await service.setProjectTeamAssignment({ cwd: "/repo", role: "Explorer", candidateKey: "codex::codex-model" });
  const entry = restored.projectTeam.find((e) => e.role === "Explorer");
  assert.equal(entry.assignmentSource, "recommended");
  assert.equal(entry.overrideEvidence, null);
});

test("snapshot exposes the real persisted ProjectStrategy (or null for NOT_ANALYZED) without ever recomputing it on a plain poll", async () => {
  let profileComputed = false;
  const service = createConversationService({
    resolveRoot: async () => "/repo",
    homeDir: "/home/test",
    listPlans: async () => [],
    recoverRuns: async () => {},
    readProjectStrategy: async () => ({ schema: "kairo.project-strategy/v1", status: "active", profileFingerprint: "fp-1" }),
    computeProjectProfile: async () => { profileComputed = true; return { fingerprint: "fp-1", roleRequirements: [] }; }
  });
  const snap = await service.snapshot({ cwd: "/repo" });
  assert.equal(snap.projectStrategy.status, "active");
  assert.equal(profileComputed, false, "a plain snapshot/poll must never trigger a real ProjectProfile computation");
});

test("snapshot cross-references real model catalogs with real Artificial Analysis scores when probes are enabled", async () => {
  const service = createConversationService({
    resolveRoot: async () => "/repo",
    homeDir: "/home/kal-el",
    enableProviderProbes: true,
    listPlans: async () => [],
    recoverRuns: async () => {},
    inspectExecutionAdapters: () => [
      { id: "codex", available: true, launchable: true, reason: null },
      { id: "claude", available: true, launchable: true, reason: null }
    ],
    inspectEngramIntegration: () => ({ status: "configured" }),
    readCodexUsage: async () => null,
    readClaudeUsage: async () => null,
    readCodexModels: async () => ({ status: "measured", models: [{ id: "gpt-6-astra", displayName: "GPT-6 Astra" }] }),
    readClaudeModels: () => ({ status: "documented", models: [{ id: "claude-opus-5" }] }),
    readOpenCodeModels: async () => ({ status: "measured", models: [] }),
    readCursorModels: async () => ({ status: "measured", models: [] }),
    readArtificialAnalysisModels: async () => ({
      status: "live", source: "artificial-analysis api v2 (data/llms/models)", age: "<1h",
      models: [
        { slug: "gpt-6-astra", name: "GPT-6 Astra", intelligenceIndex: 52.8, codingIndex: 76.9, mathIndex: null },
        { slug: "claude-opus-5", name: "Claude Opus 5", intelligenceIndex: 50.7, codingIndex: 78, mathIndex: null }
      ]
    }),
    readHuggingFaceLeaderboard: async () => ({ status: "unknown", source: null, fetchedAt: null, age: null, entries: [], error: "not mocked" }),
    listRunRecords: async () => []
  });

  const snapshot = await service.snapshot({ cwd: "/repo" });
  assert.equal(snapshot.modelIntelligence.status, "live");
  assert.equal(snapshot.modelIntelligence.models.length, 2);
  assert.deepEqual(snapshot.modelIntelligence.models.map((m) => m.modelId), ["gpt-6-astra", "claude-opus-5"]);
  assert.deepEqual(snapshot.modelIntelligence.scoredAll.map((m) => m.modelId), ["gpt-6-astra"], "unverified Claude must be absent from automatic recommendations");
  assert.deepEqual(
    new Set(snapshot.modelIntelligence.manualSelectionScoredPool.map((m) => m.modelId)),
    new Set(["gpt-6-astra", "claude-opus-5"]),
    "the explicit manual catalog keeps unverified Claude"
  );
  assert.equal(
    snapshot.modelIntelligence.manualSelectionScoredPool.find((m) => m.modelId === "claude-opus-5").entitlement,
    ENTITLEMENT.UNVERIFIED
  );
  // Coverage/confidence: real catalog status + how much of it matched AA,
  // independent of runtime eligibility — Claude stays "documented" (no
  // live per-account discovery exists), Codex is "measured".
  const codexCoverage = snapshot.modelIntelligence.coverage.find((c) => c.adapterId === "codex");
  const claudeCoverage = snapshot.modelIntelligence.coverage.find((c) => c.adapterId === "claude");
  assert.deepEqual(codexCoverage, { adapterId: "codex", catalogStatus: "measured", totalModels: 1, matchedModels: 1 });
  assert.deepEqual(claudeCoverage, { adapterId: "claude", catalogStatus: "documented", totalModels: 1, matchedModels: 1 });
});

test("REGRESSION: snapshot resolves Claude entitlement from cache only — never calls a per-model probe dep", async () => {
  let probeCalls = 0;
  const service = createConversationService({
    resolveRoot: async () => "/repo",
    homeDir: "/home/kal-el",
    enableProviderProbes: true,
    listPlans: async () => [],
    recoverRuns: async () => {},
    inspectExecutionAdapters: () => [
      { id: "claude", available: true, launchable: true, reason: null }
    ],
    inspectEngramIntegration: () => ({ status: "configured" }),
    readCodexUsage: async () => null,
    readClaudeUsage: async () => null,
    readCodexModels: async () => ({ status: "measured", models: [] }),
    readClaudeModels: () => ({ status: "documented", models: [{ id: "claude-opus-5" }] }),
    readOpenCodeModels: async () => ({ status: "measured", models: [] }),
    readCursorModels: async () => ({ status: "measured", models: [] }),
    readArtificialAnalysisModels: async () => ({
      status: "live", source: "test", age: "<1h", models: []
    }),
    readHuggingFaceLeaderboard: async () => ({ status: "unknown", source: null, fetchedAt: null, age: null, entries: [], error: "not mocked" }),
    listRunRecords: async () => [],
    verifyClaudeSubscriptionAuth: async () => ({ mode: "subscription", subscriptionType: "pro" }),
    readClaudeEntitlementCache: async () => ({
      subscriptionType: "pro",
      fetchedAt: new Date().toISOString(),
      models: {
        "claude-opus-5": {
          status: "allowed",
          reason: null,
          probedAt: new Date().toISOString()
        }
      }
    }),
    // If snapshot ever imported/called a probe, tests wiring this would still
    // fail closed here — there is no probeClaude* dep on the service.
    probeClaudeModelEntitlement: async () => {
      probeCalls += 1;
      throw new Error("snapshot must never probe entitlement");
    }
  });

  const snapshot = await service.snapshot({ cwd: "/repo" });
  assert.equal(probeCalls, 0);
  assert.equal(snapshot.modelIntelligence.claudeEntitlement["claude-opus-5"].status, "allowed");
});

test("REGRESSION: snapshot's real unscoredModels preserves candidateKey/accessMode/lifecycle (never defaulting a real Cursor model's accessMode to null) and excludes a real superseded generation", async () => {
  const service = createConversationService({
    resolveRoot: async () => "/repo",
    homeDir: "/home/kal-el",
    enableProviderProbes: true,
    listPlans: async () => [],
    recoverRuns: async () => {},
    inspectExecutionAdapters: () => [{ id: "claude", available: true, launchable: true, reason: null }],
    inspectEngramIntegration: () => ({ status: "configured" }),
    readCodexUsage: async () => null,
    readClaudeUsage: async () => null,
    // claude-opus-5 must be entitlement-ALLOWED here — this test is about
    // real field preservation (candidateKey/accessMode/lifecycle) and
    // supersession, orthogonal to entitlement; an UNVERIFIED default
    // (the real behavior with no cache) would now correctly exclude it.
    // subscriptionType must match resolveClaudeEntitlements' own real
    // cache-invalidation check, or the mocked cache is silently ignored.
    verifyClaudeSubscriptionAuth: async () => ({ mode: "subscription", subscriptionType: "pro" }),
    readClaudeEntitlementCache: async () => ({
      subscriptionType: "pro",
      fetchedAt: new Date().toISOString(),
      models: { "claude-opus-5": { status: "allowed", probedAt: new Date().toISOString() } }
    }),
    readCodexModels: async () => ({ status: "measured", models: [] }),
    // None of these three real ids have an AA match below — all unscored.
    // opus-4-6/4-8 are a real, recognized older generation once opus-5 is
    // also present (see model-candidate-catalog.test.js's own fixture).
    readClaudeModels: () => ({
      status: "documented",
      models: [
        { id: "claude-opus-4-6", displayName: "Claude Opus 4.6" },
        { id: "claude-opus-4-8", displayName: "Claude Opus 4.8" },
        { id: "claude-opus-5", displayName: "Claude Opus 5" }
      ]
    }),
    readOpenCodeModels: async () => ({ status: "measured", models: [] }),
    readCursorModels: async () => ({ status: "measured", models: [] }),
    readArtificialAnalysisModels: async () => ({ status: "live", source: "artificial-analysis api v2 (data/llms/models)", age: "<1h", models: [] }),
    readHuggingFaceLeaderboard: async () => ({ status: "unknown", source: null, fetchedAt: null, age: null, entries: [], error: "not mocked" }),
    listRunRecords: async () => []
  });

  const snapshot = await service.snapshot({ cwd: "/repo" });
  const byId = Object.fromEntries(snapshot.modelIntelligence.unscoredModels.map((m) => [m.modelId, m]));
  assert.ok(byId["claude-opus-5"], "the real current generation must appear as unscored");
  assert.equal(byId["claude-opus-5"].accessMode, "automatic", "a real Claude model's real accessMode must survive, never default to null");
  assert.equal(byId["claude-opus-5"].candidateKey, "claude::claude-opus-5");
  assert.equal(byId["claude-opus-4-6"], undefined, "a real superseded generation must never appear in unscoredModels");
  assert.equal(byId["claude-opus-4-8"], undefined, "a real superseded generation must never appear in unscoredModels");
});

test("REGRESSION: snapshot starts usage, project strategy, and provider-probe catalog reads concurrently — never as sequential waves", async () => {
  // A slow usage read (50ms) must not block a provider-probe read
  // (artificial-analysis models) from resolving first — if they were
  // still two sequential Promise.all waves, the second wave couldn't
  // even START until the slow usage read in the first wave finished.
  let aaResolvedBeforeSlowUsageFinished = false;
  let usageFinished = false;
  const service = createConversationService({
    resolveRoot: async () => "/repo",
    homeDir: "/home/kal-el",
    enableProviderProbes: true,
    listPlans: async () => [],
    recoverRuns: async () => {},
    inspectExecutionAdapters: () => [{ id: "codex", available: true, launchable: true, reason: null }],
    inspectEngramIntegration: () => ({ status: "configured" }),
    readCodexUsage: async () => null,
    readClaudeUsage: async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      usageFinished = true;
      return null;
    },
    verifyClaudeSubscriptionAuth: async () => ({ mode: "subscription", subscriptionType: "pro" }),
    readClaudeEntitlementCache: async () => null,
    readCodexModels: async () => ({ status: "measured", models: [] }),
    readClaudeModels: () => ({ status: "documented", models: [] }),
    readOpenCodeModels: async () => ({ status: "measured", models: [] }),
    readCursorModels: async () => ({ status: "measured", models: [] }),
    readArtificialAnalysisModels: async () => {
      if (!usageFinished) aaResolvedBeforeSlowUsageFinished = true;
      return { status: "live", source: "artificial-analysis api v2 (data/llms/models)", age: "<1h", models: [] };
    },
    readHuggingFaceLeaderboard: async () => ({ status: "unknown", source: null, fetchedAt: null, age: null, entries: [], error: "not mocked" }),
    listRunRecords: async () => []
  });

  await service.snapshot({ cwd: "/repo" });
  assert.equal(aaResolvedBeforeSlowUsageFinished, true, "provider-probe reads must start concurrently with usage reads, not wait for them to finish first");
});

test("REGRESSION (T23, rewritten): inactive Cursor pools never run in explicit verifyAccess — and snapshot() itself never starts one", async () => {
  const startedAt = {};
  const service = createConversationService({
    resolveRoot: async () => "/repo",
    homeDir: "/home/kal-el",
    enableProviderProbes: true,
    listPlans: async () => [],
    recoverRuns: async () => {},
    inspectExecutionAdapters: () => [{ id: "cursor", available: true, launchable: true, reason: null }],
    inspectEngramIntegration: () => ({ status: "configured" }),
    readCodexUsage: async () => null,
    readClaudeUsage: async () => null,
    verifyClaudeSubscriptionAuth: async () => ({ mode: "subscription", subscriptionType: "pro" }),
    readClaudeEntitlementCache: async () => null,
    readCodexModels: async () => ({ status: "measured", models: [] }),
    readClaudeModels: () => ({ status: "documented", models: [] }),
    readOpenCodeModels: async () => ({ status: "measured", models: [] }),
    readCursorModels: async () => ({
      status: "measured",
      models: [
        { id: "composer-2.5", displayName: "Composer 2.5" }, // cursor_models pool
        { id: "gpt-5.3-codex", displayName: "Codex 5.3" } // other_models pool
      ]
    }),
    readCursorAccessCache: async () => null,
    writeCursorAccessCache: async () => {},
    probeCursorPoolAccess: async ({ pool }) => {
      startedAt[pool] = Date.now();
      // cursor_models is deliberately the slow one — a sequential for-loop
      // probes it FIRST (see resolveOrProbeCursorAccess's real pool order),
      // so other_models would only start after this whole delay if the two
      // probes weren't running concurrently.
      await new Promise((resolve) => setTimeout(resolve, pool === "cursor_models" ? 40 : 5));
      return { pool, status: "available", reason: null, probedAt: new Date().toISOString() };
    },
    readArtificialAnalysisModels: async () => ({ status: "live", source: "artificial-analysis api v2 (data/llms/models)", age: "<1h", models: [] }),
    readHuggingFaceLeaderboard: async () => ({ status: "unknown", source: null, fetchedAt: null, age: null, entries: [], error: "not mocked" }),
    listRunRecords: async () => []
  });

  await service.snapshot({ cwd: "/repo" });
  assert.deepEqual(startedAt, {}, "discovery (snapshot) never probes");
  await service.verifyAccess({ cwd: "/repo", confirmed: true });
  assert.deepEqual(startedAt, {}, "inactive Cursor is never probed even after confirmation");
});

test("REGRESSION (T23, rewritten): repeated snapshot() polls never spawn cursor-agent, whatever the cache state (was: 30s in-memory probe cooldown)", async () => {
  let probeCalls = 0;
  const service = createConversationService({
    resolveRoot: async () => "/repo",
    homeDir: "/home/kal-el",
    enableProviderProbes: true,
    listPlans: async () => [],
    recoverRuns: async () => {},
    inspectExecutionAdapters: () => [{ id: "cursor", available: true, launchable: true, reason: null }],
    inspectEngramIntegration: () => ({ status: "configured" }),
    readCodexUsage: async () => null,
    readClaudeUsage: async () => null,
    verifyClaudeSubscriptionAuth: async () => ({ mode: "subscription", subscriptionType: "pro" }),
    readClaudeEntitlementCache: async () => null,
    readCodexModels: async () => ({ status: "measured", models: [] }),
    readClaudeModels: () => ({ status: "documented", models: [] }),
    readOpenCodeModels: async () => ({ status: "measured", models: [] }),
    readCursorModels: async () => ({ status: "measured", models: [{ id: "composer-2.5", displayName: "Composer 2.5" }] }),
    readCursorAccessCache: async () => null,
    writeCursorAccessCache: async () => {},
    // A real, ongoing auth failure — this account never resolves to
    // AVAILABLE/EXHAUSTED, so the disk cache (which never persists
    // UNVERIFIED) stays permanently stale between polls.
    probeCursorPoolAccess: async ({ pool }) => {
      probeCalls += 1;
      return { pool, status: "unverified", reason: "cursor-agent exited 1: Authentication required", probedAt: new Date().toISOString() };
    },
    readArtificialAnalysisModels: async () => ({ status: "live", source: "artificial-analysis api v2 (data/llms/models)", age: "<1h", models: [] }),
    readHuggingFaceLeaderboard: async () => ({ status: "unknown", source: null, fetchedAt: null, age: null, entries: [], error: "not mocked" }),
    listRunRecords: async () => []
  });

  await service.snapshot({ cwd: "/repo" });
  await service.snapshot({ cwd: "/repo" });
  await service.snapshot({ cwd: "/repo" });
  assert.equal(probeCalls, 0, "snapshot() polls are discovery-only: zero probes, not one per poll");
});

test("REGRESSION: snapshot's real unscoredModels — the exact list /models --evidence renders — excludes an UNVERIFIED unscored Claude model, not just a DENIED one", async () => {
  const service = createConversationService({
    resolveRoot: async () => "/repo",
    homeDir: "/home/kal-el",
    enableProviderProbes: true,
    listPlans: async () => [],
    recoverRuns: async () => {},
    inspectExecutionAdapters: () => [{ id: "claude", available: true, launchable: true, reason: null }],
    inspectEngramIntegration: () => ({ status: "configured" }),
    readCodexUsage: async () => null,
    readClaudeUsage: async () => null,
    // Never spawn the real Claude CLI in a test — mocked deterministic,
    // not this machine's own real auth state.
    verifyClaudeSubscriptionAuth: async () => ({ mode: "subscription", subscriptionType: "pro" }),
    // No real entitlement cache at all — the exact real-world default,
    // per resolveClaudeEntitlements — resolves to UNVERIFIED.
    readClaudeEntitlementCache: async () => null,
    readClaudeModels: () => ({ status: "documented", models: [{ id: "claude-haiku-3-6", displayName: "Claude Unscored Model" }] }),
    readOpenCodeModels: async () => ({ status: "measured", models: [] }),
    readCursorModels: async () => ({ status: "measured", models: [] }),
    readArtificialAnalysisModels: async () => ({ status: "live", source: "artificial-analysis api v2 (data/llms/models)", age: "<1h", models: [] }),
    readHuggingFaceLeaderboard: async () => ({ status: "unknown", source: null, fetchedAt: null, age: null, entries: [], error: "not mocked" }),
    listRunRecords: async () => []
  });

  const snapshot = await service.snapshot({ cwd: "/repo" });
  assert.ok(
    !snapshot.modelIntelligence.unscoredModels.some((m) => m.modelId === "claude-haiku-3-6"),
    "an UNVERIFIED unscored Claude model must never appear in /models --evidence's UNSCORED list — 'unavailable' means absent, never visible with a warning"
  );
});

test("snapshot excludes a provider from FIT once its real quota is exhausted, even though it would otherwise win on capability", async () => {
  const service = createConversationService({
    resolveRoot: async () => "/repo",
    homeDir: "/home/kal-el",
    enableProviderProbes: true,
    listPlans: async () => [],
    recoverRuns: async () => {},
    inspectExecutionAdapters: () => [
      { id: "codex", available: true, launchable: true, reason: null },
      { id: "claude", available: true, launchable: true, reason: null }
    ],
    inspectEngramIntegration: () => ({ status: "configured" }),
    readCodexUsage: async () => null,
    readClaudeUsage: async () => ({ primary: { remainingPercent: 2 } }), // nearly exhausted
    readCodexModels: async () => ({ status: "measured", models: [{ id: "gpt-6.1-sol", displayName: "GPT-6.1 Sol" }] }),
    readClaudeModels: () => ({ status: "documented", models: [{ id: "claude-opus-5" }] }),
    readOpenCodeModels: async () => ({ status: "measured", models: [] }),
    readCursorModels: async () => ({ status: "measured", models: [] }),
    readArtificialAnalysisModels: async () => ({
      status: "live", source: "artificial-analysis api v2 (data/llms/models)", age: "<1h",
      models: [
        // Claude objectively wins on every real metric, but its quota is exhausted.
        // S9: the fallback is a mid-price catalog resource, eligible for labor even without index evidence.
        { slug: "gpt-6.1-sol", name: "GPT-6.1 Sol", intelligenceIndex: 30, codingIndex: 30, gpqa: .3, hle: .3, mathIndex: null },
        { slug: "claude-opus-5", name: "Claude Opus 5", intelligenceIndex: 50, codingIndex: 99, gpqa: .99, hle: .99, mathIndex: null }
      ]
    }),
    readHuggingFaceLeaderboard: async () => ({ status: "unknown", source: null, fetchedAt: null, age: null, entries: [], error: "not mocked" }),
    listRunRecords: async () => [],
    verifyClaudeSubscriptionAuth: async () => ({ mode: "subscription", subscriptionType: "pro" }),
    readClaudeEntitlementCache: async () => ({
      subscriptionType: "pro", fetchedAt: new Date().toISOString(),
      models: { "claude-opus-5": { status: ENTITLEMENT.ALLOWED, reason: null, probedAt: new Date().toISOString() } }
    })
  });

  const snapshot = await service.snapshot({ cwd: "/repo" });
  assert.deepEqual(snapshot.modelIntelligence.models.map((m) => m.adapterId), ["codex"]);
  assert.equal(snapshot.modelIntelligence.eligibility.claude.ok, false);
  assert.match(snapshot.modelIntelligence.eligibility.claude.reason, /window is limited/);
  assert.doesNotMatch(snapshot.modelIntelligence.eligibility.claude.reason, /exhaust/i);
  assert.equal(snapshot.modelIntelligence.eligibility.codex.ok, true);
  // Claude never wins a role despite the higher real score, because it was excluded before comparison.
  assert.ok(snapshot.modelIntelligence.roles.every((r) => r.adapterId === "codex"));
  // AI TEAM is different on purpose: it's computed across every real
  // candidate, so Claude still shows as the true capability winner — just
  // flagged unavailable — with Codex surfaced as the real eligible fallback,
  // instead of silently disappearing the way `roles`/`models` do above.
  const explorer = snapshot.modelIntelligence.aiTeam.find((t) => t.role === "Explorer");
  assert.equal(explorer.primary.adapterId, "claude");
  assert.equal(explorer.primary.available, false);
  assert.equal(explorer.fallback.adapterId, "codex");
  assert.equal(explorer.fallback.available, true);
});

test("snapshot lets AI TEAM recommend a real, accessible, launchable opencode-go model — Go is a real automatic candidate now", async () => {
  const deps = {
    resolveRoot: async () => "/repo",
    homeDir: "/home/kal-el",
    enableProviderProbes: true,
    listPlans: async () => [],
    recoverRuns: async () => {},
    inspectExecutionAdapters: () => [
      { id: "codex", available: true, launchable: true, reason: null },
      { id: "claude", available: true, launchable: true, reason: null },
      // Real, verified state: OpenCode is available (CLI on PATH, real
      // structured events) and launchable — its own idle timeout (see
      // execution-adapters/opencode.js) covers the real hang risk.
      { id: "opencode", available: true, launchable: true, reason: null }
    ],
    inspectEngramIntegration: () => ({ status: "configured" }),
    readCodexUsage: async () => null,
    readClaudeUsage: async () => null,
    readCodexModels: async () => ({ status: "measured", models: [] }),
    readClaudeModels: () => ({ status: "documented", models: [] }),
    readOpenCodeModels: async () => ({ status: "measured", models: [{ id: "glm-5.3", displayName: "GLM 5.3" }] }),
    readCursorModels: async () => ({ status: "measured", models: [] }),
    readArtificialAnalysisModels: async () => ({
      status: "live", source: "artificial-analysis api v2 (data/llms/models)", age: "<1h",
      models: [{ slug: "glm-5.3", name: "GLM 5.3", intelligenceIndex: 44.9, codingIndex: 74.8, mathIndex: null, priceInputPerMTok: 1.4 }]
    }),
    // Real-shaped HF leaderboard evidence for this exact Go model, so this
    // test also proves the Model Intelligence Foundation registry is wired
    // into AI TEAM's picks as corroboration (never as a ranking input).
    readHuggingFaceLeaderboard: async () => ({
      status: "live", source: "huggingface datasets api (leaderboard)", fetchedAt: "2026-09-12T00:00:00.000Z", age: "<1h",
      entries: [{ modelId: "zai-org/GLM-5.3", value: 62.5, verified: false, rank: 2 }], error: null
    }),
    listRunRecords: async () => []
  };
  const defaultSnapshot = await createConversationService(deps).snapshot({ cwd: "/repo" });
  assert.ok(defaultSnapshot.modelIntelligence.aiTeam.every((entry) => entry.primary?.adapterId !== "opencode-go"),
    "available Go models must not bypass the default team provider allowlist");
  const service = createConversationService({ ...deps, teamProviders: ["claude", "codex", "opencode-go"] });

  const snapshot = await service.snapshot({ cwd: "/repo" });
  // Real, accessible via the Go subscription — AI TEAM can recommend it.
  assert.equal(snapshot.modelIntelligence.eligibility["opencode-go"].ok, true);
  // Explorer (required: reasoning only) is the only role this single
  // candidate's real evidence (intelligenceIndex/codingIndex composite
  // fallback, no terminalExecution) actually covers among the six real
  // roles — Economy is no longer one of them (see role-profiles.js).
  // T38: the single Go model holds at most two roles under the hard cap, and the composition search gives them to the most
  // critical coverable seats (Builder and Technical Lead) instead of Explorer; the recommendation is asserted on the seats it holds.
  const goSeats = snapshot.modelIntelligence.aiTeam.filter((t) => t.primary?.adapterId === "opencode-go");
  assert.ok(goSeats.length >= 1 && goSeats.length <= 2, "the Go model is recommended for at least one seat and never above the cap");
  for (const seat of goSeats) assert.equal(seat.primary.available, true);
  assert.ok(goSeats.some((seat) => JSON.stringify(seat.primary.corroboration) === JSON.stringify([{ metric: "hle", value: 62.5, source: "huggingface-leaderboard" }])));
});

test("snapshot always excludes opencode-zen from FIT's automatic candidates, independent of its catalog", async () => {
  const service = createConversationService({
    resolveRoot: async () => "/repo",
    homeDir: "/home/kal-el",
    enableProviderProbes: true,
    listPlans: async () => [],
    recoverRuns: async () => {},
    inspectExecutionAdapters: () => [
      { id: "codex", available: true, launchable: true, reason: null },
      { id: "claude", available: true, launchable: true, reason: null },
      { id: "cursor", available: false, launchable: false, reason: "not on PATH" }
    ],
    inspectEngramIntegration: () => ({ status: "configured" }),
    readCodexUsage: async () => null,
    readClaudeUsage: async () => null,
    readCodexModels: async () => ({ status: "measured", models: [] }),
    readClaudeModels: () => ({ status: "documented", models: [] }),
    readOpenCodeModels: async () => ({ status: "measured", models: [] }),
    readCursorModels: async () => ({ status: "measured", models: [] }),
    readArtificialAnalysisModels: async () => ({
      status: "live", source: "artificial-analysis api v2 (data/llms/models)", age: "<1h",
      models: [{ slug: "claude-opus-5", name: "Claude Opus 5", intelligenceIndex: 99, codingIndex: 99, mathIndex: null }]
    }),
    readHuggingFaceLeaderboard: async () => ({ status: "unknown", source: null, fetchedAt: null, age: null, entries: [], error: "not mocked" }),
    listRunRecords: async () => []
  });

  const snapshot = await service.snapshot({ cwd: "/repo" });
  assert.equal(snapshot.modelIntelligence.eligibility["opencode-zen"].ok, false);
  assert.match(snapshot.modelIntelligence.eligibility["opencode-zen"].reason, /PAYG/);
});

test("snapshot genuinely includes a real, available Cursor as an AI TEAM recommendation candidate — recommendable, even though never auto-executable", async () => {
  const service = createConversationService({
    resolveRoot: async () => "/repo",
    homeDir: "/home/kal-el",
    enableProviderProbes: true,
    listPlans: async () => [],
    recoverRuns: async () => {},
    inspectExecutionAdapters: () => [
      { id: "codex", available: true, launchable: true, reason: null },
      { id: "claude", available: true, launchable: true, reason: null },
      { id: "cursor", available: true, launchable: true, reason: null }
    ],
    inspectEngramIntegration: () => ({ status: "configured" }),
    readCodexUsage: async () => null,
    readClaudeUsage: async () => null,
    readCodexModels: async () => ({ status: "measured", models: [] }),
    readClaudeModels: () => ({ status: "documented", models: [] }),
    readOpenCodeModels: async () => ({ status: "measured", models: [] }),
    readCursorModels: async () => ({ status: "measured", models: [{ id: "composer-2.5", displayName: "Composer 2.5" }, { id: "auto", displayName: "Auto (current, default)" }] }),
    // Real Cursor access is now a real, automatic probe (cursor-entitlement.js)
    // — never mock a spawn implicitly; a test that needs Cursor eligible
    // mocks the probe result explicitly, same discipline as every other
    // real subprocess call in this suite.
    readCursorAccessCache: async () => null,
    probeCursorPoolAccess: async ({ pool }) => ({ pool, status: "available", reason: null, probedAt: new Date().toISOString() }),
    writeCursorAccessCache: async () => {},
    readArtificialAnalysisModels: async () => ({
      status: "live", source: "artificial-analysis api v2 (data/llms/models)", age: "<1h",
      models: [{ slug: "composer-2.5", name: "Composer 2.5", intelligenceIndex: 90, codingIndex: 95, mathIndex: null }]
    }),
    readHuggingFaceLeaderboard: async () => ({ status: "unknown", source: null, fetchedAt: null, age: null, entries: [], error: "not mocked" }),
    listRunRecords: async () => []
  });

  const snapshot = await service.snapshot({ cwd: "/repo" });
  assert.equal(snapshot.modelIntelligence.eligibility.cursor.ok, true);
  assert.ok(snapshot.modelIntelligence.models.some((m) => m.adapterId === "cursor" && m.modelId === "composer-2.5"));
  assert.ok(!snapshot.modelIntelligence.models.some((m) => m.adapterId === "cursor" && m.modelId === "auto"), "Cursor's opaque 'auto' fallback must never be scored or recommended as if it were a real, checkable named model");
});

test("REGRESSION: a real Cursor probe failure (never verified) fails closed — the model still appears (auditable) but its per-model entitlement is UNVERIFIED, never silently ALLOWED", async () => {
  const service = createConversationService({
    resolveRoot: async () => "/repo",
    homeDir: "/home/kal-el",
    enableProviderProbes: true,
    listPlans: async () => [],
    recoverRuns: async () => {},
    inspectExecutionAdapters: () => [
      { id: "codex", available: true, launchable: true, reason: null },
      { id: "claude", available: true, launchable: true, reason: null },
      { id: "cursor", available: true, launchable: true, reason: null }
    ],
    inspectEngramIntegration: () => ({ status: "configured" }),
    readCodexUsage: async () => null,
    readClaudeUsage: async () => null,
    readCodexModels: async () => ({ status: "measured", models: [] }),
    readClaudeModels: () => ({ status: "documented", models: [] }),
    readOpenCodeModels: async () => ({ status: "measured", models: [] }),
    readCursorModels: async () => ({ status: "measured", models: [{ id: "composer-2.5", displayName: "Composer 2.5" }] }),
    readCursorAccessCache: async () => null,
    probeCursorPoolAccess: async ({ pool }) => ({ pool, status: "unverified", reason: "cursor-agent probe timed out", probedAt: new Date().toISOString() }),
    writeCursorAccessCache: async () => {},
    readArtificialAnalysisModels: async () => ({
      status: "live", source: "artificial-analysis api v2 (data/llms/models)", age: "<1h",
      models: [{ slug: "composer-2.5", name: "Composer 2.5", intelligenceIndex: 90, codingIndex: 95, mathIndex: null }]
    }),
    readHuggingFaceLeaderboard: async () => ({ status: "unknown", source: null, fetchedAt: null, age: null, entries: [], error: "not mocked" }),
    listRunRecords: async () => []
  });

  const snapshot = await service.snapshot({ cwd: "/repo" });
  // Adapter-level: Cursor CLI is genuinely installed/launchable — that's
  // real and true regardless of quota.
  assert.equal(snapshot.modelIntelligence.eligibility.cursor.ok, true);
  // Per-model: real quota was never confirmed — fails closed. "composer-2.5"
  // is Cursor's own model line, so it's the cursor_models pool here.
  assert.equal(snapshot.modelIntelligence.cursorAccess.cursor_models.status, "unverified");
  assert.equal(snapshot.modelIntelligence.modelEntitlement.cursor["composer-2.5"].status, ENTITLEMENT.UNVERIFIED);
});

test("snapshot exposes globalGuide.capability/efficient as the real, uncoordinated per-role winners — separate from the portfolio-coordinated aiTeam/efficientTeam", async () => {
  const service = createConversationService({
    resolveRoot: async () => "/repo",
    homeDir: "/home/kal-el",
    enableProviderProbes: true,
    listPlans: async () => [],
    recoverRuns: async () => {},
    inspectExecutionAdapters: () => [
      { id: "codex", available: true, launchable: true, reason: null },
      { id: "opencode", available: true, launchable: true, reason: null }
    ],
    inspectEngramIntegration: () => ({ status: "configured" }),
    readCodexUsage: async () => null,
    readClaudeUsage: async () => null,
    readCodexModels: async () => ({ status: "measured", models: [{ id: "gpt-6-astra" }] }),
    readClaudeModels: () => ({ status: "documented", models: [] }),
    readOpenCodeModels: async ({ provider } = {}) => (
      provider === "opencode-go" ? { status: "measured", models: [{ id: "muse-spark" }] } : { status: "measured", models: [] }
    ),
    readCursorModels: async () => ({ status: "measured", models: [] }),
    readArtificialAnalysisModels: async () => ({
      status: "live", source: "artificial-analysis api v2 (data/llms/models)", age: "<1h",
      models: [
        { slug: "gpt-6-astra", name: "GPT-6 Astra", intelligenceIndex: 90, codingIndex: 90, mathIndex: null },
        { slug: "muse-spark", name: "Muse Spark", intelligenceIndex: 85, codingIndex: 85, mathIndex: null }
      ]
    }),
    readHuggingFaceLeaderboard: async () => ({ status: "unknown", source: null, fetchedAt: null, age: null, entries: [], error: "not mocked" }),
    listRunRecords: async () => []
  });

  const snapshot = await service.snapshot({ cwd: "/repo" });
  const capability = snapshot.modelIntelligence.globalGuide.capability;
  assert.ok(capability.length > 0, "globalGuide.capability must be populated, not just present as an empty default");
  // Astra is the real, decisive-enough-to-matter leader — globalGuide must
  // never cede a role to Muse for portfolio diversity the way aiTeam can.
  assert.ok(capability.every((entry) => entry.primary.adapterId === "codex"), "globalGuide.capability must keep the real per-role leader everywhere, uncoordinated");
});

test("snapshot leaves modelIntelligence at its honest unknown default when probes are disabled", async () => {
  const service = createConversationService({
    resolveRoot: async () => "/repo",
    listPlans: async () => [],
    recoverRuns: async () => {},
    inspectExecutionAdapters: () => [],
    inspectEngramIntegration: () => ({ status: "configured" })
  });
  const snapshot = await service.snapshot({ cwd: "/repo" });
  assert.equal(snapshot.modelIntelligence.status, "unknown");
  assert.deepEqual(snapshot.modelIntelligence.models, []);
});

// The four legacy no-role/free-agentId execution tests that used to live
// here (planExecution previewing the keyword router, executePlan auto-
// routing via selectExecutionProvider, refusing a WAIT_FOR_APPROVAL
// decision, and an explicit agentId bypassing the router) were removed —
// that whole path no longer exists. PROJECT TEAM (resolveProjectRoute) is
// now the sole authority; see "planExecution rejects a missing role
// outright" and "executePlan rejects a missing confirmationTarget
// outright" above, and the planExecution({role})/executePlan({confirmationTarget})
// regressions below, for the real replacement coverage.

test("snapshot deduplicates in-flight Codex usage probes and honors its TTL", async () => {
  let calls = 0;
  let now = 1_000;
  const service = createConversationService({
    resolveRoot: async () => "/repo",
    enableProviderProbes: true,
    codexUsageTtlMs: 60_000,
    now: () => now,
    readCodexUsage: async () => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 1));
      return { status: "measured", windows: [], primary: null, secondary: null };
    },
    readClaudeUsage: async () => ({ status: "unknown" }),
    readCodexModels: async () => ({ status: "unknown", models: [] }),
    readOpenCodeModels: async () => ({ status: "unknown", models: [] }),
    readCursorModels: async () => ({ status: "unknown", models: [] }),
    readArtificialAnalysisModels: async () => ({ status: "unknown", source: null, age: null, models: [] }),
    readHuggingFaceLeaderboard: async () => ({ status: "unknown", source: null, fetchedAt: null, age: null, entries: [], error: "not mocked" }),
    listPlans: async () => [],
    recoverRuns: async () => {},
    listRunRecords: async () => [],
    inspectExecutionAdapters: () => [],
    inspectEngramIntegration: () => ({ status: "available" })
  });
  await Promise.all([service.snapshot({ cwd: "/repo" }), service.snapshot({ cwd: "/repo" })]);
  assert.equal(calls, 1);
  now += 60_001;
  await service.snapshot({ cwd: "/repo" });
  assert.equal(calls, 2);
});

// --- PROJECT TEAM execution routing: planExecution/executePlan wired to
// resolveProjectRoute, replacing the legacy classifier for the role-based
// path. `service.snapshot` is overridden directly (same trick the
// getProjectTeamEditCatalog tests above use) so these tests control
// `modelIntelligence.eligibility` without driving the real provider-probe
// pipeline.

// The constant carries its own scorer evidence so a test asserting reference equality on the routed model sees the same object the strategy holds.
const AUTOMATIC_MODEL = withEvidence({ candidateKey: "codex::gpt-6.1-sol", adapterId: "codex", modelId: "gpt-6.1-sol", displayName: "GPT-6.1 Sol", accessMode: "automatic" });
const MANUAL_MODEL = { candidateKey: "opencode-go::go-model", adapterId: "opencode-go", modelId: "go-model", displayName: "GLM Go Model", accessMode: "manual" };
const ALTERNATIVE_MODEL = { candidateKey: "claude::claude-opus-5", adapterId: "claude", modelId: "claude-opus-5", displayName: "Claude Opus 5", accessMode: "automatic" };

function activeStrategyWithBuilder({ model, fallback = null, assignmentSource = "recommended", fingerprint = "fp-1" } = {}) {
  return {
    schema: "kairo.project-strategy/v1", status: "active", profileFingerprint: fingerprint, activeRoles: ["Builder"],
    projectTeam: [{
      role: "Builder", model, fallback, decisionEvidence: null, assignmentSource,
      recommendedAssignment: { model, fallback, decisionEvidence: null }, overrideEvidence: null
    }]
  };
}

function refusingLegacyRouter() {
  return () => { throw new Error("the legacy text-classification router must never be called on the role-based path"); };
}

// Scorer evidence for every seat model. A model constant that already carries the qualified evidence keeps its own identity, so a test asserting
// reference equality on the routed model sees the strategy's object, not a copy.
function scoredSeatsKeepingOwnRows(strategy) {
  const own = new Map((strategy?.projectTeam ?? []).flatMap(seat => [seat?.model, seat?.fallback]).filter(row => row?.modelId).map(row => [`${row.adapterId}::${row.modelId}`, row]));
  return scoredSeats(strategy).map(row => {
    const mine = own.get(`${row.adapterId}::${row.modelId}`);
    return mine && Object.keys(EVIDENCE.qualified).every(key => mine[key] === row[key]) ? mine : row;
  });
}

function serviceWithEligibility(overrides, eligibility, modelEntitlement = null) {
  const service = createConversationService({
    resolveRoot: async () => "/repo", homeDir: "/home/test", teamProviders: ["claude", "codex", "cursor", "opencode-go"],
    selectExecutionProvider: refusingLegacyRouter(),
    ...overrides
  });
  const realSnapshot = service.snapshot.bind(service);
  service.snapshot = async (args) => {
    const snap = await realSnapshot(args);
    // Access policy: an absent Claude entry is no evidence, so the Claude models this world's team mentions carry allowed entries; explicit entries win.
    const strategy = await overrides.readProjectStrategy?.();
    const claude = { ...claudeAccessFor(strategy), ...snap.modelIntelligence?.modelEntitlement?.claude, ...modelEntitlement?.claude };
    const entitlement = { modelEntitlement: { ...snap.modelIntelligence?.modelEntitlement, ...modelEntitlement, claude } };
    return { ...snap, modelIntelligence: { ...snap.modelIntelligence, scoredAll: scoredSeatsKeepingOwnRows(strategy), eligibility, ...entitlement } };
  };
  return service;
}

// The assigned Codex model is not entitled (unverified), while every
// provider is available: the one block where a fallback is still only
// suggested and must be confirmed.
const CODEX_UNVERIFIED = { codex: { "gpt-6.1-sol": { status: "unverified", reason: "probe timed out" } } };

test("planExecution({role}) calls resolveProjectRoute and never the legacy classifier, returning a ROUTED ProjectExecutionPreview with a confirmable target", async () => {
  const record = { status: {}, taskMarkdown: "irrelevant text — role decides, never text", planMarkdown: "# Plan" };
  const strategy = activeStrategyWithBuilder({ model: AUTOMATIC_MODEL });
  const service = serviceWithEligibility({
    readPlan: async () => record,
    readProjectStrategy: async () => strategy
  }, { codex: { ok: true } });

  const preview = await service.planExecution({ cwd: "/repo", taskId: "task-id", role: "Builder" });
  assert.equal(preview.decision, "ROUTED");
  assert.equal(preview.role, "Builder");
  assert.equal(preview.provider, "codex");
  assert.equal(preview.model, "gpt-6.1-sol");
  assert.equal(preview.modelRef, AUTOMATIC_MODEL);
  assert.equal(preview.strategyFingerprint, "fp-1");
  assert.deepEqual(preview.confirmationTarget, {
    role: "Builder", selection: "assigned", strategyFingerprint: "fp-1", candidateKey: "codex::gpt-6.1-sol"
  });
  assert.equal(preview.taskPrompt, null, "a ROUTED preview never needs a copy-paste task prompt — executePlan builds the real task text itself when it actually launches");
});

test("planExecution({role}) returns WAIT_FOR_PROJECT_TEAM with no confirmationTarget when there is no active strategy", async () => {
  const record = { status: {}, taskMarkdown: "text", planMarkdown: "# Plan" };
  const service = serviceWithEligibility({
    readPlan: async () => record,
    readProjectStrategy: async () => null
  }, {});
  const preview = await service.planExecution({ cwd: "/repo", taskId: "task-id", role: "Builder" });
  assert.equal(preview.decision, "WAIT_FOR_PROJECT_TEAM");
  assert.equal(preview.confirmationTarget, null);
  assert.match(preview.why, /No project strategy/);
});

test("planExecution({role}) returns WAIT_FOR_PROJECT_TEAM for a merely SUGGESTED (not yet approved) strategy", async () => {
  const record = { status: {}, taskMarkdown: "text", planMarkdown: "# Plan" };
  const strategy = { ...activeStrategyWithBuilder({ model: AUTOMATIC_MODEL }), status: "suggested" };
  const service = serviceWithEligibility({
    readPlan: async () => record,
    readProjectStrategy: async () => strategy
  }, { codex: { ok: true } });
  const preview = await service.planExecution({ cwd: "/repo", taskId: "task-id", role: "Builder" });
  assert.equal(preview.decision, "WAIT_FOR_PROJECT_TEAM");
  assert.equal(preview.confirmationTarget, null);
  assert.match(preview.why, /SUGGESTED/);
});

test("planExecution({role}) returns WAIT_FOR_PROJECT_TEAM for a STALE strategy", async () => {
  const record = { status: {}, taskMarkdown: "text", planMarkdown: "# Plan" };
  const strategy = { ...activeStrategyWithBuilder({ model: AUTOMATIC_MODEL }), status: "stale" };
  const service = serviceWithEligibility({
    readPlan: async () => record,
    readProjectStrategy: async () => strategy
  }, { codex: { ok: true } });
  const preview = await service.planExecution({ cwd: "/repo", taskId: "task-id", role: "Builder" });
  assert.equal(preview.decision, "WAIT_FOR_PROJECT_TEAM");
  assert.equal(preview.confirmationTarget, null);
  assert.match(preview.why, /STALE/);
});

test("planExecution({role}) returns MANUAL_HANDOFF for an OpenCode Go assignment, with no confirmationTarget — never auto-executable", async () => {
  const record = { status: {}, taskMarkdown: "text", planMarkdown: "# Plan" };
  const strategy = activeStrategyWithBuilder({ model: MANUAL_MODEL });
  const service = serviceWithEligibility({
    readPlan: async () => record,
    readProjectStrategy: async () => strategy
  }, { "opencode-go": { ok: true } });
  const preview = await service.planExecution({ cwd: "/repo", taskId: "task-id", role: "Builder" });
  assert.equal(preview.decision, "MANUAL_HANDOFF");
  assert.equal(preview.provider, "opencode-go");
  assert.equal(preview.confirmationTarget, null);
  assert.match(preview.why, /continue manually/);
  assert.match(preview.taskPrompt, /# Plan/, "a MANUAL_HANDOFF preview must include the real, ready-to-paste task text — never just the model name");
  assert.match(preview.taskPrompt, /Implement the explicitly approved architecture plan/, "must be the exact same real task text executePlan would have used for a real automatic run — never a second, invented formula");
});

test("planExecution({role}) yields an unavailable approved seat to the qualified pool (tier-band) — naming the replaced model, never reserving or launching from the preview", async () => {
  const record = { status: {}, taskMarkdown: "text", planMarkdown: "# Plan" };
  const strategy = activeStrategyWithBuilder({ model: AUTOMATIC_MODEL, fallback: ALTERNATIVE_MODEL });
  let reserved = false;
  let launched = false;
  const service = serviceWithEligibility({
    readPlan: async () => record,
    readProjectStrategy: async () => strategy,
    writeExecution: async () => { reserved = true; },
    startRun: async () => { launched = true; return { metadata: {} }; }
  }, { codex: { ok: false, reason: "Codex weekly window is limited (2% left)" }, claude: { ok: true } });

  const preview = await service.planExecution({ cwd: "/repo", taskId: "task-id", role: "Builder" });
  assert.equal(preview.decision, "ROUTED");
  assert.equal(preview.provider, "claude");
  // With scorer evidence the service pool is non-empty and already excludes the unavailable approved seat, so the band yield answers first:
  // the availability-fallback branch needs an empty pool or a locked seat (next test), and this path carries no blockedAssignment.
  assert.equal(preview.assignmentSource, "tier-band");
  assert.equal(preview.blockedAssignment, null);
  assert.match(preview.why, /Rejected alternatives: codex\/gpt-6\.1-sol: unqualified \(Codex weekly window is limited \(2% left\)\)/);
  assert.deepEqual(preview.confirmationTarget, {
    role: "Builder", selection: "assigned", strategyFingerprint: "fp-1", candidateKey: "claude::claude-opus-5"
  });
  assert.equal(reserved, false, "a preview must never reserve quota");
  assert.equal(launched, false, "a preview must never start a run");
});

test("planExecution({role}) routes a locked seat to the persisted fallback when its provider is temporarily unavailable (availability-fallback) — blockedAssignment names the seat, never reserving or launching from the preview", async () => {
  const record = { status: {}, taskMarkdown: "text", planMarkdown: "# Plan" };
  // A seat the user filled by hand with an acknowledged, unscored model is locked: the pool is that seat alone, so the band yield cannot replace it
  // and the unavailable provider reaches the availability-fallback branch.
  const seatModel = { candidateKey: "codex::gpt-6.1-sol", adapterId: "codex", modelId: "gpt-6.1-sol", displayName: "GPT-6.1 Sol", accessMode: "automatic" };
  const base = activeStrategyWithBuilder({ model: seatModel, fallback: ALTERNATIVE_MODEL, assignmentSource: "override" });
  const strategy = { ...base, projectTeam: [{ ...base.projectTeam[0], overrideEvidence: {
    capabilityAcknowledged: true, evidenceStatus: "unscored", acknowledgedModel: { role: "Builder", adapterId: "codex", modelId: "gpt-6.1-sol" }
  } }] };
  let reserved = false;
  let launched = false;
  const service = serviceWithEligibility({
    readPlan: async () => record,
    readProjectStrategy: async () => strategy,
    writeExecution: async () => { reserved = true; },
    startRun: async () => { launched = true; return { metadata: {} }; }
  }, { codex: { ok: false, reason: "Codex weekly window is limited (2% left)" }, claude: { ok: true } });
  // The seat model is unscored: it has no scorer row, and the snapshot lists it among the unscored models.
  const scoredSnapshot = service.snapshot;
  service.snapshot = async (args) => {
    const snap = await scoredSnapshot(args);
    return { ...snap, modelIntelligence: {
      ...snap.modelIntelligence,
      scoredAll: snap.modelIntelligence.scoredAll.filter(row => row.adapterId !== "codex"),
      unscoredModels: [{ ...seatModel, evidenceStatus: "unscored" }]
    } };
  };

  const preview = await service.planExecution({ cwd: "/repo", taskId: "task-id", role: "Builder" });
  assert.equal(preview.decision, "ROUTED");
  assert.equal(preview.provider, "claude");
  assert.equal(preview.assignmentSource, "availability-fallback");
  assert.equal(preview.blockedAssignment.provider, "codex");
  assert.equal(preview.blockedAssignment.model.modelId, "gpt-6.1-sol");
  assert.match(preview.why, /GPT-6\.1 Sol is temporarily unavailable \(Codex weekly window is limited \(2% left\)\) — Builder uses its fallback Claude Opus 5 until the team is recovered/);
  assert.deepEqual(preview.confirmationTarget, {
    role: "Builder", selection: "assigned", strategyFingerprint: "fp-1", candidateKey: "claude::claude-opus-5"
  });
  assert.equal(reserved, false, "a preview must never reserve quota");
  assert.equal(launched, false, "a preview must never start a run");
});

test("planExecution({role}) substitutes a qualified alternative for an entitlement block (S6/S14) — previewed as ROUTED, still never auto-executed", async () => {
  const record = { status: {}, taskMarkdown: "text", planMarkdown: "# Plan" };
  const strategy = activeStrategyWithBuilder({ model: AUTOMATIC_MODEL, fallback: ALTERNATIVE_MODEL });
  let launched = false;
  const service = serviceWithEligibility({
    readPlan: async () => record,
    readProjectStrategy: async () => strategy,
    startRun: async () => { launched = true; return { metadata: {} }; }
  }, { codex: { ok: true }, claude: { ok: true } }, CODEX_UNVERIFIED);

  const preview = await service.planExecution({ cwd: "/repo", taskId: "task-id", role: "Builder" });
  // S6/S14: entitlement blocks substitute automatically before WAIT, so the preview is a normal ROUTED assigned target.
  assert.equal(preview.decision, "ROUTED");
  assert.equal(preview.provider, "claude");
  assert.equal(preview.blockedAssignment.provider, "codex");
  assert.equal(preview.suggestedAlternative, null);
  assert.deepEqual(preview.confirmationTarget, {
    role: "Builder", selection: "assigned", strategyFingerprint: "fp-1", candidateKey: "claude::claude-opus-5"
  });
  assert.equal(launched, false, "a preview is never equivalent to authorization to run it");
});

test("executePlan rejects a confirmationTarget whose candidate no longer matches the freshly recomputed route (eligibility changed since preview) — never silently substitutes", async () => {
  const record = { status: {}, taskMarkdown: "text", planMarkdown: "# Plan" };
  const strategy = activeStrategyWithBuilder({ model: AUTOMATIC_MODEL });
  let launched = false;
  const service = serviceWithEligibility({
    verifyExecution: async () => record,
    readExecution: async () => null,
    readProjectStrategy: async () => strategy,
    startRun: async () => { launched = true; return { metadata: {} }; }
  }, { codex: { ok: false, reason: "quota exhausted since the preview was shown" } });

  await assert.rejects(
    () => service.executePlan({
      cwd: "/repo", taskId: "task-id",
      confirmationTarget: { role: "Builder", selection: "assigned", strategyFingerprint: "fp-1", candidateKey: "codex::gpt-6.1-sol" }
    }),
    /project team state changed/
  );
  assert.equal(launched, false);
});

test("executePlan rejects a confirmationTarget whose strategyFingerprint is stale — re-approving the strategy must force a new preview", async () => {
  const record = { status: {}, taskMarkdown: "text", planMarkdown: "# Plan" };
  const strategy = activeStrategyWithBuilder({ model: AUTOMATIC_MODEL, fingerprint: "fp-2" });
  let launched = false;
  const service = serviceWithEligibility({
    verifyExecution: async () => record,
    readExecution: async () => null,
    readProjectStrategy: async () => strategy,
    startRun: async () => { launched = true; return { metadata: {} }; }
  }, { codex: { ok: true } });

  await assert.rejects(
    () => service.executePlan({
      cwd: "/repo", taskId: "task-id",
      confirmationTarget: { role: "Builder", selection: "assigned", strategyFingerprint: "fp-1", candidateKey: "codex::gpt-6.1-sol" }
    }),
    /project team state changed/
  );
  assert.equal(launched, false);
});

test("executePlan with a matching confirmationTarget revalidates, reserves, and launches exactly once against the resolved candidate", async () => {
  const record = { status: {}, taskMarkdown: "text", planMarkdown: "# Approved plan" };
  const strategy = activeStrategyWithBuilder({ model: AUTOMATIC_MODEL });
  let link = null;
  const service = serviceWithEligibility({
    verifyExecution: async () => record,
    createRunId: () => "run_fixed",
    readExecution: async () => link,
    writeExecution: async (_root, _id, value) => { link = value; },
    updateExecution: async (_root, _id, value) => { link = value; },
    readProjectStrategy: async () => strategy,
    startRun: async (input) => {
      assert.equal(input.agentId, "codex");
      assert.equal(input.model, "gpt-6.1-sol");
      return { metadata: { state: "starting", startedAt: "now", updatedAt: "now" } };
    }
  }, { codex: { ok: true } });

  const confirmationTarget = { role: "Builder", selection: "assigned", strategyFingerprint: "fp-1", candidateKey: "codex::gpt-6.1-sol" };
  const first = await service.executePlan({ cwd: "/repo", taskId: "task-id", confirmationTarget });
  const retry = await service.executePlan({ cwd: "/repo", taskId: "task-id", confirmationTarget });
  assert.equal(first.execution.provider, "codex");
  assert.equal(first.execution.state, "starting");
  assert.equal(retry.reused, true, "the same confirmed target must only ever start one run");
});

test("REGRESSION: executePlan actually launches a real Cursor run — Cursor is a real automatic candidate now, not manual-only", async () => {
  const record = { status: {}, taskMarkdown: "text", planMarkdown: "# Approved plan" };
  const cursorAutomaticModel = { candidateKey: "cursor::gpt-5.6-sol", adapterId: "cursor", modelId: "gpt-5.6-sol", displayName: "GPT-5.6 Sol", accessMode: "automatic" };
  const strategy = activeStrategyWithBuilder({ model: cursorAutomaticModel });
  let link = null;
  const service = serviceWithEligibility({
    verifyExecution: async () => record,
    createRunId: () => "run_fixed",
    readExecution: async () => link,
    writeExecution: async (_root, _id, value) => { link = value; },
    updateExecution: async (_root, _id, value) => { link = value; },
    readProjectStrategy: async () => strategy,
    startRun: async (input) => {
      assert.equal(input.agentId, "cursor");
      assert.equal(input.model, "gpt-5.6-sol");
      return { metadata: { state: "starting", startedAt: "now", updatedAt: "now" } };
    }
  }, { cursor: { ok: true } });

  const confirmationTarget = { role: "Builder", selection: "assigned", strategyFingerprint: "fp-1", candidateKey: "cursor::gpt-5.6-sol" };
  const result = await service.executePlan({ cwd: "/repo", taskId: "task-id", confirmationTarget });
  assert.equal(result.execution.provider, "cursor");
  assert.equal(result.execution.state, "starting");
});

test("REGRESSION: executePlan launches OpenCode Go with the real, fully-qualified 'opencode-go/<id>' model ref — the real catalog only ever stores the bare id, and a bare id is exactly the Go/Zen routing ambiguity Kairo must never risk", async () => {
  const record = { status: {}, taskMarkdown: "text", planMarkdown: "# Approved plan" };
  const goModel = { candidateKey: "opencode-go::deepseek-v4-flash", adapterId: "opencode-go", modelId: "deepseek-v4-flash", displayName: "DeepSeek V4 Flash", accessMode: "automatic" };
  const strategy = activeStrategyWithBuilder({ model: goModel });
  let link = null;
  const service = serviceWithEligibility({
    verifyExecution: async () => record,
    createRunId: () => "run_fixed",
    readExecution: async () => link,
    writeExecution: async (_root, _id, value) => { link = value; },
    updateExecution: async (_root, _id, value) => { link = value; },
    readProjectStrategy: async () => strategy,
    startRun: async (input) => {
      assert.equal(input.agentId, "opencode-go");
      assert.equal(input.model, "opencode-go/deepseek-v4-flash", "the bare catalog id must be prefixed before it ever reaches the CLI");
      return { metadata: { state: "starting", startedAt: "now", updatedAt: "now" } };
    }
  }, { "opencode-go": { ok: true } });

  const confirmationTarget = { role: "Builder", selection: "assigned", strategyFingerprint: "fp-1", candidateKey: "opencode-go::deepseek-v4-flash" };
  const result = await service.executePlan({ cwd: "/repo", taskId: "task-id", confirmationTarget });
  assert.equal(result.execution.provider, "opencode-go");
  assert.equal(result.execution.state, "starting");
});

test("executePlan with a confirmationTarget on the entitlement substitute (S6/S14) launches on the alternative, never the blocked assignment", async () => {
  const record = { status: {}, taskMarkdown: "text", planMarkdown: "# Approved plan" };
  const strategy = activeStrategyWithBuilder({ model: AUTOMATIC_MODEL, fallback: ALTERNATIVE_MODEL });
  let link = null;
  const service = serviceWithEligibility({
    verifyExecution: async () => record,
    createRunId: () => "run_fixed",
    readExecution: async () => link,
    writeExecution: async (_root, _id, value) => { link = value; },
    updateExecution: async (_root, _id, value) => { link = value; },
    readProjectStrategy: async () => strategy,
    startRun: async (input) => {
      assert.equal(input.agentId, "claude");
      assert.equal(input.model, "claude-opus-5");
      return { metadata: { state: "starting", startedAt: "now", updatedAt: "now" } };
    }
  }, { codex: { ok: true }, claude: { ok: true } }, CODEX_UNVERIFIED);

  // S6/S14: the substitute is the assigned target now, not a suggested alternative awaiting confirmation.
  const confirmationTarget = { role: "Builder", selection: "assigned", strategyFingerprint: "fp-1", candidateKey: "claude::claude-opus-5" };
  const result = await service.executePlan({ cwd: "/repo", taskId: "task-id", confirmationTarget });
  assert.equal(result.execution.provider, "claude");
});

test("executePlan on an availability fallback launches the fallback through the normal assigned target", async () => {
  const record = { status: {}, taskMarkdown: "text", planMarkdown: "# Approved plan" };
  const strategy = activeStrategyWithBuilder({ model: AUTOMATIC_MODEL, fallback: ALTERNATIVE_MODEL });
  let link = null;
  const service = serviceWithEligibility({
    verifyExecution: async () => record,
    createRunId: () => "run_fixed",
    readExecution: async () => link,
    writeExecution: async (_root, _id, value) => { link = value; },
    updateExecution: async (_root, _id, value) => { link = value; },
    readProjectStrategy: async () => strategy,
    startRun: async (input) => {
      assert.equal(input.agentId, "claude");
      assert.equal(input.model, "claude-opus-5");
      return { metadata: { state: "starting", startedAt: "now", updatedAt: "now" } };
    }
  }, { codex: { ok: false, reason: "Codex weekly window is limited (2% left)" }, claude: { ok: true } });

  const confirmationTarget = { role: "Builder", selection: "assigned", strategyFingerprint: "fp-1", candidateKey: "claude::claude-opus-5" };
  const result = await service.executePlan({ cwd: "/repo", taskId: "task-id", confirmationTarget });
  assert.equal(result.execution.provider, "claude");
});

// --- readRunTranscript: tailing a real run's own "run.transcript" events
// for the cockpit's live streaming display.

test("buildClaudeEntitlementVerifyCostStatement names the measured economy before any spawn", () => {
  const statement = buildClaudeEntitlementVerifyCostStatement({ pendingCount: 3 });
  assert.match(statement, /3/);
  assert.match(statement, /\$0/);
  assert.match(statement, /cent/i);
});

test("buildUnverifiedClaudePreflightNotice is the measured one-line Spanish notice", () => {
  const notice = buildUnverifiedClaudePreflightNotice(2);
  assert.match(notice, /^2 modelos de Claude tienen acceso sin verificar/);
  assert.match(notice, /\/models --verify-access/);
  assert.match(notice, /\$0/);
  assert.match(notice, /centavo/);
});

test("REGRESSION: a real /models --verify-access result reaches the very next snapshot() in the same session, never stuck behind the 10-minute in-memory entitlement cache", async () => {
  // A real, stateful fake disk — writeClaudeEntitlementCache actually
  // updates what readClaudeEntitlementCache returns next, exactly like
  // the real filesystem does. Without cache invalidation, snapshot()'s
  // own in-memory readClaudeEntitlementCacheCached (10-minute TTL) would
  // keep serving the pre-verification read even though the real disk
  // file changed moments ago, in the same long-running session.
  let diskDoc = null;
  const service = createConversationService({
    resolveRoot: async () => "/repo",
    homeDir: "/home/kal-el",
    enableProviderProbes: true,
    listPlans: async () => [],
    recoverRuns: async () => {},
    inspectExecutionAdapters: () => [{ id: "claude", available: true, launchable: true, reason: null }],
    inspectEngramIntegration: () => ({ status: "configured" }),
    readCodexUsage: async () => null,
    readClaudeUsage: async () => null,
    verifyClaudeSubscriptionAuth: async () => ({ mode: "subscription", subscriptionType: "pro" }),
    readClaudeEntitlementCache: async () => diskDoc,
    writeClaudeEntitlementCache: async (_homeDir, doc) => { diskDoc = doc; },
    readCodexModels: async () => ({ status: "measured", models: [] }),
    readClaudeModels: () => ({ status: "documented", models: [{ id: "claude-sonnet-3-7" }] }),
    readOpenCodeModels: async () => ({ status: "measured", models: [] }),
    readCursorModels: async () => ({ status: "measured", models: [] }),
    probeClaudeModelEntitlements: async ({ modelIds }) => modelIds.map((modelId) => ({
      modelId, status: ENTITLEMENT.ALLOWED, reason: null, probedAt: new Date().toISOString()
    })),
    readArtificialAnalysisModels: async () => ({ status: "live", source: "artificial-analysis api v2 (data/llms/models)", age: "<1h", models: [] }),
    readHuggingFaceLeaderboard: async () => ({ status: "unknown", source: null, fetchedAt: null, age: null, entries: [], error: "not mocked" }),
    listRunRecords: async () => []
  });

  // First snapshot populates the in-memory cache with "nothing verified yet".
  const before = await service.snapshot({ cwd: "/repo" });
  assert.equal(before.modelIntelligence.claudeEntitlement["claude-sonnet-3-7"].status, ENTITLEMENT.UNVERIFIED);

  // A real verify-access sweep persists ALLOWED for this model.
  await service.verifyClaudeEntitlements({ cwd: "/repo", refresh: false });

  // The very next snapshot, same session, must see it — never the stale
  // in-memory read from before verification.
  const after = await service.snapshot({ cwd: "/repo" });
  assert.equal(after.modelIntelligence.claudeEntitlement["claude-sonnet-3-7"].status, ENTITLEMENT.ALLOWED);
});

test("verifyClaudeEntitlements without refresh only probes unverified or TTL-expired ids", async () => {
  const probed = [];
  const nowMs = Date.parse("2026-09-19T12:00:00.000Z");
  const freshProbedAt = new Date(nowMs - 60_000).toISOString();
  const expiredProbedAt = new Date(nowMs - DEFAULT_ENTITLEMENT_TTL_MS - 1).toISOString();
  const service = createConversationService({
    resolveRoot: async () => "/repo",
    homeDir: "/home/kal-el",
    now: () => nowMs,
    readClaudeModels: () => ({
      status: "documented",
      models: [
        { id: "claude-haiku-3-2" },
        { id: "claude-haiku-3-4" },
        { id: "claude-haiku-3-5" },
        { id: "claude-haiku-3-3" }
      ]
    }),
    verifyClaudeSubscriptionAuth: async () => ({ mode: "subscription", subscriptionType: "pro" }),
    readClaudeEntitlementCache: async () => ({
      subscriptionType: "pro",
      fetchedAt: freshProbedAt,
      models: {
        "claude-haiku-3-2": { status: ENTITLEMENT.ALLOWED, reason: null, probedAt: freshProbedAt },
        "claude-haiku-3-4": { status: ENTITLEMENT.ALLOWED, reason: null, probedAt: expiredProbedAt },
        "claude-haiku-3-3": { status: ENTITLEMENT.DENIED, reason: "credits_required", probedAt: freshProbedAt }
      }
    }),
    probeClaudeModelEntitlements: async ({ modelIds }) => {
      probed.push(...modelIds);
      return modelIds.map((modelId) => ({
        modelId,
        status: ENTITLEMENT.ALLOWED,
        reason: null,
        probedAt: new Date(nowMs).toISOString()
      }));
    },
    writeClaudeEntitlementCache: async () => {}
  });

  const summary = await service.verifyClaudeEntitlements({ cwd: "/repo", refresh: false });
  assert.deepEqual(probed.sort(), ["claude-haiku-3-4", "claude-haiku-3-5"]);
  assert.equal(summary.probed.length, 2);
  assert.equal(probed.length, 2, "fresh allowed/denied must not be re-probed without --refresh");
});

test("verifyClaudeEntitlements with refresh probes all catalog ids in batches of at most maxProbes=12 (S7)", async () => {
  const probed = [];
  const catalog = Array.from({ length: 15 }, (_, i) => ({ id: `claude-haiku-${Math.floor(i / 10) + 1}-${i % 10}` }));
  const service = createConversationService({
    resolveRoot: async () => "/repo",
    homeDir: "/home/kal-el",
    readClaudeModels: () => ({ status: "documented", models: catalog }),
    verifyClaudeSubscriptionAuth: async () => ({ mode: "subscription", subscriptionType: "pro" }),
    readClaudeEntitlementCache: async () => null,
    probeClaudeModelEntitlements: async ({ modelIds, maxProbes }) => {
      assert.equal(maxProbes, 12);
      probed.push(...modelIds);
      return modelIds.map((modelId) => ({
        modelId,
        status: ENTITLEMENT.DENIED,
        reason: "credits_required",
        probedAt: new Date().toISOString()
      }));
    },
    writeClaudeEntitlementCache: async () => {}
  });

  await service.verifyClaudeEntitlements({ cwd: "/repo", refresh: true });
  // S7: refresh covers the whole catalog (15 ids) in 12-model batches instead of silently capping at 12.
  assert.equal(probed.length, 15, "refresh probes every catalog id");
  assert.deepEqual(probed, catalog.map((m) => m.id));
});

test("verifyClaudeEntitlements cost-statement contract: beforeProbe runs before any probe spawn", async () => {
  const order = [];
  const service = createConversationService({
    resolveRoot: async () => "/repo",
    homeDir: "/home/kal-el",
    readClaudeModels: () => ({ status: "documented", models: [{ id: "claude-haiku-4-5" }] }),
    verifyClaudeSubscriptionAuth: async () => ({ mode: "subscription", subscriptionType: "pro" }),
    readClaudeEntitlementCache: async () => null,
    probeClaudeModelEntitlements: async ({ modelIds }) => {
      order.push("probe");
      return modelIds.map((modelId) => ({
        modelId,
        status: ENTITLEMENT.ALLOWED,
        reason: null,
        probedAt: new Date().toISOString()
      }));
    },
    writeClaudeEntitlementCache: async () => {}
  });

  const statement = buildClaudeEntitlementVerifyCostStatement({ pendingCount: 1 });
  const summary = await service.verifyClaudeEntitlements({
    cwd: "/repo",
    refresh: false,
    beforeProbe: ({ costStatement, pendingCount }) => {
      order.push("cost");
      assert.equal(pendingCount, 1);
      assert.equal(costStatement, statement);
    }
  });
  assert.deepEqual(order, ["cost", "probe"]);
  assert.equal(summary.costStatement, statement);
});

test("verifyClaudeEntitlements does not persist evidence when every probe result is unverified", async () => {
  let writeCalls = 0;
  const service = createConversationService({
    resolveRoot: async () => "/repo",
    homeDir: "/home/kal-el",
    readClaudeModels: () => ({ status: "documented", models: [{ id: "a" }, { id: "b" }] }),
    verifyClaudeSubscriptionAuth: async () => ({ mode: "subscription", subscriptionType: "pro" }),
    readClaudeEntitlementCache: async () => null,
    probeClaudeModelEntitlements: async ({ modelIds }) => modelIds.map((modelId) => ({
      modelId,
      status: ENTITLEMENT.UNVERIFIED,
      reason: "529 overloaded",
      probedAt: new Date().toISOString()
    })),
    writeClaudeEntitlementCache: async () => { writeCalls += 1; }
  });

  const summary = await service.verifyClaudeEntitlements({ cwd: "/repo", refresh: false });
  assert.equal(writeCalls, 0, "all-unverified sweep must not write the entitlement cache");
  assert.equal(summary.persisted, false);
});

test("preflightProject surfaces the unverified Claude notice when live entitlement has unverified models", async () => {
  const service = createConversationService({
    resolveRoot: async () => "/repo",
    homeDir: "/home/test",
    computeProjectProfile: async () => ({ fingerprint: "fp-1", roleRequirements: [] }),
    writeProjectStrategy: async () => {}
  });
  service.snapshot = async () => ({
    modelIntelligence: {
      ...(await realScoredCandidates()),
      claudeEntitlement: {
        "claude-haiku-3-1": { status: ENTITLEMENT.UNVERIFIED, reason: null },
        "claude-opus-3-2": { status: ENTITLEMENT.ALLOWED, reason: null },
        "claude-sonnet-3-3": { status: ENTITLEMENT.UNVERIFIED, reason: null }
      }
    }
  });
  const result = await service.preflightProject({ cwd: "/repo" });
  assert.equal(result.unverifiedClaudeNotice, buildUnverifiedClaudePreflightNotice(2));
});

// ---- A2: ASK cancellation and provider events ---------------------------------

function askServiceWith({ askProvider, appendCalls = [], spawnGuard = null } = {}) {
  return createConversationService({
    resolveRoot: async () => "/repo",
    inspectExecutionAdapters: () => [{ id: "claude", available: true, launchable: true, reason: null }],
    readAskHistory: async () => [],
    askProvider,
    appendAskHistoryEntry: async (...args) => { appendCalls.push(args); }
  });
}

// ---- T20: on-demand analyst access check (stubs only, no real provider) ----

function accessService(overrides = {}) {
  const writes = { claude: [], cursor: [] };
  const service = createConversationService({
    resolveRoot: async () => "/repo",
    homeDir: "/home/kal-el",
    verifyClaudeSubscriptionAuth: async () => ({ mode: "subscription", subscriptionType: "pro" }),
    readClaudeEntitlementCache: async () => null,
    writeClaudeEntitlementCache: async (_home, doc) => { writes.claude.push(doc); },
    readCursorAccessCache: async () => null,
    writeCursorAccessCache: async (_home, doc) => { writes.cursor.push(doc); },
    ...overrides
  });
  return { service, writes };
}

test("verifyAnalystAccess probes exactly the chosen Claude model on demand and persists a real ALLOWED/DENIED result", async () => {
  const probed = [];
  const { service, writes } = accessService({
    probeClaudeModelEntitlements: async ({ modelIds, maxProbes }) => {
      probed.push({ modelIds, maxProbes });
      return modelIds.map((modelId) => ({ modelId, status: ENTITLEMENT.ALLOWED, reason: null, probedAt: new Date().toISOString() }));
    }
  });
  const result = await service.verifyAnalystAccess({ cwd: "/repo", model: { adapterId: "claude", modelId: "claude-sonnet-3-9" } });
  assert.deepEqual(probed, [{ modelIds: ["claude-sonnet-3-9"], maxProbes: 1 }]);
  assert.equal(result.status, ENTITLEMENT.ALLOWED);
  assert.equal(writes.claude.length, 1, "a real result is persisted so the next preflight sees it");
});

test("verifyAnalystAccess reports UNVERIFIED with the real reason and persists nothing when the probe cannot decide", async () => {
  const { service, writes } = accessService({
    probeClaudeModelEntitlements: async ({ modelIds }) => modelIds.map((modelId) => ({
      modelId, status: ENTITLEMENT.UNVERIFIED, reason: "claude entitlement probe timed out after 30000ms", probedAt: new Date().toISOString()
    }))
  });
  const result = await service.verifyAnalystAccess({ cwd: "/repo", model: { adapterId: "claude", modelId: "claude-sonnet-3-9" } });
  assert.equal(result.status, ENTITLEMENT.UNVERIFIED);
  assert.match(result.reason, /timed out/);
  assert.equal(writes.claude.length, 0);
});

test("verifyAnalystAccess turns a thrown probe into UNVERIFIED (never allowed) and a DENIED result stays denied", async () => {
  const thrown = accessService({ probeClaudeModelEntitlements: async () => { throw new Error("spawn EACCES"); } });
  const a = await thrown.service.verifyAnalystAccess({ cwd: "/repo", model: { adapterId: "claude", modelId: "claude-sonnet-3-8" } });
  assert.equal(a.status, ENTITLEMENT.UNVERIFIED);
  assert.match(a.reason, /EACCES/);
  const denied = accessService({
    probeClaudeModelEntitlements: async ({ modelIds }) => modelIds.map((modelId) => ({
      modelId, status: ENTITLEMENT.DENIED, reason: "credits_required", probedAt: new Date().toISOString()
    }))
  });
  const b = await denied.service.verifyAnalystAccess({ cwd: "/repo", model: { adapterId: "claude", modelId: "claude-sonnet-3-8" } });
  assert.equal(b.status, ENTITLEMENT.DENIED);
  assert.equal(b.reason, "credits_required");
});

test("verifyAnalystAccess probes the model's own Cursor pool directly (bypassing the snapshot cooldown) and maps the vocabulary", async () => {
  const probed = [];
  const { service, writes } = accessService({
    probeCursorPoolAccess: async ({ pool, modelId }) => {
      probed.push({ pool, modelId });
      return { pool, status: "available", reason: null, probedAt: new Date().toISOString() };
    }
  });
  const result = await service.verifyAnalystAccess({ cwd: "/repo", model: { adapterId: "cursor", modelId: "gpt-5", displayName: "GPT-5" } });
  assert.deepEqual(probed, [{ pool: "other_models", modelId: "gpt-5" }]);
  assert.equal(result.status, ENTITLEMENT.ALLOWED);
  assert.equal(writes.cursor.length, 1);

  const exhausted = accessService({
    probeCursorPoolAccess: async ({ pool }) => ({ pool, status: "exhausted", reason: "usage limit", probedAt: new Date().toISOString() })
  });
  assert.equal((await exhausted.service.verifyAnalystAccess({ cwd: "/repo", model: { adapterId: "cursor", modelId: "gpt-5" } })).status, ENTITLEMENT.DENIED);
  const unknown = accessService({
    probeCursorPoolAccess: async ({ pool }) => ({ pool, status: "unverified", reason: "login required", probedAt: new Date().toISOString() })
  });
  const u = await unknown.service.verifyAnalystAccess({ cwd: "/repo", model: { adapterId: "cursor", modelId: "gpt-5" } });
  assert.equal(u.status, ENTITLEMENT.UNVERIFIED);
  assert.equal(u.reason, "login required");
  assert.equal(unknown.writes.cursor.length, 0);
});

test("verifyAnalystAccess fails closed for an adapter with no on-demand check", async () => {
  const { service } = accessService();
  const result = await service.verifyAnalystAccess({ cwd: "/repo", model: { adapterId: "opencode-go", modelId: "x" } });
  assert.equal(result.status, ENTITLEMENT.UNVERIFIED);
  assert.match(result.reason, /no on-demand access check/i);
});

function taskResultService(overrides = {}) {
  const counters = { launches: 0, writes: 0, gentle: 0 };
  const status = { taskId: "task-1", state: "approved", provider: "claude", baseHead: "a".repeat(40), artifacts: {} };
  const runs = overrides.runs ?? {};
  const links = overrides.links ?? { "task-1": { runId: "run-1", agentId: "claude" } };
  const events = overrides.events ?? { "run-1": [{ type: "run.transcript", source: "claude", data: { text: "Done." } }] };
  const service = createConversationService({
    resolveRoot: async () => "/repo",
    homeDir: "/home/test",
    readPlan: async (_root, id) => (id === "task-1" || id === "task-2" ? { status: { ...status, taskId: id } } : null),
    readExecution: async (_root, id) => links[id] ?? null,
    readRun: async (_home, id) => runs[id] ?? null,
    readRunEvents: async (_home, id) => events[id] ?? [],
    startRun: async () => { counters.launches += 1; },
    writeExecution: async () => { counters.writes += 1; },
    updateExecution: async () => { counters.writes += 1; },
    transition: async () => { counters.writes += 1; },
    readGentleContext: async () => { counters.gentle += 1; return { provider: "unavailable", error: "gentle_reader_not_wired" }; }
  });
  return { service, counters, runs, links, events };
}

test("readTaskResult is read-only and idempotent: repeated queries launch and write nothing", async () => {
  const ctx = taskResultService({ runs: { "run-1": { runId: "run-1", state: "completed", agentId: "claude" } } });
  const first = await ctx.service.readTaskResult({ cwd: "/repo", taskId: "task-1" });
  const second = await ctx.service.readTaskResult({ cwd: "/repo", taskId: "task-1" });
  assert.deepEqual(second, first);
  assert.equal(first.status, "terminal");
  assert.equal(first.result.summary, "Done.");
  assert.equal(first.gentle.state, "unavailable");
  assert.equal(first.gentle.reason, "gentle_reader_not_wired");
  assert.deepEqual({ launches: ctx.counters.launches, writes: ctx.counters.writes }, { launches: 0, writes: 0 });
});

test("readTaskResult returns each task's own run result", async () => {
  const ctx = taskResultService({
    links: { "task-1": { runId: "run-1" }, "task-2": { runId: "run-2" } },
    runs: {
      "run-1": { runId: "run-1", state: "completed", agentId: "claude" },
      "run-2": { runId: "run-2", state: "failed", agentId: "codex", error: "boom" }
    },
    events: { "run-1": [{ type: "run.transcript", data: { text: "one" } }], "run-2": [] }
  });
  const a = await ctx.service.readTaskResult({ cwd: "/repo", taskId: "task-1" });
  const b = await ctx.service.readTaskResult({ cwd: "/repo", taskId: "task-2" });
  assert.equal(a.runId, "run-1");
  assert.equal(a.result.summary, "one");
  assert.equal(b.runId, "run-2");
  assert.equal(b.provider, "codex");
  assert.equal(b.result.status, "failed");
});

test("readTaskResult rejects an unknown task and creates nothing", async () => {
  const ctx = taskResultService();
  await assert.rejects(() => ctx.service.readTaskResult({ cwd: "/repo", taskId: "nope" }), /Plan "nope" not found/);
  assert.deepEqual({ launches: ctx.counters.launches, writes: ctx.counters.writes }, { launches: 0, writes: 0 });
});

test("readTaskResult reports a planned task without an execution as not_started", async () => {
  const ctx = taskResultService({ links: {} });
  const out = await ctx.service.readTaskResult({ cwd: "/repo", taskId: "task-1" });
  assert.equal(out.status, "not_started");
  assert.equal(ctx.counters.gentle, 0);
});

test("readTaskResult sees running first and the terminal result later for the same task", async () => {
  const ctx = taskResultService({ runs: { "run-1": { runId: "run-1", state: "running", agentId: "claude" } } });
  const live = await ctx.service.readTaskResult({ cwd: "/repo", taskId: "task-1" });
  assert.equal(live.status, "running");
  assert.equal(live.result, null);
  ctx.runs["run-1"] = { runId: "run-1", state: "completed", agentId: "claude" };
  const done = await ctx.service.readTaskResult({ cwd: "/repo", taskId: "task-1" });
  assert.equal(done.status, "terminal");
  assert.equal(done.result.status, "completed");
});

// ---- /code-review findings on conversation/service.js ----

const BASE_SNAPSHOT_DEPS = {
  listPlans: async () => [],
  recoverRuns: async () => {},
  listRunRecords: async () => [],
  inspectExecutionAdapters: () => [],
  inspectEngramIntegration: () => ({ status: "available" }),
  readCodexModels: async () => ({ status: "unknown", models: [] }),
  readOpenCodeModels: async () => ({ status: "unknown", models: [] }),
  readCursorModels: async () => ({ status: "unknown", models: [] }),
  readArtificialAnalysisModels: async () => ({ status: "unknown", source: null, age: null, models: [] }),
  readHuggingFaceLeaderboard: async () => ({ status: "unknown", source: null, fetchedAt: null, age: null, entries: [], error: "not mocked" }),
  readClaudeUsage: async () => ({ status: "unknown" })
};

function drift(strategies) {
  // Each read returns the next strategy: the first read is what the operation validated, later ones
  // are what is on disk when it is about to write.
  let reads = 0;
  const writes = [];
  return {
    readProjectStrategy: async () => strategies[Math.min(reads++, strategies.length - 1)],
    writeProjectStrategy: async (_h, _r, strategy) => { writes.push(strategy); return strategy; },
    writes
  };
}

const SUGGESTED_BASE = (() => {
  const model = { adapterId: "codex", modelId: "gpt-6-terra", displayName: "GPT-6 Terra", accessMode: "automatic" };
  return {
    schema: "kairo.project-strategy/v1", status: "suggested", profileFingerprint: "fp-1",
    bootstrapAnalyst: model, orchestrator: model,
    projectTeam: [{ role: "Builder", model, assignmentState: "ready", assignmentSource: "recommended" }]
  };
})();

test("approveProjectStrategy refuses to overwrite a strategy that changed while it was working", async () => {
  const newer = { ...SUGGESTED_BASE, status: "active", approvedAt: "2026-10-09T00:00:00.000Z", profileFingerprint: "fp-2" };
  const d = drift([SUGGESTED_BASE, newer]);
  const service = createConversationService({ resolveRoot: async () => "/repo", homeDir: "/home/test", ...d });
  await assert.rejects(() => service.approveProjectStrategy({ cwd: "/repo" }), (error) => error.code === "strategy_changed");
  assert.deepEqual(d.writes, [], "the newer strategy was not overwritten");
});

test("approveProjectStrategy still approves when nothing changed underneath it", async () => {
  const d = drift([SUGGESTED_BASE, SUGGESTED_BASE]);
  const service = createConversationService({ resolveRoot: async () => "/repo", homeDir: "/home/test", ...d });
  const approved = await service.approveProjectStrategy({ cwd: "/repo" });
  assert.equal(approved.ok, true);
  assert.equal(d.writes.length, 1);
  assert.equal(d.writes[0].status, "active");
});

test("refreshProjectStrategy does not mark stale a strategy that was re-approved while it checked the profile", async () => {
  const active = { ...SUGGESTED_BASE, status: "active", approvedAt: "2026-10-01T00:00:00.000Z" };
  const reapproved = { ...active, approvedAt: "2026-10-09T00:00:00.000Z", profileFingerprint: "fp-3" };
  const d = drift([active, reapproved]);
  const service = createConversationService({
    resolveRoot: async () => "/repo", homeDir: "/home/test", ...d,
    computeProjectProfile: async () => ({ fingerprint: "fp-changed" })
  });
  await assert.rejects(() => service.refreshProjectStrategy({ cwd: "/repo" }), (error) => error.code === "strategy_changed");
  assert.deepEqual(d.writes, []);
});

test("a cached provider probe never serves one project's in-flight read to another project", async () => {
  const gate = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const service = createConversationService({
    resolveRoot: async (cwd) => cwd, homeDir: "/home/test", enableProviderProbes: true,
    ...BASE_SNAPSHOT_DEPS,
    readCodexUsage: async ({ cwd }) => {
      await gate(30);
      return { status: "measured", primary: { label: `for ${cwd}`, usedPercent: 10, remainingPercent: 90, resetsAt: "x" } };
    }
  });
  const [a, b] = await Promise.all([service.snapshot({ cwd: "/proj-a" }), service.snapshot({ cwd: "/proj-b" })]);
  assert.match(a.usage.codex.primary.label, /proj-a/);
  assert.match(b.usage.codex.primary.label, /proj-b/);
});

test("verifyAnalystAccess does not overwrite the Cursor access cache when reading it failed", async () => {
  const writes = [];
  const model = { adapterId: "cursor", modelId: "composer-2", displayName: "Composer 2" };
  const base = {
    resolveRoot: async () => "/repo", homeDir: "/home/test",
    probeCursorPoolAccess: async () => ({ status: "available", pool: "named" }),
    writeCursorAccessCache: async (_h, cache) => { writes.push(cache); }
  };
  const broken = createConversationService({ ...base, readCursorAccessCache: async () => { throw Object.assign(new Error("EACCES"), { code: "EACCES" }); } });
  const result = await broken.verifyAnalystAccess({ cwd: "/repo", model });
  assert.ok(result.status, "the probe result is still returned");
  assert.deepEqual(writes, [], "a failed read must not be turned into an overwrite with only the new pool");

  const missing = createConversationService({ ...base, readCursorAccessCache: async () => null });
  await missing.verifyAnalystAccess({ cwd: "/repo", model });
  assert.equal(writes.length, 1, "an absent cache is a normal first write");
});

function executeFixture({ updateExecution, startRun, model = ALTERNATIVE_MODEL }) {
  const status = { taskId: "task-id", state: "approved", provider: "codex", model: null, baseHead: "a".repeat(40), artifacts: {} };
  const record = { status, planMarkdown: "# Approved plan" };
  const strategy = activeStrategyWithBuilder({ model });
  let link = null;
  const links = [];
  const service = serviceWithEligibility({
    verifyExecution: async () => record,
    createRunId: () => "run_fixed",
    readExecution: async () => link,
    readRun: async () => (link ? { state: "starting", startedAt: "now", updatedAt: "now" } : null),
    writeExecution: async (_root, _id, value) => { link = value; links.push({ ...value }); },
    updateExecution: async (...args) => { links.push({ ...args[2] }); return updateExecution(...args); },
    readProjectStrategy: async () => strategy,
    startRun
  }, { claude: { ok: true } });
  return { service, links };
}

const TARGET = { role: "Builder", selection: "assigned", strategyFingerprint: "fp-1", candidateKey: "claude::claude-opus-5" };

test("executePlan: a bookkeeping failure AFTER the run started does not mark the live run failed", async () => {
  const { service, links } = executeFixture({
    updateExecution: async () => { throw new Error("link write failed"); },
    startRun: async () => ({ metadata: { state: "starting", startedAt: "now", updatedAt: "now" } })
  });
  const result = await service.executePlan({ cwd: "/repo", taskId: "task-id", confirmationTarget: TARGET });
  assert.equal(links.some((l) => l.state === "failed"), false, "a started run is never recorded as failed");
  assert.equal(result.execution.runId, "run_fixed", "the live run stays reachable by its id");
  assert.match(result.transitionWarning ?? result.bookkeepingWarning ?? "", /link write failed|link/i);
});

test("executePlan: a failure while recording a failed launch does not mask the launch error", async () => {
  const { service } = executeFixture({
    updateExecution: async () => { throw new Error("disk is gone"); },
    startRun: async () => { throw new Error("launch boom"); }
  });
  await assert.rejects(() => service.executePlan({ cwd: "/repo", taskId: "task-id", confirmationTarget: TARGET }), /launch boom/);
});

test("executePlan: a confirmation target without a candidateKey is never accepted", async () => {
  const noKeyModel = { adapterId: "claude", modelId: "claude-opus-5", displayName: "Claude Opus 5", accessMode: "automatic" };
  const { service } = executeFixture({
    updateExecution: async () => {},
    startRun: async () => { throw new Error("must not launch without a confirmed candidate"); },
    model: noKeyModel
  });
  const target = { role: "Builder", selection: "assigned", strategyFingerprint: "fp-1" };
  await assert.rejects(() => service.executePlan({ cwd: "/repo", taskId: "task-id", confirmationTarget: target }), /confirm|changed|preview/i);
});


test("S42 runBootstrapAnalysis uses the same project's stored verified levels and persists stability evidence", async () => {
  let written;
  const reads = [];
  const names = ["actionsAndSecurity", "money", "personalData", "realtimeConcurrency", "aiIntegration", "domainComplexity"];
  const previous = { levels: Object.fromEntries(names.map(name => [name, name === "actionsAndSecurity" ? 3 : 1])) };
  const service = createConversationService({
    resolveRoot: async () => "/repo",
    homeDir: "/home/test",
    acquireProjectAnalysisLock: grantedLock,
    codexIsolationDeps: { platform: "darwin", access: async () => {} },
    readProjectStrategy: async (...args) => { reads.push(args); return { demandAssessment: previous }; },
    buildSanitizedSnapshot: async () => ({ snapshotRoot: "/tmp/fake-snapshot", filesCopied: 1, secretsRedacted: 0,
      copiedFiles: ["README.md"], excludedPrivatePaths: [], cleanup: async () => {} }),
    runCodexSandboxedBootstrap: async () => ({ status: "answered", answer: JSON.stringify({
      architectureTraits: [], complexitySignals: [], criticalAreas: [], contextNeeds: [], workflowNeeds: [],
      recommendedRoleNeeds: [], uncertainties: [], evidenceReferences: ["README.md"],
      demandAssessment: { productPurpose: "Landing page", riskCategories: Object.fromEntries(names.map(name =>
        [name, { level: name === "actionsAndSecurity" ? 4 : 1, evidence: ["README.md"] }])) }
    }) }),
    writeProjectStrategy: async (_home, _root, strategy) => { written = strategy; }
  });
  const profile = { projectName: "repo", stack: ["Node.js"], architecture: { pattern: "x" },
    quality: {}, hotspots: [], workflowCapabilities: [], risks: [], fingerprint: "fp-s42",
    roleRequirements: [{ role: "Explorer", capabilities: ["reasoning"], reason: "" }] };
  const result = await service.runBootstrapAnalysis({ cwd: "/repo/subdir", profile, candidates: await realScoredCandidates(),
    analyst: { choice: "quality", model: { adapterId: "codex", modelId: "codex-model" } } });
  assert.ok(reads.length > 0);
  for (const args of reads) assert.deepEqual(args, ["/home/test", "/repo"]);
  assert.equal(result.demandAssessment.levels.actionsAndSecurity, 3);
  assert.equal(result.demandAssessment.stabilized, true);
  assert.equal(result.demandAssessment.evidence.rawLevels.actionsAndSecurity, 4);
  assert.deepEqual(written.demandAssessment, result.demandAssessment);
});

// S47 (C7c): the snapshot turns session telemetry into measured role telemetry for team building.
function telemetryService(readAgentSessionTelemetry, extra = {}) {
  return createConversationService({
    resolveRoot: async () => "/repo",
    homeDir: "/home/kal-el",
    enableProviderProbes: true,
    listPlans: async () => [],
    recoverRuns: async () => {},
    inspectExecutionAdapters: () => [{ id: "codex", available: true, launchable: true, reason: null }],
    inspectEngramIntegration: () => ({ status: "configured" }),
    readCodexUsage: async () => null,
    readClaudeUsage: async () => null,
    readCodexModels: async () => ({ status: "measured", models: [{ id: "gpt-6.1-sol", displayName: "GPT-6.1 Sol" }] }),
    readClaudeModels: () => ({ status: "documented", models: [] }),
    readOpenCodeModels: async () => ({ status: "measured", models: [] }),
    readCursorModels: async () => ({ status: "measured", models: [] }),
    readArtificialAnalysisModels: async () => ({
      status: "live", source: "test", age: "<1h",
      models: [{ slug: "gpt-6.1-sol", name: "GPT-6.1 Sol", intelligenceIndex: 52.8, codingIndex: 76.9, mathIndex: null, priceInputPerMTok: 2, priceOutputPerMTok: 10 }]
    }),
    readHuggingFaceLeaderboard: async () => ({ status: "unknown", source: null, fetchedAt: null, age: null, entries: [], error: "not mocked" }),
    listRunRecords: async () => [],
    readAgentSessionTelemetry,
    ...extra
  });
}

test("snapshot builds roleTelemetry from injected session telemetry and caches the read", async () => {
  let reads = 0;
  const record = i => ({
    source: "codex-rollout", provider: "codex", model: "gpt-6.1-sol", role: "Builder",
    completedAt: "2026-10-19T00:00:00Z", outcome: "completed", tokens: { input: 1_000_000 + i, output: 100_000, total: 1_100_000 + i }
  });
  const service = telemetryService(async () => { reads += 1; return { records: Array.from({ length: 5 }, (_, i) => record(i)), skipped: 0, linked: 0, ambiguous: 0 }; });
  const first = await service.snapshot({ cwd: "/repo" });
  const entry = first.modelIntelligence.roleTelemetry.roles.Builder.get("codex::gpt-6.1-sol");
  assert.equal(entry.runs, 5);
  assert.equal(entry.medianCostUsd, 1_000_002 * 2 / 1e6 + 100_000 * 10 / 1e6);
  await service.snapshot({ cwd: "/repo" });
  assert.equal(reads, 1, "the slow session read must be cached");
});

test("a throwing session telemetry reader leaves the snapshot working without roleTelemetry", async () => {
  const service = telemetryService(async () => { throw new Error("transcripts unreadable"); });
  const snapshot = await service.snapshot({ cwd: "/repo" });
  assert.equal(snapshot.modelIntelligence.roleTelemetry, undefined);
  assert.ok(Array.isArray(snapshot.modelIntelligence.aiTeam));
});

test("a slow session telemetry read never blocks the snapshot", async () => {
  const service = telemetryService(() => new Promise(() => {}), { sessionTelemetryWaitMs: 5 });
  const snapshot = await service.snapshot({ cwd: "/repo" });
  assert.equal(snapshot.modelIntelligence.roleTelemetry, undefined);
  assert.ok(Array.isArray(snapshot.modelIntelligence.aiTeam));
});


test("C7c correction: rejected telemetry refresh retains the last-good snapshot after TTL", async () => {
  let reads = 0;
  const records = Array.from({ length: 5 }, () => ({
    source: "codex-rollout", provider: "codex", model: "gpt-6.1-sol", role: "Builder",
    completedAt: "2026-10-19T00:00:00Z", outcome: "completed",
    tokens: { input: 1000, output: 100, total: 1100 }
  }));
  const service = telemetryService(async () => {
    reads += 1;
    if (reads > 1) throw new Error("refresh failed");
    return { records, skipped: 0 };
  }, { sessionTelemetryTtlMs: 1 });
  const first = await service.snapshot({ cwd: "/repo" });
  assert.equal(first.modelIntelligence.roleTelemetry.roles.Builder.get("codex::gpt-6.1-sol").runs, 5);
  await new Promise(resolve => setTimeout(resolve, 10));
  const refreshed = await service.snapshot({ cwd: "/repo" });
  assert.equal(reads, 2);
  assert.deepEqual(refreshed.modelIntelligence.roleTelemetry, first.modelIntelligence.roleTelemetry);
});
