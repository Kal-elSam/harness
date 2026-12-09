// The responsibilities a project has active, read from its approved strategy (L2 U3). One reader for `team roles sync` and the Claude kit, so both
// register the same set. Returns undefined when nothing is known (no project, or no approved team): callers then apply no project gate.
import { activeResponsibilities } from "../intelligence/responsibility-registry.js";
import { readProjectStrategy } from "../team/project-strategy-store.js";

export async function readActiveRoles({ homeDir, projectRoot, catalog }) {
  if (!projectRoot) return undefined;
  const strategy = await readProjectStrategy(homeDir, projectRoot);
  return strategy?.status === "active" && Array.isArray(strategy.projectTeam) ? activeResponsibilities({ catalog, projectTeam: strategy.projectTeam }) : undefined;
}
