import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import { spawnSync, execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveProjectRoute, PROJECT_ROUTE_DECISION } from "../src/global/team/project-router.js";
import { runTeamRouteCli, writeRoutingInputCache } from "../src/global/team/routing-input-cache.js";
import { writeProjectStrategy } from "../src/global/team/project-strategy-store.js";
import { createConversationService } from "../src/global/team/service.js";
import { buildAiTeam } from "../src/global/intelligence/model-intelligence.js";
import { currentRegistry, roleIdsOnRead } from "../src/global/intelligence/role-registry.js";

// S26 steps 1 and 2: a repository without a project strategy gets a provisional, non persisted bootstrap team
// (Builder, Test Runner, Reviewer) and routes with the per-task admission contract inside that ephemeral context only.
const BOOTSTRAP_ROLES = ["Builder", "Test Repro Runner", "Reviewer"];
const row = (adapterId, modelId, score, extra = {}) => ({
  adapterId, modelId, displayName: modelId, accessMode: "automatic", intelligenceIndex: score, codingIndex: score + 30,
  gpqa: score / 62.5, hle: score / 62.5, priceInputPerMTok: 1, priceOutputPerMTok: 1, ...extra
});
const world = (overrides = {}) => {
  const models = overrides.models ?? [row("codex", "alpha-1", 50), row("codex", "alpha-2", 50), row("claude", "beta-1", 49), row("claude", "beta-2", 49)];
  return {
    models, eligibility: { codex: { ok: true }, claude: { ok: true } },
    modelEntitlement: { claude: Object.fromEntries(models.filter(model => model.adapterId === "claude").map(model => [model.modelId, { status: "allowed", reason: null }])) },
    providerCapacity: { codex: { quotaRemainingPercent: 80, quotaPaceFactor: 1 }, claude: { quotaRemainingPercent: 80, quotaPaceFactor: 1 } },
    teamProviders: ["codex", "claude"], ...overrides
  };
};
const route = (role, overrides = {}) => resolveProjectRoute({ role, strategy: null, ...world(overrides) });

test("no strategy: provisional bootstrap with the three minimal responsibilities, never approved, persisted or launchable", () => {
  const result = route("Builder");
  assert.equal(result.decision, PROJECT_ROUTE_DECISION.WAIT_FOR_PROJECT_TEAM);
  assert.match(result.why, /No project strategy exists yet/);
  assert.equal(result.provider, null);
  assert.equal(result.model, null);
  const { bootstrap } = result;
  assert.equal(bootstrap.provisional, true);
  assert.equal(bootstrap.persisted, false);
  assert.equal(bootstrap.approved, false);
  assert.equal(bootstrap.launchPermitted, false);
  assert.equal(bootstrap.humanConfirmationRequired, true);
  assert.equal(bootstrap.admissionActive, true);
  assert.deepEqual(bootstrap.team.map(seat => seat.role), BOOTSTRAP_ROLES);
  for (const seat of bootstrap.team) assert.ok(seat.provider && seat.modelId, `${seat.role} has no dynamic candidate`);
  assert.equal(bootstrap.route.decision, PROJECT_ROUTE_DECISION.ROUTED);
  assert.equal(bootstrap.route.role, "Builder");
});

test("bootstrap candidates come from the supplied catalog, never from fixed model ids", () => {
  const renamed = [row("codex", "zz-9", 50), row("codex", "zz-8", 50), row("claude", "qq-1", 49), row("claude", "qq-2", 49)];
  const { bootstrap } = route("Builder", { models: renamed });
  const supplied = new Set(renamed.map(model => model.modelId));
  assert.ok(bootstrap.team.length >= 2);
  for (const seat of bootstrap.team) assert.ok(supplied.has(seat.modelId), `${seat.modelId} is not in the supplied catalog`);
});

test("the bootstrap team is the shared selector's answer for the same inputs", () => {
  const inputs = world();
  const registry = currentRegistry();
  const capabilities = Object.fromEntries(BOOTSTRAP_ROLES.map(role => [role, registry[role].capabilities]));
  const expected = buildAiTeam(inputs.models, inputs.eligibility, null, capabilities, { roleCatalog: { registry }, providerCapacity: inputs.providerCapacity, teamProviders: inputs.teamProviders })
    .map(entry => [entry.role, entry.primary?.adapterId, entry.primary?.modelId]).filter(([, adapter]) => adapter);
  const { bootstrap } = route("Builder");
  assert.deepEqual(bootstrap.team.map(seat => [seat.role, seat.provider, seat.modelId]), expected);
  assert.deepEqual(roleIdsOnRead("Test Runner"), ["Test Repro Runner"]);
});

