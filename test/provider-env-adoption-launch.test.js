import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { runTeamExecCli } from "../src/global/team/team-exec.js";
import { superviseChild } from "../src/global/team/exec-lifecycle.js";
import { startRun } from "../src/global/runtime/run-manager.js";
import { verifyClaudeSubscriptionAuth } from "../src/global/runtime/execution-adapters/claude.js";
import { installRouter } from "../src/global/team/setup-bootstrap.js";
import { runContinue } from "../src/global/session/continue.js";
import { verifyCodexWriteSandbox } from "../src/global/runtime/codex-write-containment.js";
import { resolveExecutionAdapter } from "../src/global/runtime/execution-adapters/index.js";
import cursor from "../src/global/runtime/execution-adapters/cursor.js";
import opencode from "../src/global/runtime/execution-adapters/opencode.js";
import gemini from "../src/global/runtime/execution-adapters/gemini.js";
import pi from "../src/global/runtime/execution-adapters/pi.js";
import claude from "../src/global/runtime/execution-adapters/claude.js";
import codex from "../src/global/runtime/execution-adapters/codex.js";
import { BILLING_ENV_KEYS } from "../src/global/runtime/provider-env.js";

// P1-C step 2, group 1: every launch and exec path starts its provider process through the canonical provider environment
// policy, at the point where the process is created. Fake binaries on PATH dump the environment they really received.

const CANARY = "canary-secret-5d2e8b04-DO-NOT-LOG";
const BILLING_FAMILIES = Object.freeze([
  "OPENAI_API_KEY", "OPENAI_BASE_URL", "OPENAI_ORG_ID", "OPENAI_PROJECT", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN",
  "AZURE_OPENAI_API_KEY", "AZURE_OPENAI_ENDPOINT", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY", "GEMINI_API_KEY", "GOOGLE_API_KEY",
  "GOOGLE_GENERATIVE_AI_API_KEY", "OPENROUTER_API_KEY", "CURSOR_API_KEY", "CURSOR_API_ENDPOINT", "OPENCODE_API_KEY"
]);
// The provider's own key that survives with no authorization (see provider-env.js). cursor, pi and gemini keys are billing
// credentials that need an explicit authorization no call site gives, so they never reach a child; opencode is the same: its one key
// serves the Go plan and Zen, so it needs an authorization that names the tier and no call site gives one.
const OWN_KEYS = Object.freeze({
  claude: [], codex: [], cursor: [], opencode: [], pi: [], gemini: []
});
const BINARY = { claude: "claude", codex: "codex", cursor: "cursor-agent", opencode: "opencode", pi: "pi", gemini: "gemini" };
const chatgptStore = { auth_mode: "chatgpt", OPENAI_API_KEY: null, tokens: { access_token: "a-token", refresh_token: "r-token" } };
const canaryValue = (key) => `${CANARY}:${key}`;

