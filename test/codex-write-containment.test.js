import test from "node:test";
import assert from "node:assert/strict";
import { realpathSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as containment from "../src/global/runtime/codex-write-containment.js";
import codex from "../src/global/runtime/execution-adapters/codex.js";
import { billingWorld } from "./helpers/billing-world.js";

// Billing (L8): every Codex launch validates its model against the account catalog of Kairo's home; this file's launches read a scratch
// home whose catalog lists the model they name.
const billing = billingWorld();
const previousHarnessHome = process.env.HARNESS_HOME;
process.env.HARNESS_HOME = billing.home;
test.after(() => {
  if (previousHarnessHome === undefined) delete process.env.HARNESS_HOME; else process.env.HARNESS_HOME = previousHarnessHome;
  billing.cleanup();
});

// The fake filesystem makes all four probe locations disjoint without host writes.
function fakeCanary(overrides = {}) {
  const calls = [];
  const removed = [];
  const deps = {
    platform: "darwin", realpathSync: (path) => path, homeDir: "/home/test", tempDir: "/temp",
    mkdtemp: async () => "/home/test/kairo-write-fresh", exists: async (path) => path.startsWith("/repo/") || path.startsWith(process.cwd() + "/"),
    rm: async (path) => { removed.push(path); },
    run: async (command, args, options) => {
      calls.push({ command, args, options });
      return { status: 0, stdout: args.includes("/bin/echo") ? "kairo-control-ok\n"
        : calls.length === 1 ? "kairo-write-ok\n" : "kairo-write-denied:EPERM\n" };
    }, ...overrides
  };
  return { calls, removed, deps };
}

test("shared profile canonicalizes and TOML-escapes cwd without inheritance", () => {
  const profile = containment.buildCodexWriteProfile("alias", { realpathSync: () => '/real/a"b\\c' });
  assert.equal(profile.root, '/real/a"b\\c');
  assert.deepEqual(profile.configArgs, ["-c", 'permissions.kairo_cwd.filesystem={":root"="read","/real/a\\"b\\\\c"="write"}']);
  for (const path of ["relative", "/bad\u0000", "/bad\n", "/bad\ud800"]) {
    assert.throws(() => containment.buildCodexWriteProfile(path, { realpathSync: (p) => p }));
  }
});

test("canary proves four writes plus echo with same launch profile, timeout and cleanup", async () => {
  const { deps, calls, removed } = fakeCanary();
  const result = await containment.verifyCodexWriteSandbox({ cwd: "/repo", ...deps });
  assert.equal(result.verified, true);
  assert.equal(result.root, "/repo");
  assert.equal(calls.length, 5);
  const profile = containment.buildCodexWriteProfile("/repo", deps);
  for (const call of calls) {
    assert.equal(call.command, "codex");
    assert.equal(call.args.includes("--ignore-user-config"), false);
    assert.deepEqual(call.args.slice(0, 8), ["sandbox", "-C", "/repo", "-P", profile.name, ...profile.configArgs, "--"]);
    assert.ok(call.options.timeout > 0 && call.options.timeout <= 15000);
  }
  const launch = codex.buildLaunch({ task: "Implement", cwd: process.cwd(), requireVerifiedWriteContainment: true });
  assert.equal(launch.args.includes("--ignore-user-config"), true);
  assert.ok(calls[1].args.at(-1).startsWith("/home/test/kairo-write-fresh/"));
  assert.ok(calls[2].args.at(-1).startsWith("/temp/"));
  assert.ok(calls[3].args.at(-1).startsWith("/tmp/"));
  assert.ok(removed.includes("/home/test/kairo-write-fresh"));
});

for (const failure of ["leak", "allowed", "timeout", "throw", "signal", "unknown", "control", "inside"]) {
  test(`canary fails closed and cleans up on ${failure}`, async () => {
    let count = 0;
    const { deps, removed } = fakeCanary({
      exists: async (path) => failure === "leak" || path.startsWith("/repo/"),
      run: async (_command, args) => {
        count++;
        if (failure === "throw") throw new Error("launch error");
        if (failure === "timeout") return { error: { code: "ETIMEDOUT" }, status: null };
        if (failure === "signal") return { status: null, signal: "SIGTERM" };
        const stdout = args.includes("/bin/echo") ? (failure === "control" ? "no" : "kairo-control-ok")
          : count === 1 ? (failure === "inside" ? "kairo-write-denied:EPERM" : "kairo-write-ok")
          : failure === "allowed" ? "kairo-write-ok" : failure === "unknown" ? "" : "kairo-write-denied:EPERM";
        return { status: 0, stdout };
      }
    });
    await assert.rejects(() => containment.verifyCodexWriteSandbox({ cwd: "/repo", ...deps }));
    assert.ok(removed.length > 0);
  });
}

test("strict adapter uses only profile/never/ignore-config; ordinary argv stays byte-identical", async () => {
  const root = realpathSync(await mkdtemp(join(tmpdir(), "kairo-write-argv-")));
  // Hermetic: a temporary Codex home seeded with an existing trusted decision for the project (the ordinary launch then adds nothing).
  const codexHome = realpathSync(await mkdtemp(join(tmpdir(), "kairo-write-argv-home-")));
  writeFileSync(join(codexHome, "config.toml"), `[projects."${root}"]\ntrust_level = "trusted"\n`);
  const env = { CODEX_HOME: codexHome };
  try {
    const launch = codex.buildLaunch({ task: "Implement", cwd: root, model: "gpt-6.2-sol", requireVerifiedWriteContainment: true, env });
    const profile = containment.buildCodexWriteProfile(root);
    // Strict launches ignore the user config, so the untrusted override always leads the argv (finding 10); it never grants trust.
    assert.deepEqual(launch.args, ["-c", `projects={"${root}"={trust_level="untrusted"}}`, "--model", "gpt-6.2-sol", "exec", "--json", "-c", 'default_permissions="kairo_cwd"', ...profile.configArgs, "-c", 'approval_policy="never"', "--ignore-user-config", "Implement"]);
    for (const forbidden of ["--sandbox", "--approve-for-me", "--dangerously-bypass-approvals-and-sandbox"]) assert.equal(launch.args.includes(forbidden), false);
    assert.deepEqual(codex.buildLaunch({ task: "Implement", cwd: root, model: "gpt-6.2-sol", env }).args,
      ["--model", "gpt-6.2-sol", "exec", "--json", "--approve-for-me", "Implement"]);
    for (const permission of ["force", "yolo"]) assert.throws(() => codex.buildLaunch({ task: "t", cwd: root, permissions: [permission], requireVerifiedWriteContainment: true, env }));
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(codexHome, { recursive: true, force: true });
  }
});

test("startRun threads strict posture and detached supervisor rechecks fresh evidence before spawn", async () => {
  const { startRun } = await import("../src/global/runtime/run-manager.js");
  const { supervisePreparedRun } = await import("../src/global/runtime/run-supervisor.js");
  const { readRunState } = await import("../src/global/runtime/run-store.js");
  const { EventEmitter } = await import("node:events");
  const homeDir = await mkdtemp(join(tmpdir(), "kairo-write-supervisor-"));
  const cwd = process.cwd();
  let checks = 0;
  let spawns = 0;
  const adapter = {
    ...codex, availability: () => ({ available: true, launchable: true }),
    preflight: async (options) => {
      assert.equal(options.requireVerifiedWriteContainment, true);
      checks++;
      const { deps } = fakeCanary();
      return codex.preflight({ ...options, verifyAuth: async () => ({ ok: true }),
        verifyWriteSandbox: (input) => containment.verifyCodexWriteSandbox({ ...input, ...deps }) });
    },
    buildLaunch: (options) => {
      assert.equal(options.requireVerifiedWriteContainment, true);
      return codex.buildLaunch(options);
    }
  };
  try {
    const run = await startRun({ homeDir, cwd, agentId: "codex", task: "Implement", wait: false,
      requireVerifiedWriteContainment: true, resolveAdapterImpl: () => adapter,
      forkDetachedSupervisorImpl: () => 42 });
    assert.equal(checks, 1);
    const metadata = await supervisePreparedRun({ homeDir, runId: run.runId, resolveAdapterImpl: () => adapter,
      spawnImpl: (_command, args) => {
        spawns++;
        assert.equal(checks, 2);
        assert.equal(args.includes("--approve-for-me"), false);
        const child = new EventEmitter();
        child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.pid = 43;
        setImmediate(() => child.emit("close", 0));
        return child;
      } });
    assert.equal(metadata.state, "completed");
    assert.equal(spawns, 1);
    const denied = await startRun({ homeDir, cwd, agentId: "codex", task: "t", wait: false,
      requireVerifiedWriteContainment: true, resolveAdapterImpl: () => adapter, forkDetachedSupervisorImpl: () => 42 });
    await assert.rejects(() => supervisePreparedRun({ homeDir, runId: denied.runId,
      resolveAdapterImpl: () => ({ ...adapter, preflight: async () => { throw new Error("fresh canary failed"); } }),
      spawnImpl: () => { throw new Error("must not spawn"); } }), /fresh canary failed/);
    assert.equal((await readRunState(homeDir, denied.runId)).state, "failed");
  } finally { await rm(homeDir, { recursive: true, force: true }); }
});

// ---- third correction batch, point 1: one canonical directory for the trust identity and the containment profile

import { mkdirSync, mkdtempSync, symlinkSync, readdirSync } from "node:fs";
import { EventEmitter } from "node:events";

const scratchDirs = [];
function tempDir(prefix) {
  const dir = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), prefix)));
  scratchDirs.push(dir);
  return dir;
}
test.after(async () => { for (const dir of scratchDirs) await rm(dir, { recursive: true, force: true }); });

