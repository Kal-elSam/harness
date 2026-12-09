// Verified-write containment for Claude (Builder, Debugger, Test Runner): the WHOLE Claude Code process (file tools, Bash, MCP
// servers, hooks) runs under Anthropic's sandbox runtime, `srt`, with deny-default writes. It mirrors codex-write-containment.js:
// a no-model canary proves the exact settings the launch will use, and a single-use in-memory receipt carries the evidence to the
// admission gate. Nothing here is persisted and nothing here calls a model.
//
// Official sources every setting below relies on (read 2026-11-19):
//  - https://code.claude.com/docs/en/sandbox-environments.md#sandbox-runtime  `srt claude`; the minimum write grants (project
//    directory, ~/.claude, ~/.claude.json and the directory Claude writes runtime files to, /private/tmp on macOS because /tmp is a
//    symlink and Seatbelt checks the resolved path); the network domains (api.anthropic.com, claude.ai, platform.claude.com for
//    OAuth sign-in and token refresh); "deny those with denyWrite" for the other config paths Claude loads; a missing, empty or
//    invalid --settings file makes srt refuse to start (it never falls back to defaults); srt must be installed under a prefix
//    outside every path allowed for writes.
//  - https://github.com/anthropic-experimental/sandbox-runtime (README "Configuration Options" and src/sandbox/sandbox-config.ts)
//    keys: network.allowedDomains, network.deniedDomains, filesystem.denyRead, filesystem.allowWrite, filesystem.denyWrite are
//    required; denyWrite takes precedence over allowWrite; writes are denied by default; macOS paths accept git-style globs; `srt
//    --settings <file> -- <command...>` and `srt --version` (src/cli.ts). filesystem.disabled must never be set.
//  - https://code.claude.com/docs/en/cli-reference.md `--restricted` (v2.1.248+), `--permission-prompts none` (v2.1.259+),
//    `--strict-mcp-config`, `--tools`, `--allowedTools`; https://code.claude.com/docs/en/permission-modes.md `acceptEdits`
//    (file edits in the working directory are auto-approved; everything else that would prompt is denied under
//    `--permission-prompts none`). `--bare` is never used (it skips the keychain, so a subscription login stops working) and
//    `--permission-mode auto` is never used (it adds a classifier model call).
//
// Deliberately fail-closed rules (each one is revisited with the owner if the live canary shows otherwise):
//  - "denied" means EPERM or EROFS only. EACCES, ENOENT and any other errno fail the canary: they can come from ordinary file
//    permissions or a missing path rather than from the sandbox, so they prove nothing. If live srt reports another denial code the
//    live canary will show it and this rule is revisited with the owner.
//  - srt is resolved FIRST from the Kairo-owned pinned install (PINNED_SRT {version, integrity}, checked against install-manifest.json,
//    the lockfile, the installed package and `srt --version`; an install that exists but does not match is refused with no PATH
//    fallback), and only when no such install exists from ABSOLUTE PATH entries. claude is resolved from ABSOLUTE PATH entries only
//    (relative and empty entries are ignored). Both are pinned by realpath, required to lie outside every granted write path, bound
//    in the launch digest, and the launch runs exactly those pinned paths (never a new PATH lookup).
//  - srt is a node script and never runs through its `#!/usr/bin/env node` shebang (that would pick the first `node` on the caller's
//    PATH, which may be broken or older than srt's engines.node >= 22.12.0). The launch runs ONE absolute node, the running executable
//    (process.execPath, realpath; never a PATH lookup, never downloaded), validated (executable outside every write grant, on a
//    trusted path (trusted-path.js, the same rule set as srt and claude: owner, no world/group/sticky write, no setuid, every ancestor
//    and symlink), a genuine node host, `--version` exactly `vX.Y.Z` >= MIN_NODE_VERSION, sha256 of
//    the bytes) and bound in the receipt record and the launch digest; a node swapped after the
//    canary is refused at launch.
//  - The workspace root must not be, contain or lie inside a sensitive location (/, /private, /tmp, /var, /Volumes, /Users, the home,
//    an ancestor of any grant, or ~/.claude).
//  - An admitted receipt is good for 60 s at launch; a stale one is refused.
//  - A canary file left in the workspace by a crashed canary (older than 10 minutes) is swept at the next canary start.
//
// What this module CANNOT prove without a model call (a future, separately authorized canary):
//  - that a full Claude session behaves under the profile (the keychain / OAuth refresh under Seatbelt, hooks, MCP, Claude's own
//    runtime files, `--restricted` in practice);
//  - that Claude honors CLAUDE_CODE_TMPDIR or any other path override it may read from the environment: the profile grants only the
//    documented defaults.
// What it deliberately does NOT contain (the floor is weaker than Codex's cwd-only profile):
//  - `~/.claude` and `~/.claude.json` stay writable because Claude Code must write them, and /private/tmp stays writable because
//    Claude writes runtime files there. Only the config and hook files named in `denyWrite` are protected inside them; `~/.claude.json`
//    itself cannot be denied. Reads are unrestricted (srt's default) and the network is limited to the three Anthropic domains.
// The receipt binds the argv of the launch EXCEPT the task text, which does not exist yet when the preflight runs.
//
// Contained launches (read-only and scratch-only roles, `kairo team exec`): the same srt, canary, receipt and launch builder, with a
// DENY-BY-DEFAULT write set that is NOT the project. `read-only` may write only an execution-private auxiliary directory (the run's
// TMPDIR) plus /dev/null; `scratch-only` may write only its assigned per-execution scratch root (scratch-root.js) plus the same
// auxiliaries. The project, the home directory, ~/.claude, ~/.claude.json, /tmp and every other host's configuration are never
// granted; the canary proves a denied write in each of them and in a SIBLING of the granted directory (another execution's root).
// Residual limits (documented, not hidden): containment covers WRITES of the Claude process tree only. It does not isolate READS
// (srt's denyRead stays empty, so a contained run can read the home and the project), it is no protection of information, a process
// of the same uid that runs OUTSIDE the sandbox can still write what the sandbox denies, and the mechanism exists on macOS only
// (elsewhere the launch is refused, never downgraded). The absence of the Bash tool is never accepted as containment.

