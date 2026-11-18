import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PROVIDER_ENV_PROVIDERS, PROVIDER_ENV_KINDS, BILLING_ENV_KEYS, ProviderEnvPolicyError,
  isBillingEnvKey, buildProviderEnv, assertProviderEnv, describeProviderEnv, providerEnvPolicy,
  createProviderSpawn, createProviderSpawnSync, spawnProvider, spawnProviderSync
} from "../src/global/runtime/provider-env.js";
import {
  CODEX_BILLING_ENV_KEYS, CLAUDE_BILLING_ENV_KEYS, isCodexBillingEnvKey, isClaudeBillingEnvKey, scrubCodexBillingEnv
} from "../src/global/runtime/execution-adapters/subscription-env.js";

const CANARY = "canary-secret-91c0de-DO-NOT-LOG";
const BILLING_SAMPLE = [
  "OPENAI_API_KEY", "OPENAI_BASE_URL", "OPENAI_API_BASE", "OPENAI_ORG_ID", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN",
  "AZURE_OPENAI_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY",
  "GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "OPENROUTER_API_KEY",
  "CURSOR_API_KEY", "OPENCODE_API_KEY"
];
const NEEDED = {
  PATH: "/usr/bin:/bin", HOME: "/home/someone", USER: "someone", LOGNAME: "someone", SHELL: "/bin/zsh", LANG: "en_US.UTF-8",
  LC_ALL: "en_US.UTF-8", LC_CTYPE: "UTF-8", TERM: "xterm", TMPDIR: "/tmp/x", HTTPS_PROXY: "http://proxy:3128",
  http_proxy: "http://proxy:3128", NO_PROXY: "localhost", SSL_CERT_FILE: "/etc/ssl/c.pem", NODE_EXTRA_CA_CERTS: "/etc/ssl/x.pem",
  XDG_CONFIG_HOME: "/home/someone/.config", XDG_DATA_HOME: "/home/someone/.local/share", XDG_CACHE_HOME: "/home/someone/.cache"
};
const PROVIDER_HOME = { claude: "CLAUDE_CONFIG_DIR", codex: "CODEX_HOME", pi: "PI_CODING_AGENT_DIR" };
// Provider -> kinds in which its own API-credential variables are a documented, explicit opt-in.
const OPT_IN = {
  cursor: { keys: ["CURSOR_API_KEY"], kinds: ["exec", "models", "usage", "auth-status", "probe"] },
  opencode: { keys: ["OPENCODE_API_KEY"], kinds: ["exec", "models", "usage", "auth-status", "probe"] },
  pi: { keys: ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENAI_BASE_URL", "GOOGLE_API_KEY", "GEMINI_API_KEY"], kinds: ["exec", "review"] },
  gemini: { keys: ["GEMINI_API_KEY", "GOOGLE_API_KEY"], kinds: ["exec"] }
};
const optedIn = (provider, kind) => (OPT_IN[provider]?.kinds.includes(kind) ? OPT_IN[provider].keys : []);
const mixedEnv = () => ({
  ...NEEDED,
  ...Object.fromEntries(BILLING_SAMPLE.map((key) => [key, CANARY])),
  UNRELATED_SECRET_TOKEN: CANARY, AWS_SECRET_ACCESS_KEY: CANARY, GITHUB_TOKEN: CANARY, RANDOM_VAR: "x",
  CODEX_HOME: "/home/someone/.codex", CLAUDE_CONFIG_DIR: "/home/someone/.claude", PI_CODING_AGENT_DIR: "/home/someone/.pi"
});

test("one central billing set unions every existing list and pins the documented families", () => {
  for (const key of [...CODEX_BILLING_ENV_KEYS, ...CLAUDE_BILLING_ENV_KEYS, ...BILLING_SAMPLE]) {
    assert.ok(BILLING_ENV_KEYS.includes(key) || isBillingEnvKey(key), `${key} must be a central billing key`);
  }
  for (const key of BILLING_SAMPLE) assert.equal(isBillingEnvKey(key.toLowerCase()), true, `${key} case-insensitive`);
  for (const key of ["PATH", "HOME", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME", "PI_CODING_AGENT_DIR"]) assert.equal(isBillingEnvKey(key), false);
  // subscription-env keeps its public surface, now delegating to the same module.
  assert.equal(isCodexBillingEnvKey("OPENAI_FUTURE_THING"), true);
  assert.equal(isClaudeBillingEnvKey("ANTHROPIC_FUTURE_THING"), true);
  assert.equal(isCodexBillingEnvKey("CODEX_HOME"), false);
  const clean = { PATH: "/bin" };
  assert.equal(scrubCodexBillingEnv(clean), clean);
});

test("provider and kind catalogs are the documented ones", () => {
  assert.deepEqual([...PROVIDER_ENV_PROVIDERS].sort(), ["claude", "codex", "cursor", "gemini", "generic", "opencode", "pi"]);
  assert.deepEqual([...PROVIDER_ENV_KINDS].sort(),
    ["auth-status", "exec", "login-status", "models", "probe", "review", "sandbox", "usage", "version"]);
});

for (const provider of ["claude", "codex", "opencode", "pi", "cursor", "gemini", "generic"]) {
  for (const kind of ["exec", "review", "usage", "models", "auth-status", "login-status", "sandbox", "probe", "version"]) {
    test(`allowlist ${provider}/${kind}: billing stripped, needed kept, unexpected dropped, no mutation`, () => {
      const source = mixedEnv();
      const frozen = JSON.stringify(source);
      const before = { ...process.env };
      const env = buildProviderEnv({ provider, kind, sourceEnv: source });
      assert.equal(JSON.stringify(source), frozen, "sourceEnv untouched");
      assert.deepEqual({ ...process.env }, before, "process.env untouched");
      assert.notEqual(env, source);
      const allowedBilling = optedIn(provider, kind);
      for (const key of BILLING_SAMPLE) {
        assert.equal(Object.hasOwn(env, key), allowedBilling.includes(key), `${provider}/${kind} ${key}`);
      }
      for (const key of Object.keys(NEEDED)) assert.equal(env[key], NEEDED[key], `${key} preserved`);
      for (const key of ["UNRELATED_SECRET_TOKEN", "AWS_SECRET_ACCESS_KEY", "GITHUB_TOKEN", "RANDOM_VAR"]) {
        assert.equal(Object.hasOwn(env, key), false, `${key} dropped`);
      }
      for (const [owner, key] of Object.entries(PROVIDER_HOME)) {
        assert.equal(Object.hasOwn(env, key), owner === provider, `${provider} ${key}`);
        if (owner === provider) assert.equal(env[key], source[key]);
      }
      assert.doesNotThrow(() => assertProviderEnv({ provider, kind, env }));
    });
  }
}

// CLAUDE_CODE_OAUTH_TOKEN comes from `claude setup-token`: a subscription credential of the official headless login, not billing.
const OAUTH = "CLAUDE_CODE_OAUTH_TOKEN";
const OAUTH_KINDS = ["exec", "auth-status", "usage", "probe", "models"];
for (const provider of ["claude", "codex", "opencode", "pi", "cursor", "gemini"]) {
  for (const kind of ["exec", "review", "usage", "models", "auth-status", "login-status", "sandbox", "probe", "version"]) {
    test(`${OAUTH} ${provider}/${kind}: kept only for Claude subscription kinds, never printed`, () => {
      const source = { ...NEEDED, [OAUTH]: CANARY };
      const env = buildProviderEnv({ provider, kind, sourceEnv: source });
      const expected = provider === "claude" && OAUTH_KINDS.includes(kind);
      assert.equal(Object.hasOwn(env, OAUTH), expected, `${provider}/${kind}`);
      if (expected) assert.equal(env[OAUTH], CANARY);
      assert.doesNotThrow(() => assertProviderEnv({ provider, kind, env }));
      assert.ok(!JSON.stringify(describeProviderEnv({ provider, kind, env })).includes(CANARY), "values never appear in the record");
    });
  }
}

test(`${OAUTH} is subscription auth, not a billing key, and mixed with billing keys only it survives for claude`, () => {
  assert.equal(isBillingEnvKey(OAUTH), false);
  assert.equal(isClaudeBillingEnvKey(OAUTH), false);
  assert.equal(isCodexBillingEnvKey(OAUTH), false);
  assert.equal(BILLING_ENV_KEYS.includes(OAUTH), false);
  const env = buildProviderEnv({ provider: "claude", kind: "exec", sourceEnv: { ...mixedEnv(), [OAUTH]: CANARY } });
  assert.equal(env[OAUTH], CANARY);
  assert.deepEqual(Object.keys(env).filter(isBillingEnvKey), []);
  assert.equal(providerEnvPolicy("claude", "exec").optIn.includes(OAUTH), false, "it is not an API-credential opt-in");
});

test("login-status and version never carry provider API credentials, even for opt-in providers", () => {
  for (const provider of ["cursor", "opencode", "pi", "gemini"]) {
    for (const kind of ["login-status", "version", "sandbox"]) {
      const env = buildProviderEnv({ provider, kind, sourceEnv: mixedEnv() });
      assert.deepEqual(Object.keys(env).filter(isBillingEnvKey), [], `${provider}/${kind}`);
    }
  }
});

test("valid env without API keys passes through unchanged for its provider", () => {
  const source = { ...NEEDED, CODEX_HOME: "/home/someone/.codex" };
  assert.deepEqual(buildProviderEnv({ provider: "codex", kind: "exec", sourceEnv: source }), source);
  assert.deepEqual(buildProviderEnv({ provider: "claude", kind: "exec", sourceEnv: { ...NEEDED, CLAUDE_CONFIG_DIR: "/c" } }), { ...NEEDED, CLAUDE_CONFIG_DIR: "/c" });
});

test("legacy env without any new variable works; empty values are dropped", () => {
  assert.deepEqual(buildProviderEnv({ provider: "codex", kind: "exec", sourceEnv: { PATH: "/bin", HOME: "/h", EMPTY: "", LANG: "" } }), { PATH: "/bin", HOME: "/h" });
  assert.deepEqual(buildProviderEnv({ provider: "claude", kind: "version", sourceEnv: {} }), {});
});

test("Keychain compatibility: HOME and CODEX_HOME are never removed or rewritten", () => {
  const env = buildProviderEnv({ provider: "codex", kind: "exec", sourceEnv: { HOME: "/Users/o", CODEX_HOME: "/Users/o/.codex", PATH: "/bin", OPENAI_API_KEY: CANARY } });
  assert.equal(env.HOME, "/Users/o");
  assert.equal(env.CODEX_HOME, "/Users/o/.codex");
  const claude = buildProviderEnv({ provider: "claude", kind: "exec", sourceEnv: { HOME: "/Users/o", USER: "o", ANTHROPIC_API_KEY: CANARY } });
  assert.deepEqual(claude, { HOME: "/Users/o", USER: "o" });
});

test("caller keep list adds named non-billing variables and refuses billing ones", () => {
  const env = buildProviderEnv({ provider: "opencode", kind: "exec", sourceEnv: { PATH: "/bin", KAIRO_MARKER: "m" }, keep: ["KAIRO_MARKER"] });
  assert.equal(env.KAIRO_MARKER, "m");
  assert.throws(() => buildProviderEnv({ provider: "codex", kind: "exec", sourceEnv: { OPENAI_API_KEY: CANARY }, keep: ["OPENAI_API_KEY"] }), (error) => {
    assert.ok(error instanceof ProviderEnvPolicyError);
    assert.doesNotMatch(error.message, new RegExp(CANARY));
    return true;
  });
});

test("assertProviderEnv throws with variable names only, never values", () => {
  for (const [provider, kind, bad] of [
    ["codex", "exec", { OPENAI_API_KEY: CANARY, CODEX_API_KEY: CANARY }],
    ["claude", "exec", { ANTHROPIC_API_KEY: CANARY }],
    ["cursor", "login-status", { CURSOR_API_KEY: CANARY }],
    ["pi", "usage", { OPENAI_API_KEY: CANARY }],
    ["generic", "probe", { OPENROUTER_API_KEY: CANARY }]
  ]) {
    assert.throws(() => assertProviderEnv({ provider, kind, env: { PATH: "/bin", ...bad } }), (error) => {
      assert.ok(error instanceof ProviderEnvPolicyError);
      assert.equal(error.name, "ProviderEnvPolicyError");
      assert.deepEqual([...error.variables].sort(), Object.keys(bad).sort());
      const text = `${error.message} ${JSON.stringify(error)} ${error.stack}`;
      assert.doesNotMatch(text, new RegExp(CANARY));
      for (const key of Object.keys(bad)) assert.match(error.message, new RegExp(key));
      assert.match(error.message, /no API-key fallback/i);
      return true;
    });
  }
  // A provider's own opt-in is accepted only for that provider and kind.
  assert.doesNotThrow(() => assertProviderEnv({ provider: "cursor", kind: "exec", env: { CURSOR_API_KEY: CANARY } }));
  assert.throws(() => assertProviderEnv({ provider: "codex", kind: "exec", env: { CURSOR_API_KEY: CANARY } }), ProviderEnvPolicyError);
});

test("unknown provider or kind fails explicitly", () => {
  assert.throws(() => buildProviderEnv({ provider: "nope", kind: "exec", sourceEnv: {} }), ProviderEnvPolicyError);
  assert.throws(() => buildProviderEnv({ provider: "codex", kind: "nope", sourceEnv: {} }), ProviderEnvPolicyError);
  assert.throws(() => assertProviderEnv({ provider: "nope", kind: "exec", env: {} }), ProviderEnvPolicyError);
});

test("denylist mode exists only for generic and only with a stated reason", () => {
  const source = { PATH: "/bin", ODD_VAR: "kept", OPENAI_API_KEY: CANARY, GEMINI_API_KEY: CANARY };
  assert.throws(() => buildProviderEnv({ provider: "generic", kind: "probe", sourceEnv: source, denylistReason: "" }), ProviderEnvPolicyError);
  assert.throws(() => buildProviderEnv({ provider: "codex", kind: "exec", sourceEnv: source, denylistReason: "because" }), ProviderEnvPolicyError);
  const env = buildProviderEnv({ provider: "generic", kind: "probe", sourceEnv: source, denylistReason: "user-selected command needs the whole caller env" });
  assert.deepEqual(env, { PATH: "/bin", ODD_VAR: "kept" });
  assert.equal(providerEnvPolicy("generic", "probe").mode, "allowlist");
  assert.equal(providerEnvPolicy("generic", "probe", { denylistReason: "r" }).mode, "denylist");
});

test("policy description is names-only and flags pay-per-token-by-nature opt-ins", () => {
  const pi = providerEnvPolicy("pi", "review");
  assert.equal(pi.payPerTokenByNature, true);
  assert.ok(pi.optIn.includes("OPENAI_API_KEY"));
  assert.deepEqual(providerEnvPolicy("codex", "exec").optIn, []);
  assert.equal(providerEnvPolicy("codex", "exec").payPerTokenByNature, false);
  const record = describeProviderEnv({ provider: "codex", kind: "exec", env: { PATH: "/bin", CODEX_HOME: CANARY } });
  assert.deepEqual(record, { provider: "codex", kind: "exec", mode: "allowlist", variables: ["CODEX_HOME", "PATH"] });
  assert.doesNotMatch(JSON.stringify(record), new RegExp(CANARY));
});

test("createProviderSpawn rebuilds the env from the caller options at the launch boundary", () => {
  const calls = [];
  const fake = (command, args, options) => { calls.push({ command, args, options }); return { pid: 1 }; };
  const records = [];
  const spawn = createProviderSpawn({ provider: "codex", kind: "exec", spawnImpl: fake, onRecord: (record) => records.push(record) });
  const source = { ...NEEDED, OPENAI_API_KEY: CANARY, CODEX_HOME: "/c" };
  spawn("codex", ["exec"], { cwd: "/w", env: source, stdio: "pipe" });
  assert.equal(calls.length, 1);
  assert.equal(Object.hasOwn(calls[0].options.env, "OPENAI_API_KEY"), false);
  assert.equal(calls[0].options.env.CODEX_HOME, "/c");
  assert.equal(calls[0].options.cwd, "/w");
  assert.equal(calls[0].options.stdio, "pipe");
  assert.ok(source.OPENAI_API_KEY, "caller env not mutated");
  assert.equal(records.length, 1);
  assert.doesNotMatch(JSON.stringify(records), new RegExp(CANARY));
  const sync = createProviderSpawnSync({ provider: "claude", kind: "version", spawnImpl: (c, a, o) => ({ status: 0, options: o }) });
  assert.deepEqual(Object.keys(sync("claude", ["--version"], { env: { PATH: "/bin", ANTHROPIC_API_KEY: CANARY } }).options.env), ["PATH"]);
});

test("spawnProvider never starts the process when the final env violates the policy", () => {
  let started = false;
  const spawn = createProviderSpawn({ provider: "codex", kind: "exec", spawnImpl: () => { started = true; return {}; }, extraEnv: { CODEX_API_KEY: CANARY } });
  assert.throws(() => spawn("codex", [], { env: { PATH: "/bin" } }), (error) => {
    assert.ok(error instanceof ProviderEnvPolicyError);
    assert.doesNotMatch(error.message, new RegExp(CANARY));
    return true;
  });
  assert.equal(started, false);
});

test("fake binary end to end: minimal env, canary absent from stdout, stderr, error and records", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "provider-env-e2e-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const script = join(root, "dump-env.mjs");
  await writeFile(script, "process.stdout.write(JSON.stringify(process.env)); process.stderr.write('done');\n");
  const source = { ...NEEDED, ...Object.fromEntries(BILLING_SAMPLE.map((key) => [key, CANARY])), UNRELATED_SECRET_TOKEN: CANARY, CODEX_HOME: "/home/someone/.codex" };
  const records = [];
  const result = spawnProviderSync({
    provider: "codex", kind: "exec", command: process.execPath, args: [script], sourceEnv: source,
    options: { encoding: "utf8" }, onRecord: (record) => records.push(record)
  });
  assert.equal(result.status, 0);
  const seen = JSON.parse(result.stdout);
  const allowed = new Set(buildProviderEnvKeys("codex", "exec"));
  assert.deepEqual(Object.keys(seen).filter((key) => !allowed.has(key) && !isRuntimeAdded(key)), []);
  assert.equal(seen.CODEX_HOME, "/home/someone/.codex");
  assert.equal(seen.PATH, NEEDED.PATH);
  assert.doesNotMatch(result.stdout + result.stderr + JSON.stringify(records), new RegExp(CANARY));

  // async variant through the real spawn
  const child = spawnProvider({ provider: "claude", kind: "exec", command: process.execPath, args: [script], sourceEnv: source, options: { stdio: ["ignore", "pipe", "pipe"] } });
  let out = "", err = "";
  child.stdout.on("data", (chunk) => { out += chunk; });
  child.stderr.on("data", (chunk) => { err += chunk; });
  await new Promise((resolve) => child.on("close", resolve));
  const seenClaude = JSON.parse(out);
  assert.equal(Object.hasOwn(seenClaude, "CODEX_HOME"), false);
  assert.equal(seenClaude.CLAUDE_CONFIG_DIR, undefined);
  assert.equal(Object.keys(seenClaude).some(isBillingEnvKey), false);
  assert.doesNotMatch(out + err, new RegExp(CANARY));

  // a violating env throws a safe error and starts nothing
  let thrown;
  try {
    spawnProviderSync({ provider: "codex", kind: "exec", command: process.execPath, args: [script], sourceEnv: source, extraEnv: { OPENAI_API_KEY: CANARY } });
  } catch (error) { thrown = error; }
  assert.ok(thrown instanceof ProviderEnvPolicyError);
  assert.doesNotMatch(`${thrown.message}${thrown.stack}`, new RegExp(CANARY));
});

// Keys the allowlist can ever produce for a provider and kind, derived from the public API only.
function buildProviderEnvKeys(provider, kind) {
  const everything = {};
  for (const key of [...Object.keys(NEEDED), ...Object.values(PROVIDER_HOME), ...BILLING_SAMPLE]) everything[key] = "v";
  return Object.keys(buildProviderEnv({ provider, kind, sourceEnv: everything }));
}
// Node itself may add a few variables to a child; they are not part of the policy.
function isRuntimeAdded(key) { return ["__CF_USER_TEXT_ENCODING", "PWD", "SHLVL", "_", "OLDPWD", "NODE_CHANNEL_FD"].includes(key); }
