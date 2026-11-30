import { existsSync } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { hashBuffer } from "../hash.js";
import { buildManagedBody } from "./managed-body.js";
import { hasManagedSection, upsertManagedSection } from "./managed-section.js";
import { resolveComponent } from "./component-registry.js";
import { resolveComponentTemplateDir } from "./component-paths.js";
import { listAdapters } from "./registry.js";
import { formatCliCommand } from "./brand/cli.js";
import { LINK_RESOLUTION, findComponentLink } from "./component-installer.js";

/**
 * Check statuses of a component path that is, or sits below, a symbolic link. They are never healthy, never
 * repairable by sync (Kairo does not write at or through a link) and are shown to the user under these exact labels.
 * CONFLICT: a link stands where Kairo would write and its target is inside the Kairo home or cannot be resolved.
 * UNSAFE_TARGET: the resolved target lies outside the Kairo home.
 */
export const LINK_CHECK_STATUS = Object.freeze({ CONFLICT: "CONFLICT", UNSAFE_TARGET: "UNSAFE_TARGET" });

export function isLinkCheckStatus(status) {
  return status === LINK_CHECK_STATUS.CONFLICT || status === LINK_CHECK_STATUS.UNSAFE_TARGET;
}

export function hasLinkProblem(checks = []) {
  return checks.some((check) => isLinkCheckStatus(check.status));
}

export async function detectGlobalDrift({ homeDir, paths, state, packageRoot, workspaceRoot = null, context }) {
  if (!state) {
    return [{
      name: "~/.harness/state.json",
      status: "missing",
      category: "state",
      detail: `Not found. Run "${formatCliCommand("install")}" first.`
    }];
  }

  const checks = [
    stateMetadataCheck(state),
    ...await componentAssetDrift({ paths, state, packageRoot, workspaceRoot, context }),
    ...await managedSectionDrift({ homeDir, state, context }),
    ...await componentSectionDrift({ homeDir, state, workspaceRoot, context }),
    ...await adapterConfigDrift({ homeDir, state, context })
  ];

  return checks;
}

export function hasRepairableDrift(checks) {
  return checks.some((check) => check.status === "missing" || check.status === "stale");
}

export function driftChecksToDoctor(checks) {
  return checks;
}

function stateMetadataCheck(state) {
  return {
    name: "~/.harness/state.json",
    status: "ok",
    category: "state",
    detail: `cliVersion=${state.cliVersion ?? "unknown"}, adapters=${state.adapters?.length ?? 0}, components=${state.components?.length ?? 0}`
  };
}

async function componentAssetDrift({ paths, state, packageRoot, workspaceRoot, context }) {
  const checks = [];
  const reportedLinks = new Map();
  const installedComponents = context.components;

  for (const component of installedComponents) {
    const templateDir = resolveComponentTemplateDir(component, { packageRoot, workspaceRoot });
    if (!existsSync(templateDir)) continue;

    for (const assetFile of component.assetFiles) {
      const relativePath = `components/${component.id}/${assetFile}`;
      const templatePath = join(templateDir, assetFile);
      const destinationPath = join(paths.root, relativePath);

      // Looked at without following any link: a link on the way (the file, its directory or the components
      // directory) is reported once, whatever its target holds, and the target is never read.
      const link = await findComponentLink(paths.root, relativePath);
      if (link) {
        // The link is one check, but every component whose files are reached through it is affected: the check
        // lists them all in `componentIds`, so no such component is ever reported healthy.
        const known = reportedLinks.get(link);
        if (!known) {
          const check = await linkCheck({ rootDir: paths.root, link, componentId: component.id });
          reportedLinks.set(link, check);
          checks.push(check);
        } else if (!known.componentIds.includes(component.id)) {
          known.componentIds.push(component.id);
        }
        continue;
      }

      const templateContent = await readFile(templatePath);
      const expectedHash = hashBuffer(templateContent);

      if (!existsSync(destinationPath)) {
        checks.push({
          name: `~/.harness/${relativePath}`,
          status: "missing",
          category: "component_asset",
          componentId: component.id,
          detail: "Component asset missing on disk."
        });
        continue;
      }

      const diskContent = await readFile(destinationPath);
      const diskHash = hashBuffer(diskContent);
      const trackedHash = state.coreFiles?.[relativePath];

      if (diskHash !== expectedHash) {
        checks.push({
          name: `~/.harness/${relativePath}`,
          status: "stale",
          category: "component_asset",
          componentId: component.id,
          detail: `Asset hash drift (disk ${diskHash.slice(0, 8)} vs template ${expectedHash.slice(0, 8)}).`
        });
      } else if (trackedHash && trackedHash !== expectedHash) {
        checks.push({
          name: `~/.harness/${relativePath}`,
          status: "stale",
          category: "component_asset",
          componentId: component.id,
          detail: `State hash drift. Run ${formatCliCommand("sync")} to refresh metadata.`
        });
      } else {
        checks.push({
          name: `~/.harness/${relativePath}`,
          status: "ok",
          category: "component_asset",
          componentId: component.id,
          detail: `hash=${expectedHash.slice(0, 8)}`
        });
      }
    }
  }

  return checks;
}

