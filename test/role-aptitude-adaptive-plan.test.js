import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { buildAptitudePlan } from "../src/global/intelligence/role-aptitude-plan.js";
import { buildAptitudeAuthorizationRequest } from "../src/global/intelligence/role-aptitude-run.js";
import { withQuotaCosts } from "../src/global/intelligence/model-cost.js";

const state = () => import("../src/global/intelligence/role-aptitude-state.js");
const root = join(dirname(fileURLToPath(import.meta.url)), "..");

const price = (adapterId, modelId, cost, input, output) => ({ adapterId, modelId, costPerTask: cost, priceInputPerMTok: input, priceOutputPerMTok: output });
const probe = { role: "Builder", probeId: "builder.apply-fix-v1", probeVersion: "1", validatorId: "builder.apply-fix-v1", validatorVersion: "1" };
const row = (adapterId, modelId, over = {}) => ({
  adapterId, modelId, accountKey: "default", role: "Builder", probeId: probe.probeId, probeVersion: "1",
  verdict: "pass", origin: "operational", executionKind: "real-bridge", validatorId: probe.validatorId, validatorVersion: "1",
  startedAt: "2026-10-20T17:00:00.000Z", finishedAt: "2026-10-20T17:00:17.000Z", durationMs: 16667, failedChecks: [], ...over
});
const reader = async rows => (await state()).evidenceReaderFromAttempts(rows);
const keyOf = model => `${model.adapterId}::${model.modelId}`;
const entryOf = (plan, key) => plan.roles[0].criteria.find(item => item.key === key);

// Candidates mirroring the observed Builder case. Data only: the planner never sees these names.
const real = [
  ["claude", "claude-haiku-5-5", .411, .1, .5, .543], ["codex", "luna-current", .152, .1, .5, .436], ["codex", "luna-old", .3313, .2, 1.2, .652],
  ["claude", "claude-haiku-4-5", null, 1, 5, .31], ["codex", "terra-mid", .9611, 1, 5, .6156], ["codex", "sol-newest", 1.0144, 2, 10, undefined],
  ["codex", "sol-mid", 2.4658, 2, 10, .6933], ["claude", "claude-opus-1-1", null, 5, 25, .6583], ["claude", "claude-opus-1-2", null, 5, 25, .6716],
  ["codex", "terra-old", 3.7349, 2, 12, .6913], ["codex", "astra-newest", 3.9979, 8, 40, undefined], ["codex", "sol-old", null, 4, 20, .6267],
  ["claude", "sonnet", 10.0206, 2, 10, .6464], ["codex", "astra-mid", 6.2447, 10, 50, .6753], ["claude", "fable", 12.994, 10, 50, .6769],
  ["codex", "sol-late", 1.2721, 2, 10, .61875]
];
const realCandidates = real.map(([a, m, cost, i, o]) => price(a, m, cost, i, o));
const realCapability = { Builder: new Map(real.filter(item => item[5] !== undefined).map(([a, m, , , , cap]) => [`${a}::${m}`, cap])) };
const realCapacity = { codex: { quotaRemainingPercent: 12, quotaPaceFactor: .389 }, claude: { quotaRemainingPercent: 37, quotaPaceFactor: .694 } };
const realArgs = { probes: [probe], candidates: realCandidates, capabilityByRole: realCapability, providerCapacity: realCapacity };
// The same pool with a measured per-task cost for every candidate (the four null costs above are filled). When every
// compared model carries a measured cost of one variant, the pool is ranked on those costs (docs/intelligence.md,
// "Cost sources").
const knownCosts = { "claude-haiku-4-5": 1.2, "claude-opus-1-1": 6, "claude-opus-1-2": 6.2, "sol-old": 4.5 };
const realKnownCandidates = real.map(([a, m, cost, i, o]) => price(a, m, cost ?? knownCosts[m], i, o));
const realKnownArgs = { ...realArgs, candidates: realKnownCandidates };

test("valid Builder evidence is reused: no new probe for it, stage 1 chosen by criteria with a justification", async t => {
  // The costs of every candidate are known here (realKnownArgs), so the pool ranks on measured task costs and the
  // unknown-capability newest model is investigated first. The null-cost pool is covered by the list-price test below.
  const evidence = await reader([row("codex", "luna-current")]);
  const plan = buildAptitudePlan({ ...realKnownArgs, evidence });
  const role = plan.roles[0];
  const planned = [...role.stage1, ...role.stage2.map(item => item.model)].map(keyOf);
  assert.ok(!planned.includes("codex::luna-current"));
  const excluded = role.excluded.find(item => item.key === "codex::luna-current");
  assert.equal(excluded.reason, "evidence_reused");
  assert.match(excluded.evidenceRef, /^[0-9a-f]{64}$/);
  assert.equal(entryOf(plan, "codex::luna-current").state, "QUALIFIED");
  // One per provider, ranked by criteria instead of cheapest-first.
  assert.deepEqual(role.stage1.map(model => model.adapterId).sort(), ["claude", "codex"]);
  const codexPick = role.criteria.find(item => item.key === keyOf(role.stage1.find(model => model.adapterId === "codex")));
  assert.equal(codexPick.capabilityKnown, false, "a new model with unknown capability is investigated before older cheaper known ones");
  assert.notEqual(codexPick.key, "codex::luna-old");
  for (const model of role.stage1) {
    const picked = entryOf(plan, keyOf(model));
    assert.match(picked.justification, /state PENDING_QUALIFICATION\/no_evidence/);
    assert.match(picked.justification, /utility .*uncertainty .*cost .*headroom/);
    t.diagnostic(`${picked.key}: ${picked.justification}`);
  }
  // Without any evidence input the same model is merely PENDING and is not excluded.
  const unconsulted = buildAptitudePlan({ ...realKnownArgs });
  assert.equal(entryOf(unconsulted, "codex::luna-current").state, "PENDING_QUALIFICATION");
  assert.equal(unconsulted.roles[0].excluded.some(item => item.key === "codex::luna-current"), false);
  assert.equal(plan.planningIsNotAuthorization, true);
});

