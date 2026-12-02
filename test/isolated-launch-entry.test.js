// 03A isolation correction (R3 blocker): the isolated-home guard runs at every launch entry before the first write.
// It rejects static links (a symlink or a hard link under .harness, a `.harness` that is not a plain directory, a marker that is not a plain
// single-link file) and a launch that needs an isolation the home no longer proves (the activation names the isolated home, the marker is
// gone). It is not a sandbox: a same-user process racing the check wins (Node has no openat).
// Temporary directories only. No provider is started: every adapter, process and catalog seam is a spy that must stay at zero on a refusal.
// The scope and gate functions are read through namespaces so this file also loads on a commit that predates them (the positive tests
// must pass there too).
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync
} from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import * as scopeModule from "../src/global/team/isolated-scope.js";
import * as gateModule from "../src/global/team/launch-gate.js";
import { IsolatedScopeError, isolatedHarnessScope, isolatedHostScope, writeIsolatedHomeMarker, assertHarnessTreeSafe } from "../src/global/team/isolated-scope.js";
import { admissionContractPath, readAdmissionContract, runAdmissionCli } from "../src/global/team/admission-contract.js";
import { runTeamExecCli } from "../src/global/team/team-exec.js";
import { startRun } from "../src/global/runtime/run-manager.js";
import { supervisePreparedRun } from "../src/global/runtime/run-supervisor.js";
import { hasRunHandoff, writeRunHandoff } from "../src/global/runtime/run-handoff.js";
import { createRunMetadata } from "../src/global/runtime/run-types.js";
import { writeRunState } from "../src/global/runtime/run-store.js";
import { writeAtomicFile, writeAtomicFileSync } from "../src/global/runtime/write-atomic-json.js";
import { ensureCandidateShim } from "../src/global/runtime/execution-adapters/claude.js";
import { resolveExecutionAdapter } from "../src/global/runtime/execution-adapters/index.js";
import { readAuthorityState } from "../src/global/team/launch-authority.js";
import { projectKeyForPath } from "../src/global/next/project-key.js";
import { matrixWorld, BUILDER_TEAM, ACTIVE, V1 } from "./core-hook/helpers.js";
import { withStubExecutables } from "./helpers/stub-executables.js";
import { seedCodexAccountCatalog } from "./helpers/codex-catalog.js";
import { CODEX_CATALOG } from "./helpers/billing-world.js";
import { harnessHomePaths, resolveHomeDir } from "../src/global/paths.js";
import { appendObservedWindows } from "../src/global/observability/usage-samples.js";

const BIN = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "kairo.js");
const DIRECTIVE = "kairo.launch-directive/v1";
const fresh = prefix => realpathSync(mkdtempSync(join(tmpdir(), prefix)));
seedCodexAccountCatalog();

/** Every entry under root (never following a link): type, permission bits, size and, for a file, its bytes. Stable for equality checks. */
function tree(root) {
  const out = {};
  const walk = dir => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      const info = lstatSync(path);
      const key = path.slice(root.length) || "/";
      if (info.isSymbolicLink()) out[key] = { type: "symlink" };
      else if (info.isDirectory()) { out[key] = { type: "dir", mode: info.mode & 0o7777 }; walk(path); }
      else out[key] = { type: "file", mode: info.mode & 0o7777, nlink: info.nlink, bytes: readFileSync(path, "utf8") };
    }
  };
  if (existsSync(root)) walk(root);
  return out;
}

/** A marked isolated home plus an "outside" directory that a planted link can point at. */
function world({ marked = true } = {}) {
  const home = fresh("iel-home-");
  chmodSync(home, 0o700);
  if (marked) writeIsolatedHomeMarker(isolatedHarnessScope({ env: { HARNESS_HOME: home } }));
  const outside = fresh("iel-outside-");
  writeFileSync(join(outside, "victim.txt"), "victim bytes\n", { mode: 0o640 });
  const cwd = fresh("iel-cwd-");
  return { home, outside, cwd };
}
const harness = w => join(w.home, ".harness");
const plantSymlink = (w, relative) => { mkdirSync(dirname(join(harness(w), relative)), { recursive: true }); symlinkSync(w.outside, join(harness(w), relative)); };

/** The adapter seams of a run launch, every one counted. A refused launch must leave them all at zero. */
function seams(id) {
  const calls = { availability: 0, preflight: 0, buildLaunch: 0, spawn: 0 };
  const real = resolveExecutionAdapter(id);
  const adapter = { ...real,
    availability: () => { calls.availability++; return { available: true, launchable: true }; },
    preflight: async () => { calls.preflight++; return { ok: true }; },
    buildLaunch: (...args) => { calls.buildLaunch++; return real.buildLaunch(...args); } };
  const spawnImpl = () => {
    calls.spawn++;
    const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.pid = 4242; child.kill = () => child.emit("close", 130);
    setImmediate(() => { child.stdout.emit("data", `${JSON.stringify({ type: "result", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } })}\n`); child.emit("close", 0); });
    return child;
  };
  return { calls, adapter, resolveAdapterImpl: () => adapter, spawnImpl };
}
const untouched = calls => assert.deepEqual(calls, { availability: 0, preflight: 0, buildLaunch: 0, spawn: 0 }, "no seam may be reached");
const launch = (w, s, agentId) => startRun({ homeDir: w.home, agentId, model: agentId === "claude" ? "sonnet" : "sol", task: "do the work", cwd: w.cwd, cliVersion: "test",
  resolveAdapterImpl: s.resolveAdapterImpl, spawnImpl: s.spawnImpl });
