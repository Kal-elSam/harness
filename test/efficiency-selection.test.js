import test from "node:test";
import assert from "node:assert/strict";
import { roleTradeoffWeights } from "../src/global/intelligence/role-demand.js";
import { buildAiTeam } from "../src/global/intelligence/model-intelligence.js";
import { HEALTHY, NEARLY_EXHAUSTED_CLAUDE, eligibility, builderWorld, builderEntry, evaluatedOf, row } from "./helpers/builder-quality-spec-world.js";

// Owner decision D1 (2026-12-07, odd/tasks/kairo-runtime-mvp.md L113) replaces S25's Builder exception: aptitude sets the
// quality floor, efficiency chooses among the eligible candidates, for the Builder as for every other role, from the
// first launch. D2 (L114): no automatic reservation of frontier models by tier; choice is by utility above the floors.

test("D1: the Builder weights follow the role volume and the quota pressure like every other role", () => {
  const healthy = builderEntry(builderWorld(), HEALTHY);
  const pressed = builderEntry(builderWorld(), NEARLY_EXHAUSTED_CLAUDE);
  assert.deepEqual(evaluatedOf(healthy, "strong").tradeoffWeights, roleTradeoffWeights("Builder", null, 0));
  assert.deepEqual(evaluatedOf(pressed, "strong").tradeoffWeights, roleTradeoffWeights("Builder", null, evaluatedOf(pressed, "strong").pressureShift));
  assert.notDeepEqual(evaluatedOf(pressed, "strong").tradeoffWeights, evaluatedOf(healthy, "strong").tradeoffWeights);
  // The same rule as a light role: pressure moves the weights toward cost.
  assert.ok(evaluatedOf(pressed, "strong").tradeoffWeights.cost > evaluatedOf(healthy, "strong").tradeoffWeights.cost);
});

test("D1: at healthy quota a qualified efficient model wins the Builder over stronger, pricier ones", () => {
  // strong .80 (4/20), other .70 (3/15), mid .64 (2/10): every one clears the .55 Builder floor.
  const entry = builderEntry(builderWorld(), HEALTHY);
  assert.equal(entry.primary.modelId, "mid");
  assert.match(entry.reason, /meets the role quality floor/);
  assert.match(entry.reason, /lowest quota-adjusted cost per accepted task/);
  assert.match(entry.reason, /strong \(quality 0\.800/);
});

test("D1: the quality floor still binds the efficient choice (a cheaper model below the floor never wins)", () => {
  const rows = [...builderWorld(), row("claude", "cheap-below-floor", 40, .1, .5)];
  const entry = builderEntry(rows, HEALTHY);
  assert.notEqual(entry.primary.modelId, "cheap-below-floor");
  assert.equal(entry.primary.modelId, "mid");
});

test("D2: a demanding role seats a qualified non-top-band model when its utility is higher", () => {
  // One provider, three price levels: frontier (demanding band), mid (standard band), cheap (light band, below the floor).
  // frontier and mid have the same measured quality; mid costs a fraction of frontier.
  const rows = [row("codex", "frontier", 80, 10, 50), row("codex", "mid-band", 80, 2, 10), row("codex", "cheap", 40, .1, .5)];
  const entry = buildAiTeam(rows, { codex: { ok: true } }, null, { Reviewer: { required: ["reasoning"] } },
    { providerCapacity: { codex: HEALTHY.codex }, teamProviders: ["codex"] })[0];
  assert.equal(entry.primary.modelId, "mid-band");
  const frontier = evaluatedOf(entry, "frontier");
  assert.ok(frontier, "the frontier model was evaluated");
  assert.notEqual(frontier.blockedBy, "outside_band");
});

test("D2 (unchanged): a demanding role still takes the frontier model when its quality lead is worth its cost", () => {
  const rows = [row("codex", "frontier", 90, 3, 15), row("codex", "mid-band", 70, 2, 10), row("codex", "cheap", 40, .1, .5)];
  const entry = buildAiTeam(rows, { codex: { ok: true } }, null, { Reviewer: { required: ["reasoning"] } },
    { providerCapacity: { codex: HEALTHY.codex }, teamProviders: ["codex"] })[0];
  assert.equal(entry.primary.modelId, "frontier");
});

test("D1 (unchanged for other roles): the Explorer keeps its pressure-shifted weights", () => {
  const pick = providerCapacity => buildAiTeam(builderWorld(), eligibility, null, { Explorer: { required: ["reasoning"] } }, { providerCapacity })[0];
  assert.deepEqual(evaluatedOf(pick(HEALTHY), "strong").tradeoffWeights, roleTradeoffWeights("Explorer", null, 0));
});
