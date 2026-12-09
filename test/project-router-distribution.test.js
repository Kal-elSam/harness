import test from "node:test";
import assert from "node:assert/strict";
import { resolveProjectRoute } from "./helpers/claude-access.js";
import { EVIDENCE } from "./helpers/synthetic-evidence.js";

const NOW = Date.parse("2026-10-22T12:00:00Z");
// Every fixture row carries benchmark evidence the real scorer qualifies (03B: an approved seat is not a qualified model).
const model = (adapterId, modelId, extra = {}) => ({
  candidateKey: `${adapterId}::${modelId}`, adapterId, modelId, displayName: modelId, accessMode: "automatic", utility: 1, ...EVIDENCE.qualified, ...extra
});
const approved = model("codex", "gpt-a", { utility: 3 });
const pool = [approved, model("claude", "claude-haiku-1-1", { utility: 2 }), model("claude", "claude-opus-1-2"), model("opencode-go", "go-a")];
const eligibility = { codex: { ok: true }, claude: { ok: true }, "opencode-go": { ok: true } };
const capacity = { codex: { quotaRemainingPercent: 50 }, claude: { quotaRemainingPercent: 30 }, "opencode-go": { quotaRemainingPercent: 20 } };
const strategy = { status: "active", profileFingerprint: "fp", projectTeam: [{ role: "Builder", model: approved, assignmentSource: "recommended", fallback: pool[1] }] };
// The providers this fixture declares as authorized (03B: a route without teamProviders is limited by the central default, claude and codex).
const teamProviders = ["codex", "claude", "opencode-go"];
const base = { role: "Builder", strategy, eligibility, providerCapacity: capacity, teamProviders, models: pool };

function simulate(runs, extra = {}) {
  const ledger = [];
  const counts = {};
  for (let i = 0; i < runs; i++) {
    const route = resolveProjectRoute({ ...base, pool, ledger, now: NOW, ...extra });
    const k = `${route.provider}/${route.model.modelId}`;
    counts[k] = (counts[k] ?? 0) + 1;
    ledger.push({ adapterId: route.provider, modelId: route.model.modelId, status: "completed", at: NOW - 1000 });
  }
  return counts;
}

test("every qualified model of every provider receives work, providers share by remaining quota", () => {
  const counts = simulate(200);
  assert.deepEqual(Object.keys(counts).sort(), ["claude/claude-haiku-1-1", "claude/claude-opus-1-2", "codex/gpt-a", "opencode-go/go-a"]);
  // Capacity 50/30/20 (S23): codex 0.5, claude 0.3 over two models (0.15 each), opencode-go 0.2.
  // The old equal split gave 1/3, 1/6 (each claude model) and 1/3.
  assert.ok(Math.abs(counts["codex/gpt-a"] / 200 - 0.5) < 0.03, JSON.stringify(counts));
  assert.ok(Math.abs(counts["claude/claude-haiku-1-1"] / 200 - 0.15) < 0.03, JSON.stringify(counts));
  assert.ok(Math.abs(counts["claude/claude-opus-1-2"] / 200 - 0.15) < 0.03, JSON.stringify(counts));
  assert.ok(Math.abs(counts["opencode-go/go-a"] / 200 - 0.2) < 0.03, JSON.stringify(counts));
});

test("distribution explanation is added without removing existing fields", () => {
  const route = resolveProjectRoute({ ...base, pool, ledger: [], now: NOW });
  const today = resolveProjectRoute(base);
  for (const key of Object.keys(today)) assert.ok(key in route, key);
  assert.equal(route.distribution.applied, true);
  assert.equal(route.distribution.poolSize, 4);
  // Capacity share of codex (50 of 50+30+20); the old equal split gave 1/3.
  assert.ok(Math.abs(route.distribution.targets["codex/gpt-a"] - 0.5) < 1e-9);
  assert.ok("actuals" in route.distribution && "deficits" in route.distribution);
  assert.match(route.distribution.reason, /picked/);
  assert.equal(route.decision, "ROUTED");
});

