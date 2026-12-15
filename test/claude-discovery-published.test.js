// Slice 5 (official-team-readiness T2): the Anthropic published source is an input
// of the existing Claude discovery merge; claude-models.js stays the offline
// fallback. Offline: fixture pages and an injected fetch only on explicit refresh.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectClaudeSources } from "../src/global/catalog/adapters/claude-discovery.js";
import { readAnthropicDocs } from "../src/global/catalog/adapters/anthropic-docs.js";
import { refreshClaudeCatalog } from "../src/global/catalog/refresh.js";
import { readCurrentSnapshot } from "../src/global/catalog/store.js";
import { readClaudeModels } from "../src/global/observability/claude-models.js";
import { docsFetch } from "./helpers/anthropic-docs-fetch.js";

const NOW = Date.parse("2026-11-26T12:00:00.000Z");
const quiet = { readAa: async () => null, readOpenRouter: async () => null };
const trap = async () => { throw new Error("discovery must not fetch"); };

async function scratchHome(t) {
  const home = await mkdtemp(join(tmpdir(), "kairo-claude-published-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

test("published ids join the documented source with their capabilities and evidence; an ordinary read never fetches", async (t) => {
  const home = await scratchHome(t);
  await readAnthropicDocs({ homeDir: home, refresh: true, fetchImpl: docsFetch().fetchImpl, now: () => NOW });
  let calls = 0;
  const sources = await collectClaudeSources({ homeDir: home, deps: { ...quiet, fetchImpl: async () => { calls += 1; throw new Error("no"); } } });
  assert.equal(calls, 0);
  assert.deepEqual(sources.published, { status: "cached", fetchedAt: "2026-11-26T12:00:00.000Z", entries: 6, reason: null });

  // claude-fable-5-2 is both in the static list and published: the source carries one entry per origin (the snapshot merges them by id, as
  // for every other id both sources list); the published one carries the capabilities and the anthropic-docs evidence.
  const fable = sources.documented.filter((entry) => entry.id === "claude-fable-5-2" && entry.evidenceRefs[0].source === "anthropic-docs");
  assert.equal(sources.documented.filter((entry) => entry.id === "claude-fable-5-2").length, 2);
  assert.equal(fable.length, 1);
  assert.equal(fable[0].existence, "documented");
  assert.equal(fable[0].displayName, "Claude Fable 5.2");
  assert.equal(fable[0].probePolicy, "owner_consent");
  assert.deepEqual(fable[0].evidenceRefs, [{ source: "anthropic-docs", slug: "claude-fable-5-2", fetchedAt: "2026-11-26T12:00:00.000Z" }]);
  assert.deepEqual(fable[0].capabilities, {
    contextWindow: "1000000", defaultEffort: "high", efforts: ["low", "medium", "high", "max"], lifecycleState: "active", maxOutput: "128000"
  });
  // The static list stays the fallback: every one of its ids is still documented.
  for (const { id } of readClaudeModels().models) assert.ok(sources.documented.some((entry) => entry.id === id), id);
  // A static id listed only by the deprecations page gets its lifecycle, never a new entry.
  const retired = sources.documented.filter((entry) => entry.id === "claude-opus-4-6");
  assert.deepEqual(retired.map((entry) => entry.capabilities), [{ lifecycleState: "retired", replacement: "claude-opus-5-5", retirementDate: "2026-11-01" }]);
  assert.equal(sources.documented.some((entry) => entry.capabilities?.lifecycleState === "retired" && !readClaudeModels().models.some((m) => m.id === entry.id)), false);
});

test("an explicit refresh request reaches the docs; without it the network is never used", async (t) => {
  const home = await scratchHome(t);
  const { fetchImpl, calls } = docsFetch();
  const sources = await collectClaudeSources({ homeDir: home, deps: { ...quiet, refreshPublished: true, fetchImpl } });
  assert.equal(calls.length, 3);
  assert.equal(sources.published.status, "live");
  assert.ok(sources.documented.some((entry) => entry.id === "claude-fable-5-2"));
});

test("a changed layout adds nothing and reports the reason; the static list still serves", async (t) => {
  const home = await scratchHome(t);
  const sources = await collectClaudeSources({ homeDir: home, deps: { ...quiet, refreshPublished: true, fetchImpl: docsFetch({ overview: "overview-changed.md" }).fetchImpl } });
  assert.deepEqual(sources.published, { status: "unavailable", fetchedAt: null, entries: 0, reason: "published_layout_changed" });
  assert.deepEqual(sources.documented.map((entry) => entry.id).sort(), readClaudeModels().models.map((model) => model.id).sort());
  assert.equal(sources.documented.some((entry) => entry.capabilities), false);
});

test("without a published result the documented source is exactly the static list, as before", async (t) => {
  const home = await scratchHome(t);
  const sources = await collectClaudeSources({ homeDir: home, deps: { ...quiet, fetchImpl: trap } });
  assert.deepEqual(sources.published, { status: "unavailable", fetchedAt: null, entries: 0, reason: "published_not_refreshed" });
  assert.deepEqual(sources.documented.map((entry) => entry.id), readClaudeModels().models.map((model) => model.id));
});

test("the offline catalog refresh snapshots a published id as documented, unverified and not launchable", async (t) => {
  const home = await scratchHome(t);
  await readAnthropicDocs({ homeDir: home, refresh: true, fetchImpl: docsFetch().fetchImpl, now: () => NOW });
  const outcome = await refreshClaudeCatalog({ homeDir: home, now: () => NOW, deps: { ...quiet, fetchImpl: trap } });
  assert.equal(outcome.status, "written");
  const snapshot = await readCurrentSnapshot(home, "claude");
  const fable = snapshot.models.find((model) => model.id === "claude-fable-5-2");
  assert.deepEqual({ existence: fable.existence, access: fable.access, launchable: fable.launchable, context: fable.capabilities.contextWindow },
    { existence: "documented", access: "unverified", launchable: false, context: "1000000" });
});
