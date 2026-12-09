import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readdir, readFile, rm, stat, symlink, writeFile, appendFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { spawnSync, execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveProjectRoute, PROJECT_ROUTE_DECISION } from "../src/global/team/project-router.js";
import { runTeamRouteCli, writeRoutingInputCache, readLocalBootstrapEvidence } from "../src/global/team/routing-input-cache.js";
import { launchLedgerPath } from "../src/global/team/launch-ledger.js";
import { writeProjectStrategy } from "../src/global/team/project-strategy-store.js";
import { createConversationService } from "../src/global/team/service.js";
import { buildAiTeam } from "../src/global/intelligence/model-intelligence.js";
import { currentRegistry, roleIdsOnRead } from "../src/global/intelligence/role-registry.js";

// S26 steps 1 and 2: a repository without a project strategy gets a provisional, non persisted bootstrap team and routes with the
// per-task admission contract inside that ephemeral context only. Official Team Readiness G1 (T9): its responsibilities are the nine
// official seats (registry order); the three roles the bootstrap first seated (Builder, Test Repro Runner, Reviewer) stay seated in
// the worlds below, and a role the two-roles-per-model cap cannot fit is left unseated, never forced.
const BOOTSTRAP_ROLES = ["Explorer", "Builder", "Reviewer", "Security Reviewer", "Documenter", "Deliverer", "Technical Lead", "Quality Lead", "Test Repro Runner"];
const FIRST_ROLES = ["Builder", "Test Repro Runner", "Reviewer"];
/** The seated roles are the responsibilities in order, every first role is seated, and no model holds more than two seats. */
const assertBootstrapSeats = (bootstrap) => {
  assert.deepEqual(bootstrap.responsibilities, BOOTSTRAP_ROLES);
  assert.deepEqual(bootstrap.team.map(seat => seat.role), BOOTSTRAP_ROLES.filter(role => bootstrap.team.some(seat => seat.role === role)));
  for (const role of FIRST_ROLES) assert.ok(bootstrap.team.some(seat => seat.role === role), `${role} is seated`);
  const held = bootstrap.team.reduce((count, seat) => count.set(`${seat.provider}/${seat.modelId}`, (count.get(`${seat.provider}/${seat.modelId}`) ?? 0) + 1), new Map());
  for (const [key, count] of held) assert.ok(count <= 2, `${key} holds ${count} seats`);
};
const row = (adapterId, modelId, score, extra = {}) => ({
  adapterId, modelId, displayName: modelId, accessMode: "automatic", intelligenceIndex: score, codingIndex: score + 30,
  gpqa: score / 62.5, hle: score / 62.5, priceInputPerMTok: 1, priceOutputPerMTok: 1, ...extra
});
const world = (overrides = {}) => {
  const models = overrides.models ?? [row("codex", "alpha-1", 50), row("codex", "alpha-2", 50), row("claude", "claude-haiku-5-1", 49), row("claude", "claude-opus-5-2", 49)];
  return {
    models, eligibility: { codex: { ok: true }, claude: { ok: true } },
    modelEntitlement: { claude: Object.fromEntries(models.filter(model => model.adapterId === "claude").map(model => [model.modelId, { status: "allowed", reason: null, probedAt: new Date().toISOString() }])) },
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
  assertBootstrapSeats(bootstrap);
  for (const seat of bootstrap.team) assert.ok(seat.provider && seat.modelId, `${seat.role} has no dynamic candidate`);
  assert.equal(bootstrap.route.decision, PROJECT_ROUTE_DECISION.ROUTED);
  assert.equal(bootstrap.route.role, "Builder");
});

test("bootstrap candidates come from the supplied catalog, never from fixed model ids", () => {
  const renamed = [row("codex", "zz-9", 50), row("codex", "zz-8", 50), row("claude", "claude-opus-4-1", 49), row("claude", "claude-haiku-4-2", 49)];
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
  const pending = row("claude", "claude-sonnet-4-9", 80);          // no entitlement entry: Claude access is unverified
  const unscored = row("codex", "unscored-codex", 90, { evidenceStatus: "unscored" });
  const models = [row("codex", "alpha-1", 50), row("codex", "alpha-2", 50), row("claude", "claude-haiku-5-1", 49), row("claude", "claude-opus-5-2", 49), pending, unscored];
  const inputs = world({ models });
  delete inputs.modelEntitlement.claude["claude-sonnet-4-9"];
  const { bootstrap } = resolveProjectRoute({ role: "Builder", strategy: null, ...inputs });
  const ids = bootstrap.team.map(seat => seat.modelId);
  assert.ok(!ids.includes("claude-sonnet-4-9") && !ids.includes("unscored-codex"), ids.join(","));
  assert.ok(bootstrap.team.every(seat => seat.executable === true));
});

