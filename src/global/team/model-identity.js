// Host-agnostic model identity: what was requested versus what was observed to run.
// An alias sent to a host never proves a version, and a request never proves an execution.

import { shellTokens, unshell } from './shell-words.js';

export const CLAUDE_ALIASES = ['sonnet', 'opus', 'haiku', 'fable'];
export const IDENTITY_STATUSES = ['matched', 'mismatch', 'unverified'];
const SEVERITY = { none: 0, version: 1, family: 2, provider: 3 };

const clean = value => (typeof value === 'string' && value.trim() ? value.trim() : null);
const stripped = model => model.toLowerCase().replace(/^[^/]*\//, '').replace(/#.*$/, '');

export function isClaudeAlias(model) {
  const value = clean(model);
  return value !== null && CLAUDE_ALIASES.includes(value.toLowerCase());
}

export function inferProvider(model) {
  const value = clean(model);
  if (!value) return null;
  const id = stripped(value);
  if (isClaudeAlias(id) || /^claude(?:[-.]|$)/.test(id)) return 'claude';
  if (/^(?:gpt|codex|o\d)/.test(id)) return 'codex';
  if (/^gemini/.test(id)) return 'gemini';
  return null;
}

/** Name segments without version numbers: claude-haiku-4-5-20251001 and haiku are both "haiku". */
export function modelFamily(model) {
  const value = clean(model);
  if (!value) return null;
  const parts = stripped(value).split(/[-._:\s]+/).filter(part => part && !/\d/.test(part) && !['claude', 'latest'].includes(part));
  return parts.length ? parts.join('-') : null;
}

const versionKey = model => stripped(model).replace(/-(?:\d{8}|latest)$/, '');

function divergenceOf(requested, observed, requestedProvider, observedProvider) {
  const left = requestedProvider ?? inferProvider(requested), right = observedProvider ?? inferProvider(observed);
  if (left && right && left !== right) return 'provider';
  const a = modelFamily(requested), b = modelFamily(observed);
  if (a && b && a !== b) return 'family';
  if (!a || !b) return versionKey(requested) === versionKey(observed) ? 'none' : 'family';
  // A plain alias asks for the family, so any version of it matches.
  if (isClaudeAlias(requested)) return 'none';
  return versionKey(requested) === versionKey(observed) ? 'none' : 'version';
}

/** Observed ids by frequency, most frequent first; ties keep first-seen order. */
function ranked(list) {
  const counts = new Map();
  for (const item of list) counts.set(item, (counts.get(item) ?? 0) + 1);
  return [...counts].sort((x, y) => y[1] - x[1]).map(([model]) => model);
}

/**
 * Pure comparison of a requested identity with the identities observed to run.
 * No observation, or a request that names no concrete model (agent-own), is
 * unverified: the divergence is then unknown rather than none.
 */
export function assessModelIdentity({ requestedProvider, requestedModel, dispatchedAlias, observedProvider, observedModel, observedModels } = {}) {
  const requested = clean(requestedModel);
  const list = (Array.isArray(observedModels) ? observedModels : [observedModel]).map(clean).filter(Boolean);
  const base = { requestedModelId: requested, dispatchedModelAlias: clean(dispatchedAlias), observedModelId: null };
  if (!list.length) return { ...base, identityStatus: 'unverified', divergence: 'unverified' };
  const [top] = ranked(list);
  if (!requested || requested === 'agent-own') return { ...base, observedModelId: top, identityStatus: 'unverified', divergence: 'unverified' };
  const divergences = new Map(ranked(list).map(model => [model, divergenceOf(requested, model, clean(requestedProvider), clean(observedProvider))]));
  const worst = [...divergences.values()].reduce((a, b) => (SEVERITY[b] > SEVERITY[a] ? b : a), 'none');
  if (worst === 'none') return { ...base, observedModelId: top, identityStatus: 'matched', divergence: worst };
  // A mismatch names a model proven to have run other than the requested one: the most frequent that differs.
  const differing = [...divergences].find(([, divergence]) => divergence !== 'none')[0];
  return { ...base, observedModelId: differing, identityStatus: 'mismatch', divergence: worst };
}

/**
 * Launch-time comparison: nothing is observed yet. A same-family alias is
 * unproven (null), never a confirmed match and never a fallback.
 * @returns {{ fallbackDetected: boolean|null, divergence: string }}
 */
export function compareLaunchModel({ selectedProvider, selectedModel, launchedProvider, launchedModel }) {
  const selected = clean(selectedModel), launched = clean(launchedModel);
  if (!selected || !launched) return { fallbackDetected: null, divergence: 'unverified' };
  const claude = clean(launchedProvider) === 'claude' && clean(selectedProvider) === 'claude';
  if (claude && (isClaudeAlias(launched) || isClaudeAlias(selected)) && modelFamily(launched) && modelFamily(launched) === modelFamily(selected)) {
    return { fallbackDetected: null, divergence: 'unverified' };
  }
  if (launched === selected) return { fallbackDetected: false, divergence: 'none' };
  return { fallbackDetected: true, divergence: divergenceOf(selected, launched, clean(selectedProvider), clean(launchedProvider)) };
}

// 03A L3. Where an observed model id came from. Only a provider-side or bridge-side source confirms what was served; the requested
// configuration echoed back (requested_echo, the only evidence Codex CLI exposes) and an unlabeled client report never do.
export const CONFIRMING_SERVED_SOURCES = Object.freeze(['provider_output', 'bridge_receipt', 'claude_stream_multi_source']);
export const OBSERVED_SOURCES = Object.freeze([...CONFIRMING_SERVED_SOURCES, 'requested_echo']);

/**
 * The served model of a ledger row. A ledger observedModelId is what the process reported (client-declared); it becomes a served
 * identity only with a confirming observedSource. The requested model, the dispatched alias and a requested_echo never do.
 * @returns {{ servedModelId: string|null, servedIdentity: 'confirmed'|'unconfirmed' }}
 */
export function servedIdentityOf(row) {
  const observed = clean(row?.observedModelId);
  if (observed && CONFIRMING_SERVED_SOURCES.includes(row?.observedSource)) return { servedModelId: observed, servedIdentity: 'confirmed' };
  return { servedModelId: null, servedIdentity: 'unconfirmed' };
}

/** 03A L3. The five identities of one launch, in the order a launch produces them. They are never merged. */
export const LAUNCH_IDENTITY_KEYS = Object.freeze(['requested', 'authorized', 'dispatched', 'reported', 'served']);

/**
 * The five identities of one launch, each from its own source: requested (the model asked for after policy), authorized (the model the
 * route allowed), dispatched (the model put on the command line), reported (what the process said about itself, client-declared) and served
 * (what the provider served). An equal id in two states proves nothing about a third: served is confirmed only by a confirming source;
 * a missing piece is null or empty, never taken from another state. Each of requested, authorized and dispatched is an id or `{ modelId }`.
 * @returns {{ requested: object, authorized: object, dispatched: object, reported: object, served: object }}
 */
export function launchIdentities({ requested, authorized, dispatched, reported, served } = {}) {
  const id = value => clean(value && typeof value === 'object' ? value.modelId : value);
  const reportedIds = [...new Set((Array.isArray(reported) ? reported : []).map(clean).filter(Boolean))];
  const servedModel = clean(served?.modelId);
  const confirmed = servedModel !== null && CONFIRMING_SERVED_SOURCES.includes(served?.source);
  return {
    requested: { modelId: id(requested) },
    authorized: { modelId: id(authorized) },
    dispatched: { modelId: id(dispatched) },
    reported: { modelIds: reportedIds, basis: 'client_reported' },
    served: confirmed ? { modelId: servedModel, state: 'confirmed', source: served.source } : { modelId: null, state: 'unconfirmed', source: null },
  };
}

/**
 * The five identities of a kairo.effective-launch/v1 record. The record itself never names a served model, so the served identity comes
 * from the ledger row of the same execution, through the same confirming-source rule as servedIdentityOf.
 */
export function identitiesFromEffectiveLaunch(record, ledgerRow) {
  const { servedModelId } = servedIdentityOf(ledgerRow);
  return launchIdentities({
    requested: record?.requested?.modelId, authorized: record?.authorized?.modelId, dispatched: record?.dispatched?.modelId, reported: record?.reported?.ids,
    served: { modelId: servedModelId, source: ledgerRow?.observedSource },
  });
}

/**
 * Ledger fields for one record; every launch is unverified until something observes it. The four identities of L2 T6b (L17) stay apart:
 * default (`defaultModelId`: the model the agent file names, read by the core, only when known), selected (modelId / requestedModelId), dispatched
 * (`dispatchedModelAlias`) and reported (`observedModelId`: only what an observation named, never taken from another identity).
 */
export function identityFields({ adapterId, modelId, dispatchedModelAlias, observedModels, defaultModelId }) {
  const result = assessModelIdentity({ requestedProvider: adapterId, requestedModel: modelId, dispatchedAlias: dispatchedModelAlias, observedModels });
  const defaultModel = clean(defaultModelId);
  return {
    requestedModelId: result.requestedModelId,
    ...(defaultModel ? { defaultModelId: defaultModel } : {}),
    ...(result.dispatchedModelAlias ? { dispatchedModelAlias: result.dispatchedModelAlias } : {}),
    ...(result.observedModelId ? { observedModelId: result.observedModelId } : {}),
    identityStatus: result.identityStatus,
  };
}

/** Rows written before the identity fields existed have no identityStatus. */
export function hasIdentity(row) {
  return IDENTITY_STATUSES.includes(row?.identityStatus);
}

/**
 * Which model a recorded outcome may be credited to. Legacy and matched rows keep
 * their recorded model, and so do unverified ones (no proof moves credit); a proven
 * mismatch goes to the model that ran, and credits none without an observed model.
 * @returns {{ adapterId: string, modelId: string } | null}
 */
export function creditedIdentity(row) {
  // L2 U1: a row whose agent definition dispatches another identity than the requested one proves nothing about the requested model: no credit moves to either.
  if (configuredDiffers(row)) return null;
  if (!hasIdentity(row) || row.identityStatus !== 'mismatch') return { adapterId: row.adapterId, modelId: row.modelId };
  const observed = clean(row.observedModelId);
  if (!observed) return null;
  return { adapterId: inferProvider(observed) ?? row.adapterId, modelId: observed };
}

/** Human label for a ledger row; legacy rows read exactly as before. */
export function identityLabel(row) {
  if (configuredDiffers(row)) return `requested ${row.modelId}, configured ${row.configuredProvider}/${row.configuredModelId ?? 'unknown'}${row.configuredEffort ? `/${row.configuredEffort}` : ''}, identity unverified`;
  if (!hasIdentity(row)) return row.modelId;
  if (row.identityStatus === 'mismatch') return `requested ${row.modelId}, observed ${row.observedModelId ?? 'unknown'}`;
  if (row.identityStatus === 'matched') return row.observedModelId ? `${row.modelId}, observed ${row.observedModelId}` : row.modelId;
  return `${row.modelId}, identity unverified${row.observedModelId ? `, observed ${row.observedModelId}` : ''}`;
}

/** Outcome rows as telemetry may credit them; legacy and matched rows are returned unchanged. */
export function creditedOutcomes(rows) {
  return (rows ?? []).flatMap(row => {
    const credit = creditedIdentity(row);
    if (!credit) return [];
    return credit.adapterId === row.adapterId && credit.modelId === row.modelId ? [row] : [{ ...row, ...credit }];
  });
}

// ---- L2 U1: what an agent DEFINITION would really dispatch (the configured identity), apart from what the route authorized ----------------------------------
// The Agent tool launches an agent by name. A hand-made definition (a skillshare wrapper such as team-builder-codex) can run its own provider CLI with a model and an
// effort fixed in its body, whatever model the launch asked for: the model alias sent to the host then only changes the model of the wrapper's own Claude shell.
// Three facts are therefore kept apart: authorized (the route), configured (what the definition dispatches, read from the definition, never from the caller) and
// served (what a confirming source proved, if anything did). A parser of the definition is a SIGNAL for the decision, never the boundary: a definition that is not a
// recognized transport for the authorized provider is refused. The Claude plugin mirrors these functions in hooks/launch-protocol.ts (parity-tested).
export const TRANSPORT_AGENT_NAME = /^kairo-(claude|codex|opencode|opencode-go|opencode-zen|cursor|gemini)$/;
const PROVIDER_CLIS = Object.freeze([['codex', 'codex\\s+exec\\b'], ['opencode', 'opencode\\s+run\\b'], ['cursor', 'cursor-agent\\b'], ['gemini', 'gemini\\s+(?:-p|--prompt)\\b']]);
const EFFORT_FLAG = /model_reasoning_effort[ \t]*=[ \t]*["']?([a-z][a-z0-9_-]*)|(?:^|\s)--effort[ \t=]+["']?([a-z][a-z0-9_-]*)/;

function providerLauncherDispatch(body) {
  for (const line of body.replace(/\\\r?\n[ \t]*/g, ' ').split(/\r?\n/)) {
    const inline = /^\s*Run\s+\x60([^\x60]+)\x60\.?\s*$/.exec(line);
    const command = inline?.[1] ?? line.trim();
    for (const [provider, cli] of PROVIDER_CLIS) {
      const launcher = new RegExp('^' + cli + '(?=\\s|$)').exec(command);
      if (!launcher) continue;
      const args = command.slice(launcher[0].length).trimStart();
      // A bare line must look like a command, not a sentence starting with the CLI name.
      if (!inline && args && !/^[-"'<>]/.test(args)) continue;
      let model = null, effort = null;
      const tokens = shellTokens(args);
      for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i];
        if (token === '--' || /^[#|;&<>()]/.test(token)) break;
        const flag = /^(-m|--model|--effort|-c|--config)(?:=(.*))?$/.exec(token);
        if (!flag) continue;
        const raw = flag[2] ?? tokens[i + 1];
        if (!raw || /^[-#|;&<>()]/.test(raw)) continue;
        if (flag[2] === undefined) i++;
        const value = unshell(raw);
        if (value.dynamic || value.glob) continue;
        if (flag[1] === '-m' || flag[1] === '--model') model = value.text || null;
        else if (flag[1] === '--effort') effort = /^[a-z][a-z0-9_-]*$/.test(value.text) ? value.text : null;
        else if (value.text.startsWith('model_reasoning_effort')) effort = EFFORT_FLAG.exec(value.text)?.[1] ?? effort;
      }
      return { kind: 'provider-cli', provider, model, effort };
    }
  }
  return null;
}

/**
 * @returns {{ kind: 'native'|'transport'|'unrecognized-transport'|'provider-cli'|'unreadable', provider?: string, model?: string|null, effort?: string|null }}
 *   native: a Claude-native agent (the frontmatter model); transport: the managed kairo-PROVIDER wrapper (owned marker and its `team exec --provider`);
 *   unrecognized-transport: a name or body that claims to be a transport but is not the managed one; provider-cli: a hand-made agent that runs a provider CLI
 *   itself; unreadable: no definition text (nothing is claimed about what it dispatches).
 */
export function agentDefinitionDispatch(name, text, { launcherOnly = false } = {}) {
  const transport = TRANSPORT_AGENT_NAME.exec(typeof name === 'string' ? name : '');
  if (typeof text !== 'string') return { kind: 'unreadable', ...(transport ? { provider: transport[1] } : {}) };
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  const native = () => ({ kind: 'native', provider: 'claude', model: /^model:[ \t]*(\S+)[ \t]*$/m.exec(frontmatter?.[1] ?? '')?.[1] ?? null });
  // Accounting needs positive launcher evidence. Admission retains the conservative check mirrored in the Claude hook.
  if (launcherOnly && !transport) return providerLauncherDispatch(text.slice(frontmatter?.[0].length ?? 0)) ?? native();
  // Shell line continuations belong to one command.
  const joined = text.replace(/\\\r?\n[ \t]*/g, ' ');
  if (transport) {
    const owned = joined.includes(`kairo-role: v1 host=claude-code role=${name}`) && new RegExp(`\\bteam exec --provider ${transport[1]}\\b`).test(joined);
    return { kind: owned ? 'transport' : 'unrecognized-transport', provider: transport[1] };
  }
  const execs = /\bteam exec --provider ([a-z][a-z0-9-]*)/.exec(joined);
  if (execs) return { kind: 'unrecognized-transport', provider: execs[1] };
  for (const [provider, cli] of PROVIDER_CLIS) {
    if (!new RegExp(cli).test(joined)) continue;
    const model = new RegExp(`${cli}[^\\n]*?(?:^|\\s)(?:-m|--model)[ \\t=]+["'\`]?([^\\s"'\`]+)`, 'm').exec(joined)?.[1] ?? null;
    const effort = EFFORT_FLAG.exec(joined);
    return { kind: 'provider-cli', provider, model, effort: effort?.[1] ?? effort?.[2] ?? null };
  }
  return native();
}

/**
 * Whether the launch of agent `name` would dispatch something other than the authorized `route` ({ provider, model }). Returns the reason, or null when the definition
 * is a recognized way to run the authorized provider and model. An unreadable definition of a Claude-routed launch is only suspect when the NAME says another provider.
 */
export function dispatchMismatch(route, name, dispatch) {
  const provider = typeof route?.provider === 'string' ? route.provider : null, model = typeof route?.model === 'string' ? route.model : null;
  if (!provider) return null;
  switch (dispatch?.kind) {
    case 'transport': return dispatch.provider === provider ? null : `${name} is the ${dispatch.provider} transport, not a way to run ${provider}`;
    case 'unrecognized-transport': return `the definition of ${name} is not the Kairo transport for ${dispatch.provider ?? 'a provider'}; a copy or edit of a wrapper is not a recognized transport`;
    case 'provider-cli':
      if (dispatch.provider !== provider) return `${name} runs ${dispatch.provider} (${dispatch.model ?? 'a model of its own'}${dispatch.effort ? `, effort ${dispatch.effort}` : ''}), not ${provider}`;
      if (!dispatch.model) return `${name} runs ${provider} with a model its definition does not name, so the authorized model ${model ?? ''} cannot be confirmed`;
      return model && dispatch.model !== model ? `${name} runs ${provider}/${dispatch.model}${dispatch.effort ? ` at effort ${dispatch.effort}` : ''}, not the authorized ${model}` : null;
    case 'native': return provider === 'claude' ? null : `${name} is a Claude-native agent, not a way to run ${provider}`;
    // dispatchMismatch compares what a READABLE definition dispatches. An unreadable one is judged by launchConformance (a governed launch with no trusted identity is denied there).
    case 'unreadable': return null;
    default: return null;
  }
}

// ---- L2 U1 (S10): the scope of a launch, and what the policy enforcement points do with it ----------------------------------------------------------------------
// Three states, decided only from TRUSTED facts (Kairo's own admission and launch-authority state, the route the core decided, the actor identity the core or the hook
// establishes, the transport); never from model-written text, and never from a missing field: no role, task id, model, effort or metadata proves a launch is outside
// Kairo, and an inactive contract is not by itself such a proof. A launch inside a governed parent stays governed (a descendant cannot weaken the parent's restrictions).
//   GOVERNED       the policies apply and conformity must be verifiable: a launch that cannot be verified is denied (fail closed), and no model is swapped.
//   UNGOVERNED     only when trusted context proves the operation is outside the governed scope (`outOfScope` names the proof); it keeps its previous behavior and never
//                  earns governance, qualification or independence credit. The general safety controls and the control plane stay as they are.
//   INDETERMINATE  neither established: denied inside the controlled surfaces.
// One classifier for the Claude hook (mirrored in hooks/launch-protocol.ts, parity-tested) and the Codex guard. It is not a policy engine: it only orders facts the existing
// mechanisms (guardRole, the admission authority, launch directives, grants) already produce.
export const LAUNCH_SCOPE = Object.freeze({ GOVERNED: 'governed', UNGOVERNED: 'ungoverned', INDETERMINATE: 'indeterminate' });
/** @returns {{ scope: 'governed'|'ungoverned'|'indeterminate', reasonCode: string, proof?: string }} */
export function launchScope({ decided = false, governedParent = false, outOfScope = null } = {}) {
  if (decided === true) return { scope: LAUNCH_SCOPE.GOVERNED, reasonCode: 'SCOPE_ROUTE_DECIDED' };
  if (governedParent === true) return { scope: LAUNCH_SCOPE.GOVERNED, reasonCode: 'SCOPE_GOVERNED_PARENT' };
  if (typeof outOfScope === 'string' && outOfScope) return { scope: LAUNCH_SCOPE.UNGOVERNED, reasonCode: 'SCOPE_OUT_OF_SCOPE_PROVEN', proof: outOfScope };
  return { scope: LAUNCH_SCOPE.INDETERMINATE, reasonCode: 'SCOPE_INDETERMINATE' };
}

/**
 * What an enforcement point does with a launch of a given scope. `route` is { provider, model }, `dispatch` what the launched definition would dispatch
 * (agentDefinitionDispatch) and `trustedIdentity` a deterministic establishment of the actor when its definition cannot be read: the core named this very agent for the
 * route (`core_mapped_agent`), resolved the asked agent to a role of the approved team (`core_resolved_role`), applied a core directive that names the role of this launch (`core_directive`) or the hook itself composed the Kairo transport for the route's provider (`composed_transport`); never a claim of the caller.
 * @returns {{ allow: boolean, code: string, reason?: string, credit?: 'none' }}
 */
export function launchConformance({ scope, route, name, dispatch, trustedIdentity = null }) {
  const provider = typeof route?.provider === 'string' ? route.provider : null, model = typeof route?.model === 'string' ? route.model : null;
  if (scope?.scope === LAUNCH_SCOPE.UNGOVERNED) return { allow: true, code: scope.reasonCode, credit: 'none' };
  if (scope?.scope !== LAUNCH_SCOPE.GOVERNED) return { allow: false, code: 'SCOPE_INDETERMINATE', reason: `the scope of the launch of ${name} cannot be established, so it is denied inside the controlled surface` };
  const why = dispatchMismatch(route, name, dispatch);
  if (why) return { allow: false, code: 'AGENT_DISPATCH_MISMATCH', reason: why };
  if (provider && dispatch?.kind === 'unreadable' && !trustedIdentity) {
    return { allow: false, code: 'AGENT_DISPATCH_UNVERIFIABLE', reason: `the definition of ${name} cannot be read and no trusted identity establishes what it dispatches, so the authorized ${provider}/${model ?? ''} cannot be confirmed` };
  }
  return { allow: true, code: scope.reasonCode };
}

/** The configured identity a definition fixes for a launch: provider, model and effort as the DEFINITION states them (null when it states none); never a served identity. */
export function configuredIdentity(dispatch) {
  if (!dispatch || dispatch.kind === 'unreadable') return null;
  return { provider: dispatch.provider ?? null, model: dispatch.model ?? null, effort: dispatch.effort ?? null, kind: dispatch.kind };
}

/**
 * L2 U1: whether a ledger launch row records that the definition of the launched agent dispatches something other than the identity that was requested (a different
 * provider, or a different model of the same provider). Such a row says the work ran under the CONFIGURED identity, which no confirming source has proved: it is
 * never credited to the requested model.
 */
export function configuredDiffers(row) {
  const provider = clean(row?.configuredProvider);
  if (!provider) return false;
  const model = clean(row?.configuredModelId), requested = clean(row?.requestedModelId) ?? clean(row?.modelId);
  return provider !== clean(row?.adapterId) || (model !== null && requested !== null && model !== requested);
}

/**
 * The providers that plausibly did the work of a launch row, in the order requested then configured. A row with no configured difference names its adapter only; a row
 * whose agent definition dispatches another provider names both, because neither is proved: consumers that must not miss an author (independence) read both, consumers
 * that count work (the writer split) read the configured one.
 */
export function plausibleProviders(row) {
  const adapter = clean(row?.adapterId), configured = clean(row?.configuredProvider);
  if (!configuredDiffers(row) || !configured) return adapter ? [adapter] : [];
  return adapter && adapter !== configured ? [adapter, configured] : [configured];
}
