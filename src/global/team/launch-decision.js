// Core-hook decision protocol V2.2 (S106, S112): ONE decision function for every launch point.
//
// decideLaunch(facts, evidence) is the only authority. It is a pure function over a single evidence snapshot that
// collectLaunchEvidence reads once, each source with a typed state. The matrix rows P3 to P16 below are the ordered
// predicate matrix of the spec (first match wins). The hook declares FACTS only (parseLaunchFacts keeps exactly the
// declared fields and ignores everything else); credit is never derived from a declared field: it is a property of the
// matrix row, which is decided from core-owned evidence. A declared cached restriction can only add a restriction.
//
// Callers reach this module only when the caller negotiated kairo.launch-directive/v1. Without negotiation no code in
// this file runs, so legacy output is unchanged.
import { createHash } from 'node:crypto';
import { projectKeyForPath } from '../next/project-key.js';
import { isGentleOwnedActor, loadProjectRoleCatalog, agentNameToRole } from '../intelligence/role-catalog.js';
import { roleIdsOnRead, implicitRoleRisks, withRoleCatalog } from '../intelligence/role-registry.js';
import { readAdmissionContractWithActivation, pendingConsumers, admissionContractPath } from './admission-contract.js';
import { resolveHomeDir } from '../paths.js';
import { resolveProjectRoot } from '../architect/architect-store.js';
import { readExhaustionMarkers } from './launch-ledger.js';
import { readTaskAuthorship, authorshipGaps } from './task-authorship.js';
import { CROSS_PROVIDER_REVIEW_RISKS, reviewIndependenceDecision } from './route-substitution.js';
import { physicalIdentityKeyOf, sameProviderAllowedFor } from '../intelligence/model-intelligence.js';
import { storedProjectDemand } from './project-strategy.js';
import { DELIVERY_PERMISSION, isTransportAgentName } from '../hosts/transport-agents.js';

export const LAUNCH_DIRECTIVE_SCHEMA = 'kairo.launch-directive/v1';
export const LAUNCH_ENVELOPE_SCHEMA = 'kairo.launch-envelope/v1';
export const SUPPORTED_PROTOCOLS = Object.freeze([LAUNCH_DIRECTIVE_SCHEMA]);
export const DIRECTIVE_TTL_MS = 5 * 60_000;
/** The extra rows a caller can declare it is able to apply. Only P12u exists; any other declared value is ignored. */
export const DECLARABLE_ROWS = Object.freeze(['P12u']);
/**
 * L7: the qualification reason of a P17 that converts what would have been a keep for a contained role (see enforceContainment). The hook applies such a deny where the keep would
 * have launched (after name enforcement and billing), so a more specific denial that already applied to the launch keeps its own code and text.
 */
export const CONTAINED_ROUTE_UNAVAILABLE = 'contained_route_unavailable';
const QUALIFICATION_REASONS = Object.freeze(['capability_unverified', CONTAINED_ROUTE_UNAVAILABLE]);
/** The OS containment a redirect can carry (L1): the permissions of a role that must not write the project. */
export const CONTAINMENT_MODES = Object.freeze(['read-only', 'scratch-only']);
export const ATTEMPT_KINDS = Object.freeze(['initial', 'handover', 'fallback', 'retry']);
const MAX_MARKER_WINDOW_MS = 5 * 3600000;
const CAPACITY_FAILURES = new Set(['capacity', 'rate_limit', 'quota', 'exhausted']);
// The qualification failures that mean "no authorized route": the agent is not in the project role catalog, or its role has no entry with a model in the approved team,
// or (G5, T15) the official default team is selected: its seats are never launchable in this phase and no other team stands in, so a linked launch is denied (P17),
// or (governed first run, L3 decision 1) the project has no approved team at all, so no role of it has a route.
const NO_ROUTE_REASONS = new Set(['unknown_agent', 'unknown_role', 'OFFICIAL_TEAM_BLOCKED', 'no_approved_team']);

/** The closed reason list. */
export const REASON_CODES = Object.freeze(['CONTRACT_INACTIVE', 'ENVELOPE_NO_DIRECTIVE', 'WAIT_FOR_AVAILABLE_PROVIDER', 'GENTLE_NAME_CLAIM',
  'ADMISSION_UNAVAILABLE', 'MODEL_UNREPRESENTABLE', 'ELIGIBILITY_FAILURE', 'WAIT_FOR_INDEPENDENT_REVIEW', 'ROUTED_LINKED', 'EXHAUSTION_UNKNOWN',
  'ROUTED_OPERATIONAL', 'CONTINUITY_KEEP', 'NO_AUTHORIZED_ROUTE', 'ROUTED_UNVERIFIED_OVERRIDE']);

const row = (action, reasonCode, ledger, trace, credit = 'none') => Object.freeze({ action, reasonCode, ledger, trace, credit });
/** The core owns the only list of valid combinations. Routing class (ledger, trace) and credit are separate columns. */
export const MATRIX = Object.freeze({
  P3: row('deny', 'WAIT_FOR_AVAILABLE_PROVIDER', 'none', 'denied'),
  P4: row('keep', 'GENTLE_NAME_CLAIM', 'none', 'legacy'),
  P5: row('deny', 'ADMISSION_UNAVAILABLE', 'none', 'denied'),
  P6: row('deny', 'MODEL_UNREPRESENTABLE', 'none', 'denied'),
  P7: row('keep', 'MODEL_UNREPRESENTABLE', 'continuity', 'continuity'),
  P8: row('deny', 'ADMISSION_UNAVAILABLE', 'none', 'denied'),
  P9: row('deny', 'ELIGIBILITY_FAILURE', 'none', 'denied'),
  P10: row('deny', 'WAIT_FOR_INDEPENDENT_REVIEW', 'none', 'denied'),
  P11: row('deny', 'WAIT_FOR_AVAILABLE_PROVIDER', 'none', 'denied'),
  P12g: row('keep', 'ROUTED_LINKED', 'linked', 'governed-provisional'),
  P12: row('redirect', 'ROUTED_LINKED', 'linked', 'governed-provisional', 'provisional'),
  // MA30-A (L58): P12 for a seat the user assigned by hand with an acknowledgement and no capability evaluation. Same redirect and a ledger row,
  // recorded in the operational class (the class no consumer reads as authorship, review or credit) and with no credit in either cell.
  P12u: row('redirect', 'ROUTED_UNVERIFIED_OVERRIDE', 'operational', 'operational'),
  P13a: row('deny', 'WAIT_FOR_AVAILABLE_PROVIDER', 'none', 'denied'),
  P13: row('keep', 'EXHAUSTION_UNKNOWN', 'continuity', 'continuity'),
  P14: row('redirect', 'ROUTED_OPERATIONAL', 'operational', 'operational'),
  P15: row('keep', 'CONTINUITY_KEEP', 'continuity', 'continuity'),
  P16: row('deny', 'WAIT_FOR_AVAILABLE_PROVIDER', 'none', 'denied'),
  // MA31: decided after P12 and before P13a, see decideLaunch.
  P17: row('deny', 'NO_AUTHORIZED_ROUTE', 'none', 'denied'),
});
export const MATRIX_ROWS = Object.freeze(Object.keys(MATRIX));

// ---- Declared facts ---------------------------------------------------------------------------------------------------

const token = (value, max = 80) => typeof value === 'string' && value.length > 0 && value.length <= max && !/[\u0000-\u001f]/.test(value);
// L2 S15 (L52): the closed shape of the record a directive target may carry (mirror of validAgentRedirect in hooks/launch-protocol.ts).
const validAgentRedirect = value => isObject(value) && ['redirected', 'refused'].includes(value.state) && token(value.code, 64) && token(value.from, 128) && token(value.provider, 40) && token(value.model, 160)
  && (value.transport === undefined || token(value.transport, 64)) && (value.effort === undefined || value.effort === null || token(value.effort, 40)) && token(value.reason, 1200) && (value.note === undefined || token(value.note, 1600))
  && (value.state === 'refused' || (token(value.transport, 64) && token(value.note, 1600)));
