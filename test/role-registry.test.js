import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ROLE_REGISTRY, roleView, rolesWhere } from "../src/global/intelligence/role-registry.js";
import { ROLE_CAPABILITIES, ROLE_METRIC_WEIGHTS, ROLE_PROFILES, ALLOWED_ACTION_IDS, ESCALATION_SIGNAL_IDS, getRoleProfile } from "../src/global/intelligence/role-profiles.js";
import { ASSESSMENT_RAISED_ROLES, ROLE_WORK_VOLUME, roleDemandFloor, roleWorkVolume, nearEquivalenceBandFor, isLightRole } from "../src/global/intelligence/role-demand.js";
import { buildAiTeam, buildEfficientTeam, TECHNICAL_ROLES } from "../src/global/intelligence/model-intelligence.js";
import { KNOWN_ROLES } from "../src/global/team/project-analysis.js";
import { buildProjectStrategy } from "../src/global/team/project-strategy.js";

// Literal pre-refactor values, captured before role-registry.js existed.
const old = {
  "capabilities": {
    "Explorer": {
      "required": [
        "reasoning"
      ],
      "optional": [
        "instructionFollowing",
        "agenticExecution"
      ]
    },
    "Architect": {
      "required": [
        "reasoning",
        "coding",
        "agenticExecution"
      ],
      "optional": [
        "instructionFollowing"
      ]
    },
    "Builder": {
      "required": [
        "coding",
        "terminalExecution",
        "agenticExecution"
      ],
      "optional": [
        "softwareExecution",
        "instructionFollowing"
      ]
    },
    "Debugger (fix)": {
      "required": [
        "reasoning",
        "coding",
        "terminalExecution",
        "agenticExecution"
      ],
      "optional": [
        "softwareExecution"
      ]
    },
    "Test Runner": {
      "required": [
        "coding",
        "terminalExecution"
      ],
      "optional": [
        "responseTime"
      ]
    },
    "Reviewer": {
      "required": [
        "reasoning",
        "coding"
      ],
      "optional": []
    }
  },
  "metricWeights": {
    "Explorer": {
      "reasoning": 0.45,
      "agenticExecution": 0.25,
      "coding": 0.3
    },
    "Architect": {
      "reasoning": 0.4,
      "coding": 0.3,
      "agenticExecution": 0.3
    },
    "Builder": {
      "coding": 0.45,
      "agenticExecution": 0.3,
      "terminalExecution": 0.25
    },
    "Debugger (fix)": {
      "coding": 0.35,
      "terminalExecution": 0.3,
      "reasoning": 0.2,
      "agenticExecution": 0.15
    },
    "Test Runner": {
      "coding": 0.5,
      "terminalExecution": 0.3,
      "responseTime": 0.2
    },
    "Reviewer": {
      "coding": 0.5,
      "reasoning": 0.5
    }
  },
  "allowedActionIds": [
    "repo.read",
    "repo.search",
    "repo.inspect_history",
    "plan.write",
    "repo.write",
    "build.run",
    "lint.run",
    "test.run",
    "test.write",
    "review.write",
    "git.commit",
    "git.push",
    "pr.open"
  ],
  "escalationSignalIds": [
    "large_scope",
    "architectural_intent_required",
    "cross_subsystem",
    "high_reversal_cost",
    "plan_invalidated",
    "security_sensitive",
    "root_cause_not_found",
    "high_uncertainty"
  ]
};
const roles = ["Explorer", "Architect", "Builder", "Debugger (fix)", "Test Runner", "Reviewer"];
// Keep the historical golden's six-role input fixed, proving unchanged scoring.
// The new default roles and their policy are covered by role-split.test.js.
const goldenCapabilities = Object.fromEntries(roles.map(role => [role, ROLE_CAPABILITIES[role]]));
const renamedGolden = value => JSON.parse(JSON.stringify(value).replaceAll('Tester', 'Test Runner').replaceAll('Debugger', 'Debugger (fix)'));
function snapshot({ models, eligibility, profiles, scenarios }) {
  return scenarios.map(providerCapacity => ({
    quality: buildAiTeam(models, eligibility, null, goldenCapabilities, { providerCapacity }),
    efficient: buildEfficientTeam(models, eligibility, null, { providerCapacity, roleCapabilities: goldenCapabilities }),
    strategies: profiles.map(profile => buildProjectStrategy({
      fingerprint: "f",
      roleRequirements: [{ role: "Builder", capabilities: ["reasoning"], reason: "" }],
      ...profile
    }, { scoredAll: models, eligibility, registry: null, providerCapacity, now: Date.parse("2026-01-01T00:00:00Z") }, {
      model: { adapterId: "claude", modelId: "claude-opus-5-5" }
    }))
  }));
}

