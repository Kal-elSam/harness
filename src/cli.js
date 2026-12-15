import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import {
  runComponentsConfigure,
  runComponentsRollback,
  runComponentsVerify
} from "./global/component-integration-cli.js";
import { runComponentsRetire } from "./global/component-retire.js";
import {
  runComponentsAdopt,
  runComponentsDiff
} from "./global/components-resolve-cli.js";
import {
  printGlobalComponents,
  printGlobalDetect,
  runComponentsImport,
  runComponentsInit,
  runComponentsPack,
  runComponentsValidate,
  runGlobalAdapters,
  runGlobalBackups,
  runGlobalDoctor,
  runGlobalInstall,
  runGlobalRollback,
  runGlobalSetup,
  runGlobalStatus,
  runGlobalSync,
  runGlobalUninstall,
  runGlobalUpgrade,
  runGlobalExplain,
  runGlobalDiff,
  runGlobalPolicy,
  runGlobalHistory,
  runGlobalReport
} from "./global/global-cli.js";
import { runEcosystemUpdatesCheck } from "./global/updates-cli.js";
import { runSelfUpdate } from "./global/self-update.js";
import { applyPolicyToOptions, loadPolicyFile } from "./global/policy.js";
import { resolveHomeDir } from "./global/paths.js";
import { IsolatedScopeError, isolatedLaunchScope } from "./global/team/isolated-scope.js";
import { applyClaudeKit, summarizeClaudeKit } from "./global/hosts/claude-kit.js";
import { runWorkspaceDetect, runWorkspaceDoctor, runWorkspaceInit, runWorkspaceUpdate } from "./workspace-cli.js";
import { runOrchestratorDiagnostics } from "./global/orchestrator.js";
import { runIntelligenceCli } from "./global/intelligence-cli.js";
import { OBSIDIAN_ACTIONS, runObsidianCli } from "./global/obsidian-command.js";
import { runOpenRouterKeyCli } from "./global/observability/openrouter-key.js";
import { runAaKeyCli } from "./global/observability/artificial-analysis-key.js";
import { runGlobalRun, runGlobalRuns } from "./global/runtime/run-cli.js";
import { parseRuntimeArgs } from "./global/runtime/runtime-cli.js";
import { runArchitectCli, runPlansCli } from "./global/architect/architect-cli.js";
import { resolveProjectRoot } from "./global/architect/architect-store.js";
import { runGlobalReview, runGlobalReviews } from "./global/runtime/review/review-cli.js";
import { runGlobalMonitor } from "./global/runtime/monitor/monitor-cli.js";
import { runGlobalAlerts } from "./global/runtime/alerts/alert-cli.js";
import { runGraphifyCli } from "./global/observability/graphify-ops.js";
import { normalizeRunStrategy } from "./global/runtime/run-strategy.js";
import {
  formatCliCommand,
  maybeWarnLegacyCli,
  resolveSuggestedInvocation
} from "./global/brand/cli.js";
import { formatHelpShort, formatHelpAll } from "./global/cli-help.js";
const RETIRED_UI_COMMANDS = new Set(["host", "shell", "ui", "start", "resume", "list", "conversation"]);
const RETIRED_PRODUCT_UI_MESSAGE =
  "The terminal UI was retired. Use `kairo status` or `kairo setup`.";

export { resolveSuggestedInvocation };

const __dirname = dirname(fileURLToPath(import.meta.url));
const packageRoot = resolve(__dirname, "..");
const SCOPES = new Set(["agent-global", "workspace"]);

function shouldRunClaudeSetup(options) {
  const adapters = options.adapters;
  if (Array.isArray(adapters) && !adapters.includes("claude")) return false;
  return existsSync(join(resolveHomeDir(), ".claude"));
}

/** Installs the Claude Code kit (agents and CLAUDE.md section) after setup; only when Claude Code is a target and present. */
async function runClaudeKitStep(options, { strict = false } = {}) {
  if (!shouldRunClaudeSetup(options)) return;
  const homeDir = resolveHomeDir();
  try {
    // The kit registers the baseline plus the active responsibilities of the project setup runs in; outside a project, the baseline only.
    let projectRoot = null;
    try { projectRoot = await resolveProjectRoot(options.cwd); } catch { /* Global setup is valid outside Git. */ }
    const result = await applyClaudeKit({ homeDir, projectRoot, preserveManagedWrappers: true, yes: options.dryRun !== true });
    if (!options.json) for (const line of summarizeClaudeKit(result)) console.log(line);
    return result;
  } catch (error) {
    if (strict) throw error;
    if (!options.json) console.log(`Claude Code kit skipped: ${error.message}`);
  }
}

