import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PROVIDER_ENV_PROVIDERS, PROVIDER_ENV_KINDS, BILLING_ENV_KEYS, ProviderEnvPolicyError,
  isBillingEnvKey, isSecretEnvKey, buildProviderEnv, assertProviderEnv, describeProviderEnv, providerEnvPolicy,
  createProviderSpawn, createProviderSpawnSync, spawnProvider, spawnProviderSync, portableProviderEnvPolicy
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
// Provider -> kinds in which its own API-credential variables could ever be carried, and whether that needs consent.
// "required": stripped unless an authorization scoped to exactly that provider and kind is given (cursor, pi, gemini, opencode).
// opencode additionally needs the authorization to name the tier ("go" or "zen"): the Go plan key and the Zen PAYG key share one name.
const BILLING = {
  cursor: { keys: ["CURSOR_API_KEY", "CURSOR_API_ENDPOINT"], kinds: ["exec", "models", "usage", "auth-status", "probe"], consent: "required" },
  opencode: { keys: ["OPENCODE_API_KEY"], kinds: ["exec", "models", "usage", "auth-status", "probe"], consent: "required" },
  pi: { keys: ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENAI_BASE_URL", "GOOGLE_API_KEY", "GEMINI_API_KEY"], kinds: ["exec", "review"], consent: "required" },
  gemini: { keys: ["GEMINI_API_KEY", "GOOGLE_API_KEY"], kinds: ["exec"], consent: "required" }
};
const billingKeys = (provider, kind) => (BILLING[provider]?.kinds.includes(kind) ? BILLING[provider].keys : []);
// Without any authorization no provider key survives: a key in the environment is never consent.
const optedIn = () => [];
// An opencode authorization must name the tier; "zen" is the metered one.
const authFor = (provider, kind, extra = {}) => ({ provider, kind, authorizedBy: "owner-test", reason: "controlled test", ...(provider === "opencode" ? { tier: "zen" } : {}), ...extra });
const ALL_PROVIDERS = ["claude", "codex", "opencode", "pi", "cursor", "gemini", "generic"];
const ALL_KINDS = ["exec", "review", "usage", "models", "auth-status", "login-status", "sandbox", "probe", "version"];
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
// Kept only for the Claude kinds that talk to the subscription. models, version, login-status and sandbox never carry it.
const OAUTH_KINDS = ["exec", "auth-status", "usage", "probe"];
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
  // A provider's own key is accepted only with an authorization for exactly that provider and kind.
  assert.throws(() => assertProviderEnv({ provider: "cursor", kind: "exec", env: { CURSOR_API_KEY: CANARY } }), ProviderEnvPolicyError);
  assert.doesNotThrow(() => assertProviderEnv({ provider: "cursor", kind: "exec", env: { CURSOR_API_KEY: CANARY }, authorization: authFor("cursor", "exec") }));
  assert.throws(() => assertProviderEnv({ provider: "opencode", kind: "exec", env: { OPENCODE_API_KEY: CANARY } }), ProviderEnvPolicyError);
  assert.doesNotThrow(() => assertProviderEnv({ provider: "opencode", kind: "exec", env: { OPENCODE_API_KEY: CANARY }, authorization: authFor("opencode", "exec") }));
  assert.throws(() => assertProviderEnv({ provider: "codex", kind: "exec", env: { CURSOR_API_KEY: CANARY }, authorization: authFor("cursor", "exec") }), ProviderEnvPolicyError);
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

test("policy description is names-only and flags pay-per-token-by-nature keys that need authorization", () => {
  const pi = providerEnvPolicy("pi", "review");
  assert.equal(pi.payPerTokenByNature, true);
  assert.equal(pi.authorizationRequired, true);
  assert.equal(pi.authorized, false);
  assert.ok(pi.optIn.includes("OPENAI_API_KEY"));
  assert.deepEqual(providerEnvPolicy("codex", "exec").optIn, []);
  assert.equal(providerEnvPolicy("codex", "exec").payPerTokenByNature, false);
  const record = describeProviderEnv({ provider: "codex", kind: "exec", env: { PATH: "/bin", CODEX_HOME: CANARY } });
  assert.deepEqual(record, { provider: "codex", kind: "exec", mode: "allowlist", modality: "subscription", variables: ["CODEX_HOME", "PATH"] });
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

// ---- P1-C closure part C: consent model, modality, secrets and generic trust boundary ----

const GATED = ["pi", "gemini", "cursor", "opencode"];
const KEYS_ENV = () => ({ ...NEEDED, ...Object.fromEntries(BILLING_SAMPLE.map((key) => [key, CANARY])) });

for (const provider of ALL_PROVIDERS) {
  for (const kind of ALL_KINDS) {
    test(`consent ${provider}/${kind}: a key in the source env is never consent, an exact authorization is`, () => {
      const source = KEYS_ENV();
      // 1. no authorization: no provider key survives, whatever the environment holds.
      const without = buildProviderEnv({ provider, kind, sourceEnv: source });
      for (const key of BILLING_SAMPLE) assert.equal(Object.hasOwn(without, key), optedIn(provider, kind).includes(key), `${provider}/${kind} ${key} without authorization`);
      // 2. an authorization for exactly this provider and kind admits only that provider's own keys for that kind.
      const authorized = buildProviderEnv({ provider, kind, sourceEnv: source, authorization: authFor(provider, kind) });
      const expected = billingKeys(provider, kind);
      for (const key of BILLING_SAMPLE) assert.equal(Object.hasOwn(authorized, key), expected.includes(key), `${provider}/${kind} ${key} with authorization`);
      assert.doesNotThrow(() => assertProviderEnv({ provider, kind, env: authorized, authorization: authFor(provider, kind) }));
      // 3. the authorized env is refused when asserted without the authorization (the boundary re-checks consent).
      if (GATED.includes(provider) && expected.length) {
        assert.throws(() => assertProviderEnv({ provider, kind, env: authorized }), ProviderEnvPolicyError, `${provider}/${kind} assert without authorization`);
      }
    });
  }
}

test("authorization scope isolation: provider and kind must both match exactly", () => {
  const source = KEYS_ENV();
  const keysOf = (env) => Object.keys(env).filter(isBillingEnvKey).sort();
  // pi/exec never admits pi/review, gemini or cursor
  for (const [provider, kind] of [["pi", "review"], ["gemini", "exec"], ["cursor", "exec"], ["pi", "usage"], ["codex", "exec"], ["claude", "exec"], ["generic", "exec"]]) {
    assert.deepEqual(keysOf(buildProviderEnv({ provider, kind, sourceEnv: source, authorization: authFor("pi", "exec") })), optedIn(provider, kind).slice().sort(), `${provider}/${kind}`);
  }
  assert.deepEqual(keysOf(buildProviderEnv({ provider: "pi", kind: "exec", sourceEnv: source, authorization: authFor("pi", "exec") })), [...BILLING.pi.keys].sort());
  // gemini/exec never admits pi keys that gemini does not own, and cursor never admits gemini keys
  assert.deepEqual(keysOf(buildProviderEnv({ provider: "gemini", kind: "exec", sourceEnv: source, authorization: authFor("gemini", "exec") })), [...BILLING.gemini.keys].sort());
  // an authorization names no wildcard: "*" and an empty scope admit nothing
  for (const bad of [{ provider: "*", kind: "exec" }, { provider: "pi", kind: "*" }]) {
    assert.deepEqual(keysOf(buildProviderEnv({ provider: "pi", kind: "exec", sourceEnv: source, authorization: { ...bad, authorizedBy: "o", reason: "r" } })), []);
  }
  // an authorization never admits a codex or claude billing route
  for (const provider of ["codex", "claude"]) {
    assert.deepEqual(keysOf(buildProviderEnv({ provider, kind: "exec", sourceEnv: source, authorization: authFor(provider, "exec") })), []);
  }
});

test("a malformed authorization is refused with names only, never read as consent", () => {
  for (const bad of [{}, { provider: "pi", kind: "exec" }, { provider: "pi", kind: "exec", authorizedBy: "", reason: "r" },
    { provider: "pi", kind: "exec", authorizedBy: "o", reason: " " }, { provider: "pi", kind: "exec", authorizedBy: 7, reason: "r" }, "pi/exec", ["pi"]]) {
    assert.throws(() => buildProviderEnv({ provider: "pi", kind: "exec", sourceEnv: KEYS_ENV(), authorization: bad }), (error) => {
      assert.ok(error instanceof ProviderEnvPolicyError);
      assert.equal(error.code, "provider_env_authorization_invalid");
      assert.doesNotMatch(`${error.message}${JSON.stringify(error)}`, new RegExp(CANARY));
      return true;
    });
    assert.throws(() => createProviderSpawn({ provider: "pi", kind: "exec", authorization: bad }), ProviderEnvPolicyError);
  }
});

test("keep and extraEnv cannot bypass consent for a gated provider", () => {
  for (const provider of GATED) {
    const kind = BILLING[provider].kinds[0];
    const key = BILLING[provider].keys[0];
    assert.throws(() => buildProviderEnv({ provider, kind, sourceEnv: { [key]: CANARY }, keep: [key] }), ProviderEnvPolicyError, `${provider} keep`);
    const spawn = createProviderSpawn({ provider, kind, spawnImpl: () => { throw new Error("must not start"); }, extraEnv: { [key]: CANARY } });
    assert.throws(() => spawn("x", [], { env: { PATH: "/bin" } }), ProviderEnvPolicyError, `${provider} extraEnv`);
    // with the exact authorization both are legitimate
    assert.equal(buildProviderEnv({ provider, kind, sourceEnv: { [key]: CANARY }, keep: [key], authorization: authFor(provider, kind) })[key], CANARY);
  }
});

test("the authorization use is recorded with names only: provider, kind, authorizedBy and variable names", () => {
  const records = [];
  const calls = [];
  const spawn = createProviderSpawn({
    provider: "gemini", kind: "exec", spawnImpl: (c, a, o) => { calls.push(o.env); return {}; },
    authorization: { provider: "gemini", kind: "exec", authorizedBy: "owner-test", reason: `reason text ${CANARY}-reason` },
    onRecord: (record) => records.push(record)
  });
  spawn("gemini", [], { env: { ...NEEDED, GEMINI_API_KEY: CANARY, GOOGLE_API_KEY: CANARY, OPENAI_API_KEY: CANARY } });
  assert.equal(calls[0].GEMINI_API_KEY, CANARY);
  assert.equal(Object.hasOwn(calls[0], "OPENAI_API_KEY"), false);
  assert.equal(records.length, 1);
  assert.equal(records[0].modality, "api-key-authorized");
  assert.deepEqual(records[0].authorization, { provider: "gemini", kind: "exec", authorizedBy: "owner-test", variables: ["GEMINI_API_KEY", "GOOGLE_API_KEY"] });
  assert.doesNotMatch(JSON.stringify(records), new RegExp(CANARY), "neither a value nor the reason text is recorded");
  // authorization given but no key present: not "used", modality stays unverified
  const quiet = [];
  createProviderSpawn({ provider: "gemini", kind: "exec", spawnImpl: () => ({}), authorization: authFor("gemini", "exec"), onRecord: (r) => quiet.push(r) })("gemini", [], { env: NEEDED });
  assert.equal(quiet[0].modality, "none-verified");
  assert.equal(Object.hasOwn(quiet[0], "authorization"), false);
  // a record without authorization never mentions one, even when the env held keys
  const none = [];
  createProviderSpawn({ provider: "pi", kind: "exec", spawnImpl: () => ({}), onRecord: (r) => none.push(r) })("pi", [], { env: { ...NEEDED, OPENAI_API_KEY: CANARY } });
  assert.equal(none[0].modality, "none-verified");
  assert.equal(Object.hasOwn(none[0], "authorization"), false);
  assert.deepEqual(none[0].variables.filter(isBillingEnvKey), []);
});

test("modality is metadata of the route: subscription, api-key-authorized or none-verified, unverified never subscription", () => {
  const modality = (provider, kind = "exec", authorization) => describeProviderEnv({ provider, kind, env: buildProviderEnv({ provider, kind, sourceEnv: KEYS_ENV(), authorization }), authorization }).modality;
  assert.equal(modality("claude"), "subscription");
  assert.equal(modality("codex"), "subscription");
  assert.equal(modality("cursor"), "subscription");
  assert.equal(modality("pi"), "none-verified");
  assert.equal(modality("gemini"), "none-verified");
  assert.equal(modality("opencode"), "none-verified");
  assert.equal(modality("generic"), "none-verified");
  assert.equal(modality("pi", "exec", authFor("pi", "exec")), "api-key-authorized");
  assert.equal(modality("cursor", "exec", authFor("cursor", "exec")), "api-key-authorized");
  // an authorization for another scope does not change the modality
  assert.equal(modality("gemini", "exec", authFor("pi", "exec")), "none-verified");
  assert.equal(providerEnvPolicy("pi", "exec").modality, "none-verified");
  assert.equal(providerEnvPolicy("pi", "exec", { authorization: authFor("pi", "exec") }).modality, "api-key-authorized");
});

test("cursor: keys disabled by default for every automatic kind while the login session variables survive", () => {
  const source = { ...NEEDED, CURSOR_API_KEY: CANARY, CURSOR_API_ENDPOINT: "https://example.invalid", PI_CODING_AGENT_DIR: "/p" };
  for (const kind of ["exec", "models", "usage", "auth-status", "probe", "login-status", "version", "sandbox"]) {
    const env = buildProviderEnv({ provider: "cursor", kind, sourceEnv: source });
    assert.equal(Object.hasOwn(env, "CURSOR_API_KEY"), false, `cursor/${kind} key`);
    assert.equal(Object.hasOwn(env, "CURSOR_API_ENDPOINT"), false, `cursor/${kind} endpoint`);
    assert.equal(env.HOME, NEEDED.HOME, `cursor/${kind} HOME (the login session lives in the cursor-agent config home and Keychain)`);
    assert.equal(env.XDG_CONFIG_HOME, NEEDED.XDG_CONFIG_HOME);
    assert.equal(env.XDG_DATA_HOME, NEEDED.XDG_DATA_HOME);
    assert.equal(env.XDG_CACHE_HOME, NEEDED.XDG_CACHE_HOME);
    assert.equal(Object.hasOwn(env, "PI_CODING_AGENT_DIR"), false);
    assert.doesNotThrow(() => assertProviderEnv({ provider: "cursor", kind, env }));
  }
  assert.equal(buildProviderEnv({ provider: "cursor", kind: "probe", sourceEnv: source, authorization: authFor("cursor", "probe") }).CURSOR_API_KEY, CANARY);
});

test("pi and gemini keep only HOME/XDG and the Pi config home as login-related variables (no OAuth modality is verified)", () => {
  const source = { ...NEEDED, PI_CODING_AGENT_DIR: "/pi", GEMINI_CLI_HOME: "/g", GOOGLE_APPLICATION_CREDENTIALS: "/cred.json", GOOGLE_CLOUD_PROJECT: "p" };
  const pi = buildProviderEnv({ provider: "pi", kind: "exec", sourceEnv: source });
  assert.equal(pi.PI_CODING_AGENT_DIR, "/pi");
  assert.equal(pi.HOME, NEEDED.HOME);
  const gemini = buildProviderEnv({ provider: "gemini", kind: "exec", sourceEnv: source });
  assert.equal(gemini.HOME, NEEDED.HOME);
  for (const env of [pi, gemini]) {
    for (const key of ["GEMINI_CLI_HOME", "GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CLOUD_PROJECT"]) assert.equal(Object.hasOwn(env, key), false, `${key} is not invented as a login variable`);
  }
  assert.equal(Object.hasOwn(gemini, "PI_CODING_AGENT_DIR"), false);
});

// CLAUDE_CODE_OAUTH_TOKEN is a secret even though it is a subscription credential, not billing.
test("token matrix: kept only for claude exec, auth-status, usage and probe", () => {
  for (const provider of ALL_PROVIDERS) {
    for (const kind of ALL_KINDS) {
      const env = buildProviderEnv({ provider, kind, sourceEnv: { ...NEEDED, [OAUTH]: CANARY } });
      assert.equal(Object.hasOwn(env, OAUTH), provider === "claude" && OAUTH_KINDS.includes(kind), `${provider}/${kind}`);
    }
  }
  for (const kind of ["version", "models", "login-status", "sandbox", "review"]) {
    assert.equal(Object.hasOwn(buildProviderEnv({ provider: "claude", kind, sourceEnv: { [OAUTH]: CANARY } }), OAUTH), false, `claude/${kind}`);
  }
});

test("token never reaches generic denylist commands, pi, gemini or codex, even through keep (except the claude host session)", () => {
  const source = { PATH: "/bin", [OAUTH]: CANARY };
  assert.equal(Object.hasOwn(buildProviderEnv({ provider: "generic", kind: "exec", sourceEnv: source, denylistReason: "r" }), OAUTH), false);
  assert.equal(Object.hasOwn(buildProviderEnv({ provider: "generic", kind: "probe", sourceEnv: source, denylistReason: "r" }), OAUTH), false);
  for (const provider of ["pi", "gemini", "codex", "cursor", "opencode"]) {
    assert.throws(() => buildProviderEnv({ provider, kind: "exec", sourceEnv: source, keep: [OAUTH] }), (error) => {
      assert.ok(error instanceof ProviderEnvPolicyError);
      assert.doesNotMatch(`${error.message}${JSON.stringify(error)}`, new RegExp(CANARY));
      assert.deepEqual([...error.variables], [OAUTH]);
      return true;
    }, provider);
  }
  // a generic host session of the claude CLI names it explicitly (continue.js, host claude only)
  assert.equal(buildProviderEnv({ provider: "generic", kind: "exec", sourceEnv: source, denylistReason: "r", keep: [OAUTH] })[OAUTH], CANARY);
});

test("generic denylist strips billing and every known secret-bearing name; keep is explicit and never covers billing", () => {
  const secrets = {
    GH_TOKEN: CANARY, GITHUB_TOKEN: CANARY, NPM_TOKEN: CANARY, NODE_AUTH_TOKEN: CANARY, AWS_ACCESS_KEY_ID: CANARY, AWS_SECRET_ACCESS_KEY: CANARY,
    AWS_SESSION_TOKEN: CANARY, AZURE_CLIENT_SECRET: CANARY, GOOGLE_APPLICATION_CREDENTIALS: "/cred.json", HF_TOKEN: CANARY,
    SSH_AUTH_SOCK: "/agent.sock", SSH_AGENT_PID: "42", [OAUTH]: CANARY, DEPLOY_PASSWORD: CANARY, STRIPE_SECRET_KEY: CANARY, MY_SERVICE_API_KEY: CANARY,
    SOME_PRIVATE_KEY: CANARY
  };
  const harmless = { PATH: "/bin", HOME: "/h", EDITOR: "nvim", GIT_SSH_COMMAND: "ssh -F /dev/null", GIT_AUTHOR_NAME: "n", TOKENIZERS_PARALLELISM: "false", ODD_VAR: "kept" };
  const source = { ...harmless, ...secrets, ...Object.fromEntries(BILLING_SAMPLE.map((key) => [key, CANARY])) };
  const env = buildProviderEnv({ provider: "generic", kind: "exec", sourceEnv: source, denylistReason: "reason" });
  assert.deepEqual(env, harmless);
  assert.equal(isSecretEnvKey("gh_token"), true);
  assert.equal(isSecretEnvKey("PATH"), false);
  // explicit keep of a secret name, never of billing
  const kept = buildProviderEnv({ provider: "generic", kind: "exec", sourceEnv: source, denylistReason: "reason", keep: ["SSH_AUTH_SOCK", "SSH_AGENT_PID"] });
  assert.deepEqual(kept, { ...harmless, SSH_AUTH_SOCK: "/agent.sock", SSH_AGENT_PID: "42" });
  assert.throws(() => buildProviderEnv({ provider: "generic", kind: "exec", sourceEnv: source, denylistReason: "reason", keep: ["OPENAI_API_KEY"] }), ProviderEnvPolicyError);
  assert.throws(() => buildProviderEnv({ provider: "generic", kind: "exec", sourceEnv: source, denylistReason: "reason", keep: ["CURSOR_API_KEY"], authorization: authFor("cursor", "exec") }), ProviderEnvPolicyError);
});

test("token canary never appears in records, errors or the spawned child output of any provider launch", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "provider-env-token-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const script = join(root, "dump-env.mjs");
  await writeFile(script, "process.stdout.write(JSON.stringify(Object.keys(process.env)));\n");
  const source = { ...NEEDED, [OAUTH]: CANARY, GH_TOKEN: CANARY, SSH_AUTH_SOCK: "/s" };
  const records = [];
  const seen = {};
  for (const provider of ["claude", "codex", "pi", "gemini", "cursor", "opencode"]) {
    for (const kind of ["exec", "version"]) {
      const result = spawnProviderSync({ provider, kind, command: process.execPath, args: [script], sourceEnv: source, options: { encoding: "utf8" }, onRecord: (record) => records.push(record) });
      seen[`${provider}/${kind}`] = JSON.parse(result.stdout);
      assert.doesNotMatch(result.stdout + result.stderr, new RegExp(CANARY));
    }
  }
  assert.ok(seen["claude/exec"].includes(OAUTH));
  assert.equal(seen["claude/version"].includes(OAUTH), false);
  for (const [name, keys] of Object.entries(seen)) {
    assert.equal(keys.includes("GH_TOKEN"), false, name);
    assert.equal(keys.includes("SSH_AUTH_SOCK"), false, name);
    if (name !== "claude/exec") assert.equal(keys.includes(OAUTH), false, name);
  }
  assert.doesNotMatch(JSON.stringify(records), new RegExp(CANARY));
  let thrown;
  try { buildProviderEnv({ provider: "pi", kind: "exec", sourceEnv: source, keep: [OAUTH] }); } catch (error) { thrown = error; }
  assert.doesNotMatch(`${thrown.message}${thrown.stack}${JSON.stringify(thrown)}`, new RegExp(CANARY));
});

// Keys the allowlist can ever produce for a provider and kind, derived from the public API only.
function buildProviderEnvKeys(provider, kind) {
  const everything = {};
  for (const key of [...Object.keys(NEEDED), ...Object.values(PROVIDER_HOME), ...BILLING_SAMPLE]) everything[key] = "v";
  return Object.keys(buildProviderEnv({ provider, kind, sourceEnv: everything }));
}
// Node itself may add a few variables to a child; they are not part of the policy.
function isRuntimeAdded(key) { return ["__CF_USER_TEXT_ENCODING", "PWD", "SHLVL", "_", "OLDPWD", "NODE_CHANNEL_FD"].includes(key); }

// portableProviderEnvPolicy is the plain-data export the shipped Pi template is generated from (scripts/gen-pi-portable-env.mjs).
test("portableProviderEnvPolicy(pi, exec) is plain frozen data that mirrors the canonical allowlist and rules", () => {
  assert.equal(typeof portableProviderEnvPolicy, "function");
  const policy = portableProviderEnvPolicy("pi", "exec");
  assert.equal(policy.provider, "pi");
  assert.equal(policy.kind, "exec");
  assert.ok(Object.isFrozen(policy));
  assert.deepEqual(JSON.parse(JSON.stringify(policy)), JSON.parse(JSON.stringify(policy)), "round-trips as JSON: no functions or regexps");
  const allowed = buildProviderEnvKeys("pi", "exec");
  for (const key of allowed) assert.ok(policy.allowKeys.includes(key) || /^LC_/.test(key), `${key} allowed by the builder but absent from the policy`);
  assert.ok(policy.allowKeys.includes("PI_CODING_AGENT_DIR"));
  for (const key of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "GH_TOKEN", "CODEX_HOME", "CLAUDE_CONFIG_DIR"]) {
    assert.ok(!policy.allowKeys.includes(key), `${key} must not be allowed for pi/exec`);
  }
  assert.deepEqual([...policy.billingKeys].sort(), [...BILLING_ENV_KEYS].sort());
  assert.ok(policy.secretKeys.includes("CLAUDE_CODE_OAUTH_TOKEN") && policy.secretKeys.includes("GH_TOKEN"));
  assert.ok(policy.billingPatterns.length >= 2 && policy.secretPatterns.length >= 2);
  assert.ok(!JSON.stringify(policy).includes(CANARY));
});

test("portableProviderEnvPolicy refuses the generic denylist provider and unknown names", () => {
  assert.throws(() => portableProviderEnvPolicy("generic", "exec"), ProviderEnvPolicyError);
  assert.throws(() => portableProviderEnvPolicy("nope", "exec"), ProviderEnvPolicyError);
  assert.throws(() => portableProviderEnvPolicy("pi", "nope"), ProviderEnvPolicyError);
});

// ---- Security closure after P1-C: OPENCODE_API_KEY consent and tier, GH_TOKEN setup secret ----

const OPENCODE_KINDS = ["exec", "models", "usage", "auth-status", "probe"];
const opencodeSource = () => ({ ...NEEDED, OPENCODE_API_KEY: CANARY, GH_TOKEN: CANARY });

test("opencode: OPENCODE_API_KEY is never consent; HOME and XDG keep opencode's own login store reachable", () => {
  for (const kind of ALL_KINDS) {
    const env = buildProviderEnv({ provider: "opencode", kind, sourceEnv: opencodeSource() });
    assert.equal(Object.hasOwn(env, "OPENCODE_API_KEY"), false, `opencode/${kind}`);
    // opencode's own login store is auth.json under HOME / XDG_DATA_HOME (opencode-usage.js readOpenCodeGoUsage): never stripped.
    assert.equal(env.HOME, NEEDED.HOME, `opencode/${kind} HOME`);
    assert.equal(env.XDG_DATA_HOME, NEEDED.XDG_DATA_HOME, `opencode/${kind} XDG_DATA_HOME`);
    assert.equal(env.XDG_CONFIG_HOME, NEEDED.XDG_CONFIG_HOME, `opencode/${kind} XDG_CONFIG_HOME`);
    assert.doesNotThrow(() => assertProviderEnv({ provider: "opencode", kind, env }));
  }
  const policy = providerEnvPolicy("opencode", "exec");
  assert.equal(policy.authorizationRequired, true);
  assert.equal(policy.authorized, false);
  assert.equal(policy.modality, "none-verified");
});

test("opencode: an authorization must name the tier go or zen, and a tier alone is not consent", () => {
  const bare = { provider: "opencode", kind: "exec", authorizedBy: "owner-test", reason: "controlled test" };
  for (const bad of [bare, { ...bare, tier: "" }, { ...bare, tier: "free" }, { ...bare, tier: "ZEN" }, { ...bare, tier: 1 }, { ...bare, tier: ["go"] }]) {
    assert.throws(() => buildProviderEnv({ provider: "opencode", kind: "exec", sourceEnv: opencodeSource(), authorization: bad }), (error) => {
      assert.ok(error instanceof ProviderEnvPolicyError);
      assert.equal(error.code, "provider_env_authorization_invalid");
      assert.doesNotMatch(`${error.message}${JSON.stringify(error)}`, new RegExp(CANARY));
      return true;
    }, JSON.stringify(bad));
    assert.throws(() => createProviderSpawn({ provider: "opencode", kind: "exec", authorization: bad }), ProviderEnvPolicyError);
  }
  for (const tier of ["go", "zen"]) {
    const env = buildProviderEnv({ provider: "opencode", kind: "exec", sourceEnv: opencodeSource(), authorization: { ...bare, tier } });
    assert.equal(env.OPENCODE_API_KEY, CANARY, tier);
  }
  // a tier on another provider's authorization is ignored and admits nothing for opencode
  assert.equal(Object.hasOwn(buildProviderEnv({ provider: "opencode", kind: "exec", sourceEnv: opencodeSource(), authorization: authFor("pi", "exec", { tier: "zen" }) }), "OPENCODE_API_KEY"), false);
});

test("opencode: authorization is scoped to provider and kind; keep and extraEnv cannot carry the key around it", () => {
  for (const kind of OPENCODE_KINDS) {
    for (const other of ALL_KINDS) {
      const env = buildProviderEnv({ provider: "opencode", kind: other, sourceEnv: opencodeSource(), authorization: authFor("opencode", kind) });
      assert.equal(Object.hasOwn(env, "OPENCODE_API_KEY"), kind === other, `auth ${kind} launching ${other}`);
    }
  }
  for (const provider of ["claude", "codex", "pi", "cursor", "gemini", "generic"]) {
    assert.equal(Object.hasOwn(buildProviderEnv({ provider, kind: "exec", sourceEnv: opencodeSource(), authorization: authFor("opencode", "exec") }), "OPENCODE_API_KEY"), false, provider);
  }
  assert.throws(() => buildProviderEnv({ provider: "opencode", kind: "exec", sourceEnv: opencodeSource(), keep: ["OPENCODE_API_KEY"] }), ProviderEnvPolicyError);
  const spawn = createProviderSpawn({ provider: "opencode", kind: "exec", spawnImpl: () => { throw new Error("must not start"); }, extraEnv: { OPENCODE_API_KEY: CANARY } });
  assert.throws(() => spawn("opencode", [], { env: { PATH: "/bin" } }), ProviderEnvPolicyError);
});

test("opencode modality: zen is metered api-key-authorized, go stays none-verified because the key cannot prove the tier", () => {
  const authorization = (tier) => authFor("opencode", "exec", { tier });
  const modalityOf = (tier) => {
    const env = buildProviderEnv({ provider: "opencode", kind: "exec", sourceEnv: opencodeSource(), authorization: authorization(tier) });
    return describeProviderEnv({ provider: "opencode", kind: "exec", env, authorization: authorization(tier) });
  };
  const zen = modalityOf("zen");
  assert.equal(zen.modality, "api-key-authorized");
  assert.deepEqual(zen.authorization, { provider: "opencode", kind: "exec", authorizedBy: "owner-test", variables: ["OPENCODE_API_KEY"], tier: "zen", tierVerified: false, consumption: "metered" });
  const go = modalityOf("go");
  assert.equal(go.modality, "none-verified");
  assert.deepEqual(go.authorization, { provider: "opencode", kind: "exec", authorizedBy: "owner-test", variables: ["OPENCODE_API_KEY"], tier: "go", tierVerified: false, consumption: "unverified" });
  assert.equal(providerEnvPolicy("opencode", "exec", { authorization: authorization("zen") }).modality, "api-key-authorized");
  assert.equal(providerEnvPolicy("opencode", "exec", { authorization: authorization("go") }).modality, "none-verified");
  // names only: neither the value nor the reason text is ever recorded; with no key in the env nothing is "used"
  assert.doesNotMatch(JSON.stringify([zen, go]), new RegExp(CANARY));
  const quiet = describeProviderEnv({ provider: "opencode", kind: "exec", env: NEEDED, authorization: authorization("zen") });
  assert.equal(quiet.modality, "none-verified");
  assert.equal(Object.hasOwn(quiet, "authorization"), false);
  // the tier is never inferred from the presence of the key
  const unauthorized = describeProviderEnv({ provider: "opencode", kind: "exec", env: buildProviderEnv({ provider: "opencode", kind: "exec", sourceEnv: opencodeSource() }) });
  assert.equal(unauthorized.modality, "none-verified");
  assert.equal(Object.hasOwn(unauthorized, "authorization"), false);
});

const AMBIENT_TOKENS = ["GH_TOKEN", "GITHUB_TOKEN", "NPM_TOKEN"];
const SETUP = { name: "GH_TOKEN", operation: "private-marketplace-clone", reason: `private marketplace clone ${CANARY}-reason` };

for (const provider of ALL_PROVIDERS.filter((name) => name !== "generic")) {
  for (const kind of ALL_KINDS) {
    test(`GH_TOKEN ${provider}/${kind}: GH_TOKEN, GITHUB_TOKEN and NPM_TOKEN never reach a provider process, whatever keep, extraEnv or setupSecret say`, () => {
      const source = { ...NEEDED, ...Object.fromEntries(AMBIENT_TOKENS.map((key) => [key, CANARY])) };
      const env = buildProviderEnv({ provider, kind, sourceEnv: source });
      for (const key of AMBIENT_TOKENS) assert.equal(Object.hasOwn(env, key), false, `${key} stripped`);
      for (const key of AMBIENT_TOKENS) {
        assert.throws(() => buildProviderEnv({ provider, kind, sourceEnv: source, keep: [key] }), (error) => {
          assert.ok(error instanceof ProviderEnvPolicyError);
          assert.deepEqual([...error.variables], [key]);
          assert.doesNotMatch(`${error.message}${JSON.stringify(error)}${error.stack}`, new RegExp(CANARY));
          return true;
        }, `${key} keep`);
        const calls = [];
        const spawn = createProviderSpawn({ provider, kind, spawnImpl: (c, a, o) => { calls.push(o); return {}; }, extraEnv: { [key]: CANARY } });
        assert.throws(() => spawn("x", [], { env: { PATH: "/bin" } }), ProviderEnvPolicyError, `${key} extraEnv`);
        assert.equal(calls.length, 0, `${key} extraEnv: nothing was spawned`);
        assert.throws(() => assertProviderEnv({ provider, kind, env: { PATH: "/bin", [key]: CANARY } }), ProviderEnvPolicyError, `${key} assert`);
      }
      // a setupSecret is for provider generic only: a provider launch that asks for it is refused, nothing is built
      assert.throws(() => buildProviderEnv({ provider, kind, sourceEnv: source, setupSecret: SETUP }), (error) => {
        assert.ok(error instanceof ProviderEnvPolicyError);
        assert.equal(error.code, "provider_env_setup_secret_refused");
        assert.doesNotMatch(`${error.message}${JSON.stringify(error)}${error.stack}`, new RegExp(CANARY));
        return true;
      });
      assert.throws(() => createProviderSpawn({ provider, kind, setupSecret: SETUP }), ProviderEnvPolicyError);
    });
  }
}

test("GH_TOKEN setupSecret: only generic/probe in denylist mode for the private marketplace clone, GH_TOKEN alone", () => {
  const source = { ...NEEDED, GH_TOKEN: CANARY, GITHUB_TOKEN: CANARY, NPM_TOKEN: CANARY, [OAUTH]: CANARY, OPENAI_API_KEY: CANARY, SSH_AUTH_SOCK: "/s" };
  const base = { provider: "generic", kind: "probe", sourceEnv: source, denylistReason: "claude plugin management needs the git, ssh and proxy environment" };
  // without the setupSecret nothing changes: GH_TOKEN is stripped
  assert.equal(Object.hasOwn(buildProviderEnv(base), "GH_TOKEN"), false);
  const env = buildProviderEnv({ ...base, setupSecret: SETUP });
  assert.equal(env.GH_TOKEN, CANARY);
  for (const key of ["GITHUB_TOKEN", "NPM_TOKEN", OAUTH, "OPENAI_API_KEY", "SSH_AUTH_SOCK"]) assert.equal(Object.hasOwn(env, key), false, key);
  assert.doesNotThrow(() => assertProviderEnv({ provider: "generic", kind: "probe", env, setupSecret: SETUP, denylistReason: base.denylistReason }));
  // the boundary re-checks: the same env without the setupSecret is refused
  assert.throws(() => assertProviderEnv({ provider: "generic", kind: "probe", env }), ProviderEnvPolicyError);
  // generic keep cannot name an ambient token any more: the setupSecret is the only way
  for (const key of AMBIENT_TOKENS) assert.throws(() => buildProviderEnv({ ...base, keep: [key] }), ProviderEnvPolicyError, key);
  // refused scopes: other kind, allowlist mode, other operation, other name, malformed
  for (const [overrides, code] of [
    [{ kind: "exec", setupSecret: SETUP }, "provider_env_setup_secret_refused"],
    [{ kind: "exec", denylistReason: undefined, setupSecret: SETUP }, "provider_env_setup_secret_refused"],
    [{ denylistReason: undefined, setupSecret: SETUP }, "provider_env_setup_secret_refused"],
    [{ setupSecret: { ...SETUP, operation: "anything-else" } }, "provider_env_setup_secret_refused"],
    [{ setupSecret: { ...SETUP, name: "GITHUB_TOKEN" } }, "provider_env_setup_secret_refused"],
    [{ setupSecret: { ...SETUP, name: "NPM_TOKEN" } }, "provider_env_setup_secret_refused"],
    [{ setupSecret: { ...SETUP, name: "gh_token" } }, "provider_env_setup_secret_refused"],
    [{ setupSecret: { name: "GH_TOKEN", operation: SETUP.operation } }, "provider_env_setup_secret_invalid"],
    [{ setupSecret: { ...SETUP, reason: " " } }, "provider_env_setup_secret_invalid"],
    [{ setupSecret: "GH_TOKEN" }, "provider_env_setup_secret_invalid"],
    [{ setupSecret: ["GH_TOKEN"] }, "provider_env_setup_secret_invalid"]
  ]) {
    assert.throws(() => buildProviderEnv({ ...base, ...overrides }), (error) => {
      assert.ok(error instanceof ProviderEnvPolicyError);
      assert.equal(error.code, code, JSON.stringify(overrides));
      assert.doesNotMatch(`${error.message}${JSON.stringify(error)}${error.stack}`, new RegExp(CANARY));
      return true;
    }, JSON.stringify(overrides));
  }
});

test("GH_TOKEN setupSecret: the record carries names only (name and operation), never the value or the reason", () => {
  const records = [];
  const seen = [];
  const spawn = createProviderSpawn({
    provider: "generic", kind: "probe", spawnImpl: (c, a, o) => { seen.push(o.env); return {}; }, denylistReason: "claude plugin management",
    setupSecret: SETUP, onRecord: (record) => records.push(record)
  });
  spawn("claude", ["plugin", "marketplace", "add", "x"], { env: { ...NEEDED, GH_TOKEN: CANARY, GITHUB_TOKEN: CANARY } });
  assert.equal(seen[0].GH_TOKEN, CANARY);
  assert.equal(Object.hasOwn(seen[0], "GITHUB_TOKEN"), false);
  assert.deepEqual(records[0].setupSecret, { name: "GH_TOKEN", operation: "private-marketplace-clone" });
  assert.ok(records[0].variables.includes("GH_TOKEN"));
  assert.doesNotMatch(JSON.stringify(records), new RegExp(CANARY), "neither the value nor the reason text is recorded");
  // no GH_TOKEN in the source: nothing was admitted, nothing is recorded
  const quiet = [];
  createProviderSpawn({ provider: "generic", kind: "probe", spawnImpl: () => ({}), denylistReason: "r", setupSecret: SETUP, onRecord: (r) => quiet.push(r) })("claude", [], { env: NEEDED });
  assert.equal(Object.hasOwn(quiet[0], "setupSecret"), false);
  // a launch without the setupSecret never mentions one
  const none = [];
  createProviderSpawn({ provider: "generic", kind: "probe", spawnImpl: () => ({}), denylistReason: "r", onRecord: (r) => none.push(r) })("claude", [], { env: { ...NEEDED, GH_TOKEN: CANARY } });
  assert.equal(Object.hasOwn(none[0], "setupSecret"), false);
  assert.equal(none[0].variables.includes("GH_TOKEN"), false);
});