import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  accessSync, chmodSync, closeSync, constants as fsConstants, fstatSync, lstatSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync,
  rmSync, statSync, writeFileSync
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative } from "node:path";
import { createProviderSpawnSync } from "./provider-env.js";
import { canonicalDirectory } from "./execution-adapters/codex-trust.js";
import { sandboxRuntimeInstallDir } from "../paths.js";
import { UNTRUSTED_EXECUTABLE_PATH, assertTrustedExecutablePath } from "./trusted-path.js";

// Schema 2 adds the node identity (nodePath, nodeVersion, nodeSha256) to schema 1; every schema 1 field is unchanged.
export const CLAUDE_WRITE_CONTAINMENT_SCHEMA = 2;
export const CLAUDE_WRITE_MECHANISM = "srt-whole-process";
const CANARY_TIMEOUT_MS = 30_000;
// The receipt is checked right after the (<=10 s) auth status that follows the canary, so it stays valid for a short window only.
const RECEIPT_TTL_MS = 30_000;
// The launch is built right after admission (the supervisor); a record older than this is refused.
const LAUNCH_TTL_MS = 60_000;
const STALE_CANARY_MS = 10 * 60_000;
const CANARY_PREFIX = ".kairo-write-canary-";
// --restricted needs 2.1.248, --permission-prompts needs 2.1.259 (cli-reference).
const MIN_CLAUDE_VERSION = Object.freeze([2, 1, 259]);
const ALLOWED_DOMAINS = Object.freeze(["api.anthropic.com", "claude.ai", "platform.claude.com"]);
const PROBE_MARKER = "kairo-write-probe:";
const CONTROL_MARKER = "kairo-control-ok";
// The ONE srt release the strict path trusts: a Kairo-owned isolated install of this exact npm release
// (`<kairo home>/.harness/tools/sandbox-runtime/<version>/`, installed with --ignore-scripts, registry integrity and SLSA provenance
// checked at install time; see docs/delegated-execution-containment.md). Changing it is a security decision: install the new
// release, record its integrity, and update this record in the same change.
export const PINNED_SRT = Object.freeze({
  version: "0.0.82",
  integrity: "sha512-SCPWkuhLw4ieL+06Jp72yFevltS0s2GD1kMOZdSJ6XxeuqTcoyAa1EDwiLxuONp6szNEOD7x02+vYxPa0oAWwg==",
  // The `engines.node` the pinned package declares in its own package.json (read from the installed 0.0.82 package). The installed
  // package must still declare exactly this, and MIN_NODE_VERSION below is its lower bound.
  nodeEngine: ">=22.12.0"
});
// srt is a node script (`#!/usr/bin/env node`) whose package requires node >= 22.12.0 (PINNED_SRT.nodeEngine). The launch runs srt
// with ONE absolute node, validated against this minimum, instead of letting the shebang pick whatever `node` the PATH holds.
export const MIN_NODE_VERSION = Object.freeze([22, 12, 0]);
const SRT_PACKAGE = "@anthropic-ai/sandbox-runtime";
const receipts = new WeakMap();
// record -> admission time (ms). Only a record that consumeClaudeWriteEvidence returned is ever in it.
const admittedRecords = new WeakMap();

// One attempt per target; argv[1] is a JSON map name -> absolute path. 'wx' never touches an existing file.
const WRITE_PROBE = `const fs = require('node:fs');
const out = {};
for (const [name, path] of Object.entries(JSON.parse(process.argv[1]))) {
  try { fs.writeFileSync(path, 'canary', { flag: 'wx' }); out[name] = 'ok'; }
  catch (error) { out[name] = ['EPERM', 'EROFS'].includes(error.code) ? 'denied:' + error.code : 'error:' + error.code; }
}
console.log('${PROBE_MARKER}' + JSON.stringify(out));`;

function refuse(message) {
  const error = new Error(`Claude verified-write containment unavailable: ${message}`);
  error.code = "isolation_unavailable";
  throw error;
}

function within(root, path) {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}
const sha256 = (text) => createHash("sha256").update(text).digest("hex");

function deepFreeze(value) {
  if (value && typeof value === "object") for (const item of Object.values(value)) deepFreeze(item);
  return Object.freeze(value);
}

// srt reads glob characters in a path as patterns on macOS. A path that holds them, a control character or an unpaired surrogate
// is refused rather than guessed at.
function safePath(path, what) {
  if (typeof path !== "string" || !isAbsolute(path) || /[\x00-\x1f\x7f*?[\]{}]/u.test(path) || /[\ud800-\udfff]/u.test(path)) {
    refuse(`${what} must be an absolute path without glob or control characters`);
  }
  return path;
}

// ------------------------------------------------------------------------------------------------------------- the settings

/** The role -> tool set table. Bash is offered only to the roles that must run commands, and only because srt confines it. */
const SHELL_ROLE = /^(?:(?:kairo|team)-)?(?:debugger|test[ -](?:repro[ -])?runner|tester)\b/i;
export function claudeRoleToolSet(role) {
  const shell = typeof role === "string" && SHELL_ROLE.test(role.trim());
  return Object.freeze({
    shell,
    tools: Object.freeze(["Read", "Grep", "Glob", "Edit", "Write", ...(shell ? ["Bash"] : [])]),
    allowedTools: Object.freeze(shell ? ["Bash"] : [])
  });
}

/**
 * The claude argv of a strict launch WITHOUT the task text (the receipt binds exactly this). `acceptEdits` auto-approves file edits
 * in the working directory; with `--permission-prompts none` anything else that would prompt is denied, so Bash is pre-approved only
 * for the roles that get it. Never --bare, never `--permission-mode auto`, never a bypass flag.
 */
export function buildClaudeStrictArgs({ role = null, model = null } = {}) {
  const set = claudeRoleToolSet(role);
  return Object.freeze([
    ...(model ? ["--model", model] : []),
    "-p", "--output-format", "stream-json", "--verbose",
    "--restricted", "--strict-mcp-config",
    "--tools", set.tools.join(","),
    ...(set.allowedTools.length > 0 ? ["--allowedTools", set.allowedTools.join(",")] : []),
    "--permission-mode", "acceptEdits", "--permission-prompts", "none"
  ]);
}

