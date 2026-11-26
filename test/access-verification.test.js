import assert from "node:assert/strict";
import { test } from "node:test";
import { createConversationService } from "../src/global/team/service.js";
import { ENTITLEMENT } from "../src/global/observability/claude-model-entitlement.js";

// T23: discovery never probes; verification is an explicit, confirmed,
// deduplicated entry point. Every provider call is a spy/fake here.

const NOW = Date.parse("2026-09-30T12:00:00.000Z");
const iso = (offsetMs) => new Date(NOW + offsetMs).toISOString();
const FRESH = iso(-60_000);
const STALE = iso(-60 * 60_000);
const VERY_STALE = iso(-90 * 24 * 60 * 60_000);

const AA = {
  status: "live", source: "artificial-analysis api v2 (data/llms/models)", age: "<1h",
  models: [
    { slug: "composer-2.5", name: "Composer 2.5", intelligenceIndex: 90, codingIndex: 95, mathIndex: null },
    { slug: "gpt-5.3-codex", name: "Codex 5.3", intelligenceIndex: 80, codingIndex: 85, mathIndex: null }
  ]
};

function harness({
  claudeModels = [{ id: "claude-sonnet-5-5", displayName: "Claude A" }, { id: "claude-opus-5-5", displayName: "Claude B" }],
  cursorModels = [
    { id: "composer-2.5", displayName: "Composer 2.5" },
    { id: "composer-3", displayName: "Composer 3" },
    { id: "gpt-5.3-codex", displayName: "Codex 5.3" },
    { id: "gpt-5.4", displayName: "GPT 5.4" }
  ],
  claudeCache = null,
  cursorCache = null,
  adapters = ["claude", "cursor"],
  claudeProbe = async ({ modelIds }) => modelIds.map((modelId) => ({ modelId, status: ENTITLEMENT.ALLOWED, reason: null, probedAt: iso(0) })),
  cursorProbe = async ({ pool }) => ({ pool, status: "available", reason: null, probedAt: iso(0) })
} = {}) {
  const calls = { claude: [], cursor: [] };
  const writes = { claude: [], cursor: [] };
  const service = createConversationService({
    resolveRoot: async () => "/repo",
    homeDir: "/home/kal-el",
    enableProviderProbes: true,
    now: () => NOW,
    listPlans: async () => [],
    recoverRuns: async () => {},
    inspectExecutionAdapters: () => adapters.map((id) => ({ id, available: true, launchable: true, reason: null })),
    inspectEngramIntegration: () => ({ status: "configured" }),
    readCodexUsage: async () => null,
    readClaudeUsage: async () => null,
    verifyClaudeSubscriptionAuth: async () => ({ mode: "subscription", subscriptionType: "pro" }),
    readClaudeEntitlementCache: async () => claudeCache,
    writeClaudeEntitlementCache: async (_home, doc) => { writes.claude.push(doc); },
    readCursorAccessCache: async () => cursorCache,
    writeCursorAccessCache: async (_home, doc) => { writes.cursor.push(doc); },
    readCodexModels: async () => ({ status: "measured", models: [] }),
    readClaudeModels: () => ({ status: "documented", models: claudeModels }),
    readOpenCodeModels: async () => ({ status: "measured", models: [] }),
    readCursorModels: async () => ({ status: "measured", models: cursorModels }),
    probeClaudeModelEntitlements: async (args) => {
      calls.claude.push(args.modelIds);
      return claudeProbe(args);
    },
    probeCursorPoolAccess: async (args) => {
      calls.cursor.push({ pool: args.pool, modelId: args.modelId });
      return cursorProbe(args);
    },
    readArtificialAnalysisModels: async () => AA,
    readHuggingFaceLeaderboard: async () => ({ status: "unknown", source: null, fetchedAt: null, age: null, entries: [], error: "not mocked" }),
    listRunRecords: async () => []
  });
  return { service, calls, writes };
}

const cursorCacheDoc = (entries) => ({ fetchedAt: FRESH, pools: entries });
const claudeCacheDoc = (models) => ({ fetchedAt: FRESH, subscriptionType: "pro", models });

