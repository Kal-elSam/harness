import test from "node:test";
import assert from "node:assert/strict";
import { resolveProjectRoute } from "../src/global/team/project-router.js";
import { scoredSeats } from "./helpers/synthetic-evidence.js";

// S19: a light role distributes inside each provider's light price band. Synthetic models, explicit list prices.
const NOW = Date.parse("2026-11-16T12:00:00Z");
const priced = (adapterId, modelId, price, extra = {}) => ({
  candidateKey: `${adapterId}::${modelId}`, adapterId, modelId, displayName: modelId, accessMode: "automatic", utility: 1,
  intelligenceIndex: 50, gpqa: 1, hle: 1, priceInputPerMTok: price, priceOutputPerMTok: price, ...extra
});
const alphaLight = priced("alpha", "a-light", 1);
const alphaStandard = priced("alpha", "a-standard", 3);
const alphaPremium = priced("alpha", "a-premium", 6);
const alphaTop = priced("alpha", "a-top", 20);
const betaLight = priced("beta", "b-light", 1);
const betaStandard = priced("beta", "b-standard", 3);
const betaPremium = priced("beta", "b-premium", 6);
const betaTop = priced("beta", "b-top", 20);
// Per provider: light 1, standard band 3 and 6, demanding band 20 (the priciest model is frontier and labor roles exclude it).
const full = [alphaLight, alphaStandard, alphaPremium, alphaTop, betaLight, betaStandard, betaPremium, betaTop];
const eligibility = { alpha: { ok: true }, beta: { ok: true } };
const providerCapacity = { alpha: { quotaRemainingPercent: 60 }, beta: { quotaRemainingPercent: 60 } };
const strategyFor = (role, model, extra = {}) => ({
  status: "active", profileFingerprint: "fp",
  projectTeam: [{ role, model, assignmentSource: "recommended", fallback: null, ...extra }]
});
const routeOf = (role, { pool = full, models = full, ledger = [], seat = alphaPremium, extra = {}, entry = {} } = {}) => resolveProjectRoute({
  role, strategy: strategyFor(role, seat, entry), eligibility, providerCapacity, pool, models, priceCatalog: models, teamProviders: ["alpha", "beta"],
  roleCapabilities: { [role]: { required: ["reasoning"] } }, ledger, now: NOW, ...extra
});
function simulate(role, runs, options = {}) {
  const ledger = [];
  const routes = [];
  for (let i = 0; i < runs; i++) {
    const route = routeOf(role, { ...options, ledger });
    routes.push(route);
    ledger.push({ adapterId: route.provider, modelId: route.model.modelId, status: "completed", at: NOW - 1000 });
  }
  return routes;
}
const keyOf = route => `${route.provider}/${route.model.modelId}`;

test("a light role never gets a pricier-band model while its provider has a light member, and providers keep parity", () => {
  // Both light models were just used, so the standard-band models carry the largest deficits.
  const ledger = [
    { adapterId: "alpha", modelId: "a-light", status: "completed", at: NOW - 1000 },
    { adapterId: "beta", modelId: "b-light", status: "completed", at: NOW - 1000 }
  ];
  const first = routeOf("Explorer", { ledger });
  assert.equal(first.decision, "ROUTED");
  assert.ok(["a-light", "b-light"].includes(first.model.modelId), keyOf(first));
  const routes = simulate("Explorer", 40);
  const counts = {};
  for (const route of routes) counts[keyOf(route)] = (counts[keyOf(route)] ?? 0) + 1;
  assert.deepEqual(Object.keys(counts).sort(), ["alpha/a-light", "beta/b-light"]);
  assert.equal(counts["alpha/a-light"], 20);
  assert.equal(counts["beta/b-light"], 20);
  const last = routes.at(-1);
  assert.equal(last.distribution.applied, true);
  assert.equal(last.assignmentSource, "distribution");
  assert.match(last.distribution.reason, /light price band/);
  for (const key of ["alpha/a-standard", "alpha/a-premium", "beta/b-standard", "beta/b-premium"]) {
    assert.match(last.distribution.reason, new RegExp(key));
    assert.match(last.why, new RegExp(key));
  }
});

test("a provider without a light member in the pool uses its nearest band, never its demanding model", () => {
  // Deliverer shape: alpha has no light member in the pool (standard band only); beta has light plus standard.
  const pool = [alphaStandard, alphaPremium, betaLight, betaStandard];
  const routes = simulate("Deliverer", 40, { pool, seat: alphaStandard });
  const counts = {};
  for (const route of routes) counts[keyOf(route)] = (counts[keyOf(route)] ?? 0) + 1;
  assert.deepEqual(Object.keys(counts).sort(), ["alpha/a-premium", "alpha/a-standard", "beta/b-light"]);
  assert.equal(counts["beta/b-light"], 20);
  const last = routes.at(-1);
  assert.equal(last.distribution.applied, true);
  assert.match(last.distribution.reason, /alpha has no light model in the pool; using its standard band/);
  assert.match(last.distribution.reason, /beta\/b-standard/);
});

