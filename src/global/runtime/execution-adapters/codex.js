import { createExecutionAdapter, parseNdjsonLine } from "./create-execution-adapter.js";
import { verifyCodexSubscriptionAuth } from "../../architect/architect-codex.js";
import { codexAgentMessageText } from "../codex-agent-message.js";
import { assertReadOnlyExclusive, normalizePermissions } from "../run-permissions.js";
import { isReadOnlyPermissions, verifyCodexReadOnlySandbox } from "../readonly-containment.js";
import { buildCodexWriteProfile, verifyCodexWriteSandbox } from "../codex-write-containment.js";
import { prepareCodexTrust } from "./codex-trust.js";
import { assertCodexSubscriptionSession } from "./subscription-env.js";
import { assertProviderEnv, assertSafeTempEnv, buildProviderEnv, resolveScopedOutputFile } from "../provider-env.js";
import { codexLaunchBilling } from "../../intelligence/effective-model.js";
import { ROLE_REGISTRY, rolesWhere } from "../../intelligence/role-registry.js";

const EXECUTABLE = "codex";
// Independent review analysts inspect code; verification roles have separate duties.
const REVIEW_ROLES = new Set(rolesWhere("independentReview")
  .filter((role) => ROLE_REGISTRY[role].class === "analysis")
  .map((role) => role.toLowerCase()));

function buildCodexPermissionsArgs(permissions = []) {
  const normalized = new Set(permissions.map((entry) => String(entry).toLowerCase()));

  if (
    normalized.has("yolo")
    || normalized.has("dangerously-skip-permissions")
    || normalized.has("dangerously-bypass-approvals-and-sandbox")
  ) {
    return ["--dangerously-bypass-approvals-and-sandbox"];
  }

  // Safe headless default for the *installed* Codex CLI:
  // `--approve-for-me` alone selects the workspace-write sandbox and
  // auto-reviews approvals (non-interactive). Combining
  // `--sandbox workspace-write` with `--approve-for-me` is rejected by
  // the real parser (`cannot be used with`). This flag fix is CLI
  // compatibility only — not verified_effective containment.
  return ["--approve-for-me"];
}

// Read-only: Codex's own read-only sandbox, never --approve-for-me (workspace-write)
// and never a dangerous bypass. --ignore-user-config keeps a user config.toml from
// loosening the policy (auth still resolves through CODEX_HOME).
function buildCodexReadOnlyArgs() {
  return ["--sandbox", "read-only", "--ignore-user-config"];
}

/**
 * `catalogAdmittedModel`: set only by team exec, to the exact model its executability check has just verified against the account
 * catalog (routing cache rows or the live model/list); the launch then skips the second listing read for that same model only.
 * `outputFile` (Codex native `-o`, validated to a real path inside an allowed temporary root) and `search` (Codex top-level `--search`,
 * placed before `exec`) are explicit, off by default, and built only here from validated fields: no caller string becomes a flag.
 */