test("snapshot, preflight (full and catalog) never spawn a Claude or Cursor probe, even with missing caches", async () => {
  const { service, calls } = harness();
  await service.snapshot({ cwd: "/repo" });
  await service.preflightProject({ cwd: "/repo", mode: "catalog" });
  await service.preflightProject({ cwd: "/repo" });
  assert.deepEqual(calls, { claude: [], cursor: [] });
});

test("fresh cached Cursor evidence is reused as-is: no probe, real status projected", async () => {
  const { service, calls } = harness({
    cursorCache: cursorCacheDoc({
      cursor_models: { status: "available", reason: null, probedAt: FRESH },
      other_models: { status: "exhausted", reason: "usage limit", probedAt: FRESH }
    })
  });
  const snap = await service.snapshot({ cwd: "/repo" });
  assert.equal(snap.modelIntelligence.cursorAccess.cursor_models.status, "available");
  assert.equal(snap.modelIntelligence.cursorAccess.other_models.status, "exhausted");
  assert.equal(snap.modelIntelligence.modelEntitlement.cursor["composer-2.5"].status, ENTITLEMENT.ALLOWED);
  assert.equal(snap.modelIntelligence.modelEntitlement.cursor["gpt-5.4"].status, ENTITLEMENT.DENIED);
  assert.deepEqual(calls.cursor, []);
});

test("stale cached Cursor evidence is unverified with reason 'stale', never allowed, and never probed on discovery", async () => {
  const { service, calls } = harness({
    cursorCache: cursorCacheDoc({ cursor_models: { status: "available", reason: null, probedAt: STALE } })
  });
  const snap = await service.snapshot({ cwd: "/repo" });
  assert.equal(snap.modelIntelligence.cursorAccess.cursor_models.status, "unverified");
  assert.equal(snap.modelIntelligence.cursorAccess.cursor_models.reason, "stale");
  assert.equal(snap.modelIntelligence.modelEntitlement.cursor["composer-2.5"].status, ENTITLEMENT.UNVERIFIED);
  assert.deepEqual(calls.cursor, []);
});

test("planAccessVerification: only active Claude contributes one check per MODEL, reusable evidence listed, nothing probed", async () => {
  const { service, calls } = harness({
    claudeCache: claudeCacheDoc({ "claude-sonnet-5-5": { status: "allowed", reason: null, probedAt: FRESH } }),
    cursorCache: cursorCacheDoc({ other_models: { status: "available", reason: null, probedAt: FRESH } })
  });
  const plan = await service.planAccessVerification({ cwd: "/repo" });
  assert.deepEqual(calls, { claude: [], cursor: [] });
  assert.equal(plan.mayConsumeQuota, true);
  assert.equal(plan.pendingCount, 1, "only claude-opus-5-5 (model)");
  assert.equal(plan.reusableCount, 1, "only claude-sonnet-5-5 is reusable");
  const claude = plan.subscriptions.find((s) => s.adapterId === "claude");
  const cursor = plan.subscriptions.find((s) => s.adapterId === "cursor");
  assert.equal(claude.granularity, "model");
  assert.deepEqual(claude.checks.map((c) => [c.modelId, c.state]), [["claude-sonnet-5-5", "reusable"], ["claude-opus-5-5", "pending"]]);
  assert.equal(cursor, undefined, "inactive Cursor contributes no checks");
});

test("planAccessVerification marks stale evidence pending with reason 'stale' and never-verified with 'never_verified'", async () => {
  const { service } = harness({
    claudeCache: claudeCacheDoc({ "claude-sonnet-5-5": { status: "allowed", reason: null, probedAt: VERY_STALE } }),
    cursorCache: null
  });
  const plan = await service.planAccessVerification({ cwd: "/repo" });
  const claude = plan.subscriptions.find((s) => s.adapterId === "claude");
  assert.equal(claude.checks.find((c) => c.modelId === "claude-sonnet-5-5").reason, "stale");
  assert.equal(claude.checks.find((c) => c.modelId === "claude-opus-5-5").reason, "never_verified");
});

