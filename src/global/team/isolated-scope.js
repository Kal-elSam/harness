// Isolated Kairo home (03A launch 1, A1 environment): the one rule that says whether HARNESS_HOME names an isolated home.
//
// A1 runs the candidate from its own checkout with HARNESS_HOME pointing at an isolated directory, while the provider logins (HOME, CODEX_HOME,
// CLAUDE_CONFIG_DIR) stay where they are. Two consumers read this rule:
//   - `kairo team admission activate-isolated` refuses to activate admission and launch authority anywhere else (admission-contract.js) and,
//     on success, marks the home isolated (<home>/.harness/isolated-home.json, bound to the canonical home path);
//   - the Claude execution adapter isolates a candidate-launched child from the host configuration in a MARKED home (isolatedHostScope,
//     execution-adapters/claude.js). A home without the marker keeps today's launch byte for byte (a relocated HARNESS_HOME is not A1); a
//     marked home whose scope is no longer valid, or whose marker names another home, refuses the launch instead of launching unisolated.
// The real home is the account's home from the user database (os.userInfo), never $HOME, which a caller can set. Fail closed: anything
// that cannot be proven isolated is refused with a stable code; nothing here writes.
import { lstatSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { HARNESS_DIR_NAME } from "../paths.js";

export const ISOLATED_SCOPE_CODES = Object.freeze({
  UNSET: "harness_home_unset",
  NOT_ABSOLUTE: "harness_home_not_absolute",
  NOT_DIRECTORY: "harness_home_not_directory",
  REAL_HOME: "harness_home_is_real_home",
  REAL_HARNESS: "harness_home_is_real_harness",
  INSIDE_REAL_HOME: "harness_home_inside_real_home",
  CONTAINS_REAL_HOME: "harness_home_contains_real_home",
  FOREIGN_OWNER: "harness_home_foreign_owner",
  SHARED: "harness_home_shared"
});

export function realAccountHome() {
  try { return userInfo().homedir || homedir(); } catch { return homedir(); }
}

const canonical = path => { try { return realpathSync(path); } catch { return null; } };
const within = (root, path) => {
  const rel = relative(root, path);
  return rel === "" || (rel.split(sep)[0] !== ".." && !isAbsolute(rel));
};
const refuse = (code, reason, home = null) => ({ ok: false, code, reason, home });

/**
 * Whether `env.HARNESS_HOME` names an isolated Kairo home. Refused when it is unset or relative, is not an existing directory, is (or
 * resolves to) the real account home, is or lies inside the real ~/.harness, has a `.harness` that resolves to the real one, lies inside
 * the real home or contains it, is owned by another user, or is group or world writable. `realHome` and `uid` are test seams.
 * @returns {{ ok: true, home: string, harnessDir: string } | { ok: false, code: string, reason: string, home: string|null }}
 */
export function isolatedHarnessScope({ env = process.env, realHome = realAccountHome(), uid = typeof process.getuid === "function" ? process.getuid() : null } = {}) {
  const value = env?.HARNESS_HOME;
  if (typeof value !== "string" || value === "") return refuse(ISOLATED_SCOPE_CODES.UNSET, "HARNESS_HOME is not set: the Kairo home would be the real account home");
  if (!isAbsolute(value)) return refuse(ISOLATED_SCOPE_CODES.NOT_ABSOLUTE, `HARNESS_HOME must be an absolute path (${value})`, value);
  try { lstatSync(value); } catch { return refuse(ISOLATED_SCOPE_CODES.NOT_DIRECTORY, `HARNESS_HOME does not exist (${value})`, value); }
  const home = canonical(value);
  if (!home || !statSync(home).isDirectory()) return refuse(ISOLATED_SCOPE_CODES.NOT_DIRECTORY, `HARNESS_HOME is not a directory (${value})`, value);
  const real = canonical(realHome) ?? realHome;
  const realHarness = canonical(join(real, HARNESS_DIR_NAME)) ?? join(real, HARNESS_DIR_NAME);
  if (home === real) return refuse(ISOLATED_SCOPE_CODES.REAL_HOME, `HARNESS_HOME resolves to the real account home (${real})`, value);
  if (within(realHarness, home)) return refuse(ISOLATED_SCOPE_CODES.REAL_HARNESS, `HARNESS_HOME is or lies inside the real Kairo home (${realHarness})`, value);
  const harnessDir = join(home, HARNESS_DIR_NAME);
  const ownHarness = canonical(harnessDir);
  if (ownHarness && ownHarness === realHarness) return refuse(ISOLATED_SCOPE_CODES.REAL_HARNESS, `HARNESS_HOME/${HARNESS_DIR_NAME} resolves to the real Kairo home (${realHarness})`, value);
  if (within(real, home)) return refuse(ISOLATED_SCOPE_CODES.INSIDE_REAL_HOME, `HARNESS_HOME lies inside the real account home (${real}); use a directory outside it (for example mktemp -d)`, value);
  if (within(home, real)) return refuse(ISOLATED_SCOPE_CODES.CONTAINS_REAL_HOME, `HARNESS_HOME contains the real account home (${real})`, value);
  const own = statSync(home);
  if (uid != null && own.uid !== uid) return refuse(ISOLATED_SCOPE_CODES.FOREIGN_OWNER, `HARNESS_HOME is owned by another user (uid ${own.uid})`, value);
  if ((own.mode & 0o022) !== 0) return refuse(ISOLATED_SCOPE_CODES.SHARED, `HARNESS_HOME is group or world writable (mode ${(own.mode & 0o777).toString(8)})`, value);
  return { ok: true, home, harnessDir };
}

export const ISOLATED_HOME_MARKER = "isolated-home.json";
export const ISOLATED_HOME_SCHEMA = "kairo.isolated-home/v1";

export class IsolatedScopeError extends Error {
  constructor(code, reason) {
    super(`Launch refused: the isolated Kairo home is not valid (${code}): ${reason}. Nothing was launched; fix HARNESS_HOME or run kairo team admission activate-isolated again.`);
    this.name = "IsolatedScopeError";
    this.code = code;
  }
}

/** Marks a valid isolated scope (written only by the isolated activation command). The marker binds the canonical home path. */
export function writeIsolatedHomeMarker(scope, { now = () => new Date() } = {}) {
  if (!scope?.ok) throw new Error("Refusing to mark a home that is not a valid isolated scope.");
  mkdirSync(scope.harnessDir, { recursive: true, mode: 0o700 });
  const path = join(scope.harnessDir, ISOLATED_HOME_MARKER);
  writeFileSync(path, `${JSON.stringify({ schema: ISOLATED_HOME_SCHEMA, home: scope.home, markedAt: now().toISOString() })}\n`, { mode: 0o600 });
  return path;
}

/**
 * The isolated scope a provider child must be launched in, or null. Null when HARNESS_HOME is unset or its home carries no marker (today's
 * launch). A marker present with an invalid scope, an unreadable or foreign marker, throws IsolatedScopeError (fail closed: never a silent
 * unisolated launch from a home that was marked isolated).
 */
export function isolatedHostScope({ env = process.env, ...options } = {}) {
  const value = env?.HARNESS_HOME;
  if (typeof value !== "string" || value === "" || !isAbsolute(value)) return null;
  const markerPath = join(value, HARNESS_DIR_NAME, ISOLATED_HOME_MARKER);
  let text;
  try { text = readFileSync(markerPath, "utf8"); } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return null;
    throw new IsolatedScopeError("marker_unreadable", `${markerPath} cannot be read (${error?.code ?? "error"})`);
  }
  let marker;
  try { marker = JSON.parse(text); } catch { throw new IsolatedScopeError("marker_corrupt", `${markerPath} is not JSON`); }
  if (marker?.schema !== ISOLATED_HOME_SCHEMA || typeof marker.home !== "string") throw new IsolatedScopeError("marker_corrupt", `${markerPath} has no ${ISOLATED_HOME_SCHEMA} record`);
  const scope = isolatedHarnessScope({ env, ...options });
  if (!scope.ok) throw new IsolatedScopeError(scope.code, scope.reason);
  if (marker.home !== scope.home) throw new IsolatedScopeError("marker_foreign", `the marker names ${marker.home}, not this home (${scope.home})`);
  return scope;
}