async function linkCheck({ rootDir, link, componentId }) {
  let status = LINK_CHECK_STATUS.CONFLICT;
  try {
    const target = await realpath(link);
    const root = await realpath(rootDir);
    if (target !== root && !target.startsWith(root + sep)) status = LINK_CHECK_STATUS.UNSAFE_TARGET;
  } catch {
    // A link that points to nothing (or loops) cannot be resolved: it still stands where Kairo would write.
  }
  const where = status === LINK_CHECK_STATUS.UNSAFE_TARGET
    ? "points outside the Kairo home"
    : "stands where Kairo would write";
  return {
    name: `~/.harness/${relative(rootDir, link).split(sep).join("/")}`,
    status,
    category: "component_asset",
    componentId,
    componentIds: [componentId],
    detail: `${link} is a symbolic link that ${where}; Kairo never writes through or replaces a link. Manual resolution: ${LINK_RESOLUTION}.`
  };
}

async function managedSectionDrift({ homeDir, state, context }) {
  const checks = [];
  const installedAdapterIds = new Set(state.adapters?.map((entry) => entry.id) ?? []);

  for (const adapter of listAdapters()) {
    if (!installedAdapterIds.has(adapter.id)) continue;

    const configFile = adapter.assets.configFile;
    const configPath = join(homeDir, configFile);
    const checkName = `managed-section:${configFile}`;

    if (!existsSync(configPath)) {
      checks.push({
        name: checkName,
        status: "missing",
        category: "managed_section",
        adapterId: adapter.id,
        configFile,
        detail: `Installed adapter config missing: ~/${configFile}`
      });
      continue;
    }

    const content = await readFile(configPath, "utf8");
    const expectedBody = buildManagedBody(context, { id: adapter.id, assets: adapter.assets });
    const sectionStatus = classifyManagedSection(content, expectedBody);

    checks.push({
      name: checkName,
      status: sectionStatus,
      category: "managed_section",
      adapterId: adapter.id,
      configFile,
      detail: managedSectionDetail(sectionStatus, configFile)
    });
  }

  return checks;
}

async function componentSectionDrift({ homeDir, state, workspaceRoot, context }) {
  const checks = [];

  for (const stateEntry of state.components ?? []) {
    const component = resolveComponent(stateEntry.id, { workspaceRoot });
    const heading = componentSectionHeading(component);

    for (const configFile of stateEntry.managedTargets ?? []) {
      const configPath = join(homeDir, configFile);
      const checkName = `component-section:${component.id}:${configFile}`;

      if (!existsSync(configPath)) {
        checks.push({
          name: checkName,
          status: "missing",
          category: "component_section",
          componentId: component.id,
          configFile,
          detail: `Managed target missing: ~/${configFile}`
        });
        continue;
      }

      const content = await readFile(configPath, "utf8");
      let status = "ok";

      if (!hasManagedSection(content)) {
        status = "missing";
      } else if (!content.includes(heading)) {
        status = "stale";
      }

      checks.push({
        name: checkName,
        status,
        category: "component_section",
        componentId: component.id,
        configFile,
        detail: componentSectionDetail(status, component.id, configFile)
      });
    }
  }

  return checks;
}