const optional = (value, test) => value === undefined || value === null || test(value);

/**
 * The declared facts, and nothing else. Anything that is not a listed fact is dropped here, so no later step can read a
 * hook-invented field. A malformed listed fact makes the whole request invalid (never a partial permission).
 */
export function parseLaunchFacts(raw) {
  let value = raw;
  if (typeof raw === 'string') { try { value = JSON.parse(raw); } catch { return { ok: false, error: 'facts are not valid JSON' }; } }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false, error: 'facts must be a JSON object' };
  const f = value;
  const bad = name => ({ ok: false, error: `invalid fact: ${name}` });
  if (!optional(f.role, token)) return bad('role');
  if (!optional(f.agent, token)) return bad('agent');
  if (!optional(f.originalProvider, v => token(v, 40) && /^[a-z0-9._-]+$/.test(v))) return bad('originalProvider');
  if (!optional(f.model, v => token(v, 160))) return bad('model');
  if (!optional(f.sessionId, token)) return bad('sessionId');
  if (!optional(f.attemptId, v => token(v, 64))) return bad('attemptId');
  if (!f.role && !f.agent) return { ok: false, error: 'invalid fact: role or agent is required' };
  // MA30-A (L58): the optional list of extra rows the caller can apply. Absent means none; a malformed value invalidates the request like any other listed fact.
  let rows = [];
  if (f.rows !== undefined && f.rows !== null) {
    if (!Array.isArray(f.rows) || f.rows.length > 16 || !f.rows.every(r => token(r, 32))) return bad('rows');
    rows = DECLARABLE_ROWS.filter(id => f.rows.includes(id));
  }
  const attemptKind = f.attemptKind ?? 'initial';
  if (!ATTEMPT_KINDS.includes(attemptKind)) return bad('attemptKind');
  let task = null;
  if (f.task !== undefined && f.task !== null) {
    // `risk` is optional and additive: the only value is 'high' (the one risk the effort policy understands). It is one more signal for the effort of
    // this launch and never reaches admission, exclusion or the decision. A task that declares none parses exactly as before.
    if (typeof f.task !== 'object' || Array.isArray(f.task) || !token(f.task.id, 128) || !optional(f.task.kind, v => token(v, 32)) || !optional(f.task.risk, v => v === 'high')) return bad('task');
    task = { id: f.task.id, kind: f.task.kind ?? null, ...(f.task.risk === 'high' ? { risk: 'high' } : {}) };
  }
  let handover = null;
  if (f.handover !== undefined && f.handover !== null) {
    const h = f.handover;
    if (typeof h !== 'object' || Array.isArray(h) || !optional(h.priorProvider, token) || !optional(h.priorModel, token) || !optional(h.failureCategory, token)
      || !optional(h.attempt, Number.isInteger) || !optional(h.budget, Number.isInteger)) return bad('handover');
    handover = { priorProvider: h.priorProvider ?? null, priorModel: h.priorModel ?? null, failureCategory: h.failureCategory ?? null, attempt: h.attempt ?? null, budget: h.budget ?? null };
  }
  const cached = [];
  if (f.cachedRestrictions !== undefined && f.cachedRestrictions !== null) {
    if (!Array.isArray(f.cachedRestrictions) || f.cachedRestrictions.length > 16) return bad('cachedRestrictions');
    for (const r of f.cachedRestrictions) {
      if (!r || typeof r !== 'object' || Array.isArray(r) || !token(r.provider, 40)) return bad('cachedRestrictions');
      cached.push({ origin: typeof r.origin === 'string' ? r.origin : null, projectKey: typeof r.projectKey === 'string' ? r.projectKey : null,
        sessionId: typeof r.sessionId === 'string' ? r.sessionId : null, provider: r.provider, kind: typeof r.kind === 'string' ? r.kind : null,
        expiresAt: typeof r.expiresAt === 'string' || Number.isFinite(r.expiresAt) ? r.expiresAt : null, state: r.state });
    }
  }
  return { ok: true, facts: Object.freeze({ role: f.role ?? null, agent: f.agent ?? null, originalProvider: f.originalProvider ?? null, model: f.model ?? null,
    sessionId: f.sessionId ?? null, attemptId: f.attemptId ?? null, task, attemptKind, handover, rows, cachedRestrictions: cached }) };
}

// ---- Evidence snapshot ------------------------------------------------------------------------------------------------

const MODEL_ALIASES = ['opus', 'sonnet', 'haiku'];
/** True when the explicit model or alias maps to a candidate model of the scored pool. */
/**
 * S2 (M2 recovery): a model the Claude Agent tool itself can carry (an alias, or a Claude model id). The hook declares a model fact only for a launch whose agent is a
 * Claude one, so such a model is the tool's parameter, never a choice among the seats of the official team: the seat decides the model (see pickRow).
 */
export const claudeAgentToolModel = model => typeof model === 'string' && (/^(?:opus|sonnet|haiku|fable)$/i.test(model) || /^claude-/i.test(model));

export function modelRepresentable(model, poolModels) {
  if (!model) return true;
  const wanted = String(model).toLowerCase();
  return poolModels.some(id => {
    const have = String(id ?? '').toLowerCase();
    return have === wanted || have.includes(wanted) || MODEL_ALIASES.some(alias => wanted === alias && have.includes(alias));
  });
}

const inactiveGate = { applicable: false, excludedProviders: [], contract: { state: 'inactive', reason: 'scorer_only' } };

/**
 * Qualification read: the shared scorer (readTeamRoute over one routing snapshot) run with no exclusion and no markers, so
 * every qualified provider is named once. A failure of any part is the typed state `failed`, never an empty permission.
 */
async function readQualification({ scoringTarget, cwd, homeDir, activeHost, snapshotReader, scorer }) {
  try {
    const snapshot = await snapshotReader({ cwd, homeDir });
    const deps = { snapshot, evaluateReviewAdmission: async () => inactiveGate, readExhaustionMarkers: async () => ({}) };
    const call = async provider => scorer({ ...scoringTarget, ...(provider ? { provider } : {}), cwd, homeDir, activeHost }, deps);
    const base = await call();
    if (base?.decision !== 'ROUTED' || !base.provider) return { state: 'failed', reason: base?.decision ?? 'no_route' };
    const role = base.role;
    const pool = snapshot.cache?.roles?.[role]?.pool ?? [];
    const providers = [...new Set([base.provider, ...pool.map(r => r.adapterId).filter(Boolean)])];
    const qualified = [{ provider: base.provider, route: base }];
    for (const provider of providers.filter(p => p !== base.provider)) {
      try { const r = await call(provider); if (r?.decision === 'ROUTED' && r.provider === provider) qualified.push({ provider, route: r }); } catch { /* not qualified */ }
    }
    // officialTeam: the routed answer came from the selected official team (G5, S6). Read from the same answer, never a second selection read.
    return { state: 'ok', role, demand: storedProjectDemand(snapshot.strategy), catalog: snapshot.launchCatalog ?? snapshot.cache?.models ?? [], officialTeam: base.teamSelection?.team === 'default' && base.assignmentSource === 'officialTeam',
      qualified: qualified.map(q => ({ provider: q.provider, modelId: q.route.model?.modelId ?? null, agent: q.route.targetAgent ?? null,
      targetModel: q.route.targetModel ?? q.route.model?.modelId ?? null, effort: q.route.effort ?? null,
      // L2 S15 (L52): the route's record of a static agent it redirected or refused (staticAgentRedirect), carried to the directive target so the launch hook records it too.
      agentRedirect: q.route.agentRedirect ?? null,
      // Set by the shared route only for the seat's own model under an acknowledgement that matches its role, provider and model (isCapabilityAcknowledged).
      unverifiedSeat: q.route.capability === 'unverified' && q.route.manualAssignment === true,
      // The seat the selector labelled alternative and the router accepted through that label (the ladder judges it again against the task's authors below).
      seatLabel: q.route.reviewIndependence?.seatLabel === true })),
      // The cache pool holds only models with a capability evaluation, so the user's acknowledged manual seat is never in it: its own routed model is the candidate
      // an explicit model naming it maps to (team exec always declares its model), while its capability is unverified and once owned evidence verified it.
      // Only for that seat, and only its own model.
      poolModels: [...pool.map(r => r.modelId), ...(base.acknowledgedSeat === true ? [base.model?.modelId] : [])].filter(Boolean), rerank: async excluded => {
        const r = await scorer({ ...scoringTarget, cwd, homeDir, activeHost }, { snapshot, readExhaustionMarkers: async () => ({}),
          evaluateReviewAdmission: async () => ({ applicable: true, excludedProviders: excluded, contract: { state: 'active', reason: 'scorer_only' } }) });
        return r?.decision === 'ROUTED' ? r.provider : null;
      } };
  } catch (error) { return { state: 'failed', reason: error?.code ?? 'scorer_error' }; }
}

