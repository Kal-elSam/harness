import test, { after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BILLING_ENV_KEYS } from "../src/global/runtime/provider-env.js";
import { readClaudeUsage } from "../src/global/observability/claude-usage.js";
import { readCodexUsage } from "../src/global/observability/codex-usage.js";
import { readCodexModels } from "../src/global/observability/codex-models.js";
import { probeClaudeModelEntitlement } from "../src/global/observability/claude-model-entitlement.js";
import { probeCursorAuth } from "../src/global/observability/cursor-auth.js";
import { probeCursorPoolAccess } from "../src/global/observability/cursor-entitlement.js";
import { readCursorModels } from "../src/global/observability/cursor-models.js";
import { readOpenCodeModels } from "../src/global/observability/opencode-models.js";
import { readOpenCodeStats } from "../src/global/observability/opencode-usage.js";
import { isExecutableAvailable, probeCommand } from "../src/global/cli-probe.js";

// P1-C step 2, group 3: every usage, quota, model-discovery and entitlement probe, and cli-probe, launches its provider
// CLI through the canonical launch boundary (src/global/runtime/provider-env.js). Real child processes are fake binaries
// on a private PATH that dump the environment they receive; the default-env cases run inside a runner subprocess whose
// own process.env is the canary environment, so this process never touches process.env.

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CANARY = "canary-probe-secret-5d1f-DO-NOT-LOG";
const src = (file) => pathToFileURL(join(ROOT, file)).href;

const EXTRA_BILLING = ["ANTHROPIC_CUSTOM_HEADERS", "OPENAI_FUTURE_ROUTE", "CLAUDE_CODE_USE_NEWCLOUD", "AZURE_OPENAI_DEPLOYMENT"];
const BILLING = [...new Set([...BILLING_ENV_KEYS, ...EXTRA_BILLING])];
const UNEXPECTED = ["UNRELATED_SECRET_TOKEN", "GITHUB_TOKEN", "AWS_SECRET_ACCESS_KEY", "KAIRO_INTERNAL_STATE"];

const scratchDirs = [];
after(() => { for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true }); });

const FAKE_BINARIES = ["claude", "codex", "cursor-agent", "opencode", "hermes"];

function fakeSource(dump) {
  return `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const name = path.basename(process.argv[1]);
const argv = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(dump)}, JSON.stringify({ name, argv, env: process.env }) + "\\n");
const out = (text) => process.stdout.write(text);
if (argv.includes("--version")) {
  out("1.2.3\\n");
} else if (name === "claude") {
  out(argv.includes("/usage")
    ? JSON.stringify({ local_command: "usage", result: "Current session: 5% used" })
    : JSON.stringify({ is_error: false, api_error_status: null, result: "hi" }));
} else if (name === "cursor-agent") {
  if (argv[0] === "models") out("Available models\\nm1 - Model One\\n");
  else out(JSON.stringify({ is_error: false, result: "ok" }));
} else if (name === "opencode") {
  if (argv[0] === "models") out("opencode-go/m1\\n");
  else if (argv[0] === "stats") out("| opencode/zen-x\\n| Input Tokens 1,000\\n| Output Tokens 500\\n| Cost $0.01\\n");
} else if (name === "codex" && argv[0] === "app-server") {
  let buffer = "";
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    const lines = buffer.split("\\n");
    buffer = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      const message = JSON.parse(line);
      const reply = (result) => out(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\\n");
      if (message.method === "initialize") reply({});
      else if (message.method === "model/list") reply({ data: [{ id: "gpt-fake" }] });
      else if (message.method === "account/rateLimits/read") reply({ rateLimits: { primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1900000000 } } });
    }
  });
  process.stdin.on("end", () => process.exit(0));
} else {
  out("ok\\n");
}
`;
}

