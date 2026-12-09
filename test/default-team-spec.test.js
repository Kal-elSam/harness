import test from "node:test";
import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { buildAiTeam } from "../src/global/intelligence/model-intelligence.js";
import { shippedStandardTeam, validateStandardTeam } from "../src/global/intelligence/standard-team.js";
import { ROLE_REGISTRY, modelRoleCompatibility } from "../src/global/intelligence/role-registry.js";
import { OFFICIAL_SEAT_ROLES } from "../src/global/team/native-agent-map.js";
import { resolveProjectRoute } from "../src/global/team/project-router.js";
import { baseline, fairRows, fairRow, quota, team, open, frontierWorld, noProjectWorld } from "./helpers/default-team-spec-world.js";

// S26/T32: characterization first, then six desired rules. TODO bodies execute
// once under node:test; a failing TODO is evidence, not a production fix.
// Pure selector cases establish reusable prerequisites, not a no-project product.

test("S26 today: setup --yes outside Git skips every team seat and performs no analysis", async t => {
  const world = await noProjectWorld(t);
  const out = world.setup();
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stderr, "");
  assert.deepEqual(out.calls, ["harness", "kit"]);
  assert.deepEqual(out.report.steps.find(step => step.name === "team steps 2-5"),
    { name: "team steps 2-5", status: "skipped", reason: "project is not a Git repository" });
  assert.equal(await world.strategy(), null);
  assert.deepEqual(await readdir(world.root), []);
  assert.deepEqual(await readdir(world.home), []);
});

test("S26 today: team analyze and team rebuild both reject a directory without Git", async t => {
  const world = await noProjectWorld(t);
  for (const action of ["analyze", "rebuild"]) {
    const out = await world.cli(action);
    assert.equal(out.exitCode, 1, action);
    assert.equal(out.result.ok, false, action);
    assert.equal(out.output.length, 1);
    assert.deepEqual(JSON.parse(out.output[0]), out.result);
  }
  assert.equal(await world.strategy(), null);
  assert.deepEqual(await readdir(world.root), []);
  assert.deepEqual(await readdir(world.home), []);
});

test("S26 today: direct buildAiTeam has six baseline roles, but no Builder and no seated authority in this pool", () => {
  const built = buildAiTeam(fairRows(), open);
  assert.deepEqual(built.map(entry => [entry.role, entry.primary?.modelId ?? null]), [
    // L126: the hard cap of two roles per model gives each cheap model two seats; the sixth seat goes to the next model with room.
    ["Explorer", "cheap"], ["Reviewer", "cheap-b"], ["Technical Lead", "cheap"],
    ["Quality Lead", "cheap-b"], ["Frontier Authority", null], ["Delivery Coordinator", "claude-haiku-6-1"]
  ]);
  assert.equal(built.some(entry => /orchestrator/i.test(entry.role)), false);
});

test("S26 today: a shipped fallback table exists, but measured synthetic identities need no table entry", () => {
  const standard = shippedStandardTeam();
  assert.deepEqual(validateStandardTeam(standard), { valid: true, errors: [] });
  assert.ok(standard.roles.Builder.length > 0);
  const rows = fairRows().map(row => ({ ...row, modelId: `unlisted-${row.modelId}` }));
  const listed = new Set(Object.values(standard.roles).flat().map(row => row.modelId));
  assert.ok(rows.every(row => !listed.has(row.modelId)));
  const built = team(rows, quota(80, 80));
  assert.equal(built.length, 6);
  assert.ok(built.every(entry => entry.seat && rows.some(row => row.modelId === entry.seat.modelId)));
  assert.ok(built.every(entry => !entry.standard));
});

test("S26 today: reusable selection filters other providers and below-floor aptitude and separates Builder/Reviewer", () => {
  const rows = [...fairRows(), fairRow("cursor", "outsider", 53, .001), fairRow("claude", "claude-haiku-6-4", 10, .001)];
  const built = team(rows, quota(20, 90));
  assert.ok(built.every(entry => entry.seat && ["codex", "claude"].includes(entry.seat.adapterId)));
  assert.ok(built.every(entry => !["outsider", "claude-haiku-6-4"].includes(entry.seat.modelId)));
  assert.notEqual(built.find(entry => entry.role === "Builder").seat.adapterId,
    built.find(entry => entry.role === "Reviewer").seat.adapterId);
});

test("S26 today: class gate excludes frontier from Builder and cell leads, but permits Reviewer", () => {
  const rows = frontierWorld(), authority = rows[1];
  for (const role of ["Builder", "Technical Lead", "Quality Lead"]) {
    assert.equal(modelRoleCompatibility(authority, role, rows).compatible, false, role);
  }
  for (const role of ["Frontier Authority", "Reviewer"]) {
    assert.equal(modelRoleCompatibility(authority, role, rows).compatible, true, role);
  }
});

test("S26 desired (1): a run without Git or project analysis produces a default team", { todo: true }, async t => {
  const world = await noProjectWorld(t);
  const out = world.setup();
  assert.equal(out.status, 0, out.stderr);
  assert.ok((await world.strategy())?.projectTeam?.length > 0, "setup left no team; team steps were skipped");
});