test("a candidate without access evidence or without capability evidence is never presented as executable", () => {
  const pending = row("claude", "pending-claude", 80);          // no entitlement entry: Claude access is unverified
  const unscored = row("codex", "unscored-codex", 90, { evidenceStatus: "unscored" });
  const models = [row("codex", "alpha-1", 50), row("codex", "alpha-2", 50), row("claude", "beta-1", 49), row("claude", "beta-2", 49), pending, unscored];
  const inputs = world({ models });
  delete inputs.modelEntitlement.claude["pending-claude"];
  const { bootstrap } = resolveProjectRoute({ role: "Builder", strategy: null, ...inputs });
  const ids = bootstrap.team.map(seat => seat.modelId);
  assert.ok(!ids.includes("pending-claude") && !ids.includes("unscored-codex"), ids.join(","));
  assert.ok(bootstrap.team.every(seat => seat.executable === true));
});

test("extra cost and credit family candidates need explicit consent and are not seated", () => {
  const fable = row("claude", "claude-fable-5-1", 95);
  const models = [row("codex", "alpha-1", 50), row("codex", "alpha-2", 50), row("claude", "beta-1", 49), fable];
  const { bootstrap } = route("Reviewer", { models });
  assert.ok(!bootstrap.team.some(seat => seat.modelId === "claude-fable-5-1"));
  assert.deepEqual(bootstrap.excluded.filter(item => item.modelId === "claude-fable-5-1").map(item => item.reason), ["explicit_consent_required"]);
});

test("no eligible Builder: blocking decision with a cause code and an actionable remedy, never an empty route", () => {
  const manual = [row("codex", "alpha-1", 50, { accessMode: "manual" })];
  for (const overrides of [{ models: [] }, { models: manual }, { eligibility: { codex: { ok: false }, claude: { ok: false } } }]) {
    const result = route("Builder", overrides);
    assert.equal(result.decision, PROJECT_ROUTE_DECISION.WAIT_FOR_PROJECT_TEAM);
    assert.equal(result.blockedReason, "bootstrap_no_eligible_builder");
    assert.equal(typeof result.remedy, "string");
    assert.ok(result.remedy.length > 20);
    assert.equal(result.model, null);
    assert.equal(result.bootstrap.team.find(seat => seat.role === "Builder"), undefined);
    assert.equal(result.bootstrap.route, null);
    assert.match(result.why, /No project strategy exists yet/);
  }
});

test("a Reviewer with no independent provider reports human approval required, never a certified review", () => {
  const onlyCodex = [row("codex", "alpha-1", 50), row("codex", "alpha-2", 50)];
  const { bootstrap } = route("Reviewer", { models: onlyCodex });
  assert.equal(bootstrap.team.some(seat => seat.role === "Reviewer"), false);
  assert.equal(bootstrap.reviewer.humanApprovalRequired, true);
  assert.equal(bootstrap.reviewer.certified, false);
  assert.notEqual(bootstrap.route?.independence, "independent");
});

test("independence is decided per task by effective authors: a Reviewer sharing an author provider is never certified", () => {
  // Unknown authors: the Reviewer is routed but never certified.
  const unknown = route("Reviewer");
  assert.equal(unknown.bootstrap.reviewer.certified, false);
  assert.equal(unknown.bootstrap.reviewer.humanApprovalRequired, true);
  // Authors known and outside the Reviewer provider: certified for this task only.
  const claudeWrote = route("Reviewer", { excludedProviders: ["claude"] });
  assert.equal(claudeWrote.bootstrap.route.decision, PROJECT_ROUTE_DECISION.ROUTED);
  assert.equal(claudeWrote.bootstrap.route.provider, "codex");
  assert.equal(claudeWrote.bootstrap.reviewer.certified, true);
  // Both providers wrote: no independent Reviewer exists, so no route and no certification.
  const bothWrote = route("Reviewer", { excludedProviders: ["claude", "codex"] });
  assert.notEqual(bothWrote.bootstrap.route?.decision, PROJECT_ROUTE_DECISION.ROUTED);
  assert.equal(bothWrote.bootstrap.reviewer.certified, false);
  assert.equal(bothWrote.bootstrap.reviewer.humanApprovalRequired, true);
  // The author provider is excluded for its own review even when the Reviewer seat sat there.
  const codexWrote = route("Reviewer", { excludedProviders: ["codex"] });
  assert.notEqual(codexWrote.bootstrap.route?.provider, "codex");
});

