// kairo.effective-launch/v1: what a launch really was, with four identities that are never merged:
//   recommended  the model the selector recommended before the launch (a plan, never the executed model)
//   requested    the model asked for after quota and availability policy (an alias is kept, and its resolved version is recorded)
//   reported     the model(s) the launched process reported about itself (client-declared)
//   served       the model the provider served; null unless a reliable source exists (none exists for host subagents or Codex today)
// Pure and hook-agnostic: it reads rows that already exist and invents nothing. A missing piece is null or absent, never guessed.
import { assessModelIdentity, compareLaunchModel, inferProvider, isClaudeAlias, modelFamily } from './model-identity.js';
import { sanitizeRouteSubstitution } from './route-substitution.js';

export const EFFECTIVE_LAUNCH_SCHEMA = 'kairo.effective-launch/v1';
/** kairo_selector: Kairo chose the concrete model. host_bootstrap_alias: the host still resolves a Claude alias (bootstrap, not autonomous composition). explicit: a caller or agent fixed it. */
export const SELECTION_MODES = Object.freeze(['kairo_selector', 'host_bootstrap_alias', 'explicit']);
export const REASSIGNMENT_CODES = Object.freeze(['pacing_downgrade', 'provider_handover_exhausted', 'provider_handover_error', 'explicit_model_overrode']);
/** hook_declared: the caller declared it. inferred_from_trace: the core inferred it from the trace row. core_recorded: the core wrote the switch itself (team exec). route_declared: the route itself declared a per-task substitution (kairo.route-substitution/v1) and the launch followed it. */
export const REASSIGNMENT_PROVENANCES = Object.freeze(['hook_declared', 'inferred_from_trace', 'core_recorded', 'route_declared']);
export const REPORTED_SOURCES = Object.freeze(['init', 'message', 'modelUsage', 'canonicalModel', 'unspecified']);
export const EFFECTIVE_LAUNCH_WARNINGS = Object.freeze({
  recommended_ne_requested: 'The recommended model is not the requested one: recommended is not the executed model.',
  requested_ne_reported: 'The model the process reported differs from the model that was requested.',
  host_bootstrap_alias: 'The host resolved a model alias: this is a bootstrap selection, not an autonomous composition validated by Kairo.',
  reassignment_inferred: 'The reassignment was inferred from the routing trace; the launcher did not declare it.',
});
export const SERVED_NOTE = 'Served model unknown: the reported model is client-reported and not attested, so nothing proves what the provider served.';
export const IDENTITY_NOTE = 'Consistency between the requested model and the client-reported model: a declared check, not a cryptographic attestation.';

const CONSTRAINED_TIERS = Object.freeze(['CONSERVE', 'CRITICAL']);
const str = (value, max = 200) => typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null;
const objects = value => Array.isArray(value) ? value.filter(row => row && typeof row === 'object' && !Array.isArray(row)) : [];
const time = row => { const at = Date.parse(row?.at); return Number.isFinite(at) ? at : 0; };
const EFFORT_TOKEN = /^[a-z][a-z0-9_-]{0,63}$/;
const oneOf = (value, list) => list.includes(value) ? value : null;
const isLaunchRow = row => row?.source === 'hook' || row?.source === 'exec';

function tierOf(snapshot, provider) {
  const tier = provider && snapshot && typeof snapshot === 'object' ? snapshot.providers?.[provider]?.tier : null;
  return typeof tier === 'string' && tier ? tier : null;
}

/** What was requested after policy: the launch hint, the launch row, an observed row's dispatched alias, then the ledger launch row. */
function requestedOf({ hint, launchTrace, traceOutcomes, observations, ledgerLaunch }) {
  const fromLaunch = row => row?.effectiveLaunch && str(row.effectiveLaunch.model) ? { provider: str(row.effectiveLaunch.provider), model: str(row.effectiveLaunch.model) } : null;
  const candidates = [
    hint && str(hint.model) ? { provider: str(hint.provider), model: str(hint.model) } : null,
    fromLaunch(launchTrace), ...traceOutcomes.map(fromLaunch),
    ...observations.map(row => str(row.dispatchedModelAlias) ? { provider: str(row.effectiveLaunch?.provider) ?? inferProvider(row.dispatchedModelAlias), model: str(row.dispatchedModelAlias) } : null),
    ledgerLaunch && str(ledgerLaunch.modelId) ? { provider: str(ledgerLaunch.adapterId), model: str(ledgerLaunch.modelId) } : null,
  ];
  return candidates.find(Boolean) ?? null;
}

