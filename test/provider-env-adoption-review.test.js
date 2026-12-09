import test, { after } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { BILLING_ENV_KEYS } from "../src/global/runtime/provider-env.js";
import { ReviewExecError, runBoundedProcess, runCodexReview, runPiReview } from "../src/global/runtime/review/index.js";
import { askProvider } from "../src/global/intelligence/quick-ask.js";
import { KAIRO_ASK_CONFIG_ENV } from "../src/global/intelligence/opencode-ask-agent.js";
import { createRunInvokeAdapter } from "../src/global/intelligence/role-aptitude-invoke.js";
import { materializeProbeWorkspace } from "../src/global/intelligence/role-aptitude-probes.js";
import { runOpencodeJson } from "../src/global/intelligence/backends/opencode-cli.js";
import { classifyCodexLoginStatus, runArchitectCodex, verifyCodexSubscriptionAuth } from "../src/global/architect/architect-codex.js";
import { runCodexSandboxedBootstrap } from "../src/global/team/codex-sandbox.js";
import { runCursorSandboxedBootstrap } from "../src/global/team/cursor-sandbox.js";
import { buildVerifiedCodexEnv, readCodexEffectiveConfig, runBoundedCommand } from "../src/global/team/codex-provider-evidence.js";
import { SECRET_ENV_KEYS } from "../src/global/provider-connections/allowlist.js";
import { createSpawnRunner, execute, sanitizeEnv } from "../src/global/provider-connections/runner.js";
import { runPaths } from "../src/global/paths.js";

// Adoption of the canonical provider environment policy by the review, intelligence, architect, sandbox and provider-connections
// launch paths (T39 P1-C step 2, group 2). Every path starts a real fake binary that dumps the environment it received, from a
// source environment that holds a canary for every billing family next to the variables a login session legitimately needs.
// Nothing here touches process.env, a real provider or the network.

const CANARY = "canary-secret-7f3a91-DO-NOT-LOG";
const BILLING_CANARIES = [
  "OPENAI_API_KEY", "OPENAI_BASE_URL", "OPENAI_API_BASE", "OPENAI_ORG_ID", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN",
  "AZURE_OPENAI_API_KEY", "AZURE_OPENAI_ENDPOINT", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY",
  "GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "OPENROUTER_API_KEY",
  "OPENCODE_API_KEY", "CURSOR_API_KEY", "CURSOR_API_ENDPOINT"
];
const canaryValue = (key) => `${CANARY}-${key}`;
const UNEXPECTED = "KAIRO_UNEXPECTED_INHERITED_VAR";
const scratch = [];

function makeWorld(t) {
  const root = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), "kairo-env-adopt-review-")));
  scratch.push(root);
  t?.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  const home = join(root, "home");
  const codexHome = join(root, "codex-home");
  const claudeHome = join(root, "claude-home");
  const cwd = join(root, "work");
  for (const dir of [bin, home, codexHome, claudeHome, cwd]) mkdirSync(dir, { recursive: true });
  // Billing (L8): a model-less Codex launch runs the account catalog default, validated against Kairo's catalog under this HOME.
  mkdirSync(join(home, ".harness"), { recursive: true });
  writeFileSync(join(home, ".harness", "codex-models-last-good.json"), JSON.stringify({ savedAt: Date.now(), models: [{ id: "gpt-6.2-sol", isDefault: true, hidden: false }] }));
  return { root, bin, home, codexHome, claudeHome, cwd };
}

/** Shell stand-in for a provider CLI: dumps the received environment and argv next to itself, answers with `reply`. */
function fakeBin(world, name, { reply = "", writeOutFile = false, readStdin = false, directory = world.bin } = {}) {
  const replyFile = join(directory, `reply-${name}.txt`);
  writeFileSync(replyFile, reply);
  const script = [
    "#!/bin/sh",
    'd="${0%/*}"',
    `/usr/bin/env > "$d/env-${name}.txt"`,
    `printf '%s\\n' "$@" > "$d/args-${name}.txt"`,
    `touch "$d/ran-${name}"`,
    ...(writeOutFile ? ['prev=""', 'for a in "$@"; do if [ "$prev" = "-o" ]; then printf \'ok\' > "$a"; fi; prev="$a"; done'] : []),
    ...(readStdin ? ['cat > "$d/stdin-' + name + '.txt"'] : []),
    `cat "$d/reply-${name}.txt"`
  ].join("\n");
  const path = join(directory, name);
  writeFileSync(path, `${script}\n`);
  chmodSync(path, 0o755);
  return path;
}

