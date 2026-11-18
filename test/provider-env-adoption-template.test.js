import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  BILLING_ENV_KEYS, SECRET_ENV_KEYS, assertProviderEnv, buildProviderEnv, isBillingEnvKey, isSecretEnvKey, portableProviderEnvPolicy
} from "../src/global/runtime/provider-env.js";
import { ORCH_RUNTIME_ENV, buildOrchestratedRuntimeEnv } from "../src/global/runtime/run-strategy.js";
import { RUN_STRATEGIES } from "../src/global/runtime/orchestration/index.js";

// Adoption of the provider environment policy by the shipped Pi template (global-template/.../pi/kairo-minion.js). The template is
// copied to ~/.harness as ONE file and cannot import src/, so its policy is a block generated from provider-env.js between
// BEGIN/END markers. Every behavior test below launches a real fake `pi` binary (a script on a private PATH that dumps its
// environment to a scratch file); no real provider is started and process.env is never read or written for the launch.

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TEMPLATE_FILE = "global-template/components/orchestrator/extensions/pi/kairo-minion.js";
const TEMPLATE_PATH = join(ROOT, TEMPLATE_FILE);
const GENERATOR_PATH = join(ROOT, "scripts", "gen-pi-portable-env.mjs");
const template = await import(pathToFileURL(TEMPLATE_PATH).href);
const generator = existsSync(GENERATOR_PATH) ? await import(pathToFileURL(GENERATOR_PATH).href) : null;

const brief = { taskId: "task_1", parentTaskId: "task_root", objective: "obj", constraints: [], admittedPaths: ["a.js"], exitCriteria: ["summary"] };

