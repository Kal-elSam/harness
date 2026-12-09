import { getHost } from './registry.js';

// Runtime identities are separate from managed role-file adapters (including Pi).
const supported = new Set(['claude-code', 'codex', 'opencode', 'gentle-shell']);

/** Session evidence only: installed directories and configured default models are not identity. */
export function resolveActiveHost({ host, env = {} } = {}) {
  const explicit = typeof host === 'object' && host !== null ? host.id : host;
  const bound = explicit ?? env.KAIRO_HOST;
  if (bound != null) {
    const id = bound === 'claude' ? 'claude-code' : bound;
    if (!supported.has(id)) {
      throw Object.assign(new Error(`Unsupported active host "${bound}". Use claude-code, codex, opencode, or gentle-shell.`), { code: 'unsupported_host' });
    }
    return { id, source: typeof host === 'object' ? host.source ?? 'explicit' : explicit ? 'explicit' : 'binding', model: null };
  }
  const detected = [env.CLAUDECODE === '1' ? 'claude-code' : null,
    env.CODEX_THREAD_ID || env.CODEX_SESSION_ID ? 'codex' : null].filter(Boolean);
  if (detected.length > 1) throw Object.assign(new Error('Multiple active CLI markers. Bind the current host with --host claude-code|codex|opencode|gentle-shell or KAIRO_HOST before routing.'), { code: 'ambiguous_host' });
  return { id: detected.length === 1 ? detected[0] : null,
    source: detected.length === 1 ? 'runtime' : 'unknown', model: null };
}

/** Execution transports a host can use to launch a worker of a provider. Host, provider, model, effort and transport stay separate facts. */
export const HOST_TRANSPORTS = Object.freeze({ NATIVE: 'native_agent', BRIDGE: 'provider_bridge', EXTERNAL: 'external_adapter' });

/**
 * Providers the governed external adapter (`kairo team exec`) launches under Kairo authority: the role's ROUTED seat check, the launch
 * gate, billing and effort policy and the capacity handover all cover them (src/global/team/team-exec.js), and deterministic tests pin
 * them per direction. Another provider is not claimed for this transport until the same proof exists.
 */
export const GOVERNED_EXEC_PROVIDERS = Object.freeze(['claude', 'codex']);
// Hosts whose own orchestrator reaches `kairo team exec` through its shell tool (the Codex write guard admits `kairo` commands).
// Claude Code reaches the same adapter through its provider bridge (the kairo-PROVIDER wrapper agents).
const EXTERNAL_ADAPTER_HOSTS = new Set(['codex']);
const NATIVE_MECHANISM = Object.freeze({
  'claude-code': 'Claude Code Agent tool under the kairo-router launch hook',
  codex: 'Codex native agent (spawn_agent) under the Codex write guard',
});

/**
 * Every transport this host has for the provider, in preference order (native, bridge, external), each with whether it enforces Kairo
 * authority at launch. A native mechanism enforces it only when the host's launch hook and per-launch model are both verified
 * capabilities: otherwise the routed model is not checked when the worker starts. Identity alone is never a launch capability.
 */
function transportCandidates(host, provider) {
  const adapter = getHost(host.id);
  const caps = adapter.capabilities();
  const native = Array.isArray(caps.nativeProviders) && (caps.nativeProviders.includes('*') || caps.nativeProviders.includes(provider));
  const rows = [];
  if (native) {
    const enforced = caps.launchHook === true && caps.perLaunchModel === true;
    rows.push({ kind: HOST_TRANSPORTS.NATIVE, mechanism: NATIVE_MECHANISM[host.id] ?? `${host.id} native agent`, authority: enforced ? 'enforced' : 'not_enforced',
      reason: enforced ? `${host.id} runs ${provider} natively and its launch hook applies the routed model at launch.`
        : `${host.id} runs ${provider} natively, but its launch hook (${caps.launchHook}) and per-launch model (${caps.perLaunchModel}) are not verified, so the routed model is not enforced when the worker starts.` });
  }
  // Claude's existing bridges are explicit execution capabilities, not native models.
  let bridge = false;
  try { bridge = !!adapter.renderWrapperAgent?.(provider); } catch { bridge = false; }
  if (bridge) rows.push({ kind: HOST_TRANSPORTS.BRIDGE, mechanism: `kairo-${provider} wrapper agent running kairo team exec`, authority: 'enforced',
    reason: `${host.id} reaches ${provider} through the existing Kairo provider bridge, which launches through kairo team exec.` });
  if (EXTERNAL_ADAPTER_HOSTS.has(host.id) && GOVERNED_EXEC_PROVIDERS.includes(provider)) rows.push({ kind: HOST_TRANSPORTS.EXTERNAL, mechanism: 'kairo team exec (governed external adapter)', authority: 'enforced',
    reason: `${host.id} reaches ${provider} through the governed external adapter kairo team exec, which launches only the role's routed seat.` });
  return rows;
}

/**
 * The transport a host uses to launch a worker of this provider, or an explicit refusal with its reason. A direction is supported only
 * with a transport that enforces Kairo authority; a native mechanism that cannot is reported in `declined` and the governed external
 * adapter is reused, even when the worker belongs to the host's own provider. Returns null for an unknown host (host-neutral routing).
 */