async function fixture(t, { store = chatgptStore } = {}) {
  const root = await mkdtemp(join(tmpdir(), "provider-env-launch-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  // TMPDIR is a controlled temporary directory of its own: the Codex launch refuses one that is the work directory (root) or inside it.
  const tmp = await mkdtemp(join(tmpdir(), "provider-env-launch-tmp-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const home = join(root, "home"), codexHome = join(root, "codex-home"), bin = join(root, "bin"), claudeConfig = join(root, "claude-config"), dumps = join(root, "dumps");
  await Promise.all([home, codexHome, bin, claudeConfig, dumps].map((dir) => mkdir(dir, { recursive: true })));
  if (store) await writeFile(join(codexHome, "auth.json"), JSON.stringify(store));
  // Billing (L8): a Codex launch validates its model against Kairo's account catalog (here under the scratch HOME) and kairo continue
  // resolves the session model from the Claude settings of the scratch Claude config dir.
  await mkdir(join(home, ".harness"), { recursive: true });
  await writeFile(join(home, ".harness", "codex-models-last-good.json"), JSON.stringify({ savedAt: Date.now(), models: [{ id: "gpt-6.2-sol", isDefault: true, hidden: false }] }));
  await writeFile(join(claudeConfig, "settings.json"), JSON.stringify({ model: "sonnet" }));
  // The dump path is baked into the script: the launch environment is the only thing the child may use.
  const script = (name) => `#!/bin/sh\n${name === "pi" ? 'if [ "$1" = "--help" ]; then echo "--mode --no-session"; exit 0; fi\n' : ""}${JSON.stringify(process.execPath)} -e 'require("fs").writeFileSync(process.argv[1], JSON.stringify(process.env))' ${JSON.stringify(join(dumps, `${name}.json`))}\necho '{"type":"result","result":"ok"}'\n`;
  for (const name of Object.values(BINARY)) { await writeFile(join(bin, name), script(name)); await chmod(join(bin, name), 0o755); }
  const errors = [], output = [];
  const env = {
    PATH: `${bin}:${process.env.PATH}`, HOME: home, CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: claudeConfig, TMPDIR: tmp,
    XDG_CONFIG_HOME: join(home, ".config"), HTTPS_PROXY: "http://proxy.invalid:3128", NO_PROXY: "localhost", LANG: "C",
    SSL_CERT_FILE: join(root, "ca.pem"), NODE_EXTRA_CA_CERTS: join(root, "extra-ca.pem"),
    UNEXPECTED_INHERITED_VAR: "should-not-be-inherited",
    CLAUDE_CODE_OAUTH_TOKEN: canaryValue("CLAUDE_CODE_OAUTH_TOKEN"),
    ...Object.fromEntries(BILLING_FAMILIES.map((key) => [key, canaryValue(key)]))
  };
  const deps = {
    homeDir: root, resolveRoot: async () => root, env, stdin: Readable.from(["task\n"]),
    stdout: { write: (x) => output.push(String(x)) }, stderr: { write: (x) => errors.push(String(x)) },
    isModelExecutable: async () => true, readCatalogs: async () => []
  };
  return { root, home, codexHome, claudeConfig, bin, dumps, env, deps, errors, output };
}
const readDump = async (f, provider) => JSON.parse(await readFile(join(f.dumps, `${BINARY[provider]}.json`), "utf8"));
const exists = (path) => stat(path).then(() => true, () => false);
async function walk(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await walk(full)); else out.push(full);
  }
  return out;
}
// The canary must not appear in output, errors, ledgers, traces or any file the launch wrote (the dumps and the auth store are the fixture).
async function assertNoCanary(f, extra = []) {
  const text = [f.errors.join(""), f.output.join(""), ...extra];
  for (const file of await walk(f.root)) {
    if (file.startsWith(f.dumps) || file.endsWith("auth.json") || file.startsWith(f.bin)) continue;
    text.push(await readFile(file, "utf8"));
  }
  assert.ok(!text.join("\n").includes(CANARY), "canary secret leaked into output, errors, ledger, trace or a written file");
}
function assertProviderEnvShape(env, provider, f) {
  for (const key of BILLING_FAMILIES) {
    if (OWN_KEYS[provider].includes(key)) assert.equal(env[key], canaryValue(key), `${provider} must keep its own documented ${key}`);
    else assert.equal(env[key], undefined, `${key} reached the ${provider} child`);
  }
  assert.equal(env.UNEXPECTED_INHERITED_VAR, undefined, `an unexpected inherited variable reached the ${provider} child`);
  // The subscription token of `claude setup-token` is Claude's own login, not billing: kept for claude only.
  if (provider === "claude") assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, canaryValue("CLAUDE_CODE_OAUTH_TOKEN"));
  else assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined, `CLAUDE_CODE_OAUTH_TOKEN reached the ${provider} child`);
  assert.equal(env.HOME, f.home);
  assert.ok(env.PATH.includes(f.bin));
  assert.equal(env.HTTPS_PROXY, "http://proxy.invalid:3128");
  assert.equal(env.NO_PROXY, "localhost");
  assert.equal(env.SSL_CERT_FILE, join(f.root, "ca.pem"));
  assert.equal(env.NODE_EXTRA_CA_CERTS, join(f.root, "extra-ca.pem"));
  assert.equal(env.XDG_CONFIG_HOME, join(f.home, ".config"));
  if (provider === "codex") assert.equal(env.CODEX_HOME, f.codexHome);
  if (provider === "claude") assert.equal(env.CLAUDE_CONFIG_DIR, f.claudeConfig);
}