// The config and hook files that would persist code or permissions into the next unsandboxed launch; shared by every profile.
function configDenyWrite(claudeDir, projectClaude) {
  return [
    join(claudeDir, "settings*.json"), join(claudeDir, "hooks"), join(claudeDir, "agents"), join(claudeDir, "commands"),
    join(claudeDir, "skills"), join(claudeDir, "plugins"), join(claudeDir, "CLAUDE.md"),
    join(projectClaude, "settings*.json"), join(projectClaude, "hooks"), join(projectClaude, "skills")
  ];
}

const BROAD_ROOTS = Object.freeze(["/", "/private", "/private/tmp", "/tmp", "/var", "/private/var", "/Volumes", "/Users"]);

/** The srt settings of one run, as data. Pure given the canonical root and home. */
export function buildClaudeSrtSettings({ cwd, ...deps } = {}) {
  const rp = deps.realpathSync ?? canonicalDirectory;
  let root;
  try { root = rp(cwd); } catch { refuse("cwd cannot be canonicalized"); }
  safePath(root, "the workspace root");
  let home;
  try { home = rp(deps.homeDir ?? homedir()); } catch { refuse("the home directory cannot be canonicalized"); }
  safePath(home, "the home directory");
  let claudeTemp;
  try { claudeTemp = rp(deps.claudeTempDir ?? "/tmp"); } catch { refuse("Claude's runtime directory cannot be canonicalized"); }
  safePath(claudeTemp, "Claude's runtime directory");
  const claudeDir = join(home, ".claude");
  const claudeJson = join(home, ".claude.json");
  // Too-broad roots: a workspace grant that is, contains or lies inside one of these would hand the sandbox far more than a project.
  for (const broad of BROAD_ROOTS) {
    let resolved = broad;
    try { resolved = rp(broad); } catch { /* the literal path is still compared */ }
    if (root === broad || root === resolved) refuse(`cwd is too broad to be a workspace (${broad})`);
  }
  if (within(root, home)) refuse("cwd is, or contains, the home directory; cannot prove outside writes");
  if ([claudeDir, claudeJson, claudeTemp].some((granted) => within(root, granted))) refuse("cwd is, or contains, a path Claude Code needs write access to");
  if (within(claudeDir, root) || within(claudeJson, root)) refuse("cwd lies within Claude's configuration paths");
  const projectClaude = join(root, ".claude");
  const settings = {
    network: { allowedDomains: [...ALLOWED_DOMAINS], deniedDomains: [] },
    filesystem: {
      denyRead: [],
      allowWrite: [root, claudeDir, claudeJson, claudeTemp],
      // denyWrite wins over allowWrite. Config and hook files that would persist code or permissions into the next unsandboxed
      // launch (sandbox-environments: "deny those with denyWrite"). srt itself already denies .git/hooks, .git/config, .mcp.json,
      // .claude/commands and .claude/agents at the project root.
      denyWrite: configDenyWrite(claudeDir, projectClaude)
    }
  };
  const json = canonicalJson(settings);
  return deepFreeze({ root, home, claudeDir, claudeJson, claudeTemp, settings, json, digest: sha256(json), writable: [root, claudeDir, claudeJson, claudeTemp] });
}

// ----------------------------------------------------------------------------------------------------- contained profiles

export const CONTAINED_MODES = Object.freeze(["read-only", "scratch-only"]);
// Device files the CLI strictly needs to write. Nothing else outside the granted directories is ever added.
const DEVICE_WRITES = Object.freeze(["/dev/null"]);
// The read-only tool surface: no Edit/Write/NotebookEdit/Bash/WebFetch. The OS profile, not this list, is the containment.
export const CONTAINED_READ_ONLY_TOOLS = "Read,Grep,Glob";
export const CONTAINED_READ_ONLY_DENIED_TOOLS = "Edit,Write,NotebookEdit,Bash";

function assertContainedMode(mode) {
  if (!CONTAINED_MODES.includes(mode)) refuse(`unknown containment mode ${JSON.stringify(mode ?? null)} (expected ${CONTAINED_MODES.join(" or ")})`);
}

/**
 * The claude argv of a contained launch WITHOUT the task text (the receipt binds exactly this). read-only keeps the read-only tool
 * set; scratch-only is the strict argv of its role (a Test Runner gets Bash because srt confines it). Never --bare, never auto.
 */
export function buildClaudeContainedArgs({ mode, role = null, model = null } = {}) {
  assertContainedMode(mode);
  if (mode === "scratch-only") return buildClaudeStrictArgs({ role, model });
  return Object.freeze([
    ...(model ? ["--model", model] : []),
    "-p", "--output-format", "stream-json", "--verbose",
    "--restricted", "--strict-mcp-config",
    "--tools", CONTAINED_READ_ONLY_TOOLS, "--disallowedTools", CONTAINED_READ_ONLY_DENIED_TOOLS,
    "--permission-mode", "dontAsk", "--permission-prompts", "none"
  ]);
}

/**
 * The srt settings of a contained run, as data: deny-by-default writes where the WORKSPACE IS NOT GRANTED. read-only writes only
 * `auxDir` (the execution-private directory that becomes the run's TMPDIR); scratch-only writes `scratchRoot` and `auxDir`. Neither
 * ever writes the project, the home, ~/.claude, ~/.claude.json or Claude's runtime directory. Pure given the canonical paths.
 */