function recommendedOf({ selectedRow, ledgerLaunch, executionId }) {
  const model = str(selectedRow?.selectedModel);
  if (model && model !== 'agent-own') {
    const code = str(selectedRow.routingDecision?.code, 64) ?? str(selectedRow.routingDecision?.kind, 64);
    return { provider: str(selectedRow.selectedProvider), modelId: model, reasonCode: code, evidenceRefs: [`routing-trace:${str(selectedRow.traceId) ?? executionId}`] };
  }
  if (model === 'agent-own') return null;
  const from = ledgerLaunch?.switchedFrom && typeof ledgerLaunch.switchedFrom === 'object' ? ledgerLaunch.switchedFrom : null;
  const declared = str(ledgerLaunch?.recommendedModelId) ?? str(from?.modelId);
  if (!declared) return null;
  return { provider: str(from?.adapterId) ?? str(ledgerLaunch?.selectedProvider), modelId: declared, reasonCode: null, evidenceRefs: [`launch-ledger:${executionId}`] };
}

/** Reported models in order of first appearance with the source of each: observed rows are transcript `message.model`; a ledger id has no recorded source; a launch's own stream report is `init`. */
function reportedOf({ observations, ledgerOutcomes, extra, launchReported = [] }) {
  const ids = [], sources = [];
  const add = (id, source) => { const value = str(id); if (value && !ids.includes(value)) { ids.push(value); if (!sources.includes(source)) sources.push(source); } };
  for (const id of extra) add(id, 'message');
  for (const id of launchReported) add(id, 'init');
  for (const row of observations) add(row.observedModelId, 'message');
  for (const row of ledgerOutcomes) add(row.observedModelId, 'unspecified');
  return { ids, sources };
}

function selectionModeOf({ declared, base, requested, ledgerLaunch }) {
  if (declared) return declared;
  if (!base || base.routingDecision?.kind === 'denied' || !requested) return null;
  const kind = base.routingDecision?.kind;
  const selectedModel = str(base.selectedModel);
  if (base.source === 'exec') {
    const switched = Boolean(ledgerLaunch?.switchedFrom) || (selectedModel && selectedModel !== requested.model) || (str(base.selectedProvider) && str(base.selectedProvider) !== requested.provider);
    const governed = base.routingClass === 'evidence' && base.directive?.consistent === true;
    return switched || governed ? 'kairo_selector' : 'explicit';
  }
  if (kind === 'caller_selected') return 'explicit';
  // A kept hand-built agent records its own model (an alias, or agent-own) as the selected one: that is not a Kairo recommendation.
  if (selectedModel === 'agent-own' || isClaudeAlias(selectedModel)) return 'explicit';
  if (isClaudeAlias(requested.model)) return 'host_bootstrap_alias';
  return selectedModel && selectedModel === requested.model ? 'kairo_selector' : null;
}

