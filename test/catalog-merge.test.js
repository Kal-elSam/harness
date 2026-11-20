import test from "node:test";
import assert from "node:assert/strict";
import { buildCompleteCandidateCatalog } from "../src/global/intelligence/model-candidate-catalog.js";
import { readClaudeModels } from "../src/global/observability/claude-models.js";
import { IDENTITY_CONSISTENT, buildSnapshot } from "../src/global/catalog/contract.js";
import { IDENTITY_REASONS } from "../src/global/intelligence/role-aptitude-evidence.js";
import { OBSERVED_AT_FUTURE_TOLERANCE_MS, buildCatalogView, mergeCatalogSources } from "../src/global/catalog/merge.js";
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

const FP = "0123456789abcdef0123456789abcdef";
const ACCOUNT = { accountFingerprint: FP, subscriptionType: "max" };
const runRefs = (id, at, extra = {}, only = ["stream_init", "modelUsage"]) => only.map((source) => ({
  source, slug: id, fetchedAt: iso(at), runRef: "run_1", requestedId: id, accountFingerprint: FP, subscriptionType: "max",
  identityStatus: "client_reported_consistent", ...extra
}));
const observedOf = (id, refs, extra = {}) => [{ id, existence: "observed", evidenceRefs: refs, ...extra }];
const ID = "claude-opus-5-5";
const merge = (observed, extra = {}) => byId(mergeCatalogSources({ observed, accountBinding: ACCOUNT, nowMs: NOW, ...extra }), ID);

test("the identity word is the strict multi-source vocabulary of the aptitude evidence", () => {
  assert.equal(IDENTITY_CONSISTENT, "client_reported_consistent");
  assert.ok(IDENTITY_REASONS.includes(IDENTITY_CONSISTENT));
  assert.ok(IDENTITY_REASONS.includes("alias_requested"));
});

test("a verified observation grants access as observed_verified, still client-reported with attestation none", () => {
  const entry = merge(observedOf(ID, runRefs(ID, NOW - HOUR)));
  assert.equal(entry.access, "allowed");
  assert.equal(entry.launchable, true);
  assert.deepEqual(entry.observation, { source: "client", attestation: "none", grant: "observed_verified" });
  assert.ok(entry.evidenceRefs.every((r) => r.verified === true));
  const view = byId(buildCatalogView([entry], { nowMs: NOW }).models, ID);
  assert.equal(view.access, "allowed");
  assert.equal(view.observation.grant, "observed_verified");
});

test("each failing condition keeps the observation as non-granting evidence with a reason code", () => {
  const cases = [
    ["alias_requested", observedOf(ID, runRefs(ID, NOW - HOUR, { requestedId: "opus", identityStatus: "alias_requested" }))],
    ["account_unbound", observedOf(ID, runRefs(ID, NOW - HOUR, { accountFingerprint: undefined }))],
    ["account_mismatch", observedOf(ID, runRefs(ID, NOW - HOUR, { accountFingerprint: "f".repeat(32) }))],
    ["account_mismatch", observedOf(ID, runRefs(ID, NOW - HOUR, { subscriptionType: "pro" }))],
    ["identity_unconfirmed", observedOf(ID, runRefs(ID, NOW - HOUR, {}, ["stream_init"]))],
    ["identity_unconfirmed", observedOf(ID, runRefs(ID, NOW - HOUR, { identityStatus: "no_model_usage" }))],
    ["identity_unconfirmed", observedOf(ID, runRefs(ID, NOW - HOUR, { identityStatus: undefined }))],
    ["provenance_missing", observedOf(ID, runRefs(ID, NOW - HOUR, { runRef: undefined }))],
    ["provenance_missing", observedOf(ID, runRefs(ID, NOW - HOUR).map((r) => ({ ...r, fetchedAt: null })))],
    ["provenance_missing", observedOf(ID, runRefs(ID, NOW + 2 * HOUR))],
    ["stale", observedOf(ID, runRefs(ID, NOW - 8 * 24 * HOUR))]
  ];
  for (const [reason, observed] of cases) {
    const entry = merge(observed);
    assert.equal(entry.existence, "observed", reason);
    assert.equal(entry.access, "unverified", `${reason}: must not grant access`);
    assert.equal(entry.launchable, false, reason);
    assert.equal(entry.observation.grant, "none", reason);
    assert.equal(entry.observation.attestation, "none", reason);
    assert.ok(entry.observation.reasons.includes(reason), `${reason} in ${JSON.stringify(entry.observation.reasons)}`);
    assert.ok(entry.evidenceRefs.every((r) => r.verified === false), reason);
  }
  // Two runs that do not match each other are not one multi-source identity.
  const split = merge(observedOf(ID, [...runRefs(ID, NOW - HOUR, {}, ["stream_init"]), ...runRefs(ID, NOW - HOUR, { runRef: "run_2" }, ["modelUsage"])]));
  assert.equal(split.access, "unverified");
  assert.ok(split.observation.reasons.includes("identity_unconfirmed"));
});

