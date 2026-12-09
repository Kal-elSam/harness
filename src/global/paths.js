import { accessSync, constants as fsConstants, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { delimiter, isAbsolute, join, relative, resolve, sep } from "node:path";

export const HARNESS_DIR_NAME = ".harness";
// The per-project admission contract file (sessions/PROJECT_KEY/<name>): one name for the writer (admission-contract.js) and the isolation claim reader (isolated-scope.js).
export const ADMISSION_CONTRACT_FILE = "admission-contract.json";

export function resolveHomeDir(env = process.env) {
  const home = env.HARNESS_HOME ?? homedir();
  assertIsolatedHome(home);
  return home;
}

// Test isolation guard (fail closed). It is active only in a test context: the flag that test/helpers/test-isolation-preload.mjs
// sets, or the marker node:test gives its child processes. Outside a test context every helper below returns at its first line,
// so production behavior does not change.
export const TEST_ISOLATION_FLAG = "KAIRO_TEST_ISOLATION";
const NATIVE_FETCH_KEY = Symbol.for("kairo.testIsolation.nativeFetch");
const fetchAtLoad = globalThis.fetch;

export function testIsolationActive(env = process.env) {
  return env[TEST_ISOLATION_FLAG] === "1" || Boolean(env.NODE_TEST_CONTEXT);
}

function testIsolationError(message) {
  return Object.assign(new Error(`test isolation: ${message}`), { name: "TestIsolationError", code: "KAIRO_TEST_ISOLATION" });
}

const canonicalPath = (path) => { try { return realpathSync(path); } catch { return resolve(path); } };
const isWithin = (root, path) => {
  const rel = relative(root, path);
  return rel === "" || (rel.split(sep)[0] !== ".." && !isAbsolute(rel));
};

/** Under test, throws when `home` lies inside the account's real home directory (read from the user database, not $HOME). */
export function assertIsolatedHome(home) {
  if (!testIsolationActive()) return;
  let realHome = null;
  try { realHome = userInfo().homedir || null; } catch { /* no user database entry: nothing to protect against */ }
  if (realHome && isWithin(canonicalPath(realHome), canonicalPath(home))) {
    throw testIsolationError(`refusing to resolve the home ${home}: it is inside the real user home ${realHome}`);
  }
}

function findOnPath(command, pathValue) {
  for (const dir of String(pathValue ?? "").split(delimiter).filter(Boolean)) {
    const candidate = join(dir, command);
    try { if (statSync(candidate).isFile()) { accessSync(candidate, fsConstants.X_OK); return candidate; } } catch { /* next entry */ }
  }
  return null;
}

/**
 * Under test, returns the refusal error for spawning `command` from PATH when it resolves to a binary outside the test scratch
 * (the isolation root or TMPDIR), that is a real installed tool. A test's own fake binary under its scratch stays allowed, and a
 * command that is not on PATH at all is left to fail as it would anyway. Returns null when the spawn may proceed.
 */
export function realToolRefusal(command, env = process.env) {
  if (!testIsolationActive()) return null;
  const found = findOnPath(command, env.PATH);
  if (!found) return null;
  const resolved = canonicalPath(found);
  const fakeRoots = [env.KAIRO_TEST_ISOLATION_ROOT, tmpdir()].filter(Boolean).map(canonicalPath);
  if (fakeRoots.some(root => isWithin(root, resolved))) return null;
  return testIsolationError(`refusing to spawn the real ${command} binary (${resolved}) under test; put a fake ${command} under the test scratch directory first on PATH`);
}

/** Under test, throws before the default fetch reaches the network; a fetch a test installed in its place stays allowed. */
export function assertNetworkAllowed(url) {
  if (!testIsolationActive()) return;
  if (globalThis.fetch === (globalThis[NATIVE_FETCH_KEY] ?? fetchAtLoad)) {
    throw testIsolationError(`refusing a network fetch of ${url} under test; inject a fetch replacement instead`);
  }
}

export function harnessHomePaths(homeDir) {
  const root = join(homeDir, HARNESS_DIR_NAME);

  return {
    homeDir,
    root,
    statePath: join(root, "state.json"),
    policyPath: join(root, "policy.json"),
    profilePath: join(root, "profile.json"),
    historyPath: join(root, "history.jsonl"),
    runsDir: join(root, "runs"),
    reviewsDir: join(root, "reviews"),
    alertsDir: join(root, "alerts"),
    monitorDir: join(root, "monitor"),
    monitorStatePath: join(root, "monitor", "state.json"),
    coreDir: join(root, "core"),
    backupsDir: join(root, "backups"),
    sessionsDir: join(root, "sessions"),
    worktreesDir: join(root, "worktrees"),
    usageDir: join(root, "usage"),
    modelIntelligencePath: join(root, "model-intelligence.json"),
    roleAptitudeEvidencePath: join(root, "role-aptitude-evidence.json"),
    claudeEntitlementPath: join(root, "claude-entitlement.json"),
    cursorAccessPath: join(root, "cursor-access.json"),
    huggingfaceLeaderboardPath: join(root, "huggingface-leaderboard.json"),
    codexModelsLastGoodPath: join(root, "codex-models-last-good.json"),
    catalogDir: join(root, "catalog"),
    // Official Team Readiness G4 (T14): the account-scoped approval record of the official team. G5 (T15): team selection records,
    // one global file and one file per project. Neither grants any launch, write or delivery permission.
    officialTeamApprovalPath: join(root, "official-team-approval.json"),
    teamSelectionDir: join(root, "team-selection")
  };
}

/**
 * The Kairo-owned, version-pinned install of Anthropic's sandbox runtime: `<home>/.harness/tools/sandbox-runtime/<version>/`
 * (an isolated `npm install --prefix`, never a global install). `version` is a path segment, so it must be a plain semver.
 */
export function sandboxRuntimeInstallDir(homeDir, version) {
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`Invalid sandbox runtime version "${String(version)}".`);
  return join(harnessHomePaths(homeDir).root, "tools", "sandbox-runtime", version);
}

