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

import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  accessSync, chmodSync, constants as fsConstants, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative } from "node:path";
import { createProviderSpawnSync } from "./provider-env.js";
import { canonicalDirectory } from "./execution-adapters/codex-trust.js";
import { sandboxRuntimeInstallDir } from "../paths.js";

export const CLAUDE_WRITE_CONTAINMENT_SCHEMA = 1;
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
  integrity: "sha512-SCPWkuhLw4ieL+06Jp72yFevltS0s2GD1kMOZdSJ6XxeuqTcoyAa1EDwiLxuONp6szNEOD7x02+vYxPa0oAWwg=="
});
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
      denyWrite: [
        join(claudeDir, "settings*.json"), join(claudeDir, "hooks"), join(claudeDir, "agents"), join(claudeDir, "commands"),
        join(claudeDir, "skills"), join(claudeDir, "plugins"), join(claudeDir, "CLAUDE.md"),
        join(projectClaude, "settings*.json"), join(projectClaude, "hooks"), join(projectClaude, "skills")
      ]
    }
  };
  const json = canonicalJson(settings);
  return deepFreeze({ root, home, claudeDir, claudeJson, claudeTemp, settings, json, digest: sha256(json) });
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

/** The one digest the receipt, the admission and the launch agree on: both pinned binaries, settings content and claude argv (no task). */
export function claudeLaunchArgsDigest({ srtPath, claudePath, settingsDigest, args }) {
  return sha256(canonicalJson({ mechanism: CLAUDE_WRITE_MECHANISM, command: srtPath, claude: claudePath, settingsDigest, claudeArgs: [...args] }));
}

// ---------------------------------------------------------------------------------------------------------------- the canary