const RUNNER = `const [, , moduleUrl, fn, positionalJson, envJson] = process.argv;
const mod = await import(moduleUrl);
const positional = JSON.parse(positionalJson);
if (envJson) positional[positional.length - 1].env = JSON.parse(envJson);
const result = await mod[fn](...positional);
process.stdout.write(JSON.stringify(result));
`;

function makeScratch() {
  const root = mkdtempSync(join(tmpdir(), "kairo-probe-env-"));
  scratchDirs.push(root);
  const bin = join(root, "bin");
  const home = join(root, "home");
  const work = join(root, "work");
  for (const dir of [bin, home, work]) mkdirSync(dir);
  const dump = join(root, "dump.jsonl");
  for (const name of FAKE_BINARIES) {
    writeFileSync(join(bin, name), fakeSource(dump));
    chmodSync(join(bin, name), 0o755);
  }
  const runner = join(root, "runner.mjs");
  writeFileSync(runner, RUNNER);
  const legit = {
    PATH: `${bin}:/usr/bin:/bin`, HOME: home, USER: "probe-user", LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8", TERM: "xterm",
    TMPDIR: join(root, "tmp"), CODEX_HOME: join(home, ".codex"), CLAUDE_CONFIG_DIR: join(home, ".claude"),
    XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, ".local/share"), XDG_CACHE_HOME: join(home, ".cache"),
    HTTPS_PROXY: "http://proxy.invalid:3128", http_proxy: "http://proxy.invalid:3128", NO_PROXY: "localhost",
    SSL_CERT_FILE: join(root, "ca.pem"), SSL_CERT_DIR: join(root, "certs"), NODE_EXTRA_CA_CERTS: join(root, "extra-ca.pem")
  };
  const mixed = {
    ...legit,
    ...Object.fromEntries(BILLING.map((key) => [key, CANARY])),
    ...Object.fromEntries(UNEXPECTED.map((key) => [key, CANARY])),
    // Secrets that are not billing: the Claude subscription token, a GitHub and an npm token and the ssh agent socket.
    ...Object.fromEntries(["CLAUDE_CODE_OAUTH_TOKEN", "GH_TOKEN", "NPM_TOKEN", "SSH_AUTH_SOCK"].map((key) => [key, CANARY]))
  };
  return { root, bin, home, work, dump, runner, legit, mixed };
}

const readDump = (scratch) => (existsSync(scratch.dump)
  ? readFileSync(scratch.dump, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line))
  : []);

function runInRunner(scratch, probe, { envInRunner, explicitEnv }) {
  const args = [scratch.runner, src(probe.file), probe.fn, JSON.stringify(probe.positional(scratch))];
  if (explicitEnv) args.push(JSON.stringify(explicitEnv));
  const result = spawnSync(process.execPath, args, { cwd: scratch.work, env: envInRunner, encoding: "utf8", timeout: 30_000 });
  assert.equal(result.status, 0, `runner failed for ${probe.id}: ${String(result.stderr).slice(0, 400).replaceAll(CANARY, "[canary]")}`);
  return { value: JSON.parse(result.stdout), stdout: result.stdout, stderr: result.stderr };
}

function filesUnder(dir, skip, out = []) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (skip.includes(path)) continue;
    if (statSync(path).isDirectory()) filesUnder(path, skip, out);
    else out.push(path);
  }
  return out;
}

// Provider keys that survive with no authorization (provider-env.js header): only opencode, kept as before. cursor's key and
// endpoint are billing credentials that need an explicit authorization no probe passes, so no cursor probe carries them.
const CURSOR_OPT_IN = [];
const OPENCODE_OPT_IN = ["OPENCODE_API_KEY"];

