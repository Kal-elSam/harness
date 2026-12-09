import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { billingWorld } from "./helpers/billing-world.js";
import { fixture } from "./team-route-fixture.test.js";
import { runTeamCheckAgentCli } from "../src/global/team/claude-hooks.js";
import { readTeamRoute } from "../src/global/team/routing-input-cache.js";
import { writeProjectStrategy } from "../src/global/team/project-strategy-store.js";
import { collectRolePicks } from "../src/global/hosts/picks.js";
import claudeCodeHost from "../src/global/hosts/claude-code.js";
import { runContinue } from "../src/global/session/continue.js";
import { askProvider } from "../src/global/intelligence/quick-ask.js";
import codexAdapter from "../src/global/runtime/execution-adapters/codex.js";
import claudeAdapter from "../src/global/runtime/execution-adapters/claude.js";
import { buildClaudeContainedArgs } from "../src/global/runtime/claude-write-containment.js";
import { runArchitectCodex } from "../src/global/architect/architect-codex.js";
import { runCodexReview } from "../src/global/runtime/review/review-codex.js";

// Correction batch of slice 1 (odd/tasks/model-intelligence-design.md, L8): four governed paths launched models without the central
// billing policy. "Las pruebas deben demostrar que ningún camino gobernado puede lanzar un modelo cuya facturación efectiva sea
// desconocida o incompatible con la suscripción." "No sustituir silenciosamente un modelo solicitado explícitamente."

const FABLE = "claude-fable-5-1";
const worldFor = (t, spec) => { const w = billingWorld(spec); t.after(w.cleanup); return w; };

