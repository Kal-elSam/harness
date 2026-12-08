import { providerPriceTiers } from '../intelligence/price-tier.js';
import { redactText, redactString } from '../runtime/run-redact.js';
import { implicitRoleRisks } from '../intelligence/role-registry.js';
import { SUBSTITUTION_RULE, SUBSTITUTION_RULES } from './approval-authority.js';

// kairo.route-substitution/v1: the one structured record for every per-task replacement of the approved model, and the
// decision class every route carries. Pure and additive: it reads a finished route and the router's trace, and it never
// changes which model runs.
//
// Three decision classes are kept apart:
//   approved_composition                    the route uses the model the approved team names.
//   task_dynamic_selection                  Kairo replaced the model for this task alone, inside an approved policy.
//   structural_change_requires_reapproval   the approved model was lost for good; nothing is substituted until reapproval.
// A per-task replacement never changes the approved team: `scope.persisted` is always false. Every replacement records the approved
// model, the selected model, the cause, the enabling policy and the temporal scope; one that cannot satisfy the contract is a
// blocking state with an explicit reason and remedy, never an invented exception.

export const ROUTE_SUBSTITUTION_SCHEMA = 'kairo.route-substitution/v1';
export const ROUTE_SUBSTITUTION_CAUSES = Object.freeze(['independent_review', 'tier_band', 'distribution_rotation', 'availability_fallback', 'quota_reroute', 'admission', 'quota_phase', 'manual_pick', 'model_cap',
  'generation_succession', 'assignment_hysteresis', 'policy_substitution']);
export const DECISION_CLASS = Object.freeze({
  APPROVED: 'approved_composition',
  TASK_DYNAMIC: 'task_dynamic_selection',
  STRUCTURAL: 'structural_change_requires_reapproval'
});

const POLICIES = Object.freeze({
  independent_review: { id: 'independent-review-contract', summary: 'A Reviewer is moved off a provider that wrote for the task (the per-task exclusion) or, with the contract inactive, off a Builder provider (the team-wide veto), onto a candidate that passed the router\'s eligibility gates. The task-level guarantee (taskIndependent) needs recorded task authors and no overlap with the selected provider; independence from the team Builder (teamIndependent) is a separate, weaker fact.' },
  tier_band: { id: 'tier-band-efficiency', summary: "A model outside the role's supplied band yields, for this task only, to an eligible peer inside it; the quality structure states whether the router itself scored the peer." },
  distribution_rotation: { id: 'capacity-rotation', summary: 'Per-task capacity rotation shares tasks among eligible peers in proportion to remaining quota; it never leaves the approved policy.' },
  availability_fallback: { id: 'availability-fallback', summary: 'When the approved model cannot run now, an entitled, executable alternative serves this task; the approved team is unchanged.' },
  quota_reroute: { id: 'quota-reroute', summary: 'When quota pressure or exhaustion blocks the approved provider, an entitled, executable alternative serves this task; the approved team is unchanged.' },
  admission: { id: 'task-admission', summary: 'Task admission funds this delegation on an admitted candidate; the approved team is unchanged.' },
  quota_phase: { id: 'quota-phase-plan', summary: "The approved strategy's current quota phase plans a different model for this role; the phase model serves this task while it is admitted, entitled and executable. The approved team is unchanged." },
  model_cap: { id: 'task-model-cap', summary: 'The approved model already holds two other roles in this task (the hard limit of two roles per model, by F7 identity), so an eligible model with room serves this role for this task; the approved team is unchanged. With no model that has room the route blocks with model_cap_reached and a remedy.' },
  manual_pick: { id: 'manual-pick', summary: 'A manual host pick pins this role to the picked model for this task while it is eligible and admissible; the approved team is unchanged.' },
  // Stage 02 S4: compatible substitutions inside the approved policy (same role, scope, permissions and policies) need no per-model approval.
  generation_succession: { id: 'generation-succession', summary: "The approved model is superseded by an accessible newer generation; an eligible model that qualifies for the role with its own evidence (never the predecessor's) serves this task inside the approved policy: same role, scope, permissions and policies. The approved team is unchanged." },
  // Stage 03A S25: rule 1 of the shared approval authority (approval-authority.js) for a lasting loss (access, qualification).
  policy_substitution: { id: 'policy-substitution', summary: 'The approved model lost its access or its qualification for the role; an eligible alternative that qualifies for the role with its own evidence inside the approved policy (an authorized provider) serves this task, automatically and recorded, without reapproval. The approved team is unchanged.' },
  assignment_hysteresis: { id: 'assignment-hysteresis', summary: 'The role keeps its current valid assignment against an equivalent peer in the same price band (decision stability): a small quota or benchmark variation is no sufficient reason to change. The approved team is unchanged.' }
});
export const ROUTE_SUBSTITUTION_POLICY_IDS = Object.freeze(Object.values(POLICIES).map(policy => policy.id));
/** Every reasonCode a record may carry: the router's rejection codes and the mechanisms' own codes. Anything else is `unrecognized`. */
export const ROUTE_SUBSTITUTION_REASON_CODES = Object.freeze([
  'independence_veto', 'independence_excluded', 'outside_band', 'provider_unity_veto', 'capability_unverified', 'not_in_qualified_set', 'not_entitled',
  'entitlement_temporary', 'entitlement_unverified', 'not_automatic', 'provider_ineligible', 'quota_exhausted', 'quota_not_admitted',
  'outside_pool_band', 'capacity_rotation', 'approved_unavailable', 'quota_pressure', 'task_admission', 'quota_phase', 'manual_pick', 'model_cap',
  'generation_superseded', 'assignment_kept', 'self_review', 'independence_required', 'authors_incomplete', 'author_required', 'material_change', 'qualification_lost', 'billing_blocked',
  // 03B: a seat whose qualification is unknown, and a provider outside teamProviders, are recorded causes of a substitution.
  'qualification_unknown', 'provider_not_in_team'
]);
const UNRECOGNIZED = 'unrecognized';
const REASON_CODE_SET = new Set(ROUTE_SUBSTITUTION_REASON_CODES);
const POLICY_ID_SET = new Set(ROUTE_SUBSTITUTION_POLICY_IDS);

