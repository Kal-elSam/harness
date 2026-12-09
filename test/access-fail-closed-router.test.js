import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveProjectRoute, PROJECT_ROUTE_DECISION } from "../src/global/team/project-router.js";
import { resolveAssignmentAvailability } from "../src/global/team/assignment-availability.js";
import { isCatalogModelExecutable, isTeamModelExecutable } from "../src/global/team/team-exec.js";
import { routingInputCachePath } from "../src/global/team/routing-input-cache.js";
import { scoredModels } from "./helpers/synthetic-evidence.js";

// Access policy: an absent entitlement entry is NO EVIDENCE, never granted access, for adapters whose
// access proof is the entitlement map (Claude). Adapters proven another way behave as before.
const claude = { candidateKey: "claude::claude-opus-4-1", adapterId: "claude", modelId: "claude-opus-4-1", displayName: "Claude X", accessMode: "automatic" };
const codex = { candidateKey: "codex::gpt-x", adapterId: "codex", modelId: "gpt-x", displayName: "GPT X", accessMode: "automatic" };
const cursor = { candidateKey: "cursor::cur-x", adapterId: "cursor", modelId: "cur-x", displayName: "Cursor X", accessMode: "automatic" };

function route(model, modelEntitlement) {
  return resolveProjectRoute({
    role: "Builder",
    strategy: { status: "active", profileFingerprint: "fp", projectTeam: [{ role: "Builder", model, assignmentSource: "recommended" }] },
    eligibility: { [model.adapterId]: { ok: true } },
    // The fixture declares the provider of its seat as authorized (03B: a route without teamProviders is limited by the central default).
    teamProviders: [model.adapterId],
    // The seat carries benchmark evidence the scorer qualifies: the subject is access, not qualification (03B: an approved seat is not a qualified model).
    models: scoredModels([model]),
    modelEntitlement
  });
}

test("access unknown: an absent Claude entry is not executable and names the refresh command", () => {
  for (const map of [{}, { claude: {} }, { claude: { other: { status: "allowed" } } }]) {
    const result = route(claude, map);
    assert.equal(result.decision, PROJECT_ROUTE_DECISION.WAIT_FOR_PROJECT_TEAM, JSON.stringify(map));
    assert.match(result.why, /no access evidence/);
    assert.match(result.why, /kairo team verify-access --refresh/);
    assert.equal(result.blockedAssignment.model.modelId, "claude-opus-4-1");
  }
});

test("access inconclusive: an unverified Claude entry is not executable with its own reason text", () => {
  const result = route(claude, { claude: { "claude-opus-4-1": { status: "unverified", reason: null } } });
  assert.equal(result.decision, PROJECT_ROUTE_DECISION.WAIT_FOR_PROJECT_TEAM);
  assert.match(result.why, /unverified/);
  assert.doesNotMatch(result.why, /no access evidence/);
  assert.match(result.why, /kairo team verify-access --refresh/);
});

test("access denied blocks and access confirmed routes", () => {
  assert.equal(route(claude, { claude: { "claude-opus-4-1": { status: "denied", reason: "plan" } } }).decision, PROJECT_ROUTE_DECISION.WAIT_FOR_PROJECT_TEAM);
  assert.equal(route(claude, { claude: { "claude-opus-4-1": { status: "allowed" } } }).decision, PROJECT_ROUTE_DECISION.ROUTED);
});

test("access proven by another mechanism: Codex and Cursor with an empty map behave as before", () => {
  assert.equal(route(codex, {}).decision, PROJECT_ROUTE_DECISION.ROUTED);
  assert.equal(route(cursor, {}).decision, PROJECT_ROUTE_DECISION.ROUTED);
  assert.equal(route(cursor, { cursor: {} }).decision, PROJECT_ROUTE_DECISION.ROUTED);
});

test("a seat whose absent-evidence Claude model is blocked is replaced only by an allowed alternative", () => {
  const allowedAlt = { ...claude, candidateKey: "claude::claude-sonnet-4-1", modelId: "claude-sonnet-4-1", displayName: "Claude Y" };
  const result = resolveProjectRoute({
    role: "Builder",
    strategy: { status: "active", profileFingerprint: "fp", projectTeam: [{ role: "Builder", model: claude, fallback: allowedAlt, assignmentSource: "recommended" }] },
    eligibility: { claude: { ok: true } },
    models: scoredModels([claude, allowedAlt]),
    modelEntitlement: { claude: { "claude-sonnet-4-1": { status: "allowed" } } }
  });
  assert.equal(result.decision, PROJECT_ROUTE_DECISION.ROUTED);
  assert.equal(result.model.modelId, "claude-sonnet-4-1");
  assert.equal(result.blockedAssignment.model.modelId, "claude-opus-4-1");
});

