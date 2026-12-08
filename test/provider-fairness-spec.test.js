import test from "node:test";
import assert from "node:assert/strict";
import { providerTargetShares } from "../src/global/intelligence/provider-balance.js";
import { TECHNICAL_ROLES } from "../src/global/intelligence/model-intelligence.js";
import { buildProjectStrategy } from "../src/global/team/project-strategy.js";
import { ROLE_REGISTRY } from "../src/global/intelligence/role-registry.js";
import { appendLaunchRecord, appendOutcomeRecord, readModelDistribution, readOutcomeRecords, readRunningLaunches } from "../src/global/team/launch-ledger.js";
import { fairRows, fairRow, quota, team, seatCounts, providerOf, candidate, ledgerRun, repeat, pickFor, pickCapacity, ledgerWorld, builderRun, open } from "./helpers/provider-fairness-spec-world.js";

// S23 (evidence-standard-team, T29): specification of capacity-aware provider fairness.
// Part A pins what the code does today (characterization, must pass).
// Part B states the desired behavior: cases that this surface can satisfy are real tests (T35, capacity policy of
// model-distribution.js, opt-in with policy "capacity"); the others stay todo with the reason they cannot pass yet.
// Sources (path:line): team balance src/global/intelligence/provider-balance.js:6-30; per-task
// distribution src/global/intelligence/model-distribution.js:35-46; provider technical cap
// model-intelligence.js:676,925; model role cap model-intelligence.js:1397,924.

test("S23 today: team formation splits seats by quota share, not equally (observed 4/2, 2/4, 4/2, 0/5)", () => {
  assert.deepEqual(seatCounts(team(fairRows(), quota(80, 80))), { codex: 4, claude: 2 });
  assert.deepEqual(seatCounts(team(fairRows(), quota(20, 90))), { claude: 4, codex: 2 });
  // L126: 5/1 became 4/2: codex holds two models and the hard cap of two roles per model limits it to four seats.
  assert.deepEqual(seatCounts(team(fairRows(), quota(90, 20))), { codex: 4, claude: 2 });
  const exhausted = team(fairRows(), quota(0, 90));
  assert.deepEqual(seatCounts(exhausted), { claude: 5 });
  assert.equal(providerOf(exhausted, "Reviewer"), null);
});

