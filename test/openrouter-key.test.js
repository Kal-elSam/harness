import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as key from "../src/global/observability/openrouter-key.js";
import * as aa from "../src/global/observability/artificial-analysis-key.js";
import { parseArgs } from "../src/cli.js";

const KEY = "sk-or-v1-test" + "0".repeat(40);
const home = () => fs.mkdtemp(join(tmpdir(), "kairo-or-key-"));
const reply = (status, data = []) => ({ status, ok: status === 200, json: async () => ({ data }) });

test("set reads stdin privately; arguments are refused; status hides the value; remove is safe", async () => {
  const homeDir = await home();
  const lines = [];
  const common = { homeDir, env: {}, out: line => lines.push(line) };
  await key.runOpenRouterKeyCli({ ...common, action: "set", stdin: Readable.from([KEY + "\n"]) });
  const paths = key.openRouterKeyPaths(homeDir);
  assert.equal(await fs.readFile(paths.file, "utf8"), KEY + "\n");
  assert.equal((await fs.stat(paths.file)).mode & 0o777, 0o600);
  assert.equal((await fs.stat(paths.dir)).mode & 0o777, 0o700);
  await assert.rejects(key.runOpenRouterKeyCli({ ...common, action: "set", keyArgument: KEY }), { code: "key_argument" });
  assert.throws(() => parseArgs(["openrouter-key", "set", KEY]), error => !error.message.includes(KEY));
  assert.equal(parseArgs(["openrouter-key", "check", "--json"]).options.openRouterKeyAction, "check");
  await key.runOpenRouterKeyCli({ ...common, action: "status", json: true });
  await key.runOpenRouterKeyCli({ ...common, action: "status" });
  assert.match(lines.join("\n"), /Source: OpenRouter Benchmarks, openrouter.ai\/rankings/);
  assert.ok(!lines.join("\n").includes(KEY));
  assert.equal((await key.describeKeyStatus({ homeDir, env: {} })).configured, true);
  await key.runOpenRouterKeyCli({ ...common, action: "remove" });
  await assert.rejects(fs.stat(paths.file), { code: "ENOENT" });
});

test("symlink, ownership, permissions and oversized stdin are refused", async () => {
  const homeDir = await home();
  await key.storeKey({ homeDir, key: KEY });
  const { file } = key.openRouterKeyPaths(homeDir);
  await assert.rejects(key.removeKey({ homeDir, env: {}, uid: process.getuid() + 1 }), /owned by another user/);
  await fs.chmod(file, 0o644);
  assert.match((await key.describeKeyStatus({ homeDir, env: {} })).problem, /permissions/);
  await fs.chmod(file, 0o600);
  const target = join(homeDir, "target");
  await fs.rename(file, target);
  await fs.symlink(target, file);
  await assert.rejects(key.storeKey({ homeDir, key: KEY }), /symbolic link/);
  await assert.rejects(key.removeKey({ homeDir, env: {} }), /symbolic link/);
  await assert.rejects(key.readKeyFromInput({ stdin: Readable.from(["0".repeat(1025)]) }), { code: "input_too_large" });
  assert.equal(await fs.readFile(target, "utf8"), KEY + "\n");
});

test("environment takes precedence over the stored key", async () => {
  const homeDir = await home();
  await key.storeKey({ homeDir, key: KEY });
  const value = KEY + "1";
  assert.deepEqual(await key.resolveOpenRouterKey({ homeDir, env: { OPENROUTER_BENCHMARKS_API_KEY: value } }),
    { key: value, source: "environment", envIgnored: null, problem: null });
});

test("check makes exactly one fixed-host Bearer request and classifies replies without redirects or leaks", async () => {
  for (const [status, kind] of [[200, "ok"], [401, "rejected"], [403, "rejected"], [429, "rate_limited"], [302, "unexpected"], [500, "unavailable"], [418, "unexpected"]]) {
    let calls = 0;
    const lines = [];
    const result = await key.runOpenRouterKeyCli({
      action: "check", env: { OPENROUTER_BENCHMARKS_API_KEY: KEY }, json: true, out: line => lines.push(line),
      fetchImpl: async (url, options) => {
        calls++;
        assert.equal(url, "https://openrouter.ai/api/v1/benchmarks?max_results=1");
        assert.equal(options.headers.Authorization, "Bearer " + KEY);
        assert.equal(options.redirect, "manual");
        assert.equal(options.method, "GET");
        return reply(status);
      }
    });
    assert.equal(calls, 1);
    assert.equal(result.result.kind, kind);
    assert.equal(result.exitCode, status === 200 ? 0 : 1);
    assert.ok(!lines.join("").includes(KEY));
  }
  const failure = await key.checkKey({ env: { OPENROUTER_BENCHMARKS_API_KEY: KEY }, fetchImpl: async () => { throw Error(KEY); } });
  assert.equal(failure.kind, "unavailable");
  assert.ok(!JSON.stringify(failure).includes(KEY));
});

test("existing Artificial Analysis status and check retain their output and request", async () => {
  const status = await aa.describeKeyStatus({ env: { ARTIFICIAL_ANALYSIS_API_KEY: KEY } });
  assert.deepEqual(aa.formatKeyStatusLines(status), ["Artificial Analysis key: configured (source: environment)"]);
  const result = await aa.checkKey({ env: { ARTIFICIAL_ANALYSIS_API_KEY: KEY }, fetchImpl: async (url, options) => {
    assert.equal(url, aa.AA_FREE_MODELS_URL);
    assert.deepEqual(options.headers, { "x-api-key": KEY });
    assert.equal(options.redirect, "manual");
    return reply(200);
  } });
  assert.equal(result.message, "The Artificial Analysis key was accepted (source: environment).");
});
