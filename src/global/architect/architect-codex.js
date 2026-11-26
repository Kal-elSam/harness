import {
  ReviewExecError,
  assertBoundedProcessOk,
  runBoundedProcess
} from "../runtime/review/review-exec.js";
import { buildProviderEnv } from "../runtime/provider-env.js";
import { codexLaunchBilling } from "../intelligence/effective-model.js";

export const ARCHITECT_CODEX_ERRORS = Object.freeze({
  INVALID_JSONL: "invalid_jsonl",
  MISSING_PLAN: "missing_plan",
  STREAM_ERROR: "stream_error",
  SUBSCRIPTION_AUTH_REQUIRED: "subscription_auth_required"
});

const AUTH_TIMEOUT_MS = 10_000;
const AUTH_OUTPUT_LIMIT = 8_192;
// Short on purpose: it gates every Codex launch, and an unanswered status command is treated as unknown, not as a refusal.
const LOGIN_STATUS_TIMEOUT_MS = 5_000;

export function buildArchitectCodexArgs({ cwd, model = null } = {}) {
  if (typeof cwd !== "string" || !cwd) throw new Error("Architect requires cwd.");
  const args = [
    "--ask-for-approval", "never",
    "exec", "--json", "--ephemeral", "--ignore-user-config",
    "--sandbox", "read-only", "-C", cwd,
    "-c", "shell_environment_policy.inherit=none"
  ];
  if (model) args.push("-m", String(model));
  args.push("-");
  return args;
}

export function buildArchitectPrompt(task, { contextPack = null } = {}) {
  return [
    "You are the architecture planner for this repository.",
    "Use the bounded Kairo context pack below as primary evidence.",
    "Do not broadly scan the repository. Inspect additional files only when the context pack identifies a concrete gap required to plan safely.",
    "Honor all AGENTS.md and governance instructions included in the context pack.",
    "Do not modify files, run destructive commands, or implement code.",
    "Return a concise implementation plan in Markdown with: Goal, Verified context, Design, Files, Tests, Risks, and Acceptance criteria.",
    "Challenge unsupported assumptions and identify any blocking unknowns.",
    "",
    "TASK",
    String(task).trim(),
    "",
    "BOUNDED KAIRO CONTEXT PACK",
    contextPack?.systemPrompt ?? "No context pack was available; state this limitation in Verified context."
  ].join("\n");
}

export function buildArchitectCodexEnv(sourceEnv = process.env, kind = "exec") {
  // M1 is subscription-only. Never let an ambient API key or alternate paid
  // endpoint turn subscription exhaustion into PAYG: the canonical codex policy (provider-env.js) owns the allowlist.
  return buildProviderEnv({ provider: "codex", kind, sourceEnv });
}

export async function verifyCodexSubscriptionAuth({
  env = process.env, runProcess = runBoundedProcess
} = {}) {
  const result = await runProcess({
    command: "codex",
    args: ["login", "status"],
    env: buildArchitectCodexEnv(env, "login-status"),
    provider: "codex", kind: "login-status",
    stdin: null,
    timeoutMs: AUTH_TIMEOUT_MS,
    stdoutLimit: AUTH_OUTPUT_LIMIT,
    stderrLimit: AUTH_OUTPUT_LIMIT
  });
  assertBoundedProcessOk(result);
  const evidence = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  if (!/(?:^|\n)Logged in using ChatGPT\r?(?:\n|$)/.test(evidence)) {
    throw new ReviewExecError(
      "Codex must be logged in using ChatGPT subscription auth; API-key and unknown auth modes are refused.",
      { code: ARCHITECT_CODEX_ERRORS.SUBSCRIPTION_AUTH_REQUIRED }
    );
  }
  return { mode: "chatgpt" };
}

/**
 * Classify `codex login status` run with the scrubbed child environment, without refusing on uncertainty. The provider owns where its
 * session lives (auth file or OS keychain), so this asks it instead of reading files. Never returns or logs process output.
 * Resolves { state } where state is chatgpt | api_key | not_logged_in | unknown; a missing binary, a failure, a timeout, an overflow or
 * unrecognized text are all unknown (the caller decides what unknown means).
 */
