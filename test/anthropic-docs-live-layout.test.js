// Official Team Readiness, live-data corrections (L11): the Anthropic published-model adapter against the live layout of
// 2026-11-26. The page index lists the models overview at /docs/en/models/overview.md (the old path answers 307), the overview
// has a "Default effort" row and no "Effort levels" row, and the deprecations page gives active models a "Not sooner than"
// retirement floor. Offline: trimmed live-shape fixtures and an injected fetch.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PUBLISHED_REASON, parseAnthropicDocs, parseLlmsIndex, publishedDocsPath, readAnthropicDocs
} from "../src/global/catalog/adapters/anthropic-docs.js";

const NOW = Date.parse("2026-11-26T12:00:00.000Z");
// Page bodies by name: the three live-shape fixture files, plus small inline pages a test adds.
const fixtureCache = new Map();
for (const name of ["llms-live.txt", "overview-live.md", "model-deprecations-live.md"]) {
  fixtureCache.set(name, await readFile(new URL(`./fixtures/catalog/anthropic-docs/${name}`, import.meta.url), "utf8"));
}
const fixture = (name) => fixtureCache.get(name);

const ORIGIN = "https://platform.claude.com";
const URLS = Object.freeze({
  index: `${ORIGIN}/llms.txt`,
  overview: `${ORIGIN}/docs/en/models/overview.md`,
  oldOverview: `${ORIGIN}/docs/en/about-claude/models/overview.md`,
  deprecations: `${ORIGIN}/docs/en/about-claude/model-deprecations.md`
});

/** Serves the live-shape fixtures; `routes` overrides or adds answers by URL: a fixture name, or `{ status, location }`. */
function liveFetch(routes = {}) {
  const calls = [];
  const table = { [URLS.index]: "llms-live.txt", [URLS.overview]: "overview-live.md", [URLS.deprecations]: "model-deprecations-live.md", ...routes };
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), redirect: init?.redirect ?? null });
    const answer = table[String(url)];
    if (!answer) throw new Error(`unexpected fetch of ${url}`);
    if (typeof answer === "object") {
      const headers = new Headers(answer.location ? { location: answer.location } : {});
      return { ok: false, status: answer.status, headers, text: async () => "" };
    }
    const body = fixture(answer);
    return { ok: true, status: 200, headers: new Headers(), text: async () => body };
  };
  return { fetchImpl, calls };
}

