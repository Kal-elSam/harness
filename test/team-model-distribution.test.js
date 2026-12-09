import test from "node:test";
import assert from "node:assert/strict";
import { createConversationService } from "../src/global/team/service.js";

const NOW = Date.parse("2026-10-22T12:00:00Z");
// II stays below the frozen frontier cutoff so labor fixtures remain S3-compatible; coding/gpqa/hle carry the level.
const row = (adapterId, modelId, level) => ({ adapterId, modelId, accessMode: "automatic", intelligenceIndex: Math.min(level, 50), codingIndex: level, gpqa: level / 100, hle: level / 100, priceInputPerMTok: 1, priceOutputPerMTok: 1 });
const catalog = [
  row("codex", "gpt-a", 100), row("claude", "claude-haiku-1-1", 95), row("claude", "claude-opus-1-2", 93),
  row("opencode-go", "go-a", 90), row("claude", "too-weak", 30)
];
const eligibility = { codex: { ok: true }, claude: { ok: true }, "opencode-go": { ok: true } };
const providerCapacity = { codex: { quotaRemainingPercent: 50 }, claude: { quotaRemainingPercent: 30 }, "opencode-go": { quotaRemainingPercent: 20 } };
const teamProviders = ["claude", "codex", "opencode-go"];
const strategy = {
  status: "active", profileFingerprint: "fp", roleCapabilities: { Explorer: { required: ["reasoning"] } },
  projectTeam: [{ role: "Explorer", model: catalog[0], assignmentSource: "quality" }]
};

function setup({ models = catalog, runs = [], extra = {} } = {}) {
  const service = createConversationService({
    homeDir: "/unused", resolveRoot: async () => "/repo", now: () => NOW, teamProviders,
    readProjectStrategy: async () => strategy, listRunRecords: async () => runs, ...extra
  });
  service.snapshot = async () => ({ modelIntelligence: { eligibility, scoredAll: models, providerCapacity, modelEntitlement: { claude: Object.fromEntries(models.filter(m => m.adapterId === 'claude').map(m => [m.modelId, { status: 'allowed', reason: null }])) } } }); // access policy: an absent Claude entry is no evidence
  return service;
}
const record = (agentId, model) => ({ agentId, model, role: "Explorer", cwd: "/repo", state: "completed", startedAt: new Date(NOW - 1000).toISOString() });

test("service spreads tasks over every qualified model by capacity, never the one below the floor", async () => {
  const runs = [];
  const service = setup({ runs });
  const counts = {};
  for (let i = 0; i < 100; i++) {
    const route = await service.routeProjectExecution("Explorer", "/repo");
    const k = `${route.provider}/${route.model.modelId}`;
    counts[k] = (counts[k] ?? 0) + 1;
    runs.push(record(route.provider, route.model.modelId));
  }
  assert.deepEqual(Object.keys(counts).sort(), ["claude/claude-haiku-1-1", "claude/claude-opus-1-2", "codex/gpt-a", "opencode-go/go-a"]);
  // Capacity 50/30/20 (S23): codex 0.5, each claude model 0.15, opencode-go 0.2; the old equal split gave codex 1/3.
  assert.ok(Math.abs(counts["codex/gpt-a"] / 100 - 0.5) < 0.05, JSON.stringify(counts));
  assert.ok(Math.abs(counts["claude/claude-haiku-1-1"] / 100 - 0.15) < 0.05, JSON.stringify(counts));
  assert.ok(Math.abs(counts["opencode-go/go-a"] / 100 - 0.2) < 0.05, JSON.stringify(counts));
});

test("a model added to the catalog joins the pool on the next routing call", async () => {
  let models = catalog.slice(0, 2);
  const service = createConversationService({
    homeDir: "/unused", resolveRoot: async () => "/repo", now: () => NOW, teamProviders,
    readProjectStrategy: async () => strategy, listRunRecords: async () => []
  });
  service.snapshot = async () => ({ modelIntelligence: { eligibility, scoredAll: models, providerCapacity, modelEntitlement: { claude: Object.fromEntries(models.filter(m => m.adapterId === 'claude').map(m => [m.modelId, { status: 'allowed', reason: null }])) } } }); // access policy: an absent Claude entry is no evidence
  assert.equal((await service.routeProjectExecution("Explorer", "/repo")).distribution.poolSize, 2);
  models = [...catalog.slice(0, 2), row("opencode-go", "go-new", 91)];
  const route = await service.routeProjectExecution("Explorer", "/repo");
  assert.equal(route.distribution.poolSize, 3);
  assert.ok("opencode-go/go-new" in route.distribution.targets);
});

test("run history from other roles or projects is not counted", async () => {
  const runs = [{ ...record("codex", "gpt-a"), role: "Builder" }, { ...record("codex", "gpt-a"), cwd: "/other" }];
  const route = await setup({ runs }).routeProjectExecution("Explorer", "/repo");
  assert.equal(route.distribution.actuals["codex/gpt-a"], 0);
});

test("run history failure keeps today's route with a stated reason", async () => {
  const service = setup({ extra: { listRunRecords: async () => { throw new Error("disk gone"); } } });
  const route = await service.routeProjectExecution("Explorer", "/repo");
  assert.equal(route.decision, "ROUTED");
  assert.equal(route.model.modelId, "gpt-a");
  assert.equal(route.distribution.applied, false);
  assert.match(route.distribution.reason, /disk gone/);
});

// S15: the below-floor price peer rescue is removed; a model under the floor never joins the pool.
test("a provider's only light model below the floor is not rescued into the pool", async () => {
  const route = await setup({ models: [catalog[0], catalog[4]] }).routeProjectExecution("Explorer", "/repo");
  assert.equal(route.model.modelId, "gpt-a");
  assert.equal(route.distribution, undefined, "one qualified model: no distribution");
});

test("with a single model in the whole catalog the route keeps today's result without distribution", async () => {
  const route = await setup({ models: [catalog[0]] }).routeProjectExecution("Explorer", "/repo");
  assert.equal(route.model.modelId, "gpt-a");
  assert.equal(route.distribution, undefined);
});
