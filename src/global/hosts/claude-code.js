import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import { createHost, detectDirs, markdownAgent, markerText, quote, contextTools, nullRender } from "./render.js";
import { catalogRowBillingGate } from "../intelligence/billing-policy.js";
import { TRANSPORT_PROVIDERS, transportAgentName } from "./transport-agents.js";

export const WRAPPER_COMMANDS = Object.freeze({ codex: ["codex"], opencode: ["opencode"], "opencode-go": ["opencode"], "opencode-zen": ["opencode"], cursor: ["cursor-agent"], gemini: ["gemini"] });

/**
 * The wrapper of a CONTAINED Claude launch (L1): `kairo-claude` runs the delegated task through `kairo team exec --provider claude`, which
 * runs a read-only or scratch-only role under srt with deny-by-default writes. It is rendered by the same renderWrapperAgent. It stays out of
 * WRAPPER_COMMANDS (the provider CLI wrappers, whose table and measured context budget are unchanged) and is added to the installed set by
 * INSTALLED_WRAPPER_COMMANDS below (L2 U4): the Claude kit and a managed update install and re-pin it like every other owned wrapper, when a
 * Claude CLI is on PATH. It is a transport, never a role (src/global/hosts/transport-agents.js).
 */
export const CONTAINED_WRAPPER_COMMANDS = Object.freeze({ claude: ["claude"] });
/** Every wrapper a sync installs and a managed update re-pins: the provider CLI wrappers, then the contained Claude one. */
export const INSTALLED_WRAPPER_COMMANDS = Object.freeze({ ...WRAPPER_COMMANDS, ...CONTAINED_WRAPPER_COMMANDS });
/** Every provider that has a kairo-PROVIDER transport wrapper: the installed ones plus the contained Claude one. */
export const WRAPPER_PROVIDERS = TRANSPORT_PROVIDERS;

/** Render a provider bridge, never a fixed provider-model assignment. */
export function renderWrapperAgent(provider) {
  if (!WRAPPER_PROVIDERS.includes(provider)) throw new Error(`Unsupported wrapper provider "${provider}".`);
  const name = transportAgentName(provider);
  const content = [
    "---", `name: ${name}`, `description: Runs the delegated task on ${provider} models through Kairo.`,
    // Haiku runs only the shell transport and polling loop. The delegated
    // provider/model/effort are route metadata, never this runner's defaults.
    "model: haiku", "tools: Bash", "---", "",
    `You are a transport wrapper for ${provider}, not the task's implementation agent.`,
    "Extract the first standalone kairo-model: MODEL line from the delegated task, with optional kairo-provider: PROVIDER and kairo-effort: EFFORT companion lines. Remove only those metadata lines (including their line endings), preserving the remaining task bytes unchanged. Never trim, summarize, rewrite, or add instructions to the task.",
    "When provider or model metadata is missing, use kairo team route --role ROLE --json for the delegated role, or --agent AGENT for the original delegated agent when the role is unknown. Take provider from route.provider and the concrete model from route.model (modelId when it is an object). Take optional effort from route.effort; if absent, leave effort unset. Require a ROUTED decision and the same provider as this wrapper. If provider or model is absent, invalid, or conflicts with task metadata, stop with a clear error; never guess or hardcode a default. Never invent an effort when neither the route nor the task supplied one.",
    "Use Bash to pipe the remaining task to the command's stdin. Keep the task in a data file; do not interpolate task text into shell source, argv, command substitution, or an unquoted here-document. Quote provider, model and effort each as one argument and do not evaluate it as shell code. Set `role` from the kairo-role: line, else only when the route reported one.",
    "The Bash tool enforces a 10-minute limit on foreground commands and provider runs can take longer, so the block below detaches the run (nohup), writes its output and exit status to files, and polls them. If it prints `kairo-running: out=PATH`, the run is still going: run the same block again with `out=PATH` set and keep polling until the output appears. Never start a second run for the same task.",
    "", "```sh",
    'export provider model effort task_file role',
    'out=${out:-$(mktemp)}',
    'if [ ! -e "$out.pid" ]; then',
    `  nohup sh -c 'kairo team exec --provider ${provider} --model "$model" --no-record \${effort:+--effort "$effort"} \${role:+--role "$role"} < "$task_file" > "$0" 2> "$0.err"; echo $? > "$0.code"' "$out" >/dev/null 2>&1 &`,
    '  echo $! > "$out.pid"',
    'fi',
    'i=0; while [ ! -s "$out.code" ] && [ "$i" -lt 500 ]; do sleep 1; i=$((i+1)); done',
    'if [ -s "$out.code" ]; then cat "$out"; cat "$out.err" >&2; exit "$(cat "$out.code")"; fi',
    'echo "kairo-running: out=$out"',
    "```", "",
    "The command prints only the provider's final assistant message. When the provider reports a usage or rate limit it prints `status: blocked`, the reason and `fallback: kairo-ROLE` (the Claude-native Kairo agent for the role); return that block unchanged so the orchestrator can re-delegate.",
    "Wait for the command and return its output unchanged. Do not add commentary or perform the task yourself. Preserve errors rather than retrying with another model.",
    "", contextTools, "", `<!-- ${markerText("claude-code", name)} -->`, ""
  ].join("\n");
  return { path: `.claude/agents/${name}.md`, content };
}

function hasCommand(commands, env) {
  return (env.PATH ?? "").split(delimiter).filter(Boolean).some(dir => commands.some(command => {
    try {
      const path = join(dir, command);
      if (!statSync(path).isFile()) return false;
      accessSync(path, constants.X_OK);
      return true;
    } catch { return false; }
  }));
}

const host = createHost({
  id: "claude-code",
  caps: { namedRoles: true, roleModelField: true, perLaunchModel: true, launchHook: true, nativeProviders: ["claude"], roleDir: ".claude/agents" },
  detect: (context) => detectDirs({ adapterId: "claude", projectDirName: ".claude" }, context),
  format: (role, slug, model) => markdownAgent("claude-code", [`name: ${slug}`, `description: ${quote(role.description ?? role.id)}`, `model: ${model}`], role, slug)
});

const renderRoleFile = host.renderRoleFile;
host.renderRoleFile = (role, pick) => {
  // Billing (correction batch L8), defense in depth behind collectRolePicks: a Claude model the billing policy does not admit is never
  // written into an agent file, never replaced by another model and never left out (an absent model inherits the host model).
  if (String(pick?.adapterId ?? "").trim().toLowerCase() === "claude" && catalogRowBillingGate({ adapterId: "claude", modelId: pick.model })) {
    return nullRender("billing-blocked");
  }
  const rendered = renderRoleFile(role, pick);
  if (rendered.reason !== "needs-wrapper" || !Object.hasOwn(WRAPPER_COMMANDS, pick?.adapterId)) return rendered;
  return { ...rendered, wrapperAgent: transportAgentName(pick.adapterId), wrapperPath: renderWrapperAgent(pick.adapterId).path };
};
host.renderWrapperAgent = renderWrapperAgent;
host.renderWrapperAgents = ({ env = process.env } = {}) => Object.entries(INSTALLED_WRAPPER_COMMANDS)
  .filter(([, commands]) => hasCommand(commands, env))
  .map(([provider]) => ({ role: transportAgentName(provider), provider, ...renderWrapperAgent(provider) }));

export default host;