// An approved-model rejection code decides which cause an admission replacement really is.
const QUOTA_CODES = new Set(['quota_exhausted', 'quota_not_admitted']);
const AVAILABILITY_CODES = new Set(['provider_ineligible', 'entitlement_temporary']);

// Task-level independence (the owner's per-task contract). Three layers are kept apart and never merged into one boolean:
//   1. authorship independence (`taskIndependent`, `independenceBasis`, `independenceStatus`)
//        taskIndependent  true  the effective task authors are recorded and none shares the Reviewer's provider;
//                         false the Reviewer's provider is among them; null the authors are unknown or only partly identified.
//        independenceStatus is `verified` only with recorded authors, no overlap and a Reviewer the router does not know to be unqualified.
//   2. team independence (`teamIndependent`): the Reviewer's provider differs from every Builder provider of the team (null: none known).
//   3. certification (`certification.certified`): verified authorship AND a QUALIFIED aptitude AND a confirmed identity. A route establishes
//      neither of the last two for a replacement today, so a production route is never certified; the legacy `independent` field equals it.
export const INDEPENDENCE_STATUSES = Object.freeze(['verified', 'unverified', 'violated']);
export const INDEPENDENCE_BASES = Object.freeze(['task_authors_recorded', 'task_authors_incomplete', 'task_authors_unknown', 'reviewer_not_qualified', 'no_independence_input']);
export const CERTIFICATION_BASES = Object.freeze(['authorship_aptitude_identity_verified', 'authorship_not_verified', 'aptitude_unevaluated', 'aptitude_pending', 'aptitude_not_qualified', 'identity_unevaluated', 'identity_failed', 'qualification_not_established']);
const CERTIFIED_BASIS = 'authorship_aptitude_identity_verified';
const UNQUALIFIED_APTITUDE = new Set(['PENDING', 'NOT_QUALIFIED']);

/** The number of writers whose provider was not identified: a finite number, or a numeric string; anything else counts as none (the callers pass Number.isFinite numbers). */
export function unknownWriterCount(value) {
  const number = typeof value === 'string' && value.trim() ? Number(value) : value;
  return typeof number === 'number' && Number.isFinite(number) && number > 0 ? Math.floor(number) : 0;
}
const providers = list => (Array.isArray(list) ? list : []).filter(value => typeof value === 'string' && value.trim());

// What the route itself says about the selected Reviewer's qualification. The identity gate is never evaluated by a route (it is confirmed per
// launch), so its absence is reported as `unevaluated` and is never an approval; an explicit failure is `failed`.
function qualificationOf(route, quality) {
  const aptitude = route.eligibility?.aptitudeQualified?.state;
  const identityOk = route.eligibility?.executionEligible?.gates?.identity?.ok;
  const aptitudeState = typeof aptitude === 'string' ? aptitude : 'none';
  const identity = identityOk === false ? 'failed' : identityOk === true ? 'confirmed' : 'unevaluated';
  // A caller-supplied pool member counts as qualified because the caller owns its pool (`qualification.basis` keeps saying so); a model the router neither scored nor received
  // from the caller, an explicit PENDING or NOT_QUALIFIED aptitude and a failed identity gate never count.
  const established = quality.basis !== 'not_checked' && !UNQUALIFIED_APTITUDE.has(aptitudeState) && identity !== 'failed';
  return { basis: quality.basis, aptitude: aptitudeState, identity, established };
}

// Certified only when the authorship is verified, the aptitude is QUALIFIED and the identity is confirmed; otherwise the first missing layer is named.
function certificationOf(block, qualification) {
  const missing = basis => ({ certified: false, certificationBasis: basis });
  if (block.independenceStatus !== 'verified' && block.independenceBasis !== 'reviewer_not_qualified') return missing('authorship_not_verified');
  if (qualification.aptitude === 'PENDING') return missing('aptitude_pending');
  if (qualification.aptitude === 'NOT_QUALIFIED') return missing('aptitude_not_qualified');
  if (qualification.aptitude !== 'QUALIFIED') return missing('aptitude_unevaluated');
  if (qualification.identity === 'failed') return missing('identity_failed');
  if (qualification.identity !== 'confirmed') return missing('identity_unevaluated');
  if (block.independenceStatus !== 'verified') return missing('qualification_not_established');
  return { certified: true, certificationBasis: CERTIFIED_BASIS };
}

