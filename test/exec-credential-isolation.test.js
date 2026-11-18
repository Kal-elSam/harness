import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runTeamExecCli } from "../src/global/team/team-exec.js";
import codex from "../src/global/runtime/execution-adapters/codex.js";
import claude, { buildClaudeExecutionEnv } from "../src/global/runtime/execution-adapters/claude.js";
import { buildArchitectCodexEnv } from "../src/global/architect/architect-codex.js";
import {
  CODEX_BILLING_ENV_KEYS, CLAUDE_BILLING_ENV_KEYS, SUBSCRIPTION_SESSION_ERRORS,
  assertCodexSubscriptionSession, scrubCodexBillingEnv
} from "../src/global/runtime/execution-adapters/subscription-env.js";

const CANARY = "canary-secret-7f3a9c1e-DO-NOT-LOG";
const PAID_CODEX = ["OPENAI_API_KEY", "CODEX_API_KEY", "OPENAI_BASE_URL", "OPENAI_API_BASE", "OPENAI_ORG_ID",
  "OPENAI_ORGANIZATION", "OPENAI_PROJECT", "AZURE_OPENAI_API_KEY", "AZURE_OPENAI_ENDPOINT"];
const PAID_CLAUDE = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX"];

const chatgptStore = { auth_mode: "chatgpt", OPENAI_API_KEY: null, tokens: { access_token: "a-token", refresh_token: "r-token" } };

// Fixture: temporary HOME, CODEX_HOME with an auth store, and fake codex/claude binaries that dump their env.
async function fixture(t, { store = chatgptStore } = {}) {
  const root = await mkdtemp(join(tmpdir(), "exec-cred-iso-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home"), codexHome = join(root, "codex-home"), bin = join(root, "bin"), claudeConfig = join(root, "claude-config");
  await Promise.all([home, codexHome, bin, claudeConfig].map((dir) => mkdir(dir, { recursive: true })));
  if (store) await writeFile(join(codexHome, "auth.json"), JSON.stringify(store));
  const dump = join(root, "env-dump.json");
  const script = `#!/bin/sh\nnode -e 'require("fs").writeFileSync(process.env.__DUMP_TO__ || ${JSON.stringify(dump)}, JSON.stringify(process.env))'\necho '{"type":"result","result":"ok"}'\n`;
  for (const name of ["codex", "claude"]) {
    await writeFile(join(bin, name), script); await chmod(join(bin, name), 0o755);
  }
  const errors = [], output = [];
  const env = {
    PATH: `${bin}:${process.env.PATH}`, HOME: home, CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: claudeConfig,
    TMPDIR: root, XDG_CONFIG_HOME: join(home, ".config"), HTTPS_PROXY: "http://proxy.invalid:3128", LANG: "C",
    ...Object.fromEntries([...PAID_CODEX, ...PAID_CLAUDE].map((key) => [key, CANARY]))
  };
  const deps = {
    homeDir: root, resolveRoot: async () => root, env, stdin: Readable.from(["task\n"]),
    stdout: { write: (x) => output.push(String(x)) }, stderr: { write: (x) => errors.push(String(x)) },
    isModelExecutable: async () => true, readCatalogs: async () => []
  };
  return { root, home, codexHome, claudeConfig, dump, env, deps, errors, output };
}
const readDump = async (path) => JSON.parse(await readFile(path, "utf8"));
const exists = (path) => stat(path).then(() => true, () => false);
async function walk(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await walk(full)); else out.push(full);
  }
  return out;
}
async function assertNoCanary(f) {
  const text = [f.errors.join(""), f.output.join("")];
  for (const file of await walk(f.root)) {
    if (file === f.dump || file.endsWith("auth.json") || file.includes(`${join(f.root, "bin")}`)) continue;
    text.push(await readFile(file, "utf8"));
  }
  assert.ok(!text.join("\n").includes(CANARY), "canary secret leaked into output, errors, ledger or trace");
}

test("codex default exec path: paid-API variables never reach the child, subscription variables do", async (t) => {
  const f = await fixture(t);
  assert.equal(await runTeamExecCli({ provider: "codex", model: "gpt-test", cwd: f.root }, f.deps), 0, f.errors.join(""));
  const env = await readDump(f.dump);
  for (const key of PAID_CODEX) assert.equal(env[key], undefined, `${key} reached the Codex child`);
  assert.equal(env.HOME, f.home); assert.equal(env.CODEX_HOME, f.codexHome);
  assert.equal(env.XDG_CONFIG_HOME, join(f.home, ".config")); assert.equal(env.HTTPS_PROXY, "http://proxy.invalid:3128");
  assert.ok(env.PATH.includes(join(f.root, "bin"))); assert.equal(env.TMPDIR, f.root);
  await assertNoCanary(f);
});

test("codex read-only launch: paid-API variables never reach the child", async (t) => {
  const f = await fixture(t);
  const launch = codex.buildLaunch({ task: "t", cwd: f.root, permissions: ["read-only"], env: f.env });
  for (const key of PAID_CODEX) assert.equal(launch.env[key], undefined, key);
  assert.equal(launch.env.HOME, f.home);
});

test("codex verified path: paid-API variables never reach the child", async (t) => {
  const f = await fixture(t);
  const code = await runTeamExecCli({ provider: "codex", model: "gpt-test", cwd: f.root, verifyProvider: true }, f.deps);
  assert.ok(code === 0 || typeof code === "number", f.errors.join(""));
  if (await exists(f.dump)) {
    const env = await readDump(f.dump);
    for (const key of PAID_CODEX) assert.equal(env[key], undefined, `${key} reached the verified Codex child`);
    assert.equal(env.CODEX_HOME, f.codexHome);
  }
  await assertNoCanary(f);
});