function reassignmentOf({ declaredCode, routeSubstitution, recommended, requested, base, ledgerLaunch, selectionMode, quotaSnapshot }) {
  const tier = tierOf(quotaSnapshot, recommended?.provider) ?? tierOf(quotaSnapshot, requested?.provider);
  const edge = { from: recommended?.modelId ?? null, to: requested?.model ?? null };
  if (declaredCode) return { ...edge, reasonCode: declaredCode, tier, provenance: 'hook_declared' };
  // The route declared this exact replacement (reasonCode is its cause) and the launch ran the model it selected: the route is the source, nothing is inferred.
  if (routeSubstitution && requested && compareLaunchModel({ selectedProvider: routeSubstitution.selectedModel.provider, selectedModel: routeSubstitution.selectedModel.modelId, launchedProvider: requested.provider, launchedModel: requested.model }).fallbackDetected !== true
    && routeSubstitution.selectedModel.modelId === requested.model) {
    return { from: routeSubstitution.approvedModel.modelId, to: requested.model, reasonCode: routeSubstitution.cause, tier, provenance: 'route_declared' };
  }
  if (!recommended || !requested) return null;
  const differs = compareLaunchModel({ selectedProvider: recommended.provider, selectedModel: recommended.modelId, launchedProvider: requested.provider, launchedModel: requested.model }).fallbackDetected === true;
  if (!differs) return null;
  if (base?.source === 'exec' || ledgerLaunch?.switchedFrom) return { ...edge, reasonCode: 'provider_handover_exhausted', tier, provenance: 'core_recorded' };
  if (base?.routingDecision?.kind === 'caller_selected') return { ...edge, reasonCode: 'explicit_model_overrode', tier, provenance: 'inferred_from_trace' };
  if (recommended.provider && requested.provider && recommended.provider !== requested.provider) {
    const reasons = [...(Array.isArray(base?.rejectionReasons) ? base.rejectionReasons.filter(r => r && r.provider === recommended.provider).map(r => r.reason) : []), base?.selectionReason]
      .filter(value => typeof value === 'string').join(' ');
    const code = /exhaust|quota|capacity|limit/i.test(reasons) ? 'provider_handover_exhausted' : /error|fail/i.test(reasons) ? 'provider_handover_error' : null;
    return code ? { ...edge, reasonCode: code, tier, provenance: 'inferred_from_trace' } : null;
  }
  // The one pacing rule the hook applies: an opus request becomes the sonnet alias while Claude is CONSERVE or CRITICAL, unless the caller named a model.
  if (selectionMode === 'host_bootstrap_alias' && recommended.provider === 'claude' && requested.provider === 'claude'
    && /opus/i.test(recommended.modelId) && requested.model.toLowerCase() === 'sonnet' && CONSTRAINED_TIERS.includes(tier)) {
    return { ...edge, reasonCode: 'pacing_downgrade', tier, provenance: 'inferred_from_trace' };
  }
  return null;
}

function outcomeOf({ traceOutcomes, launchTrace, ledgerOutcomes, verdicts }) {
  const traceStatus = [...traceOutcomes, ...(launchTrace ? [launchTrace] : [])].map(row => row.outcome).filter(value => typeof value === 'string' && value !== 'unknown').pop() ?? null;
  const status = str(ledgerOutcomes.at(-1)?.status, 32) ?? str(traceStatus, 32);
  const verdict = [...verdicts].filter(row => ['pass', 'fail'].includes(row.result)).sort((a, b) => time(a) - time(b)).pop();
  if (verdict) return { status, quality: { verdict: verdict.result, source: 'verdict' } };
  const result = [...ledgerOutcomes].reverse().find(row => ['pass', 'fail'].includes(row.result));
  return { status, quality: result ? { verdict: result.result, source: 'outcome' } : { verdict: 'none', source: null } };
}

const TRANSPORT_KINDS = Object.freeze(['native_agent', 'provider_bridge', 'external_adapter']);
const AUTHORITY_STATES = Object.freeze(['enforced', 'not_enforced', 'unverified']);

/**
 * Stage 02 S5: the launch facts that keep host, transport and the requested, authorized, dispatched and reported model apart. They come from
 * the explicit `launch` input (the writer's own facts) or, when a row carries them, from the exec facts of a ledger row. Only known
 * vocabularies and bounded ids are kept; anything else is absent, never guessed.
 */
const HOST_ID = /^[a-z][a-z0-9-]{0,63}$/;
/** Why a launch carried no launch grant (stage 02 Unit 6), or 'authority_active'. Closed vocabulary shared with launch-gate.js. */
export const LAUNCH_AUTHORITY_REASONS = Object.freeze(['authority_active', 'authority_not_activated', 'not_governed', 'degraded_continuity']);
const GRANT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The launch authority fact of a launch: the grant it consumed, or why it needed none. Anything else is absent. */
function authorityFact(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (value.state === 'granted' && typeof value.grantId === 'string' && GRANT_ID.test(value.grantId)) return { state: 'granted', grantId: value.grantId };
  if (value.state === 'not_required' && LAUNCH_AUTHORITY_REASONS.includes(value.reason)) return { state: 'not_required', reason: value.reason };
  return null;
}
const MAX_REPORTED = 8;

/**
 * The persisted form of the launch facts (stage 02 Unit 6, carry-over of S5): host, transport, the authorized, dispatched and reported
 * model and the launch authority fact (the grant consumed, or why none was needed), each only when it is a known vocabulary or a bounded id. Anything else is absent, never repaired. One rule for the ledger's exec
 * column, the routing trace row and this reader. Returns {} when nothing is known, so a row without facts keeps its previous shape.
 */