// One canary per credential family. A canary value must never appear in a child environment, a handoff, an error or a status file.
const CANARIES = {
  OPENAI_API_KEY: "canary-openai-key", OPENAI_BASE_URL: "canary-openai-base", OPENAI_ORG_ID: "canary-openai-org", CODEX_API_KEY: "canary-codex-key",
  ANTHROPIC_API_KEY: "canary-anthropic-key", ANTHROPIC_AUTH_TOKEN: "canary-anthropic-token", CLAUDE_CODE_USE_BEDROCK: "canary-bedrock",
  CLAUDE_CODE_OAUTH_TOKEN: "canary-claude-oauth",
  GEMINI_API_KEY: "canary-gemini-key", GOOGLE_API_KEY: "canary-google-key", GOOGLE_GENERATIVE_AI_API_KEY: "canary-google-genai",
  OPENROUTER_API_KEY: "canary-openrouter", CURSOR_API_KEY: "canary-cursor-key", OPENCODE_API_KEY: "canary-opencode-key",
  AZURE_OPENAI_API_KEY: "canary-azure-openai",
  GH_TOKEN: "canary-gh-token", GITHUB_TOKEN: "canary-github-token", NPM_TOKEN: "canary-npm-token",
  AWS_ACCESS_KEY_ID: "canary-aws-id", AWS_SECRET_ACCESS_KEY: "canary-aws-secret", AWS_SESSION_TOKEN: "canary-aws-session",
  SSH_AUTH_SOCK: "canary-ssh-sock", MY_PRIVATE_SERVICE_TOKEN: "canary-suffix-token",
  UNEXPECTED_INHERITED_VAR: "canary-unexpected"
};
const LEGIT = {
  HOME: "/home/legit", USER: "legit", LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8", TERM: "xterm",
  XDG_CONFIG_HOME: "/home/legit/.config", XDG_DATA_HOME: "/home/legit/.local/share", XDG_CACHE_HOME: "/home/legit/.cache", XDG_STATE_HOME: "/home/legit/.state",
  HTTPS_PROXY: "http://proxy:8080", NO_PROXY: "localhost", SSL_CERT_FILE: "/etc/ssl/cert.pem", NODE_EXTRA_CA_CERTS: "/etc/ssl/extra.pem",
  PI_CODING_AGENT_DIR: "/home/legit/.pi/agent"
};
// Names a launched process may carry besides the policy output: the OS adds some of its own (macOS adds __CF_USER_TEXT_ENCODING).
const OS_ADDED = new Set(["__CF_USER_TEXT_ENCODING", "PWD", "SHLVL", "_", "OLDPWD"]);

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "kairo-pi-template-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const dump = join(dir, "child-env.json");
  const script = [
    `#!${process.execPath}`,
    `const fs = require("node:fs");`,
    `fs.writeFileSync(${JSON.stringify(dump)}, JSON.stringify({ env: process.env, args: process.argv.slice(2) }));`,
    `const payload = { taskId: "task_1", summary: "ok", decisions: [], files: [], risks: [], evidence: [] };`,
    `const message = { role: "assistant", content: [{ type: "text", text: JSON.stringify(payload) }] };`,
    `process.stdout.write(JSON.stringify({ type: "message_end", message }) + "\\n");`,
    ""
  ].join("\n");
  writeFileSync(join(bin, "pi"), script);
  chmodSync(join(bin, "pi"), 0o755);
  return { dir, bin, dump, read: () => JSON.parse(readFileSync(dump, "utf8")), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const allowedNames = (extra = []) => new Set([...portableProviderEnvPolicy("pi", "exec").allowKeys, "KAIRO_MINION_BRIEF", ...extra]);
const isLocale = (key) => /^LC_[A-Z_]+$/.test(key);
const assertNoCanary = (value, label) => {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  for (const canary of Object.values(CANARIES)) assert.ok(!text.includes(canary), `${label} leaks ${canary}`);
};

test("a Kairo-launched parent: the minion child gets the filtered environment plus its brief, and nothing else", async () => {
  const s = scratch();
  try {
    const raw = { ...CANARIES, ...LEGIT, PATH: s.bin };
    // What the supervisor hands the parent Pi: the pi/exec allowlist plus the orchestrated runtime variables kairo carries on purpose.
    const parentEnv = buildProviderEnv({
      provider: "pi", kind: "exec", keep: Object.values(ORCH_RUNTIME_ENV),
      sourceEnv: buildOrchestratedRuntimeEnv({ homeDir: "/h", rootRunId: "run_1", rootTaskId: "task_root", cliVersion: "1.2.3", strategy: RUN_STRATEGIES.ORCHESTRATED, baseEnv: raw })
    });
    assert.equal(parentEnv.KAIRO_ORCH_ROOT_RUN_ID, "run_1", "the parent receives the orchestration lineage");
    assertNoCanary(parentEnv, "parent env (adapter-filtered)");
    const handoff = await template.spawnMinionProcess({ brief, env: parentEnv });
    assert.equal(handoff.summary, "ok");
    const { env: childEnv } = s.read();
    const allowed = allowedNames();
    for (const key of Object.keys(childEnv)) assert.ok(allowed.has(key) || isLocale(key) || OS_ADDED.has(key), `unexpected child variable ${key}`);
    assert.match(childEnv.KAIRO_MINION_BRIEF, /brief\.json$/);
    for (const key of ["PATH", "HOME", "XDG_CONFIG_HOME", "PI_CODING_AGENT_DIR", "HTTPS_PROXY", "LC_ALL"]) assert.equal(childEnv[key], key === "PATH" ? s.bin : LEGIT[key], key);
    for (const key of Object.values(ORCH_RUNTIME_ENV)) assert.ok(!(key in childEnv), `${key} is not needed by the child (it only runs the path and budget guards)`);
    assertNoCanary(childEnv, "child env");
  } finally { s.cleanup(); }
});

test("a standalone template (raw environment): only allowed variables reach the child, every canary family is stripped", async () => {
  const s = scratch();
  try {
    const raw = { ...CANARIES, ...LEGIT, PATH: s.bin };
    const handoff = await template.spawnMinionProcess({ brief, env: raw });
    assert.equal(handoff.summary, "ok");
    const { env: childEnv } = s.read();
    for (const name of Object.keys(CANARIES)) assert.ok(!(name in childEnv), `${name} reached the child`);
    for (const [name, value] of Object.entries(LEGIT)) assert.equal(childEnv[name], value, `${name} (legit) was dropped`);
    assert.equal(childEnv.PATH, s.bin);
    const allowed = allowedNames();
    for (const key of Object.keys(childEnv)) assert.ok(allowed.has(key) || isLocale(key) || OS_ADDED.has(key), `unexpected child variable ${key}`);
    assertNoCanary(childEnv, "child env");
    assertNoCanary(handoff, "handoff");
  } finally { s.cleanup(); }
});

test("the launch never mutates the caller environment object nor process.env", async () => {
  const s = scratch();
  const saved = { PATH: process.env.PATH, probe: process.env.KAIRO_TEST_STANDALONE_TOKEN };
  try {
    const raw = { ...CANARIES, PATH: s.bin, HOME: "/home/legit" };
    await template.spawnMinionProcess({ brief, env: raw });
    assert.equal(process.env.PATH, saved.PATH);
    assert.equal(process.env.KAIRO_TEST_STANDALONE_TOKEN, saved.probe);
    assert.ok(!("OPENAI_API_KEY" in s.read().env));
    assert.deepEqual(Object.keys(raw).sort(), Object.keys({ ...CANARIES, PATH: 1, HOME: 1 }).sort(), "the caller object is not mutated");
  } finally { s.cleanup(); }
});

test("the portable policy refuses at the launch boundary: a tampered builder cannot reach spawn", async () => {
  const s = scratch();
  let spawned = 0;
  try {
    const raw = { ...CANARIES, ...LEGIT, PATH: s.bin };
    const spawnImpl = () => { spawned += 1; throw new Error("must not spawn"); };
    // A builder that lets the whole environment through (a weakened allowlist): the assertion is not injectable and still throws.
    await assert.rejects(
      () => template.spawnMinionProcess({ brief, env: raw, spawnImpl, buildEnv: (source) => ({ ...source }) }),
      (error) => {
        assert.equal(error.code, "provider_env_policy_violation");
        for (const name of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "GH_TOKEN", "NPM_TOKEN", "AWS_SECRET_ACCESS_KEY", "MY_PRIVATE_SERVICE_TOKEN"]) {
          assert.ok(error.message.includes(name), `names ${name}`);
          assert.ok(error.variables.includes(name), `variables lists ${name}`);
        }
        assert.ok(!error.message.includes("UNEXPECTED_INHERITED_VAR"), "an unknown, non-secret name is only filtered, not refused");
        assertNoCanary(error.message, "error message");
        assertNoCanary(error.variables, "error variables");
        return true;
      }
    );
    await assert.rejects(
      () => template.spawnMinionProcess({ brief, env: raw, spawnImpl, buildEnv: () => ({ PATH: s.bin, OPENAI_API_KEY: CANARIES.OPENAI_API_KEY }) }),
      (error) => error.code === "provider_env_policy_violation" && error.variables.join() === "OPENAI_API_KEY"
    );
    assert.equal(spawned, 0, "nothing was spawned");
    assert.ok(!existsSync(s.dump), "the fake pi never ran");
  } finally { s.cleanup(); }
});

