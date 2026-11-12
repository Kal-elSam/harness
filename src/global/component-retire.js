import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buildAdapterContext } from "./adapter-context.js";
import { backupFileBeforeChange, backupTimestamp } from "./backups.js";
import { resolveComponent, resolveTargetComponents } from "./component-registry.js";
import { formatCliCommand } from "./brand/cli.js";
import { recordComponentsRetireHistory } from "./history.js";
import { printJson } from "./json-output.js";
import { buildManagedBody } from "./managed-body.js";
import { extractManagedBody, hasManagedSection, upsertManagedSection } from "./managed-section.js";
import { harnessHomePaths, resolveHomeDir } from "./paths.js";
import { resolveAdapter } from "./registry.js";
import { readGlobalState, writeGlobalState } from "./state.js";
import { assertSafePathChain, deleteRegularFileIfHash } from "./integrations/sdd-fs-guard.js";
import {
  SDD_RETIRE_ACTIONS, deleteOwnedResource, homeRelativePath, planSddOwnedResources
} from "./integrations/sdd-retire.js";
import { normalizeSddState } from "./integrations/sdd-state.js";

const RETIRABLE = "sdd-core";
const COMMAND = `components retire ${RETIRABLE}`;

async function readTextOrNull(path) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

/** Managed blocks that still carry the SDD Core section, with the block rebuilt from the remaining components. */
async function planBlocks(state, { homeDir, packageName, packageRoot, workspaceRoot, remaining, heading }) {
  const blocks = [];
  const context = buildAdapterContext({
    homeDir, packageName: packageName ?? state.packageName, packageRoot, workspaceRoot, components: remaining
  });
  const seen = new Set();
  for (const adapterState of state.adapters ?? []) {
    const kept = (reason) => blocks.push({
      path: null, relPath: String(adapterState?.configFile ?? ""), action: "kept", reason
    });
    // Only the config file the registry defines for the adapter is ever rewritten, never a path read from state.
    let adapter;
    try {
      adapter = resolveAdapter(adapterState?.id);
    } catch {
      kept("Adapter is not in the registry; its config file path comes from state and is not trusted.");
      continue;
    }
    if (adapterState.configFile !== adapter.assets.configFile) {
      kept("Config file path in state differs from the registry path; not rewritten.");
      continue;
    }
    const path = join(homeDir, adapter.assets.configFile);
    if (seen.has(path)) continue;
    seen.add(path);
    const chain = await assertSafePathChain(path, homeDir, homeDir);
    if (!chain.ok) {
      kept(`Unsafe path: ${chain.reason}`);
      continue;
    }
    const before = await readTextOrNull(path);
    if (before == null || !hasManagedSection(before)) continue;
    const managed = extractManagedBody(before);
    if (!managed.includes(heading)) {
      // The heading was edited: keep the block, and say so when it still carries text the SDD Core section builds.
      const section = resolveComponent(RETIRABLE, { workspaceRoot }).buildManagedSection(context, { id: adapter.id, assets: adapter.assets });
      const marker = section.split("\n").slice(1).find((line) => line.trim() !== "");
      if (marker && managed.includes(marker)) {
        kept(`The ${heading.replace(/^### /, "")} section heading was not found as written; the block is left as is and a later sync repairs it.`);
        blocks[blocks.length - 1].relPath = homeRelativePath(homeDir, path);
      }
      continue;
    }
    const body = buildManagedBody(context, { id: adapter.id, assets: adapter.assets });
    const { content: next, changed } = upsertManagedSection(before, body);
    if (!changed) continue;
    blocks.push({
      path, before, next, relPath: homeRelativePath(homeDir, path), action: "rewrite",
      reason: `Drops the ${heading.replace(/^### /, "")} section; text outside the markers is untouched.`
    });
  }
  return blocks;
}

function publicEntry(entry) {
  return { path: entry.relPath, action: entry.action, reason: entry.reason };
}

function publicPlan(plan) {
  return {
    component: plan.component,
    blocks: plan.blocks.map(publicEntry),
    files: plan.files.map(publicEntry),
    assets: plan.assets.map(publicEntry)
  };
}

