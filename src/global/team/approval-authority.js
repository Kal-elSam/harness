// Stage 03A launch 2 (odd/tasks/runtime-stage-03.md S23-S26; stage 02 L15 items 1, 2 and 4): the one authority the project router and the
// official team approval both read to decide what an approval covers and what happens when an approved model stops serving a role.
//
// An approval covers an eligibility policy, never a frozen list of models: an authorized provider, own evidence that qualifies the
// model for the responsibility, and the constraints the approval was given under. A composition fingerprint is history, not authority.
// Approval never replaces current eligibility or effective launch authorization: every caller still runs its own access, quota, billing,
// independence and launch gates; this module only says whether a candidate is inside the approved policy and which of the four
// substitution rules applies.
//
// The four rules (stage 02 L15 item 2, owner text quoted in S25), for supersession, loss of access, loss of qualification, quota
// exhaustion and execution incompatibility:
//   policy_substitution   an eligible alternative inside the policy: automatic and recorded substitution (no reapproval);
//   reapproval_proposal   only an alternative outside the policy: a material change proposal that needs reapproval;
//   responsibility_blocked no eligible alternative: the responsibility is blocked with its cause, and reapproval is not requested,
//                          because no concrete change would resolve it;
//   refresh_evidence      access is unknown: refresh the evidence through the existing mechanisms with bounded retries.
// Pure: no I/O, no clock, no model names.
import { TEAM_PROVIDERS } from '../intelligence/role-demand.js';
import { HARD_MODEL_ROLE_CAP, modelIdentityKey } from '../intelligence/model-intelligence.js';

export const APPROVAL_AUTHORITY_SCHEMA = 'kairo.approval-authority/v1';

export const SUBSTITUTION_RULE = Object.freeze({
  INSIDE_POLICY: 'policy_substitution',
  OUTSIDE_POLICY: 'reapproval_proposal',
  NO_ELIGIBLE: 'responsibility_blocked',
  ACCESS_UNKNOWN: 'refresh_evidence'
});
export const SUBSTITUTION_RULES = Object.freeze(Object.values(SUBSTITUTION_RULE));

/** Why a candidate is outside the approved policy. */
export const POLICY_GAP = Object.freeze({
  NO_CANDIDATE: 'no_candidate',
  NEW_PROVIDER: 'new_provider',
  EVIDENCE_INSUFFICIENT: 'evidence_insufficient'
});

/** The bounded re-probe the refresh rule points to (the existing mechanism; at most this many attempts before the role stays blocked). */
export const REFRESH_EVIDENCE = Object.freeze({ command: 'kairo team verify-access --refresh', maxAttempts: 3 });

/** The policy every approval records (the official approval stores it; a project approval reads the same definition). */
export const ELIGIBILITY_POLICY_SCHEMA = 'kairo.eligibility-policy/v1';

/**
 * B3.1a: superseded generations. justified_legacy (generation-competitiveness.js) classifies a historical candidate and may recommend an
 * exception, on a technical, an economic or a mixed basis; it is never an authorization. Ordinary selection excludes every superseded row. The
 * only thing that keeps a replaced model is an explicit Owner choice already recorded elsewhere: the user's manual pick, an `override` seat or an
 * acknowledged locked seat. This is the one place that names them; there is no second approval mechanism, no per-model grant and no stored list.
 *
 * Frozen wording: the `admits` text below ("unless justified_legacy holds for the role") and the `selector` text of the approval scope
 * (official-team-approval.js policyOf) are identity inputs: `admits` is compared with the stored policy of every approval and `selector` is
 * hashed into the Approval Fingerprint. Rewording either would invalidate every stored approval (`policy_mismatch`, a changed fingerprint), so
 * their bytes stay. They are read as "the exception policy foresees justified_legacy as the only candidate for an exception"; the
 * authorization rule is the one in this block, and a test pins both strings and the stored-approval round trip.
 */
export const LEGACY_AUTHORIZATION = Object.freeze({ MANUAL_PICK: 'manual_pick', LOCKED_SEAT: 'locked_seat', OVERRIDE_SEAT: 'override_seat' });
/** The explicit Owner choice that authorizes a replaced model for one launch, or null. Only a strict `true` counts: absent, unknown or partial input never authorizes. */
export function legacyAuthorizationOf({ manualPick = false, lockedSeat = false, overrideSeat = false } = {}) {
  if (manualPick === true) return LEGACY_AUTHORIZATION.MANUAL_PICK;
  if (lockedSeat === true) return LEGACY_AUTHORIZATION.LOCKED_SEAT;
  if (overrideSeat === true) return LEGACY_AUTHORIZATION.OVERRIDE_SEAT;
  return null;
}