export async function runCli(argv) {
  // 03A: an isolated home with a link under .harness (or a marker that is not a plain file) refuses every command before any parsing or write.
  // Only `team guard` answers the refusal as its deny answer (the hook that calls it reads one JSON object); every other command throws.
  // MA2 stays current design: `team admission status` and `team admission disable` keep working when the only problem is an admission contract
  // that cannot be read (isolation_requirement_unknown), because they are how that contract is inspected and repaired. This is safe only because
  // isolatedHostScope throws that code only after the marker was validated and the tree walk passed (no symlink and no hard link anywhere
  // under .harness): the code never stands for a link or an invalid marker, which keep their own codes. Both commands only read or rewrite the
  // admission contract of the project and launch nothing. Every other command still throws.
  try { isolatedLaunchScope(resolveHomeDir()); } catch (error) {
    if (error instanceof IsolatedScopeError && error.code === "isolation_requirement_unknown" && argv[0] === "team" && argv[1] === "admission" && (argv[2] === "status" || argv[2] === "disable")) {
      // fall through to the command
    } else {
      if (!(error instanceof IsolatedScopeError) || argv[0] !== "team" || argv[1] !== "guard") throw error;
      console.log(JSON.stringify({ allow: false, reason: error.message }));
      process.exitCode = 1;
      return;
    }
  }
  // Keep the additive test command isolated from legacy command/option parsing.
  if (argv[0] === "test") {
    const { runTestEconomyCli } = await import("./global/team/test-economy.js");
    return runTestEconomyCli(argv.slice(1));
  }
  const { command, options, isImplicitCommand } = parseArgs(argv);
  maybeWarnLegacyCli(process.argv, { json: options.json });

  if (options.help || command === "help") {
    console.log("  team guard --json  Read a tool call JSON from stdin; allow/deny without policy access. Only a native agent launch (Codex spawn_agent, OpenCode task) reads the project's launch authority activation.");
    console.log("  team catalog [--json] [--provider claude] [--refresh | --ack]  Common model catalog: launchable models, hint candidates (discovered, not routable), per-model existence/access/discovery state, the last diff and whether a re-evaluation notice is pending; providerModels lists every Claude and Codex model with its sources, efforts, default effort, context window, lifecycle and configuration keys (adapter::model::effort), and externalEvidence associates the stored Artificial Analysis and LMArena names with those models (unmatched names kept with their reason; LMArena has no numeric weight). Without --refresh or --ack it is read-only: it never probes, refreshes, promotes a model or edits an approved team; team route --refresh records snapshots. --refresh is the explicit refresh of the published sources (Anthropic docs pages, Artificial Analysis free, LMArena; the only network of this command), and refreshes the Codex model list through codex app-server (model/list only; a failed read keeps the last good list; team preflight --refresh also refreshes it), then records the catalog snapshot; it never spawns claude, never runs codex exec, never probes entitlement or aptitude and never edits a team. --ack acknowledges the pending re-evaluation notice (by its digest), appends an ack line to the change log and clears the notice so team route --refresh stops printing it; it keeps all history and snapshots, prints what was acknowledged, exits 0 with a message when nothing is pending, and a later catalog change raises a new notice.");
    console.log("  team task-stash --provider P --model M [--effort LEVEL] [--role R] [--cwd PATH] [--sandbox read-only|workspace-write]  Read a task on stdin, take the core decision for its attempt, write the task and its attempt record and print DIGEST PATH (the router hook hands a wrapper task over as data). Accepts --provider=P and --effort=LEVEL as well.");
    console.log("  team exec [--provider P --model M] [--task-sha256 HEX] [--effort LEVEL] [--cwd PATH] [--role R] [--no-record] [--verify-provider] [--task-id ID] [--sandbox read-only|workspace-write] [--no-git-check] [--output-file PATH] [--search]  Run stdin task on a per-launch model through Kairo. --task-sha256 HEX (the digest printed by team task-stash) refuses the launch unless the stdin task is the one handed over for this attempt, and consumes the hand-over file once. Without a digest, --provider and --model are required; for codex and claude an effort (explicit or routed) must be one the model lists (stored Codex model/list, Anthropic published pages; without a declared list: low, medium, high), otherwise the launch is refused with reason effort_unsupported and nothing is spawned; with --role of an independentReview role, a linked task and an enabled admission file, a provider that wrote for the task is refused before spawn; --no-record leaves ledger rows to the caller; --verify-provider (codex only) records provider evidence in the routing trace; codex only and refused before any spawn when invalid: --sandbox read-only launches Codex read-only (never --approve-for-me), workspace-write and no --sandbox keep the existing launch; --cwd must be an existing directory and its real path is used; --no-git-check lets a directory outside Git run (it relaxes only that requirement); --output-file passes Codex -o an absolute path under a system temporary root; --search enables Codex web search (off by default). TMPDIR, TMP and TEMP must be a real directory of the current user inside a system temporary root.\n  team apply [--cwd PATH] [--yes] [--json]  Apply the approved team to gentle-ai state (odd-* picks) and Claude odd-*.md bridge agents; preview unless --yes.\n  team roles init [--cwd PATH] [--yes] [--json]  After project-team analysis and approval, discover installed agents; preview roles.json unless --yes.\n  team detect-exhaustion --text TEXT [--adapter ID] [--exit-code N]  Read-only JSON provider-limit classification.\n  team record-outcome --agent NAME --adapter ID --model ID --status completed|failed|exhausted [--reason TEXT] [--result pass|fail] [--retry] [--dispatched-alias ALIAS] [--observed-model ID[,ID]] [--track-identity] [--task-id ID] [--execution-id ID] [--cwd PATH]  Record outcome; pass means checks green and review accepted, retry repeats a failed task.\n  team verdict --agent NAME --result pass|fail [--retry] [--execution-id ID] [--cwd PATH] [--json]  Verify latest unresolved outcome; --execution-id ID selects the pending outcome with that execution id and stores executionId, taskId and the admission recomputed now on the verdict row (never refused, result unchanged); without it a verdict earns no task credit; --pending lists pending verdicts; --pending --show-session also shows the private provider session link (thread id) of codex exec outcomes, hidden otherwise.\n  team record-launch --agent NAME --adapter ID --model ID [--dispatched-alias ALIAS] [--track-identity] [--requested-effort LEVEL --effort-applied false] [--launch-class evidence|operational|continuity] [--requested-provider P] [--selected-provider P] [--selection-mode kairo_selector|host_bootstrap_alias|explicit] [--recommended-model ID] [--reassignment-code pacing_downgrade|provider_handover_exhausted|provider_handover_error|explicit_model_overrode] [--task-id ID] [--execution-id ID] [--cwd PATH]  Record subagent work for distribution; identity options add requested, dispatched and observed model fields; --requested-effort with --effort-applied false records the effort a native launch asked for and that the host could not apply (an applied effort is recorded only by team exec); --selection-mode, --recommended-model and --reassignment-code are optional declarations (a value outside the fixed vocabulary is dropped) kept apart from the model that was requested after quota policy; --launch-class operational or continuity rows feed distribution and telemetry only and never count as authorship, review or independence.\n  team record-trace --payload JSON [--cwd PATH]  Record routing observation.\n  team providers [--json] [--cwd PATH]  Read-only provider installation, authentication, model catalog and quota; never runs a model.\n  team route --role ROLE_ID [--host claude-code|codex|opencode|gentle-shell] [--task-id ID --admission-contract 1] [--launch-protocol kairo.launch-directive/v1 --launch-facts JSON] [--cwd PATH] [--json]  Read-only cached route constrained to the active host; no probes or recovery. With a linked task, an independentReview role and an active admission contract (the project file enabled and --admission-contract 1 both required) providers that wrote for the task are excluded and the response lists excludedProviders; with no candidate the decision is WAIT_FOR_INDEPENDENT_REVIEW. Otherwise the route is unchanged; an invalid configuration adds an error on stderr. With --launch-protocol (also accepted by team exec) the answer is one kairo.launch-directive/v1 directive or a kairo.launch-envelope/v1 envelope (contract_inactive, contract_corrupt, protocol_unsupported); --launch-facts carries the declared launch facts as JSON. A successful negotiated answer may also refresh the known-reviewer snapshot (kairo.reviewer-snapshot/v1, <harness home>/.harness/reviewer-snapshots.json, valid at most 24 hours, rewritten only when its content changes or it expired), which the launch hook can read to deny a known Reviewer while the core is unreachable; the snapshot never grants selection, independence or credit and is never written for a project that never enabled admission.\n  team task open --title TEXT [--cwd PATH] [--json]  Register an Architect task (draft, no plan) and print its id; grants no authorship.\n  team task-state --task-id ID [--cwd PATH] [--json]  Read-only provisional state: WAIT_FOR_TASK_IDENTITY, WAIT_FOR_INDEPENDENT_REVIEW or REVIEWED_PENDING_PROVENANCE; never acceptance.\n  team admission enable [--yes]|disable|status [--cwd PATH] [--json] [--launch-protocol kairo.launch-directive/v1]  Per-project admission activation file under the harness home; enable previews unless --yes; enable needs --yes and an interactive terminal on stdin and stdout, so run it in your own terminal (this check prevents accidents and is not a barrier against processes under the same user); disable is the rollback and needs no terminal; enable and disable also refresh the reviewer snapshot (disable invalidates its entry); status with --launch-protocol also reports the activation record and whether the contract is effective for that protocol.\n  team admission activate-isolated --hook-protocol kairo.launch-directive/v1 [--yes] [--cwd PATH] [--json]  Activates admission and the launch authority for this project only for an isolated Kairo home (HARNESS_HOME set, absolute, an existing directory outside the real account home, not the real ~/.harness, owned by you, not shared); anything else is refused before any write (it is not a bypass and never activates the real home). It reuses the enable record (preview unless --yes; --yes needs an interactive terminal), the coordinated activation gate with the launch authority protocol listed, the reviewer snapshot refresh, marks the home isolated (.harness/isolated-home.json: Claude children launched there skip user settings, hooks and MCP and resolve kairo to this checkout) and exits 1 unless the gate readers see admission effective and the authority active; admission disable is the rollback.\n  team delivery authorize --operations OPS [--expires-in 30m] [--remote NAME] [--branch NAME] [--yes] [--cwd PATH] [--json]|revoke [--branch NAME]|status  Delivery authorization (L2 U5, MA55): a human authorizes a bounded set of delivery operations (push, pr-create, pr-comment, release-create, ...) for the project, remote, checked-out branch and commit, until an expiry (at most 24h); only the Deliverer role delivers, and only while a record matches the repository now. authorize previews unless --yes; --yes needs an interactive terminal on stdin and stdout, so run it in your own terminal (this check prevents accidents and is not a barrier against processes under the same user); revoke is the rollback and needs no terminal.\n  team route --agent NAME [--cwd PATH] [--json]  Resolve a catalog agent and return its provider-specific launch target; --provider P constrains qualified selection.\n  team verify-access [--refresh] [--cwd PATH] [--json]  Show cached model access and age; --refresh probes Claude and Codex.\n  team preflight [--refresh] [--cwd PATH] [--json]  Account-level quota, model access and Claude catalog evidence for Claude Code and Codex CLI, each observation with source, observedAt, age and validity (fresh, expired or unknown; unknown or expired is never available). Needs no git repository and no approved team; --cwd is accepted for uniformity. Default: persisted evidence only, no process, no network, writes nothing. --refresh probes Claude (usage, subscription auth) and Codex (usage, model/list) and may write only their evidence stores (usage samples, Codex model last-good, catalog snapshots); it never writes a strategy or the routing-input cache, re-forms a team, runs an aptitude or entitlement probe, approves anything, or touches OpenCode, Cursor or a benchmark source. Exit 1 when a provider or reader reports an error (reported per provider, the other provider is still shown).\n  team default [--json] [--details] [--cwd PATH] [--host claude-code|codex|opencode|gentle-shell] [--level high|medium|low]  The official default team (without flags a short readable view: the team per cell with model, provider and effort, its approval status and the models considered or left out; --details prints the full report below; --json is unchanged): an account-scope recommendation that needs no Git repository, no team analyze, no approved team and no inference. Persisted evidence only: no process, no network, writes nothing, no refresh option (refresh evidence with team preflight --refresh). Seats: the nine official roles, each seated row with its configuration (adapter::model::effort), rank and alternatives compatible with the whole composition (with blocked substitutions and their cause). Master section: the recommended Master Orchestrator for the active host session (--host, KAIRO_HOST or the runtime markers; unknown gives host_unknown) and per host; it never changes the session model. Approval: none, valid (with the Composition Fingerprint, which may change inside the approved scope) or stale with the events that left the scope. Sections, never merged: recommended (seats backed by capability evidence), provisional (seats the versioned standard list or an unmeasured capability filled; never routable), unavailable (roles with no eligible candidate and a structured reason), access and quota (per provider and model, with source, observedAt, age and validity; quota is available only on fresh evidence), launchability (the native launch agent of each seat) and authorization (always granted false: the preset grants no operational permission; governed launches need a Git project with an approved team and admission). --level high|medium|low computes the team for that level of work complexity, demand and depth (never a consumption level or a model power class) with the same selector: high raises the demand floors of the assessment-raised roles (assessment level high) and the effort (risk high); medium (the default; no --level gives the same output) keeps the base floors and effort; low keeps the base floors and lowers the effort one level, never below low and never for an independent-review role. --cwd is accepted and informational. Exit 1 only when an evidence reader reports an error.\n  team default approve [--yes --fingerprint FP] [--json] [--host H]  Versioned approval of the official default team (account scope). Without --yes: preview of the approved scope (policy, providers, models, roles, efforts, alternatives, constraints) and its Approval Fingerprint; writes nothing. With --yes the confirmation must carry the previewed fingerprint (--fingerprint FP) and is refused, writing nothing, when the scope recomputed now has another fingerprint (preview again). Writes one record (next version) under the harness home; needs no Git, writes no project strategy and grants no launch, write or delivery permission.\n  team use default [--global] [--cwd PATH] [--json]  Select the official default team for this project, or with --global for every project without its own selection. Selecting is not approving and never authorizes execution: while the official team is selected, team route answers OFFICIAL_TEAM_BLOCKED (not approved, stale, or not authorized by the Execution Gate) and never falls back to the project team.\n  team use project [--global] [--cwd PATH] [--json]  Return to the specialized project team (its strategy is never rewritten and no analysis runs); with --global, set the global selection back to the project teams.\n  team route --refresh [--cwd PATH] [--json]  Refresh routing inputs (may probe providers).\n  team roles sync [--host ID|all] [--cwd PATH] [--yes] [--json]  Write Kairo-marked role files per host (project scope); preview without --yes.\n  team roles retire [--host ID|all] [--cwd PATH] [--yes] [--json]  Remove only Kairo-marked role files.");
    console.log("  team launches [--json] [--since DURATION|ISO] [--limit N] [--role R] [--cwd PATH]  Read-only view of launches (kairo.effective-launch/v1), joined by execution id from the routing trace, the launch ledger and the verdicts: recommended -> requested (reassignment code and provenance) -> reported (source), identity, selection mode and outcome. recommended is not the executed model; reported is client-declared; served unknown unless attested. Rows written before this record show as legacy. Spawns nothing and writes nothing.");
    console.log("  team consumption collect [--since DURATION|ISO] [--json] [--cwd PATH]  Passive consumption (kairo.consumption/v1): read the local ledger, usage samples, Codex rollouts joined by thread id and any exact Claude transcript key, and append the missing rows to consumption.jsonl in the private home. Tokens are observed only from a provider artifact joined by id and deduplicated by message.id; a launch with no exact key has unknown tokens, never zero. Never spawns a provider or contacts a model; only numbers, ids and opaque references are stored.");
    console.log("  team consumption [--json] [--since DURATION|ISO] [--limit N] [--cwd PATH]  Read-only passive view of the recorded consumption. Observed tokens come from the provider artifact joined by id; a quota snapshot delta is shown as observed only when exactly one recorded launch overlaps, otherwise it is unattributed or concurrent_ambiguous; nothing here changes quota policy. Writes nothing.");
    console.log('  team escalate --goal TEXT --authorized-file PATH --preserved-contract TEXT --acceptance-check TEXT --work-budget TEXT --escalation-condition TEXT --to "Frontier Authority" --reason risk|uncertainty|repeated_failure --evidence TEXT [--decision-taken TEXT] [--cwd PATH] [--json]  Request one frontier decision; list flags may repeat.');
    console.log("\nTeam setup:\n  kairo team onboarding [--json] [--cwd DIR] [--record-ask|--decline] (session onboarding advice; read-only without flags; --record-ask shows each state's text once per project and stores that it was shown, and exits non-zero when that record cannot be written; --decline stores an explicit decision)\n  kairo team analysts\n  kairo team analyze --analyst MODEL --yes [--goal TEXT] [--timeout SECONDS] (60–1800; default 600)\n    An \"Evidence gap:\" line names a seat whose model lacks primary-capability evidence; kairo team approve refuses it until the gap is resolved or acknowledged with kairo team assign --role ROLE --model MODEL --yes.\n  kairo team approve --yes [--proposal ID]\n  kairo team assign --role ROLE --model MODEL [--yes] [--json] [--cwd DIR]\n  kairo team reject --proposal ID\n  kairo team roles init --yes\n  kairo team apply --yes\n  Omit --yes to preview. kairo team show lists the team and, with --json, the automatic re-form log (reform field); a re-form prints one line on the next team show or team route.\n  kairo team check-agent --agent NAME [--model MODEL] [--session-id ID --transcript-path PATH --tool-use-id ID] [--execution-id ID] [--task-id ID] [--cwd PATH] [--json] tells whether a subagent launch is a Kairo role agent and whether billing admits the model it would run; a launch that inherits the parent model needs the three parent flags; with the launch authority active, --execution-id lets a native launch carry a grant (used by the kairo-router hooks).\n  kairo team grant-agent --agent NAME --adapter PROVIDER --model MODEL --execution-id ID [--task-id ID] [--cwd PATH] [--json] takes the launch grant of a native Agent launch; kairo team settle-agent --execution-id ID --status completed|failed|exhausted [--reason TEXT] [--json] settles it (used by the kairo-router hooks).\n  kairo team dispatch [--cwd PATH] [--json] reads an approved plan on stdin, saves it and prints dispatch instructions.\n  kairo team prompt-context [--cwd PATH] reads {prompt,cwd} on stdin and prints short, current CodeGraph context.\n  kairo team running [--watch] [--json] [--cwd PATH] shows active delegated roles, models, providers and elapsed time; watch refreshes every 2 seconds.\n  kairo team running --summary [--json] [--cwd PATH] shows launches per model and provider for today and the last 7 days.\n  kairo team providers [--json] [--cwd PATH] lists provider readiness and whether each is configured for team roles; --enable ID or --disable ID edits the profile teamProviders (default claude,codex).\n  kairo team pacing [--cwd PATH] [--json] [--no-wait] shows quota, local resets and next writer; refreshes missing or stale routing inputs (--no-wait refreshes in the background instead).\n  kairo team plan [--cwd PATH] [--json] shows quota phases (read-only). Add --json for machines.\n  kairo team routes [--cwd PATH] [--json] shows the current cached route of every approved role (read-only; no refresh, no writes).");
    console.log("\n  setup  On a terminal: guided Detect, Configure, Review and apply, Verify flow (asks before changing anything). Off a terminal, or with --dry-run: read-only preview of detected hosts (executable, configuration, authentication), providers, analysts, approved team and ordered bootstrap steps.\n  setup --analyst MODEL --yes  Set up harness + Claude kit, analyze, approve, init roles, sync every detected host and install kairo-router.\n  setup --yes  Reuse an approved team; without one or outside Git, install harness and skip team steps. Without a team, run setup --analyst MODEL --yes next. Kit and router require Claude selected and its .claude directory present; missing claude CLI skips router installation. Stops at first failed step. Explicit --adapters/--components retain legacy setup.");
    console.log("  test affected [--base REF | --stdin] [--run] [--cwd ROOT]  List/run affected tests; unknown impact recommends the full suite.\n  test audit (--run [--cache FILE] | --cache FILE) [--cwd ROOT]  Measure per-file time and report redundancy candidates; --run executes all test files once.");
    printHelp({ all: options.helpAll === true });
    console.log("  obsidian config --vault ABSOLUTE_PATH  Persist the Obsidian vault path (~/.harness/obsidian.json); never guessed.\n  obsidian status [--json]  Read-only summary of the vault Kairo/ folder.\n  obsidian publish [--project NAME] [--project-dir PATH] [--max-per-kind N] [--yes] [--json]  Mirror curated Engram decisions/architecture/bugs and read-only Graphify report (newest N per kind/project, default 10), project hubs (Kairo/projects/NAME.md) and Kairo/Home.md under Kairo/; dry run unless --yes. Refuses notes edited since the last publish; never deletes.");
    console.log("  intelligence aptitude-plan [--json] [--offline] [--authorization request|request-stage-2] [--absolute-timeout-ms N] [--max-output-bytes N]  --offline plans from the routing inputs already persisted for the repository (for example a copied routing-input-cache.json): no network, no provider call, no refresh and no write; the plan adds `offline` (source, cache path, age and state; an observation, never current availability) and `coverage` (both providers, the nine official seats, the on-demand roles, the Master and the evidence each role requires by risk, a planning statement until the evidence policy is decided); --offline is refused with --authorization and on aptitude-run. Dry-run adaptive qualification plan: reads own evidence (reused passes and validated fails are not re-probed), ranks pending candidates by criteria with a justification, prints a plan fingerprint, limits and AA cost estimates; planning is not authorization; 'request' prints the stage-1 binding to authorize, 'request-stage-2' the stage-2 binding resolved from stored stage-1 results; no model runs. --roles A,B limits the plan (and its binding) to those case-sensitive role names; --read-only-roles limits it to roles whose probes have no editable paths. --providers a,b is an experiment scope: it restricts the candidate pool of this one plan to those team providers (for example to validate one provider's execution path), is recorded in the plan and its fingerprint, is never persisted and never names a model (the algorithm still selects; no conditional stage 2 is planned); pass the same --providers to aptitude-run. --absolute-timeout-ms N and --max-output-bytes N (positive integers) bind the owner-approved grant limits into this plan: they set limits.absoluteTimeoutMs/maxOutputBytes values, enter the plan fingerprint and the --authorization request binding, and aptitude-run refuses, before any call, a grant whose absoluteTimeoutMs, maxOutputBytes or maxCalls differs from them; without them the limit values stay null and the plan is unchanged; pass the same flags to aptitude-run so the fresh plan is recomputed identically; the output bound covers the captured transcript, or for Builder and Test Runner the captured provider events, and is not a cap on what the provider generates. --snapshot DIGEST (with request-stage-2) names the stage-1 snapshot stored by the authorized stage-1 run; stage 2 continues from its decisions and is refused, demanding a replan and a new authorization, when the snapshot is missing or the inputs changed materially. Attempt-aware planning: a pass whose served model the provider did not confirm is pending identity reconciliation and is not planned again while the adapter's declared served-identity capability (source and version), the adapter version and the probe contract are unchanged (each candidate shows information and identityReconciliation); an adapter that declares no served-identity source can never reach QUALIFIED, so the plan reports a derived blocker (identity_mechanism_unavailable) with the affected candidates, plans no probe for that adapter, does not promote other candidates to use the budget, and --authorization request and aptitude-run refuse with the blocker named: resolve it before planning more probes.");
    console.log("  statusline  Claude Code status line: reads its JSON on stdin and prints model, context, Claude and Codex quota left, and running delegated work once each. Fails open. Set in Claude Code settings: \"statusLine\": {\"type\": \"command\", \"command\": \"kairo statusline\"}.");
    console.log("  checkpoint --trigger commit|delegate|compact [--command TEXT] [--json] [--cwd PATH]  Used by host hooks: write the checkpoint at a stable point (at most one per feature per 60 seconds); silent, exit 0, never starts or closes a session. --json (commit trigger) prints one result line: written, clean, taskType, feature, head.\n  checkpoint --decide [--cwd PATH]  Used by host hooks: reads that result plus contextPercent as JSON on stdin and prints {suggest, reason, message}; suggests a fresh session at most once per HEAD, only for a feature at a closed delivery with a clean tree, when the context fill reaches session.freshSessionSuggest.feature.contextPercent in .harness/kairo.json (default 40).");
    console.log("  runtime status [--json]  Read-only managed runtime state (valid, absent, corrupt or incompatible) and installation kind, plus pathKairo (the kairo on PATH, its target and whether it is the managed launcher) with a warning when it is not; writes nothing; exit 1 when corrupt or incompatible.\n  runtime install --archive PATH --receipt PATH [--project PATH] [--rebind-user-wrappers] [--activate-codex-guard] [--yes] [--json]  Install or update the managed runtime from a packed archive and its detached receipt for one project (default: the current directory); preview unless --yes (verifies the archive and lists planned changes, writes nothing); with --yes it recovers interrupted transactions, then writes the managed state, the Codex hooks and the owned Claude wrappers and registers the router plugin through the claude CLI in one journaled transaction, rolled back on failure. The same transaction writes the stable launcher <harness home>/managed/bin/kairo (a shell script that reads runtime.json at every call and runs the active runtime; it fails closed and never falls back to another kairo) and rewrites the kairo on PATH to a symlink to it, listed in the preview as: rewrite <PATH kairo> -> <harness home>/managed/bin/kairo; only a symlink into an @kal-elsam/kairo-runtime install or a Kairo launcher file inside the home is replaced, anything else is kept and reported; rollback restores the original exactly.\n  runtime detect [--json]  Read-only facts of a legacy install: the global kairo on PATH (pathKairo says whether it is the managed launcher, with a warning when it is not), the legacy router plugin against the loaded CLI version, the Kairo-marked legacy kit agents and the managed state; writes nothing.\n  runtime migrate --archive PATH --receipt PATH [--project PATH] [--rebind-user-wrappers] [--activate-codex-guard] [--retire-wrapper NAME]... [--yes] [--json]  Migrate a legacy install to the managed runtime: preview unless --yes (lists every add, rewrite and removal, writes nothing); with --yes one journaled transaction installs the managed runtime and removes only the Kairo-marked legacy kit agents (a same-named file without the Kairo marker is kept and reported); a repeat changes nothing and a rollback restores every change. The preview and the transaction include the launcher and the PATH kairo rebind exactly as runtime install does.\n  runtime deactivate [--project PATH] [--yes] [--json]  Deactivate Kairo in one project with the native per-project mechanism (claude plugin disable --scope local) in one journaled transaction; preview unless --yes; the global runtime, the managed state and the other projects are not touched; runtime rollback re-enables it and runtime install --project PATH activates it again; refused without a valid managed runtime or where Kairo is not active.\n  runtime rollback [--yes] [--json]  Undo the last committed managed runtime transaction exactly (a migration included: every removed legacy agent returns byte for byte, a file you created at its path since is kept and reported); preview unless --yes; refused, changing nothing beyond the recovery of interrupted transactions, when the managed state is missing, corrupt, incompatible or changed after that install.");
    console.log("  decisions list [--json] [--cwd PATH]\n  decisions relevant (--text TEXT|--file PATH) [--surface PREFIX] [--json] [--cwd PATH]\n  decisions check (--proposal PATH|--text TEXT) [--surface PREFIX] [--json] [--cwd PATH]\n  decisions add --file PATH --id ID --title TITLE --status STATUS --scope SCOPE --summary TEXT --received-at DATE --status-note TEXT [--approved-at DATE] [--supersedes ID] [--related ID] [--evidence REF] [--alias PHRASE] [--path PREFIX] [--json] [--cwd PATH]\n    List flags repeat. Registration is the authoritative boundary; chat-only proposals are not controlled.\n  context hydrate [--host NAME] [--session ID] [--once] [--source NAME] [--json] [--cwd PATH]\n  context status [--json] [--cwd PATH]  Read-only registry health; hydration suppresses only with --once and --session.");
    console.log("  continue [--feature NAME] [--host claude|codex|gentle-shell] [--model MODEL] [--print] [--cwd PATH]  Write a checkpoint (feature document, next task, branch, last commit, uncommitted count; best-effort Engram save) and start a fresh claude or codex session seeded with a resume prompt. The session model (--model, else the Claude settings model or ANTHROPIC_MODEL for claude, the Codex config model or the account catalog default for codex) is validated by the billing policy and passed explicitly; a blocked or unresolvable model starts nothing and exits 1. --print only prints the prompt (also used when stdout is not a TTY); gentle-shell prints it instead of launching. Never closes the current session.");
    console.log("  intelligence aptitude-run --authorization '<JSON>' [--roles A,B] [--read-only-roles] [--providers a,b] [--absolute-timeout-ms N] [--max-output-bytes N]  Run the authorized role-aptitude probes: every grant is checked (identity and billing through the strict subscription bridge) before any catalog or telemetry discovery; the plan is recomputed and must match the exact plan binding and call cap; a plan whose blocker leaves zero calls is refused naming the blocker; each planned call then runs through the production invoke bridge (a real provider call on the owner's subscription) and the evidence is persisted (exit 1 when it cannot be). Stage 2 needs the stage-1 snapshot binding (snapshotDigest). Pass the same --roles/--read-only-roles/--providers/--absolute-timeout-ms/--max-output-bytes used to request the authorization, otherwise the plan fingerprint mismatches and the run is refused.");
    return;
  }

  // Guard runs before policy/service initialization; stdin is the only input. A native agent launch (Codex spawn_agent, OpenCode task) also
  // passes the launch gate of the project in the working directory (Stage 02 Unit 6); nothing else reads state.
  if (command === "team" && options.teamAction === "guard") {
    const { guardDecision } = await import("./global/team/write-guard.js");
    let decision;
    let input;
    try {
      const { readFileSync } = await import("node:fs");
      input = JSON.parse(readFileSync(0, "utf8"));
    } catch {
      decision = { allow: false, reason: "Invalid tool call JSON on stdin" };
    }
    if (!decision) {
      let homeDir = null;
      try { homeDir = resolveHomeDir(process.env); } catch { homeDir = null; }
      // The execution identity comes from this process's own environment, which the supervisor of `kairo team exec` gave the host process
      // that spawned the hook (scratch-root.js, "Trust"); it is never read from the tool call on stdin.
      const { EXECUTION_ID_ENV } = await import("./global/team/scratch-root.js");
      decision = await guardDecision(input, { homeDir, cwd: options.cwd ?? process.cwd(), executionId: process.env[EXECUTION_ID_ENV] });
    }
    console.log(JSON.stringify(decision));
    if (!decision.allow) process.exitCode = 1;
    return;
  }

  // Pure helper for independently installed host plugins: no policy/home reads.
  if (command === "team" && options.teamAction === "detect-exhaustion") {
    if (typeof options.text !== "string") throw new Error("Missing --text. Use kairo team detect-exhaustion --text TEXT [--adapter ID] [--exit-code N].");
    const { detectExhaustion } = await import("./global/team/exhaustion.js");
    console.log(JSON.stringify(detectExhaustion(options.text, { adapterId: options.adapter, exitCode: options.exitCode })));
    return;
  }

  // Claude Code hook helpers for the kairo-router plugin: policy-free and fail-open on the plugin side.
  if (command === "team" && ["check-agent", "grant-agent", "settle-agent", "dispatch", "prompt-context"].includes(options.teamAction)) {
    const hooks = await import("./global/team/claude-hooks.js");
    if (options.teamAction === "check-agent") await hooks.runTeamCheckAgentCli(options);
    else if (options.teamAction === "grant-agent") await hooks.runTeamGrantAgentCli(options);
    else if (options.teamAction === "settle-agent") await hooks.runTeamSettleAgentCli(options);
    else if (options.teamAction === "dispatch") await hooks.runTeamDispatchCli(options);
    else await hooks.runTeamPromptContextCli(options);
    return;
  }

  // Claude Code status line: stdin JSON in, one line out; fail-open and policy-free.
  if (command === "statusline") {
    const { runStatuslineCli } = await import("./global/team/statusline-cli.js");
    await runStatuslineCli({ cwd: options.cwd });
    return;
  }

  // Managed runtime commands: thin wrappers over src/global/runtime/managed-runtime.js (stage 02 Unit 8).
  if (command === "runtime") {
    const { runRuntimeCli } = await import("./global/runtime/runtime-cli.js");
    process.exitCode = await runRuntimeCli(options);
    return;
  }

  // Context commands are local and policy-free, like continue and checkpoint.
  if (command === "decisions") {
    const { runDecisions } = await import("./global/session/decision-registry.js");
    process.exitCode = await runDecisions(options);
    return;
  }
  if (command === "context") {
    const { runContext } = await import("./global/session/context-hydrate.js");
    process.exitCode = await runContext(options);
    return;
  }

  // Fresh-session restart from the latest checkpoint; never closes the current session.
  if (command === "continue") {
    const { runContinue } = await import("./global/session/continue.js");
    process.exitCode = runContinue({ cwd: options.cwd, feature: options.feature, host: options.continueHost, print: options.print, model: options.model });
    return;
  }

  // Automatic checkpoint at a stable point; called by host hooks, never fails or prints.
  if (command === "checkpoint") {
    if (options.decide) {
      // Fresh-session decision: stdin JSON (the commit trigger's result plus contextPercent) in, one JSON line out. Never fails.
      const { runFreshSessionDecision } = await import("./global/session/fresh-session.js");
      let input = null;
      // On an interactive terminal there is no stdin to read: answer without blocking.
      if (!process.stdin.isTTY) try { input = JSON.parse((await import("node:fs")).readFileSync(0, "utf8")); } catch { /* malformed input never suggests */ }
      console.log(JSON.stringify(runFreshSessionDecision(input, { cwd: options.cwd })));
      process.exitCode = 0;
      return;
    }
    const { runCheckpointTrigger } = await import("./global/session/checkpoint-trigger.js");
    process.exitCode = runCheckpointTrigger({ cwd: options.cwd, trigger: options.trigger, command: options.triggerCommand, json: options.json });
    return;
  }

  const packageManifest = await readPackageManifest();

  if (options.version || command === "version") {
    console.log(packageManifest.version);
    return;
  }

  const optionsWithPolicy = await applyCommandPolicy(command, options);
  const invoke = resolveSuggestedInvocation(packageManifest.name);

  switch (command) {
    case "team": {
      if (optionsWithPolicy.teamAction === "exec") {
        const { runTeamExecCli } = await import("./global/team/team-exec.js");
        process.exitCode = await runTeamExecCli(optionsWithPolicy);
        return;
      }
      if (["onboarding", "analysts", "analyze", "show", "approve", "reject", "rebuild", "assign", "plan", "routes", "pacing", "running", "launches", "consumption", "providers", "catalog", "verify-access", "preflight", "default", "use", "escalate"].includes(optionsWithPolicy.teamAction)) {
        const { runTeamCli } = await import("./global/team/team-cli.js");
        await runTeamCli(optionsWithPolicy);
        return;
      }
      if (optionsWithPolicy.teamAction === "roles") {
        if (optionsWithPolicy.rolesAction === "init") {
          const { runTeamRolesInitCli } = await import("./global/team/roles-init.js");
          await runTeamRolesInitCli(optionsWithPolicy);
          return;
        }
        const { runTeamRolesCli } = await import("./global/hosts/roles-cli.js");
        await runTeamRolesCli(optionsWithPolicy);
        return;
      }
      if (optionsWithPolicy.teamAction === "apply") {
        const { runTeamApplyCli } = await import("./global/team/team-apply.js");
        await runTeamApplyCli(optionsWithPolicy);
        return;
      }
      if (optionsWithPolicy.teamAction === "admission") {
        // Only a negotiated status (--launch-protocol) reports the activation record; the plain status output is unchanged.
        if (optionsWithPolicy.admissionAction === "status" && optionsWithPolicy.launchProtocol !== undefined) {
          const { runLaunchAdmissionStatusCli } = await import("./global/team/launch-decision.js");
          await runLaunchAdmissionStatusCli(optionsWithPolicy);
          return;
        }
        const { runAdmissionCli } = await import("./global/team/admission-contract.js");
        await runAdmissionCli(optionsWithPolicy);
        return;
      }
      if (optionsWithPolicy.teamAction === "delivery") {
        const { runDeliveryCli } = await import("./global/team/delivery-authorization.js");
        await runDeliveryCli(optionsWithPolicy);
        return;
      }
      if (optionsWithPolicy.teamAction === "task") {
        const { runTaskOpenCli } = await import("./global/team/task-identity.js");
        await runTaskOpenCli(optionsWithPolicy);
        return;
      }
      if (optionsWithPolicy.teamAction === "task-state") {
        const { runTaskStateCli } = await import("./global/team/task-governance.js");
        await runTaskStateCli(optionsWithPolicy);
        return;
      }
      if (optionsWithPolicy.teamAction === "verdict") {
        const { runVerdictCli } = await import("./global/team/launch-ledger.js");
        await runVerdictCli(optionsWithPolicy);
        return;
      }
      if (optionsWithPolicy.teamAction === "record-outcome") {
        const { runRecordOutcomeCli } = await import("./global/team/launch-ledger.js");
        await runRecordOutcomeCli(optionsWithPolicy);
        return;
      }
      if (optionsWithPolicy.teamAction === "record-trace") {
        const { runRecordTraceCli } = await import("./global/team/routing-trace.js");
        await runRecordTraceCli(optionsWithPolicy);
        return;
      }
      if (optionsWithPolicy.teamAction === "task-stash") {
        const { runTaskStashCli } = await import("./global/team/team-exec.js");
        process.exitCode = await runTaskStashCli(optionsWithPolicy);
        return;
      }
      if (optionsWithPolicy.teamAction === "record-launch") {
        const { runRecordLaunchCli } = await import("./global/team/launch-ledger.js");
        await runRecordLaunchCli(optionsWithPolicy);
        return;
      }
      const { runTeamRouteCli } = await import("./global/team/routing-input-cache.js");
      await runTeamRouteCli(optionsWithPolicy);
      return;
    }
    case "host":
    case "shell":
    case "ui":
    case "start":
    case "resume":
    case "list":
    case "conversation":
      console.log(RETIRED_PRODUCT_UI_MESSAGE);
      process.exitCode = isImplicitCommand ? 0 : 1;
      return;
    case "orchestrator":
      await runOrchestratorDiagnostics({
        homeDir: resolveHomeDir(),
        workspaceRoot: optionsWithPolicy.cwd,
        packageName: packageManifest.name,
        packageRoot,
        cliVersion: packageManifest.version,
        json: optionsWithPolicy.json
      });
      return;
    case "run":
      await runGlobalRun(optionsWithPolicy, packageManifest);
      return;
    case "runs":
      await runGlobalRuns(optionsWithPolicy, packageManifest);
      return;
    case "architect":
      await runArchitectCli(optionsWithPolicy);
      return;
    case "plans":
      await runPlansCli(optionsWithPolicy);
      return;
    case "review":
      await runGlobalReview(optionsWithPolicy, packageManifest);
      return;
    case "reviews":
      await runGlobalReviews(optionsWithPolicy, packageManifest);
      return;
    case "monitor":
      await runGlobalMonitor(optionsWithPolicy, packageManifest, { packageRoot });
      return;
    case "alerts":
      await runGlobalAlerts(optionsWithPolicy);
      return;
    case "graphify":
      await runGraphifyCli(optionsWithPolicy, packageManifest);
      return;
    case "mcp": {
      const { runMcpCli } = await import("./global/mcp-install.js");
      await runMcpCli(buildMcpCliOptions(optionsWithPolicy, {
        packageRoot,
        packageName: packageManifest.name,
        version: packageManifest.version
      }));
      return;
    }
    case "connections": {
      const { buildConnectionsReport } = await import("./global/connections.js");
      const { printJson } = await import("./global/json-output.js");
      const { commandHeader } = await import("./global/brand/index.js");
      const report = await buildConnectionsReport({
        workspaceRoot: optionsWithPolicy.cwd,
        packageRoot,
        packageName: packageManifest.name,
        cliVersion: packageManifest.version,
        client: optionsWithPolicy.mcpClient ?? "cursor"
      });
      if (optionsWithPolicy.json) {
        printJson(report);
      } else {
        console.log(commandHeader("Connections"));
        for (const c of report.connections) {
          console.log(`${c.label} · ${c.state}`);
          console.log(`  ${c.access}`);
          if (c.detail) console.log(`  ${c.detail}`);
        }
      }
      return;
    }
    case "next": {
      const { runNextCli } = await import("./global/next/next-cli.js");
      await runNextCli({
        cwd: optionsWithPolicy.cwd,
        json: optionsWithPolicy.json === true,
        mcpClient: optionsWithPolicy.mcpClient ?? "cursor"
      });
      return;
    }
    case "control-plane": {
      const { runControlPlaneCli } = await import("./global/control-plane/cli.js");
      await runControlPlaneCli({
        cwd: optionsWithPolicy.cwd,
        json: optionsWithPolicy.json === true,
        mcpClient: optionsWithPolicy.mcpClient ?? "cursor"
      });
      return;
    }
    case "fleet": {
      const fleetAction = optionsWithPolicy.fleetAction ?? "show";
      if (fleetAction === "set") {
        const { runFleetSet } = await import("./global/fleet-set.js");
        await runFleetSet({
          platform: optionsWithPolicy.fleetPlatform,
          agent: optionsWithPolicy.fleetAgent ?? optionsWithPolicy.agent,
          model: optionsWithPolicy.model,
          yes: optionsWithPolicy.yes === true,
          dryRun: optionsWithPolicy.dryRun === true,
          json: optionsWithPolicy.json === true
        });
        return;
      }
      if (fleetAction === "configure") {
        const { runFleetConfigure } = await import("./global/fleet-configure.js");
        await runFleetConfigure({
          yes: optionsWithPolicy.yes === true,
          json: optionsWithPolicy.json === true,
          platforms: optionsWithPolicy.fleetPlatforms ?? null,
          from: optionsWithPolicy.fleetFrom ?? "profile",
          assignmentsRaw: optionsWithPolicy.fleetAssignments ?? null,
          codexModel: optionsWithPolicy.fleetCodexModel ?? null
        });
        return;
      }
      if (fleetAction === "models") {
        const { runFleetModels } = await import("./global/fleet-configure.js");
        await runFleetModels({
          json: optionsWithPolicy.json === true,
          profile: optionsWithPolicy.fleetProfile === true
        });
        return;
      }
      const { buildFleetReport, formatFleetText } = await import("./global/observability/fleet-probe.js");
      const { printJson } = await import("./global/json-output.js");
      const report = await buildFleetReport({
        includeVariants: optionsWithPolicy.includeVariants === true
      });
      if (optionsWithPolicy.json) {
        printJson(report);
      } else {
        console.log(formatFleetText(report, {
          verbose: optionsWithPolicy.verbose === true || optionsWithPolicy.includeVariants === true
        }));
      }
      return;
    }
    case "intelligence":
      await runIntelligenceCli(optionsWithPolicy, packageManifest);
      return;
    case "obsidian":
      await runObsidianCli(optionsWithPolicy);
      return;
    case "openrouter-key": {
      const outcome = await runOpenRouterKeyCli({ action: options.openRouterKeyAction, homeDir: resolveHomeDir(), json: options.json === true });
      if (outcome.exitCode) process.exitCode = outcome.exitCode;
      return;
    }
    case "aa-key": {
      const outcome = await runAaKeyCli({ action: options.aaKeyAction, homeDir: resolveHomeDir(), json: options.json === true });
      if (outcome.exitCode) process.exitCode = outcome.exitCode;
      return;
    }
    case "setup": {
      if (!options.adaptersExplicit && !options.componentsExplicit) {
        const { runSetupBootstrap } = await import("./global/team/setup-bootstrap.js");
        await runSetupBootstrap(optionsWithPolicy, {
          setupHarness: opts => runGlobalSetup(opts, packageManifest, packageRoot),
          packageRoot,
          manifest: packageManifest,
          shouldRunClaudeSetup,
          setupClaudeKit: opts => runClaudeKitStep(opts, { strict: true })
        });
        return;
      }
      const outcome = await runGlobalSetup(optionsWithPolicy, packageManifest, packageRoot);
      if (!outcome?.cancelled) await runClaudeKitStep(optionsWithPolicy);
      return;
    }
    case "status":
      await runGlobalStatus(packageRoot, {
        workspaceRoot: optionsWithPolicy.cwd,
        json: optionsWithPolicy.json,
        cliVersion: packageManifest.version
      });
      return;
    case "sync":
      await runGlobalSync(optionsWithPolicy, packageManifest, packageRoot);
      return;
    case "upgrade":
      await runGlobalUpgrade(optionsWithPolicy, packageManifest, packageRoot);
      return;
    case "updates":
      await runEcosystemUpdatesCheck(optionsWithPolicy, packageManifest);
      return;
    case "install":
      await dispatchByScope(options, "agent-global", {
        "agent-global": () => runGlobalInstall(options, packageManifest, packageRoot),
        workspace: () => runWorkspaceInit(options, packageManifest, packageRoot, invoke)
      });
      return;
    case "init":
      await dispatchByScope(options, "workspace", {
        "agent-global": () => runGlobalInstall(options, packageManifest, packageRoot),
        workspace: () => runWorkspaceInit(options, packageManifest, packageRoot, invoke)
      });
      return;
    case "update":
      if (options.scope === "workspace") {
        await runWorkspaceUpdate(options, packageManifest, packageRoot);
        return;
      }
      await runSelfUpdate({
        packageName: packageManifest.name,
        cliVersion: packageManifest.version,
        yes: optionsWithPolicy.yes === true,
        json: optionsWithPolicy.json === true
      });
      return;
    case "doctor":
      await dispatchByScope(options, "agent-global", {
        "agent-global": () => runGlobalDoctor(packageRoot, {
          workspaceRoot: options.cwd,
          json: options.json,
          cliVersion: packageManifest.version
        }),
        workspace: () => runWorkspaceDoctor(options)
      });
      return;
    case "uninstall":
      if (options.scope === "workspace") {
        throw new Error('Workspace uninstall is not supported yet. Remove workspace files manually or via git.');
      }
      await runGlobalUninstall(options, packageManifest);
      return;
    case "detect":
      printGlobalDetect();
      console.log("");
      await runWorkspaceDetect(options, invoke);
      return;
    case "adapters":
      await runGlobalAdapters({
        json: options.json,
        cliVersion: packageManifest.version
      });
      return;
    case "explain":
      await runGlobalExplain({
        json: options.json,
        cliVersion: packageManifest.version
      });
      return;
    case "diff":
      await runGlobalDiff({
        packageManifest,
        packageRoot,
        json: options.json,
        workspaceRoot: options.cwd
      });
      return;
    case "backups":
      await runGlobalBackups();
      return;
    case "history":
      await runGlobalHistory(options, packageManifest);
      return;
    case "rollback":
      await runGlobalRollback(options, packageManifest);
      return;
    case "components":
      await dispatchComponentsCommand(options, invoke);
      return;
    case "policy":
      await runGlobalPolicy(options, packageManifest);
      return;
    case "report":
      await runGlobalReport({
        packageManifest,
        packageRoot,
        json: options.json,
        workspaceRoot: options.cwd,
        historyLimit: options.limit,
        outPath: options.outPath
      });
      return;
    default:
      throw new Error(`Unknown command "${command}". Run "${invoke} help".`);
  }
}