// 1. kairo team exec end to end, every provider.
for (const provider of Object.keys(BINARY)) {
  test(`team exec ${provider}: billing keys never reach the child (the opencode key included), login variables do, nothing leaks`, async (t) => {
    const f = await fixture(t);
    assert.equal(await runTeamExecCli({ provider, model: provider === "claude" ? "claude-sonnet-5-5" : "model-x", cwd: f.root }, f.deps), 0, f.errors.join(""));
    assertProviderEnvShape(await readDump(f, provider), provider, f);
    await assertNoCanary(f);
  });
}

test("team exec codex with a valid env without any API key still launches", async (t) => {
  const f = await fixture(t);
  for (const key of BILLING_FAMILIES) delete f.env[key];
  assert.equal(await runTeamExecCli({ provider: "codex", model: "gpt-test", cwd: f.root }, f.deps), 0, f.errors.join(""));
  const env = await readDump(f, "codex");
  assert.equal(env.CODEX_HOME, f.codexHome);
  assert.equal(env.UNEXPECTED_INHERITED_VAR, undefined);
});

test("team exec codex with an API-key auth store refuses explicitly, names no value, and spawns nothing", async (t) => {
  const f = await fixture(t, { store: { auth_mode: "apikey", OPENAI_API_KEY: canaryValue("store"), tokens: null } });
  const code = await runTeamExecCli({ provider: "codex", model: "gpt-test", cwd: f.root }, f.deps);
  assert.notEqual(code, 0);
  assert.equal(await exists(join(f.dumps, "codex.json")), false, "the provider was launched");
  assert.match(f.errors.join(""), /no API-key fallback/);
  await assertNoCanary(f);
});

test("team exec hands the real spawn a policy environment: a spawn double sees no billing variable", async (t) => {
  const f = await fixture(t);
  const seen = [];
  const deps = { ...f.deps, spawn: (_command, _args, options) => { seen.push(options.env); return fakeChild(0); } };
  assert.equal(await runTeamExecCli({ provider: "codex", model: "m", cwd: f.root }, deps), 0, f.errors.join(""));
  assert.equal(seen.length, 1);
  for (const key of BILLING_FAMILIES) assert.equal(seen[0][key], undefined, key);
  assert.equal(seen[0].UNEXPECTED_INHERITED_VAR, undefined);
});

function fakeChild(code) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.pid = 4242;
  child.kill = () => child.emit("close", 130);
  setImmediate(() => child.emit("close", code));
  return child;
}

// 2. superviseChild is the indirect spawn boundary of team exec: a raw env, a missing provider and a billing extra all fail closed.
test("superviseChild strips a billing canary from a raw env at the spawn boundary (real process)", async (t) => {
  const f = await fixture(t);
  const raw = { ...f.env };
  const result = await superviseChild({ spawn: (await import("node:child_process")).spawn, provider: "claude", command: join(f.bin, "claude"), args: [],
    spawnOptions: { cwd: f.root, env: raw, shell: false, stdio: ["ignore", "pipe", "pipe"] }, timeoutMs: 0, graceMs: 50 });
  assert.equal(result.code, 0);
  assertProviderEnvShape(await readDump(f, "claude"), "claude", f);
  assert.equal(raw.ANTHROPIC_API_KEY, canaryValue("ANTHROPIC_API_KEY"), "the caller's env object must not be mutated");
});

test("superviseChild strips cursor's own key too: it needs an explicit authorization no call site gives", async (t) => {
  const f = await fixture(t);
  const { spawn } = await import("node:child_process");
  await superviseChild({ spawn, provider: "cursor", command: join(f.bin, "cursor-agent"), args: [],
    spawnOptions: { cwd: f.root, env: { ...f.env }, shell: false, stdio: ["ignore", "pipe", "pipe"] }, timeoutMs: 0, graceMs: 50 });
  assertProviderEnvShape(await readDump(f, "cursor"), "cursor", f);
});

test("superviseChild without a provider refuses explicitly and spawns nothing", async (t) => {
  const f = await fixture(t);
  let spawned = 0;
  await assert.rejects(
    superviseChild({ spawn: () => { spawned += 1; return fakeChild(0); }, command: "claude", args: [],
      spawnOptions: { cwd: f.root, env: { ...f.env }, stdio: ["ignore", "pipe", "pipe"] }, timeoutMs: 0, graceMs: 50 }),
    (error) => { assert.ok(!String(error.message).includes(CANARY)); return true; }
  );
  assert.equal(spawned, 0);
});