export function eligibilityPolicyOf({ providers = [], roles = [], compositionPolicyVersion = null, constraints = null } = {}) {
  return {
    schema: ELIGIBILITY_POLICY_SCHEMA,
    compositionPolicyVersion,
    providers: [...new Set(providers)].sort(),
    roles: [...new Set(roles)].sort(),
    admits: 'a model of an authorized provider whose own evidence qualifies it for the responsibility (never inherited from an approved model), '
      + 'inside the approved constraints, efforts within the model\'s own declared levels (else the provider fallback); superseded generations '
      + 'stay outside ordinary selection unless justified_legacy holds for the role',
    substitution: [...SUBSTITUTION_RULES],
    constraints: constraints ?? null,
    grantsExecution: false
  };
}

/** The gate and reason of a candidate removed because its provider is not an authorized team provider (the existing excluded-row shape; the reason is the
 * diagnostics' existing code `provider_not_in_team`). */
export const PROVIDER_AUTHORIZATION_GATE = 'provider_authorization';
export const PROVIDER_NOT_IN_TEAM = 'provider_not_in_team';

const providerSet = (value) => (value instanceof Set ? value : Array.isArray(value) ? new Set(value) : null);

/**
 * The authorized providers: the resolved teamProviders, or the existing policy (TEAM_PROVIDERS) when a caller states none. This is the one default of
 * the provider policy: a caller that passes no teamProviders is limited by it, never "not limited" (03B-L4, rule 3 strict).
 * @returns {Set<string>}
 */
export const authorizedProviderSet = (teamProviders = null) => providerSet(teamProviders) ?? new Set(TEAM_PROVIDERS);

/**
 * The one answer to the provider question, for the pool builders, the project router and the official approval. Two separate facts:
 * authorized (the resolved teamProviders policy: the providers Kairo may use at all) and approved (the approval or strategy record: the providers
 * this approval covers). Never one for the other. A recorded list is a limit even when empty; without a record (null) the approval dimension does not limit (`approvalRecorded: false`);
 * the authorization always does, and without a teamProviders argument it is the existing policy (TEAM_PROVIDERS), never "not limited".
 * @param {{provider?: string|null, teamProviders?: Set<string>|string[]|null, approvedProviders?: Set<string>|string[]|null}} input
 * @returns {{provider: string|null, authorized: boolean, approved: boolean, approvalRecorded: boolean, inside: boolean}}
 */
export function providerAuthority({ provider = null, teamProviders = null, approvedProviders = null } = {}) {
  const team = authorizedProviderSet(teamProviders);
  const recorded = providerSet(approvedProviders);
  const approvalRecorded = recorded !== null;
  const authorized = !!provider && team.has(provider);
  const approved = !approvalRecorded || (!!provider && recorded.has(provider));
  return { provider: provider ?? null, authorized, approved, approvalRecorded, inside: authorized && approved };
}

/**
 * Splits a candidate list by authorized provider. The removed candidates come back as excluded rows (gate, passed false, reason, detail), one per
 * identity, so a pool that dropped them says so instead of silently shrinking.
 * @returns {{authorized: object[], excluded: object[]}}
 */
export function splitByAuthorizedProvider(models, { teamProviders = null, role = null } = {}) {
  const authorized = [];
  const excluded = new Map();
  for (const model of Array.isArray(models) ? models : []) {
    if (providerAuthority({ provider: model?.adapterId, teamProviders }).authorized) { authorized.push(model); continue; }
    const key = `${model?.adapterId}::${model?.modelId}`;
    if (!excluded.has(key)) excluded.set(key, { candidateKey: key, adapterId: model?.adapterId ?? null, modelId: model?.modelId ?? null,
      ...(role ? { role } : {}), gate: PROVIDER_AUTHORIZATION_GATE, passed: false, reason: PROVIDER_NOT_IN_TEAM,
      detail: `${model?.adapterId ?? 'unknown'} is not an authorized team provider (${[...authorizedProviderSet(teamProviders)].join(', ')})` });
  }
  return { authorized, excluded: [...excluded.values()] };
}