async function dispatchByScope(options, defaultScope, handlers) {
  const scope = options.scope ?? defaultScope;
  const handler = handlers[scope];
  await handler();
}

async function dispatchComponentsCommand(options, invoke) {
  switch (options.componentsAction) {
    case null:
      printGlobalComponents({ workspaceRoot: options.cwd });
      return;
    case "validate":
      runComponentsValidate({ workspaceRoot: options.cwd });
      return;
    case "init":
      await runComponentsInit(options);
      return;
    case "pack":
      await runComponentsPack(options);
      return;
    case "import":
      await runComponentsImport(options);
      return;
    case "configure":
      await runComponentsConfigure({ ...options, packageRoot });
      return;
    case "verify":
      await runComponentsVerify({ ...options, packageRoot });
      return;
    case "adopt":
      await runComponentsAdopt({ ...options, packageRoot });
      return;
    case "diff":
      await runComponentsDiff({ ...options, packageRoot });
      return;
    case "rollback":
      await runComponentsRollback(options);
      return;
    case "retire": {
      const manifest = await readPackageManifest();
      await runComponentsRetire({
        ...options, packageRoot, packageName: manifest.name, cliVersion: manifest.version
      });
      return;
    }
    default:
      throw new Error(
        `Unknown components action "${options.componentsAction}". Run "${invoke} help".`
      );
  }
}