test("extra cost and credit family candidates are blocked by billing and not seated", () => {
  const fable = row("claude", "claude-fable-5-1", 95);
  const models = [row("codex", "alpha-1", 50), row("codex", "alpha-2", 50), row("claude", "claude-haiku-5-1", 49), fable];
  const { bootstrap } = route("Reviewer", { models });
  assert.ok(!bootstrap.team.some(seat => seat.modelId === "claude-fable-5-1"));
  // Slice 1: the credit family is reported as blocked by billing (was explicit_consent_required), with its state and reason.
  assert.deepEqual(bootstrap.excluded.filter(item => item.modelId === "claude-fable-5-1").map(item => [item.reason, item.billingState, item.billingReason]),
    [["billing_blocked", "conditional_subscription", "credit_family_without_billing_evidence"]]);
  assert.ok(bootstrap.team.some(seat => seat.modelId === "claude-haiku-5-1"), "an included Claude line is still seated");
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
  // Owner decision 2026-12-07 (independence ladder): with no other provider a different model of the Builder's provider is seated,
  // labelled alternative independence and never the Builder's own model; it is still never a certified review.
  const builder = bootstrap.team.find(seat => seat.role === "Builder");
  const reviewer = bootstrap.team.find(seat => seat.role === "Reviewer");
  assert.ok(reviewer, "a different model of the Builder's provider is seated as Reviewer");
  assert.equal(reviewer.provider, builder.provider);
  assert.notEqual(reviewer.modelId, builder.modelId);
  assert.match(reviewer.reason, /Independence level: alternative/);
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
  // Only git is on PATH: no provider CLI can be found, so the local evidence of a spawned run is deterministic and empty.
  const bin = join(base, "bin");
  await mkdir(bin);
  await symlink(execFileSync("which", ["git"], { encoding: "utf8" }).trim(), join(bin, "git"));
  const env = { ...process.env, HOME: home, HARNESS_HOME: home, PATH: bin };
  for (const key of ["KAIRO_HOST", "CODEX_THREAD_ID", "CODEX_SESSION_ID", "CLAUDECODE", "OPENCODE_CLIENT"]) delete env[key];
  const cli = (...args) => spawnSync(process.execPath, [resolve("bin/kairo.js"), "team", "route", "--cwd", repo, "--json", ...args], { env, encoding: "utf8" });
  const inProcess = async (options, deps = {}) => {
    const lines = [], saved = process.exitCode;
    process.exitCode = 0;
    try { await runTeamRouteCli({ cwd: repo, json: true, ...options }, { homeDir: home, env: {}, log: line => lines.push(line), resolveRoot: async () => repo, ...deps }); return { exitCode: process.exitCode, route: JSON.parse(lines[0]) }; }
    finally { process.exitCode = saved; }
  };
  // The persisted routing inputs of this repository (the only evidence a plain or --local-only route reads), written like an approval or refresh would.
  const cache = (overrides = {}) => { const inputs = world(overrides); return writeRoutingInputCache(home, repo, { generatedAt: Date.now(), models: inputs.models, unscoredModels: [], eligibility: inputs.eligibility,
    modelEntitlement: inputs.modelEntitlement, providerCapacity: inputs.providerCapacity, registry: [], roles: {} }); };
  return { home, repo, cli, inProcess, cache };
}
const intelligenceOf = ({ models, eligibility, modelEntitlement, providerCapacity }) => ({ scoredAll: models, unscoredModels: [], eligibility, modelEntitlement, providerCapacity, registry: null });

test("CLI on a fresh repo without .kairo: explainable block with cause and remedy, exit 0, nothing written", async t => {
  const w = await cliWorld(t);
  const before = await treeDigest(w.home);
  const out = w.cli("--role", "Builder");
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stderr, "");
  const route = JSON.parse(out.stdout);
  assert.equal(route.decision, PROJECT_ROUTE_DECISION.WAIT_FOR_PROJECT_TEAM);
  assert.equal(route.blockedReason, "bootstrap_evidence_stale", "no persisted inputs: blocked, never probed");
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
  const out = await w.inProcess({ role: "Builder" });
  assert.equal(out.exitCode, 0);
  const route = out.route;
  assert.equal(route.decision, PROJECT_ROUTE_DECISION.WAIT_FOR_PROJECT_TEAM);
  assert.equal(route.blockedReason, "bootstrap_provisional");
  assertBootstrapSeats(route.bootstrap);
  assert.equal(route.bootstrap.route.decision, PROJECT_ROUTE_DECISION.ROUTED);
  assert.equal(route.bootstrap.approved, false);
  assert.equal(await treeDigest(w.home), before);
  const files = JSON.stringify(await readdir(w.home, { recursive: true }));
  assert.ok(!/strategy|approval/i.test(files.replace(/routing-input-cache/g, "")), files);
});