function independenceOf(selected, seen, route, quality) {
  const qualification = qualificationOf(route, quality);
  const { established, ...qualificationRow } = qualification;
  const finish = block => ({ block: { ...block, certification: certificationOf(block, qualification) }, qualification: qualificationRow });
  if (!seen) return finish({ taskIndependent: null, teamIndependent: null, independenceBasis: 'no_independence_input', independenceStatus: 'unverified' });
  // Only real provider ids count as authors or Builders: null, empty and non-string entries are not evidence.
  const authors = providers(seen.excludedProviders), builders = providers(seen.builderProviders);
  const incomplete = unknownWriterCount(seen.unknownAuthorWriters) > 0;
  const overlap = authors.includes(selected.adapterId);
  const taskIndependent = overlap ? false : authors.length > 0 && !incomplete ? true : null;
  const teamIndependent = builders.length ? !builders.includes(selected.adapterId) : null;
  const recorded = authors.length > 0;
  let independenceBasis = overlap || (recorded && !incomplete) ? 'task_authors_recorded' : recorded || incomplete ? 'task_authors_incomplete' : 'task_authors_unknown';
  let independenceStatus = overlap ? 'violated' : taskIndependent === true ? 'verified' : 'unverified';
  if (independenceStatus === 'verified' && !established) { independenceStatus = 'unverified'; independenceBasis = 'reviewer_not_qualified'; }
  return finish({ taskIndependent, teamIndependent, independenceBasis, independenceStatus });
}

const ref = model => ({ provider: model.adapterId ?? model.provider, modelId: model.modelId });
const keyOf = model => `${model.adapterId ?? model.provider}/${model.modelId}`;
const quotaOf = capacity => capacity && typeof capacity === 'object' ? {
  quotaRemainingPercent: Number.isFinite(capacity.quotaRemainingPercent) ? capacity.quotaRemainingPercent : null,
  quotaWindows: Array.isArray(capacity.quotaWindows) ? capacity.quotaWindows.filter(Boolean).map(w => ({ kind: w.kind ?? null, remainingPercent: Number.isFinite(w.remainingPercent) ? w.remainingPercent : null, resetsAt: w.resetsAtIso ?? w.resetsAt ?? null })) : []
} : null;

// The mechanism that produced the final pick, ignoring independence.
function mechanismOf(route, { approvedCode }) {
  const source = route.assignmentSource;
  if (source === 'tier-band') return 'tier_band';
  if (source === 'independent-review') return 'independent_review';
  if (source === 'distribution') return route.rerouted ? 'quota_reroute' : 'distribution_rotation';
  if (source === 'availability-fallback') return 'availability_fallback';
  if (source === 'quota-reroute') return 'quota_reroute';
  if (source === 'phase') return 'quota_phase';
  if (source === 'manual') return 'manual_pick';
  if (source === 'generation-succession') return 'generation_succession';
  if (source === 'hysteresis') return 'assignment_hysteresis';
  if (source === 'policy-substitution') return 'policy_substitution';
  if (source === 'admission') return QUOTA_CODES.has(approvedCode) ? 'quota_reroute' : AVAILABILITY_CODES.has(approvedCode) ? 'availability_fallback' : 'admission';
  return null;
}

// The cause is the reason the approved model could not serve this task. When an independence rule removed the approved model, that is the
// cause, whatever mechanism then picked among the independent candidates (a band yield, a rotation, admission): the mechanism is recorded
// next to it as `also`.
function causeOf(route, { trace, approvedCode }) {
  const mechanism = mechanismOf(route, { approvedCode });
  if (!mechanism) return { cause: null, also: [] };
  // A superseded seat replaced by a successor with its own evidence: that is why the approved model could not serve, whichever mechanism
  // (admission, rotation, a reroute) then picked among the successors with evidence.
  if (trace.succession && mechanism !== 'manual_pick') return { cause: 'generation_succession', also: mechanism === 'generation_succession' ? [] : [mechanism] };
  // A lasting loss substituted inside the approved policy (stage 03A, rule 1): that is the cause, whichever mechanism then picked.
  if (trace.policySubstitution && mechanism !== 'manual_pick') return { cause: 'policy_substitution', also: mechanism === 'policy_substitution' ? [] : [mechanism] };
  const independenceMoved = trace.substitutionCause === 'independent_review' && ['independence_excluded', 'independence_veto'].includes(approvedCode);
  if (['tier-band', 'independent-review'].includes(route.assignmentSource) && trace.substitutionCause) return { cause: trace.substitutionCause, also: trace.bandYield ? ['tier_band'] : [] };
  if (independenceMoved && ['distribution_rotation', 'admission', 'tier_band'].includes(mechanism)) return { cause: 'independent_review', also: [mechanism] };
  // The approved model is full in this task (two other roles hold it): that is why it could not serve, whichever mechanism then picked.
  if (approvedCode === 'model_cap' && mechanism !== 'manual_pick') return { cause: 'model_cap', also: mechanism === 'tier_band' ? [] : [mechanism] };
  return { cause: mechanism, also: [] };
}

function reasonCodeOf(cause, { approvedCode, trace }) {
  if (cause === 'independent_review') return ['independence_veto', 'independence_excluded', 'self_review', 'independence_required', 'authors_incomplete', 'author_required'].includes(approvedCode) ? approvedCode : 'independence_veto';
  if (cause === 'tier_band') return approvedCode ?? 'outside_pool_band';
  if (cause === 'distribution_rotation') return 'capacity_rotation';
  if (cause === 'availability_fallback') return trace.fallbackReason?.code ?? approvedCode ?? 'approved_unavailable';
  if (cause === 'quota_reroute') return QUOTA_CODES.has(approvedCode) ? approvedCode : 'quota_pressure';
  if (cause === 'quota_phase' || cause === 'manual_pick' || cause === 'model_cap') return cause;
  if (cause === 'generation_succession') return 'generation_superseded';
  if (cause === 'assignment_hysteresis') return 'assignment_kept';
  if (cause === 'policy_substitution') return trace.policySubstitution?.lossCode ?? approvedCode ?? 'approved_unavailable';
  return approvedCode ?? 'task_admission';
}

