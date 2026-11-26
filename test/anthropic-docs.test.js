// Slice 5 (official-team-readiness T2): the Anthropic published-model adapter.
// Offline: fixture pages and an injected fetch; the default read never fetches.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PUBLISHED_REASON, parseAnthropicDocs, parseLlmsIndex, publishedDocsPath, readAnthropicDocs
} from "../src/global/catalog/adapters/anthropic-docs.js";
import { DOCS_URLS, docsFetch, docsFixture } from "./helpers/anthropic-docs-fetch.js";

const NOW = Date.parse("2026-11-26T12:00:00.000Z");

async function scratchHome(t) {
  const home = await mkdtemp(join(tmpdir(), "kairo-anthropic-docs-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

test("the overview and deprecations pages give id, alias, context, efforts, lifecycle state and replacement", () => {
  const parsed = parseAnthropicDocs({ overview: docsFixture("overview.md"), deprecations: docsFixture("model-deprecations.md") });
  assert.equal(parsed.status, "parsed");
  assert.equal(parsed.reason, null);
  const byId = Object.fromEntries(parsed.entries.map((entry) => [entry.id, entry]));
  assert.deepEqual(Object.keys(byId), ["claude-opus-5-5", "claude-sonnet-5-5", "claude-fable-5-2", "claude-haiku-5-5", "claude-opus-5", "claude-sonnet-5"]);
  assert.deepEqual(byId["claude-opus-5-5"], {
    id: "claude-opus-5-5", displayName: "Claude Opus 5.5", alias: null, contextWindow: 1_000_000, maxOutput: 128_000,
    efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "medium", lifecycleState: "active", retirementDate: null, replacement: null
  });
  assert.equal(byId["claude-haiku-5-5"].contextWindow, 200_000);
  assert.equal(byId["claude-haiku-5-5"].maxOutput, 64_000);
  assert.deepEqual(byId["claude-haiku-5-5"].efforts, ["low", "medium", "high"]);
  // Legacy table heading, confirmed by the status table.
  assert.equal(byId["claude-opus-5"].lifecycleState, "legacy");
  assert.equal(byId["claude-opus-5"].contextWindow, 200_000);
  assert.deepEqual(
    { state: byId["claude-sonnet-5"].lifecycleState, retires: byId["claude-sonnet-5"].retirementDate, replacement: byId["claude-sonnet-5"].replacement },
    { state: "deprecated", retires: "2027-01-15", replacement: "claude-sonnet-5-5" }
  );
  // An id only the deprecations page lists is a lifecycle record, never an overview entry.
  assert.equal(byId["claude-opus-4-6"], undefined);
  assert.deepEqual(parsed.lifecycle.find((record) => record.id === "claude-opus-4-6"),
    { id: "claude-opus-4-6", lifecycleState: "retired", retirementDate: "2026-11-01", replacement: "claude-opus-5-5" });
});

test("a changed page layout yields no entries plus a reason", () => {
  const overview = parseAnthropicDocs({ overview: docsFixture("overview-changed.md"), deprecations: docsFixture("model-deprecations.md") });
  assert.deepEqual(overview, { status: "layout_changed", entries: [], lifecycle: [], reason: PUBLISHED_REASON.LAYOUT_CHANGED, page: "overview" });
  const deprecations = parseAnthropicDocs({ overview: docsFixture("overview.md"), deprecations: "# Model deprecations\n\nNo table.\n" });
  assert.deepEqual(deprecations, { status: "layout_changed", entries: [], lifecycle: [], reason: PUBLISHED_REASON.LAYOUT_CHANGED, page: "deprecations" });
  assert.equal(PUBLISHED_REASON.LAYOUT_CHANGED, "published_layout_changed");
});

test("the page index locates both pages on its own origin only", () => {
  assert.deepEqual(parseLlmsIndex(docsFixture("llms.txt")), { overview: DOCS_URLS.overview, deprecations: DOCS_URLS.deprecations });
  assert.deepEqual(parseLlmsIndex("- [Models](https://example.com/docs/en/about-claude/models/overview.md)\n"), { overview: null, deprecations: null });
});

test("an explicit refresh fetches the index and both pages once and stores the last good result", async (t) => {
  const home = await scratchHome(t);
  const { fetchImpl, calls } = docsFetch();
  const live = await readAnthropicDocs({ homeDir: home, refresh: true, fetchImpl, now: () => NOW });
  assert.equal(live.status, "live");
  assert.equal(live.fetchedAt, "2026-11-26T12:00:00.000Z");
  assert.equal(live.entries.length, 6);
  assert.deepEqual([...calls].sort(), [DOCS_URLS.deprecations, DOCS_URLS.index, DOCS_URLS.overview].sort());
  const stored = JSON.parse(await readFile(publishedDocsPath(home), "utf8"));
  assert.equal(stored.schema, "kairo.anthropic-docs/v1");
  assert.deepEqual(stored.entries, live.entries);

  const cached = await readAnthropicDocs({ homeDir: home, fetchImpl: async () => { throw new Error("must not fetch"); } });
  assert.equal(cached.status, "cached");
  assert.equal(cached.reason, null);
  assert.deepEqual(cached.entries, live.entries);
  assert.deepEqual(cached.lifecycle, live.lifecycle);
});

test("an ordinary read never fetches and never writes", async (t) => {
  const home = await scratchHome(t);
  let calls = 0;
  const result = await readAnthropicDocs({ homeDir: home, fetchImpl: async () => { calls += 1; throw new Error("network"); } });
  assert.equal(calls, 0);
  assert.deepEqual(result, { status: "unavailable", source: "anthropic-docs", fetchedAt: null, entries: [], lifecycle: [], reason: PUBLISHED_REASON.NOT_REFRESHED });
  await assert.rejects(stat(publishedDocsPath(home)), { code: "ENOENT" });
});

test("a failed or changed refresh keeps the last good result, marked cached, with the reason", async (t) => {
  const home = await scratchHome(t);
  const changedNoCache = await readAnthropicDocs({ homeDir: home, refresh: true, fetchImpl: docsFetch({ overview: "overview-changed.md" }).fetchImpl });
  assert.deepEqual({ status: changedNoCache.status, entries: changedNoCache.entries, reason: changedNoCache.reason },
    { status: "unavailable", entries: [], reason: "published_layout_changed" });
  await assert.rejects(stat(publishedDocsPath(home)), { code: "ENOENT" });

  const good = await readAnthropicDocs({ homeDir: home, refresh: true, fetchImpl: docsFetch().fetchImpl, now: () => NOW });
  const changed = await readAnthropicDocs({ homeDir: home, refresh: true, fetchImpl: docsFetch({ overview: "overview-changed.md" }).fetchImpl, now: () => NOW + 1 });
  assert.deepEqual({ status: changed.status, reason: changed.reason, fetchedAt: changed.fetchedAt }, { status: "cached", reason: "published_layout_changed", fetchedAt: good.fetchedAt });
  assert.deepEqual(changed.entries, good.entries);

  const failed = await readAnthropicDocs({ homeDir: home, refresh: true, fetchImpl: docsFetch({ failing: ["overview"] }).fetchImpl });
  assert.deepEqual({ status: failed.status, reason: failed.reason }, { status: "cached", reason: "published_fetch_failed" });

  const unindexed = await readAnthropicDocs({ homeDir: home, refresh: true, fetchImpl: async () => ({ ok: true, status: 200, text: async () => "# empty index\n" }) });
  assert.deepEqual({ status: unindexed.status, reason: unindexed.reason }, { status: "cached", reason: "published_page_unindexed" });
});