const PROBES = [
  { id: "claude-usage", file: "src/global/observability/claude-usage.js", fn: "readClaudeUsage", binary: "claude", provider: "claude", optIn: [], tokenKept: true,
    positional: (s) => [{ cwd: s.work }], ok: (r) => r.status === "measured" },
  { id: "claude-model-entitlement", file: "src/global/observability/claude-model-entitlement.js", fn: "probeClaudeModelEntitlement", binary: "claude", provider: "claude", optIn: [], tokenKept: true,
    positional: (s) => [{ modelId: "claude-fake-1", cwd: s.work }], ok: (r) => r.status === "allowed" },
  { id: "codex-usage", file: "src/global/observability/codex-usage.js", fn: "readCodexUsage", binary: "codex", provider: "codex", optIn: [],
    positional: (s) => [{ cwd: s.work }], ok: (r) => r.status === "measured" },
  { id: "codex-models", file: "src/global/observability/codex-models.js", fn: "readCodexModels", binary: "codex", provider: "codex", optIn: [],
    positional: (s) => [{ cwd: s.work }], ok: (r) => r.status === "measured" },
  { id: "cursor-auth", file: "src/global/observability/cursor-auth.js", fn: "probeCursorAuth", binary: "cursor-agent", provider: "cursor", optIn: CURSOR_OPT_IN,
    positional: (s) => [{ cwd: s.work }], ok: (r) => r.authenticated === true },
  { id: "cursor-entitlement", file: "src/global/observability/cursor-entitlement.js", fn: "probeCursorPoolAccess", binary: "cursor-agent", provider: "cursor", optIn: CURSOR_OPT_IN,
    positional: (s) => [{ pool: "cursor_models", modelId: "composer-fake", cwd: s.work }], ok: (r) => r.status === "available" },
  { id: "cursor-models", file: "src/global/observability/cursor-models.js", fn: "readCursorModels", binary: "cursor-agent", provider: "cursor", optIn: CURSOR_OPT_IN,
    positional: (s) => [{ cwd: s.work }], ok: (r) => r.status === "measured" },
  { id: "opencode-models", file: "src/global/observability/opencode-models.js", fn: "readOpenCodeModels", binary: "opencode", provider: "opencode", optIn: OPENCODE_OPT_IN,
    positional: (s) => [{ provider: "opencode-go", cwd: s.work }], ok: (r) => r.status === "measured" },
  { id: "opencode-stats", file: "src/global/observability/opencode-usage.js", fn: "readOpenCodeStats", binary: "opencode", provider: "opencode", optIn: OPENCODE_OPT_IN,
    positional: () => [{}], ok: (r) => r.status === "local_recorded" },
  // cli-probe: provider and kind are inferred from the command (version vs probe); a non-provider command gets the denylist.
  { id: "cli-probe claude --version", file: "src/global/cli-probe.js", fn: "probeCommand", binary: "claude", provider: "claude", optIn: [],
    positional: (s) => ["claude", ["--version"], { cwd: s.work }], ok: (r) => r.ok === true && r.stdout === "1.2.3" },
  { id: "cli-probe codex --version", file: "src/global/cli-probe.js", fn: "probeCommand", binary: "codex", provider: "codex", optIn: [],
    positional: (s) => ["codex", ["--version"], { cwd: s.work }], ok: (r) => r.ok === true },
  { id: "cli-probe cursor-agent --version (version kind: no key)", file: "src/global/cli-probe.js", fn: "probeCommand", binary: "cursor-agent", provider: "cursor", optIn: [],
    positional: (s) => ["cursor-agent", ["--version"], { cwd: s.work }], ok: (r) => r.ok === true },
  { id: "cli-probe cursor-agent models (probe kind: key needs authorization)", file: "src/global/cli-probe.js", fn: "probeCommand", binary: "cursor-agent", provider: "cursor", optIn: CURSOR_OPT_IN,
    positional: (s) => ["cursor-agent", ["models"], { cwd: s.work }], ok: (r) => r.ok === true },
  { id: "cli-probe opencode --version", file: "src/global/cli-probe.js", fn: "probeCommand", binary: "opencode", provider: "opencode", optIn: [],
    positional: (s) => ["opencode", ["--version"], { cwd: s.work }], ok: (r) => r.ok === true },
  { id: "cli-probe hermes --version (not a provider: denylist)", file: "src/global/cli-probe.js", fn: "probeCommand", binary: "hermes", provider: "generic", optIn: [],
    positional: (s) => ["hermes", ["--version"], { cwd: s.work }], ok: (r) => r.ok === true }
];