async function refused(promise, code) {
  await assert.rejects(promise, error => { assert.equal(error.name, "IsolatedScopeError"); assert.equal(error.code, code); return true; });
}
/** The common post-conditions of a refusal at an entry: the home and the outside target are exactly as they were, no seam was reached. */
function assertNothingHappened(w, before, calls) {
  assert.deepEqual(tree(w.home), before.home, "the home gained or changed no file");
  assert.deepEqual(tree(w.outside), before.outside, "the outside target is unchanged (bytes, mode, listing)");
  if (calls) untouched(calls);
}
const snapshot = w => ({ home: tree(w.home), outside: tree(w.outside) });

// ---- N1: startRun, marked home, a link under .harness, claude and codex adapters ------------------------------------------------

for (const agentId of ["claude", "codex"]) {
  test(`N1 startRun (${agentId} adapter): a marked home with .harness/runs linked outside refuses at the entry and writes nothing`, async () => {
    const w = world();
    plantSymlink(w, "runs");
    const before = snapshot(w);
    const s = seams(agentId);
    await refused(launch(w, s, agentId), "harness_tree_symlink");
    assertNothingHappened(w, before, s.calls);
  });
}

// ---- N2: runTeamExecCli, provider codex, marked home, sessions/PROJECT_KEY linked ----------------------------------------------

test("N2 runTeamExecCli (codex): a marked home with sessions/PROJECT_KEY linked refuses before any ledger row, catalog or login process", async () => {
  const w = world();
  const key = projectKeyForPath(w.cwd);
  plantSymlink(w, join("sessions", key));
  const before = snapshot(w);
  const seen = { catalog: 0, executable: 0, login: 0, spawn: 0, ledger: 0, trace: 0, route: 0 };
  const errors = [];
  const code = await runTeamExecCli({ provider: "codex", model: "sol" }, {
    homeDir: w.home, resolveRoot: async () => w.cwd, env: { ...process.env, HARNESS_HOME: w.home },
    stderr: { write: line => errors.push(String(line)) }, stdin: [],
    isModelExecutable: async () => { seen.executable++; return true; },
    isCatalogModelExecutable: async () => { seen.catalog++; return true; },
    codexLoginStatus: async () => { seen.login++; return { state: "chatgpt" }; },
    spawn: () => { seen.spawn++; throw new Error("spawn must not happen"); },
    appendLaunchRecord: async () => { seen.ledger++; }, appendOutcomeRecord: async () => { seen.ledger++; }, appendRoutingTrace: async () => { seen.trace++; },
    readTeamRoute: async () => { seen.route++; return null; }
  });
  assert.equal(code, 1);
  assert.match(errors.join(""), /harness_tree_symlink/);
  assert.deepEqual(seen, { catalog: 0, executable: 0, login: 0, spawn: 0, ledger: 0, trace: 0, route: 0 });
  assertNothingHappened(w, before);
});

// ---- N3: supervisePreparedRun, marked home with a link, the handoff stays ----------------------------------------------------------

/** A pending run record plus its handoff, so that without the guard the supervisor consumes the handoff, writes state and the lock and reaches the spawn seam. */
async function seedRun(home, project, runId) {
  const handoff = { agentId: "codex", task: "t", cwd: project, model: "sol", permissions: [], cliVersion: "test" };
  await writeRunState(home, createRunMetadata({ ...handoff, runId, provider: "codex" }));
  await writeRunHandoff(home, runId, handoff);
  assert.equal(hasRunHandoff(home, runId), true);
}
/** Seams whose buildLaunch succeeds, so an unguarded supervisor would reach the spawn seam. */
function launchableSeams(cwd) {
  const s = seams("codex");
  s.adapter.buildLaunch = () => { s.calls.buildLaunch++; return { command: "codex", args: ["exec"], cwd, env: {} }; };
  return s;
}

test("N3 supervisePreparedRun: a marked home with a link refuses before consuming the handoff", async () => {
  const w = world();
  const runId = "run_n3_aaaa";
  await seedRun(w.home, w.cwd, runId);
  plantSymlink(w, "sessions");
  const before = snapshot(w);
  const s = launchableSeams(w.cwd);
  await refused(supervisePreparedRun({ homeDir: w.home, runId, resolveAdapterImpl: s.resolveAdapterImpl, spawnImpl: s.spawnImpl }), "harness_tree_symlink");
  assert.equal(hasRunHandoff(w.home, runId), true, "the handoff is still there");
  assertNothingHappened(w, before, s.calls);
});

// ---- N4: the kairo CLI as a child process --------------------------------------------------------------------------------------

/** Fake claude and codex binaries first on PATH: each one writes the sentinel when it starts, so a started provider is observable. */
function fakeProviders() {
  const bin = fresh("iel-fakebin-");
  const sentinel = join(bin, "provider-started");
  for (const name of ["claude", "codex"]) writeFileSync(join(bin, name), `#!/bin/sh\n: > "${sentinel}"\n`, { mode: 0o700 });
  return { bin, sentinel, path: `${bin}:${process.env.PATH}` };
}

test("N4 kairo CLI child process: a marked home with a link exits 1 with the code on stderr, the home listing unchanged and no provider started", () => {
  const w = world();
  plantSymlink(w, "runs");
  const before = snapshot(w);
  const fake = fakeProviders();
  const child = spawnSync(process.execPath, [BIN, "team", "default", "--json"], { env: { ...process.env, HARNESS_HOME: w.home, PATH: fake.path }, encoding: "utf8", cwd: w.cwd });
  assert.equal(child.status, 1, child.stderr);
  assert.match(child.stderr, /harness_tree_symlink/);
  assert.equal(child.stdout, "");
  assert.equal(existsSync(fake.sentinel), false, "no provider binary was started");
  assertNothingHappened(w, before);
});

// ---- N5, N6: a link that reads as "no marker" ----------------------------------------------------------------------------------

