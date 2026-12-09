// 03A launch 1 (S16): `kairo intelligence aptitude-plan --offline` plans from the routing inputs already persisted for the repository (a
// copied cache), refreshes nothing, reaches no network and calls no provider. The plan covers both providers, the nine official seats, the
// on-demand roles, the Master and the evidence required by risk. Every test runs the public CLI (bin/kairo.js) in a child process under a
// trap preload that records and refuses every fetch, http(s)/net connection and child process.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { writeRoutingInputCache, routingInputCachePath, ROUTING_INPUT_CACHE_TTL_MS } from "../src/global/team/routing-input-cache.js";
import { OFFICIAL_SEAT_ROLES } from "../src/global/team/native-agent-map.js";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const kairoBin = join(packageRoot, "bin/kairo.js");
const trap = join(packageRoot, "test/helpers/offline-network-trap.mjs");
const ON_DEMAND = ["Execution Coordinator", "Frontier Authority", "Delivery Coordinator", "Researcher", "Change Verifier"];

const sha = path => createHash("sha256").update(readFileSync(path)).digest("hex");
function listFiles(root) {
  const out = [];
  const walk = dir => { for (const name of readdirSync(dir)) { const path = join(dir, name); statSync(path).isDirectory() ? walk(path) : out.push(relative(root, path)); } };
  if (existsSync(root)) walk(root);
  return out.sort();
}

function scratch() {
  const root = mkdtempSync(join(tmpdir(), "aptitude-offline-"));
  const repo = join(root, "repo");
  mkdirSync(join(repo, ".git"), { recursive: true });
  writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
  const home = join(root, "home");
  mkdirSync(home);
  return { root, repo, home, log: join(root, "trap.jsonl") };
}

const model = (adapterId, modelId) => ({ adapterId, modelId, displayName: modelId, costPerTask: 1, priceInputPerMTok: 1, priceOutputPerMTok: 5, accessMode: "automatic" });

async function writeCopiedCache(w, { ageMs = 2 * 86400000 } = {}) {
  const generatedAt = Date.now() - ageMs;
  await writeRoutingInputCache(w.home, w.repo, {
    generatedAt, approvedAt: generatedAt, roles: {},
    eligibility: { claude: { ok: true }, codex: { ok: true } },
    modelEntitlement: { claude: { "claude-sonnet-9-9": { status: "allowed", probedAt: new Date(generatedAt).toISOString() } } },
    providerCapacity: { claude: { quotaRemainingPercent: 70, quotaWindows: [] }, codex: { quotaRemainingPercent: 60, quotaWindows: [] } },
    models: [model("claude", "claude-sonnet-9-9"), model("codex", "gpt-9-sol")], registry: [], unscoredModels: []
  });
  return generatedAt;
}

function runOffline(w, args) {
  return spawnSync(process.execPath, ["--import", trap, kairoBin, "intelligence", ...args], {
    cwd: w.repo, encoding: "utf8",
    env: { ...process.env, HARNESS_HOME: w.home, HOME: w.home, CODEX_HOME: join(w.home, ".codex"), KAIRO_OFFLINE_TRAP_LOG: w.log, HARNESS_INK: "0" }
  });
}
const trapped = w => existsSync(w.log) ? readFileSync(w.log, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];

