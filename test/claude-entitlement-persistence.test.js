// Probe timeouts are technical evidence: persisted, distinct from a real denial
// and from "never tested", never access, never a demotion of earlier evidence.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, writeFile, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  ENTITLEMENT,
  PROBE_TIMEOUT,
  probeClaudeModelEntitlement
} from "../src/global/observability/claude-model-entitlement.js";
import {
  DEFAULT_ENTITLEMENT_TTL_MS,
  PROBE_TIMEOUT_TTL_MS,
  mergeEntitlementResults,
  readClaudeEntitlementCache,
  resolveClaudeEntitlements,
  writeClaudeEntitlementCache
} from "../src/global/observability/claude-entitlement-store.js";
import { createConversationService } from "../src/global/team/service.js";
import { createDefaultReaders } from "../src/global/provider-connections/readers.js";
import { runTeamCli } from "../src/global/team/team-cli.js";
import { parseArgs } from "../src/cli.js";
import { harnessHomePaths } from "../src/global/paths.js";
import { createProviderConnections } from "../src/global/provider-connections/index.js";
import { createFakeRunner } from "./helpers/fake-connection-runner.js";

const NOW = Date.parse("2026-11-17T12:00:00Z");
const iso = (ms) => new Date(ms).toISOString();
const timeoutResult = (modelId, at = NOW, extra = {}) => ({
  modelId, status: ENTITLEMENT.UNVERIFIED, cause: "timeout", attempts: 2, timeoutMs: 30000,
  reason: "claude entitlement probe was inconclusive after 2 attempts (timed out after 30000ms each)", probedAt: iso(at), ...extra
});
const resolveOne = (cache, now = NOW, extra = {}) => resolveClaudeEntitlements({
  cache, subscriptionType: "pro", catalogIds: ["claude-haiku-4-1"], now, ttlMs: DEFAULT_ENTITLEMENT_TTL_MS, ...extra
})["claude-haiku-4-1"];
const baseDoc = (models) => ({ subscriptionType: "pro", fetchedAt: iso(NOW - 1000), models });

test("a probe timeout carries its attempts and timeout so it can be persisted", async () => {
  const result = await probeClaudeModelEntitlement({
    modelId: "claude-haiku-4-1", timeoutMs: 5, retryPauseMs: 0, killGraceMs: 1,
    spawn: () => { const c = new EventEmitter(); c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); c.kill = () => {}; return c; }
  });
  assert.equal(result.status, ENTITLEMENT.UNVERIFIED);
  assert.equal(result.cause, "timeout");
  assert.equal(result.attempts, 2);
  assert.equal(result.timeoutMs, 5);
});

test("a timeout is persisted as the distinct probe_timeout status, not denied and not absent", () => {
  assert.equal(PROBE_TIMEOUT, "probe_timeout");
  const merged = mergeEntitlementResults(null, { subscriptionType: "pro", results: [timeoutResult("claude-haiku-4-1")] });
  const entry = merged.models["claude-haiku-4-1"];
  assert.equal(entry.status, PROBE_TIMEOUT);
  assert.notEqual(entry.status, ENTITLEMENT.DENIED);
  assert.equal(entry.cause, "timeout");
  assert.equal(entry.attempts, 2);
  assert.equal(entry.timeoutMs, 30000);
  assert.equal(entry.probedAt, iso(NOW));
});

test("persisted timeouts hold no prompt, output or provider text", () => {
  const merged = mergeEntitlementResults(null, { subscriptionType: "pro", results: [
    timeoutResult("claude-haiku-4-1", NOW, { reason: "secret prompt text sk-ant-123", stdout: "x", stderr: "y" })] });
  const text = JSON.stringify(merged);
  assert.ok(!text.includes("secret prompt"));
  assert.ok(!text.includes("sk-ant"));
  assert.deepEqual(Object.keys(merged.models["claude-haiku-4-1"]).sort(), ["attempts", "cause", "probedAt", "status", "timeoutMs"]);
});

