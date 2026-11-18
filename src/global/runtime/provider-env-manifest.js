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
//  - status "adopted" | "pending-adoption": adopted means the file creates its process through the provider-env.js launch
//    boundary (createProviderSpawn / spawnProvider) or builds and asserts its launch environment with buildProviderEnv and
//    assertProviderEnv. The inventory test requires an adopted entry to import provider-env.js directly, or to name in `via`
//    the adopted file that is its launch boundary (and that imports it directly).
//  - launchEnv: true marks a file that builds the launch environment but does not spawn itself (an execution adapter).
//  - via: the adopted manifest file whose launch boundary creates the process for this file.
//
// A new spawn site starts as pending-adoption (or not-a-provider with a reason); the inventory test requires zero pending
// entries, so a launch path cannot ship without the policy.

const adopted = (file, provider, kind, reason, extra = {}) =>
  ({ file, provider, kind, policy: "provider-env", status: "adopted", reason, ...extra });
const none = (file, reason) => ({ file, provider: "none", kind: "none", policy: "not-a-provider", status: "n/a", reason });

export const PROVIDER_ENV_MANIFEST = Object.freeze([
  // The launch boundary itself.
  { file: "src/global/runtime/provider-env.js", provider: "routed", kind: "exec", policy: "provider-env", status: "adopted", reason: "canonical module: builds, asserts and spawns" },
  // Launch of a model run (exec) and its supervision.
  adopted("src/global/team/team-exec.js", "routed", "exec", "kairo team exec passes the adapter id to superviseChild, which creates the process through the launch boundary", { via: "src/global/team/exec-lifecycle.js" }),
  adopted("src/global/team/exec-lifecycle.js", "routed", "exec", "superviseChild rebuilds and asserts the env with createProviderSpawn right where the child is spawned"),
  adopted("src/global/runtime/run-supervisor.js", "routed", "exec", "the detached supervisor spawns launch.command through createProviderSpawn keyed on the adapter id"),
  adopted("src/global/runtime/run-manager.js", "routed", "exec", "startRun forwards the adapter launch to the supervisor, which owns the launch boundary", { via: "src/global/runtime/run-supervisor.js" }),
  adopted("src/global/session/continue.js", "generic", "exec", "kairo continue starts the user's interactive host session: generic denylist mode with a written reason, billing variables removed"),
  adopted("src/global/intelligence/quick-ask.js", "routed", "exec", "claude, codex, cursor-agent and opencode one-shot questions through createProviderSpawn per provider"),
  adopted("src/global/intelligence/role-aptitude-invoke.js", "routed", "exec", "aptitude probes spawn the routed provider CLI through createProviderSpawn; the divergent billing list now delegates to provider-env.js"),
  adopted("src/global/intelligence/kairobench-runner.js", "generic", "exec", "benchmark commands chosen by the user: generic denylist mode with a written reason"),
  adopted("src/global/intelligence/backends/opencode-cli.js", "opencode", "exec", "opencode run for the OpenCode catalog backend through createProviderSpawn"),
  adopted("src/global/architect/architect-codex.js", "codex", ["exec", "login-status"], "architect plan run and login status build codex envs with buildProviderEnv; the bounded process boundary asserts them", { launchEnv: true }),
  adopted("src/global/team/codex-sandbox.js", "codex", "sandbox", "codex inside sandbox-exec: env from buildProviderEnv, asserted before the spawn"),
  adopted("src/global/team/cursor-sandbox.js", "cursor", "sandbox", "cursor-agent inside sandbox-exec: env from buildProviderEnv, asserted before the spawn"),
  adopted("src/global/runtime/codex-write-containment.js", "codex", "sandbox", "codex sandbox canaries through createProviderSpawnSync"),
  // Review.
  adopted("src/global/runtime/review/review-exec.js", "routed", "review", "runBoundedProcess is the spawn boundary of every review agent: a named provider is rebuilt through its allowlist, an unnamed one through the generic policy"),
  adopted("src/global/runtime/review/review-codex.js", "codex", "review", "the codex review env comes from buildProviderEnv; the boundary rebuilds it", { launchEnv: true }),
  adopted("src/global/runtime/review/review-pi.js", "pi", "review", "the pi review env comes from buildProviderEnv; pi keys are its explicit opt-in", { launchEnv: true }),
  // Observability probes.
  adopted("src/global/observability/claude-model-entitlement.js", "claude", "probe", "entitlement probe launches claude through createProviderSpawn"),
  adopted("src/global/observability/claude-usage.js", "claude", "usage", "claude -p /usage through createProviderSpawn"),
  adopted("src/global/observability/codex-models.js", "codex", "models", "codex app-server model list through createProviderSpawn"),
  adopted("src/global/observability/codex-usage.js", "codex", "usage", "codex app-server rate limits through createProviderSpawn"),
  adopted("src/global/observability/cursor-auth.js", "cursor", "auth-status", "cursor-agent -p auth probe through createProviderSpawn"),
  adopted("src/global/observability/cursor-entitlement.js", "cursor", "probe", "cursor-agent entitlement probe through createProviderSpawn"),
  adopted("src/global/observability/cursor-models.js", "cursor", "models", "cursor-agent models through createProviderSpawn"),
  adopted("src/global/observability/opencode-models.js", "opencode", "models", "opencode models through createProviderSpawn"),
  adopted("src/global/observability/opencode-usage.js", "opencode", "usage", "opencode stats through createProviderSpawn"),
  adopted("src/global/team/codex-provider-evidence.js", "codex", "probe", "codex --version, codesign and app-server evidence: env built and asserted as codex/probe"),
  adopted("src/global/cli-probe.js", "routed", ["version", "probe"], "probeCommand and isExecutableAvailable run provider CLIs with --version or --help through createProviderSpawnSync"),
  // Provider connections and setup.
  adopted("src/global/provider-connections/runner.js", "routed", "login-status", "login and status argv of the connections backend through createProviderSpawn; the secret list delegates to provider-env.js"),
  adopted("src/global/team/setup-bootstrap.js", "generic", "probe", "claude plugin marketplace add and install: generic denylist mode with a written reason (git, ssh and proxy variables are needed)"),
  // Execution adapters: they build the launch environment that the supervisor spawns.
  adopted("src/global/runtime/execution-adapters/claude.js", "claude", ["exec", "auth-status"], "buildProviderEnv for the launch and the bounded auth status", { launchEnv: true }),
  adopted("src/global/runtime/execution-adapters/codex.js", "codex", "exec", "buildProviderEnv codex/exec replaces the scrub denylist", { launchEnv: true }),
  adopted("src/global/runtime/execution-adapters/cursor.js", "cursor", "exec", "buildProviderEnv cursor/exec from the supplied env instead of process.env", { launchEnv: true }),
  adopted("src/global/runtime/execution-adapters/gemini.js", "gemini", "exec", "buildProviderEnv gemini/exec, its API keys are an explicit opt-in", { launchEnv: true }),
  adopted("src/global/runtime/execution-adapters/opencode.js", "opencode", "exec", "buildProviderEnv opencode/exec from the supplied env instead of process.env", { launchEnv: true }),
  adopted("src/global/runtime/execution-adapters/pi.js", "pi", "exec", "buildProviderEnv pi/exec, its API keys are an explicit opt-in", { launchEnv: true }),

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