test("CLI never presents corrupt persisted evidence as executable bootstrap input: explainable stale block, exit 0", async t => {
  const w = await cliWorld(t);
  await w.cache();
  const file = join(w.home, (await readdir(w.home, { recursive: true })).find(name => name.endsWith("routing-input-cache.json")));
  await writeFile(file, "{ not json");
  const out = await w.inProcess({ role: "Builder" });
  assert.equal(out.exitCode, 0);
  assert.equal(out.route.blockedReason, "bootstrap_evidence_stale");
  assert.deepEqual(out.route.bootstrap.team, []);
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
  assert.equal(out.route.blockedReason, "bootstrap_evidence_stale");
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
  const free = (await w.inProcess({ role: "Builder" })).route;
  const seat = free.bootstrap.route.provider;
  const other = seat === "codex" ? "claude" : "codex";
  const same = await w.inProcess({ role: "Builder", provider: seat });
  assert.equal(same.exitCode, 0);
  assert.equal(same.route.bootstrap.route.provider, seat);
  assert.equal(same.route.requestedProvider, seat);
  const swapped = await w.inProcess({ role: "Builder", provider: other });
  assert.equal(swapped.exitCode, 0);
  const constrained = swapped.route;
  assert.equal(constrained.bootstrap.route.decision, PROJECT_ROUTE_DECISION.ROUTED);
  assert.equal(constrained.bootstrap.route.provider, other, "the explicit --provider was silently ignored");
  assert.equal(constrained.requestedProvider, other);
  assert.equal(constrained.provider, null);
  const missing = await w.inProcess({ role: "Reviewer", provider: "nonexistent" });
  assert.equal(missing.exitCode, 0);
  const blocked = missing.route;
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

// ---- S26 shared source: CLI and service form the same bootstrap from the same local evidence snapshot ----
const weakRows = () => [row("codex", "w1", 8), row("codex", "w2", 8), row("claude", "claude-haiku-3-3", 8), row("claude", "claude-opus-3-4", 8)];
const mixedRows = () => [row("codex", "s1", 50), row("codex", "w1", 8), row("claude", "claude-sonnet-4-2", 49), row("claude", "claude-haiku-3-3", 8)];
const parityWorlds = () => ({
  healthy: world(),
  "codex quota exhausted": world({ eligibility: { codex: { ok: false, cause: "quota_exhausted", reason: "Codex weekly window is limited" }, claude: { ok: true } } }),
  "claude entitlement unverified": world({ modelEntitlement: { claude: { "claude-haiku-5-1": { status: "unverified", reason: null }, "claude-opus-5-2": { status: "unverified", reason: null } } } }),
  "no eligibility evidence": world({ eligibility: {} }),
  "every candidate below the floor": world({ models: weakRows() }),
  "a catalog provider outside the team": world({ models: [...world().models, row("cursor", "gamma-1", 50)], eligibility: { codex: { ok: true }, claude: { ok: true }, cursor: { ok: false, cause: "policy_excluded" } } }),
  "one weak candidate per provider": world({ models: mixedRows(), modelEntitlement: { claude: { s2: { status: "allowed", probedAt: new Date().toISOString() }, w3: { status: "allowed", probedAt: new Date().toISOString() } } } })
});
const seatsOf = answer => (answer.bootstrap?.team ?? []).map(seat => `${seat.role}:${seat.provider}/${seat.modelId}`);
const comparable = answer => ({
  decision: answer.decision, blockedReason: answer.blockedReason ?? null, remedy: answer.remedy ?? null, provider: answer.provider, seats: seatsOf(answer),
  excluded: answer.bootstrap.excluded, withheld: answer.bootstrap.withheld, reviewer: answer.bootstrap.reviewer,
  route: answer.bootstrap.route ? { decision: answer.bootstrap.route.decision, provider: answer.bootstrap.route.provider, model: answer.bootstrap.route.model?.modelId ?? null } : null
});
const serviceFor = (w, inputs, authorship) => {
  const svc = createConversationService({ homeDir: w.home, resolveRoot: async () => w.repo, readProjectStrategy: async () => null, listRunRecords: async () => [],
    readUsageSamples: async () => [], now: () => Date.now(), teamProviders: inputs.teamProviders, ...(authorship ? { readTaskAuthorship: authorship } : {}) });
  svc.snapshot = async () => ({ modelIntelligence: intelligenceOf(inputs) });
  return svc;
};

test("CLI and service form the same bootstrap composition, eligibility and block reasons from an equivalent snapshot", async t => {
  const w = await cliWorld(t);
  for (const [name, inputs] of Object.entries(parityWorlds())) {
    await w.cache(inputs);
    for (const role of ["Builder", "Test Repro Runner", "Reviewer"]) {
      const cli = (await w.inProcess({ role })).route;
      const service = await serviceFor(w, inputs).routeProjectExecution(role, w.repo, {});
      assert.deepEqual(comparable(service), comparable(cli), `${name} / ${role}`);
    }
  }
});

test("CLI and service agree on a Reviewer's per-task independence for the same effective authors", async t => {
  const w = await cliWorld(t);
  const inputs = world();
  await w.cache(inputs);
  for (const excluded of [["claude"], ["codex"], ["claude", "codex"]]) {
    const authorship = async () => ({ taskIdStatus: "linked", excludedProviders: excluded, unknownProviderWriters: 0, coverage: "window", relatedAnomalies: [] });
    const cli = (await w.inProcess({ role: "Reviewer", taskId: "task-1" }, { readTaskAuthorship: authorship })).route;
    const service = await serviceFor(w, inputs, authorship).routeProjectExecution("Reviewer", w.repo, { taskId: "task-1" });
    assert.deepEqual(comparable(service), comparable(cli), excluded.join("+"));
  }
});

test("a seat the selector could only fill below the role's absolute floor is withheld, never presented as executable", () => {
  const all = route("Builder", { models: weakRows() });
  assert.equal(all.blockedReason, "bootstrap_no_eligible_builder");
  // No first role is seated from below-floor rows; a light role whose own floor these rows clear (Documenter) may be seated.
  for (const role of FIRST_ROLES) assert.equal(all.bootstrap.team.some(seat => seat.role === role), false, `${role} is not seated below its floor`);
  for (const seat of all.bootstrap.team) assert.equal(all.bootstrap.withheld.some(held => held.role === seat.role), false, `${seat.role} is both seated and withheld`);
  assert.ok(all.bootstrap.withheld.every(seat => seat.reason === "below_role_floor" && seat.provider && seat.modelId));
  assert.ok(all.bootstrap.withheld.some(seat => seat.role === "Builder"));
  assert.equal(all.bootstrap.route?.provider ?? null, null);
  const partial = route("Test Repro Runner", { models: [row("codex", "s1", 50), row("codex", "w1", 8)], teamProviders: ["codex"], eligibility: { codex: { ok: true } }, modelEntitlement: {} });
  assert.ok(partial.bootstrap.team.some(seat => seat.role === "Builder" && seat.modelId === "s1"));
  for (const seat of partial.bootstrap.team) assert.ok(!partial.bootstrap.withheld.some(held => held.role === seat.role));
  const runner = partial.bootstrap.team.find(seat => seat.role === "Test Repro Runner");
  if (runner) assert.notEqual(runner.modelId, "w1", "the Test Runner seat took a below-floor model");
});

test("access exclusions name their real cause: quota, policy, unverified entitlement and absent evidence are never one generic reason", () => {
  const reasons = overrides => Object.fromEntries(route("Builder", overrides).bootstrap.excluded.map(item => [`${item.provider}/${item.modelId}`, item.reason]));
  const quota = reasons({ eligibility: { codex: { ok: false, cause: "quota_exhausted" }, claude: { ok: true } } });
  assert.equal(quota["codex/alpha-1"], "provider_quota_exhausted");
  const policy = reasons({ eligibility: { codex: { ok: false, cause: "policy_excluded" }, claude: { ok: true } } });
  assert.equal(policy["codex/alpha-1"], "provider_not_automatic");
  const none = reasons({ eligibility: { claude: { ok: true } } });
  assert.equal(none["codex/alpha-1"], "provider_access_unverified");
  const unverified = reasons({ modelEntitlement: { claude: { "claude-haiku-5-1": { status: "unverified" } } } });
  assert.equal(unverified["claude/claude-haiku-5-1"], "entitlement_unverified");
  assert.equal(unverified["claude/claude-opus-5-2"], "entitlement_unverified", "an absent Claude entry is no access evidence");
  const denied = reasons({ modelEntitlement: { claude: { "claude-haiku-5-1": { status: "denied", probedAt: new Date().toISOString() }, "claude-opus-5-2": { status: "allowed", probedAt: new Date().toISOString() } } } });
  assert.equal(denied["claude/claude-haiku-5-1"], "entitlement_denied");
  assert.equal(denied["claude/claude-opus-5-2"], undefined);
  assert.equal(route("Builder", { modelEntitlement: {} }).bootstrap.excluded.some(item => item.provider === "codex"), false, "a non-Claude adapter needs no entitlement entry");
});

test("a role that does not exist is an explicit error with exit 1 on the bootstrap route, like a configured project", async t => {
  const w = await cliWorld(t);
  await w.cache();
  const before = await treeDigest(w.home);
  const out = await w.inProcess({ role: "Nonexistent" });
  assert.equal(out.exitCode, 1);
  assert.equal(out.route.decision, "ERROR");
  assert.equal(out.route.code, "unknown_role");
  assert.equal(await treeDigest(w.home), before);
  assert.equal((await w.inProcess({ role: "Builder" })).exitCode, 0);
});

// ---- S26 --local-only: persisted evidence only, no provider CLI, no write, never historical quota as current availability ----
const PRELOAD = resolve("test/helpers/side-effect-preload.mjs");
const freshCache = (w, overrides = {}, inputs = world()) => writeRoutingInputCache(w.home, w.repo, { generatedAt: Date.now(), models: inputs.models, unscoredModels: [], eligibility: inputs.eligibility,
  modelEntitlement: inputs.modelEntitlement, providerCapacity: inputs.providerCapacity, registry: [], roles: {}, ...overrides });
/** Runs the real CLI with the preload: returns the parsed answer, the exit code and every recorded launch or write. */
async function localOnlyCli(w, ...args) {
  const sideEffects = join(w.home, "..", `side-effects-${Math.random().toString(36).slice(2)}.log`);
  await writeFile(sideEffects, "");
  const env = { ...process.env, HOME: w.home, HARNESS_HOME: w.home, PATH: "/nonexistent", KAIRO_SIDE_EFFECT_LOG: sideEffects };
  for (const key of ["KAIRO_HOST", "CODEX_THREAD_ID", "CODEX_SESSION_ID", "CLAUDECODE", "OPENCODE_CLIENT"]) delete env[key];
  const out = spawnSync(process.execPath, ["--import", PRELOAD, resolve("bin/kairo.js"), "team", "route", "--cwd", w.repo, "--json", ...args], { env, encoding: "utf8" });
  const recorded = (await readFile(sideEffects, "utf8")).split("\n").filter(Boolean);
  let answer = null;
  try { answer = JSON.parse(out.stdout); } catch { /* reported through stdout below */ }
  return { exitCode: out.status, answer, stdout: out.stdout, stderr: out.stderr, recorded };
}

test("--local-only on a fresh repository: zero launches, zero writes, an explainable bootstrap_evidence_stale block with remedy and exit 0", async t => {
  const w = await cliWorld(t);
  const before = await treeDigest(w.home);
  for (const role of ["Builder", "Test Repro Runner", "Reviewer"]) {
    const out = await localOnlyCli(w, "--role", role, "--local-only");
    assert.deepEqual(out.recorded, [], `${role}: ${out.recorded.join(" | ")}`);
    assert.equal(out.exitCode, 0, out.stderr);
    assert.equal(out.stderr, "");
    assert.equal(out.answer.decision, PROJECT_ROUTE_DECISION.WAIT_FOR_PROJECT_TEAM);
    assert.equal(out.answer.blockedReason, "bootstrap_evidence_stale");
    assert.match(out.answer.remedy, /kairo team analyze/);
    assert.match(out.answer.remedy, /never refreshes providers/);
    assert.equal(out.answer.provider, null);
    assert.deepEqual(out.answer.bootstrap.team, [], "a Builder was fabricated without current evidence");
    assert.equal(out.answer.bootstrap.launchPermitted, false);
    assert.deepEqual(out.answer.bootstrap.evidence, { mode: "local-only", source: "routing-input-cache", ttlMs: 30 * 60000, state: "missing", generatedAt: null, ageMs: null });
  }
  assert.equal(await treeDigest(w.home), before);
  assert.deepEqual(await readdir(w.home), []);
});

test("--local-only with fresh persisted inputs forms the provisional team: zero launches, zero writes, never launchable", async t => {
  const w = await cliWorld(t);
  await freshCache(w);
  const before = await treeDigest(w.home);
  const out = await localOnlyCli(w, "--role", "Builder", "--local-only");
  assert.deepEqual(out.recorded, [], out.recorded.join(" | "));
  assert.equal(out.exitCode, 0, out.stderr);
  assert.equal(out.answer.blockedReason, "bootstrap_provisional");
  assertBootstrapSeats(out.answer.bootstrap);
  assert.equal(out.answer.bootstrap.route.decision, PROJECT_ROUTE_DECISION.ROUTED);
  assert.equal(out.answer.bootstrap.launchPermitted, false);
  assert.equal(out.answer.provider, null);
  assert.equal(out.answer.bootstrap.evidence.state, "fresh");
  assert.equal(await treeDigest(w.home), before);
});

test("--local-only never presents old, future, incomplete or foreign-schema persisted inputs as current availability", async t => {
  const w = await cliWorld(t);
  for (const [name, overrides, state] of [
    ["31 minutes old", { generatedAt: Date.now() - 31 * 60000 }, "stale"],
    ["a day old", { generatedAt: Date.now() - 86400000 }, "stale"],
    ["generated in the future", { generatedAt: Date.now() + 3600000 }, "invalid"],
    ["without eligibility", { eligibility: undefined }, "invalid"],
    ["without quota capacity", { providerCapacity: undefined }, "invalid"],
    ["foreign schema", { schema: "kairo.routing-input-cache/v1" }, "invalid"]
  ]) {
    await freshCache(w, overrides);
    if (overrides.schema) { const path = (await readdir(w.home, { recursive: true })).find(name => name.endsWith("routing-input-cache.json")); const file = join(w.home, path); await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), schema: overrides.schema })); }
    const out = await localOnlyCli(w, "--role", "Builder", "--local-only");
    assert.deepEqual(out.recorded, [], name);
    assert.equal(out.exitCode, 0, name);
    assert.equal(out.answer.blockedReason, "bootstrap_evidence_stale", name);
    assert.deepEqual(out.answer.bootstrap.team, [], name);
    assert.equal(out.answer.bootstrap.evidence.state, state, name);
    assert.equal(out.answer.provider, null, name);
  }
});

