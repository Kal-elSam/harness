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
 * Whether one candidate is inside the approved policy.
 * @param {{approvedProviders?: Set<string>|string[]|null, teamProviders?: Set<string>|string[]|null, provider?: string|null, ownEvidence?: boolean}} input
 *   approvedProviders: the providers the approval authorizes (null: the approval records none, so the approval dimension is not limited).
 *   teamProviders: the authorized providers (providerAuthority); a provider outside them is never inside the policy. Absent: the existing policy.
 *   ownEvidence: the candidate qualifies for the role with evidence of its own, established by the caller's scorer.
 * @returns {{inside: boolean, gap: string|null}}
 */
export function policyStanding({ approvedProviders = null, teamProviders = null, provider = null, ownEvidence = false } = {}) {
  if (!provider) return { inside: false, gap: POLICY_GAP.NO_CANDIDATE };
  const standing = providerAuthority({ provider, teamProviders, approvedProviders });
  if (!standing.inside) return { inside: false, gap: POLICY_GAP.NEW_PROVIDER };
  if (ownEvidence !== true) return { inside: false, gap: POLICY_GAP.EVIDENCE_INSUFFICIENT };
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