const readDump = (world, name, directory = world.bin) => {
  const out = {};
  for (const line of readFileSync(join(directory, `env-${name}.txt`), "utf8").split("\n")) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (match) out[match[1]] = match[2];
  }
  return out;
};

/** Source environment: canaries for every billing family, legitimate session variables, one unexpected inherited variable. */
function sourceEnv(world, extra = {}) {
  return {
    PATH: `${world.bin}:${process.env.PATH}`, HOME: world.home, USER: "someone", LANG: "en_US.UTF-8", TERM: "xterm",
    CODEX_HOME: world.codexHome, CLAUDE_CONFIG_DIR: world.claudeHome,
    HTTPS_PROXY: "http://proxy.invalid:3128", SSL_CERT_FILE: "/etc/ssl/kairo-test.pem", NODE_EXTRA_CA_CERTS: "/etc/ssl/kairo-extra.pem",
    [UNEXPECTED]: "inherited",
    ...Object.fromEntries(BILLING_CANARIES.map((key) => [key, canaryValue(key)])),
    ...extra
  };
}

/** Same session variables, no API credential at all. */
function cleanSourceEnv(world) {
  const env = sourceEnv(world);
  for (const key of BILLING_CANARIES) delete env[key];
  return env;
}

function assertPolicy(seen, world, { own = [], homeKey = null, label = "launch" } = {}) {
  for (const key of BILLING_CANARIES) {
    if (own.includes(key)) assert.equal(seen[key], canaryValue(key), `${label}: own key ${key} must stay as explicit opt-in`);
    else assert.equal(seen[key], undefined, `${label}: ${key} leaked into the child environment`);
  }
  assert.ok(String(seen.PATH).startsWith(world.bin), `${label}: PATH preserved`);
  assert.equal(seen.HOME, world.home, `${label}: HOME preserved (Keychain and login stores)`);
  assert.equal(seen.HTTPS_PROXY, "http://proxy.invalid:3128", `${label}: proxy preserved`);
  assert.equal(seen.SSL_CERT_FILE, "/etc/ssl/kairo-test.pem", `${label}: certificate bundle preserved`);
  if (homeKey) assert.equal(seen[homeKey], homeKey === "CODEX_HOME" ? world.codexHome : world.claudeHome, `${label}: ${homeKey} preserved`);
  assert.equal(seen[UNEXPECTED], undefined, `${label}: unexpected inherited variable must be dropped`);
  const leaked = Object.entries(seen).filter(([key, value]) => String(value).includes(CANARY) && !own.includes(key)).map(([key]) => key);
  assert.deepEqual(leaked, [], `${label}: canary value present under ${leaked.join(", ")}`);
}

const assertNoCanary = (value, label) => assert.equal(inspect(value, { depth: 8, showHidden: false }).includes(CANARY), false, `${label}: canary visible`);

function reviewSnapshot(world) {
  return {
    mode: "working-tree", cwd: world.cwd, headSha: "abc", base: null, commit: null, fingerprint: "fp",
    totals: { fileCount: 0, changedLines: 0, diffBytes: 0 }, files: [], excluded: []
  };
}
const agentJsonl = (text) => `${JSON.stringify({ type: "item.completed", item: { id: "1", type: "agent_message", text } })}\n`;
const EMPTY_FINDINGS = JSON.stringify({ findings: [], warnings: [] });
const piAgentJsonl = (text) => `${JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } })}\n`;

// ---------------------------------------------------------------------------------------------------------------------------
// review-codex and review-pi (real runBoundedProcess, real child)
// ---------------------------------------------------------------------------------------------------------------------------

test("review-codex: the child gets no OpenAI or other billing variable, keeps login, proxy and certificate variables", async (t) => {
  const world = makeWorld(t);
  fakeBin(world, "codex", { reply: agentJsonl(EMPTY_FINDINGS), readStdin: true });
  const result = await runCodexReview({ snapshot: reviewSnapshot(world), env: sourceEnv(world) });
  assert.deepEqual(result.findings, []);
  assertPolicy(readDump(world, "codex"), world, { homeKey: "CODEX_HOME", label: "review-codex" });
  assertNoCanary(result, "review-codex result");
});

