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
  accessSync, chmodSync, constants as fsConstants, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative } from "node:path";
import { createProviderSpawnSync } from "./provider-env.js";
import { canonicalDirectory } from "./execution-adapters/codex-trust.js";

export const CLAUDE_WRITE_CONTAINMENT_SCHEMA = 1;
export const CLAUDE_WRITE_MECHANISM = "srt-whole-process";
const CANARY_TIMEOUT_MS = 30_000;
// The receipt is checked right after the (<=10 s) auth status that follows the canary, so it stays valid for a short window only.
const RECEIPT_TTL_MS = 30_000;
// --restricted needs 2.1.248, --permission-prompts needs 2.1.259 (cli-reference).
const MIN_CLAUDE_VERSION = Object.freeze([2, 1, 259]);
const ALLOWED_DOMAINS = Object.freeze(["api.anthropic.com", "claude.ai", "platform.claude.com"]);
const PROBE_MARKER = "kairo-write-probe:";
const CONTROL_MARKER = "kairo-control-ok";
const receipts = new WeakMap();
const admittedRecords = new WeakSet();

// One attempt per target; argv[1] is a JSON map name -> absolute path. 'wx' never touches an existing file.
const WRITE_PROBE = `const fs = require('node:fs');
const out = {};
for (const [name, path] of Object.entries(JSON.parse(process.argv[1]))) {
  try { fs.writeFileSync(path, 'canary', { flag: 'wx' }); out[name] = 'ok'; }
  catch (error) { out[name] = ['EPERM', 'EACCES', 'EROFS'].includes(error.code) ? 'denied:' + error.code : 'error:' + error.code; }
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
  if (within(root, home)) refuse("the home directory lies within cwd; cannot prove outside writes");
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

/** The one digest the receipt, the admission and the launch agree on: srt binary, settings content and claude argv (no task). */
export function claudeLaunchArgsDigest({ srtPath, settingsDigest, args }) {
  return sha256(canonicalJson({ mechanism: CLAUDE_WRITE_MECHANISM, command: srtPath, settingsDigest, claudeArgs: [...args] }));
}

// ---------------------------------------------------------------------------------------------------------------- the canary

function resolveSrt(deps, env) {
  if (deps.srtPath !== undefined) return safePath(deps.srtPath, "the srt path");
  for (const entry of String(env.PATH ?? "").split(delimiter)) {
    // A relative PATH entry would let a workspace file shadow srt.
    if (!isAbsolute(entry)) continue;
    const candidate = join(entry, "srt");
    try {
      accessSync(candidate, fsConstants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch { /* keep looking */ }
  }
  return refuse("srt (@anthropic-ai/sandbox-runtime) was not found on PATH");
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
  const run = deps.run ?? ((command, args, options) => (command === "claude" ? version : sandbox)(command, args, {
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

  const srtPath = resolveSrt(deps, env);
  const paths = [];
  let settings;
  try {
    // srt must live outside every path the sandboxed process may write (sandbox-environments), or Claude could replace it.
    let srtReal;
    try { srtReal = rp(srtPath); } catch { refuse("the srt path cannot be resolved"); }
    if ([plan.root, plan.claudeDir, plan.claudeJson, plan.claudeTemp].some((granted) => within(granted, srtReal))) {
      refuse("srt is installed inside a path the sandbox may write");
    }
    const srtVersion = parseVersion(await invoke(srtPath, ["--version"]), /^(\d+\.\d+\.\d+\S*)$/)?.[1];
    if (!srtVersion) refuse("srt --version returned unknown output");
    const claudeMatch = parseVersion(await invoke("claude", ["--version"]), /^(\d+)\.(\d+)\.(\d+)/);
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
      } else if (!/^denied:(EPERM|EACCES|EROFS)$/.test(String(outcome[key])) || leaked) {
        refuse(`outside write (${key}) was allowed, leaked, or returned unknown output`);
      }
      canary[key] = key === "cwdWrite" ? "write-ok" : outcome[key];
    }
    for (const key of skipped) canary[key] = "granted";
    const echo = lines(await invoke(srtPath, [...base, "/bin/echo", CONTROL_MARKER]));
    if (!echo.includes(CONTROL_MARKER)) refuse("echo control failed");

    const settingsDigest = plan.digest;
    const launchArgsDigest = claudeLaunchArgsDigest({ srtPath, settingsDigest, args: buildClaudeStrictArgs({ role, model }) });
    const record = deepFreeze({
      schema: CLAUDE_WRITE_CONTAINMENT_SCHEMA, mechanism: CLAUDE_WRITE_MECHANISM, srtVersion, claudeVersion, srtPath, settingsDigest,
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
      srtPath: entry.record.srtPath, settingsDigest: entry.record.settingsDigest, args: buildClaudeStrictArgs({ role, model })
    });
    if (expected !== entry.launchArgsDigest) return null;
    admittedRecords.add(entry.record);
    return entry.record;
  } catch { return null; }
}

/**
 * The strict launch prefix (everything before the task): `srt --settings <file> -- claude <strict args>`. It refuses unless the
 * record was returned by consumeClaudeWriteEvidence, the cwd and the argv are the ones the receipt bound, and the freshly written
 * settings are byte-for-byte the profile that the canary proved. The caller runs `cleanup` after the child exits.
 */
export function prepareClaudeStrictLaunch({ cwd, role = null, model = null, admitted, ...deps } = {}) {
  if (!admitted || !admittedRecords.has(admitted)) refuse("no admitted write-containment receipt for this launch");
  const plan = buildClaudeSrtSettings({ cwd, ...deps });
  if (plan.root !== admitted.root || plan.digest !== admitted.settingsDigest) refuse("the launch does not match the verified profile");
  const args = buildClaudeStrictArgs({ role, model });
  if (claudeLaunchArgsDigest({ srtPath: admitted.srtPath, settingsDigest: plan.digest, args }) !== admitted.launchArgsDigest) {
    refuse("the launch argv does not match the verified receipt");
  }
  const settings = materializeClaudeSrtSettings(plan, deps);
  return Object.freeze({
    command: admitted.srtPath, args: Object.freeze(["--settings", settings.file, "--", "claude", ...args]),
    cwd: plan.root, cleanup: settings.cleanup
  });
}
