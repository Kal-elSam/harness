import test from "node:test";
import assert from "node:assert/strict";
import { buildSnapshot } from "../src/global/catalog/contract.js";
import { diffSnapshots, hasChanges, REMOVAL_CONSECUTIVE_MISSES } from "../src/global/catalog/diff.js";

let tick = 0;
function snap(models, { sourceId = "claude-merged" } = {}) {
  tick += 1;
  return buildSnapshot({
    provider: "claude", adapter: "claude-discovery", sourceId,
    fetchedAt: new Date(Date.UTC(2026, 10, 18, 0, tick)).toISOString(), adapterVersion: "1", models
  });
}
const doc = (id, extra = {}) => ({ id, existence: "documented", ...extra });
const hint = (id, extra = {}) => ({ id, existence: "hint", idDerived: true, ...extra });

test("the first snapshot is an initial baseline: everything added, nothing to re-evaluate", () => {
  const diff = diffSnapshots(snap([doc("claude-opus-5-5")]), []);
  assert.equal(diff.initial, true);
  assert.deepEqual(diff.added, ["claude-opus-5-5"]);
  assert.equal(hasChanges(diff), false);
});

test("added ids are reported once against the previous snapshot", () => {
  const previous = snap([doc("claude-opus-5-5")]);
  const current = snap([doc("claude-opus-5-5"), doc("claude-sonnet-5-5")]);
  const diff = diffSnapshots(current, [previous]);
  assert.deepEqual(diff.added, ["claude-sonnet-5-5"]);
  assert.deepEqual(diff.removed, []);
  assert.equal(diff.initial, false);
  assert.equal(diff.fromDigest, previous.digest);
  assert.equal(diff.toDigest, current.digest);
  assert.equal(hasChanges(diff), true);
});

test("removed needs two consecutive snapshots of the same source lacking the id", () => {
  assert.equal(REMOVAL_CONSECUTIVE_MISSES, 2);
  const full = snap([doc("claude-opus-5-5"), doc("claude-opus-4-7")]);
  const firstMiss = snap([doc("claude-opus-5-5")]);
  const secondMiss = snap([doc("claude-opus-5-5")]);
  assert.deepEqual(diffSnapshots(firstMiss, [full, full]).removed, []);
  assert.deepEqual(diffSnapshots(secondMiss, [firstMiss, full]).removed, ["claude-opus-4-7"]);
  // reported once: the third miss does not repeat it
  assert.deepEqual(diffSnapshots(snap([doc("claude-opus-5-5")]), [secondMiss, firstMiss, full]).removed, []);
});

test("a single miss followed by a return is neither removed nor added again", () => {
  const full = snap([doc("claude-opus-5-5"), doc("claude-opus-4-7")]);
  const miss = snap([doc("claude-opus-5-5")]);
  const back = snap([doc("claude-opus-5-5"), doc("claude-opus-4-7")]);
  const diff = diffSnapshots(back, [miss, full]);
  assert.deepEqual(diff.removed, []);
  assert.deepEqual(diff.added, []);
});

test("removal is never derived across different sources", () => {
  const other = snap([doc("claude-opus-5-5"), doc("claude-opus-4-7")], { sourceId: "other-source" });
  const missA = snap([doc("claude-opus-5-5")]);
  const missB = snap([doc("claude-opus-5-5")]);
  assert.deepEqual(diffSnapshots(missB, [missA, other]).removed, []);
});

test("a hint source disappearing never reports removed", () => {
  const withHint = snap([doc("claude-opus-5-5"), hint("claude-fable-5-2")]);
  const without = snap([doc("claude-opus-5-5")]);
  assert.deepEqual(diffSnapshots(without, [without, withHint]).removed, []);
});

test("accessChanged and aliasChanged are keyed by canonical id", () => {
  const previous = snap([doc("claude-opus-5-5", { access: "unverified", aliases: ["opus"] })]);
  const current = snap([doc("claude-opus-5-5", { access: "allowed", aliases: ["opus", "opus-latest"] })]);
  const diff = diffSnapshots(current, [previous]);
  assert.deepEqual(diff.accessChanged, [{ id: "claude-opus-5-5", from: "unverified", to: "allowed" }]);
  assert.deepEqual(diff.aliasChanged, [{ id: "claude-opus-5-5", added: ["opus-latest"], removed: [] }]);
});

test("newerGenerationDetected reuses lineage resolution for a hint newer than the known generation", () => {
  const previous = snap([doc("claude-fable-5-1", { family: "fable", generation: 5.1 }), doc("claude-opus-5-5")]);
  const current = snap([doc("claude-fable-5-1"), doc("claude-opus-5-5"), hint("claude-fable-5-2")]);
  const diff = diffSnapshots(current, [previous]);
  assert.deepEqual(diff.newerGenerationDetected, [
    { lineageKey: "claude-fable", from: 5.1, to: 5.2, ids: ["claude-fable-5-2"] }
  ]);
});

test("a brand new family is added but is not a newer generation", () => {
  const previous = snap([doc("claude-opus-5-5")]);
  const current = snap([doc("claude-opus-5-5"), hint("claude-fable-5-2")]);
  assert.deepEqual(diffSnapshots(current, [previous]).newerGenerationDetected, []);
});

test("coverageChanged compares per-existence counts", () => {
  const previous = snap([doc("claude-opus-5-5")]);
  const current = snap([doc("claude-opus-5-5"), hint("claude-fable-5-2")]);
  assert.deepEqual(diffSnapshots(current, [previous]).coverageChanged, {
    from: { total: 1, hint: 0, documented: 1, observed: 0 },
    to: { total: 2, hint: 1, documented: 1, observed: 0 }
  });
  assert.equal(diffSnapshots(previous, [previous]).coverageChanged, null);
});

test("an unchanged snapshot reports no changes", () => {
  const a = snap([doc("claude-opus-5-5")]);
  const b = snap([doc("claude-opus-5-5")]);
  assert.equal(hasChanges(diffSnapshots(b, [a])), false);
});
