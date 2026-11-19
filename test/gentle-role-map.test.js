import test from "node:test";
import assert from "node:assert/strict";
import { ROLE_REGISTRY } from "../src/global/intelligence/role-registry.js";

const load = () => import("../src/global/intelligence/gentle-role-map.js");
const assignment = (role, modelId = `${role}-model`, effort) => ({
  role,
  model: { adapterId: "claude", modelId, ...(effort === undefined ? {} : { effort }) },
  assignmentSource: "recommended"
});

test("Explorer maps to odd-explorer using the registry role ID", async () => {
  const { GENTLE_ROLE_MAP, mapGentleRolePicks } = await load();
  assert.equal(GENTLE_ROLE_MAP.Explorer, "odd-explorer");
  assert.deepEqual(mapGentleRolePicks([assignment("Explorer")]).picks, {
    "odd-explorer": { role: "Explorer", model: "Explorer-model", adapterId: "claude" }
  });
  assert.ok(Object.keys(GENTLE_ROLE_MAP).every(role => Object.hasOwn(ROLE_REGISTRY, role)));
});

test("every implementation role maps to odd-worker", async () => {
  const { GENTLE_ROLE_MAP, mapGentleRolePicks } = await load();
  for (const role of ["Builder", "Frontend Builder", "Backend Builder", "Debugger (fix)", "Refactorer"]) {
    assert.equal(GENTLE_ROLE_MAP[role], "odd-worker");
    assert.deepEqual(mapGentleRolePicks([assignment(role)]).picks, {
      "odd-worker": { role, model: `${role}-model`, adapterId: "claude" }
    });
  }
});

test("Test Runner and Verifier map to odd-verify", async () => {
  const { GENTLE_ROLE_MAP, mapGentleRolePicks } = await load();
  for (const role of ["Test Runner", "Verifier"]) {
    assert.equal(GENTLE_ROLE_MAP[role], "odd-verify");
    assert.deepEqual(mapGentleRolePicks([assignment(role)]).picks, {
      "odd-verify": { role, model: `${role}-model`, adapterId: "claude" }
    });
  }
});

test("every role without an ODD counterpart is reported with its assigned model", async () => {
  const { GENTLE_ROLE_MAP, mapGentleRolePicks } = await load();
  const roles = Object.keys(ROLE_REGISTRY).filter(role => !Object.hasOwn(GENTLE_ROLE_MAP, role));
  assert.deepEqual(new Set(roles), new Set(["Architect", "Reviewer", "Planner", "Security Reviewer", "DevOps", "Documenter", "Deliverer", "Debugger (diagnosis)", "Test Designer", "Technical Lead", "Execution Coordinator", "Frontier Authority", "Delivery Coordinator", "Researcher", "Change Verifier"])); // Step 4: the two available responsibilities have no ODD counterpart and are reported unmapped. S4: Technical Lead and Execution Coordinator have no ODD counterpart; Quality Lead and Test Repro Runner map to odd-verify; S21 adds Frontier Authority and Delivery Coordinator, also without ODD counterpart.
  const result = mapGentleRolePicks([...roles.map(role => assignment(role)), assignment("Future Role")]);
  assert.deepEqual(result.picks, {});
  assert.deepEqual(result.unmapped, [...roles, "Future Role"].map(role => ({ role, model: `${role}-model`, adapterId: "claude" })));
});

test("Builder wins worker collisions and all other candidates remain visible", async () => {
  const { mapGentleRolePicks } = await load();
  const roles = ["Refactorer", "Backend Builder", "Frontend Builder", "Debugger (fix)", "Builder"];
  const team = roles.map(role => assignment(role));
  const result = mapGentleRolePicks(team);
  assert.deepEqual(result.picks["odd-worker"], { role: "Builder", model: "Builder-model", adapterId: "claude" });
  const expected = Object.keys(ROLE_REGISTRY).filter(role => roles.includes(role) && role !== "Builder");
  assert.deepEqual(result.alternatives["odd-worker"], expected.map(role => ({ role, model: `${role}-model`, adapterId: "claude" })));
  assert.deepEqual(mapGentleRolePicks([...team].reverse()), result);
});