// The expected values below are the behavior before the light-band rule, observed on the same input, plus the one sentence a rotation now adds:
// it names the approved model it replaces (the owner permits rotation inside approved policy, so the text is no longer silent about it).
test("a standard role with the same pool routes as before: no band narrowing, no band sentence", () => {
  const last = simulate("Builder", 60).at(-1);
  assert.equal(last.decision, "ROUTED");
  assert.equal(last.provider, "beta");
  assert.equal(last.model.modelId, "b-premium");
  assert.equal(last.assignmentSource, "distribution");
  assert.equal(last.why, "Builder delegates to b-premium: Role Builder: picked beta/b-premium with deficit 0.014 (target 0.167, actual 0.153, 59 runs in window). capacity policy: share follows remaining quota and reset pace; history is a soft adjustment over accepted tasks. b-premium replaces the approved a-premium for this task (distribution); it is not part of the approved project team, which changes only through reapproval. Rejected alternatives: alpha/a-top: outside band; beta/b-top: outside band.");
  assert.doesNotMatch(last.distribution.reason, /price band/);
});

test("a demanding role with the same pool routes as before: no band narrowing, no band sentence", () => {
  const last = simulate("Technical Lead", 40).at(-1);
  assert.equal(last.decision, "ROUTED");
  assert.equal(last.provider, "beta");
  assert.equal(last.model.modelId, "b-light");
  assert.equal(last.assignmentSource, "distribution");
  assert.equal(last.why, "Technical Lead delegates to b-light: Role Technical Lead: picked beta/b-light with deficit 0.013 (target 0.167, actual 0.154, 39 runs in window). capacity policy: share follows remaining quota and reset pace; history is a soft adjustment over accepted tasks. b-light replaces the approved a-premium for this task (distribution); it is not part of the approved project team, which changes only through reapproval. Rejected alternatives: alpha/a-top: outside band; beta/b-top: outside band.");
  assert.doesNotMatch(last.distribution.reason, /price band/);
});

test("an override seat keeps its own pricier-band model in the narrowed pool and rotation", () => {
  // Before the light-band rule the empty-ledger route kept alpha/a-premium (assignmentSource "override") on a deficit tie.
  // The override model now shares alpha's part with a-light by deficit, so beta/b-light leads on an empty ledger.
  const first = routeOf("Explorer", { entry: { assignmentSource: "override" } });
  assert.equal(first.decision, "ROUTED");
  assert.doesNotMatch(first.distribution.reason, /removed[^:]*alpha\/a-premium/);
  assert.match(first.distribution.reason, /removed alpha\/a-standard, beta\/b-standard, beta\/b-premium:/);
  const routes = simulate("Explorer", 40, { entry: { assignmentSource: "override" } });
  const counts = {};
  for (const route of routes) counts[keyOf(route)] = (counts[keyOf(route)] ?? 0) + 1;
  assert.deepEqual(Object.keys(counts).sort(), ["alpha/a-light", "alpha/a-premium", "beta/b-light"]);
  assert.equal(counts["beta/b-light"], 20);
  assert.equal(counts["alpha/a-premium"], 10);
});

test("the same pricier seat as a recommended model is narrowed away", () => {
  const first = routeOf("Explorer", { entry: { assignmentSource: "recommended" } });
  assert.equal(first.assignmentSource, "distribution");
  assert.equal(first.model.modelId.endsWith("light"), true);
  assert.match(first.distribution.reason, /removed alpha\/a-standard, alpha\/a-premium, beta\/b-standard, beta\/b-premium:/);
  const keys = new Set(simulate("Explorer", 20, { entry: { assignmentSource: "recommended" } }).map(keyOf));
  assert.deepEqual([...keys].sort(), ["alpha/a-light", "beta/b-light"]);
});

test("a pressure skip after narrowing names the removed candidate and keeps the routed model", () => {
  // alpha is the only provider and is under quota pressure; the route stays alpha/a-light as it was before the rule.
  const route = routeOf("Explorer", {
    pool: [alphaLight, alphaStandard], seat: alphaLight, entry: { assignmentSource: "recommended" },
    extra: { providerCapacity: { alpha: { quotaRemainingPercent: 60, quotaPaceFactor: 0.1 } }, eligibility: { alpha: { ok: true } } }
  });
  assert.equal(route.decision, "ROUTED");
  assert.equal(route.provider, "alpha");
  assert.equal(route.model.modelId, "a-light");
  assert.equal(route.assignmentSource, "recommended");
  assert.equal(route.distribution.applied, false);
  assert.match(route.distribution.reason, /^Distribution skipped: no pressure-safe candidate; quota re-route applies\. Price band narrowing removed alpha\/a-standard: a light role/);
  assert.deepEqual(route.distribution.excludedForPressure, ["alpha/a-light"]);
});

