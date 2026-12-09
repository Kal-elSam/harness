import { mkdir, unlink, rmdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { resolveHomeDir } from '../paths.js';
import { resolveProjectRoot } from '../architect/architect-store.js';
import { readProjectStrategy } from './project-strategy-store.js';
import { loadProjectRoleCatalog, isGentleOwnedActor, roleAgentName, legacyGeneratedAgentName, WORK_ROLE_ALIASES } from '../intelligence/role-catalog.js';
import { isTransportAgentName } from '../hosts/transport-agents.js';
import { discoverInstalledAgents } from '../hosts/installed-agents.js';
import { readIfExists, backupExclusive } from '../file-safety.js';
import { writeAtomicJson } from '../runtime/write-atomic-json.js';

const TOKENS = { builder: 'Builder', explorer: 'Explorer', researcher: 'Researcher', reviewer: 'Reviewer', tester: 'Test Repro Runner', verifier: 'Quality Lead', planner: 'Technical Lead', architect: 'Technical Lead', debugger: 'Builder', documenter: 'Documenter', deliverer: 'Deliverer' };
function matchRole(agent, registry) {
  if (isTransportAgentName(agent.name)) return { reason: 'Transport wrapper, not a role' };
  const exact = Object.entries(registry).filter(([id, role]) => id === agent.name || (role.agents ?? []).some(a => (typeof a === 'string' ? a : a.name) === agent.name)).map(([id]) => id);
  if (exact.length === 1) return { id: exact[0] };
  if (exact.length > 1) return { reason: `Ambiguous exact role matches: ${exact.join(', ')}` };
  if (registry[WORK_ROLE_ALIASES[agent.name]]) return { id: WORK_ROLE_ALIASES[agent.name] };
  const split = Object.keys(registry).filter(id => [roleAgentName(id), legacyGeneratedAgentName(id) && `team-${legacyGeneratedAgentName(id)}`].includes(agent.name));
  if (split.length === 1) return { id: split[0] };
  const tokens = agent.name.toLowerCase().replace(/-(?:claude|codex|opencode|cursor|gemini|openai|anthropic)$/, '').split(/[^a-z0-9]+/);
  const matched = [...new Set(tokens.filter(t => TOKENS[t]).map(t => TOKENS[t]))];
  if (matched.length > 1) return { reason: `Ambiguous role tokens: ${matched.join(', ')}` };
  if (matched.length === 1 && registry[matched[0]]) return { id: matched[0] };
  return { reason: matched.length ? `No ${tokens.find(t => TOKENS[t])} role in project catalog` : 'No matching role name or token in project catalog' };
}

const agentName = agent => (typeof agent === 'string' ? agent : agent?.name);

/**
 * Reads `.kairo/roles.json` for a registry edit. Never throws. An absent file is an empty registry; a file the loader ignores,
 * a symlink or a document of another shape is reported as `reason` and must not be rewritten.
 */
async function readRegistryDoc(projectRoot) {
  const path = join(projectRoot, '.kairo', 'roles.json');
  const text = await readIfExists(path);
  if (text?.symlink) return { path, reason: `${path} is a symlink; not rewritten` };
  const catalog = loadProjectRoleCatalog({ projectRoot });
  if (text !== null && catalog.warnings.length) return { path, reason: `${path} is invalid and ignored by the router (${catalog.warnings.join('; ')}); not rewritten` };
  const doc = text === null ? { roles: [] } : JSON.parse(text);
  if (!Array.isArray(doc?.roles)) return { path, reason: `${path} has no roles array; not rewritten` };
  return { path, text, doc, catalog };
}

async function writeRegistryDoc({ path, text, next, before, yes, now }) {
  const changed = JSON.stringify(next) !== before;
  if (yes && changed) {
    await mkdir(dirname(path), { recursive: true });
    if (text !== null) await backupExclusive(path, now());
    await writeAtomicJson(path, next, { createExclusive: text === null });
  }
  return changed;
}

/**
 * Registers the agent files `roles sync` generated as `agents` entries of `.kairo/roles.json` (the entries `roles init`
 * writes), which is what makes the router recognize them. entries: [{ role, name, adapterId }]. Idempotent, keeps every other
 * entry. When the registry is invalid nothing is written and `reason` says why.
 */
export async function registerRoleAgents({ projectRoot, entries, yes = false, now = Date.now }) {
  const read = await readRegistryDoc(projectRoot);
  if (read.reason) return { path: read.path, applied: false, names: [], reason: read.reason };
  const next = structuredClone(read.doc);
  const before = JSON.stringify(next);
  const names = [];
  for (const { role: id, name, adapterId } of entries) {
    if (!read.catalog.registry[id] || isGentleOwnedActor(id) || !name) continue;
    const owner = next.roles.find(r => (r.agents ?? []).some(a => agentName(a) === name));
    if (owner && owner.id !== id) continue;
    names.push(name);
    if (owner) continue;
    let role = next.roles.find(r => r.id === id);
    if (!role) { role = { id }; next.roles.push(role); }
    role.agents ??= [];
    role.agents.push(role.agents.some(a => typeof a === 'object' && a.adapterId === adapterId) || !adapterId ? name : { name, adapterId });
  }
  const changed = await writeRegistryDoc({ path: read.path, text: read.text, next, before, yes, now });
  return { path: read.path, applied: yes && changed, names };
}

/** Removes the registrations `roles sync` made for generated files that no longer exist; entries of other names stay. */
export async function unregisterRoleAgents({ projectRoot, names, yes = false, now = Date.now }) {
  const read = await readRegistryDoc(projectRoot);
  if (read.reason || read.text === null) return { path: read.path, applied: false, names: [], ...(read.reason ? { reason: read.reason } : {}) };
  const next = structuredClone(read.doc);
  const before = JSON.stringify(next);
  const removed = [];
  next.roles = next.roles.flatMap(role => {
    if (!Array.isArray(role.agents)) return [role];
    const kept = role.agents.filter(agent => !(names.includes(agentName(agent)) && [roleAgentName(role.id), legacyGeneratedAgentName(role.id)].includes(agentName(agent)) && removed.push(agentName(agent))));
    if (kept.length === role.agents.length) return [role];
    const { agents, ...rest } = role;
    // A role entry that only existed to carry the registration goes with it.
    return kept.length ? [{ ...rest, agents: kept }] : Object.keys(rest).length > 1 ? [rest] : [];
  });
  // A registry left with no role and no other key holds nothing: remove it, so retire undoes what sync created.
  const empty = next.roles.length === 0 && Object.keys(next).length === 1;
  if (empty && removed.length) {
    if (yes) { await unlink(read.path); try { await rmdir(dirname(read.path)); } catch { /* not empty */ } }
    return { path: read.path, applied: yes, names: removed };
  }
  const changed = await writeRegistryDoc({ path: read.path, text: read.text, next, before, yes, now });
  return { path: read.path, applied: yes && changed, names: removed };
}

// hostAdapters (optional): adapter ids; when given, agents of any other provider are neither discovered nor registered.
export async function initProjectRoles({ projectRoot, homeDir, yes = false, env, now = Date.now, hostAdapters }) {
  const strategy = await readProjectStrategy(homeDir, projectRoot);
  if (strategy?.status !== 'active' || !strategy.projectTeam?.length) {
    throw new Error('No approved team for this project. Analyze and approve a project team first: run kairo team analyze --yes, then kairo team approve --yes. MCP alternative: kairo_setup_plan, kairo_setup_run_analysis, kairo_setup_approve_team. init never runs analysis or calls a model.');
  }
  const path = join(projectRoot, '.kairo', 'roles.json');
  const text = await readIfExists(path);
  if (text?.symlink) throw new Error(`Refusing symlink: ${path}`);
  const doc = text === null ? { roles: [] } : JSON.parse(text);
  const catalog = loadProjectRoleCatalog({ projectRoot });
  if (catalog.warnings.length) throw new Error(`Cannot merge roles: ${catalog.warnings.join('; ')}`);
  const discovered = await discoverInstalledAgents({ projectRoot, homeDir, env });
  const { warnings } = discovered;
  const agents = Array.isArray(hostAdapters) ? discovered.agents.filter(agent => !agent.adapterId || hostAdapters.includes(agent.adapterId)) : discovered.agents;
  const next = structuredClone(doc);
  const unmapped = [];
  const conflicts = [];
  const approved = new Set(strategy.projectTeam.map(r => r.role));
  const before = JSON.stringify(next);
  for (const agent of agents.sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path))) {
    const { body, ...info } = agent;
    if (isGentleOwnedActor(agent.name)) continue;
    if (!agent.adapterId) { unmapped.push({ ...info, reason: agent.reason }); continue; }
    const match = matchRole(agent, catalog.registry);
    if (isGentleOwnedActor(match.id)) continue;
    if (!match.id) { unmapped.push({ ...info, reason: match.reason }); continue; }
    let role = next.roles.find(r => r.id === match.id);
    const claimed = next.roles.flatMap(r => (r.agents ?? []).filter(a => (typeof a === 'string' ? a : a.name) === agent.name).map(a => ({ id: r.id, agent: a })));
    if (claimed.some(c => c.id !== match.id || typeof c.agent === 'string' || c.agent.adapterId !== agent.adapterId)) {
      conflicts.push({ ...info, reason: `${agent.name} already registered with another role, provider, or provider-less alias; preserved existing entry` }); continue;
    }
    if (claimed.length) continue;
    const roleInfo = catalog.registry[match.id];
    const splitBuilder = (match.id === 'Builder' || roleInfo.sourceRole === 'Builder')
      && ['Backend Builder', 'Frontend Builder'].some(id => approved.has(id));
    if (!approved.has(match.id) && !approved.has(roleInfo.sourceRole) && !splitBuilder) {
      unmapped.push({ ...info, reason: `Role ${match.id} is not in the analysis-approved team` }); continue;
    }
    if (!role) { role = { id: match.id, agents: [] }; next.roles.push(role); }
    role.agents ??= [];
    if (role.agents.some(a => typeof a === 'object' && a.adapterId === agent.adapterId)) conflicts.push({ ...info, reason: `Role ${match.id} already has an agent for ${agent.adapterId}; existing first launch target preserved` });
    role.agents.push({ name: agent.name, adapterId: agent.adapterId });
  }
  const changed = JSON.stringify(next) !== before;
  let backupPath = null;
  if (yes && changed) {
    await mkdir(dirname(path), { recursive: true });
    if (text !== null) backupPath = await backupExclusive(path, now());
    await writeAtomicJson(path, next, { createExclusive: text === null });
  }
  return { ok: true, action: 'init', path, applied: yes && changed, changed, backupPath, roles: next.roles, unmapped, conflicts, warnings };
}

export async function runTeamRolesInitCli(options, deps = {}) {
  const log = deps.log ?? console.log;
  try {
    const projectRoot = await (deps.resolveRoot ?? resolveProjectRoot)(options.cwd);
    const result = await initProjectRoles({ projectRoot, homeDir: deps.homeDir ?? resolveHomeDir(), yes: options.yes === true, env: deps.env ?? process.env, now: deps.now, hostAdapters: deps.hostAdapters });
    log(options.json ? JSON.stringify(result) : [result.applied ? `Wrote ${result.path}` : `Preview only (or unchanged); pass --yes to write ${result.path}`,
      ...result.roles.map(r => `${r.id}: ${(r.agents ?? []).map(a => typeof a === 'string' ? a : `${a.name} (${a.adapterId})`).join(', ')}`),
      ...result.unmapped.map(a => `unmapped ${a.name}: ${a.reason}`), ...result.conflicts.map(a => `conflict ${a.name}: ${a.reason}`), ...result.warnings].join('\n'));
    return result;
  } catch (error) {
    log(options.json ? JSON.stringify({ ok: false, error: error.message }) : error.message);
    process.exitCode = 1;
    return null;
  }
}