test("review-codex: a valid environment without API keys launches and finishes", async (t) => {
  const world = makeWorld(t);
  fakeBin(world, "codex", { reply: agentJsonl(EMPTY_FINDINGS), readStdin: true });
  const result = await runCodexReview({ snapshot: reviewSnapshot(world), env: cleanSourceEnv(world) });
  assert.equal(result.agentId, "codex");
  assertPolicy(readDump(world, "codex"), world, { homeKey: "CODEX_HOME", label: "review-codex clean" });
});

test("review-pi: no pi provider key (pay-per-token by nature) is passed without an explicit authorization, every billing family is stripped", async (t) => {
  const world = makeWorld(t);
  fakeBin(world, "pi", { reply: piAgentJsonl(EMPTY_FINDINGS), readStdin: true });
  const result = await runPiReview({ snapshot: reviewSnapshot(world), env: sourceEnv(world), buildPatch: async () => "" });
  assert.deepEqual(result.findings, []);
  // A key in the caller's environment is never consent: review-pi passes no authorization, so pi review runs without its keys.
  assertPolicy(readDump(world, "pi"), world, { own: [], label: "review-pi" });
});

// ---------------------------------------------------------------------------------------------------------------------------
// review-exec: the launch boundary itself, through an injected spawn function (indirect wrapper path)
// ---------------------------------------------------------------------------------------------------------------------------

function recordingSpawn() {
  const calls = [];
  const spawnImpl = (command, args, options) => {
    calls.push({ command, args, options });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { end() {}, on() {} };
    child.kill = () => true;
    queueMicrotask(() => child.emit("close", 0, null));
    return child;
  };
  return { calls, spawnImpl };
}

test("review-exec: a declared provider rebuilds the raw environment through its allowlist at the spawn", async (t) => {
  const world = makeWorld(t);
  const { calls, spawnImpl } = recordingSpawn();
  await runBoundedProcess({ command: "codex", args: [], env: sourceEnv(world), spawnImpl, provider: "codex", kind: "review" });
  assert.equal(calls.length, 1);
  assertPolicy(calls[0].options.env, world, { homeKey: "CODEX_HOME", label: "review-exec codex" });
});

test("review-exec: a raw environment with billing variables and no declared provider is refused, names only, nothing spawned", async (t) => {
  const world = makeWorld(t);
  const { calls, spawnImpl } = recordingSpawn();
  const failure = await runBoundedProcess({ command: "whatever", args: [], env: sourceEnv(world), spawnImpl }).then(() => null, (error) => error);
  assert.ok(failure instanceof ReviewExecError, "refusal is an explicit ReviewExecError");
  assert.equal(calls.length, 0, "the process must not be created");
  assert.match(failure.message, /OPENAI_API_KEY/);
  assert.match(failure.message, /CURSOR_API_KEY/);
  assertNoCanary(failure, "review-exec refusal");
});

test("review-exec: a clean environment without a declared provider is passed through unchanged", async (t) => {
  const world = makeWorld(t);
  const { calls, spawnImpl } = recordingSpawn();
  const env = { PATH: "/usr/bin:/bin", HOME: world.home, CUSTOM_NON_SECRET: "1" };
  await runBoundedProcess({ command: "tool", args: [], env, spawnImpl });
  assert.deepEqual({ ...calls[0].options.env }, env);
});

test("review-exec: an absent environment is never inherited whole; it is built from the generic allowlist", async () => {
  const { calls, spawnImpl } = recordingSpawn();
  await runBoundedProcess({ command: "tool", args: [], spawnImpl });
  const seen = calls[0].options.env;
  assert.equal(typeof seen, "object");
  assert.ok(seen && seen.PATH !== undefined, "PATH survives");
  for (const key of Object.keys(seen)) assert.equal(BILLING_ENV_KEYS.includes(key), false, `${key} is a billing variable`);
});

// ---------------------------------------------------------------------------------------------------------------------------
// architect
// ---------------------------------------------------------------------------------------------------------------------------

