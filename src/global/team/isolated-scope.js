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
// that cannot be proven isolated is refused with a stable code. The writers here (writeIsolatedHomeMarker, writeFileInScope) and the tree
// walk (assertHarnessTreeSafe) keep every write of the isolated home from following a symlink or a hard link out of it.
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ADMISSION_CONTRACT_FILE, HARNESS_DIR_NAME, harnessHomePaths } from "../paths.js";
import { writeAtomicFileSync } from "../runtime/write-atomic-json.js";

export const ISOLATED_SCOPE_CODES = Object.freeze({
  UNSET: "harness_home_unset",
  NOT_ABSOLUTE: "harness_home_not_absolute",
  NOT_DIRECTORY: "harness_home_not_directory",
  REAL_HOME: "harness_home_is_real_home",
  REAL_HARNESS: "harness_home_is_real_harness",
  INSIDE_REAL_HOME: "harness_home_inside_real_home",
  CONTAINS_REAL_HOME: "harness_home_contains_real_home",
  FOREIGN_OWNER: "harness_home_foreign_owner",
  SHARED: "harness_home_shared",
  HARNESS_DIR_LINKED: "harness_dir_not_plain",
  MARKER_NOT_PLAIN: "marker_not_plain",
  ISOLATION_REQUIRED: "isolation_required_unmet",
  REQUIREMENT_UNKNOWN: "isolation_requirement_unknown"
});

export const ISOLATED_TREE_CODES = Object.freeze({
  SYMLINK: "harness_tree_symlink",
  HARD_LINK: "harness_tree_hard_link",
  TOO_LARGE: "harness_tree_too_large",
  UNREADABLE: "harness_tree_unreadable",
  OUTSIDE_SCOPE: "harness_write_outside_scope",
  TARGET_NOT_PLAIN: "harness_write_target_not_plain"
});
export const HARNESS_TREE_WALK_LIMIT = 20000;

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
 * resolves to) the real account home, is or lies inside the real ~/.harness, has a `.harness` that resolves to the real one or is not a plain directory (a symlink or a file), lies inside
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
  // The .harness entry itself must be a plain directory: a link to anywhere else would carry every later write out of the home.
  try {
    if (!lstatSync(harnessDir).isDirectory()) return refuse(ISOLATED_SCOPE_CODES.HARNESS_DIR_LINKED, `HARNESS_HOME/${HARNESS_DIR_NAME} is not a plain directory (a symlink or a file)`, value);
  } catch (error) {
    if (error?.code !== "ENOENT") return refuse(ISOLATED_SCOPE_CODES.HARNESS_DIR_LINKED, `HARNESS_HOME/${HARNESS_DIR_NAME} cannot be inspected (${error?.code ?? "error"})`, value);
  }
  return { ok: true, home, harnessDir };
}

export const ISOLATED_HOME_MARKER = "isolated-home.json";
export const ISOLATED_HOME_SCHEMA = "kairo.isolated-home/v1";

export class IsolatedScopeError extends Error {
  constructor(code, reason) {
    super(`Launch refused: the isolated Kairo home is not valid (${code}): ${reason}. Nothing was launched; fix HARNESS_HOME or run kairo team admission activate-isolated again.`);
    this.name = "IsolatedScopeError";
    this.code = code;
    this.reason = reason;
  }
}

/**
 * Walks everything under scope.harnessDir with lstat and throws IsolatedScopeError on any symlink or any regular file with more than one
 * link (a hard link can carry a write to a file outside the home). Fails closed over HARNESS_TREE_WALK_LIMIT entries and on any entry it
 * cannot inspect. A missing harnessDir is an empty tree. Reads only.
 */