test("CLI --local-only and the service form the same bootstrap from exactly the same persisted evidence", async t => {
  const w = await cliWorld(t);
  for (const [name, inputs] of Object.entries(parityWorlds())) {
    await freshCache(w, {}, inputs);
    const local = await readLocalBootstrapEvidence({ homeDir: w.home, projectRoot: w.repo });
    assert.equal(local.evidence.state, "fresh", name);
    const svc = serviceFor(w, inputs);
    svc.snapshot = async () => ({ modelIntelligence: local.intelligence });
    for (const role of ["Builder", "Test Repro Runner", "Reviewer"]) {
      const cli = (await w.inProcess({ role, localOnly: true })).route;
      const service = await svc.routeProjectExecution(role, w.repo, {});
      assert.deepEqual(comparable(service), comparable(cli), `${name} / ${role}`);
    }
  }
});

test("--local-only keeps the aptitude floor, the access causes and the identity rules of the shared bootstrap", async t => {
  const w = await cliWorld(t);
  await freshCache(w, {}, world({ models: weakRows() }));
  const weak = (await w.inProcess({ role: "Builder", localOnly: true })).route;
  assert.equal(weak.blockedReason, "bootstrap_no_eligible_builder");
  for (const role of FIRST_ROLES) assert.equal(weak.bootstrap.team.some(seat => seat.role === role), false, `${role} is not seated below its floor`);
  for (const seat of weak.bootstrap.team) assert.equal(weak.bootstrap.withheld.some(held => held.role === seat.role), false, `${seat.role} is both seated and withheld`);
  assert.ok(weak.bootstrap.withheld.length > 0 && weak.bootstrap.withheld.every(seat => seat.reason === "below_role_floor"));
  const gated = world({ eligibility: { codex: { ok: false, cause: "quota_exhausted" }, claude: { ok: true } }, modelEntitlement: { claude: { "claude-haiku-5-1": { status: "denied", probedAt: new Date().toISOString() } } } });
  await freshCache(w, {}, gated);
  const reasons = (await w.inProcess({ role: "Builder", localOnly: true })).route.bootstrap.excluded;
  const byModel = Object.fromEntries(reasons.map(item => [`${item.provider}/${item.modelId}`, item.reason]));
  assert.equal(byModel["codex/alpha-1"], "provider_quota_exhausted");
  assert.equal(byModel["claude/claude-haiku-5-1"], "entitlement_denied");
  assert.equal(byModel["claude/claude-opus-5-2"], "entitlement_unverified", "an absent Claude entry is no access evidence");
});

