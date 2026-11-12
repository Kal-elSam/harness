import { existsSync } from "node:fs";
import { lstat, readFile, readdir, rm } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import { buildManagedBody } from "./managed-body.js";
import { upsertManagedSection } from "./managed-section.js";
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
import { createGlobalState, readGlobalState, serializeGlobalState, writeGlobalState } from "./state.js";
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

const INSTALL_LABELS = {
  sdd: "SDD skills",
  components: "component files",
  writeComponents: "component files",
  writeAdapters: "managed harness configuration",
  writeState: "managed state"
};

// A filesystem write that throws (EACCES, EPERM, EROFS, ENOSPC...) is turned into a failed step of the result, so it
// goes through the same report as the failures the steps return. Anything without an errno code (a validation or
// conflict error) still throws as before.
const isFilesystemWriteError = (error) => typeof error?.code === "string" && /^E[A-Z0-9]+$/.test(error.code);

/**
 * Records a thrown write failure as `integrations[key]` and adds the backups this run took (the snapshot directory of
 * the run) to `result.backups`, so the report names them. Nothing is rolled back and no backup is removed.
 * `progress` is evidence the step held: `written` (files it finished writing), `targets` (concrete target paths of an
 * adapter with their verified state) and `notWritten` (paths the run never reached).
 */
async function recordThrownWriteFailure(result, { key, paths, timestamp, error, progress = {} }) {
  const snapshotDir = join(paths.backupsDir, timestamp);
  try {
    for (const name of (await readdir(snapshotDir)).sort()) {
      const path = join(snapshotDir, name);
      if (!result.backups.includes(path)) result.backups.push(path);
    }
  } catch { /* No backup was taken by this run. */ }
  result.integrations[key] = {
    status: "failed",
    thrown: true,
    reason: `${error.message}`,
    code: error.code,
    ...(error.path ? { path: error.path } : {}),
    ...progress
  };
}

/**
 * Runs one write step; a thrown filesystem error is recorded on the result and `false` is returned.
 * `progress` is a function evaluated after the failure (so it sees what is on disk then) or a plain object.
 */
async function guardWrite(result, { key, paths, timestamp, dryRun, progress }, action) {
  if (dryRun) { await action(); return true; }
  try {
    await action();
    return true;
  } catch (error) {
    if (!isFilesystemWriteError(error)) throw error;
    let evidence = {};
    try { evidence = (typeof progress === "function" ? await progress() : progress) ?? {}; } catch { /* Evidence is best effort. */ }
    await recordThrownWriteFailure(result, { key, paths, timestamp, error, progress: evidence });
    return false;
  }
}

const readTextOrNull = async (path) => { try { return await readFile(path, "utf8"); } catch { return null; } };

/**
 * The concrete targets of an adapter whose apply threw, each with a state decided from the plan the adapter held
 * and the file on disk: "written" (the disk holds the planned content), "not written" (it is absent when the plan
 * says it did not exist, or identical to the pre-image: the plan's own `current`, or the backup this run took) or
 * "possibly partial" (anything else, because the content cannot be verified). Paths are relative to the home.
 */
async function inspectAdapterTargets(adapter, plan, context, configBefore = null) {
  const rel = (path) => relative(context.homeDir, path).split(sep).join("/");
  const backupOf = async (path) => readTextOrNull(join(context.paths.backupsDir, context.timestamp, relative(context.homeDir, path).split(sep).join("__")));
  const targets = [];
  if (plan?.pacing?.changed && plan.pacing.path) {
    const disk = await readTextOrNull(plan.pacing.path);
    const state = disk === plan.pacing.next ? "written"
      : (disk === plan.pacing.current || (disk === null && plan.pacing.current === "") ? "not written" : "possibly partial");
    targets.push({ path: rel(plan.pacing.path), state });
  }
  if (plan?.configPath && plan.action !== "unchanged") {
    const disk = await readTextOrNull(plan.configPath);
    let state = "possibly partial";
    if (disk === null) state = plan.exists ? "possibly partial" : "not written";
    else {
      const body = buildManagedBody(context, { id: adapter.id, assets: adapter.assets });
      if (!upsertManagedSection(disk, body).changed) state = "written";
      else if (plan.exists && (disk === configBefore || disk === await backupOf(plan.configPath))) state = "not written";
    }
    targets.push({ path: rel(plan.configPath), state });
  }
  return targets;
}

