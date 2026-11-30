// Managed runtime identity (Runtime Convergence S2, S7). A managed installation binds every managed component (Codex hooks,
// the Claude router plugin, owned Claude wrappers) to ONE extracted, verified distribution recorded in the managed state
// file. Resolution reads that state only: there is no fallback to a `kairo` found on PATH and none to a working tree.
//
// States, always told apart:
//   valid        the state parses, matches this compatibility and its runtime files exist
//   absent       no state and no managed evidence at all
//   corrupt      the state is unreadable or malformed, its runtime files are missing, or managed evidence exists
//                without a state file (a missing state never degrades to "legacy")
//   incompatible the state names another managed-runtime compatibility
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { buildAdapterContext } from "../adapter-context.js";
import { harnessHomePaths } from "../paths.js";

export const MANAGED_COMPATIBILITY = "kairo.managed-runtime/v1";
export const MANAGED_STATE_SCHEMA = "kairo.managed-state/v1";
export const MANAGED_IDENTITY_SCHEMA = "kairo.managed-identity/v1";
export const MANAGED_IDENTITY_FILE = "kairo-managed.json";
export const MANAGED_MARKETPLACE = "kairo-managed";
export const LEGACY_MARKETPLACE = "kairo";
export const ROUTER_PLUGIN = "kairo-router";
export const MANAGED_STATES = Object.freeze(["valid", "absent", "corrupt", "incompatible"]);

export class ManagedRuntimeError extends Error {
  constructor(state, reason) {
    super(`Kairo managed runtime is ${state}: ${reason}. Managed components do not fall back to a kairo on PATH; reinstall or roll back the managed runtime.`);
    this.name = "ManagedRuntimeError";
    this.state = state;
    this.reason = reason;
  }
}

export function managedPaths(homeDir) {
  const root = join(harnessHomePaths(homeDir).root, "managed");
  return {
    root,
    statePath: join(root, "runtime.json"),
    runtimesDir: join(root, "runtimes"),
    journalDir: join(root, "journal"),
    lockPath: join(root, "install.lock")
  };
}

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const nonEmpty = (value) => typeof value === "string" && value.trim() !== "";
const listDir = (dir) => { try { return readdirSync(dir); } catch { return []; } };

/** Managed files that exist even when the state file is gone: their presence means "managed", never "legacy". */
function managedEvidence(paths) {
  return [
    ...listDir(paths.runtimesDir).filter((name) => existsSync(join(paths.runtimesDir, name, MANAGED_IDENTITY_FILE)))
      .map((name) => join(paths.runtimesDir, name, MANAGED_IDENTITY_FILE)),
    ...listDir(paths.journalDir).map((name) => join(paths.journalDir, name))
  ];
}

const STATE_STRINGS = ["compatibility", "packageName", "packageVersion", "pluginVersion", "sourceCommit", "archiveSha256", "receiptSha256", "runtimeRoot", "nodePath", "cliPath"];

/** Validates a parsed state document; returns the reason it is corrupt, or null. */
export function managedStateProblem(state) {
  if (!isObject(state)) return "the state is not a JSON object";
  if (state.schema !== MANAGED_STATE_SCHEMA) return `the state schema is not ${MANAGED_STATE_SCHEMA}`;
  const missing = STATE_STRINGS.filter((key) => !nonEmpty(state[key]));
  if (missing.length) return `the state lacks ${missing.join(", ")}`;
  if (![state.runtimeRoot, state.nodePath, state.cliPath].every(isAbsolute)) return "the state paths are not absolute";
  if (state.cliPath !== join(state.runtimeRoot, "bin", "kairo.js")) return "the state CLI is outside its runtime";
  return null;
}

/**
 * Inspects the managed state of `homeDir` without changing anything.
 * @returns {{ state: 'valid'|'absent'|'corrupt'|'incompatible', reason?: string, runtime?: object, evidence?: string[], statePath: string }}
 */
export function inspectManagedRuntime({ homeDir, compatibility = MANAGED_COMPATIBILITY }) {
  const paths = managedPaths(homeDir);
  const result = (state, extra = {}) => ({ state, statePath: paths.statePath, ...extra });
  let text;
  try { text = readFileSync(paths.statePath, "utf8"); } catch (error) {
    if (error?.code !== "ENOENT") return result("corrupt", { reason: `the state cannot be read (${error?.code ?? "error"})` });
    const evidence = managedEvidence(paths);
    return evidence.length
      ? result("corrupt", { reason: "the managed state is missing while managed runtime files exist", evidence })
      : result("absent", { reason: "no managed runtime is installed" });
  }
  let state;
  try { state = JSON.parse(text); } catch { return result("corrupt", { reason: "the state is not valid JSON" }); }
  if (isObject(state) && nonEmpty(state.compatibility) && state.compatibility !== compatibility) {
    return result("incompatible", { reason: `the state is ${state.compatibility}, this runtime needs ${compatibility}` });
  }
  const problem = managedStateProblem(state);
  if (problem) return result("corrupt", { reason: problem });
  if (!existsSync(state.cliPath)) return result("corrupt", { reason: "the bound runtime CLI is missing" });
  if (!existsSync(state.nodePath)) return result("corrupt", { reason: "the bound node executable is missing" });
  let identity;
  try { identity = JSON.parse(readFileSync(join(state.runtimeRoot, MANAGED_IDENTITY_FILE), "utf8")); } catch {
    return result("corrupt", { reason: "the bound runtime identity is missing or unreadable" });
  }
  if (identity?.compatibility !== state.compatibility || identity?.sourceCommit !== state.sourceCommit
    || identity?.packageVersion !== state.packageVersion) {
    return result("corrupt", { reason: "the bound runtime identity does not match the state" });
  }
  return result("valid", { runtime: { ...state, command: [state.nodePath, state.cliPath] } });
}

/**
 * The bound runtime of a valid managed installation. Throws ManagedRuntimeError for every other state; it never looks at
 * PATH (the `env` argument is accepted only so callers cannot pass a PATH that would change the answer).
 */
export function resolveBoundRuntime({ homeDir, env: _env } = {}) {
  const inspected = inspectManagedRuntime({ homeDir });
  if (inspected.state !== "valid") throw new ManagedRuntimeError(inspected.state, inspected.reason);
  return inspected.runtime;
}

/**
 * What is installed: "managed" (valid managed state), "legacy" (no managed evidence and a legacy harness state file),
 * "none", or "inconsistent" (corrupt or incompatible managed state). Absent managed state alone is never "legacy".
 */
export function classifyInstallation({ homeDir }) {
  const managed = inspectManagedRuntime({ homeDir });
  if (managed.state === "valid") return { kind: "managed", managed };
  if (managed.state !== "absent") return { kind: "inconsistent", managed };
  const legacyState = harnessHomePaths(homeDir).statePath;
  let legacy = false;
  try { legacy = statSync(legacyState).isFile(); } catch { legacy = false; }
  return { kind: legacy ? "legacy" : "none", managed, ...(legacy ? { legacyEvidence: [legacyState] } : {}) };
}

/** The adapter context that plans host registrations (Codex hooks) against the bound runtime instead of this checkout. */
export function managedAdapterContext({ homeDir, runtime, timestamp = null, dryRun = false }) {
  return buildAdapterContext({ homeDir, packageName: runtime.packageName, packageRoot: runtime.runtimeRoot, components: [], dryRun, timestamp });
}
