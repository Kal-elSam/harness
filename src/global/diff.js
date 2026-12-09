import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describeSddOperations, updateGlobalHarness } from "./global-installer.js";
import { needsManagedRepair } from "./governance-repair.js";
import { harnessHomePaths } from "./paths.js";
import { readGlobalState } from "./state.js";
import { buildStatusReport } from "./status.js";
import { hasLinkProblem } from "./drift.js";
import { LINK_RESOLUTION } from "./component-installer.js";
import { userOwnedContent } from "./managed-section.js";
import { formatCliCommand } from "./brand/cli.js";

export async function buildDiffReport(homeDir, {
  packageRoot,
  packageName,
  cliVersion,
  workspaceRoot = null
}) {
  const paths = harnessHomePaths(homeDir);
  const state = await readGlobalState(paths.statePath);

  if (!state) {
    return {
      homeDir,
      installed: false,
      status: "setup-required",
      hasChanges: false,
      summary: "No managed state found.",
      nextAction: `Run "${formatCliCommand("setup --dry-run")}" to preview the initial managed plan.`,
      changes: [],
      preserved: []
    };
  }

  const statusReport = await buildStatusReport(homeDir, { packageRoot, workspaceRoot });
  const linkProblem = hasLinkProblem(statusReport.checks ?? []);
  const cleanReport = async () => ({
    homeDir,
    installed: true,
    status: "clean",
    hasChanges: false,
    summary: "No managed changes.",
    nextAction: "Ecosystem in sync. No managed changes would be applied.",
    changes: [],
    preserved: await collectPreservedContent(homeDir, state)
  });
  if (!needsManagedRepair(statusReport) && !linkProblem) return cleanReport();

  const plan = await updateGlobalHarness({
    packageRoot,
    packageName,
    cliVersion,
    homeDir,
    workspaceRoot,
    dryRun: true
  });

  const changes = buildChangesFromPlan(plan);
  // The pending SDD creates and updates come from the plan the lifecycle already returned and count as planned
  // changes. A file kept by conflict is not a change: it is listed as kept, with its reason.
  const kept = [];
  for (const file of describeSddOperations(plan, homeDir)?.files ?? []) {
    if (file.action === "conflict") {
      kept.push({ target: file.path, reason: file.reason ?? "conflict" });
      continue;
    }
    changes.push({
      kind: "sdd_skill",
      action: file.action,
      target: file.path,
      status: "planned",
      detail: `SDD skill file would be ${file.action === "create" ? "created" : "updated"} at ~/${file.path}.`
    });
  }
  const preserved = await collectPreservedForChanges(homeDir, plan);

  // A component link conflict from the plan itself: the apply stops on it before it writes anything, so the summary
  // never says clean or that nothing is planned. `status` and `hasChanges` keep their meaning.
  const conflicts = (plan.integrations?.components?.conflicts ?? []).map(({ component, path }) => ({ component, path }));
  if (conflicts.length === 0 && !needsManagedRepair(statusReport)) return cleanReport();
  if (conflicts.length > 0) {
    const stillDrifted = needsManagedRepair(statusReport);
    return {
      homeDir,
      installed: true,
      status: stillDrifted ? "drift" : "clean",
      hasChanges: stillDrifted,
      summary: `Component link conflict: ${conflicts.map((conflict) => `component ${conflict.component}: ${conflict.path} is a symbolic link`).join("; ")}. Nothing will be written until it is resolved.`,
      nextAction: `Remove or replace the link by hand (${LINK_RESOLUTION}), then run "${formatCliCommand("sync")}".`,
      changes,
      conflicts,
      ...(kept.length > 0 ? { kept } : {}),
      preserved
    };
  }

  if (changes.length === 0 && kept.length > 0) {
    return {
      homeDir,
      installed: true,
      status: "clean",
      hasChanges: false,
      summary: `No managed changes planned. ${kept.length} existing SDD file(s) would be kept unmodified because of a conflict.`,
      nextAction: `Inspect them with "${formatCliCommand("components verify sdd-core")}"; "${formatCliCommand("components configure sdd-core --overwrite-conflicts")}" replaces them after a backup.`,
      changes,
      kept,
      preserved
    };
  }

  return {
    homeDir,
    installed: true,
    status: "drift",
    hasChanges: true,
    summary: `${changes.length} managed change(s) planned.`,
    nextAction: `Run "${formatCliCommand("sync")}" to apply these managed repairs.`,
    changes,
    ...(kept.length > 0 ? { kept } : {}),
    preserved
  };
}

