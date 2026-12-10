// The responsibilities a project has active, read from its approved strategy (L2 U3). One reader for `team roles sync` and the Claude kit, so both
// register the same set. With no approved team (or no project) it is the baseline only: never "every role", so no caller plans an ungated set.
import { BASELINE_RESPONSIBILITIES, activeResponsibilities } from "../intelligence/responsibility-registry.js";
import { readProjectStrategy } from "../team/project-strategy-store.js";

export async function readActiveRoles({ homeDir, projectRoot, catalog }) {
  const strategy = projectRoot ? await readProjectStrategy(homeDir, projectRoot) : null;
  if (strategy?.status !== "active" || !Array.isArray(strategy.projectTeam)) return [...BASELINE_RESPONSIBILITIES];
  return activeResponsibilities({ catalog, projectTeam: strategy.projectTeam });
}