function agentFile(dir, name, { model, body = "Do the work." } = {}) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.md`), `---\nname: ${name}\n${model ? `model: ${model}\n` : ""}---\n${body}\n`);
}

async function checkAgent(w, agent, model) {
  const output = [];
  const verdict = await runTeamCheckAgentCli({ agent, cwd: w.project, json: true, ...(model !== undefined ? { model } : {}) },
    { log: (line) => output.push(line), userHome: w.home, env: w.env, resolveRoot: async () => w.project });
  assert.equal(output.pop(), JSON.stringify(verdict));
  return verdict;
}

// ---- 1. Native Agent (kairo-router hook -> kairo team check-agent): "Agent nativo con model: fable: Bloquear si está gobernado por Kairo"

test("check-agent denies a native Agent launch whose explicit model is Fable, whatever its case; it never substitutes another model", async (t) => {
  const w = worldFor(t, {});
  agentFile(join(w.project, ".claude", "agents"), "my-builder", { model: "sonnet" });
  for (const model of ["fable", "FABLE", "Fable", FABLE, "claude-fable-5-2"]) {
    const verdict = await checkAgent(w, "my-builder", model);
    assert.equal(verdict.allowed, false, model);
    assert.equal(verdict.code, "billing_blocked", model);
    assert.equal(verdict.billing.state, "conditional_subscription", model);
    assert.match(verdict.reason, /blocked by billing/, model);
    assert.equal(verdict.model.requested, model, "the refusal names the requested model; nothing is rewritten");
  }
  assert.deepEqual(await checkAgent(w, "my-builder", "opus"), { allowed: true });
});

test("check-agent gates the agent's own frontmatter model when no explicit model is given (the unrouted launch path)", async (t) => {
  const w = worldFor(t, {});
  agentFile(join(w.project, ".claude", "agents"), "fable-agent", { model: FABLE });
  agentFile(join(w.home, ".claude", "agents"), "user-agent", { model: "fable" });
  agentFile(join(w.project, ".claude", "agents"), "fine-agent", { model: "haiku" });
  for (const agent of ["fable-agent", "user-agent"]) {
    const verdict = await checkAgent(w, agent);
    assert.equal(verdict.code, "billing_blocked", agent);
    assert.equal(verdict.model.source, "agent_definition", agent);
  }
  assert.deepEqual(await checkAgent(w, "fine-agent"), { allowed: true });
});

test("check-agent resolves an alias remapped by the environment or settings, and a model-less agent's inherited model", async (t) => {
  const remapped = worldFor(t, { env: { ANTHROPIC_DEFAULT_SONNET_MODEL: FABLE } });
  agentFile(join(remapped.project, ".claude", "agents"), "my-builder", { model: "sonnet" });
  const verdict = await checkAgent(remapped, "my-builder");
  assert.equal(verdict.code, "billing_blocked");
  assert.equal(verdict.model.effective, FABLE);
  // L11: a model-less agent inherits the parent conversation model, read from the exact parent message (test/billing-inherited-model.test.js);
  // without the parent call the inherited model cannot be identified, and a settings model never stands in for it.
  const inheritNone = worldFor(t, {});
  agentFile(join(inheritNone.project, ".claude", "agents"), "plain", {});
  assert.equal((await checkAgent(inheritNone, "plain")).billing?.reason, "inherited_parent_unspecified");
  const settingsOnly = worldFor(t, { claudeSettings: { model: "sonnet" } });
  agentFile(join(settingsOnly.project, ".claude", "agents"), "plain", {});
  assert.equal((await checkAgent(settingsOnly, "plain")).billing?.reason, "inherited_parent_unspecified");
});

test("check-agent validates the Codex model a codex-backed agent runs, against the account catalog", async (t) => {
  const w = worldFor(t, {});
  agentFile(join(w.project, ".claude", "agents"), "bad-codex", { model: "haiku", body: "Run `codex exec -m gpt-made-up`." });
  agentFile(join(w.project, ".claude", "agents"), "good-codex", { model: "haiku", body: "Run `codex exec -m gpt-6.2-sol`." });
  const bad = await checkAgent(w, "bad-codex");
  assert.equal(bad.code, "billing_blocked");
  assert.equal(bad.billing.reason, "codex_unlisted_model");
  assert.deepEqual(await checkAgent(w, "good-codex"), { allowed: true });
});

test("check-agent keeps the name verdict first and still reports a billing block next to it", async (t) => {
  const w = worldFor(t, {});
  const verdict = await checkAgent(w, "general-purpose", "fable");
  assert.equal(verdict.allowed, false);
  assert.match(verdict.reason, /Blocked subagent_type 'general-purpose'/);
  assert.equal(verdict.billing?.code, "billing_blocked");
});

// ---- 2. Routing STALE: "Revalidar facturación antes de permitir una ejecución"

test("a STALE route never falls back to an approved model billing blocks; an included approved model still falls back", async (t) => {
  const f = await fixture(t);
  const host = { id: "claude-code", source: "explicit", model: null };
  const seat = (modelId) => ({ ...f.strategy, projectTeam: [{ role: "Builder", model: { adapterId: "claude", modelId, accessMode: "automatic" }, assignmentSource: "recommended" }] });
  await writeProjectStrategy(f.home, f.cwd, seat(FABLE));
  const blocked = await readTeamRoute({ role: "Builder", cwd: f.cwd, homeDir: f.home, activeHost: host });
  assert.equal(blocked.decision, "STALE");
  assert.equal(blocked.provider, null);
  assert.equal(blocked.model, null);
  assert.equal(blocked.blockedAssignment?.model?.modelId, FABLE);
  assert.equal(blocked.blockedAssignment.billing?.code, "billing_blocked");
  assert.match(blocked.why, /blocked by billing/);
  await writeProjectStrategy(f.home, f.cwd, seat("claude-sonnet-5-5"));
  const included = await readTeamRoute({ role: "Builder", cwd: f.cwd, homeDir: f.home, activeHost: host });
  assert.equal(included.decision, "STALE");
  assert.equal(included.model?.modelId, "claude-sonnet-5-5");
});

// ---- 3. team roles sync: "No materializar configuraciones ejecutables incompatibles con la política"

test("roles sync reports a role whose STALE route withheld its approved model for billing as billing-blocked", async () => {
  const gate = { code: "billing_blocked", state: "conditional_subscription", reason: "credit_family_without_billing_evidence", source: "credit_family_policy" };
  const routes = { Reviewer: { decision: "STALE", provider: null, model: null, why: "claude-fable-5-1 is blocked by billing (conditional_subscription): x",
    blockedAssignment: { provider: "claude", model: { adapterId: "claude", modelId: FABLE }, assignmentSource: "recommended", billing: gate } } };
  const { picks, notes, billingBlocked } = await collectRolePicks({ catalog: { registry: { Reviewer: {} } }, projectRoot: "/repo", homeDir: "/home",
    readRoute: async ({ role }) => routes[role] });
  assert.deepEqual(picks, {});
  assert.equal(billingBlocked.Reviewer?.model, FABLE);
  assert.equal(billingBlocked.Reviewer.state, "conditional_subscription");
  assert.ok(notes.some((note) => note.startsWith("Reviewer: billing-blocked, no role file written")), notes.join(" | "));
});

test("roles sync picks never carry a billing-blocked model; the role is reported as billing-blocked, not replaced or left model-less", async () => {
  const routes = {
    Builder: { decision: "ROUTED", provider: "claude", model: { adapterId: "claude", modelId: FABLE } },
    Reviewer: { decision: "STALE", provider: "claude", model: { adapterId: "Claude", modelId: "claude-fable-5-2" } },
    Explorer: { decision: "ROUTED", provider: "claude", model: { adapterId: "claude", modelId: "claude-haiku-5-5" } }
  };
  const catalog = { registry: { Builder: {}, Reviewer: {}, Explorer: {}, Tester: { sourceRole: "Builder" } } };
  const { picks, notes, billingBlocked } = await collectRolePicks({ catalog, projectRoot: "/repo", homeDir: "/home", readRoute: async ({ role }) => routes[role] ?? { decision: "NO_ROUTE" } });
  assert.deepEqual(Object.keys(picks), ["Explorer"]);
  assert.deepEqual(Object.keys(billingBlocked).sort(), ["Builder", "Reviewer", "Tester"]);
  assert.equal(billingBlocked.Builder.code, "billing_blocked");
  for (const role of ["Builder", "Reviewer", "Tester"]) assert.ok(notes.some((note) => note.startsWith(`${role}: billing-blocked`)), role);
  // The Claude Code renderer refuses a blocked pick on its own (defense in depth): no file, a billing-blocked reason.
  const rendered = claudeCodeHost.renderRoleFile({ id: "Builder" }, { adapterId: "claude", model: FABLE });
  assert.equal(rendered.path, null);
  assert.equal(rendered.reason, "billing-blocked");
  assert.match(claudeCodeHost.renderRoleFile({ id: "Explorer" }, { adapterId: "claude", model: "claude-haiku-5-5" }).content, /model: claude-haiku-5-5/);
});

// ---- 4. kairo continue: "Resolver y validar el modelo efectivo antes de lanzar"

function continueWorld(t, spec) {
  const w = worldFor(t, spec);
  mkdirSync(join(w.project, "odd", "tasks"), { recursive: true });
  writeFileSync(join(w.project, "odd", "tasks", "f.md"), "# F\nBranch: feat/a\n\n## Tasks\n- [ ] T1 one\n\n## Log\n");
  const calls = { spawn: [], err: "" };
  const deps = { homeDir: w.home, env: w.env, now: () => new Date("2026-11-25T00:00:00Z"), isTTY: true, stdout: () => {}, stderr: (text) => { calls.err += text; },
    git: (args) => { if (args[1] === "--show-toplevel") return w.project; if (args[1] === "--abbrev-ref") return "feat/a"; if (args[0] === "log") return "abc x"; if (args[0] === "status") return ""; throw new Error("git"); },
    spawn: (command, args) => { calls.spawn.push({ command, args }); return { status: 0 }; }, engram: () => ({ status: 0 }) };
  return { w, deps, calls };
}

test("kairo continue refuses a Claude session whose effective model is unresolvable or blocked, with zero spawns", async (t) => {
  for (const [spec, pattern] of [[{}, /no explicit model/i], [{ claudeSettings: { model: "fable" } }, /fable is blocked by billing/],
    [{ claudeSettings: { model: "sonnet", env: { ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-fable-5-2" } } }, /sonnet resolves to claude-fable-5-2/]]) {
    const { w, deps, calls } = continueWorld(t, spec);
    assert.equal(runContinue({ cwd: w.project, host: "claude" }, deps), 1);
    assert.equal(calls.spawn.length, 0);
    assert.match(calls.err, pattern);
    assert.match(calls.err, /kairo continue: launch refused/);
  }
});

test("kairo continue passes the resolved Claude model explicitly, and an explicit option wins", async (t) => {
  const { w, deps, calls } = continueWorld(t, { claudeSettings: { model: "sonnet" } });
  assert.equal(runContinue({ cwd: w.project, host: "claude" }, deps), 0);
  assert.deepEqual(calls.spawn[0].args.slice(0, 2), ["--model", "sonnet"]);
  assert.equal(runContinue({ cwd: w.project, host: "claude", model: "opus" }, deps), 0);
  assert.deepEqual(calls.spawn[1].args.slice(0, 2), ["--model", "opus"]);
  assert.equal(runContinue({ cwd: w.project, host: "claude", model: "fable" }, deps), 1, "an explicit blocked model is refused, never replaced");
  assert.equal(calls.spawn.length, 2);
});

test("kairo continue resolves and validates the Codex model before starting a Codex session", async (t) => {
  const ok = continueWorld(t, { codexConfig: 'model = "gpt-6.1-terra"\n' });
  assert.equal(runContinue({ cwd: ok.w.project, host: "codex" }, ok.deps), 0);
  assert.deepEqual(ok.calls.spawn[0].args.slice(0, 2), ["--model", "gpt-6.1-terra"]);
  const unlisted = continueWorld(t, { codexConfig: 'model = "gpt-made-up"\n' });
  assert.equal(runContinue({ cwd: unlisted.w.project, host: "codex" }, unlisted.deps), 1);
  assert.equal(unlisted.calls.spawn.length, 0);
  assert.match(unlisted.calls.err, /gpt-made-up is blocked by billing/);
});

// ---- 5. Codex without an explicit model: "Codex sin modelo explícito: Resolver y validar el modelo efectivo"

function spawnRecorder() {
  const calls = [];
  return { calls, spawn: (command, args) => { calls.push({ command, args }); throw new Error("stop after recording"); } };
}

test("quick ask resolves the Codex model, validates it and passes it; an unresolvable or unlisted model is refused with zero spawns", async (t) => {
  const w = worldFor(t, {});
  const resolved = spawnRecorder();
  await askProvider({ provider: "codex", question: "q", model: null, cwd: w.project, spawn: resolved.spawn, sourceEnv: w.env });
  assert.equal(resolved.calls.length, 1);
  assert.deepEqual(resolved.calls[0].args.slice(0, 2), ["--model", "gpt-6.2-sol"]);
  const none = worldFor(t, { codexCatalog: null });
  for (const [world, model] of [[none, null], [w, "gpt-made-up"], [w, "gpt-reserve"]]) {
    const refused = spawnRecorder();
    const answer = await askProvider({ provider: "codex", question: "q", model, cwd: world.project, spawn: refused.spawn, sourceEnv: world.env });
    assert.equal(refused.calls.length, 0, String(model));
    assert.match(answer.error, /^ASK refused: .*blocked by billing/, String(model));
  }
});

test("quick ask and the Claude adapter evaluate the identity an alias remap gives the child", async (t) => {
  const w = worldFor(t, { env: { ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-fable-5-2" } });
  const asked = spawnRecorder();
  const answer = await askProvider({ provider: "claude", question: "q", model: "sonnet", cwd: w.project, spawn: asked.spawn, sourceEnv: w.env });
  assert.equal(asked.calls.length, 0);
  assert.match(answer.error, /sonnet resolves to claude-fable-5-2/);
  assert.throws(() => claudeAdapter.buildLaunch({ task: "t", cwd: w.project, model: "sonnet", env: w.env }), /sonnet resolves to claude-fable-5-2/);
});

test("the Codex execution adapter resolves, validates and passes the model; it refuses an unresolvable or unlisted one", (t) => {
  const w = worldFor(t, {});
  const launch = codexAdapter.buildLaunch({ task: "t", cwd: w.project, model: null, permissions: ["read-only"], env: w.env });
  assert.deepEqual(launch.args.slice(0, 2), ["--model", "gpt-6.2-sol"]);
  const none = worldFor(t, { codexCatalog: null });
  assert.throws(() => codexAdapter.buildLaunch({ task: "t", cwd: none.project, model: null, permissions: ["read-only"], env: none.env }), /blocked by billing/);
  assert.throws(() => codexAdapter.buildLaunch({ task: "t", cwd: w.project, model: "gpt-made-up", permissions: ["read-only"], env: w.env }), /gpt-made-up is blocked by billing/);
});

test("architect and review Codex runs resolve the model (catalog default under --ignore-user-config), validate it and pass it", async (t) => {
  const w = worldFor(t, { codexConfig: 'model = "gpt-6.1-terra"\n' });
  const seen = [];
  const runProcess = async (request) => { seen.push(request); return { exitCode: 0, signal: null, timedOut: false, stdout: "", stderr: "" }; };
  await runArchitectCodex({ task: "t", cwd: w.project, env: w.env, runProcess, verifyAuth: async () => {} }).catch(() => {});
  assert.deepEqual(seen[0].args.slice(seen[0].args.indexOf("-m"), seen[0].args.indexOf("-m") + 2), ["-m", "gpt-6.2-sol"]);
  await runCodexReview({ snapshot: { cwd: w.project, files: [] }, env: w.env, runProcess }).catch(() => {});
  assert.deepEqual(seen[1].args.slice(seen[1].args.indexOf("-m"), seen[1].args.indexOf("-m") + 2), ["-m", "gpt-6.2-sol"]);
  const none = worldFor(t, { codexCatalog: null });
  const before = seen.length;
  await assert.rejects(() => runArchitectCodex({ task: "t", cwd: none.project, env: none.env, runProcess, verifyAuth: async () => {} }), /blocked by billing/);
  await assert.rejects(() => runCodexReview({ snapshot: { cwd: none.project, files: [] }, env: none.env, runProcess }), /blocked by billing/);
  await assert.rejects(() => runCodexReview({ snapshot: { cwd: w.project, files: [] }, model: "gpt-made-up", env: w.env, runProcess }), /gpt-made-up is blocked by billing/);
  assert.equal(seen.length, before, "nothing was launched");
});

// L10: Kairo resolves a --settings value only for argv it builds itself, and it builds none for claude today: the resolver's settingsFlag
// input stays unused until one exists. A host session started by the user with --settings cannot be seen (documented).
test("no claude argv Kairo builds carries --settings", async (t) => {
  const w = worldFor(t, { claudeSettings: { model: "sonnet" } });
  const launch = claudeAdapter.buildLaunch({ task: "t", cwd: w.project, model: "claude-sonnet-5-5", permissions: [], env: w.env });
  const claudeArgs = launch.args.slice(Math.max(0, launch.args.indexOf("claude") + 1));
  assert.equal(claudeArgs.includes("--settings"), false);
  // A read-only launch is refused without a contained srt profile (nothing is built); the claude argv of the contained profile carries no --settings either.
  assert.throws(() => claudeAdapter.buildLaunch({ task: "t", cwd: w.project, model: "claude-sonnet-5-5", permissions: ["read-only"], env: w.env }), (error) => error.code === "isolation_unavailable");
  assert.equal(buildClaudeContainedArgs({ mode: "read-only", model: "claude-sonnet-5-5" }).includes("--settings"), false);
  const asked = [];
  await askProvider({ provider: "claude", question: "q", model: "claude-sonnet-5-5", cwd: w.project, sourceEnv: w.env,
    spawn: (command, args) => { asked.push(args); throw new Error("stop after recording"); } });
  assert.equal(asked.length, 1);
  assert.equal(asked[0].includes("--settings"), false);
});