test("a pool with unknown task costs is ranked on list price: the cheaper known-capability model outranks the unknown-capability newest one", async () => {
  // docs/intelligence.md "Cost sources": a pool where some model has no measured costPerTask is ranked on list prices
  // (input plus output per MTok) alone, so the null costs of the observed case change the stage-1 pick.
  const entries = realCandidates.map(model => ({ model }));
  const costed = withQuotaCosts(entries, {});
  assert.deepEqual([...new Set(costed.map(item => item.costBasis))], ["list_price"]);
  assert.deepEqual([...new Set(costed.map(item => item.taskCost))], ["unknown"]);
  const known = withQuotaCosts(realKnownCandidates.map(model => ({ model })), {});
  assert.deepEqual([...new Set(known.map(item => item.costBasis))], ["measured_task"]);

  const plan = buildAptitudePlan({ ...realArgs, evidence: await reader([row("codex", "luna-current")]) });
  const role = plan.roles[0];
  assert.deepEqual(role.stage1.map(keyOf), ["claude::claude-haiku-5-5", "codex::luna-old"]);
  const luna = entryOf(plan, "codex::luna-old");
  const sol = entryOf(plan, "codex::sol-newest");
  assert.equal(luna.selection, "stage1");
  assert.equal(sol.selection, "unselected");
  assert.equal(sol.capabilityKnown, false);
  // The cost that ranks is the list price (input + output), not the measured task cost.
  assert.equal(luna.cost, 1.4);
  assert.equal(sol.cost, 12);
  assert.ok(luna.rank < sol.rank, `list price ranks luna-old (${luna.rank}) before sol-newest (${sol.rank})`);
});

test("new pending candidates are all considered with a state, a reason and a rank", async () => {
  const plan = buildAptitudePlan({ ...realArgs, evidence: await reader([row("codex", "luna-current")]) });
  const criteria = plan.roles[0].criteria;
  // Slice 1: the Fable row of the observed case is blocked by billing at the planner intake and reported apart, never planned.
  assert.deepEqual(plan.billingBlocked.map(item => item.key), ["claude::fable"]);
  assert.equal(criteria.length, realCandidates.length - 1);
  const pending = criteria.filter(item => item.state === "PENDING_QUALIFICATION");
  assert.equal(pending.length, realCandidates.length - 2);
  for (const item of pending) {
    assert.equal(item.reason, "no_evidence");
    assert.equal(Number.isInteger(item.rank), true);
    for (const term of ["utility", "uncertainty", "coverage", "costNorm", "headroom", "score"]) {
      assert.ok(item[term] >= 0 && item[term] <= 1, `${item.key} ${term}=${item[term]}`);
    }
  }
  assert.deepEqual(pending.map(item => item.rank).sort((a, b) => a - b), pending.map((_, index) => index + 1));
});

test("a validated current fail prevents qualification and is not re-planned until the contract changes", async () => {
  const failed = await reader([row("codex", "luna-current", { verdict: "fail" })]);
  const plan = buildAptitudePlan({ ...realArgs, evidence: failed });
  assert.equal(entryOf(plan, "codex::luna-current").state, "NOT_QUALIFIED");
  assert.equal(plan.roles[0].excluded.find(item => item.key === "codex::luna-current").reason, "validated_fail_current_version");
  assert.ok(![...plan.roles[0].stage1, ...plan.roles[0].stage2.map(item => item.model)].map(keyOf).includes("codex::luna-current"));
  // New probe version: the old fail no longer applies, the model is PENDING and plannable again.
  const bumped = buildAptitudePlan({ ...realArgs, probes: [{ ...probe, probeVersion: "2" }], evidence: failed });
  assert.equal(entryOf(bumped, "codex::luna-current").state, "PENDING_QUALIFICATION");
  assert.equal(entryOf(bumped, "codex::luna-current").reason, "stale_probe_version");
  assert.equal(bumped.roles[0].excluded.some(item => item.key === "codex::luna-current"), false);
});

