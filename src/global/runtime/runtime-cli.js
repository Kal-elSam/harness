// `kairo runtime status|install|rollback` (stage 02 Unit 8, S8): thin wrappers over the managed runtime API in managed-runtime.js.
// Every decision (verification, journaled transaction, recovery of interrupted transactions, fail-closed rollback) stays in that
// module; this file only parses the scoped flags, asks for confirmation and prints the result.
//
//   status    read-only: inspectManagedRuntime and classifyInstallation; writes nothing, runs nothing.
//   install   installManagedRuntime from a packed archive and its detached receipt, for one project. Without --yes it only verifies
//             the distribution against its receipt and prints what would be installed; nothing is written and nothing runs.
//   rollback  rollbackManagedRuntime of the last committed transaction. Without --yes it prints the current state; nothing changes.
//   detect    read-only facts of a legacy install (L2 U7): the global CLI on PATH, the legacy router plugin against the loaded version, the
//             Kairo-marked legacy kit agents and the managed state. Writes nothing and runs nothing.
//   migrate   (L2 U7) installManagedRuntime plus the removal of the Kairo-marked legacy kit agents in ONE journaled transaction, so `rollback`
//             restores every change. Without --yes it verifies the distribution and prints every add, rewrite and removal; nothing is written.
//             Legacy fixed-model wrappers (L2 U3: agents that launch another provider with a fixed model instead of a route, often skillshare
//             links) are only candidates: each one is retired (its link, never its target) only when named with --retire-wrapper NAME; --yes alone retires none.
//   deactivate (L2 U8) deactivateManagedProject: Kairo off in ONE project through the native local-scope plugin disable, one journaled transaction
//             (`rollback` re-enables it, an install for the project activates it again). Without --yes it prints the plan; nothing is written.
// install and rollback recover interrupted (pending) transactions first, as the API does, and run the claude CLI (plugin
// registration) through createClaudeCliRunner unless a runner is injected (tests only).
import { readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { resolveHomeDir } from "../paths.js";
import {
  classifyInstallation, deactivateManagedProject, inspectManagedRuntime, installManagedRuntime, ManagedRollbackRefusedError, ManagedRuntimeError, managedPaths,
  previewManagedInstall, reconcileInstructions, retryInstructions, rollbackManagedRuntime, verifyManagedDistribution
} from "./managed-runtime.js";
import { detectLegacyInstall, ownsLegacyAgent, ownsLegacyWrapper } from "./legacy-migration.js";
import { inspectPathKairo, pathKairoWarning } from "./managed-launcher.js";

export const RUNTIME_ACTIONS = Object.freeze(["status", "detect", "install", "migrate", "deactivate", "rollback"]);
const HOST_OPTIONS = "[--rebind-user-wrappers] [--activate-codex-guard]";
export const RUNTIME_USAGE = `Use kairo runtime status [--json] | detect [--json] | install --archive PATH --receipt PATH [--project PATH] ${HOST_OPTIONS} [--yes] [--json] | migrate --archive PATH --receipt PATH [--project PATH] ${HOST_OPTIONS} [--retire-wrapper NAME]... [--yes] [--json] | deactivate [--project PATH] [--yes] [--json] | rollback [--yes] [--json].`;

/** Strictly scoped flags for `kairo runtime`: none leak into the shared parser of other commands. */
export function parseRuntimeArgs(args, options) {
  const action = args.shift();
  if (!RUNTIME_ACTIONS.includes(action)) throw new Error(RUNTIME_USAGE);
  options.runtimeAction = action;
  const fields = action === "install" || action === "migrate" ? { "--archive": "runtimeArchive", "--receipt": "runtimeReceipt", "--project": "runtimeProject" }
    : action === "deactivate" ? { "--project": "runtimeProject" } : {};
  const switches = action === "status" || action === "detect" ? ["--json"] : ["--json", "--yes"];
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token === "--help" || token === "-h") { options.help = true; continue; }
    if (action === "install" || action === "migrate") {
      if (token === "--rebind-user-wrappers") { options.runtimeRebindUserWrappers = true; continue; }
      if (token === "--activate-codex-guard") { options.runtimeActivateCodexGuard = true; continue; }
    }
    if (action === "migrate" && (token === "--retire-wrapper" || token.startsWith("--retire-wrapper="))) {
      const value = token === "--retire-wrapper" ? args[++index] : token.slice("--retire-wrapper=".length);
      if (value === undefined || value === "" || value.startsWith("--")) throw new Error(`--retire-wrapper needs a value. ${RUNTIME_USAGE}`);
      (options.runtimeRetire ??= []).push(value);
      continue;
    }
    if (switches.includes(token)) { options[token === "--json" ? "json" : "yes"] = true; continue; }
    const equal = token.indexOf("=");
    const flag = equal < 0 ? token : token.slice(0, equal);
    if (!Object.hasOwn(fields, flag)) throw new Error(`Unsupported option for runtime ${action}: ${flag}. ${RUNTIME_USAGE}`);
    const value = equal < 0 ? args[++index] : token.slice(equal + 1);
    if (value === undefined || value === "" || (equal < 0 && value.startsWith("--"))) throw new Error(`${flag} needs a value. ${RUNTIME_USAGE}`);
    options[fields[flag]] = value;
  }
  return options;
}