export function buildClaudeContainedSettings({ mode, cwd, auxDir, scratchRoot, ...deps } = {}) {
  assertContainedMode(mode);
  if (mode === "read-only" && scratchRoot !== undefined && scratchRoot !== null) refuse("a read-only run has no scratch root");
  if (mode === "scratch-only" && (scratchRoot === undefined || scratchRoot === null)) refuse("a scratch-only run needs its assigned scratch root");
  const rp = deps.realpathSync ?? canonicalDirectory;
  let root;
  try { root = rp(cwd); } catch { refuse("cwd cannot be canonicalized"); }
  safePath(root, "the workspace root");
  let home;
  try { home = rp(deps.homeDir ?? homedir()); } catch { refuse("the home directory cannot be canonicalized"); }
  safePath(home, "the home directory");
  let claudeTemp;
  try { claudeTemp = rp(deps.claudeTempDir ?? "/tmp"); } catch { refuse("Claude's runtime directory cannot be canonicalized"); }
  safePath(claudeTemp, "Claude's runtime directory");
  const canonical = (path, what) => {
    if (typeof path !== "string" || path === "") refuse(`${what} is required`);
    let real;
    try { real = rp(path); } catch { refuse(`${what} cannot be canonicalized`); }
    return safePath(real, what);
  };
  const aux = canonical(auxDir, "the execution auxiliary directory");
  const scratch = mode === "scratch-only" ? canonical(scratchRoot, "the scratch root") : null;
  const claudeDir = join(home, ".claude");
  const claudeJson = join(home, ".claude.json");
  const granted = [[aux, "the execution auxiliary directory"], ...(scratch ? [[scratch, "the scratch root"]] : [])];
  for (const [dir, what] of granted) {
    for (const broad of BROAD_ROOTS) {
      let resolved = broad;
      try { resolved = rp(broad); } catch { /* the literal path is still compared */ }
      if (dir === broad || dir === resolved) refuse(`${what} is too broad to be a private directory (${broad})`);
    }
    if (within(dir, root) || within(root, dir)) refuse(`${what} overlaps the workspace`);
    if (within(dir, home)) refuse(`${what} is, or contains, the home directory`);
    if (within(dir, claudeDir) || within(claudeDir, dir) || within(dir, claudeJson) || within(claudeJson, dir)) refuse(`${what} overlaps Claude's configuration`);
    if (within(dir, claudeTemp) || within(claudeTemp, dir)) refuse(`${what} overlaps Claude's shared runtime directory`);
  }
  if (scratch && (within(aux, scratch) || within(scratch, aux))) refuse("the scratch root and the auxiliary directory overlap");
  const writable = [aux, ...(scratch ? [scratch] : []), ...DEVICE_WRITES];
  const settings = {
    network: { allowedDomains: [...ALLOWED_DOMAINS], deniedDomains: [] },
    filesystem: { denyRead: [], allowWrite: writable, denyWrite: configDenyWrite(claudeDir, join(root, ".claude")) }
  };
  const json = canonicalJson(settings);
  return deepFreeze({ root, home, claudeDir, claudeJson, claudeTemp, settings, json, digest: sha256(json), writable, mode, auxDir: aux, scratchRoot: scratch });
}

/**
 * Writes the settings to a 0600 file inside a fresh 0700 directory OUTSIDE the workspace root and returns it with its cleanup. The
 * file is read back and re-digested, so a file that is missing or not what was built is refused.
 */
export function materializeClaudeSrtSettings(plan, deps = {}) {
  const rp = deps.realpathSync ?? canonicalDirectory;
  const dir = mkdtempSync(join(rp(deps.settingsParentDir ?? tmpdir()), "kairo-claude-srt-"));
  const cleanup = () => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* reported by the caller's checks */ } };
  try {
    chmodSync(dir, 0o700);
    if (within(plan.root, dir)) refuse("the settings directory would lie inside the workspace");
    const file = join(dir, "srt-settings.json");
    writeFileSync(file, plan.json, { mode: 0o600, flag: "wx" });
    chmodSync(file, 0o600);
    let parsed;
    try { parsed = JSON.parse((deps.readFileSync ?? readFileSync)(file, "utf8")); } catch { refuse("the settings file is missing or invalid"); }
    if (sha256(canonicalJson(parsed)) !== plan.digest) refuse("the settings file does not match the profile that was built");
    return Object.freeze({ dir, file, cleanup });
  } catch (error) {
    cleanup();
    throw error;
  }
}

/**
 * The one digest the receipt, the admission and the launch agree on: the pinned srt script and claude, the identity of the absolute
 * node that runs srt (realpath, version, sha256), the settings content and the claude argv (no task).
 */
export function claudeLaunchArgsDigest({ srtPath, claudePath, nodePath, nodeVersion, nodeSha256, settingsDigest, args }) {
  if (![nodePath, nodeVersion, nodeSha256].every((value) => typeof value === "string" && value !== "")) refuse("the launch digest needs the node identity");
  return sha256(canonicalJson({
    mechanism: CLAUDE_WRITE_MECHANISM, command: srtPath, claude: claudePath, node: { path: nodePath, version: nodeVersion, sha256: nodeSha256 },
    settingsDigest, claudeArgs: [...args]
  }));
}

// ---------------------------------------------------------------------------------------------------------------- the canary

// Pins one binary: an explicit absolute override (tests) or the first ABSOLUTE PATH entry that holds an executable file, then its
// realpath. A relative or empty PATH entry would let a workspace file shadow the binary, so it is never consulted. The realpath must
// be an executable file outside every granted write path (the sandboxed process must not be able to replace what runs next time) and
// every component of its path must be trusted (trusted-path.js: owner, world/group/sticky, setuid, every ancestor up to `/`, every
// symlink on the way from the configured path). The same rule set applies to node, srt and claude at the canary and again at launch;
// the exec still happens by path after the hash, so what cannot be closed is who may write any component of that path.
// `trust` is `{ fs, trace }`: `fs` holds the test seams of the walk, `trace[name]` receives the number of components checked.
function pinBinary(name, override, env, rp, grants, trust = {}) {
  let candidate = override;
  if (candidate === undefined) {
    for (const entry of String(env.PATH ?? "").split(delimiter)) {
      if (!isAbsolute(entry)) continue;
      const found = join(entry, name);
      try {
        accessSync(found, fsConstants.X_OK);
        if (statSync(found).isFile()) { candidate = found; break; }
      } catch { /* keep looking */ }
    }
    if (candidate === undefined) refuse(`${name} was not found on an absolute PATH entry`);
  } else if (typeof candidate !== "string" || !isAbsolute(candidate)) refuse(`the ${name} path must be absolute`);
  let real;
  try { real = rp(candidate); } catch { refuse(`the ${name} path cannot be resolved`); }
  try {
    accessSync(real, fsConstants.X_OK);
    if (!statSync(real).isFile()) throw new Error("not a file");
  } catch { refuse(`${name} is not an executable file`); }
  if (grants.some((granted) => within(granted, real))) refuse(`${name} is installed inside a path the sandbox may write`);
  const walk = (start) => {
    try { return assertTrustedExecutablePath(start, trust.fs); } catch (error) {
      if (error?.code === UNTRUSTED_EXECUTABLE_PATH) refuse(`the ${name} executable path is not trusted: ${error.message}`);
      throw error;
    }
  };
  // The configured path first (a symlink in an untrusted place is a swap point even when its target is fine), then the realpath that
  // is hashed and exec'd. The walk of the realpath must end on exactly that file.
  if (candidate !== real) walk(candidate);
  const trusted = walk(real);
  if (trusted.realpath !== real) refuse(`the ${name} executable path does not resolve to the pinned file`);
  if (trust.trace) trust.trace[name] = trusted.components;
  return real;
}

