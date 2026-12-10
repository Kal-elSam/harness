// The responsibility registry (L2 U3, spec S4): which catalog roles are responsibilities, the agent name of each (the ONE derivation in
// role-catalog.js plus its legacy aliases) and which of them a project has active. It is separate from the transport registry
// (src/global/hosts/transport-agents.js): a transport wrapper (kairo-claude, kairo-codex, ...) is an execution wrapper that runs a task for any
// role, never a responsibility, so no transport name is listed here and no responsibility name resolves to a transport.
// Pure: it reads a role catalog and a project team document, never the disk. Consumers: the Claude kit (what to register), `team roles sync`
// (which role files to write) and the team tree (the launch state of each responsibility, src/global/team/responsibility-launch.js).
import { WORK_ROLE_ALIASES, resolveAgentRole, roleAgentName } from "./role-catalog.js";

/**
 * The responsibilities every project delegates to: the set the managed CLAUDE.md block names. The user-scope Claude kit always registers these,
 * and only these plus the project's active responsibilities (progressive loading: no agent description is loaded for an unused role).
 */
export const BASELINE_RESPONSIBILITIES = Object.freeze(["Technical Lead", "Explorer", "Builder", "Reviewer", "Test Repro Runner", "Deliverer"]);

/**
 * A catalog entry is a responsibility unless it is a gentle-ai protocol actor (its own launch contract) or a legacy Kairo role id (it never
 * staffs a team or activates; its v2 responsibility replaced it). A user role is always one.
 */
const isResponsibilityEntry = entry => Boolean(entry) && entry.owner !== "gentle-ai" && !(entry.owner === "kairo" && entry.catalog === "legacy");

/**
 * Every responsibility of the catalog, in catalog order: { role, agent (canonical), legacyAgents (names that still resolve to it), owner, baseline }.
 * A role whose derived name is not usable (nothing left, or a transport wrapper name) is not a responsibility.
 */
export function listResponsibilities(catalog) {
  const aliases = new Map();
  for (const [name, role] of Object.entries(WORK_ROLE_ALIASES)) aliases.set(role, [...(aliases.get(role) ?? []), name]);
  return Object.entries(catalog?.registry ?? {}).filter(([, entry]) => isResponsibilityEntry(entry)).flatMap(([role, entry]) => {
    const agent = roleAgentName(role);
    if (!agent) return [];
    return [{ role, agent, legacyAgents: (aliases.get(role) ?? []).filter(name => name !== agent), owner: entry.owner ?? "kairo", baseline: BASELINE_RESPONSIBILITIES.includes(role) }];
  });
}

/** The responsibility an agent name belongs to (canonical, legacy alias or registered name), or null. A transport wrapper belongs to none. */
export function responsibilityOfAgent(catalog, name) {
  const role = resolveAgentRole(catalog, name);
  return role !== null && listResponsibilities(catalog).some(entry => entry.role === role) ? role : null;
}

/**
 * The responsibilities a project has active, in catalog order: exactly those its approved team names. A custom role (the user's own, from
 * `.kairo/roles.json`) is active only when the team names it, like any other role. Anything else in the team document (a legacy id, a
 * gentle-ai actor, an unknown name) is ignored. No approved team (`projectTeam` null) leaves no responsibility active.
 */
export function activeResponsibilities({ catalog, projectTeam = null } = {}) {
  const named = new Set((Array.isArray(projectTeam) ? projectTeam : []).map(entry => typeof entry === "string" ? entry : entry?.role).filter(Boolean));
  return listResponsibilities(catalog).filter(entry => named.has(entry.role)).map(entry => entry.role);
}