async function applyCommandPolicy(command, options) {
  if (!new Set(["setup", "sync", "upgrade"]).has(command)) {
    return options;
  }

  const homeDir = resolveHomeDir();
  const rawPolicy = await loadPolicyFile(homeDir);
  const merged = applyPolicyToOptions(options, rawPolicy);
  // A policy file that does not declare components must not turn the catalog defaults into an explicit selection:
  // the run then keeps the saved selection of an existing install.
  if (!options.componentsExplicit && rawPolicy?.components == null) {
    return { ...merged, components: options.components, noDefaultComponents: options.noDefaultComponents };
  }
  return merged;
}

async function readPackageManifest() {
  return JSON.parse(await readFile(resolve(packageRoot, "package.json"), "utf8"));
}

function resolveImplicitCommand(args) {
  if (argsWantsWorkspaceScope(args)) {
    return "init";
  }
  if (hasImplicitSetupFlags(args)) {
    return "setup";
  }
  return "host";
}

function hasImplicitSetupFlags(args) {
  const setupFlags = new Set([
    "--dry-run",
    "--yes",
    "-y",
    "--confirm",
    "--simple",
    "--no-preflight",
    "--all-adapters",
    "--no-default-components",
    "--detect"
  ]);

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (setupFlags.has(arg)) return true;
    if (arg.startsWith("--mode=")) return true;
    if (arg.startsWith("--adapters=") || arg.startsWith("--agents=")) return true;
    if (arg.startsWith("--components=")) return true;
    if (arg === "--mode" || arg === "--adapters" || arg === "--agents" || arg === "--components") {
      return true;
    }
  }

  return false;
}

function argsWantsWorkspaceScope(args) {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--scope=workspace") return true;
    if (arg === "--scope" && args[index + 1] === "workspace") return true;
  }
  return false;
}

export function buildMcpCliOptions(options = {}, extras = {}) {
  return {
    mcpAction: options.mcpAction ?? "serve",
    mcpClient: options.mcpClient ?? "cursor",
    mcpBind: options.mcpBind,
    mcpProjectScope: options.mcpProjectScope === true,
    yes: options.yes === true,
    json: options.json === true,
    cwd: options.cwd,
    cwdExplicit: options.cwdExplicit,
    workspaceBound: options.workspaceBound === true,
    ...extras
  };
}