export function runPaths(homeDir, runId) {
  const { runsDir } = harnessHomePaths(homeDir);
  const runDir = join(runsDir, runId);

  return {
    runDir,
    statePath: join(runDir, "state.json"),
    eventsPath: join(runDir, "events.jsonl"),
    transcriptPath: join(runDir, "transcript.jsonl")
  };
}

/**
 * The exact shape createWorktreeId() (execution-worktree-types.js)
 * produces — `wt_` plus two base36 segments. Enforced here, at the one
 * real boundary every worktree path gets built from, rather than trusted
 * by each caller separately: an unvalidated id (e.g. "../../escape")
 * would otherwise let `join()` resolve outside worktreesDir entirely.
 */
export function assertWorktreeId(worktreeId) {
  if (typeof worktreeId !== "string" || !/^wt_[a-z0-9]{1,20}_[a-z0-9]{1,20}$/.test(worktreeId)) {
    throw new Error(`Invalid worktree id "${worktreeId ?? ""}".`);
  }
  return worktreeId;
}

/**
 * Every real path an execution worktree needs — the real checked-out git
 * worktree itself (`treePath`, never the project's own directory) plus its
 * own metadata, all scoped under this one worktreeDir so a single
 * `rm -rf` (see execution-worktree-manager.js's rollback) fully undoes an
 * incomplete creation. `worktreeId` is validated here, the one real
 * boundary every consumer of this function goes through — never trusted
 * or re-validated ad hoc by callers.
 */
export function worktreePaths(homeDir, worktreeId) {
  assertWorktreeId(worktreeId);
  const { worktreesDir } = harnessHomePaths(homeDir);
  const worktreeDir = join(worktreesDir, worktreeId);
  // Defense in depth alongside the regex above — the same real containment
  // check architect-store.js's taskPaths already applies to task ids.
  const rel = relative(worktreesDir, worktreeDir);
  const isInside = rel !== "" && !isAbsolute(rel) && rel !== ".." && !rel.startsWith("../");
  if (!isInside) {
    throw new Error(`Worktree path escapes worktreesDir for id "${worktreeId}".`);
  }

  return {
    worktreeDir,
    treePath: join(worktreeDir, "tree"),
    statePath: join(worktreeDir, "state.json"),
    checkpointsPath: join(worktreeDir, "checkpoints.jsonl")
  };
}