export function assertHarnessTreeSafe(scope, { walkLimit = HARNESS_TREE_WALK_LIMIT } = {}) {
  let entries = 0;
  const stack = [scope.harnessDir];
  while (stack.length) {
    const dir = stack.pop();
    let names;
    try { names = readdirSync(dir); } catch (error) {
      if (error?.code === "ENOENT" && dir === scope.harnessDir) return;
      throw new IsolatedScopeError(ISOLATED_TREE_CODES.UNREADABLE, `${dir} cannot be read (${error?.code ?? "error"})`);
    }
    for (const name of names) {
      if (++entries > walkLimit) throw new IsolatedScopeError(ISOLATED_TREE_CODES.TOO_LARGE, `${scope.harnessDir} holds more than ${walkLimit} entries`);
      const path = join(dir, name);
      let info;
      try { info = lstatSync(path); } catch (error) { throw new IsolatedScopeError(ISOLATED_TREE_CODES.UNREADABLE, `${path} cannot be inspected (${error?.code ?? "error"})`); }
      if (info.isSymbolicLink()) throw new IsolatedScopeError(ISOLATED_TREE_CODES.SYMLINK, `${path} is a symlink`);
      if (info.isDirectory()) stack.push(path);
      else if (info.isFile() && info.nlink > 1) throw new IsolatedScopeError(ISOLATED_TREE_CODES.HARD_LINK, `${path} is a hard link (${info.nlink} links)`);
    }
  }
}

/**
 * Writes `content` to `target` (inside scope.harnessDir) with `mode`: every directory between harnessDir and the target must be a plain
 * directory (a missing one is created 0700); an existing target that is a symlink, a directory or has more than one link is refused
 * (IsolatedScopeError). The file is published by writeAtomicFileSync (temp file O_EXCL, mode set on the descriptor, then rename), never by
 * writing or chmod-ing the path, so even a link that appears later is replaced, not written through. Residual, not closed here: a process
 * of the same user that swaps a directory for a symlink between the check and the write wins that race (Node has no openat).
 */
export function writeFileInScope(scope, target, content, mode) {
  if (!scope?.ok) throw new Error("Refusing to write: not a valid isolated scope.");
  const path = resolve(target);
  const rel = relative(scope.harnessDir, path);
  if (rel === "" || rel.split(sep)[0] === ".." || isAbsolute(rel)) throw new IsolatedScopeError(ISOLATED_TREE_CODES.OUTSIDE_SCOPE, `${path} is not inside ${scope.harnessDir}`);
  const plainDirectory = dir => {
    let info = null;
    try { info = lstatSync(dir); } catch (error) { if (error?.code !== "ENOENT") throw new IsolatedScopeError(ISOLATED_TREE_CODES.UNREADABLE, `${dir} cannot be inspected (${error?.code ?? "error"})`); }
    if (info === null) { mkdirSync(dir, { mode: 0o700 }); return; }
    if (!info.isDirectory()) throw new IsolatedScopeError(ISOLATED_TREE_CODES.SYMLINK, `${dir} is not a plain directory (a symlink or a file)`);
  };
  let dir = scope.harnessDir;
  plainDirectory(dir);
  for (const part of dirname(rel).split(sep).filter(part => part !== "" && part !== ".")) { dir = join(dir, part); plainDirectory(dir); }
  try {
    const info = lstatSync(path);
    if (info.isSymbolicLink() || !info.isFile()) throw new IsolatedScopeError(ISOLATED_TREE_CODES.TARGET_NOT_PLAIN, `${path} is a symlink or not a regular file`);
    if (info.nlink > 1) throw new IsolatedScopeError(ISOLATED_TREE_CODES.HARD_LINK, `${path} is a hard link (${info.nlink} links)`);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  writeAtomicFileSync(path, content, { mode });
  return path;
}

/** Marks a valid isolated scope (written only by the isolated activation command). The marker binds the canonical home path. */
export function writeIsolatedHomeMarker(scope, { now = () => new Date() } = {}) {
  if (!scope?.ok) throw new Error("Refusing to mark a home that is not a valid isolated scope.");
  const path = join(scope.harnessDir, ISOLATED_HOME_MARKER);
  return writeFileInScope(scope, path, `${JSON.stringify({ schema: ISOLATED_HOME_SCHEMA, home: scope.home, markedAt: now().toISOString() })}\n`, 0o600);
}

const isRealAccountHome = (value, realHome = realAccountHome()) => value === realHome || (canonical(value) ?? value) === (canonical(realHome) ?? realHome);

const requirementUnknown = reason => new IsolatedScopeError(ISOLATED_SCOPE_CODES.REQUIREMENT_UNKNOWN, reason);

/** lstat (never followed): true for a plain directory, false for an absent entry; anything else (a link, another type, an unreadable entry) cannot be walked. */
function plainDirectoryOrAbsent(path) {
  let info;
  try { info = lstatSync(path); } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw requirementUnknown(`${path} cannot be inspected (${error?.code ?? "error"}), so the isolation this home requires cannot be determined`);
  }
  if (!info.isDirectory()) throw requirementUnknown(`${path} is not a plain directory (a symlink or another type), so the isolation this home requires cannot be determined`);
  return true;
}