test("non-entitled, ineligible or manual pool members are never chosen despite a large deficit", () => {
  const modelEntitlement = { claude: { "claude-haiku-1-1": { status: "denied" }, "claude-opus-1-2": { status: "unverified" } } };
  const manual = model("cursor", "manual-m", { accessMode: "manual" });
  const counts = simulate(60, {
    pool: [...pool, manual, model("gone", "g-1")], modelEntitlement,
    teamProviders: [...teamProviders, "cursor", "gone"],
    eligibility: { ...eligibility, cursor: { ok: true } }
  });
  assert.deepEqual(Object.keys(counts).sort(), ["codex/gpt-a", "opencode-go/go-a"]);
});

test("pool of one and absent pool/ledger keep today's result byte for byte", () => {
  const today = resolveProjectRoute(base);
  assert.deepEqual(resolveProjectRoute({ ...base, pool: [approved], ledger: [], now: NOW }), today);
  assert.deepEqual(resolveProjectRoute({ ...base, pool: undefined, ledger: undefined }), today);
  assert.equal(JSON.stringify(resolveProjectRoute({ ...base, pool: [], ledger: [] })), JSON.stringify(today));
});

test("a distribution error keeps today's result and states the reason", () => {
  const route = resolveProjectRoute({ ...base, pool: [approved, null, { adapterId: "x" }], ledger: "not-a-list" });
  assert.equal(route.decision, "ROUTED");
  assert.equal(route.model.modelId, "gpt-a");
  assert.equal(route.distribution.applied, false);
  assert.match(route.distribution.reason, /ledger/i);
});

test("distribution excludes a pressured alternative despite its larger deficit", () => {
  const providerCapacity = {
    codex: { quotaRemainingPercent: 80, quotaPaceFactor: 1 },
    claude: { quotaRemainingPercent: 90, quotaPaceFactor: 0.4 }
  };
  const route = resolveProjectRoute({
    ...base, providerCapacity, pool: pool.slice(0, 2), now: NOW,
    ledger: [{ adapterId: "codex", modelId: approved.modelId, status: "completed", at: NOW - 1000 }]
  });
  assert.equal(route.decision, "ROUTED");
  assert.equal(route.provider, "codex");
  assert.equal(route.model.modelId, approved.modelId);
  assert.equal(route.distribution.applied, true);
  assert.deepEqual(route.distribution.excludedForPressure, ["claude/claude-haiku-1-1"]);
  assert.match(route.why, /excluded.*claude\/claude-haiku-1-1.*pressure/i);
});

test("a pressured approved provider is excluded and the safe providers share by remaining quota and pace", () => {
  const candidates = [approved, pool[1], pool[3]].map(m => ({
    // S3: Explorer is labor; II 100 would be frontier. II stays under the cutoff (54.5) with the level in gpqa/hle.
    ...m, intelligenceIndex: 50, gpqa: 1, hle: 1, priceInputPerMTok: 1, priceOutputPerMTok: 1
  }));
  // Safe providers: claude 80 x pace 1, opencode-go 80 or 40 x pace 1. Codex (20 x 0.4) is pressured and excluded, so it is never over-served.
  // Expected claude share 80/160 = 0.5 and 80/120 = 2/3; the old equal split gave 0.5 in both.
  for (const [openCodeRemaining, claudeShare] of [[80, 0.5], [40, 2 / 3]]) {
    const providerCapacity = {
      codex: { quotaRemainingPercent: 20, quotaPaceFactor: 0.4 },
      claude: { quotaRemainingPercent: 80, quotaPaceFactor: 1 },
      "opencode-go": { quotaRemainingPercent: openCodeRemaining, quotaPaceFactor: 1 }
    };
    const ledger = [];
    const counts = { claude: 0, "opencode-go": 0 };
    let lastRoute;
    for (let i = 0; i < 60; i++) {
      const route = resolveProjectRoute({
        ...base, role: "Explorer",
        strategy: { ...strategy, projectTeam: [{ ...strategy.projectTeam[0], role: "Explorer", model: candidates[0] }] },
        roleCapabilities: { Explorer: { required: ["reasoning"] } },
        pool: candidates, models: candidates, providerCapacity, ledger, now: NOW
      });
      assert.equal(route.decision, "ROUTED");
      assert.notEqual(route.provider, "codex");
      counts[route.provider]++;
      ledger.push({ adapterId: route.provider, modelId: route.model.modelId, status: "completed", at: NOW - 1000 });
      lastRoute = route;
    }
    assert.ok(Math.abs(counts.claude / 60 - claudeShare) < 0.03, JSON.stringify(counts));
    assert.ok(Math.abs(counts["opencode-go"] / 60 - (1 - claudeShare)) < 0.03, JSON.stringify(counts));
    assert.equal(lastRoute.distribution.applied, true);
    assert.deepEqual(lastRoute.distribution.excludedForPressure, ["codex/gpt-a"]);
    assert.match(lastRoute.why, /excluded.*codex\/gpt-a.*pressure/i);
  }
});

