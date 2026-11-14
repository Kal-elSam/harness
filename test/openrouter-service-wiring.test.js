import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConversationService } from "../src/global/team/service.js";
import { readOpenRouterBenchmarks } from "../src/global/observability/openrouter-benchmarks.js";
import { ingestOpenRouterBenchmarksEvidence } from "../src/global/intelligence/model-capability-registry-sources.js";

async function fixture(overrides = {}) {
  return createConversationService({
    homeDir: await mkdtemp(join(tmpdir(), "kairo-or-service-")), env: {},
    resolveRoot: async () => "/repo", enableProviderProbes: true,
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
    ...overrides
  });
}

test("service reads through a cached probe and ingests rows once with fetchedAt after Hugging Face", async () => {
  const rows = [{ source: "openrouter", model_permaslug: "openai/gpt-6", benchmark_type: "gpqa_diamond", accuracy: 0.9 }];
  const fetchedAt = "2026-11-14T00:00:00.000Z";
  const order = [];
  let reads = 0;
  const service = await fixture({
    readHuggingFaceLeaderboard: async () => { order.push("hf"); return { entries: [] }; },
    readOpenRouterBenchmarks: async () => { reads++; return { rows, fetchedAt }; },
    ingestOpenRouterBenchmarksEvidence: (registry, catalogs, entries, options) => {
      order.push("or");
      assert.equal(entries, rows);
      assert.deepEqual(options, { fetchedAt });
      return ingestOpenRouterBenchmarksEvidence(registry, catalogs, entries, options);
    }
  });
  await service.snapshot({ cwd: "/repo" });
  assert.deepEqual(order, ["hf", "or"]);
  await service.snapshot({ cwd: "/repo" });
  assert.equal(reads, 1);
});

test("no key and no snapshot never ingests or fetches and preserves selection output", async () => {
  let calls = 0;
  const service = await fixture({
    readOpenRouterBenchmarks: args => readOpenRouterBenchmarks({ ...args, env: {}, fetchImpl: async () => { calls++; throw Error("must not fetch"); } }),
    ingestOpenRouterBenchmarksEvidence: () => { throw Error("must not ingest"); }
  });
  const baseline = await fixture({ readOpenRouterBenchmarks: async () => ({ rows: [] }) });
  const actual = await service.snapshot({ cwd: "/repo" });
  const expected = await baseline.snapshot({ cwd: "/repo" });
  assert.equal(calls, 0);
  assert.equal(JSON.stringify(actual.modelIntelligence), JSON.stringify(expected.modelIntelligence));
  assert.deepEqual(actual.modelIntelligence.aiTeam, expected.modelIntelligence.aiTeam);
});

test("buildService injects cache-only preview and refreshing apply readers", async () => {
  const source = await readFile(new URL("../src/global/team/team-cli.js", import.meta.url), "utf8");
  const body = source.match(/async function buildService\([\s\S]*?\n\}/)[0]
    .replace(/const \{ ([^}]+) \} = await import\('[^']+'\);/g, "const { $1 } = dependencies;");
  const calls = [];
  const dependencies = {
    createConversationService: args => args,
    readArtificialAnalysisModels: args => args,
    readHuggingFaceLeaderboard: args => args,
    readOpenRouterBenchmarks: args => { calls.push(args); return args; }
  };
  const build = new Function("dependencies", body + "; return buildService;")(dependencies);
  const preview = await build("/fixture", {});
  await preview.readOpenRouterBenchmarks({ homeDir: "/fixture" });
  assert.equal(calls[0].cacheOnly, true);
  assert.equal(typeof calls[0].writeAtomicJson, "function");
  const apply = await build("/fixture", {}, { mode: "apply" });
  await apply.readOpenRouterBenchmarks({ homeDir: "/fixture" });
  assert.equal(calls[1].cacheOnly, undefined);
  assert.equal(calls[1].writeAtomicJson, undefined);
});