test("N5 a relocated home whose .harness is a symlink to a directory without a marker refuses (harness_dir_not_plain)", async () => {
  const w = world({ marked: false });
  symlinkSync(w.outside, harness(w));
  const before = snapshot(w);
  assert.throws(() => isolatedHostScope({ env: { HARNESS_HOME: w.home } }), error => error instanceof IsolatedScopeError && error.code === "harness_dir_not_plain");
  const s = seams("codex");
  await refused(launch(w, s, "codex"), "harness_dir_not_plain");
  assertNothingHappened(w, before, s.calls);
});

test("N6 a marker that is a dangling symlink refuses (marker_not_plain), never reads as no marker", async () => {
  const w = world({ marked: false });
  mkdirSync(harness(w));
  symlinkSync(join(w.outside, "missing-marker.json"), join(harness(w), "isolated-home.json"));
  const before = snapshot(w);
  assert.throws(() => isolatedHostScope({ env: { HARNESS_HOME: w.home } }), error => error instanceof IsolatedScopeError && error.code === "marker_not_plain");
  const s = seams("codex");
  await refused(launch(w, s, "codex"), "marker_not_plain");
  assertNothingHappened(w, before, s.calls);
  assert.equal(existsSync(join(w.outside, "missing-marker.json")), false, "nothing was created through the dangling link");
});

test("a marker that is a directory or a hard-linked file refuses with marker_not_plain", () => {
  for (const make of [
    (marker, w) => mkdirSync(marker),
    (marker, w) => { writeFileSync(join(w.outside, "m.json"), "{}"); linkSync(join(w.outside, "m.json"), marker); }
  ]) {
    const w = world({ marked: false });
    mkdirSync(harness(w));
    make(join(harness(w), "isolated-home.json"), w);
    assert.throws(() => isolatedHostScope({ env: { HARNESS_HOME: w.home } }), error => error instanceof IsolatedScopeError && error.code === "marker_not_plain");
  }
});

// ---- N7: isolation required by the activation once the marker is gone -------------------------------------------------------------

async function activatedWorld(label) {
  const w = await matrixWorld(label, { team: BUILDER_TEAM });
  chmodSync(w.dirs.harness, 0o700);
  const catalog = JSON.stringify({ savedAt: Date.now(), models: [...CODEX_CATALOG, { id: "sol", displayName: "Sol", isDefault: false, hidden: false }] });
  for (const home of [w.dirs.harness, resolveHomeDir(process.env)]) {
    const path = harnessHomePaths(home).codexModelsLastGoodPath;
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, catalog);
  }
  return w;
}
async function activateIsolated(w) {
  const errors = [];
  const saved = process.exitCode; process.exitCode = undefined;
  const result = await runAdmissionCli({ cwd: w.dirs.project, admissionAction: "activate-isolated", yes: true, hookProtocol: DIRECTIVE, json: true }, {
    env: { HARNESS_HOME: w.dirs.harness }, resolveRoot: async () => w.dirs.project, coreCommit: "candidate", pluginVersion: "candidate",
    log: () => {}, error: line => errors.push(line), isInteractive: () => true });
  const exitCode = process.exitCode ?? 0; process.exitCode = saved;
  assert.equal(exitCode, 0, errors.join("\n"));
  return result;
}
const grantRows = async w => (await readAuthorityState({ homeDir: w.dirs.harness })).grants.length;

test("N7 a home activated through activate-isolated, then its marker removed: startRun and runTeamExecCli refuse (isolation_required_unmet), nothing is granted or spawned", async () => {
  const w = await activatedWorld("iel-n7");
  const result = await activateIsolated(w);
  const record = JSON.parse(await readFile(result.path, "utf8"));
  assert.equal(record.activation.isolatedHome, w.dirs.harness, "the activation record names the canonical isolated home");
  unlinkSync(join(w.dirs.harness, ".harness", "isolated-home.json"));
  const before = { home: tree(w.dirs.harness), project: tree(w.dirs.project) };
  const s = seams("codex");
  await refused(startRun({ homeDir: w.dirs.harness, agentId: "codex", model: "sol", role: "Builder", task: "do the work", cwd: w.dirs.project, cliVersion: "test",
    resolveAdapterImpl: s.resolveAdapterImpl, spawnImpl: s.spawnImpl }), "isolation_required_unmet");
  untouched(s.calls);
  assert.equal(gateModule.authorityLedgerPresent(w.dirs.harness), false, "no grant row (the account authority ledger was never created)");
  assert.deepEqual(readdirSync(join(w.dirs.harness, ".harness")).filter(name => name === "runs"), [], "no run record directory");
  // team exec: refused before the catalog and login processes.
  const seen = { catalog: 0, executable: 0, login: 0, spawn: 0, ledger: 0 };
  const errors = [];
  const code = await runTeamExecCli({ provider: "codex", model: "sol", role: "Builder" }, {
    homeDir: w.dirs.harness, resolveRoot: async () => w.dirs.project, env: { ...process.env, HARNESS_HOME: w.dirs.harness },
    stderr: { write: line => errors.push(String(line)) }, stdin: [],
    isModelExecutable: async () => { seen.executable++; return true; }, isCatalogModelExecutable: async () => { seen.catalog++; return true; },
    codexLoginStatus: async () => { seen.login++; return { state: "chatgpt" }; }, spawn: () => { seen.spawn++; throw new Error("no spawn"); },
    appendLaunchRecord: async () => { seen.ledger++; }, appendOutcomeRecord: async () => { seen.ledger++; }
  });
  assert.equal(code, 1);
  assert.match(errors.join(""), /isolation_required_unmet/);
  assert.deepEqual(seen, { catalog: 0, executable: 0, login: 0, spawn: 0, ledger: 0 });
  assert.equal(gateModule.authorityLedgerPresent(w.dirs.harness), false);
  assert.deepEqual(tree(w.dirs.harness), before.home);
  assert.deepEqual(tree(w.dirs.project), before.project);
});

