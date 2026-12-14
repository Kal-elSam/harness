// Claude side of a managed installation (Runtime Convergence S6, S7, S9):
// - owned transport wrappers (.claude/agents/kairo-PROVIDER.md carrying the Kairo ownership marker) are pinned to the bound
//   runtime instead of a `kairo` on PATH; an update re-pins them, so none stays on a previous runtime;
// - the kairo-router plugin comes from the verified runtime itself, registered as the separate `kairo-managed`
//   marketplace. The legacy `kairo` marketplace is never modified or removed; the legacy plugin is only disabled in the
//   project's local scope, so other projects keep their setup and one session is never governed by both plugins.
import { existsSync, readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { writeAtomicText } from "../runtime/write-atomic-json.js";
import { LEGACY_MARKETPLACE, MANAGED_MARKETPLACE, ROUTER_PLUGIN, symlinkViolation } from "../runtime/managed-runtime.js";
import { INSTALLED_WRAPPER_COMMANDS, bindCliCommands, cliWords, renderWrapperAgent } from "./claude-code.js";
import { markerText } from "./render.js";

export const MANAGED_PLUGIN_ID = `${ROUTER_PLUGIN}@${MANAGED_MARKETPLACE}`;
export const LEGACY_PLUGIN_ID = `${ROUTER_PLUGIN}@${LEGACY_MARKETPLACE}`;

/** A wrapper agent whose Kairo commands run the bound runtime: `"NODE" "CLI" team ...` instead of `kairo team ...`. */
export function renderBoundWrapper(provider, runtime) {
  const { path, content } = renderWrapperAgent(provider);
  // The same quoting as `roles sync` and the kit (claude-code.js): each bound path is one double-quoted word, a control character is refused.
  return { path, content: bindCliCommands(content, cliWords([runtime.nodePath, runtime.cliPath])) };
}

/** Plans the owned wrappers of `projectDir`; agent files without the ownership marker are never touched. */
export function planOwnedWrappers({ projectDir, runtime }) {
  const plans = [];
  for (const provider of Object.keys(INSTALLED_WRAPPER_COMMANDS)) {
    const name = `kairo-${provider}`;
    const target = join(projectDir, ".claude", "agents", `${name}.md`);
    if (!existsSync(target)) continue;
    const current = readFileSync(target, "utf8");
    if (!current.includes(markerText("claude-code", name))) continue;
    const next = renderBoundWrapper(provider, runtime).content;
    plans.push({ path: target, base: projectDir, current, next, changed: next !== current });
  }
  return plans;
}

export async function applyOwnedWrappers(plans) {
  for (const plan of plans.filter((entry) => entry.changed)) {
    const problem = await symlinkViolation(plan.base, plan.path);
    if (problem) throw new Error(problem);
    // Re-read before mutation: never overwrite a change made after planning.
    if (readFileSync(plan.path, "utf8") !== plan.current) throw new Error(`${plan.path} changed after planning; retry.`);
    await mkdir(dirname(plan.path), { recursive: true });
    await writeAtomicText(plan.path, plan.next);
  }
}

const readJson = (path) => { try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; } };

/** Whether the legacy plugin is installed in any scope (read-only look at the Claude plugin registry). */
export function legacyPluginInstalled(homeDir) {
  const entry = readJson(join(homeDir, ".claude", "plugins", "installed_plugins.json"))?.plugins?.[LEGACY_PLUGIN_ID];
  return Array.isArray(entry) ? entry.length > 0 : Boolean(entry);
}

/** Whether the project's local scope already disables the legacy plugin. */
export function legacyDisabledLocally(projectDir) {
  return readJson(join(projectDir, ".claude", "settings.local.json"))?.enabledPlugins?.[LEGACY_PLUGIN_ID] === false;
}

const managedPluginSetting = (projectDir) => readJson(join(projectDir, ".claude", "settings.local.json"))?.enabledPlugins?.[MANAGED_PLUGIN_ID];

