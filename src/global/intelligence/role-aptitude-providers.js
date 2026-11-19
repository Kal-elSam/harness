// Which providers may run operational role-aptitude probes. Admission requires
// verified containment beyond "cwd points at a disposable fixture" — cwd alone
// is never isolation. PAYG / uncertain billing is rejected elsewhere (auth).

/**
 * @typedef {{
 *   admitted: boolean,
 *   containment: "sandbox"|"restricted"|"ask-readonly"|"insufficient",
 *   reason: string,
 *   servedIdentity: ServedIdentityDeclaration
 * }} OperationalProviderPolicy
 */

/**
 * What an adapter can reliably tell about the model that ACTUALLY served a call (never the requested one).
 * `source` names the mechanism the invoke bridge reads (a key of SERVED_IDENTITY_SOURCES in role-aptitude-invoke.js);
 * null means the adapter has no reliable source, so no pass of any of its models can ever be confirmed (the planner
 * records an adapter-level blocker). `version` is the identity-capability version: changing the declaration (a new
 * source, or a version bump after the mechanism changed) is the "new information source" that re-opens probes that
 * were pending identity reconciliation. `reason` explains a null source.
 * @typedef {{ source: string|null, version: string, reason?: string }} ServedIdentityDeclaration
 */

/** @type {Record<string, OperationalProviderPolicy>} */
export const OPERATIONAL_PROVIDER_POLICY = Object.freeze({
  codex: {
    admitted: true,
    containment: "sandbox",
    reason: "codex exec --sandbox read-only against a disposable fixture workspace",
    servedIdentity: { source: null, version: "1", reason: "cli_exposes_no_served_model_field" }
  },
  claude: {
    admitted: true,
    containment: "restricted",
    reason: "claude -p --restricted --strict-mcp-config confines tools to cwd",
    // v2: init, assistant message.model and result modelUsage are combined strictly (role-aptitude-invoke.js). All three are
    // client-reported by the Claude Code process: "confirmed" is consistent client-reported evidence, not server attestation.
    servedIdentity: { source: "claude_stream_multi_source", version: "2" }
  },
  cursor: {
    admitted: true,
    containment: "ask-readonly",
    reason: "cursor-agent -p --mode ask is documented read-only (no --force/--yolo)",
    servedIdentity: { source: null, version: "1", reason: "no_served_model_source_implemented" }
  },
  "opencode-go": {
    admitted: false,
    containment: "insufficient",
    reason: "no verified probe-grade containment equivalent to sandbox/restricted/ask-readonly",
    servedIdentity: { source: null, version: "1", reason: "adapter_not_admitted" }
  },
  "opencode-zen": {
    admitted: false,
    containment: "insufficient",
    reason: "no verified probe-grade containment equivalent to sandbox/restricted/ask-readonly",
    servedIdentity: { source: null, version: "1", reason: "adapter_not_admitted" }
  }
});

/**
 * @param {string} provider
 * @param {Record<string, OperationalProviderPolicy>} [policy]
 */
export function getOperationalProviderPolicy(provider, policy = OPERATIONAL_PROVIDER_POLICY) {
  return policy[provider] ?? {
    admitted: false,
    containment: "insufficient",
    reason: `no operational aptitude policy registered for provider "${provider}"`
  };
}

/**
 * The declared served-identity capability of one adapter, or null when the provider has no policy entry (nothing is
 * declared for it, so nothing can be concluded about it).
 * @param {string} provider
 * @param {Record<string, OperationalProviderPolicy>} [policy]
 * @returns {ServedIdentityDeclaration|null}
 */
export function getServedIdentityCapability(provider, policy = OPERATIONAL_PROVIDER_POLICY) {
  const declaration = Object.hasOwn(policy ?? {}, provider) ? policy[provider]?.servedIdentity : null;
  return declaration ? { ...declaration } : null;
}

/**
 * Declarations of the given providers as `{ [provider]: { source, version, reason? } }`; providers without a policy
 * entry are omitted. `extra` is merged into every entry (for example the adapter version of the invoke bridge).
 * @param {string[]} providers
 * @param {{ extra?: object, policy?: Record<string, OperationalProviderPolicy> }} [options]
 */
export function servedIdentityCapabilities(providers, { extra = {}, policy = OPERATIONAL_PROVIDER_POLICY } = {}) {
  return Object.fromEntries([...new Set(providers)].sort().flatMap(provider => {
    const declaration = getServedIdentityCapability(provider, policy);
    return declaration ? [[provider, { ...declaration, ...extra }]] : [];
  }));
}

/**
 * @param {Record<string, OperationalProviderPolicy>} [policy]
 * @returns {{ admitted: Array<{provider:string, reason:string}>, blocked: Array<{provider:string, reason:string}> }}
 */
export function listOperationalProviderAdmission(policy = OPERATIONAL_PROVIDER_POLICY) {
  const admitted = [];
  const blocked = [];
  for (const [provider, entry] of Object.entries(policy)) {
    const row = { provider, reason: entry.reason, containment: entry.containment };
    if (entry.admitted) admitted.push(row);
    else blocked.push(row);
  }
  return { admitted, blocked };
}