test("the policy error is not retried by runMinionWithRetries and never leaks a value", async () => {
  const s = scratch();
  let spawned = 0;
  try {
    let attempts = 0;
    await assert.rejects(
      () => template.runMinionWithRetries({ brief, env: { ...CANARIES, PATH: s.bin }, buildEnv: (source) => ({ ...source }), spawnImpl: () => { spawned += 1; } }, { onAttempt: () => { attempts += 1; } }),
      (error) => error.code === "provider_env_policy_violation"
    );
    assert.equal(attempts, 1, "a refused environment is not a transient failure");
    assert.equal(spawned, 0);
  } finally { s.cleanup(); }
});

test("a canary never appears in the handoff, the error text or the minion status files", async () => {
  const s = scratch();
  try {
    const raw = { ...CANARIES, ...LEGIT, PATH: s.bin };
    const handoff = await template.spawnMinionProcess({ brief, env: raw });
    assertNoCanary(handoff, "handoff");
    const { env: childEnv, args } = s.read();
    assertNoCanary(args, "child argv");
    assertNoCanary(childEnv, "child env");
    const briefPath = childEnv.KAIRO_MINION_BRIEF;
    assert.ok(!existsSync(briefPath), "the scratch brief is removed after the run");
    assert.ok(!existsSync(template.minionStatusPath(briefPath)), "no status file is left behind");
  } finally { s.cleanup(); }
});