test("a malformed or foreign isolatedHome in the activation record refuses with isolation_required_unmet", async () => {
  const w = await activatedWorld("iel-n7b");
  await activateIsolated(w);
  const path = (await import("../src/global/team/admission-contract.js")).admissionContractPath(w.dirs.harness, w.dirs.project);
  const original = JSON.parse(await readFile(path, "utf8"));
  for (const value of [null, 7, "relative/home", join(fresh("iel-other-"))]) {
    await writeFile(path, JSON.stringify({ ...original, activation: { ...original.activation, isolatedHome: value } }));
    await assert.rejects(async () => scopeModule.isolatedLaunchScope(w.dirs.harness), error => error.name === "IsolatedScopeError" && error.code === "isolation_required_unmet", String(value));
  }
  await writeFile(path, JSON.stringify(original));
  scopeModule.isolatedLaunchScope(w.dirs.harness);
});

test("activating again updates an activation record that lacks isolatedHome", async () => {
  const w = await activatedWorld("iel-n7c");
  await activateIsolated(w);
  const path = (await import("../src/global/team/admission-contract.js")).admissionContractPath(w.dirs.harness, w.dirs.project);
  const stored = JSON.parse(await readFile(path, "utf8"));
  const { isolatedHome, ...withoutField } = stored.activation;
  await writeFile(path, JSON.stringify({ ...stored, activation: withoutField }));
  const again = await (await import("../src/global/team/admission-contract.js")).setActivationRecord(w.dirs.harness, w.dirs.project, { hookProtocols: [DIRECTIVE], authority: true, isolatedHome: w.dirs.harness });
  assert.equal(again.applied, true);
  assert.equal(JSON.parse(await readFile(path, "utf8")).activation.isolatedHome, w.dirs.harness);
  const third = await (await import("../src/global/team/admission-contract.js")).setActivationRecord(w.dirs.harness, w.dirs.project, { hookProtocols: [DIRECTIVE], authority: true, isolatedHome: w.dirs.harness });
  assert.equal(third.applied, false, "an identical record is not rewritten");
});

// ---- N8: the atomic writers never delete a file they did not create ---------------------------------------------------------------

test("N8 writeAtomicFile and writeAtomicFileSync leave an existing file at the injected temp path intact", async () => {
  const dir = fresh("iel-atomic-");
  for (const kind of ["async", "sync"]) {
    const temp = join(dir, `${kind}.tmp`);
    const target = join(dir, `${kind}.json`);
    writeFileSync(temp, "not ours\n", { mode: 0o640 });
    const run = kind === "async" ? () => writeAtomicFile(target, "payload", { createTempPath: () => temp }) : () => writeAtomicFileSync(target, "payload", { createTempPath: () => temp });
    await assert.rejects(Promise.resolve().then(run), error => error.code === "EEXIST");
    assert.equal(readFileSync(temp, "utf8"), "not ours\n", `${kind}: the existing file is intact`);
    assert.equal(statSync(temp).mode & 0o7777, 0o640);
    assert.equal(existsSync(target), false);
  }
});

test("writeAtomicFile and writeAtomicFileSync still remove the temp file they created when a later step fails", async () => {
  const dir = fresh("iel-atomic-ok-");
  const target = join(dir, "t.json");
  const temp = join(dir, "t.tmp");
  await assert.rejects(writeAtomicFile(target, "x", { createTempPath: () => temp, rename: async () => { throw new Error("rename failed"); } }), /rename failed/);
  assert.equal(existsSync(temp), false);
  mkdirSync(target);
  assert.throws(() => writeAtomicFileSync(target, "x", { createTempPath: () => temp }));
  assert.equal(existsSync(temp), false);
});

// ---- N9: ensureCandidateShim --------------------------------------------------------------------------------------------------------

const shimScope = home => isolatedHarnessScope({ env: { HARNESS_HOME: home } });
const SHIM = "candidate-bin";

test("N9 ensureCandidateShim: a candidate-bin symlinked to a directory holding an identical shim throws", () => {
  const w = world({ marked: false });
  const scope = (mkdirSync(harness(w)), shimScope(w.home));
  const real = fresh("iel-shim-real-");
  const direct = fresh("iel-shim-direct-");
  chmodSync(direct, 0o700);
  const scopeForDirect = (mkdirSync(join(direct, ".harness")), shimScope(direct));
  ensureCandidateShim(scopeForDirect);
  const identical = readFileSync(join(direct, ".harness", SHIM, "kairo"), "utf8");
  writeFileSync(join(real, "kairo"), identical, { mode: 0o700 });
  symlinkSync(real, join(harness(w), SHIM));
  const before = { home: tree(w.home), real: tree(real) };
  assert.throws(() => ensureCandidateShim(scope), error => error instanceof IsolatedScopeError);
  assert.deepEqual(tree(w.home), before.home);
  assert.deepEqual(tree(real), before.real);
});

test("N9 ensureCandidateShim: an identical shim with extra mode bits is rewritten to 0700", t => {
  const w = world({ marked: false });
  mkdirSync(harness(w));
  const scope = shimScope(w.home);
  const dir = ensureCandidateShim(scope);
  const shim = join(dir, "kairo");
  const content = readFileSync(shim, "utf8");
  chmodSync(shim, 0o4700);
  if ((statSync(shim).mode & 0o7777) !== 0o4700) { t.skip("the platform dropped the setuid bit: there is no extra mode bit to prove a rewrite with"); return; }
  assert.equal(ensureCandidateShim(scope), dir);
  assert.equal(statSync(shim).mode & 0o7777, 0o700);
  assert.equal(readFileSync(shim, "utf8"), content);
});

// ---- N10: the walk fails closed ------------------------------------------------------------------------------------------------------