test("Quality Lead wins over Test Repro Runner and Test Runner and retains them as alternatives", async () => {
  const { mapGentleRolePicks } = await load();
  const team = [assignment("Test Runner"), assignment("Test Repro Runner"), assignment("Quality Lead")];
  const result = mapGentleRolePicks(team);
  assert.deepEqual(result.picks["odd-verify"], { role: "Quality Lead", model: "Quality Lead-model", adapterId: "claude" });
  assert.deepEqual(result.alternatives["odd-verify"].map(row => row.role).sort(), ["Test Repro Runner", "Test Runner"]);
  assert.deepEqual(mapGentleRolePicks([...team].reverse()), result);
});

test("registry order resolves collisions without a generic role", async () => {
  const { mapGentleRolePicks } = await load();
  const roles = ["Frontend Builder", "Backend Builder", "Refactorer", "Debugger (fix)"];
  const ordered = Object.keys(ROLE_REGISTRY).filter(role => roles.includes(role));
  const result = mapGentleRolePicks(roles.map(role => assignment(role)));
  assert.deepEqual(result.picks["odd-worker"], { role: ordered[0], model: `${ordered[0]}-model`, adapterId: "claude" });
  assert.deepEqual(result.alternatives["odd-worker"], ordered.slice(1).map(role => ({ role, model: `${role}-model`, adapterId: "claude" })));
});

test("empty and partial teams do not invent picks", async () => {
  const { mapGentleRolePicks } = await load();
  assert.deepEqual(mapGentleRolePicks(), { picks: {}, unmapped: [], incompatible: [], alternatives: {} });
  assert.deepEqual(mapGentleRolePicks([]), { picks: {}, unmapped: [], incompatible: [], alternatives: {} });
  assert.deepEqual(mapGentleRolePicks([assignment("Test Runner")]), {
    picks: { "odd-verify": { role: "Test Runner", model: "Test Runner-model", adapterId: "claude" } }, unmapped: [], incompatible: [], alternatives: {}
  });
  assert.deepEqual(mapGentleRolePicks([{ role: "Explorer", model: null }]).picks, {
    "odd-explorer": { role: "Explorer", model: null }
  });
});

test("optional effort survives in picks and alternative candidates without mutating inputs", async () => {
  const { mapGentleRolePicks } = await load();
  const team = [assignment("Builder", "builder", "high"), assignment("Debugger (fix)", "debugger", "medium")];
  const before = structuredClone(team);
  const result = mapGentleRolePicks(team);
  assert.deepEqual(result.picks["odd-worker"], { role: "Builder", model: "builder", adapterId: "claude", effort: "high" });
  assert.deepEqual(result.alternatives["odd-worker"], [{ role: "Debugger (fix)", model: "debugger", adapterId: "claude", effort: "medium" }]);
  assert.deepEqual(team, before);
});

test("non-Claude assignment is reported incompatible, never as a pick", async () => {
  const { mapGentleRolePicks, CLAUDE_ADAPTER_ID } = await load();
  const { TEAM_PROVIDERS } = await import("../src/global/intelligence/role-demand.js");
  assert.ok(TEAM_PROVIDERS.includes(CLAUDE_ADAPTER_ID));
  const codex = { role: "Builder", model: { adapterId: "codex", modelId: "gpt-x" } };
  const result = mapGentleRolePicks([codex, assignment("Verifier")]);
  assert.equal(result.picks["odd-worker"], undefined);
  assert.deepEqual(result.incompatible, [
    { role: "Builder", model: "gpt-x", adapterId: "codex", reason: 'role "Builder" model "gpt-x" is assigned to adapter "codex", not Claude' }
  ]);
  assert.deepEqual(result.picks["odd-verify"], { role: "Verifier", model: "Verifier-model", adapterId: "claude" });
});
