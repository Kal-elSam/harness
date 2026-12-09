// The transport registry: the providers whose `kairo-<provider>` agent is an execution wrapper (it runs a delegated task through
// `kairo team exec`), never a role. It is separate from the role catalog on purpose (L2 spec S4): a role name is derived from a role id,
// a transport name from a provider, and neither registry reads the other's entries. Leaf module: it imports nothing.
export const TRANSPORT_PROVIDERS = Object.freeze(["codex", "opencode", "opencode-go", "opencode-zen", "cursor", "gemini", "claude"]);

/** Agent name of a provider's transport wrapper. */
export const transportAgentName = provider => `kairo-${provider}`;

const TRANSPORT_NAMES = new Set(TRANSPORT_PROVIDERS.map(transportAgentName));

/** True when `name` is a transport wrapper agent (kairo-claude, kairo-codex, ...). */
export const isTransportAgentName = name => TRANSPORT_NAMES.has(String(name ?? "").trim());