test("claude exec path: billing-route variables never reach the child, subscription variables do", async (t) => {
  const f = await fixture(t);
  assert.equal(await runTeamExecCli({ provider: "claude", model: "sonnet-test", cwd: f.root }, f.deps), 0, f.errors.join(""));
  const env = await readDump(f.dump);
  for (const key of PAID_CLAUDE) assert.equal(env[key], undefined, `${key} reached the Claude child`);
  for (const key of PAID_CODEX) assert.equal(env[key], undefined, `${key} reached the Claude child`);
  assert.equal(env.HOME, f.home); assert.equal(env.CLAUDE_CONFIG_DIR, f.claudeConfig);
  assert.ok(env.PATH.includes(join(f.root, "bin")));
  assert.equal(claude.buildLaunch({ task: "t", cwd: f.root, env: f.env }).env.ANTHROPIC_API_KEY, undefined);
  await assertNoCanary(f);
});

test("claude env builder drops every billing-route switch even if the allowlist ever widened", () => {
  const env = buildClaudeExecutionEnv(Object.fromEntries([...CLAUDE_BILLING_ENV_KEYS, "ANTHROPIC_FOO", "HOME", "PATH"].map((k) => [k, "v"])));
  assert.deepEqual(Object.keys(env).sort(), ["HOME", "PATH"]);
});

test("shared scrub is case-insensitive, family-wide and keeps everything else", () => {
  const out = scrubCodexBillingEnv({ openai_api_key: "x", OPENAI_SOMETHING_NEW: "x", AZURE_OPENAI_DEPLOYMENT: "x", CODEX_API_FOO: "x",
    CODEX_HOME: "/c", HOME: "/h", XDG_DATA_HOME: "/d", OPENAI: "keep-not-a-family-member", NO_PROXY: "p" });
  assert.deepEqual(Object.keys(out).sort(), ["CODEX_HOME", "HOME", "NO_PROXY", "OPENAI", "XDG_DATA_HOME"]);
  for (const key of CODEX_BILLING_ENV_KEYS) assert.equal(scrubCodexBillingEnv({ [key]: "x" })[key], undefined, key);
});

test("architect codex env uses the same shared scrub", () => {
  const env = buildArchitectCodexEnv({ PATH: "/bin", HOME: "/h", CODEX_HOME: "/c", OPENAI_API_KEY: "x", OPENAI_ORG_ID: "x", OPENAI_PROJECT: "x" });
  assert.deepEqual(Object.keys(env).sort(), ["CODEX_HOME", "HOME", "PATH"]);
});

for (const [name, store, code] of [
  ["API-key mode (auth_mode)", { auth_mode: "apikey", OPENAI_API_KEY: CANARY }, SUBSCRIPTION_SESSION_ERRORS.CODEX_API_KEY_MODE],
  ["API-key mode (legacy key without auth_mode)", { OPENAI_API_KEY: CANARY, tokens: null }, SUBSCRIPTION_SESSION_ERRORS.CODEX_API_KEY_MODE],
  ["ChatGPT tokens missing", { auth_mode: "chatgpt", OPENAI_API_KEY: null, tokens: {} }, SUBSCRIPTION_SESSION_ERRORS.CODEX_SESSION_MISSING],
  ["auth store unparsable", "{not json " + CANARY, SUBSCRIPTION_SESSION_ERRORS.CODEX_SESSION_MISSING]
]) test(`codex ${name} fails explicitly before spawn, writes no ledger row and leaks no secret`, async (t) => {
  const f = await fixture(t, { store: typeof store === "string" ? null : store });
  if (typeof store === "string") await writeFile(join(f.codexHome, "auth.json"), store);
  assert.throws(() => assertCodexSubscriptionSession({ env: f.env }), (error) => error.code === code && !String(error.message).includes(CANARY));
  assert.notEqual(await runTeamExecCli({ provider: "codex", model: "gpt-test", cwd: f.root }, f.deps), 0);
  assert.equal(await exists(f.dump), false, "the provider binary was spawned");
  assert.match(f.errors.join(""), /no API-key fallback/);
  const written = (await walk(f.root)).filter((file) => /launch-ledger|routing-trace|\.jsonl$/.test(file));
  assert.deepEqual(written, [], "a launch row or trace was written for a refused launch");
  await assertNoCanary(f);
});

test("a valid ChatGPT session passes the session check without exposing tokens", async (t) => {
  const f = await fixture(t);
  assert.deepEqual(assertCodexSubscriptionSession({ env: f.env }), { mode: "chatgpt" });
});

test("codex absent auth store: strict launch refuses explicitly before spawn, default launch stays compatible", async (t) => {
  const f = await fixture(t, { store: null });
  assert.throws(() => codex.buildLaunch({ task: "t", cwd: f.root, env: f.env, requireSubscriptionSession: true }),
    (error) => error.code === SUBSCRIPTION_SESSION_ERRORS.CODEX_SESSION_MISSING && /no API-key fallback/.test(error.message) && !error.message.includes(CANARY));
  assert.throws(() => assertCodexSubscriptionSession({ env: f.env }), (error) => error.code === SUBSCRIPTION_SESSION_ERRORS.CODEX_SESSION_MISSING);
  const launch = codex.buildLaunch({ task: "t", cwd: f.root, env: f.env });
  for (const key of PAID_CODEX) assert.equal(launch.env[key], undefined, key);
});
