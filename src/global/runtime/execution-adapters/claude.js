import { createExecutionAdapter, parseNdjsonLine, buildPermissionsArgs } from "./create-execution-adapter.js";
import { assertReadOnlyExclusive, normalizePermissions } from "../run-permissions.js";
import { assertProviderEnv, buildProviderEnv } from "../provider-env.js";
import {
  ReadOnlyIsolationError, isReadOnlyPermissions
} from "../readonly-containment.js";
import {
  ReviewExecError, assertBoundedProcessOk, runBoundedProcess
} from "../review/review-exec.js";
import {
  CONTAINED_READ_ONLY_DENIED_TOOLS, CONTAINED_READ_ONLY_TOOLS, prepareClaudeStrictLaunch, verifyClaudeContainedSandbox, verifyClaudeWriteSandbox
} from "../claude-write-containment.js";
import { claudeLaunchBillingGate } from "../../intelligence/effective-model.js";
import { isolatedHostScope, writeFileInScope } from "../../team/isolated-scope.js";
import { lstatSync, readFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

const EXECUTABLE = "claude";
const AUTH_TIMEOUT_MS = 10_000;
const AUTH_OUTPUT_LIMIT = 16_384;
const SUBSCRIPTION_TYPE = /^(?:pro|max|team|enterprise)(?:[-_ ].*)?$/i;

export const CLAUDE_AUTH_ERRORS = Object.freeze({
  SUBSCRIPTION_REQUIRED: "claude_subscription_required",
  INVALID_STATUS: "claude_auth_status_invalid"
});

// The environment of every Claude process comes from the canonical provider environment policy (provider-env.js): subscription
// login only, so no API key, token, base URL or cloud-routing variable survives, while HOME, PATH, proxies, certificates, XDG_*
// and CLAUDE_CONFIG_DIR do. CLAUDE_CODE_OAUTH_TOKEN (a secret) is kept only for exec, auth-status, usage and probe, never for
// version, models, login-status or sandbox. The final assertion also runs at the process boundary (createProviderSpawn).
function buildClaudeEnv(sourceEnv, kind) {
  const env = buildProviderEnv({ provider: "claude", kind, sourceEnv });
  assertProviderEnv({ provider: "claude", kind, env });
  return env;
}

export function buildClaudeExecutionEnv(sourceEnv = process.env) {
  return buildClaudeEnv(sourceEnv, "exec");
}

export async function verifyClaudeSubscriptionAuth({
  env = process.env, runProcess = runBoundedProcess
} = {}) {
  const result = await runProcess({
    command: EXECUTABLE,
    args: ["auth", "status"],
    // provider and kind select the environment policy applied at the spawn itself (review-exec launch boundary).
    provider: "claude",
    kind: "auth-status",
    env: buildClaudeEnv(env, "auth-status"),
    stdin: null,
    timeoutMs: AUTH_TIMEOUT_MS,
    stdoutLimit: AUTH_OUTPUT_LIMIT,
    stderrLimit: AUTH_OUTPUT_LIMIT
  });
  assertBoundedProcessOk(result);
  let status;
  try { status = JSON.parse(String(result.stdout ?? "").trim()); }
  catch {
    throw new ReviewExecError("Claude auth status did not return valid JSON.", {
      code: CLAUDE_AUTH_ERRORS.INVALID_STATUS
    });
  }
  if (status?.loggedIn !== true || status?.authMethod !== "claude.ai"
    || status?.apiProvider !== "firstParty" || !SUBSCRIPTION_TYPE.test(status?.subscriptionType ?? "")) {
    throw new ReviewExecError(
      "Claude execution requires a first-party claude.ai Pro, Max, Team, or Enterprise subscription.",
      { code: CLAUDE_AUTH_ERRORS.SUBSCRIPTION_REQUIRED }
    );
  }
  // In-memory only: the caller hashes it (account-fingerprint.js) before any
  // persistence. null when `claude auth status` exposes no stable identity.
  const parts = ["email", "orgId", "organizationId", "accountUuid", "userId"]
    .map((key) => (typeof status?.[key] === "string" ? status[key].trim() : ""))
    .filter(Boolean);
  return {
    mode: "subscription",
    subscriptionType: status.subscriptionType,
    accountIdentifier: parts.length > 0 ? parts.join("|") : null
  };
}

// ---- Host isolation of a candidate-launched child (03A launch 1, A1) ----
// Only inside an isolated Kairo home that `kairo team admission activate-isolated` marked (team/isolated-scope.js isolatedHostScope:
// HARNESS_HOME set, not the real home or the real ~/.harness, outside the real home, owned by this user, not shared, marker bound to it)
// a Claude child is started apart from the host configuration (a marked home that is no longer valid refuses the launch):
//   - `--setting-sources project,local` leaves out the user settings (~/.claude/settings.json: its hooks, status line and enabledPlugins,
//     among them the installed kairo-router plugin);
//   - `--settings {"disableAllHooks":true}` turns off every hook any remaining source declares (flag settings take precedence over
//     project and local settings);
//   - `--strict-mcp-config` loads no MCP server (none is passed with --mcp-config);
//   - the child keeps HARNESS_HOME (provider-env.js keeps it for claude), so anything Kairo-shaped in the child reads the isolated home,
//     where no managed runtime is installed (the kairo-router managed binding then runs nothing and never falls back to a PATH kairo);
//   - PATH starts with <isolated home>/.harness/candidate-bin, whose only file is a `kairo` shim that runs THIS checkout's bin/kairo.js with
//     the running node: a `kairo` the child runs resolves to the candidate, never to an installed runtime (~/.local/bin/kairo).
// The flags are built from the official CLI reference; whether the installed Claude CLI honors them is proven only by a real launch, which
// 03A launch 1 does not run (recorded as pending in odd/tasks/runtime-stage-03.md). The strict write shape keeps its receipt-bound argv and
// gets the environment part only. Auth is untouched: HOME, CLAUDE_CONFIG_DIR and the keychain session stay as provider-env.js keeps them;
// nothing is copied. In a home that is not marked isolated the launch is byte-for-byte what it was.
export const CANDIDATE_KAIRO_CLI = fileURLToPath(new URL("../../../../bin/kairo.js", import.meta.url));
export const ISOLATED_CLAUDE_SETTINGS = Object.freeze({ disableAllHooks: true });
export const ISOLATED_CLAUDE_ARGS = Object.freeze(["--setting-sources", "project,local", "--settings", JSON.stringify(ISOLATED_CLAUDE_SETTINGS), "--strict-mcp-config"]);
export const CANDIDATE_BIN_DIR = "candidate-bin";

const shellQuoted = (path) => {
  if (path.includes("'") || /[\r\n]/.test(path)) throw new Error(`Launch refused: the candidate shim cannot quote ${JSON.stringify(path)}. Nothing was launched.`);
  return `'${path}'`;
};

/**
 * Writes (or keeps) the candidate `kairo` shim inside the isolated home and returns its directory. Never writes outside scope.harnessDir:
 * the write goes through writeFileInScope (plain directories only, no symlink or hard link target, temp file then rename, mode 0700 set on
 * the descriptor), so a link planted in the home is refused instead of followed.
 */
export function ensureCandidateShim(scope, { nodePath = process.execPath, cli = CANDIDATE_KAIRO_CLI } = {}) {
  const dir = join(scope.harnessDir, CANDIDATE_BIN_DIR);
  const shim = join(dir, "kairo");
  const content = `#!/bin/sh\n# Kairo candidate runtime for an isolated home (A1): a kairo run by a child resolves here, never to an installed runtime.\nexec ${shellQuoted(nodePath)} ${shellQuoted(cli)} "$@"\n`;
  // Kept as is only when its directory is a plain directory and it is already the plain, single-link file with all permission bits 0700
  // and this content; anything else (a linked directory, other mode bits) goes through the checked write.
  let keep = false;
  try {
    const dirInfo = lstatSync(dir);
    const info = lstatSync(shim);
    keep = dirInfo.isDirectory() && !dirInfo.isSymbolicLink() && info.isFile() && !info.isSymbolicLink() && info.nlink === 1 && (info.mode & 0o7777) === 0o700 && readFileSync(shim, "utf8") === content;
  } catch { keep = false; }
  if (!keep) writeFileInScope(scope, shim, content, 0o700);
  return dir;
}

/**
 * The isolation of one launch, or null in a home not marked isolated (the launch is then unchanged). A marked home whose scope is no longer
 * valid throws (IsolatedScopeError): the launch is refused, never started unisolated.
 */
export function claudeHostIsolation(env = process.env, deps = {}) {
  const scope = (deps.isolatedHostScope ?? isolatedHostScope)({ env, ...(deps.scopeOptions ?? {}) });
  if (!scope) return null;
  return { scope, args: [...ISOLATED_CLAUDE_ARGS], shimDir: ensureCandidateShim(scope, deps.shim) };
}

function isolatedEnv(childEnv, isolation) {
  if (!isolation) return childEnv;
  return { ...childEnv, PATH: [isolation.shimDir, ...(childEnv.PATH ? [childEnv.PATH] : [])].join(delimiter) };
}

// Read-only tool surface: no Edit/Write/NotebookEdit/Bash/WebFetch. `--restricted`
// also drops code-running tools and ignores user/project settings files.
const READ_ONLY_REFUSAL = "Read-only Claude launches need the contained srt profile (deny-by-default writes); the allow-default sandbox-exec profile was retired. Run it through `kairo team exec`.";
// Claude Code rejects `-p --output-format stream-json` without `--verbose`.
const STREAM_ARGS = Object.freeze(["-p", "--output-format", "stream-json", "--verbose"]);

// `containmentDeps` is a test seam for the srt profile (home, Claude's runtime directory); production never passes it.
// `contained` ({ mode: "read-only" | "scratch-only", auxDir, scratchRoot? }) is the contained launch of `kairo team exec` for a role that
// must not write the project: the whole Claude process runs under srt with deny-by-default writes (claude-write-containment.js), its
// TMPDIR is the execution-private auxiliary directory, and only the receipt the admission returned for exactly this profile can build it.
export function buildClaudeLaunch({
  task, cwd, model, permissions = [], env = process.env,
  requireVerifiedWriteContainment = false, role = null, admittedWrite = null, containmentDeps = {}, isolationDeps = {}, contained = null
}) {
  // Host isolation (A1): decided once from the launch environment; null outside a valid isolated Kairo home.
  const isolation = claudeHostIsolation(env, isolationDeps);
  const isolationArgs = isolation && !requireVerifiedWriteContainment && !contained ? isolation.args : [];
  // Billing (slice 1, correction batch L8), before every launch shape, on the identity the child would really run (an alias remapped by
  // the environment or the Claude settings, background and subagent models included): a model billing does not admit, or no explicit
  // model (the launch would inherit the host default, whose billing is unknown), is refused; nothing is built, so nothing can be spawned.
  const billing = claudeLaunchBillingGate({ model, env, cwd, ...(isolationArgs.length ? { settingsFlag: isolationArgs[isolationArgs.indexOf("--settings") + 1] } : {}) });
  if (billing) throw new Error(`Launch refused: ${billing.message} Nothing was launched.`);
  if (contained) {
    // Contained launch (read-only or scratch-only role). Never the allow-default sandbox-exec profile: srt, deny-by-default writes, receipt
    // bound to this exact profile. A bypass permission can never ride on it and the absence of Bash is not what contains it.
    if (requireVerifiedWriteContainment || normalizePermissions(permissions).some((p) => ["force", "yolo"].includes(p))) {
      throw new Error("Contained Claude launches forbid bypass permissions and the strict write floor.");
    }
    const prepared = prepareClaudeStrictLaunch({ cwd, role, model, admitted: admittedWrite, contained, ...containmentDeps });
    const childEnv = { ...buildClaudeExecutionEnv(env), TMPDIR: contained.auxDir };
    return { command: prepared.command, args: [...prepared.args, "--", task], cwd: prepared.cwd, env: isolatedEnv(childEnv, isolation), cleanup: prepared.cleanup };
  }
  if (requireVerifiedWriteContainment) {
    // Strict write launch: the whole Claude process runs under srt (claude-write-containment.js). Only the record that the admission
    // gate returned for this exact cwd and argv (role tool set, model) can build it; the task text is the one thing the receipt
    // does not bind. The launch carries `cleanup` for the per-run settings file; the supervisor calls it when the child is done.
    if (normalizePermissions(permissions).some((p) => ["force", "yolo", "read-only"].includes(p))) {
      throw new Error("Strict Claude writes forbid bypass and read-only permissions.");
    }
    const strict = prepareClaudeStrictLaunch({ cwd, role, model, admitted: admittedWrite, ...containmentDeps });
    // `--` ends option parsing so a task text that starts with `--` can never be read as a Claude flag. This is the commander-style
    // terminator; its live behavior with claude is verified only by the future authorized canary, and if claude did not honor it the
    // failure would be visible (a run that errors out), never unsafe: the strict flags precede it and the srt profile confines the process.
    return { command: strict.command, args: [...strict.args, "--", task], cwd: strict.cwd, env: isolatedEnv(buildClaudeExecutionEnv(env), isolation), cleanup: strict.cleanup };
  }
  if (isReadOnlyPermissions(permissions)) {
    // The allow-default sandbox-exec profile is retired: a read-only Claude launch that carries no contained profile is refused, never run with
    // general write access to the home or to another host's configuration.
    assertReadOnlyExclusive(permissions);
    throw new ReadOnlyIsolationError(READ_ONLY_REFUSAL, { details: { reason: "read_only_needs_contained_profile" } });
  }
  const unsafeArgs = buildPermissionsArgs(permissions);
  const permissionArgs = unsafeArgs.length > 0
    ? unsafeArgs
    : ["--permission-mode", "auto", "--permission-prompts", "none"];
  const args = [...(role ? ["--safe-mode"] : []), ...STREAM_ARGS, ...isolationArgs, ...permissionArgs, task];
  if (model) args.unshift("--model", model);
  return { command: EXECUTABLE, args, cwd, env: isolatedEnv(buildClaudeExecutionEnv(env), isolation) };
}

function parseClaudeEventLine(line) {
  const parsed = parseNdjsonLine(line);
  if (!parsed || typeof parsed !== "object") return null;
  if (parsed.type === "tool_use" || parsed.type === "tool_call") {
    return { type: "tool_call", tool_name: parsed.name ?? parsed.tool ?? "unknown", status: parsed.status ?? "started" };
  }
  // The terminal `result` line carries both the final text and `usage`; it must
  // stay a result event (summary source) rather than collapse into usage.
  if (parsed.type === "result") return parsed;
  if (parsed.type === "usage" || parsed.usage) {
    const usage = parsed.usage ?? parsed;
    const cacheRead = usage.cache_read_input_tokens ?? null;
    const cacheWrite = usage.cache_creation_input_tokens ?? null;
    const input = usage.input_tokens ?? usage.input ?? null;
    return {
      type: "usage",
      // input_tokens excludes cache reads and writes; count them as input.
      inputTokens: input == null ? null : input + (cacheRead ?? 0) + (cacheWrite ?? 0),
      cacheReadTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
      outputTokens: usage.output_tokens ?? usage.output ?? null,
      totalTokens: usage.total_tokens ?? usage.total ?? null,
      cost: usage.cost ?? null
    };
  }
  return parsed;
}

function checkClaudeLaunchEvent(event, launch) {
  if (event?.type !== "system" || event.subtype !== "init"
    || typeof event.permissionMode !== "string") return null;
  const modeIndex = launch.args.indexOf("--permission-mode");
  if (modeIndex === -1) return null;
  const requested = launch.args[modeIndex + 1];
  if (!requested || event.permissionMode === requested) return null;
  const modelIndex = launch.args.indexOf("--model");
  const model = event.model ?? (modelIndex === -1 ? null : launch.args[modelIndex + 1]) ?? "unknown";
  const suggestion = requested === "auto"
    ? "Use a model that supports it (e.g. Sonnet or Opus)."
    : "Use a model that supports the requested permission mode.";
  return `Claude started in permission mode "${event.permissionMode}" instead of "${requested}"; model ${model} did not honor the requested mode. ${suggestion}`;
}

export async function preflightClaude(context = {}) {
  const {
    verifyAuth = verifyClaudeSubscriptionAuth,
    verifyWriteSandbox = verifyClaudeWriteSandbox, verifyContainedSandbox = verifyClaudeContainedSandbox
  } = context;
  // A contained profile (read-only or scratch-only under `kairo team exec`) is proven by the srt canary of exactly that profile; a refused
  // canary never reaches auth. There is no other read-only profile: the allow-default sandbox-exec one was retired.
  if (context.contained) {
    const writeContainment = await verifyContainedSandbox({ cwd: context.cwd, ...context.contained, role: context.role ?? null, model: context.model ?? null });
    return { ...(await verifyAuth()), writeContainment };
  }
  // A read-only run with no contained profile never reaches auth or launch (the sandbox-exec profile is retired).
  if (isReadOnlyPermissions(context.permissions)) throw new ReadOnlyIsolationError(READ_ONLY_REFUSAL, { details: { reason: "read_only_needs_contained_profile" } });
  // A write-capable run under the strict floor needs the srt canary. It runs before auth (a refused canary never contacts
  // Anthropic) and its receipt stays valid long enough to cover the auth status that follows.
  if (context.requireVerifiedWriteContainment && !isReadOnlyPermissions(context.permissions)) {
    const writeContainment = await verifyWriteSandbox({ cwd: context.cwd, role: context.role ?? null, model: context.model ?? null });
    return { ...(await verifyAuth()), writeContainment };
  }
  return verifyAuth();
}

export default createExecutionAdapter({
  id: "claude",
  label: "Claude Code",
  executable: EXECUTABLE,
  capabilities: {
    structuredEvents: true, tokens: true, diff: false, cancel: true, transcript: true,
    permissionModes: ["safe", "force", "yolo"]
  },
  buildLaunch: buildClaudeLaunch,
  parseEventLine: parseClaudeEventLine,
  checkLaunchEvent: checkClaudeLaunchEvent,
  preflight: preflightClaude
});

/**
 * Models the Claude process reported about itself in its stream-json output, in order of first appearance: the `system/init` event's
 * `model` and each `assistant` message's `message.model`. Client-reported, never an attestation of the served model; other lines are ignored.
 */
export function claudeReportedModels(stdout) {
  const ids = [];
  for (const line of String(stdout ?? "").split("\n")) {
    const event = parseNdjsonLine(line);
    if (!event || typeof event !== "object") continue;
    const id = event.type === "system" && event.subtype === "init" ? event.model : event.type === "assistant" ? event.message?.model : null;
    if (typeof id === "string" && id.trim() && id.length <= 200 && !ids.includes(id.trim())) ids.push(id.trim());
  }
  return ids;
}
