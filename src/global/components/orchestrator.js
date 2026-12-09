import { join } from "node:path";

// Codex delegation team: roles and permissions only. Single source for the managed block; the host only advises.
// No model or effort is pinned here: every Codex role takes both from `kairo team route --host codex`.
const CODEX_TEAM = Object.freeze([
  "`explorer`: read-only",
  "`worker`: writes inside the declared edit surface",
  "`test_runner`: scratch writes only",
  "`verifier`: read-only",
  "`architect`: read-only"
]);

function buildCodexDelegationLines() {
  return [
    "",
    "#### Codex delegation (provisional team)",
    "",
    "- The main session is the orchestrator: it decides, delegates and synthesizes; it does not write product code when a unit can be delegated.",
    "- Delegate mapping to `explorer`, writing to `worker`, builds and tests to `test_runner`, independent review of high-risk work to `verifier`, design decisions to `architect`.",
    "- Before each delegation run `kairo team route --host codex --role ROLE --json`, then launch the worker through `kairo team exec --provider PROVIDER --model MODEL [--effort EFFORT] --role ROLE` with the returned values: Kairo selects the provider, model and effort.",
    "- The native `spawn_agent` is declined by the Kairo Codex guard while its launch hook and per-launch model are unverified; agent files are not a launch path.",
    "- No role below has a fixed model or effort: each takes its model and effort from `kairo team route --host codex --role ROLE --json`.",
    ...CODEX_TEAM.map((row) => `  - ${row}`),
    "- This table supersedes the `odd-explorer` / `odd-worker` / `odd-verify` worker class table in the Gentle AI block.",
    "- The writer and the reviewer of the same work must be different agents. Run the Architect only for a real design decision.",
    "- This guidance advises; it does not enforce. Codex hooks cannot force a parent session to delegate."
  ];
}

export function buildOrchestratorManagedSection(context, adapter) {
  const contractPath = join(context.componentsDir, "orchestrator", "orchestrator.md");

  return [
    "### Orchestrator",
    "",
    `- Contract: ${contractPath}`,
    "- Coordinates cross-agent handoffs; does not replace any agent.",
    `- Adapter target: ~/${adapter.assets.configFile}`,
    "- Repository AGENTS.md governs when a repo harness is present.",
    ...(adapter.id === "codex" ? buildCodexDelegationLines() : [])
  ].join("\n");
}
