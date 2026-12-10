// Committed inventory of every file that starts a child process, checked by test/provider-env-spawn-inventory.test.js against
// a scan of the roots listed there (src, integrations, scripts, bin, packages, global-template, repo-template; shell scripts
// included). A file that spawns and is missing here, or has no category, fails the test, so a new launch path cannot appear
// without a decision about its environment policy.
//
// Entry shape: { file, provider, kind, category, policy, status, reason, ... }
//  - category (exactly one): "provider-real" (it launches a provider CLI), "internal" (kairo's own CLI or process, node itself),
//    "external-tool" (git, gh, npm, tar, launchctl, ... never a provider) or "indirect-unknown" (it runs a command or script
//    chosen at run time, or a wrapper whose target may be a provider; it must record envReach).
//  - policy "provider-env": the file launches (or builds the launch of) a provider CLI, directly or through a boundary; the
//    environment must come from provider-env.js. provider is a provider id, "generic" (denylist mode, written reason) or
//    "routed" (chosen at run time); kind is one kind or an array of kinds of provider-env.js.
//  - policy "not-a-provider": the child is not a provider CLI; provider is "none" and a reason is required. The test refuses a
//    not-a-provider entry whose source invokes a provider binary (JS call, shell template or shell command word).
//  - status for provider-real: "adopted" (the file creates its process through the provider-env.js launch boundary,
//    createProviderSpawn / spawnProvider, or builds and asserts its launch environment with buildProviderEnv and
//    assertProviderEnv; it must import provider-env.js directly, or name in `via` the adopted file that is its launch boundary),
//    "exception" (an `exception: { reason, contract }` justifies no adoption) or "pending-adoption" (an `owner` names the step
//    that adopts it; the test allows only the entries it lists and prints them; none is allowed today).
//  - adoption: "portable-generated" (optional, with status "adopted"): a shipped template that is copied alone and cannot import
//    src/ carries a policy block generated from provider-env.js between BEGIN/END GENERATED markers (scripts/gen-pi-portable-env.mjs).
//    The test then requires the markers, node: imports only, and a block equal to a fresh regeneration (no drift).
//  - indirect-unknown: `envReach: { reaches, via?, entry?, note }`. reaches is "adopted-boundary" (a fixed route ends in adopted
//    files named in via; status "delegated"; the test checks they are adopted and on the file's import path), "generic-policy"
//    (the file applies the generic denylist policy itself; status "adopted") or "no-provider" (the callee cannot start a provider;
//    not-a-provider). note says where the environment stops. "Unprotected" is not a value: a route that reaches a provider
//    without the policy has to be adopted, made an exception or marked pending-adoption.
//  - launchEnv: true marks a file that builds the launch environment but does not spawn itself (an execution adapter).
//  - via: the adopted manifest file whose launch boundary creates the process for this file.

const adopted = (file, provider, kind, reason, extra = {}) =>
  ({ file, provider, kind, category: "provider-real", policy: "provider-env", status: "adopted", reason, ...extra });
const notProvider = (category) => (file, reason) => ({ file, provider: "none", kind: "none", category, policy: "not-a-provider", status: "n/a", reason });
const internal = notProvider("internal");
const external = notProvider("external-tool");