/** Render legacy help without advertising retired launchers. */
function printHelp({ all = false } = {}) {
  const help = all ? formatHelpAll() : formatHelpShort();
  console.log(help
    .replace(/Open the unified workspace/g, "Terminal UI retired; use kairo status or kairo setup")
    .replace(/Unified Kairo workspace \(TTY, ratatui\)\./g, "Terminal UI retired; use kairo status or kairo setup.")
    .replace(/^.*(?:Unified workspace|unified workspace session|ratatui only).*\n/gm, "")
    .replace(/^.*\bui \[--cwd.*\n/gm, "")
    .replace("## Agents & runs", "Retired: host, shell, ui, start, resume, list and conversation no longer launch a terminal UI.\nUse kairo status or kairo setup.\n\n## Agents & runs"));
}

export function parseArgs(argv) {
  const args = [...argv];
  const firstArg = args[0];
  const implicitCommand = !firstArg || firstArg.startsWith("-");
  const rawCommand = implicitCommand ? resolveImplicitCommand(args) : args.shift();
  const command = normalizeCommand(rawCommand);
  const options = {
    cwd: process.cwd(),
    cwdExplicit: false,
    workspaceBound: false,
    scope: null,
    mode: "standard",
    modeExplicit: false,
    detect: implicitCommand,
    adapters: null,
    allAdapters: false,
    components: null,
    componentsAction: null,
    componentId: null,
    receiptId: null,
    persona: null,
    label: null,
    outPath: null,
    bundlePath: null,
    noDefaultComponents: false,
    force: false,
    dryRun: false,
    yes: false,
    confirm: false,
    overwriteConflicts: false,
    preflight: true,
    preflightExplicit: false,
    yesExplicit: false,
    confirmExplicit: false,
    adaptersExplicit: false,
    componentsExplicit: false,
    json: false,
    apply: false,
    snapshot: null,
    policyAction: null,
    policyKey: null,
    policyValue: null,
    historyAction: null,
    historyCommand: null,
    historyEventAction: null,
    limit: null,
    simple: false,
    help: false,
    helpAll: false,
    version: false,
    interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    aaKeyAction: null,
    obsidianAction: null,
    obsidianVault: null,
    obsidianProject: null,
    intelligenceAction: null,
    intelligenceTask: null,
    intelligencePrompt: null,
    intelligencePaths: [],
    runsAction: null,
    runId: null,
    plansAction: null,
    taskId: null,
    reviewId: null,
    lineage: null,
    reviewsAction: null,
    confirmImport: false,
    alertsAction: null,
    alertId: null,
    confirmResolve: false,
    confirmDismiss: false,
    graphifyAction: null, graphifyArgs: [], graphifyBudget: null, graphPath: null,
    updatesAction: "check",
    mcpAction: "serve",
    mcpClient: "cursor",
    fleetAction: "show",
    fleetPlatform: null,
    fleetAgent: null,
    fleetPlatforms: null,
    fleetFrom: "profile",
    fleetAssignments: null,
    fleetCodexModel: null,
    fleetProfile: false,
    includeVariants: false,
    verbose: false,
    base: null,
    commit: null,
    staged: false,
    failOn: null,
    agent: null,
    task: null,
    model: null,
    strategy: "direct",
    intelligenceBackend: null,
    permissions: null,
    allowUnsafePermissions: false,
    captureTranscript: false,
    follow: false,
    wait: true,
    activeOnly: false,
    timeoutMs: null,
    includePrivate: false,
    cloudConsent: false,
    port: null,
    legacyCockpit: false,
    ratatui: false,
    piHost: false
  };

  if (command === "decisions" || command === "context") {
    parseContinuityArgs(command, args, options);
    return { command, options, isImplicitCommand: implicitCommand };
  }

  if (command === "runtime") {
    parseRuntimeArgs(args, options);
    return { command, options, isImplicitCommand: implicitCommand };
  }

  if (RETIRED_UI_COMMANDS.has(command)) {
    // Retired commands only print the retirement notice; ignore their old positional arguments.
    while (args.length > 0 && !args[0].startsWith("-")) args.shift();
  }

  if (command === "team") {
    const teamAction = args.shift();
    if (teamAction === "roles") {
      options.teamAction = "roles";
      options.rolesAction = args.shift();
    } else if (["guard", "exec", "apply", "record-trace", "record-launch", "record-outcome", "verdict", "detect-exhaustion", "onboarding", "analysts", "analyze", "show", "approve", "reject", "rebuild", "assign", "plan", "routes", "pacing", "running", "launches", "consumption", "providers", "catalog", "check-agent", "grant-agent", "settle-agent", "dispatch", "prompt-context", "verify-access", "preflight", "default", "use", "escalate", "task-state", "task-stash"].includes(teamAction)) {
      options.teamAction = teamAction;
      if (teamAction === "consumption" && args[0] && !args[0].startsWith("-")) options.consumptionAction = args.shift();
      // G4 (T14): kairo team default approve; G5 (T15): kairo team use default|project (the target is checked by the command).
      if (teamAction === "default" && args[0] === "approve") { args.shift(); options.defaultAction = "approve"; }
      if (teamAction === "use" && args[0] && !args[0].startsWith("-")) options.useTarget = args.shift();
    } else if (teamAction === "admission") {
      options.teamAction = "admission";
      options.admissionAction = args.shift();
      if (!["enable", "disable", "status", "activate", "activate-isolated"].includes(options.admissionAction)) throw new Error("Use kairo team admission enable [--yes], kairo team admission disable, kairo team admission activate [--hook-protocol V] or kairo team admission status [--json] [--cwd PATH].");
    } else if (teamAction === "delivery") {
      options.teamAction = "delivery";
      options.deliveryAction = args.shift();
      if (!["authorize", "revoke", "status"].includes(options.deliveryAction)) throw new Error("Use kairo team delivery authorize --operations OPS [--expires-in 30m] [--remote NAME] [--branch NAME] [--yes], kairo team delivery revoke [--branch NAME] or kairo team delivery status [--json] [--cwd PATH].");
    } else if (teamAction === "task") {
      options.teamAction = "task";
      options.taskAction = args.shift();
      if (options.taskAction !== "open") throw new Error("Use kairo team task open --title TEXT [--cwd PATH] [--json].");
    } else if (teamAction !== "route") {
      throw new Error("Use kairo team escalate --goal TEXT --authorized-file PATH --preserved-contract TEXT --acceptance-check TEXT --work-budget TEXT --escalation-condition TEXT --to " + '"Frontier Authority"' + " --reason risk|uncertainty|repeated_failure --evidence TEXT [--json], kairo team verify-access [--refresh], kairo team preflight [--refresh] [--cwd PATH] [--json], kairo team default [--json] [--details] [--cwd PATH] [--level high|medium|low], kairo team default approve [--yes --fingerprint FP], kairo team use default|project [--global], kairo team guard --json, kairo team exec --provider P --model M, kairo team apply, kairo team onboarding [--json] [--cwd DIR], kairo team analysts, kairo team analyze --analyst MODEL, kairo team show, kairo team plan, kairo team routes, kairo team pacing, kairo team running, kairo team launches, kairo team check-agent --agent NAME, kairo team grant-agent --agent NAME --adapter ID --model ID --execution-id ID, kairo team settle-agent --execution-id ID --status completed|failed|exhausted, kairo team dispatch, kairo team prompt-context, kairo team approve, kairo team assign --role ROLE --model MODEL [--yes], kairo team reject --proposal ID, kairo team providers [--json] [--cwd PATH] [--enable ID|--disable ID], kairo team route --role ROLE_ID, kairo team route --refresh, kairo team record-launch --agent NAME --adapter ID --model ID, kairo team record-outcome --agent NAME --adapter ID --model ID --status completed|failed|exhausted, kairo team verdict --agent NAME --result pass|fail [--execution-id ID] or --pending, kairo team task open --title TEXT, kairo team task-state --task-id ID [--json], kairo team admission enable|disable|status, or kairo team roles init|sync|retire.");
    }
  }
  if (command === "components") {
    parseComponentsAction(args, options);
  }

  if (command === "policy") {
    parsePolicyAction(args, options);
  }

  if (command === "history") {
    parseHistoryAction(args, options);
  }

  if (command === "runs") {
    parseRunsAction(args, options);
  }

  if (command === "plans") {
    parsePlansAction(args, options);
  }

  if (command === "reviews") {
    parseReviewsAction(args, options);
  }

  if (command === "intelligence") {
    parseIntelligenceAction(args, options);
  }

  if (command === "obsidian") parseObsidianAction(args, options);
  if (command === "aa-key" || command === "openrouter-key") parseAaKeyAction(args, options, command);

  if (command === "monitor") {
    parseMonitorAction(args, options);
  }

  if (command === "alerts") {
    parseAlertsAction(args, options);
  }

  if (command === "graphify") parseGraphifyAction(args, options);
  if (command === "updates") parseUpdatesAction(args, options);
  if (command === "mcp") parseMcpAction(args, options);
  if (command === "fleet") parseFleetAction(args, options);

  if (command === "help") {
    while (args[0] === "all" || args[0] === "--all") {
      options.helpAll = true;
      args.shift();
    }
  }

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];

    if (arg === "--cwd") {
      options.cwd = resolve(args[++index]);
      options.cwdExplicit = true;
    }
    else if (arg === "--analyst") {
      if (!args[index + 1] || args[index + 1].startsWith("--")) throw new Error("Pick one with kairo team analyze --analyst MODEL.");
      options.analyst = args[++index];
    }
    else if (arg === "--proposal") {
      if (!args[index + 1] || args[index + 1].startsWith("--")) throw new Error("Use kairo team approve --yes --proposal ID.");
      options.proposal = args[++index];
    }
    else if (arg.startsWith("--proposal=")) {
      options.proposal = arg.slice("--proposal=".length);
      if (!options.proposal) throw new Error("Use kairo team approve --yes --proposal ID.");
    }
    else if (arg.startsWith("--analyst=")) {
      options.analyst = arg.slice("--analyst=".length);
      if (!options.analyst) throw new Error("Pick one with kairo team analyze --analyst MODEL.");
    }
    else if (command === "team" && options.teamAction === "escalate" && /^--(goal|authorized-file|preserved-contract|decision-taken|acceptance-check|work-budget|escalation-condition|to|reason|evidence)(=|$)/.test(arg)) {
      const [flag, ...inline] = arg.split("=");
      const value = inline.length ? inline.join("=") : args[index + 1]?.startsWith("--") ? undefined : args[++index];
      const lists = { "--authorized-file": "authorizedFiles", "--preserved-contract": "preservedContracts", "--decision-taken": "decisionsTaken", "--acceptance-check": "acceptanceChecks" };
      const fields = { "--goal": "goal", "--work-budget": "workBudget", "--escalation-condition": "escalationCondition", "--to": "to", "--reason": "reason", "--evidence": "evidence" };
      // Leave missing values to the shared handoff validator for typed JSON refusals.
      if (lists[flag]) (options[lists[flag]] ??= []).push(value);
      else options[fields[flag]] = value;
    }
    else if (arg === "--goal") {
      if (!args[index + 1] || args[index + 1].startsWith("--")) throw new Error("Use kairo team analyze --goal TEXT.");
      options.goal = args[++index];
    }
    else if (arg.startsWith("--goal=")) {
      options.goal = arg.slice("--goal=".length);
      if (!options.goal) throw new Error("Use kairo team analyze --goal TEXT.");
    }
    else if (arg === "--workspace-bound") options.workspaceBound = true;
    else if (arg === "--scope") options.scope = parseScope(args[++index]);
    else if (arg.startsWith("--scope=")) options.scope = parseScope(arg.slice("--scope=".length));
    else if (arg === "--mode") {
      options.mode = args[++index];
      options.modeExplicit = true;
    } else if (arg.startsWith("--mode=")) {
      options.mode = arg.slice("--mode=".length);
      options.modeExplicit = true;
    } else if (arg === "--detect") options.detect = true;
    else if (arg === "--all-adapters") {
      options.allAdapters = true;
      options.adapters = null;
      options.adaptersExplicit = true;
    } else if (arg === "--adapters" || arg === "--agents") {
      options.adapters = parseAdapters(args[++index]);
      options.adaptersExplicit = true;
    } else if (arg.startsWith("--adapters=")) {
      options.adapters = parseAdapters(arg.slice("--adapters=".length));
      options.adaptersExplicit = true;
    } else if (arg.startsWith("--agents=")) {
      options.adapters = parseAdapters(arg.slice("--agents=".length));
      options.adaptersExplicit = true;
    } else if (arg === "--components") {
      options.components = parseAdapters(args[++index]);
      options.componentsExplicit = true;
    } else if (arg.startsWith("--components=")) {
      options.components = parseAdapters(arg.slice("--components=".length));
      options.componentsExplicit = true;
    } else if (arg === "--no-default-components") {
      options.noDefaultComponents = true;
      options.componentsExplicit = true;
    } else if (arg === "--force") options.force = true;
    else if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--overwrite-conflicts") options.overwriteConflicts = true;
    else if (arg === "--json") options.json = true;
    else if (arg === "--include-variants") options.includeVariants = true;
    else if (arg === "--platforms") options.fleetPlatforms = args[++index];
    else if (arg.startsWith("--platforms=")) options.fleetPlatforms = arg.slice("--platforms=".length);
    else if (arg === "--from") options.fleetFrom = args[++index];
    else if (arg.startsWith("--from=")) options.fleetFrom = arg.slice("--from=".length);
    else if (arg === "--assignments") options.fleetAssignments = args[++index];
    else if (arg.startsWith("--assignments=")) options.fleetAssignments = arg.slice("--assignments=".length);
    else if (arg === "--codex-model") options.fleetCodexModel = args[++index];
    else if (arg.startsWith("--codex-model=")) options.fleetCodexModel = arg.slice("--codex-model=".length);
    else if (arg === "--profile") options.fleetProfile = true;
    else if (arg === "--verbose") options.verbose = true;
    else if (arg === "--platform") options.fleetPlatform = args[++index];
    else if (arg.startsWith("--platform=")) options.fleetPlatform = arg.slice("--platform=".length);
    else if (arg === "--client") {
      options.mcpClient = args[++index];
    } else if (arg.startsWith("--client=")) {
      options.mcpClient = arg.slice("--client=".length);
    } else if (arg === "--bind") {
      options.mcpBind = args[++index] ?? "";
    } else if (arg.startsWith("--bind=")) {
      options.mcpBind = arg.slice("--bind=".length);
    } else if (arg === "--project-scope") {
      options.mcpProjectScope = true;
    } else if (arg === "--yes" || arg === "-y") {
      options.yes = true;
      options.yesExplicit = true;
    } else if (arg === "--confirm") {
      options.confirm = true;
      options.confirmExplicit = true;
    } else if (arg === "--no-preflight") {
      options.preflight = false;
      options.preflightExplicit = true;
    } else if (arg === "--apply") options.apply = true;
    else if (arg === "--to") options.snapshot = args[++index];
    else if (arg.startsWith("--to=")) options.snapshot = arg.slice("--to=".length);
    else if (arg === "--receipt") options.receiptId = args[++index];
    else if (arg.startsWith("--receipt=")) options.receiptId = arg.slice("--receipt=".length);
    else if (arg === "--persona") options.persona = parsePersona(args[++index]);
    else if (arg.startsWith("--persona=")) options.persona = parsePersona(arg.slice("--persona=".length));
    else if (arg === "--limit") options.limit = parsePositiveInt(args[++index], "limit");
    else if (arg.startsWith("--limit=")) options.limit = parsePositiveInt(arg.slice("--limit=".length), "limit");
    else if (arg === "--command" && command !== "checkpoint") options.historyCommand = args[++index];
    else if (arg.startsWith("--command=") && command !== "checkpoint") options.historyCommand = arg.slice("--command=".length);
    else if (arg === "--action") options.historyEventAction = args[++index];
    else if (arg.startsWith("--action=")) options.historyEventAction = arg.slice("--action=".length);
    else if (arg === "--label") options.label = args[++index];
    else if (arg.startsWith("--label=")) options.label = arg.slice("--label=".length);
    else if (arg === "--out") options.outPath = resolve(args[++index]);
    else if (arg.startsWith("--out=")) options.outPath = resolve(arg.slice("--out=".length));
    else if (arg === "--simple") options.simple = true;
    else if (arg === "--task" || arg.startsWith("--task=")) {
      const taskValue = arg.startsWith("--task=") ? arg.slice("--task=".length) : args[++index];
      if (command === "run" || command === "architect") options.task = taskValue;
      else options.intelligenceTask = taskValue;
    }
    else if (arg === "--authorization" && command === "intelligence") options.aptitudeAuthorization = args[++index] ?? "";
    else if (arg.startsWith("--authorization=") && command === "intelligence") options.aptitudeAuthorization = arg.slice("--authorization=".length);
    else if (arg === "--no-record" && command === "team") options.noRecord = true;
    else if (arg === "--verify-provider" && command === "team") options.verifyProvider = true;
    else if (command === "team" && options.teamAction === "exec" && (arg === "--task-sha256" || arg.startsWith("--task-sha256="))) {
      if (options.taskSha256 !== undefined) throw new Error("Repeated --task-sha256.");
      const value = requireFlagValue("--task-sha256", arg === "--task-sha256" ? args[++index] : arg.slice("--task-sha256=".length));
      if (!/^[0-9a-f]{64}$/.test(value)) throw new Error("Invalid --task-sha256. Use the 64 lowercase hex characters of the task digest.");
      options.taskSha256 = value;
    }
    // Explicit Codex adapter options of team exec. Each is accepted once only and never passes through: the adapter builds its own flags from validated fields.
    else if (command === "team" && ["exec", "task-stash"].includes(options.teamAction) && (arg === "--sandbox" || arg.startsWith("--sandbox="))) {
      if (options.sandbox !== undefined) throw new Error("Repeated --sandbox.");
      options.sandbox = requireFlagValue("--sandbox", arg === "--sandbox" ? args[++index] : arg.slice("--sandbox=".length));
    }
    else if (command === "team" && options.teamAction === "exec" && (arg === "--output-file" || arg.startsWith("--output-file="))) {
      if (options.outputFile !== undefined) throw new Error("Repeated --output-file.");
      options.outputFile = requireFlagValue("--output-file", arg === "--output-file" ? args[++index] : arg.slice("--output-file=".length));
    }
    else if (arg === "--search" && command === "team" && options.teamAction === "exec") {
      if (options.search !== undefined) throw new Error("Repeated --search.");
      options.search = true;
    }
    else if (arg === "--no-git-check" && command === "team" && options.teamAction === "exec") {
      if (options.noGitCheck !== undefined) throw new Error("Repeated --no-git-check.");
      options.noGitCheck = true;
    }
    else if (arg === "--roles" && command === "intelligence") options.aptitudeRoles = parseRoleList(args[++index]);
    else if (arg.startsWith("--roles=") && command === "intelligence") options.aptitudeRoles = parseRoleList(arg.slice("--roles=".length));
    else if (arg === "--read-only-roles" && command === "intelligence") options.aptitudeReadOnlyRoles = true;
    else if (arg === "--offline" && command === "intelligence") options.aptitudeOffline = true;
    else if (arg === "--providers" && command === "intelligence") options.aptitudeProviders = parseProviderList(args[++index]);
    else if (arg.startsWith("--providers=") && command === "intelligence") options.aptitudeProviders = parseProviderList(arg.slice("--providers=".length));
    else if (arg === "--absolute-timeout-ms" && command === "intelligence") options.aptitudeAbsoluteTimeoutMs = parseGrantLimit("--absolute-timeout-ms", args[++index]);
    else if (arg.startsWith("--absolute-timeout-ms=") && command === "intelligence") options.aptitudeAbsoluteTimeoutMs = parseGrantLimit("--absolute-timeout-ms", arg.slice("--absolute-timeout-ms=".length));
    else if (arg === "--max-output-bytes" && command === "intelligence") options.aptitudeMaxOutputBytes = parseGrantLimit("--max-output-bytes", args[++index]);
    else if (arg.startsWith("--max-output-bytes=") && command === "intelligence") options.aptitudeMaxOutputBytes = parseGrantLimit("--max-output-bytes", arg.slice("--max-output-bytes=".length));
    else if (arg === "--snapshot" && command === "intelligence") options.aptitudeSnapshot = args[++index] ?? "";
    else if (arg.startsWith("--snapshot=") && command === "intelligence") options.aptitudeSnapshot = arg.slice("--snapshot=".length);
    else if (arg === "--vault" && command === "obsidian") options.obsidianVault = args[++index];
    else if (arg.startsWith("--vault=") && command === "obsidian") options.obsidianVault = arg.slice("--vault=".length);
    else if (arg === "--project" && command === "obsidian") options.obsidianProject = args[++index];
    else if (arg.startsWith("--project=") && command === "obsidian") options.obsidianProject = arg.slice("--project=".length);
    else if (arg === "--project-dir" && command === "obsidian") options.obsidianProjectDir = args[++index];
    else if (arg.startsWith("--project-dir=") && command === "obsidian") options.obsidianProjectDir = arg.slice("--project-dir=".length);
    else if ((arg === "--max-per-kind" || arg.startsWith("--max-per-kind=")) && command === "obsidian") {
      const value = arg === "--max-per-kind" ? args[++index] : arg.slice("--max-per-kind=".length);
      if (!/^\d+$/.test(value ?? "") || Number(value) < 1 || Number(value) > 1000) throw new Error("--max-per-kind must be an integer from 1 to 1000.");
      options.obsidianMaxPerKind = Number(value);
    }
    else if (arg === "--prompt") options.intelligencePrompt = args[++index];
    else if (arg.startsWith("--prompt=")) options.intelligencePrompt = arg.slice("--prompt=".length);
    else if (arg === "--paths") options.intelligencePaths = parsePathList(args[++index]);
    else if (arg.startsWith("--paths=")) options.intelligencePaths = parsePathList(arg.slice("--paths=".length));
    else if ((arg === "--text" || arg === "--exit-code") && command === "team" && options.teamAction === "detect-exhaustion") {
      if (args[index + 1] === undefined || args[index + 1].startsWith("--")) throw new Error(`Missing value for ${arg}.`);
      const value = args[++index];
      if (arg === "--text") options.text = value;
      else {
        if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error("Invalid --exit-code. Use a nonnegative integer.");
        options.exitCode = Number(value);
      }
    }
    else if ((arg.startsWith("--text=") || arg.startsWith("--exit-code=")) && command === "team" && options.teamAction === "detect-exhaustion") {
      const value = arg.slice(arg.indexOf("=") + 1);
      if (arg.startsWith("--text=")) options.text = value;
      else {
        if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error("Invalid --exit-code. Use a nonnegative integer.");
        options.exitCode = Number(value);
      }
    }
    else if (arg === "--watch" && command === "team" && options.teamAction === "running") options.watch = true;
    else if (arg === "--summary" && command === "team" && options.teamAction === "running") options.summary = true;
    else if (arg === "--no-wait" && command === "team" && options.teamAction === "pacing") options.noWait = true;
    else if ((arg === "--enable" || arg === "--disable") && command === "team" && options.teamAction === "providers") {
      if (!args[index + 1] || args[index + 1].startsWith("--")) throw new Error(`Missing value for ${arg}.`);
      options[arg.slice(2)] = args[++index];
    }
    else if (arg === "--record-ask" && command === "team" && options.teamAction === "onboarding") options.recordAsk = true;
    else if (arg === "--decline" && command === "team" && options.teamAction === "onboarding") options.decline = true;
    else if (arg === "--pending" && command === "team" && options.teamAction === "verdict") options.pending = true;
    // Explicit inspection of the private provider session link (thread id) of pending exec outcomes; hidden otherwise.
    else if (arg === "--show-session" && command === "team" && options.teamAction === "verdict") options.showSession = true;
    else if (arg === "--retry" && command === "team" && ["record-outcome", "verdict"].includes(options.teamAction)) options.retry = true;
    else if ((arg === "--status" || arg === "--reason" || arg === "--result") && command === "team" && (options.teamAction === "record-outcome" || (options.teamAction === "settle-agent" && arg !== "--result") || (options.teamAction === "verdict" && arg === "--result"))) {
      if (!args[index + 1] || args[index + 1].startsWith("--")) throw new Error(`Missing value for ${arg}.`);
      options[arg.slice(2)] = args[++index];
    }
    else if ((arg.startsWith("--status=") || arg.startsWith("--reason=") || arg.startsWith("--result=")) && command === "team" && (options.teamAction === "record-outcome" || (options.teamAction === "verdict" && arg.startsWith("--result=")))) {
      const [name, ...value] = arg.slice(2).split("=");
      if (!value.join("=")) throw new Error(`Missing value for --${name}.`);
      options[name] = value.join("=");
    }
    else if (arg === "--provider" && command === "team" && [undefined, "exec", "route", "catalog", "task-stash"].includes(options.teamAction)) options.provider = args[++index];
    else if (arg.startsWith("--provider=") && command === "team" && [undefined, "exec", "route", "catalog", "task-stash"].includes(options.teamAction)) options.provider = arg.slice("--provider=".length);
    else if (arg === "--adapter" && command === "team") options.adapter = args[++index];
    else if (arg.startsWith("--adapter=") && command === "team") options.adapter = arg.slice("--adapter=".length);
    else if (arg === "--observed-model" && command === "team" && options.teamAction === "record-launch") throw new Error("--observed-model is only valid with record-outcome: a launch has not run yet, so nothing can be observed.");
    else if ((arg === "--selection-mode" || arg === "--recommended-model" || arg === "--reassignment-code") && command === "team" && options.teamAction === "record-launch") {
      if (!args[index + 1] || args[index + 1].startsWith("--")) throw new Error(`Missing value for ${arg}.`);
      options[{ "--selection-mode": "selectionMode", "--recommended-model": "recommendedModel", "--reassignment-code": "reassignmentCode" }[arg]] = args[++index];
    }
    else if (arg === "--since" && command === "team" && ["launches", "consumption"].includes(options.teamAction)) {
      if (!args[index + 1] || args[index + 1].startsWith("--")) throw new Error("Missing value for --since.");
      options.since = args[++index];
    }
    else if (arg.startsWith("--since=") && command === "team" && ["launches", "consumption"].includes(options.teamAction)) {
      if (!arg.slice("--since=".length)) throw new Error("Missing value for --since.");
      options.since = arg.slice("--since=".length);
    }
    // L2 T6b follow-up (L26): a native launch records the effort its route asked for and that it was not applied. Only `false` is accepted: an applied effort
    // is recorded by `team exec`, where it is bound to the launch, never declared by a caller.
    else if ((arg === "--requested-effort" || arg === "--effort-applied") && command === "team" && options.teamAction === "record-launch") {
      if (!args[index + 1] || args[index + 1].startsWith("--")) throw new Error(`Missing value for ${arg}.`);
      const value = args[++index];
      if (arg === "--effort-applied") {
        if (value !== "false") throw new Error("--effort-applied only accepts false on record-launch: an applied effort is recorded by team exec, where it is bound to the launch.");
        options.effortApplied = false;
      } else options.requestedEffort = value;
    }
    else if ((arg === "--dispatched-alias" || arg === "--observed-model") && command === "team" && ["record-launch", "record-outcome"].includes(options.teamAction)) {
      if (!args[index + 1] || args[index + 1].startsWith("--")) throw new Error(`Missing value for ${arg}.`);
      options[arg === "--observed-model" ? "observedModel" : "dispatchedAlias"] = args[++index];
    }
    else if (command === "team" && [undefined, "exec", "record-launch", "record-outcome", "task-state", "grant-agent", "check-agent"].includes(options.teamAction) && (arg === "--task-id" || arg.startsWith("--task-id="))) {
      options.taskId = arg === "--task-id" ? (args[index + 1] && !args[index + 1].startsWith("--") ? args[++index] : "") : arg.slice("--task-id=".length);
    }
    else if (command === "team" && ["record-launch", "record-outcome", "verdict", "check-agent", "grant-agent", "settle-agent"].includes(options.teamAction) && (arg === "--execution-id" || arg.startsWith("--execution-id="))) {
      options.executionId = arg === "--execution-id" ? (args[index + 1] && !args[index + 1].startsWith("--") ? args[++index] : "") : arg.slice("--execution-id=".length);
    }
    else if (command === "team" && [undefined, "route"].includes(options.teamAction) && arg === "--local-only") options.localOnly = true;
    else if (command === "team" && [undefined, "route"].includes(options.teamAction) && (arg === "--admission-contract" || arg.startsWith("--admission-contract="))) {
      options.admissionContract = arg === "--admission-contract" ? (args[index + 1] && !args[index + 1].startsWith("--") ? args[++index] : "") : arg.slice("--admission-contract=".length);
    }
    else if (command === "team" && ([undefined, "route", "exec"].includes(options.teamAction) || (options.teamAction === "admission" && options.admissionAction === "status")) && (arg === "--launch-protocol" || arg.startsWith("--launch-protocol="))) {
      options.launchProtocol = arg === "--launch-protocol" ? (args[index + 1] && !args[index + 1].startsWith("--") ? args[++index] : "") : arg.slice("--launch-protocol=".length);
    }
    else if (command === "team" && options.teamAction === "admission" && ["activate", "activate-isolated"].includes(options.admissionAction) && (arg === "--hook-protocol" || arg.startsWith("--hook-protocol="))) {
      options.hookProtocol = arg === "--hook-protocol" ? (args[index + 1] && !args[index + 1].startsWith("--") ? args[++index] : "") : arg.slice("--hook-protocol=".length);
    }
    else if (command === "team" && [undefined, "route"].includes(options.teamAction) && (arg === "--launch-facts" || arg.startsWith("--launch-facts="))) {
      options.launchFacts = arg === "--launch-facts" ? args[++index] : arg.slice("--launch-facts=".length);
    }
    else if (command === "team" && options.teamAction === "delivery" && ["--operations", "--expires-in", "--remote", "--branch"].some(name => arg === name || arg.startsWith(`${name}=`))) {
      const name = ["--operations", "--expires-in", "--remote", "--branch"].find(item => arg === item || arg.startsWith(`${item}=`));
      const field = { "--operations": "operations", "--expires-in": "expiresIn", "--remote": "remote", "--branch": "branch" }[name];
      options[field] = arg === name ? (args[index + 1] && !args[index + 1].startsWith("--") ? args[++index] : "") : arg.slice(name.length + 1);
    }
    else if (command === "team" && options.teamAction === "task" && (arg === "--title" || arg.startsWith("--title="))) {
      options.title = arg === "--title" ? (args[index + 1] && !args[index + 1].startsWith("--") ? args[++index] : "") : arg.slice("--title=".length);
    }
    else if (command === "team" && options.teamAction === "record-launch" && ["--launch-class", "--requested-provider", "--selected-provider"].includes(arg)) {
      if (!args[index + 1] || args[index + 1].startsWith("--")) throw new Error(`Missing value for ${arg}.`);
      const value = args[++index];
      if (arg === "--launch-class" && !["evidence", "operational", "continuity"].includes(value)) throw new Error("--launch-class must be evidence, operational or continuity.");
      options[arg === "--launch-class" ? "launchClass" : arg === "--requested-provider" ? "requestedProvider" : "selectedProvider"] = value;
    }
    else if (arg === "--track-identity" && command === "team" && ["record-launch", "record-outcome"].includes(options.teamAction)) options.trackIdentity = true;
    else if (arg === "--payload" && command === "team" && options.teamAction === "record-trace") options.payload = args[++index];
    else if (arg === "--agent") options.agent = args[++index];
    else if (arg.startsWith("--agent=")) options.agent = arg.slice("--agent=".length);
    else if (arg === "--effort" && command === "team" && ["exec", "task-stash"].includes(options.teamAction)) options.effort = requireFlagValue("--effort", args[++index]);
    else if (arg.startsWith("--effort=") && command === "team" && ["exec", "task-stash"].includes(options.teamAction)) options.effort = requireFlagValue("--effort", arg.slice("--effort=".length));
    else if (arg === "--session-id" && command === "team" && options.teamAction === "check-agent") options.sessionId = requireFlagValue("--session-id", args[++index]);
    else if (arg === "--transcript-path" && command === "team" && options.teamAction === "check-agent") options.transcriptPath = requireFlagValue("--transcript-path", args[++index]);
    else if (arg === "--tool-use-id" && command === "team" && options.teamAction === "check-agent") options.toolUseId = requireFlagValue("--tool-use-id", args[++index]);
    else if (arg === "--model" && command === "continue") options.model = requireFlagValue("--model", args[++index]);
    else if (arg.startsWith("--model=") && command === "continue") options.model = requireFlagValue("--model", arg.slice("--model=".length));
    else if (arg === "--model") options.model = args[++index];
    else if (arg.startsWith("--model=")) options.model = arg.slice("--model=".length);
    else if (arg === "--refresh" && command === "team" && options.teamAction === "default") throw new Error("kairo team default has no --refresh option: it reads persisted evidence only. Run kairo team preflight --refresh to refresh provider evidence (it needs your authorization).");
    else if (arg === "--refresh" && command === "team") options.refresh = true;
    else if (arg === "--details" && command === "team" && options.teamAction === "default") options.details = true;
    else if (arg === "--level" && command === "team" && options.teamAction === "default") options.presetLevel = requireFlagValue("--level", args[++index]);
    else if (arg.startsWith("--level=") && command === "team" && options.teamAction === "default") options.presetLevel = requireFlagValue("--level", arg.slice("--level=".length));
    else if (arg === "--ack" && command === "team" && options.teamAction === "catalog") options.ack = true;
    else if (arg === "--global" && command === "team" && options.teamAction === "use") options.global = true;
    else if (arg === "--fingerprint" && command === "team" && options.teamAction === "default" && options.defaultAction === "approve") options.fingerprint = requireFlagValue("--fingerprint", args[++index]);
    else if (arg.startsWith("--fingerprint=") && command === "team" && options.teamAction === "default" && options.defaultAction === "approve") options.fingerprint = requireFlagValue("--fingerprint", arg.slice("--fingerprint=".length));
    else if (arg === "--feature" && command === "continue") options.feature = requireFlagValue("--feature", args[++index]);
    else if (arg.startsWith("--feature=") && command === "continue") options.feature = requireFlagValue("--feature", arg.slice("--feature=".length));
    else if (arg === "--print" && command === "continue") options.print = true;
    else if (arg === "--decide" && command === "checkpoint") options.decide = true;
    else if (arg === "--trigger" && command === "checkpoint") options.trigger = requireFlagValue("--trigger", args[++index]);
    else if (arg === "--command" && command === "checkpoint") options.triggerCommand = requireFlagValue("--command", args[++index]);
    else if (arg === "--host" && command === "continue") options.continueHost = requireFlagValue("--host", args[++index]);
    else if (arg.startsWith("--host=") && command === "continue") options.continueHost = requireFlagValue("--host", arg.slice("--host=".length));
    else if (arg === "--host" && command === "team") options.roleHost = requireFlagValue("--host", args[++index]);
    else if (arg.startsWith("--host=") && command === "team") options.roleHost = requireFlagValue("--host", arg.slice("--host=".length));
    else if (arg === "--role") options.role = args[++index];
    else if (arg.startsWith("--role=")) options.role = arg.slice("--role=".length);
    else if (arg === "--strategy") {
      options.strategy = normalizeRunStrategy(requireFlagValue("--strategy", args[++index]));
    } else if (arg.startsWith("--strategy=")) {
      options.strategy = normalizeRunStrategy(
        requireFlagValue("--strategy", arg.slice("--strategy=".length))
      );
    }
    else if (arg === "--backend") options.intelligenceBackend = args[++index] ?? "";
    else if (arg.startsWith("--backend=")) options.intelligenceBackend = arg.slice("--backend=".length);
    else if (arg === "--permissions") options.permissions = parsePathList(args[++index]);
    else if (arg.startsWith("--permissions=")) options.permissions = parsePathList(arg.slice("--permissions=".length));
    else if (arg === "--bundle") options.bundlePath = resolve(args[++index]);
    else if (arg.startsWith("--bundle=")) options.bundlePath = resolve(arg.slice("--bundle=".length));
    else if (arg === "--graph") options.graphPath = resolve(args[++index]);
    else if (arg.startsWith("--graph=")) options.graphPath = resolve(arg.slice("--graph=".length));
    else if (arg === "--budget") options.graphifyBudget = requireFlagValue("--budget", args[++index]);
    else if (arg.startsWith("--budget=")) options.graphifyBudget = requireFlagValue("--budget", arg.slice("--budget=".length));
    else if (arg === "--confirm-import") options.confirmImport = true;
    else if (arg === "--confirm-resolve") options.confirmResolve = true;
    else if (arg === "--confirm-dismiss") options.confirmDismiss = true;
    else if (arg === "--allow-unsafe-permissions") options.allowUnsafePermissions = true;
    else if (arg === "--capture-transcript") options.captureTranscript = true;
    else if (arg === "--follow") options.follow = true;
    else if (arg === "--no-wait") options.wait = false;
    else if (arg === "--active-only") options.activeOnly = true;
    else if (arg === "--timeout") options.timeoutMs = parseTimeout(args[++index], command, options.teamAction);
    else if (arg.startsWith("--timeout=")) options.timeoutMs = parseTimeout(arg.slice("--timeout=".length), command, options.teamAction);
    else if (arg === "--include-private") options.includePrivate = true;
    else if (arg === "--cloud-consent") options.cloudConsent = true;
    else if (arg === "--port") options.port = parsePositiveInt(args[++index], "port");
    else if (arg.startsWith("--port=")) options.port = parsePositiveInt(arg.slice("--port=".length), "port");
    else if (arg === "--base") options.base = requireFlagValue("--base", args[++index]);
    else if (arg.startsWith("--base=")) options.base = requireFlagValue("--base", arg.slice("--base=".length));
    else if (arg === "--commit") options.commit = requireFlagValue("--commit", args[++index]);
    else if (arg.startsWith("--commit=")) {
      options.commit = requireFlagValue("--commit", arg.slice("--commit=".length));
    } else if (arg === "--staged") options.staged = true;
    else if (arg === "--fail-on") options.failOn = requireFlagValue("--fail-on", args[++index]);
    else if (arg.startsWith("--fail-on=")) {
      options.failOn = requireFlagValue("--fail-on", arg.slice("--fail-on=".length));
    }
    else if (arg === "--legacy-cockpit") {
      throw new Error(`--legacy-cockpit is no longer supported. ${RETIRED_PRODUCT_UI_MESSAGE}`);
    }
    else if (arg === "--ratatui") options.ratatui = true;
    else if (arg === "--pi" || arg === "--pi-host") {
      throw new Error(`--pi / --pi-host is no longer supported. ${RETIRED_PRODUCT_UI_MESSAGE}`);
    }
    else if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--all") options.helpAll = true;
    else if (arg === "--version" || arg === "-v") options.version = true;
    else throw new Error(`Unknown option "${arg}".`);
  }

  if ((command === "run" || command === "architect") && !options.task && args.length > 0) {
    options.task = args.join(" ").trim();
  }

  if (command === "reviews" && options.reviewsAction === "import" && !options.bundlePath) {
    throw new Error(
      `Missing --bundle. Use: ${formatCliCommand("reviews import --bundle <path> --confirm-import")}`
    );
  }

  if (command === "graphify" && !options.graphPath) {
    throw new Error(`Missing --graph. Use: ${formatCliCommand("graphify <query|path|explain> ... --graph <path>")}`);
  }

  return { command, options, isImplicitCommand: implicitCommand };
}