// What the router itself established about the quality of the replacement. `met` is true only when the replacement passed the router's
// scorer (the qualified set it computes); a member taken from a caller-supplied pool, fallback or manual pick without that check is
// asserted by the caller and unknown to the router (met null).
function qualityOf(selected, trace) {
  const id = keyOf(selected);
  if (trace.routerQualified?.has?.(id)) return { basis: 'router_scored_qualified', met: true };
  if (trace.callerSupplied?.has?.(id)) return { basis: 'caller_pool_qualified', met: null };
  return { basis: 'not_checked', met: null };
}

function evidenceOf(cause, route, { approved, approvedCode, trace, providerCapacity, priceCatalog, also = [] }) {
  const selected = route.model;
  const providers = [...new Set([approved.adapterId, selected.adapterId])];
  const quota = { kind: 'quota_windows', providers: Object.fromEntries(providers.map(provider => [provider, quotaOf(providerCapacity?.[provider])])) };
  const evidence = [];
  if (cause === 'independent_review') {
    // Independence is computed from the real Builder providers and the recorded task authors, never asserted.
    const seen = trace.independenceEvidence;
    const { block, qualification } = independenceOf(selected, seen, route, qualityOf(selected, trace));
    evidence.push({ kind: 'builder_providers', providers: seen?.builderProviders ?? [], excludedProviders: seen?.excludedProviders ?? [], mode: seen?.mode ?? null });
    // `independent`, `independentOfTaskAuthors` and `outsideBuilderProviders` are legacy fields kept for current consumers: they are derived
    // from the task-level fields and claim nothing more than those prove. `independent` is the certification (verified authorship, QUALIFIED aptitude
    // and confirmed identity), so it is false while aptitude or identity is unevaluated; it never implies team independence.
    const independent = block.certification.certified;
    const notes = [];
    if (block.independenceStatus === 'violated') notes.push('The selected provider wrote for this task.');
    else if (block.independenceBasis === 'reviewer_not_qualified') notes.push('The selected Reviewer is not established as qualified (aptitude pending or not qualified, or identity failed): no independent review is certified.');
    else if (block.independenceStatus === 'unverified') notes.push('Task authors are not recorded or only partly identified: independence is unverified and no independent review is certified.');
    else if (block.teamIndependent === false) notes.push('The selected provider shares a provider with a team Builder that did not write for this task: it is task-independent (verified) but not team-independent; the per-task contract allows it.');
    if (block.independenceStatus === 'verified' && !block.certification.certified) notes.push(`Authorship is verified but the review is not certified (${block.certification.certificationBasis}): aptitude and identity are not both established by this route.`);
    const note = notes.join(' ') || null;
    evidence.push({ kind: 'review_contract', independent, ...block, outsideBuilderProviders: block.teamIndependent, independentOfTaskAuthors: block.taskIndependent, eligible: true, qualification, ...(note ? { note } : {}) });
  } else if (cause === 'model_cap') {
    evidence.push({ kind: 'model_cap', limit: trace.modelCap?.limit ?? null, fullModel: ref(approved), holders: trace.modelCap?.holders ?? [] });
  } else if (cause === 'tier_band') {
    const tiers = providerPriceTiers(priceCatalog ?? []);
    evidence.push({ kind: 'price_band', approved: tiers.get(keyOf(approved)) ?? null, selected: tiers.get(keyOf(selected)) ?? null });
  } else if (cause === 'quota_phase') {
    evidence.push({ kind: 'phase_plan', planned: ref(selected), startsAt: trace.phaseWindow?.startsAt ?? null, endsAt: trace.phaseWindow?.endsAt ?? null });
    evidence.push(quota);
  } else if (cause === 'generation_succession') {
    evidence.push({ kind: 'generation_succession', superseded: ref(approved), detail: trace.succession?.detail ?? null, supersession: trace.succession?.supersession ?? null });
  } else if (cause === 'policy_substitution') {
    const loss = trace.policySubstitution ?? {};
    evidence.push({ kind: 'policy_substitution', rule: loss.rule ?? null, lossCode: loss.lossCode ?? approvedCode ?? null, lossDetail: loss.lossDetail ?? null });
  } else if (cause === 'assignment_hysteresis') {
    const kept = trace.hysteresis ?? {};
    evidence.push({ kind: 'hysteresis', policy: ASSIGNMENT_HYSTERESIS.equivalence, current: ref(selected), reevaluated: kept.reevaluated ? ref(kept.reevaluated) : null,
      band: kept.band ?? null, lastAssignedAt: kept.at ?? null });
  } else if (cause === 'manual_pick') {
    evidence.push({ kind: 'manual_pick', source: 'host_pick', pick: ref(selected) });
  } else if (cause === 'distribution_rotation') {
    const distribution = trace.distribution ?? {};
    evidence.push({ kind: 'rotation_candidates', policy: 'capacity', candidates: Object.keys(distribution.targets ?? {}), chosen: distribution.chosen ?? keyOf(selected), excludedForPressure: distribution.excludedForPressure ?? [] });
    evidence.push(quota);
  } else if (cause === 'availability_fallback') {
    const reason = trace.fallbackReason;
    evidence.push({ kind: 'approved_unavailable', code: reason?.code ?? approvedCode ?? null, detail: reason?.detail ?? trace.rejections?.get?.(keyOf(approved))?.detail ?? null });
  } else {
    evidence.push(quota);
  }
  if (also.length) evidence.push({ kind: 'also_applied', causes: also });
  if (trace.admission && route.assignmentSource === 'admission') evidence.push({ kind: 'admission', decision: trace.admission.decision, waitUntil: trace.admission.waitUntil ?? null });
  return evidence;
}

