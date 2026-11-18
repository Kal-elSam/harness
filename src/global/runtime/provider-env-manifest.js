// Committed inventory of every source file that starts a child process, checked by
// test/provider-env-spawn-inventory.test.js against a scan of src/ and integrations/. A file that spawns and is missing
// here fails the test, so a new launch path cannot appear without a decision about its environment policy.
//
// Entry shape: { file, provider, kind, policy, status, reason }
//  - policy "provider-env": the file launches (or builds the launch of) a provider CLI; the environment must come from
//    provider-env.js. provider is a provider id or "routed" (the provider is chosen at run time); kind is one kind or an
//    array of kinds of provider-env.js.
//  - policy "not-a-provider": the child is not a provider CLI (git, tar, kairo itself, ...); provider is "none" and a
//    reason is required. The test refuses a not-a-provider entry whose spawn call names a provider binary.
//  - status "adopted" | "pending-adoption": adopted means the file reaches provider-env.js through its imports.
//  - launchEnv: true marks a file that builds the launch environment but does not spawn itself (an execution adapter).
//
// The step that adopts a call site flips its status to "adopted"; the todo assertion in the inventory test expects zero
// pending entries.

const pending = (file, provider, kind, reason, extra = {}) =>
  ({ file, provider, kind, policy: "provider-env", status: "pending-adoption", reason, ...extra });
const none = (file, reason) => ({ file, provider: "none", kind: "none", policy: "not-a-provider", status: "n/a", reason });