test("architect: codex login status and the plan run use the canonical codex policy", async (t) => {
  const world = makeWorld(t);
  fakeBin(world, "codex", { reply: "Logged in using ChatGPT\n", readStdin: true });
  const env = sourceEnv(world);
  const state = await classifyCodexLoginStatus({ env, cwd: world.cwd });
  assert.equal(state.state, "chatgpt");
  assertPolicy(readDump(world, "codex"), world, { homeKey: "CODEX_HOME", label: "architect classify" });
  assert.deepEqual(await verifyCodexSubscriptionAuth({ env }), { mode: "chatgpt" });
  assertPolicy(readDump(world, "codex"), world, { homeKey: "CODEX_HOME", label: "architect verify" });
  fakeBin(world, "codex", { reply: agentJsonl("# Plan\nok"), readStdin: true });
  const plan = await runArchitectCodex({ task: "t", cwd: world.cwd, env, verifyAuth: async () => ({ mode: "chatgpt" }) });
  assert.equal(plan.plan, "# Plan\nok");
  assertPolicy(readDump(world, "codex"), world, { homeKey: "CODEX_HOME", label: "architect run" });
  assertNoCanary({ state, plan }, "architect results");
});

// ---------------------------------------------------------------------------------------------------------------------------
// quick-ask, per provider
// ---------------------------------------------------------------------------------------------------------------------------

test("quick-ask claude: subscription login only", async (t) => {
  const world = makeWorld(t);
  fakeBin(world, "claude", { reply: JSON.stringify({ result: "answer" }) });
  const result = await askProvider({ provider: "claude", question: "q", model: "haiku", cwd: world.cwd, sourceEnv: sourceEnv(world), timeoutMs: 10_000 });
  assert.equal(result.status, "answered", result.error ?? "");
  assertPolicy(readDump(world, "claude"), world, { homeKey: "CLAUDE_CONFIG_DIR", label: "quick-ask claude" });
  assertNoCanary(result, "quick-ask claude result");
});

test("quick-ask codex: subscription login only", async (t) => {
  const world = makeWorld(t);
  fakeBin(world, "codex", { writeOutFile: true });
  const result = await askProvider({ provider: "codex", question: "q", cwd: world.cwd, sourceEnv: sourceEnv(world), timeoutMs: 10_000 });
  assert.equal(result.status, "answered", result.error ?? "");
  assertPolicy(readDump(world, "codex"), world, { homeKey: "CODEX_HOME", label: "quick-ask codex" });
});

test("quick-ask cursor: CURSOR_API_KEY and CURSOR_API_ENDPOINT are disabled by default, the login session variables survive", async (t) => {
  const world = makeWorld(t);
  fakeBin(world, "cursor-agent", { reply: JSON.stringify({ result: "answer" }) });
  const result = await askProvider({ provider: "cursor", question: "q", cwd: world.cwd, sourceEnv: sourceEnv(world), timeoutMs: 10_000 });
  assert.equal(result.status, "answered", result.error ?? "");
  assertPolicy(readDump(world, "cursor-agent"), world, { own: [], label: "quick-ask cursor" });
});

for (const provider of ["opencode-go", "opencode-zen"]) {
  test(`quick-ask ${provider}: OPENCODE_API_KEY does not survive (no authorization) and the read-only agent config reaches the child`, async (t) => {
    const world = makeWorld(t);
    fakeBin(world, "opencode", { reply: `${JSON.stringify({ type: "text", part: { text: "answer" } })}\n` });
    const result = await askProvider({ provider, question: "q", model: "m", cwd: world.cwd, sourceEnv: sourceEnv(world), timeoutMs: 10_000 });
    assert.equal(result.status, "answered", result.error ?? "");
    const seen = readDump(world, "opencode");
    assertPolicy(seen, world, { own: [], label: `quick-ask ${provider}` });
    assert.ok(seen[KAIRO_ASK_CONFIG_ENV], "per-run read-only agent config is still injected");
  });
}

test("quick-ask: a valid environment without API keys works for claude", async (t) => {
  const world = makeWorld(t);
  fakeBin(world, "claude", { reply: JSON.stringify({ result: "answer" }) });
  const result = await askProvider({ provider: "claude", question: "q", model: "haiku", cwd: world.cwd, sourceEnv: cleanSourceEnv(world), timeoutMs: 10_000 });
  assert.equal(result.status, "answered", result.error ?? "");
  assertPolicy(readDump(world, "claude"), world, { homeKey: "CLAUDE_CONFIG_DIR", label: "quick-ask claude clean" });
});

test("quick-ask: an injected spawn function still receives only the policy environment (indirect wrapper)", async (t) => {
  const world = makeWorld(t);
  const { calls, spawnImpl } = recordingSpawn();
  await askProvider({ provider: "claude", question: "q", model: "haiku", cwd: world.cwd, sourceEnv: sourceEnv(world), spawn: spawnImpl, timeoutMs: 1_000 });
  assert.equal(calls.length, 1);
  assertPolicy(calls[0].options.env, world, { homeKey: "CLAUDE_CONFIG_DIR", label: "quick-ask injected spawn" });
});