export async function planSddRetirement({ homeDir, packageName, packageRoot = null, workspaceRoot = null }) {
  const paths = harnessHomePaths(homeDir);
  const state = await readGlobalState(paths.statePath);
  if (!state) {
    throw new Error(`No global state found at ~/.harness/state.json. Nothing to retire.`);
  }
  const inState = (state.components ?? []).some((entry) => entry.id === RETIRABLE);
  const remainingIds = (state.components ?? []).map((entry) => entry.id).filter((id) => id !== RETIRABLE);
  const remaining = resolveTargetComponents({ components: remainingIds, workspaceRoot });
  const dependent = remaining.find((component) => component.id === RETIRABLE);
  if (dependent) {
    throw new Error(`Another installed component requires ${RETIRABLE}; it cannot be retired.`);
  }
  const heading = `### ${resolveComponent(RETIRABLE, { workspaceRoot }).label}`;
  const blocks = await planBlocks(state, { homeDir, packageName, packageRoot, workspaceRoot, remaining, heading });
  const { files, assets } = await planSddOwnedResources(state, { homeDir });
  const sdd = normalizeSddState(state.sdd);
  const stateCleanup = sdd.adopted.length > 0 || sdd.personaAgentIds.length > 0
    || [...files, ...assets].some((entry) => entry.action === SDD_RETIRE_ACTIONS.ALREADY_ABSENT && entry.stateKey);
  const deletions = [...files, ...assets].filter((entry) => entry.action === SDD_RETIRE_ACTIONS.DELETE);
  return {
    state,
    component: inState
      ? { id: RETIRABLE, action: "remove", reason: "Leaves the saved component list so sync no longer selects it." }
      : { id: RETIRABLE, action: "already-absent", reason: "Not in the saved component list." },
    blocks, files, assets,
    // Kept entries are informational: only what will actually change counts as work.
    hasWork: inState || blocks.some((entry) => entry.action === "rewrite") || deletions.length > 0 || stateCleanup
  };
}

async function backUpBeforeChange(plan, { homeDir, paths }) {
  const timestamp = backupTimestamp();
  const targets = [
    ...plan.blocks.filter((entry) => entry.action === "rewrite").map((entry) => entry.path),
    ...[...plan.files, ...plan.assets].filter((entry) => entry.action === SDD_RETIRE_ACTIONS.DELETE).map((entry) => entry.path)
  ];
  const backups = [];
  for (const filePath of targets) {
    try {
      const backup = await backupFileBeforeChange({ backupsDir: paths.backupsDir, homeDir, filePath, timestamp });
      if (backup) backups.push(backup);
    } catch (error) {
      throw new Error(`Backup of ${homeRelativePath(homeDir, filePath)} failed: ${error.message}. Nothing was changed.`);
    }
  }
  return backups;
}

function finalState(state, { removedPaths, removedKeys }) {
  const sdd = normalizeSddState(state.sdd);
  const files = sdd.files.filter((file) => !removedPaths.has(file.destinationPath));
  const coreFiles = Object.fromEntries(Object.entries(state.coreFiles ?? {}).filter(([key]) => !removedKeys.has(key)));
  const now = new Date().toISOString();
  return {
    ...state,
    updatedAt: now,
    coreFiles,
    sdd: {
      ...sdd,
      persona: "off",
      personaAgentIds: [],
      agentIds: [...new Set(files.flatMap((file) => file.agentIds ?? []))].sort(),
      files,
      adopted: [],
      updatedAt: now
    }
  };
}

/**
 * Makes Kairo stop managing sdd-core in an existing install. Never called by setup, sync, upgrade or a hook.
 * `deleteFile` is a seam for tests; the default is the hash-gated delete the SDD rollback uses.
 */
