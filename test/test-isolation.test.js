// Test isolation: proves that no test process can reach the owner's real home, a real engram binary or the network.
// Every probe runs in a child process with an explicit environment and a scratch directory, so the proof does not depend on how
// this file itself was launched. The real user home is only read as a path string (os.userInfo), never touched.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, test } from "node:test";

const WORKTREE = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PRELOAD = "./test/helpers/test-isolation-preload.mjs";
const REAL_HOME = realpathSync(userInfo().homedir);
const SYSTEM_PATH = "/usr/bin:/bin";
const pkg = JSON.parse(readFileSync(join(WORKTREE, "package.json"), "utf8"));
const src = (path) => pathToFileURL(join(WORKTREE, "src", path)).href;

const scratch = [];
const tmp = (label) => { const dir = realpathSync(mkdtempSync(join(tmpdir(), `kairo-iso-${label}-`))); scratch.push(dir); return dir; };
after(() => { for (const dir of scratch) rmSync(dir, { recursive: true, force: true }); });

const within = (root, path) => {
  const rel = relative(root, path);
  return rel === "" || (rel.split(sep)[0] !== ".." && !isAbsolute(rel));
};
// The node flags `npm test` passes before --test (for example ["--import", "./test/helpers/test-isolation-preload.mjs"]).
const npmTestFlags = () => {
  const words = pkg.scripts.test.split(/\s+/);
  return words.slice(1, words.indexOf("--test"));
};

const PROBE = `import { test } from "node:test";
import { homedir } from "node:os";
import { writeFileSync } from "node:fs";
test("probe", async () => {
  const { resolveHomeDir } = await import(${JSON.stringify(src("global/paths.js"))});
  let resolved = null, error = null;
  try { resolved = resolveHomeDir(); } catch (e) { error = e.code ?? String(e.message); }
  writeFileSync(process.env.PROBE_REPORT, JSON.stringify({ home: homedir(), resolved, error,
    flag: process.env.KAIRO_TEST_ISOLATION ?? null, context: process.env.NODE_TEST_CONTEXT ?? null,
    root: process.env.KAIRO_TEST_ISOLATION_ROOT ?? null, execArgv: process.execArgv }));
});
`;

// Runs `node <flags> --test probe.test.mjs` with HOME removed from the environment (env -u also undoes any HOME a preload in
// this process adds to explicit child environments), and returns the probe's report.
function runProbe(flags) {
  const dir = tmp("probe");
  const file = join(dir, "probe.test.mjs");
  const report = join(dir, "report.json");
  writeFileSync(file, PROBE);
  const run = spawnSync("/usr/bin/env", ["-u", "HOME", process.execPath, ...flags, "--test", file], {
    cwd: WORKTREE, encoding: "utf8", timeout: 30000, env: { PATH: SYSTEM_PATH, PROBE_REPORT: report, TMPDIR: dir }
  });
  return { run, report: existsSync(report) ? JSON.parse(readFileSync(report, "utf8")) : null };
}

test("every node test script in package.json loads the isolation preload", () => {
  for (const name of ["test", "test:cool", "test:core-hook"]) {
    assert.match(pkg.scripts[name], /^node --import \.\/test\/helpers\/test-isolation-preload\.mjs --test /, name);
  }
});

test("a node:test child process with HOME unset cannot reach the real home", () => {
  const { run, report } = runProbe(npmTestFlags());
  assert.ok(report, `probe did not report: ${run.stderr}${run.stdout}`);
  assert.ok(report.context, "the probe ran inside a node:test child process");
  assert.ok(report.execArgv.includes(PRELOAD), `the child inherited the preload: ${report.execArgv.join(" ")}`);
  assert.equal(report.flag, "1");
  assert.equal(report.error, null);
  for (const path of [report.home, report.resolved]) {
    assert.equal(within(REAL_HOME, path), false, `${path} is inside the real home`);
    assert.ok(within(report.root, path), `${path} is inside the isolation scratch ${report.root}`);
  }
});

test("without the preload, paths.js fails closed in a node:test child whose HOME is unset", () => {
  const { run, report } = runProbe([]);
  assert.ok(report, `probe did not report: ${run.stderr}${run.stdout}`);
  assert.ok(report.context);
  assert.equal(report.resolved, null);
  assert.equal(report.error, "KAIRO_TEST_ISOLATION");
});

test("a child launched with an explicit env that lacks HOME gets the scratch HOME, not the real one", () => {
  const dir = tmp("spawn");
  const code = `const { spawnSync } = require("node:child_process");
    const child = spawnSync(process.execPath, ["-p", "require('os').homedir()"], { env: { PATH: "${SYSTEM_PATH}" }, encoding: "utf8" });
    console.log(JSON.stringify({ child: child.stdout.trim(), home: process.env.HOME }));`;
  const run = spawnSync("/usr/bin/env", ["-u", "HOME", process.execPath, ...npmTestFlags(), "-e", code], {
    cwd: WORKTREE, encoding: "utf8", timeout: 30000, env: { PATH: SYSTEM_PATH, TMPDIR: dir }
  });
  assert.equal(run.status, 0, run.stderr);
  const { child, home } = JSON.parse(run.stdout.trim());
  assert.equal(within(REAL_HOME, child), false, `${child} is inside the real home`);
  assert.equal(child, home);
});

