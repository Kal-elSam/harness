// T69: hint derivation is strict, and the catalog view keeps documented models,
// observed models, current hints, legacy hints and uncertain hints apart.
// Offline: fixtures only, an injected throwing fetch, mktemp homes.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSnapshot, normalizeSnapshot } from "../src/global/catalog/contract.js";
import { diffSnapshots } from "../src/global/catalog/diff.js";
import { buildCatalogView, mergeCatalogSources } from "../src/global/catalog/merge.js";
import { refreshClaudeCatalog } from "../src/global/catalog/refresh.js";
import { runTeamCatalogCli } from "../src/global/catalog/catalog-cli.js";
import { readCurrentSnapshot } from "../src/global/catalog/store.js";
import { deriveHintId, interpretHintSlug, parseHintCandidates, parseHintSources } from "../src/global/catalog/adapters/claude-discovery.js";
import { classifyHints } from "../src/global/catalog/hint-policy.js";
import { readClaudeModels } from "../src/global/observability/claude-models.js";
import { harnessHomePaths } from "../src/global/paths.js";

const slugs = JSON.parse(await readFile(new URL("./fixtures/catalog/claude-cache-slugs.json", import.meta.url), "utf8"));
const baselineText = await readFile(new URL("./fixtures/catalog/claude-baseline-snapshot.json", import.meta.url), "utf8");
const NOW = Date.parse("2026-11-19T17:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();
const AT = "2026-11-19T16:07:07.586Z";
const STRICT_ID = /^claude-(opus|sonnet|haiku|fable)-[1-9](-\d)?$/;
const aa = (list) => ({ fetchedAt: AT, models: list.map((slug) => ({ slug, intelligenceIndex: 61.987, costPerTask: 3.21 })) });
const or = (list) => ({ fetchedAt: AT, rows: list.map((model_permaslug) => ({ model_permaslug, intelligence_index: 70.123 })) });
const throwingFetch = async () => { throw new Error("network is forbidden"); };
const byId = (list, id) => list.find((m) => m.id === id);
const doc = (id, extra = {}) => ({ id, existence: "documented", displayName: id, evidenceRefs: [{ source: "documented", slug: id, fetchedAt: null }], ...extra });
const hintEntry = (id, slug = id) => ({ id, existence: "hint", idDerived: true, evidenceRefs: [{ source: "artificial-analysis", slug, fetchedAt: AT }] });

const snapOf = (models, fetchedAt = AT) => buildSnapshot({ provider: "claude", adapter: "claude-discovery", sourceId: "claude-merged", fetchedAt, adapterVersion: "1", models });

async function scratchHome(t) {
  const home = await mkdtemp(join(tmpdir(), "kairo-catalog-t69-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

// ---- deriveHintId -----------------------------------------------------------

test("deriveHintId parses family-first and generation-first forms into one well-formed id", () => {
  const table = {
    "claude-sonnet-4-5": "claude-sonnet-4-5",
    "claude-opus-5": "claude-opus-5",
    "claude-3-5-sonnet": "claude-sonnet-3-5",
    "claude-3-7-sonnet": "claude-sonnet-3-7",
    "claude-3-7-sonnet-thinking": "claude-sonnet-3-7",
    "claude-4-sonnet": "claude-sonnet-4",
    "claude-4-1-opus-thinking": "claude-opus-4-1",
    "claude-fable-5-2": "claude-fable-5-2",
    "claude-fable-5-2-xhigh": "claude-fable-5-2",
    "anthropic/claude-3.5-sonnet": "claude-sonnet-3-5",
    "anthropic/claude-3.5-sonnet:beta": "claude-sonnet-3-5",
    "anthropic/claude-3.5-sonnet-20240620": "claude-sonnet-3-5",
    "anthropic/claude-sonnet-4.5-20250929": "claude-sonnet-4-5",
    "anthropic/claude-opus-4.1": "claude-opus-4-1",
    "anthropic/claude-5-fable-20260609": "claude-fable-5",
    "CLAUDE-Sonnet-4-5": "claude-sonnet-4-5",
    "  Anthropic/Claude-Opus-4.1  ": "claude-opus-4-1",
    "claude-sonnet-4-0": "claude-sonnet-4"
  };
  for (const [raw, expected] of Object.entries(table)) assert.equal(deriveHintId(raw), expected, raw);
});

test("deriveHintId never emits claude-sonnet-35: a fused two-digit generation is ambiguous", () => {
  for (const raw of ["claude-35-sonnet", "claude-35-sonnet-thinking", "anthropic/claude-35-sonnet", "claude-sonnet-35", "claude-sonnet-45", "claude-45-opus", "claude-10-sonnet"]) {
    assert.equal(deriveHintId(raw), null, raw);
    assert.deepEqual(interpretHintSlug(raw), { reason: "ambiguous_generation" }, raw);
  }
});

test("deriveHintId rejects junk, other shapes and non-claude slugs; only claude-looking slugs get a reason", () => {
  const junk = ["claude-sonnet-", "claude--sonnet", "claude-sonnet-4-5-6", "claude-3-5-1-sonnet", "claude-0-sonnet", "claude-instant", "claude-2", "claude-21",
    "claude-35-sonnet-june-24", "claude-opus-4-6-adaptive", "claude-sonnet-4-6-non-reasoning-low-effort", "claude-mystery-5-1", "anthropic/claude-instant-1"];
  for (const raw of junk) {
    assert.equal(deriveHintId(raw), null, raw);
    assert.equal(interpretHintSlug(raw).reason !== undefined, true, raw);
    assert.equal(interpretHintSlug(raw).id, undefined, raw);
  }
  assert.equal(interpretHintSlug("claude-instant").reason, "unrecognized_shape");
  for (const raw of ["gpt-6-astra", "openai/gpt-5.5", "llama-4-maverick", "", "claude", null, 42, undefined]) {
    assert.equal(deriveHintId(raw), null, String(raw));
    assert.equal(interpretHintSlug(raw), null, String(raw));
  }
});

test("every id derived from the real cached slug shapes is strictly well-formed and none is fused", () => {
  const all = [...slugs.aa, ...slugs.openRouter];
  const derived = all.map(deriveHintId).filter(Boolean);
  assert.ok(derived.length >= 20);
  for (const id of derived) assert.match(id, STRICT_ID, id);
  assert.equal(derived.includes("claude-sonnet-35"), false);
});

// ---- parseHintSources / parseHintCandidates ---------------------------------

test("parseHintSources on the real slug shapes yields the legacy and current ids and records the rest as rejected", () => {
  const { candidates, rejected } = parseHintSources({ aa: aa(slugs.aa), openRouter: or(slugs.openRouter) });
  const ids = candidates.map((c) => c.id);
  for (const id of ["claude-fable-5-2", "claude-sonnet-3-7", "claude-sonnet-4-5", "claude-opus-4-1", "claude-opus-4", "claude-sonnet-4", "claude-haiku-3-5", "claude-haiku-3", "claude-opus-3", "claude-sonnet-3"]) {
    assert.ok(ids.includes(id), id);
  }
  assert.equal(ids.includes("claude-sonnet-35"), false);
  assert.equal(ids.includes("claude-sonnet-3-5"), false, "the only 3.5 sonnet slug is the fused one: no id is guessed");
  for (const id of ids) assert.match(id, STRICT_ID, id);
  const fused = rejected.find((r) => r.slug === "claude-35-sonnet");
  assert.deepEqual(fused, { source: "artificial-analysis", slug: "claude-35-sonnet", fetchedAt: AT, reason: "ambiguous_generation" });
  assert.equal(rejected.find((r) => r.slug === "claude-instant").reason, "unrecognized_shape");
  assert.equal(rejected.find((r) => r.slug === "claude-35-sonnet-june-24").reason, "unrecognized_shape");
  assert.equal(rejected.some((r) => r.slug === "claude-fable-5-2"), false);
  assert.equal(new Set(rejected.map((r) => `${r.source}|${r.slug}`)).size, rejected.length, "rejected records are unique");
});

test("parseHintSources records a rejection only for claude-looking slugs and keeps evidence free of benchmark numbers", () => {
  const { candidates, rejected } = parseHintSources({ aa: aa(["gpt-6", "claude-35-sonnet", "claude-fable-5-2"]), openRouter: or(["anthropic/claude-3.5-sonnet", "anthropic/claude-35-sonnet"]) });
  assert.deepEqual(candidates.map((c) => c.id).sort(), ["claude-fable-5-2", "claude-sonnet-3-5"]);
  assert.deepEqual(rejected.map((r) => `${r.source}|${r.slug}|${r.reason}`).sort(), [
    "artificial-analysis|claude-35-sonnet|ambiguous_generation", "openrouter|anthropic/claude-35-sonnet|ambiguous_generation"
  ]);
  assert.doesNotMatch(JSON.stringify({ candidates, rejected }), /61\.987|3\.21|70\.123|intelligence|cost/i);
});

test("parseHintCandidates keeps returning the candidate array", () => {
  const list = parseHintCandidates({ aa: aa(["claude-35-sonnet", "claude-fable-5-2"]) });
  assert.ok(Array.isArray(list));
  assert.deepEqual(list.map((c) => c.id), ["claude-fable-5-2"]);
});

// ---- merge: hints never gain access; Fable keeps owner_consent ----------------

test("a hint-only id stays unverified and not launchable whatever the injected access map says", () => {
  const models = mergeCatalogSources({
    hint: [hintEntry("claude-fable-5-2")],
    documented: [doc("claude-opus-5-5")],
    accessMap: {
      "claude-fable-5-2": { access: "allowed", fetchedAt: iso(NOW - 3_600_000) },
      "claude-opus-5-5": { access: "allowed", fetchedAt: iso(NOW - 3_600_000) }
    },
    nowMs: NOW
  });
  const hint = byId(models, "claude-fable-5-2");
  assert.equal(hint.access, "unverified");
  assert.equal(hint.launchable, false);
  assert.equal(hint.evidenceRefs.some((r) => r.source === "entitlement"), false);
  assert.equal(byId(models, "claude-opus-5-5").launchable, true);
});

test("Fable keeps owner_consent when the access map says allowed, and a stored snapshot without it still reports it", () => {
  const models = mergeCatalogSources({
    documented: [doc("claude-fable-5-1", { family: "fable", generation: 5.1 }), doc("claude-fable-5")],
    accessMap: { "claude-fable-5-1": { access: "allowed", fetchedAt: iso(NOW - 3_600_000) } },
    nowMs: NOW
  });
  const fable = byId(models, "claude-fable-5-1");
  assert.equal(fable.access, "allowed");
  assert.equal(fable.probePolicy, "owner_consent");
  assert.equal(byId(models, "claude-fable-5").probePolicy, "owner_consent", "derived from the family even when the source entry carried none");
  const stored = snapOf([{ id: "claude-fable-5-1", existence: "documented", access: "allowed", evidenceRefs: [{ source: "entitlement", slug: "claude-fable-5-1", fetchedAt: iso(NOW - 3_600_000) }] }]);
  const view = buildCatalogView(stored.models, { nowMs: NOW });
  assert.equal(byId(view.models, "claude-fable-5-1").probePolicy, "owner_consent");
  assert.equal(byId(view.models, "claude-fable-5-1").launchable, true);
});

test("merge stamps hintClass on hints and refuses a hint id that is not well-formed", () => {
  const models = mergeCatalogSources({
    hint: [hintEntry("claude-fable-5-2"), hintEntry("claude-opus-4-1"), hintEntry("claude-sonnet-35", "claude-35-sonnet")],
    documented: [doc("claude-fable-5-1"), doc("claude-opus-5-5")],
    nowMs: NOW
  });
  assert.equal(byId(models, "claude-fable-5-2").hintClass, "current");
  assert.equal(byId(models, "claude-opus-4-1").hintClass, "legacy");
  assert.equal(byId(models, "claude-sonnet-35"), undefined);
  assert.equal(byId(models, "claude-opus-5-5").hintClass, undefined, "only hints carry a class");
});

// ---- classification and the view ----------------------------------------------

test("classifyHints: newer or equal generation than the newest documented or observed one is current, older is legacy, malformed is uncertain", () => {
  const classes = classifyHints([
    { id: "claude-fable-5-1", existence: "documented" }, { id: "claude-opus-5-5", existence: "documented" }, { id: "claude-haiku-4-5-20251001", existence: "documented" },
    { id: "claude-fable-5-2", existence: "hint" }, { id: "claude-opus-4-1", existence: "hint" }, { id: "claude-opus-5-6", existence: "hint" },
    { id: "claude-haiku-4-5", existence: "hint" }, { id: "claude-haiku-3", existence: "hint" },
    { id: "claude-sonnet-4", existence: "hint" }, { id: "claude-sonnet-35", existence: "hint" }
  ]);
  assert.equal(classes.get("claude-fable-5-2"), "current");
  assert.equal(classes.get("claude-opus-5-6"), "current");
  assert.equal(classes.get("claude-opus-4-1"), "legacy");
  assert.equal(classes.get("claude-haiku-4-5"), "current", "equal to the newest documented generation");
  assert.equal(classes.get("claude-haiku-3"), "legacy");
  assert.equal(classes.get("claude-sonnet-4"), "current", "a family with no documented model has no newer reference");
  assert.equal(classes.get("claude-sonnet-35"), "uncertain");
  assert.equal(classes.has("claude-fable-5-1"), false, "only hints are classified");
});

test("the view separates models, current hints, legacy hints and uncertain records without losing any", () => {
  const rejectedHints = [{ source: "artificial-analysis", slug: "claude-35-sonnet", fetchedAt: AT, reason: "ambiguous_generation" }];
  const models = mergeCatalogSources({
    hint: [hintEntry("claude-fable-5-2"), hintEntry("claude-opus-4-1"), hintEntry("claude-sonnet-4-5")],
    documented: [doc("claude-fable-5-1"), doc("claude-opus-5-5"), doc("claude-sonnet-5-5")],
    observed: [{ id: "claude-opus-5-5", existence: "observed", evidenceRefs: [{ source: "modelUsage", slug: "claude-opus-5-5", fetchedAt: AT }] }],
    nowMs: NOW
  });
  const view = buildCatalogView(models, { nowMs: NOW, rejectedHints });
  assert.deepEqual(view.models.map((m) => m.id), ["claude-fable-5-1", "claude-opus-5-5", "claude-sonnet-5-5"]);
  assert.deepEqual(view.hints.current.map((m) => m.id), ["claude-fable-5-2"]);
  assert.deepEqual(view.hints.legacy.map((m) => m.id), ["claude-opus-4-1", "claude-sonnet-4-5"]);
  assert.deepEqual(view.hints.uncertain, rejectedHints);
  assert.deepEqual(view.candidates.map((m) => m.id), ["claude-fable-5-2", "claude-opus-4-1", "claude-sonnet-4-5"], "candidates stays the union of current and legacy");
  for (const m of [...view.hints.current, ...view.hints.legacy]) {
    assert.equal(m.launchable, false);
    assert.equal(m.access, "unverified");
    assert.equal(m.discoveryState, "discovered");
  }
  assert.deepEqual(view.hints.current.map((m) => m.hintClass), ["current"]);
  assert.deepEqual(view.hints.legacy.map((m) => m.hintClass), ["legacy", "legacy"]);
});

// ---- contract: additive fields; old snapshots still load ------------------------

test("a snapshot written before this change still loads with its digest intact and shows the malformed id as uncertain", async () => {
  const raw = JSON.parse(baselineText);
  const snapshot = normalizeSnapshot(raw);
  assert.ok(snapshot, "old digest still verifies");
  assert.equal(snapshot.digest, raw.digest);
  assert.equal(snapshot.rejectedHints, undefined);
  const view = buildCatalogView(snapshot.models, { nowMs: Date.parse(AT) + 60_000, rejectedHints: snapshot.rejectedHints });
  assert.equal(view.candidates.some((m) => m.id === "claude-sonnet-35"), false);
  assert.equal(view.models.some((m) => m.id === "claude-sonnet-35"), false);
  assert.deepEqual(view.hints.uncertain, [{ source: "artificial-analysis", slug: "claude-35-sonnet", fetchedAt: AT, reason: "malformed_id" }]);
  assert.deepEqual(view.hints.current.map((m) => m.id), ["claude-fable-5-2"]);
  assert.deepEqual(view.hints.legacy.map((m) => m.id), ["claude-haiku-3-5", "claude-opus-4-1", "claude-sonnet-4-5"]);
  const fable = byId(view.models, "claude-fable-5-1");
  assert.deepEqual([fable.access, fable.probePolicy, fable.launchable], ["allowed", "owner_consent", true]);
});

test("normalizeSnapshot keeps sanitized rejectedHints, leaves the digest alone and omits the field when empty", () => {
  const base = { provider: "claude", adapter: "claude-discovery", sourceId: "claude-merged", fetchedAt: AT, adapterVersion: "1", models: [{ id: "claude-opus-5-5", existence: "documented" }] };
  const plain = buildSnapshot(base);
  assert.equal("rejectedHints" in plain, false);
  const withRejected = buildSnapshot({
    ...base,
    rejectedHints: [
      { source: "artificial-analysis", slug: "claude-35-sonnet", fetchedAt: AT, reason: "ambiguous_generation", score: 99, note: "x@y.io" },
      { source: "artificial-analysis", slug: "claude-35-sonnet", fetchedAt: AT, reason: "ambiguous_generation" },
      { source: "openrouter", slug: "anthropic/claude-instant", fetchedAt: "bad", reason: "unrecognized_shape" },
      { source: "openrouter", slug: "user@example.com", reason: "unrecognized_shape" },
      { source: "openrouter", slug: "anthropic/claude-x", reason: "Not A Reason!" },
      "junk"
    ]
  });
  assert.equal(withRejected.digest, plain.digest, "rejected hints are records, not models");
  assert.deepEqual(withRejected.rejectedHints, [
    { source: "artificial-analysis", slug: "claude-35-sonnet", fetchedAt: AT, reason: "ambiguous_generation" },
    { source: "openrouter", slug: "anthropic/claude-instant", fetchedAt: null, reason: "unrecognized_shape" }
  ]);
  assert.deepEqual(normalizeSnapshot(JSON.parse(JSON.stringify(withRejected))), withRejected, "round trip");
});

test("normalizeModelEntry keeps hintClass only for known values", () => {
  const snap = buildSnapshot({
    provider: "claude", adapter: "claude-discovery", sourceId: "claude-merged", fetchedAt: AT, adapterVersion: "1",
    models: [{ id: "claude-fable-5-2", existence: "hint", hintClass: "current" }, { id: "claude-opus-4-1", existence: "hint", hintClass: "legacy" }, { id: "claude-x-1", existence: "hint", hintClass: "bogus" }]
  });
  assert.equal(snap.models.find((m) => m.id === "claude-fable-5-2").hintClass, "current");
  assert.equal(snap.models.find((m) => m.id === "claude-opus-4-1").hintClass, "legacy");
  assert.equal("hintClass" in snap.models.find((m) => m.id === "claude-x-1"), false);
});

// ---- diff -----------------------------------------------------------------------

test("newerGenerationDetected counts only current hints: a malformed or legacy hint never moves the reference generation", () => {
  const previous = snapOf([
    doc("claude-sonnet-5-5", { family: "sonnet", generation: 5.5 }),
    { id: "claude-sonnet-35", family: "sonnet", generation: 35, existence: "hint", evidenceRefs: [] },
    { id: "claude-sonnet-4-5", existence: "hint", evidenceRefs: [] }
  ]);
  const current = snapOf([
    doc("claude-sonnet-5-5", { family: "sonnet", generation: 5.5 }), doc("claude-sonnet-5-6", { family: "sonnet", generation: 5.6 }),
    { id: "claude-sonnet-4-5", existence: "hint", evidenceRefs: [] }
  ], "2026-11-19T18:00:00.000Z");
  const diff = diffSnapshots(current, [previous]);
  assert.deepEqual(diff.newerGenerationDetected, [{ lineageKey: "claude-sonnet", from: 5.5, to: 5.6, ids: ["claude-sonnet-5-6"] }]);
});

test("a new current hint of a newer generation is still detected", () => {
  const previous = snapOf([doc("claude-fable-5-1", { family: "fable", generation: 5.1 })]);
  const current = snapOf([doc("claude-fable-5-1", { family: "fable", generation: 5.1 }), { id: "claude-fable-5-2", existence: "hint", evidenceRefs: [] }], "2026-11-19T18:00:00.000Z");
  const diff = diffSnapshots(current, [previous]);
  assert.deepEqual(diff.newerGenerationDetected.map((d) => [d.lineageKey, d.from, d.to, d.ids]), [["claude-fable", 5.1, 5.2, ["claude-fable-5-2"]]]);
});

// ---- CLI and refresh (real-shaped fixtures, mktemp homes, no network) ----------------

async function homeWithBaseline(t) {
  const home = await scratchHome(t);
  const dir = join(harnessHomePaths(home).catalogDir, "claude");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "current.json"), baselineText);
  return home;
}

test("team catalog JSON groups the old snapshot into documented, current, legacy and uncertain", async (t) => {
  const home = await homeWithBaseline(t);
  const lines = [];
  await runTeamCatalogCli({ json: true }, { homeDir: home, nowMs: Date.parse(AT) + 60_000, log: (l) => lines.push(l) });
  const out = JSON.parse(lines.join("\n"));
  assert.deepEqual(out.models.map((m) => m.id), ["claude-fable-5-1", "claude-haiku-5-5", "claude-opus-5-5", "claude-sonnet-5-5"]);
  assert.deepEqual(out.hints.current.map((m) => m.id), ["claude-fable-5-2"]);
  assert.deepEqual(out.hints.legacy.map((m) => m.id), ["claude-haiku-3-5", "claude-opus-4-1", "claude-sonnet-4-5"]);
  assert.deepEqual(out.hints.uncertain.map((r) => [r.slug, r.reason]), [["claude-35-sonnet", "malformed_id"]]);
  assert.equal(JSON.stringify(out).includes("claude-sonnet-35"), false);
  assert.equal(out.candidates.length, 4);
  assert.equal(out.hints.current[0].probePolicy, "owner_consent");
  assert.equal(out.hints.current[0].launchable, false);
});

test("team catalog text shows the groups apart and says Fable needs owner consent even when access is allowed", async (t) => {
  const home = await homeWithBaseline(t);
  const lines = [];
  await runTeamCatalogCli({}, { homeDir: home, nowMs: Date.parse(AT) + 60_000, log: (l) => lines.push(l) });
  const text = lines.join("\n");
  const at = (needle) => { const i = lines.findIndex((l) => l.includes(needle)); assert.ok(i >= 0, needle); return i; };
  const headings = [at("Launchable models"), at("Listed, not launchable"), at("Candidates (hints: discovered, not routable)"), at("Legacy hints"), at("Uncertain hints")];
  assert.deepEqual([...headings].sort((a, b) => a - b), headings, "groups appear in this order");
  const section = (from, to) => lines.slice(headings[from] + 1, headings[to]).join("\n");
  assert.match(section(2, 3), /claude-fable-5-2/);
  assert.doesNotMatch(section(2, 3), /claude-opus-4-1/);
  assert.match(section(3, 4), /claude-opus-4-1/);
  assert.match(lines.slice(headings[4] + 1).join("\n").split("Last change")[0], /claude-35-sonnet.*malformed_id/);
  assert.doesNotMatch(text, /claude-sonnet-35/);
  assert.match(text, /claude-fable-5-1.*access=allowed.*probePolicy=owner_consent.*owner consent required/);
});

test("refresh over the real cached slug shapes drops claude-sonnet-35, records it as uncertain and never lets a hint gain access", async (t) => {
  const home = await scratchHome(t);
  const before = JSON.stringify(readClaudeModels());
  const result = await refreshClaudeCatalog({
    homeDir: home, now: () => NOW,
    deps: {
      fetchImpl: throwingFetch, env: {},
      readAa: async () => aa(slugs.aa), readOpenRouter: async () => or(slugs.openRouter),
      readModels: readClaudeModels,
      readAccessMap: async () => ({
        "claude-fable-5-2": { access: "allowed", fetchedAt: iso(NOW - 3_600_000) },
        "claude-fable-5-1": { access: "allowed", fetchedAt: iso(NOW - 3_600_000) }
      })
    }
  });
  assert.equal(result.status, "written");
  const snapshot = await readCurrentSnapshot(home, "claude");
  const ids = snapshot.models.map((m) => m.id);
  assert.equal(ids.includes("claude-sonnet-35"), false);
  assert.deepEqual(snapshot.rejectedHints.find((r) => r.slug === "claude-35-sonnet"), { source: "artificial-analysis", slug: "claude-35-sonnet", fetchedAt: AT, reason: "ambiguous_generation" });
  for (const m of snapshot.models.filter((x) => x.existence === "hint")) {
    assert.match(m.id, STRICT_ID);
    assert.deepEqual([m.access, m.launchable, ["current", "legacy"].includes(m.hintClass)], ["unverified", false, true], m.id);
  }
  assert.equal(byId(snapshot.models, "claude-fable-5-2").hintClass, "current");
  assert.equal(byId(snapshot.models, "claude-fable-5-2").probePolicy, "owner_consent");
  assert.equal(byId(snapshot.models, "claude-opus-4-1").hintClass, "legacy");
  const fable = byId(snapshot.models, "claude-fable-5-1");
  assert.deepEqual([fable.access, fable.probePolicy], ["allowed", "owner_consent"]);
  assert.doesNotMatch(JSON.stringify(snapshot), /61\.987|3\.21|70\.123|intelligence/i);
  assert.equal(JSON.stringify(readClaudeModels()), before);
});
