import test from "node:test";
import assert from "node:assert/strict";
import { roleDemandFloor } from "../src/global/intelligence/role-demand.js";
import { LEGACY_DEFAULT_ROLES, LEGACY_DEFAULT_ROLE_CAPABILITIES } from "./helpers/legacy-default-team.js";
import {
  buildAiTeam, buildEfficientTeam, buildFrontierTeam, buildSynthetic, capacity, frontierPool, incompleteOf, seatsOf, usageOf
} from "./helpers/composition-priority-world.js";

// T38 (S23 composition priority). When the hard cap of two roles per model makes a complete team impossible, the seats left
// incomplete are chosen by contextual criticality over whole compositions, never by the greedy enumeration order.
// The frontier world is the captured pool (Codex 50%, Claude 19%): Architect, Debugger (diagnosis), Builder, Debugger (fix) and
// Test Designer are qualified only on two Codex models (four slots), and only terra can hold the Builders.

const BUILDERS = ["Builder", "Debugger (fix)"];
const builds = { buildAiTeam, buildEfficientTeam };
const seat = (team, role) => team.find(entry => entry.role === role);
const critOf = (team, role) => team.composition.criticality[role];

// Invariants that no composition may relax: cap, Builder provider unity, Reviewer independence, aptitude floors.
function assertHardInvariants(team, { independence = true } = {}) {
  for (const [model, count] of Object.entries(usageOf(team))) assert.ok(count <= 2, `${model} holds ${count} roles`);
  const builderProviders = new Set(team.filter(entry => BUILDERS.includes(entry.role) && entry.primary).map(entry => entry.primary.adapterId));
  assert.ok(builderProviders.size <= 1, `Builders span ${[...builderProviders]}`);
  const reviewer = seat(team, "Reviewer");
  if (independence && reviewer?.primary) assert.ok(!builderProviders.has(reviewer.primary.adapterId), "Reviewer shares a Builder provider");
  for (const entry of team.filter(peer => peer.primary && peer.selection?.evaluated)) {
    const chosen = entry.selection.evaluated.find(row => row.adapterId === entry.primary.adapterId && row.modelId === entry.primary.modelId);
    assert.ok(chosen && chosen.gapValue >= roleDemandFloor(entry.role) - 1e-9, `${entry.role} is seated below its aptitude floor`);
  }
}

for (const [name, build] of Object.entries(builds)) {
  test(`${name} frontier case: the cap leaves exactly the lowest-criticality contested seat incomplete`, () => {
    const team = buildFrontierTeam(build);
    // RED on the base: the greedy order left both Builders incomplete (two seats) while Architect and Debugger (diagnosis) held terra.
    assert.deepEqual(incompleteOf(team), ["Test Designer"]);
    for (const role of BUILDERS) assert.ok(seat(team, role).primary, `${role} must be seated`);
    assertHardInvariants(team);
    const trace = team.composition;
    assert.equal(trace.adopted, true);
    assert.deepEqual(trace.greedy.incompleteSeats, BUILDERS, "the greedy composition left both Builders incomplete");
    assert.deepEqual(trace.chosen.incompleteSeats, ["Test Designer"]);
    assert.ok(trace.chosen.coverage > trace.greedy.coverage, "the chosen composition covers more criticality");
    // The seat left out is never more critical than any seat it competes with for the two models that can hold it.
    const competing = ["Architect", "Debugger (diagnosis)", ...BUILDERS];
    for (const role of competing) assert.ok(critOf(team, "Test Designer") <= critOf(team, role), `Test Designer outranks ${role}`);
    // Reviewer independence moved the Reviewer to the other provider once the Builders were seated.
    assert.notEqual(seat(team, "Reviewer").primary.adapterId, seat(team, "Builder").primary.adapterId);
  });

  test(`${name} frontier case: the trace names covered and incomplete seats, constraints, alternatives and the justification`, () => {
    const team = buildFrontierTeam(build);
    const trace = team.composition;
    assert.deepEqual(trace.coveredSeats.sort(), LEGACY_DEFAULT_ROLES.filter(role => role !== "Test Designer").sort());
    assert.deepEqual(trace.incompleteSeats.map(item => item.role), ["Test Designer"]);
    assert.equal(trace.incompleteSeats[0].criticality, critOf(team, "Test Designer"));
    assert.match(trace.incompleteSeats[0].reason, /model cap \(2 of 2 roles used\)/);
    assert.ok(trace.constraints.some(text => /model cap: at most 2 roles per model/.test(text)));
    assert.ok(trace.constraints.some(text => /Reviewer provider independence/.test(text)));
    assert.ok(trace.alternatives.evaluated >= 2);
    const greedy = trace.alternatives.rejected.find(item => item.composition === "greedy");
    assert.match(greedy.reason, /lower coverage/);
    assert.deepEqual(greedy.incompleteSeats, BUILDERS);
    assert.equal(trace.search.exhausted, false);
    assert.ok(trace.search.nodes <= trace.search.maxNodes);
    assert.match(trace.justification, /Test Designer .*incomplete/);
    // Existing fields carry the per-seat explanation: restriction, discarded candidates and the reason text.
    const incomplete = seat(team, "Test Designer");
    assert.equal(incomplete.failureCode, "model_cap");
    assert.match(incomplete.restriction, /Strict model cap \(2\)/);
    assert.ok(incomplete.discardedCandidates.length >= 2);
    assert.equal(incomplete.composition, trace, "an incomplete seat of an adopted composition carries the trace");
    for (const role of ["Builder", "Debugger (fix)", "Reviewer"]) assert.match(seat(team, role).reason, /Composition repair/, `${role} explains the repair`);
  });
}