export function sanitizeLaunchFacts(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const host = typeof value.host === 'string' && HOST_ID.test(value.host) ? value.host : null;
  const t = value.transport;
  const transport = t && typeof t === 'object' && !Array.isArray(t) && TRANSPORT_KINDS.includes(t.kind)
    ? { kind: t.kind, mechanism: str(t.mechanism), authority: oneOf(t.authority, AUTHORITY_STATES) } : null;
  const reported = Array.isArray(value.reportedModels) ? [...new Set(value.reportedModels.map(id => str(id)).filter(Boolean))].slice(0, MAX_REPORTED) : [];
  return { ...(host ? { host } : {}), ...(transport ? { transport } : {}),
    ...(str(value.authorizedModel) ? { authorizedModel: str(value.authorizedModel) } : {}),
    ...(str(value.dispatchedModel) ? { dispatchedModel: str(value.dispatchedModel) } : {}),
    ...(reported.length ? { reportedModels: reported } : {}),
    // L2 T6b follow-up (L26): the effort a native launch asked for (a bounded token) and whether the launch applied one. Never a claim without the fact.
    ...(typeof value.requestedEffort === 'string' && EFFORT_TOKEN.test(value.requestedEffort) ? { requestedEffort: value.requestedEffort } : {}),
    ...(typeof value.effortApplied === 'boolean' ? { effortApplied: value.effortApplied } : {}),
    ...(authorityFact(value.authority) ? { authority: authorityFact(value.authority) } : {}) };
}

function launchFactsOf({ launch, ledger, trace = [] }) {
  // The writer's own facts first, then the trace rows that carry them (Unit 6), then the ledger's exec columns.
  const sources = [launch, ...trace.map(row => row.effectiveLaunch), ...ledger.map(row => row.exec)].map(sanitizeLaunchFacts);
  const first = key => { for (const source of sources) if (source[key] != null) return source[key]; return null; };
  return { host: first('host'), transport: first('transport'), authorizedModel: first('authorizedModel'), dispatchedModel: first('dispatchedModel'), reported: first('reportedModels') ?? [] };
}

/**
 * Build one record from the rows that describe one execution: routing-trace rows (launch, observation, outcome), ledger rows
 * (launch, outcome) and verdict rows. `launched` is the provider and model the launch row named, for a caller that builds the record
 * while writing a row whose own effective model was already replaced by an observation. `native` marks a record built by the
 * writer itself rather than read back from older rows.
 */