test("no pressure-safe candidate preserves the pre-change quota reroute result", () => {
  const providerCapacity = {
    codex: { quotaRemainingPercent: 20, quotaPaceFactor: 0.4 },
    claude: { quotaRemainingPercent: 90, quotaPaceFactor: 0.4 },
    "opencode-go": { quotaRemainingPercent: 0, quotaPaceFactor: 1 }
  };
  const options = { ...base, providerCapacity, models: pool };
  const before = resolveProjectRoute(options);
  const { distribution, ...route } = resolveProjectRoute({ ...options, pool, ledger: [], now: NOW });
  // S6: the per-candidate rejection trace (and its why suffix) depends on whether a pool is supplied; the routing decision itself must be unchanged.
  const decision = ({ rejections, why, ...rest }) => rest;
  assert.deepEqual(decision(route), decision(before));
  assert.equal(route.rerouted, false);
  assert.equal(distribution.applied, false);
  assert.deepEqual(distribution.excludedForPressure, pool.map(m => `${m.adapterId}/${m.modelId}`));
  assert.match(distribution.reason, /no pressure-safe candidate/i);
});

const admissionCapacity = (resetDelay = 900000) => Object.fromEntries(['codex', 'claude'].map(provider => [provider, {
  quotaRemainingPercent: provider === 'codex' ? 18 : 80,
  quotaWindows: [{ kind: '5h', remainingPercent: provider === 'codex' ? 18 : 80, resetsAt: NOW + resetDelay },
    { kind: 'weekly', remainingPercent: 90, resetsAt: NOW + 86400000 }]
}]));
const admissionSamples = [{ provider: 'codex', window: '5h', timestamp: NOW - 1000, remainingPercent: 18, resetsAt: NOW + 900000 }];
// Observed Codex Builder history (stage 02 Unit 2): three isolated runs costing `points` each in earlier window instances, so the
// per-task estimate comes from observed deltas (provider-tier level, 3 samples), never from a constant.
const codexHistory = (points = 30) => {
  const ledger = [], samples = [];
  for (let i = 0; i < 3; i++) {
    const start = NOW - (10 - i) * 3600000, reset = start + 3600000;
    ledger.push({ adapterId: 'codex', modelId: 'gpt-a', role: 'Builder', at: start, endAt: start + 60000, status: 'completed' });
    samples.push({ provider: 'codex', window: '5h', timestamp: start - 1000, remainingPercent: 100, resetsAt: reset },
      { provider: 'codex', window: '5h', timestamp: start + 61000, remainingPercent: 100 - points, resetsAt: reset });
  }
  return { ledger, samples: [...samples, ...admissionSamples] };
};