test("no account binding in the merge means no observation ever grants access", () => {
  const models = mergeCatalogSources({ observed: observedOf(ID, runRefs(ID, NOW - HOUR)), nowMs: NOW });
  const entry = byId(models, ID);
  assert.equal(entry.access, "unverified");
  assert.deepEqual(entry.observation.reasons, ["account_unbound"]);
  const unidentifiable = merge(observedOf(ID, runRefs(ID, NOW - HOUR)), { accountBinding: { accountFingerprint: null, subscriptionType: "max" } });
  assert.equal(unidentifiable.access, "unverified");
});

test("an owner_consent family is never made launchable by an observation", () => {
  const fable = "claude-fable-5-1";
  const entry = byId(mergeCatalogSources({ observed: observedOf(fable, runRefs(fable, NOW - HOUR), { family: "fable", probePolicy: "owner_consent" }), accountBinding: ACCOUNT, nowMs: NOW }), fable);
  assert.equal(entry.access, "unverified");
  assert.equal(entry.launchable, false);
  assert.equal(entry.probePolicy, "owner_consent");
  assert.ok(entry.observation.reasons.includes("owner_consent"));
  // The family policy applies even when the observed entry did not carry it.
  const bare = byId(mergeCatalogSources({ observed: observedOf(fable, runRefs(fable, NOW - HOUR)), accountBinding: ACCOUNT, nowMs: NOW }), fable);
  assert.equal(bare.access, "unverified");
  assert.ok(bare.observation.reasons.includes("owner_consent"));
});

test("a map entry still wins over an observation: denied always, otherwise the newer one", () => {
  const observed = observedOf(ID, runRefs(ID, NOW - 2 * HOUR));
  const denied = merge(observed, { accessMap: { [ID]: { access: "denied", fetchedAt: iso(NOW - 3 * HOUR) } } });
  assert.equal(denied.access, "denied", "a denied entry wins even over a newer verified observation");
  assert.equal(denied.launchable, false);
  assert.deepEqual(denied.observation.reasons, ["access_map_wins"]);
  assert.ok(denied.evidenceRefs.filter((r) => r.source !== "entitlement").every((r) => r.verified === false));
  const timeout = merge(observedOf(ID, runRefs(ID, NOW - 5 * 60_000)), { accessMap: { [ID]: { access: "probe_timeout", fetchedAt: iso(NOW - 10 * 60_000) } } });
  assert.equal(timeout.access, "probe_timeout", "a live probe_timeout entry wins even over a newer verified observation");
  const newerMap = merge(observed, { accessMap: { [ID]: { access: "allowed", fetchedAt: iso(NOW - HOUR) } } });
  assert.equal(newerMap.access, "allowed");
  assert.equal(newerMap.observation.grant, "none", "access comes from the map, not the observation");
  assert.ok(newerMap.observation.reasons.includes("access_map_wins"));
  const olderMap = merge(observed, { accessMap: { [ID]: { access: "stale", fetchedAt: iso(NOW - 3 * HOUR) } } });
  assert.equal(olderMap.access, "allowed", "a verified observation newer than an older non-denying map entry grants access");
  assert.equal(olderMap.observation.grant, "observed_verified");
  const undated = merge(observed, { accessMap: { [ID]: { access: "unverified", fetchedAt: null } } });
  assert.equal(undated.access, "unverified", "an undated map entry is the explicit statement");
});