test("S41 all team and strategy outputs equal the pre-refactor golden", () => {
  // S13: standard-band Builder replaces the light-band seat in strategy scenarios 0/1.
  // T12b/F3: reason-only repair restores unchanged seats to their cost-only explanations.
  // Band reasons live outside classReason; identities, scores and coverage remain pinned.
  // S9: expected output repinned to catalog price position; golden assertions remain exact.
  // S1/S2: golden regenerated; build roles (Builder, Test Runner) lose frontier picks/fallbacks, Builder skips project raises, and quota-volume evidence cascades to Explorer.
  // S15 intentionally changes only the host-owned orchestrator fixture field; T21 adds selection.modelRoleCap.
  // F7 repin (explained seat by seat): the fixture pool holds claude-haiku-4-5 and claude-haiku-4-5-20251001, one physical model. Scenario 1 (Tester):
  // the dated copy no longer escapes the scaled cap of 1 that the Explorer already used on haiku, so the seat moves to the next qualified model with
  // room (gpt-6-luna). Scenario 2 (Tester): the same physical model keeps the second seat, now as the undated id (the diversity tiebreak that
  // preferred the unused phantom copy is gone). Evaluated rows of a merged id also carry the additive capIdentity.
  // F6 repin (explained seat by seat, no seat changes): every seat list of the golden keeps the same models; the only change is the additive
  // selection.providerCapExcess trace in scenario 1 (quality and efficient), where Codex ends with four technical roles. Architect and Debugger
  // were placed on Codex by the strict model cap repair and Tester is Codex's fourth technical seat in assignment order; none carried the trace
  // because the greedy pass writes it only for the seat it seats beyond the target. The composition search and the band preference did not
  // run in any golden scenario (no seat is left incomplete), so no seat moved.
  // D3 repin (Owner decision of 2026-12-07, ratified as D3, commit 0307825f5): modelRoleCompatibility returns frontier_labor for cohort-frontier models on labor roles.
  // Seat by seat, scenarios 0-3, quality and efficient lists: only the FALLBACK of Explorer (scenarios 0 and 3), Builder, Debugger (fix) and Test Runner (scenarios 0, 1
  // and 3; scenario 2 seats no Test Runner fallback) moves from claude-opus-5-5 to claude-sonnet-5-5, and claude-opus-5-5 leaves those seats' evaluated pools. Every primary
  // and every strategy seat (qualityTeam, efficientTeam, projectTeam, phase plan teams) is unchanged. The remaining leaf diffs are the additive signalSources (S15, c61d89bb1)
  // and capIdentity, plus the reasons, retention and corroboration values that follow from the fallback change.
  const golden = JSON.parse(readFileSync(new URL("./fixtures/role-registry-golden.json", import.meta.url)));
  assert.deepEqual(snapshot(renamedGolden(golden.inputs)), renamedGolden(golden.expected));
});
test("S41 derived views retain legacy order and unchanged contracts outside the bounded executor", () => {
  const legacy = view => Object.fromEntries(roles.map(role => [role, view[role]]));
  assert.deepEqual(Object.keys(ROLE_REGISTRY).slice(0, roles.length), roles);
  assert.deepEqual([...KNOWN_ROLES], Object.keys(ROLE_REGISTRY).filter(role => ROLE_REGISTRY[role].catalog !== "legacy")); // S4: legacy ids are migrated, never proposed
  assert.deepEqual(TECHNICAL_ROLES, Object.keys(ROLE_REGISTRY));
  assert.deepEqual(legacy(ROLE_CAPABILITIES), { ...old.capabilities, "Debugger (fix)": old.capabilities.Builder });
  assert.deepEqual(legacy(ROLE_METRIC_WEIGHTS), { ...old.metricWeights, "Debugger (fix)": old.metricWeights.Builder });
  assert.deepEqual(ALLOWED_ACTION_IDS, old.allowedActionIds);
  assert.deepEqual(ESCALATION_SIGNAL_IDS, old.escalationSignalIds);
  assert.deepEqual(ASSESSMENT_RAISED_ROLES, ["Reviewer", "Security Reviewer", "Technical Lead"]); // S4: legacy ids never raise floors; Technical Lead merges Architect and diagnosis
  assert.deepEqual(legacy(ROLE_WORK_VOLUME), {Builder:1, "Test Runner":.6,Explorer:.5, "Debugger (fix)":.3,Architect:.2,Reviewer:.2});
  assert.deepEqual(legacy(roleView("tier")), {Explorer:"light",Architect:"demanding",Builder:"standard", "Debugger (fix)":"standard", "Test Runner":"light",Reviewer:"demanding"});
  assert.deepEqual(legacy(roleView("nearEquivalenceBand")), {Explorer:.06,Architect:.03,Builder:.06, "Debugger (fix)":.06, "Test Runner":.06,Reviewer:.05});
  assert.deepEqual(rolesWhere("alwaysOn"), ["Explorer", "Technical Lead"]);
  assert.deepEqual(rolesWhere("orchestrator"), []); // S4: the Master Orchestrator is the user session, never a Kairo role
  assert.deepEqual(legacy(roleView("activation")), {
    Explorer: { always: true }, Architect: { any: [] }, // S4: legacy ids never activate
    Builder: { any: ["build-command", "known-stack"] },
    "Debugger (fix)": { any: [] },
    "Test Runner": { any: [] },
    Reviewer: { any: ["lint-command", "typecheck-command"], otherwise: "gap" }
  });
});
test("S41 registry deeply freezes role metadata and shares profile capabilities", () => {
  const frozen = value => { if (value && typeof value === "object") { assert.ok(Object.isFrozen(value)); for (const child of Object.values(value)) frozen(child); } };
  frozen(ROLE_REGISTRY);
  for (const role of Object.keys(ROLE_REGISTRY)) {
    assert.equal(ROLE_PROFILES[role], ROLE_REGISTRY[role].profile);
    assert.equal(getRoleProfile(role).capabilities, ROLE_CAPABILITIES[role]);
    assert.ok(ROLE_REGISTRY[role].activation);
  }
});
test("S41 unknown role fallbacks remain unchanged", () => {
  assert.equal(getRoleProfile("unknown"), null);
  assert.equal(roleDemandFloor("unknown"), .55);
  assert.equal(roleWorkVolume("unknown"), .2);
  assert.equal(nearEquivalenceBandFor("unknown"), .06);
  assert.equal(isLightRole("unknown"), false);
});