/**
 * @param {object} route A finished route result.
 * @param {{approvedModel?: object|null, trace?: object, providerCapacity?: object, priceCatalog?: object[]}} context
 * @returns {object} The route plus `decisionClass` and, for a per-task replacement, `substitution`. Routes without an approved seat are returned as they are.
 */
export function withRouteSubstitution(route, { approvedModel = null, trace = {}, providerCapacity = {}, priceCatalog = [] } = {}) {
  if (!approvedModel || !route || typeof route !== 'object') return route;
  if (route.decision === 'WAIT_FOR_PROJECT_TEAM') {
    return route.reapprovalRequired === true && route.blockedReason ? { ...route, decisionClass: DECISION_CLASS.STRUCTURAL } : route;
  }
  if (!route.model) return route;
  if (keyOf(route.model) === keyOf(approvedModel)) return { ...route, decisionClass: DECISION_CLASS.APPROVED };
  const approvedCode = trace.rejections?.get?.(keyOf(approvedModel))?.reasonCode ?? null;
  const { cause, also } = causeOf(route, { trace, approvedCode });
  if (!cause) return route;
  const retryAfterMs = cause === 'availability_fallback' && Number.isFinite(trace.fallbackReason?.retryAfterMs) ? trace.fallbackReason.retryAfterMs : null;
  const reasonCode = reasonCodeOf(cause, { approvedCode, trace });
  // 03B rule 10: a persistent substitution (a recorded policy substitution or a generation succession) names the rule of the shared authority that allowed it, next to
  // its cause and the seat it leaves (approvedModel) and takes (selectedModel).
  const rule = cause === 'policy_substitution' ? trace.policySubstitution?.rule ?? null : cause === 'generation_succession' ? SUBSTITUTION_RULE.INSIDE_POLICY : null;
  const substitution = {
    schema: ROUTE_SUBSTITUTION_SCHEMA,
    approvedModel: ref(approvedModel), selectedModel: ref(route.model),
    cause, class: 'task_dynamic',
    ...(rule ? { rule } : {}),
    enablingPolicy: { ...POLICIES[cause] },
    quality: qualityOf(route.model, trace),
    scope: { kind: 'this_task', persisted: false, ...(retryAfterMs != null ? { retryAfterMs } : {}) },
    reasonCode: REASON_CODE_SET.has(reasonCode) ? reasonCode : UNRECOGNIZED,
    evidence: evidenceOf(cause, route, { approved: approvedModel, approvedCode, trace, providerCapacity, priceCatalog, also })
  };
  // The task-level independence block travels with the record itself (it is what a trace row and a launch record persist).
  if (cause === 'independent_review') {
    const contract = substitution.evidence.find(row => row.kind === 'review_contract');
    if (contract) substitution.independence = { taskIndependent: contract.taskIndependent, teamIndependent: contract.teamIndependent, independenceBasis: contract.independenceBasis, independenceStatus: contract.independenceStatus, certification: { ...contract.certification } };
  }
  return { ...route, decisionClass: DECISION_CLASS.TASK_DYNAMIC, substitution };
}

/**
 * Stage 02 S4, decision stability (hysteresis). Owner sources, verbatim: "Una pequeña variación de benchmark o cuota no debería provocar que
 * Kairo sustituya continuamente los recursos." "Aplicaría histéresis: conservar una asignación válida mientras no aparezca una razón suficiente
 * para cambiarla." (OD-KAIRO ADAPTIVE_TEAM_LIFECYCLE) and "peers inside a price band are equivalent" (Engram #6340).
 * - The current assignment of a role is its most recent accepted launch inside `windowMs` (the run-history window of capacity distribution).
 * - It is kept while it stays valid (every gate of the route: band, generation, independence, access, entitlement, quota and admission) and
 *   is in the same price band as the model the re-evaluation picked: peers inside a band are equivalent, so no numeric margin is invented.
 * - Sufficient reasons to move: the current assignment is no longer viable, or it sits in another price band than the re-evaluated pick.
 * - Scope: routes without capacity rotation. Per-task capacity rotation (distribution) keeps its own approved policy; whether hysteresis
 *   should also damp rotation is an open owner question (odd/tasks/runtime-stage-02.md L6).
 */
export const ASSIGNMENT_HYSTERESIS = Object.freeze({
  equivalence: 'same_price_band',
  // D1 (2026-12-07): hysteresis never keeps a demonstrably inefficient assignment: a held utility that trails the re-evaluated pick by
  // more than the role's near-equivalence band is also a sufficient reason.
  sufficientReasons: Object.freeze(['assignment_not_viable', 'different_price_band', 'utility_beyond_near_equivalence_band']),
  scope: 'routes_without_capacity_rotation',
  windowMs: 7 * 24 * 60 * 60 * 1000
});

/**
 * Stage 02 S4, review independence as a policy with three levels (owner, 2026-11-30: "No apruebo una degradación automática de la
 * independencia para todos los escenarios." "Las revisiones críticas que exijan otro proveedor permanecen pendientes si no existe una
 * alternativa válida."):
 *   preferred     the reviewer's provider differs from every author provider (another provider, another model);
 *   alternative   same provider as an author, different model; accepted only where the approved policy allows it and the task risk does not
 *                 require another provider;
 *   insufficient  the reviewer is a model that wrote the work; never accepted.
 * Independent context is a property of the launch (every delegated reviewer starts in its own context), not of this classification.
 */
