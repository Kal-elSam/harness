// The transport registry: the providers whose `kairo-<provider>` agent is an execution wrapper (it runs a delegated task through
// `kairo team exec`), never a role. It is separate from the role catalog on purpose (L2 spec S4): a role name is derived from a role id,
// a transport name from a provider, and neither registry reads the other's entries. Leaf module: it imports nothing.
export const TRANSPORT_PROVIDERS = Object.freeze(["codex", "opencode", "opencode-go", "opencode-zen", "cursor", "gemini", "claude"]);

/** Agent name of a provider's transport wrapper. */
export const transportAgentName = provider => `kairo-${provider}`;

const TRANSPORT_NAMES = new Set(TRANSPORT_PROVIDERS.map(transportAgentName));

/** True when `name` is a transport wrapper agent (kairo-claude, kairo-codex, ...). */
export const isTransportAgentName = name => TRANSPORT_NAMES.has(String(name ?? "").trim());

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
