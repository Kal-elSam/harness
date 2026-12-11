// L2 U7: migration of a legacy Kairo install to the managed runtime. This module only DETECTS (read-only) and describes what a
// migration changes; the write goes through installManagedRuntime (managed-runtime.js) so the existing journal covers install,
// update and rollback. It never writes and never runs a command.
//
// What is legacy: a home with no managed runtime (state 'absent'), a global `kairo` on PATH, the legacy `kairo-router@kairo` plugin
// (possibly at another version than the loaded CLI) and the user-scope Claude kit installed before U3 (L2): every kit role agent plus
// kairo-architect and kairo-test-runner. Only a file that carries its own Kairo marker is ever removed; a same-named file without it is
// the user's, is kept and is reported.
import { accessSync, constants, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { KIT_AGENTS } from "../hosts/claude-kit.js";
import { LEGACY_PLUGIN_ID } from "../hosts/claude-managed-router.js";
import { readActiveRoles } from "../hosts/active-roles.js";
import { isOurs } from "../hosts/plan.js";
import { BASELINE_RESPONSIBILITIES } from "../intelligence/responsibility-registry.js";
import { loadProjectRoleCatalog } from "../intelligence/role-catalog.js";
import { classifyInstallation, managedPaths, symlinkViolation } from "./managed-runtime.js";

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
  const legacyWrappers = await detectLegacyWrappers({ homeDir });
  const managed = { state: installation.managed.state, installation: installation.kind, ...(installation.managed.reason ? { reason: installation.managed.reason } : {}) };
  return { schema: LEGACY_DETECT_SCHEMA, cli: globalCli(env), plugin: legacyPlugin(homeDir, packageVersion), agents, managed,
    ...(legacyWrappers.length ? { legacyWrappers } : {}), legacyUnmigrated: installation.managed.state === "absent" };
}

/** Whether the file at `path` is still the Kairo-marked kit agent `name` (checked again inside the install lock, right before removal). */
export const ownsLegacyAgent = (name, text) => isOurs(text, "claude-code", name);

