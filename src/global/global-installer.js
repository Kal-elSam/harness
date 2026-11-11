import { existsSync } from "node:fs";
import { lstat, readFile, readdir, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { buildAdapterContext } from "./adapter-context.js";
import { backupTimestamp } from "./backups.js";
import { buildComponentStateEntries, resolveTargetComponents } from "./component-registry.js";
import { LINK_RESOLUTION, findComponentLinkConflicts, installComponentAssets, repairComponentAssets } from "./component-installer.js";
import { detectGlobalDrift, hasRepairableDrift } from "./drift.js";
import { harnessHomePaths } from "./paths.js";
import {
  buildAdapterStateEntry,
  detectInstalledAdapters,
  resolveAdapter,
  resolveTargetAdapters
} from "./registry.js";
import { createGlobalState, readGlobalState, writeGlobalState } from "./state.js";
import {
  getInstalledAdapterIds,
  getInstalledComponentIds,
  normalizeGlobalState
} from "./state-migration.js";
import { formatCliCommand } from "./brand/cli.js";
import {
  aggregateSessionRefreshRequired,
  applySddLifecycle,
  nextSddState
} from "./integrations/sdd-lifecycle.js";
import { sddIntegrationsDir } from "./integrations/sdd-receipts.js";
import { SDD_MANAGED_AGENT_IDS } from "./integrations/sdd-destinations.js";
import { planSddConfigure } from "./integrations/sdd-plan.js";
import { normalizeSddState, recordSddMaterialization } from "./integrations/sdd-state.js";

const INSTALL_LABELS = { sdd: "SDD skills", components: "component files" };

/** Raised by setup callers when a step of the installer reported failure through its returned result. */
export class InstallFailedError extends Error {
  constructor(failures, outcome) {
    super(failures.map((failure) => `${failure.label} ${failure.state}: ${failure.detail}`).join("; "));
    this.name = "InstallFailedError";
    this.failures = failures;
    this.setupOutcome = outcome;
  }
}

/**
 * Every integration or component step that reports failure through a returned status instead of throwing:
 * the nested receipt of the SDD skills step and the symbolic-link conflicts of the component files step.
 * Each entry names the operation, the reason, what the step did apply and what it did not.
 */
export function collectInstallFailures(result) {
  const failures = [];
  for (const [key, integration] of Object.entries(result?.integrations ?? {})) {
    const state = integration?.ok === false ? "failed" : integration?.status;
    if (state !== "failed" && state !== "partial") continue;
    const label = INSTALL_LABELS[key] ?? key;
    const files = integration.receipt?.files ?? [];
    const detail = integration.receipt?.failed?.error ?? integration.reason ?? state;
    const applied = state === "partial" ? `${label} (${files.filter((file) => file.applied).length} of ${files.length} file(s) written)` : null;
    if (key === "components") {
      const installed = integration.installed ?? [];
      failures.push({
        key, label, state, detail: integration.reason ?? detail,
        applied: installed.length > 0 ? `${label} (installed: ${installed.join(", ")})` : null,
        notApplied: `${label} (not installed: ${(integration.notInstalled ?? []).join(", ")})`
      });
      continue;
    }
    failures.push({ key, label, state, detail, applied, notApplied: `${label} (${state}: ${detail})` });
  }
  return failures;
}

/**
 * Read-only look, before any confirmation is asked, for the component link conflicts a run with this selection
 * would meet (the same scan the installer preflight uses). Returns [] when the selection cannot be resolved: the
 * normal flow reports that. `components` of a sync or upgrade come from the installed state.
 */
export async function findHarnessLinkConflicts({
  packageRoot, workspaceRoot = null, homeDir, components = null, noDefaultComponents = false
}) {
  try {
    const targetComponents = resolveTargetComponents({ components, noDefaultComponents, workspaceRoot });
    return await findComponentLinkConflicts({
      packageRoot, workspaceRoot, paths: harnessHomePaths(homeDir), components: targetComponents
    });
  } catch {
    return [];
  }
}

/** True when the run stopped on a component link conflict before it wrote anything. */
export const blockedBeforeWrite = (result) => result?.integrations?.components?.blockedBeforeWrite === true;

/** "managed harness configuration" line of what the adapters wrote, from the returned result. */
export function describeHarnessApplied(result) {
  const written = ["configsCreated", "configsUpdated", "configsRepaired"].reduce((count, key) => count + (result[key]?.length ?? 0), 0);
  return `managed harness configuration (${written} file(s) written, ${result.configsUnchanged?.length ?? 0} already current)`;
}

/**
 * What a failed run applied and what it did not, from every receipt at every level: the adapters' result, the
 * component files, and the nested SDD receipt (written and unwritten counts). A run that stopped on a link conflict
 * before its first write applied nothing.
 */
export function describeInstallEffects(result) {
  const failures = collectInstallFailures(result);
  const step = result?.integrations?.components;
  const sdd = (result?.components ?? []).includes("sdd-core");
  if (step?.stoppedBeforeAdapters) {
    return {
      applied: failures.map((failure) => failure.applied).filter(Boolean),
      notApplied: [
        "managed harness configuration (not written)",
        ...failures.map((failure) => failure.notApplied),
        ...(sdd ? ["SDD skills (not written)"] : [])
      ]
    };
  }
  const applied = [describeHarnessApplied(result)];
  const written = [...new Set((result?.assetsRepaired ?? []).map((path) => path.split("/")[1]).filter(Boolean))];
  if (!step && written.length > 0) applied.push(`component files (installed: ${written.join(", ")})`);
  for (const failure of failures) if (failure.applied) applied.push(failure.applied);
  return { applied, notApplied: failures.map((failure) => failure.notApplied) };
}

/**
 * What a failed run left behind and how to recover. Every backup named exists (top-level backups and the backups
 * recorded in a nested SDD receipt), and only commands that work in the state the run leaves are named:
 * `kairo rollback --to <timestamp>` for the harness backups, and the SDD rollback only when sdd-core is installed
 * in the state that was there before the run (without it the command is refused); otherwise the text says which
 * backup to copy where.
 */
export function installRecoveryLines(result) {
  if (blockedBeforeWrite(result)) {
    return [
      "Backups taken by this run: none (no file was written)",
      "Recovery: nothing was written, so there is nothing to restore. Remove or replace the symbolic link by hand, then run kairo setup again.",
      "After you fix the cause, run kairo setup again."
    ];
  }
  const harnessBackups = (result?.backups ?? []).filter((path) => existsSync(path));
  const receipt = result?.integrations?.sdd?.receipt ?? null;
  const nested = (receipt?.backups ?? []).filter((entry) => entry?.backupPath && existsSync(entry.backupPath));
  const all = [...harnessBackups, ...nested.map((entry) => entry.backupPath)];
  const snapshot = harnessBackups
    .map((path) => (basename(dirname(path)) !== "backups" && basename(dirname(dirname(path))) === "backups" ? basename(dirname(path)) : null))
    .find(Boolean);
  const lines = [all.length > 0 ? `Backups taken by this run: ${all.join(", ")}` : "Backups taken by this run: none (no existing managed file was changed)"];
  if (snapshot) {
    lines.push(`Recovery: kairo rollback --to ${snapshot} --apply restores the managed instruction files, the Codex hook file and the OpenCode plugin from the backups under ~/.harness/backups; it does not delete files this run created and does not restore SDD skill backups.`);
  }
  if (nested.length > 0) {
    if ((result?.priorComponentIds ?? []).includes("sdd-core") && receipt?.id) {
      lines.push(`SDD skill backups: kairo components rollback sdd-core --receipt ${receipt.id} restores them.`);
    } else {
      lines.push("SDD skill backups: the SDD rollback command needs an installed state, so restore each file by hand:");
      for (const entry of nested) lines.push(`  copy ${entry.backupPath} to ${entry.path}`);
    }
  }
  lines.push("Files this run created (component files, SDD skills) stay in place and the next run takes them over.");
  lines.push("After you fix the cause, run kairo setup again: it repairs what is still missing.");
  return lines;
}

function describeComponentConflicts(conflicts, targetComponents, { preflight = false, installedIds = null } = {}) {
  const blocked = [...new Set(conflicts.map((conflict) => conflict.component))];
  const all = targetComponents.map((component) => component.id);
  const installed = preflight ? [] : (installedIds ?? all.filter((id) => !blocked.includes(id)));
  const reason = `${conflicts.map((conflict) => `component ${conflict.component}: ${conflict.path} is a symbolic link and Kairo never writes through or replaces a link`).join("; ")}. Manual resolution: ${LINK_RESOLUTION}.`
    + (preflight ? " No file was written by this run, not even for components without a link." : "");
  return {
    status: "failed",
    reason,
    conflicts: conflicts.map((conflict) => ({ ...conflict, resolution: LINK_RESOLUTION })),
    installed,
    notInstalled: preflight ? all : all.filter((id) => !installed.includes(id)),
    ...(preflight ? { blockedBeforeWrite: true } : {}),
    ...(preflight || installedIds ? { stoppedBeforeAdapters: true } : {})
  };
}

/**
 * Ownership of the SDD skill files a failed or partial earlier run wrote. A failed run writes no state, so those
 * files have no tracked hash and the next run would treat them as conflicts. The persisted SDD receipts only point
 * at candidates; they never decide anything. A file is tracked again only when all of these hold:
 *   - its path is one of the destinations the SDD plan of this run would write, and the bytes on disk are exactly
 *     the bytes the plan would write there (the hash of the packaged canonical copy, never a hash stored in a
 *     receipt), and it is a regular file, not a link;
 *   - a failed or partial receipt names it as applied, and that receipt is a regular file (not a link) inside the
 *     SDD integration directory and parses.
 * So a forged or stale receipt can only cause the tracking of a file that is already byte-identical to what Kairo
 * would install, which changes nothing; a foreign or edited file is never adopted.
 */
async function withFailedRunEvidence(homeDir, priorSdd, { packageRoot, agentIds, componentIds }) {
  const prior = normalizeSddState(priorSdd);
  const managed = agentIds.filter((id) => SDD_MANAGED_AGENT_IDS.includes(id));
  if (!componentIds.includes("sdd-core") || managed.length === 0) return prior;
  try {
    const receiptDir = sddIntegrationsDir(homeDir);
    if (!(await lstat(receiptDir)).isDirectory()) return prior;
    const names = (await readdir(receiptDir)).filter((name) => /^sdd-[A-Za-z0-9-]+\.json$/.test(name)).sort();
    const named = new Set();
    for (const name of names) {
      const path = join(receiptDir, name);
      const info = await lstat(path);
      if (!info.isFile()) continue;
      let receipt;
      try { receipt = JSON.parse(await readFile(path, "utf8")); } catch { continue; }
      if (!receipt || receipt.ok !== false) continue;
      for (const file of receipt.files ?? []) {
        if (file?.outcome === "applied" && typeof file.destinationPath === "string") named.add(file.destinationPath);
      }
    }
    if (named.size === 0) return prior;
    const planned = await planSddConfigure({ requestedAgentIds: managed, detectedAgentIds: managed, homeDir, packageRoot, dryRun: true });
    const adopt = [];
    for (const action of planned.actions) {
      if (!named.has(action.destinationPath) || action.diskHash == null || action.diskHash !== action.canonicalHash) continue;
      if (!(await lstat(action.destinationPath)).isFile()) continue;
      adopt.push({
        outcome: "applied", afterHash: action.canonicalHash, destinationPath: action.destinationPath,
        relativePath: action.relativePath, skillId: action.skillId, agentIds: action.agentIds,
        skillHash: action.skillHash, action: action.action
      });
    }
    if (adopt.length === 0) return prior;
    const merged = recordSddMaterialization({ sdd: prior }, { receipt: { files: adopt } }).sdd;
    return { ...prior, files: merged.files, agentIds: merged.agentIds };
  } catch {
    return prior;
  }
}

export async function installGlobalHarness({
  packageRoot,
  packageName,
  cliVersion,
  homeDir,
  workspaceRoot = null,
  agents = null,
  components = null,
  noDefaultComponents = false,
  dryRun = false
}) {
  const paths = harnessHomePaths(homeDir);
  const priorState = await readGlobalState(paths.statePath);
  const timestamp = backupTimestamp();
  const targetComponents = resolveTargetComponents({ components, noDefaultComponents, workspaceRoot });
  const context = buildAdapterContext({
    homeDir,
    packageName,
    packageRoot,
    workspaceRoot,
    components: targetComponents,
    dryRun,
    timestamp
  });
  const targetAdapters = resolveTargetAdapters(context, agents);
  const result = {
    scope: "agent-global",
    homeDir,
    stateRoot: paths.root,
    agents: targetAdapters.map((adapter) => adapter.id),
    components: targetComponents.map((component) => component.id),
    coreFiles: [],
    assetsRepaired: [],
    assetsUnchanged: [],
    configsCreated: [],
    configsUpdated: [],
    configsRepaired: [],
    configsUnchanged: [],
    backups: [],
    driftDetected: false,
    integrations: {},
    priorComponentIds: (priorState?.components ?? []).map((entry) => entry.id),
    sessionRefreshRequired: false
  };

  // Preflight: every component link conflict is looked for before the first write of the run (managed
  // configuration, components, SDD skills). With a conflict nothing at all is written, so nothing is left to recover.
  const preflight = await findComponentLinkConflicts({ packageRoot, workspaceRoot, paths, components: targetComponents });
  if (preflight.length > 0) {
    result.integrations.components = describeComponentConflicts(preflight, targetComponents, { preflight: true });
    return result;
  }

  const componentConflicts = [];
  const componentFiles = await installComponentAssets({
    packageRoot,
    workspaceRoot,
    paths,
    components: targetComponents,
    dryRun,
    conflicts: componentConflicts
  });
  result.coreFiles.push(...Object.keys(componentFiles));
  result.assetsRepaired.push(...Object.keys(componentFiles));
  if (componentConflicts.length > 0) {
    // A link that appeared after the preflight: the run stops here, with the components that were written.
    const blocked = new Set(componentConflicts.map((conflict) => conflict.component));
    const written = new Set(Object.keys(componentFiles).map((path) => path.split("/")[1]));
    result.integrations.components = describeComponentConflicts(componentConflicts, targetComponents, {
      installedIds: targetComponents.map((component) => component.id).filter((id) => written.has(id) && !blocked.has(id))
    });
    return result;
  }

  await applyAdapterPlans({ context, targetAdapters, result });
  const priorSdd = await attachSddLifecycle({
    result, homeDir, packageRoot, targetAdapters, targetComponents, dryRun, priorState
  });

  // A run with a failed or partial step never records an installation.
  if (!dryRun && collectInstallFailures(result).length === 0) {
    await persistGlobalState({
      paths,
      packageName,
      cliVersion,
      targetAdapters,
      targetComponents,
      homeDir,
      componentFiles,
      backups: result.backups,
      sdd: nextSddState(priorSdd, result.integrations.sdd)
    });
  }

  return result;
}

export async function updateGlobalHarness(options) {
  const paths = harnessHomePaths(options.homeDir);
  const state = await readGlobalState(paths.statePath);

  if (!state) {
    throw new Error(`No global state found at ~/.harness/state.json. Run "${formatCliCommand("install")}" first.`);
  }

  return syncGlobalHarness({
    ...options,
    agents: options.agents ?? getInstalledAdapterIds(state),
    components: options.components ?? getInstalledComponentIds(state)
  });
}

export async function syncGlobalHarness({
  packageRoot,
  packageName,
  cliVersion,
  homeDir,
  workspaceRoot = null,
  agents,
  components,
  dryRun = false
}) {
  const paths = harnessHomePaths(homeDir);
  const state = await readGlobalState(paths.statePath);
  const timestamp = backupTimestamp();
  const targetComponents = resolveTargetComponents({ components, workspaceRoot });
  const context = buildAdapterContext({
    homeDir,
    packageName: packageName ?? state.packageName,
    packageRoot,
    workspaceRoot,
    components: targetComponents,
    dryRun,
    timestamp
  });
  const targetAdapters = resolveTargetAdapters(context, agents);
  const driftChecks = await detectGlobalDrift({ homeDir, paths, state, packageRoot, workspaceRoot, context });
  const result = {
    scope: "agent-global",
    homeDir,
    stateRoot: paths.root,
    agents: targetAdapters.map((adapter) => adapter.id),
    components: targetComponents.map((component) => component.id),
    coreFiles: [],
    assetsRepaired: [],
    assetsUnchanged: [],
    configsCreated: [],
    configsUpdated: [],
    configsRepaired: [],
    configsUnchanged: [],
    backups: [],
    driftDetected: hasRepairableDrift(driftChecks),
    repairs: driftChecks.filter((check) => check.status === "missing" || check.status === "stale"),
    integrations: {},
    sessionRefreshRequired: false
  };

  // Same preflight as setup: with a conflict nothing is written (no component, no managed configuration, no
  // backup, no state), so the home stays as it was and a later run, after the link is resolved, repairs it.
  if (!dryRun) {
    const preflight = await findComponentLinkConflicts({ packageRoot, workspaceRoot, paths, components: targetComponents });
    if (preflight.length > 0) {
      result.integrations.components = describeComponentConflicts(preflight, targetComponents, { preflight: true });
      return result;
    }
  }

  const componentConflicts = [];
  const { coreFiles, repaired, unchanged } = await repairComponentAssets({
    packageRoot,
    workspaceRoot,
    paths,
    components: targetComponents,
    state,
    dryRun,
    conflicts: componentConflicts
  });
  result.coreFiles = Object.keys(coreFiles);
  result.assetsRepaired = repaired;
  result.assetsUnchanged = unchanged;
  if (componentConflicts.length > 0 && !dryRun) {
    // A link that appeared after the preflight: the run stops here and records nothing, like the installer.
    const blocked = new Set(componentConflicts.map((conflict) => conflict.component));
    const written = new Set(repaired.map((path) => path.split("/")[1]));
    result.integrations.components = describeComponentConflicts(componentConflicts, targetComponents, {
      installedIds: targetComponents.map((component) => component.id).filter((id) => written.has(id) && !blocked.has(id))
    });
    return result;
  }
  if (componentConflicts.length > 0) {
    result.integrations.components = describeComponentConflicts(componentConflicts, targetComponents);
  }

  const driftedConfigs = new Set(
    driftChecks
      .filter((check) =>
        (check.category === "managed_section" || check.category === "component_section")
        && (check.status === "missing" || check.status === "stale")
        && check.configFile)
      .map((check) => check.configFile)
  );

  for (const adapter of targetAdapters) {
    const needsRepair = driftedConfigs.has(adapter.assets.configFile) || adapter.needsSync?.(context);
    if (!needsRepair) {
      result.configsUnchanged.push(adapter.assets.configFile);
      continue;
    }

    const plan = adapter.plan(context);
    const applied = await adapter.apply(context, plan);

    result.backups.push(...(applied.backupPaths ?? (applied.backupPath ? [applied.backupPath] : [])));
    if (applied.action === "create") result.configsCreated.push(applied.configFile);
    else if (applied.action === "update") result.configsUpdated.push(applied.configFile);
    if (applied.action !== "unchanged") result.configsRepaired.push(applied.configFile);
  }

  const priorSdd = await attachSddLifecycle({
    result, homeDir, packageRoot, targetAdapters, targetComponents, dryRun, priorState: state
  });

  if (!dryRun) {
    await persistGlobalState({
      paths,
      packageName: packageName ?? state.packageName,
      cliVersion,
      targetAdapters,
      targetComponents,
      homeDir,
      componentFiles: coreFiles,
      backups: [...(state.backups ?? []), ...result.backups],
      installedAt: state.installedAt,
      sdd: nextSddState(priorSdd, result.integrations.sdd)
    });
  }

  return result;
}

export async function uninstallGlobalHarness({ homeDir, dryRun = false }) {
  const paths = harnessHomePaths(homeDir);
  const rawState = await readGlobalState(paths.statePath);
  const state = normalizeGlobalState(rawState);
  const timestamp = backupTimestamp();
  const installedComponents = state?.components?.map((entry) => entry.id) ?? [];
  const context = buildAdapterContext({
    homeDir,
    packageName: state?.packageName ?? "",
    components: installedComponents.map((id) => ({ id })),
    dryRun,
    timestamp
  });
  const adapterIds = state?.adapters?.map((entry) => entry.id)
    ?? detectInstalledAdapters(context);
  const result = {
    scope: "agent-global",
    agents: adapterIds,
    components: installedComponents,
    configsCleaned: [],
    backups: [],
    stateRemoved: false
  };

  for (const adapterId of adapterIds) {
    const adapter = resolveAdapter(adapterId);
    const stateEntry = state?.adapters?.find((entry) => entry.id === adapterId);
    const removed = await adapter.uninstall(context, stateEntry);

    result.backups.push(...(removed.backupPaths ?? (removed.backupPath ? [removed.backupPath] : [])));
    if (removed.cleaned) result.configsCleaned.push(removed.configFile);
  }

  if (state && !dryRun) {
    await rm(paths.statePath, { force: true });
    await rm(join(paths.root, "components"), { recursive: true, force: true });
    await rm(paths.coreDir, { recursive: true, force: true });
  }

  result.stateRemoved = Boolean(state);
  return result;
}

async function attachSddLifecycle({
  result, homeDir, packageRoot, targetAdapters, targetComponents, dryRun, priorState
}) {
  const priorSdd = await withFailedRunEvidence(homeDir, priorState?.sdd ?? null, {
    packageRoot,
    agentIds: targetAdapters.map((adapter) => adapter.id),
    componentIds: targetComponents.map((component) => component.id)
  });
  const sdd = await applySddLifecycle({
    homeDir,
    packageRoot,
    agentIds: targetAdapters.map((adapter) => adapter.id),
    componentIds: targetComponents.map((component) => component.id),
    dryRun,
    priorSdd,
    yes: true
  });
  result.integrations.sdd = sdd;
  result.sessionRefreshRequired = aggregateSessionRefreshRequired(result, sdd);
  return priorSdd;
}

async function applyAdapterPlans({ context, targetAdapters, result }) {
  for (const adapter of targetAdapters) {
    const plan = adapter.plan(context);
    const applied = await adapter.apply(context, plan);

    result.backups.push(...(applied.backupPaths ?? (applied.backupPath ? [applied.backupPath] : [])));

    if (applied.action === "create") result.configsCreated.push(applied.configFile);
    else if (applied.action === "update") result.configsUpdated.push(applied.configFile);
    else if (applied.action === "unchanged") result.configsUnchanged.push(applied.configFile);
  }
}

async function persistGlobalState({
  paths,
  packageName,
  cliVersion,
  targetAdapters,
  targetComponents,
  homeDir,
  componentFiles,
  backups,
  installedAt,
  sdd
}) {
  const existingState = installedAt ? { installedAt } : await readGlobalState(paths.statePath);
  const adapterEntries = targetAdapters.map((adapter) => buildAdapterStateEntry(adapter, homeDir));
  const componentEntries = buildComponentStateEntries(targetComponents, targetAdapters);

  await writeGlobalState(paths.statePath, createGlobalState({
    packageName,
    cliVersion,
    adapters: adapterEntries,
    components: componentEntries,
    coreFiles: componentFiles,
    backups,
    installedAt: existingState?.installedAt,
    sdd
  }));
}