test("timeout and error are PENDING with their reason and stay plannable", async () => {
  const evidence = await reader([
    row("claude", "claude-haiku-5-5", { verdict: "error", error: "builder.apply-fix-v1: timed out after 1000ms" }),
    row("codex", "luna-old", { verdict: "error", failedChecks: ["no workspace"] })
  ]);
  const plan = buildAptitudePlan({ ...realArgs, evidence });
  assert.deepEqual([entryOf(plan, "claude::claude-haiku-5-5").state, entryOf(plan, "claude::claude-haiku-5-5").reason], ["PENDING_QUALIFICATION", "timeout"]);
  assert.deepEqual([entryOf(plan, "codex::luna-old").state, entryOf(plan, "codex::luna-old").reason], ["PENDING_QUALIFICATION", "technical_error"]);
  assert.equal(plan.roles[0].excluded.some(item => ["claude::claude-haiku-5-5", "codex::luna-old"].includes(item.key)), false);
  assert.ok(plan.roles[0].stage1.map(keyOf).includes("claude::claude-haiku-5-5"));
});

test("unknown capability is never treated as the maximum and never given an invented aptitude", () => {
  const plan = buildAptitudePlan({ ...realArgs });
  const unknown = entryOf(plan, "codex::sol-newest");
  const known = plan.roles[0].criteria.filter(item => item.capabilityKnown);
  assert.equal(unknown.capabilityKnown, false);
  const knownUtilities = known.map(item => item.utility).sort((a, b) => a - b);
  const median = (knownUtilities[Math.floor(knownUtilities.length / 2)] + knownUtilities[Math.floor((knownUtilities.length - 1) / 2)]) / 2;
  assert.ok(Math.abs(unknown.utility - median) < 1e-6, "provisional estimate is the role median");
  assert.ok(unknown.utility < Math.max(...knownUtilities));
  assert.ok(unknown.uncertainty > known.find(item => item.state === "PENDING_QUALIFICATION").uncertainty);
  assert.equal(unknown.capability, null);
  assert.match(unknown.justification, /capability unknown/);
});

test("evidence changes produce different plans and fingerprints; identical inputs the same", async () => {
  const empty = buildAptitudePlan({ ...realArgs, evidence: await reader([]) });
  const withPass = buildAptitudePlan({ ...realArgs, evidence: await reader([row("codex", "luna-current")]) });
  const withFail = buildAptitudePlan({ ...realArgs, evidence: await reader([row("codex", "luna-current", { verdict: "fail" })]) });
  const fingerprints = new Set([empty.fingerprint, withPass.fingerprint, withFail.fingerprint]);
  assert.equal(fingerprints.size, 3);
  for (const value of fingerprints) assert.match(value, /^[0-9a-f]{64}$/);
  const again = buildAptitudePlan({ ...realArgs, evidence: await reader([row("codex", "luna-current")]) });
  assert.equal(again.fingerprint, withPass.fingerprint);
  assert.deepEqual(again, withPass);
  const capabilityShift = buildAptitudePlan({ ...realArgs, evidence: await reader([row("codex", "luna-current")]),
    capabilityByRole: { Builder: new Map([...realCapability.Builder, ["claude::claude-haiku-5-5", .6]]) } });
  assert.notEqual(capabilityShift.fingerprint, withPass.fingerprint);
});

test("the plan and its fingerprint do not depend on candidate or probe enumeration order", async () => {
  const evidence = await reader([row("codex", "luna-current")]);
  const base = buildAptitudePlan({ ...realArgs, evidence });
  const orders = [[...realCandidates].reverse(), [...realCandidates.slice(5), ...realCandidates.slice(0, 5)],
    realCandidates.map((_, index) => realCandidates[(index * 7) % realCandidates.length])];
  assert.equal(new Set(orders[2].map(keyOf)).size, realCandidates.length);
  for (const candidates of orders) {
    const shuffled = buildAptitudePlan({ ...realArgs, candidates, evidence });
    assert.equal(shuffled.fingerprint, base.fingerprint);
    assert.deepEqual(JSON.parse(JSON.stringify(shuffled)), JSON.parse(JSON.stringify(base)));
  }
  const second = { role: "Builder", probeId: "builder.second-v1", probeVersion: "1", validatorVersion: "1" };
  const probesA = buildAptitudePlan({ ...realArgs, probes: [probe, second], evidence });
  const probesB = buildAptitudePlan({ ...realArgs, probes: [second, probe], evidence });
  assert.equal(probesA.fingerprint, probesB.fingerprint);
});