// Different tasks, different priorities: the same two models, different role sets, a different seat is left out each time.
// Every role qualifies on both models, so only the cap (four seats) and the criticality of the task's own roles decide.
const TASKS = {
  "light roles lose first": ["Explorer", "Architect", "Builder", "Debugger (fix)", "Test Runner", "Test Designer"],
  "a reviewer needs a seated Builder": ["Architect", "Builder", "Debugger (diagnosis)", "Debugger (fix)", "Test Designer", "Reviewer"],
  "the plan outranks its explorer": ["Architect", "Builder", "Debugger (diagnosis)", "Debugger (fix)", "Explorer"]
};
const EXPECTED_INCOMPLETE = {
  "light roles lose first": ["Explorer", "Test Runner"],
  "a reviewer needs a seated Builder": ["Debugger (fix)", "Test Designer"],
  "the plan outranks its explorer": ["Explorer"]
};

for (const [name, build] of Object.entries(builds)) {
  for (const [task, roles] of Object.entries(TASKS)) {
    test(`${name} priorities follow the task: ${task}`, () => {
      const team = buildSynthetic(roles, { build });
      assert.deepEqual(incompleteOf(team).sort(), EXPECTED_INCOMPLETE[task]);
      assertHardInvariants(team, { independence: false });
      // Criterion, not names: no incomplete seat is more critical than a seat that was filled in its place.
      const criticality = team.composition?.criticality ?? {};
      const seated = roles.filter(role => seat(team, role).primary);
      for (const role of incompleteOf(team)) {
        for (const other of seated) assert.ok((criticality[role] ?? 0) <= (criticality[other] ?? Infinity), `${role} is more critical than seated ${other}`);
      }
      assert.equal(seated.length, 2 * 2 > roles.length ? roles.length : 4, "every available slot is used");
    });
  }
}

test("criticality is contextual: dependents of the same role change with the team", () => {
  const withDependents = buildSynthetic(TASKS["light roles lose first"]);
  const alone = buildSynthetic(TASKS["the plan outranks its explorer"]);
  // Builder carries Test Runner and Test Designer as dependents in the first task and none in the second.
  assert.equal(critOf(withDependents, "Builder") - critOf(alone, "Builder"), 2);
  // The same registry role never has an absolute rank: a Reviewer outranks Debugger (fix) when a Builder is seated.
  const reviewing = buildSynthetic(TASKS["a reviewer needs a seated Builder"]);
  assert.ok(critOf(reviewing, "Reviewer") > critOf(reviewing, "Debugger (fix)"));
  assert.ok(seat(reviewing, "Reviewer").primary && !seat(reviewing, "Debugger (fix)").primary);
});

test("the result does not depend on the role or model enumeration order", () => {
  const signature = team => JSON.stringify({ seats: Object.fromEntries(Object.entries(seatsOf(team)).sort()), incomplete: incompleteOf(team).sort() });
  const permutations = roles => [roles, [...roles].reverse(), [...roles.slice(3), ...roles.slice(0, 3)], [roles[2], roles[0], roles[4], roles[1], roles[3], ...roles.slice(5)]];
  for (const [task, roles] of Object.entries(TASKS)) {
    for (const build of Object.values(builds)) {
      const reference = signature(buildSynthetic(roles, { build }));
      for (const order of permutations(roles)) assert.equal(signature(buildSynthetic(order, { build })), reference, `${task}: ${order.join(", ")}`);
    }
  }
  for (const build of Object.values(builds)) {
    const reference = signature(buildFrontierTeam(build));
    const roles = LEGACY_DEFAULT_ROLES;
    for (const order of permutations(roles)) {
      const capabilities = Object.fromEntries(order.map(role => [role, LEGACY_DEFAULT_ROLE_CAPABILITIES[role]]));
      assert.equal(signature(buildFrontierTeam(build, { roleCapabilities: capabilities })), reference, `frontier: ${order.join(", ")}`);
    }
    const reversedModels = frontierPool();
    reversedModels.models.reverse();
    assert.equal(signature(buildFrontierTeam(build, { pool: reversedModels })), reference, "frontier: models reversed");
  }
});