function assertLaunchEnv(entry, probe, scratch, label, source = scratch.mixed) {
  const env = entry.env;
  for (const key of BILLING) {
    if (probe.optIn.includes(key)) assert.equal(env[key], source[key], `${label}: ${key} is the provider's own opt-in and is carried as given`);
    else assert.equal(key in env, false, `${label}: billing variable ${key} reached the ${probe.binary} process`);
  }
  // A generic denylist command keeps harmless unknown names (KAIRO_INTERNAL_STATE) by design; every secret-looking one is gone.
  for (const key of UNEXPECTED) {
    if (probe.provider === "generic" && key === "KAIRO_INTERNAL_STATE") continue;
    assert.equal(key in env, false, `${label}: unexpected inherited variable ${key} reached the ${probe.binary} process`);
  }
  // Secrets that are not billing never reach any process of this table, generic commands included.
  for (const key of ["CLAUDE_CODE_OAUTH_TOKEN", "GH_TOKEN", "NPM_TOKEN", "SSH_AUTH_SOCK"]) {
    const kept = key === "CLAUDE_CODE_OAUTH_TOKEN" && probe.provider === "claude" && probe.tokenKept;
    if (!kept) assert.equal(key in env, false, `${label}: secret ${key} reached the ${probe.binary} process`);
  }
  // Keychain and official login stores: these must survive for every probe.
  for (const key of ["PATH", "HOME", "USER", "LANG", "LC_ALL", "TERM", "TMPDIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME",
    "HTTPS_PROXY", "http_proxy", "NO_PROXY", "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS"]) {
    assert.equal(env[key], scratch.legit[key], `${label}: ${key} must survive`);
  }
  const keepsCodexHome = probe.provider === "codex" || probe.provider === "generic";
  const keepsClaudeDir = probe.provider === "claude" || probe.provider === "generic";
  assert.equal(env.CODEX_HOME, keepsCodexHome ? scratch.legit.CODEX_HOME : undefined, `${label}: CODEX_HOME`);
  assert.equal(env.CLAUDE_CONFIG_DIR, keepsClaudeDir ? scratch.legit.CLAUDE_CONFIG_DIR : undefined, `${label}: CLAUDE_CONFIG_DIR`);
}

function assertNothingLeaked(run, scratch, label) {
  assert.equal(run.stdout.includes(CANARY), false, `${label}: canary in the probe result`);
  assert.equal(run.stderr.includes(CANARY), false, `${label}: canary in stderr`);
  for (const file of filesUnder(scratch.root, [scratch.dump, scratch.bin, scratch.runner])) {
    assert.equal(readFileSync(file, "utf8").includes(CANARY), false, `${label}: canary persisted to a file`);
  }
}