export function hostTransport(host, provider) {
  if (!host?.id) return null;
  const base = { host: host.id, provider };
  const refuse = reason => ({ ...base, supported: false, kind: null, mechanism: null, authority: null, reason, declined: [] });
  // Identity alone is not a launch capability. No Gentle Shell execution seam is admitted yet; never inherit CLI providers from the Pi config adapter.
  if (host.id === 'gentle-shell') return refuse(`gentle-shell has no admitted launch integration, so it cannot launch ${provider} workers.`);
  // Only the OpenCode-backed catalogs establish OpenCode access today; its generic provider/model syntax does not transfer another CLI's login.
  // Unchanged eligibility: the OpenCode launch hook is unverified, so the answer says so instead of claiming enforced authority.
  if (host.id === 'opencode') return provider === 'opencode-go' || provider === 'opencode-zen'
    ? { ...base, supported: true, kind: HOST_TRANSPORTS.NATIVE, mechanism: 'OpenCode native agent', authority: 'unverified',
      reason: 'OpenCode runs its own Go and Zen catalogs natively; its launch hook is unverified, so Kairo authority at launch is not proven.', declined: [] }
    : refuse(`opencode reaches only the OpenCode Go and Zen catalogs; ${provider} is not executable there.`);
  let candidates;
  try { candidates = transportCandidates(host, provider); } catch { return refuse(`${host.id} has no known launch capability for ${provider}.`); }
  const chosen = candidates.find(row => row.authority === 'enforced');
  const declined = candidates.filter(row => row !== chosen && row.authority !== 'enforced');
  if (!chosen) {
    const why = declined.length ? declined.map(row => row.reason).join(' ') : `${host.id} cannot run ${provider} natively, has no Kairo provider bridge for it, and the governed external adapter does not cover it from this host.`;
    return { ...refuse(why), declined };
  }
  const reason = declined.length ? `${declined.map(row => row.reason).join(' ')} The native mechanism is declined; ${chosen.reason}` : chosen.reason;
  return { ...base, supported: true, kind: chosen.kind, mechanism: chosen.mechanism, authority: chosen.authority, reason, declined };
}

/**
 * Whether the host can launch this provider's workers. With `transport`, the answer is for that transport only (and only when it enforces
 * Kairo authority, or is the host's unchanged unverified native catalog); without it, whether any admitted transport exists. Unknown host: true.
 */
export function hostAllowsProvider(host, provider, transport) {
  if (!host?.id) return true;
  const answer = hostTransport(host, provider);
  if (!answer.supported) return false;
  return transport === undefined || answer.kind === transport;
}

/**
 * Whether the host session itself (the Master Orchestrator) can run on this provider: the host must allow it (hostAllowsProvider)
 * and run it natively. A bridge such as Claude Code's Codex wrapper agents launches subagents, never the session, so a bridged
 * provider never hosts the Master. An unknown host hosts nothing.
 */
export function hostRunsSessionOn(host, provider) {
  if (!host?.id || !hostAllowsProvider(host, provider)) return false;
  try {
    const native = getHost(host.id).capabilities().nativeProviders;
    return Array.isArray(native) && (native.includes('*') || native.includes(provider));
  } catch { return false; }
}

/** Restrict a single request without changing the persisted team or weakening other gates. */
/** Every provider a route request names (eligibility, models, pool, approved seats and fallbacks). */
function routeProviders(args) {
  return new Set([...Object.keys(args.eligibility ?? {}),
    ...(args.models ?? []).map(row => row.adapterId), ...(args.pool ?? []).map(row => row.adapterId),
    ...(args.strategy?.projectTeam ?? []).flatMap(row => [row.model?.adapterId, row.fallback?.adapterId])].filter(Boolean));
}

/** Stage 02 S5: the providers of this request the host cannot launch, each with the reason (the refused transport answer). Empty for an unknown host. */
export function hostExcludedProviders(args, host) {
  if (!host?.id) return [];
  return [...routeProviders(args)].sort().map(provider => hostTransport(host, provider)).filter(answer => !answer.supported)
    .map(answer => ({ provider: answer.provider, reason: answer.reason }));
}

export function hostRouteInputs(args, host) {
  if (!host.id) return args;
  const providers = routeProviders(args);
  const eligibility = Object.fromEntries([...providers].map(provider => {
    if (!hostAllowsProvider(host, provider)) return [provider, { ok: false, reason: `${provider} is not executable from active host ${host.id}` }];
    const capacity = args.providerCapacity?.[provider];
    if (capacity?.quotaRemainingPercent === 0 || capacity?.exhaustion) {
      return [provider, { ...args.eligibility?.[provider], ok: false, reason: `${provider} has no quota available for active host ${host.id}` }];
    }
    return [provider, args.eligibility?.[provider]];
  }));
  return { ...args, eligibility,
    models: (args.models ?? []).filter(row => hostAllowsProvider(host, row.adapterId)),
    ...(Array.isArray(args.pool) ? { pool: args.pool.filter(row => hostAllowsProvider(host, row.adapterId)) } : {})
  };
}

