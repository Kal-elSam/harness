// Slice 4 (official-team-readiness T1): the Codex account catalog keeps what
// `model/list` already returns (upgrade, efforts, default effort, context window)
// and follows `nextCursor`. Offline: the app-server is a fake child process.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readCodexModels } from "../src/global/observability/codex-models.js";
import { createConversationService } from "../src/global/team/service.js";
import { harnessHomePaths } from "../src/global/paths.js";

/** A fake app-server answering `model/list` from `pages`, keyed by the cursor it receives (undefined for page one). */
function pagedSpawn(pages, seen = []) {
  return () => {
    const stdout = new EventEmitter();
    const child = new EventEmitter();
    child.stdout = stdout;
    child.stdin = {
      write(raw) {
        const request = JSON.parse(raw);
        seen.push({ method: request.method, params: request.params });
        const reply = (body) => setTimeout(() => stdout.emit("data", `${JSON.stringify({ id: request.id, ...body })}\n`), 0);
        if (request.method === "initialize") return reply({ result: {} });
        if (request.method === "model/list") {
          const page = pages[request.params?.cursor ?? ""];
          return page ? reply({ result: page }) : reply({ error: { message: `unknown cursor ${request.params?.cursor}` } });
        }
      }
    };
    child.kill = () => {};
    return child;
  };
}

const WIDE_ROW = {
  id: "gpt-5.6-sol", model: "gpt-5.6-sol", displayName: "GPT-5.6-Sol", isDefault: false, hidden: false,
  upgrade: "gpt-6.2-sol",
  supportedReasoningEfforts: [
    { reasoningEffort: "low", description: "fast" }, { reasoningEffort: "medium", description: "balanced" },
    { reasoningEffort: "high", description: "deep" }, { reasoningEffort: "xhigh", description: "deepest" }
  ],
  defaultReasoningEffort: "medium",
  contextWindow: 400000
};

test("keeps upgrade, supported efforts, default effort and context window when model/list returns them", async () => {
  const result = await readCodexModels({ spawn: pagedSpawn({ "": { data: [WIDE_ROW], nextCursor: null } }) });
  assert.equal(result.status, "measured");
  assert.deepEqual(result.models, [{
    id: "gpt-5.6-sol", displayName: "GPT-5.6-Sol", isDefault: false, hidden: false,
    upgrade: "gpt-6.2-sol", supportedReasoningEfforts: ["low", "medium", "high", "xhigh"],
    defaultReasoningEffort: "medium", contextWindow: 400000
  }]);
});

test("accepts plain string efforts and omits every wide field the row does not carry", async () => {
  const result = await readCodexModels({ spawn: pagedSpawn({ "": { data: [
    { id: "gpt-6-astra", displayName: "GPT-6-Astra", isDefault: true, supportedReasoningEfforts: ["low", "ultra"], defaultReasoningEffort: "low" },
    { id: "gpt-5.6-luna", displayName: "GPT-5.6-Luna", upgrade: null, supportedReasoningEfforts: [{ reasoningEffort: 7 }], contextWindow: -1 }
  ] } }) });
  assert.deepEqual(result.models, [
    { id: "gpt-6-astra", displayName: "GPT-6-Astra", isDefault: true, hidden: false, supportedReasoningEfforts: ["low", "ultra"], defaultReasoningEffort: "low" },
    { id: "gpt-5.6-luna", displayName: "GPT-5.6-Luna", isDefault: false, hidden: false }
  ]);
});

test("follows nextCursor until the last page and keeps the first request unchanged", async () => {
  const seen = [];
  const result = await readCodexModels({ spawn: pagedSpawn({
    "": { data: [{ id: "gpt-6-astra", displayName: "GPT-6-Astra", isDefault: true }], nextCursor: "page-2" },
    "page-2": { data: [{ id: "gpt-6-luna", displayName: "GPT-6-Luna" }], nextCursor: "page-3" },
    "page-3": { data: [{ id: "gpt-6.2-sol", displayName: "GPT-6.2-Sol" }], nextCursor: null }
  }, seen) });
  assert.equal(result.status, "measured");
  assert.deepEqual(result.models.map((model) => model.id), ["gpt-6-astra", "gpt-6-luna", "gpt-6.2-sol"]);
  assert.deepEqual(seen.filter((entry) => entry.method === "model/list").map((entry) => entry.params), [
    { includeHidden: false }, { includeHidden: false, cursor: "page-2" }, { includeHidden: false, cursor: "page-3" }
  ]);
});

test("a repeated cursor or a failed later page fails closed to unknown, never a partial catalog", async () => {
  const loop = await readCodexModels({ spawn: pagedSpawn({
    "": { data: [{ id: "gpt-6-astra" }], nextCursor: "again" },
    again: { data: [{ id: "gpt-6-luna" }], nextCursor: "again" }
  }) });
  assert.equal(loop.status, "unknown");
  assert.deepEqual(loop.models, []);
  assert.match(loop.error, /cursor/);

  const broken = await readCodexModels({ spawn: pagedSpawn({ "": { data: [{ id: "gpt-6-astra" }], nextCursor: "missing" } }) });
  assert.equal(broken.status, "unknown");
  assert.deepEqual(broken.models, []);
});

test("the last-good cache written by a refresh carries the wider rows", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "kairo-codex-catalog-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const NOW = Date.parse("2026-11-26T12:00:00.000Z");
  const quiet = async () => null;
  const service = createConversationService({
    homeDir: home, now: () => NOW, enableProviderProbes: true, recoverRuns: async () => {},
    resolveRoot: async () => { throw new Error("no project root"); },
    readCodexUsage: async () => ({ status: "measured", windows: [] }),
    readClaudeUsage: async () => ({ status: "measured", windows: [] }),
    readCodexModels: async () => readCodexModels({ spawn: pagedSpawn({ "": { data: [WIDE_ROW] } }) }),
    verifyClaudeSubscriptionAuth: async () => ({ mode: "subscription", subscriptionType: "pro" }),
    readClaudeModels: () => ({ status: "documented", models: [{ id: "claude-sonnet-5-5" }] }),
    readOpenCodeUsage: quiet, readOpenCodeGoUsage: quiet, readOpenCodeStats: quiet,
    readOpenCodeModels: async () => ({ models: [] }), readCursorModels: async () => ({ models: [] }),
    readArtificialAnalysisModels: async () => ({ models: [] }), readOpenRouterBenchmarks: quiet,
    readHuggingFaceLeaderboard: async () => ({ entries: [] }), readAgentSessionTelemetry: quiet,
    probeClaudeModelEntitlements: async () => { throw new Error("entitlement probe must not run"); },
    probeCursorPoolAccess: async () => { throw new Error("cursor probe must not run"); },
    catalogRefreshDeps: { readAa: quiet, readOpenRouter: quiet, fetchImpl: async () => { throw new Error("catalog must not fetch"); } }
  });
  await service.preflight({ refresh: true });
  const saved = JSON.parse(await readFile(harnessHomePaths(home).codexModelsLastGoodPath, "utf8"));
  assert.equal(saved.savedAt, NOW);
  assert.deepEqual(saved.models, [{
    id: "gpt-5.6-sol", displayName: "GPT-5.6-Sol", isDefault: false, hidden: false,
    upgrade: "gpt-6.2-sol", supportedReasoningEfforts: ["low", "medium", "high", "xhigh"],
    defaultReasoningEffort: "medium", contextWindow: 400000
  }]);
});