export async function classifyCodexLoginStatus({
  env = process.env, cwd, runProcess = runBoundedProcess, timeoutMs = LOGIN_STATUS_TIMEOUT_MS
} = {}) {
  let result;
  try {
    result = await runProcess({
      command: "codex", args: ["login", "status"], cwd, env: buildArchitectCodexEnv(env, "login-status"), provider: "codex", kind: "login-status", stdin: null,
      timeoutMs, terminationGraceMs: 200, killGraceMs: 500, stdoutLimit: AUTH_OUTPUT_LIMIT, stderrLimit: AUTH_OUTPUT_LIMIT
    });
  } catch { return { state: "unknown" }; }
  if (result.timedOut || result.terminationFailed || result.stdoutOverflow || result.stderrOverflow) return { state: "unknown" };
  const evidence = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  if (result.status === 0 && /(?:^|\n)Logged in using ChatGPT\r?(?:\n|$)/.test(evidence)) return { state: "chatgpt" };
  if (/(?:^|\n)Logged in using an API key\b/i.test(evidence)) return { state: "api_key" };
  if (/(?:^|\n)Not logged in\b/i.test(evidence)) return { state: "not_logged_in" };
  return { state: "unknown" };
}

export function parseArchitectCodexJsonl(stdout) {
  let plan = null;
  let usage = null;
  let streamError = null;
  const raw = String(stdout ?? "");
  const lines = raw.split(/\r?\n/);
  const complete = raw.endsWith("\n") || raw.endsWith("\r\n") ? lines : lines.slice(0, -1);
  for (const line of complete) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let event;
    try { event = JSON.parse(trimmed); }
    catch (error) {
      throw new ReviewExecError(`Malformed Codex JSONL: ${error.message}`, {
        code: ARCHITECT_CODEX_ERRORS.INVALID_JSONL
      });
    }
    if (!event || typeof event !== "object") {
      throw new ReviewExecError("Malformed Codex JSONL event.", {
        code: ARCHITECT_CODEX_ERRORS.INVALID_JSONL
      });
    }
    if (event.type === "error") streamError = String(event.message ?? "Codex stream error.");
    else if (event.type === "turn.failed") streamError = String(event.error?.message ?? "Codex turn failed.");
    else if (event.type === "turn.completed" && event.usage && typeof event.usage === "object") {
      const input = Number.isFinite(event.usage.input_tokens) ? event.usage.input_tokens : null;
      const output = Number.isFinite(event.usage.output_tokens) ? event.usage.output_tokens : null;
      usage = {
        inputTokens: input,
        outputTokens: output,
        totalTokens: input != null && output != null ? input + output : null,
        cost: null
      };
    } else if (event.type === "item.completed" && event.item?.type === "agent_message"
      && typeof event.item.text === "string") {
      plan = event.item.text;
    }
  }
  if (streamError) {
    throw new ReviewExecError(streamError, { code: ARCHITECT_CODEX_ERRORS.STREAM_ERROR });
  }
  if (typeof plan !== "string" || !plan.trim()) {
    throw new ReviewExecError("Codex JSONL missing final architecture plan.", {
      code: ARCHITECT_CODEX_ERRORS.MISSING_PLAN
    });
  }
  return { plan: plan.trim(), usage };
}

export async function runArchitectCodex({
  task, cwd, model = null, contextPack = null, env = process.env, spawnImpl, timeoutMs,
  runProcess = runBoundedProcess, verifyAuth = verifyCodexSubscriptionAuth
} = {}) {
  // Billing (correction batch L8) before the auth check and the launch: the run passes --ignore-user-config, so its effective model is the
  // explicit one, else the account catalog default; it is validated against the account catalog and passed explicitly.
  const billing = codexLaunchBilling({ model, env, cwd, ignoreUserConfig: true });
  if (billing.gate) throw new Error(`Architect launch refused: ${billing.gate.message} Nothing was launched.`);
  const codexEnv = buildArchitectCodexEnv(env);
  await verifyAuth({ env: codexEnv });
  const result = await runProcess({
    command: "codex",
    args: buildArchitectCodexArgs({ cwd, model: billing.model }),
    cwd,
    env: codexEnv,
    provider: "codex", kind: "exec",
    stdin: buildArchitectPrompt(task, { contextPack }),
    spawnImpl,
    timeoutMs
  });
  assertBoundedProcessOk(result);
  return parseArchitectCodexJsonl(result.stdout);
}