test("a non-granting observation never dates or extends map access", () => {
  const map = { [ID]: { access: "allowed", fetchedAt: iso(NOW - 6 * 24 * HOUR) } };
  const entry = merge(observedOf(ID, runRefs(ID, NOW - HOUR, { accountFingerprint: undefined })), { accessMap: map });
  assert.equal(entry.access, "allowed");
  assert.equal(entry.observation.grant, "none");
  const later = Date.parse(entry.evidenceRefs.find((r) => r.source === "entitlement").fetchedAt) + ACCESS_ALLOWED_TTL_MS + HOUR;
  assert.equal(applyEntryTtl(entry, later).access, "stale", "the unbound run must not keep the 7-day access alive");
});

test("observation provenance and the observation field round-trip through a snapshot without changing old ones", () => {
  const entry = merge(observedOf(ID, runRefs(ID, NOW - HOUR, { accountFingerprint: undefined })));
  const snapshot = buildSnapshot({ provider: "claude", adapter: "claude-discovery", sourceId: "claude-merged", fetchedAt: iso(NOW), adapterVersion: "1", models: [entry] });
  assert.deepEqual(snapshot.models[0].observation, entry.observation);
  assert.equal(snapshot.models[0].evidenceRefs[0].runRef, "run_1");
  // Entries without the additive field keep their exact shape and digest.
  const plain = buildSnapshot({ provider: "claude", adapter: "claude-discovery", sourceId: "claude-merged", fetchedAt: iso(NOW), adapterVersion: "1", models: [{ id: ID, existence: "documented" }] });
  assert.equal("observation" in plain.models[0], false);
  assert.equal(plain.models[0].evidenceRefs.length, 0);
});

test("a snapshot written under the old rule loads, and its allowed access still expires by TTL", () => {
  const old = buildSnapshot({
    provider: "claude", adapter: "claude-discovery", sourceId: "claude-merged", fetchedAt: iso(NOW - 10 * 24 * HOUR), adapterVersion: "1",
    models: [{ id: ID, existence: "observed", access: "allowed", evidenceRefs: [{ source: "modelUsage", slug: ID, fetchedAt: iso(NOW - 10 * 24 * HOUR) }] }]
  });
  assert.equal(byId(buildCatalogView(old.models, { nowMs: NOW }).models, ID).access, "stale");
  // Re-merged, the carried run is re-judged under the new rule and does not stay allowed.
  const remerged = byId(mergeCatalogSources({ previous: old, accountBinding: ACCOUNT, nowMs: NOW }), ID);
  assert.equal(remerged.existence, "observed");
  assert.equal(remerged.access, "unverified");
});

