// The transport registry: the providers whose `kairo-<provider>` agent is an execution wrapper (it runs a delegated task through
// `kairo team exec`), never a role. It is separate from the role catalog on purpose (L2 spec S4): a role name is derived from a role id,
// a transport name from a provider, and neither registry reads the other's entries. Leaf module: it imports nothing.
export const TRANSPORT_PROVIDERS = Object.freeze(["codex", "opencode", "opencode-go", "opencode-zen", "cursor", "gemini", "claude"]);

/** Agent name of a provider's transport wrapper. */
export const transportAgentName = provider => `kairo-${provider}`;

/** The Claude Code Bash bridge submits once, then uses a separate read-only poll. */
export function renderTransportShell(provider) {
  return [
    "Run this launch block once, with the quoted task_file, sha (the literal hand-over digest), model, role and optional effort assignments at its start in the same Bash call. It detaches the attempt and prints `kairo-running: out=PATH`; keep PATH, never launch again for the same task.",
    "", "```sh",
    ': "${task_file:?Missing hand-over path}" "${sha:?Missing hand-over digest}"',
    'export model effort task_file role sha',
    'out=$(mktemp -d) || exit 1',
    'out="$out/run"',
    `nohup sh -c 'kairo team exec --provider ${provider} --model "$model" --no-record \${effort:+--effort "$effort"} \${role:+--role "$role"} --task-sha256 "$sha" < "$task_file" > "$0" 2> "$0.err"; printf "%s\\n" "$?" > "$0.code.tmp" && mv "$0.code.tmp" "$0.code"' "$out" >/dev/null 2>&1 &`,
    'printf "kairo-running: out=%s\\n" "$out"',
    "```", "",
    "Set `out` to PATH and run only this poll block. Bash has a 10-minute foreground limit: while it prints `kairo-running: out=PATH`, repeat only the poll. Only the status file marks completion, never output files.",
    "", "```sh",
    ': "${out:?Missing output path from launch}"',
    'i=0; while [ ! -s "$out.code" ] && [ "$i" -lt 500 ]; do sleep 1; i=$((i+1)); done',
    'if [ -s "$out.code" ]; then cat "$out"; cat "$out.err" >&2; exit "$(cat "$out.code")"; fi',
    'printf "kairo-running: out=%s\\n" "$out"',
    "```",
  ];
}

const TRANSPORT_NAMES = new Set(TRANSPORT_PROVIDERS.map(transportAgentName));

/** True when `name` is a transport wrapper agent (kairo-claude, kairo-codex, ...). */
export const isTransportAgentName = name => TRANSPORT_NAMES.has(String(name ?? "").trim());

/**
 * L2 S14: only these transports are authorized bridges. `kairo-codex` runs a task through `team exec`; `kairo-claude` only for the contained P12 path (the guard and the hook
 * decide the containment, a name cannot). The other wrappers stay registered adapters but no launch authorization is given for them: nothing here deletes them.
 */
export const AUTHORIZED_BRIDGE_PROVIDERS = Object.freeze(["codex", "claude"]);
const AUTHORIZED_BRIDGES = new Set(AUTHORIZED_BRIDGE_PROVIDERS.map(transportAgentName));

/** True when `name` is a transport wrapper that is NOT an authorized bridge (kairo-opencode, kairo-opencode-go, kairo-opencode-zen, kairo-cursor, kairo-gemini). */
export const isDisabledBridgeName = name => isTransportAgentName(name) && !AUTHORIZED_BRIDGES.has(String(name).trim());

/** The one reason a disabled bridge is refused with, at the launch check and at the grant. */
export const disabledBridgeReason = name => `${String(name).trim()} is disabled: only kairo-codex (and kairo-claude for the contained transport) are authorized bridges. Nothing was launched.`;

/** The permission of a role that delivers (git push, PR, release): the role registry's `authorized-delivery`. */
export const DELIVERY_PERMISSION = "authorized-delivery";

/**
 * The transport a delegated responsibility launches through when its route picks `provider` and no agent named for the role is installed (L2 U4),
 * or null. Only the contained Claude path has one: `kairo-claude` runs the task through `kairo team exec --provider claude` under the L1
 * containment. The other transports keep launching only what their route hands them; none of them becomes a launch path for a role.
 * A role whose `permission` is the delivery permission has none either, until delivery authorization is bound to the launch (L2 T6, MA55): a
 * transport must never be a way to start the Deliverer outside that binding.
 */
export const fallbackTransportFor = (provider, permission = null) => provider === "claude" && permission !== DELIVERY_PERMISSION ? transportAgentName("claude") : null;

/**
 * Why the transport does not launch a delivering role. It leads the reason of a seat, a row or a plan row (the denial that stands follows it), and
 * names L2 T6 and MA55 in its first 40 characters: the router's plan table cuts a whole reason at 60 characters.
 */
export const TRANSPORT_DELIVERY_REFUSAL = (transport = transportAgentName("claude")) => `Not via ${transport} until L2 T6 (MA55) authorizes delivery.`;