test("per-task admission: the team-wide Builder provider veto does not run in the bootstrap, and still runs for a configured team", () => {
  const inputs = world({ providerCapacity: { codex: { quotaRemainingPercent: 80, quotaPaceFactor: 1 }, claude: { quotaRemainingPercent: 80, quotaPaceFactor: 1 } } });
  const { bootstrap } = resolveProjectRoute({ role: "Builder", strategy: null, ...inputs });
  const builderSeat = bootstrap.team.find(seat => seat.role === "Builder");
  const otherProvider = builderSeat.provider === "codex" ? "claude" : "codex";
  // The task's authors exclude the Builder seat provider: under admission the other provider's Builder is considered.
  const perTask = resolveProjectRoute({ role: "Builder", strategy: null, ...inputs, excludedProviders: [builderSeat.provider] });
  assert.equal(perTask.bootstrap.route.decision, PROJECT_ROUTE_DECISION.ROUTED);
  assert.equal(perTask.bootstrap.route.provider, otherProvider);
  // Control: the same seats as a configured (approved) team keep the one-provider Builder pin and refuse the other provider.
  const configured = { status: "active", profileFingerprint: "fp", projectTeam: bootstrap.team.map(seat => ({ role: seat.role, model: inputs.models.find(model => model.modelId === seat.modelId), assignmentSource: "recommended" })) };
  const control = resolveProjectRoute({ role: "Builder", strategy: configured, ...inputs, excludedProviders: [builderSeat.provider] });
  assert.notEqual(control.provider, otherProvider);
});

test("two roles per model stay enforced for the bootstrap team", () => {
  const inputs = world();
  const { bootstrap } = resolveProjectRoute({ role: "Builder", strategy: null, ...inputs });
  const holders = bootstrap.team.reduce((count, seat) => count.set(`${seat.provider}/${seat.modelId}`, (count.get(`${seat.provider}/${seat.modelId}`) ?? 0) + 1), new Map());
  for (const [key, count] of holders) assert.ok(count <= 2, `${key} holds ${count} seats`);
  const full = bootstrap.team.find(seat => seat.role === "Builder");
  const occupancy = [{ role: "Reviewer", adapterId: full.provider, modelId: full.modelId }, { role: "Test Repro Runner", adapterId: full.provider, modelId: full.modelId }];
  const capped = resolveProjectRoute({ role: "Builder", strategy: null, ...inputs, assignedRoles: occupancy });
  assert.ok(capped.bootstrap.route.decision !== PROJECT_ROUTE_DECISION.ROUTED || capped.bootstrap.route.model.modelId !== full.modelId,
    "a third role landed on a full model");
  const single = route("Builder", { models: [row("codex", "alpha-1", 50)], teamProviders: ["codex"] });
  const singleHolders = single.bootstrap.team.filter(seat => seat.modelId === "alpha-1");
  assert.ok(singleHolders.length <= 2);
});

test("configured projects keep their behavior: suggested, stale and active strategies get no bootstrap", () => {
  const model = row("codex", "alpha-1", 50);
  const suggested = resolveProjectRoute({ role: "Builder", strategy: { status: "suggested", profileFingerprint: "fp-1", projectTeam: [{ role: "Builder", model, assignmentSource: "recommended" }] }, ...world() });
  assert.equal(suggested.decision, PROJECT_ROUTE_DECISION.WAIT_FOR_PROJECT_TEAM);
  assert.match(suggested.why, /SUGGESTED, not ACTIVE/);
  assert.equal("bootstrap" in suggested, false);
  const stale = resolveProjectRoute({ role: "Builder", strategy: { status: "stale", profileFingerprint: "fp-1", projectTeam: [] }, ...world() });
  assert.match(stale.why, /STALE, not ACTIVE/);
  assert.equal("bootstrap" in stale, false);
  const active = resolveProjectRoute({ role: "Builder", strategy: { status: "active", profileFingerprint: "fp-1", projectTeam: [{ role: "Builder", model, assignmentSource: "recommended" }] }, ...world() });
  assert.equal(active.decision, PROJECT_ROUTE_DECISION.ROUTED);
  assert.equal(active.provider, "codex");
  assert.equal("bootstrap" in active, false);
});