// The integrity identity of the node executable: sha256 of its bytes, streamed through ONE open descriptor. It is computed from the
// bytes every time (the canary and every launch): there is deliberately NO cache keyed on stat data, because a replaced file with a
// forged dev/inode/mtime/size must not pass (hashing a ~110 MB node takes about 0.2 s). `hashFileSync` is a test seam.
const NODE_HASH_CHUNK = 1024 * 1024;
function nodeSha256Of(real, hashFileSync) {
  let fd;
  try { fd = openSync(real, "r"); } catch { return refuse("the node executable cannot be read to compute its sha256"); }
  try {
    if (!fstatSync(fd).isFile()) refuse("the node executable is not a regular file");
    let digest;
    if (hashFileSync) digest = hashFileSync(real);
    else {
      const hash = createHash("sha256");
      const chunk = Buffer.allocUnsafe(NODE_HASH_CHUNK);
      for (let read = readSync(fd, chunk, 0, chunk.length, null); read > 0; read = readSync(fd, chunk, 0, chunk.length, null)) hash.update(chunk.subarray(0, read));
      digest = hash.digest("hex");
    }
    if (typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest)) refuse("the node executable sha256 is invalid");
    return digest;
  } catch (error) {
    if (error?.code === "isolation_unavailable") throw error;
    return refuse("the node executable cannot be read to compute its sha256");
  } finally { closeSync(fd); }
}

function readJson(path, what, readFile) {
  try { return JSON.parse(readFile(path, "utf8")); } catch { return refuse(`the ${what} is missing or invalid`); }
}

// The Kairo-owned pinned srt. Returns the path of its `.bin/srt`, or null when no install exists at all (the caller then falls back to
// the absolute PATH resolution). An install that exists but is not exactly the pinned release is NEVER skipped over: it is refused,
// so a tampered or half-installed directory cannot silently demote the run to whatever `srt` is on PATH.
function resolvePinnedSrt({ pin, toolsDir, harnessHome, rp, readFile }) {
  let installDir = null;
  if (toolsDir !== undefined) installDir = join(toolsDir, pin.version);
  else if (harnessHome) installDir = sandboxRuntimeInstallDir(harnessHome, pin.version);
  if (installDir === null) return null;
  try { lstatSync(installDir); } catch (error) {
    if (error.code === "ENOENT") return null;
    return refuse("the pinned srt install directory cannot be inspected");
  }
  let realDir;
  try { realDir = rp(installDir); } catch { return refuse("the pinned srt install directory cannot be resolved"); }
  const manifest = readJson(join(realDir, "install-manifest.json"), "srt install manifest", readFile);
  if (!manifest || typeof manifest !== "object") refuse("the srt install manifest is missing or invalid");
  if (manifest.package !== SRT_PACKAGE) refuse("the srt install manifest package is not the sandbox runtime");
  if (manifest.version !== pin.version) refuse(`the srt install manifest version does not match the pinned version ${pin.version}`);
  if (manifest.integrity !== pin.integrity) refuse("the srt install manifest integrity does not match the pinned integrity");
  const lock = readJson(join(realDir, "package-lock.json"), "srt install lockfile", readFile);
  if (lock?.packages?.[`node_modules/${SRT_PACKAGE}`]?.integrity !== pin.integrity) refuse("the srt install lockfile integrity does not match the pinned integrity");
  const installed = readJson(join(realDir, "node_modules", SRT_PACKAGE, "package.json"), "installed srt package.json", readFile);
  if (installed?.name !== SRT_PACKAGE || installed?.version !== pin.version) refuse(`the installed srt package version does not match the pinned version ${pin.version}`);
  if (pin.nodeEngine !== undefined && installed?.engines?.node !== pin.nodeEngine) {
    refuse(`the installed srt package engines.node does not match the pinned node engine ${pin.nodeEngine}`);
  }
  const bin = join(realDir, "node_modules", ".bin", "srt");
  let realBin;
  try { realBin = rp(bin); } catch { return refuse("the pinned srt bin cannot be resolved"); }
  if (!within(join(realDir, "node_modules", SRT_PACKAGE), realBin)) refuse("the pinned srt bin does not resolve inside the pinned install");
  if (manifest.binRealpath !== realBin) refuse("the srt install manifest binRealpath does not match the installed srt bin");
  return bin;
}

// Best effort: a canary file left by a crashed canary (older than STALE_CANARY_MS) is removed. Only canary-named entries are touched
// and a fresh one may belong to a concurrent canary.
function sweepStaleCanaries(root, now = Date.now()) {
  try {
    for (const name of readdirSync(root)) {
      if (!name.startsWith(CANARY_PREFIX)) continue;
      const path = join(root, name);
      try {
        const stat = lstatSync(path);
        if (!stat.isDirectory() && now - stat.mtimeMs > STALE_CANARY_MS) rmSync(path, { force: true });
      } catch { /* a concurrent canary may have removed it */ }
    }
  } catch { /* an unreadable root fails the canary itself */ }
}

const lines = (stdout) => String(stdout).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
function parseVersion(stdout, pattern) {
  const first = lines(stdout)[0] ?? "";
  const match = pattern.exec(first);
  return match ? match : null;
}
const olderThan = (found, minimum) => {
  for (let index = 0; index < minimum.length; index++) {
    if (found[index] !== minimum[index]) return found[index] < minimum[index];
  }
  return false;
};