test('admission rejects 18% Codex for a Builder whose observed history costs 30 and chooses admitted close-quality Claude', () => {
  const candidates = [approved, model('claude', 'claude-haiku-1-1', { utility: 2.99 })];
  const route = resolveProjectRoute({ ...base, pool: candidates, ...codexHistory(30), providerCapacity: admissionCapacity(), now: NOW });
  assert.equal(route.provider, 'claude');
  assert.equal(route.admission.candidates[0].admitted, false);
  assert.equal(route.admission.decision, 'admitted');
  assert.match(route.why, /codex\/gpt-a: Rejected: 5h 18% left cannot cover 30% task cost \(estimate: provider-tier, 3 samples\)/);
});
test('admission routes an admitted band peer instead of waiting for a higher-scored peer', () => {
  const route = resolveProjectRoute({ ...base, pool: pool.slice(0, 2), ledger: [], samples: admissionSamples, providerCapacity: admissionCapacity(), now: NOW });
  assert.equal(route.decision, 'ROUTED');
  assert.equal(route.provider, 'claude');
  assert.equal(route.admission.waitUntil, null);
});
test('no admitted candidate waits, never falls through legacy pressure rerouting', () => {
  const providerCapacity = admissionCapacity();
  providerCapacity.claude.quotaWindows[0].remainingPercent = 0;
  // The full catalog stays scored. The third candidate (opencode-go) is made inadmissible with the existing provider eligibility gate, so it is no admitted alternative and the wait is proved in its presence.
  const route = resolveProjectRoute({ ...base, pool: pool.slice(0, 2), models: pool, eligibility: { ...eligibility, "opencode-go": { ok: false, reason: "not eligible for this scenario" } }, ...codexHistory(30), providerCapacity, now: NOW });
  assert.equal(route.provider, null);
  assert.equal(route.admission.waitUntil, NOW + 900000);
});
test('light role fits 18%; absent samples or ledger leaves old route byte-equivalent', () => {
  const args = { ...base, pool: [approved], ledger: [], providerCapacity: admissionCapacity(), now: NOW };
  const explorer = { ...strategy, projectTeam: [{ ...strategy.projectTeam[0], role: 'Explorer' }] };
  assert.equal(resolveProjectRoute({ ...args, role: 'Explorer', strategy: explorer, samples: admissionSamples }).admission.candidates[0].admitted, true);
  assert.deepEqual(resolveProjectRoute({ ...args, samples: [] }), resolveProjectRoute(args));
  const { ledger, ...noLedger } = args;
  assert.deepEqual(resolveProjectRoute({ ...noLedger, samples: admissionSamples }), resolveProjectRoute(noLedger));
});

test('distribution may choose any admitted band peer', () => {
  const candidates = [approved, model('claude', 'claude-haiku-1-3', { utility: 2.99 }), model('claude', 'claude-opus-1-4', { utility: 1 })];
  const ledger = [{ adapterId: 'claude', modelId: 'claude-haiku-1-3', role: 'Builder', status: 'completed', at: NOW - 1000 }];
  const route = resolveProjectRoute({ ...base, pool: candidates, ledger, samples: admissionSamples, providerCapacity: admissionCapacity(), now: NOW });
  assert.equal(route.model.modelId, 'claude-opus-1-4');
});
 test('distribution may retain an admitted approved band peer', () => {
  const low = model('claude', 'claude-haiku-1-5', { utility: 1 });
  const high = model('codex', 'best-waiting', { utility: 3 });
  const close = model('claude', 'claude-opus-1-6', { utility: 2.99 });
  const s = { ...strategy, projectTeam: [{ role: 'Builder', model: low, assignmentSource: 'recommended' }] };
  const r = resolveProjectRoute({ ...base, strategy: s, pool: [low, high, close], models: [low, high, close], ledger: [], samples: admissionSamples, providerCapacity: admissionCapacity(), now: NOW });
  assert.equal(r.admission.decision, 'admitted');
  // Deficit tie on an empty ledger: the admitted approved model wins over a higher-utility peer.
  assert.equal(r.model.modelId, 'claude-haiku-1-5', JSON.stringify(r));
  assert.equal(r.admission.candidates.find(candidate => candidate.modelId === r.model.modelId).admitted, true);
});

