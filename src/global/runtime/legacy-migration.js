// L2 U7: migration of a legacy Kairo install to the managed runtime. This module only DETECTS (read-only) and describes what a
// migration changes; the write goes through installManagedRuntime (managed-runtime.js) so the existing journal covers install,
// update and rollback. It never writes and never runs a command.
//
// What is legacy: a home with no managed runtime (state 'absent'), a global `kairo` on PATH, the legacy `kairo-router@kairo` plugin
// (possibly at another version than the loaded CLI) and the user-scope Claude kit installed before U3 (L2): every kit role agent plus
// kairo-architect and kairo-test-runner. Only a file that carries its own Kairo marker is ever removed; a same-named file without it is
// the user's, is kept and is reported.
import { accessSync, constants, readFileSync, realpathSync, statSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { KIT_AGENTS } from "../hosts/claude-kit.js";
import { LEGACY_PLUGIN_ID } from "../hosts/claude-managed-router.js";
import { readActiveRoles } from "../hosts/active-roles.js";
import { isOurs } from "../hosts/plan.js";
import { BASELINE_RESPONSIBILITIES } from "../intelligence/responsibility-registry.js";
import { loadProjectRoleCatalog } from "../intelligence/role-catalog.js";
import { classifyInstallation } from "./managed-runtime.js";

export const LEGACY_DETECT_SCHEMA = "kairo.legacy-detect/v1";
/** Names the kit shipped before the single name derivation (L10); they only resolve as aliases now and the kit no longer writes them. */
export const LEGACY_KIT_ALIASES = Object.freeze(["kairo-architect", "kairo-test-runner"]);

const readJson = path => { try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; } };
const isFile = path => { try { return statSync(path).isFile(); } catch { return false; } };
const readText = path => { try { return isFile(path) ? readFileSync(path, "utf8") : null; } catch { return null; } };

/** The first executable `kairo` on `env.PATH`, with its resolved target and npm prefix, or nulls. */
function globalCli(env) {
  for (const dir of String(env?.PATH ?? "").split(delimiter).filter(Boolean)) {
    const candidate = join(dir, "kairo");
    try { accessSync(candidate, constants.X_OK); } catch { continue; }
    if (!isFile(candidate)) continue;
    let resolved = candidate;
    try { resolved = realpathSync(candidate); } catch { /* keep the PATH entry */ }
    return { onPath: candidate, resolved, prefix: dirname(candidate).endsWith("bin") ? dirname(dirname(candidate)) : null };
  }
  return { onPath: null, resolved: null, prefix: null };
}

/** The legacy router plugin as the Claude plugin registry records it (read-only), against the version of the loaded CLI. */
function legacyPlugin(homeDir, loadedVersion) {
  const entry = readJson(join(homeDir, ".claude", "plugins", "installed_plugins.json"))?.plugins?.[LEGACY_PLUGIN_ID];
  const rows = Array.isArray(entry) ? entry : entry ? [entry] : [];
  const installedVersion = rows.map(row => row?.version ?? readJson(join(String(row?.installPath ?? ""), ".claude-plugin", "plugin.json"))?.version)
    .find(version => typeof version === "string" && version !== "") ?? null;
  return { id: LEGACY_PLUGIN_ID, installed: rows.length > 0, scopes: rows.map(row => row?.scope).filter(Boolean), installedVersion, loadedVersion,
    mismatch: Boolean(installedVersion && loadedVersion && installedVersion !== loadedVersion) };
}

/**
 * Read-only facts of the current install. `agents` splits the pre-U3 kit names found in `~/.claude/agents`: `remove` (Kairo marker, legacy alias
 * or a role agent the project does not use), `keep` (Kairo marker, baseline or active responsibility: setup keeps maintaining it) and `foreign`
 * (a same-named file without the Kairo marker: never touched, reported).
 */
export async function detectLegacyInstall({ homeDir, projectDir = null, env = process.env, packageVersion = null, activeRoles } = {}) {
  const installation = classifyInstallation({ homeDir });
  const active = new Set(BASELINE_RESPONSIBILITIES);
  const roles = activeRoles ?? (projectDir ? await readActiveRoles({ homeDir, projectRoot: projectDir, catalog: loadProjectRoleCatalog({ projectRoot: projectDir }) }) : []);
  for (const role of roles ?? []) active.add(role);
  const dir = join(homeDir, ".claude", "agents");
  const candidates = [...LEGACY_KIT_ALIASES.map(name => ({ name, alias: true })), ...KIT_AGENTS.map(agent => ({ name: agent.name, role: agent.role }))];
  const agents = { dir, remove: [], keep: [], foreign: [] };
  for (const { name, alias, role } of candidates) {
    const path = join(dir, `${name}.md`);
    const text = readText(path);
    if (text === null) continue;
    if (!isOurs(text, "claude-code", name)) {
      agents.foreign.push({ name, path, reason: "a file with this name exists without the Kairo marker; kept as is" });
    } else if (alias) {
      agents.remove.push({ name, path, reason: "legacy kit alias (superseded by the canonical role agent)" });
    } else if (active.has(role)) {
      agents.keep.push({ name, path, reason: "baseline or active responsibility; kairo setup keeps it" });
    } else {
      agents.remove.push({ name, path, reason: "role agent of the old blanket kit; the role is not active in this project" });
    }
  }
  const managed = { state: installation.managed.state, installation: installation.kind, ...(installation.managed.reason ? { reason: installation.managed.reason } : {}) };
  return { schema: LEGACY_DETECT_SCHEMA, cli: globalCli(env), plugin: legacyPlugin(homeDir, packageVersion), agents, managed,
    legacyUnmigrated: installation.managed.state === "absent" };
}

/** Whether the file at `path` is still the Kairo-marked kit agent `name` (checked again inside the install lock, right before removal). */
export const ownsLegacyAgent = (name, text) => isOurs(text, "claude-code", name);
