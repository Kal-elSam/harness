import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConversationService } from "../src/global/team/service.js";
import { INDEPENDENT_BENCHMARK_SNAPSHOTS } from "../src/global/intelligence/independent-benchmark-snapshots.js";

// Keep the wiring adjacency check alongside the public snapshot regression.
test("team service ingests the independent benchmark source right after the vendor snapshots", () => {
  const source = readFileSync(new URL("../src/global/team/service.js", import.meta.url), "utf8");
  assert.match(source, /import \{ ingestIndependentBenchmarkEvidence \} from "\.\.\/intelligence\/independent-benchmark-snapshots\.js"/);
  assert.match(source, /ingestOfficialSnapshotEvidence\(registry\);\s*ingestIndependentBenchmarkEvidence\(registry\);/);
});

test("production snapshot registry contains all eight independent benchmark rows", async (t) => {
  const homeDir = await mkdtemp(join(tmpdir(), "kairo-t15-service-"));
  t.diagnostic(`Isolated service home (removed after test): ${homeDir}`);
  t.after(() => rm(homeDir, { recursive: true, force: true }));
  const service = createConversationService({
    homeDir, env: {}, teamProviders: ["claude", "codex"],
    resolveRoot: async () => homeDir, enableProviderProbes: true,
    listPlans: async () => [], listRunRecords: async () => [], recoverRuns: async () => {},
    readProjectStrategy: async () => null, readTeamReform: async () => null,
    inspectExecutionAdapters: () => [], inspectEngramIntegration: () => ({ status: "unconfigured" }),
    readCodexUsage: async () => null, readClaudeUsage: async () => null, readOpenCodeUsage: async () => null,
    appendUsageSamples: async () => {}, readAgentSessionTelemetry: async () => ({ records: [] }),
    readCodexModels: async () => ({ models: [] }), readClaudeModels: () => ({ models: [] }),
    readOpenCodeModels: async () => ({ models: [] }), readCursorModels: async () => ({ models: [] }),
    readClaudeEntitlementCache: async () => null, verifyClaudeSubscriptionAuth: async () => null,
    readArtificialAnalysisModels: async () => ({ status: "unknown", source: null, age: null, models: [] }),
    readHuggingFaceLeaderboard: async () => ({ entries: [] }),
    readOpenRouterBenchmarks: async () => ({ rows: [] }),
    readCursorAccessCache: async () => null
  });
  const snapshot = await service.snapshot({ cwd: homeDir });
  const registry = snapshot.modelIntelligence.registry;
  const rows = INDEPENDENT_BENCHMARK_SNAPSHOTS.flatMap(snapshot => snapshot.scores);
  assert.equal(rows.length, 8);
  for (const { adapterId, modelId, value } of rows) {
    const entries = registry.getEvidence(`${adapterId}:${modelId}`, "terminal-bench")
      .filter(entry => entry.source === "tbench-leaderboard");
    assert.equal(entries.length, 1, modelId);
    assert.equal(entries[0].value, value, modelId);
    assert.equal(entries[0].benchmarkVersion, "4.1");
    assert.equal(entries[0].verified, true);
    assert.equal(entries[0].vendorReported, false);
  }
});