const keptLines = (entries = []) => entries.map(({ path, reason }) => `  kept    ${path} (${reason})`);
const recoveryDetails = (error) => ({
  ...(error.preserved?.length ? { preserved: error.preserved } : {}),
  ...(error.recovered ? { recovered: error.recovered } : {}),
  ...(error.journalPath ? { journal: error.journalPath } : {})
});
const failureValue = (schema, error) => ({ schema, applied: false,
  error: error.rollbackIncomplete ? `${error.message} ${reconcileInstructions(error.journalPath)}` : error.message, ...(error instanceof ManagedRuntimeError ? { state: error.state } : {}),
  ...(error.rolledBack ? { rolledBack: true } : {}), ...(error.undoErrors ? { undoErrors: error.undoErrors } : {}), ...(error.violations ? { violations: error.violations, manualRecovery: true } : {}),
  ...recoveryDetails(error) });
const failureText = (error, noun) => [
  `${error.message}${error.rolledBack ? ` The ${noun} was rolled back.` : ""}`,
  ...(error.rollbackIncomplete ? [`The ${noun} was NOT fully rolled back: ${error.undoErrors.join("; ")}.`, reconcileInstructions(error.journalPath)] : []),
  ...keptLines(error.preserved)
].join("\n");

const absolute = (path, cwd) => (isAbsolute(path) ? path : resolve(cwd, path));

function statusView(homeDir, env = process.env) {
  const inspected = inspectManagedRuntime({ homeDir });
  const installation = classifyInstallation({ homeDir });
  const runtime = inspected.runtime ?? null;
  const pathKairo = inspectPathKairo({ homeDir, env });
  const warning = pathKairoWarning(pathKairo);
  return {
    schema: "kairo.runtime-status/v1", state: inspected.state, installation: installation.kind, statePath: inspected.statePath,
    ...(inspected.reason ? { reason: inspected.reason } : {}),
    ...(inspected.evidence ? { evidence: inspected.evidence } : {}),
    ...(installation.legacyEvidence ? { legacyEvidence: installation.legacyEvidence } : {}),
    ...(runtime ? { runtime: { packageName: runtime.packageName, packageVersion: runtime.packageVersion, pluginVersion: runtime.pluginVersion,
      sourceCommit: runtime.sourceCommit, archiveSha256: runtime.archiveSha256, runtimeRoot: runtime.runtimeRoot, cliPath: runtime.cliPath,
      nodePath: runtime.nodePath, projectDir: runtime.claude?.projectDir ?? null } } : {}),
    pathKairo,
    ...(warning ? { warnings: [warning] } : {})
  };
}