test("N10 the tree walk: an unreadable directory gives harness_tree_unreadable", { skip: typeof process.getuid === "function" && process.getuid() === 0 }, () => {
  const w = world({ marked: false });
  const locked = join(harness(w), "locked");
  mkdirSync(locked, { recursive: true });
  chmodSync(locked, 0o000);
  try {
    assert.throws(() => assertHarnessTreeSafe({ harnessDir: harness(w) }), error => error instanceof IsolatedScopeError && error.code === "harness_tree_unreadable");
  } finally { chmodSync(locked, 0o700); }
});

test("N10 the tree walk: walkLimit exceeded gives harness_tree_too_large", () => {
  const w = world({ marked: false });
  mkdirSync(join(harness(w), "a"), { recursive: true });
  for (const name of ["1", "2", "3"]) writeFileSync(join(harness(w), "a", name), name);
  assert.throws(() => assertHarnessTreeSafe({ harnessDir: harness(w) }, { walkLimit: 2 }), error => error instanceof IsolatedScopeError && error.code === "harness_tree_too_large");
  assertHarnessTreeSafe({ harnessDir: harness(w) }, { walkLimit: 10 });
});

// ---- positive regressions -----------------------------------------------------------------------------------------------------------------

test("P1 a plain marked home: startRun with a fake adapter writes its run record inside the home", async () => {
  await withStubExecutables(["codex"], async () => {
    const w = world();
    const s = seams("codex");
    const { runId, completion } = await launch(w, s, "codex");
    const final = await completion;
    assert.equal(final.state, "completed");
    assert.equal(s.calls.spawn, 1);
    assert.equal(existsSync(join(w.home, ".harness", "runs", runId, "state.json")), true);
  });
});

test("P2 a plain relocated home without a marker: startRun launches as before", async () => {
  await withStubExecutables(["codex"], async () => {
    const w = world({ marked: false });
    mkdirSync(harness(w));
    const s = seams("codex");
    const { runId, completion } = await launch(w, s, "codex");
    assert.equal((await completion).state, "completed");
    assert.equal(s.calls.spawn, 1);
    assert.equal(existsSync(join(w.home, ".harness", "runs", runId, "state.json")), true);
  });
});

test("P3 an activation with launch authority and without isolatedHome, home without a marker: the grant is issued as before", async () => {
  await withStubExecutables(["codex"], async () => {
    const w = await activatedWorld("iel-p3");
    await w.setContract({ ...ACTIVE, activation: { ...ACTIVE.activation, protocolVersions: [V1, "kairo.launch-authority/v1"] } });
    const now = Date.now();
    await appendObservedWindows(w.dirs.harness, "codex", [{ window: "5h", remainingPercent: 100, resetsAt: now + 7200000 }, { window: "weekly", remainingPercent: 100, resetsAt: now + 360000000 }],
      { now: () => now, source: "codex-app-server" });
    const s = seams("codex");
    const { completion } = await startRun({ homeDir: w.dirs.harness, agentId: "codex", model: "sol", role: "Builder", task: "do the work", cwd: w.dirs.project, cliVersion: "test",
      resolveAdapterImpl: s.resolveAdapterImpl, spawnImpl: s.spawnImpl });
    await completion;
    assert.equal(s.calls.spawn, 1);
    assert.equal(await grantRows(w), 1);
  });
});

test("P4 isolatedLaunchScope returns null for the real account home (and the realHome seam), and a scope for a marked home", () => {
  const real = (() => { try { return userInfo().homedir; } catch { return null; } })();
  if (real) assert.equal(scopeModule.isolatedLaunchScope(real), null);
  const stand = fresh("iel-real-stand-");
  assert.equal(scopeModule.isolatedLaunchScope(stand, { realHome: stand }), null);
  const link = join(fresh("iel-real-link-"), "home");
  symlinkSync(stand, link);
  assert.equal(scopeModule.isolatedLaunchScope(link, { realHome: stand }), null, "a link to the real home is the real home");
  const w = world();
  assert.equal(scopeModule.isolatedLaunchScope(w.home).home, w.home);
  assert.equal(scopeModule.isolatedLaunchScope(world({ marked: false }).home), null);
});

test("a marked home whose harness is plain and clean still reads as isolated (the new checks refuse links only)", () => {
  const w = world();
  mkdirSync(join(harness(w), "runs", "r1"), { recursive: true });
  writeFileSync(join(harness(w), "runs", "r1", "state.json"), "{}");
  assert.equal(isolatedHostScope({ env: { HARNESS_HOME: w.home } }).home, w.home);
});

// ---- third correction (R4 F1): the one guard requires the isolated home from the home's own activation records ----------------------
// The guard rejects static links and a removed marker; it is not a sandbox. Residuals, not closed: a same-user process racing the check, and a
// home whose marker and every claim were removed (or whose contract file was deleted) reads as an ordinary home.

const LAUNCH_AUTHORITY = "kairo.launch-authority/v1";
const contractFile = (home, key) => join(home, ".harness", "sessions", key, "admission-contract.json");
const writeContract = (home, key, value) => {
  mkdirSync(dirname(contractFile(home, key)), { recursive: true });
  writeFileSync(contractFile(home, key), typeof value === "string" ? value : JSON.stringify(value));
};
const bareContract = activation => ({ schema: "kairo.admission-contract/v1", contract: 1, enabled: true, ...(activation === undefined ? {} : { activation }) });
const guardRefuses = (call, code) => assert.throws(call, error => { assert.equal(error.name, "IsolatedScopeError"); assert.equal(error.code, code); return true; });
const activationRecordPath = w => contractFile(w.dirs.harness, projectKeyForPath(w.dirs.project));