/** The claim of one parsed contract record, or null: a valid object without activation.isolatedHome is no claim. A present value that is not an absolute path string cannot be matched with any home: isolation_required_unmet. */
function claimOf(record, contract) {
  const activation = record.activation;
  if (!activation || typeof activation !== "object" || Array.isArray(activation) || !Object.hasOwn(activation, "isolatedHome")) return null;
  const claimed = activation.isolatedHome;
  if (typeof claimed !== "string" || !isAbsolute(claimed)) throw new IsolatedScopeError(ISOLATED_SCOPE_CODES.ISOLATION_REQUIRED, `the activation in ${contract} names an isolated home that is not an absolute path`);
  return { claimed, contract };
}

/**
 * The isolated homes the home's own activation records name (activation.isolatedHome of every project's admission contract). The walk is
 * bounded: only .harness/sessions, each direct child directory, and the one contract file name directly inside it, counted against
 * `walkLimit` (harness_tree_too_large over it). Reads only; the real account home is never passed here. A present claim value that is not an
 * absolute path string refuses with isolation_required_unmet in both modes.
 *
 * `marked` is true for a home that carries a valid isolated marker (called after assertHarnessTreeSafe). Then everything on the way is
 * lstat-ed and never followed: .harness/sessions and every project directory must be a plain directory, the contract a plain single-link
 * regular file holding a JSON object. A legitimately absent entry (no sessions directory, a project directory without the contract file) is
 * no claim; an entry that exists but cannot be read as such throws isolation_requirement_unknown, so a link never reads as "nothing required".
 *
 * Without a marker (MA2 stays current design: a corrupt contract degrades an unmarked launch and never refuses the command) a claim is only an
 * admission contract that reads as a JSON object with activation.isolatedHome, read the way readAdmissionContract reads it (links followed,
 * read only). Everything else is no claim and never throws: a missing or unreadable sessions directory, an entry that is not a directory, a
 * contract that is missing, unreadable, not a regular file, not JSON or not an object.
 */