const FREE_TEXT_FLAGS = new Set(["--text", "--title", "--summary", "--status-note", "--session"]);

/** Strictly scoped flags: none leak into existing commands' shared parser. */
function parseContinuityArgs(command, args, options) {
  const action = args.shift();
  const actions = command === "decisions" ? ["list", "relevant", "check", "add"] : ["hydrate", "status"];
  if (!actions.includes(action)) throw new Error("Use kairo " + command + " " + actions.join("|") + ".");
  options.action = action;
  const fields = { "--cwd": "cwd" };
  const repeat = {};
  if (command === "context" && action === "hydrate") Object.assign(fields, {
    "--host": "host", "--session": "session", "--source": "source", "--refresh-after": "refreshAfter"
  });
  if (command === "decisions" && ["relevant", "check"].includes(action)) {
    Object.assign(fields, { "--text": "text", [action === "check" ? "--proposal" : "--file"]: action === "check" ? "proposal" : "file" });
    repeat["--surface"] = "surfaces";
  }
  if (command === "decisions" && action === "add") {
    Object.assign(fields, { "--file": "file", "--id": "id", "--title": "title", "--status": "status",
      "--summary": "summary", "--received-at": "receivedAt", "--status-note": "statusNote", "--approved-at": "approvedAt" });
    Object.assign(repeat, { "--scope": "scope", "--supersedes": "supersedes", "--related": "relatedDecisions",
      "--evidence": "evidenceRefs", "--alias": "aliases", "--path": "paths" });
    options.scope = [];
  }
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token === "--json") { options.json = true; continue; }
    if (token === "--help" || token === "-h") { options.help = true; continue; }
    if (token === "--once" && command === "context" && action === "hydrate") { options.once = true; continue; }
    const equal = token.indexOf("=");
    const flag = equal < 0 ? token : token.slice(0, equal);
    if (!Object.hasOwn(fields, flag) && !Object.hasOwn(repeat, flag)) throw new Error("Unsupported option for " + command + " " + action + ": " + flag);
    const value = equal < 0 ? args[++index] : token.slice(equal + 1);
    // Free text is taken verbatim, even with a leading dash; empty proposal text is valid.
    const freeText = FREE_TEXT_FLAGS.has(flag);
    if (value === undefined || (!freeText && value.startsWith("--")) || (!value && flag !== "--text")) throw new Error("Missing value for " + flag + ".");
    if (repeat[flag]) (options[repeat[flag]] ??= []).push(value);
    else options[fields[flag]] = flag === "--cwd" ? resolve(value) : value;
  }
  if (options.refreshAfter !== undefined) {
    const seconds = Number(options.refreshAfter);
    if (!/^\d+$/.test(String(options.refreshAfter)) || !Number.isSafeInteger(seconds)) throw new Error("--refresh-after needs a whole number of seconds.");
    options.refreshAfter = seconds;
  }
}