test("a real capacity shortage still leaves seats incomplete and explains them", () => {
  // One model, cap two: three roles cannot all be seated; the least critical is the one left, with the restriction named.
  for (const build of Object.values(builds)) {
    const roles = ["Architect", "Builder", "Explorer"];
    const team = buildSynthetic(roles, { modelCount: 1, build });
    assert.deepEqual(incompleteOf(team), ["Explorer"]);
    const left = seat(team, "Explorer");
    assert.equal(left.failureCode, "model_cap");
    assert.match(left.restriction, /Strict model cap \(2\)/);
    assert.deepEqual(left.discardedCandidates.map(item => item.candidateKey), ["codex::synthetic-1"]);
    assertHardInvariants(team, { independence: false });
    assert.ok(team.composition, "the search ran and recorded why no seat could be added");
    assert.equal(team.composition.search.exhausted, false);
    // Seats are never invented: with six roles on two models the shortage is exactly the roles beyond four.
    const many = buildSynthetic(TASKS["light roles lose first"], { build });
    assert.equal(incompleteOf(many).length, TASKS["light roles lose first"].length - 4);
  }
});

test("a team the cap can complete is not touched: no trace, same result with the search disabled", () => {
  const roles = onlySubset(["Architect", "Builder", "Test Runner", "Explorer"]);
  for (const build of Object.values(builds)) {
    const team = buildFrontierTeam(build, { roleCapabilities: roles });
    assert.deepEqual(incompleteOf(team), []);
    assert.equal(team.composition, undefined);
    assert.equal(team.every(entry => !("composition" in entry)), true);
    const disabled = buildFrontierTeam(build, { roleCapabilities: roles, options: { compositionSearchBudget: 1 } });
    assert.deepEqual(JSON.parse(JSON.stringify(team)), JSON.parse(JSON.stringify(disabled)));
  }
});

test("an exhausted search budget keeps the greedy composition and says so", () => {
  for (const build of Object.values(builds)) {
    const team = buildFrontierTeam(build, { options: { compositionSearchBudget: 3 } });
    // The greedy composition is kept: both Builders stay incomplete, exactly what the search would have repaired.
    assert.deepEqual(incompleteOf(team), BUILDERS);
    const trace = team.composition;
    assert.equal(trace.adopted, false);
    assert.equal(trace.search.exhausted, true);
    assert.equal(trace.search.maxNodes, 3);
    assert.ok(Number.isInteger(trace.search.evaluated) && trace.search.evaluated >= 0);
    assert.match(trace.justification, /ran out of its budget of 3 nodes/);
    assert.match(trace.justification, /greedy composition is kept/);
    assertHardInvariants(team);
    for (const entry of team) assert.equal("composition" in entry, !entry.primary, `${entry.role}: only incomplete seats carry the trace`);
    for (const entry of team.filter(peer => !peer.primary)) assert.equal(entry.composition, trace);
    // A larger budget restores the repaired composition, so the degradation is the budget and not the world.
    assert.deepEqual(incompleteOf(buildFrontierTeam(build, { options: { compositionSearchBudget: 20000 } })), ["Test Designer"]);
  }
  assert.equal(typeof buildFrontierTeam(buildAiTeam).composition.search.maxNodes, "number");
});

test("the trace is recorded on incomplete seats even when the greedy composition stands", () => {
  let found = 0;
  for (const build of Object.values(builds)) {
    const roles = TASKS["the plan outranks its explorer"];
    const team = buildSynthetic(roles, { build });
    assert.deepEqual(incompleteOf(team), ["Explorer"]);
    const left = seat(team, "Explorer");
    const trace = left.composition;
    assert.ok(trace, "the incomplete seat carries the trace");
    if (trace.adopted) continue;
    found++;
    assert.equal(trace.chosen, null);
    assert.ok(trace.constraints.length >= 2);
    assert.ok(trace.alternatives.evaluated >= 1);
    assert.equal(trace.alternatives.rejected[0].composition, "greedy");
    assert.match(trace.justification, /No valid composition covers more criticality/);
    assert.equal(trace.incompleteSeats[0].role, "Explorer");
    assert.match(trace.incompleteSeats[0].reason, /model cap/);
    assert.ok(seat(team, "Architect").composition === undefined, "seated seats are untouched");
  }
  assert.ok(found >= 1, "at least one build keeps the greedy composition in this world");
});

test("the repair never relaxes a hard constraint in other capacity worlds", () => {
  for (const codex of [8, 25, 50, 90]) {
    for (const build of Object.values(builds)) {
      const team = buildFrontierTeam(build, { providerCapacity: capacity(codex) });
      assertHardInvariants(team);
      for (const entry of team.filter(peer => !peer.primary)) assert.equal(entry.failureCode, "model_cap");
    }
  }
});

function onlySubset(names) {
  return Object.fromEntries(names.map(name => [name, LEGACY_DEFAULT_ROLE_CAPABILITIES[name]]));
}