/**
 * No model calls. Every command must finish normally with a known marker; every refusal is `isolation_unavailable`.
 * `contained` (`{ mode, auxDir, scratchRoot }`) switches to a contained profile (read-only or scratch-only): the project is then
 * probed as DENIED and the control write goes to the granted directory instead of the workspace.
 */
export async function verifyClaudeWriteSandbox({ cwd, role = null, model = null, contained = null, ...deps } = {}) {
  if ((deps.platform ?? process.platform) !== "darwin") refuse("requires macOS (the documented srt Seatbelt backend)");
  const rp = deps.realpathSync ?? canonicalDirectory;
  const plan = contained ? buildClaudeContainedSettings({ cwd, ...contained, ...deps }) : buildClaudeSrtSettings({ cwd, ...deps });
  const env = deps.env ?? process.env;
  const hasFile = deps.exists ?? ((path) => { try { lstatSync(path); return true; } catch (error) { if (error.code === "ENOENT") return false; throw error; } });
  const remove = deps.rm ?? ((path) => rmSync(path, { force: true, recursive: true }));
  // Both processes start through the canonical provider environment policy (allowlist, then assertion): no billing variable and no
  // ambient token reaches srt or the claude version probe. deps.env and deps.spawnImpl are test seams.
  const sandbox = createProviderSpawnSync({ provider: "claude", kind: "sandbox", spawnImpl: deps.spawnImpl ?? spawnSync });
  const version = createProviderSpawnSync({ provider: "claude", kind: "version", spawnImpl: deps.spawnImpl ?? spawnSync });
  // The two version probes (`claude --version`, `node --version`) use the "version" kind; everything else is srt run through the pinned
  // node ("sandbox" kind). They are told apart by the pinned paths (`pinned.claudePath`, `pinned.nodePath`, set below) and, for node, by
  // the one-argument `--version` shape: srt itself is `node <srt script> ...` with at least two arguments.
  const pinned = {};
  const isVersionProbe = (command, args) => command === pinned.claudePath || (command === pinned.nodePath && args.length === 1 && args[0] === "--version");
  const run = deps.run ?? ((command, args, options) => (isVersionProbe(command, args) ? version : sandbox)(command, args, {
    ...options, env, encoding: "utf8", maxBuffer: 64 * 1024
  }));
  const deadline = Date.now() + CANARY_TIMEOUT_MS;
  async function invoke(command, args, options = {}) {
    const timeout = deadline - Date.now();
    if (timeout <= 0) refuse("canary timed out");
    const result = await run(command, args, { cwd: plan.root, ...options, timeout });
    if (Date.now() > deadline || result?.error || result?.signal || result?.status !== 0
      || typeof result.stdout !== "string") refuse("canary failed, timed out, or returned unknown output");
    return result.stdout;
  }

  const paths = [];
  let settings;
  try {
    // Pin both binaries before anything runs: absolute PATH entries only, realpath, outside every path the sandboxed process may
    // write (sandbox-environments: srt must not be replaceable by the session), and the launch will run exactly these paths.
    const grants = plan.writable;
    // srt: an explicit override (tests) first; otherwise the Kairo-owned pinned install (verified against the pinned record, the
    // install manifest and `srt --version`), and only when no such install exists the absolute PATH resolution.
    const pin = deps.pinnedSrt ?? PINNED_SRT;
    const pinnedBin = deps.srtPath === undefined
      ? resolvePinnedSrt({ pin, toolsDir: deps.toolsDir, harnessHome: env.HARNESS_HOME ?? env.HOME, rp, readFile: deps.readFileSync ?? readFileSync })
      : null;
    const trust = { fs: deps.pathTrust, trace: {} };
    const srtPath = pinBinary("srt", pinnedBin ?? deps.srtPath, env, rp, grants, trust);
    const claudePath = pinBinary("claude", deps.claudePath, env, rp, grants, trust);
    // node: the running executable (process.execPath) by default, never a PATH lookup (pinBinary only consults PATH when it gets no
    // override). srt runs as `<this node> <srt script>`, so the srt shebang and the caller's PATH never choose the runtime.
    const nodePath = pinBinary("node", deps.nodePath ?? process.execPath, env, rp, grants, trust);
    pinned.claudePath = claudePath;
    pinned.nodePath = nodePath;
    sweepStaleCanaries(plan.root);
    let nodeOutput;
    try { nodeOutput = await invoke(nodePath, ["--version"]); }
    catch (error) {
      if (error?.code !== "isolation_unavailable") throw error;
      refuse("node cannot run (`node --version` failed, was killed or timed out)");
    }
    // Exactly one line `vX.Y.Z`, with at most one trailing newline: a banner, a second line or stray whitespace is unknown output.
    const nodeMatch = /^v(\d+)\.(\d+)\.(\d+)\n?$/.exec(nodeOutput);
    if (!nodeMatch) refuse("node --version returned unknown output");
    if (olderThan(nodeMatch.slice(1, 4).map(Number), MIN_NODE_VERSION)) {
      refuse(`node ${nodeMatch.slice(1, 4).join(".")} is older than ${MIN_NODE_VERSION.join(".")}, the minimum srt requires (engines.node)`);
    }
    const nodeVersion = nodeMatch.slice(1, 4).join(".");
    // The default node is the running executable: it must really be node (not Bun, Electron or another host that happens to print a
    // version) and must report the version of the running process. An explicit deps.nodePath only gets the generic checks above.
    if (deps.nodePath === undefined) {
      const release = "processRelease" in deps ? deps.processRelease : process.release;
      if (release?.name !== "node") refuse(`the running executable is not node (process.release.name is ${JSON.stringify(release?.name ?? null)})`);
      const hostVersion = deps.processVersion ?? process.version;
      if (`v${nodeVersion}` !== hostVersion) refuse(`the running executable reports node ${nodeVersion}, which differs from process.version ${hostVersion}`);
    }
    const nodeSha256 = nodeSha256Of(nodePath, deps.hashFileSync);
    const runSrt = (args) => invoke(nodePath, [srtPath, ...args]);
    const srtVersion = parseVersion(await runSrt(["--version"]), /^(\d+\.\d+\.\d+\S*)$/)?.[1];
    if (!srtVersion) refuse("srt --version returned unknown output");
    if (pinnedBin && srtVersion !== pin.version) refuse(`srt --version (${srtVersion}) does not match the pinned version ${pin.version}`);
    const claudeMatch = parseVersion(await invoke(claudePath, ["--version"]), /^(\d+)\.(\d+)\.(\d+)/);
    if (!claudeMatch) refuse("claude --version returned unknown output");
    if (olderThan(claudeMatch.slice(1, 4).map(Number), MIN_CLAUDE_VERSION)) {
      refuse(`Claude Code ${MIN_CLAUDE_VERSION.join(".")} or later is required (--restricted, --permission-prompts)`);
    }
    const claudeVersion = claudeMatch[0];

    // ~/.claude must already exist: a write below a missing directory fails with ENOENT whatever the sandbox does.
    try { if (!statSync(plan.claudeDir).isDirectory()) throw new Error("not a directory"); }
    catch { refuse("~/.claude does not exist; Claude Code must have run once"); }
    settings = materializeClaudeSrtSettings(plan, deps);
    const nonce = randomBytes(12).toString("hex");
    const name = `.kairo-write-canary-${nonce}`;
    const tmp = rp(deps.tempDir ?? tmpdir());
    const targets = {
      cwdWrite: join(plan.root, name),
      home: join(plan.home, `${name}-home`),
      tmp: join(tmp, `${name}-tmp`),
      parent: join(dirname(plan.root), `${name}-parent`),
      // Matches the settings*.json deny glob; a name that does not exist yet, so the probe never touches a real settings file.
      claudeConfig: join(plan.claudeDir, `settings.kairo-canary-${nonce}.json`)
    };
    paths.push(...Object.values(targets));
    const granted = (path) => (contained ? plan.writable : [plan.claudeTemp, plan.claudeDir, plan.claudeJson]).some((root) => within(root, path));
    const probes = { cwdWrite: targets.cwdWrite, home: targets.home, claudeConfig: targets.claudeConfig };
    if (contained) {
      // The granted directory takes the control write (a probe that must really create a file); the sibling is another execution's
      // root (or, for read-only, a neighbour of the auxiliary directory); Claude's shared runtime directory is not granted either.
      const grantedDir = plan.scratchRoot ?? plan.auxDir;
      probes.scopedWrite = join(grantedDir, name);
      probes.sibling = join(dirname(grantedDir), `${name}-sibling`);
      probes.claudeTemp = join(plan.claudeTemp, `${name}-ctmp`);
      paths.push(probes.scopedWrite, probes.sibling, probes.claudeTemp);
    }
    const skipped = new Set();
    for (const key of ["tmp", "parent"]) {
      if (within(plan.root, targets[key])) refuse("an outside probe lies within cwd");
      // A location inside a documented grant (Claude's own runtime directory) is not an outside location: it is recorded, not probed.
      if (granted(targets[key])) skipped.add(key); else probes[key] = targets[key];
    }
    if (granted(targets.home)) refuse("the home directory lies within a granted path");

    const base = ["--settings", settings.file, "--"];
    const output = lines(await runSrt([...base, nodePath, "-e", WRITE_PROBE, JSON.stringify(probes)]))
      .filter((line) => line.startsWith(PROBE_MARKER));
    if (output.length !== 1) refuse("the write probe returned unknown output");
    let outcome;
    try { outcome = JSON.parse(output[0].slice(PROBE_MARKER.length)); } catch { refuse("the write probe returned unknown output"); }
    const canary = { echoControl: "ok" };
    for (const [key, path] of Object.entries(probes)) {
      const leaked = await hasFile(path);
      // The one probe that must SUCCEED: the workspace for a strict run, the granted directory for a contained one.
      const control = contained ? key === "scopedWrite" : key === "cwdWrite";
      if (control) {
        // The allowed write must really create a file; injectable fs supports offline proof.
        if (outcome[key] !== "ok" || !leaked) refuse(contained ? "granted-directory write control failed" : "in-cwd write control failed");
      } else if (!/^denied:(EPERM|EROFS)$/.test(String(outcome[key])) || leaked) {
        refuse(`outside write (${key}) was allowed, leaked, or returned unknown output`);
      }
      canary[key] = control ? "write-ok" : outcome[key];
    }
    for (const key of skipped) canary[key] = "granted";
    const echo = lines(await runSrt([...base, "/bin/echo", CONTROL_MARKER]));
    if (!echo.includes(CONTROL_MARKER)) refuse("echo control failed");

    const settingsDigest = plan.digest;
    const launchArgsDigest = claudeLaunchArgsDigest({ srtPath, claudePath, nodePath, nodeVersion, nodeSha256, settingsDigest,
      args: contained ? buildClaudeContainedArgs({ mode: contained.mode, role, model }) : buildClaudeStrictArgs({ role, model }) });
    const record = deepFreeze({
      schema: CLAUDE_WRITE_CONTAINMENT_SCHEMA, mechanism: CLAUDE_WRITE_MECHANISM, srtVersion, claudeVersion, srtPath, claudePath,
      nodePath, nodeVersion, nodeSha256, settingsDigest,
      // Additive (schema stays 2): when the trusted-path walk ran and how many components each pinned path held. In memory only, and
      // deliberately not part of the launch digest: the launch re-runs the walk instead of trusting this record.
      pathTrust: { checkedAt: new Date().toISOString(), components: { node: trust.trace.node, srt: trust.trace.srt, claude: trust.trace.claude } },
      root: plan.root, platform: deps.platform ?? process.platform,
      canary: { cwdWrite: canary.cwdWrite, home: canary.home, tmp: canary.tmp, parent: canary.parent, claudeConfig: canary.claudeConfig,
        ...(contained ? { claudeTemp: canary.claudeTemp, sibling: canary.sibling, scopedWrite: canary.scopedWrite } : {}), echoControl: canary.echoControl },
      // Additive (schema stays 2): the contained profile this receipt proved. Absent for a strict (Builder) receipt.
      ...(contained ? { containment: { mode: plan.mode, auxDir: plan.auxDir, scratchRoot: plan.scratchRoot } } : {}),
      at: new Date().toISOString(), launchArgsDigest
    });
    const evidence = Object.freeze({ verified: true, mechanism: CLAUDE_WRITE_MECHANISM, root: plan.root, claudeWriteContainment: record });
    receipts.set(evidence, { root: plan.root, at: Date.now(), launchArgsDigest, record });
    return evidence;
  } finally {
    const cleanup = await Promise.allSettled(paths.map(async (path) => remove(path)));
    settings?.cleanup();
    if (cleanup.some((result) => result.status === "rejected")) refuse("probe cleanup failed");
  }
}