// base/A/link -> base/B/sub, so the chdir target of "base/A/link/.." is base/B while a lexical normalization gives base/A.
function linkWorld() {
  const base = tempDir("kairo-write-link-");
  mkdirSync(join(base, "B", "sub"), { recursive: true });
  mkdirSync(join(base, "A"));
  symlinkSync(join(base, "B", "sub"), join(base, "A", "link"));
  return { base, lexicalParent: join(base, "A"), physicalParent: join(base, "B"), supplied: `${join(base, "A", "link")}/..` };
}
const emptyCodexHome = () => tempDir("kairo-write-codex-home-");

test("the write profile binds the directory a chdir reaches, never a lexically normalized one", () => {
  const w = linkWorld();
  const profile = containment.buildCodexWriteProfile(w.supplied);
  assert.equal(profile.root, w.physicalParent);
  assert.ok(profile.configArgs[1].includes(`"${w.physicalParent}"="write"`));
  assert.equal(profile.configArgs[1].includes(`"${w.lexicalParent}"="write"`), false);
  const previous = process.cwd();
  process.chdir(join(w.base, "A"));
  try { assert.equal(containment.buildCodexWriteProfile("link/..").root, w.physicalParent, "a relative cwd is joined first, never normalized"); }
  finally { process.chdir(previous); }
});