/**
 * Per-project deactivation (L2 U8): the same native mechanism that already disables the legacy plugin in one project (claude plugin disable
 * --scope local), applied to the managed router. The project's own local settings say whether Kairo is active there (`enabledPlugins`), so
 * there is no registry of projects. Read-only. `status` is 'active' (enabled), 'deactivated' (disabled by this mechanism) or 'not-activated'.
 */
export function planProjectDeactivation({ projectDir }) {
  const setting = managedPluginSetting(projectDir);
  const status = setting === true ? "active" : setting === false ? "deactivated" : "not-activated";
  return { status, settingsPath: join(projectDir, ".claude", "settings.local.json"),
    steps: status === "active" ? [{ argv: ["plugin", "disable", MANAGED_PLUGIN_ID, "--scope", "local"], undo: [["plugin", "enable", MANAGED_PLUGIN_ID, "--scope", "local"]] }] : [] };
}

/**
 * The native Claude CLI steps that make `projectDir` run the kairo-router of `runtimeRoot` from the separate kairo-managed
 * marketplace, each with its exact undo. `previous` is the Claude part of the previous managed state (or null).
 * Nothing global is removed: the legacy kairo marketplace is never touched, the legacy plugin is only disabled in the
 * project's local scope (so other projects keep it and one session never runs both plugins).
 */
export function planNativePluginSteps({ homeDir, projectDir, runtimeRoot, previous = null }) {
  const steps = [];
  const sameProject = previous?.projectDir === projectDir;
  const sameSource = previous?.marketplaceSource === runtimeRoot;
  if (previous?.marketplaceSource && !sameSource) {
    steps.push({ argv: ["plugin", "marketplace", "remove", MANAGED_MARKETPLACE],
      undo: [["plugin", "marketplace", "add", previous.marketplaceSource], ["plugin", "install", MANAGED_PLUGIN_ID, "--scope", "local"]] });
  }
  if (!sameSource) steps.push({ argv: ["plugin", "marketplace", "add", runtimeRoot], undo: [["plugin", "marketplace", "remove", MANAGED_MARKETPLACE]] });
  if (!sameSource || !sameProject) {
    steps.push({ argv: ["plugin", "install", MANAGED_PLUGIN_ID, "--scope", "local"], undo: [["plugin", "uninstall", MANAGED_PLUGIN_ID, "--scope", "local"]] });
  }
  // A project deactivated earlier (planProjectDeactivation) is activated again by the next install for it.
  if (managedPluginSetting(projectDir) === false) {
    steps.push({ argv: ["plugin", "enable", MANAGED_PLUGIN_ID, "--scope", "local"], undo: [["plugin", "disable", MANAGED_PLUGIN_ID, "--scope", "local"]] });
  }
  if (legacyPluginInstalled(homeDir) && !legacyDisabledLocally(projectDir)) {
    steps.push({ argv: ["plugin", "disable", LEGACY_PLUGIN_ID, "--scope", "local"], undo: [["plugin", "enable", LEGACY_PLUGIN_ID, "--scope", "local"]], legacyDisable: true });
  }
  return steps;
}

/**
 * The default native runner: the claude CLI through the canonical provider environment policy, like `kairo setup`'s router
 * install. Not exercised by the isolated tests (they inject a runner); S11 forbids running it against a real installation.
 */
export async function createClaudeCliRunner({ env = process.env } = {}) {
  const { createProviderSpawnSync } = await import("../runtime/provider-env.js");
  const { execFileSync } = await import("node:child_process");
  const run = createProviderSpawnSync({ provider: "generic", kind: "probe", spawnImpl: execFileSync, keep: ["SSH_AUTH_SOCK", "SSH_AGENT_PID"],
    denylistReason: "claude plugin management needs the git, ssh and proxy environment of the user; billing variables and secrets are removed" });
  return (argv, { cwd }) => { run("claude", argv, { cwd, env, stdio: ["ignore", "pipe", "pipe"], timeout: 120000 }); };
}