test("T1 supervisePreparedRun: a home activated through activate-isolated whose marker was removed refuses; the handoff stays, no state or lock is written, no seam is reached", async () => {
  const w = await activatedWorld("iel-t1");
  await activateIsolated(w);
  unlinkSync(join(w.dirs.harness, ".harness", "isolated-home.json"));
  const runId = "run_t1_aaaa";
  await seedRun(w.dirs.harness, w.dirs.project, runId);
  const before = { home: tree(w.dirs.harness), project: tree(w.dirs.project) };
  const s = launchableSeams(w.dirs.project);
  await refused(supervisePreparedRun({ homeDir: w.dirs.harness, runId, resolveAdapterImpl: s.resolveAdapterImpl, spawnImpl: s.spawnImpl }), "isolation_required_unmet");
  assert.equal(hasRunHandoff(w.dirs.harness, runId), true, "the handoff is still there");
  assert.deepEqual(tree(w.dirs.harness), before.home, "no run state, lock or event was written");
  assert.deepEqual(tree(w.dirs.project), before.project);
  untouched(s.calls);
});

test("T2 startRun where the activation does not require launch authority but names the isolated home, marker removed: refuses before any write", async () => {
  const w = await activatedWorld("iel-t2");
  await activateIsolated(w);
  const path = activationRecordPath(w);
  const record = JSON.parse(await readFile(path, "utf8"));
  record.activation.protocolVersions = record.activation.protocolVersions.filter(version => version !== LAUNCH_AUTHORITY);
  await writeFile(path, JSON.stringify(record));
  assert.equal(await gateModule.readLaunchAuthorityActive(w.dirs.harness, w.dirs.project), false, "premise: launch authority is not required");
  assert.equal(JSON.parse(await readFile(path, "utf8")).activation.isolatedHome, w.dirs.harness, "premise: the activation still names the isolated home");
  unlinkSync(join(w.dirs.harness, ".harness", "isolated-home.json"));
  const before = { home: tree(w.dirs.harness), project: tree(w.dirs.project) };
  const s = seams("codex");
  await refused(startRun({ homeDir: w.dirs.harness, agentId: "codex", model: "sol", role: "Builder", task: "do the work", cwd: w.dirs.project, cliVersion: "test",
    resolveAdapterImpl: s.resolveAdapterImpl, spawnImpl: s.spawnImpl }), "isolation_required_unmet");
  assert.deepEqual(tree(w.dirs.harness), before.home);
  assert.deepEqual(tree(w.dirs.project), before.project);
  untouched(s.calls);
});

test("T3 an ordinary admission activate after activate-isolated keeps the isolatedHome of the record", async () => {
  const w = await activatedWorld("iel-t3");
  const result = await activateIsolated(w);
  const errors = [];
  const saved = process.exitCode; process.exitCode = undefined;
  await runAdmissionCli({ cwd: w.dirs.project, admissionAction: "activate", hookProtocol: DIRECTIVE, json: true }, {
    homeDir: w.dirs.harness, resolveRoot: async () => w.dirs.project, coreCommit: "candidate", pluginVersion: "candidate", log: () => {}, error: line => errors.push(line) });
  process.exitCode = saved;
  const record = JSON.parse(await readFile(result.path, "utf8"));
  assert.equal(record.activation.isolatedHome, w.dirs.harness, errors.join("\n"));
});

test("T4 kairo team guard --json as a child process: a marked home with a link prints one JSON deny answer and exits 1", () => {
  const w = world();
  plantSymlink(w, "runs");
  const before = snapshot(w);
  const child = spawnSync(process.execPath, [BIN, "team", "guard", "--json"], { env: { ...process.env, HARNESS_HOME: w.home }, encoding: "utf8", cwd: w.cwd, input: "{}" });
  assert.equal(child.status, 1, child.stderr);
  const answer = JSON.parse(child.stdout);
  assert.equal(answer.allow, false);
  assert.match(answer.reason, /harness_tree_symlink/);
  assert.equal(child.stdout.trim().split("\n").length, 1, "stdout is one JSON object");
  assertNothingHappened(w, before);
});

test("T5 a valid marker and the activation of another project naming a different home: startRun refuses", async () => {
  const w = await activatedWorld("iel-t5");
  await activateIsolated(w);
  writeContract(w.dirs.harness, "other-project", bareContract({ protocolVersions: [DIRECTIVE], consumers: ["hook"], isolatedHome: fresh("iel-other-") }));
  const before = { home: tree(w.dirs.harness), project: tree(w.dirs.project) };
  const s = seams("codex");
  await refused(startRun({ homeDir: w.dirs.harness, agentId: "codex", model: "sol", role: "Builder", task: "do the work", cwd: w.dirs.project, cliVersion: "test",
    resolveAdapterImpl: s.resolveAdapterImpl, spawnImpl: s.spawnImpl }), "isolation_required_unmet");
  assert.deepEqual(tree(w.dirs.harness), before.home);
  untouched(s.calls);
});