test("S40 catalog metadata has normalized required weights, split volume and closed actions", () => {
  const catalog = ["Frontend Builder", "Backend Builder", "Planner", "Security Reviewer", "DevOps", "Verifier", "Refactorer", "Documenter", "Deliverer"];
  for (const role of catalog) {
    const entry = ROLE_REGISTRY[role];
    assert.ok(entry, role);
    assert.equal(entry.technical, true);
    assert.ok(entry.activation);
    assert.ok(Math.abs(Object.values(entry.metricWeights).reduce((a, b) => a + b, 0) - 1) < 1e-9);
    for (const key of Object.keys(entry.metricWeights)) assert.ok(entry.capabilities.required.includes(key), `${role}: ${key}`);
    for (const id of entry.profile.allowedActionIds) assert.ok(ALLOWED_ACTION_IDS.includes(id));
    for (const id of entry.profile.escalationSignalIds) assert.ok(ESCALATION_SIGNAL_IDS.includes(id));
    assert.ok(TECHNICAL_ROLES.includes(role));
  }
  assert.equal(roleWorkVolume("Frontend Builder"), .5);
  assert.equal(roleWorkVolume("Backend Builder"), .5);
  assert.equal(roleWorkVolume("Verifier"), roleWorkVolume("Test Runner"));
  assert.deepEqual(ROLE_PROFILES.Verifier.allowedActionIds, ["test.run", "lint.run"]);
  assert.deepEqual(rolesWhere("orchestrator"), []); // S4: the Master Orchestrator is the user session, never a Kairo role
});

test("Deliverer is a light, delivery-only catalog role", () => {
  const entry = ROLE_REGISTRY.Deliverer;
  assert.equal(entry.tier, "light");
  assert.equal(entry.defaultTeam, false);
  assert.equal(entry.builder, false);
  assert.deepEqual(entry.activation, { any: ["gitRemote"] });
  assert.deepEqual(entry.profile.allowedActionIds, ["repo.read", "git.commit", "git.push", "pr.open"]);
});