/**
 * L1: the containment a role's permission requires (read-only or scratch-only), from the registry the catalog carries; null for a role without a registry entry, a
 * scoped-write role and a gentle-ai actor. The ONE source of this fact: the launch directive and the legacy route answer (readTeamRoute) both read it here.
 */
export function roleContainment(role, registry) {
  return typeof role === 'string' && !isGentleOwnedActor(role)
    ? roleIdsOnRead(role).map(id => registry?.[id]?.permission).find(permission => CONTAINMENT_MODES.includes(permission)) ?? null : null;
}

/**
 * L14/L15 (R2): the catalog never throws. A roles file that exists but could not be read, parsed or validated comes back as `source` plus warnings with the built-in roles only, so a role
 * the registry does not carry may be a custom role whose permission is unknown. The ONE predicate for that: the launch directive (enforceContainment) and the legacy route answer
 * (readTeamRoute) both ask it. A successful read with an unregistered role is NOT unknown (it needs no containment, as before).
 */
export function containmentUnknown(role, catalog) {
  const failed = Boolean(catalog?.source) && Array.isArray(catalog.warnings) && catalog.warnings.length > 0;
  return failed && typeof role === 'string' && !isGentleOwnedActor(role) && !roleIdsOnRead(role).some(id => catalog.registry?.[id]);
}

/**
 * M2 S4 (E2): the role a launch of a transport wrapper (kairo-codex, ...) claims with its `Kairo-Role: ROLE` line, as the registry's own id, or null. A transport is a wrapper, never a
 * role: it resolves to a role only for a linked task (the hook declares the claim only then), only for a role the registry carries and never for a gentle-ai actor or a delivering role
 * (a transport is never a way to start the Deliverer: MA55). Anything else is the unknown agent it always was (P17). The claim selects the SEAT the role's own agent would get; the
 * seat's provider, model and effort come from the route, never from the claim.
 */
export function transportClaimedRole(facts, catalog) {
  if (!isTransportAgentName(facts.agent) || typeof facts.role !== 'string' || !facts.role || !facts.task || isGentleOwnedActor(facts.role)) return null;
  const registry = catalog?.registry ?? {};
  const id = roleIdsOnRead(facts.role).find(candidate => registry[candidate]);
  return id && registry[id].permission !== DELIVERY_PERMISSION ? id : null;
}
/** A gentle-ai actor by its agent name or its declared role; the role a transport wrapper claims never makes it one (a transport is not a gentle-ai actor and its claim is checked by transportClaimedRole). */
const gentleActor = facts => isGentleOwnedActor(facts.agent) || (!isTransportAgentName(facts.agent) && isGentleOwnedActor(facts.role));

function roleFacts(facts, catalog) {
  let role = facts.role;
  if (facts.agent && catalog) { try { role = agentNameToRole(catalog).byAgent.get(facts.agent) ?? role; } catch { /* declared role stays */ } }
  // A transport wrapper has no role of its own: only a claim transportClaimedRole accepts gives it one.
  if (isTransportAgentName(facts.agent)) role = catalog ? transportClaimedRole(facts, catalog) : null;
  const registry = catalog?.registry ?? {};
  const independentReview = typeof role === 'string' && !isGentleOwnedActor(role) && roleIdsOnRead(role).some(id => registry[id]?.independentReview === true);
  const reviewerRole = Object.keys(registry).find(id => !isGentleOwnedActor(id) && registry[id]?.independentReview === true) ?? null;
  // 03A L3: the risk the role declares in the registry (a cross-provider risk makes the authorship of the task mandatory for this launch).
  const implicitRisks = typeof role === 'string' && !isGentleOwnedActor(role) ? [...implicitRoleRisks(role, registry)] : [];
  // L1: the containment the role's permission requires (read-only or scratch-only), from the registry the catalog carries. A role without a registry
  // entry, a scoped-write role and a gentle-ai actor have none: they keep the launch they always had.
  const containment = roleContainment(role, registry);
  return { role, independentReview, reviewerRole, implicitRisks, containment, containmentUnknown: containment === null && containmentUnknown(role, catalog) };
}

function readIdentityStatus(authorship, roleFacts) {
  if (authorship.taskIdStatus === 'linked') {
    if (authorship.coverage === 'unreadable') return 'task_unreadable';
    // 03A L3: a review role that declares a cross-provider risk needs the authorship fully recorded. An unknown, lost or incomplete record is a
    // closed answer, never "no author": it reads as an unreadable task, which the matrix already answers with P5 (deny, ADMISSION_UNAVAILABLE).
    const mandatory = roleFacts?.independentReview === true && (roleFacts.implicitRisks ?? []).some(risk => CROSS_PROVIDER_REVIEW_RISKS.includes(risk));
    return mandatory && authorshipGaps(authorship).length > 0 ? 'task_unreadable' : 'linked';
  }
  return authorship.taskIdStatus === 'unreadable' ? 'task_unreadable' : 'unlinked';
}

/**
 * Read every evidence source once. Each carries a typed state (ok, absent, unreadable, failed) and no later read can
 * change it. Never throws.
 */