// --- Drift: the committed block is exactly what the canonical source generates, so no divergent list can exist. ---
test("the generator exists and the committed block equals a fresh regeneration from provider-env.js", () => {
  assert.ok(generator, "scripts/gen-pi-portable-env.mjs is missing");
  const source = readFileSync(TEMPLATE_PATH, "utf8");
  assert.equal(generator.replacePortableBlock(source), source, "regenerate with: node scripts/gen-pi-portable-env.mjs");
  assert.equal(generator.extractPortableBlock(source), generator.renderPortableBlock());
});

test("a hand-edited block is detected as drift (an extra credential name or a removed rule)", () => {
  assert.ok(generator, "generator missing");
  const source = readFileSync(TEMPLATE_PATH, "utf8");
  const tampered = source.replace('"PI_CODING_AGENT_DIR"', '"PI_CODING_AGENT_DIR", "OPENAI_API_KEY"');
  assert.notEqual(tampered, source, "the block lists PI_CODING_AGENT_DIR");
  assert.notEqual(generator.replacePortableBlock(tampered), tampered);
  assert.throws(() => generator.replacePortableBlock("export const noMarkers = 1;\n"), /BEGIN GENERATED|markers/);
});

test("the generator check command passes on the committed template", () => {
  const out = execFileSync(process.execPath, [GENERATOR_PATH, "--check"], { encoding: "utf8", env: { PATH: dirname(process.execPath) } });
  assert.match(out, /up to date/);
});