test("assignment availability: absent Claude evidence is unavailable, allowed is available, Codex unchanged", () => {
  const absent = resolveAssignmentAvailability(claude, { eligibility: { claude: { ok: true } }, claudeEntitlement: {} });
  assert.equal(absent.available, false);
  assert.match(absent.warning, /no access evidence/);
  assert.equal(resolveAssignmentAvailability(claude, { eligibility: { claude: { ok: true } }, claudeEntitlement: { "claude-opus-4-1": { status: "allowed" } } }).available, true);
  assert.equal(resolveAssignmentAvailability(codex, { eligibility: { codex: { ok: true } }, claudeEntitlement: {} }).available, true);
});

test("dispatch: catalog executability refuses an unverified Claude model and accepts Codex catalog evidence", async () => {
  const readCatalogs = async () => [
    { adapterId: "claude", models: [{ id: "claude-opus-4-1", displayName: "Claude X" }] },
    { adapterId: "codex", models: [{ id: "gpt-x", displayName: "GPT X" }] }
  ];
  assert.equal(await isCatalogModelExecutable({ provider: "claude", model: "claude-opus-4-1", readCatalogs }), false);
  assert.equal(await isCatalogModelExecutable({ provider: "codex", model: "gpt-x", readCatalogs }), true);
});

test("dispatch: cached executability refuses an absent or unverified Claude entry and accepts an allowed one", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "access-fail-closed-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const path = routingInputCachePath(home, home);
  await mkdir(join(path, ".."), { recursive: true });
  const cache = { schema: "kairo.routing-input-cache/v2", generatedAt: 10000000,
    models: [{ adapterId: "claude", modelId: "claude-opus-4-1", accessMode: "automatic" }], eligibility: { claude: { ok: true } } };
  const input = { homeDir: home, projectRoot: home, provider: "claude", model: "claude-opus-4-1", now: () => 10000000 };
  for (const [change, expected] of [
    [{}, false],
    [{ modelEntitlement: { claude: {} } }, false],
    [{ modelEntitlement: { claude: { "claude-opus-4-1": { status: "unverified" } } } }, false],
    [{ modelEntitlement: { claude: { "claude-opus-4-1": { status: "allowed" } } } }, true]
  ]) {
    await writeFile(path, JSON.stringify({ ...cache, ...change }));
    assert.equal(await isTeamModelExecutable(input), expected, JSON.stringify(change));
  }
});

test("verify-access prints the cause of an inconclusive Claude probe only when present", async (t) => {
  const { parseArgs } = await import("../src/cli.js");
  const { runTeamCli } = await import("../src/global/team/team-cli.js");
  const { createConversationService } = await import("../src/global/team/service.js");
  const homeDir = await mkdtemp(join(tmpdir(), "verify-access-cause-"));
  t.after(() => rm(homeDir, { recursive: true, force: true }));
  const NOW = Date.parse("2026-11-02T12:00:00Z");
  const service = createConversationService({ homeDir, now: () => NOW, resolveRoot: async cwd => cwd, recoverRuns: async () => {},
    inspectExecutionAdapters: () => [{ id: "claude", available: true, launchable: true }],
    readClaudeModels: () => ({ models: [{ id: "claude-haiku-4-1" }, { id: "claude-opus-4-2" }] }),
    verifyClaudeSubscriptionAuth: async () => ({ subscriptionType: "pro" }),
    probeClaudeModelEntitlements: async ({ modelIds }) => modelIds.map((modelId, index) => ({ modelId, status: "unverified",
      reason: "claude entitlement probe timed out", ...(index === 0 ? { cause: "timeout" } : {}), probedAt: new Date(NOW).toISOString() })) });
  const { options } = parseArgs(["team", "verify-access", "--cwd", homeDir, "--refresh"]);
  const lines = [];
  const before = process.exitCode;
  try {
    await runTeamCli(options, { homeDir, resolveRoot: async cwd => cwd, getService: () => service, teamProviders: ["claude"], log: line => lines.push(line) });
  } finally { process.exitCode = before; }
  const output = lines.join("\n");
  assert.match(output, /claude-haiku-4-1: unverified(?: \(probe_timeout\))?;.*\(cause: timeout\)/);
  assert.doesNotMatch(output.split("\n").find(line => line.includes("claude-opus-4-2:")), /cause:/);
});
