import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BILLING_ENV_KEYS, buildProviderEnv, isBillingEnvKey } from "../src/global/runtime/provider-env.js";

// Security closure after P1-C: `npm run test:router-plugin` no longer runs `claude plugin test` with the caller's whole
// environment. scripts/run-router-plugin-test.mjs launches it through the canonical provider environment policy. A fake `claude`
// on a private PATH dumps the environment it really received. No real provider is run.

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(ROOT, "scripts", "run-router-plugin-test.mjs");
const CANARY = "canary-secret-7ab31f-DO-NOT-LOG";
const OAUTH = "CLAUDE_CODE_OAUTH_TOKEN";
const PLUGIN_DIR = "integrations/claude-code/kairo-router";
const TOKENS = ["GH_TOKEN", "GITHUB_TOKEN", "NPM_TOKEN", "NODE_AUTH_TOKEN", "AWS_SECRET_ACCESS_KEY", "SSH_AUTH_SOCK", "UNRELATED_SERVICE_TOKEN"];
const RUNTIME_ADDED = new Set(["PWD", "SHLVL", "_", "OLDPWD", "__CF_USER_TEXT_ENCODING"]);

async function fixture(t, { exitCode = 0, withClaude = true } = {}) {
  const root = await mkdtemp(join(tmpdir(), "router-plugin-env-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, "bin"), home = join(root, "home"), dump = join(root, "dump.json");
  await Promise.all([bin, home].map((dir) => mkdir(dir, { recursive: true })));
  if (withClaude) {
    // The dump path is baked into the script: the launch environment is the only thing the child may use.
    const body = `require("fs").writeFileSync(process.argv[1], JSON.stringify({ env: process.env, argv: process.argv.slice(2), cwd: process.cwd() }))`;
    await writeFile(join(bin, "claude"), `#!/bin/sh\n${JSON.stringify(process.execPath)} -e '${body}' ${JSON.stringify(dump)} "$@"\necho "fake claude stdout line"\necho "fake claude stderr line" >&2\nexit ${exitCode}\n`);
    await chmod(join(bin, "claude"), 0o755);
  }
  const legit = {
    PATH: `${bin}:/usr/bin:/bin`, HOME: home, TMPDIR: root, LANG: "C", LC_ALL: "C", XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, ".local/share"),
    HTTPS_PROXY: "http://proxy.invalid:3128", NO_PROXY: "localhost", SSL_CERT_FILE: join(root, "ca.pem"), CLAUDE_CONFIG_DIR: join(home, ".claude")
  };
  const hostile = {
    ...Object.fromEntries([...BILLING_ENV_KEYS, OAUTH, ...TOKENS].map((key) => [key, `${CANARY}:${key}`])),
    UNEXPECTED_INHERITED_VAR: "must-not-be-inherited", ANTHROPIC_FUTURE_THING: CANARY, OPENAI_FUTURE_THING: CANARY
  };
  return { root, bin, dump, legit, env: { ...legit, ...hostile } };
}

const runScript = (f, args = []) => spawnSync(process.execPath, [SCRIPT, ...args], { env: f.env, encoding: "utf8", cwd: tmpdir() });

test("package.json test:router-plugin runs the script, not claude with the caller's whole environment", () => {
  const scripts = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).scripts;
  assert.equal(scripts["test:router-plugin"], "node scripts/run-router-plugin-test.mjs");
  assert.ok(!Object.values(scripts).some((command) => /\bclaude\s+plugin\b/.test(command)), "no package.json script runs claude directly");
});