/**
 * The files the adapters that finished before a failure really wrote, from the same classification as the failing
 * adapter's targets (planned content against the disk against the pre-image read before apply). A target whose content
 * did not change is not listed, so an adapter that only changed its hook or plugin file does not claim its instruction file.
 */
async function completedAdapterWrites(completed, context) {
  const written = [];
  for (const entry of completed) {
    try {
      for (const target of await inspectAdapterTargets(entry.adapter, entry.plan, context, entry.configBefore)) {
        if (target.state === "written") written.push(target.path);
      }
    } catch { /* Evidence is best effort. */ }
  }
  return written;
}

/**
 * The state file after a failed write, classified like an adapter target: "written" (it holds the planned text),
 * "not written" (identical to the text read before the run, or absent before and now) or "possibly partial".
 */
async function inspectStateFile(statePath, homeDir, evidence) {
  const disk = await readTextOrNull(statePath);
  const state = evidence.planned != null && disk === evidence.planned ? "written"
    : (disk === evidence.preImage ? "not written" : "possibly partial");
  return { targets: [{ path: relative(homeDir, statePath).split(sep).join("/"), state }] };
}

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
    const notWritten = [
      ...(integration.targets ?? []).filter((target) => target.state === "not written").map((target) => target.path),
      ...(integration.notWritten ?? [])
    ];
    failures.push({
      key, label, state, detail, applied,
      notApplied: `${label} (${state}: ${detail}${notWritten.length > 0 ? `; not written: ${notWritten.join(", ")}` : ""})`,
      ...(integration.thrown ? {
        thrown: true, code: integration.code, ...(integration.path ? { path: integration.path } : {}),
        written: integration.written ?? [], targets: integration.targets ?? [], completedWritten: integration.completedWritten ?? []
      } : {})
    });
  }
  return failures;
}

/**
 * The component ids saved by an existing install, from the same state read as sync (`getInstalledComponentIds`), or
 * null when there is no saved state (a new install: the catalog defaults apply). A state that cannot be read counts
 * as no saved state, as it does for the installer itself.
 */
export async function readSavedComponentIds(homeDir) {
  return savedSelectionOf(await readGlobalState(harnessHomePaths(homeDir).statePath));
}

/**
 * The saved selection of a state (`getInstalledComponentIds`), or null when there is no state or its `components`
 * value is not a list of entries with an id: that is no saved selection, so the catalog defaults apply.
 */
function savedSelectionOf(state) {
  if (!state) return null;
  try {
    const ids = getInstalledComponentIds(state);
    return ids.every((id) => typeof id === "string" && id !== "") ? ids : null;
  } catch {
    return null;
  }
}

/**
 * The component ids a plan or preview shows for a selection, as the installer will apply it: an explicit selection as
 * given, otherwise the saved selection of an existing install, otherwise the catalog defaults (one resolver:
 * `resolveTargetComponents`). A saved state that cannot be read is left to the installer to report.
 */