test("planAccessVerification with everything fresh has no pending checks and no quota flag", async () => {
  const { service } = harness({
    claudeCache: claudeCacheDoc({
      "claude-sonnet-5-5": { status: "allowed", reason: null, probedAt: FRESH },
      "claude-opus-5-5": { status: "denied", reason: "credits_required", probedAt: FRESH }
    }),
    cursorCache: cursorCacheDoc({
      cursor_models: { status: "available", reason: null, probedAt: FRESH },
      other_models: { status: "available", reason: null, probedAt: FRESH }
    })
  });
  const plan = await service.planAccessVerification({ cwd: "/repo" });
  assert.equal(plan.pendingCount, 0);
  assert.equal(plan.mayConsumeQuota, false);
  assert.equal(plan.reusableCount, 2);
});

test("an adapter that is not usable at all contributes no verification checks", async () => {
  const { service } = harness({ adapters: ["cursor"] });
  const plan = await service.planAccessVerification({ cwd: "/repo" });
  assert.equal(plan.subscriptions.some((s) => s.adapterId === "claude"), false);
});

test("preflightProject exposes the same plan additively as verificationPlan", async () => {
  const { service, calls } = harness();
  const preflight = await service.preflightProject({ cwd: "/repo", mode: "catalog" });
  assert.equal(preflight.verificationPlan.pendingCount, 2);
  assert.deepEqual(calls, { claude: [], cursor: [] });
});

test("verifyAccess without confirmed === true refuses: no probe, no write", async () => {
  const { service, calls, writes } = harness();
  for (const confirmed of [undefined, false, "yes", 1]) {
    const result = await service.verifyAccess({ cwd: "/repo", confirmed });
    assert.equal(result.ran, false);
    assert.equal(result.status, "confirmation_required");
  }
  assert.deepEqual(calls, { claude: [], cursor: [] });
  assert.deepEqual(writes, { claude: [], cursor: [] });
});

test("verifyAccess runs each pending check at most once (Cursor per pool, Claude per model), skips reusable evidence, persists real results", async () => {
  const { service, calls, writes } = harness({
    claudeCache: claudeCacheDoc({ "claude-sonnet-5-5": { status: "allowed", reason: null, probedAt: FRESH } }),
    cursorCache: cursorCacheDoc({ other_models: { status: "available", reason: null, probedAt: FRESH } })
  });
  const result = await service.verifyAccess({ cwd: "/repo", confirmed: true });
  assert.equal(result.ran, true);
  assert.deepEqual(calls.claude, [["claude-opus-5-5"]]);
  assert.deepEqual(calls.cursor, []);
  assert.equal(writes.claude.length, 1);
  assert.equal(writes.cursor.length, 0);
  const cursor = result.outcomes.find((o) => o.adapterId === "cursor");
  assert.equal(cursor, undefined);
  const claude = result.outcomes.find((o) => o.adapterId === "claude");
  assert.deepEqual(claude.results.map((r) => [r.id, r.status]), [["claude::claude-opus-5-5", "allowed"]]);
});

test("verifyAccess reports denied and unverified-with-real-reason per subscription, persists only real allowed/denied, never invents", async () => {
  const { service, writes } = harness({
    claudeProbe: async ({ modelIds }) => modelIds.map((modelId) => (
      modelId === "claude-sonnet-5-5"
        ? { modelId, status: ENTITLEMENT.DENIED, reason: "credits_required", probedAt: iso(0) }
        : { modelId, status: ENTITLEMENT.UNVERIFIED, reason: "probe timed out after 30000ms", probedAt: iso(0) }
    )),
    cursorProbe: async ({ pool }) => ({ pool, status: "unverified", reason: "login required", probedAt: iso(0) })
  });
  const result = await service.verifyAccess({ cwd: "/repo", confirmed: true });
  const claude = result.outcomes.find((o) => o.adapterId === "claude");
  assert.deepEqual(claude.results.map((r) => [r.id, r.status, r.reason]), [
    ["claude::claude-sonnet-5-5", "denied", "credits_required"],
    ["claude::claude-opus-5-5", "unverified", "probe timed out after 30000ms"]
  ]);
  const cursor = result.outcomes.find((o) => o.adapterId === "cursor");
  assert.equal(cursor, undefined);
  assert.equal(writes.cursor.length, 0, "an unverified Cursor result is never persisted");
  assert.equal(writes.claude.length, 1);
  assert.deepEqual(Object.keys(writes.claude[0].models), ["claude-sonnet-5-5"], "only the real denied result reaches the cache");
});

