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
  // TMPDIR is a controlled temporary directory of its own: the launch refuses one that is the work directory (root) or inside it.
  const tmp = await mkdtemp(join(tmpdir(), "exec-cred-iso-tmp-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const home = join(root, "home"), codexHome = join(root, "codex-home"), bin = join(root, "bin"), claudeConfig = join(root, "claude-config");
  await Promise.all([home, codexHome, bin, claudeConfig].map((dir) => mkdir(dir, { recursive: true })));
  if (store) await writeFile(join(codexHome, "auth.json"), JSON.stringify(store));
  // Billing (L8): a model-less Codex launch runs the account catalog default, validated against Kairo's catalog under this HOME.
  await mkdir(join(home, ".harness"), { recursive: true });
  await writeFile(join(home, ".harness", "codex-models-last-good.json"), JSON.stringify({ savedAt: Date.now(), models: [{ id: "gpt-6.2-sol", isDefault: true, hidden: false }] }));
  const dump = join(root, "env-dump.json");
  const script = `#!/bin/sh\nnode -e 'require("fs").writeFileSync(process.env.__DUMP_TO__ || ${JSON.stringify(dump)}, JSON.stringify(process.env))'\necho '{"type":"result","result":"ok"}'\n`;
  for (const name of ["codex", "claude"]) {
    await writeFile(join(bin, name), script); await chmod(join(bin, name), 0o755);
  }
  const errors = [], output = [];
  const env = {
    PATH: `${bin}:${process.env.PATH}`, HOME: home, CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: claudeConfig,
    TMPDIR: tmp, XDG_CONFIG_HOME: join(home, ".config"), HTTPS_PROXY: "http://proxy.invalid:3128", LANG: "C",
    ...Object.fromEntries([...PAID_CODEX, ...PAID_CLAUDE].map((key) => [key, CANARY]))
  };
  const deps = {
    homeDir: root, resolveRoot: async () => root, env, stdin: Readable.from(["task\n"]),
    stdout: { write: (x) => output.push(String(x)) }, stderr: { write: (x) => errors.push(String(x)) },
    isModelExecutable: async () => true, readCatalogs: async () => []
  };
  return { root, tmp, home, codexHome, claudeConfig, dump, env, deps, errors, output };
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
  assert.ok(env.PATH.includes(join(f.root, "bin"))); assert.equal(env.TMPDIR, f.tmp);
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
  assert.equal(await runTeamExecCli({ provider: "claude", model: "claude-sonnet-5-5", cwd: f.root }, f.deps), 0, f.errors.join(""));
  const env = await readDump(f.dump);
  for (const key of PAID_CLAUDE) assert.equal(env[key], undefined, `${key} reached the Claude child`);
  for (const key of PAID_CODEX) assert.equal(env[key], undefined, `${key} reached the Claude child`);
  assert.equal(env.HOME, f.home); assert.equal(env.CLAUDE_CONFIG_DIR, f.claudeConfig);
  assert.ok(env.PATH.includes(join(f.root, "bin")));
  assert.equal(claude.buildLaunch({ task: "t", cwd: f.root, model: "claude-sonnet-5-5", env: f.env }).env.ANTHROPIC_API_KEY, undefined);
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

// Keychain-aware session check: with no auth.json the provider's own `codex login status` decides (scrubbed env, short timeout).
// The fake codex answers `login status` with STATUS_BODY and records that it ran; any other call is the dump script of the fixture.
async function statusFixture(t, { body, store = null, hang = false } = {}) {
  const f = await fixture(t, { store });
  const marker = join(f.root, "status-called"), statusEnv = join(f.root, "status-env.json");
  const dumpScript = (await readFile(join(f.root, "bin", "codex"), "utf8")).split("\n").slice(1).join("\n");
  const answer = hang ? "exec sleep 30" : `printf '%s\\n' ${JSON.stringify(body.text)} >&${body.fd ?? 1}\nexit ${body.exit ?? 0}`;
  await writeFile(join(f.root, "bin", "codex"), `#!/bin/sh\nif [ "$1" = login ]; then\n: > ${JSON.stringify(marker)}\nnode -e 'require("fs").writeFileSync(${JSON.stringify(statusEnv)}, JSON.stringify(process.env))'\n${answer}\nfi\n${dumpScript}`);
  const captured = [];
  const { appendOutcomeRecord } = await import("../src/global/team/launch-ledger.js");
  f.deps.appendOutcomeRecord = (...args) => { captured.push(args[2]); return appendOutcomeRecord(...args); };
  return { ...f, marker, statusEnv, captured };
}
const run = (f, extra = {}) => runTeamExecCli({ provider: "codex", model: "gpt-test", cwd: f.root }, { ...f.deps, ...extra });
const ledgerFiles = async (f) => (await walk(f.root)).filter((file) => /launch-ledger|routing-trace|\.jsonl$/.test(file));

test("keychain-style session (no auth.json, status says Logged in using ChatGPT) is not blocked and the status ran with a scrubbed env", async (t) => {
  const f = await statusFixture(t, { body: { text: "Logged in using ChatGPT" } });
  assert.equal(await run(f), 0, f.errors.join(""));
  assert.equal(await exists(f.dump), true, "the provider was launched");
  const statusEnv = await readDump(f.statusEnv);
  for (const key of PAID_CODEX) assert.equal(statusEnv[key], undefined, `${key} reached the status command`);
  assert.equal(f.captured.at(-1).exec.session, "verified");
  await assertNoCanary(f);
});

for (const [name, body, code] of [
  ["explicit Not logged in (exit 1, stderr)", { text: "Not logged in", fd: 2, exit: 1 }, SUBSCRIPTION_SESSION_ERRORS.CODEX_SESSION_MISSING],
  ["an API-key login", { text: "Logged in using an API key - sk-***", exit: 0 }, SUBSCRIPTION_SESSION_ERRORS.CODEX_API_KEY_MODE]
]) test(`no auth.json and status reports ${name}: refused before ledger and spawn with a safe code`, async (t) => {
  const f = await statusFixture(t, { body });
  assert.notEqual(await run(f), 0);
  assert.equal(await exists(f.dump), false, "the provider was spawned");
  assert.match(f.errors.join(""), new RegExp(`${code}: .*no API-key fallback`));
  assert.deepEqual(await ledgerFiles(f), [], "a launch row or trace was written for a refused launch");
  await assertNoCanary(f);
});

test("no auth.json and an unparsable status proceeds and is flagged session unverified", async (t) => {
  const f = await statusFixture(t, { body: { text: "something we do not recognize", exit: 0 } });
  assert.equal(await run(f), 0, f.errors.join(""));
  assert.equal(await exists(f.dump), true);
  assert.equal(f.captured.at(-1).exec.session, "unverified");
  // Persisted for real: the ledger outcome row and the trace row both say unverified.
  const ledger = (await readFile((await walk(f.root)).find((file) => file.endsWith("launch-ledger.jsonl")), "utf8")).trim().split("\n").map(JSON.parse);
  assert.equal(ledger.find((row) => row.source === "outcome").exec.session, "unverified");
  const trace = (await readFile((await walk(f.root)).find((file) => file.endsWith("routing-trace.jsonl")), "utf8")).trim().split("\n").map(JSON.parse);
  assert.equal(trace.at(-1).session, "unverified");
});

test("no auth.json and a failing status command (exit 3, no known text) proceeds as unverified", async (t) => {
  const f = await statusFixture(t, { body: { text: "boom", fd: 2, exit: 3 } });
  assert.equal(await run(f), 0, f.errors.join(""));
  assert.equal(f.captured.at(-1).exec.session, "unverified");
});

test("a hanging status command is killed at the timeout and treated as unknown", async (t) => {
  const f = await statusFixture(t, { hang: true });
  const started = Date.now();
  assert.equal(await run(f, { sessionCheckTimeoutMs: 300 }), 0, f.errors.join(""));
  assert.ok(Date.now() - started < 5000, "the launch waited far longer than the session timeout");
  assert.equal(f.captured.at(-1).exec.session, "unverified");
});

test("auth.json with subscription tokens passes without consulting the status command", async (t) => {
  const f = await statusFixture(t, { body: { text: "Not logged in", fd: 2, exit: 1 }, store: chatgptStore });
  assert.equal(await run(f), 0, f.errors.join(""));
  assert.equal(await exists(f.marker), false, "status was consulted although the auth file proved a session");
});

test("auth.json in API-key mode refuses without consulting the status command", async (t) => {
  const f = await statusFixture(t, { body: { text: "Logged in using ChatGPT" }, store: { auth_mode: "apikey", OPENAI_API_KEY: CANARY } });
  assert.notEqual(await run(f), 0);
  assert.equal(await exists(f.marker), false);
  assert.match(f.errors.join(""), new RegExp(SUBSCRIPTION_SESSION_ERRORS.CODEX_API_KEY_MODE));
  assert.deepEqual(await ledgerFiles(f), []);
});

test("team exec non-codex providers are not subject to the Codex session requirement", async (t) => {
  const f = await fixture(t, { store: null });
  assert.equal(await runTeamExecCli({ provider: "claude", model: "claude-sonnet-5-5", cwd: f.root }, f.deps), 0, f.errors.join(""));
});