async function treeDigest(dir) {
  const hash = createHash("sha256");
  const walk = async current => {
    for (const name of (await readdir(current)).sort()) {
      const path = join(current, name), info = await stat(path);
      hash.update(`${path.slice(dir.length)}:${info.isDirectory() ? "d" : info.size}\n`);
      if (info.isDirectory()) await walk(path); else hash.update(await readFile(path));
    }
  };
  await walk(dir);
  return hash.digest("hex");
}

// Public CLI: a scratch HOME and a fresh Git repository without .kairo. Nothing here may create a strategy or an approval.
async function cliWorld(t) {
  const base = await mkdtemp(join(tmpdir(), "kairo-bootstrap-cli-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const home = join(base, "home"), repo = join(base, "repo");
  await mkdir(home);
  await mkdir(repo);
  execFileSync("git", ["init", "-q", repo]);
  const env = { ...process.env, HOME: home, HARNESS_HOME: home };
  for (const key of ["KAIRO_HOST", "CODEX_THREAD_ID", "CODEX_SESSION_ID", "CLAUDECODE", "OPENCODE_CLIENT"]) delete env[key];
  const cli = (...args) => spawnSync(process.execPath, [resolve("bin/kairo.js"), "team", "route", "--cwd", repo, "--json", ...args], { env, encoding: "utf8" });
  const inProcess = async (options, deps = {}) => {
    const lines = [], saved = process.exitCode;
    process.exitCode = 0;
    try { await runTeamRouteCli({ cwd: repo, json: true, ...options }, { homeDir: home, env: {}, log: line => lines.push(line), resolveRoot: async () => repo, ...deps }); return { exitCode: process.exitCode, route: JSON.parse(lines[0]) }; }
    finally { process.exitCode = saved; }
  };
  const cache = (overrides = {}) => writeRoutingInputCache(home, repo, { generatedAt: Date.now(), ...routeInputs(), registry: [], roles: {}, ...overrides });
  return { home, repo, cli, inProcess, cache };
}
const routeInputs = () => { const { models, eligibility, modelEntitlement, providerCapacity } = world(); return { models, eligibility, modelEntitlement, providerCapacity }; };

test("CLI on a fresh repo without .kairo: explainable block with cause and remedy, exit 0, nothing written", async t => {
  const w = await cliWorld(t);
  const before = await treeDigest(w.home);
  const out = w.cli("--role", "Builder");
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stderr, "");
  const route = JSON.parse(out.stdout);
  assert.equal(route.decision, PROJECT_ROUTE_DECISION.WAIT_FOR_PROJECT_TEAM);
  assert.equal(route.blockedReason, "bootstrap_no_eligible_builder");
  assert.match(route.remedy, /kairo team analyze/);
  assert.equal(route.bootstrap.provisional, true);
  assert.equal(route.bootstrap.launchPermitted, false);
  assert.equal(route.provider, null);
  assert.equal(await treeDigest(w.home), before);
  assert.deepEqual(await readdir(w.home), []);
});

test("CLI with fresh routing inputs and no strategy: provisional bootstrap team, never launchable, nothing written", async t => {
  const w = await cliWorld(t);
  await w.cache();
  const before = await treeDigest(w.home);
  const out = w.cli("--role", "Builder");
  assert.equal(out.status, 0, out.stderr);
  const route = JSON.parse(out.stdout);
  assert.equal(route.decision, PROJECT_ROUTE_DECISION.WAIT_FOR_PROJECT_TEAM);
  assert.equal(route.blockedReason, "bootstrap_provisional");
  assert.deepEqual(route.bootstrap.team.map(seat => seat.role), BOOTSTRAP_ROLES);
  assert.equal(route.bootstrap.route.decision, PROJECT_ROUTE_DECISION.ROUTED);
  assert.equal(route.bootstrap.approved, false);
  assert.equal(await treeDigest(w.home), before);
  const files = JSON.stringify(await readdir(w.home, { recursive: true }));
  assert.ok(!/strategy|approval/i.test(files.replace(/routing-input-cache/g, "")), files);
});

test("CLI never presents a stale routing cache as executable bootstrap input", async t => {
  const w = await cliWorld(t);
  await w.cache({ generatedAt: Date.now() - 31 * 60000 });
  const route = JSON.parse(w.cli("--role", "Builder").stdout);
  assert.equal(route.blockedReason, "bootstrap_no_eligible_builder");
  assert.deepEqual(route.bootstrap.team, []);
});

test("CLI passes the effective task authors to the bootstrap route: independence per task reaches the router", async t => {
  const w = await cliWorld(t);
  await w.cache();
  const authors = excludedProviders => ({ readTaskAuthorship: async () => ({ taskIdStatus: "linked", excludedProviders, unknownProviderWriters: 0, coverage: "window", relatedAnomalies: [] }) });
  const claudeWrote = await w.inProcess({ role: "Reviewer", taskId: "task-1" }, authors(["claude"]));
  assert.equal(claudeWrote.route.bootstrap.route.provider, "codex");
  assert.equal(claudeWrote.route.bootstrap.reviewer.certified, true);
  const codexWrote = await w.inProcess({ role: "Reviewer", taskId: "task-1" }, authors(["codex"]));
  assert.equal(codexWrote.route.bootstrap.route.provider, "claude");
  const bothWrote = await w.inProcess({ role: "Reviewer", taskId: "task-1" }, authors(["claude", "codex"]));
  assert.notEqual(bothWrote.route.bootstrap.route?.decision, PROJECT_ROUTE_DECISION.ROUTED);
  assert.equal(bothWrote.route.bootstrap.reviewer.certified, false);
  const unlinked = await w.inProcess({ role: "Reviewer", taskId: "task-1" }, { readTaskAuthorship: async () => ({ taskIdStatus: "not_found", excludedProviders: [], unknownProviderWriters: 0 }) });
  assert.equal(unlinked.route.bootstrap.reviewer.certified, false);
});

test("configured projects never read task authors for admission without an active contract, and keep their route errors", async t => {
  const w = await cliWorld(t);
  let reads = 0;
  const deps = { readTaskAuthorship: async () => { reads += 1; return { taskIdStatus: "linked", excludedProviders: ["claude"], unknownProviderWriters: 0, coverage: "window", relatedAnomalies: [] }; } };
  const model = { adapterId: "codex", modelId: "alpha-1", accessMode: "automatic" };
  await writeProjectStrategy(w.home, w.repo, { status: "suggested", profileFingerprint: "fp", projectTeam: [{ role: "Builder", model, assignmentSource: "recommended" }] });
  const out = await w.inProcess({ role: "Builder", taskId: "task-1" }, deps);
  assert.equal(out.exitCode, 1);
  assert.equal(out.route.code, "no_approved_team");
  assert.equal("bootstrap" in out.route, false);
  assert.equal(reads, 0);
});

test("no read path creates a strategy or an approval: the CLI result is the bootstrap block and the home tree hash is unchanged", async t => {
  const w = await cliWorld(t);
  const before = await treeDigest(w.home);
  route("Builder");
  route("Reviewer", { excludedProviders: ["claude"] });
  const out = await w.inProcess({ role: "Builder" });
  assert.equal(out.exitCode, 0);
  assert.equal(out.route.decision, PROJECT_ROUTE_DECISION.WAIT_FOR_PROJECT_TEAM);
  assert.equal(out.route.blockedReason, "bootstrap_no_eligible_builder");
  assert.equal(out.route.bootstrap.persisted, false);
  assert.equal(await treeDigest(w.home), before);
  assert.deepEqual(await readdir(w.home), []);
});

test("service route with no strategy: the effective task authors reach the bootstrap router; a configured strategy never reads them", async t => {
  const w = await cliWorld(t);
  const inputs = world();
  let reads = 0;
  const authorship = async () => { reads += 1; return { taskIdStatus: "linked", excludedProviders: ["claude"], unknownProviderWriters: 0, coverage: "window", relatedAnomalies: [] }; };
  const service = strategy => {
    const svc = createConversationService({ homeDir: w.home, resolveRoot: async () => w.repo, readProjectStrategy: async () => strategy, listRunRecords: async () => [],
      readUsageSamples: async () => [], now: () => Date.now(), teamProviders: inputs.teamProviders, readTaskAuthorship: authorship });
    svc.snapshot = async () => ({ modelIntelligence: { scoredAll: inputs.models, eligibility: inputs.eligibility, providerCapacity: inputs.providerCapacity, modelEntitlement: inputs.modelEntitlement } });
    return svc;
  };
  const answer = await service(null).routeProjectExecution("Reviewer", w.repo, { taskId: "task-1" });
  assert.equal(answer.decision, PROJECT_ROUTE_DECISION.WAIT_FOR_PROJECT_TEAM);
  assert.equal(answer.bootstrap.route.provider, "codex");
  assert.equal(answer.bootstrap.reviewer.certified, true);
  assert.equal(reads, 1);
  const model = inputs.models[0];
  reads = 0;
  const configured = await service({ status: "active", approvedAt: "2026-10-22T10:00:00Z", profileFingerprint: "fp", projectTeam: [{ role: "Reviewer", model, assignmentSource: "recommended" }] })
    .routeProjectExecution("Reviewer", w.repo, { taskId: "task-1" });
  assert.equal("bootstrap" in configured, false);
  assert.equal(reads, 0);
});

test("CLI --provider constrains the bootstrap route instead of being ignored, and an unsatisfiable provider is an explainable block", async t => {
  const w = await cliWorld(t);
  await w.cache();
  const before = await treeDigest(w.home);
  const free = JSON.parse(w.cli("--role", "Builder").stdout);
  const seat = free.bootstrap.route.provider;
  const other = seat === "codex" ? "claude" : "codex";
  const same = w.cli("--role", "Builder", "--provider", seat);
  assert.equal(same.status, 0, same.stderr);
  assert.equal(JSON.parse(same.stdout).bootstrap.route.provider, seat);
  assert.equal(JSON.parse(same.stdout).requestedProvider, seat);
  const swapped = w.cli("--role", "Builder", "--provider", other);
  assert.equal(swapped.status, 0, swapped.stderr);
  const constrained = JSON.parse(swapped.stdout);
  assert.equal(constrained.bootstrap.route.decision, PROJECT_ROUTE_DECISION.ROUTED);
  assert.equal(constrained.bootstrap.route.provider, other, "the explicit --provider was silently ignored");
  assert.equal(constrained.requestedProvider, other);
  assert.equal(constrained.provider, null);
  const missing = w.cli("--role", "Reviewer", "--provider", "nonexistent");
  assert.equal(missing.status, 0, missing.stderr);
  const blocked = JSON.parse(missing.stdout);
  assert.equal(blocked.decision, PROJECT_ROUTE_DECISION.WAIT_FOR_PROJECT_TEAM);
  assert.equal(blocked.blockedReason, "bootstrap_provider_unavailable");
  assert.match(blocked.remedy, /--provider/);
  assert.match(blocked.why, /nonexistent/);
  assert.notEqual(blocked.bootstrap.route?.provider, "nonexistent");
  assert.equal(await treeDigest(w.home), before);
});

test("incomplete task authorship never certifies a bootstrap review: coverage and related anomalies leave the authors unknown", async t => {
  const w = await cliWorld(t);
  await w.cache();
  const stub = extra => ({ readTaskAuthorship: async () => ({ taskIdStatus: "linked", excludedProviders: ["claude"], unknownProviderWriters: 0, coverage: "window", relatedAnomalies: [], writers: [{}], ...extra }) });
  const complete = await w.inProcess({ role: "Reviewer", taskId: "task-1" }, stub({}));
  assert.equal(complete.route.bootstrap.reviewer.certified, true);
  for (const extra of [{ coverage: "persistence_loss" }, { coverage: "truncated" }, { coverage: "unreadable" }, { relatedAnomalies: [{ executionId: "e1" }] }]) {
    const answer = await w.inProcess({ role: "Reviewer", taskId: "task-1" }, stub(extra));
    assert.equal(answer.route.bootstrap.reviewer.certified, false, JSON.stringify(extra));
    assert.equal(answer.route.bootstrap.reviewer.humanApprovalRequired, true, JSON.stringify(extra));
    // The providers already known to have written stay excluded: incomplete evidence only removes the certification.
    assert.notEqual(answer.route.bootstrap.route?.provider, "claude", JSON.stringify(extra));
  }
});