test("an approved model outside the role's pool is replaced by the best pool member", () => {
  const opus = model("claude", "opus", { utility: 5 });
  const cheap = [model("claude", "haiku", { utility: 2 }), model("codex", "luna", { utility: 1 })];
  const route = resolveProjectRoute({ role: "Test Runner", eligibility, providerCapacity: capacity, pool: [cheap[0]], models: [opus, ...cheap], ledger: [], now: NOW,
    strategy: { status: "active", profileFingerprint: "fp", projectTeam: [{ role: "Test Runner", model: opus, assignmentSource: "recommended" }] } });
  assert.equal(route.model.modelId, "haiku");
  assert.equal(route.assignmentSource, "tier-band");
  const rotated = resolveProjectRoute({ role: "Test Runner", eligibility, providerCapacity: capacity, pool: cheap, models: [opus, ...cheap], ledger: [], now: NOW,
    strategy: { status: "active", profileFingerprint: "fp", projectTeam: [{ role: "Test Runner", model: opus, assignmentSource: "recommended" }] } });
  assert.ok(["haiku", "luna"].includes(rotated.model.modelId));
});

// Real Codex bands: Luna light, Sol and Terra standard, Astra demanding.
const bandPeers = (role, ...models) => ({ ...base, role, strategy: { ...strategy, projectTeam: [{ role, model: models[0], assignmentSource: 'recommended' }] }, pool: models, models });
const codexOnly = { codex: { ok: true } };

test('standard band peers Sol and Terra share a role by model identity', () => {
  const sol = model('codex', 'gpt-6.1-sol', { utility: 3 }), terra = model('codex', 'gpt-5.6-terra', { utility: 2 });
  const args = { ...bandPeers('Planner', sol, terra), eligibility: codexOnly, providerCapacity: { codex: { quotaRemainingPercent: 50 } }, now: NOW };
  const first = resolveProjectRoute({ ...args, ledger: [] });
  assert.equal(first.model.modelId, 'gpt-6.1-sol');
  const ledger = [{ adapterId: 'codex', modelId: 'gpt-6.1-sol', role: 'Planner', status: 'completed', at: NOW - 1000 }];
  assert.equal(resolveProjectRoute({ ...args, ledger }).model.modelId, 'gpt-5.6-terra');
  const counts = {};
  const runs = [];
  for (let i = 0; i < 40; i++) {
    const route = resolveProjectRoute({ ...args, ledger: runs });
    counts[route.model.modelId] = (counts[route.model.modelId] ?? 0) + 1;
    runs.push({ adapterId: 'codex', modelId: route.model.modelId, status: 'completed', at: NOW - 1000 });
  }
  assert.deepEqual(counts, { 'gpt-6.1-sol': 20, 'gpt-5.6-terra': 20 });
});

test('a demanding role pool of Astra alone still routes to Astra', () => {
  const astra = model('codex', 'gpt-6-astra', { utility: 3 });
  const route = resolveProjectRoute({ ...bandPeers('Architect', astra), eligibility: codexOnly, providerCapacity: { codex: { quotaRemainingPercent: 50 } }, now: NOW, ledger: [] });
  assert.equal(route.model.modelId, 'gpt-6-astra');
});

test('light roles on Luna keep routing to Luna', () => {
  const luna = model('codex', 'gpt-6-luna', { utility: 1 });
  for (const role of ['Explorer', 'Test Runner']) {
    const route = resolveProjectRoute({ ...bandPeers(role, luna), eligibility: codexOnly, providerCapacity: { codex: { quotaRemainingPercent: 50 } }, now: NOW, ledger: [] });
    assert.equal(route.model.modelId, 'gpt-6-luna');
    assert.equal(route.decision, 'ROUTED');
  }
});