for (const probe of PROBES) {
  test(`${probe.id}: caller passes no env -> the launch gets a filtered copy of the process environment`, () => {
    const scratch = makeScratch();
    const run = runInRunner(scratch, probe, { envInRunner: scratch.mixed, explicitEnv: null });
    const entries = readDump(scratch).filter((entry) => entry.name === probe.binary);
    assert.ok(entries.length >= 1, `${probe.id}: the fake ${probe.binary} was not launched`);
    assertLaunchEnv(entries[0], probe, scratch, `${probe.id} default env`);
    assert.ok(probe.ok(run.value), `${probe.id}: mixed credentials must not break the probe: ${JSON.stringify(run.value).slice(0, 200)}`);
    assertNothingLeaked(run, scratch, `${probe.id} default env`);
  });

  test(`${probe.id}: an explicit caller env is filtered at the launch boundary too`, () => {
    const scratch = makeScratch();
    // The runner's own process.env knows only PATH and HOME, so every other variable can only come from the caller env.
    const run = runInRunner(scratch, probe, { envInRunner: { PATH: scratch.legit.PATH, HOME: scratch.home }, explicitEnv: scratch.mixed });
    const entries = readDump(scratch).filter((entry) => entry.name === probe.binary);
    assert.ok(entries.length >= 1, `${probe.id}: the fake ${probe.binary} was not launched`);
    assertLaunchEnv(entries[0], probe, scratch, `${probe.id} explicit env`);
    assert.ok(probe.ok(run.value), `${probe.id}: ${JSON.stringify(run.value).slice(0, 200)}`);
    assertNothingLeaked(run, scratch, `${probe.id} explicit env`);
  });

  test(`${probe.id}: a valid environment without API keys works unchanged`, () => {
    const scratch = makeScratch();
    const run = runInRunner(scratch, probe, { envInRunner: scratch.legit, explicitEnv: scratch.legit });
    const entries = readDump(scratch).filter((entry) => entry.name === probe.binary);
    assert.ok(entries.length >= 1);
    assertLaunchEnv(entries[0], probe, scratch, `${probe.id} clean env`, scratch.legit);
    assert.ok(probe.ok(run.value), `${probe.id}: ${JSON.stringify(run.value).slice(0, 200)}`);
  });
}

// An injected spawn is still wrapped by the boundary: the probe never hands the caller object or process.env to it.
const INJECTED = [
  { id: "claude-usage", fn: readClaudeUsage, provider: "claude", args: (s) => ({ cwd: s.work }) },
  { id: "claude-model-entitlement", fn: probeClaudeModelEntitlement, provider: "claude", args: (s) => ({ modelId: "claude-fake-1", cwd: s.work }) },
  { id: "codex-usage", fn: readCodexUsage, provider: "codex", args: (s) => ({ cwd: s.work }) },
  { id: "codex-models", fn: readCodexModels, provider: "codex", args: (s) => ({ cwd: s.work }) },
  { id: "cursor-auth", fn: probeCursorAuth, provider: "cursor", args: (s) => ({ cwd: s.work }) },
  { id: "cursor-entitlement", fn: probeCursorPoolAccess, provider: "cursor", args: (s) => ({ pool: "cursor_models", modelId: "composer-fake", cwd: s.work }) },
  { id: "cursor-models", fn: readCursorModels, provider: "cursor", args: (s) => ({ cwd: s.work }) },
  { id: "opencode-models", fn: readOpenCodeModels, provider: "opencode", args: (s) => ({ provider: "opencode-go", cwd: s.work }) },
  { id: "opencode-stats", fn: readOpenCodeStats, provider: "opencode", args: () => ({}) }
];

for (const item of INJECTED) {
  test(`${item.id}: an injected spawn receives a new, filtered env and the caller env is not mutated`, async () => {
    const scratch = makeScratch();
    const caller = { ...scratch.mixed };
    const before = JSON.stringify(caller);
    const seen = [];
    const spawn = (command, args, options) => { seen.push({ command, args, options }); throw new Error("stop before any process exists"); };
    const result = await item.fn({ ...item.args(scratch), spawn, env: caller });
    assert.equal(seen.length, 1, `${item.id}: the probe must reach spawn exactly once`);
    const launched = seen[0].options.env;
    assert.notEqual(launched, caller, "the launch env is a new object");
    for (const key of BILLING) {
      const optedIn = item.provider === "cursor" ? CURSOR_OPT_IN : item.provider === "opencode" ? OPENCODE_OPT_IN : [];
      if (!optedIn.includes(key)) assert.equal(key in launched, false, `${item.id}: ${key} reached spawn`);
    }
    for (const key of UNEXPECTED) assert.equal(key in launched, false, `${item.id}: ${key} reached spawn`);
    assert.equal(launched.HOME, scratch.legit.HOME);
    assert.equal(launched.PATH, scratch.legit.PATH);
    assert.equal(JSON.stringify(caller), before, "the caller env object is never mutated");
    assert.equal(JSON.stringify(result).includes(CANARY), false, `${item.id}: canary in the result`);
  });
}