function buildCodexLaunch({ task, cwd, model, permissions = [], requireVerifiedWriteContainment = false, requireSubscriptionSession = false, env: launchEnv, catalogAdmittedModel = null, role, outputFile, search }) {
  if (search !== undefined && typeof search !== "boolean") throw new Error("Invalid search option: expected true or false.");
  const outputPath = outputFile === undefined ? null : resolveScopedOutputFile(outputFile);
  let strictArgs;
  if (requireVerifiedWriteContainment) {
    if (normalizePermissions(permissions).some((p) => ["force", "yolo", "read-only"].includes(p))) {
      throw new Error("Strict Codex writes forbid bypass and read-only permissions.");
    }
    // The profile builder canonicalizes the cwd like a chdir (the very function the trust identity uses) and refuses when it cannot,
    // so the profile covers the directory the child runs in.
    const profile = buildCodexWriteProfile(cwd);
    cwd = profile.root;
    strictArgs = ["-c", `default_permissions="${profile.name}"`, ...profile.configArgs,
      "-c", 'approval_policy="never"', "--ignore-user-config"];
  }
  const explicitReadOnly = isReadOnlyPermissions(permissions);
  if (explicitReadOnly) assertReadOnlyExclusive(permissions);
  const governed = typeof role === "string" && role.trim() !== "";
  const readOnly = explicitReadOnly || (!strictArgs && governed && REVIEW_ROLES.has(role.trim().toLowerCase()));
  const ignoreUserConfig = strictArgs !== undefined || readOnly || governed;
  // Billing (correction batch L8): the effective Codex model (explicit, else the Codex config model unless the launch ignores the user
  // config, else the account catalog default) is validated against the account catalog and passed explicitly. An unresolvable, hidden or
  // unlisted model refuses the launch below, after the trust decision is read (a broken config keeps its trust refusal) and before any
  // launch shape is returned, so nothing can be spawned.
  const admitted = typeof model === "string" && model.trim() !== "" && catalogAdmittedModel === model;
  const billing = admitted ? { model, gate: null }
    : codexLaunchBilling({ model, env: launchEnv ?? process.env, cwd, ignoreUserConfig });
  model = billing.model;
  // A task that starts with a dash would otherwise be read by Codex as a flag (--sandbox=..., -m ...): `--` ends option parsing.
  // Other tasks keep the existing argv byte for byte.
  // L2 S14 / L52: a governed Kairo exec child (a worker or a reviewer) never delegates. `-c agents.enabled=false` is the native Codex setting that removes the collaboration tools
  // (spawn_agent, followup_task, interrupt_agent and the rest) from the tool list the model is given; observed with `codex debug prompt-input` on codex-cli 0.175.0 (it renders that list
  // without a model run), under the default config and under the user's own. The `--disable multi_agent --disable multi_agent_v2` pairs are accepted by the CLI but were observed NOT to
  // remove them, so they stay as before and are credited with nothing. All are top-level options before `exec`, like --search. The effect of a real run is credited by its rollout
  // (additional_tools); the guard's denial of descendant launches stays the backstop.
  const args = [
    ...(governed ? ["-c", "agents.enabled=false", "--disable", "multi_agent", "--disable", "multi_agent_v2"] : []),
    "exec",
    "--json",
    ...(outputPath ? ["-o", outputPath] : []),
    ...(strictArgs ?? (readOnly ? buildCodexReadOnlyArgs()
      : [...buildCodexPermissionsArgs(permissions), ...(governed ? ["--ignore-user-config"] : [])])),
    ...(typeof task === "string" && task.startsWith("-") ? ["--"] : []),
    task
  ];

  if (search === true) args.unshift("--search");
  if (model) {
    args.unshift("--model", model);
  }

  // Finding 10: a writable launch in a project without a trust decision makes Codex persist
  // trust_level = "trusted" in the global config. Kairo never causes that: the global -c flag below
  // marks the project untrusted for this invocation only (nothing is written), and an existing
  // decision, trusted or untrusted, is respected when user config is loaded. An unknown state
  // throws before any launch. Read-only cannot write the cwd, so no override is added.
  // Strict and governed writable launches ignore user config and always get the override.
  // The lookup and the child agree by construction: the supplied cwd is canonicalized like a chdir (links first, no lexical
  // normalization; an omitted cwd is the current directory) and that canonical directory is the launch cwd; the child
  // environment is finalized once (a set CODEX_HOME made absolute) and that same object is both read from and returned.
  let launchCwd = cwd;
  // Subscription-only child: the launch environment comes from the canonical provider environment policy (allowlist: no
  // pay-per-token or billing-route variable survives, HOME, PATH, proxies, certificates, XDG_* and CODEX_HOME do), and a store
  // that is not a ChatGPT session refuses the launch before any spawn. The process boundary asserts the same policy again.
  let effectiveEnv = buildProviderEnv({ provider: "codex", kind: "exec", sourceEnv: launchEnv ?? process.env });
  assertProviderEnv({ provider: "codex", kind: "exec", env: effectiveEnv });
  // TMPDIR/TMP/TEMP must name a real directory inside an allowed temporary root (never the home or work directory); unset is fine.
  assertSafeTempEnv(effectiveEnv, { workDir: cwd ?? process.cwd() });
  assertCodexSubscriptionSession({ env: effectiveEnv, cwd, allowMissingStore: !requireSubscriptionSession });
  if (!readOnly) {
    const trust = prepareCodexTrust({ cwd, env: effectiveEnv, ignoreUserConfig });
    args.unshift(...trust.args);
    launchCwd = trust.cwd;
    effectiveEnv = trust.env;
  }
  if (billing.gate) throw new Error(`Launch refused: ${billing.gate.message} Nothing was launched.`);

  return {
    command: EXECUTABLE,
    args,
    cwd: launchCwd,
    env: effectiveEnv
  };
}

function parseCodexEventLine(line) {
  const parsed = parseNdjsonLine(line);
  if (!parsed || typeof parsed !== "object") return null;

  // `codex exec --json` reports each assistant message as a completed item. Mapping it to
  // an assistant event feeds the transcript, so the last message becomes the run summary.
  // Other items (command_execution, ...) keep falling through to the generic system event.
  if (codexAgentMessageText(parsed) !== null) {
    return { type: "assistant", text: parsed.item.text };
  }

  if (parsed.type === "tool" || parsed.type === "tool_call") {
    return {
      type: "tool_call",
      tool_name: parsed.tool ?? parsed.name ?? "unknown",
      status: parsed.status ?? "started"
    };
  }

  if (parsed.usage || parsed.token_usage) {
    const usage = parsed.usage ?? parsed.token_usage;
    return {
      type: "usage",
      // Codex input_tokens already includes cached_input_tokens.
      inputTokens: usage.input_tokens ?? usage.input ?? null,
      cacheReadTokens: usage.cached_input_tokens ?? null,
      outputTokens: usage.output_tokens ?? usage.output ?? null,
      totalTokens: usage.total_tokens ?? usage.total ?? null,
      cost: usage.cost ?? null
    };
  }

  return parsed;
}

export async function preflightCodex(context = {}) {
  const { verifyAuth = verifyCodexSubscriptionAuth, verifyReadOnlySandbox = verifyCodexReadOnlySandbox } = context;
  if (isReadOnlyPermissions(context.permissions)) await verifyReadOnlySandbox({ cwd: context.cwd });
  const auth = await verifyAuth(context);
  if (context.requireVerifiedWriteContainment) {
    const writeContainment = await (context.verifyWriteSandbox ?? verifyCodexWriteSandbox)({ cwd: context.cwd });
    return { ...auth, writeContainment };
  }
  return auth;
}

export default createExecutionAdapter({
  id: "codex",
  label: "Codex",
  executable: EXECUTABLE,
  capabilities: {
    structuredEvents: true,
    tokens: true,
    diff: false,
    cancel: true,
    transcript: true,
    reviewCompatible: true,
    permissionModes: ["yolo"]
  },
  buildLaunch: buildCodexLaunch,
  parseEventLine: parseCodexEventLine,
  preflight: preflightCodex
});