export async function retireComponent({
  componentId,
  homeDir = resolveHomeDir(),
  packageName,
  packageRoot = null,
  cliVersion,
  workspaceRoot = null,
  dryRun = false,
  yes = false,
  deleteFile = deleteRegularFileIfHash
} = {}) {
  if (componentId !== RETIRABLE) {
    throw new Error(`components retire supports only ${RETIRABLE} (got "${componentId}").`);
  }
  // No prompt exists: without --dry-run or --yes the command refuses, interactive or not, text or JSON.
  if (!dryRun && !yes) {
    throw new Error(`${COMMAND} requires --yes to apply (or --dry-run to preview). Nothing was changed.`);
  }

  const paths = harnessHomePaths(homeDir);
  const plan = await planSddRetirement({ homeDir, packageName, packageRoot, workspaceRoot });
  const shown = publicPlan(plan);
  const outcome = (status, extra = {}) => ({
    ok: true, status, component: RETIRABLE, plan: shown, backups: [], failures: [], ...extra
  });

  if (!plan.hasWork) return outcome("noop");
  if (dryRun) return outcome("planned");

  const backups = await backUpBeforeChange(plan, { homeDir, paths });
  await writeGlobalState(paths.statePath, {
    ...plan.state,
    updatedAt: new Date().toISOString(),
    components: (plan.state.components ?? []).filter((entry) => entry.id !== RETIRABLE)
  });

  const failures = [];
  const fail = (relPath, error) => failures.push({ path: relPath, error });
  for (const block of plan.blocks.filter((entry) => entry.action === "rewrite")) {
    try {
      if ((await readTextOrNull(block.path)) !== block.before) {
        throw new Error("Config file changed since the plan was computed; run the command again.");
      }
      await writeFile(block.path, block.next, "utf8");
    } catch (error) {
      fail(block.relPath, error.message);
    }
  }

  const removedPaths = new Set();
  const removedKeys = new Set();
  for (const entry of [...plan.files, ...plan.assets]) {
    let gone = entry.action === SDD_RETIRE_ACTIONS.ALREADY_ABSENT;
    if (entry.action === SDD_RETIRE_ACTIONS.DELETE) {
      const result = await deleteOwnedResource(entry, { homeDir, deleteFile });
      if (result.outcome === "failed") fail(entry.relPath, result.error);
      else if (result.outcome === SDD_RETIRE_ACTIONS.KEPT_MODIFIED) {
        fail(entry.relPath, `File changed after the plan was computed and was kept (${result.reason}).`);
      }
      gone = result.outcome === "deleted";
    }
    // A path kept because it is adopted leaves the tracked files too, so no later run can delete it.
    if (entry.kind === "skill" && entry.adopted && entry.action === SDD_RETIRE_ACTIONS.KEPT_NOT_OWNED && entry.stateKey != null) {
      removedPaths.add(entry.stateKey);
      continue;
    }
    if (!gone || entry.stateKey == null) continue;
    (entry.kind === "skill" ? removedPaths : removedKeys).add(entry.stateKey);
  }

  await writeGlobalState(paths.statePath, finalState(await readGlobalState(paths.statePath) ?? plan.state, { removedPaths, removedKeys }));

  const status = failures.length > 0 ? "partial" : "applied";
  await recordComponentsRetireHistory(homeDir, { cliVersion, status, backups });
  return { ok: failures.length === 0, status, component: RETIRABLE, plan: shown, backups, failures };
}

export async function runComponentsRetire(options) {
  const result = await retireComponent({
    ...options,
    homeDir: resolveHomeDir(),
    workspaceRoot: options.workspaceRoot ?? options.cwd ?? null
  });

  if (options.json) {
    printJson(result);
    if (!result.ok) process.exitCode = 1;
    return result;
  }

  printRetireHuman(result);
  if (!result.ok) process.exitCode = 1;
  return result;
}

function printRetireHuman(result) {
  console.log(formatCliCommand(COMMAND));
  const { plan } = result;
  console.log(`Component: ${plan.component.action} ${plan.component.id} — ${plan.component.reason}`);
  for (const [label, entries] of [["Managed blocks", plan.blocks], ["Skill files", plan.files], ["Component assets", plan.assets]]) {
    if (entries.length === 0) continue;
    console.log(`${label}:`);
    for (const entry of entries) console.log(`  ${entry.action.padEnd(15)} ${entry.path} — ${entry.reason}`);
  }
  if (result.status === "noop") return void console.log("Nothing to retire: sdd-core is already retired.");
  if (result.status === "planned") {
    return void console.log(`Dry-run only — nothing written. Run ${formatCliCommand(`${COMMAND} --yes`)} to apply.`);
  }
  console.log(`Backups: ${result.backups.length}`);
  if (result.failures.length > 0) {
    console.log("Retire finished partially. Failed resources are still tracked:");
    for (const failure of result.failures) console.log(`  ${failure.path} — ${failure.error}`);
    console.log(`Run ${formatCliCommand(`${COMMAND} --yes`)} again to finish.`);
    return;
  }
  console.log("Retire complete. Select sdd-core explicitly with --components to bring it back.");
}