test("--local-only counts the roles a task already holds per model, exactly like the service, and never seats a third role on one model", async t => {
  const w = await cliWorld(t);
  const inputs = world();
  await freshCache(w, {}, inputs);
  const free = (await w.inProcess({ role: "Builder", localOnly: true })).route.bootstrap.route;
  assert.equal(free.decision, PROJECT_ROUTE_DECISION.ROUTED);
  const held = { adapterId: free.provider, modelId: free.model.modelId };
  const rows = ["Reviewer", "Test Repro Runner"].map((role, index) => JSON.stringify({ source: "launch", taskIdStatus: "linked", taskId: "task-1", role, ...held, at: new Date().toISOString(), executionId: `exec-${index}` }));
  await mkdir(join(launchLedgerPath(w.home, w.repo), ".."), { recursive: true });
  await writeFile(launchLedgerPath(w.home, w.repo), `${rows.join("\n")}\n`);
  const local = await readLocalBootstrapEvidence({ homeDir: w.home, projectRoot: w.repo });
  const svc = serviceFor(w, inputs);
  svc.snapshot = async () => ({ modelIntelligence: local.intelligence });
  const cli = (await w.inProcess({ role: "Builder", taskId: "task-1", localOnly: true })).route;
  const service = await svc.routeProjectExecution("Builder", w.repo, { taskId: "task-1" });
  assert.deepEqual(comparable(service), comparable(cli));
  assert.ok(cli.bootstrap.route.decision !== PROJECT_ROUTE_DECISION.ROUTED || cli.bootstrap.route.model.modelId !== held.modelId, "a third role landed on a full model");
  const withoutTask = (await w.inProcess({ role: "Builder", localOnly: true })).route.bootstrap.route;
  assert.equal(withoutTask.model.modelId, held.modelId, "occupancy must come from the task, not leak into a taskless route");
});

test("--local-only exit codes: unknown role, missing role, unsupported combinations and a missing repository are errors with exit 1; a stale block is exit 0", async t => {
  const w = await cliWorld(t);
  await freshCache(w);
  const before = await treeDigest(w.home);
  const unknown = await localOnlyCli(w, "--role", "Nonexistent", "--local-only");
  assert.equal(unknown.exitCode, 1);
  assert.equal(unknown.answer.code, "unknown_role");
  const missing = await localOnlyCli(w, "--local-only");
  assert.equal(missing.exitCode, 1);
  assert.equal(missing.answer.code, "missing_role");
  for (const extra of [["--refresh"], ["--launch-protocol", "1"]]) {
    const out = await localOnlyCli(w, "--role", "Builder", "--local-only", ...extra);
    assert.equal(out.exitCode, 1, extra.join(" "));
    assert.equal(out.answer.code, "local_only_unsupported", extra.join(" "));
    assert.deepEqual(out.recorded, [], extra.join(" "));
  }
  assert.equal((await localOnlyCli(w, "--role", "Builder", "--local-only")).exitCode, 0);
  assert.equal(await treeDigest(w.home), before);
});