test("a non-timeout unverified result is still never persisted", () => {
  const merged = mergeEntitlementResults(null, { subscriptionType: "pro", results: [
    { modelId: "claude-haiku-4-1", status: ENTITLEMENT.UNVERIFIED, cause: "parse", reason: "bad json", probedAt: iso(NOW) },
    { modelId: "claude-opus-4-2", status: ENTITLEMENT.UNVERIFIED, reason: "no cause", probedAt: iso(NOW) }] });
  assert.deepEqual(Object.keys(merged.models), []);
});

test("a fresh timeout reads as unverified (not routable) with the timeout evidence, never allowed or denied", () => {
  const cache = mergeEntitlementResults(null, { subscriptionType: "pro", results: [timeoutResult("claude-haiku-4-1")] });
  const view = resolveOne(cache, NOW + 60_000);
  assert.equal(view.status, ENTITLEMENT.UNVERIFIED);
  assert.equal(view.evidenceState, "probe_timeout");
  assert.deepEqual(view.probe, { outcome: "timeout", probedAt: iso(NOW), attempts: 2, timeoutMs: 30000 });
  assert.ok(view.probedAt, "a timeout has a probe time; a never-tested model does not");
});

test("a timeout and a never-tested model read differently", () => {
  const cache = mergeEntitlementResults(null, { subscriptionType: "pro", results: [timeoutResult("claude-haiku-4-1")] });
  const both = resolveClaudeEntitlements({ cache, subscriptionType: "pro", catalogIds: ["claude-haiku-4-1", "claude-sonnet-4-4"], now: NOW + 1000 });
  assert.equal(both["claude-haiku-4-1"].evidenceState, "probe_timeout");
  assert.equal(both["claude-sonnet-4-4"].status, ENTITLEMENT.UNVERIFIED);
  assert.equal(both["claude-sonnet-4-4"].probedAt, null);
  assert.equal(both["claude-sonnet-4-4"].evidenceState, undefined);
  assert.equal(both["claude-sonnet-4-4"].probe, undefined);
});

test("a timeout does not demote or overwrite a fresh allowed entry; it is recorded beside it", () => {
  const cache = baseDoc({ "claude-haiku-4-1": { status: ENTITLEMENT.ALLOWED, reason: null, probedAt: iso(NOW - 3600_000) } });
  const merged = mergeEntitlementResults(cache, { subscriptionType: "pro", results: [timeoutResult("claude-haiku-4-1")] });
  const entry = merged.models["claude-haiku-4-1"];
  assert.equal(entry.status, ENTITLEMENT.ALLOWED);
  assert.equal(entry.probedAt, iso(NOW - 3600_000));
  assert.deepEqual(entry.lastProbe, { outcome: "timeout", probedAt: iso(NOW), attempts: 2 });
  const view = resolveOne(merged, NOW + 1000);
  assert.equal(view.status, ENTITLEMENT.ALLOWED);
  assert.deepEqual(view.lastProbe, entry.lastProbe);
});

test("a timeout does not demote or overwrite a fresh denied entry", () => {
  const cache = baseDoc({ "claude-haiku-4-1": { status: ENTITLEMENT.DENIED, reason: "requires usage credits", probedAt: iso(NOW - 3600_000) } });
  const merged = mergeEntitlementResults(cache, { subscriptionType: "pro", results: [timeoutResult("claude-haiku-4-1")] });
  assert.equal(merged.models["claude-haiku-4-1"].status, ENTITLEMENT.DENIED);
  assert.equal(merged.models["claude-haiku-4-1"].reason, "requires usage credits");
  assert.equal(merged.models["claude-haiku-4-1"].lastProbe.outcome, "timeout");
  assert.equal(resolveOne(merged, NOW + 1000).status, ENTITLEMENT.DENIED);
});

test("a timeout replaces an allowed entry only when that entry is already past its TTL", () => {
  const stale = iso(NOW - DEFAULT_ENTITLEMENT_TTL_MS - 1000);
  const cache = baseDoc({ "claude-haiku-4-1": { status: ENTITLEMENT.ALLOWED, reason: null, probedAt: stale } });
  const merged = mergeEntitlementResults(cache, { subscriptionType: "pro", results: [timeoutResult("claude-haiku-4-1")] });
  assert.equal(merged.models["claude-haiku-4-1"].status, PROBE_TIMEOUT);
});