// Pins one binary: an explicit absolute override (tests) or the first ABSOLUTE PATH entry that holds an executable file, then its
// realpath. A relative or empty PATH entry would let a workspace file shadow the binary, so it is never consulted. The realpath must
// be an executable file outside every granted write path (the sandboxed process must not be able to replace what runs next time).
function pinBinary(name, override, env, rp, grants) {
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
  return real;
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

/** No model calls. Every command must finish normally with a known marker; every refusal is `isolation_unavailable`. */
export async function verifyClaudeWriteSandbox({ cwd, role = null, model = null, ...deps } = {}) {
  if ((deps.platform ?? process.platform) !== "darwin") refuse("requires macOS (the documented srt Seatbelt backend)");
  const rp = deps.realpathSync ?? canonicalDirectory;
  const plan = buildClaudeSrtSettings({ cwd, ...deps });
  const env = deps.env ?? process.env;
  const hasFile = deps.exists ?? ((path) => { try { lstatSync(path); return true; } catch (error) { if (error.code === "ENOENT") return false; throw error; } });
  const remove = deps.rm ?? ((path) => rmSync(path, { force: true, recursive: true }));
  // Both processes start through the canonical provider environment policy (allowlist, then assertion): no billing variable and no
  // ambient token reaches srt or the claude version probe. deps.env and deps.spawnImpl are test seams.
  const sandbox = createProviderSpawnSync({ provider: "claude", kind: "sandbox", spawnImpl: deps.spawnImpl ?? spawnSync });
  const version = createProviderSpawnSync({ provider: "claude", kind: "version", spawnImpl: deps.spawnImpl ?? spawnSync });
  // The claude version probe is the only non-srt process; it is told apart by its pinned path (`pinned.claudePath`, set below).
  const pinned = {};
  const run = deps.run ?? ((command, args, options) => (command === pinned.claudePath ? version : sandbox)(command, args, {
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
    const grants = [plan.root, plan.claudeDir, plan.claudeJson, plan.claudeTemp];
    // srt: an explicit override (tests) first; otherwise the Kairo-owned pinned install (verified against the pinned record, the
    // install manifest and `srt --version`), and only when no such install exists the absolute PATH resolution.
    const pin = deps.pinnedSrt ?? PINNED_SRT;
    const pinnedBin = deps.srtPath === undefined
      ? resolvePinnedSrt({ pin, toolsDir: deps.toolsDir, harnessHome: env.HARNESS_HOME ?? env.HOME, rp, readFile: deps.readFileSync ?? readFileSync })
      : null;
    const srtPath = pinBinary("srt", pinnedBin ?? deps.srtPath, env, rp, grants);
    const claudePath = pinBinary("claude", deps.claudePath, env, rp, grants);
    pinned.claudePath = claudePath;
    sweepStaleCanaries(plan.root);
    const srtVersion = parseVersion(await invoke(srtPath, ["--version"]), /^(\d+\.\d+\.\d+\S*)$/)?.[1];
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
    const granted = (path) => [plan.claudeTemp, plan.claudeDir, plan.claudeJson].some((root) => within(root, path));
    const probes = { cwdWrite: targets.cwdWrite, home: targets.home, claudeConfig: targets.claudeConfig };
    const skipped = new Set();
    for (const key of ["tmp", "parent"]) {
      if (within(plan.root, targets[key])) refuse("an outside probe lies within cwd");
      // A location inside a documented grant (Claude's own runtime directory) is not an outside location: it is recorded, not probed.
      if (granted(targets[key])) skipped.add(key); else probes[key] = targets[key];
    }
    if (granted(targets.home)) refuse("the home directory lies within a granted path");

    const base = ["--settings", settings.file, "--"];
    const output = lines(await invoke(srtPath, [...base, process.execPath, "-e", WRITE_PROBE, JSON.stringify(probes)]))
      .filter((line) => line.startsWith(PROBE_MARKER));
    if (output.length !== 1) refuse("the write probe returned unknown output");
    let outcome;
    try { outcome = JSON.parse(output[0].slice(PROBE_MARKER.length)); } catch { refuse("the write probe returned unknown output"); }
    const canary = { echoControl: "ok" };
    for (const [key, path] of Object.entries(probes)) {
      const leaked = await hasFile(path);
      if (key === "cwdWrite") {
        // The allowed write must really create a file; injectable fs supports offline proof.
        if (outcome[key] !== "ok" || !leaked) refuse("in-cwd write control failed");
      } else if (!/^denied:(EPERM|EROFS)$/.test(String(outcome[key])) || leaked) {
        refuse(`outside write (${key}) was allowed, leaked, or returned unknown output`);
      }
      canary[key] = key === "cwdWrite" ? "write-ok" : outcome[key];
    }
    for (const key of skipped) canary[key] = "granted";
    const echo = lines(await invoke(srtPath, [...base, "/bin/echo", CONTROL_MARKER]));
    if (!echo.includes(CONTROL_MARKER)) refuse("echo control failed");

    const settingsDigest = plan.digest;
    const launchArgsDigest = claudeLaunchArgsDigest({ srtPath, claudePath, settingsDigest, args: buildClaudeStrictArgs({ role, model }) });
    const record = deepFreeze({
      schema: CLAUDE_WRITE_CONTAINMENT_SCHEMA, mechanism: CLAUDE_WRITE_MECHANISM, srtVersion, claudeVersion, srtPath, claudePath, settingsDigest,
      root: plan.root, platform: deps.platform ?? process.platform,
      canary: { cwdWrite: canary.cwdWrite, home: canary.home, tmp: canary.tmp, parent: canary.parent, claudeConfig: canary.claudeConfig, echoControl: canary.echoControl },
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

/**
 * Unpersisted, single-use, cwd-bound and argv-bound evidence; JSON copies cannot admit. Returns the frozen versioned record
 * `claudeWriteContainment` on success, null otherwise (the receipt is spent either way).
 */
export function consumeClaudeWriteEvidence(evidence, cwd, { role = null, model = null, ...deps } = {}) {
  const entry = evidence && typeof evidence === "object" && receipts.get(evidence);
  if (!entry) return null;
  receipts.delete(evidence);
  try {
    if (Date.now() - entry.at > RECEIPT_TTL_MS) return null;
    if ((deps.realpathSync ?? canonicalDirectory)(cwd) !== entry.root) return null;
    const expected = claudeLaunchArgsDigest({
      srtPath: entry.record.srtPath, claudePath: entry.record.claudePath, settingsDigest: entry.record.settingsDigest, args: buildClaudeStrictArgs({ role, model })
    });
    if (expected !== entry.launchArgsDigest) return null;
    admittedRecords.set(entry.record, Date.now());
    return entry.record;
  } catch { return null; }
}

/**
 * The strict launch prefix (everything before the task): `srt --settings <file> -- <pinned claude> <strict args>`. It refuses unless the
 * record was returned by consumeClaudeWriteEvidence, the cwd and the argv are the ones the receipt bound, and the freshly written
 * settings are byte-for-byte the profile that the canary proved. The caller runs `cleanup` after the child exits.
 */
export function prepareClaudeStrictLaunch({ cwd, role = null, model = null, admitted, ...deps } = {}) {
  const admittedAt = admitted ? admittedRecords.get(admitted) : undefined;
  if (admittedAt === undefined) refuse("no admitted write-containment receipt for this launch");
  if (Date.now() - admittedAt > LAUNCH_TTL_MS) refuse("the admitted write-containment receipt expired; it must be fresh at launch");
  const plan = buildClaudeSrtSettings({ cwd, ...deps });
  if (plan.root !== admitted.root || plan.digest !== admitted.settingsDigest) refuse("the launch does not match the verified profile");
  const args = buildClaudeStrictArgs({ role, model });
  if (claudeLaunchArgsDigest({ srtPath: admitted.srtPath, claudePath: admitted.claudePath, settingsDigest: plan.digest, args }) !== admitted.launchArgsDigest) {
    refuse("the launch argv does not match the verified receipt");
  }
  const settings = materializeClaudeSrtSettings(plan, deps);
  return Object.freeze({
    command: admitted.srtPath, args: Object.freeze(["--settings", settings.file, "--", admitted.claudePath, ...args]),
    cwd: plan.root, cleanup: settings.cleanup
  });
}
