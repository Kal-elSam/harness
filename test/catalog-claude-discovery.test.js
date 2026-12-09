import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  collectClaudeSources, deriveHintId, documentedEntries, observationsFromRows,
  observedEntries, parseHintCandidates, parseObservedModels
} from "../src/global/catalog/adapters/claude-discovery.js";
import { readClaudeModels } from "../src/global/observability/claude-models.js";
import { mergeCatalogSources } from "../src/global/catalog/merge.js";

const AA_AT = "2026-11-18T06:00:00.000Z";
const OR_AT = "2026-11-18T05:00:00.000Z";
const aa = (slugs, extra = {}) => ({
  fetchedAt: AA_AT,
  models: slugs.map((slug) => ({ slug, creator: "anthropic", intelligenceIndex: 77.123, costPerTask: 4.56, ...extra }))
});
const or = (permaslugs) => ({
  fetchedAt: OR_AT,
  rows: permaslugs.map((model_permaslug) => ({ model_permaslug, source: "x", intelligence_index: 88.456 }))
});

test("deriveHintId maps Artificial Analysis and OpenRouter shapes to one canonical undated id", () => {
  for (const raw of [
    "claude-fable-5-2", "claude-fable-5-2-high", "claude-fable-5-2-low", "claude-fable-5-2-medium",
    "claude-fable-5-2-xhigh", "claude-fable-5-2-max", "claude-fable-5-2-thinking", "claude-fable-5-2-non-reasoning",
    "anthropic/claude-fable-5.2-20261109", "anthropic/claude-fable-5.2", "anthropic/claude-fable-5.2:thinking"
  ]) assert.equal(deriveHintId(raw), "claude-fable-5-2", raw);
});

test("deriveHintId handles reordered tier names and never emits a dated id", () => {
  assert.equal(deriveHintId("claude-4-5-sonnet-thinking"), "claude-sonnet-4-5");
  assert.equal(deriveHintId("anthropic/claude-3.7-sonnet:thinking"), "claude-sonnet-3-7");
  assert.equal(deriveHintId("claude-haiku-4-5-20251001"), "claude-haiku-4-5");
  assert.equal(deriveHintId("claude-opus-5"), "claude-opus-5");
});

test("deriveHintId ignores anything that is not a claude family name", () => {
  for (const raw of ["gpt-6-astra", "anthropic/claude-instant-1", "llama-4-maverick", "claude", "openai/gpt-5.5", "claude-mystery-5-1", "", null, 42]) {
    assert.equal(deriveHintId(raw), null, String(raw));
  }
});

test("parseHintCandidates builds hint entries: unverified, not launchable, derived, owner_consent for fable", () => {
  const candidates = parseHintCandidates({
    aa: aa(["claude-fable-5-2", "claude-fable-5-2-high", "claude-opus-5-6", "gpt-6"]),
    openRouter: or(["anthropic/claude-fable-5.2-20261109", "openai/gpt-6"])
  });
  const fable = candidates.find((c) => c.id === "claude-fable-5-2");
  assert.equal(fable.existence, "hint");
  assert.equal(fable.access, "unverified");
  assert.equal(fable.idDerived, true);
  assert.equal(fable.probePolicy, "owner_consent");
  assert.equal(fable.family, "fable");
  assert.equal(fable.generation, 5.2);
  assert.deepEqual(fable.evidenceRefs.map((r) => `${r.source}|${r.slug}|${r.fetchedAt}`).sort(), [
    `artificial-analysis|claude-fable-5-2|${AA_AT}`,
    `artificial-analysis|claude-fable-5-2-high|${AA_AT}`,
    `openrouter|anthropic/claude-fable-5.2-20261109|${OR_AT}`
  ].sort());
  const opus = candidates.find((c) => c.id === "claude-opus-5-6");
  assert.equal(opus.probePolicy, undefined);
  assert.deepEqual(candidates.map((c) => c.id).sort(), ["claude-fable-5-2", "claude-opus-5-6"]);
});

test("hint candidates never carry benchmark numbers", () => {
  const text = JSON.stringify(parseHintCandidates({ aa: aa(["claude-fable-5-2"]), openRouter: or(["anthropic/claude-fable-5.2"]) }));
  assert.doesNotMatch(text, /77\.123|88\.456|4\.56|intelligence/i);
});

test("a non-anthropic creator carrying a claude-looking slug is ignored", () => {
  const candidates = parseHintCandidates({ aa: { fetchedAt: AA_AT, models: [{ slug: "claude-fable-5-2", creator: "someone-else" }] } });
  assert.deepEqual(candidates, []);
});

test("missing or malformed source payloads yield no candidates", () => {
  assert.deepEqual(parseHintCandidates({}), []);
  assert.deepEqual(parseHintCandidates({ aa: { models: "x" }, openRouter: { rows: null } }), []);
});