// L2 U3: Claude agent definitions that launch ANOTHER provider with a fixed model, or with a fixed model-choice rule written in the prompt,
// instead of asking the route (`kairo team route` / `kairo team exec`). They bypass the routing decision, so they are `legacy-unmanaged`.
// On a skillshare machine they are symlinks into ~/.config/skillshare/agents and carry no Kairo marker, so nothing else ever sees them.
// Detection only reads; retirement goes through installManagedRuntime (migration.retirements) and the same journal.
const PROVIDER_LAUNCHES = [["codex", /\bcodex\s+exec\b/], ["opencode", /\bopencode\s+run\b/], ["gemini", /\bgemini\s+(?:-[a-z]|--)/], ["cursor", /\bcursor-agent\b/]];
const ROUTED = /\bkairo\s+team\s+(?:exec|route)\b/;
const MODEL_NAME = /\b(?:gpt|gemini|claude|grok|glm|kimi|qwen|deepseek|o\d)-[a-z0-9][a-z0-9.\-]*[a-z0-9]\b|\b(?:astra|sol)\b/gi;
const SHELL_WORD = /\s*((?:[^\s;|&<>()`"'#\\]|\\.|"(?:\\.|[^"\\])*"|'[^']*')+|[;|&<>()`#])/gy;
const MODEL_LITERAL = /^(["']?)([^\s"'$`]+)\1$/;

function launcherModel(text, provider, pattern) {
  for (const line of text.split("\n")) {
    // Match the existing launcher pattern on a command, not inside an argument or prose.
    const command = line.trimStart().replace(/^(?:\$\s+|exec\s+)/, "");
    const launch = pattern.exec(command);
    if (!launch || (launch.index !== 0 && !/^\/?(?:[\w.-]+\/)+$/.test(command.slice(0, launch.index)))) continue;
    const words = [...command.slice(launch.index).matchAll(SHELL_WORD)].map(([, word]) => word);
    const start = provider === "codex" || provider === "opencode" ? 2 : 1;
    for (let i = start; i < words.length; i += 1) {
      const word = words[i];
      if (/^(?:--|[;|&<>()`#])$/.test(word)) break;
      const flag = /^(?:-m|--model)(?:=(.*))?$/.exec(word);
      if (!flag) continue;
      const model = MODEL_LITERAL.exec(flag[1] ?? words[i + 1] ?? "")?.[2];
      if (model && !/^[;|&<>()`#-]/.test(model)) return model;
    }
  }
  return null;
}
const RULE_WORDS = /\b(?:quota|else|otherwise|when|unless|at least|if)\b|[≥>]=?\s*\d/i;

/**
 * Classifies one Claude agent definition. Returns null when it is not an incompatible wrapper: a routed wrapper (it asks the route), an agent that
 * does not launch another provider, or a launcher that names no model. Otherwise `{ kind: "fixed-model", provider, model }` or
 * `{ kind: "fixed-model-rule", provider, models }`.
 */
export function classifyLegacyWrapper(text, { historicalJournal = false } = {}) {
  if (typeof text !== "string" || ROUTED.test(text)) return null;
  const launcher = PROVIDER_LAUNCHES.find(([, pattern]) => pattern.test(text));
  if (!launcher) return null;
  const [provider, pattern] = launcher;
  const models = [...new Set((text.match(MODEL_NAME) ?? []).map(name => name.toLowerCase()))];
  // Pre-intent journals may contain a wrapper retired by the previous classifier. Preserve their undo contract only.
  const literal = historicalJournal
    ? text.split("\n").map(line => /(?:^|\s)(?:-m|--model)(?:\s+|=)(["']?)([^\s"'$`]+)\1/.exec(line)?.[2]).find(Boolean)
    : launcherModel(text, provider, pattern);
  if (literal && !(models.length > 1 && RULE_WORDS.test(text))) return { kind: "fixed-model", provider, model: literal };
  if (models.length && (models.length > 1 || RULE_WORDS.test(text))) return { kind: "fixed-model-rule", provider, models };
  return null;
}

/** Whether the file at `path` still classifies as an incompatible legacy wrapper (checked again inside the install lock, right before the retirement). */
export const ownsLegacyWrapper = (_name, text) => classifyLegacyWrapper(text) !== null;

/** The retired links of committed migrations, by path: a wrapper there again was synced back after the migration. */
function retiredPaths(homeDir) {
  const retired = new Set();
  const dir = managedPaths(homeDir).journalDir;
  let names = [];
  try { names = readdirSyncSafe(dir); } catch { return retired; }
  for (const name of names.filter(entry => entry.endsWith(".json")).sort()) {
    const journal = readJson(join(dir, name));
    if (journal?.status !== "committed") continue;
    for (const item of journal.migration?.retired ?? []) if (typeof item?.path === "string") retired.add(item.path);
  }
  return retired;
}

const readdirSyncSafe = dir => { try { return readdirSync(dir); } catch { return []; } };

/** Provenance and retirability of one agent file: a link (skillshare when its target lives under a skillshare directory) or a plain file. */
async function inspectWrapperFile(homeDir, path) {
  let stat;
  try { stat = lstatSync(path); } catch { return null; }
  const directory = await symlinkViolation(homeDir, dirname(path));
  if (!stat.isSymbolicLink()) {
    if (!stat.isFile()) return null;
    return { text: readText(path), provenance: { kind: "file", path }, retirableReason: directory };
  }
  const target = readlinkSync(path);
  const targetPath = resolve(dirname(path), target);
  const text = readText(targetPath);
  if (text === null) return null;
  const provenance = { kind: /(^|[\\/])skillshare([\\/]|$)/.test(targetPath) ? "skillshare" : "symlink", link: path, target };
  const inside = relative(homeDir, targetPath);
  let reason = directory;
  if (!reason && (!inside || inside.startsWith("..") || isAbsolute(inside) || !targetPath.endsWith(".md"))) reason = `the link target ${targetPath} is not a .md file inside the home`;
  if (!reason && lstatSync(targetPath).isSymbolicLink()) reason = `the link target ${targetPath} is itself a symbolic link`;
  return { text, provenance, retirableReason: reason };
}

/**
 * The Claude agents in `~/.claude/agents` that launch another provider with a fixed model or model rule. `retirable` says whether the migration
 * may journal and restore the retirement (no directory component of the path is a symlink; the link target is a regular .md file inside the home);
 * `reappeared` says the same path was retired by a committed migration and is back (typically a later skillshare sync).
 */
export async function detectLegacyWrappers({ homeDir }) {
  const dir = join(homeDir, ".claude", "agents");
  let names = [];
  try { names = readdirSync(dir).filter(name => name.endsWith(".md") && !name.startsWith("kairo-")).sort(); } catch { return []; }
  const retired = retiredPaths(homeDir);
  const found = [];
  for (const file of names) {
    const path = join(dir, file);
    const inspected = await inspectWrapperFile(homeDir, path);
    const incompatibility = inspected ? classifyLegacyWrapper(inspected.text) : null;
    if (!incompatibility) continue;
    found.push({ name: file.slice(0, -3), path, status: "legacy-unmanaged", incompatibility, provenance: inspected.provenance,
      retirable: inspected.retirableReason === null, ...(inspected.retirableReason ? { retirableReason: inspected.retirableReason } : {}), reappeared: retired.has(path),
      reason: incompatibility.kind === "fixed-model" ? `launches ${incompatibility.provider} with the fixed model ${incompatibility.model} instead of a route`
        : `launches ${incompatibility.provider} with a fixed model-choice rule (${incompatibility.models.join(", ")}) instead of a route` });
  }
  return found;
}
