import test from "node:test";
import assert from "node:assert/strict";
import { buildCompleteCandidateCatalog } from "../src/global/intelligence/model-candidate-catalog.js";
import { readClaudeModels } from "../src/global/observability/claude-models.js";
import { buildSnapshot } from "../src/global/catalog/contract.js";
import { buildCatalogView, mergeCatalogSources } from "../src/global/catalog/merge.js";
import { readClaudeCatalog } from "../src/global/catalog/adapters/claude-compat.js";
import { applyEntryTtl, ACCESS_ALLOWED_TTL_MS, HINT_STALE_FACTOR, PROBE_TIMEOUT_TTL_MS } from "../src/global/catalog/ttl.js";

const NOW = Date.parse("2026-11-18T12:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();
const HOUR = 3_600_000;
const hint = (id, refs, extra = {}) => ({ id, family: "fable", generation: 5.2, existence: "hint", idDerived: true, evidenceRefs: refs, ...extra });
const aaRef = (slug, at) => ({ source: "artificial-analysis", slug, fetchedAt: iso(at) });
const orRef = (slug, at) => ({ source: "openrouter", slug, fetchedAt: iso(at) });
const doc = (id, extra = {}) => ({ id, existence: "documented", displayName: id, evidenceRefs: [{ source: "documented", slug: id, fetchedAt: null }], ...extra });
const byId = (models, id) => models.find((m) => m.id === id);

test("existence precedence is observed over documented over hint, and the hint flag drops once confirmed", () => {
  const models = mergeCatalogSources({
    hint: [hint("claude-opus-5-5", [aaRef("claude-opus-5-5", NOW)], { family: "opus", generation: 5.5 }), hint("claude-fable-5-2", [aaRef("claude-fable-5-2", NOW)])],
    documented: [doc("claude-opus-5-5", { displayName: "Claude Opus 5.5", family: "opus", generation: 5.5 }), doc("claude-sonnet-5-5")],
    observed: [{ id: "claude-sonnet-5-5", existence: "observed", aliases: ["sonnet"], evidenceRefs: [{ source: "stream_init", slug: "claude-sonnet-5-5", fetchedAt: iso(NOW - HOUR) }] }],
    nowMs: NOW
  });
  const opus = byId(models, "claude-opus-5-5");
  assert.equal(opus.existence, "documented");
  assert.equal(opus.displayName, "Claude Opus 5.5");
  assert.equal(opus.idDerived, undefined);
  assert.equal(opus.evidenceRefs.length, 2);
  assert.equal(byId(models, "claude-sonnet-5-5").existence, "observed");
  assert.deepEqual(byId(models, "claude-sonnet-5-5").aliases, ["sonnet"]);
  assert.equal(byId(models, "claude-fable-5-2").existence, "hint");
  assert.equal(byId(models, "claude-fable-5-2").idDerived, true);
});

test("access comes from the injected map and is separate from existence", () => {
  const models = mergeCatalogSources({
    hint: [hint("claude-fable-5-2", [aaRef("claude-fable-5-2", NOW)])],
    documented: [doc("claude-opus-5-5"), doc("claude-sonnet-5-5"), doc("claude-haiku-5-5")],
    accessMap: {
      "claude-opus-5-5": { access: "allowed", fetchedAt: iso(NOW - HOUR) },
      "claude-sonnet-5-5": { access: "denied", fetchedAt: iso(NOW - HOUR) },
      "claude-fable-5-2": { access: "allowed", fetchedAt: iso(NOW - HOUR) }
    },
    nowMs: NOW
  });
  assert.equal(byId(models, "claude-opus-5-5").launchable, true);
  assert.equal(byId(models, "claude-sonnet-5-5").access, "denied");
  assert.equal(byId(models, "claude-haiku-5-5").access, "unverified");
  assert.equal(byId(models, "claude-haiku-5-5").launchable, false);
  assert.equal(byId(models, "claude-fable-5-2").launchable, false, "a hint never launches, even with an access record");
});

test("a real run proves access unless a newer map entry says otherwise", () => {
  const run = (at) => ({ id: "claude-opus-5-5", existence: "observed", evidenceRefs: [{ source: "modelUsage", slug: "claude-opus-5-5", fetchedAt: iso(at) }] });
  assert.equal(byId(mergeCatalogSources({ observed: [run(NOW - HOUR)], nowMs: NOW }), "claude-opus-5-5").access, "allowed");
  const denied = mergeCatalogSources({ observed: [run(NOW - 2 * HOUR)], accessMap: { "claude-opus-5-5": { access: "denied", fetchedAt: iso(NOW - HOUR) } }, nowMs: NOW });
  assert.equal(byId(denied, "claude-opus-5-5").access, "denied");
  const newerRun = mergeCatalogSources({ observed: [run(NOW - HOUR)], accessMap: { "claude-opus-5-5": { access: "denied", fetchedAt: iso(NOW - 2 * HOUR) } }, nowMs: NOW });
  assert.equal(byId(newerRun, "claude-opus-5-5").access, "allowed");
});

test("observed existence never expires: it is carried forward while its access goes stale", () => {
  const previous = buildSnapshot({
    provider: "claude", adapter: "claude-discovery", sourceId: "claude-merged", fetchedAt: iso(NOW - 30 * 24 * HOUR), adapterVersion: "1",
    models: [{ id: "claude-opus-5-6", existence: "observed", access: "allowed", evidenceRefs: [
      { source: "stream_init", slug: "claude-opus-5-6", fetchedAt: iso(NOW - 30 * 24 * HOUR) },
      { source: "entitlement", slug: "claude-opus-5-6", fetchedAt: iso(NOW - 30 * 24 * HOUR) }
    ] }]
  });
  const models = mergeCatalogSources({ previous, nowMs: NOW });
  const entry = byId(models, "claude-opus-5-6");
  assert.equal(entry.existence, "observed");
  assert.equal(entry.access, "stale");
  assert.equal(entry.launchable, false);
  assert.deepEqual(entry.evidenceRefs.map((r) => r.source), ["stream_init"], "only run evidence is carried forward");
});

test("hint TTL: stale at three fetch windows, kept alive by any fresh source", () => {
  assert.equal(HINT_STALE_FACTOR, 3);
  const entry = (refs) => ({ ...hint("claude-fable-5-2", refs), access: "unverified", launchable: false });
  assert.equal(applyEntryTtl(entry([aaRef("a", NOW - 17 * HOUR)]), NOW).access, "unverified");
  assert.equal(applyEntryTtl(entry([aaRef("a", NOW - 19 * HOUR)]), NOW).access, "stale");
  assert.equal(applyEntryTtl(entry([orRef("o", NOW - 71 * HOUR)]), NOW).access, "unverified");
  assert.equal(applyEntryTtl(entry([orRef("o", NOW - 73 * HOUR)]), NOW).access, "stale");
  assert.equal(applyEntryTtl(entry([aaRef("a", NOW - 19 * HOUR), orRef("o", NOW - 2 * HOUR)]), NOW).access, "unverified");
});

test("access TTL: allowed follows 7 days, probe_timeout 30 minutes", () => {
  assert.equal(ACCESS_ALLOWED_TTL_MS, 7 * 24 * HOUR);
  assert.equal(PROBE_TIMEOUT_TTL_MS, 30 * 60 * 1000);
  const ent = (access, at) => ({ id: "claude-opus-5-5", existence: "documented", access, launchable: access === "allowed", aliases: [], evidenceRefs: [{ source: "entitlement", slug: "claude-opus-5-5", fetchedAt: at === null ? null : iso(at) }] });
  assert.equal(applyEntryTtl(ent("allowed", NOW - 6 * 24 * HOUR), NOW).access, "allowed");
  const stale = applyEntryTtl(ent("allowed", NOW - 8 * 24 * HOUR), NOW);
  assert.equal(stale.access, "stale");
  assert.equal(stale.launchable, false);
  assert.equal(applyEntryTtl(ent("allowed", null), NOW).access, "stale", "undated proof fails closed");
  assert.equal(applyEntryTtl(ent("probe_timeout", NOW - 10 * 60_000), NOW).access, "probe_timeout");
  assert.equal(applyEntryTtl(ent("probe_timeout", NOW - 31 * 60_000), NOW).access, "unverified");
  assert.equal(applyEntryTtl(ent("denied", NOW - 30 * 24 * HOUR), NOW).access, "denied");
  assert.equal(applyEntryTtl(ent("allowed", NOW + HOUR), NOW).access, "allowed", "a future timestamp does not expire");
});

test("the view keeps hint candidates out of the model list and readClaudeModels is untouched", () => {
  const before = JSON.stringify(readClaudeModels());
  const models = mergeCatalogSources({
    hint: [hint("claude-fable-5-2", [aaRef("claude-fable-5-2", NOW)], { probePolicy: "owner_consent" })],
    documented: [doc("claude-fable-5-1", { family: "fable", generation: 5.1 }), doc("claude-opus-5-5")],
    accessMap: { "claude-opus-5-5": { access: "allowed", fetchedAt: iso(NOW - HOUR) } },
    nowMs: NOW
  });
  const view = buildCatalogView(models, { nowMs: NOW });
  assert.deepEqual(view.models.map((m) => m.id), ["claude-fable-5-1", "claude-opus-5-5"]);
  assert.deepEqual(view.candidates.map((m) => m.id), ["claude-fable-5-2"]);
  assert.equal(view.candidates[0].launchable, false);
  assert.equal(view.candidates[0].discoveryState, "discovered");
  assert.equal(view.candidates[0].probePolicy, "owner_consent");
  assert.equal(byId(view.models, "claude-opus-5-5").launchable, true);
  assert.equal(byId(view.models, "claude-opus-5-5").discoveryState, "access_verified");
  assert.equal(byId(view.models, "claude-fable-5-1").discoveryState, "listed");
  assert.equal(view.models.some((m) => m.existence === "hint"), false);
  assert.equal(JSON.stringify(readClaudeModels()), before);
});

test("readClaudeCatalog falls back to the documented list without a snapshot and uses a stored one", async () => {
  const fallback = await readClaudeCatalog({ nowMs: NOW });
  assert.equal(fallback.snapshot, null);
  assert.ok(fallback.models.length >= readClaudeModels().models.length);
  assert.deepEqual(fallback.candidates, []);
  const snapshot = buildSnapshot({
    provider: "claude", adapter: "claude-discovery", sourceId: "claude-merged", fetchedAt: iso(NOW), adapterVersion: "1",
    models: [{ id: "claude-fable-5-2", existence: "hint", evidenceRefs: [aaRef("claude-fable-5-2", NOW)] }, { id: "claude-opus-5-5", existence: "documented" }]
  });
  const view = await readClaudeCatalog({ nowMs: NOW, deps: { snapshot } });
  assert.deepEqual(view.models.map((m) => m.id), ["claude-opus-5-5"]);
  assert.deepEqual(view.candidates.map((m) => m.id), ["claude-fable-5-2"]);
  assert.equal(view.snapshot.digest, snapshot.digest);
});

test("discovered candidates feed lineage: older generation knows a newer exists but is not superseded", () => {
  const models = mergeCatalogSources({
    hint: [hint("claude-fable-5-2", [aaRef("claude-fable-5-2", NOW)])],
    documented: [doc("claude-fable-5-1", { family: "fable", generation: 5.1 })],
    nowMs: NOW
  });
  const view = buildCatalogView(models, { nowMs: NOW });
  const providerModels = [...view.models, ...view.candidates].map((m) => ({ id: m.id, displayName: m.displayName }));
  const entitlement = { "claude-fable-5-1": { status: "allowed" }, "claude-fable-5-2": { status: "unverified" } };
  const catalog = buildCompleteCandidateCatalog([{ adapterId: "claude", models: providerModels }], [], { modelEntitlement: { claude: entitlement } });
  const older = catalog.find((c) => c.modelId === "claude-fable-5-1");
  const newer = catalog.find((c) => c.modelId === "claude-fable-5-2");
  assert.equal(older.newerGenerationKnown, true);
  assert.notEqual(older.lifecycle, "superseded");
  assert.equal(older.lifecycle, "current");
  assert.equal(newer.newerGenerationKnown, false);
  // Even with the candidate present, the older id stays superseded=false when the newer one is only a hint.
  const unverifiedOnly = buildCompleteCandidateCatalog([{ adapterId: "claude", models: providerModels }], [], { modelEntitlement: { claude: { "claude-fable-5-1": { status: "unverified" } } } });
  assert.equal(unverifiedOnly.find((c) => c.modelId === "claude-fable-5-1").lifecycle, "current");
});