// ---------------------------------------------------------------------------------------------------------------------------
// role-aptitude-invoke
// ---------------------------------------------------------------------------------------------------------------------------

const APTITUDE_ANSWER = { definitionPath: "src/compute-total.js", emptyArrayBehavior: "throws TypeError", citations: [{ path: "src/compute-total.js", line: 1 }] };

function seedAptitudeRun(homeDir, runId) {
  const { runDir, statePath, eventsPath, transcriptPath } = runPaths(homeDir, runId);
  mkdirSync(runDir, { recursive: true });
  writeFileSync(statePath, JSON.stringify({ runId, role: "Explorer", tokenUsage: { total: 5 } }));
  writeFileSync(eventsPath, "RAW-EVENT\n");
  writeFileSync(transcriptPath, `${JSON.stringify({ type: "run.transcript", data: { result: JSON.stringify({ structured: APTITUDE_ANSWER }) } })}\n`);
}
const COMPLETED = { state: "completed", tokenUsage: { total: 5 }, startedAt: "2026-10-19T00:00:00Z", completedAt: "2026-10-19T00:00:01Z" };

function filesContaining(root, needle) {
  const hits = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      else if (readFileSync(full, "utf8").includes(needle)) hits.push(full);
    }
  };
  walk(root);
  return hits;
}

for (const [adapterId, options] of [
  ["claude", { homeKey: "CLAUDE_CONFIG_DIR" }],
  ["codex", { homeKey: "CODEX_HOME" }],
  ["cursor", { own: [] }],
  ["opencode-go", { own: [] }]
]) {
  test(`role-aptitude-invoke ${adapterId}: the spawned child gets the canonical policy environment and no evidence file holds a canary`, async (t) => {
    const world = makeWorld(t);
    const homeDir = join(world.root, "kairo-home");
    mkdirSync(homeDir, { recursive: true });
    const workspace = materializeProbeWorkspace("explorer.find-symbol-v1");
    t.after(workspace.dispose);
    const bin = fakeBin(world, "aptitude-cli", { reply: "model output\n" });
    const adapter = createRunInvokeAdapter({
      homeDir, teamProviders: [adapterId],
      startRun: async (args) => {
        const child = args.spawnImpl(bin, [], { cwd: args.cwd, env: sourceEnv(world), stdio: ["ignore", "pipe", "pipe"] });
        child.stdout.on("data", () => {});
        await new Promise((resolve) => child.on("close", resolve));
        seedAptitudeRun(homeDir, "env-run");
        return { runId: "env-run", completion: Promise.resolve(COMPLETED) };
      }
    });
    const result = await adapter({
      probe: workspace.probe, workspaceRoot: workspace.workspaceRoot, identity: { adapterId, modelId: "offline" },
      limits: { absoluteTimeoutMs: 8_000, maxOutputBytes: 4_000 }
    });
    assert.equal(result.errorKind, null, result.error);
    assertPolicy(readDump(world, "aptitude-cli"), world, { ...options, label: `aptitude ${adapterId}` });
    assertNoCanary(result, "aptitude result");
    assert.deepEqual(filesContaining(homeDir, CANARY), [], "no transcript, event or state file may hold a canary");
  });
}

test("role-aptitude-invoke: a provider without an environment policy is refused, names only, before any run starts", async (t) => {
  const world = makeWorld(t);
  const homeDir = join(world.root, "kairo-home");
  mkdirSync(homeDir, { recursive: true });
  const workspace = materializeProbeWorkspace("explorer.find-symbol-v1");
  t.after(workspace.dispose);
  let started = 0;
  const adapter = createRunInvokeAdapter({ homeDir, teamProviders: ["mystery"], startRun: async () => { started++; return null; } });
  const failure = await adapter({
    probe: workspace.probe, workspaceRoot: workspace.workspaceRoot, identity: { adapterId: "mystery", modelId: "offline" },
    limits: { absoluteTimeoutMs: 1_000, maxOutputBytes: 1_000 }
  }).then(() => null, (error) => error);
  assert.ok(failure, "refused explicitly");
  assert.equal(started, 0);
  assertNoCanary(failure, "aptitude refusal");
});