const RETIRE_ACCEPTED_OPTIONS = new Set(["--dry-run", "--yes", "-y", "--json", "--help", "-h", "--cwd"]);

/** `components retire` takes only --dry-run, --yes and --json (plus --cwd and help); anything else is refused, not ignored. */
function rejectUnsupportedRetireOptions(args) {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--cwd") {
      index += 1;
      continue;
    }
    if (!arg.startsWith("-")) continue;
    const name = arg.split("=")[0];
    if (name === "--cwd" || (RETIRE_ACCEPTED_OPTIONS.has(arg))) continue;
    throw new Error(
      `components retire accepts only --dry-run, --yes and --json; "${name}" is not supported. Nothing was changed.`
    );
  }
}

function parseComponentsAction(args, options) {
  const action = args[0];
  if (!action || action.startsWith("-")) return;

  args.shift();
  options.componentsAction = action;

  if (action === "init" || action === "pack") {
    const componentId = args[0];
    if (!componentId || componentId.startsWith("-")) {
      const usage = action === "init"
        ? `${formatCliCommand("components init <id> --label \"My Label\"")}`
        : formatCliCommand("components pack <id> --out <file>");
      throw new Error(`Missing component id. Use: ${usage}`);
    }
    options.componentId = args.shift();
    return;
  }

  if (action === "import") {
    const bundlePath = args[0];
    if (!bundlePath || bundlePath.startsWith("-")) {
      throw new Error(`Missing bundle path. Use: ${formatCliCommand("components import <file>")}`);
    }
    options.bundlePath = resolve(args.shift());
    return;
  }

  if (action === "validate") return;

  if (action === "configure" || action === "verify" || action === "rollback"
    || action === "adopt" || action === "diff" || action === "retire") {
    const componentId = args[0];
    if (!componentId || componentId.startsWith("-")) {
      throw new Error(
        `Missing component id. Use: ${formatCliCommand(`components ${action} <component-id>`)}`
      );
    }
    options.componentId = args.shift();
    if (action === "retire") rejectUnsupportedRetireOptions(args);
    return;
  }

  throw new Error(`Unknown components action "${action}". Use validate, init, pack, import, configure, verify, adopt, diff, or rollback.`);
}