test("a later allowed or denied probe overwrites a timeout entry", () => {
  const cache = mergeEntitlementResults(null, { subscriptionType: "pro", results: [timeoutResult("claude-haiku-4-1"), timeoutResult("claude-opus-4-2")] });
  const merged = mergeEntitlementResults(cache, { subscriptionType: "pro", results: [
    { modelId: "claude-haiku-4-1", status: ENTITLEMENT.ALLOWED, reason: null, probedAt: iso(NOW + 5000) },
    { modelId: "claude-opus-4-2", status: ENTITLEMENT.DENIED, reason: "requires usage credits", probedAt: iso(NOW + 5000) }] });
  assert.deepEqual(merged.models["claude-haiku-4-1"], { status: ENTITLEMENT.ALLOWED, reason: null, probedAt: iso(NOW + 5000) });
  assert.equal(merged.models["claude-opus-4-2"].status, ENTITLEMENT.DENIED);
  assert.equal(merged.models["claude-opus-4-2"].attempts, undefined);
});

test("a repeated timeout replaces the previous timeout entry", () => {
  const first = mergeEntitlementResults(null, { subscriptionType: "pro", results: [timeoutResult("claude-haiku-4-1", NOW)] });
  const second = mergeEntitlementResults(first, { subscriptionType: "pro", results: [timeoutResult("claude-haiku-4-1", NOW + 9000, { attempts: 2 })] });
  assert.equal(second.models["claude-haiku-4-1"].probedAt, iso(NOW + 9000));
  assert.equal(second.models["claude-haiku-4-1"].lastProbe, undefined);
});

test("a timeout has its own shorter TTL, then reads as never tested with its history kept", () => {
  assert.ok(PROBE_TIMEOUT_TTL_MS < DEFAULT_ENTITLEMENT_TTL_MS);
  assert.equal(PROBE_TIMEOUT_TTL_MS, 30 * 60 * 1000);
  const cache = mergeEntitlementResults(null, { subscriptionType: "pro", results: [timeoutResult("claude-haiku-4-1")] });
  assert.equal(resolveOne(cache, NOW + PROBE_TIMEOUT_TTL_MS).evidenceState, "probe_timeout");
  const expired = resolveOne(cache, NOW + PROBE_TIMEOUT_TTL_MS + 1);
  assert.equal(expired.status, ENTITLEMENT.UNVERIFIED);
  assert.equal(expired.evidenceState, "never_tested");
  assert.equal(expired.probedAt, null);
  assert.equal(expired.lastProbe.outcome, "timeout");
  assert.equal(expired.lastProbe.attempts, 2);
});

test("the timeout TTL is injectable", () => {
  const cache = mergeEntitlementResults(null, { subscriptionType: "pro", results: [timeoutResult("claude-haiku-4-1")] });
  assert.equal(resolveOne(cache, NOW + 10_000, { probeTimeoutTtlMs: 5_000 }).evidenceState, "never_tested");
});

test("a historical store file without the new status loads and resolves unchanged", async () => {
  const homeDir = await mkdtemp(join(tmpdir(), "kairo-entitlement-persist-"));
  try {
    const path = harnessHomePaths(homeDir).claudeEntitlementPath;
    await mkdir(dirname(path), { recursive: true });
    const historical = { subscriptionType: "pro", fetchedAt: iso(NOW - 1000), models: {
      "claude-haiku-4-1": { status: "allowed", reason: null, probedAt: iso(NOW - 1000) },
      "claude-opus-4-2": { status: "denied", reason: "requires usage credits", probedAt: iso(NOW - 1000) },
      "claude-sonnet-4-3": { status: "unverified", limit: "temporary", retryAfterMs: 300000, reason: null, probedAt: iso(NOW - 1000) } } };
    await writeFile(path, JSON.stringify(historical), "utf8");
    const cache = await readClaudeEntitlementCache(homeDir);
    assert.deepEqual(cache, historical);
    const view = resolveClaudeEntitlements({ cache, subscriptionType: "pro", catalogIds: ["claude-haiku-4-1", "claude-opus-4-2", "claude-sonnet-4-3"], now: NOW });
    assert.equal(view["claude-haiku-4-1"].status, "allowed");
    assert.equal(view["claude-haiku-4-1"].evidenceState, undefined);
    assert.equal(view["claude-haiku-4-1"].lastProbe, undefined);
    assert.equal(view["claude-opus-4-2"].status, "denied");
    assert.equal(view["claude-sonnet-4-3"].limit, "temporary");
  } finally { await rm(homeDir, { recursive: true, force: true }); }
});

