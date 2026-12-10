// Host-agnostic model identity: what was requested versus what was observed to run.
// An alias sent to a host never proves a version, and a request never proves an execution.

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
  if (!hasIdentity(row) || row.identityStatus !== 'mismatch') return { adapterId: row.adapterId, modelId: row.modelId };
  const observed = clean(row.observedModelId);
  if (!observed) return null;
  return { adapterId: inferProvider(observed) ?? row.adapterId, modelId: observed };
}

/** Human label for a ledger row; legacy rows read exactly as before. */
export function identityLabel(row) {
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
