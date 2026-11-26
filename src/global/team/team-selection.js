// Official Team Readiness G5 (T15, R6): which team governs a scope, the official default team or the project's own (specialized) team.
//
// One global record and one record per project, under the harness home. The project record wins over the global one; with neither, the
// project team governs exactly as before. Selecting is not approving (R6 point 4) and never grants execution: while the official team is
// selected, its seats are reported but never launchable (the Execution Gate is not part of this phase), and governed delegation is blocked
// with no silent fallback to the project team or any other team (R6 point 5). A project strategy is never read for writing, rewritten or
// re-analyzed here: returning to it (`use project`) is a selection record only.
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { harnessHomePaths } from '../paths.js';
import { projectKeyForPath } from '../next/project-key.js';
import { writeAtomicJson } from '../runtime/write-atomic-json.js';

export const TEAM_SELECTION_SCHEMA = 'kairo.team-selection/v1';
export const TEAM_SELECTION = Object.freeze({ DEFAULT: 'default', PROJECT: 'project' });
const TEAMS = new Set(Object.values(TEAM_SELECTION));

export function globalSelectionPath(homeDir) {
  return join(harnessHomePaths(homeDir).teamSelectionDir, 'global.json');
}

export function projectSelectionPath(homeDir, projectRoot) {
  return join(harnessHomePaths(homeDir).teamSelectionDir, 'projects', `${projectKeyForPath(projectRoot)}.json`);
}

/** One record: null when absent, `{ unreadable: true, path }` when it cannot be trusted, else `{ team, scope, selectedAt, path }`. */
async function readRecord(path, scope) {
  let text;
  try { text = await readFile(path, 'utf8'); } catch (error) { return error?.code === 'ENOENT' ? null : { unreadable: true, scope, path }; }
  try {
    const doc = JSON.parse(text);
    if (doc?.schema !== TEAM_SELECTION_SCHEMA || doc.scope !== scope || !TEAMS.has(doc.team)) return { unreadable: true, scope, path };
    return { team: doc.team, scope, selectedAt: doc.selectedAt ?? null, path };
  } catch { return { unreadable: true, scope, path }; }
}

/**
 * The selection in effect for a project (or the account when `projectRoot` is null): the project record first, then the global one.
 * Returns null when no record exists (the project team governs, unchanged). An unreadable record in effect fails closed:
 * `{ team: null, unreadable: true, scope, path }`, so a route can never silently fall back to another team. Never throws.
 */
export async function readTeamSelection({ homeDir, projectRoot = null }) {
  if (projectRoot) {
    const project = await readRecord(projectSelectionPath(homeDir, projectRoot), 'project');
    if (project) return project.unreadable ? { team: null, ...project } : project;
  }
  const global = await readRecord(globalSelectionPath(homeDir), 'global');
  if (!global) return null;
  return global.unreadable ? { team: null, ...global } : global;
}

/** Writes one selection record atomically. `scope` is `global` (no project needed) or `project` (needs `projectRoot`). */
export async function writeTeamSelection({ homeDir, scope, team, projectRoot = null, now = Date.now }) {
  if (!TEAMS.has(team)) throw new Error(`Unknown team "${team}". Use default or project.`);
  if (scope !== 'global' && scope !== 'project') throw new Error(`Unknown selection scope "${scope}".`);
  if (scope === 'project' && !projectRoot) throw new Error('A project selection needs a project root.');
  const path = scope === 'global' ? globalSelectionPath(homeDir) : projectSelectionPath(homeDir, projectRoot);
  const record = { schema: TEAM_SELECTION_SCHEMA, scope, team, selectedAt: new Date(now()).toISOString(), ...(scope === 'project' ? { projectRoot } : {}) };
  await mkdir(dirname(path), { recursive: true });
  await writeAtomicJson(path, record);
  return { team, scope, selectedAt: record.selectedAt, path };
}

/** The public view of a selection (no file path). */
export function publicSelection(selection) {
  if (!selection) return null;
  return selection.unreadable ? { team: null, scope: selection.scope, unreadable: true } : { team: selection.team, scope: selection.scope, selectedAt: selection.selectedAt };
}