test("dominance prunes a redundant candidate only with valid comparable evidence", async () => {
  const mk = (id, cost, cap) => ({ ...price("pa", id, cost, 1, 5), cap });
  const pool = [mk("anchor", 1, .8), mk("dominated", 2, .7), mk("expensive-strong", 3, .9), { adapterId: "pa", modelId: "unknown-cost", cap: .6 }, mk("brand-new", 3, undefined), mk("cheap-weaker", .5, .5)];
  const capability = { Builder: new Map(pool.filter(item => item.cap !== undefined).map(item => [`pa::${item.modelId}`, item.cap])) };
  const args = { probes: [probe], candidates: pool, capabilityByRole: capability, teamProviders: ["pa"] };
  const evidence = await reader([row("pa", "anchor")]);
  const plan = buildAptitudePlan({ ...args, evidence });
  const pruned = plan.roles[0].excluded.filter(item => item.reason === "dominated");
  assert.deepEqual(pruned.map(item => item.key), ["pa::dominated"]);
  assert.equal(pruned[0].prunedBy, "pa::anchor");
  for (const kept of ["pa::expensive-strong", "pa::unknown-cost", "pa::brand-new", "pa::cheap-weaker"]) {
    assert.equal(plan.roles[0].excluded.some(item => item.key === kept), false, kept);
  }
  // Without valid evidence for the anchor nothing is pruned.
  for (const evidenceRows of [[], [row("pa", "anchor", { verdict: "fail" })], [row("pa", "anchor", { origin: "synthetic", executionKind: "synthetic" })], [row("pa", "anchor", { accountKey: "other" })]]) {
    const none = buildAptitudePlan({ ...args, evidence: await reader(evidenceRows) });
    assert.equal(none.roles[0].excluded.some(item => item.reason === "dominated"), false);
  }
  // A new model with unknown capability is never pruned, however cheap the anchor and old its evidence.
  const unknownOnly = buildAptitudePlan({ ...args, candidates: [mk("anchor", 1, .8), mk("brand-new", 3, undefined)], evidence });
  assert.equal(unknownOnly.roles[0].excluded.some(item => item.key === "pa::brand-new"), false);
});

test("a failed store read never produces QUALIFIED nor reuses evidence", async () => {
  const { unreadableEvidenceReader } = await state();
  const plan = buildAptitudePlan({ ...realArgs, evidence: unreadableEvidenceReader(new Error("EIO")) });
  assert.ok(plan.roles[0].criteria.every(item => item.state === "PENDING_QUALIFICATION" && item.reason === "evidence_unreadable"));
  assert.equal(plan.roles[0].excluded.length, 0);
  assert.equal(plan.evidence.readable, false);
  assert.notEqual(plan.fingerprint, buildAptitudePlan({ ...realArgs, evidence: await reader([]) }).fingerprint);
});

test("cost and quota consumption lower the score when expected benefit is equal", () => {
  const pool = [price("pa", "cheap", 1, 1, 5), price("pa", "dear", 9, 1, 5), price("pb", "cheap-b", 1, 1, 5)];
  const capability = { Builder: new Map(pool.map(model => [keyOf(model), .6])) };
  const plan = buildAptitudePlan({ probes: [probe], candidates: pool, capabilityByRole: capability, teamProviders: ["pa", "pb"] });
  const cheap = entryOf(plan, "pa::cheap");
  const dear = entryOf(plan, "pa::dear");
  assert.equal(cheap.utility, dear.utility);
  assert.equal(cheap.uncertainty, dear.uncertainty);
  assert.ok(cheap.costNorm < dear.costNorm && cheap.costNorm >= 0 && dear.costNorm < 1);
  assert.ok(cheap.score > dear.score);
  // Scarce provider headroom also lowers the score of otherwise identical candidates.
  const paced = buildAptitudePlan({ probes: [probe], candidates: pool, capabilityByRole: capability, teamProviders: ["pa", "pb"],
    providerCapacity: { pa: { quotaRemainingPercent: 5, quotaPaceFactor: .1 }, pb: { quotaRemainingPercent: 90, quotaPaceFactor: 1 } } });
  assert.ok(entryOf(paced, "pb::cheap-b").score > entryOf(paced, "pa::cheap").score);
  assert.ok(entryOf(paced, "pa::cheap").headroom < entryOf(paced, "pb::cheap-b").headroom);
  // Unknown cost is the worst, never zero.
  const unknown = buildAptitudePlan({ probes: [probe], candidates: [...pool, { adapterId: "pa", modelId: "free?" }], capabilityByRole: capability, teamProviders: ["pa", "pb"] });
  assert.equal(entryOf(unknown, "pa::free?").costNorm, 1);
});

test("one-per-provider exclusions of high-score candidates are recorded, not silent", () => {
  const pool = [price("pa", "best", 1, 1, 5), price("pa", "second", 1.1, 1, 5), price("pb", "only", 6, 1, 5)];
  const capability = { Builder: new Map([["pa::best", .7], ["pa::second", .69], ["pb::only", .4]]) };
  const plan = buildAptitudePlan({ probes: [probe], candidates: pool, capabilityByRole: capability, teamProviders: ["pa", "pb"] });
  assert.deepEqual(plan.roles[0].stage1.map(keyOf).sort(), ["pa::best", "pb::only"]);
  const dropped = plan.roles[0].excludedHighValue;
  assert.deepEqual(dropped.map(item => item.key), ["pa::second"]);
  assert.equal(dropped[0].reason, "one_per_provider_structure");
  assert.equal(dropped[0].displacedBy, "pa::best");
  assert.ok(dropped[0].score >= entryOf(plan, "pb::only").score);
});