// MA2 stays current design: a relocated home WITHOUT a marker reads a claim only from an admission contract that reads as a JSON object (links
// followed, read only, the way readAdmissionContract reads it). Anything else is no claim and never throws, so a corrupt contract degrades an
// unmarked launch instead of refusing every command of the home.
const UNMARKED_CASES = {
  "a contract that is not JSON": (w, key) => writeContract(w.home, key, "{ not json"),
  "a contract that is a JSON array": (w, key) => writeContract(w.home, key, "[]"),
  "a contract that is a JSON number": (w, key) => writeContract(w.home, key, "7"),
  "a contract that is a symlink": (w, key) => { mkdirSync(dirname(contractFile(w.home, key)), { recursive: true }); symlinkSync(join(w.outside, "victim.txt"), contractFile(w.home, key)); },
  "a contract that is a dangling symlink": (w, key) => { mkdirSync(dirname(contractFile(w.home, key)), { recursive: true }); symlinkSync(join(w.outside, "missing.json"), contractFile(w.home, key)); },
  "a contract that is a directory": (w, key) => mkdirSync(contractFile(w.home, key), { recursive: true }),
  "a contract with a second link": (w, key) => { writeContract(w.home, key, bareContract()); linkSync(contractFile(w.home, key), join(w.outside, "second-link.json")); },
  "a project directory that is a symlink": (w, key) => { mkdirSync(join(harness(w), "sessions"), { recursive: true }); symlinkSync(w.outside, join(harness(w), "sessions", key)); },
  ".harness/sessions as a symlink": w => { symlinkSync(w.outside, join(harness(w), "sessions")); }
};
async function seedSolCatalog() {
  const catalogPath = harnessHomePaths(resolveHomeDir(process.env)).codexModelsLastGoodPath;
  await mkdir(dirname(catalogPath), { recursive: true });
  await writeFile(catalogPath, JSON.stringify({ savedAt: Date.now(), models: [...CODEX_CATALOG, { id: "sol", displayName: "Sol", isDefault: false, hidden: false }] }));
}
for (const [label, make] of Object.entries(UNMARKED_CASES)) {
  test(`U1 a relocated home without a marker and ${label}: startRun launches, the run record is written and every outside target keeps its bytes`, async () => {
    await seedSolCatalog();
    await withStubExecutables(["codex"], async () => {
      const w = world({ marked: false });
      mkdirSync(harness(w), { recursive: true });
      make(w, "proj-key");
      const before = tree(w.outside);
      const s = seams("codex");
      const { runId, completion } = await launch(w, s, "codex");
      assert.equal((await completion).state, "completed");
      assert.equal(s.calls.spawn, 1, "the seam was reached");
      assert.equal(existsSync(join(w.home, ".harness", "runs", runId, "state.json")), true, "the run record was written");
      const after = tree(w.outside);
      for (const [key, entry] of Object.entries(before)) assert.deepEqual(after[key], entry, `${key} keeps its type, mode and bytes`);
    });
  });
}

test("U2 a relocated home without a marker and a contract that is a symlink to a valid contract naming isolatedHome: startRun refuses with isolation_required_unmet, nothing written", async () => {
  const w = world({ marked: false });
  mkdirSync(join(harness(w), "sessions", "proj-key"), { recursive: true });
  writeFileSync(join(w.outside, "claim.json"), JSON.stringify(bareContract({ isolatedHome: w.home })));
  symlinkSync(join(w.outside, "claim.json"), contractFile(w.home, "proj-key"));
  const before = snapshot(w);
  const s = seams("codex");
  await refused(launch(w, s, "codex"), "isolation_required_unmet");
  assertNothingHappened(w, before, s.calls);
});

// A valid marker: an activation record that exists but is not a plain single-link file holding a JSON object stays a refusal.
const MARKED_CASES = {
  "not JSON": (w, key) => writeContract(w.home, key, "{ not json"),
  "a JSON array": (w, key) => writeContract(w.home, key, "[]"),
  "a JSON number": (w, key) => writeContract(w.home, key, "7"),
  "a directory": (w, key) => mkdirSync(contractFile(w.home, key), { recursive: true })
};
for (const [label, make] of Object.entries(MARKED_CASES)) {
  test(`S1 a marked home and a contract that is ${label}: startRun refuses with isolation_requirement_unknown, nothing written, no seam reached`, async () => {
    const w = world();
    make(w, "proj-key");
    const before = snapshot(w);
    const s = seams("codex");
    await refused(launch(w, s, "codex"), "isolation_requirement_unknown");
    assertNothingHappened(w, before, s.calls);
  });
}

test("T7 the claim walk is bounded: more project directories than the walk limit refuse with harness_tree_too_large", () => {
  const w = world({ marked: false });
  for (const key of ["a", "b", "c", "d"]) mkdirSync(join(harness(w), "sessions", key), { recursive: true });
  guardRefuses(() => scopeModule.isolatedLaunchScope(w.home, { walkLimit: 2 }), "harness_tree_too_large");
  assert.equal(scopeModule.isolatedLaunchScope(w.home, { walkLimit: 100 }), null, "within the limit and without a claim the home reads as an ordinary home");
});

test("the guard: a claim without a marker, a relative claim, a foreign claim under a marker and a disabled or claim-free contract", () => {
  const unmarked = world({ marked: false });
  mkdirSync(harness(unmarked));
  writeContract(unmarked.home, "p1", bareContract({ protocolVersions: [], consumers: [] }));
  assert.equal(scopeModule.isolatedLaunchScope(unmarked.home), null, "an activation without isolatedHome is no claim");
  writeContract(unmarked.home, "p2", { schema: "kairo.admission-contract/v1", contract: 1, enabled: false, disabledAt: "2026-01-01T00:00:00Z" });
  assert.equal(scopeModule.isolatedLaunchScope(unmarked.home), null, "a disabled contract is no claim");
  writeContract(unmarked.home, "p3", bareContract({ isolatedHome: unmarked.home }));
  guardRefuses(() => scopeModule.isolatedLaunchScope(unmarked.home), "isolation_required_unmet");
  writeContract(unmarked.home, "p3", bareContract({ isolatedHome: "relative/home" }));
  guardRefuses(() => scopeModule.isolatedLaunchScope(unmarked.home), "isolation_required_unmet");
  writeContract(unmarked.home, "p3", bareContract({ isolatedHome: null }));
  guardRefuses(() => scopeModule.isolatedLaunchScope(unmarked.home), "isolation_required_unmet");
  const marked = world();
  writeContract(marked.home, "p1", bareContract({ isolatedHome: marked.home }));
  assert.equal(scopeModule.isolatedLaunchScope(marked.home).home, marked.home, "a claim naming exactly this home under a valid marker is met");
  writeContract(marked.home, "p2", bareContract({ isolatedHome: unmarked.home }));
  guardRefuses(() => scopeModule.isolatedLaunchScope(marked.home), "isolation_required_unmet");
});