test("a directory without Git is the specific not_a_git_repository error, with no Architect reference, in every mode and with exit 1", async t => {
  const base = await mkdtemp(join(tmpdir(), "kairo-nogit-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const home = join(base, "home"), plain = join(base, "plain");
  await mkdir(home);
  await mkdir(plain);
  for (const extra of [["--local-only"], []]) {
    const lines = [], saved = process.exitCode;
    process.exitCode = 0;
    try {
      await runTeamRouteCli({ cwd: plain, json: true, role: "Builder", localOnly: extra.length > 0 }, { homeDir: home, env: {}, log: line => lines.push(line) });
      assert.equal(process.exitCode, 1, extra.join(" "));
    } finally { process.exitCode = saved; }
    const answer = JSON.parse(lines[0]);
    assert.equal(answer.decision, "ERROR");
    assert.equal(answer.code, "not_a_git_repository");
    assert.match(answer.message, /No Git repository found/);
    assert.match(answer.message, /git init/);
    assert.doesNotMatch(answer.message, /Architect/);
  }
  assert.deepEqual(await readdir(home), []);
  const w = await cliWorld(t);
  const nested = join(w.repo, "deep", "dir");
  await mkdir(nested, { recursive: true });
  const inside = await localOnlyCli({ ...w, repo: nested }, "--role", "Builder", "--local-only");
  assert.equal(inside.exitCode, 0, inside.stderr);
  assert.equal(inside.answer.blockedReason, "bootstrap_evidence_stale", "a subdirectory resolves to its repository root without a git process");
  assert.deepEqual(inside.recorded, []);
});

test("--local-only leaves configured projects exactly as they are: same answer with and without the flag, still no launch or write", async t => {
  const w = await cliWorld(t);
  const model = { adapterId: "codex", modelId: "alpha-1", accessMode: "automatic" };
  for (const strategy of [{ status: "suggested", profileFingerprint: "fp", projectTeam: [{ role: "Builder", model, assignmentSource: "recommended" }] },
    { status: "active", approvedAt: "2026-10-22T10:00:00Z", profileFingerprint: "fp", projectTeam: [{ role: "Builder", model, assignmentSource: "recommended" }] }]) {
    await writeProjectStrategy(w.home, w.repo, strategy);
    const plain = await w.inProcess({ role: "Builder" });
    const local = await w.inProcess({ role: "Builder", localOnly: true });
    assert.deepEqual(local, plain, strategy.status);
    assert.equal("bootstrap" in local.route, false, strategy.status);
    const before = await treeDigest(w.home);
    const spawned = await localOnlyCli(w, "--role", "Builder", "--local-only");
    assert.deepEqual(spawned.recorded, [], `${strategy.status}: ${spawned.recorded.join(" | ")}`);
    assert.equal(await treeDigest(w.home), before, strategy.status);
  }
});

test("plain team route and --local-only read the same persisted evidence: only the mode label differs", async t => {
  const w = await cliWorld(t);
  await freshCache(w);
  const plain = (await w.inProcess({ role: "Builder" })).route;
  const local = (await w.inProcess({ role: "Builder", localOnly: true })).route;
  assert.equal(plain.bootstrap.evidence.mode, "persisted-cache");
  assert.equal(local.bootstrap.evidence.mode, "local-only");
  const strip = route => ({ ...route, bootstrap: { ...route.bootstrap, evidence: { ...route.bootstrap.evidence, mode: null, ageMs: null } } });
  assert.deepEqual(strip(plain), strip(local));
});

// ---- T81 verifier blockers (independent review 2026-11-21): one regression per confirmed defect ----
import { accessExclusionReason } from "../src/global/team/project-router.js";
import { findLocalProjectRoot } from "../src/global/team/default-team-bootstrap.js";
import { realpath } from "node:fs/promises";

test("V1 roles inherited from Object.prototype are unknown_role with exit 1, in both modes, and never a bootstrap block", async t => {
  const w = await cliWorld(t);
  await w.cache();
  for (const role of ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf"]) for (const localOnly of [false, true]) {
    const out = await w.inProcess({ role, localOnly });
    assert.equal(out.exitCode, 1, `${role} localOnly=${localOnly}`);
    assert.equal(out.route.code, "unknown_role", `${role} localOnly=${localOnly}`);
  }
});

test("V2 a .git marker must point at a real repository: dangling gitdir files and empty .git directories are not repositories, a real linked worktree is", async t => {
  const base = await mkdtemp(join(tmpdir(), "kairo-gitmarker-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const real = join(base, "real");
  execFileSync("git", ["init", "-q", real]);
  const dangling = join(base, "dangling"), hollow = join(base, "hollow");
  for (const dir of [dangling, hollow]) await mkdir(dir);
  await writeFile(join(dangling, ".git"), "gitdir: /nonexistent/deleted\n");
  await mkdir(join(hollow, ".git"));
  execFileSync("git", ["-C", real, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x"]);
  execFileSync("git", ["-C", real, "worktree", "add", "-q", "-b", "wt", join(base, "wt")]);
  await assert.rejects(findLocalProjectRoot(dangling), error => error.code === "not_a_git_repository");
  await assert.rejects(findLocalProjectRoot(hollow), error => error.code === "not_a_git_repository");
  assert.equal(await findLocalProjectRoot(real), await realpath(real));
  assert.equal(await findLocalProjectRoot(join(base, "wt")), await realpath(join(base, "wt")), "a linked worktree is a repository");
  const home = join(base, "home");
  await mkdir(home);
  const lines = [], saved = process.exitCode;
  process.exitCode = 0;
  try { await runTeamRouteCli({ cwd: dangling, json: true, role: "Builder", localOnly: true }, { homeDir: home, env: {}, log: line => lines.push(line) }); assert.equal(process.exitCode, 1); }
  finally { process.exitCode = saved; }
  assert.equal(JSON.parse(lines[0]).code, "not_a_git_repository");
});

test("V3 access causes stay structured: quota_reserve, rate_limited, exhausted, policy and unverified are different reasons", () => {
  const reason = eligibility => accessExclusionReason({ adapterId: "codex", modelId: "m", accessMode: "automatic" }, eligibility, {});
  assert.equal(reason({ codex: { ok: false, cause: "quota_reserve", limit: { remainingPercent: 12 } } }), "provider_quota_reserve");
  assert.equal(reason({ codex: { ok: false, cause: "rate_limited" } }), "provider_rate_limited");
  assert.equal(reason({ codex: { ok: false, cause: "quota_exhausted" } }), "provider_quota_exhausted");
  assert.equal(reason({ codex: { ok: false, limit: { remainingPercent: 0 } } }), "provider_quota_exhausted", "a bare limit with no cause keeps the exhausted reading");
  assert.equal(reason({ codex: { ok: false, cause: "policy_excluded" } }), "provider_not_automatic");
  assert.equal(reason({ codex: { ok: false, cause: "unavailable_verified" } }), "provider_unavailable");
  assert.equal(reason({ codex: { ok: false, cause: "access_unknown" } }), "provider_access_unverified");
  assert.equal(reason({}), "provider_access_unverified");
});

test("V4 a bootstrap never reads or applies a manual pick: the service and the CLI answer the same and the service writes no picks ledger", async t => {
  const w = await cliWorld(t);
  const inputs = world();
  await w.cache(inputs);
  const local = await readLocalBootstrapEvidence({ homeDir: w.home, projectRoot: w.repo });
  // A host agent file naming a non-default model for the Builder agent: a manual pick when the ledger baseline says Kairo did not write it.
  await mkdir(join(w.home, ".claude", "agents"), { recursive: true });
  await writeFile(join(w.home, ".claude", "agents", "team-builder.md"), "---\nname: team-builder\nmodel: sonnet\n---\n");
  const svc = createConversationService({ homeDir: w.home, resolveRoot: async () => w.repo, readProjectStrategy: async () => null, listRunRecords: async () => [], readUsageSamples: async () => [],
    now: () => Date.now(), teamProviders: inputs.teamProviders });
  svc.snapshot = async () => ({ modelIntelligence: local.intelligence });
  for (const role of ["Builder", "Test Repro Runner", "Reviewer"]) {
    const cli = (await w.inProcess({ role, localOnly: true })).route;
    assert.deepEqual(comparable(await svc.routeProjectExecution(role, w.repo, {})), comparable(cli), role);
  }
  const files = await readdir(w.home, { recursive: true });
  assert.ok(!files.some(name => /manual-picks/.test(name)), `a provisional route wrote the picks ledger: ${files.filter(name => /manual-picks/.test(name))}`);
});

test("V5 cached evidence keeps its own date and validity: an expired quota window or entitlement is never read as current availability", async t => {
  const w = await cliWorld(t);
  const now = Date.now();
  const expiredWindow = { kind: "weekly", remainingPercent: 80, resetsAt: Math.floor(now / 1000) - 60, resetsAtIso: new Date(now - 60000).toISOString() };
  const liveWindow = { kind: "weekly", remainingPercent: 80, resetsAt: Math.floor(now / 1000) + 3600, resetsAtIso: new Date(now + 3600000).toISOString() };
  const capacity = window => ({ codex: { quotaRemainingPercent: 80, quotaPaceFactor: 1, quotaWindows: [window] }, claude: { quotaRemainingPercent: 80, quotaPaceFactor: 1 } });
  await freshCache(w, { providerCapacity: capacity(expiredWindow) });
  const stale = (await w.inProcess({ role: "Builder", localOnly: true })).route;
  assert.equal(stale.bootstrap.evidence.providers.codex.state, "expired");
  assert.equal(stale.bootstrap.evidence.providers.codex.observedAt, new Date(stale.bootstrap.evidence.generatedAt).toISOString());
  assert.ok(stale.bootstrap.excluded.filter(item => item.provider === "codex").every(item => item.reason === "provider_evidence_expired"), JSON.stringify(stale.bootstrap.excluded));
  assert.ok(!stale.bootstrap.team.some(seat => seat.provider === "codex"), "an expired reading seats nothing");
  await freshCache(w, { providerCapacity: capacity(liveWindow) });
  const live = (await w.inProcess({ role: "Builder", localOnly: true })).route;
  assert.equal(live.bootstrap.evidence.providers.codex.state, "observed");
  assert.ok(live.bootstrap.team.some(seat => seat.provider === "codex"));
  assert.equal(live.bootstrap.evidence.availability, "observation_not_current_availability");
  assert.equal(live.bootstrap.launchPermitted, false);
  assert.match(live.bootstrap.route.why, /observed .*not a guarantee of current availability/i);
  const claudeEntitlement = probedAt => ({ claude: Object.fromEntries(["claude-haiku-5-1", "claude-opus-5-2"].map(id => [id, { status: "allowed", reason: null, probedAt }])) });
  await freshCache(w, { modelEntitlement: claudeEntitlement(new Date(now - 8 * 86400000).toISOString()), providerCapacity: capacity(liveWindow) });
  const old = (await w.inProcess({ role: "Builder", localOnly: true })).route;
  assert.ok(old.bootstrap.excluded.filter(item => item.provider === "claude").every(item => item.reason === "entitlement_unverified"), JSON.stringify(old.bootstrap.excluded));
  assert.deepEqual(old.bootstrap.evidence.entitlementExpired, ["claude/claude-haiku-5-1", "claude/claude-opus-5-2"]);
  await freshCache(w, { modelEntitlement: claudeEntitlement(new Date(now - 3600000).toISOString()), providerCapacity: capacity(liveWindow) });
  const recent = (await w.inProcess({ role: "Builder", localOnly: true })).route;
  assert.deepEqual(recent.bootstrap.evidence.entitlementExpired, []);
  assert.ok(!recent.bootstrap.excluded.some(item => item.provider === "claude"));
});

test("V6 a catalog-only model from the standard list is never an executable seat, with no reliance on reason text", () => {
  const standard = JSON.parse(readFileSync(new URL("../src/global/intelligence/standard-team.json", import.meta.url), "utf8"));
  const listed = standard.roles.Builder.find(entry => entry.adapterId === "codex");
  const catalogOnly = { adapterId: listed.adapterId, modelId: listed.modelId, displayName: listed.modelId, accessMode: "automatic", evidenceStatus: "unscored", intelligenceIndex: null };
  const result = route("Builder", { models: [catalogOnly], teamProviders: [listed.adapterId], eligibility: { [listed.adapterId]: { ok: true } }, modelEntitlement: {} });
  assert.deepEqual(result.bootstrap.team, [], "a catalog name is not an aptitude");
  assert.equal(result.blockedReason, "bootstrap_no_eligible_builder");
  assert.equal(result.bootstrap.route?.provider ?? null, null);
});

test("V7 plain team route is not a refresh: it reads the persisted cache like the baseline, launches no provider CLI and writes nothing", async t => {
  const w = await cliWorld(t);
  const spawned = async (...args) => {
    const log = join(w.home, "..", `plain-${Math.random().toString(36).slice(2)}.log`);
    await writeFile(log, "");
    const env = { ...process.env, HOME: w.home, HARNESS_HOME: w.home, KAIRO_SIDE_EFFECT_LOG: log, PATH: join(w.home, "..", "bin"), KAIRO_SIDE_EFFECT_ALLOW: "git" };
    for (const key of ["KAIRO_HOST", "CODEX_THREAD_ID", "CODEX_SESSION_ID", "CLAUDECODE", "OPENCODE_CLIENT"]) delete env[key];
    const out = spawnSync(process.execPath, ["--import", PRELOAD, resolve("bin/kairo.js"), "team", "route", "--cwd", w.repo, "--json", ...args], { env, encoding: "utf8" });
    return { out, recorded: (await readFile(log, "utf8")).split("\n").filter(Boolean), answer: JSON.parse(out.stdout) };
  };
  const gitOnly = lines => lines.filter(line => !/^spawn-allowed \w+ git rev-parse/.test(line));
  const before = await treeDigest(w.home);
  const none = await spawned("--role", "Builder");
  assert.equal(none.out.status, 0, none.out.stderr);
  assert.equal(none.answer.blockedReason, "bootstrap_evidence_stale", "a repository with no persisted inputs is blocked, never probed");
  assert.equal(await treeDigest(w.home), before, "a plain route on a fresh repository wrote nothing");
  assert.deepEqual(gitOnly(none.recorded), [], none.recorded.join(" | "));
  await freshCache(w);
  const afterCache = await treeDigest(w.home);
  const cached = await spawned("--role", "Builder");
  assert.equal(cached.answer.blockedReason, "bootstrap_provisional");
  assert.deepEqual(gitOnly(cached.recorded), [], cached.recorded.join(" | "));
  assert.equal(cached.answer.bootstrap.evidence.source, "routing-input-cache");
  assert.equal(await treeDigest(w.home), afterCache, "the plain route wrote nothing");
  assert.ok(!(await readdir(w.home, { recursive: true })).some(name => /codex-models-last-good|usage-samples/.test(name)), "no provider-owned store is written");
});

test("V8 a provider with no candidate rows is reported as unlisted (access not verified), never as allowed and never as quota exhausted", () => {
  const result = route("Builder", { models: world().models.filter(model => model.adapterId === "codex") });
  assert.deepEqual(result.bootstrap.unlisted.map(item => item.provider), ["claude"]);
  assert.match(result.bootstrap.unlisted[0].reason, /no candidate models are listed/);
  assert.ok(!result.bootstrap.excluded.some(item => item.provider === "claude"), "an unlisted provider has no excluded rows");
  assert.deepEqual(route("Builder").bootstrap.unlisted, [], "a provider with candidates is not unlisted");
});

// Second and final T81 correction batch: public routes must not renew the evidence they read.
test("C1 fresh cache never renews missing, invalid, future or expired entitlement evidence", async t => {
  const w = await cliWorld(t);
  const now = Date.now();
  for (const probedAt of [undefined, "invalid", new Date(now + 3600000).toISOString(), new Date(now - 8 * 86400000).toISOString()]) {
    const modelEntitlement = { claude: Object.fromEntries(["claude-haiku-5-1", "claude-opus-5-2"].map(id => [id, { status: "allowed", probedAt }])) };
    await freshCache(w, { modelEntitlement });
    const before = await treeDigest(w.home);
    const out = await localOnlyCli(w, "--role", "Builder", "--local-only");
    assert.equal(out.exitCode, 0, out.stderr);
    assert.equal(out.stderr, "");
    assert.deepEqual(out.recorded, []);
    assert.equal(await treeDigest(w.home), before);
    assert.ok(!out.answer.bootstrap.team.some(seat => seat.provider === "claude"), String(probedAt));
    assert.deepEqual(out.answer.bootstrap.evidence.entitlementExpired, ["claude/claude-haiku-5-1", "claude/claude-opus-5-2"]);
  }
  await freshCache(w, { modelEntitlement: { claude: Object.fromEntries(["claude-haiku-5-1", "claude-opus-5-2"].map(id => [id, { status: "allowed", probedAt: new Date(now).toISOString() }])) } });
  const before = await treeDigest(w.home);
  const out = await localOnlyCli(w, "--role", "Builder", "--local-only");
  assert.equal(out.exitCode, 0, out.stderr);
  assert.equal(out.stderr, "");
  assert.ok(out.answer.bootstrap.team.some(seat => seat.provider === "claude"));
  assert.equal(await treeDigest(w.home), before);
});

test("C2 OpenCode Go ISO resetsAt with null resetsAtIso expires independently of cache age", async t => {
  const w = await cliWorld(t);
  const now = Date.now();
  const models = [row("opencode-go", "go-model", 50), ...world().models];
  for (const [delta, state] of [[-60000, "expired"], [3600000, "observed"]]) {
    await freshCache(w, { models, eligibility: { ...world().eligibility, "opencode-go": { ok: true } },
      providerCapacity: { ...world().providerCapacity, "opencode-go": { quotaRemainingPercent: 80,
        quotaWindows: [{ kind: "weekly", remainingPercent: 80, resetsAt: new Date(now + delta).toISOString(), resetsAtIso: null }] } } });
    const before = await treeDigest(w.home);
    const out = await localOnlyCli(w, "--role", "Builder", "--local-only");
    assert.equal(out.exitCode, 0, out.stderr);
    assert.equal(out.stderr, "");
    assert.deepEqual(out.recorded, []);
    assert.equal(out.answer.bootstrap.evidence.providers["opencode-go"].state, state);
    if (state === "expired") assert.ok(!out.answer.bootstrap.team.some(seat => seat.provider === "opencode-go"));
    assert.equal(await treeDigest(w.home), before);
  }
});

test("C3 cached unscored identities share canonical access modes with the service", async t => {
  const w = await cliWorld(t);
  const unscoredModels = [{ adapterId: "codex", modelId: "unscored-codex" }, { adapterId: "codex", modelId: "manual-codex", accessMode: "manual" }];
  const inputs = world();
  await freshCache(w, { unscoredModels });
  const before = await treeDigest(w.home);
  const cli = await localOnlyCli(w, "--role", "Builder", "--local-only");
  const svc = serviceFor(w, inputs);
  svc.snapshot = async () => ({ modelIntelligence: { ...intelligenceOf(inputs), unscoredModels: unscoredModels.map(model => ({ accessMode: "automatic", ...model })) } });
  const service = await svc.routeProjectExecution("Builder", w.repo, {});
  assert.equal(cli.exitCode, 0, cli.stderr);
  assert.equal(cli.stderr, "");
  assert.deepEqual(comparable(cli.answer), comparable(service));
  assert.ok(!cli.answer.bootstrap.excluded.some(item => item.modelId === "unscored-codex" && item.reason === "not_automatic"));
  assert.equal(cli.answer.bootstrap.excluded.find(item => item.modelId === "manual-codex").reason, "not_automatic");
  assert.ok(!cli.answer.bootstrap.team.some(seat => seat.modelId === "unscored-codex"));
  assert.deepEqual(cli.recorded, []);
  assert.equal(await treeDigest(w.home), before);
});

test("C4 refresh outside Git preserves baseline route_failed bytes and never refreshes providers", async t => {
  const w = await cliWorld(t);
  const plain = join(w.home, "..", "plain");
  await mkdir(plain);
  const message = `Architect requires a Git repository: ${await realpath(plain)}`;
  for (const json of [true, false]) {
    const before = await treeDigest(w.home);
    const out = spawnSync(process.execPath, [resolve("bin/kairo.js"), "team", "route", "--cwd", plain, "--refresh", ...(json ? ["--json"] : [])],
      { env: { ...process.env, HOME: w.home, HARNESS_HOME: w.home, PATH: join(w.home, "..", "bin") }, encoding: "utf8" });
    assert.equal(out.status, 1, out.stderr);
    assert.equal(out.stderr, "");
    assert.equal(out.stdout, (json ? JSON.stringify({ decision: "ERROR", code: "route_failed", message }) : message) + "\n");
    assert.equal(await treeDigest(w.home), before);
  }
});

test("B5 non-bootstrap routes outside Git preserve baseline route_failed bytes", async t => {
  const w = await cliWorld(t);
  const plain = join(w.home, "..", "plain");
  await mkdir(plain);
  const message = `Architect requires a Git repository: ${await realpath(plain)}`;
  for (const args of [["--launch-protocol", "1", "--role", "Builder"], ["--agent", "Builder"]]) {
    await t.test(args.join(" "), () => {
      const out = w.cli("--cwd", plain, ...args);
      assert.equal(out.status, 1, out.stderr);
      assert.equal(out.stderr, "");
      assert.equal(out.stdout, JSON.stringify({ decision: "ERROR", code: "route_failed", message }) + "\n");
    });
  }
});

test("B5 plain role route outside Git keeps the bootstrap-specific error bytes", async t => {
  const w = await cliWorld(t);
  const plain = join(w.home, "..", "plain");
  await mkdir(plain);
  const out = w.cli("--cwd", plain, "--role", "Builder");
  assert.equal(out.status, 1, out.stderr);
  assert.equal(out.stderr, "");
  assert.equal(JSON.parse(out.stdout).code, "not_a_git_repository");
});

// R1: the official default team preset turns the shipped standard list on through one additive optional parameter.
import { buildDefaultTeamBootstrap } from "../src/global/team/default-team-bootstrap.js";
import { shippedStandardTeam } from "../src/global/intelligence/standard-team.js";

test("R1 the standardTeam parameter defaults to null: every S26 caller keeps the exact behavior, an explicit list only adds marked provisional seats", () => {
  const list = shippedStandardTeam();
  const unscored = ["codex", "claude"].map(adapterId => {
    const listed = list.roles.Builder.find(entry => entry.adapterId === adapterId);
    return { adapterId, modelId: listed.modelId, displayName: listed.modelId, accessMode: "automatic", evidenceStatus: "unscored", intelligenceIndex: null };
  });
  const inputs = { models: unscored, eligibility: { codex: { ok: true }, claude: { ok: true } },
    modelEntitlement: { claude: { [unscored[1].modelId]: { status: "allowed", probedAt: new Date().toISOString() } } }, teamProviders: ["codex", "claude"] };
  const withModel = { ...inputs, routable: model => accessExclusionReason(model, inputs.eligibility, inputs.modelEntitlement) ?? true };
  const omitted = buildDefaultTeamBootstrap(withModel);
  const explicitNull = buildDefaultTeamBootstrap({ ...withModel, standardTeam: null });
  assert.deepEqual(omitted, explicitNull, "omitting the parameter is the same as null");
  assert.deepEqual(omitted.team, [], "a catalog name is never a seat by default");
  assert.deepEqual(omitted.withheld, [], "the default withholds nothing: no list is consulted");
  const listed = buildDefaultTeamBootstrap({ ...withModel, standardTeam: list });
  assert.deepEqual(listed.team, [], "a list never certifies aptitude: no executable seat");
  assert.ok(listed.withheld.length > 0, "the list seats provisional roles");
  for (const held of listed.withheld.filter(row => row.reason === "standard_list_without_aptitude")) {
    assert.equal(held.standard.version, list.version, `${held.role} is marked with the list version`);
  }
  assert.ok(listed.withheld.some(row => row.reason === "standard_list_without_aptitude"));
});