test("the default launch env of a probe is a filtered copy, never process.env itself", async () => {
  // Reads, never writes, process.env: the launch env of an injected spawn must not be process.env itself.
  const seen = [];
  const spawn = (command, args, options) => { seen.push(options); throw new Error("stop"); };
  await readCodexUsage({ spawn });
  await readClaudeUsage({ spawn });
  assert.equal(seen.length, 2);
  for (const options of seen) {
    assert.notEqual(options.env, process.env, "process.env itself must never be handed to a provider launch");
    for (const key of BILLING) {
      if (key in options.env) assert.fail(`${key} reached a codex/claude launch from the default process environment`);
    }
  }
});

test("cli-probe: the version/probe kind is inferred from the arguments and an unknown provider option refuses without spawning", () => {
  const seen = [];
  const spawnImpl = (command, args, options) => { seen.push({ command, args, options }); return { status: 0, stdout: "1.0.0", stderr: "" }; };
  const env = { PATH: "/usr/bin:/bin", HOME: "/home/x", OPENAI_API_KEY: CANARY, CURSOR_API_KEY: CANARY, UNRELATED_SECRET_TOKEN: CANARY };
  assert.equal(probeCommand("cursor-agent", ["--version"], { env, spawnImpl }).ok, true);
  assert.equal("CURSOR_API_KEY" in seen[0].options.env, false, "version kind never carries the cursor key");
  assert.equal(probeCommand("cursor-agent", ["models"], { env, spawnImpl }).ok, true);
  assert.equal("CURSOR_API_KEY" in seen[1].options.env, false, "probe kind no longer carries cursor's key: it needs an explicit authorization");
  assert.equal("OPENAI_API_KEY" in seen[1].options.env, false);
  const refused = probeCommand("claude", ["--version"], { env, spawnImpl, provider: "not-a-provider" });
  assert.equal(refused.ok, false);
  assert.equal(seen.length, 2, "a refused launch must not spawn");
  assert.match(String(refused.error), /not-a-provider/);
  assert.equal(JSON.stringify(refused).includes(CANARY), false);
});

test("cli-probe: isExecutableAvailable launches which through the boundary and still finds the binary on the caller PATH", () => {
  const seen = [];
  const spawnImpl = (command, args, options) => { seen.push({ command, args, options }); return { status: 0, stdout: "/usr/bin/claude\n", stderr: "" }; };
  const env = { PATH: "/usr/bin:/bin", HOME: "/home/x", ANTHROPIC_API_KEY: CANARY, UNRELATED_SECRET_TOKEN: CANARY };
  assert.equal(isExecutableAvailable("claude", { env, spawnImpl }), true);
  assert.equal(seen[0].command, "which");
  assert.equal(seen[0].options.env.PATH, "/usr/bin:/bin");
  assert.equal("ANTHROPIC_API_KEY" in seen[0].options.env, false);
  assert.equal("UNRELATED_SECRET_TOKEN" in seen[0].options.env, false);
  assert.equal(JSON.stringify(env).includes("[redacted]"), false, "the caller env object is untouched");
  assert.equal(env.ANTHROPIC_API_KEY, CANARY);
});

test("cli-probe: isExecutableAvailable with a real which resolves a fake binary through the caller PATH only", () => {
  const scratch = makeScratch();
  const run = spawnSync(process.execPath, [scratch.runner, src("src/global/cli-probe.js"), "isExecutableAvailable", JSON.stringify(["claude", {}]), JSON.stringify(scratch.mixed)], {
    cwd: scratch.work, env: { PATH: "/usr/bin:/bin", HOME: scratch.home }, encoding: "utf8"
  });
  assert.equal(run.status, 0);
  assert.equal(JSON.parse(run.stdout), true);
  assert.equal(run.stdout.includes(CANARY), false);
});