test("verifyAccess turns a thrown probe into unverified with the real reason and keeps going", async () => {
  const { service, calls } = harness({
    claudeProbe: async () => { throw new Error("spawn EACCES"); }
  });
  const result = await service.verifyAccess({ cwd: "/repo", confirmed: true });
  const claude = result.outcomes.find((o) => o.adapterId === "claude");
  assert.ok(claude.results.every((r) => r.status === "unverified" && /EACCES/.test(r.reason)));
  assert.equal(calls.cursor.length, 0, "inactive subscription is not verified");
});

test("after verification the next preflight sees the persisted evidence and still spawns nothing", async () => {
  let claudeCache = null;
  let cursorCache = null;
  const { service, calls } = harness({});
  // Wire a stateful cache via a fresh service that shares store fakes.
  const stateful = createConversationService({
    resolveRoot: async () => "/repo",
    homeDir: "/home/kal-el",
    enableProviderProbes: true,
    now: () => NOW,
    listPlans: async () => [],
    recoverRuns: async () => {},
    inspectExecutionAdapters: () => [{ id: "claude", available: true, launchable: true, reason: null }, { id: "cursor", available: true, launchable: true, reason: null }],
    inspectEngramIntegration: () => ({ status: "configured" }),
    readCodexUsage: async () => null,
    readClaudeUsage: async () => null,
    verifyClaudeSubscriptionAuth: async () => ({ mode: "subscription", subscriptionType: "pro" }),
    readClaudeEntitlementCache: async () => claudeCache,
    writeClaudeEntitlementCache: async (_home, doc) => { claudeCache = doc; },
    readCursorAccessCache: async () => cursorCache,
    writeCursorAccessCache: async (_home, doc) => { cursorCache = doc; },
    readCodexModels: async () => ({ status: "measured", models: [] }),
    readClaudeModels: () => ({ status: "documented", models: [{ id: "claude-sonnet-5-5", displayName: "Claude A" }] }),
    readOpenCodeModels: async () => ({ status: "measured", models: [] }),
    readCursorModels: async () => ({ status: "measured", models: [{ id: "composer-2.5", displayName: "Composer 2.5" }] }),
    probeClaudeModelEntitlements: async ({ modelIds }) => modelIds.map((modelId) => ({ modelId, status: ENTITLEMENT.ALLOWED, reason: null, probedAt: iso(0) })),
    probeCursorPoolAccess: async ({ pool }) => ({ pool, status: "available", reason: null, probedAt: iso(0) }),
    readArtificialAnalysisModels: async () => AA,
    readHuggingFaceLeaderboard: async () => ({ status: "unknown", source: null, fetchedAt: null, age: null, entries: [], error: "not mocked" }),
    listRunRecords: async () => []
  });
  assert.equal((await stateful.planAccessVerification({ cwd: "/repo" })).pendingCount, 1);
  await stateful.verifyAccess({ cwd: "/repo", confirmed: true });
  const after = await stateful.planAccessVerification({ cwd: "/repo" });
  assert.equal(after.pendingCount, 0, "verified evidence is reused, not re-requested");
  assert.equal(after.mayConsumeQuota, false);
  assert.deepEqual(calls, { claude: [], cursor: [] }, "the unrelated first harness never ran anything");
  void service;
});

// ---- T24: progress records while a consented verification runs ----