export async function collectLaunchEvidence({ facts, cwd, homeDir, projectRoot, now = Date.now, activeHost, scorer, snapshotReader, readers = {} }) {
  const at = now();
  const projectKey = projectKeyForPath(projectRoot);
  const read = { readContract: readAdmissionContractWithActivation, readMarkers: readExhaustionMarkers, readAuthorship: readTaskAuthorship, ...readers };
  let contract, activation;
  try { ({ contract, activation } = await read.readContract(homeDir, projectRoot)); } catch { contract = { state: 'invalid', reason: 'unreadable' }; activation = null; }
  const evidence = { at, projectKey, contract: { ...contract, activation }, exhaustion: { state: 'unreadable', markers: {} }, identity: { state: 'none', taskId: null, excludedProviders: [] },
    catalog: null, roleFacts: { role: facts.role, independentReview: false, reviewerRole: null, implicitRisks: [], containment: null }, qualification: { state: 'failed', reason: 'not_read', qualified: [], poolModels: [] },
    restrictions: [], ignoredRestrictions: [], top: null, sets: null };
  // Only an effective, valid contract needs the rest of the snapshot. Anything else is the envelope path and reads nothing more.
  const effective = contract.state === 'active' && activation?.protocolVersions?.includes(LAUNCH_DIRECTIVE_SCHEMA) && activation.consumers?.includes('hook');
  if (!effective) return evidence;

  try { evidence.exhaustion = { state: 'ok', markers: await read.readMarkers(homeDir, projectRoot, { now: () => at }) }; }
  catch { evidence.exhaustion = { state: 'unreadable', markers: {} }; }

  try { evidence.catalog = loadProjectRoleCatalog({ projectRoot }); } catch { evidence.catalog = null; }
  evidence.roleFacts = roleFacts(facts, evidence.catalog);

  if (facts.task) {
    try {
      const authorship = await read.readAuthorship(homeDir, projectRoot, facts.task.id, { now: () => at, catalog: evidence.catalog ?? undefined });
      const state = readIdentityStatus(authorship, evidence.roleFacts);
      // The directive validator accepts a task id only with a linked identity: a closed (task_unreadable) answer carries none.
      evidence.identity = { state, taskId: state === 'linked' ? facts.task.id : null, excludedProviders: [...(authorship.excludedProviders ?? [])],
        authors: (authorship.writers ?? []).map(({ provider, requestedModelId, reportedModelId, servedModelId }) => ({ provider, requestedModelId: requestedModelId ?? null, reportedModelId: reportedModelId ?? null, servedModelId: servedModelId ?? null })) };
    } catch { evidence.identity = { state: 'task_unreadable', taskId: null, excludedProviders: [] }; }
  }

  // Restrictions: markers of this snapshot, plus declared cached restrictions (restrict only, never lift), plus the failed
  // provider of a capacity-class handover (request-local, like the legacy retry).
  const restrictions = [];
  for (const [provider, marker] of Object.entries(evidence.exhaustion.markers)) restrictions.push({ provider, source: 'marker', verified: true, expiresAt: new Date(marker.expiresAt).toISOString() });
  // A declared cached restriction counts only when core evidence verifies it (B4, condition B). Bound to this project and
  // session, carrying an origin, and either backed by a readable core marker with the same expiry, or, only while the marker
  // source is unreadable, expiring inside the longest window a core marker can have. Anything else is ignored and reported;
  // a hook declaration alone never establishes that a restriction stays in force.
  const ignored = [];
  for (const cached of facts.cachedRestrictions) {
    const ignore = reason => ignored.push({ provider: cached.provider, reason });
    const expires = typeof cached.expiresAt === 'number' ? cached.expiresAt : Date.parse(cached.expiresAt);
    if (cached.state !== 'confirmed') { ignore('not_confirmed'); continue; }
    if (!Number.isFinite(expires) || expires <= at) { ignore('expired'); continue; }
    if (cached.projectKey !== projectKey || facts.sessionId === null || cached.sessionId !== facts.sessionId) { ignore('not_bound_to_this_project_and_session'); continue; }
    if (!cached.origin) { ignore('no_origin'); continue; }
    if (evidence.exhaustion.state === 'ok') {
      const marker = evidence.exhaustion.markers[cached.provider];
      if (!marker) { ignore('no_core_marker'); continue; }
      if (marker.expiresAt !== expires) { ignore('expiry_differs_from_core_marker'); continue; }
      continue; // verified: the marker entry above already restricts, with the core's own expiry
    }
    if (expires > at + MAX_MARKER_WINDOW_MS) { ignore('beyond_core_window'); continue; }
    restrictions.push({ provider: cached.provider, source: 'cached', verified: false, expiresAt: new Date(expires).toISOString() });
  }
  evidence.ignoredRestrictions = ignored;
  if (facts.attemptKind !== 'initial' && facts.handover?.priorProvider && CAPACITY_FAILURES.has(facts.handover.failureCategory)) {
    restrictions.push({ provider: facts.handover.priorProvider, source: 'attempt', verified: false, expiresAt: null });
  }
  evidence.restrictions = restrictions;

  const gentle = gentleActor(facts);
  const admissionCandidate = facts.agent?.startsWith('review-') || facts.task !== null;
  const claimed = gentle ? null : transportClaimedRole(facts, evidence.catalog);
  const scoringTarget = gentle ? { role: evidence.roleFacts.reviewerRole ?? 'Reviewer' } : claimed ? { role: claimed } : facts.agent ? { agent: facts.agent } : { role: facts.role };
  // G5: the shared scorer also reads the roles this task already holds per model (occupancy only: it is not the admission `taskId`, so no
  // gate, exclusion or contract state of the scorer changes). A launch without a task scores exactly as before.
  if (facts.task?.id) scoringTarget.occupancyTaskId = facts.task.id;
  // The declared task risk rides to the scorer as an effort signal only; the scorer strips it before any route or admission read.
  if (facts.task?.risk === 'high') scoringTarget.risk = 'high';
  if (gentle && !admissionCandidate) { evidence.qualification = { state: 'ok', role: null, qualified: [], poolModels: [], scored: false }; return evidence; }
  // M2 T4 (cold read): an agent that no role of the catalog claims (a plugin agent such as codex:codex-rescue, a user agent, a transport with no accepted claim, a typo) can
  // never be routed: the scorer answers it unknown_agent before it reads anything. Say that here, without reading the routing snapshot and the official composition first (the heavy
  // part of a cold route read, which the hook bounds): the same typed failure, so every row decides exactly as before. A gentle-ai actor and a claimed transport are scored as ever.
  const unclaimed = !gentle && !claimed && typeof facts.agent === 'string' && facts.agent !== '' && evidence.catalog !== null && !agentNameToRole(evidence.catalog).byAgent.has(facts.agent);
  evidence.qualification = unclaimed ? { state: 'failed', reason: 'unknown_agent' } : await readQualification({ scoringTarget, cwd, homeDir, activeHost, snapshotReader, scorer });
  // The core's own resolution: the role the approved team routed this launch to, with the registry's independent-review flag. A task kind
  // supplied in the facts never makes a role a review role (P12u needs this).
  if (evidence.qualification.state === 'ok') {
    const routed = evidence.qualification.role;
    evidence.qualification.reviewRole = typeof routed === 'string' && !isGentleOwnedActor(routed) && roleIdsOnRead(routed).some(id => evidence.catalog?.registry?.[id]?.independentReview === true);
  }
  // One effective independence policy: a seat the selector labelled `alternative` (a different model of the Builder's provider, seated because no other provider is viable and
  // sustainable) is judged by the ladder, never by the provider's name. The shared scorer marks the seat it routed through that label (`reviewIndependence.seatLabel`); the ladder
  // then judges it against the task's real authors (provider and model of every recorded writer). A provider accepted that way is not an S5 exclusion. Any other author
  // provider stays excluded, and without such a seat nothing changes.
  if (evidence.qualification.state === 'ok' && evidence.qualification.reviewRole === true && evidence.identity.state === 'linked' && evidence.identity.excludedProviders.length) {
    // Fail closed: with no model list the cap identity of an alias cannot be established, so no provider is accepted at the alternative level.
    const keyOf = (evidence.qualification.catalog ?? []).length ? physicalIdentityKeyOf(evidence.qualification.catalog) : null;
    // The stored explicit security-critical requirement keeps the role that carries the security risk cross-provider, whatever the seat's label says.
    const sameProviderAllowed = withRoleCatalog(evidence.catalog, () => sameProviderAllowedFor(evidence.qualification.role, evidence.qualification.demand));
    const identity = ref => ({ ...ref, modelId: ref.modelId ? keyOf({ adapterId: ref.provider, modelId: ref.modelId }) : null });
    evidence.qualification.alternativeProviders = !sameProviderAllowed || !keyOf ? [] : evidence.qualification.qualified.filter(q => q.seatLabel === true && q.modelId
      && evidence.identity.excludedProviders.includes(q.provider)
      && (() => { const decision = reviewIndependenceDecision({ reviewer: identity({ provider: q.provider, modelId: q.modelId }), alternativeAllowed: true,
        authors: (evidence.identity.authors ?? []).map(author => ({ ...author, modelId: author.modelId ?? author.servedModelId ?? author.reportedModelId ?? author.requestedModelId ?? null }))
          .map(identity), authorsComplete: true });
      return decision.accepted && decision.level === 'alternative'; })()).map(q => q.provider);
  }
  if (evidence.qualification.state === 'ok') {
    const sets = deriveSets(facts, evidence);
    if (sets.eligible.length) {
      const first = evidence.qualification.qualified.find(q => q.provider === sets.eligible[0]);
      let chosen = first;
      try {
        const topProvider = await evidence.qualification.rerank([...sets.s5Excluded, ...sets.confirmedExhausted]);
        chosen = evidence.qualification.qualified.find(q => q.provider === topProvider && sets.eligible.includes(q.provider)) ?? first;
      } catch { /* the first eligible candidate in scorer order stands */ }
      evidence.top = chosen;
    }
  }
  return evidence;
}