export const PROVIDER_ENV_MANIFEST = Object.freeze([
  // The launch boundary itself.
  { file: "src/global/runtime/provider-env.js", provider: "routed", kind: "exec", policy: "provider-env", status: "adopted", reason: "canonical module: builds, asserts and spawns" },
  // Launch of a model run (exec) and its supervision.
  pending("src/global/team/team-exec.js", "routed", "exec", "kairo team exec spawns the routed provider CLI via superviseChild"),
  pending("src/global/team/exec-lifecycle.js", "routed", "exec", "superviseChild is the spawn boundary of kairo team exec"),
  pending("src/global/runtime/run-supervisor.js", "routed", "exec", "detached supervisor spawns launch.command of the adapter"),
  pending("src/global/runtime/run-manager.js", "routed", "exec", "startRun forwards the adapter launch to the supervisor"),
  pending("src/global/session/continue.js", "routed", "exec", "kairo continue starts the host CLI session with inherited stdio"),
  pending("src/global/intelligence/quick-ask.js", "routed", "exec", "claude, codex, cursor-agent and opencode one-shot questions"),
  pending("src/global/intelligence/role-aptitude-invoke.js", "routed", "exec", "aptitude probes spawn the routed provider CLI (BILLING_ENV_KEYS is a divergent list)"),
  pending("src/global/intelligence/kairobench-runner.js", "generic", "exec", "benchmark commands run with the inherited environment"),
  pending("src/global/intelligence/backends/opencode-cli.js", "opencode", "exec", "opencode run for the OpenCode catalog backend"),
  pending("src/global/architect/architect-codex.js", "codex", "exec", "architect plan run through codex exec", { launchEnv: true }),
  pending("src/global/team/codex-sandbox.js", "codex", "sandbox", "codex inside sandbox-exec (own SAFE_ENV_KEYS list)"),
  pending("src/global/team/cursor-sandbox.js", "cursor", "sandbox", "cursor-agent inside sandbox-exec (own SAFE_ENV_KEYS list)"),
  pending("src/global/runtime/codex-write-containment.js", "codex", "sandbox", "codex sandbox canaries, process environment inherited"),
  // Review.
  pending("src/global/runtime/review/review-exec.js", "routed", "review", "runBoundedProcess is the spawn boundary of every review agent"),
  pending("src/global/runtime/review/review-codex.js", "codex", "review", "CLI_ENV_KEYS keeps OPENAI_API_KEY, OPENAI_BASE_URL and OPENAI_API_BASE", { launchEnv: true }),
  pending("src/global/runtime/review/review-pi.js", "pi", "review", "CLI_ENV_KEYS keeps ANTHROPIC, OPENAI, GOOGLE and GEMINI keys", { launchEnv: true }),
  // Observability probes.
  pending("src/global/observability/claude-model-entitlement.js", "claude", "probe", "entitlement probe launches claude"),
  pending("src/global/observability/claude-usage.js", "claude", "usage", "claude -p /usage"),
  pending("src/global/observability/codex-models.js", "codex", "models", "codex app-server model list"),
  pending("src/global/observability/codex-usage.js", "codex", "usage", "codex app-server rate limits"),
  pending("src/global/observability/cursor-auth.js", "cursor", "auth-status", "cursor-agent -p auth probe"),
  pending("src/global/observability/cursor-entitlement.js", "cursor", "probe", "cursor-agent entitlement probe"),
  pending("src/global/observability/cursor-models.js", "cursor", "models", "cursor-agent models"),
  pending("src/global/observability/opencode-models.js", "opencode", "models", "opencode models"),
  pending("src/global/observability/opencode-usage.js", "opencode", "usage", "opencode stats, environment inherited"),
  pending("src/global/team/codex-provider-evidence.js", "codex", "probe", "codex --version, codesign and app-server evidence"),
  pending("src/global/cli-probe.js", "routed", ["version", "probe"], "probeCommand and isExecutableAvailable run provider CLIs with --version or --help"),
  // Provider connections and setup.
  pending("src/global/provider-connections/runner.js", "routed", "login-status", "login and status argv of the connections backend (SECRET_ENV_KEYS is a divergent list)"),
  pending("src/global/team/setup-bootstrap.js", "claude", "probe", "claude plugin marketplace add and install"),
  // Execution adapters: they build the launch environment that the supervisor spawns.
  pending("src/global/runtime/execution-adapters/claude.js", "claude", "exec", "SAFE_ENV_KEYS allowlist and bounded auth status", { launchEnv: true }),
  pending("src/global/runtime/execution-adapters/codex.js", "codex", "exec", "scrubCodexBillingEnv denylist over the caller environment", { launchEnv: true }),
  pending("src/global/runtime/execution-adapters/cursor.js", "cursor", "exec", "passes process.env raw", { launchEnv: true }),
  pending("src/global/runtime/execution-adapters/gemini.js", "gemini", "exec", "passes the caller environment raw", { launchEnv: true }),
  pending("src/global/runtime/execution-adapters/opencode.js", "opencode", "exec", "passes process.env raw", { launchEnv: true }),
  pending("src/global/runtime/execution-adapters/pi.js", "pi", "exec", "passes the caller environment raw", { launchEnv: true }),

  // Not provider launches.
  none("src/global/architect/architect-store.js", "git only"),
  none("src/global/component-distribution.js", "tar extraction of component archives"),
  none("src/global/component-ecosystem-checks.js", "git rev-parse and which"),
  none("src/global/control-plane/gentle-adapters.js", "gentle-ai review CLI, no model or provider launch"),
  none("src/global/hosts/codex-guard-hook.js", "runs kairo's own bin (team guard) with node"),
  none("src/global/hosts/pacing-context.js", "runs kairo's own pacing command with node"),
  none("src/global/integrations/engram-exec.js", "engram setup binary"),
  none("src/global/integrations/engram-export.js", "engram export binary"),
  none("src/global/intelligence/role-aptitude-validators.js", "node --test in a disposable workspace"),
  none("src/global/observability/graphify-probe.js", "git only"),
  none("src/global/observability/obsidian-graphify-export.js", "git only"),
  none("src/global/runtime/execution-worktree-manager.js", "git worktree management"),
  none("src/global/runtime/monitor/monitor-platform.js", "launchctl for the local monitor service"),
  none("src/global/runtime/readonly-containment.js", "sandbox-exec canaries, no provider process"),
  none("src/global/runtime/review/review-git.js", "git only"),
  none("src/global/runtime/review/review-patch.js", "git only"),
  none("src/global/self-update.js", "package manager install of kairo itself"),
  none("src/global/session/checkpoint-trigger.js", "engram binary"),
  none("src/global/team/admission-contract.js", "git rev-parse HEAD"),
  none("src/global/team/background-refresh.js", "detached kairo team route --refresh through node"),
  none("src/global/team/claude-hooks.js", "codegraph prompt-hook"),
  none("src/global/team/launch-gate.js", "git rev-parse"),
  none("src/global/team/project-profile.js", "git only"),
  none("src/global/team/project-proposal.js", "git only"),
  none("src/global/team/reviewer-snapshot.js", "git worktree list"),
  none("src/global/team/test-economy.js", "node --test, git and codegraph"),
  none("integrations/claude-code/kairo-router/hooks/register.ts", "hook runs kairo's own CLI through the host process API")
]);