function readIsolationClaims(harnessDir, walkLimit = HARNESS_TREE_WALK_LIMIT, { marked = true } = {}) {
  const sessions = harnessHomePaths(dirname(harnessDir)).sessionsDir;
  let names;
  if (marked) {
    if (!plainDirectoryOrAbsent(sessions)) return [];
    try { names = readdirSync(sessions).sort(); } catch (error) { throw requirementUnknown(`${sessions} cannot be read (${error?.code ?? "error"}), so the isolation this home requires cannot be determined`); }
  } else {
    try { names = readdirSync(sessions).sort(); } catch { return []; }
  }
  const tooLarge = () => new IsolatedScopeError(ISOLATED_TREE_CODES.TOO_LARGE, `${sessions} holds more than ${walkLimit} project entries`);
  const claims = [];
  let entries = 0;
  for (const name of names) {
    if (++entries > walkLimit) throw tooLarge();
    const project = join(sessions, name);
    const contract = join(project, ADMISSION_CONTRACT_FILE);
    let record;
    if (marked) {
      if (!plainDirectoryOrAbsent(project)) continue;
      if (++entries > walkLimit) throw tooLarge();
      let info;
      try { info = lstatSync(contract); } catch (error) {
        if (error?.code === "ENOENT") continue;
        throw requirementUnknown(`${contract} cannot be inspected (${error?.code ?? "error"}), so the isolation this home requires cannot be determined`);
      }
      if (!info.isFile() || info.nlink > 1) throw requirementUnknown(`${contract} is not a plain single-link file (a symlink, a directory or a hard link), so the isolation this home requires cannot be determined`);
      try { record = JSON.parse(readFileSync(contract, "utf8")); } catch (error) {
        throw requirementUnknown(`${contract} cannot be read as JSON (${error?.code ?? "not JSON"}), so the isolation this home requires cannot be determined`);
      }
      if (!record || typeof record !== "object" || Array.isArray(record)) throw requirementUnknown(`${contract} is not a JSON object, so the isolation this home requires cannot be determined`);
    } else {
      try { if (!statSync(project).isDirectory()) continue; } catch { continue; }
      if (++entries > walkLimit) throw tooLarge();
      // statSync follows links and a regular-file check keeps a FIFO or a device from blocking the read.
      try {
        if (!statSync(contract).isFile()) continue;
        record = JSON.parse(readFileSync(contract, "utf8"));
      } catch { continue; }
      if (!record || typeof record !== "object" || Array.isArray(record)) continue;
    }
    const claim = claimOf(record, contract);
    if (claim) claims.push(claim);
  }
  return claims;
}

/**
 * The isolated scope a provider child must be launched in, or null. Null when HARNESS_HOME is unset or its home carries no marker (today's
 * launch). In a home that is not the real account home the entries on the way to the marker are checked first (lstat, never followed): a
 * `.harness` that is not a plain directory (harness_dir_not_plain) and a marker that is a symlink (a dangling one included), a directory or
 * a file with more than one link (marker_not_plain) throw IsolatedScopeError, so a link can never read as "no marker". A marker present with
 * an invalid scope, an unreadable or foreign marker, or a link under .harness (assertHarnessTreeSafe), throws too (fail closed: never a
 * silent unisolated launch from a home that was marked isolated). `walkLimit` is a test seam for the tree walk.
 *
 * The isolation a home requires comes from the home's own activation records (readIsolationClaims), for every project in it: a home that is
 * not the real account home and carries no marker but names an isolated home in an activation that reads as a JSON object refuses
 * (isolation_required_unmet); under a valid marker every claim must name exactly this home; an activation record that exists but cannot be
 * read as a plain single-link file holding a JSON object refuses with
 * isolation_requirement_unknown (after the tree walk, so a link under the home throws its own tree code first). In a home without a marker
 * only a contract that reads as a JSON object counts as a claim (MA2: an unreadable or corrupt contract there is no claim, never a refusal).
 * Residual, not closed: a same-user process racing the check; a home whose marker was removed and whose only claim was corrupted or deleted
 * reads as an ordinary home; an activation naming an isolated home inside the real account home is never read. It rejects static links and a
 * removed marker; it is not a sandbox.
 */