export const PROVIDER_ENV_MANIFEST = Object.freeze([
  // The launch boundary itself.
  { file: "src/global/runtime/provider-env.js", provider: "routed", kind: "exec", category: "provider-real", policy: "provider-env", status: "adopted", reason: "canonical module: builds, asserts and spawns" },
  // Launch of a model run (exec) and its supervision.
  adopted("src/global/team/team-exec.js", "routed", "exec", "kairo team exec passes the adapter id to superviseChild, which creates the process through the launch boundary", { via: "src/global/team/exec-lifecycle.js" }),
  adopted("src/global/team/exec-lifecycle.js", "routed", "exec", "superviseChild rebuilds and asserts the env with createProviderSpawn right where the child is spawned"),
  adopted("src/global/runtime/run-supervisor.js", "routed", "exec", "the detached supervisor spawns launch.command through createProviderSpawn keyed on the adapter id"),
  adopted("src/global/runtime/run-manager.js", "routed", "exec", "startRun forwards the adapter launch to the supervisor, which owns the launch boundary", { via: "src/global/runtime/run-supervisor.js" }),
  adopted("src/global/session/continue.js", "generic", "exec", "kairo continue starts the user's interactive host session: generic denylist mode with a written reason, billing variables removed"),
  adopted("src/global/intelligence/quick-ask.js", "routed", "exec", "claude, codex, cursor-agent and opencode one-shot questions through createProviderSpawn per provider"),
  adopted("src/global/intelligence/role-aptitude-invoke.js", "routed", "exec", "aptitude probes spawn the routed provider CLI through createProviderSpawn; the divergent billing list now delegates to provider-env.js"),
  { file: "src/global/intelligence/kairobench-runner.js", provider: "generic", kind: "exec", category: "indirect-unknown", policy: "provider-env", status: "adopted",
    reason: "benchmark commands chosen by the task: generic denylist mode with a written reason",
    envReach: { reaches: "generic-policy", note: "benchSpawn is createProviderSpawn in generic mode: every variable except the billing ones reaches the task command, which may start a provider; the policy is applied at the spawn itself" } },
  adopted("src/global/intelligence/backends/opencode-cli.js", "opencode", "exec", "opencode run for the OpenCode catalog backend through createProviderSpawn"),
  adopted("src/global/architect/architect-codex.js", "codex", ["exec", "login-status"], "architect plan run and login status build codex envs with buildProviderEnv; the bounded process boundary asserts them", { launchEnv: true }),
  adopted("src/global/team/codex-sandbox.js", "codex", "sandbox", "codex inside sandbox-exec: env from buildProviderEnv, asserted before the spawn"),
  adopted("src/global/team/cursor-sandbox.js", "cursor", "sandbox", "cursor-agent inside sandbox-exec: env from buildProviderEnv, asserted before the spawn"),
  adopted("src/global/runtime/codex-write-containment.js", "codex", "sandbox", "codex sandbox canaries through createProviderSpawnSync"),
  adopted("src/global/runtime/claude-write-containment.js", "claude", ["sandbox", "version"], "srt (the external sandbox runtime, never a provider itself, started as the pinned absolute node running the pinned srt script) plus claude --version and node --version for the no-model write canary through createProviderSpawnSync claude/sandbox and claude/version; the real strict launch is srt wrapping claude, spawned by the supervisor through createProviderSpawn keyed on the claude adapter id, so the claude child env is still the buildProviderEnv allowlist"),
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
  adopted("src/global/team/setup-bootstrap.js", "generic", "probe", "claude plugin marketplace add and install: generic denylist mode with a written reason (git, ssh and proxy variables are needed); GH_TOKEN stays stripped, its only door is a setupSecret for the private-marketplace-clone operation and no private-token flow exists today"),
  // Execution adapters: they build the launch environment that the supervisor spawns.
  adopted("src/global/runtime/execution-adapters/claude.js", "claude", ["exec", "auth-status"], "buildProviderEnv for the launch and the bounded auth status", { launchEnv: true }),
  adopted("src/global/runtime/execution-adapters/codex.js", "codex", "exec", "buildProviderEnv codex/exec replaces the scrub denylist", { launchEnv: true }),
  adopted("src/global/runtime/execution-adapters/cursor.js", "cursor", "exec", "buildProviderEnv cursor/exec from the supplied env instead of process.env", { launchEnv: true }),
  adopted("src/global/runtime/execution-adapters/gemini.js", "gemini", "exec", "buildProviderEnv gemini/exec, its API keys are an explicit opt-in", { launchEnv: true }),
  adopted("src/global/runtime/execution-adapters/opencode.js", "opencode", "exec", "buildProviderEnv opencode/exec from the supplied env instead of process.env", { launchEnv: true }),
  adopted("src/global/runtime/execution-adapters/pi.js", "pi", "exec", "buildProviderEnv pi/exec, its API keys are an explicit opt-in", { launchEnv: true }),

  // Not provider launches.
  external("src/global/architect/architect-store.js", "git only"),
  external("src/global/component-distribution.js", "tar extraction of component archives"),
  external("src/global/component-ecosystem-checks.js", "git rev-parse and which"),
  external("src/global/control-plane/gentle-adapters.js", "gentle-ai review CLI, no model or provider launch"),
  internal("src/global/hosts/codex-guard-hook.js", "runs kairo's own bin (team guard) with node"),
  internal("src/global/hosts/pacing-context.js", "runs kairo's own pacing command with node"),
  external("src/global/integrations/engram-exec.js", "engram setup binary"),
  external("src/global/integrations/engram-export.js", "engram export binary"),
  internal("src/global/intelligence/benchmark-effort-variant.js", "no process is started; the shell-template detector reads the regular expression source at line 21 as a template"),
  internal("src/global/intelligence/role-aptitude-validators.js", "node --test in a disposable workspace"),
  external("src/global/observability/graphify-probe.js", "git only"),
  external("src/global/observability/obsidian-graphify-export.js", "git only"),
  external("src/global/runtime/execution-worktree-manager.js", "git worktree management"),
  external("src/global/runtime/monitor/monitor-platform.js", "launchctl for the local monitor service"),
  external("src/global/runtime/readonly-containment.js", "sandbox-exec canaries, no provider process"),
  external("src/global/runtime/review/review-git.js", "git only"),
  external("src/global/runtime/review/review-patch.js", "git only"),
  external("src/global/self-update.js", "package manager install of kairo itself"),
  external("src/global/team/admission-contract.js", "git rev-parse HEAD"),
  external("src/global/team/delivery-authorization.js", "git only: symbolic-ref, rev-parse, remote get-url (read-only repository facts, minimal environment)"),
  internal("src/global/team/background-refresh.js", "detached kairo team route --refresh through node"),
  external("src/global/team/claude-hooks.js", "codegraph prompt-hook"),
  external("src/global/team/launch-gate.js", "git rev-parse"),
  external("src/global/team/project-profile.js", "git only"),
  external("src/global/team/project-proposal.js", "git only"),
  external("src/global/team/reviewer-snapshot.js", "git worktree list"),
  external("src/global/team/test-economy.js", "node --test, git and codegraph"),
  internal("integrations/claude-code/kairo-router/hooks/register.ts", "hook runs kairo's own CLI through the host process API"),

  // Outside src/ and integrations/: scripts, release checks, the global template and the repo template.
  // Provider launch in a shipped template: the pi minion extension, adopted through the portable policy generated from provider-env.js.
  { file: "global-template/components/orchestrator/extensions/pi/kairo-minion.js", provider: "pi", kind: "exec", category: "provider-real", policy: "provider-env", status: "adopted",
    adoption: "portable-generated",
    reason: "spawnMinionProcess builds the pi child environment through a policy block generated from provider-env.js (scripts/gen-pi-portable-env.mjs, markers BEGIN/END GENERATED) and asserts it right before spawn; the template is copied alone and cannot import src/, and it protects both when kairo starts the parent Pi and when the template runs standalone" },
  // Developer script that runs a provider CLI: adopted, it launches claude through createProviderSpawn with the minimal claude/version
  // allowlist (it replaced the package.json script that ran `claude plugin test` with the caller's whole environment).
  adopted("scripts/run-router-plugin-test.mjs", "claude", "version", "npm run test:router-plugin: claude plugin test on the router plugin through createProviderSpawn (claude/version allowlist: no billing key, no token, no subscription token)"),
  // Scripts that run no provider.
  external("scripts/check-published-release.mjs", "git (rev-parse, merge-base, ls-remote) through execSync; the registry is read with fetch"),
  external("scripts/pack-managed-distribution.mjs", "spawnSync(\"git\") only, to read and archive tracked files; it launches no provider"),
  external("scripts/check-release-commit.mjs", "git log through execSync for the attribution guard"),
  internal("scripts/lib/clean-install-mcp-handshake.mjs", "spawns node on the installed kairo bin (mcp) with a minimal explicit environment: PATH, HOME, HARNESS_HOME"),
  internal("scripts/effort-eval/outcome-tasks/validate.mjs", "spawns node on the repository's own check scripts against a scratch copy of the fixture; the check scripts spawn nothing"),
  external("repo-template/setup-agent-links.sh", "mkdir, ln and cat to create agent link files in a project"),
  internal("scripts/test-sandboxed.sh", "developer tooling: runs a caller-chosen command under sandbox-exec with env -i to prove test isolation; it starts no provider itself"),
  internal("scripts/install.sh", "npm install -g of kairo, then kairo setup; a provider CLI is only touched by kairo setup through setup-bootstrap.js (adopted, generic policy)"),
  internal("scripts/smoke-test.sh", "npm pack and install of kairo into a scratch directory, then kairo setup, status, install and components commands; no provider is invoked"),
  internal("scripts/ux-smoke-test.sh", "node bin/harness.js (kairo help output) with a scratch HARNESS_HOME; no provider is invoked"),
  internal("scripts/registry-smoke-test.sh", "npm install of the published kairo into a scratch directory and its setup, adapters, status and upgrade dry-run commands; no provider is invoked"),
  internal("scripts/clean-install-smoke.sh", "npm pack and install of kairo in a scratch directory with a cleaned environment, then the MCP handshake script"),
  internal("scripts/installer-smoke-test.sh", "runs scripts/install.sh against a scratch HOME and checks the files it writes; no provider is invoked"),
  internal("scripts/bridge-smoke-test.sh", "npm pack and install of kairo and the bridge package in a scratch directory, then the bridge bin version and status; no provider is invoked"),
  // Indirect routes: the provider is launched by kairo's own adopted boundary, not by the script.
  { file: "scripts/effort-eval/outcome-tasks/run.mjs", provider: "claude", kind: "exec", category: "indirect-unknown", policy: "provider-env", status: "delegated",
    reason: "real tier evals start claude through startRun; the script itself only spawns node on the repository's check scripts",
    envReach: { reaches: "adopted-boundary", via: ["src/global/runtime/run-supervisor.js"],
      note: "createClaudeRunTask calls run-manager startRun, whose detached supervisor spawns claude through createProviderSpawn (allowlist plus assertion); the script's own environment stops at the supervisor. The node check spawn inherits process.env but runs only repository check scripts that spawn nothing" } },
  { file: "scripts/runtime-mvp-smoke.sh", provider: "codex", kind: "exec", category: "indirect-unknown", policy: "provider-env", status: "delegated",
    reason: "manual smoke that runs kairo run --agent codex for real; the script never invokes codex itself",
    envReach: { reaches: "adopted-boundary", via: ["src/global/runtime/run-supervisor.js"], entry: "bin/kairo.js",
      note: "the script exports HARNESS_HOME and HARNESS_INK into node bin/kairo.js run; the supervisor rebuilds the codex environment through createProviderSpawn, so the script's other variables do not reach codex" } }
]);