const packageVersionOf = () => { try { return JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8")).version ?? null; } catch { return null; } };

/** The detect facts plus `legacyInstall`: an unmigrated home that shows at least one legacy trace. */
function detectView(detected) {
  const traces = Boolean(detected.cli.onPath || detected.plugin.installed || detected.agents.remove.length || detected.agents.keep.length || detected.agents.foreign.length
    || detected.managed.installation === "legacy" || detected.legacyWrappers?.length);
  const warning = pathKairoWarning(detected.pathKairo);
  return { ...detected, legacyInstall: detected.legacyUnmigrated && traces, ...(warning ? { warnings: [warning] } : {}) };
}

// The kairo that PATH resolves against the managed launcher, and the warning when it is not the launcher.
const pathKairoLines = (pathKairo, warnings = []) => [
  `Kairo on PATH: ${pathKairo.path ? `${pathKairo.path}${pathKairo.target && pathKairo.target !== pathKairo.path ? ` -> ${pathKairo.target}` : ""} (${pathKairo.managed ? "the managed launcher" : "NOT the managed launcher"})` : `none (the managed launcher is ${pathKairo.launcher})`}`,
  ...warnings.map((warning) => `Warning: ${warning}`)
];
// A planned change as one preview line; the PATH kairo rebind names its launcher (`rewrite <PATH kairo> -> <launcher>`).
const changeLine = (entry) => `  ${entry.change.padEnd(7)} ${entry.path}${entry.to ? ` -> ${entry.to}` : ""}`;
const keptPathKairoLines = (kept = []) => kept.map(({ path, reason }) => `  kept    ${path} (${reason})`);
const pathKairoResultLines = (result, homeDir) => (!result ? [] : result.action === "rewrite"
  ? [`  rebound ${result.path} -> ${managedPaths(homeDir).launcherPath}`] : [`  kept    ${result.path} (${result.reason})`]);

const wrapperProvenance = (entry) => (entry.provenance.kind === "file" ? "plain file" : `${entry.provenance.kind} ${entry.provenance.link} -> ${entry.provenance.target}`);
const wrapperLine = (entry) => `  ${entry.name} (${entry.incompatibility.kind === "fixed-model" ? `${entry.incompatibility.provider} fixed model ${entry.incompatibility.model}` : `${entry.incompatibility.provider} fixed model rule: ${entry.incompatibility.models.join(", ")}`}; ${wrapperProvenance(entry)})${entry.reappeared ? " [reappeared after a skillshare sync; was retired by a migration]" : ""}${entry.retirable ? "" : ` [not retirable: ${entry.retirableReason}]`}`;

function detectText(view) {
  const agentLine = (label, list) => (list.length ? [`${label}: ${list.map((entry) => entry.name).join(", ")}`] : []);
  return [
    `Legacy install: ${view.legacyInstall ? "yes" : "no"}`,
    `Global CLI: ${view.cli.onPath ? `${view.cli.onPath}${view.cli.resolved && view.cli.resolved !== view.cli.onPath ? ` -> ${view.cli.resolved}` : ""}` : "none on PATH"}`,
    ...pathKairoLines(view.pathKairo, view.warnings),
    `Legacy plugin ${view.plugin.id}: ${view.plugin.installed ? `installed ${view.plugin.installedVersion ?? "unknown version"}, loaded CLI ${view.plugin.loadedVersion ?? "unknown"}${view.plugin.mismatch ? " (version mismatch)" : ""}` : "not installed"}`,
    `Managed runtime: ${view.managed.state} (installation: ${view.managed.installation})`,
    ...agentLine("Legacy kit agents to remove", view.agents.remove),
    ...agentLine("Kit agents kept", view.agents.keep),
    ...agentLine("Not Kairo-marked, kept as is", view.agents.foreign),
    ...(view.legacyWrappers?.length ? ["Legacy-unmanaged wrappers (fixed provider model, not a route):", ...view.legacyWrappers.map(wrapperLine)] : [])
  ].join("\n");
}

function statusText(view) {
  const lines = [`Managed runtime: ${view.state} (installation: ${view.installation})`];
  if (view.runtime) {
    lines.push(`  ${view.runtime.packageName} ${view.runtime.packageVersion}, plugin ${view.runtime.pluginVersion}, commit ${view.runtime.sourceCommit}`);
    lines.push(`  runtime ${view.runtime.runtimeRoot}`);
    if (view.runtime.projectDir) lines.push(`  project ${view.runtime.projectDir}`);
  }
  if (view.reason) lines.push(`  ${view.reason}`);
  lines.push(`  state file ${view.statePath}`);
  lines.push(...pathKairoLines(view.pathKairo, view.warnings).map((line) => `  ${line}`));
  return lines.join("\n");
}

/**
 * Runs one `kairo runtime` action and returns the exit code. `deps.homeDir`, `deps.native` (a claude CLI runner) and
 * `deps.stdout`/`deps.stderr` are test seams; the defaults are the resolved home, createClaudeCliRunner and the console.
 */
export async function runRuntimeCli(options, deps = {}) {
  const homeDir = deps.homeDir ?? resolveHomeDir();
  const cwd = options.cwd ?? process.cwd();
  const out = deps.stdout ?? (text => console.log(text));
  const err = deps.stderr ?? (text => console.error(text));
  const print = (value, text) => out(options.json ? JSON.stringify(value, null, 2) : text);
  const nativeRunner = async () => {
    if (deps.native) return deps.native;
    const { createClaudeCliRunner } = await import("../hosts/claude-managed-router.js");
    return createClaudeCliRunner();
  };
  const action = options.runtimeAction;
  const env = deps.env ?? process.env;
  const hostOptions = { rebindUserWrappers: options.runtimeRebindUserWrappers, activateCodexGuard: options.runtimeActivateCodexGuard, env };

  if (action === "status") {
    const view = statusView(homeDir, env);
    print(view, statusText(view));
    return view.state === "valid" || view.state === "absent" ? 0 : 1;
  }

  if (action === "install") {
    if (!options.runtimeArchive || !options.runtimeReceipt) { err(`runtime install needs --archive and --receipt. ${RUNTIME_USAGE}`); return 1; }
    const archivePath = absolute(options.runtimeArchive, cwd);
    const receiptPath = absolute(options.runtimeReceipt, cwd);
    const projectDir = absolute(options.runtimeProject ?? cwd, cwd);
    if (options.yes !== true) {
      let receipt, plan;
      try {
        const verified = await verifyManagedDistribution({ archivePath, receiptPath });
        receipt = verified.receipt;
        plan = await previewManagedInstall({ homeDir, projectDir, ...verified, ...hostOptions });
      } catch (error) { err(error.message); return 1; }
      const current = statusView(homeDir);
      const preview = { schema: "kairo.runtime-install/v1", action: "preview", applied: false, archivePath, receiptPath, projectDir,
        changes: plan.changes, ...(plan.kept ? { kept: plan.kept } : {}), nativeSteps: plan.nativeSteps,
        distribution: { packageName: receipt.packageName, packageVersion: receipt.packageVersion, pluginVersion: receipt.plugin?.version ?? null,
          sourceCommit: receipt.sourceCommit, archiveSha256: receipt.archive.sha256 }, current: { state: current.state, installation: current.installation } };
      print(preview, [`Preview: install ${receipt.packageName} ${receipt.packageVersion} (plugin ${receipt.plugin?.version ?? "unknown"}, commit ${receipt.sourceCommit}) for ${projectDir}.`,
        `  The distribution matches its receipt. Current managed runtime: ${current.state}.`,
        ...plan.changes.map(changeLine),
        ...plan.nativeSteps.map(step => `  claude  ${step}`),
        ...keptPathKairoLines(plan.kept),
        "  Nothing was written. Run again with --yes to install (recovers interrupted transactions first, registers the router plugin for this project)."].join("\n"));
      return 0;
    }
    try {
      const result = await installManagedRuntime({ homeDir, archivePath, receiptPath, projectDir, ...hostOptions, native: await nativeRunner() });
      const value = { schema: "kairo.runtime-install/v1", applied: result.action !== "unchanged", ...result };
      print(value, [`Managed runtime ${result.action}: ${result.runtimeRoot}`,
        ...(result.previousRuntimeRoot ? [`  previous runtime ${result.previousRuntimeRoot}`] : []),
        ...(result.recovered?.length ? [`  recovered ${result.recovered.length} interrupted transaction(s) first`] : []),
        ...pathKairoResultLines(result.pathKairo, homeDir),
        ...(result.journal ? [`  journal ${result.journal}`] : [])].join("\n"));
      return 0;
    } catch (error) {
      const value = failureValue("kairo.runtime-install/v1", error);
      if (options.json) out(JSON.stringify(value, null, 2));
      else err(failureText(error, "install"));
      return 1;
    }
  }

  if (action === "detect") {
    const view = detectView(await detectLegacyInstall({ homeDir, projectDir: absolute(options.runtimeProject ?? cwd, cwd), env: deps.env ?? process.env, packageVersion: deps.packageVersion ?? packageVersionOf() }));
    print(view, detectText(view));
    return view.managed.state === "valid" || view.managed.state === "absent" ? 0 : 1;
  }

  if (action === "migrate") {
    if (!options.runtimeArchive || !options.runtimeReceipt) { err(`runtime migrate needs --archive and --receipt. ${RUNTIME_USAGE}`); return 1; }
    const archivePath = absolute(options.runtimeArchive, cwd);
    const receiptPath = absolute(options.runtimeReceipt, cwd);
    const projectDir = absolute(options.runtimeProject ?? cwd, cwd);
    const schema = "kairo.runtime-migrate/v1";
    const detected = await detectLegacyInstall({ homeDir, projectDir, env: deps.env ?? process.env, packageVersion: deps.packageVersion ?? packageVersionOf() });
    const wrappers = detected.legacyWrappers ?? [];
    const asked = [...new Set(options.runtimeRetire ?? [])];
    for (const name of asked) {
      const found = wrappers.find((entry) => entry.name === name);
      if (!found) { err(`${name} is not a legacy-unmanaged wrapper (it is absent, compatible with the route, or not an incompatible wrapper); nothing was changed. Run kairo runtime detect.`); return 1; }
      if (!found.retirable) { err(`${name} is not retirable: ${found.retirableReason}; nothing was changed.`); return 1; }
    }
    const candidates = wrappers.filter((entry) => !asked.includes(entry.name)).map((entry) => ({ ...entry, approved: false }));
    const candidateLines = candidates.map((entry) => `  candidate ${entry.path} (${entry.reason}; kept: approve with --retire-wrapper ${entry.name})`);
    const report = { removed: detected.agents.remove.map(({ name, path }) => ({ name, path })), kept: detected.agents.keep.map(({ name }) => ({ name })),
      preserved: detected.agents.foreign.map(({ name, path, reason }) => ({ name, path, reason })) };
    const nextStep = "Next: run kairo setup --yes to register the baseline kit under its canonical names, bound to the managed runtime.";
    if (options.yes !== true) {
      try {
        const { receipt, receiptSha256 } = await verifyManagedDistribution({ archivePath, receiptPath });
        const plan = await previewManagedInstall({ homeDir, receipt, receiptSha256, projectDir, ...hostOptions });
        const changes = [...plan.changes, ...detected.agents.remove.map(({ name, path, reason }) => ({ path, change: "remove", kind: "legacy-agent", name, reason })),
          ...wrappers.filter((entry) => asked.includes(entry.name)).map(({ name, path, reason }) => ({ path, change: "retire", kind: "legacy-wrapper", name, reason }))];
        const value = { schema, action: "preview", applied: false, archivePath, receiptPath, projectDir, changes, ...(plan.kept ? { kept: plan.kept } : {}), nativeSteps: plan.nativeSteps, ...report, ...(candidates.length ? { candidates } : {}),
          distribution: { packageName: receipt.packageName, packageVersion: receipt.packageVersion, pluginVersion: receipt.plugin?.version ?? null, sourceCommit: receipt.sourceCommit },
          current: { state: detected.managed.state, installation: detected.managed.installation } };
        print(value, [`Preview: migrate to ${receipt.packageName} ${receipt.packageVersion} (plugin ${receipt.plugin?.version ?? "unknown"}) for ${projectDir}.`,
          ...changes.map(changeLine),
          ...plan.nativeSteps.map((step) => `  claude  ${step}`),
          ...keptPathKairoLines(plan.kept),
          ...report.preserved.map((entry) => `  kept    ${entry.path} (${entry.reason})`),
          ...candidateLines,
          "  Nothing was written. Run again with --yes to migrate in one journaled transaction (kairo runtime rollback --yes restores every change)."].join("\n"));
        return 0;
      } catch (error) { err(error.message); return 1; }
    }
    try {
      const result = await installManagedRuntime({ homeDir, archivePath, receiptPath, projectDir, ...hostOptions, native: await nativeRunner(),
        migration: { removals: async () => (await detectLegacyInstall({ homeDir, projectDir, env: deps.env ?? process.env, packageVersion: deps.packageVersion ?? packageVersionOf() })).agents.remove,
          owned: ownsLegacyAgent,
          retirements: async () => (asked.length ? ((await detectLegacyInstall({ homeDir, projectDir, env: deps.env ?? process.env, packageVersion: deps.packageVersion ?? packageVersionOf() })).legacyWrappers ?? []).filter((entry) => asked.includes(entry.name)) : []),
          ownsWrapper: ownsLegacyWrapper } });
      const migrated = result.action === "migrate";
      // `removed` comes from the transaction itself: the files are planned after the recovery of an interrupted run, inside the lock.
      const value = { schema, applied: migrated, ...result, ...report, ...(candidates.length ? { candidates } : {}), removed: migrated ? result.removed : [] };
      print(value, [migrated ? `Legacy install migrated: ${result.runtimeRoot}` : "Already migrated: nothing to change.",
        ...(migrated ? value.removed.map((entry) => `  removed ${entry.path}`) : []),
        ...(migrated ? (result.retired ?? []).map((entry) => `  retired ${entry.path} (the link only; its target is untouched)`) : []),
        ...value.preserved.map((entry) => `  kept    ${entry.path} (${entry.reason})`),
        ...candidateLines,
        ...(result.recovered?.length ? [`  recovered ${result.recovered.length} interrupted transaction(s) first`] : []),
        ...pathKairoResultLines(result.pathKairo, homeDir),
        ...(result.journal ? [`  journal ${result.journal}`] : []),
        ...(migrated ? [`  ${nextStep}`] : [])].join("\n"));
      return 0;
    } catch (error) {
      const value = failureValue(schema, error);
      if (options.json) out(JSON.stringify(value, null, 2));
      else err(failureText(error, "migration"));
      return 1;
    }
  }

  if (action === "deactivate") {
    const schema = "kairo.runtime-deactivate/v1";
    const projectDir = absolute(options.runtimeProject ?? cwd, cwd);
    try {
      if (options.yes !== true) {
        const plan = await deactivateManagedProject({ homeDir, projectDir, preview: true });
        const value = { schema, applied: false, ...plan };
        print(value, [`Preview: deactivate Kairo in ${projectDir}${plan.status === "deactivated" ? " (already deactivated)" : ""}.`,
          ...plan.nativeSteps.map((step) => `  claude  ${step}`),
          "  The global runtime and the other projects are not touched.",
          "  Nothing was changed. Run again with --yes to deactivate (kairo runtime rollback --yes re-enables it; kairo runtime install --project PATH --yes activates it again)."].join("\n"));
        return 0;
      }
      const result = await deactivateManagedProject({ homeDir, projectDir, native: await nativeRunner() });
      print({ schema, applied: result.action === "deactivate", ...result }, result.action === "deactivate"
        ? [`Kairo deactivated in ${projectDir}; the global runtime ${result.runtimeRoot} and the other projects are unchanged.`,
          ...(result.recovered?.length ? [`  recovered ${result.recovered.length} interrupted transaction(s) first`] : []), `  journal ${result.journal}`].join("\n")
        : `Kairo is already deactivated in ${projectDir}: nothing to change.`);
      return 0;
    } catch (error) {
      const value = failureValue(schema, error);
      if (options.json) out(JSON.stringify(value, null, 2));
      else err(failureText(error, "deactivation"));
      return 1;
    }
  }

  if (action === "rollback") {
    if (options.yes !== true) {
      const current = statusView(homeDir);
      const preview = { schema: "kairo.runtime-rollback/v1", action: "preview", applied: false, current: { state: current.state, installation: current.installation } };
      print(preview, [`Preview: roll back the last committed managed runtime transaction. Current managed runtime: ${current.state}.`,
        "  Nothing was changed. Run again with --yes to roll back (recovers interrupted transactions first; refused unless the state is the one that transaction committed)."].join("\n"));
      return 0;
    }
    try {
      const result = await rollbackManagedRuntime({ homeDir, native: await nativeRunner(), projectDir: cwd });
      // A kept path (a later user edit, or a native undo that was not run for it) is never a clean rollback: exit 1 and every kept path is listed.
      const kept = result.preserved ?? [];
      const value = { schema: "kairo.runtime-rollback/v1", applied: result.action === "rolled-back" && kept.length === 0, ...result };
      if (result.action === "undo-incomplete") {
        const instructions = result.retryable ? retryInstructions(result.journal) : reconcileInstructions(result.journal);
        if (options.json) out(JSON.stringify({ ...value, error: instructions }, null, 2));
        else err(["Managed runtime rollback is INCOMPLETE: operational effects remain unresolved.", ...result.undoErrors.map((entry) => `  undo error: ${entry}`),
          ...keptLines(kept), instructions].join("\n"));
        return 1;
      }
      print(value, result.action === "rolled-back"
        ? [kept.length ? `Managed runtime rollback finished with ${kept.length} preserved path(s).` : `Managed runtime rolled back${result.restoredRuntimeRoot ? ` to ${result.restoredRuntimeRoot}` : " (no previous managed runtime)"}.`,
          ...keptLines(kept),
          ...(result.undoErrors?.length ? [`  undo errors: ${result.undoErrors.join("; ")}`] : [])].join("\n")
        : `Nothing to roll back${result.recovered?.length ? ` (recovered ${result.recovered.length} interrupted transaction(s))` : ""}.`);
      return result.undoErrors?.length || kept.length ? 1 : 0;
    } catch (error) {
      const value = { schema: "kairo.runtime-rollback/v1", applied: false, error: error.message,
        ...(error instanceof ManagedRollbackRefusedError ? { refused: true, state: error.state, recovered: error.recovered, manualRecovery: true } : {}),
        ...(error.undoErrors ? { undoErrors: error.undoErrors, incomplete: true } : {}), ...(error.violations ? { refused: true, violations: error.violations, manualRecovery: true } : {}),
        ...recoveryDetails(error) };
      if (options.json) out(JSON.stringify(value, null, 2));
      else err([error.message, ...keptLines(error.preserved)].join("\n"));
      return 1;
    }
  }
  err(RUNTIME_USAGE);
  return 1;
}
