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

/**
 * Whether one candidate is inside the approved policy.
 * @param {{approvedProviders?: Set<string>|string[]|null, provider?: string|null, ownEvidence?: boolean}} input
 *   approvedProviders: the providers the approval authorizes (null: the approval records none, so the provider dimension is not limited).
 *   ownEvidence: the candidate qualifies for the role with evidence of its own, established by the caller's scorer.
 * @returns {{inside: boolean, gap: string|null}}
 */
export function policyStanding({ approvedProviders = null, provider = null, ownEvidence = false } = {}) {
  if (!provider) return { inside: false, gap: POLICY_GAP.NO_CANDIDATE };
  const providers = approvedProviders instanceof Set ? approvedProviders : Array.isArray(approvedProviders) ? new Set(approvedProviders) : null;
  if (providers && providers.size && !providers.has(provider)) return { inside: false, gap: POLICY_GAP.NEW_PROVIDER };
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
