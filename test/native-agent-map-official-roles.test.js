// G2 (Official Team Readiness T5): the native agent map covers the nine official roles. A seat gets a native agent only
// through an existing mapping that the launch policy accepts; every other seat reports no_native_agent, and no agent is
// invented. The legacy role id "Test Runner" resolves to the registry name "Test Repro Runner". Offline: fixture agent
// files, no real ~/.claude.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  LAUNCH_REASON, NATIVE_AGENT_FOR_SEAT, OFFICIAL_SEAT_ROLES, nativeAgentCoverage, parseAgentFile, resolveSeatLaunch
} from "../src/global/team/native-agent-map.js";
import { evaluateAgentLaunch } from "../src/global/team/claude-hooks.js";
import { loadProjectRoleCatalog, WORK_ROLE_ALIASES } from "../src/global/intelligence/role-catalog.js";

const roleCatalog = loadProjectRoleCatalog({ projectRoot: null });
const NINE = ["Technical Lead", "Explorer", "Builder", "Documenter", "Quality Lead", "Test Repro Runner", "Reviewer", "Security Reviewer", "Deliverer"];
const agentFixture = async name => parseAgentFile(await readFile(new URL(`./fixtures/team-default/agents/${name}`, import.meta.url), "utf8"), name);

test("T5: the official seats are exactly the nine S3 roles; the coordinators are not seats", () => {
  assert.deepEqual([...OFFICIAL_SEAT_ROLES].sort(), [...NINE].sort());
  for (const role of ["Frontier Authority", "Execution Coordinator", "Delivery Coordinator", "Test Runner"]) assert.ok(!OFFICIAL_SEAT_ROLES.includes(role), role);
});

test("T5: the coverage names a native agent or no_native_agent for every official role on claude and codex", () => {
  const coverage = nativeAgentCoverage();
  assert.deepEqual(coverage.map(entry => entry.role), [...OFFICIAL_SEAT_ROLES]);
  // G1 correction: a Codex seat is launched through the governed bridge kairo-codex, never through a static team-*-codex wrapper.
  const expected = { "Builder:claude": "team-builder", "Builder:codex": "kairo-codex", "Test Repro Runner:claude": "team-test-runner", "Reviewer:codex": "kairo-codex" };
  for (const { role, providers } of coverage) {
    assert.deepEqual(Object.keys(providers), ["claude", "codex"], role);
    for (const [provider, entry] of Object.entries(providers)) {
      const agent = expected[`${role}:${provider}`];
      if (agent) assert.deepEqual(entry, { nativeAgent: agent, reasonCode: null, reason: null }, `${role} on ${provider}`);
      else {
        assert.equal(entry.nativeAgent, null, `${role} on ${provider}`);
        assert.equal(entry.reasonCode, LAUNCH_REASON.NO_NATIVE_AGENT);
        assert.match(entry.reason, new RegExp(`no existing native agent maps to ${role} on ${provider}`));
      }
    }
  }
});

test("T5: every mapped agent is accepted by the launch policy for its own role; no agent is invented", () => {
  for (const [role, byProvider] of Object.entries(NATIVE_AGENT_FOR_SEAT)) {
    assert.ok(OFFICIAL_SEAT_ROLES.includes(role), `${role} is an official seat (registry name)`);
    for (const agent of Object.values(byProvider)) {
      assert.equal(evaluateAgentLaunch(agent, roleCatalog, new Set()).allowed, true, agent);
      // The governed bridge serves every role (it holds no role, model or effort); every other mapped agent is registered for its own role.
      if (agent === "kairo-codex") assert.equal(WORK_ROLE_ALIASES[agent], undefined, "the bridge belongs to no role");
      else assert.equal(WORK_ROLE_ALIASES[agent], role, `${agent} is a registered agent of ${role}`);
    }
  }
});

test("T5: a seat named with the legacy id Test Runner resolves through the Test Repro Runner mapping", async () => {
  const installed = new Map([["team-test-runner", await agentFixture("team-test-runner.md")]]);
  const seat = { role: "Test Runner", provider: "claude", modelId: "claude-haiku-5-5" };
  const launch = resolveSeatLaunch({ seat, strictAgent: "kairo-test-runner", installedAgents: installed, userAgents: new Set(installed.keys()), roleCatalog });
  assert.equal(launch.agent, "team-test-runner");
  assert.equal(launch.source, "native-mapping");
  assert.equal(launch.launchable, true);
});

test("previous behavior: a registry-named seat with no mapping still reports no_native_agent", async () => {
  const installed = new Map([["team-builder", await agentFixture("team-builder.md")]]);
  for (const seat of [{ role: "Explorer", provider: "claude", modelId: "claude-haiku-5-5" }, { role: "Test Repro Runner", provider: "codex", modelId: "gpt-6.1-sol" }]) {
    const launch = resolveSeatLaunch({ seat, strictAgent: `kairo-${seat.role.toLowerCase().replace(/\s+/g, "-")}`, installedAgents: installed, userAgents: new Set(installed.keys()), roleCatalog });
    assert.equal(launch.launchable, false, seat.role);
    assert.equal(launch.reasonCode, LAUNCH_REASON.NO_NATIVE_AGENT, seat.role);
  }
});