export async function resolvePlannedComponentIds({ homeDir, components = null, noDefaultComponents = false, workspaceRoot = null }) {
  if (noDefaultComponents) return [];
  if (components != null) return components;
  const savedComponentIds = await readSavedComponentIds(homeDir).catch(() => null);
  return resolveTargetComponents({ savedComponentIds, workspaceRoot }).map((component) => component.id);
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
    const savedComponentIds = components == null && !noDefaultComponents ? await readSavedComponentIds(homeDir) : null;
    const targetComponents = resolveTargetComponents({ components, noDefaultComponents, savedComponentIds, workspaceRoot });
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

const homeRelative = (homeDir, path) => {
  const rel = relative(homeDir, path).split(sep).join("/");
  return rel === "" || rel.startsWith("..") ? path : rel;
};

/**
 * The SDD operations of a run, from the result the lifecycle already returned (no second plan): the per-action
 * counts, each file that is not unchanged (home-relative path and action), the existing files kept unmodified
 * because of a conflict, and the receipt of an applied run. A dry-run reads the plan actions, an applied run reads
 * the receipt files. Null when the run has no SDD step.
 */
export function describeSddOperations(result, homeDir) {
  const sdd = result?.integrations?.sdd;
  if (!sdd || sdd.status === "skipped") return null;
  const dryRun = sdd.dryRun === true;
  const receipt = sdd.receipt ?? null;
  const entries = dryRun ? (sdd.actions ?? []) : (receipt?.files ?? []);
  const files = entries
    .filter((entry) => entry.action !== "noop")
    .map((entry) => ({
      path: homeRelative(homeDir, entry.destinationPath),
      action: entry.action,
      ...(dryRun ? {} : { outcome: entry.outcome }),
      ...(entry.reason ? { reason: entry.reason } : {})
    }));
  // An applied run keeps a file the plan did not flag when the write-time guard finds it changed: the receipt holds
  // it with outcome "conflict", so the kept list is the planned conflicts plus those files, once each.
  const keptAtWriteTime = dryRun ? [] : (receipt?.files ?? []).filter((entry) => entry.outcome === "conflict");
  const conflicts = [];
  for (const entry of [...(sdd.conflicts ?? []), ...keptAtWriteTime]) {
    const path = homeRelative(homeDir, entry.destinationPath);
    if (conflicts.some((kept) => kept.path === path)) continue;
    conflicts.push({ path, reason: entry.reason ?? null });
  }
  const summary = { create: 0, noop: 0, update: 0, conflict: 0, ...(sdd.summary ?? receipt?.summary ?? {}) };
  return {
    status: sdd.status,
    dryRun,
    summary,
    files,
    conflicts,
    receipt: !dryRun && receipt?.persisted ? `.harness/integrations/sdd-core/${receipt.id}.json` : null
  };
}

/** True when the applied sync from this state stops on a component link conflict and writes nothing. */
export const syncPlanBlocked = (result) => result?.integrations?.components?.status === "failed";

/**
 * The records an applied sync writes besides the managed files, as home-relative paths (a trailing slash names a
 * folder): the managed state and the history line always (a run blocked by a link conflict: the history line only), the SDD receipt and its backups when the run has an SDD
 * step, and the harness backups when a managed file is replaced.
 */
export function describeSyncRecords(result) {
  // A run blocked by a component link conflict stops before its first write: only its history line is recorded (the
  // sync command records history for a failed run too), never the state, a receipt or a backup.
  if (syncPlanBlocked(result)) return [".harness/history.jsonl"];
  const records = [".harness/state.json", ".harness/history.jsonl"];
  if (result?.integrations?.sdd && result.integrations.sdd.status !== "skipped") records.push(".harness/integrations/sdd-core/");
  if ((result?.backups?.length ?? 0) > 0) records.push(".harness/backups/");
  return records;
}

/**
 * The warning for existing SDD files a run kept unmodified because of a conflict, or null when there is none. Names
 * each file, says it was kept, and names the two commands that inspect or resolve it.
 */
export function formatSddConflictNotice(result, homeDir, { dryRun = false } = {}) {
  const operations = describeSddOperations(result, homeDir);
  if (!operations || operations.conflicts.length === 0) return null;
  return [
    `Warning: ${operations.conflicts.length} existing SDD file(s) ${dryRun ? "would be kept" : "kept"} unmodified because of a conflict:`,
    ...operations.conflicts.map((conflict) => `  - ${conflict.path}${conflict.reason ? ` (${conflict.reason})` : ""}`),
    `  Inspect: ${formatCliCommand("components verify sdd-core")}`,
    `  Replace them with the Kairo copies (a backup is taken first): ${formatCliCommand("components configure sdd-core --overwrite-conflicts")}`
  ].join("\n");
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
  const thrown = failures.find((failure) => failure.thrown);
  if (thrown?.key === "writeComponents") {
    // The component write threw part way: the files it had finished writing are named; the managed configuration
    // was never reached.
    return {
      applied: thrown.written.length > 0 ? [`component files (written: ${thrown.written.join(", ")})`] : [],
      notApplied: [thrown.notApplied, "managed harness configuration (not written)", ...(sdd ? ["SDD skills (not written)"] : [])]
    };
  }
  const targetsIn = (state) => (thrown?.key === "writeAdapters" ? thrown.targets.filter((target) => target.state === state).map((target) => target.path) : []);
  const applied = thrown?.key === "writeAdapters"
    ? (() => {
      const done = [...new Set([...thrown.completedWritten, ...targetsIn("written")])];
      const partial = targetsIn("possibly partial");
      return [
        ...(done.length > 0 ? [`managed harness configuration (written: ${done.join(", ")})`] : []),
        ...(partial.length > 0 ? [`managed harness configuration (possibly partial, content not verified: ${partial.join(", ")})`] : [])
      ];
    })()
    : [describeHarnessApplied(result)];
  const written = [...new Set((result?.assetsRepaired ?? []).map((path) => path.split("/")[1]).filter(Boolean))];
  if (!step && written.length > 0) applied.push(`component files (installed: ${written.join(", ")})`);
  for (const failure of failures) if (failure.applied) applied.push(failure.applied);
  if (thrown?.key === "writeAdapters") {
    return { applied, notApplied: [...failures.map((failure) => failure.notApplied), ...(sdd ? ["SDD skills (not written)"] : [])] };
  }
  if (thrown?.key === "writeState") {
    const files = (result?.integrations?.sdd?.receipt?.files ?? []).filter((file) => file.applied).length;
    if (files > 0) applied.push(`SDD skills (${files} file(s) written)`);
    for (const target of thrown.targets) {
      if (target.state === "written") applied.push(`managed state (written: ${target.path})`);
      else if (target.state === "possibly partial") applied.push(`managed state (possibly partial, content not verified: ${target.path})`);
    }
  }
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
  // The saved selection is read only when this run has no selection of its own.
  const savedComponentIds = components == null && !noDefaultComponents ? savedSelectionOf(priorState) : null;
  const targetComponents = resolveTargetComponents({ components, noDefaultComponents, savedComponentIds, workspaceRoot });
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
  let componentFiles = {};
  const componentsWritten = [];
  const guard = { paths, timestamp, dryRun };
  if (!(await guardWrite(result, { ...guard, key: "writeComponents", progress: () => ({ written: componentsWritten }) }, async () => {
    componentFiles = await installComponentAssets({
      packageRoot,
      workspaceRoot,
      paths,
      components: targetComponents,
      dryRun,
      conflicts: componentConflicts,
      written: componentsWritten
    });
  }))) return result;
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

  if (!(await applyAdapterPlans({ context, targetAdapters, result, guard }))) return result;
  const priorSdd = await attachSddLifecycle({
    result, homeDir, packageRoot, targetAdapters, targetComponents, dryRun, priorState
  });

  // A run with a failed or partial step never records an installation.
  if (!dryRun && collectInstallFailures(result).length === 0) {
    const stateEvidence = {};
    await guardWrite(result, { ...guard, key: "writeState", progress: () => inspectStateFile(paths.statePath, homeDir, stateEvidence) }, () => persistGlobalState({
      stateEvidence,
      paths,
      packageName,
      cliVersion,
      targetAdapters,
      targetComponents,
      homeDir,
      componentFiles,
      backups: result.backups,
      sdd: nextSddState(priorSdd, result.integrations.sdd)
    }));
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
  let repairedAssets = null;
  const componentsWritten = [];
  const guard = { paths, timestamp, dryRun };
  if (!(await guardWrite(result, { ...guard, key: "writeComponents", progress: () => ({ written: componentsWritten }) }, async () => {
    repairedAssets = await repairComponentAssets({
      packageRoot,
      workspaceRoot,
      paths,
      components: targetComponents,
      state,
      dryRun,
      conflicts: componentConflicts,
      written: componentsWritten
    });
  }))) return result;
  const { coreFiles, repaired, unchanged } = repairedAssets;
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

  const completed = [];
  for (const adapter of targetAdapters) {
    const needsRepair = driftedConfigs.has(adapter.assets.configFile) || adapter.needsSync?.(context);
    if (!needsRepair) {
      result.configsUnchanged.push(adapter.assets.configFile);
      continue;
    }

    const plan = adapter.plan(context);
    let applied;
    const later = targetAdapters.slice(targetAdapters.indexOf(adapter) + 1)
      .filter((entry) => driftedConfigs.has(entry.assets.configFile) || entry.needsSync?.(context))
      .map((entry) => entry.assets.configFile);
    const configBefore = plan?.configPath ? await readTextOrNull(plan.configPath) : null;
    const progress = async () => ({ targets: await inspectAdapterTargets(adapter, plan, context, configBefore), notWritten: later, completedWritten: await completedAdapterWrites(completed, context) });
    if (!(await guardWrite(result, { ...guard, progress, key: "writeAdapters" }, async () => { applied = await adapter.apply(context, plan); }))) return result;

    completed.push({ adapter, plan, configBefore });
    result.backups.push(...(applied.backupPaths ?? (applied.backupPath ? [applied.backupPath] : [])));
    if (applied.action === "create") result.configsCreated.push(applied.configFile);
    else if (applied.action === "update") result.configsUpdated.push(applied.configFile);
    if (applied.action !== "unchanged") result.configsRepaired.push(applied.configFile);
  }

  const priorSdd = await attachSddLifecycle({
    result, homeDir, packageRoot, targetAdapters, targetComponents, dryRun, priorState: state
  });

  if (!dryRun) {
    const stateEvidence = {};
    await guardWrite(result, { ...guard, key: "writeState", progress: () => inspectStateFile(paths.statePath, homeDir, stateEvidence) }, () => persistGlobalState({
      stateEvidence,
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
    }));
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

async function applyAdapterPlans({ context, targetAdapters, result, guard }) {
  const completed = [];
  for (const adapter of targetAdapters) {
    const plan = adapter.plan(context);
    let applied;
    const later = targetAdapters.slice(targetAdapters.indexOf(adapter) + 1).map((entry) => entry.assets.configFile);
    const configBefore = plan?.configPath ? await readTextOrNull(plan.configPath) : null;
    const progress = async () => ({ targets: await inspectAdapterTargets(adapter, plan, context, configBefore), notWritten: later, completedWritten: await completedAdapterWrites(completed, context) });
    if (!(await guardWrite(result, { ...guard, progress, key: "writeAdapters" }, async () => { applied = await adapter.apply(context, plan); }))) return false;

    completed.push({ adapter, plan, configBefore });
    result.backups.push(...(applied.backupPaths ?? (applied.backupPath ? [applied.backupPath] : [])));

    if (applied.action === "create") result.configsCreated.push(applied.configFile);
    else if (applied.action === "update") result.configsUpdated.push(applied.configFile);
    else if (applied.action === "unchanged") result.configsUnchanged.push(applied.configFile);
  }
  return true;
}

async function persistGlobalState({
  stateEvidence = {},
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
  // The text on disk before this write and the text about to be written: the evidence a failed write is judged by.
  stateEvidence.preImage = await readTextOrNull(paths.statePath);
  const existingState = installedAt ? { installedAt } : await readGlobalState(paths.statePath);
  const adapterEntries = targetAdapters.map((adapter) => buildAdapterStateEntry(adapter, homeDir));
  const componentEntries = buildComponentStateEntries(targetComponents, targetAdapters);

  const nextState = createGlobalState({
    packageName,
    cliVersion,
    adapters: adapterEntries,
    components: componentEntries,
    coreFiles: componentFiles,
    backups,
    installedAt: existingState?.installedAt,
    sdd
  });
  stateEvidence.planned = serializeGlobalState(nextState);
  await writeGlobalState(paths.statePath, nextState);
}