async function scratchHome(t) {
  const home = await mkdtemp(join(tmpdir(), "kairo-anthropic-docs-live-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

test("the live page index locates the models overview by its page identity at its new path, and the deprecations page", () => {
  assert.deepEqual(parseLlmsIndex(fixture("llms-live.txt")), { overview: URLS.overview, deprecations: URLS.deprecations });
});

test("the page index matches the overview by its title or by the models/overview path, on its own origin only, never a model page", () => {
  // By title, at a path no pattern knows.
  assert.equal(parseLlmsIndex(`- [Models overview](${ORIGIN}/docs/en/catalog/all.md)\n`).overview, `${ORIGIN}/docs/en/catalog/all.md`);
  // By path pattern, with another title (the old path keeps matching).
  assert.equal(parseLlmsIndex(`- [Models](${URLS.oldOverview})\n`).overview, URLS.oldOverview);
  assert.equal(parseLlmsIndex(`- [Deprecations](${URLS.deprecations})\n`).deprecations, URLS.deprecations);
  // A per-model page, a system prompts overview or another origin is never the models overview.
  const distractors = [
    `- [Claude Opus 5.5](${ORIGIN}/docs/en/models/opus-5-5/overview.md)`,
    `- [Overview](${ORIGIN}/docs/en/release-notes/system-prompts/overview.md) - System prompts`,
    "- [Models overview](https://example.com/docs/en/models/overview.md)"
  ].join("\n");
  assert.deepEqual(parseLlmsIndex(distractors), { overview: null, deprecations: null });
  // Two different untitled path matches are ambiguous: nothing is picked.
  assert.equal(parseLlmsIndex(`- [A](${URLS.oldOverview})\n- [B](${URLS.overview})\n`).overview, null);
});

test("the live overview gives id, default effort and context; no effort list is declared when the page has no effort levels row", () => {
  const parsed = parseAnthropicDocs({ overview: fixture("overview-live.md"), deprecations: fixture("model-deprecations-live.md") });
  assert.equal(parsed.status, "parsed", JSON.stringify(parsed));
  const byId = Object.fromEntries(parsed.entries.map((entry) => [entry.id, entry]));
  assert.deepEqual(Object.keys(byId), ["claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"]);
  assert.deepEqual(byId["claude-fable-5-2"], {
    id: "claude-fable-5-2", displayName: "Claude Fable 5.2", alias: null, contextWindow: 1_000_000, maxOutput: 128_000,
    efforts: null, defaultEffort: "high", lifecycleState: "active", retirementDate: null, replacement: null
  });
  assert.deepEqual(parsed.entries.map((entry) => [entry.id, entry.defaultEffort, entry.efforts]),
    [["claude-fable-5-2", "high", null], ["claude-opus-5-5", "medium", null], ["claude-sonnet-5-5", "high", null], ["claude-haiku-5-5", "medium", null]]);
  // The "All models" table names models without an id: nothing is derived from a display name or a model page link.
  assert.equal(byId["claude-mythos-5-2"], undefined);
});

test("a 'Not sooner than' retirement floor is not a retirement date; real dates and replacements are kept", () => {
  const { lifecycle } = parseAnthropicDocs({ overview: fixture("overview-live.md"), deprecations: fixture("model-deprecations-live.md") });
  const byId = Object.fromEntries(lifecycle.map((record) => [record.id, record]));
  assert.deepEqual(byId["claude-mythos-5-2"], { id: "claude-mythos-5-2", lifecycleState: "active", retirementDate: null, replacement: null });
  assert.deepEqual(byId["claude-fable-5-2"], { id: "claude-fable-5-2", lifecycleState: "active", retirementDate: null, replacement: null });
  assert.deepEqual(byId["claude-mythos-preview"], { id: "claude-mythos-preview", lifecycleState: "deprecated", retirementDate: null, replacement: null });
  assert.deepEqual(byId["claude-opus-4-5-20251101"], { id: "claude-opus-4-5-20251101", lifecycleState: "deprecated", retirementDate: "2027-01-22", replacement: "claude-opus-5-5" });
  assert.deepEqual(byId["claude-sonnet-4-20250514"], { id: "claude-sonnet-4-20250514", lifecycleState: "retired", retirementDate: "2026-06-15", replacement: null });
});

test("an explicit refresh against the live layout reads the index and both pages once and stores four entries", async (t) => {
  const home = await scratchHome(t);
  const { fetchImpl, calls } = liveFetch();
  const live = await readAnthropicDocs({ homeDir: home, refresh: true, fetchImpl, now: () => NOW });
  assert.deepEqual({ status: live.status, reason: live.reason, count: live.entries.length }, { status: "live", reason: null, count: 4 });
  assert.deepEqual(calls.map((call) => call.url).sort(), [URLS.deprecations, URLS.index, URLS.overview].sort());
  assert.ok(calls.every((call) => call.redirect === "manual"), "redirects are followed by the adapter, never by the transport");
  const stored = JSON.parse(await readFile(publishedDocsPath(home), "utf8"));
  assert.deepEqual(stored.entries.find((entry) => entry.id === "claude-sonnet-5-5"), {
    id: "claude-sonnet-5-5", displayName: "Claude Sonnet 5.5", alias: null, contextWindow: 1_000_000, maxOutput: 128_000,
    efforts: null, defaultEffort: "high", lifecycleState: "active", retirementDate: null, replacement: null
  });
});

test("a same-origin redirect is followed; a redirect to another origin fails closed with the fetch reason and stores nothing", async (t) => {
  const oldIndex = `- [Models overview](${URLS.oldOverview})\n- [Model deprecations](${URLS.deprecations})\n`;
  const home = await scratchHome(t);
  const moved = liveFetch({ [URLS.index]: "old-index", [URLS.oldOverview]: { status: 307, location: "/docs/en/models/overview.md" } });
  fixtureCache.set("old-index", oldIndex);
  const live = await readAnthropicDocs({ homeDir: home, refresh: true, fetchImpl: moved.fetchImpl, now: () => NOW });
  assert.deepEqual({ status: live.status, count: live.entries.length }, { status: "live", count: 4 });
  assert.ok(moved.calls.some((call) => call.url === URLS.oldOverview) && moved.calls.some((call) => call.url === URLS.overview));

  const other = await scratchHome(t);
  const away = liveFetch({ [URLS.index]: "old-index", [URLS.oldOverview]: { status: 307, location: "https://example.com/docs/en/models/overview.md" } });
  const refused = await readAnthropicDocs({ homeDir: other, refresh: true, fetchImpl: away.fetchImpl, now: () => NOW });
  assert.deepEqual({ status: refused.status, reason: refused.reason, entries: refused.entries }, { status: "unavailable", reason: PUBLISHED_REASON.FETCH_FAILED, entries: [] });
  assert.equal(away.calls.some((call) => call.url.startsWith("https://example.com/")), false, "the other origin is never requested");
  await assert.rejects(stat(publishedDocsPath(other)), { code: "ENOENT" });

  // A redirect without a location fails closed too.
  const bare = liveFetch({ [URLS.index]: "old-index", [URLS.oldOverview]: { status: 307 } });
  const noLocation = await readAnthropicDocs({ homeDir: other, refresh: true, fetchImpl: bare.fetchImpl, now: () => NOW });
  assert.equal(noLocation.reason, PUBLISHED_REASON.FETCH_FAILED);
});

test("an index without the overview page still yields published_page_unindexed and keeps nothing", async (t) => {
  const home = await scratchHome(t);
  fixtureCache.set("deprecations-only-index", `- [Model deprecations](${URLS.deprecations})\n`);
  const { fetchImpl } = liveFetch({ [URLS.index]: "deprecations-only-index" });
  const result = await readAnthropicDocs({ homeDir: home, refresh: true, fetchImpl, now: () => NOW });
  assert.deepEqual({ status: result.status, reason: result.reason }, { status: "unavailable", reason: PUBLISHED_REASON.PAGE_UNINDEXED });
});