export const INDEPENDENCE_LEVELS = Object.freeze(['preferred', 'alternative', 'insufficient']);
/** Task risks whose review always requires another provider: the alternative level is never accepted for them. */
export const CROSS_PROVIDER_REVIEW_RISKS = Object.freeze(['security', 'authorization', 'concurrency']);

/**
 * 03A L3. The review risks that apply: the role's implicit risks (declared in the role registry) plus the caller's. The caller can add
 * risks and can never remove an implicit one.
 * @returns {string[]}
 */
export function effectiveReviewRisks({ role, risks } = {}) {
  const given = (Array.isArray(risks) ? risks : []).filter(risk => typeof risk === 'string' && risk);
  return [...new Set([...implicitRoleRisks(role), ...given])];
}

const refOf = value => value && typeof value === 'object' ? { provider: value.provider ?? value.adapterId ?? null, modelId: value.modelId ?? null } : null;
// 03A L3: an author is every model its execution may have run: the model id of the row, the requested, the reported and the confirmed served one.
// Matching any of them makes the reviewer the author; a legacy `{provider, modelId}` row has just the first.
const authorRef = value => {
  const base = refOf(value);
  if (!base) return null;
  const ids = [value.modelId, value.requestedModelId, value.reportedModelId, value.servedModelId].filter(id => typeof id === 'string' && id);
  return { ...base, modelId: base.modelId ?? ids[0] ?? null, modelIds: new Set(ids) };
};
const authorRefs = authors => (Array.isArray(authors) ? authors : []).map(authorRef).filter(author => typeof author?.provider === 'string' && author.provider);

/**
 * The independence level of `reviewer` against the authors of the work (`{provider, modelId}` or router rows; an author without a model id
 * counts by provider only). Null when no author is recorded: no level is claimed without evidence.
 * @returns {'preferred'|'alternative'|'insufficient'|null}
 */
export function reviewIndependenceLevel({ reviewer, authors } = {}) {
  const self = refOf(reviewer), known = authorRefs(authors);
  if (!self?.provider || !known.length) return null;
  if (known.some(author => author.provider === self.provider && self.modelId && author.modelIds.has(self.modelId))) return 'insufficient';
  return known.some(author => author.provider === self.provider) ? 'alternative' : 'preferred';
}

/**
 * Accept or refuse `reviewer` for a review of the authors' work. `risks` are the task's risk classes; `alternativeAllowed` is the approved
 * policy's answer (true only where the approved team does not require another provider for review). `authorsComplete` is true only when the
 * caller states that every author of the work is identified; with no information the authorship is NOT complete (03A L4), so a cross-provider
 * risk never certifies a review on it. Every refusal carries a reason.
 * @returns {{level: string|null, accepted: boolean, reasonCode: string, reason: string}}
 */
export function reviewIndependenceDecision({ reviewer, authors, risks = [], alternativeAllowed = false, role, authorsComplete = false } = {}) {
  const level = reviewIndependenceLevel({ reviewer, authors });
  const self = refOf(reviewer), known = authorRefs(authors);
  const authorProviders = [...new Set(known.map(author => author.provider))].join(', ');
  // 03A L3: the role's own risk joins the caller's and cannot be lowered. With a cross-provider risk, an unrecorded author is never accepted.
  const effective = effectiveReviewRisks({ role, risks });
  if (level === null) {
    const required = effective.find(risk => CROSS_PROVIDER_REVIEW_RISKS.includes(risk));
    if (required) return { level, accepted: false, reasonCode: 'author_required',
      reason: `a ${required} review needs the author of the work to be recorded, and no author is: no_recorded_author is not accepted for it (the review stays pending).` };
  }
  if (level === null) return { level, accepted: true, reasonCode: 'no_recorded_author', reason: 'No author of the work is recorded; no independence level is claimed.' };
  if (level === 'insufficient') return { level, accepted: false, reasonCode: 'self_review',
    reason: `${self.provider}/${self.modelId} wrote this work; a model never reviews its own work (independence insufficient).` };
  const crossRisk = effective.find(risk => CROSS_PROVIDER_REVIEW_RISKS.includes(risk));
  // The alternative level never serves a cross-provider risk, whatever the completeness: the stricter fact is the reason given.
  if (level === 'alternative' && crossRisk) return { level, accepted: false, reasonCode: 'independence_required',
    reason: `a ${crossRisk} review requires a provider outside every author provider (${authorProviders}); the alternative level (same provider, different model) is not allowed for this task.` };
  // 03A L3: an author that is not identified may be the reviewer's provider or model, so a cross-provider review is not certified on a partial record.
  const incompleteRisk = authorsComplete === true ? null : crossRisk;
  if (incompleteRisk) return { level, accepted: false, reasonCode: 'authors_incomplete',
    reason: `a ${incompleteRisk} review needs every author of the work to be identified, and the recorded authorship is incomplete (${authorProviders || 'no provider'} known): the review stays pending.` };
  if (level === 'preferred') return { level, accepted: true, reasonCode: 'preferred_level', reason: `${self.provider} is outside every author provider (${authorProviders}).` };
  if (alternativeAllowed !== true) return { level, accepted: false, reasonCode: 'alternative_not_approved',
    reason: `the approved policy does not allow the alternative level (same provider, different model) for this team; ${self.provider} wrote this work.` };
  return { level, accepted: true, reasonCode: 'alternative_level', reason: `${self.provider}/${self.modelId} shares the author provider but is a different model; the approved policy allows the alternative level.` };
}