// ---------------------------------------------------------------------------------------------------------------------------
// opencode CLI backend
// ---------------------------------------------------------------------------------------------------------------------------

test("opencode-cli: runOpencodeJson rebuilds a raw environment and strips OPENCODE_API_KEY (no authorization)", async (t) => {
  const world = makeWorld(t);
  fakeBin(world, "opencode", { reply: `${JSON.stringify({ type: "text", part: { text: "hi" } })}\n` });
  const result = await runOpencodeJson({ modelRef: "opencode-go/m", prompt: "p", cwd: world.cwd, env: sourceEnv(world), timeoutMs: 10_000 });
  assert.equal(result.status, 0);
  assertPolicy(readDump(world, "opencode"), world, { own: [], label: "opencode-cli" });
  assertNoCanary(result, "opencode-cli result");
});

test("opencode-cli: an injected spawn function receives only the policy environment (indirect wrapper)", async (t) => {
  const world = makeWorld(t);
  const { calls, spawnImpl } = recordingSpawn();
  await runOpencodeJson({ modelRef: "opencode-go/m", prompt: "p", cwd: world.cwd, env: sourceEnv(world), spawnImpl, timeoutMs: 1_000 });
  assertPolicy(calls[0].options.env, world, { own: [], label: "opencode-cli injected" });
});

// ---------------------------------------------------------------------------------------------------------------------------
// sandboxes (sandbox-exec wrappers)
// ---------------------------------------------------------------------------------------------------------------------------

const DARWIN = { platform: "darwin", access: async () => {}, realpath: async (path) => path };

test("codex-sandbox: the sandbox-exec wrapper child gets the canonical codex policy with the single resolved CODEX_HOME", async (t) => {
  const world = makeWorld(t);
  fakeBin(world, "sandbox-exec", { writeOutFile: true });
  const result = await runCodexSandboxedBootstrap({
    question: "q", snapshotRoot: world.cwd, codexHome: world.codexHome, sourceEnv: sourceEnv(world), deps: DARWIN, timeoutMs: 15_000
  });
  assert.equal(result.status, "answered", result.error ?? "");
  assertPolicy(readDump(world, "sandbox-exec"), world, { homeKey: "CODEX_HOME", label: "codex-sandbox" });
  assertNoCanary(result, "codex-sandbox result");
});

test("codex-sandbox: an injected spawn function receives only the policy environment (indirect wrapper)", async (t) => {
  const world = makeWorld(t);
  const calls = [];
  const spawn = (command, args, options) => {
    calls.push({ command, options });
    const child = new EventEmitter();
    child.stdin = { end() {} };
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setTimeout(() => child.emit("close", 0), 0);
    return child;
  };
  await runCodexSandboxedBootstrap({ question: "q", snapshotRoot: world.cwd, codexHome: world.codexHome, sourceEnv: sourceEnv(world), spawn, deps: DARWIN });
  assert.equal(calls.length, 1);
  assertPolicy(calls[0].options.env, world, { homeKey: "CODEX_HOME", label: "codex-sandbox injected" });
});

test("cursor-sandbox: the sandbox-exec wrapper child gets no CURSOR_API_KEY or any billing variable", async (t) => {
  const world = makeWorld(t);
  fakeBin(world, "sandbox-exec", { reply: JSON.stringify({ result: "answer" }) });
  const result = await runCursorSandboxedBootstrap({
    question: "q", snapshotRoot: world.cwd, sourceEnv: sourceEnv(world), deps: DARWIN, timeoutMs: 15_000
  });
  assert.equal(result.status, "answered", result.error ?? "");
  assertPolicy(readDump(world, "sandbox-exec"), world, { label: "cursor-sandbox" });
  assertNoCanary(result, "cursor-sandbox result");
});

test("cursor-sandbox: an injected spawn function receives only the policy environment (indirect wrapper)", async (t) => {
  const world = makeWorld(t);
  const calls = [];
  const spawn = (command, args, options) => {
    calls.push({ command, options });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.kill = () => {};
    setTimeout(() => { child.stdout.emit("data", JSON.stringify({ result: "answer" })); child.emit("close", 0); }, 0);
    return child;
  };
  await runCursorSandboxedBootstrap({ question: "q", snapshotRoot: world.cwd, sourceEnv: sourceEnv(world), spawn, deps: DARWIN });
  assertPolicy(calls[0].options.env, world, { label: "cursor-sandbox injected" });
});