/** The four derived sets, computed from the one snapshot. Undefined sets (scorer failed) are null. */
export function deriveSets(facts, evidence) {
  const confirmedExhausted = [...new Set(evidence.restrictions.map(r => r.provider))].sort();
  const ok = evidence.qualification.state === 'ok';
  const qualified = ok ? evidence.qualification.qualified.map(q => q.provider) : null;
  const alternative = new Set(evidence.qualification.alternativeProviders ?? []);
  const s5Excluded = ok && evidence.identity.state === 'linked' ? qualified.filter(p => evidence.identity.excludedProviders.includes(p) && !alternative.has(p)) : [];
  const eligible = ok ? qualified.filter(p => !s5Excluded.includes(p) && !confirmedExhausted.includes(p)) : null;
  return { qualified, s5Excluded, confirmedExhausted, eligible, scorerFailed: !ok };
}

// ---- The decision -----------------------------------------------------------------------------------------------------

/** Facts the decision derives for itself from the declared facts and the snapshot. */
export function deriveLaunchClass(facts, evidence) {
  const gentle = gentleActor(facts);
  const reviewName = typeof facts.agent === 'string' && facts.agent.startsWith('review-');
  const reviewOperation = evidence.roleFacts.independentReview || facts.task?.kind === 'review';
  const identity = evidence.identity.state;
  const admissionBound = Boolean(facts.task) && (identity === 'linked' || identity === 'task_unreadable') && (reviewName || reviewOperation);
  return { gentle, reviewName, reviewOperation, admissionBound, linkedReviewer: admissionBound && identity === 'linked', identity };
}

/**
 * The ordered matrix P3 to P17 (P17 sits after P12, before P13a, and also takes P7's place for a linked model outside the selected official team's pool;
 * P12u sits right before P12). P1 and P2 are channel rows: the core answers P1 as an envelope before this function runs,
 * and P2 exists only on the hook side. Returns the first matching row with the sets that decided it.
 */
export function decideLaunch(facts, evidence) {
  return enforceContainment(facts, evidence, pickRow(facts, evidence));
}

function pickRow(facts, evidence) {
  const cls = deriveLaunchClass(facts, evidence);
  const sets = deriveSets(facts, evidence);
  const original = facts.originalProvider;
  const exhausted = new Set(sets.confirmedExhausted);
  const originalExhausted = original ? exhausted.has(original) : exhausted.size > 0;
  const unreadable = evidence.exhaustion.state === 'unreadable';
  // S2 (M2 recovery): a LINKED launch of an official seat that carries a Claude Agent-tool model outside the seat's pool is governed by the seat, not refused for it. A Codex seat is
  // redirected to its bridge and a Claude seat to its own model (the redirect target is the route's pair, so the requested model never runs). Every other model (a non-Claude id), the
  // project team, an unlinked launch and the independence rows P8 to P12 behave exactly as before.
  // Only a launch the hook itself declared as Claude (it declares a model fact only for a Claude agent) can carry a Claude Agent-tool model: another original provider keeps the previous answer.
  const claudeAsk = facts.originalProvider === 'claude' && claudeAgentToolModel(facts.model);
  const outsidePool = facts.model !== null && evidence.qualification.state === 'ok' && !modelRepresentable(facts.model, evidence.qualification.poolModels);
  const seatGoverned = outsidePool && claudeAsk && evidence.qualification.officialTeam === true && cls.identity === 'linked';
  const unrepresentable = outsidePool && !seatGoverned;
  const pick = (id, extra = {}) => ({ row: id, ...MATRIX[id], cls, sets, ...extra });
  const requiredSet = sets.qualified ? sets.qualified.filter(p => !sets.s5Excluded.includes(p) && !exhausted.has(p)) : null;
  // The exact provider/model pair of the original must be the scored candidate of its provider: another model of the same provider qualifying does not make this one eligible.
  const pairQualified = facts.model === null || (evidence.qualification.qualified ?? []).some(q => q.provider === original && modelRepresentable(facts.model, [q.modelId]));
  const originalOutOfEligible = !sets.eligible || !original || !sets.eligible.includes(original) || !pairQualified;
  const originalS5 = original ? sets.s5Excluded.includes(original) : false;

  if (cls.gentle && originalExhausted) return pick('P3');
  if (cls.gentle && !cls.admissionBound) return pick('P4');
  if (cls.admissionBound && cls.identity === 'task_unreadable') return pick('P5');
  if (cls.linkedReviewer && unrepresentable) return pick('P6');
  // L13 item 3: with the official team selected, a linked launch asking for a model outside its pool has no authorized route in that team,
  // as team exec refuses it: P17, never a continuity keep. The project team, or no selection, keeps P7 exactly as before. A Claude Agent-tool model is not such a request (seatGoverned above).
  if (!cls.linkedReviewer && unrepresentable && !originalExhausted) return cls.identity === 'linked' && evidence.qualification.officialTeam === true ? pick('P17', { outsideOfficialPool: true }) : pick('P7');
  if (cls.linkedReviewer && unreadable && requiredSet && requiredSet.length > 0) return pick('P8');
  if (cls.linkedReviewer && sets.scorerFailed) return pick('P9');
  if (cls.linkedReviewer && (sets.qualified.every(p => sets.s5Excluded.includes(p)) || (cls.gentle && originalS5))) return pick('P10');
  if (cls.linkedReviewer && (sets.eligible.length === 0 || (cls.gentle && originalOutOfEligible))) return pick('P11');
  if (cls.linkedReviewer && cls.gentle) return pick('P12g');
  // MA30-A (L58): exactly the conditions of P12, and the routed target is the user's acknowledged manual seat with capability unverified.
  // A caller that did not declare P12u cannot apply it: for it the seat is not eligible for a linked review, which is the existing P9 answer
  // (the directive then reports a failed qualification with the reason capability_unverified), never a launch outside governance.
  // A seat that is not a review role of the approved team, resolved by the core, is refused the same way: never P12u, never P12's credit for an unverified model.
  if (cls.linkedReviewer && evidence.top?.unverifiedSeat === true) return facts.rows?.includes('P12u') && evidence.qualification.reviewRole === true ? pick('P12u') : pick('P9', { capabilityUnverified: true });
  if (cls.linkedReviewer) return pick('P12');
  // MA31: a task that requires governance is one with a linked identity (the identity every linked Reviewer denial P9 to P11 needs). A
  // non-Reviewer launch of it with no authorized route is denied, never kept: a keep would run it outside governance and unannounced.
  if (cls.identity === 'linked' && evidence.qualification.state === 'failed' && NO_ROUTE_REASONS.has(evidence.qualification.reason)) return pick('P17');
  // L1 (containment): a NATIVE Claude launch of a role whose permission is read-only or scratch-only is redirected, deterministically, to
  // kairo-claude, whose `kairo team exec` runs it under srt with deny-by-default writes. The transport is a function of the role's permission
  // and of the original provider alone (no inference), so it uses the P12u redirect shape: an operational row with no credit, whose target is
  // the same Claude pair the route already chose, carrying `containment`. It needs a caller that declared P12u (it must be able to apply a
  // wrapper), a route that resolved Claude for the role, and is independent of the exhaustion read (an unreadable marker source never drops
  // the restriction). Admission-bound launches decided above (P5 to P12g, P12u for an acknowledged seat) are untouched. This is the preferred route only:
  // L7's enforceContainment (decideLaunch) is the final invariant over whatever row this function picked.
  if (evidence.roleFacts.containment && original === 'claude' && facts.rows?.includes('P12u') && evidence.top?.provider === 'claude' && sets.eligible?.includes('claude')) {
    return pick('P12u', { containment: evidence.roleFacts.containment });
  }
  // A seat-governed launch asked for a model outside the seat's pool: it never ends as a keep (P13, P13a, P15). It is redirected to the route's own pair (P14) when an eligible target exists
  // and the exhaustion read is usable (P14 needs it), else it has no authorized route (P17): the requested model never runs unchanged.
  if (seatGoverned) return !unreadable && sets.eligible && sets.eligible.length > 0 ? pick('P14') : pick('P17', { outsideOfficialPool: true });
  if (unreadable && originalExhausted) return pick('P13a');
  if (unreadable) return pick('P13');
  if (sets.eligible && sets.eligible.length > 0) return pick('P14');
  if (!originalExhausted) return pick('P15');
  return pick('P16');
}