/**
 * S4 (approval policy stability): the evidence tiers a role admits as its own evidence. `recommended` always qualifies. `conditional` (partial
 * verified evidence: favorable where measured, none adverse) qualifies only for the responsibilities whose risk allows it; the Security Reviewer
 * and the Deliverer require `recommended`. A Builder admits `conditional` only when the candidate is not frontier: the selector's role class
 * restriction (isModelCompatibleWithRole) already keeps a frontier model off a Builder seat, and every caller that seats a model applies it first.
 * Billing, identity, independence, permissions and the model cap are separate gates this function never reads.
 */
export const CONDITIONAL_ADMITTING_ROLES = Object.freeze(['Explorer', 'Technical Lead', 'Quality Lead', 'Reviewer', 'Test Repro Runner', 'Documenter', 'Builder']);
export function roleAdmitsTier(role, tier) {
  if (tier === 'recommended') return true;
  return tier === 'conditional' && CONDITIONAL_ADMITTING_ROLES.includes(role);
}

/**
 * Whether one candidate is inside the approved policy.
 * @param {{approvedProviders?: Set<string>|string[]|null, teamProviders?: Set<string>|string[]|null, provider?: string|null, ownEvidence?: boolean, role?: string|null, tier?: string|null}} input
 *   approvedProviders: the providers the approval authorizes (null: the approval records none, so the approval dimension is not limited).
 *   teamProviders: the authorized providers (providerAuthority); a provider outside them is never inside the policy. Absent: the existing policy.
 *   ownEvidence: the candidate qualifies for the role with evidence of its own, established by the caller's scorer.
 *   role, tier: the evidence tier of the candidate for the role; a tier the role admits (roleAdmitsTier) is own evidence as well (S4).
 * @returns {{inside: boolean, gap: string|null}}
 */
export function policyStanding({ approvedProviders = null, teamProviders = null, provider = null, ownEvidence = false, role = null, tier = null } = {}) {
  if (!provider) return { inside: false, gap: POLICY_GAP.NO_CANDIDATE };
  const standing = providerAuthority({ provider, teamProviders, approvedProviders });
  if (!standing.inside) return { inside: false, gap: POLICY_GAP.NEW_PROVIDER };
  if (ownEvidence !== true && !roleAdmitsTier(role, tier)) return { inside: false, gap: POLICY_GAP.EVIDENCE_INSUFFICIENT };
  return { inside: true, gap: null };
}

/**
 * Which substitution rule applies when an approved model stops serving a role.
 * @param {{accessUnknown?: boolean, candidates?: Array<{model: object, inside: boolean, gap?: string|null}>}} input
 *   candidates: eligible alternatives in the caller's preference order, each with its policy standing.
 * @returns {{rule: string, reapprovalRequired: boolean, alternative: object|null, proposal: object|null, gap: string|null}}
 */