test("aptitude-plan --offline plans from the copied cache with no network, no provider call and no write", async () => {
  const w = scratch();
  const generatedAt = await writeCopiedCache(w);
  const cachePath = routingInputCachePath(w.home, w.repo);
  const before = { hash: sha(cachePath), files: listFiles(w.home) };
  const result = runOffline(w, ["aptitude-plan", "--offline", "--json", "--cwd", w.repo]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(trapped(w), [], "no fetch, connection or child process was attempted");
  // Persisted data: the copied cache is byte-identical and nothing was added under the home.
  assert.equal(sha(cachePath), before.hash);
  assert.deepEqual(listFiles(w.home), before.files);
  const plan = JSON.parse(result.stdout);
  assert.equal(plan.readOnly, true);
  assert.equal(plan.planningIsNotAuthorization, true);
  assert.equal(plan.offline.mode, "offline");
  assert.equal(plan.offline.source, "routing-input-cache");
  assert.equal(plan.offline.cachePath, cachePath);
  assert.equal(plan.offline.generatedAt, generatedAt);
  assert.ok(plan.offline.ageMs > ROUTING_INPUT_CACHE_TTL_MS);
  assert.equal(plan.offline.cacheState, "stale");
  assert.equal(plan.offline.refreshed, false);
  assert.equal(plan.offline.network, "none");
  assert.equal(plan.offline.providerCalls, "none");
  assert.match(plan.offline.availability, /observation/);
  // Both providers come from the copied cache, with their candidates and the identity capability each adapter declares.
  const providers = Object.fromEntries(plan.coverage.providers.map(row => [row.provider, row]));
  assert.deepEqual(Object.keys(providers).sort(), ["claude", "codex"]);
  assert.deepEqual(providers.claude.candidates, ["claude::claude-sonnet-9-9"]);
  assert.deepEqual(providers.codex.candidates, ["codex::gpt-9-sol"]);
  assert.equal(providers.codex.servedIdentity.source, null);
  assert.equal(providers.codex.blocker, "identity_mechanism_unavailable");
  // The nine official seats and the five on-demand roles, each with its risk basis and the evidence it requires.
  assert.deepEqual(plan.coverage.seats.map(row => row.role), [...OFFICIAL_SEAT_ROLES]);
  assert.equal(plan.coverage.seats.length, 9);
  assert.deepEqual(plan.coverage.onDemand.map(row => row.role).sort(), [...ON_DEMAND].sort());
  for (const row of [...plan.coverage.seats, ...plan.coverage.onDemand]) {
    assert.ok(row.risk?.class, `${row.role} has a risk class`);
    assert.ok(row.risk?.requiredEvidence, `${row.role} has a required evidence`);
    assert.ok(["planned", "planned_only_on_request", "no_probe", "not_planned"].includes(row.status), `${row.role}: ${row.status}`);
  }
  const seat = Object.fromEntries(plan.coverage.seats.map(row => [row.role, row]));
  assert.equal(seat.Builder.risk.class, "writes");
  assert.equal(seat.Builder.risk.requiredEvidence, "own_probe_pass");
  assert.equal(seat.Builder.probe, "builder.apply-fix-v1");
  assert.equal(seat.Builder.status, "planned");
  assert.equal(seat.Reviewer.risk.class, "gate");
  assert.equal(seat["Security Reviewer"].risk.class, "gate");
  assert.equal(seat["Security Reviewer"].probe, null);
  assert.equal(seat["Security Reviewer"].status, "no_probe");
  assert.equal(seat["Security Reviewer"].risk.gap, "required evidence has no probe: stays pending, never lowered");
  assert.equal(seat.Explorer.risk.requiredEvidence, "indirect");
  assert.equal(seat.Deliverer.risk.class, "delivery");
  const onDemand = Object.fromEntries(plan.coverage.onDemand.map(row => [row.role, row]));
  assert.equal(onDemand.Researcher.status, "planned_only_on_request");
  assert.equal(onDemand["Change Verifier"].status, "no_probe");
  assert.equal(plan.coverage.evidencePolicy.final, false);
  // The Master: one advisory entry per supported host session; Master aptitude is never measured.
  assert.deepEqual(plan.coverage.master.byHost.map(row => row.host), ["claude-code", "codex"]);
  assert.equal(plan.coverage.master.aptitude, "not_measured");
  assert.equal(plan.coverage.master.advisory, true);
});

test("aptitude-plan --offline human output names the offline source and the coverage", async () => {
  const w = scratch();
  await writeCopiedCache(w);
  const result = runOffline(w, ["aptitude-plan", "--offline", "--cwd", w.repo]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(trapped(w), []);
  assert.match(result.stdout, /Offline: routing-input-cache .*no network, no provider call, nothing refreshed/);
  assert.match(result.stdout, /Coverage: providers claude, codex; 9 seats; 5 on-demand roles; Master/);
  assert.match(result.stdout, /Seat Security Reviewer: gate, required own_probe_pass, no probe/);
});

test("aptitude-plan --offline without a persisted cache refuses, writes nothing and calls nothing", async () => {
  const w = scratch();
  const result = runOffline(w, ["aptitude-plan", "--offline", "--json", "--cwd", w.repo]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /aptitude-plan --offline: no persisted routing inputs/);
  assert.match(result.stderr, /nothing was refreshed/);
  assert.equal(result.stdout, "");
  assert.deepEqual(trapped(w), []);
  assert.deepEqual(listFiles(w.home), []);
});

test("--offline is refused on aptitude-run and with --authorization, before any discovery", async () => {
  const w = scratch();
  await writeCopiedCache(w);
  const run = runOffline(w, ["aptitude-run", "--offline", "--authorization", "{\"grants\":[],\"planFingerprint\":\"x\"}"]);
  assert.equal(run.status, 1);
  assert.match(run.stderr, /--offline is a planning mode of aptitude-plan only/);
  const request = runOffline(w, ["aptitude-plan", "--offline", "--authorization", "request", "--cwd", w.repo]);
  assert.equal(request.status, 1);
  assert.match(request.stderr, /--offline cannot request an authorization binding/);
  assert.deepEqual(trapped(w), []);
});

test("without --offline the plan keeps its previous shape: service preflight in catalog mode, no offline or coverage section", async (t) => {
  const { runIntelligenceCli } = await import("../src/global/intelligence-cli.js");
  t.mock.method(console, "log", () => {});
  const modes = [];
  const plan = await runIntelligenceCli({ intelligenceAction: "aptitude-plan", cwd: packageRoot, json: true }, {}, {
    readAgentSessionTelemetry: async () => ({ records: [] }), listRunRecords: async () => [],
    preflightProject: async ({ mode }) => { modes.push(mode); return { candidates: { scoredAll: [model("codex", "gpt-9-sol")] } }; }
  });
  assert.deepEqual(modes, ["catalog"]);
  assert.equal("offline" in plan, false);
  assert.equal("coverage" in plan, false);
});

test("offline planning never calls the service preflight (the refreshing path)", async (t) => {
  const { runIntelligenceCli } = await import("../src/global/intelligence-cli.js");
  const w = scratch();
  await writeCopiedCache(w);
  t.mock.method(console, "log", () => {});
  let preflights = 0;
  const plan = await runIntelligenceCli({ intelligenceAction: "aptitude-plan", cwd: w.repo, json: true, aptitudeOffline: true }, {}, {
    homeDir: w.home, readAgentSessionTelemetry: async () => ({ records: [] }), listRunRecords: async () => [],
    preflightProject: async () => { preflights++; throw new Error("the refreshing preflight must not run offline"); }
  });
  assert.equal(preflights, 0);
  assert.equal(plan.offline.mode, "offline");
});

test("help --all documents aptitude-plan --offline", () => {
  const result = spawnSync(process.execPath, [kairoBin, "help", "--all"], { cwd: packageRoot, encoding: "utf8", env: { ...process.env, HARNESS_INK: "0" } });
  assert.equal(result.status, 0, result.stderr);
  const line = result.stdout.split("\n").find(entry => entry.includes("intelligence aptitude-plan"));
  assert.match(line, /--offline/);
  assert.match(line, /no network, no provider call/);
  assert.match(line, /nine official seats/);
});