test("plan carries criteria version, exploration budget, limits, auth modality and the no-authorization marker", () => {
  const plan = buildAptitudePlan({ ...realArgs });
  assert.equal(typeof plan.criteriaVersion, "string");
  assert.equal(plan.planningIsNotAuthorization, true);
  assert.ok(Number.isInteger(plan.explorationBudget.maxConsideredPerRole) && plan.explorationBudget.maxConsideredPerRole > 0);
  assert.equal(plan.explorationBudget.maxStage1ModelsPerProvider, 1);
  assert.equal(plan.limits.maxCalls.enforced, true);
  assert.equal(plan.limits.absoluteTimeoutMs.enforced, true);
  assert.equal(plan.limits.maxOutputBytes.requiredInGrant, true);
  assert.match(plan.limits.tokens.label, /estimate \(not enforced by the execution mechanism\)/);
  assert.equal(plan.limits.tokens.enforced, false);
  assert.equal(plan.authModality.payAsYouGo, false);
  assert.equal(plan.authModality.billingCertaintyRequired, "no_additional_charge");
  assert.match(plan.authModality.modality, /subscription/);
  const blob = JSON.stringify(plan);
  assert.doesNotMatch(blob, /secret|password|bearer|apiKey/i);
});

test("a changed plan fingerprint invalidates a previous authorization binding", async () => {
  const planA = buildAptitudePlan({ ...realArgs, evidence: await reader([row("codex", "luna-current")]) });
  const planB = buildAptitudePlan({ ...realArgs, evidence: await reader([row("codex", "luna-current", { verdict: "fail" })]) });
  const requestA = buildAptitudeAuthorizationRequest({ plan: planA });
  const requestAAgain = buildAptitudeAuthorizationRequest({ plan: buildAptitudePlan({ ...realArgs, evidence: await reader([row("codex", "luna-current")]) }) });
  const requestB = buildAptitudeAuthorizationRequest({ plan: planB });
  assert.equal(requestA.planFingerprint, requestAAgain.planFingerprint);
  assert.notEqual(requestA.planFingerprint, requestB.planFingerprint);
  // Legacy plans without a fingerprint keep their previous binding formula.
  const { fingerprint, ...legacyShape } = planA;
  assert.match(buildAptitudeAuthorizationRequest({ plan: legacyShape }).planFingerprint, /^[0-9a-f]{64}$/);
});

