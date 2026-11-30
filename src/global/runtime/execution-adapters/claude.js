import { createExecutionAdapter, parseNdjsonLine, buildPermissionsArgs } from "./create-execution-adapter.js";
import { assertReadOnlyExclusive, normalizePermissions } from "../run-permissions.js";
import { assertProviderEnv, buildProviderEnv } from "../provider-env.js";
import {
  isReadOnlyPermissions, verifyClaudeReadOnlySandbox, wrapWithWriteSandbox
} from "../readonly-containment.js";
import {
  ReviewExecError, assertBoundedProcessOk, runBoundedProcess
} from "../review/review-exec.js";
import { prepareClaudeStrictLaunch, verifyClaudeWriteSandbox } from "../claude-write-containment.js";
import { claudeLaunchBillingGate } from "../../intelligence/effective-model.js";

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

// Read-only tool surface: no Edit/Write/NotebookEdit/Bash/WebFetch. `--restricted`
// also drops code-running tools and ignores user/project settings files.
const READ_ONLY_TOOLS = "Read,Grep,Glob";
const READ_ONLY_DENIED_TOOLS = "Edit,Write,NotebookEdit,Bash";
// Claude Code rejects `-p --output-format stream-json` without `--verbose`.
const STREAM_ARGS = Object.freeze(["-p", "--output-format", "stream-json", "--verbose"]);

// `containmentDeps` is a test seam for the srt profile (home, Claude's runtime directory); production never passes it.
export function buildClaudeLaunch({
  task, cwd, model, permissions = [], env = process.env,
  requireVerifiedWriteContainment = false, role = null, admittedWrite = null, containmentDeps = {}
}) {
  // Billing (slice 1, correction batch L8), before every launch shape, on the identity the child would really run (an alias remapped by
  // the environment or the Claude settings, background and subagent models included): a model billing does not admit, or no explicit
  // model (the launch would inherit the host default, whose billing is unknown), is refused; nothing is built, so nothing can be spawned.
  const billing = claudeLaunchBillingGate({ model, env, cwd });
  if (billing) throw new Error(`Launch refused: ${billing.message} Nothing was launched.`);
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
    return { command: strict.command, args: [...strict.args, "--", task], cwd: strict.cwd, env: buildClaudeExecutionEnv(env), cleanup: strict.cleanup };
  }
  if (isReadOnlyPermissions(permissions)) {
    assertReadOnlyExclusive(permissions);
    const readOnlyArgs = [
      ...STREAM_ARGS,
      "--restricted", "--tools", READ_ONLY_TOOLS, "--disallowedTools", READ_ONLY_DENIED_TOOLS,
      "--permission-mode", "dontAsk", "--permission-prompts", "none", task
    ];
    if (model) readOnlyArgs.unshift("--model", model);
    return wrapWithWriteSandbox(
      { command: EXECUTABLE, args: readOnlyArgs, cwd, env: buildClaudeExecutionEnv(env) },
      { cwd }
    );
  }
  const unsafeArgs = buildPermissionsArgs(permissions);
  const permissionArgs = unsafeArgs.length > 0
    ? unsafeArgs
    : ["--permission-mode", "auto", "--permission-prompts", "none"];
  const args = [...(role ? ["--safe-mode"] : []), ...STREAM_ARGS, ...permissionArgs, task];
  if (model) args.unshift("--model", model);
  return { command: EXECUTABLE, args, cwd, env: buildClaudeExecutionEnv(env) };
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
    verifyAuth = verifyClaudeSubscriptionAuth, verifyReadOnlySandbox = verifyClaudeReadOnlySandbox,
    verifyWriteSandbox = verifyClaudeWriteSandbox
  } = context;
  // Containment first: a read-only run without verified write containment never reaches auth or launch.
  if (isReadOnlyPermissions(context.permissions)) await verifyReadOnlySandbox({ cwd: context.cwd });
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