test("superviseChild refuses an extra environment that names a billing variable: names only, nothing spawned", async (t) => {
  const f = await fixture(t);
  let spawned = 0;
  await assert.rejects(
    superviseChild({ spawn: () => { spawned += 1; return fakeChild(0); }, provider: "codex", extraEnv: { OPENAI_API_KEY: canaryValue("extra") }, command: "codex", args: [],
      spawnOptions: { cwd: f.root, env: { ...f.env }, stdio: ["ignore", "pipe", "pipe"] }, timeoutMs: 0, graceMs: 50 }),
    (error) => { assert.match(error.message, /OPENAI_API_KEY/); assert.ok(!error.message.includes(CANARY)); return true; }
  );
  assert.equal(spawned, 0);
});

// 3. Adapters build the launch environment themselves, from the env they are given (not process.env).
for (const [id, adapter] of Object.entries({ cursor, opencode, gemini, pi, claude, codex })) {
  test(`${id} adapter buildLaunch honors the supplied env through the policy`, async (t) => {
    const f = await fixture(t);
    const launch = adapter.buildLaunch({ task: "t", cwd: f.root, model: id === "claude" ? "claude-sonnet-5-5" : id === "codex" ? "gpt-6.2-sol" : "m", env: f.env });
    assertProviderEnvShape(launch.env, id, f);
    assert.equal(f.env.OPENAI_API_KEY, canaryValue("OPENAI_API_KEY"), "the caller's env object must not be mutated");
  });
}

// 4. run-manager / run-supervisor: the adapter env is rebuilt at the process boundary even when an adapter hands back a raw env.
test("run supervisor strips billing variables from a raw adapter launch env at the spawn", async (t) => {
  const f = await fixture(t);
  const homeDir = join(f.root, "kairo-home");
  await mkdir(homeDir, { recursive: true });
  const captured = [];
  const base = resolveExecutionAdapter("claude");
  const rawAdapter = { ...base, availability: () => ({ available: true, compatible: true, launchable: true, reason: null }), preflight: async () => ({ ok: true }),
    buildLaunch: () => ({ command: "claude", args: ["x"], cwd: f.root, env: { ...f.env } }) };
  const { completion } = await startRun({ homeDir, agentId: "claude", task: "t", cwd: f.root, cliVersion: "0.0.0", resolveAdapterImpl: () => rawAdapter,
    spawnImpl: (command, args, options) => { captured.push(options.env); return fakeChild(0); } });
  await completion;
  assert.equal(captured.length, 1);
  for (const key of BILLING_FAMILIES) assert.equal(captured[0][key], undefined, key);
  assert.equal(captured[0].HOME, f.home);
  assert.equal(captured[0].UNEXPECTED_INHERITED_VAR, undefined);
  await assertNoCanary(f);
});

test("run supervisor refuses an adapter whose id is not a known provider and spawns nothing", async (t) => {
  const f = await fixture(t);
  const homeDir = join(f.root, "kairo-home");
  await mkdir(homeDir, { recursive: true });
  let spawned = 0;
  const base = resolveExecutionAdapter("claude");
  const unknown = { ...base, id: "mystery-cli", availability: () => ({ available: true, compatible: true, launchable: true, reason: null }), preflight: async () => ({ ok: true }), buildLaunch: () => ({ command: "claude", args: [], cwd: f.root, env: { ...f.env } }) };
  const { completion } = await startRun({ homeDir, agentId: "claude", task: "t", cwd: f.root, cliVersion: "0.0.0", resolveAdapterImpl: () => unknown,
    spawnImpl: () => { spawned += 1; return fakeChild(0); } });
  await completion.then(() => assert.fail("expected a refusal"), (error) => assert.ok(!String(error.message).includes(CANARY)));
  assert.equal(spawned, 0);
});

