import test from "node:test";
import assert from "node:assert/strict";
import { roleTradeoffWeights } from "../src/global/intelligence/role-demand.js";
import { buildAiTeam } from "../src/global/intelligence/model-intelligence.js";
import { resolveProjectRoute } from "../src/global/team/project-router.js";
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
  assert.match(entry.reason, /role trade-off of quality and quota-adjusted cost/);
  assert.match(entry.reason, /strong \(quality 0\.800/);
});

test("Review correction: the Builder reason reports the quota-adjusted cost it ranks on", () => {
  // Healthy quota at pace 1: the quota-adjusted cost is the price divided by the pace: mid 2+10, other 3+15, strong 4+20.
  const entry = builderEntry(builderWorld(), HEALTHY);
  assert.match(entry.reason, /quality 0\.640 meets the role quality floor; .*\(quota-adjusted cost 12, per-task cost unreported;/);
  assert.match(entry.reason, /strong \(quality 0\.800, quota-adjusted cost 24, per-task cost unreported,/);
  assert.match(entry.reason, /other \(quality 0\.700, quota-adjusted cost 18, per-task cost unreported,/);
  assert.equal(entry.selection.quotaAdjustedCost["claude::mid"], 12);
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

test("H2: a near-equivalent band witness never lets the band re-score into a pricier model that is not cost-equivalent", () => {
  // Scored once across the whole eligible pool, sol (.800, price 2) wins. neutral (.799, price 2.05, the claude demanding band)
  // is its near-equivalent; astra (.815, price 10, the codex demanding band) is not cost-equivalent and never wins.
  const rows = [row("codex", "astra", 81.5, 10, 50), row("codex", "sol", 80, 2, 10), row("codex", "lower", 60, 1, 5),
    row("claude", "neutral", 79.9, 2.05, 10.25), row("claude", "c-lower", 60, 1, 5)];
  const entry = buildAiTeam(rows, eligibility, null, { Reviewer: { required: ["reasoning"] } },
    { providerCapacity: HEALTHY, teamProviders: ["codex", "claude"] })[0];
  assert.notEqual(entry.primary.modelId, "astra");
  // The band only breaks the individual near-tie between sol and neutral.
  assert.equal(entry.primary.modelId, "neutral");
});

test("D1 (unchanged for other roles): the Explorer keeps its pressure-shifted weights", () => {
  const pick = providerCapacity => buildAiTeam(builderWorld(), eligibility, null, { Explorer: { required: ["reasoning"] } }, { providerCapacity })[0];
  assert.deepEqual(evaluatedOf(pick(HEALTHY), "strong").tradeoffWeights, roleTradeoffWeights("Explorer", null, 0));
});

// Review correction (2026-12-07): rotation and hysteresis in the router use the same comparable quota-adjusted profile.
const ROUTE_NOW = Date.parse("2026-11-19T12:00:00Z");
const routeModel = (adapterId, modelId, price, extra = {}) => ({ candidateKey: `${adapterId}::${modelId}`, adapterId, modelId, displayName: modelId,
  accessMode: "automatic", utility: 1, intelligenceIndex: 50, gpqa: 1, hle: 1, priceInputPerMTok: price, priceOutputPerMTok: price, ...extra });
const routeOnce = (role, pool, seat, { capacity = {}, ledger = [] } = {}) => resolveProjectRoute({ role,
  strategy: { status: "active", profileFingerprint: "fp", projectTeam: [{ role, model: seat, assignmentSource: "recommended" }] },
  eligibility: { alpha: { ok: true }, beta: { ok: true }, gamma: { ok: true } }, providerCapacity: capacity, pool, models: pool, priceCatalog: pool,
  teamProviders: ["alpha", "beta", "gamma"], roleCapabilities: { [role]: { required: ["reasoning"] } }, ledger, now: ROUTE_NOW });
const launched = (role, route, at) => ({ role, adapterId: route.model.adapterId, modelId: route.model.modelId, status: "completed", at });

test("B1: with every quota unknown, the first launch keeps the cheaper approved model over a 10x pricier equal-fit peer", () => {
  const cheap = routeModel("alpha", "cheap", 1), sibling = routeModel("alpha", "cheap-2", 1), pricey = routeModel("beta", "pricey", 10);
  const route = routeOnce("Builder", [cheap, sibling, pricey], cheap);
  assert.equal(route.model.modelId, "cheap");
  assert.notEqual(route.assignmentSource, "distribution");
  // Owner precision (2026-12-07): the arbitrary C4 rotation is removed; with no capacity signal distribution is skipped.
  assert.equal(route.distribution, undefined);
});

test("H1: rotation never routes a cached pool member that no longer clears the role's current floor", () => {
  const strong = routeModel("alpha", "strong", 1), weak = routeModel("beta", "weak", 1, { intelligenceIndex: 20, gpqa: .2, hle: .2 });
  const route = routeOnce("Technical Lead", [strong, weak], strong, { capacity: { alpha: { quotaRemainingPercent: 60 }, beta: { quotaRemainingPercent: 60 } },
    ledger: [{ role: "Technical Lead", adapterId: "alpha", modelId: "strong", status: "completed", at: ROUTE_NOW - 3_600_000 }] });
  assert.equal(route.model.modelId, "strong");
  assert.deepEqual(route.distribution?.excludedBelowFloor, ["beta/weak"]);
});

test("S23 (unchanged): peers of equal cost still rotate across providers with known quota", () => {
  const a = routeModel("alpha", "a", 1), b = routeModel("beta", "b", 1);
  const capacity = { alpha: { quotaRemainingPercent: 60 }, beta: { quotaRemainingPercent: 60 } };
  const ledger = [];
  const picks = [];
  for (let i = 0; i < 4; i++) {
    const route = routeOnce("Builder", [a, b], a, { capacity, ledger: [...ledger] });
    picks.push(route.model.modelId);
    ledger.push(launched("Builder", route, ROUTE_NOW - 1000 * (10 - i)));
  }
  assert.deepEqual(new Set(picks), new Set(["a", "b"]));
});

test("H1a: hysteresis never retains a cached incumbent that fails the role's current floor (stale utility is no qualification)", () => {
  const strong = routeModel("alpha", "strong", 1), weak = routeModel("beta", "weak", 1, { intelligenceIndex: 20, gpqa: .2, hle: .2 });
  // The Technical Lead last ran on weak (the current assignment); the approved seat is strong.
  const route = routeOnce("Technical Lead", [strong, weak], strong, { capacity: { alpha: { quotaRemainingPercent: 60 }, beta: { quotaRemainingPercent: 60 } },
    ledger: [{ role: "Technical Lead", adapterId: "beta", modelId: "weak", status: "completed", at: ROUTE_NOW - 3_600_000 }] });
  assert.equal(route.model.modelId, "strong");
  assert.notEqual(route.assignmentSource, "hysteresis");
  assert.equal((route.hysteresis ?? route.trace?.hysteresis)?.notRetained?.reason, "below_current_floor");
});

test("H1b: a cached peer absent from the evaluated models is rechecked by the scorer; below the floor it never rotates in", () => {
  const strong = routeModel("alpha", "strong", 1), weak = routeModel("beta", "weak", 1, { intelligenceIndex: 20, gpqa: .2, hle: .2 });
  const capacity = { alpha: { quotaRemainingPercent: 60 }, beta: { quotaRemainingPercent: 60 } };
  const route = resolveProjectRoute({ role: "Technical Lead",
    strategy: { status: "active", profileFingerprint: "fp", projectTeam: [{ role: "Technical Lead", model: strong, assignmentSource: "recommended" }] },
    eligibility: { alpha: { ok: true }, beta: { ok: true } }, providerCapacity: capacity, pool: [strong, weak], models: [strong], priceCatalog: [strong, weak],
    teamProviders: ["alpha", "beta"], roleCapabilities: { "Technical Lead": { required: ["reasoning"] } },
    ledger: [{ role: "Technical Lead", adapterId: "alpha", modelId: "strong", status: "completed", at: ROUTE_NOW - 3_600_000 }], now: ROUTE_NOW });
  assert.equal(route.model.modelId, "strong");
  assert.deepEqual(route.distribution?.excludedBelowFloor, ["beta/weak"]);
});

test("M1: hysteresis does not keep a same-band equal-fit incumbent that costs 10x the re-evaluated pick", () => {
  const cheap = routeModel("alpha", "cheap", 1), pricey = routeModel("beta", "pricey", 10);
  const route = resolveProjectRoute({ role: "Builder",
    strategy: { status: "active", profileFingerprint: "fp", projectTeam: [{ role: "Builder", model: cheap, assignmentSource: "recommended" }] },
    eligibility: { alpha: { ok: true }, beta: { ok: true } }, providerCapacity: {}, models: [cheap, pricey], priceCatalog: [cheap, pricey],
    teamProviders: ["alpha", "beta"], roleCapabilities: { Builder: { required: ["reasoning"] } },
    ledger: [{ role: "Builder", adapterId: "beta", modelId: "pricey", status: "completed", at: ROUTE_NOW - 3_600_000 }], now: ROUTE_NOW });
  assert.equal(route.model.modelId, "cheap");
  assert.notEqual(route.assignmentSource, "hysteresis");
  assert.equal(route.hysteresis?.yielded?.reason ?? route.trace?.hysteresis?.yielded?.reason, "utility_beyond_near_equivalence_band");
});