/**
 * L7 (F1): the one final invariant over the row the matrix picked, for a role whose permission requires containment (read-only or scratch-only).
 * A NATIVE Claude launch (the original provider is Claude) of it never ends as a keep: a keep runs it unsandboxed, whatever row produced it (P7 for a model
 * outside the pool, P13 with an unreadable exhaustion read, P15 continuity, a failed or unavailable qualification). It is denied with the existing P17
 * (NO_AUTHORIZED_ROUTE): no other model is substituted for convenience and nothing launches unsandboxed. A redirect that lands on Claude carries the containment
 * whatever row picked it (P12, P12u, P14), so it runs through the contained transport (kairo-claude, team exec under srt). A deny, a target on another
 * provider (the Codex path), a role without a containment, a gentle-ai actor (it has none) and a non-Claude original keep the decision they always had.
 */
function enforceContainment(facts, evidence, decision) {
  const containment = evidence.roleFacts.containment;
  // L15 (R2): an unknown containment (an unusable roles file and a role the registry does not carry) is treated as containment-requiring for a native Claude launch, but no containment word is known,
  // so a Claude launch of it can only be denied: never kept, never redirected natively.
  const unknown = evidence.roleFacts.containmentUnknown === true;
  if ((!containment && !unknown) || decision.action === 'deny') return decision;
  if (decision.action === 'redirect') {
    if (evidence.top?.provider !== 'claude' || decision.containment) return decision;
    return containment ? { ...decision, containment } : { row: 'P17', ...MATRIX.P17, cls: decision.cls, sets: decision.sets, noContainedRoute: true };
  }
  return facts.originalProvider === 'claude' ? { row: 'P17', ...MATRIX.P17, cls: decision.cls, sets: decision.sets, noContainedRoute: true } : decision;
}

// ---- Directive --------------------------------------------------------------------------------------------------------

const iso = ms => new Date(ms).toISOString();

/**
 * A closed kairo.launch-directive/v1 object. The stamps are set here, by the core, and by nothing else: projectKey (from the
 * resolved project root), sessionId and attemptId (echoed from the declared facts), protocolVersion, issuedAt and expiresAt.
 * A directive therefore names the one project, session and attempt it was issued for; the caller rejects any other.
 */
export function buildDirective(facts, evidence, decision) {
  const { cls, sets } = decision;
  const redirect = decision.action === 'redirect';
  // role: the role the core resolved for this launch. It travels with the launch to the transport wrapper, whose team exec decides again.
  const target = redirect && evidence.top ? { provider: evidence.top.provider, model: evidence.top.targetModel ?? evidence.top.modelId, agent: evidence.top.agent, effort: evidence.top.effort,
    ...(typeof evidence.qualification.role === 'string' && evidence.qualification.role ? { role: evidence.qualification.role } : {}),
    ...(decision.containment ? { containment: decision.containment } : {}),
    ...(evidence.top.agentRedirect ? { agentRedirect: evidence.top.agentRedirect } : {}) } : null;
  const handoverBlocked = facts.attemptKind === 'handover' && (cls.admissionBound || evidence.roleFacts.independentReview);
  const body = {
    schema: LAUNCH_DIRECTIVE_SCHEMA,
    row: decision.row,
    action: decision.action,
    ...(target ? { target } : {}),
    reasonCode: decision.reasonCode,
    identity: { state: cls.identity, taskId: evidence.identity.taskId, admissionBound: cls.admissionBound },
    qualification: decision.capabilityUnverified
      ? { state: 'scorer_failed', reason: 'capability_unverified', qualified: [], s5Excluded: [], eligible: [], candidates: [] }
      // L13 item 3: the requested model has no route in the selected official team, so this launch has no qualified candidate; the same shape every P17 carries (the hook's row rule requires it), as before T6 when the official team never qualified.
      : decision.noContainedRoute ? { state: 'scorer_failed', reason: CONTAINED_ROUTE_UNAVAILABLE, qualified: [], s5Excluded: [], eligible: [], candidates: [] }
      : decision.outsideOfficialPool ? { state: 'scorer_failed', qualified: [], s5Excluded: [], eligible: [], candidates: [] }
      : { state: evidence.qualification.state === 'ok' ? 'ok' : 'scorer_failed', qualified: sets.qualified ?? [], s5Excluded: sets.s5Excluded, eligible: sets.eligible ?? [],
      // The scored candidate of every qualified provider: the evidence a redirect target must match exactly (a consistency check, never a recalculation).
      candidates: evidence.qualification.state === 'ok' ? evidence.qualification.qualified.map(q => ({ provider: q.provider, model: q.targetModel ?? q.modelId ?? null, agent: q.agent ?? null, effort: q.effort ?? null,
        ...(q.unverifiedSeat ? { capability: 'unverified' } : {}) })) : [] },
    restrictions: { exhaustionRead: evidence.exhaustion.state, ignored: evidence.ignoredRestrictions, confirmed: evidence.restrictions.map(r => ({ provider: r.provider, source: r.source, verified: r.verified, expiresAt: r.expiresAt })) },
    credit: { selection: decision.credit, independence: decision.credit },
    routing: { ledger: decision.ledger, trace: decision.trace },
    traceClass: decision.trace,
    attempt: { kind: facts.attemptKind, replacementAllowed: !handoverBlocked },
    activation: { state: 'effective', protocolVersions: [...evidence.contract.activation.protocolVersions], consumers: [...evidence.contract.activation.consumers] },
  };
  const issuedAt = evidence.at;
  // role, originalProvider and model echo the declared facts too (MA1): they bind a reused directive to the launch it was decided for.
  const stamps = { projectKey: evidence.projectKey, sessionId: facts.sessionId, attemptId: facts.attemptId, protocolVersion: LAUNCH_DIRECTIVE_SCHEMA, issuedAt: iso(issuedAt), expiresAt: iso(issuedAt + DIRECTIVE_TTL_MS),
    role: facts.role ?? null, originalProvider: facts.originalProvider ?? null, model: facts.model ?? null };
  const id = createHash('sha256').update(JSON.stringify({ body, stamps })).digest('hex').slice(0, 24);
  return { ...body, id, stamps };
}

/**
 * The ONE binding rule for the stamps of a directive or envelope (S123, MA1b): issuedAt <= now && now < expiresAt && expiresAt - issuedAt <= DIRECTIVE_TTL_MS, with no clock tolerance (core and hook run on the same host). The hook carries a copy of this rule (hooks/launch-protocol.ts
 * bindingError, which also tracks single use and a session-bound project key) and a parity test pins the two verdicts to each other, so the
 * rules cannot evolve apart. Returns why the stamps do not belong to this launch, or undefined when they do.
 */