// run-manager launches through process.env by default (the detached supervisor inherits it): drive it in a child process that
// really holds the canaries, so this test never touches its own process.env.
const MODULE = (path) => pathToFileURL(join(process.cwd(), path)).href;
const CHILD_SCRIPT = `
import { startRun } from ${JSON.stringify(MODULE("src/global/runtime/run-manager.js"))};
import { resolveExecutionAdapter } from ${JSON.stringify(MODULE("src/global/runtime/execution-adapters/index.js"))};
const [agentId, homeDir, cwd] = process.argv.slice(1);
const adapter = { ...resolveExecutionAdapter(agentId), preflight: async () => ({ ok: true }) };
// Claude needs an explicit included model: billing (slice 1) refuses a launch that would inherit the host default.
const { completion } = await startRun({ homeDir, agentId, task: "t", cwd, ...(agentId === "claude" ? { model: "claude-sonnet-5-5" } : {}), cliVersion: "0.0.0", resolveAdapterImpl: () => adapter });
const final = await completion;
process.stdout.write(JSON.stringify({ state: final.state, exitCode: final.exitCode }));
`;
for (const provider of ["claude", "codex", "cursor", "opencode", "pi"]) {
  test(`run-manager ${provider} launch with process.env canaries: policy applied at the real spawn`, async (t) => {
    const f = await fixture(t);
    const homeDir = join(f.root, "kairo-home");
    await mkdir(homeDir, { recursive: true });
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", CHILD_SCRIPT, "--", provider, homeDir, f.root], { env: f.env, encoding: "utf8", timeout: 60_000, cwd: process.cwd() });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(JSON.parse(run.stdout).state, "completed", run.stderr);
    assertProviderEnvShape(await readDump(f, provider), provider, f);
    await assertNoCanary(f, [run.stdout, run.stderr]);
  });
}

// 5. kairo continue: the interactive host session is created without any billing variable and without secrets that are not its own.
async function continueFixture(t, host) {
  const f = await fixture(t);
  let seen = null;
  await mkdir(join(f.root, "odd", "tasks"), { recursive: true });
  await writeFile(join(f.root, "odd", "tasks", "demo.md"), "# Demo\nBranch: `feat/demo`\n\n## Tasks\n- [ ] T1 first\n");
  const env = { ...f.env, EDITOR: "vim", GH_TOKEN: canaryValue("GH_TOKEN"), NPM_TOKEN: canaryValue("NPM_TOKEN"), AWS_SECRET_ACCESS_KEY: canaryValue("AWS"),
    GITHUB_TOKEN: canaryValue("GITHUB_TOKEN"), SSH_AUTH_SOCK: join(f.root, "agent.sock"), SSH_AGENT_PID: "4242" };
  const deps = { homeDir: f.root, env, now: () => new Date(), isTTY: true, stdout: () => {}, stderr: (x) => f.errors.push(x),
    git: (args) => (args[0] === "rev-parse" && args[1] === "--show-toplevel" ? f.root : args[0] === "rev-parse" && args[1] === "--abbrev-ref" ? "feat/demo" : (() => { throw new Error("git"); })()),
    engram: () => ({ status: 0 }),
    spawn: (command, args, options) => { seen = { command, options }; return { status: 0 }; } };
  assert.equal(runContinue({ host, cwd: f.root }, deps), 0, f.errors.join(""));
  assert.ok(seen, "the host was not launched");
  return { f, seen, env };
}

test("kairo continue launches the host session without billing variables (user shell variables kept)", async (t) => {
  const { f, seen } = await continueFixture(t, "claude");
  for (const key of BILLING_FAMILIES) assert.equal(seen.options.env[key], undefined, key);
  assert.equal(seen.options.env.EDITOR, "vim");
  assert.equal(seen.options.env.HOME, f.home);
  assert.equal(seen.options.stdio, "inherit");
  assert.ok(!f.errors.join("").includes(CANARY));
});

test("kairo continue host claude: the subscription token and the ssh agent are kept, other secrets are stripped", async (t) => {
  const { f, seen, env } = await continueFixture(t, "claude");
  assert.equal(seen.options.env.CLAUDE_CODE_OAUTH_TOKEN, canaryValue("CLAUDE_CODE_OAUTH_TOKEN"), "a Claude host session may be authenticated by it");
  assert.equal(seen.options.env.SSH_AUTH_SOCK, env.SSH_AUTH_SOCK);
  assert.equal(seen.options.env.SSH_AGENT_PID, "4242");
  for (const key of ["GH_TOKEN", "GITHUB_TOKEN", "NPM_TOKEN", "AWS_SECRET_ACCESS_KEY"]) assert.equal(seen.options.env[key], undefined, key);
  assert.ok(!f.errors.join("").includes(CANARY));
});

