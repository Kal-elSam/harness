import { join } from "node:path";

// Provisional Codex delegation team, installed as ~/.codex/agents/*.toml. Single source for the managed block; the host only advises.
const CODEX_TEAM = Object.freeze([
  "`explorer`: gpt-6-luna, medium, read-only",
  "`worker`: gpt-6.2-sol, medium, writes inside the declared edit surface",
  "`test_runner`: gpt-6.1-terra, medium, scratch writes only",
  "`verifier`: gpt-6.1-sol, high, read-only",
  "`architect`: gpt-6.2-astra, high, read-only"
]);

function buildCodexDelegationLines() {
  return [
    "",
    "#### Codex delegation (provisional team)",
    "",
    "- The main session is the orchestrator: it decides, delegates and synthesizes; it does not write product code when a unit can be delegated.",
    "- Delegate mapping to `explorer`, writing to `worker`, builds and tests to `test_runner`, independent review of high-risk work to `verifier`, design decisions to `architect`.",
    "- Before each delegation run `kairo team route --host codex --role ROLE --json`, then launch the worker through `kairo team exec --provider PROVIDER --model MODEL [--effort EFFORT] --role ROLE` with the returned values: Kairo selects the provider, model and effort.",
    "- The native `spawn_agent` is declined by the Kairo Codex guard while its launch hook and per-launch model are unverified; the agent files below record a provisional model and effort and are not a launch path.",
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