test("planning is pure: inputs are not mutated and no approved-team or router module is involved", async () => {
  const evidence = await reader([row("codex", "luna-current")]);
  const args = { ...realArgs, evidence };
  const before = structuredClone({ ...realArgs, evidence: undefined });
  buildAptitudePlan(args);
  assert.deepEqual(structuredClone({ ...args, evidence: undefined }), before);
  const source = readFileSync(join(root, "src/global/intelligence/role-aptitude-plan.js"), "utf8");
  assert.doesNotMatch(source, /project-router|project-strategy|approved|writeFile|appendFile|rename\(|process\./);
  const stateSource = readFileSync(join(root, "src/global/intelligence/role-aptitude-state.js"), "utf8");
  assert.doesNotMatch(stateSource, /project-router|project-strategy|writeFile|appendFile|rename\(|mkdir/);
});

test("evidence stored under the historical Debugger role is not counted for Debugger (fix)", async () => {
  const debuggerProbe = { role: "Debugger (fix)", probeId: "debugger.root-cause-v1", probeVersion: "2", validatorId: "debugger.root-cause-v1", validatorVersion: "2" };
  const historical = row("codex", "luna-current", { role: "Debugger", probeId: debuggerProbe.probeId, probeVersion: "2", validatorVersion: "2", validatorId: debuggerProbe.validatorId });
  const plan = buildAptitudePlan({ probes: [debuggerProbe], candidates: [price("codex", "luna-current", .15, .1, .5)],
    capabilityByRole: {}, evidence: await reader([historical]), teamProviders: ["codex"] });
  const item = plan.roles[0].criteria[0];
  assert.deepEqual([item.state, item.reason], ["PENDING_QUALIFICATION", "no_evidence"]);
  assert.equal(item.historicalUnderAlias[0].role, "Debugger");
  assert.equal(plan.roles[0].excluded.length, 0);
});

test("existing planner behaviour without evidence input keeps its legacy ordering", () => {
  const model = (adapterId, modelId, cost) => ({ adapterId, modelId, costPerTask: cost, priceInputPerMTok: 1, priceOutputPerMTok: 5 });
  const pool = [model("pa", "c", 3), model("pa", "a", 1), model("pb", "b", 2), model("pb", "d", 9)];
  const plan = buildAptitudePlan({ probes: [probe], candidates: pool, teamProviders: ["pa", "pb"] });
  assert.deepEqual(plan.roles[0].candidates.map(item => item.modelId), ["a", "b", "c", "d"]);
  assert.deepEqual(plan.roles[0].stage1.map(item => item.modelId), ["a", "b"]);
});

test("known limitation: stage 2 after settled stage-1 evidence is refused, never guessed", async () => {
  const { stageOneResultsFromEvidence } = await import("../src/global/intelligence/role-aptitude-run.js");
  const { createRoleAptitudeEvidenceStore } = await import("../src/global/intelligence/role-aptitude-evidence.js");
  const pool = [price("pa", "a", 1, 1, 5), price("pa", "near", 4, 1, 5), price("pb", "b", 2, 1, 5)];
  const capability = { Builder: new Map([["pa::a", .6], ["pa::near", .61], ["pb::b", .59]]) };
  const args = { probes: [probe], candidates: pool, capabilityByRole: capability, teamProviders: ["pa", "pb"] };
  const first = buildAptitudePlan(args);
  const rows = first.roles[0].stage1.map(model => row(model.adapterId, model.modelId));
  const store = createRoleAptitudeEvidenceStore();
  for (const item of rows) store.recordAttempt(item);
  const second = buildAptitudePlan({ ...args, evidence: await reader(rows) });
  assert.ok(second.roles[0].excluded.length > 0);
  const results = stageOneResultsFromEvidence(second, store);
  assert.throws(() => buildAptitudeAuthorizationRequest({ plan: second, stage: 2, stageOneResults: results }), /authorization refused/);
});

// ---- T42 item 4: evaluation is per (candidate, role, probe); calls cover only the missing probes ----
const second = { role: "Builder", probeId: "builder.second-v1", probeVersion: "1", validatorId: "builder.second-v1", validatorVersion: "1" };
const duoArgs = { probes: [probe, second], candidates: [price("pa", "a", 1, 1, 5)], capabilityByRole: { Builder: new Map([["pa::a", .6]]) }, teamProviders: ["pa"] };
const probeRow = (definition, over = {}) => row("pa", "a", { probeId: definition.probeId, validatorId: definition.validatorId, ...over });
const lookup = id => ({ probeId: id, role: "Builder" });
const planned = plan => [...plan.roles[0].stage1, ...plan.roles[0].stage2.map(item => item.model)].map(keyOf);

test("multi-probe role: one valid pass schedules only the missing probe, costs and maxCalls count only that probe", async () => {
  const plan = buildAptitudePlan({ ...duoArgs, evidence: await reader([probeRow(probe)]) });
  const item = entryOf(plan, "pa::a");
  assert.deepEqual([item.state, item.reason], ["PENDING_QUALIFICATION", "insufficient_evidence"]);
  assert.deepEqual(item.missingProbes, [second.probeId]);
  assert.deepEqual(item.reusedProbes, [probe.probeId]);
  assert.deepEqual(plan.roles[0].probes, [probe.probeId, second.probeId].sort());
  assert.deepEqual(plan.roles[0].probesByCandidate["pa::a"], [second.probeId]);
  assert.equal(plan.roles[0].estimate["pa::a"].calls, 1);
  assert.equal(plan.totals.calls, 1);
  assert.equal(plan.limits.maxCalls.value, 1);
  const request = buildAptitudeAuthorizationRequest({ plan, probeLookup: lookup });
  assert.deepEqual(request.calls.map(call => call.probeId), [second.probeId]);
  assert.equal(request.maxCalls, 1);
  // Full coverage is still required: with neither probe present both are scheduled.
  const none = buildAptitudePlan({ ...duoArgs, evidence: await reader([]) });
  assert.deepEqual(none.roles[0].probesByCandidate["pa::a"], [probe.probeId, second.probeId].sort());
  assert.equal(none.totals.calls, 2);
  assert.equal(entryOf(none, "pa::a").reason, "no_evidence");
});

test("multi-probe role: all probes valid is evidence_reused; a validated fail on any probe is NOT_QUALIFIED for the role", async () => {
  const both = buildAptitudePlan({ ...duoArgs, evidence: await reader([probeRow(probe), probeRow(second)]) });
  assert.equal(entryOf(both, "pa::a").state, "QUALIFIED");
  assert.equal(both.roles[0].excluded[0].reason, "evidence_reused");
  assert.deepEqual(planned(both), []);
  assert.equal(both.totals.calls, 0);
  // A validated fail on one required probe version prevents qualification for that probe version, even if the other probe passed or is missing.
  for (const rows of [[probeRow(probe, { verdict: "fail" }), probeRow(second)], [probeRow(probe, { verdict: "fail" })], [probeRow(probe), probeRow(second, { verdict: "fail" })]]) {
    const failed = buildAptitudePlan({ ...duoArgs, evidence: await reader(rows) });
    assert.equal(entryOf(failed, "pa::a").state, "NOT_QUALIFIED");
    assert.equal(failed.roles[0].excluded[0].reason, "validated_fail_current_version");
    assert.deepEqual(planned(failed), []);
  }
  // A technical error on the missing probe keeps the partial coverage pending and plannable.
  const errored = buildAptitudePlan({ ...duoArgs, evidence: await reader([probeRow(probe), probeRow(second, { verdict: "error", failedChecks: ["no workspace"] })]) });
  assert.deepEqual([entryOf(errored, "pa::a").state, entryOf(errored, "pa::a").reason], ["PENDING_QUALIFICATION", "insufficient_evidence"]);
  assert.deepEqual(entryOf(errored, "pa::a").missingProbes, [second.probeId]);
});

test("single-probe role keeps its existing behavior: one call per selected candidate for its only probe", async () => {
  const plan = buildAptitudePlan({ ...realArgs, evidence: await reader([row("codex", "luna-current")]) });
  const role = plan.roles[0];
  for (const model of [...role.stage1, ...role.stage2.map(item => item.model)]) {
    assert.deepEqual(role.probesByCandidate[keyOf(model)], [probe.probeId]);
    assert.equal(role.estimate[keyOf(model)].calls, 1);
  }
  const reused = entryOf(plan, "codex::luna-current");
  assert.deepEqual([reused.missingProbes, reused.reusedProbes], [[], [probe.probeId]]);
  assert.equal(plan.totals.calls, role.stage1.length + role.stage2.length);
});

// ---- T42 items 1, 3, 9: an experiment scope restricts the pool for ONE plan; it never selects a model ----
const scoped = (providers, extra = {}) => buildAptitudePlan({ ...realArgs, experimentScope: { providers }, ...extra });

test("experiment scope restricts the pool, records experimentScope persisted:false and leaves the choice to the algorithm", async () => {
  const evidence = await reader([row("codex", "luna-current")]);
  const plan = scoped(["codex"], { evidence });
  assert.deepEqual(plan.experimentScope, { providers: ["codex"], persisted: false });
  const role = plan.roles[0];
  assert.equal(role.stage1.length, 1);
  assert.equal(role.stage1[0].adapterId, "codex");
  assert.deepEqual(role.stage2, [], "an experiment plan never plans a conditional second stage");
  assert.ok(role.criteria.every(item => item.adapterId === "codex"), "pool is restricted to the scoped provider");
  assert.equal(plan.totals.calls, 1);
  assert.equal(plan.limits.maxCalls.value, 1);
  const picked = role.criteria.find(item => item.key === keyOf(role.stage1[0]));
  assert.equal(picked.rank, 1, "the chosen candidate is the algorithm's rank 1");
  assert.match(picked.justification, /state PENDING_QUALIFICATION/);
  assert.match(plan.stage2Policy, /experiment scope/i);
  const request = buildAptitudeAuthorizationRequest({ plan });
  assert.equal(request.calls.length, 1);
  assert.equal(request.maxCalls, 1);
  assert.deepEqual(request.experimentScope, { providers: ["codex"], persisted: false });
  assert.equal(request.calls[0].provider, "codex");
  // Unscoped plans declare no scope and are not affected.
  const unscoped = buildAptitudePlan({ ...realArgs, evidence });
  assert.equal(unscoped.experimentScope, null);
  assert.ok(unscoped.roles[0].criteria.some(item => item.adapterId === "claude"));
});

test("a different or absent experiment scope is a different plan, and a binding of another scope is refused", async () => {
  const { executeAuthorizedAptitudeRun } = await import("../src/global/intelligence/role-aptitude-run.js");
  const evidence = await reader([row("codex", "luna-current")]);
  const codex = scoped(["codex"], { evidence });
  const claude = scoped(["claude"], { evidence });
  const both = scoped(["claude", "codex"], { evidence });
  const none = buildAptitudePlan({ ...realArgs, evidence });
  const prints = new Set([codex.fingerprint, claude.fingerprint, both.fingerprint, none.fingerprint]);
  assert.equal(prints.size, 4);
  assert.equal(scoped(["codex", "codex"], { evidence }).fingerprint, codex.fingerprint, "duplicates normalize");
  const bindingOf = plan => buildAptitudeAuthorizationRequest({ plan }).planFingerprint;
  assert.equal(new Set([codex, claude, none].map(bindingOf)).size, 3);
  for (const [authorizedFor, runWith] of [[none, codex], [codex, none], [claude, codex]]) {
    await assert.rejects(executeAuthorizedAptitudeRun({ plan: runWith, authorization: { ...buildAptitudeAuthorizationRequest({ plan: authorizedFor }), grants: [] } }), /authorization refused/);
  }
});

test("invalid experiment scopes are rejected explicitly", () => {
  for (const [value, message] of [
    [{ providers: ["nope"] }, /Unknown aptitude experiment provider\(s\): nope/], [{ providers: [] }, /at least one provider/],
    [{ providers: "codex" }, /at least one provider/], [{ providers: ["codex", ""] }, /non-empty/], [{}, /at least one provider/]
  ]) assert.throws(() => buildAptitudePlan({ ...realArgs, experimentScope: value }), message);
  assert.throws(() => buildAptitudePlan({ ...realArgs, candidates: realCandidates.filter(model => model.adapterId !== "claude"), experimentScope: { providers: ["claude"] }, teamProviders: ["codex", "claude"] }), /no candidates for experiment provider\(s\): claude/);
});

test("the experiment scope is consumed only by the planner, run binding and CLI: never by router, strategy, team or catalog code", () => {
  const files = [];
  const walk = dir => { for (const name of readdirSync(dir)) { const path = join(dir, name); statSync(path).isDirectory() ? walk(path) : path.endsWith(".js") && files.push(path); } };
  walk(join(root, "src"));
  const consumers = files.filter(path => /experimentScope|aptitudeProviders/.test(readFileSync(path, "utf8"))).map(path => relative(root, path)).sort();
  assert.deepEqual(consumers, ["src/cli.js", "src/global/intelligence-cli.js", "src/global/intelligence/role-aptitude-plan.js", "src/global/intelligence/role-aptitude-run.js"]);
});

// ---- T42 item 8: the fingerprint covers every materially relevant input ----
test("the fingerprint is the digest of its exposed inputs, which include selection, budget, limits, scope, contracts and evidence", async () => {
  const { stableDigest } = await state();
  const evidence = await reader([row("codex", "luna-current")]);
  const plan = scoped(["codex"], { evidence });
  assert.equal(stableDigest(plan.fingerprintInputs), plan.fingerprint);
  const inputs = plan.fingerprintInputs;
  for (const key of ["criteriaVersion", "weights", "explorationBudget", "limits", "aliasTable", "teamProviders", "experimentScope", "evidence", "roles"]) assert.ok(key in inputs, key);
  assert.ok(inputs.limits.maxCalls.value >= 0 && "enforced" in inputs.limits.absoluteTimeoutMs && "requiredInGrant" in inputs.limits.maxOutputBytes);
  const role = inputs.roles[0];
  assert.deepEqual(Object.keys(role).sort(), ["calls", "candidates", "contracts", "role"]);
  assert.ok(role.calls.stage1.length === 1 && Array.isArray(role.calls.stage2));
  for (const mutate of [
    value => { value.limits.maxCalls.value += 1; }, value => { value.limits.absoluteTimeoutMs.requiredInGrant = false; },
    value => { value.limits.maxOutputBytes.enforced = false; }, value => { value.explorationBudget.maxConsideredPerRole = 1; },
    value => { value.experimentScope = null; }, value => { value.roles[0].contracts[0].contractDigest = "0".repeat(64); },
    value => { value.roles[0].calls.stage1[0].modelId = "other"; }, value => { value.roles[0].candidates[0].evidenceRef = "0".repeat(64); },
    value => { value.criteriaVersion = "2"; }, value => { value.weights.cheapness = .31; }
  ]) {
    const copy = structuredClone(inputs);
    mutate(copy);
    assert.notEqual(stableDigest(copy), plan.fingerprint, mutate.toString());
  }
});

test("selection, budget, scope, role contract and evidence changes each give a new fingerprint and refuse the old authorization", async () => {
  const { executeAuthorizedAptitudeRun } = await import("../src/global/intelligence/role-aptitude-run.js");
  const evidence = await reader([row("codex", "luna-current")]);
  const base = buildAptitudePlan({ ...realArgs, evidence });
  const variants = {
    selection: buildAptitudePlan({ ...realArgs, candidates: realCandidates.filter(model => !base.roles[0].stage1.some(picked => keyOf(picked) === keyOf(model))), evidence }),
    budgetShape: buildAptitudePlan({ ...realArgs, evidence, explorationBudget: { maxConsideredPerRole: 32 } }),
    budgetSelection: buildAptitudePlan({ ...realArgs, evidence, explorationBudget: { maxStage1ModelsPerProvider: 2 } }),
    scope: scoped(["codex"], { evidence }),
    contract: buildAptitudePlan({ ...realArgs, probes: [{ ...probe, prompt: "a different task" }], evidence }),
    evidence: buildAptitudePlan({ ...realArgs, evidence: await reader([row("codex", "luna-current", { verdict: "fail" })]) })
  };
  assert.notDeepEqual(variants.selection.roles[0].stage1.map(keyOf), base.roles[0].stage1.map(keyOf));
  assert.notDeepEqual(variants.budgetSelection.roles[0].stage1.map(keyOf), base.roles[0].stage1.map(keyOf));
  assert.deepEqual(variants.budgetShape.roles[0].stage1.map(keyOf), base.roles[0].stage1.map(keyOf), "budget alone, selection untouched");
  assert.notEqual(variants.contract.roles[0].contracts[0].contractDigest, base.roles[0].contracts[0].contractDigest);
  const old = { ...buildAptitudeAuthorizationRequest({ plan: base }), grants: [] };
  for (const [name, plan] of Object.entries(variants)) {
    assert.notEqual(plan.fingerprint, base.fingerprint, name);
    await assert.rejects(executeAuthorizedAptitudeRun({ plan, authorization: old }), /authorization refused/, name);
  }
  assert.throws(() => buildAptitudePlan({ ...realArgs, explorationBudget: { maxStage1ModelsPerProvider: 0 } }), /exploration budget/);
});

test("quota and cost drift that leaves the selection unchanged does not change the fingerprint (the binding pins the exact calls)", async () => {
  const evidence = await reader([row("codex", "luna-current")]);
  const base = buildAptitudePlan({ ...realArgs, evidence });
  const drift = buildAptitudePlan({ ...realArgs, evidence,
    providerCapacity: { codex: { quotaRemainingPercent: 11, quotaPaceFactor: .38 }, claude: { quotaRemainingPercent: 36, quotaPaceFactor: .69 } },
    candidates: realCandidates.map(model => (model.costPerTask == null ? model : { ...model, costPerTask: model.costPerTask * 1.01 })) });
  assert.deepEqual(drift.roles[0].stage1.map(keyOf), base.roles[0].stage1.map(keyOf));
  assert.deepEqual(drift.roles[0].stage2.map(item => keyOf(item.model)), base.roles[0].stage2.map(item => keyOf(item.model)));
  assert.notEqual(drift.roles[0].criteria[0].score, base.roles[0].criteria[0].score, "the drift is real");
  assert.equal(drift.fingerprint, base.fingerprint);
  assert.equal(buildAptitudeAuthorizationRequest({ plan: drift }).planFingerprint, buildAptitudeAuthorizationRequest({ plan: base }).planFingerprint);
});