test("a timeout entry round-trips through the store file and keeps the cache usable", async () => {
  const homeDir = await mkdtemp(join(tmpdir(), "kairo-entitlement-persist-"));
  try {
    const merged = mergeEntitlementResults(null, { subscriptionType: "pro", results: [timeoutResult("claude-haiku-4-1")] });
    await writeClaudeEntitlementCache(homeDir, merged);
    const onDisk = JSON.parse(await readFile(harnessHomePaths(homeDir).claudeEntitlementPath, "utf8"));
    assert.equal(onDisk.models["claude-haiku-4-1"].status, "probe_timeout");
    assert.equal(resolveOne(await readClaudeEntitlementCache(homeDir), NOW + 1000).evidenceState, "probe_timeout");
  } finally { await rm(homeDir, { recursive: true, force: true }); }
});

test("a subscription change still drops timeout evidence with the rest of the cache", () => {
  const cache = mergeEntitlementResults(null, { subscriptionType: "pro", results: [timeoutResult("claude-haiku-4-1")] });
  const view = resolveOne(cache, NOW + 1000, { subscriptionType: "max" });
  assert.equal(view.status, ENTITLEMENT.UNVERIFIED);
  assert.equal(view.probedAt, null);
  assert.equal(view.evidenceState, undefined);
});

test("provider connections readers expose a fresh timeout as a short reason code and stay unverified", async () => {
  const homeDir = await mkdtemp(join(tmpdir(), "kairo-entitlement-persist-"));
  try {
    const { readClaudeModels } = await import("../src/global/observability/claude-models.js");
    const [first, second] = readClaudeModels().models;
    const accountIdentifier = "reader-test-account";
    const doc = mergeEntitlementResults(null, { subscriptionType: "pro", accountIdentifier, results: [timeoutResult(first.id, Date.now())] });
    await writeClaudeEntitlementCache(homeDir, doc);
    const rows = await createDefaultReaders({ homeDir }).accessReaders.claude({ subscriptionType: "pro", accountIdentifier, now: Date.now() });
    const timedOut = rows.find(row => row.modelId === first.id);
    const never = rows.find(row => row.modelId === second.id);
    assert.equal(timedOut.status, ENTITLEMENT.UNVERIFIED);
    assert.equal(timedOut.reason, "probe_timeout");
    assert.equal(timedOut.catalogued, false);
    assert.equal(never.status, ENTITLEMENT.UNVERIFIED);
    assert.equal(never.catalogued, true);
  } finally { await rm(homeDir, { recursive: true, force: true }); }
});

// verify-access: service and CLI.
async function accessWorld(probe) {
  const homeDir = await mkdtemp(join(tmpdir(), "kairo-entitlement-persist-"));
  const calls = [];
  const service = createConversationService({ homeDir, now: () => NOW, resolveRoot: async cwd => cwd, recoverRuns: async () => {},
    inspectExecutionAdapters: () => ["claude", "codex"].map(id => ({ id, available: true, launchable: true })),
    readClaudeModels: () => ({ models: [{ id: "claude-haiku-4-1" }, { id: "claude-opus-4-2" }, { id: "claude-sonnet-4-4" }] }),
    verifyClaudeSubscriptionAuth: async () => ({ subscriptionType: "pro" }),
    probeClaudeModelEntitlements: async ({ modelIds }) => { calls.push(modelIds); return modelIds.map(modelId => probe(modelId)); } });
  async function cli(...args) {
    const { options } = parseArgs(["team", "verify-access", "--cwd", homeDir, ...args]);
    const lines = []; const before = process.exitCode;
    try {
      process.exitCode = 0;
      const result = await runTeamCli(options, { homeDir, resolveRoot: async cwd => cwd, getService: () => service,
        teamProviders: ["claude"], log: line => lines.push(line) });
      return { result, output: lines.join("\n"), exitCode: process.exitCode };
    } finally { process.exitCode = before; }
  }
  return { homeDir, calls, service, cli };
}