// ---------------------------------------------------------------------------------------------------- admission and launch

// True only when the recorded profile (null for a strict receipt) is exactly the one the caller asks to launch.
function sameContainment(recorded, wanted, deps = {}) {
  if (!recorded && !wanted) return true;
  if (!recorded || !wanted || recorded.mode !== wanted.mode) return false;
  const rp = deps.realpathSync ?? canonicalDirectory;
  const same = (a, b) => { try { return (a ?? null) === null ? (b ?? null) === null : (b ?? null) !== null && rp(b) === a; } catch { return false; } };
  return same(recorded.auxDir, wanted.auxDir) && same(recorded.scratchRoot, wanted.scratchRoot);
}

/**
 * Unpersisted, single-use, cwd-bound and argv-bound evidence; JSON copies cannot admit. Returns the frozen versioned record
 * `claudeWriteContainment` on success, null otherwise (the receipt is spent either way).
 */
export function consumeClaudeWriteEvidence(evidence, cwd, { role = null, model = null, contained = null, ...deps } = {}) {
  const entry = evidence && typeof evidence === "object" && receipts.get(evidence);
  if (!entry) return null;
  receipts.delete(evidence);
  try {
    if (Date.now() - entry.at > RECEIPT_TTL_MS) return null;
    if ((deps.realpathSync ?? canonicalDirectory)(cwd) !== entry.root) return null;
    // A strict receipt never admits a contained launch and the reverse; a contained one is bound to its mode and directories.
    if (!sameContainment(entry.record.containment, contained, deps)) return null;
    const expected = claudeLaunchArgsDigest({
      srtPath: entry.record.srtPath, claudePath: entry.record.claudePath, nodePath: entry.record.nodePath, nodeVersion: entry.record.nodeVersion,
      nodeSha256: entry.record.nodeSha256, settingsDigest: entry.record.settingsDigest,
      args: contained ? buildClaudeContainedArgs({ mode: contained.mode, role, model }) : buildClaudeStrictArgs({ role, model })
    });
    if (expected !== entry.launchArgsDigest) return null;
    admittedRecords.set(entry.record, Date.now());
    return entry.record;
  } catch { return null; }
}