export function decideSubstitution({ accessUnknown = false, candidates = [] } = {}) {
  if (accessUnknown) return { rule: SUBSTITUTION_RULE.ACCESS_UNKNOWN, reapprovalRequired: false, alternative: null, proposal: null, gap: null };
  const list = (Array.isArray(candidates) ? candidates : []).filter(row => row && row.model);
  const inside = list.find(row => row.inside === true);
  if (inside) return { rule: SUBSTITUTION_RULE.INSIDE_POLICY, reapprovalRequired: false, alternative: inside.model, proposal: null, gap: null };
  const outside = list[0];
  if (outside) return { rule: SUBSTITUTION_RULE.OUTSIDE_POLICY, reapprovalRequired: true, alternative: null, proposal: outside.model, gap: outside.gap ?? null };
  return { rule: SUBSTITUTION_RULE.NO_ELIGIBLE, reapprovalRequired: false, alternative: null, proposal: null, gap: POLICY_GAP.NO_CANDIDATE };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// 03B B2: approval, qualification, availability and eligibility are different states of one candidate for one role (owner text 03B-L1). One pure
// function states all four, with the cap standing and the continuity policy. Nothing here reads a file or a project strategy: every fact is passed in.

/** The qualification states. Only the scorer's verdict sets one (never a seat, an approval record, a cached pool row or a manual pick). */
export const QUALIFICATION = Object.freeze({ QUALIFIED: 'qualified', NOT_QUALIFIED: 'not_qualified', UNKNOWN: 'unknown' });
/** Loss codes of an approved seat: `qualification_lost` (the evidence covers the seat and does not qualify it), `qualification_unknown` (it does not cover it). */
export const QUALIFICATION_LOST = 'qualification_lost';
export const QUALIFICATION_UNKNOWN = 'qualification_unknown';
/** The existing express policies under which a seat that is not qualified still routes (continuity). A continuity answer gives no qualification credit. */
export const CONTINUITY_POLICY = Object.freeze({
  STANDARD_SEAT: 'standard_seat', ACKNOWLEDGED_MANUAL: 'acknowledged_manual_assignment', OFFICIAL_PROVISIONAL: 'official_provisional_tier'
});
export const CONTINUITY_POLICIES = Object.freeze(Object.values(CONTINUITY_POLICY));
/** Why a candidate would take a seat beyond the physical model's cap. */
export const MODEL_CAP_REASON = 'model_cap';

// The scorer's own codes that say the evidence does not cover the model (absence), as opposed to evidence that says it does not qualify.
const EVIDENCE_ABSENT_CODES = new Set(['no_public_evidence', 'capability_unmeasured', 'evidence_not_comparable', 'owned_evidence_competition', 'role_undefined']);

/**
 * The qualification of one candidate from a verdict: the scorer's, or the validated owned evidence of the store (`source: 'owned_evidence'`, named as such). No verdict, or a verdict that says the evidence does not cover the model,
 * is `unknown` (never a guessed `qualified`, never `not_qualified`); a verdict with negative evidence is `not_qualified`.
 * @param {{qualified?: boolean, code?: string|null, detail?: string|null}|null} verdict
 * @returns {{state: string, code: string|null, detail: string|null, source: string}}
 */
export function qualificationOf(verdict) {
  if (!verdict || typeof verdict !== 'object' || typeof verdict.qualified !== 'boolean') {
    return { state: QUALIFICATION.UNKNOWN, code: QUALIFICATION_UNKNOWN, detail: 'the scorer evidence does not cover this model', source: 'none' };
  }
  if (verdict.qualified === true) return { state: QUALIFICATION.QUALIFIED, code: verdict.code ?? null, detail: null, source: verdict.source === 'owned_evidence' ? 'owned_evidence' : 'scorer' };
  if (EVIDENCE_ABSENT_CODES.has(verdict.code)) return { state: QUALIFICATION.UNKNOWN, code: verdict.code, detail: verdict.detail ?? null, source: 'scorer' };
  return { state: QUALIFICATION.NOT_QUALIFIED, code: verdict.code ?? null, detail: verdict.detail ?? null, source: 'scorer' };
}

const refOf = (candidate) => ({ provider: candidate?.provider ?? candidate?.adapterId ?? null, modelId: candidate?.modelId ?? null });

/**
 * The cap standing of one candidate for one role: how many persistent seats the physical model (modelIdentityKey: an alias and an effort level
 * are the same model) already holds in the other roles, against the approved cap (default HARD_MODEL_ROLE_CAP, never above it).
 * @param {{candidate: object, role?: string|null, seats?: Array<{role?: string, model?: object|null}>, limit?: number|null}} input
 *   seats: the persistent assignments that exist; the candidate's own role is not counted (it is the seat being replaced).
 */
export function capStanding({ candidate, role = null, seats = [], limit = null } = {}) {
  const cap = Number.isFinite(limit) && limit > 0 ? Math.min(HARD_MODEL_ROLE_CAP, Math.floor(limit)) : HARD_MODEL_ROLE_CAP;
  if (!candidate?.modelId) return { limit: cap, identity: null, held: 0, within: true };
  const identity = modelIdentityKey(candidate);
  const held = (Array.isArray(seats) ? seats : []).filter((seat) => seat?.model?.modelId && seat.role !== role && modelIdentityKey(seat.model) === identity).length;
  return { limit: cap, identity, held, within: held < cap };
}

/**
 * The four states of one candidate for one role, never one derived from another:
 *   approval       whether the candidate is the approved seat and the policy standing (policyStanding) of its provider and evidence;
 *   qualification  qualified | not_qualified | unknown, from the scorer's verdict only (qualificationOf);
 *   availability   available | unavailable | unknown, the existing access, quota and entitlement answer passed in (null reason: available);
 *   eligibility    derived: the first failing reason, in the order authorization, qualification, billing, independence, availability, cap.
 * A seat that is not qualified is eligible only under an existing express continuity policy: it names the policy, gives no qualification credit, and
 * is not eligible for a responsibility whose own requirements are not met (`requirementsMet: false`). Negative evidence stays `not_qualified`.
 * No field grants a launch, a write or a delivery: the grants are false.
 * @param {{role?: string|null, candidate: {provider?: string, adapterId?: string, modelId?: string},
 *   teamProviders?: Set<string>|string[]|null, approvedProviders?: Set<string>|string[]|null, approvedSeat?: boolean,
 *   verdict?: object|null, continuity?: string|null, requirementsMet?: boolean,
 *   accessReason?: string|null, accessDetail?: string|null, accessUnknown?: boolean,
 *   billing?: {ok: boolean, code?: string, detail?: string}|null, independence?: {ok: boolean, code?: string, detail?: string}|null,
 *   cap?: {seats?: object[], limit?: number|null}|null}} input
 */
export function seatStanding({ role = null, candidate = null, teamProviders = null, approvedProviders = null, approvedSeat = false, verdict = null, continuity = null,
  requirementsMet = true, accessReason = null, accessDetail = null, accessUnknown = false, billing = null, independence = null, cap = null } = {}) {
  const ref = refOf(candidate);
  const provider = providerAuthority({ provider: ref.provider, teamProviders, approvedProviders });
  const qualification = qualificationOf(verdict);
  const standing = policyStanding({ approvedProviders, teamProviders, provider: ref.provider, ownEvidence: qualification.state === QUALIFICATION.QUALIFIED,
    role, tier: typeof verdict?.tier === 'string' ? verdict.tier : null });
  const availability = accessUnknown ? { state: 'unknown', code: accessReason ?? 'access_unknown', detail: accessDetail ?? null }
    : accessReason ? { state: 'unavailable', code: accessReason, detail: accessDetail ?? null } : { state: 'available', code: null, detail: null };
  const capState = capStanding({ candidate, role, seats: cap?.seats ?? [], limit: cap?.limit ?? null });
  const policy = CONTINUITY_POLICIES.includes(continuity) ? continuity : null;
  const continuityState = policy ? { policy, allowed: requirementsMet === true, qualificationCredit: false } : null;
  let reason = null;
  if (!provider.authorized) reason = PROVIDER_NOT_IN_TEAM;
  else if (qualification.state !== QUALIFICATION.QUALIFIED && !(continuityState?.allowed)) {
    reason = qualification.state === QUALIFICATION.NOT_QUALIFIED ? QUALIFICATION_LOST : QUALIFICATION_UNKNOWN;
  } else if (billing && billing.ok === false) reason = billing.code ?? 'billing_blocked';
  else if (independence && independence.ok === false) reason = independence.code ?? 'independence_required';
  else if (availability.state !== 'available') reason = availability.code;
  else if (!capState.within) reason = MODEL_CAP_REASON;
  return {
    schema: APPROVAL_AUTHORITY_SCHEMA, role, provider: ref.provider, modelId: ref.modelId,
    approval: { approvedSeat: approvedSeat === true, provider: { authorized: provider.authorized, approved: provider.approved, approvalRecorded: provider.approvalRecorded }, standing },
    qualification,
    availability,
    eligibility: { eligible: reason === null, reason, viaContinuity: reason === null && qualification.state !== QUALIFICATION.QUALIFIED ? policy : null },
    cap: capState,
    continuity: continuityState,
    grants: { launch: false, write: false, delivery: false }
  };
}

/**
 * Whether an approved seat must go through the four substitution rules: it is the approved seat, it is not qualified (not_qualified or unknown, whether or
 * not the approval recorded decision evidence) and no continuity policy routes it.
 * @returns {{required: boolean, code: string|null}}
 */
export function seatNeedsSubstitution(standing) {
  const approvedSeat = standing?.approval?.approvedSeat === true;
  const state = standing?.qualification?.state;
  if (!approvedSeat || !state || state === QUALIFICATION.QUALIFIED || standing?.continuity?.allowed === true) return { required: false, code: null };
  return { required: true, code: state === QUALIFICATION.NOT_QUALIFIED ? QUALIFICATION_LOST : QUALIFICATION_UNKNOWN };
}