// A world with a recording fake engram: `outside` puts it outside the child's TMPDIR (standing in for a real installed
// binary), `inside` puts it under TMPDIR (a test's own fake, which stays allowed).
function engramWorld(where) {
  const dir = tmp("engram");
  const childTmp = join(dir, "tmp");
  const bin = where === "inside" ? join(childTmp, "bin") : join(dir, "real-bin");
  const log = join(dir, "engram.log");
  mkdirSync(bin, { recursive: true });
  mkdirSync(childTmp, { recursive: true });
  writeFileSync(join(bin, "engram"), `#!/bin/sh\necho "$*" >> "${log}"\nexit 0\n`, { mode: 0o755 });
  const repo = join(dir, "repo");
  mkdirSync(join(repo, "odd", "tasks"), { recursive: true });
  writeFileSync(join(repo, "odd", "tasks", "f.md"), "# F\nBranch: feat/a. Runner: x\n\n## Tasks\n- [x] T1 first\n- [ ] T2 second\n\n## Log\n- L1");
  const gitEnv = { PATH: SYSTEM_PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
  for (const args of [["init", "-q", "-b", "feat/a"], ["add", "."], ["commit", "-q", "-m", "feat: first"]]) {
    spawnSync("git", args, { cwd: repo, env: gitEnv });
  }
  const home = join(dir, "home");
  mkdirSync(home);
  const env = { KAIRO_TEST_ISOLATION: "1", HOME: home, HARNESS_HOME: home, TMPDIR: childTmp, PATH: `${bin}:${SYSTEM_PATH}`,
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  const runModule = (code) => {
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", code], { cwd: repo, encoding: "utf8", timeout: 30000, env });
    assert.equal(run.status, 0, run.stderr);
    return run.stdout.trim();
  };
  const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : []);
  return { repo, runModule, calls };
}

test("the default engram spawns are refused under test, with a clear error", () => {
  const w = engramWorld("outside");
  const out = JSON.parse(w.runModule(`
    import { defaultDeps } from ${JSON.stringify(src("global/session/continue.js"))};
    import { loadEngramExport } from ${JSON.stringify(src("global/integrations/engram-export.js"))};
    import { runCheckpointTrigger } from ${JSON.stringify(src("global/session/checkpoint-trigger.js"))};
    const save = defaultDeps().engram(["save", "t", "c"]);
    const exported = await loadEngramExport({ project: "p" });
    const code = runCheckpointTrigger({ trigger: "delegate", cwd: process.cwd() }, { stderr: () => {} });
    console.log(JSON.stringify({ code: save.error?.code, message: save.error?.message, status: save.status,
      exportError: exported.error?.code, trigger: code }));`));
  assert.deepEqual(w.calls(), [], "no engram binary outside the test scratch ran");
  assert.equal(out.code, "KAIRO_TEST_ISOLATION");
  assert.match(out.message, /refusing to spawn the real engram binary .* under test/);
  assert.equal(out.status, null);
  assert.equal(out.exportError, "export_failed");
  assert.equal(out.trigger, 0);
});

test("a test's own fake engram under its scratch TMPDIR still runs", () => {
  const w = engramWorld("inside");
  const out = JSON.parse(w.runModule(`
    import { defaultDeps } from ${JSON.stringify(src("global/session/continue.js"))};
    const save = defaultDeps().engram(["save", "t", "c"]);
    console.log(JSON.stringify({ status: save.status, error: save.error?.code ?? null }));`));
  assert.deepEqual(out, { status: 0, error: null });
  assert.deepEqual(w.calls(), ["save t c"]);
});

test("the default network fetches are refused under test, while a test's own fetch stays usable", () => {
  const w = engramWorld("inside");
  const out = JSON.parse(w.runModule(`
    let calls = 0;
    const network = async () => { calls += 1; throw new Error("network reached"); };
    // Stands in for the real fetch: the guard compares against the fetch the preload records as the native one.
    globalThis[Symbol.for("kairo.testIsolation.nativeFetch")] = network;
    globalThis.fetch = network;
    const { fetchPublishedVersion } = await import(${JSON.stringify(src("global/npm-registry.js"))});
    const { loadEcosystemUpdates } = await import(${JSON.stringify(src("global/observability/ecosystem-updates.js"))});
    let registry = null;
    try { await fetchPublishedVersion("@kal-elsam/kairo-runtime"); } catch (e) { registry = { code: e.code ?? null, message: e.message }; }
    await loadEcosystemUpdates({ homeDir: process.env.HOME, forceRefresh: true, timeoutMs: 1000, fetchVersion: async () => "1.0.0",
      probeCommand: () => ({ ok: false, stdout: "", stderr: "" }), writeCacheFile: async () => {} });
    const blocked = calls;
    globalThis.fetch = async () => ({ ok: true, json: async () => ({ version: "9.9.9" }) });
    const mocked = await fetchPublishedVersion("@kal-elsam/kairo-runtime");
    console.log(JSON.stringify({ registry, blocked, mocked }));`));
  assert.equal(out.blocked, 0, "no default fetch reached the network");
  assert.equal(out.registry.code, "KAIRO_TEST_ISOLATION");
  assert.match(out.registry.message, /refusing a network fetch of https:\/\/registry\.npmjs\.org\/.* under test/);
  assert.equal(out.mocked, "9.9.9");
});

test("under the preload, promisify(execFile) and promisify(exec) still resolve { stdout, stderr }", () => {
  const dir = tmp("promisify");
  const code = `const { execFile, exec } = require("node:child_process");
    const { promisify } = require("node:util");
    (async () => {
      const file = await promisify(execFile)(process.execPath, ["-e", "process.stdout.write('f')"], { env: { PATH: "${SYSTEM_PATH}" } });
      const shell = await promisify(exec)("printf s");
      console.log(JSON.stringify({ file, shell }));
    })();`;
  const run = spawnSync(process.execPath, [...npmTestFlags(), "-e", code], {
    cwd: WORKTREE, encoding: "utf8", timeout: 30000, env: { PATH: SYSTEM_PATH, TMPDIR: dir, HOME: dir }
  });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout.trim()), { file: { stdout: "f", stderr: "" }, shell: { stdout: "s", stderr: "" } });
});