export function stampBindingError(stamps, { projectKey, sessionId = null, attemptId = null, now = Date.now() }) {
  if ((stamps?.sessionId ?? null) !== sessionId) return 'directive is for another session';
  if ((stamps?.attemptId ?? null) !== attemptId) return 'directive is for another attempt';
  if (typeof projectKey !== 'string' || !projectKey) return 'the project key is not known, so no directive can be bound to this project';
  if (stamps.projectKey !== projectKey) return 'directive is for another project';
  const issued = Date.parse(String(stamps.issuedAt)), expires = Date.parse(String(stamps.expiresAt));
  if (!Number.isFinite(issued) || !Number.isFinite(expires)) return 'directive has no usable stamps';
  if (expires - issued > DIRECTIVE_TTL_MS) return 'directive window is longer than the protocol allows';
  if (issued > now) return 'directive is issued in the future';
  if (expires <= now) return 'directive expired';
  return undefined;
}

const ACTIONS = ['redirect', 'keep', 'deny'];
const TOP_KEYS = ['schema', 'row', 'action', 'target', 'reasonCode', 'identity', 'qualification', 'restrictions', 'credit', 'routing', 'traceClass', 'attempt', 'activation', 'id', 'stamps'];
const IDENTITY_STATES = ['linked', 'task_unreadable', 'unlinked', 'none'];
const CREDITS = ['none', 'provisional'];
const isObject = v => v && typeof v === 'object' && !Array.isArray(v);
const strings = v => Array.isArray(v) && v.every(x => typeof x === 'string');
const subset = (a, b) => a.every(x => b.includes(x));

// The contained redirect (L1): Claude to Claude, the route's own qualified candidate, an eligible provider; never an unverified seat.
const containedRedirect = d => d.target?.provider === 'claude' && CONTAINMENT_MODES.includes(d.target.containment) && d.qualification.state === 'ok'
  && d.qualification.eligible.includes('claude') && d.qualification.candidates.some(c => c.provider === 'claude' && c.model === (d.target.model ?? null) && c.capability === undefined);

// Per-row invariants beyond the ledger, trace, credit and reason columns of MATRIX: what the snapshot must show for the row to exist.
const ROW_RULES = Object.freeze({
  P3: d => d.restrictions.confirmed.length > 0,
  P5: d => d.identity.state === 'task_unreadable' && d.identity.admissionBound,
  P6: d => d.identity.state === 'linked' && d.qualification.state === 'ok',
  P7: d => d.identity.state !== 'task_unreadable' && d.qualification.state === 'ok',
  P8: d => d.identity.state === 'linked' && d.restrictions.exhaustionRead === 'unreadable' && d.qualification.state === 'ok',
  P9: d => d.identity.state === 'linked' && d.qualification.state === 'scorer_failed',
  P10: d => d.identity.state === 'linked' && d.qualification.state === 'ok',
  P11: d => d.identity.state === 'linked' && d.qualification.state === 'ok',
  P12g: d => d.identity.state === 'linked' && d.identity.admissionBound && d.qualification.state === 'ok' && d.restrictions.exhaustionRead === 'ok' && d.qualification.eligible.length > 0,
  P12: d => d.identity.state === 'linked' && d.identity.admissionBound && d.qualification.state === 'ok' && d.restrictions.exhaustionRead === 'ok'
    && d.qualification.eligible.includes(d.target?.provider),
  P13a: d => d.restrictions.exhaustionRead === 'unreadable' && d.restrictions.confirmed.length > 0,
  P13: d => d.restrictions.exhaustionRead === 'unreadable',
  // L1: a target that names a containment is the contained Claude redirect (a read-only or scratch-only role, no admission binding, no unverified seat);
  // every other P12u is the acknowledged manual seat exactly as before.
  P12u: d => (d.target?.containment !== undefined && containedRedirect(d))
    || (d.identity.state === 'linked' && d.identity.admissionBound && d.qualification.state === 'ok' && d.restrictions.exhaustionRead === 'ok'
      && d.qualification.eligible.includes(d.target?.provider) && d.qualification.candidates.some(c => c.provider === d.target?.provider && c.model === (d.target?.model ?? null) && c.capability === 'unverified')),
  P14: d => d.qualification.state === 'ok' && d.restrictions.exhaustionRead === 'ok' && d.qualification.eligible.includes(d.target?.provider),
  // L7: P17 is also the deny of a contained role that has no verified contained route (any identity), so it needs no linked identity: it is a deny and only restricts.
  P17: d => !d.identity.admissionBound && d.qualification.state === 'scorer_failed',
});

/** Deep schema check plus the closed combination list and the per-row invariants. Returns { valid, errors }. */
export function validateLaunchDirective(value) {
  const errors = [];
  const fail = message => { errors.push(message); return false; };
  if (!isObject(value)) return { valid: false, errors: ['not an object'] };
  for (const key of Object.keys(value)) if (!TOP_KEYS.includes(key)) fail(`unknown key ${key}`);
  if (value.schema !== LAUNCH_DIRECTIVE_SCHEMA) fail('schema');
  const rule = MATRIX[value.row];
  if (!rule) fail('row');
  if (!ACTIONS.includes(value.action)) fail('action');
  if (!REASON_CODES.includes(value.reasonCode)) fail('reasonCode');
  if (rule) {
    if (value.action !== rule.action) fail('action does not match row');
    if (value.reasonCode !== rule.reasonCode) fail('reasonCode does not match row');
    if (value.routing?.ledger !== rule.ledger || value.routing?.trace !== rule.trace || value.traceClass !== rule.trace) fail('routing class does not match row');
    if (value.credit?.selection !== rule.credit || value.credit?.independence !== rule.credit) fail('credit does not match row');
  }
  const hasTarget = value.target !== undefined;
  if (hasTarget !== (value.action === 'redirect')) fail('target only on redirect');
  if (hasTarget && !(isObject(value.target) && token(value.target.provider, 40) && token(value.target.model ?? '', 160) && (value.target.role === undefined || token(value.target.role))
    && (value.target.containment === undefined || (CONTAINMENT_MODES.includes(value.target.containment) && value.target.provider === 'claude'))
    && (value.target.agentRedirect === undefined || validAgentRedirect(value.target.agentRedirect)))) fail('target shape');
  for (const key of ['identity', 'qualification', 'restrictions', 'credit', 'routing', 'attempt', 'activation', 'stamps']) if (!isObject(value[key])) fail(key);
  if (errors.length) return { valid: false, errors };
  const { identity, qualification, restrictions, attempt, activation } = value;
  if (!IDENTITY_STATES.includes(identity.state) || !(identity.taskId === null || token(identity.taskId, 128)) || typeof identity.admissionBound !== 'boolean') fail('identity');
  if (identity.state !== 'linked' && identity.taskId !== null) fail('identity task id without a linked identity');
  if (qualification.reason !== undefined && !QUALIFICATION_REASONS.includes(qualification.reason)) fail('qualification reason');
  // L11: the marker only describes the guard's own P17 (a deny); on any other row it would let a deny be applied out of order, so it is not a valid combination.
  if (qualification.reason === CONTAINED_ROUTE_UNAVAILABLE && (value.row !== 'P17' || value.action !== 'deny')) fail('qualification reason is only valid on the converted P17');
  if (!['ok', 'scorer_failed'].includes(qualification.state) || !Array.isArray(qualification.candidates) || !qualification.candidates.every(c => isObject(c) && token(c.provider, 40)) || !strings(qualification.qualified) || !strings(qualification.s5Excluded) || !strings(qualification.eligible)) fail('qualification');
  else {
    if (!subset(qualification.s5Excluded, qualification.qualified) || !subset(qualification.eligible, qualification.qualified)) fail('qualification sets are not subsets of qualified');
    if (qualification.eligible.some(p => qualification.s5Excluded.includes(p))) fail('eligible overlaps S5-excluded');
    if (qualification.state === 'scorer_failed' && (qualification.qualified.length || qualification.eligible.length)) fail('scorer_failed with candidates');
    if (qualification.candidates.map(c => c.provider).sort().join() !== [...qualification.qualified].sort().join()) fail('candidates are not the qualified providers');
    if (value.target && !qualification.candidates.some(c => c.provider === value.target.provider && c.model === (value.target.model ?? null) && (c.agent ?? null) === (value.target.agent ?? null) && (c.effort ?? null) === (value.target.effort ?? null))) fail('target does not match the directive\'s own candidate');
  }
  if (!['ok', 'unreadable'].includes(restrictions.exhaustionRead) || !Array.isArray(restrictions.confirmed) || !Array.isArray(restrictions.ignored)
    || !restrictions.confirmed.every(r => isObject(r) && token(r.provider, 40) && ['marker', 'cached', 'attempt'].includes(r.source) && typeof r.verified === 'boolean')
    || !restrictions.ignored.every(r => isObject(r) && token(r.provider, 40) && token(r.reason))) fail('restrictions');
  else if (qualification.eligible && restrictions.confirmed.some(r => qualification.eligible.includes(r.provider))) fail('eligible contains a confirmed-exhausted provider');
  if (!(isObject(value.credit) && CREDITS.includes(value.credit.selection) && CREDITS.includes(value.credit.independence))) fail('credit values');
  if (!(isObject(value.routing) && token(value.routing.ledger, 32) && token(value.routing.trace, 32))) fail('routing');
  if (!ATTEMPT_KINDS.includes(attempt.kind) || typeof attempt.replacementAllowed !== 'boolean') fail('attempt');
  if (activation.state !== 'effective' || !strings(activation.protocolVersions) || !activation.protocolVersions.includes(LAUNCH_DIRECTIVE_SCHEMA) || !strings(activation.consumers) || !activation.consumers.includes('hook')) fail('activation');
  const s = value.stamps;
  if (s.protocolVersion !== LAUNCH_DIRECTIVE_SCHEMA || !token(s.projectKey, 64) || !Number.isFinite(Date.parse(s.issuedAt)) || !Number.isFinite(Date.parse(s.expiresAt))
    || !(Date.parse(s.expiresAt) > Date.parse(s.issuedAt)) || !(s.sessionId === null || token(s.sessionId)) || !(s.attemptId === null || token(s.attemptId, 64))) fail('stamps');
  if (!token(value.id, 64)) fail('id');
  if (!errors.length && ROW_RULES[value.row] && !ROW_RULES[value.row](value)) fail(`row ${value.row} invariant does not hold`);
  return { valid: errors.length === 0, errors };
}