test("the template imports only node: builtins (no src/ and no repository-relative import survives distribution)", () => {
  const source = readFileSync(TEMPLATE_PATH, "utf8");
  const staticSpecifiers = [...source.matchAll(/^\s*(?:import|export)\b[^;]*?\bfrom\s*["']([^"']+)["']/gm)].map((match) => match[1]);
  const literalDynamic = [...source.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)].map((match) => match[1]);
  const sideEffect = [...source.matchAll(/^\s*import\s*["']([^"']+)["']/gm)].map((match) => match[1]);
  const specifiers = [...staticSpecifiers, ...literalDynamic, ...sideEffect];
  assert.ok(specifiers.length >= 5, "the scan found the template imports");
  for (const specifier of specifiers) assert.match(specifier, /^node:/, `${specifier} is not a node: builtin`);
  assert.ok(!/require\(/.test(source), "no require");
  assert.ok(!/(?:from|import\()\s*["']\.{1,2}\//.test(source), "no relative import");
  assert.ok(!/(?:from|import\()\s*["'][^"']*\/src\//.test(source), "no src import");
});

// --- Parity: the portable policy reproduces the canonical pi/exec semantics. ---
test("portable build keeps exactly the keys the canonical pi/exec builder keeps, for every known name family", () => {
  const names = new Set([
    ...BILLING_ENV_KEYS, ...SECRET_ENV_KEYS, ...Object.keys(CANARIES), ...Object.keys(LEGIT), "PATH", "SHELL", "TMPDIR", "http_proxy", "all_proxy",
    "CODEX_HOME", "CLAUDE_CONFIG_DIR", "PI_CODING_AGENT_DIR", "OPENAI_FUTURE_KNOB", "ANTHROPIC_FUTURE", "AWS_PROFILE", "RANDOM_VAR", "LC_MESSAGES",
    "KAIRO_ORCH_HOME", "KAIRO_MINION_BRIEF", "NODE_OPTIONS", "EMPTY_ONE"
  ]);
  const source = Object.fromEntries([...names].map((name) => [name, `value-${name}`]));
  source.EMPTY_ONE = "";
  source.PATH = "/bin";
  const canonical = buildProviderEnv({ provider: "pi", kind: "exec", sourceEnv: source });
  const portable = template.buildPortableMinionEnv(source);
  assert.deepEqual(Object.keys(portable).sort(), Object.keys(canonical).sort());
  assert.doesNotThrow(() => assertProviderEnv({ provider: "pi", kind: "exec", env: portable }));
  assert.doesNotThrow(() => template.assertPortableMinionEnv(portable));
});

test("portable rules reject every canonical billing and secret name, and every family and suffix", () => {
  for (const name of [...BILLING_ENV_KEYS, ...SECRET_ENV_KEYS, "OPENAI_NEW", "azure_openai_x", "ANTHROPIC_NEW", "CLAUDE_CODE_USE_ANYTHING", "AWS_PROFILE", "GCLOUD_PROJECT", "X_TOKEN", "DB_PASSWORD", "STRIPE_SECRET_KEY", "MY_API_KEY", "SERVICE_PRIVATE_KEY", "CLOUD_ACCESS_KEY", "SOME_CREDENTIALS"]) {
    assert.throws(() => template.assertPortableMinionEnv({ [name]: "v" }), (error) => error.variables.includes(name) && !error.message.includes("=v"), name);
    assert.equal(Boolean(isBillingEnvKey(name) || isSecretEnvKey(name)), true, `${name} is also canonical`);
    assert.equal(Object.keys(template.buildPortableMinionEnv({ [name]: "v" })).includes(name), false, name);
  }
  assert.doesNotThrow(() => template.assertPortableMinionEnv({ PATH: "/bin", HOME: "/h", KAIRO_MINION_BRIEF: "/tmp/brief.json", PI_CODING_AGENT_DIR: "/p" }));
  assert.doesNotThrow(() => template.assertPortableMinionEnv({ OPENAI_API_KEY: "" }), "an empty value carries nothing (canonical present() rule)");
});

test("pi's own pay-per-token keys are never admitted by the template (it passes no authorization object)", () => {
  const authorized = buildProviderEnv({
    provider: "pi", kind: "exec", sourceEnv: { ANTHROPIC_API_KEY: "k", OPENAI_API_KEY: "k", GEMINI_API_KEY: "k", PATH: "/bin" },
    authorization: { provider: "pi", kind: "exec", authorizedBy: "owner", reason: "test" }
  });
  assert.ok("ANTHROPIC_API_KEY" in authorized, "the canonical policy would admit them with an explicit authorization");
  const portable = template.buildPortableMinionEnv({ ANTHROPIC_API_KEY: "k", OPENAI_API_KEY: "k", GEMINI_API_KEY: "k", GOOGLE_API_KEY: "k", PATH: "/bin" });
  assert.deepEqual(Object.keys(portable), ["PATH"]);
});

test("existing minion launch behavior is kept: tools, extension flag, and cancel before spawn", async () => {
  const s = scratch();
  try {
    await template.spawnMinionProcess({ brief, env: { PATH: s.bin, HOME: "/h" }, extensionPath: template.resolveSelfExtensionPath() });
    const { args } = s.read();
    assert.ok(args.includes("--extension"));
    assert.equal(args[args.indexOf("--tools") + 1], template.MINION_TOOLS);
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(() => template.spawnMinionProcess({ brief, env: { PATH: s.bin }, signal: ac.signal }), (error) => error.code === "aborted");
  } finally { s.cleanup(); }
});