function parsePolicyAction(args, options) {
  const action = args[0];

  if (!action || action.startsWith("-")) {
    options.policyAction = "show";
    return;
  }

  args.shift();

  if (action === "set") {
    options.policyAction = "set";
    const key = args[0];
    const value = args[1];

    if (!key || key.startsWith("-") || !value || value.startsWith("-")) {
      throw new Error(`Missing policy key or value. Use: ${formatCliCommand("policy set <key> <value>")}`);
    }

    options.policyKey = args.shift();
    options.policyValue = args.shift();
    return;
  }

  if (action === "reset") {
    options.policyAction = "reset";
    return;
  }

  throw new Error(`Unknown policy action "${action}". Use set or reset.`);
}

function parseHistoryAction(args, options) {
  const action = args[0];

  if (!action || action.startsWith("-")) {
    options.historyAction = "list";
    return;
  }

  if (action === "last") {
    args.shift();
    options.historyAction = "last";
    return;
  }

  throw new Error(`Unknown history action "${action}". Use last or omit for the full log.`);
}

function parseRunsAction(args, options) {
  const action = args[0];

  if (!action || action.startsWith("-")) {
    options.runsAction = "list";
    return;
  }

  if (!new Set(["list", "show", "stop"]).has(action)) {
    throw new Error(`Unknown runs action "${action}". Use list, show, or stop.`);
  }

  args.shift();
  options.runsAction = action;

  if (action === "show" || action === "stop") {
    const runId = args[0];
    if (!runId || runId.startsWith("-")) {
      throw new Error(`Missing run id. Use: ${formatCliCommand(`runs ${action} <runId>`)}`);
    }
    options.runId = args.shift();
  }
}

function parsePlansAction(args, options) {
  const action = args[0];
  if (!action || action.startsWith("-")) {
    options.plansAction = "list";
    return;
  }
  if (!new Set(["list", "show", "approve", "reject", "execute", "cancel", "result"]).has(action)) {
    throw new Error(`Unknown plans action "${action}". Use list, show, approve, reject, execute, cancel, or result.`);
  }
  args.shift();
  options.plansAction = action;
  if (action !== "list") {
    const taskId = args[0];
    if (!taskId || taskId.startsWith("-")) {
      throw new Error(`Missing task id. Use: ${formatCliCommand(`plans ${action} <taskId>`)}`);
    }
    options.taskId = args.shift();
  }
}

function parseReviewsAction(args, options) {
  const action = args[0];
  if (!action || action.startsWith("-")) {
    options.reviewsAction = "list";
    return;
  }
  if (!new Set(["list", "show", "verify", "export", "import"]).has(action)) {
    throw new Error(`Unknown reviews action "${action}". Use list, show, verify, export, or import.`);
  }
  args.shift();
  options.reviewsAction = action;
  if (action === "show" || action === "verify") {
    const reviewId = args[0];
    if (!reviewId || reviewId.startsWith("-")) {
      throw new Error(`Missing review id. Use: ${formatCliCommand(`reviews ${action} <reviewId>`)}`);
    }
    options.reviewId = args.shift();
  }
  if (action === "export") {
    const lineage = args[0];
    if (!lineage || lineage.startsWith("-")) {
      throw new Error(
        `Missing lineage. Use: ${formatCliCommand("reviews export <lineage> --out <path>")}`
      );
    }
    options.lineage = args.shift();
  }
}

function parseMonitorAction(args, options) {
  const action = args[0];
  if (!action || action.startsWith("-")) {
    options.monitorAction = "status";
    return;
  }
  if (!new Set(["enable", "disable", "status", "tick"]).has(action)) {
    throw new Error(`Unknown monitor action "${action}". Use enable, disable, status, or tick.`);
  }
  args.shift();
  options.monitorAction = action;
}

function parseAlertsAction(args, options) {
  const action = args[0];
  if (!action || action.startsWith("-") || !new Set(["resolve", "dismiss"]).has(action)) {
    throw new Error(`Unknown alerts action "${action ?? ""}". Use resolve or dismiss.`);
  }
  args.shift();
  options.alertsAction = action;
  const alertId = args[0];
  if (!alertId || alertId.startsWith("-")) {
    throw new Error(`Missing alert id. Use: ${formatCliCommand(`alerts ${action} <alertId>`)}`);
  }
  options.alertId = args.shift();
}

function parseIntelligenceAction(args, options) {
  const action = args[0];
  if (!action || action.startsWith("-")) {
    options.intelligenceAction = "status";
    return;
  }

  args.shift();
  const allowed = new Set(["status", "models", "context", "route", "ask", "aptitude-plan", "aptitude-run"]);
  if (!allowed.has(action)) {
    throw new Error(`Unknown intelligence action "${action}". Use status, models, context, route, ask, aptitude-plan, or aptitude-run.`);
  }
  options.intelligenceAction = action;
}

const AA_KEY_ACTIONS = ["set", "status", "check", "remove"];

// A key mistyped as an argument must never reach an error message (the bin entry
// prints it and the terminal keeps it). Every token is validated here, in any
// position, and the error names only the command, the allowed actions and flags.
function parseAaKeyAction(args, options, command = "aa-key") {
  let action = null;
  const flags = [];
  for (const token of args) {
    if (token === "--json" || token === "--help" || token === "-h") flags.push(token);
    else if (action === null && AA_KEY_ACTIONS.includes(token)) action = token;
    else {
      throw new Error(
        `${command} does not accept that argument; the key is never accepted on the command line (pipe it on standard input or use the hidden prompt). ${formatCliCommand(`${command} [set|status|check|remove] [--json]`)}`
      );
    }
  }
  args.splice(0, args.length, ...flags);
  options[command === "openrouter-key" ? "openRouterKeyAction" : "aaKeyAction"] = action ?? "status";
}

function parseObsidianAction(args, options) {
  const action = args[0];
  if (!action || action.startsWith("-")) {
    options.obsidianAction = "status";
    return;
  }
  args.shift();
  if (!OBSIDIAN_ACTIONS.includes(action)) {
    throw new Error(`Unknown obsidian action "${action}". Use config, status, or publish.`);
  }
  options.obsidianAction = action;
}

function parseGraphifyAction(args, options) {
  const action = args[0];
  const usage = formatCliCommand("graphify <query|path|explain> ... --graph <path>");
  if (!action || action.startsWith("-")) throw new Error(`Missing graphify action. Use: ${usage}`);
  if (!["query", "path", "explain"].includes(action)) {
    throw new Error(`Unknown graphify action "${action}". Use query, path, or explain.`);
  }
  args.shift();
  options.graphifyAction = action;
  const positional = [];
  while (args.length && !String(args[0]).startsWith("-")) positional.push(args.shift());
  const need = action === "path" ? 2 : 1;
  if (positional.length < need) {
    throw new Error(action === "path"
      ? `Missing arguments. Use: ${formatCliCommand('graphify path "<A>" "<B>" --graph <path>')}`
      : `Missing argument. Use: ${formatCliCommand(`graphify ${action} "<text>" --graph <path>`)}`);
  }
  options.graphifyArgs = positional.slice(0, need);
}

function parseUpdatesAction(args, options) {
  const action = args[0];
  if (!action || action.startsWith("-")) {
    options.updatesAction = "check";
    return;
  }
  if (action !== "check") {
    throw new Error(`Unknown updates action "${action}". Use: kairo updates check`);
  }
  args.shift();
  options.updatesAction = "check";
}

function parseMcpAction(args, options) {
  const action = args[0];
  if (!action || action.startsWith("-")) {
    options.mcpAction = "serve";
    return;
  }
  if (!new Set(["serve", "install"]).has(action)) {
    throw new Error(
      `Unknown mcp action "${action}". Use: ${formatCliCommand("mcp")} or ${formatCliCommand("mcp install [--yes]")}`
    );
  }
  args.shift();
  options.mcpAction = action;
}

function parseFleetAction(args, options) {
  const action = args[0];
  if (!action || action.startsWith("-")) {
    options.fleetAction = "show";
    return;
  }
  if (!new Set(["show", "set", "activity", "configure", "models"]).has(action)) {
    throw new Error(
      `Unknown fleet action "${action}". Use: ${formatCliCommand("fleet")}, ${formatCliCommand("fleet models")}, ${formatCliCommand("fleet configure")}, or ${formatCliCommand("fleet set --platform opencode --agent <id> --model <id>")}`
    );
  }
  args.shift();
  options.fleetAction = action === "activity" ? "show" : action;
}

function parseRoleList(value) {
  return [...new Set((value ?? "").split(",").map(role => role.trim()).filter(Boolean))];
}

// Experiment scope of one aptitude plan: provider ids only (never model ids); validated against the team providers by the planner.
function parseProviderList(value) {
  const providers = [...new Set((value ?? "").split(",").map(item => item.trim()).filter(Boolean))];
  if (!providers.length) throw new Error("--providers requires a comma-separated list of provider ids");
  const invalid = providers.find(item => !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(item));
  if (invalid) throw new Error(`--providers: invalid provider id "${invalid}"`);
  return providers;
}

function parsePathList(value) {
  if (!value) return [];
  return [...new Set(
    value
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean)
  )];
}

function parseTimeout(value, command, action) {
  if (command !== "team" || action !== "analyze") return parsePositiveInt(value, "timeout") * 1000;
  if (!/^\d+$/.test(value ?? "") || Number(value) < 60 || Number(value) > 1800) {
    throw new Error("Invalid --timeout value. Use an integer from 60 to 1800 seconds.");
  }
  return Number(value) * 1000;
}

// Owner-approved grant limits of one aptitude plan: strict base-10 positive safe integers (no "12abc", decimals or exponents).
function parseGrantLimit(flag, value) {
  const parsed = /^[1-9]\d*$/.test(String(value ?? "")) ? Number(value) : NaN;
  if (!Number.isSafeInteger(parsed)) throw new Error(`Invalid ${flag} value "${value ?? ""}". Use a positive integer.`);
  return parsed;
}

function parsePositiveInt(value, label) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    throw new Error(`Invalid --${label} value "${value}". Use a positive integer.`);
  }
  return parsed;
}

function requireFlagValue(flag, value) {
  if (value == null || value === "" || String(value).startsWith("-")) {
    throw new Error(`Missing value for ${flag}.`);
  }
  return value;
}

function parseScope(value) {
  if (!SCOPES.has(value)) {
    throw new Error(`Invalid scope "${value}". Use agent-global or workspace.`);
  }

  return value;
}

function normalizeCommand(command) {
  if (!command) return "install";

  if (command === "install" || command === "i") return "install";
  if (command === "host") return "host";
  if (command === "shell") return "shell";
  if (command === "orchestrator") return "orchestrator";
  if (command === "run") return "run";
  if (command === "runs") return "runs";
  if (command === "architect") return "architect";
  if (command === "plans") return "plans";
  if (command === "conversation") return "conversation";
  if (command === "ui") return "ui";
  if (command === "start") return "start";
  if (command === "resume") return "resume";
  if (command === "continue") return "continue";
  if (command === "checkpoint") return "checkpoint";
  if (command === "list") return "list";
  if (command === "review") return "review";
  if (command === "reviews") return "reviews";
  if (command === "monitor") return "monitor";
  if (command === "alerts") return "alerts";
  if (command === "graphify") return "graphify";
  if (command === "mcp") return "mcp";
  if (command === "connections") return "connections";
  if (command === "next") return "next";
  if (command === "control-plane") return "control-plane";
  if (command === "fleet") return "fleet";
  if (command === "intelligence" || command === "intel") return "intelligence";
  if (command === "obsidian") return "obsidian";
  if (command === "openrouter-key") return "openrouter-key";
  if (command === "aa-key") return "aa-key";
  if (command === "setup") return "setup";
  if (command === "status") return "status";
  if (command === "sync") return "sync";
  if (command === "upgrade") return "upgrade";
  if (command === "updates") return "updates";
  if (command === "init") return "init";
  if (command === "update" || command === "u") return "update";
  if (command === "doctor") return "doctor";
  if (command === "uninstall") return "uninstall";
  if (command === "detect" || command === "d") return "detect";
  if (command === "adapters") return "adapters";
  if (command === "explain") return "explain";
  if (command === "diff") return "diff";
  if (command === "backups") return "backups";
  if (command === "history") return "history";
  if (command === "rollback") return "rollback";
  if (command === "components") return "components";
  if (command === "policy") return "policy";
  if (command === "report") return "report";
  if (command === "help") return "help";
  if (command === "version") return "version";

  return command;
}

function parseAdapters(value) {
  if (!value) return [];

  const items = [...new Set(
    value
      .split(",")
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean)
  )];

  if (items.length === 1 && items[0] === "all") {
    return ["all"];
  }

  if (items.includes("all")) {
    throw new Error('Use --agents all alone to target all supported agents, not mixed with other ids.');
  }

  return items;
}

function parsePersona(value) {
  const persona = String(value ?? "").trim().toLowerCase();
  if (persona !== "off" && persona !== "teaching") {
    throw new Error('Invalid --persona. Use "off" or "teaching".');
  }
  return persona;
}