test("documentedEntries wraps the existing static list without editing it", () => {
  const entries = documentedEntries(readClaudeModels);
  const ids = entries.map((e) => e.id);
  assert.ok(ids.includes("claude-opus-5-5") && ids.includes("claude-fable-5-1"));
  const fable = entries.find((e) => e.id === "claude-fable-5-1");
  assert.equal(fable.existence, "documented");
  assert.equal(fable.access, "unverified");
  assert.equal(fable.probePolicy, "owner_consent");
  assert.equal(fable.displayName, "Claude Fable 5.1");
  assert.equal(fable.generation, 5.1);
  assert.equal(entries.find((e) => e.id === "claude-haiku-4-5-20251001").generation, 4.5);
  assert.deepEqual(documentedEntries(() => ({ status: "error", models: [{ id: "claude-x-1" }] })), []);
  assert.deepEqual(documentedEntries(() => { throw new Error("boom"); }), []);
});

const ctx = { requestedId: "opus", observedAt: "2026-11-18T10:00:00.000Z", runRef: "run_abc" };

test("parseObservedModels reads init, assistant and modelUsage identities", () => {
  const observations = parseObservedModels([
    { type: "system", subtype: "init", model: "claude-opus-5-5" },
    { type: "assistant", message: { model: "claude-opus-5-5", content: [] } },
    { type: "assistant", message: { model: "claude-sonnet-5-5[1m]", content: [] } },
    { type: "result", is_error: false, modelUsage: { "claude-opus-5-5": { inputTokens: 10, costUSD: 0.2 }, "claude-haiku-5-5": { inputTokens: 1 } } }
  ], ctx);
  assert.deepEqual(observations.map((o) => `${o.servedId}|${o.source}`).sort(), [
    "claude-haiku-5-5|modelUsage", "claude-opus-5-5|modelUsage", "claude-opus-5-5|stream_init", "claude-sonnet-5-5|stream_init"
  ]);
  const init = observations.find((o) => o.servedId === "claude-opus-5-5" && o.source === "stream_init");
  assert.deepEqual(init, {
    requestedId: "opus", servedId: "claude-opus-5-5", source: "stream_init", observedAt: ctx.observedAt, runRef: "run_abc",
    accountFingerprint: null, subscriptionType: null, identityStatus: "alias_requested"
  });
});

test("parseObservedModels carries supplied provenance and a strict identity status per served id", () => {
  const full = { requestedId: "claude-opus-5-5", observedAt: ctx.observedAt, runRef: "run_abc", accountFingerprint: "0123456789abcdef0123456789abcdef", subscriptionType: "max" };
  const events = (usage) => [
    { type: "system", subtype: "init", model: "claude-opus-5-5" },
    { type: "assistant", message: { model: "claude-opus-5-5" } },
    { type: "result", is_error: false, modelUsage: usage }
  ];
  const consistent = parseObservedModels(events({ "claude-opus-5-5": {} }), full);
  assert.deepEqual(consistent.map((o) => o.identityStatus), ["client_reported_consistent", "client_reported_consistent"]);
  assert.equal(consistent[0].accountFingerprint, full.accountFingerprint);
  assert.equal(consistent[0].subscriptionType, "max");
  // A second model in modelUsage breaks the single-source agreement for both ids.
  assert.ok(parseObservedModels(events({ "claude-opus-5-5": {}, "claude-haiku-5-5": {} }), full).every((o) => o.identityStatus === "model_mismatch"));
  // Missing init, message or usage is named, never assumed consistent.
  assert.equal(parseObservedModels([{ type: "system", subtype: "init", model: "claude-opus-5-5" }], full)[0].identityStatus, "no_message_model");
  assert.equal(parseObservedModels([{ type: "assistant", message: { model: "claude-opus-5-5" } }], full)[0].identityStatus, "no_init_model");
  // A malformed fingerprint is dropped, not stored.
  assert.equal(parseObservedModels(events({ "claude-opus-5-5": {} }), { ...full, accountFingerprint: "me@example.com" })[0].accountFingerprint, null);
});

test("parseObservedModels skips synthetic, non-claude and failed-result identities", () => {
  const observations = parseObservedModels([
    { type: "assistant", message: { model: "<synthetic>" } },
    { type: "assistant", message: { model: "gpt-6" } },
    { type: "system", subtype: "init", model: "me@example.com" },
    { type: "result", is_error: true, modelUsage: { "claude-opus-5-5": {} } },
    null, "junk", { type: "assistant" }
  ], ctx);
  assert.deepEqual(observations, []);
  assert.deepEqual(parseObservedModels("nope", ctx), []);
});