test("S23 today: provider target share is remaining fraction times pace, normalized; unknown and exhausted get none", () => {
  const shares = capacities => Object.fromEntries(providerTargetShares(["codex", "claude"], capacities));
  const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} vs ${expected}`);
  near(shares(quota(20, 90)).codex, 20 / 110);
  near(shares(quota(20, 90)).claude, 90 / 110);
  near(shares(quota(50, 50)).codex, .5);
  near(shares(quota(50, 50, 1, 4)).claude, .8);
  assert.deepEqual(shares(quota(0, 90)), { codex: 0, claude: 1 });
  assert.deepEqual(shares({ claude: quota(1, 90).claude }), { codex: 0, claude: 1 });
});

test("S23 today: the per-task distribution target is a fixed equal split whatever the quota", () => {
  const candidates = [candidate("claude", "s"), candidate("codex", "g")];
  for (const providerCapacity of [quota(20, 90), quota(80, 80), quota(5, 95)]) {
    assert.deepEqual(pickFor({ candidates, providerCapacity }).targets, { "claude/s": .5, "codex/g": .5 });
  }
});

test("S23 today: per-task history is deficit driven and counts attempts of any status except failed", () => {
  const candidates = [candidate("codex", "g"), candidate("claude", "s")];
  const skewed = repeat(5, () => ledgerRun("claude", "s"));
  // Claude holds far more quota, yet five Claude runs send the next task to Codex.
  assert.equal(pickFor({ candidates, providerCapacity: quota(10, 90), ledger: skewed }).pick.adapterId, "codex");
  const mixed = [ledgerRun("codex", "g"), ledgerRun("codex", "g", "pending"), ledgerRun("claude", "s"), ledgerRun("claude", "s", "failed")];
  const { actuals } = pickFor({ candidates, providerCapacity: quota(50, 50), ledger: mixed });
  assert.ok(Math.abs(actuals["codex/g"] - 2 / 3) < 1e-9 && Math.abs(actuals["claude/s"] - 1 / 3) < 1e-9, JSON.stringify(actuals));
});

test("S23 today: security and eligibility outrank quota (the ineligible leader is reported but the seat goes to the eligible fallback)", () => {
  const built = team(fairRows(), quota(90, 20), { codex: { ok: false }, claude: { ok: true } });
  const builder = built.find(entry => entry.role === "Builder");
  assert.equal(builder.primary.adapterId, "codex");
  assert.match(builder.reason, /temporarily unavailable \(not eligible\)/);
  assert.equal(builder.seat.adapterId, "claude");
  // Owner decision 2026-12-07 (independence ladder): the only eligible provider also seats the Reviewer, on a different model than the
  // Builder's seat (alternative independence, never the Builder's own model); it never lands on the ineligible provider.
  assert.deepEqual(seatCounts(built), { claude: 6 });
  const reviewer = built.find(entry => entry.role === "Reviewer");
  assert.equal(reviewer.seat.adapterId, "claude");
  assert.notEqual(reviewer.seat.modelId, builder.seat.modelId);
  assert.match(reviewer.reason, /Independence level: alternative/);
});

test("S23 today: Builder-Reviewer independence outranks quota share (Reviewer lands on the lower-quota provider)", () => {
  const built = team(fairRows(), quota(20, 90));
  assert.equal(providerOf(built, "Builder"), "claude");
  assert.equal(providerOf(built, "Reviewer"), "codex");
});

test("S23 today: quota changes and an unavailable provider are honored only by recomputing the team on demand", () => {
  const before = seatCounts(team(fairRows(), quota(90, 20)));
  const after = seatCounts(team(fairRows(), quota(20, 90)));
  assert.notDeepEqual(before, after);
  // Owner decision 2026-12-07 (independence ladder): the sixth seat is the Reviewer, a different model of the one eligible provider.
  assert.deepEqual(seatCounts(team(fairRows(), quota(90, 20), { codex: { ok: false }, claude: { ok: true } })), { claude: 6 });
});

test("S23 today: balancing never sacrifices a demanding floor (a weak high-quota provider gets no Reviewer)", () => {
  // L126: three qualified codex rows, so the hard cap of two roles per model leaves room for all five seats the weak provider cannot take.
  const weak = [...fairRows().slice(0, 2), fairRow("codex", "cheap-c", 50, .01), { ...fairRow("claude", "claude-haiku-6-4", 54, 10), gpqa: null, hle: null }];
  const built = team(weak, quota(20, 90));
  // Owner decision 2026-12-07 (independence ladder): the weak high-quota provider still gets no Reviewer; a different model of the
  // Builder's provider, above the floor, takes the seat (alternative independence, never the Builder's own model).
  const reviewer = built.find(entry => entry.role === "Reviewer");
  assert.equal(reviewer.seat.adapterId, "codex");
  assert.notEqual(reviewer.seat.modelId, built.find(entry => entry.role === "Builder").seat.modelId);
  assert.match(reviewer.reason, /Independence level: alternative/);
  for (const role of ["Architect", "Debugger (fix)"]) assert.equal(providerOf(built, role), "codex");
});

// Root cause (T35): the cap is a soft limit. Test Runner's pool is cost-restricted to the cheap codex models, all blocked
// by provider_cap (codex already holds Explorer, Reviewer and Architect); the wider search is disabled while quota balancing
// is on (fullRanked is null), so assignOneRole repeats the leader with reasonKind "only-adequate-concentration"
// (model-intelligence.js, assignOneRole). A single-provider team relies on this, so the cap can never be made hard.
test("S23 today: the provider technical cap (3) is soft, codex holds 4 of 6 because the cost-restricted light seat repeats its blocked leader", () => {
  const many = [..."123456"].map(n => fairRow("codex", `c${n}`, 50, .01)).concat(fairRow("claude", "cl1", 49, 10), fairRow("claude", "cl2", 49, 10));
  const built = team(many, quota(80, 80));
  const technical = provider => built.filter(entry => entry.seat?.adapterId === provider && TECHNICAL_ROLES.includes(entry.role)).length;
  assert.deepEqual([technical("codex"), technical("claude")], [4, 2]);
});

const registry = { registry: { ...ROLE_REGISTRY, "Test Author": { ...ROLE_REGISTRY["Test Designer"] }, "Docs Writer": { ...ROLE_REGISTRY.Documenter }, Analyst: { ...ROLE_REGISTRY.Architect } } };
const poolRow = (modelId, score, adapterId = "codex") => ({ adapterId, modelId, intelligenceIndex: Math.min(score, 54.4), codingIndex: score,
  gpqa: score / 100, hle: score / 100, priceInputPerMTok: 1, priceOutputPerMTok: 1, accessMode: "automatic" });
test("S23 today: the strict model role cap holds across providers (six roles, three qualified models, at most two each)", () => {
  const models = [poolRow("best", 90), poolRow("second", 80), poolRow("third", 75)];
  const names = ["Explorer", "Architect", "Debugger (fix)", "Test Author", "Docs Writer", "Refactorer"];
  const strategy = buildProjectStrategy({ fingerprint: "fair", roleRequirements: names.map(role => ({ role, capabilities: ["reasoning", "coding"] })) },
    { roleCatalog: registry, scoredAll: models, teamProviders: ["codex"], eligibility: open, orchestrator: { source: "host", model: models[0] } }, { model: models[0] });
  const usage = strategy.projectTeam.reduce((out, entry) => ({ ...out, [entry.model.modelId]: (out[entry.model.modelId] ?? 0) + 1 }), {});
  assert.equal(strategy.projectTeam.length, 6);
  assert.ok(Math.max(...Object.values(usage)) <= 2, JSON.stringify(usage));
});

test("S23 today: the ledger keeps attempts, failure reasons and running executions, with no consumption", async t => {
  const { home, project, deps, tick } = await ledgerWorld(t);
  await appendLaunchRecord(home, project, builderRun, deps);
  assert.equal((await readRunningLaunches(home, project, deps)).running.length, 1);
  tick(1000);
  await appendOutcomeRecord(home, project, { ...builderRun, status: "failed", reason: "timeout" }, deps);
  await appendLaunchRecord(home, project, builderRun, deps);
  tick(1000);
  await appendOutcomeRecord(home, project, { ...builderRun, status: "completed", result: "pass" }, deps);
  const outcomes = await readOutcomeRecords(home, project);
  assert.deepEqual(outcomes.map(row => [row.status, row.reason ?? null]), [["failed", "timeout"], ["completed", null]]);
  assert.deepEqual((await readRunningLaunches(home, project, deps)).running, []);
  // Two attempts for one accepted task are reported as two launches.
  assert.equal((await readModelDistribution(home, project, deps)).last7Days[0].launches, 2);
});

// ---- Part B: desired behavior (todo). Each body runs once; the outcome today is recorded in the task log.

test("S23 desired (1): fairness is not equal seat counts or an equal split of work", () => {
  // Team formation already gives unequal seats; the per-task split must follow capacity too.
  assert.notDeepEqual(seatCounts(team(fairRows(), quota(20, 90))), { codex: 3, claude: 3 });
  const targets = pickCapacity({ candidates: [candidate("claude", "s"), candidate("codex", "g")], providerCapacity: quota(20, 90) }).targets;
  assert.ok(targets["claude/s"] > targets["codex/g"], JSON.stringify(targets));
});

test("S23 desired (2): no fixed percentages; realized work share tracks usable capacity", () => {
  const candidates = [candidate("claude", "s"), candidate("codex", "g")];
  const ledger = [];
  for (let i = 0; i < 100; i++) {
    const { pick } = pickCapacity({ candidates, providerCapacity: quota(20, 90), ledger });
    ledger.push(ledgerRun(pick.adapterId, pick.modelId));
  }
  const claude = ledger.filter(run => run.adapterId === "claude").length / ledger.length;
  assert.ok(claude > .7 && claude < .9, `claude share ${claude} (capacity share 0.82, fixed split 0.50)`);
});

test("S23 desired (3a): security and permission policy first (ineligible provider never seated, whatever its quota)", () => {
  const built = team(fairRows(), quota(10, 90), { codex: { ok: true }, claude: { ok: false } });
  assert.equal(seatCounts(built).claude, undefined);
  const flipped = team(fairRows(), quota(90, 20), { codex: { ok: false }, claude: { ok: true } });
  assert.equal(seatCounts(flipped).codex, undefined);
});

test("S23 desired (3b): independence outranks quota, and quota outranks historical balance", () => {
  const built = team(fairRows(), quota(20, 90));
  assert.notEqual(providerOf(built, "Reviewer"), providerOf(built, "Builder"));
  const candidates = [candidate("codex", "g"), candidate("claude", "s")];
  const skewed = repeat(5, () => ledgerRun("claude", "s"));
  assert.equal(pickCapacity({ candidates, providerCapacity: quota(10, 90), ledger: skewed }).pick.adapterId, "claude");
});

test("S23 desired (3c): success probability and rework outrank historical balance", () => {
  const candidates = [candidate("codex", "g", { measuredQuality: { successRate: .3 } }), candidate("claude", "s", { measuredQuality: { successRate: .95 } })];
  const skewed = repeat(5, () => ledgerRun("claude", "s"));
  assert.equal(pickCapacity({ candidates, providerCapacity: quota(50, 50), ledger: skewed }).pick.adapterId, "claude");
});

test("S23 desired (3d): availability until renewal (reset pace) outranks historical balance", () => {
  const candidates = [candidate("codex", "g"), candidate("claude", "s")];
  const skewed = repeat(3, () => ledgerRun("claude", "s"));
  assert.equal(pickCapacity({ candidates, providerCapacity: quota(50, 50, 1, 4), ledger: skewed }).pick.adapterId, "claude");
});

test("S23 desired (3e): historical balance is only a tie-break (equal capacity and evidence, skewed history)", () => {
  const candidates = [candidate("codex", "g"), candidate("claude", "s")];
  const skewed = repeat(5, () => ledgerRun("claude", "s"));
  assert.equal(pickCapacity({ candidates, providerCapacity: quota(50, 50), ledger: skewed }).pick.adapterId, "codex");
});

test("S23 desired (4a): the accounting unit is the accepted task, not pending or failed attempts", () => {
  const candidates = [candidate("codex", "g"), candidate("claude", "s")];
  const ledger = [ledgerRun("codex", "g"), ledgerRun("codex", "g", "pending"), ledgerRun("claude", "s")];
  const { actuals } = pickCapacity({ candidates, providerCapacity: quota(50, 50), ledger });
  assert.equal(actuals["codex/g"], .5, JSON.stringify(actuals));
});

test("S23 capacity policy: an exhausted provider gets no share and no seat, and the default policy is unchanged by the option", () => {
  const candidates = [candidate("claude", "s"), candidate("codex", "g")];
  const exhausted = pickCapacity({ candidates, providerCapacity: quota(0, 90) });
  assert.deepEqual(exhausted.targets, { "claude/s": 1, "codex/g": 0 });
  assert.equal(exhausted.pick.adapterId, "claude");
  const explicit = pickFor({ candidates, providerCapacity: quota(20, 90), policy: "equal" });
  assert.deepEqual(explicit.targets, pickFor({ candidates, providerCapacity: quota(20, 90) }).targets);
});

test("S23 capacity policy: fairness never seats an unverified provider (unknown quota and no own evidence) while a verified one exists", () => {
  const candidates = [candidate("claude", "s"), candidate("codex", "g")];
  const result = pickCapacity({ candidates, providerCapacity: { claude: quota(20, 90).claude } });
  assert.equal(result.pick.adapterId, "claude");
  assert.equal(result.targets["codex/g"], 0);
  assert.match(result.explanation, /codex excluded: unknown quota and no own evidence/);
});

test("S23 capacity policy: a clearly less successful candidate is never picked to balance history, and a near-equal one still rotates", () => {
  const strong = candidate("claude", "s", { measuredQuality: { successRate: .95 } });
  const near = candidate("codex", "g", { measuredQuality: { successRate: .9 } });
  const skewed = repeat(5, () => ledgerRun("claude", "s"));
  assert.equal(pickCapacity({ candidates: [near, strong], providerCapacity: quota(50, 50), ledger: skewed }).pick.adapterId, "codex");
  const weak = candidate("codex", "g", { measuredQuality: { successRate: .5 } });
  const dropped = pickCapacity({ candidates: [weak, strong], providerCapacity: quota(50, 50), ledger: skewed });
  assert.equal(dropped.pick.adapterId, "claude");
  assert.equal(dropped.targets["codex/g"], 0);
});

// Owner decision L126 (S23 case 6): the provider technical cap of three is a soft target. A justified concentration is valid
// and must be traceable (reason, alternatives, discard reasons); the model cap of two is strict and never exceeded.
test("S23 desired (6): a justified provider concentration beyond the soft target of 3 is valid and traceable, and no model exceeds 2 roles", () => {
  const many = [..."123456"].map(n => fairRow("codex", `c${n}`, 50, .01)).concat(fairRow("claude", "cl1", 49, 10), fairRow("claude", "cl2", 49, 10));
  const built = team(many, quota(80, 80));
  const technical = provider => built.filter(entry => entry.seat?.adapterId === provider && TECHNICAL_ROLES.includes(entry.role));
  // Valid: the cheap qualified provider holds more than the target, no light seat moved to the costlier provider for it.
  assert.ok(technical("codex").length > 3, `codex holds ${technical("codex").length} technical roles`);
  assert.ok(technical("codex").every(entry => entry.seat.modelId.startsWith("c") && !entry.seat.modelId.startsWith("cl")));
  // Hard: no model ever holds more than two roles, whatever the provider.
  const perModel = built.reduce((out, entry) => entry.seat ? { ...out, [entry.seat.modelId]: (out[entry.seat.modelId] ?? 0) + 1 } : out, {});
  assert.ok(Object.values(perModel).every(count => count <= 2), JSON.stringify(perModel));
  // Traceable: exactly the seats past the target carry reason, alternatives and a discard reason for each.
  const traced = built.filter(entry => entry.selection?.providerCapExcess);
  assert.equal(traced.length, technical("codex").length - 3);
  for (const entry of traced) {
    const trace = entry.selection.providerCapExcess;
    assert.equal(trace.target, 3);
    assert.equal(trace.providerRolesAfter, 4);
    assert.match(trace.reason, /Soft provider target of 3 technical roles exceeded: codex takes technical role/);
    assert.ok(trace.alternatives.length >= 2, "alternatives from the other models and the other provider are listed");
    assert.ok(trace.alternatives.every(alternative => alternative.candidateKey && alternative.discardedBecause));
    assert.ok(trace.alternatives.some(alternative => alternative.candidateKey.startsWith("claude::")), "the other provider's candidates are evaluated");
    assert.ok(trace.alternatives.every(alternative => alternative.candidateKey !== `${entry.seat.adapterId}::${entry.seat.modelId}`), "the selected model is not its own alternative");
  }
  // Seats inside the target carry no excess trace.
  assert.ok(built.filter(entry => !traced.includes(entry)).every(entry => !entry.selection?.providerCapExcess));
});

test("S23 desired (4b): the ledger keeps consumption next to attempts, failures and running executions", async t => {
  const { home, project, deps } = await ledgerWorld(t);
  await appendLaunchRecord(home, project, builderRun, deps);
  await appendOutcomeRecord(home, project, { ...builderRun, status: "failed", reason: "timeout", consumption: { tokens: 123 } }, deps);
  assert.deepEqual((await readOutcomeRecords(home, project))[0].consumption, { tokens: 123 });
});

test("S23 desired (5): rebalance on task-created, quota-changed, resource-unavailable, execution-completed", { todo: "no public rebalance trigger interface exists; today only on-demand recomputation does (see the recompute case)" }, () => {
  assert.fail("no public rebalance trigger interface exists");
});