test("verifyAccess reports progress: completed/total plus the active check label; reusable evidence is not counted", async () => {
  const { service } = harness({
    claudeCache: claudeCacheDoc({ "claude-sonnet-5-5": { status: "allowed", reason: null, probedAt: FRESH } })
  });
  const events = [];
  await service.verifyAccess({ cwd: "/repo", confirmed: true, onProgress: (event) => events.push(structuredClone(event)) });
  assert.ok(events.length >= 2, "a start event plus one per finished check");
  assert.ok(events.every((event) => event.total === 1), "1 pending Claude model only; the reusable Claude check is not a call");
  assert.deepEqual(events[0], {
    completed: 0, total: 1,
    active: [{ id: "claude::claude-opus-5-5", label: "Claude B", adapterId: "claude", provider: "Claude" }],
    done: null
  });
  const completed = events.map((event) => event.completed);
  assert.deepEqual([...completed].sort((a, b) => a - b), completed, "completed never goes backwards");
  assert.equal(events.at(-1).completed, 1);
  assert.deepEqual(events.at(-1).active, []);
  const finished = events.filter((event) => event.done).map((event) => event.done);
  assert.equal(finished.length, 1);
  assert.deepEqual(finished.map((d) => d.status), ["allowed"]);
  const cursorStart = events.find((event) => event.active.some((a) => a.adapterId === "cursor"));
  assert.equal(cursorStart, undefined, "inactive Cursor never becomes active");
});

test("verifyAccess progress carries the real status and reason of a failed check; a throwing listener never breaks the run", async () => {
  const { service } = harness({
    claudeProbe: async ({ modelIds }) => modelIds.map((modelId) => (
      modelId === "claude-sonnet-5-5"
        ? { modelId, status: ENTITLEMENT.DENIED, reason: "credits_required", probedAt: iso(0) }
        : { modelId, status: ENTITLEMENT.UNVERIFIED, reason: "probe timed out after 30000ms", probedAt: iso(0) }
    ))
  });
  const events = [];
  const result = await service.verifyAccess({
    cwd: "/repo", confirmed: true,
    onProgress: (event) => { events.push(structuredClone(event)); throw new Error("listener exploded"); }
  });
  assert.equal(result.ran, true, "the run is unaffected by the listener");
  const failed = events.filter((event) => event.done && event.done.status !== "allowed").map((event) => [event.done.label, event.done.status, event.done.reason]);
  assert.deepEqual(failed, [["Claude A", "denied", "credits_required"], ["Claude B", "unverified", "probe timed out after 30000ms"]]);
});

test("verifyAccess progress is live: a Claude model reported by the probe is visible before the probe batch finishes", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const events = [];
  const { service } = harness({
    cursorModels: [],
    claudeProbe: async ({ modelIds, onProgress }) => {
      onProgress?.({ modelId: modelIds[0], index: 0, total: modelIds.length, result: { modelId: modelIds[0], status: ENTITLEMENT.ALLOWED, reason: null } });
      await gate;
      return modelIds.map((modelId) => ({ modelId, status: ENTITLEMENT.ALLOWED, reason: null, probedAt: iso(0) }));
    }
  });
  const run = service.verifyAccess({ cwd: "/repo", confirmed: true, onProgress: (event) => events.push(structuredClone(event)) });
  for (let i = 0; i < 100 && !events.some((event) => event.completed === 1); i += 1) await new Promise((r) => setTimeout(r, 5));
  const live = events.find((event) => event.completed === 1);
  assert.ok(live, "first model reported while the batch is still running");
  assert.equal(live.total, 2);
  assert.deepEqual(live.active.map((a) => a.label), ["Claude B"], "the next Claude model is the active one");
  release();
  await run;
  assert.equal(events.at(-1).completed, 2);
});

test("U2 preflight and verification plan omit inactive providers; confirmation never probes Cursor", async () => {
  const { service, calls, writes } = harness();
  const preflight = await service.preflightProject({ cwd: "/repo", mode: "catalog" });
  assert.ok(preflight.analystCatalog.models.every(m => ["claude", "codex"].includes(m.adapterId)));
  assert.ok(preflight.verificationPlan.subscriptions.every(s => ["claude", "codex"].includes(s.adapterId)));
  const result = await service.verifyAccess({ cwd: "/repo", confirmed: true });
  assert.ok(result.outcomes.every(s => ["claude", "codex"].includes(s.adapterId)));
  assert.deepEqual(calls.cursor, []);
  assert.deepEqual(writes.cursor, []);
});
