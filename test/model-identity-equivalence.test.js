import test from "node:test";
import assert from "node:assert/strict";
import { capIdentity, createCapResolver, splitDatedId, EXPLICIT_CAP_IDENTITY } from "../src/global/intelligence/model-identity-equivalence.js";

const entry = (modelId, adapterId = "claude") => ({ adapterId, modelId });
const catalog = (ids, adapterId = "claude") => ids.map(id => entry(id, adapterId));
const same = (a, b, ids, options) => capIdentity(entry(a), catalog(ids), options) === capIdentity(entry(b), catalog(ids), options);

test("F7 identity: the shipped Claude pair is one model when both ids are in the catalog", () => {
  const ids = ["claude-haiku-4-5", "claude-haiku-4-5-20251001", "claude-haiku-5-5"];
  assert.equal(same("claude-haiku-4-5", "claude-haiku-4-5-20251001", ids), true);
  assert.equal(capIdentity(entry("claude-haiku-4-5-20251001"), catalog(ids)), "claude-haiku-4-5");
  assert.equal(capIdentity(entry("claude-haiku-4-5"), catalog(ids)), "claude-haiku-4-5");
});

test("F7 identity: an id with no date partner in the catalog keeps its own identity", () => {
  const ids = ["claude-haiku-4-5", "claude-sonnet-5-5"];
  assert.equal(capIdentity(entry("claude-haiku-4-5"), catalog(ids)), "claude-haiku-4-5");
  assert.equal(capIdentity(entry("claude-sonnet-5-5"), catalog(ids)), "claude-sonnet-5-5");
});

test("F7 identity: a dated id whose base is absent stays its own identity, and two different dates never merge by themselves", () => {
  const ids = ["claude-haiku-4-5-20251001", "claude-haiku-4-5-20260301"];
  assert.equal(capIdentity(entry(ids[0]), catalog(ids)), ids[0]);
  assert.equal(capIdentity(entry(ids[1]), catalog(ids)), ids[1]);
  assert.equal(same(ids[0], ids[1], ids), false);
});

test("F7 identity: an undated alias with several dated variants fails closed into one bucket with all of them", () => {
  const ids = ["claude-haiku-4-5", "claude-haiku-4-5-20251001", "claude-haiku-4-5-20260301"];
  for (const id of ids) assert.equal(capIdentity(entry(id), catalog(ids)), "claude-haiku-4-5");
  // Documented consequence: the alias bridges the two snapshots to each other.
  assert.equal(same(ids[1], ids[2], ids), true);
});

test("F7 identity: different real versions never merge", () => {
  for (const [a, b] of [["claude-opus-5", "claude-opus-5-5"], ["claude-haiku-4-5", "claude-haiku-5-5"], ["gpt-6-sol", "gpt-6.1-sol"],
    ["claude-opus-5-5", "claude-opus-5"], ["claude-haiku-4-5", "claude-haiku-4"]]) {
    assert.equal(same(a, b, [a, b, `${a}-20251001`, `${b}-20260101`]), false, `${a} vs ${b}`);
  }
});

test("F7 identity: only a trailing eight digit date is a date suffix", () => {
  assert.equal(splitDatedId("claude-haiku-4-5-20251001").base, "claude-haiku-4-5");
  for (const id of ["claude-haiku-4-5", "claude-opus-5-high", "claude-opus-5-max", "gpt-6-1", "x-2025100", "x-202510011", "x-2025-10-01", "20251001", "x-20251001-high"]) {
    assert.equal(splitDatedId(id), null, id);
  }
  // A shorter numeric tail is never stripped, even when the shorter id is in the catalog.
  assert.equal(same("claude-haiku-4-5", "claude-haiku-4-5-1234567", ["claude-haiku-4-5", "claude-haiku-4-5-1234567"]), false);
});

test("F7 identity: an eight digit suffix that is not a calendar date is ambiguous and fails closed toward its base", () => {
  assert.equal(splitDatedId("claude-x-99999999").wellFormed, false);
  assert.equal(same("claude-x", "claude-x-99999999", ["claude-x", "claude-x-99999999"]), true);
  assert.equal(capIdentity(entry("claude-x-99999999"), catalog(["claude-x-99999999"])), "claude-x-99999999");
});

test("F7 identity: a link needs both forms in the SAME adapter catalog", () => {
  const mixed = [entry("claude-haiku-4-5", "claude"), entry("claude-haiku-4-5-20251001", "cursor")];
  assert.notEqual(capIdentity(mixed[0], mixed), capIdentity(mixed[1], mixed));
  // Equal ids across adapters stay one identity (the cap is cross adapter).
  const cross = [entry("claude-haiku-4-5", "claude"), entry("claude-haiku-4-5", "cursor")];
  assert.equal(capIdentity(cross[0], cross), capIdentity(cross[1], cross));
});

test("F7 identity: the queried model is part of the catalog it is judged against", () => {
  const dated = entry("claude-haiku-4-5-20251001");
  assert.equal(capIdentity(entry("claude-haiku-4-5"), [dated]), "claude-haiku-4-5");
  assert.equal(capIdentity(dated, [dated, entry("claude-haiku-4-5")]), "claude-haiku-4-5");
});

test("F7 identity: the result never depends on catalog order, and adding ids only grows buckets", () => {
  const ids = ["claude-haiku-4-5-20260301", "claude-haiku-4-5", "claude-opus-5-5", "claude-haiku-4-5-20251001"];
  const forward = createCapResolver(catalog(ids));
  const backward = createCapResolver(catalog([...ids].reverse()));
  for (const id of ids) assert.equal(forward.keyOf(entry(id)), backward.keyOf(entry(id)), id);
});

test("F7 identity: the explicit contract is empty by default and links what the catalog cannot prove", () => {
  assert.deepEqual([...EXPLICIT_CAP_IDENTITY], []);
  const ids = ["vendor-a-latest", "vendor-a-2026-snap"];
  assert.equal(same(ids[0], ids[1], ids), false);
  assert.equal(same(ids[0], ids[1], ids, { explicit: [[ids[0], ids[1]]] }), true);
  // A contract still never links a different version.
  assert.equal(same(ids[0], "vendor-b", [...ids, "vendor-b"], { explicit: [[ids[0], ids[1]]] }), false);
});

test("F7 identity: a caller family function (effort suffixes) is honored", () => {
  const familyOf = item => item.modelId.replace(/-(high|max)$/, "");
  const ids = ["m-4-5", "m-4-5-20251001-high"];
  assert.equal(capIdentity(entry(ids[1]), catalog(ids), { familyOf }), "m-4-5");
});
