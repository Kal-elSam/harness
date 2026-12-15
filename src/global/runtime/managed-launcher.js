// The stable managed launcher (path-launcher task): `<harness home>/managed/bin/kairo`. It reads runtime.json at EVERY call and runs the
// active managed runtime with the node recorded there, so the `kairo` on PATH never has to be re-pointed after an install, update or
// rollback. It needs no hook, no Claude session, no orchestration and no other Kairo command, so the owner can always run
// `runtime status|install|rollback` through it. It fails closed (message on stderr, exit 78) when the state is missing, corrupt,
// incompatible or its runtime is not valid, and it never falls back to another kairo.
//
// The shell part is tiny: it holds only the absolute node path and the harness paths fixed at install time (the launcher is rewritten
// whenever they change) and hands everything else to `launcherValidator`, which is embedded in the script and does what a shell cannot do
// safely: JSON.parse of runtime.json and of the runtime identity, the managed-state checks, and the containment of the runtime (its real
// path is a direct child of the real managed runtimes directory). Only then does it run the CLI with inherited stdio and exit code.
//
// This leaf module imports only managed-state.js and node:fs/path. Installation (the journaled transaction that writes the launcher and
// rebinds the PATH `kairo` to it) lives in managed-runtime.js; this file holds what the transaction, `runtime status` and
// `runtime detect` share: the launcher text, the one definition of "the global kairo on PATH" and its classification.
import { accessSync, constants, lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { MANAGED_COMPATIBILITY, MANAGED_IDENTITY_FILE, MANAGED_IDENTITY_SCHEMA, MANAGED_STATE_SCHEMA, ROUTER_PLUGIN, managedPaths } from "./managed-state.js";

export const LAUNCHER_MARKER = "kairo-managed-launcher/v1";
/** Any version of the launcher marker: a file that carries it is Kairo's own launcher (replaceable, never a foreign file). */
export const LAUNCHER_MARKER_PATTERN = /^# kairo-managed-launcher\/v\d+$/m;
export const LAUNCHER_MODE = 0o755;
export const LAUNCHER_EXIT_CODE = 78;
/** A `kairo` that is a symlink into an npm install of this package is the legacy global install the launcher replaces. */
const KAIRO_PACKAGE_INSTALL = /(?:^|[\\/])node_modules[\\/]@kal-elsam[\\/]kairo-runtime(?:[\\/]|$)/;
const MAX_MARKED_FILE_BYTES = 64 * 1024;

/**
 * Whether `path` (lexically resolved, so a vanished target still answers) names an @kal-elsam/kairo-runtime npm install or a directory
 * under the managed runtimes: the only places a replaceable PATH symlink may point into.
 */
export function isKairoInstallPath(path, runtimesDir) {
  if (typeof path !== "string") return false;
  if (KAIRO_PACKAGE_INSTALL.test(path)) return true;
  const rel = relative(runtimesDir, path);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

const shellQuote = (text) => `'${String(text).replace(/'/g, "'\\''")}'`;

/**
 * The validator the launcher embeds and runs with the node recorded at install time. It is self-contained on purpose: it must not import
 * the runtime it validates, so it takes `require`, its arguments and the constants as parameters and mirrors `managedStateProblem` and
 * `inspectManagedRuntime` (managed-state.js), plus the containment those do not check. Any doubt ends with exit 78 and no CLI is started.
 * `argv` is `[statePath, runtimesDir, ...cliArguments]`.
 */
function launcherValidator(require, argv, expected) {
  const { readFileSync, realpathSync, statSync, accessSync, constants } = require("node:fs");
  const { spawnSync } = require("node:child_process");
  const { basename, dirname, isAbsolute, join } = require("node:path");
  const [statePath, runtimesDir, ...args] = argv;
  const die = (reason) => {
    process.stderr.write(`kairo (managed launcher): ${reason}\nNo other kairo is tried. Inspect or recover with the CLI of an installed runtime, for example: node ${runtimesDir}/<runtime id>/bin/kairo.js runtime status\n`);
    process.exit(expected.exitCode);
  };
  const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
  const nonEmpty = (value) => typeof value === "string" && value.trim() !== "";
  const isFile = (path) => { try { return statSync(path).isFile(); } catch { return false; } };
  const read = (path) => { try { return readFileSync(path, "utf8"); } catch { return null; } };
  const parse = (text) => { try { return JSON.parse(text); } catch { return undefined; } };

  const text = read(statePath);
  if (text === null) die(`the managed state ${statePath} is missing or unreadable`);
  const state = parse(text);
  if (state === undefined) die("the managed state is not valid JSON (corrupt)");
  if (!isObject(state)) die("the managed state is not a JSON object (corrupt)");
  if (nonEmpty(state.compatibility) && state.compatibility !== expected.compatibility) die(`the managed state is ${state.compatibility}, this launcher needs ${expected.compatibility} (incompatible)`);
  if (state.schema !== expected.stateSchema) die(`the managed state is not a ${expected.stateSchema} document (corrupt)`);
  const missing = expected.stateStrings.filter((key) => !nonEmpty(state[key]));
  if (missing.length) die(`the managed state lacks ${missing.join(", ")} (corrupt)`);
  if (![state.runtimeRoot, state.nodePath, state.cliPath].every(isAbsolute)) die("the managed state paths are not absolute (corrupt)");
  if (state.cliPath !== join(state.runtimeRoot, "bin", "kairo.js")) die("the bound runtime CLI is outside its runtime (corrupt)");

  // Containment: the runtime is a direct child of the managed runtimes directory, by real path, and its CLI really is inside it.
  let realRuntimes, realRoot, realCli;
  try { realRuntimes = realpathSync(runtimesDir); } catch { die(`the managed runtimes directory ${runtimesDir} is missing (unavailable)`); }
  try { realRoot = realpathSync(state.runtimeRoot); } catch { die(`the bound runtime ${state.runtimeRoot} is missing (unavailable)`); }
  if (dirname(realRoot) !== realRuntimes || basename(realRoot) === "") die(`the bound runtime ${state.runtimeRoot} is not a direct child of the managed runtimes directory ${runtimesDir} (corrupt)`);
  if (!isFile(state.cliPath)) die(`the bound runtime CLI ${state.cliPath} is missing or not a file (unavailable)`);
  try { realCli = realpathSync(state.cliPath); } catch { die(`the bound runtime CLI ${state.cliPath} is missing or not a file (unavailable)`); }
  if (realCli !== join(realRoot, "bin", "kairo.js")) die("the bound runtime CLI resolves outside its runtime (corrupt)");
  if (!isFile(state.nodePath)) die(`the bound node ${state.nodePath} is missing or not an executable file (unavailable)`);
  try { accessSync(state.nodePath, constants.X_OK); } catch { die(`the bound node ${state.nodePath} is missing or not an executable file (unavailable)`); }

  const identityText = read(join(state.runtimeRoot, expected.identityFile));
  const identity = identityText === null ? undefined : parse(identityText);
  if (identity === undefined) die("the bound runtime identity is missing or unreadable (corrupt)");
  if (!isObject(identity) || identity.schema !== expected.identitySchema || identity.compatibility !== state.compatibility
    || identity.sourceCommit !== state.sourceCommit || identity.packageName !== state.packageName
    || identity.packageVersion !== state.packageVersion || identity.pluginName !== expected.pluginName
    || identity.pluginVersion !== state.pluginVersion) die("the bound runtime identity does not match the state (corrupt)");

  const child = spawnSync(state.nodePath, [state.cliPath, ...args], { stdio: "inherit" });
  if (child.error) die(`the bound node ${state.nodePath} could not run the runtime (${child.error.code ?? "error"})`);
  if (child.signal) { process.kill(process.pid, child.signal); process.exit(1); }
  process.exit(child.status ?? 1);
}

const VALIDATOR_CONSTANTS = Object.freeze({
  exitCode: LAUNCHER_EXIT_CODE, compatibility: MANAGED_COMPATIBILITY, stateSchema: MANAGED_STATE_SCHEMA, identitySchema: MANAGED_IDENTITY_SCHEMA,
  identityFile: MANAGED_IDENTITY_FILE, pluginName: ROUTER_PLUGIN,
  // The string fields managedStateProblem requires.
  stateStrings: ["compatibility", "packageName", "packageVersion", "pluginVersion", "sourceCommit", "archiveSha256", "receiptSha256", "runtimeRoot", "nodePath", "cliPath"]
});

/**
 * The launcher script for `homeDir`, run with `nodePath` (the node the managed state binds). The state and runtimes directory are recorded as
 * absolute paths; everything is single-quoted for the shell, so any path (a double quote included) survives. The embedded validator takes them
 * as arguments, never through the environment, and the user's arguments follow them untouched.
 */
export function launcherText(homeDir, nodePath = process.execPath) {
  const paths = managedPaths(homeDir);
  const validator = `(${launcherValidator.toString()})(require, process.argv.slice(1), ${JSON.stringify(VALIDATOR_CONSTANTS)})`;
  return `#!/bin/sh
# ${LAUNCHER_MARKER}
# Stable Kairo launcher. Written by "kairo runtime install" and "kairo runtime migrate"; "kairo runtime rollback" restores the previous one.
# It reads the managed state at every call and runs the ACTIVE managed runtime. It needs no hook, no Claude session and no other Kairo
# command, and it never falls back to another kairo: a missing, corrupt or incompatible state, or a runtime outside the managed runtimes
# directory, stops it with exit ${LAUNCHER_EXIT_CODE}. The node, state and runtimes paths below are fixed when the launcher is written.
NODE=${shellQuote(nodePath)}
STATE=${shellQuote(paths.statePath)}
RUNTIMES=${shellQuote(paths.runtimesDir)}
if [ ! -f "$NODE" ] || [ ! -x "$NODE" ]; then
  printf 'kairo (managed launcher): the node %s recorded for this launcher is missing or not executable\\n' "$NODE" >&2
  printf 'No other kairo is tried. Reinstall the managed runtime with a working node, or recover with the CLI of an installed runtime, for example: node %s/<runtime id>/bin/kairo.js runtime status\\n' "$RUNTIMES" >&2
  exit ${LAUNCHER_EXIT_CODE}
fi
exec "$NODE" -e ${shellQuote(validator)} -- "$STATE" "$RUNTIMES" "$@"
`;
}

/** The first executable `kairo` on `env.PATH`, with its resolved target and npm prefix, or nulls. */
export function globalCli(env) {
  for (const dir of String(env?.PATH ?? "").split(delimiter).filter(Boolean)) {
    const candidate = join(dir, "kairo");
    try { accessSync(candidate, constants.X_OK); } catch { continue; }
    try { if (!statSync(candidate).isFile()) continue; } catch { continue; }
    let resolved = candidate;
    try { resolved = realpathSync(candidate); } catch { /* keep the PATH entry */ }
    return { onPath: candidate, resolved, prefix: dirname(candidate).endsWith("bin") ? dirname(dirname(candidate)) : null };
  }
  return { onPath: null, resolved: null, prefix: null };
}

const readText = (path) => { try { return readFileSync(path, "utf8"); } catch { return null; } };
const sameFile = (a, b) => { try { return realpathSync(a) === realpathSync(b); } catch { return false; } };

/**
 * What the `kairo` at `path` is, read-only. `managed` is true when it IS the launcher (a link that resolves to it). Otherwise `replaceable`
 * says whether a rebind may replace it: only a symlink into an @kal-elsam/kairo-runtime install (or into a managed runtime directory) and a
 * file that carries the launcher marker (a copy of the launcher included). Anything else is foreign and is kept (`reason`).
 */
export function classifyPathKairo({ homeDir, path }) {
  const paths = managedPaths(homeDir);
  let stat;
  try { stat = lstatSync(path); } catch { return { kind: "absent", managed: false, replaceable: false, reason: `${path} cannot be inspected` }; }
  if (sameFile(path, paths.launcherPath)) return { kind: stat.isSymbolicLink() ? "symlink" : "file", managed: true, replaceable: false };
  if (stat.isSymbolicLink()) {
    let resolved = null;
    try { resolved = realpathSync(path); } catch { /* dangling */ }
    const link = readlinkSync(path);
    // The first hop is what a rollback restores and what its journal check re-validates, so it is the one that must name a Kairo install.
    const replaceable = resolved !== null && isKairoInstallPath(resolve(dirname(path), link), paths.runtimesDir);
    return { kind: "symlink", link, resolved, managed: false, replaceable,
      ...(replaceable ? {} : { reason: `a symbolic link to ${resolved ?? link} that is not an @kal-elsam/kairo-runtime install; kept as is` }) };
  }
  if (!stat.isFile()) return { kind: "other", managed: false, replaceable: false, reason: "not a regular file or a symbolic link; kept as is" };
  const text = stat.size <= MAX_MARKED_FILE_BYTES ? readText(path) : null;
  const marked = text !== null && LAUNCHER_MARKER_PATTERN.test(text);
  return { kind: "file", text, mode: stat.mode & 0o777, managed: false, replaceable: marked,
    ...(marked ? {} : { reason: "a file without the Kairo launcher marker; kept as is" }) };
}

/**
 * The `kairo` the shell resolves from `env.PATH` against the managed launcher: `{ path, target, managed, launcher }`. `path` is the PATH entry,
 * `target` its resolved location (both null when there is no `kairo` on PATH). Read-only; the same lookup `runtime detect` reports as `cli`.
 */
export function inspectPathKairo({ homeDir, env = process.env }) {
  const launcher = managedPaths(homeDir).launcherPath;
  const found = globalCli(env);
  if (!found.onPath) return { path: null, target: null, managed: false, launcher };
  return { path: found.onPath, target: found.resolved, managed: classifyPathKairo({ homeDir, path: found.onPath }).managed, launcher };
}

/** The warning line for an unmanaged `kairo` on PATH, or null when it is the launcher or there is none. */
export function pathKairoWarning(pathKairo) {
  if (!pathKairo?.path || pathKairo.managed) return null;
  return `The kairo on PATH (${pathKairo.path}${pathKairo.target && pathKairo.target !== pathKairo.path ? ` -> ${pathKairo.target}` : ""}) is not the managed launcher ${pathKairo.launcher}; it can run a different runtime than the hooks do. Run kairo runtime install --yes or kairo runtime migrate --yes to rebind it.`;
}