// ---------------------------------------------------------------------------------------------------------------------------
// codex provider evidence
// ---------------------------------------------------------------------------------------------------------------------------

test("codex-provider-evidence: the verified env is the narrowed codex policy and never carries a billing variable", (t) => {
  const world = makeWorld(t);
  const env = buildVerifiedCodexEnv(sourceEnv(world), world.codexHome);
  assert.equal(Object.getPrototypeOf(env), null);
  for (const key of BILLING_CANARIES) assert.equal(key in env, false, `${key} in verified env`);
  assert.equal(env.CODEX_HOME, world.codexHome);
  assert.equal(UNEXPECTED in env, false);
  assert.equal("HTTPS_PROXY" in env, false, "the evidence launch stays stricter than the module baseline");
});

test("codex-provider-evidence: runBoundedCommand refuses a raw environment that holds billing variables and spawns nothing", async (t) => {
  const world = makeWorld(t);
  const bin = fakeBin(world, "codex");
  const failure = await runBoundedCommand(bin, ["--version"], { env: sourceEnv(world), cwd: world.cwd }).then(() => null, (error) => error);
  assert.ok(failure, "explicit refusal");
  assert.equal(existsSync(join(world.bin, "ran-codex")), false, "the process must not be created");
  assert.match(failure.message, /OPENAI_API_KEY/);
  assertNoCanary(failure, "runBoundedCommand refusal");
});

test("codex-provider-evidence: readCodexEffectiveConfig refuses a raw environment that holds billing variables and spawns nothing", async (t) => {
  const world = makeWorld(t);
  const bin = fakeBin(world, "codex");
  const failure = await readCodexEffectiveConfig({ executable: bin, env: sourceEnv(world), cwd: world.cwd, timeoutMs: 2_000 }).then(() => null, (error) => error);
  assert.ok(failure, "explicit refusal");
  assert.equal(existsSync(join(world.bin, "ran-codex")), false);
  assertNoCanary(failure, "readCodexEffectiveConfig refusal");
});

test("codex-provider-evidence: a verified environment launches the helper command with no billing variable", async (t) => {
  const world = makeWorld(t);
  const bin = fakeBin(world, "codex", { reply: "codex-cli 0.166.0\n" });
  const env = buildVerifiedCodexEnv(sourceEnv(world), world.codexHome);
  const out = await runBoundedCommand(bin, ["--version"], { env, cwd: world.cwd });
  assert.equal(out.code, 0);
  const seen = readDump(world, "codex");
  for (const key of BILLING_CANARIES) assert.equal(seen[key], undefined, `${key} leaked`);
  assert.equal(seen.CODEX_HOME, world.codexHome);
});

// ---------------------------------------------------------------------------------------------------------------------------
// provider-connections runner and allowlist
// ---------------------------------------------------------------------------------------------------------------------------

const CONNECTION_BINARIES = [["codex", "codex"], ["claude", "claude"], ["cursor-agent", "cursor-agent"], ["opencode", "opencode"]];

for (const interactive of [false, true]) {
  test(`provider-connections runner (${interactive ? "interactive login" : "status"}): no API credential reaches any vendor CLI`, async (t) => {
    const world = makeWorld(t);
    for (const [name] of CONNECTION_BINARIES) fakeBin(world, name);
    const runner = createSpawnRunner({ env: sourceEnv(world) });
    for (const [name, binary] of CONNECTION_BINARIES) {
      const outcome = await execute(runner, [binary, interactive ? "login" : "--version"], { interactive, timeoutMs: 10_000 });
      assert.equal(outcome.kind, "exit", `${name}: ${outcome.kind}`);
      assert.equal(outcome.code, 0);
      const homeKey = name === "codex" ? "CODEX_HOME" : name === "claude" ? "CLAUDE_CONFIG_DIR" : null;
      assertPolicy(readDump(world, name), world, { homeKey, label: `connections ${name} ${interactive ? "login" : "status"}` });
      assertNoCanary(outcome, `connections ${name}`);
    }
  });
}

test("provider-connections runner: a desktop session keeps the display variables an interactive browser login needs", async (t) => {
  const world = makeWorld(t);
  fakeBin(world, "claude");
  const runner = createSpawnRunner({ env: sourceEnv(world, { DISPLAY: ":0", BROWSER: "xdg-open" }) });
  await execute(runner, ["claude", "auth", "login", "--claudeai"], { interactive: true, timeoutMs: 10_000 });
  const seen = readDump(world, "claude");
  assert.equal(seen.DISPLAY, ":0");
  assert.equal(seen.BROWSER, "xdg-open");
  assert.equal(seen.ANTHROPIC_API_KEY, undefined);
});