test("a manual pick still pins a light role", () => {
  const route = routeOf("Explorer", { extra: { manualPick: { adapterId: "alpha", model: "a-premium" } } });
  assert.equal(route.assignmentSource, "manual", route.why);
  assert.equal(route.model.modelId, "a-premium");
});

test("narrowing never empties the pool: without a priced catalog the pool stays as it was", () => {
  const unpriced = full.map(({ priceInputPerMTok, priceOutputPerMTok, ...rest }) => rest);
  const route = routeOf("Explorer", { pool: unpriced, models: unpriced, seat: unpriced[1] });
  assert.equal(route.decision, "ROUTED");
  assert.equal(route.distribution.applied, true);
  assert.equal(route.distribution.poolSize, 8);
  assert.doesNotMatch(route.distribution.reason, /price band/);
});

// Advisories left by the native review of the light-band distribution (T21). Both are pins on the observed behavior.
// The scored models are only the approved model and its fallback (03B: a seat has no qualification without scorer evidence). The price catalog is still
// derived from the pool: the seat and fallback rows are the ones the derivation already adds to it.
const bareRoute = (role, { pool, seat, ledger = [], entry = {} }) => resolveProjectRoute({
  role, strategy: strategyFor(role, seat, entry), eligibility, providerCapacity, pool, models: scoredSeats(strategyFor(role, seat, entry)), teamProviders: ["alpha", "beta"],
  roleCapabilities: { [role]: { required: ["reasoning"] } }, ledger, now: NOW
});
function simulateBare(role, runs, options) {
  const ledger = [];
  const routes = [];
  for (let i = 0; i < runs; i++) {
    const route = bareRoute(role, { ...options, ledger });
    routes.push(route);
    ledger.push({ adapterId: route.provider, modelId: route.model.modelId, status: "completed", at: NOW - 1000 });
  }
  return routes;
}
const countsOf = routes => {
  const counts = {};
  for (const route of routes) counts[keyOf(route)] = (counts[keyOf(route)] ?? 0) + 1;
  return counts;
};

test("without a priced catalog the bands come from the pool and the approved model", () => {
  // Neither priceCatalog nor models is given: the catalog is the pool plus the approved model and its fallback.
  const fromPool = simulateBare("Explorer", 40, { pool: full, seat: alphaPremium });
  assert.deepEqual(countsOf(fromPool), { "alpha/a-light": 20, "beta/b-light": 20 });
  const last = fromPool.at(-1);
  assert.equal(last.distribution.applied, true);
  assert.match(last.distribution.reason, /Price band narrowing removed alpha\/a-standard, alpha\/a-premium, beta\/b-standard, beta\/b-premium: a light role/);
  // The approved model prices alpha's demanding band, so a-standard is removed although the pool never held a-top.
  const fromSeat = simulateBare("Explorer", 40, { pool: [alphaLight, alphaStandard, betaLight], seat: alphaTop });
  assert.deepEqual(countsOf(fromSeat), { "alpha/a-light": 20, "beta/b-light": 20 });
  assert.match(fromSeat.at(-1).distribution.reason, /Price band narrowing removed alpha\/a-standard: a light role/);
  // The fallback prices it the same way.
  const fromFallback = simulateBare("Explorer", 40, { pool: [alphaLight, alphaStandard, betaLight], seat: alphaLight, entry: { fallback: alphaTop } });
  assert.deepEqual(countsOf(fromFallback), { "alpha/a-light": 20, "beta/b-light": 20 });
  assert.match(fromFallback.at(-1).distribution.reason, /Price band narrowing removed alpha\/a-standard: a light role/);
});

test("a pool already inside the light bands is not narrowed and a provider without prices keeps its whole pool", () => {
  const inBand = routeOf("Explorer", { pool: [alphaLight, betaLight], seat: alphaLight });
  assert.equal(inBand.distribution.applied, true);
  assert.equal(inBand.distribution.poolSize, 2);
  assert.doesNotMatch(inBand.distribution.reason, /price band/i);
  const unpricedBeta = [betaLight, betaStandard].map(({ priceInputPerMTok, priceOutputPerMTok, ...rest }) => rest);
  const pool = [alphaLight, alphaStandard, ...unpricedBeta];
  const routes = simulate("Explorer", 40, { pool, models: [alphaLight, alphaStandard, alphaPremium, alphaTop], seat: alphaStandard });
  assert.deepEqual(countsOf(routes), { "alpha/a-light": 20, "beta/b-light": 10, "beta/b-standard": 10 });
  const last = routes.at(-1);
  assert.equal(last.distribution.applied, true);
  assert.match(last.distribution.reason, /Price band narrowing removed alpha\/a-standard: a light role/);
  assert.doesNotMatch(last.distribution.reason, /beta\/b-(light|standard):/);
});