export function buildEffectiveLaunch(input = {}) {
  const trace = [...(input.trace && typeof input.trace === 'object' ? [input.trace] : []), ...objects(input.traceRows)].sort((a, b) => time(a) - time(b));
  const ledger = objects(input.ledgerRows), verdicts = objects(input.verdictRows);
  const launchTrace = trace.find(isLaunchRow) ?? null;
  const observations = trace.filter(row => row.source === 'observation');
  const traceOutcomes = trace.filter(row => row.source === 'outcome');
  const base = launchTrace ?? observations[0] ?? traceOutcomes[0] ?? trace[0] ?? null;
  const ledgerLaunch = ledger.find(row => row.source === 'launch') ?? null;
  const ledgerOutcomes = ledger.filter(row => row.source === 'outcome').sort((a, b) => time(a) - time(b));
  const executionId = str(base?.executionId, 64) ?? str(base?.traceId, 64) ?? str(ledgerLaunch?.executionId, 64) ?? str(ledger[0]?.executionId, 64) ?? str(verdicts[0]?.executionId, 64);

  const requestedBase = requestedOf({ hint: input.launched, launchTrace, traceOutcomes, observations, ledgerLaunch });
  const facts = launchFactsOf({ launch: input.launch, ledger, trace });
  const reported = reportedOf({ observations, ledgerOutcomes, extra: Array.isArray(input.reportedIds) ? input.reportedIds : [], launchReported: facts.reported });
  const recommended = recommendedOf({ selectedRow: launchTrace ?? base, ledgerLaunch, executionId });
  const declared = oneOf(ledgerLaunch?.selectionMode, SELECTION_MODES) ?? oneOf(launchTrace?.selectionMode ?? base?.selectionMode, SELECTION_MODES);
  const declaredCode = oneOf(ledgerLaunch?.reassignmentCode, REASSIGNMENT_CODES) ?? oneOf(launchTrace?.reassignmentCode ?? base?.reassignmentCode, REASSIGNMENT_CODES);
  const selectionMode = selectionModeOf({ declared, base, requested: requestedBase, ledgerLaunch });
  const routeSubstitution = sanitizeRouteSubstitution(input.routeSubstitution) ?? sanitizeRouteSubstitution((launchTrace ?? base)?.routeSubstitution);
  const reassignment = reassignmentOf({ declaredCode, routeSubstitution, recommended, requested: requestedBase, base: launchTrace ?? base, ledgerLaunch, selectionMode, quotaSnapshot: (launchTrace ?? base)?.quotaSnapshot });

  const alias = requestedBase ? isClaudeAlias(requestedBase.model) : false;
  const requested = requestedBase ? {
    provider: requestedBase.provider ?? inferProvider(requestedBase.model), modelId: requestedBase.model, alias,
    // A client-reported version that resolves the requested alias; null when nothing was reported for that family.
    resolvedAliasVersion: alias ? reported.ids.find(id => modelFamily(id) === modelFamily(requestedBase.model)) ?? null : null,
    reassignment,
  } : null;

  // Identity compares the requested model with the reported one. The recommendation never takes part: a quota reassignment is not a mismatch.
  const assessed = assessModelIdentity({ requestedProvider: requested?.provider, requestedModel: requested?.modelId, observedModels: reported.ids });
  const identity = {
    status: assessed.identityStatus,
    source: reported.sources.length === 1 ? reported.sources[0] : reported.sources.length ? 'mixed' : null,
    confidence: reported.ids.length ? 'client_reported' : 'none', note: IDENTITY_NOTE,
  };

  const warnings = [];
  const warn = code => warnings.push({ code, text: EFFECTIVE_LAUNCH_WARNINGS[code] });
  if (recommended && requested && compareLaunchModel({ selectedProvider: recommended.provider, selectedModel: recommended.modelId, launchedProvider: requested.provider, launchedModel: requested.modelId }).fallbackDetected === true) warn('recommended_ne_requested');
  if (identity.status === 'mismatch') warn('requested_ne_reported');
  if (selectionMode === 'host_bootstrap_alias') warn('host_bootstrap_alias');
  if (reassignment?.provenance === 'inferred_from_trace') warn('reassignment_inferred');

  const native = input.native === true || trace.some(row => row.launchRecord?.schema === EFFECTIVE_LAUNCH_SCHEMA)
    || ledger.some(row => row.source === 'launch' && (row.selectionMode || row.recommendedModelId || row.reassignmentCode));
  const role = str(base?.role, 64) && base.role !== 'unknown' ? str(base.role, 64) : str(ledgerLaunch?.role, 64) ?? str(base?.role, 64);
  return {
    schema: EFFECTIVE_LAUNCH_SCHEMA, executionId,
    at: str(launchTrace?.at, 40) ?? str(ledgerLaunch?.at, 40) ?? str(base?.at, 40) ?? str(ledger[0]?.at, 40),
    role, agent: str(base?.agent, 120) ?? str(ledgerLaunch?.agent, 120),
    selectionMode, recommended, requested,
    // Stage 02 S5, additive and present only when known: the host that launched, the transport and the model the route authorized and argv dispatched.
    ...(facts.host ? { host: facts.host } : {}), ...(facts.transport ? { transport: facts.transport } : {}),
    ...(facts.authorizedModel ? { authorized: { provider: requested?.provider ?? null, modelId: facts.authorizedModel, source: 'route' } } : {}),
    ...(facts.dispatchedModel ? { dispatched: { provider: requested?.provider ?? null, modelId: facts.dispatchedModel, source: 'argv' } } : {}),
    reported, served: { id: null, source: 'none', confidence: 'none', note: SERVED_NOTE },
    identity, warnings,
    outcome: outcomeOf({ traceOutcomes, launchTrace, ledgerOutcomes, verdicts: verdicts.filter(row => !executionId || row.executionId === executionId) }),
    legacy: !native,
  };
}