test("provider-connections runner: a valid environment without API keys works", async (t) => {
  const world = makeWorld(t);
  fakeBin(world, "codex", { reply: "Logged in using ChatGPT\n" });
  const runner = createSpawnRunner({ env: cleanSourceEnv(world) });
  const outcome = await execute(runner, ["codex", "login", "status"], { timeoutMs: 10_000 });
  assert.equal(outcome.kind, "exit");
  assert.match(outcome.stdout, /ChatGPT/);
  assertPolicy(readDump(world, "codex"), world, { homeKey: "CODEX_HOME", label: "connections clean" });
});

test("provider-connections runner: a binary with no environment policy is refused and nothing is spawned", async () => {
  const calls = [];
  const runner = createSpawnRunner({ env: { PATH: "/usr/bin" }, spawn: (...args) => { calls.push(args); throw new Error("must not spawn"); } });
  const outcome = await execute(runner, ["rm", "-rf", "/"], { timeoutMs: 1_000 });
  assert.equal(outcome.kind, "error");
  assert.equal(calls.length, 0);
});

test("provider-connections allowlist and sanitizeEnv delegate to the canonical module, no second list", () => {
  assert.equal(SECRET_ENV_KEYS, BILLING_ENV_KEYS, "SECRET_ENV_KEYS is the module set itself");
  const clean = sanitizeEnv({ PATH: "/bin", OPENAI_BASE_URL: "x", ANTHROPIC_BASE_URL: "x", CLAUDE_CODE_USE_BEDROCK: "1", AZURE_OPENAI_ENDPOINT: "x", KEEP: "1" });
  assert.deepEqual(clean, { PATH: "/bin", KEEP: "1" });
});

// ---------------------------------------------------------------------------------------------------------------------------
// kairobench (generic denylist mode, reasoned): runs in a child node process so process.env is never touched here
// ---------------------------------------------------------------------------------------------------------------------------

test("kairobench-runner: a verification command runs in denylist mode, so billing variables never reach it", (t) => {
  const world = makeWorld(t);
  const dumpFile = join(world.root, "bench-env.txt");
  const moduleUrl = new URL("../src/global/intelligence/kairobench-runner.js", import.meta.url).href;
  const script = `
    import { runKairoBenchTask } from ${JSON.stringify(moduleUrl)};
    const task = { id: "env", category: "c", prompt: "p", verify: async (io) => {
      await io.run("/bin/sh", ["-c", "/usr/bin/env > " + ${JSON.stringify(dumpFile)}]);
      return true;
    } };
    const res = await runKairoBenchTask(task, { adapterId: "x", model: "m", runTask: async () => ({}) });
    process.stdout.write(JSON.stringify({ success: res.success }));
  `;
  const secrets = Object.fromEntries(["CLAUDE_CODE_OAUTH_TOKEN", "GH_TOKEN", "GITHUB_TOKEN", "NPM_TOKEN", "AWS_SECRET_ACCESS_KEY", "SSH_AUTH_SOCK", "SSH_AGENT_PID"]
    .map((key) => [key, canaryValue(key)]));
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], { env: sourceEnv(world, secrets), encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout).success, true);
  const seen = {};
  for (const line of readFileSync(dumpFile, "utf8").split("\n")) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (match) seen[match[1]] = match[2];
  }
  for (const key of BILLING_CANARIES) assert.equal(seen[key], undefined, `${key} leaked into the benchmark command`);
  assert.equal(seen.HOME, world.home);
  assert.equal(seen[UNEXPECTED], "inherited", "denylist mode keeps non-billing variables on purpose");
  // A command chosen by the task is untrusted input: no secret that is not billing reaches it either, and nothing is kept.
  for (const key of ["CLAUDE_CODE_OAUTH_TOKEN", "GH_TOKEN", "GITHUB_TOKEN", "NPM_TOKEN", "AWS_SECRET_ACCESS_KEY", "SSH_AUTH_SOCK", "SSH_AGENT_PID"]) {
    assert.equal(seen[key], undefined, `${key} leaked into the benchmark command`);
  }
  assertNoCanary({ stdout: run.stdout, stderr: run.stderr }, "kairobench output");
});

after(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});