test("the fake claude receives a minimal environment: no billing key, no token, no unexpected variable, the login variables kept", async (t) => {
  const f = await fixture(t);
  const result = runScript(f);
  assert.equal(result.status, 0, result.stderr);
  const seen = JSON.parse(await readFile(f.dump, "utf8"));
  for (const key of [...BILLING_ENV_KEYS, "ANTHROPIC_FUTURE_THING", "OPENAI_FUTURE_THING", ...TOKENS, "UNEXPECTED_INHERITED_VAR"]) {
    assert.equal(Object.hasOwn(seen.env, key), false, `${key} reached claude plugin test`);
  }
  assert.deepEqual(Object.keys(seen.env).filter(isBillingEnvKey), []);
  // The kind of this launch (version: no login, no model run) never carries the subscription token. The expectation is read from
  // the canonical builder for the same provider and kind, so a policy change cannot silently diverge from this script.
  assert.equal(Object.hasOwn(seen.env, OAUTH), Object.hasOwn(buildProviderEnv({ provider: "claude", kind: "version", sourceEnv: f.env }), OAUTH));
  assert.equal(Object.hasOwn(seen.env, OAUTH), false);
  // exactly the legitimate variables survive: nothing more than the minimal allowlist
  const keys = Object.keys(seen.env).filter((key) => !RUNTIME_ADDED.has(key)).sort();
  assert.deepEqual(keys, Object.keys(buildProviderEnv({ provider: "claude", kind: "version", sourceEnv: f.legit })).sort());
  for (const [key, value] of Object.entries(f.legit)) assert.equal(seen.env[key], value, `${key} must survive`);
  assert.equal(JSON.stringify(seen).includes(CANARY), false);
  assert.deepEqual(seen.argv, ["plugin", "test", PLUGIN_DIR]);
});

test("the script runs from the repository root whatever the caller's cwd", async (t) => {
  const f = await fixture(t);
  assert.equal(runScript(f).status, 0);
  const seen = JSON.parse(await readFile(f.dump, "utf8"));
  assert.equal(realpathSync(seen.cwd), realpathSync(ROOT));
});

for (const exitCode of [0, 3, 42]) {
  test(`pass/fail behavior is kept: exit code ${exitCode} and the output of claude plugin test pass through`, async (t) => {
    const f = await fixture(t, { exitCode });
    const result = runScript(f);
    assert.equal(result.status, exitCode);
    assert.match(result.stdout, /fake claude stdout line/);
    assert.match(result.stderr, /fake claude stderr line/);
    assert.doesNotMatch(result.stdout + result.stderr, new RegExp(CANARY));
  });
}

test("a missing claude binary fails with a clear message and no secret in the output", async (t) => {
  const f = await fixture(t, { withClaude: false });
  const result = runScript(f);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /claude/i);
  assert.doesNotMatch(result.stdout + result.stderr, new RegExp(CANARY));
});

test("--print-env shows the safe record of the launch: names only, never a value", async (t) => {
  const f = await fixture(t);
  const result = runScript(f, ["--print-env"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /router-plugin test environment/);
  const line = result.stderr.split("\n").find((entry) => entry.includes("router-plugin test environment"));
  const record = JSON.parse(line.slice(line.indexOf("{")));
  assert.equal(record.provider, "claude");
  assert.equal(record.kind, "version");
  assert.equal(record.modality, "subscription");
  assert.equal(record.variables.includes("PATH"), true);
  assert.deepEqual(record.variables.filter((key) => isBillingEnvKey(key) || key === OAUTH || TOKENS.includes(key)), []);
  assert.doesNotMatch(result.stdout + result.stderr, new RegExp(CANARY));
});

test("runRouterPluginTest launches through the policy with an injected spawn and reports the exit code", async () => {
  const { runRouterPluginTest } = await import("../scripts/run-router-plugin-test.mjs");
  const calls = [];
  const records = [];
  const fakeSpawn = (command, args, options) => {
    calls.push({ command, args, options });
    return { once(event, handler) { if (event === "close") queueMicrotask(() => handler(7, null)); return this; }, on() { return this; } };
  };
  const code = await runRouterPluginTest({
    sourceEnv: { PATH: "/bin", HOME: "/h", ANTHROPIC_API_KEY: CANARY, GH_TOKEN: CANARY, [OAUTH]: CANARY, EXTRA: "x" },
    spawnImpl: fakeSpawn, onRecord: (record) => records.push(record)
  });
  assert.equal(code, 7);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, "claude");
  assert.deepEqual(calls[0].args, ["plugin", "test", PLUGIN_DIR]);
  assert.deepEqual(calls[0].options.env, { PATH: "/bin", HOME: "/h" });
  assert.equal(calls[0].options.stdio, "inherit");
  assert.equal(records.length, 1);
  assert.doesNotMatch(JSON.stringify(records), new RegExp(CANARY));
});