export async function summarizeInstallPreflight(homeDir, plan) {
  const changes = buildChangesFromPlan({ ...plan, repairs: plan.repairs ?? [] });

  for (const coreFile of plan.coreFiles ?? []) {
    if (changes.some((change) => change.target === coreFile)) continue;
    changes.push({
      kind: "component_asset",
      action: "create",
      target: coreFile,
      status: "planned",
      detail: `Component asset would be written to ~/.harness/${coreFile}.`
    });
  }

  const preserved = await collectPreservedForChanges(homeDir, plan);

  return {
    summary: changes.length > 0
      ? `${changes.length} managed change(s) planned.`
      : "No managed changes planned.",
    changes,
    preserved
  };
}

export function buildChangesFromPlan(plan) {
  const changes = [];

  for (const repair of plan.repairs ?? []) {
    changes.push({
      kind: repair.category,
      action: repairAction(repair),
      target: repairTarget(repair),
      status: repair.status,
      detail: repair.detail
    });
  }

  for (const configFile of plan.configsCreated ?? []) {
    if (changes.some((change) => change.target === configFile)) continue;
    changes.push({
      kind: "config",
      action: "create",
      target: configFile,
      status: "planned",
      detail: `Managed config would be created at ~/${configFile}.`
    });
  }

  for (const configFile of plan.configsUpdated ?? []) {
    if (changes.some((change) => change.target === configFile)) continue;
    changes.push({
      kind: "config",
      action: "update",
      target: configFile,
      status: "planned",
      detail: `Managed config would be updated at ~/${configFile}.`
    });
  }

  for (const configFile of plan.configsRepaired ?? []) {
    if (changes.some((change) => change.target === configFile)) continue;
    changes.push({
      kind: "config",
      action: "repair",
      target: configFile,
      status: "planned",
      detail: `Managed section would be repaired at ~/${configFile}.`
    });
  }

  return changes;
}

function repairAction(repair) {
  if (repair.status === "missing") {
    return repair.category === "managed_section" ? "create" : "repair";
  }

  if (repair.status === "stale") {
    return repair.category === "managed_section" || repair.category === "component_section"
      ? "replace"
      : "repair";
  }

  return "repair";
}

function repairTarget(repair) {
  if (repair.category === "component_asset") {
    return repair.name.replace(/^~\//, "");
  }

  return repair.configFile ?? repair.name;
}

async function collectPreservedContent(homeDir, state) {
  const preserved = [];
  const configFiles = new Set(
    (state.adapters ?? []).map((adapter) => adapter.configFile)
  );

  for (const configFile of configFiles) {
    const entry = await readPreservedEntry(homeDir, configFile);
    if (entry) preserved.push(entry);
  }

  return preserved;
}

async function collectPreservedForChanges(homeDir, plan) {
  const configFiles = new Set([
    ...(plan.configsCreated ?? []),
    ...(plan.configsUpdated ?? []),
    ...(plan.configsRepaired ?? []),
    ...(plan.repairs ?? [])
      .filter((repair) => repair.configFile)
      .map((repair) => repair.configFile)
  ]);

  const preserved = [];

  for (const configFile of configFiles) {
    const entry = await readPreservedEntry(homeDir, configFile);
    if (entry) preserved.push(entry);
  }

  return preserved;
}

async function readPreservedEntry(homeDir, configFile) {
  const configPath = join(homeDir, configFile);
  if (!existsSync(configPath)) return null;

  const content = await readFile(configPath, "utf8");
  const preserved = userOwnedContent(content).trim();

  if (preserved.length === 0) return null;

  return {
    path: configFile,
    preservedUserContent: preserved,
    intact: true
  };
}

export function buildDiffJson(report, { cliVersion = null } = {}) {
  return {
    ok: true,
    installed: report.installed,
    status: report.status,
    hasChanges: report.hasChanges,
    cliVersion,
    summary: report.summary,
    nextAction: report.nextAction,
    changes: report.changes,
    ...(report.kept?.length > 0 ? { kept: report.kept } : {}),
    preserved: report.preserved
  };
}
