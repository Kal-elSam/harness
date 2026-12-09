import test from "node:test";
import assert from "node:assert/strict";
import {
  ACCESS, CATALOG_SNAPSHOT_SCHEMA, DISCOVERY_STATE, EXISTENCE,
  buildSnapshot, computeDigest, discoveryState, normalizeModelEntry, normalizeSnapshot
} from "../src/global/catalog/contract.js";

const base = { id: "claude-fable-5-2", family: "fable", generation: 5.2 };

test("a hint entry is never launchable, whatever access it claims", () => {
  const entry = normalizeModelEntry({ ...base, existence: "hint", access: "allowed", launchable: true });
  assert.equal(entry.existence, EXISTENCE.HINT);
  assert.equal(entry.launchable, false);
});

test("documented without verified access is not launchable; verified access makes it launchable", () => {
  assert.equal(normalizeModelEntry({ ...base, existence: "documented", access: "unverified" }).launchable, false);
  assert.equal(normalizeModelEntry({ ...base, existence: "documented", access: "denied" }).launchable, false);
  assert.equal(normalizeModelEntry({ ...base, existence: "documented", access: "stale" }).launchable, false);
  assert.equal(normalizeModelEntry({ ...base, existence: "documented", access: "allowed" }).launchable, true);
  assert.equal(normalizeModelEntry({ ...base, existence: "observed", access: "allowed" }).launchable, true);
});

test("unknown existence and access values fall back to the safe ones", () => {
  const entry = normalizeModelEntry({ ...base, existence: "weird", access: "granted" });
  assert.equal(entry.existence, "hint");
  assert.equal(entry.access, "unverified");
});

test("discoveryState is derived from existence and access, never stored", () => {
  const state = (existence, access) => discoveryState({ existence, access });
  assert.equal(state("hint", "unverified"), DISCOVERY_STATE.DISCOVERED);
  assert.equal(state("documented", "unverified"), DISCOVERY_STATE.LISTED);
  assert.equal(state("observed", "unverified"), DISCOVERY_STATE.LISTED);
  assert.equal(state("documented", "allowed"), DISCOVERY_STATE.ACCESS_VERIFIED);
  assert.equal(state("documented", "denied"), DISCOVERY_STATE.ACCESS_DENIED);
  assert.equal(state("documented", "probe_timeout"), DISCOVERY_STATE.PROBE_TIMEOUT);
  assert.equal(state("observed", "stale"), DISCOVERY_STATE.STALE);
  assert.equal(Object.hasOwn(normalizeModelEntry({ ...base, existence: "hint" }), "discoveryState"), false);
  assert.deepEqual(Object.values(ACCESS).sort(), ["allowed", "denied", "probe_timeout", "stale", "unverified"]);
});

test("evidenceRefs keep only source, slug and fetchedAt; benchmark numbers and extras are dropped", () => {
  const entry = normalizeModelEntry({
    ...base,
    evidenceRefs: [{ source: "artificial-analysis", slug: "claude-fable-5-2-high", fetchedAt: "2026-11-18T00:00:00.000Z", intelligenceIndex: 77, score: 1 }]
  });
  assert.deepEqual(entry.evidenceRefs, [{ source: "artificial-analysis", slug: "claude-fable-5-2-high", fetchedAt: "2026-11-18T00:00:00.000Z" }]);
});

test("emails and secret-looking strings are never persisted", () => {
  const entry = normalizeModelEntry({
    ...base,
    displayName: "owner@example.com",
    evidenceRefs: [
      { source: "entitlement", slug: "me@example.com", fetchedAt: null },
      { source: "entitlement", slug: "sk-ant-abcdefghijklmnop1234", fetchedAt: null },
      { source: "entitlement", slug: "claude-fable-5-2", fetchedAt: null }
    ],
    aliases: ["Bearer abcdef123456", "fable"]
  });
  assert.equal(entry.displayName, undefined);
  assert.deepEqual(entry.evidenceRefs, [{ source: "entitlement", slug: "claude-fable-5-2", fetchedAt: null }]);
  assert.deepEqual(entry.aliases, ["fable"]);
  assert.equal(normalizeModelEntry({ id: "someone@example.com" }), null);
  assert.equal(normalizeModelEntry({ id: "" }), null);
  assert.equal(normalizeModelEntry(null), null);
});

test("capabilities keep booleans and safe strings only (no numbers)", () => {
  const entry = normalizeModelEntry({ ...base, capabilities: { thinking: true, efforts: ["low", "high"], score: 12, nested: { a: 1 } } });
  assert.deepEqual(entry.capabilities, { efforts: ["low", "high"], thinking: true });
});

test("digest is deterministic, order independent and ignores timestamps", () => {
  const a = { ...base, existence: "documented", evidenceRefs: [{ source: "documented", slug: "claude-fable-5-2", fetchedAt: "2026-11-18T00:00:00.000Z" }] };
  const b = { id: "claude-opus-5-5", family: "opus", generation: 5.5, existence: "documented" };
  const one = computeDigest([a, b].map(normalizeModelEntry));
  const two = computeDigest([b, { ...a, evidenceRefs: [{ ...a.evidenceRefs[0], fetchedAt: "2027-01-01T00:00:00.000Z" }] }].map(normalizeModelEntry));
  assert.equal(one, two);
  assert.match(one, /^[0-9a-f]{64}$/);
  const changed = computeDigest([{ ...a, access: "allowed" }, b].map(normalizeModelEntry));
  assert.notEqual(one, changed);
});

test("buildSnapshot normalizes, sorts by id and stamps the schema and digest", () => {
  const snapshot = buildSnapshot({
    provider: "claude", adapter: "claude-discovery", sourceId: "claude-merged",
    fetchedAt: "2026-11-18T10:00:00.000Z", adapterVersion: "1", cliVersion: "2.5.0",
    models: [{ id: "claude-sonnet-5-5", existence: "documented" }, { id: "claude-opus-5-5", existence: "documented" }, { id: "claude-opus-5-5", existence: "documented" }]
  });
  assert.equal(snapshot.schema, CATALOG_SNAPSHOT_SCHEMA);
  assert.deepEqual(snapshot.models.map((m) => m.id), ["claude-opus-5-5", "claude-sonnet-5-5"]);
  assert.equal(snapshot.digest, computeDigest(snapshot.models));
  assert.equal(snapshot.cliVersion, "2.5.0");
  assert.throws(() => buildSnapshot({ provider: "../x", adapter: "a", sourceId: "s", fetchedAt: "2026-11-18T10:00:00.000Z", adapterVersion: "1", models: [] }));
});

test("normalizeSnapshot rejects a wrong schema, a bad timestamp and a tampered digest", () => {
  const good = buildSnapshot({
    provider: "claude", adapter: "claude-discovery", sourceId: "claude-merged",
    fetchedAt: "2026-11-18T10:00:00.000Z", adapterVersion: "1", models: [{ id: "claude-opus-5-5", existence: "documented" }]
  });
  assert.deepEqual(normalizeSnapshot(JSON.parse(JSON.stringify(good))), good);
  assert.equal(normalizeSnapshot({ ...good, schema: "other/v1" }), null);
  assert.equal(normalizeSnapshot({ ...good, fetchedAt: "yesterday" }), null);
  assert.equal(normalizeSnapshot({ ...good, digest: "0".repeat(64) }), null);
  assert.equal(normalizeSnapshot({ ...good, models: "nope" }), null);
  assert.equal(normalizeSnapshot(null), null);
});