// S26 steps 1-2: the public no-project entry is resolveProjectRoute without a strategy. It covers the mandatory constraints of the
// method (verified access, minimum aptitude, only Claude and Codex, Builder/Reviewer provider separation) and no fixed table. The
// ordered quota/efficiency comparison and composition constraints stay those of the shared selector (case 3-4 above) and are not re-asserted.
test("S26 desired (2): the no-project entry applies the shared method: verified access and aptitude first, no fixed table", () => {
  const auto = (row, extra = {}) => ({ ...row, accessMode: "automatic", codingIndex: row.intelligenceIndex + 30, ...extra });
  const rows = [...fairRows(), fairRow("cursor", "outsider", 53, .001), fairRow("claude", "claude-haiku-6-4", 10, .001), fairRow("claude", "claude-haiku-6-5", 60, .001)].map(row => auto(row));
  const entitlement = { claude: Object.fromEntries(rows.filter(row => row.adapterId === "claude" && row.modelId !== "claude-haiku-6-5").map(row => [row.modelId, { status: "allowed", reason: null }])) };
  const inputs = { strategy: null, models: rows, eligibility: { codex: { ok: true }, claude: { ok: true }, cursor: { ok: true } }, modelEntitlement: entitlement,
    providerCapacity: quota(80, 80), teamProviders: ["codex", "claude"] };
  const seats = (overrides = inputs) => resolveProjectRoute({ role: "Builder", ...overrides }).bootstrap.team;
  const team = seats();
  // Official Team Readiness G1 (T9): the bootstrap responsibilities are the nine official seats; the first three are seated here.
  for (const role of ["Builder", "Reviewer", "Test Repro Runner"]) assert.ok(team.some(seat => seat.role === role), `${role} is seated`);
  assert.ok(team.every(seat => OFFICIAL_SEAT_ROLES.includes(seat.role)), "only official seats are seated");
  assert.ok(team.every(seat => ["codex", "claude"].includes(seat.provider) && !["outsider", "claude-haiku-6-5"].includes(seat.modelId)));
  // Light roles (Test Repro Runner, Explorer, Documenter, Deliverer) get their own lower aptitude band from the shared selector, so only the
  // other roles assert the floor here.
  assert.ok(team.filter(seat => ROLE_REGISTRY[seat.role].tier !== "light").every(seat => seat.modelId !== "claude-haiku-6-4"));
  assert.notEqual(team.find(seat => seat.role === "Builder").provider, team.find(seat => seat.role === "Reviewer").provider);
  // Claude rows keep a recognized line under the new name (billing slice 1 blocks an unrecognized Claude line); every name still changes.
  const renamed = rows.map(row => ({ ...row, modelId: row.adapterId === "claude" ? row.modelId.replace("-6-", "-7-") : `different-${row.modelId}` }));
  // The renamed world is the same world: the renamed counterpart of the unentitled claude-haiku-6-5 stays unentitled (with three roles the
  // seat count did not depend on it; with the nine official seats an extra accessible model changes the composition).
  const renamedEntitlement = { claude: Object.fromEntries(renamed.filter(row => row.adapterId === "claude" && row.modelId !== "claude-haiku-7-5").map(row => [row.modelId, { status: "allowed", reason: null }])) };
  const renamedTeam = seats({ ...inputs, models: renamed, modelEntitlement: renamedEntitlement });
  assert.equal(renamedTeam.length, team.length);
  assert.deepEqual(renamedTeam.map(seat => seat.role), team.map(seat => seat.role));
});

test("S26 desired (3): identical inputs give identical teams through the reusable selector", { todo: true }, () => {
  assert.deepEqual(baseline(), baseline());
  const renamed = fairRows().map(row => ({ ...row, modelId: `different-${row.modelId}` }));
  assert.deepEqual(team(renamed, quota(80, 80)), team(renamed, quota(80, 80)));
});

test("S26 desired (4): explanation identifies considered alternatives and their evidence", { todo: true }, () => {
  const entry = baseline().find(entry => entry.role === "Builder");
  assert.equal(entry.selection.evaluated.length, 2);
  assert.match(entry.reason, /evidence/i);
  for (const row of entry.selection.evaluated) assert.ok(entry.reason.includes(row.modelId), `explanation omits ${row.modelId}`);
});

test("S26 desired (5): Master Orchestrator stays the chosen host session, never launched or switched because of quota",
  { todo: "No public no-project host/session binding and launch interface exists; setup explicitly skips role initialization and sync." }, () => {
    assert.fail("Cannot exercise host session identity, no agent launch and quota-driven host stability through a no-project interface.");
  });

test("S26 desired (6): frontier is authority-only, never an ordinary default cell member", { todo: true }, () => {
  const rows = frontierWorld(), authority = rows[1];
  assert.equal(modelRoleCompatibility(authority, "Frontier Authority", rows).compatible, true);
  for (const role of ["Builder", "Technical Lead", "Quality Lead", "Reviewer"]) {
    assert.equal(modelRoleCompatibility(authority, role, rows).compatible, false, `${role} admits frontier as an ordinary seat`);
  }
  // On-demand activation itself has no no-project interface yet; this body
  // checks the necessary authority-only admission boundary, not an invented launch.
});