test("kairo continue host codex: the Claude subscription token never reaches it, the ssh agent is kept", async (t) => {
  const { f, seen, env } = await continueFixture(t, "codex");
  assert.equal(seen.command, "codex");
  assert.equal(seen.options.env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
  assert.equal(seen.options.env.SSH_AUTH_SOCK, env.SSH_AUTH_SOCK);
  for (const key of ["GH_TOKEN", "GITHUB_TOKEN", "NPM_TOKEN", "AWS_SECRET_ACCESS_KEY"]) assert.equal(seen.options.env[key], undefined, key);
  assert.ok(!f.errors.join("").includes(CANARY));
});

// 6. codex write containment canaries run `codex sandbox` with the policy environment.
test("codex write-containment canary launches codex without billing variables", async (t) => {
  const f = await fixture(t);
  const seen = [];
  const work = join(f.root, "work"); await mkdir(work, { recursive: true });
  await assert.rejects(verifyCodexWriteSandbox({ cwd: work, platform: "darwin", homeDir: f.home, env: f.env,
    spawnImpl: (_command, _args, options) => { seen.push(options.env); return { status: 1, stdout: "", error: null, signal: null }; } }));
  assert.ok(seen.length >= 1, "the canary never reached the spawn boundary");
  for (const key of BILLING_FAMILIES) assert.equal(seen[0][key], undefined, key);
  assert.equal(seen[0].UNEXPECTED_INHERITED_VAR, undefined);
});

// 6b. The Claude auth-status check runs `claude auth status` with provider claude and kind auth-status.
test("claude auth check hands runBoundedProcess a claude auth-status env: subscription token kept, billing and unexpected variables gone", async (t) => {
  const f = await fixture(t);
  let seen = null;
  const runProcess = async (spec) => {
    seen = spec;
    return { status: 0, signal: null, timedOut: false, stdout: JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "max" }), stderr: "" };
  };
  const auth = await verifyClaudeSubscriptionAuth({ env: f.env, runProcess });
  assert.equal(auth.mode, "subscription");
  assert.deepEqual(seen.args, ["auth", "status"]);
  assert.equal(seen.provider, "claude");
  assert.equal(seen.kind, "auth-status");
  assertProviderEnvShape(seen.env, "claude", f);
});

// 7. kairo setup installs the router plugin through the claude CLI: a plugin-management command, billing variables removed.
test("kairo setup router install runs claude without billing variables (user git and proxy variables kept)", async (t) => {
  const f = await fixture(t);
  const env = { ...f.env, GIT_SSH_COMMAND: "ssh -F /dev/null", SSH_AUTH_SOCK: join(f.root, "agent.sock"), GH_TOKEN: canaryValue("GH_TOKEN"), NPM_TOKEN: canaryValue("NPM_TOKEN") };
  assert.equal(await installRouter({ homeDir: f.home, cwd: f.root, env }), "installed");
  const seen = await readDump(f, "claude");
  for (const key of BILLING_FAMILIES) assert.equal(seen[key], undefined, key);
  // plugin management is not a model run: the Claude subscription token and unrelated secrets stay out, the ssh agent is explicit
  for (const key of ["CLAUDE_CODE_OAUTH_TOKEN", "GH_TOKEN", "NPM_TOKEN"]) assert.equal(seen[key], undefined, key);
  assert.equal(seen.GIT_SSH_COMMAND, "ssh -F /dev/null");
  assert.equal(seen.SSH_AUTH_SOCK, join(f.root, "agent.sock"));
  assert.equal(seen.HTTPS_PROXY, "http://proxy.invalid:3128");
  assert.equal(env.ANTHROPIC_API_KEY, canaryValue("ANTHROPIC_API_KEY"), "the caller's env object must not be mutated");
});

test("every billing family key is covered by this test's canary list", () => {
  for (const key of BILLING_ENV_KEYS) assert.ok(BILLING_FAMILIES.includes(key) || key.startsWith("OPENAI_") || key.startsWith("AZURE_"), `${key} has no canary here`);
});