// ---- pinned: must pass on the base commit and after the change, same assertions -------------------------------------------------------

const kairo = (args, env, cwd, extra = {}) => spawnSync(process.execPath, [BIN, ...args], { env, encoding: "utf8", cwd, ...extra });
const withoutHarnessHome = extra => { const { HARNESS_HOME, ...rest } = process.env; return { ...rest, ...extra }; };

test("K1 HOME relocated to a plain home with HARNESS_HOME unset and no claim: a read-only command behaves as before", () => {
  const home = fresh("iel-k1-home-");
  chmodSync(home, 0o700);
  const child = kairo(["team", "detect-exhaustion", "--text", "usage limit reached", "--adapter", "codex"], withoutHarnessHome({ HOME: home }), home);
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stderr, "");
  assert.equal(child.stdout, '{"provider":"codex","reason":"usage limit reached"}\n');
});

test("K2 HOME relocated with HARNESS_HOME unset and .harness a symlink refuses with harness_dir_not_plain", () => {
  const w = world({ marked: false });
  symlinkSync(w.outside, harness(w));
  const child = kairo(["team", "detect-exhaustion", "--text", "x"], withoutHarnessHome({ HOME: w.home }), w.cwd);
  assert.equal(child.status, 1, child.stderr);
  assert.match(child.stderr, /harness_dir_not_plain/);
  assert.equal(child.stdout, "");
});

test("K3 kairo test --help in a marked home with a link refuses", () => {
  const w = world();
  plantSymlink(w, "runs");
  const child = kairo(["test", "--help"], { ...process.env, HARNESS_HOME: w.home }, w.cwd);
  assert.equal(child.status, 1, child.stderr);
  assert.match(child.stderr, /harness_tree_symlink/);
  assert.equal(child.stdout, "");
});

test("K4 a relocated home without a marker and a valid contract without isolatedHome, or no contract at all: startRun launches as before", async () => {
  const catalogPath = harnessHomePaths(resolveHomeDir(process.env)).codexModelsLastGoodPath;
  await mkdir(dirname(catalogPath), { recursive: true });
  await writeFile(catalogPath, JSON.stringify({ savedAt: Date.now(), models: [...CODEX_CATALOG, { id: "sol", displayName: "Sol", isDefault: false, hidden: false }] }));
  await withStubExecutables(["codex"], async () => {
    for (const make of [w => writeContract(w.home, "proj-key", { ...bareContract({ protocolVersions: [], consumers: [] }), enabled: false }), w => mkdirSync(join(harness(w), "sessions", "proj-key"), { recursive: true })]) {
      const w = world({ marked: false });
      mkdirSync(harness(w));
      make(w);
      const s = seams("codex");
      const { runId, completion } = await launch(w, s, "codex");
      assert.equal((await completion).state, "completed");
      assert.equal(s.calls.spawn, 1);
      assert.equal(existsSync(join(w.home, ".harness", "runs", runId, "state.json")), true);
    }
  });
});

// ---- MA2 in a marked home: a corrupt contract refuses the launch commands, but admission status and admission disable keep working -----

/** A marked home, a git project and a contract that is not JSON at the project's own contract path. */
function corruptContractWorld() {
  const w = world();
  const project = fresh("iel-project-");
  assert.equal(spawnSync("git", ["init", "-q", project]).status, 0);
  const path = admissionContractPath(w.home, project);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "{ not json");
  return { ...w, project, path };
}
const markedEnv = w => ({ ...process.env, HARNESS_HOME: w.home });

test("S2 a marked home and a contract that is not JSON: team default --json and team admission activate exit 1 with the code on stderr, team guard --json prints one deny object", () => {
  const w = corruptContractWorld();
  const before = tree(w.home);
  for (const args of [["team", "default", "--json"], ["team", "admission", "activate", "--json", "--cwd", w.project]]) {
    const child = kairo(args, markedEnv(w), w.project);
    assert.equal(child.status, 1, `${args.join(" ")}: ${child.stderr}`);
    assert.match(child.stderr, /isolation_requirement_unknown/, args.join(" "));
    assert.equal(child.stdout, "", args.join(" "));
  }
  const guard = kairo(["team", "guard", "--json"], markedEnv(w), w.project, { input: "{}" });
  assert.equal(guard.status, 1, guard.stderr);
  const answer = JSON.parse(guard.stdout);
  assert.equal(answer.allow, false);
  assert.match(answer.reason, /isolation_requirement_unknown/);
  assert.equal(guard.stdout.trim().split("\n").length, 1, "stdout is one JSON object");
  assert.deepEqual(tree(w.home), before, "no refused command wrote anything");
});

test("R1 a marked home and a contract that is not JSON, kairo as a child process: admission status reports invalid and corrupt, admission disable repairs it, a later team default runs", async () => {
  const w = corruptContractWorld();
  const status = kairo(["team", "admission", "status", "--json", "--cwd", w.project], markedEnv(w), w.project);
  assert.equal(status.status, 1, status.stderr);
  assert.doesNotMatch(status.stderr, /isolation_requirement_unknown/);
  const report = JSON.parse(status.stdout);
  assert.deepEqual([report.state, report.reason], ["invalid", "corrupt"]);
  const disable = kairo(["team", "admission", "disable", "--cwd", w.project], markedEnv(w), w.project);
  assert.equal(disable.status, 0, disable.stderr);
  assert.doesNotMatch(disable.stderr, /isolation_requirement_unknown/);
  const read = await readAdmissionContract(w.home, w.project);
  assert.deepEqual([read.state, read.reason], ["inactive", "disabled"]);
  const next = kairo(["team", "default", "--json"], markedEnv(w), w.project);
  assert.doesNotMatch(next.stderr, /isolation_/, next.stderr);
  assert.doesNotThrow(() => JSON.parse(next.stdout), next.stdout);
});