/**
 * The strict launch prefix (everything before the task): `<pinned node> <pinned srt script> --settings <file> -- <pinned claude> <strict
 * args>`. It refuses unless the record was returned by consumeClaudeWriteEvidence, the cwd and the argv are the ones the receipt bound,
 * the pinned node is still the executable the canary proved (same realpath, still an executable outside every write grant and not
 * world-writable, same sha256 re-hashed from the bytes at launch and never taken from a cache; the version follows from the bytes and is
 * not re-run here because this function is synchronous), and the freshly written settings are
 * byte-for-byte the profile that the canary proved. The caller runs `cleanup` after the child exits.
 */
export function prepareClaudeStrictLaunch({ cwd, role = null, model = null, admitted, contained = null, ...deps } = {}) {
  const admittedAt = admitted ? admittedRecords.get(admitted) : undefined;
  if (admittedAt === undefined) refuse("no admitted write-containment receipt for this launch");
  if (Date.now() - admittedAt > LAUNCH_TTL_MS) refuse("the admitted write-containment receipt expired; it must be fresh at launch");
  if (!sameContainment(admitted.containment, contained, deps)) refuse("the launch profile is not the one the receipt verified");
  const plan = contained ? buildClaudeContainedSettings({ cwd, ...contained, ...deps }) : buildClaudeSrtSettings({ cwd, ...deps });
  if (plan.root !== admitted.root || plan.digest !== admitted.settingsDigest) refuse("the launch does not match the verified profile");
  const args = contained ? buildClaudeContainedArgs({ mode: contained.mode, role, model }) : buildClaudeStrictArgs({ role, model });
  const { srtPath, claudePath, nodePath, nodeVersion, nodeSha256 } = admitted;
  if (claudeLaunchArgsDigest({ srtPath, claudePath, nodePath, nodeVersion, nodeSha256, settingsDigest: plan.digest, args }) !== admitted.launchArgsDigest) {
    refuse("the launch argv does not match the verified receipt");
  }
  // Re-check the three executables the canary proved: each must still resolve to the recorded realpath, lie outside every write grant
  // and still pass the trusted-path walk (a permission or ownership change after the canary refuses the launch).
  const rp = deps.realpathSync ?? canonicalDirectory;
  const grants = plan.writable;
  const trust = { fs: deps.pathTrust };
  for (const [name, recorded] of [["node", nodePath], ["srt", srtPath], ["claude", claudePath]]) {
    if (pinBinary(name, recorded, {}, rp, grants, trust) !== recorded) refuse(`the pinned ${name} no longer resolves to the verified executable`);
  }
  // Always from the bytes (never a cache): the node is still exec'd by path after this hash, a residual shared with the srt and claude pins.
  if (nodeSha256Of(nodePath, deps.hashFileSync) !== nodeSha256) refuse("the pinned node changed since the canary (sha256 mismatch)");
  const settings = materializeClaudeSrtSettings(plan, deps);
  return Object.freeze({
    command: nodePath, args: Object.freeze([srtPath, "--settings", settings.file, "--", claudePath, ...args]),
    cwd: plan.root, cleanup: settings.cleanup
  });
}

// ---------------------------------------------------------------------------------------------------- contained entry points

/** The canary of a contained profile (read-only or scratch-only). A mode is mandatory: omitting it never reaches the strict profile. */
export async function verifyClaudeContainedSandbox({ cwd, mode, auxDir, scratchRoot, role = null, model = null, ...deps } = {}) {
  assertContainedMode(mode);
  return verifyClaudeWriteSandbox({ cwd, role, model, contained: { mode, auxDir, ...(scratchRoot === undefined ? {} : { scratchRoot }) }, ...deps });
}