// ---- Negotiation and entry --------------------------------------------------------------------------------------------

const envelope = (state, detail = {}) => ({ schema: LAUNCH_ENVELOPE_SCHEMA, state, protocolVersion: null, ...detail });

/** The protocol versions a caller offers: a comma-separated string or an array. */
export const parseOfferedProtocols = offered => (Array.isArray(offered) ? offered : String(offered ?? '').split(',')).map(v => String(v).trim()).filter(Boolean);

/**
 * One call, one answer: a valid directive, or an explicit envelope (contract_inactive, contract_corrupt,
 * protocol_unsupported). contract_inactive comes only from here and only from a valid disabled/absent/not-effective
 * contract; a corrupt file is never inactive. Throws a typed error for an invalid request (never a permission).
 */
export async function decideLaunchDirective({ offered, rawFacts, cwd, homeDir, projectRoot, now, activeHost, scorer, snapshotReader, readers }) {
  const versions = parseOfferedProtocols(offered);
  if (!versions.includes(LAUNCH_DIRECTIVE_SCHEMA)) return envelope('protocol_unsupported', { supported: [...SUPPORTED_PROTOCOLS], offered: versions });
  const parsed = parseLaunchFacts(rawFacts);
  if (!parsed.ok) throw Object.assign(new Error(parsed.error), { code: 'invalid_launch_facts' });
  const evidence = await collectLaunchEvidence({ facts: parsed.facts, cwd, homeDir, projectRoot, now, activeHost, scorer, snapshotReader, readers });
  const contract = evidence.contract, activation = evidence.contract.activation;
  // Envelopes echo the declared session and attempt, so an envelope answering another execution is recognizable too.
  const bound = { sessionId: parsed.facts.sessionId, attemptId: parsed.facts.attemptId };
  if (contract.state === 'invalid') return envelope('contract_corrupt', { protocolVersion: LAUNCH_DIRECTIVE_SCHEMA, detail: contract.reason, ...bound });
  if (contract.state !== 'active') return envelope('contract_inactive', { protocolVersion: LAUNCH_DIRECTIVE_SCHEMA, detail: contract.reason, ...bound });
  if (!activation?.protocolVersions?.includes(LAUNCH_DIRECTIVE_SCHEMA) || !activation.consumers?.includes('hook')) {
    return envelope('contract_inactive', { protocolVersion: LAUNCH_DIRECTIVE_SCHEMA, detail: 'configured_not_effective', pendingConsumers: pendingConsumers(activation), ...bound });
  }
  const directive = buildDirective(parsed.facts, evidence, decideLaunch(parsed.facts, evidence));
  const check = validateLaunchDirective(directive);
  // A directive that fails the core's own schema is never sent: the caller sees a typed error and treats it as no directive.
  if (!check.valid) throw Object.assign(new Error(`internal directive invalid: ${check.errors.join(', ')}`), { code: 'directive_invalid' });
  return directive;
}

// ---- Negotiated admission status ---------------------------------------------------------------------------------------

export const ADMISSION_STATE_SCHEMA = 'kairo.admission-state/v1';

/**
 * kairo team admission status --json --launch-protocol V: the same single contract read as the decision, reported with the
 * activation record, so a launch point can tell an effective contract from a configured one without reading the file itself
 * (it cannot derive the project key). Read-only. The plain `team admission status` output is unchanged and never shows the record.
 * effective is true only for a valid enabled file whose record lists the offered protocol and the hook.
 */
export async function runLaunchAdmissionStatusCli(options, deps = {}) {
  const log = deps.log ?? console.log, error = deps.error ?? console.error;
  try {
    const versions = parseOfferedProtocols(options.launchProtocol);
    if (!versions.includes(LAUNCH_DIRECTIVE_SCHEMA)) throw new Error(`Unsupported launch protocol. Supported: ${SUPPORTED_PROTOCOLS.join(', ')}.`);
    const projectRoot = await (deps.resolveRoot ?? resolveProjectRoot)(options.cwd);
    const homeDir = deps.homeDir ?? resolveHomeDir();
    const { contract, activation } = await readAdmissionContractWithActivation(homeDir, projectRoot);
    const effective = contract.state === 'active' && Boolean(activation?.protocolVersions?.includes(LAUNCH_DIRECTIVE_SCHEMA) && activation.consumers?.includes('hook'));
    const answer = { schema: ADMISSION_STATE_SCHEMA, action: 'status', state: contract.state, reason: contract.reason, effective, protocolVersion: LAUNCH_DIRECTIVE_SCHEMA, projectKey: projectKeyForPath(projectRoot),
      activation: activation ? { protocolVersions: [...activation.protocolVersions], consumers: [...activation.consumers] } : null, path: admissionContractPath(homeDir, projectRoot) };
    log(JSON.stringify(answer));
    return answer;
  } catch (failure) {
    error(failure.message);
    process.exitCode = 1;
    return null;
  }
}