test("observationsFromRows validates ledger rows", () => {
  const rows = [
    { requestedId: "claude-fable-5-2", servedId: "claude-fable-5-2", source: "stream_init", observedAt: ctx.observedAt, runRef: "r1" },
    { requestedId: "x", servedId: "not a model", source: "stream_init", observedAt: ctx.observedAt, runRef: "r2" },
    { requestedId: "x", servedId: "claude-opus-5-5", source: "other", observedAt: ctx.observedAt, runRef: "r3" },
    { requestedId: "x", servedId: "claude-opus-5-5", source: "modelUsage", observedAt: "nope", runRef: "r4" }
  ];
  assert.deepEqual(observationsFromRows(rows).map((o) => o.runRef), ["r1"]);
});

test("observationsFromRows keeps a row without provenance as non-granting evidence with null fields", () => {
  const [row] = observationsFromRows([{ servedId: "claude-opus-5-5", source: "modelUsage", observedAt: ctx.observedAt }]);
  assert.equal(row.runRef, null);
  assert.equal(row.requestedId, null);
  assert.equal(row.accountFingerprint, null);
  assert.equal(row.identityStatus, null);
  const merged = mergeCatalogSources({ observed: observedEntries([row]), accountBinding: { accountFingerprint: "0123456789abcdef0123456789abcdef", subscriptionType: "max" }, nowMs: Date.parse("2026-11-18T12:00:00.000Z") });
  assert.equal(merged[0].existence, "observed");
  assert.equal(merged[0].access, "unverified");
  assert.equal(merged[0].launchable, false);
});

test("observedEntries produce observed existence with the requested alias and a dated run reference", () => {
  const entries = observedEntries(parseObservedModels([{ type: "system", subtype: "init", model: "claude-opus-5-5" }], ctx));
  assert.equal(entries.length, 1);
  assert.equal(entries[0].existence, "observed");
  assert.deepEqual(entries[0].aliases, ["opus"]);
  assert.deepEqual(entries[0].evidenceRefs, [{
    source: "stream_init", slug: "claude-opus-5-5", fetchedAt: ctx.observedAt, runRef: "run_abc", requestedId: "opus", identityStatus: "alias_requested"
  }]);
});

async function fixtureHome() {
  const home = await mkdtemp(join(tmpdir(), "kairo-catalog-claude-"));
  const root = join(home, ".harness");
  await mkdir(root, { recursive: true });
  await writeFile(join(root, "model-intelligence.json"), JSON.stringify({
    fetchedAt: AA_AT, models: [{ slug: "claude-fable-5-2-high", creator: "anthropic", intelligenceIndex: 70 }, { slug: "gpt-6", creator: "openai" }]
  }));
  await writeFile(join(root, "openrouter-benchmarks.json"), JSON.stringify({
    fetchedAt: OR_AT, rows: [{ model_permaslug: "anthropic/claude-fable-5.2-20261109", intelligence_index: 70 }], meta: {}
  }));
  return home;
}

test("default readers use only the local caches and never touch the network", async () => {
  const home = await fixtureHome();
  const realFetch = globalThis.fetch;
  let calls = 0;
  const trap = () => { calls += 1; throw new Error("network is forbidden in this test"); };
  globalThis.fetch = trap;
  try {
    const sources = await collectClaudeSources({ homeDir: home, deps: { fetchImpl: trap, env: {} } });
    assert.deepEqual(sources.hint.map((c) => c.id), ["claude-fable-5-2"]);
    assert.equal(sources.hint[0].evidenceRefs.length, 2);
    assert.ok(sources.documented.length > 5);
    assert.deepEqual(sources.observed, []);
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = realFetch;
    await rm(home, { recursive: true, force: true });
  }
});

test("missing caches degrade to no hints without failing", async () => {
  const home = await mkdtemp(join(tmpdir(), "kairo-catalog-claude-empty-"));
  try {
    const sources = await collectClaudeSources({ homeDir: home, deps: { env: {}, fetchImpl: () => { throw new Error("no"); } } });
    assert.deepEqual(sources.hint, []);
    assert.ok(sources.documented.length > 0);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("injected readers replace the defaults", async () => {
  const sources = await collectClaudeSources({
    homeDir: "/nonexistent",
    deps: {
      readAa: async () => aa(["claude-opus-5-6"]),
      readOpenRouter: async () => or([]),
      readModels: () => ({ status: "documented", models: [{ id: "claude-opus-5-5", displayName: "Claude Opus 5.5" }] }),
      readObservations: async () => [{ requestedId: "opus", servedId: "claude-opus-5-5", source: "stream_init", observedAt: ctx.observedAt, runRef: "r1" }]
    }
  });
  assert.deepEqual(sources.hint.map((c) => c.id), ["claude-opus-5-6"]);
  assert.deepEqual(sources.documented.map((c) => c.id), ["claude-opus-5-5"]);
  assert.deepEqual(sources.observed.map((c) => c.id), ["claude-opus-5-5"]);
});