async function adapterConfigDrift({ homeDir, state, context }) {
  const checks = [];

  for (const adapter of listAdapters()) {
    const stateEntry = state.adapters?.find((entry) => entry.id === adapter.id);
    const detected = adapter.detect(context);
    const isRelevant = detected || Boolean(stateEntry);

    if (!isRelevant) {
      checks.push({
        name: `agent:${adapter.id}`,
        status: "warning",
        category: "adapter",
        adapterId: adapter.id,
        detail: "Not detected on this machine."
      });
      continue;
    }

    if (!stateEntry) continue;

    checks.push(...(adapter.additionalDriftChecks?.(context) ?? []));

    const configPath = join(homeDir, adapter.assets.configFile);
    if (!existsSync(configPath)) {
      checks.push({
        name: `agent:${adapter.id}`,
        status: "missing",
        category: "adapter",
        adapterId: adapter.id,
        detail: `Installed in state but config missing: ~/${adapter.assets.configFile}`
      });
    }
  }

  return checks;
}

function classifyManagedSection(content, expectedBody) {
  if (!hasManagedSection(content)) return "missing";

  const { changed } = upsertManagedSection(content, expectedBody);
  return changed ? "stale" : "ok";
}

function managedSectionDetail(status, configFile) {
  switch (status) {
    case "missing":
      return `No managed section in ~/${configFile}. Run "${formatCliCommand("sync")}".`;
    case "stale":
      return `Stale managed section in ~/${configFile}. Run "${formatCliCommand("sync")}".`;
    default:
      return `Managed section in sync at ~/${configFile}`;
  }
}

function componentSectionDetail(status, componentId, configFile) {
  switch (status) {
    case "missing":
      return `Missing managed section for ${componentId} in ~/${configFile}`;
    case "stale":
      return `Stale managed section for ${componentId} in ~/${configFile}`;
    default:
      return `Component section in sync for ${componentId} in ~/${configFile}`;
  }
}

function componentSectionHeading(component) {
  return `### ${component.label}`;
}

/**
 * Drift of a managed runtime installation (Runtime Convergence S8), read-only: the managed state itself, the bound runtime
 * files against their detached receipt, the Codex hooks against a plan for the bound runtime, and the owned Claude
 * wrappers against their bound rendering. Statuses: ok, stale (sync or reinstall repairs it), corrupt, or the managed state
 * (absent, corrupt, incompatible) when there is no valid installation to compare with.
 */
export async function detectManagedRuntimeDrift({ homeDir }) {
  const { inspectManagedRuntime, managedAdapterContext, verifyRuntimeFiles } = await import("./runtime/managed-runtime.js");
  const inspected = inspectManagedRuntime({ homeDir });
  if (inspected.state !== "valid") return [{ name: "managed:state", status: inspected.state, category: "managed", detail: inspected.reason }];
  const runtime = inspected.runtime;
  const checks = [{ name: "managed:state", status: "ok", category: "managed", detail: `bound to ${runtime.runtimeRoot}` }];
  try {
    await verifyRuntimeFiles(runtime.runtimeRoot, JSON.parse(await readFile(`${runtime.runtimeRoot}.receipt.json`, "utf8")));
    checks.push({ name: "managed:runtime-files", status: "ok", category: "managed" });
  } catch (error) {
    checks.push({ name: "managed:runtime-files", status: "corrupt", category: "managed", detail: error.message });
  }
  try {
    if (!existsSync(join(homeDir, ".codex"))) checks.push({ name: "managed:codex-hooks", status: "ok", category: "managed", detail: "Codex not installed" });
    else {
      const { planCodexGuard } = await import("./hosts/codex-guard-hook.js");
      const stale = planCodexGuard(managedAdapterContext({ homeDir, runtime })).changed;
      checks.push({ name: "managed:codex-hooks", status: stale ? "stale" : "ok", category: "managed" });
    }
  } catch (error) {
    checks.push({ name: "managed:codex-hooks", status: "stale", category: "managed", detail: error.message });
  }
  const { planOwnedWrappers } = await import("./hosts/claude-managed-router.js");
  const projectDir = runtime.claude?.projectDir;
  const unpinned = projectDir ? planOwnedWrappers({ projectDir, runtime }).filter((plan) => plan.changed).map((plan) => plan.path) : [];
  checks.push({ name: "managed:wrappers", status: unpinned.length ? "stale" : "ok", category: "managed", ...(unpinned.length ? { detail: unpinned.join(", ") } : {}) });
  return checks;
}