test("verify-access --refresh persists a timeout and shows it apart from denied and never tested", async () => {
  const w = await accessWorld(modelId => modelId === "claude-haiku-4-1"
    ? { modelId, status: "allowed", reason: null, probedAt: iso(NOW) }
    : modelId === "claude-opus-4-2" ? timeoutResult(modelId)
      : { modelId, status: "unverified", cause: "parse", reason: "bad json", probedAt: iso(NOW) });
  try {
    const refreshed = await w.cli("--refresh");
    assert.equal(refreshed.exitCode, 1, "an unverified model keeps the exit code failing");
    const cache = await readClaudeEntitlementCache(w.homeDir);
    assert.equal(cache.models["claude-opus-4-2"].status, "probe_timeout");
    assert.equal(cache.models["claude-sonnet-4-4"], undefined, "an inconclusive non-timeout probe still leaves no entry");
    const cached = await w.cli();
    const rows = Object.fromEntries(cached.result.providers[0].models.map(row => [row.modelId, row]));
    assert.equal(rows["claude-haiku-4-1"].evidence, "allowed");
    assert.equal(rows["claude-opus-4-2"].evidence, "probe_timeout");
    assert.equal(rows["claude-opus-4-2"].status, "unverified");
    assert.equal(rows["claude-sonnet-4-4"].evidence, "never_tested");
    assert.match(cached.output, /claude-opus-4-2: unverified \(probe_timeout\)/);
    assert.match(cached.output, /1 probe_timeout/);
    assert.doesNotMatch(cached.output, /claude-sonnet-4-4: unverified \(/);
    assert.equal(w.calls.length, 1, "the cached read probes nothing");
  } finally { await rm(w.homeDir, { recursive: true, force: true }); }
});

test("a refresh whose only outcome is a timeout still leaves the timeout evidence on disk", async () => {
  const w = await accessWorld(modelId => timeoutResult(modelId));
  try {
    const result = await w.service.verifyTeamAccess({ cwd: w.homeDir, refresh: true, providerIds: ["claude"] });
    assert.equal(result.ok, false);
    assert.ok(result.providers[0].models.every(model => model.evidence === "probe_timeout" && model.status === "unverified"));
    const cache = await readClaudeEntitlementCache(w.homeDir);
    assert.deepEqual(Object.keys(cache.models).sort(), ["claude-haiku-4-1", "claude-opus-4-2", "claude-sonnet-4-4"]);
  } finally { await rm(w.homeDir, { recursive: true, force: true }); }
});

test("an implicit sweep does not re-probe a model whose timeout is still fresh", async () => {
  const w = await accessWorld(modelId => timeoutResult(modelId));
  try {
    await w.service.verifyTeamAccess({ cwd: w.homeDir, refresh: true, providerIds: ["claude"] });
    w.calls.length = 0;
    const sweep = await w.service.verifyClaudeEntitlements({ cwd: w.homeDir });
    assert.deepEqual(sweep.probed, []);
    assert.deepEqual(w.calls, []);
  } finally { await rm(w.homeDir, { recursive: true, force: true }); }
});

test("a timeout never overwrites an earlier allowed entry through verify-access --refresh", async () => {
  const w = await accessWorld(modelId => timeoutResult(modelId));
  try {
    await writeClaudeEntitlementCache(w.homeDir, { subscriptionType: "pro", fetchedAt: iso(NOW), models: {
      "claude-haiku-4-1": { status: "allowed", reason: null, probedAt: iso(NOW - 60_000) } } });
    await w.service.verifyTeamAccess({ cwd: w.homeDir, refresh: true, providerIds: ["claude"] });
    const cache = await readClaudeEntitlementCache(w.homeDir);
    assert.equal(cache.models["claude-haiku-4-1"].status, "allowed");
    assert.equal(cache.models["claude-haiku-4-1"].lastProbe.outcome, "timeout");
    assert.equal(cache.models["claude-opus-4-2"].status, "probe_timeout");
  } finally { await rm(w.homeDir, { recursive: true, force: true }); }
});

// Existing behavior that must hold: previous output fields of verify-access.
test("verify-access keeps its previous row fields and unverified wording", async () => {
  const w = await accessWorld(modelId => ({ modelId, status: "unverified", reason: "claude entitlement probe timed out", probedAt: iso(NOW) }));
  try {
    const refreshed = await w.cli("--refresh");
    assert.equal(refreshed.exitCode, 1);
    assert.match(refreshed.output, /claude-haiku-4-1.*unverified.*timed out/);
    assert.equal(await readClaudeEntitlementCache(w.homeDir), null, "a result without the timeout cause is still not persisted");
    const row = refreshed.result.providers[0].models[0];
    for (const field of ["modelId", "status", "age", "cause", "reason"]) assert.ok(field in row, field);
  } finally { await rm(w.homeDir, { recursive: true, force: true }); }
});

// provider-connections status (what team providers reads): a timeout is unverified with a code, other states keep their meaning.
test("provider status keeps allowed and never-tested rows and shows a timeout as unverified with probe_timeout", async () => {
  const homeDir = await mkdtemp(join(tmpdir(), "kairo-entitlement-persist-"));
  try {
    const { readClaudeModels } = await import("../src/global/observability/claude-models.js");
    const [timedOut, allowed, never] = readClaudeModels().models;
    const runner = createFakeRunner({
      "claude --version": { stdout: "2.1.287\n" },
      "claude auth status --json": { stdout: JSON.stringify({ loggedIn: true, email: "ada@example.com", orgId: "o1", subscriptionType: "max" }) }
    });
    const api = createProviderConnections({ runner, homeDir, now: () => NOW, cacheDeps: { spawn: () => { throw new Error("no codex"); } } });
    const first = (await api.status({ providerIds: ["claude"] })).providers[0];
    await writeClaudeEntitlementCache(homeDir, { subscriptionType: "max", accountFingerprint: first.authentication.accountFingerprint, fetchedAt: iso(NOW - 60_000), models: {
      [timedOut.id]: { status: "probe_timeout", cause: "timeout", attempts: 2, timeoutMs: 30000, probedAt: iso(NOW - 60_000) },
      [allowed.id]: { status: "allowed", reason: null, probedAt: iso(NOW - 60_000) } } });
    const row = (await api.status({ providerIds: ["claude"] })).providers[0].modelAccess;
    const byId = Object.fromEntries(row.models.map(model => [model.modelId, model]));
    assert.equal(byId[timedOut.id].state, "unverified");
    assert.equal(byId[timedOut.id].reason, "probe_timeout");
    assert.equal(byId[timedOut.id].reusable, undefined);
    assert.equal(byId[allowed.id].state, "allowed");
    assert.equal(byId[never.id].state, "catalogued");
    assert.equal(row.state, "allowed", "a timeout does not change the aggregate");
  } finally { await rm(homeDir, { recursive: true, force: true }); }
});

// lastProbe is a closed shape: a hand-edited store must never leak other keys to readers or verify-access output.
const polluted = (extra = {}) => ({ outcome: "timeout", probedAt: iso(NOW - 60_000), attempts: 2, timeoutMs: 30000, prompt: "secret prompt", reason: "raw output", ...extra });

test("a hand-edited lastProbe never leaks extra keys through resolve", () => {
  const cache = baseDoc({ "claude-haiku-4-1": { status: ENTITLEMENT.ALLOWED, reason: null, probedAt: iso(NOW - 3600_000), lastProbe: polluted() } });
  const view = resolveOne(cache, NOW);
  assert.deepEqual(view.lastProbe, { outcome: "timeout", probedAt: iso(NOW - 60_000), attempts: 2, timeoutMs: 30000 });
  assert.equal(JSON.stringify(view).includes("secret prompt"), false);
});

test("a malformed lastProbe is dropped on read, never thrown", () => {
  const bad = [null, "timeout", 3, [], {}, { outcome: "denied", probedAt: iso(NOW) }, { outcome: "timeout" }, { outcome: "timeout", probedAt: "yesterday" },
    { outcome: "timeout", probedAt: 12345 }];
  for (const lastProbe of bad) {
    const cache = baseDoc({ "claude-haiku-4-1": { status: ENTITLEMENT.DENIED, reason: "x", probedAt: iso(NOW - 3600_000), lastProbe } });
    const view = resolveOne(cache, NOW);
    assert.equal(view.status, ENTITLEMENT.DENIED);
    assert.equal(Object.hasOwn(view, "lastProbe"), false, JSON.stringify(lastProbe));
  }
  const badFacts = baseDoc({ "claude-haiku-4-1": { status: ENTITLEMENT.ALLOWED, probedAt: iso(NOW - 3600_000), lastProbe: polluted({ attempts: -1, timeoutMs: "30000" }) } });
  assert.deepEqual(resolveOne(badFacts, NOW).lastProbe, { outcome: "timeout", probedAt: iso(NOW - 60_000) });
  const fractional = baseDoc({ "claude-haiku-4-1": { status: ENTITLEMENT.ALLOWED, probedAt: iso(NOW - 3600_000), lastProbe: polluted({ attempts: 1.5, timeoutMs: 0 }) } });
  assert.deepEqual(resolveOne(fractional, NOW).lastProbe, { outcome: "timeout", probedAt: iso(NOW - 60_000) });
});

test("lastProbe is sanitized on read of the store file, on merge and on write", async () => {
  const homeDir = await mkdtemp(join(tmpdir(), "kairo-entitlement-lastprobe-"));
  try {
    const path = harnessHomePaths(homeDir).claudeEntitlementPath;
    await mkdir(dirname(path), { recursive: true });
    const doc = baseDoc({ "claude-haiku-4-1": { status: ENTITLEMENT.ALLOWED, reason: null, probedAt: iso(NOW - 3600_000), lastProbe: polluted() } });
    await writeFile(path, JSON.stringify(doc));
    const read = await readClaudeEntitlementCache(homeDir);
    assert.deepEqual(read.models["claude-haiku-4-1"].lastProbe, { outcome: "timeout", probedAt: iso(NOW - 60_000), attempts: 2, timeoutMs: 30000 });
    // Merge: an unrelated model's result keeps the cleaned lastProbe of the existing entry.
    const merged = mergeEntitlementResults(doc, { subscriptionType: "pro", results: [{ modelId: "claude-opus-4-2", status: ENTITLEMENT.ALLOWED, reason: null, probedAt: iso(NOW) }] });
    assert.equal(JSON.stringify(merged).includes("secret prompt"), false);
    assert.equal(merged.models["claude-haiku-4-1"].lastProbe.attempts, 2);
    // Write: a polluted doc handed straight to the writer reaches the disk clean.
    await writeClaudeEntitlementCache(homeDir, doc);
    const raw = await readFile(path, "utf8");
    assert.equal(raw.includes("secret prompt"), false);
    assert.equal(raw.includes("raw output"), false);
    assert.equal(JSON.parse(raw).models["claude-haiku-4-1"].lastProbe.outcome, "timeout");
  } finally { await rm(homeDir, { recursive: true, force: true }); }
});

test("verify-access output carries only the closed lastProbe shape for a hand-edited store", async () => {
  const w = await accessWorld(modelId => timeoutResult(modelId));
  try {
    await writeClaudeEntitlementCache(w.homeDir, { subscriptionType: "pro", fetchedAt: iso(NOW), models: {
      "claude-haiku-4-1": { status: "allowed", reason: null, probedAt: iso(NOW - 60_000) } } });
    const path = harnessHomePaths(w.homeDir).claudeEntitlementPath;
    const doc = JSON.parse(await readFile(path, "utf8"));
    doc.models["claude-haiku-4-1"].lastProbe = polluted();
    await writeFile(path, JSON.stringify(doc));
    const cached = await w.cli();
    assert.equal(cached.output.includes("secret prompt"), false);
    assert.equal(JSON.stringify(cached.result).includes("secret prompt"), false);
    const row = cached.result.providers[0].models.find(model => model.modelId === "claude-haiku-4-1");
    assert.deepEqual(Object.keys(row.lastProbe).sort(), ["attempts", "outcome", "probedAt", "timeoutMs"]);
  } finally { await rm(w.homeDir, { recursive: true, force: true }); }
});

test("a timeout merged during an account change starts a fresh doc and leaks nothing from the other account", () => {
  const accountA = mergeEntitlementResults(null, { subscriptionType: "pro", accountIdentifier: "a@example.test", results: [
    { modelId: "claude-haiku-4-1", status: ENTITLEMENT.ALLOWED, reason: null, probedAt: iso(NOW - 3600_000) },
    { modelId: "claude-sonnet-4-3", status: ENTITLEMENT.DENIED, reason: "requires usage credits", probedAt: iso(NOW - 3600_000) }] });
  const withTimeout = mergeEntitlementResults(accountA, { subscriptionType: "pro", accountIdentifier: "a@example.test", results: [timeoutResult("claude-haiku-4-1")] });
  assert.equal(withTimeout.models["claude-haiku-4-1"].status, ENTITLEMENT.ALLOWED, "same account: timeout recorded beside the evidence");
  assert.ok(withTimeout.models["claude-haiku-4-1"].lastProbe);
  const accountB = mergeEntitlementResults(withTimeout, { subscriptionType: "pro", accountIdentifier: "b@example.test", results: [timeoutResult("claude-haiku-4-1", NOW + 1000)] });
  assert.equal(accountB.models["claude-haiku-4-1"].status, PROBE_TIMEOUT, "other account: the timeout is the only evidence");
  assert.equal(accountB.models["claude-haiku-4-1"].lastProbe, undefined, "no lastProbe or allowed evidence carried over");
  assert.equal(accountB.models["claude-sonnet-4-3"], undefined, "no denied evidence carried over");
  assert.notEqual(accountB.accountFingerprint, withTimeout.accountFingerprint);
  const viewA = resolveOne(accountB, NOW + 2000, { accountIdentifier: "a@example.test" });
  assert.equal(viewA.status, ENTITLEMENT.UNVERIFIED, "the old account cannot read the new account's doc");
  assert.equal(viewA.evidenceState, undefined);
  assert.equal(viewA.probe, undefined);
});

test("a malformed probe_timeout entry on read degrades to unverified without throwing", () => {
  const entries = [{ status: PROBE_TIMEOUT }, { status: PROBE_TIMEOUT, probedAt: "not a date" }, { status: PROBE_TIMEOUT, probedAt: 7, attempts: "many", timeoutMs: -5 },
    { status: PROBE_TIMEOUT, probedAt: iso(NOW), attempts: { x: 1 }, timeoutMs: [] }, { status: PROBE_TIMEOUT, probedAt: null, prompt: "secret prompt" }];
  for (const entry of entries) {
    let view;
    assert.doesNotThrow(() => { view = resolveOne(baseDoc({ "claude-haiku-4-1": entry }), NOW); }, JSON.stringify(entry));
    assert.equal(view.status, ENTITLEMENT.UNVERIFIED);
    assert.ok(view.evidenceState === "probe_timeout" || view.evidenceState === "never_tested");
    assert.equal(JSON.stringify(view).includes("secret prompt"), false);
    for (const probe of [view.probe, view.lastProbe].filter(Boolean)) {
      assert.ok(!Number.isNaN(probe.attempts) && (probe.attempts === undefined || Number.isInteger(probe.attempts)));
    }
  }
  assert.doesNotThrow(() => mergeEntitlementResults(baseDoc({ "claude-haiku-4-1": entries[0] }), { subscriptionType: "pro", results: [timeoutResult("claude-haiku-4-1")] }));
});