export function isolatedHostScope({ env = process.env, walkLimit, ...options } = {}) {
  const value = env?.HARNESS_HOME;
  if (typeof value !== "string" || value === "" || !isAbsolute(value)) return null;
  const harnessDir = join(value, HARNESS_DIR_NAME);
  const markerPath = join(harnessDir, ISOLATED_HOME_MARKER);
  const relocated = !isRealAccountHome(value, options.realHome);
  // No marker: a relocated home that names an isolated home in any activation requires it (never read for the real account home).
  const unmarked = () => {
    if (relocated) {
      const claims = readIsolationClaims(harnessDir, walkLimit, { marked: false });
      if (claims.length > 0) throw new IsolatedScopeError(ISOLATED_SCOPE_CODES.ISOLATION_REQUIRED, `the activation in ${claims[0].contract} requires the isolated home ${claims[0].claimed}, but ${value} carries no valid isolated marker`);
    }
    return null;
  };
  if (relocated) {
    let dirInfo;
    try { dirInfo = lstatSync(harnessDir); } catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return null;
      throw new IsolatedScopeError(ISOLATED_SCOPE_CODES.HARNESS_DIR_LINKED, `${harnessDir} cannot be inspected (${error?.code ?? "error"})`);
    }
    if (!dirInfo.isDirectory()) throw new IsolatedScopeError(ISOLATED_SCOPE_CODES.HARNESS_DIR_LINKED, `${harnessDir} is not a plain directory (a symlink or a file)`);
    let markerInfo;
    try { markerInfo = lstatSync(markerPath); } catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return unmarked();
      throw new IsolatedScopeError("marker_unreadable", `${markerPath} cannot be inspected (${error?.code ?? "error"})`);
    }
    if (!markerInfo.isFile() || markerInfo.nlink > 1) throw new IsolatedScopeError(ISOLATED_SCOPE_CODES.MARKER_NOT_PLAIN, `${markerPath} is not a plain single-link file (a symlink, a directory or a hard link)`);
  }
  let text;
  try { text = readFileSync(markerPath, "utf8"); } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return unmarked();
    throw new IsolatedScopeError("marker_unreadable", `${markerPath} cannot be read (${error?.code ?? "error"})`);
  }
  let marker;
  try { marker = JSON.parse(text); } catch { throw new IsolatedScopeError("marker_corrupt", `${markerPath} is not JSON`); }
  if (marker?.schema !== ISOLATED_HOME_SCHEMA || typeof marker.home !== "string") throw new IsolatedScopeError("marker_corrupt", `${markerPath} has no ${ISOLATED_HOME_SCHEMA} record`);
  const scope = isolatedHarnessScope({ env, ...options });
  if (!scope.ok) throw new IsolatedScopeError(scope.code, scope.reason);
  if (marker.home !== scope.home) throw new IsolatedScopeError("marker_foreign", `the marker names ${marker.home}, not this home (${scope.home})`);
  // Every isolated launch walks the tree before it spawns: a symlink or a hard link anywhere under .harness refuses it.
  assertHarnessTreeSafe(scope, walkLimit === undefined ? undefined : { walkLimit });
  // Under a valid marker every activation of this home must name exactly this home (a claim for another home can never be met here).
  for (const { claimed, contract } of readIsolationClaims(harnessDir, walkLimit)) {
    if (claimed !== scope.home) throw new IsolatedScopeError(ISOLATED_SCOPE_CODES.ISOLATION_REQUIRED, `the activation in ${contract} names the isolated home ${claimed}, not this home (${scope.home})`);
  }
  return scope;
}

/**
 * The one guard every launch entry calls first (runCli, startRun, runTeamExecCli, supervisePreparedRun): null when `homeDir` is the real
 * account home (realAccountHome and the realHome seam), otherwise isolatedHostScope with HARNESS_HOME set to that home, so a marked home
 * with a link under .harness, a `.harness` that is not a plain directory or a marker that is not a plain file refuses with
 * IsolatedScopeError before anything is written or spawned, and so does a home whose own activation records require an isolated home it no
 * longer proves (no marker, or a claim naming another home) or, under a marker, whose activation records cannot be read as a plain file
 * holding a JSON object. It rejects static links and a removed marker; it is not a sandbox: a same-user process racing the check wins (Node
 * has no openat), a home whose marker was removed and whose only claim was corrupted or deleted reads as an ordinary home, and an activation
 * naming an isolated home inside the real account home is never read.
 */
export function isolatedLaunchScope(homeDir, options = {}) {
  if (typeof homeDir !== "string" || homeDir === "") return null;
  if (isRealAccountHome(homeDir, options.realHome)) return null;
  return isolatedHostScope({ ...options, env: { HARNESS_HOME: homeDir } });
}