test("observed existence never expires: it is carried forward as non-granting evidence", () => {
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
  assert.equal(entry.access, "unverified", "a carried run is not promoted to access");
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

test("a host-observed stream_init ref with an alias and no account fingerprint leaves access unverified", () => {
  // The host reports the id behind its own alias ("opus"). Nothing ties that observation to this account, so it is an existence fact, not access proof.
  const observed = [{ id: "claude-opus-5-5", existence: "observed", aliases: ["opus"],
    evidenceRefs: [{ source: "stream_init", slug: "claude-opus-5-5", fetchedAt: iso(NOW - HOUR) }] }];
  const models = mergeCatalogSources({ observed, nowMs: NOW });
  const opus = byId(models, "claude-opus-5-5");
  assert.equal(opus.existence, "observed");
  assert.equal(opus.access, "unverified", "an observed id without an account fingerprint must not become allowed");
  assert.equal(opus.launchable, false);
  const view = buildCatalogView(models, { nowMs: NOW });
  assert.equal(byId(view.models, "claude-opus-5-5").access, "unverified");
});

// ---- T15 follow-ups: the owner_consent guarantee fails closed, whatever the id looks like ----
const grantsFor = (id, extra = {}, observedExtra = {}) => byId(mergeCatalogSources({ observed: observedOf(id, runRefs(id, NOW - HOUR), observedExtra), accountBinding: ACCOUNT, nowMs: NOW, ...extra }), id);

test("a Fable id of any shape resolves to owner_consent and is never granted by an observation, even when the lineage parser cannot read it", () => {
  for (const id of ["claude-fable-latest", "claude-fable-preview", "claude-fable", "claude-fable-5.2", "claude-fable-5-5-beta", "claude-fable-5-1", "claude-fable-5-1-20261101"]) {
    const entry = grantsFor(id);
    assert.equal(entry.access, "unverified", `${id}: must not grant access`);
    assert.equal(entry.launchable, false, id);
    assert.equal(entry.probePolicy, "owner_consent", id);
    assert.ok(entry.observation.reasons.includes("owner_consent"), `${id}: ${JSON.stringify(entry.observation?.reasons)}`);
    const view = byId(buildCatalogView([entry], { nowMs: NOW }).models, id);
    assert.equal(view.probePolicy, "owner_consent", `${id}: the read view says it too`);
  }
  // A family named by the entry itself counts as well; a non-Fable id keeps granting when every condition holds.
  const named = grantsFor("claude-mystery-9", {}, { family: "fable" });
  assert.equal(named.access, "unverified");
  assert.equal(grantsFor(ID).access, "allowed");
});

test("an observation whose id is itself an alias or marker never grants, even when the requested id equals it", () => {
  for (const id of ["opus", "sonnet", "claude-opus-latest"]) {
    const entry = grantsFor(id);
    assert.equal(entry.access, "unverified", id);
    assert.ok(entry.observation.reasons.includes("alias_requested"), `${id}: ${JSON.stringify(entry.observation?.reasons)}`);
  }
});

test("a missing subscription type on both the run and the account is not a match", () => {
  const both = grantsFor(ID, { accountBinding: { accountFingerprint: FP, subscriptionType: null } }, {});
  assert.equal(byId(mergeCatalogSources({ observed: observedOf(ID, runRefs(ID, NOW - HOUR, { subscriptionType: null })), accountBinding: { accountFingerprint: FP, subscriptionType: null }, nowMs: NOW }), ID).access, "unverified");
  assert.equal(both.access, "unverified", "the run says max but the account has none: no match either");
  const missingOnRun = byId(mergeCatalogSources({ observed: observedOf(ID, runRefs(ID, NOW - HOUR, { subscriptionType: undefined })), accountBinding: ACCOUNT, nowMs: NOW }), ID);
  assert.equal(missingOnRun.access, "unverified");
});

test("an observation dated ahead of the clock is accepted only within the named skew tolerance", () => {
  assert.equal(OBSERVED_AT_FUTURE_TOLERANCE_MS, 60 * 1000);
  assert.equal(merge(observedOf(ID, runRefs(ID, NOW + OBSERVED_AT_FUTURE_TOLERANCE_MS))).access, "allowed");
  const ahead = merge(observedOf(ID, runRefs(ID, NOW + OBSERVED_AT_FUTURE_TOLERANCE_MS + 1000)));
  assert.equal(ahead.access, "unverified");
  assert.ok(ahead.observation.reasons.includes("provenance_missing"));
  assert.equal(merge(observedOf(ID, runRefs(ID, NOW + 4 * 60 * 1000))).access, "unverified", "four minutes ahead is no longer accepted");
});