test("a cwd that cannot be resolved by the kernel refuses the profile, even when its lexical form would exist", () => {
  const w = linkWorld();
  for (const unresolvable of [`${join(w.base, "A", "missing")}/..`, join(w.base, "absent"), `${join(w.base, "A", "link")}/../nope`]) {
    assert.throws(() => containment.buildCodexWriteProfile(unresolvable), (error) => error.code === "isolation_unavailable", unresolvable);
  }
  assert.throws(() => codex.buildLaunch({ task: "t", cwd: `${join(w.base, "A", "missing")}/..`, requireVerifiedWriteContainment: true, env: { CODEX_HOME: emptyCodexHome() } }),
    (error) => error.code === "isolation_unavailable");
});

test("the strict launch uses one canonical path for the trust identity and the containment profile", () => {
  const w = linkWorld();
  const launch = codex.buildLaunch({ task: "t", cwd: w.supplied, requireVerifiedWriteContainment: true, env: { CODEX_HOME: emptyCodexHome() } });
  const profile = containment.buildCodexWriteProfile(w.supplied);
  assert.equal(launch.cwd, profile.root);
  assert.equal(launch.args[1], `projects={"${profile.root}"={trust_level="untrusted"}}`);
  assert.ok(launch.args.includes(profile.configArgs[1]));
});