/**
 * The one consumer of the selector's seat label (owner decision 2026-12-08: one effective independence policy for the selector, the team
 * approval and the launch route). The selector decides, in the same pass that seats a Reviewer, that no other provider is viable and sustainable
 * for the review and seats a different model of the Builder's provider labelled `independence {level: 'alternative', basis: 'same_provider_different_model'}`.
 * Approval and routing read that label here and judge the seat with `reviewIndependenceDecision` (the ladder: they copy none of its rules).
 * The label is trusted only while it still describes the seat: it names this provider and model, the seat is not a manual assignment, and the stored
 * demand does not require another provider (`sameProviderAllowed === false`: an explicit security-critical requirement on the role that carries the
 * security risk). The security risk the role carries by itself is waived by the selector's own decision (made against that demand), never by this
 * function; a risk the caller passes still reaches the ladder. A seat with no valid label returns null: the caller keeps its provider-level refusal.
 * `keyOf` is the cap identity of a model over a real model list (physicalIdentityKeyOf; required, absent means null): a dated alias or an effort variant of the Builder's model is that model.
 * @returns {{level: string|null, accepted: boolean, reasonCode: string, reason: string}|null}
 */
export function labelledSeatDecision({ seat, builders, risks = [], keyOf = null, authors = null, authorsComplete = true, sameProviderAllowed = true, requireFrozen = false } = {}) {
  const label = seat?.independence, model = seat?.model;
  if (!model?.adapterId || !model?.modelId || label?.level !== 'alternative' || label?.basis !== 'same_provider_different_model'
      || label.provider !== model.adapterId || label.modelId !== model.modelId || seat.assignmentSource === 'override') return null;
  // Fail closed: without a cap identity over a real model list an alias or an effort variant of an author model cannot be recognised, so nothing is judged and the provider-level refusal stands.
  if (typeof keyOf !== 'function') return null;
  // A stored team keeps the selector's own record of the seat (`recommendedAssignment`, frozen when the team was formed): the label counts only when that record carries the very same
  // label for the very same model. A label written or edited into a stored team afterwards has no such record and widens nothing.
  if (requireFrozen) {
    const frozen = seat.recommendedAssignment, same = (a, b) => a?.level === b.level && a?.basis === b.basis && a?.provider === b.provider && a?.modelId === b.modelId;
    if (frozen?.model?.adapterId !== model.adapterId || frozen?.model?.modelId !== model.modelId || !same(frozen?.independence, label)) return null;
  }
  const identity = ref => {
    const provider = ref?.provider ?? ref?.adapterId ?? null, modelId = ref?.modelId ?? null;
    return { provider, modelId: modelId && keyOf ? keyOf({ adapterId: provider, modelId }) : modelId };
  };
  const writers = (Array.isArray(authors) ? authors : Array.isArray(builders) ? builders : []).filter(Boolean).map(identity);
  if (sameProviderAllowed === false) return { level: 'alternative', accepted: false, reasonCode: 'independence_required',
    reason: 'the stored demand explicitly requires another provider for this role (security-critical); the alternative level is not allowed.' };
  return reviewIndependenceDecision({ reviewer: identity({ provider: model.adapterId, modelId: model.modelId }), authors: writers, risks, alternativeAllowed: true, authorsComplete });
}

/**
 * 03A L3, composition. Before critical writes are distributed, check that every candidate writer can be reviewed by an available,
 * independent reviewer: a write is critical when the task risk or the role's implicit risk requires another provider. Each candidate is
 * judged as the sole author with reviewIndependenceDecision, so the same levels and refusals apply; a reviewer with `available: false`
 * (quota exhausted, access unknown) never counts. A write that is not critical is distributed unchecked (`reviewable: null`).
 * `authors` are the effective authors the change already has (03A L4): each candidate is judged with them next to itself, and `authorsComplete` states whether
 * they are every author (an unstated completeness is not complete). Without `authors` the planned writer is the sole author, complete by construction.
 * @returns {{ ok: boolean, critical: boolean, writers: object[], blocked: object[] }}
 */
export function checkReviewerAvailability({ candidates, reviewers, risks = [], role, alternativeAllowed = false, authors, authorsComplete = false } = {}) {
  const critical = effectiveReviewRisks({ role, risks }).some(risk => CROSS_PROVIDER_REVIEW_RISKS.includes(risk));
  const pool = Array.isArray(reviewers) ? reviewers.filter(row => row && typeof row === 'object') : [];
  const writers = (Array.isArray(candidates) ? candidates : []).map(candidate => {
    const base = { provider: refOf(candidate)?.provider ?? null, modelId: refOf(candidate)?.modelId ?? null };
    if (!critical) return { ...base, reviewable: null, reviewers: [], refusals: [] };
    const available = pool.filter(row => row.available === true);
    // The planned writer joins the authors the change already has. With none given it is the sole author of the write it is about to receive: complete by construction.
    const prior = Array.isArray(authors);
    const decisions = available.map(reviewer => ({ reviewer, decision: reviewIndependenceDecision({ reviewer, authors: prior ? [candidate, ...authors] : [candidate], risks, role, alternativeAllowed,
      authorsComplete: prior ? authorsComplete === true : true }) }));
    const accepted = decisions.filter(row => row.decision.accepted);
    const refusals = accepted.length ? [] : decisions.length ? [...new Set(decisions.map(row => row.decision.reasonCode))] : ['reviewer_unavailable'];
    return { ...base, reviewable: accepted.length > 0, reviewers: accepted.map(row => `${row.reviewer.provider ?? row.reviewer.adapterId}/${row.reviewer.modelId}`), refusals };
  });
  const blocked = writers.filter(row => row.reviewable === false);
  return { ok: blocked.length === 0, critical, writers, blocked };
}

