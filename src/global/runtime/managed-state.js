// Managed runtime state resolution (L2 U1): the single authority for the active Kairo runtime. runtime.json is the only
// source of truth; host surfaces (MCP entry, Claude kit, Codex hooks) resolve the CLI through resolveKairoCli. This leaf module
// imports no installer or registry code, so host planners can load it without an import cycle.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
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
    lockPath: join(root, "install.lock"),
    // The stable launcher (managed-launcher.js): `<harness home>/managed/bin/kairo` reads runtime.json at each call and runs the active runtime.
    binDir: join(root, "bin"),
    launcherPath: join(root, "bin", "kairo")
  };
}

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const nonEmpty = (value) => typeof value === "string" && value.trim() !== "";
// Only a missing directory (ENOENT) means "nothing there". Any other read error (EACCES, ENOTDIR, EIO...) is unknown and must not read as absent.
const listDir = (dir) => { try { return readdirSync(dir); } catch (error) { if (error?.code === "ENOENT") return []; throw error; } };
const isFile = (path) => { try { return statSync(path).isFile(); } catch { return false; } };

/**
 * Managed files that exist even when the state file is gone: their presence means "managed", never "legacy". This is the only
 * signal that separates a never-migrated legacy install (PATH fallback allowed) from a managed state that was lost.
 */
function managedEvidence(paths) {
  return [
    // Any runtime directory counts, with or without its identity file: a half-removed runtime still proves a managed install.
    ...listDir(paths.runtimesDir).map((name) => join(paths.runtimesDir, name)),
    // A journal is evidence while it is pending or committed; a rolled-back or recovered one left nothing installed.
    ...listDir(paths.journalDir).filter((name) => {
      try { return !["rolled-back", "rolled-back-by-request", "recovered"].includes(JSON.parse(readFileSync(join(paths.journalDir, name), "utf8")).status); }
      catch { return true; }
    }).map((name) => join(paths.journalDir, name))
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
 * `cause` refines a 'corrupt' state for fail-closed callers: 'lost' (managed evidence without runtime.json), 'unavailable'
 * (runtime.json binds a CLI or node that is not a file) or 'unreadable' (the evidence directories cannot be read, so absence is unproven). The `state` values themselves are unchanged.
 * @returns {{ state: 'valid'|'absent'|'corrupt'|'incompatible', cause?: 'lost'|'unavailable'|'unreadable', reason?: string, runtime?: object, evidence?: string[], statePath: string }}
 */
export function inspectManagedRuntime({ homeDir, compatibility = MANAGED_COMPATIBILITY }) {
  const paths = managedPaths(homeDir);
  const result = (state, extra = {}) => ({ state, statePath: paths.statePath, ...extra });
  let text;
  try { text = readFileSync(paths.statePath, "utf8"); } catch (error) {
    if (error?.code !== "ENOENT") return result("corrupt", { reason: `the state cannot be read (${error?.code ?? "error"})` });
    let evidence;
    try { evidence = managedEvidence(paths); } catch (cause) {
      return result("corrupt", { cause: "unreadable", reason: `the managed evidence cannot be read (${cause?.code ?? "error"}), so the install cannot be proven legacy` });
    }
    return evidence.length
      ? result("corrupt", { cause: "lost", reason: "the managed state is missing while managed runtime files exist", evidence })
      : result("absent", { reason: "no managed runtime is installed" });
  }
  let state;
  try { state = JSON.parse(text); } catch { return result("corrupt", { reason: "the state is not valid JSON" }); }
  if (isObject(state) && nonEmpty(state.compatibility) && state.compatibility !== compatibility) {
    return result("incompatible", { reason: `the state is ${state.compatibility}, this runtime needs ${compatibility}` });
  }
  const problem = managedStateProblem(state);
  if (problem) return result("corrupt", { reason: problem });
  if (!isFile(state.cliPath)) return result("corrupt", { cause: "unavailable", reason: "the bound runtime CLI is missing or not a file" });
  if (!isFile(state.nodePath)) return result("corrupt", { cause: "unavailable", reason: "the bound node executable is missing or not a file" });
  let identity;
  try { identity = JSON.parse(readFileSync(join(state.runtimeRoot, MANAGED_IDENTITY_FILE), "utf8")); } catch {
    return result("corrupt", { reason: "the bound runtime identity is missing or unreadable" });
  }
  if (identity?.schema !== MANAGED_IDENTITY_SCHEMA || identity?.compatibility !== state.compatibility
    || identity?.sourceCommit !== state.sourceCommit || identity?.packageName !== state.packageName
    || identity?.packageVersion !== state.packageVersion || identity?.pluginName !== ROUTER_PLUGIN
    || identity?.pluginVersion !== state.pluginVersion) {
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
 * The single runtime-resolution entry for every host surface that names the Kairo CLI (MCP entry, Claude kit, Codex hooks).
 * runtime.json is the only authority: a valid managed state yields its bound node and CLI, with no projectDir needed.
 * Every other state throws ManagedRuntimeError: 'corrupt', 'incompatible', 'lost' (managed evidence but no runtime.json) and
 * 'unavailable' (runtime.json binds a CLI or node that is not a file). Only a home with no managed evidence at all is a
 * legacy, never-migrated install: with `allowAbsent` it gets the pre-managed PATH `kairo`, labeled 'legacy-unmigrated'.
 * Without `allowAbsent` that same home throws with state 'absent'.
 * @returns {{ state: 'valid', command: string[], nodePath: string, cliPath: string, runtimeRoot: string } | { state: 'legacy-unmigrated', command: ['kairo'] }}
 */
export function resolveKairoCli({ homeDir, allowAbsent = false } = {}) {
  const inspected = inspectManagedRuntime({ homeDir });
  if (inspected.state === "valid") {
    const { nodePath, cliPath, runtimeRoot } = inspected.runtime;
    return { state: "valid", command: [nodePath, cliPath], nodePath, cliPath, runtimeRoot };
  }
  // LEGACY FALLBACK (transitional, owner decision L5): reachable only for a home with no managed evidence. U7 (`kairo runtime migrate`,
  // legacy-migration.js) retires it per home: the migration commits a managed state and journal through installManagedRuntime, so the
  // home has evidence from then on and a later loss throws 'lost' instead of falling back. Lost, unavailable, corrupt and incompatible throw.
  if (inspected.state === "absent" && allowAbsent) return { state: "legacy-unmigrated", command: ["kairo"] };
  throw new ManagedRuntimeError(inspected.cause ?? inspected.state, inspected.reason);
}