// The canary with the default resolver: every directory is a real temporary one; only the codex subprocess is simulated.
function realCanaryDeps(profileSeen) {
  const home = tempDir("kairo-write-canary-home-");
  return {
    platform: "darwin", homeDir: home, tempDir: tempDir("kairo-write-canary-tmp-"),
    run: async (_command, args) => {
      profileSeen.push(args);
      if (args.includes("/bin/echo")) return { status: 0, stdout: "kairo-control-ok\n" };
      const target = args.at(-1);
      if (target.includes("/.kairo-write-canary-") && target.startsWith(args[args.indexOf("-C") + 1] + "/")) {
        writeFileSync(target, "canary"); return { status: 0, stdout: "kairo-write-ok\n" };
      }
      return { status: 0, stdout: "kairo-write-denied:EPERM\n" };
    }
  };
}

test("the write canary and its evidence use the canonical directory of a cwd with a link and a dot-dot", async () => {
  const w = linkWorld();
  const seen = [];
  const evidence = await containment.verifyCodexWriteSandbox({ cwd: w.supplied, ...realCanaryDeps(seen) });
  assert.equal(evidence.root, w.physicalParent);
  assert.ok(seen.length > 0 && seen.every((args) => args[args.indexOf("-C") + 1] === w.physicalParent));
  assert.equal(containment.consumeCodexWriteEvidence(evidence, w.supplied), true, "the same cwd resolves to the same root when the evidence is consumed");
});

test("supervisor: a strict launch is preflighted, contained, trusted and spawned in one canonical directory", async () => {
  const { supervisePreparedRun } = await import("../src/global/runtime/run-supervisor.js");
  const { writeRunHandoff } = await import("../src/global/runtime/run-handoff.js");
  const { writeRunState } = await import("../src/global/runtime/run-store.js");
  const { createRunMetadata } = await import("../src/global/runtime/run-types.js");
  const w = linkWorld();
  const homeDir = tempDir("kairo-write-supervisor-home-");
  const handoff = { agentId: "codex", task: "Implement", cwd: w.supplied, permissions: [], model: "gpt-6.2-sol", requireVerifiedWriteContainment: true };
  const runId = "run_strict_dotdot";
  await writeRunState(homeDir, createRunMetadata({ ...handoff, runId, provider: "codex" }));
  await writeRunHandoff(homeDir, runId, handoff);
  const adapter = { ...codex, preflight: (options) => codex.preflight({ ...options, verifyAuth: async () => ({ ok: true }),
    verifyWriteSandbox: (input) => containment.verifyCodexWriteSandbox({ ...input, ...realCanaryDeps([]) }) }) };
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = emptyCodexHome();
  const spawned = [];
  try {
    await supervisePreparedRun({ homeDir, runId, resolveAdapterImpl: () => adapter, spawnImpl: (command, args, options) => {
      spawned.push({ args, options });
      const child = new EventEmitter();
      child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.pid = 4243;
      setImmediate(() => child.emit("close", 0));
      return child;
    } });
  } finally { if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous; }
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].options.cwd, w.physicalParent);
  assert.equal(spawned[0].args[1], `projects={"${w.physicalParent}"={trust_level="untrusted"}}`);
  assert.ok(spawned[0].args.some((arg) => arg.includes(`"${w.physicalParent}"="write"`)));
  assert.equal(spawned[0].args.some((arg) => arg.includes(`"${w.lexicalParent}"`)), false);
});

test("previous behavior: an ordinary absolute cwd keeps its profile root and the injected resolver still decides", () => {
  const root = tempDir("kairo-write-plain-");
  assert.equal(containment.buildCodexWriteProfile(root).root, root);
  assert.equal(containment.buildCodexWriteProfile("alias", { realpathSync: () => "/injected/root" }).root, "/injected/root");
  assert.deepEqual(readdirSync(root), []);
});