/** The explicit remedy of a review-requiring flow that no eligible, qualified independent reviewer can serve. */
export const NO_INDEPENDENT_REVIEWER_REMEDY = 'no qualified reviewer outside the Builder provider is eligible: verify access or qualify a reviewer on another provider; the review-requiring flow is blocked.';

/** The explicit remedy when a qualified outside reviewer exists but is exhausted by quota or held by a temporary entitlement limit. */
export const INDEPENDENT_REVIEWER_UNAVAILABLE_REMEDY = 'a qualified reviewer outside the Builder provider exists but cannot run now (quota exhausted or a temporary limit): wait until the quota window or limit resets, or qualify a reviewer on another provider; the review-requiring flow stays blocked and nothing was substituted.';

const PROVIDER_ID = /^[a-z][a-z0-9._-]{0,31}$/;
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
// A plain identifier that carries no credential-like text: the shape alone is not enough (a bare key can match it).
const plain = (value, shape) => typeof value === 'string' && shape.test(value) && redactText(value) === value && redactString(value) === value ? value : null;
const known = (value, allowed) => value == null ? null : typeof value === 'string' && (allowed.has(value) || value === UNRECOGNIZED) ? value : UNRECOGNIZED;
/**
 * Rebuild a route substitution from explicit fields only (the form a trace row persists and a launch record reads). Anything that is
 * not a valid kairo.route-substitution/v1 record with a known cause, valid provider and model identifiers and two different models is
 * dropped whole; reasonCode and policy id are fixed vocabularies (an unknown value becomes `unrecognized`); evidence and free text are never kept.
 * @returns {{schema: string, approvedModel: object, selectedModel: object, cause: string, class: string, enablingPolicy: {id: string|null}, scope: object, reasonCode: string|null}|null}
 */
export function sanitizeRouteSubstitution(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.schema !== ROUTE_SUBSTITUTION_SCHEMA) return null;
  const model = row => {
    if (!row || typeof row !== 'object') return null;
    const provider = plain(row.provider, PROVIDER_ID), modelId = plain(row.modelId, MODEL_ID);
    return provider && modelId ? { provider, modelId } : null;
  };
  const approvedModel = model(value.approvedModel), selectedModel = model(value.selectedModel);
  if (!approvedModel || !selectedModel || !ROUTE_SUBSTITUTION_CAUSES.includes(value.cause)) return null;
  if (approvedModel.provider === selectedModel.provider && approvedModel.modelId === selectedModel.modelId) return null;
  const independence = value.cause === 'independent_review' ? sanitizeIndependence(value.independence) : null;
  return {
    schema: ROUTE_SUBSTITUTION_SCHEMA, approvedModel, selectedModel, cause: value.cause, class: 'task_dynamic',
    enablingPolicy: { id: known(value.enablingPolicy?.id, POLICY_ID_SET) }, scope: { kind: 'this_task', persisted: false }, reasonCode: known(value.reasonCode, REASON_CODE_SET),
    ...(value.rule != null ? { rule: known(value.rule, new Set(SUBSTITUTION_RULES)) } : {}),
    ...(independence ? { independence } : {})
  };
}

// The task-level independence block, strictly: booleans or null, closed enums, and combinations that agree the way the router emits them. Any other shape
// drops the block (never the record); unknown keys and free text are never kept.
//   verified   needs taskIndependent true and the recorded-authors basis; violated needs false and the same basis;
//   unverified never claims the recorded-authors basis (reviewer_not_qualified keeps taskIndependent true; the others keep it null);
//   certified  needs a verified status; `authorship_not_verified` needs a status that is not verified.
function sanitizeIndependence(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const flag = field => value[field] === true || value[field] === false || value[field] === null ? value[field] : undefined;
  const taskIndependent = flag('taskIndependent'), teamIndependent = flag('teamIndependent');
  const { independenceBasis, independenceStatus } = value;
  if (taskIndependent === undefined || teamIndependent === undefined || !INDEPENDENCE_BASES.includes(independenceBasis) || !INDEPENDENCE_STATUSES.includes(independenceStatus)) return null;
  if (independenceStatus === 'verified' && !(taskIndependent === true && independenceBasis === 'task_authors_recorded')) return null;
  if (independenceStatus === 'violated' && !(taskIndependent === false && independenceBasis === 'task_authors_recorded')) return null;
  if (independenceStatus === 'unverified') {
    if (independenceBasis === 'task_authors_recorded') return null;
    if (independenceBasis === 'reviewer_not_qualified' ? taskIndependent !== true : taskIndependent !== null) return null;
    if (independenceBasis === 'no_independence_input' && teamIndependent !== null) return null;
  }
  const block = { taskIndependent, teamIndependent, independenceBasis, independenceStatus };
  if (value.certification === undefined) return block;
  const cert = value.certification;
  if (!cert || typeof cert !== 'object' || Array.isArray(cert) || typeof cert.certified !== 'boolean' || !CERTIFICATION_BASES.includes(cert.certificationBasis)) return null;
  const { certified, certificationBasis } = cert;
  if (certified !== (certificationBasis === CERTIFIED_BASIS)) return null;
  if (certified && independenceStatus !== 'verified') return null;
  if (independenceStatus === 'verified' && ['authorship_not_verified', 'qualification_not_established'].includes(certificationBasis)) return null;
  if (certificationBasis === 'authorship_not_verified' && (independenceStatus === 'verified' || independenceBasis === 'reviewer_not_qualified')) return null;
  return { ...block, certification: { certified, certificationBasis } };
}
