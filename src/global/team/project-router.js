import { isSeatCapabilityVerified, seatNeedsCapabilityAcknowledgement, isCapabilityAcknowledged, isStandardSeat } from "../intelligence/role-aptitude-selection.js";
const FRONTIER_LABOR_REASON = "Frontier AA capability models cannot perform labor roles.";
import { modelRoleCompatibility, tierReapprovalDocument, reapprovalSeats, formatReapprovalNotice, isModelCompatibleWithRole, withRoleCatalog, currentRegistry, roleIdsOnRead, normalizeRoleDocument, normalizeRoleCapabilities } from '../intelligence/role-registry.js';
import { currentTeamPhase, storedProjectDemand } from './project-strategy.js';
import { resolveActiveHost, hostRouteInputs, hostAllowsProvider, hostTransport, hostExcludedProviders } from '../hosts/active-host.js';
// Deterministic role -> real model resolver for Kairo's approved
// ProjectStrategy.projectTeam. This is pure routing logic over already-
// decided data (the human-approved team + current provider capacity) —
// it never spends another model call, never ranks anything itself, and
// never reclassifies a task into a role from keywords: the caller (the
// future Builder/Debugger (fix)/Test Runner orchestrator) always hands in an explicit
// role. Execution itself — actually launching a run against the resolved
// model, worktrees, checkpoints — is a separate, later increment; this
// module only ever decides WHAT would run, never runs it.
//
// Alternative selection is DOMAIN policy, not UI policy: when a role's
// approved assignment becomes unroutable, this module is also the one
// place that decides what real alternative (if any) to suggest — never
// the cockpit, the CLI, or an execution layer independently re-deriving
// one, which would risk three different answers for the same real state.
// Availability fallback remains the persisted projectTeam.fallback. Quota
// pressure additionally permits live re-routing through the shared team
// selection helpers: qualify against the full evidence pool, then choose
// the cheapest executable, entitled alternative outside pressured providers.

import { hasKnownHealthyQuota, withQuotaCosts } from "../intelligence/model-cost.js";
import { nearEquivalenceBandFor } from "../intelligence/role-demand.js";
import { buildAiTeam, cheapestQualifiedAlternative, roleGenerationExclusions, roleQualificationReasons, physicalIdentityKeyOf, sameProviderAllowedFor } from "../intelligence/model-intelligence.js";

import { selectDistributedModel } from "../intelligence/model-distribution.js";
import { tierBandPool, providerPriceTiers } from "../intelligence/price-tier.js";
import { estimateTaskCost, admit } from "../intelligence/task-admission.js";
import { ENTITLEMENT } from "../observability/claude-model-entitlement.js";
import { requiresEntitlementProof } from "../intelligence/model-candidate-catalog.js";
import { catalogRowBillingGate, BILLING_BLOCKED } from "../intelligence/billing-policy.js";
import { resolveManualModel } from "./manual-picks.js";
import { buildEligibilityView, coverageFromDecisionEvidence, ELIGIBILITY_REASON, qualificationEvidence } from "../intelligence/eligibility-view.js";
import { withRouteSubstitution, unknownWriterCount, NO_INDEPENDENT_REVIEWER_REMEDY, INDEPENDENT_REVIEWER_UNAVAILABLE_REMEDY, ASSIGNMENT_HYSTERESIS, labelledSeatDecision, reviewIndependenceDecision, reviewIndependenceLevel, effectiveReviewRisks, checkReviewerAvailability, CROSS_PROVIDER_REVIEW_RISKS } from "./route-substitution.js";
import { decideSubstitution, policyStanding, providerAuthority, authorizedProviderSet, seatStanding, seatNeedsSubstitution, capStanding, qualificationOf, QUALIFICATION, QUALIFICATION_LOST,
  QUALIFICATION_UNKNOWN, CONTINUITY_POLICY, MODEL_CAP_REASON, PROVIDER_NOT_IN_TEAM, SUBSTITUTION_RULE, REFRESH_EVIDENCE, legacyAuthorizationOf } from "./approval-authority.js";
import { createModelCapView, modelCapMessage, MODEL_CAP_BLOCKED_REASON, MODEL_CAP_REMEDY } from "./model-cap-occupancy.js";
import { buildDefaultTeamBootstrap, bootstrapReviewerStatus, BOOTSTRAP_PROVISIONAL, BOOTSTRAP_PROVIDER_UNAVAILABLE, BOOTSTRAP_CONFIRM_REMEDY, BOOTSTRAP_EVIDENCE_STALE, BOOTSTRAP_EVIDENCE_STALE_REMEDY } from "./default-team-bootstrap.js";

/**
 * Whether Kairo can launch an automatic run against this real candidate
 * right now — reads model-candidate-catalog.js's own `accessMode`
 * ("automatic"|"manual"), the canonical source, never a hardcoded
 * adapterId list. Cursor/OpenCode Go are "manual" today because
 * resolveAccessMode says so, not because this module knows their names —
 * if OpenCode Go ever gets real, proven automatic execution, that change
 * lands once in resolveAccessMode and this router picks it up for free,
 * with no adapter-list edit needed here.
 */
function isAutomatic(model) {
  return model?.accessMode === "automatic";
}

export const PROJECT_ROUTE_DECISION = {
  ROUTED: "ROUTED",
  MANUAL_HANDOFF: "MANUAL_HANDOFF",
  WAIT_FOR_PROJECT_TEAM: "WAIT_FOR_PROJECT_TEAM",
  // Returned only by the route command under an active admission contract (S100): every eligible provider is confirmed exhausted.
  WAIT_FOR_AVAILABLE_PROVIDER: "WAIT_FOR_AVAILABLE_PROVIDER",
  // The selected official team stays blocked outside linked, active-admission launches with valid approval.
  // Never a fallback to the project team or any other team.
  OFFICIAL_TEAM_BLOCKED: "OFFICIAL_TEAM_BLOCKED"
};

const OFFICIAL_TEAM_BLOCK_REASON = Object.freeze({
  team_selection_unreadable: "The team selection record cannot be read, so the team in effect is unknown; nothing is routed and no other team stands in. Run kairo team use default or kairo team use project.",
  official_team_not_approved: "The official default team is selected but not approved; governed delegation is blocked and no other team stands in. Selecting is not approving: preview it with kairo team default approve, or return with kairo team use project.",
  official_team_approval_invalid: "The official default team is selected but its approval record is not trusted; governed delegation is blocked and no other team stands in. Approve again with kairo team default approve.",
  official_team_approval_stale: "The official default team is selected but its approval is stale (the composition left the approved scope); governed delegation is blocked and no other team stands in. Preview and approve again with kairo team default approve.",
  official_team_approval_unverifiable: "The official default team is selected but its composition could not be read to check the approval; governed delegation is blocked and no other team stands in.",
  official_team_execution_not_authorized: "The official default team is selected and approved, but routing requires a linked task and active admission in this project. Approval alone grants no execution. Nothing is launched and no other team stands in; link a task and activate project admission, or return with kairo team use project."
});

/**
 * The selected official seat may route only with valid approval, a linked task and active project admission.
 * All blocked answers keep provider, model and agentName null; no project seat stands in.
 */
export function officialTeamRoute({ role, selection, approval = null, seat = null, linked = false, admissionActive = false, provider, excludedProviders = [], host, teamProviders = null, builders = [], models = [], sameProviderAllowed = true }) {
  const state = approval?.state ?? "none";
  // 03B C3b: the standing of the selected seat comes from the shared authority (approval-authority.js), the one the project router and the official approval read.
  // The qualification is what the composition recorded for the seat (tier `recommended`: the shared selector qualified it for the role, as evaluateOfficialApproval
  // reads it); a seat of any other tier is unknown and routes only under the official provisional tier, which names itself and gives no credit. The approval, the
  // selection and the seat's availability qualify nothing, and no grant is made. `teamProviders` (optional; absent: the existing provider policy) limits the provider.
  const seatRef = seat?.available && seat?.provider && seat?.modelId ? { adapterId: seat.provider, modelId: seat.modelId } : null;
  const standing = seatRef ? seatStanding({ role, candidate: seatRef, teamProviders, approvedSeat: true,
    verdict: seat.tier === "recommended" ? { qualified: true, code: "official_composition_recommended" } : null,
    continuity: seat.tier === "recommended" ? null : CONTINUITY_POLICY.OFFICIAL_PROVISIONAL, requirementsMet: true }) : null;
  const standingReason = standing && !standing.eligibility.eligible ? standing.eligibility.reason : null;
  const staleEvents = Array.isArray(approval?.staleEvents) ? approval.staleEvents : [];
  const roleScoped = state === "stale" && staleEvents.length > 0 && staleEvents.every((event) =>
    event && ((["model_outside_authorized_set", "effort_outside_authorized_limits"].includes(event.event)
      && typeof event.role === "string" && event.role.length > 0 && event.role !== role)
      || (event.event === "declared_limits_changed" && Array.isArray(event.roles) && event.roles.length > 0
        && event.roles.every((item) => typeof item === "string" && item.length > 0) && !event.roles.includes(role))));
  const approvalAllowsRole = state === "valid" || roleScoped;
  const authorized = selection?.team === "default" && !selection?.unreadable && approvalAllowsRole && linked && admissionActive;
  // A review seat the selector labelled `alternative` (a different model of the Builder's provider, seated because no other provider is viable and sustainable) is judged by the
  // ladder, not by the provider's name. The label is the one the live composition wrote for this seat (routing-input-cache.js completes the preset's label with the seat it describes);
  // it is passed on unmodified, so a label that does not describe this seat or is incomplete judges nothing and the seat keeps the provider-level exclusion. The authors are the
  // providers that wrote for the task (their Builder seats, by model), else every Builder seat; aliases and effort variants of an author model count as that model; an explicit
  // security-critical requirement (`sameProviderAllowed: false`) refuses the seat whether or not a task author is known; a label that is invalid or has no model list to judge it against judges nothing (fail closed). Only with several authorized providers; a single provider
  // keeps the provider-level exclusion it always had.
  const labelled = seat?.available && seat?.independence && authorizedProviderSet(teamProviders).size > 1;
  const alternativeDecision = labelled ? labelledSeatDecision({ seat: { model: { adapterId: seat.provider, modelId: seat.modelId }, independence: seat.independence },
    keyOf: models.length ? physicalIdentityKeyOf(models) : null, sameProviderAllowed,
    authors: excludedProviders.length ? [...excludedProviders].flatMap((name) => {
      const own = builders.filter((row) => row.provider === name);
      return own.length ? own : [{ provider: name, modelId: null }];
    }) : builders }) : null;
  const alternativeAccepted = alternativeDecision?.accepted === true && alternativeDecision.level === "alternative";
  // A label that was judged and refused (an author's alias or model, an explicit security-critical requirement) makes the seat unroutable here whether or not an author provider is known.
  const alternativeRefused = alternativeDecision != null && alternativeDecision.accepted !== true;
  const seatReason = !seat?.available || !seat?.provider || !seat?.modelId ? (seat?.reasonCode ?? "no_seat")
    : standingReason ? standingReason
    : !seat.nativeAgent?.agent ? "no_native_agent"
      : provider && provider !== seat.provider ? "official_team_provider_mismatch"
        : host && !hostAllowsProvider(host, seat.provider) ? "host_provider_unavailable"
          : (excludedProviders.includes(seat.provider) && !alternativeAccepted) || alternativeRefused ? "independent_provider_required" : null;
  const launchable = authorized && !seatReason && Boolean(seat?.provider && seat?.modelId);
  const reasonCode = !selection?.team || selection?.unreadable ? "team_selection_unreadable"
    : state === "none" ? "official_team_not_approved"
      : state === "invalid" ? "official_team_approval_invalid"
        : state === "stale" && !roleScoped ? "official_team_approval_stale"
          : approvalAllowsRole ? (authorized ? seatReason : "official_team_execution_not_authorized") : "official_team_approval_unverifiable";
  const why = (launchable ? "The approved official seat is routed for a linked task under active project admission; release grants remain separate."
    : reasonCode === PROVIDER_NOT_IN_TEAM ? `The official seat is on ${seat.provider}, which is not an authorized team provider (${[...authorizedProviderSet(teamProviders)].join(", ")}); nothing is launched and no other team stands in.`
    : OFFICIAL_TEAM_BLOCK_REASON[reasonCode] ?? `The official seat cannot launch (${reasonCode}); no other team stands in.`) + (reasonCode === "official_team_approval_stale" && staleEvents.length
    ? ` Events: ${[...new Set(staleEvents.map((event) => event.event))].join(", ")}.` : "");
  return {
    decision: launchable ? PROJECT_ROUTE_DECISION.ROUTED : PROJECT_ROUTE_DECISION.OFFICIAL_TEAM_BLOCKED, role,
    provider: launchable ? seat.provider : null, model: launchable ? { adapterId: seat.provider, modelId: seat.modelId } : null,
    assignmentSource: launchable ? "officialTeam" : null, strategyFingerprint: null,
    blockedAssignment: null, suggestedAlternative: null, reasonCode, why, agentName: launchable ? seat.nativeAgent.agent : null,
    ...(launchable ? { targetAgent: seat.nativeAgent.agent, targetModel: seat.modelId, effort: seat.effort, provisional: seat.tier === "provisional" || seat.tier === "conditional" } : {}),
    // Honest label: a seat accepted at the alternative level is never reported as provider-level independence.
    ...(launchable && alternativeAccepted ? { reviewIndependence: { level: "alternative", basis: "same provider, different model", reasonCode: alternativeDecision.reasonCode, seatLabel: true } } : {}),
    teamSelection: selection ? { team: selection.team ?? null, scope: selection.scope ?? null, ...(selection.unreadable ? { unreadable: true } : {}) } : null,
    officialTeam: selection?.team ? {
      approval: approval ? { state, version: approval.version ?? null, approvalFingerprint: approval.approvalFingerprint ?? null,
        compositionFingerprint: approval.compositionFingerprint ?? null, staleEvents, ...(approval.reason ? { reason: approval.reason } : {}) } : { state },
      seat, launchable, execution: { authorized: launchable, reasonCode: launchable ? null : authorized ? reasonCode : "official_team_execution_not_authorized" },
      // Additive: the four separate states of the seat (never one derived from another) and the grants, all false.
      ...(standing ? { standing: { provider: standing.approval.provider, qualification: { state: standing.qualification.state, code: standing.qualification.code, source: standing.qualification.source },
        availability: standing.availability.state, eligibility: standing.eligibility, continuity: standing.continuity, grants: standing.grants } } : {})
    } : null
  };
}

const ROUTABLE_ENTITLEMENTS = new Set([ENTITLEMENT.ALLOWED, ENTITLEMENT.NOT_APPLICABLE]);
// Access policy: for adapters whose only proof is the entitlement map, an absent entry is NO EVIDENCE, never granted access.
const NO_ACCESS_EVIDENCE = "no_evidence";

function assignmentRef(model, assignmentSource) {
  if (!model) return null;
  return { provider: model.adapterId, model, assignmentSource };
}

const REPROBE_HINT = "Run kairo team verify-access --refresh to re-probe.";
// S7: later notes (rejections, band, context) must not bury the recovery sentence.
function hintLast(route) {
  if (typeof route.why !== "string" || !route.why.includes(` ${REPROBE_HINT}`) || route.why.endsWith(REPROBE_HINT)) return route;
  return { ...route, why: `${route.why.replace(` ${REPROBE_HINT}`, "")} ${REPROBE_HINT}` };
}

/**
 * Live entitlement gate: only when `modelEntitlement[model.adapterId][model.modelId]`
 * is PRESENT and status is denied or unverified. A missing key (empty `{}`,
 * or the adapter/model absent) does not gate adapters proven another way; for
 * an adapter whose only proof is this map (Claude) it is "no access evidence"
 * and blocks. Namespaced by adapterId so two adapters that happen to share a raw
 * modelId (e.g. Cursor proxying a Claude model under the same id) never
 * collide.
 * @param {object} model
 * @param {Record<string, Record<string, {status?: string, reason?: string|null}>>} modelEntitlement - adapterId -> modelId -> entitlement
 * @returns {{status: string, reason: string|null}|null}
 */
function blockingEntitlement(model, modelEntitlement) {
  // Billing first (slice 1): an allowed entitlement proves access, never subscription inclusion.
  const billing = catalogRowBillingGate(model);
  if (billing) return { status: BILLING_BLOCKED, reason: billing.message, temporary: false, billing };
  const entry = modelEntitlement?.[model?.adapterId]?.[model?.modelId];
  if (!entry || typeof entry !== "object") {
    return requiresEntitlementProof(model?.adapterId)
      ? { status: NO_ACCESS_EVIDENCE, reason: "no access evidence for this model", temporary: false }
      : null;
  }
  if (entry.status === ENTITLEMENT.DENIED || entry.status === ENTITLEMENT.UNVERIFIED) {
    return {
      status: entry.status,
      reason: entry.reason == null ? null : String(entry.reason),
      temporary: entry.limit === "temporary"
    };
  }
  return null;
}

/**
 * Fallback may only be suggested when it is currently automatically
 * executable AND its entitlement is allowed/not_applicable. A missing key is
 * accepted only for adapters proven another way; an adapter whose proof is
 * the entitlement map has no access evidence without it. Denied/unverified
 * fallbacks stay null.
 */
function routableAlternative(model, eligibility, modelEntitlement = {}) {
  if (!model) return null;
  return accessExclusionReason(model, eligibility, modelEntitlement) === null ? { provider: model.adapterId, model } : null;
}

/**
 * Why a candidate cannot be routed automatically right now, or null when it can: the one access predicate behind routableAlternative,
 * with the cause kept apart (S26 must tell quota, policy, an unverified entitlement and absent evidence apart, never one generic reason).
 * A non-Claude adapter needs no per-model entitlement entry; its live eligibility is its access evidence.
 */
export function accessExclusionReason(model, eligibility, modelEntitlement = {}) {
  if (!isAutomatic(model)) return "not_automatic";
  if (catalogRowBillingGate(model)) return BILLING_BLOCKED;
  const provider = eligibility?.[model.adapterId];
  if (provider?.ok !== true) {
    if (!provider) return "provider_access_unverified";
    // The structured cause decides; a bare limit with no cause keeps the exhausted reading.
    if (provider.cause === "quota_reserve") return "provider_quota_reserve";
    if (provider.cause === "rate_limited") return "provider_rate_limited";
    if (provider.cause === "quota_exhausted") return "provider_quota_exhausted";
    if (provider.cause === "evidence_expired") return "provider_evidence_expired";
    if (provider.cause === "policy_excluded") return "provider_not_automatic";
    if (provider.cause === "access_unknown") return "provider_access_unverified";
    return provider.limit && !provider.cause ? "provider_quota_exhausted" : "provider_unavailable";
  }
  const entry = modelEntitlement?.[model.adapterId]?.[model.modelId];
  if (entry && typeof entry === "object" && !ROUTABLE_ENTITLEMENTS.has(entry.status)) return `entitlement_${entry.status === ENTITLEMENT.DENIED ? "denied" : "unverified"}`;
  if (!(entry && typeof entry === "object") && requiresEntitlementProof(model.adapterId)) return "entitlement_unverified";
  return null;
}

const modelKey = model => `${model.adapterId}/${model.modelId}`;

/**
 * D1 (2026-12-07): the comparable, quota-adjusted profile of each model: capability (`utility`, the pool's capability
 * ranking value) and quota-adjusted cost (withQuotaCosts, the selector's cost weight). Prices missing on a pool member
 * come from the price catalog. Returns a Map keyed by modelKey.
 */
function efficiencyProfiles(models, providerCapacity, priceCatalog = null) {
  const priced = new Map((Array.isArray(priceCatalog) ? priceCatalog : []).filter(row => row?.adapterId && row?.modelId).map(row => [modelKey(row), row]));
  const resolvePrice = (model, key) => model[key] ?? priced.get(modelKey(model))?.[key];
  const entries = withQuotaCosts(models.map(model => ({ model })), providerCapacity ?? {}, resolvePrice);
  return new Map(entries.map(entry => [modelKey(entry.model), {
    capability: Number.isFinite(entry.model.utility) ? entry.model.utility : null,
    cost: entry.quotaCostWeight, quotaPolicy: entry.quotaPolicy
  }]));
}

/**
 * D1: `member` is a near-equivalent of `reference` when it is neither materially weaker nor materially costlier: its
 * capability trails by at most the role's near-equivalence band and its quota-adjusted cost exceeds by at most the band
 * (both relative to the reference). An unknown cost is comparable only with another unknown cost.
 */
function nearEquivalentProfile(member, reference, band) {
  if (!member || !reference) return false;
  // An unknown capability (a model outside the ranked pool) is not evidence of a gap.
  if (member.capability != null && reference.capability != null
    && reference.capability - member.capability > Math.abs(reference.capability) * band) return false;
  if (!Number.isFinite(reference.cost)) return !Number.isFinite(member.cost);
  return Number.isFinite(member.cost) && member.cost - reference.cost <= Math.abs(reference.cost) * band;
}

/**
 * Per-task distribution over the qualified pool. Returns null (today's
 * behavior, no trace) when no pool was supplied or a single safe pool member
 * needs no distribution. Pressure uses the same live test as quota rerouting;
 * when no safe candidate remains, leave the existing reroute path in control.
 */
function distributeAcrossPool({ role, pool, ledger, capacity, providerCapacity, now, eligibility, modelEntitlement, preferred = null, priceCatalog = null, keepKey = null, requalified = null }) {
  if (pool == null) return null;
  if (!Array.isArray(pool)) return { applied: false, reason: "Distribution skipped: pool unavailable." };
  if (ledger != null && !Array.isArray(ledger)) return { applied: false, reason: "Distribution skipped: run ledger unavailable." };
  const seen = new Set();
  const unqualified = [];
  const candidates = pool.filter(m => {
    if (!m || typeof m !== "object" || !m.adapterId || !m.modelId || seen.has(modelKey(m))) return false;
    if (!routableAlternative(m, eligibility, modelEntitlement)) return false;
    // H1 (2026-12-07): a cached pool member is requalified against the role's current floor before it may rotate in.
    if (requalified && !requalified(m)) { unqualified.push(modelKey(m)); return false; }
    seen.add(modelKey(m));
    return true;
  });
  // S19: a light role rotates inside each provider's light price band. Bands come from the provider's full priced
  // catalog (tierBandPool); a narrowing that would empty the pool is ignored.
  let bandNotice = "";
  let bandPool = candidates;
  if (priceCatalog && currentRegistry()[role]?.tier === "light") {
    const banded = tierBandPool(candidates, priceCatalog, "light");
    // An explicit override seat keeps its own model whatever its band (keepKey).
    const kept = new Set([...banded.pool.map(modelKey), ...(keepKey ? [keepKey] : [])]);
    const narrowed = candidates.filter(m => kept.has(modelKey(m)));
    if (narrowed.length && narrowed.length < candidates.length) {
      bandPool = narrowed;
      bandNotice = ` Price band narrowing removed ${candidates.filter(m => !kept.has(modelKey(m))).map(modelKey).join(", ")}: a light role uses each provider's light price band.`;
      if (banded.note) bandNotice += ` ${banded.note}`;
    }
  }
  const excludedForPressure = bandPool.filter(m => underQuotaPressure(providerCapacity?.[m.adapterId])).map(modelKey);
  const safeCandidates = bandPool.filter(m => !underQuotaPressure(providerCapacity?.[m.adapterId]));
  const pressureNotice = excludedForPressure.length
    ? ` Excluded ${excludedForPressure.join(", ")} for quota pressure.` : "";
  const qualifyNotice = unqualified.length ? ` Excluded ${unqualified.join(", ")}: below the role's current quality floor.` : "";
  if (!safeCandidates.length && excludedForPressure.length) return {
    applied: false, excludedForPressure,
    reason: `Distribution skipped: no pressure-safe candidate; quota re-route applies.${bandNotice}${pressureNotice}${qualifyNotice}`
  };
  if (candidates.length < 2) return unqualified.length ? { applied: false, excludedBelowFloor: unqualified, reason: `Distribution skipped: no qualified peer.${qualifyNotice}` } : null;
  const result = selectDistributedModel({ role, candidates: safeCandidates, capacity, ledger: ledger ?? [], now, preferred, policy: "capacity" });
  if (!result.pick) return { applied: false, reason: result.explanation };
  return {
    applied: true, poolSize: safeCandidates.length, chosen: modelKey(result.pick), pick: result.pick,
    targets: result.targets, actuals: result.actuals, deficits: result.deficits,
    excludedForPressure, ...(unqualified.length ? { excludedBelowFloor: unqualified } : {}),
    reason: result.explanation + bandNotice + pressureNotice + qualifyNotice
  };
}

function blocked(role, strategyFingerprint, why, { blockedAssignment = null, suggestedAlternative = null, ...extra } = {}) {
  return {
    decision: PROJECT_ROUTE_DECISION.WAIT_FOR_PROJECT_TEAM, role, strategyFingerprint, why,
    provider: null, model: null, assignmentSource: null,
    blockedAssignment, suggestedAlternative, ...extra
  };
}

// F5: stable reason codes for a candidate the router did not admit (additive next to the legacy reason strings, which stay
// as they are because tests, hooks and docs read them).
// `entitlement_temporary`: the entitlement is blocked only by a temporary limit (a 429 with retryAfterMs). `entitlement_unverified`:
// the entitlement is stale, never probed or without evidence, i.e. unknown, not lost: its remedy is a re-probe, not reapproval.
const TEMPORARY_REJECTION_CODES = new Set(['quota_exhausted', 'provider_ineligible', 'entitlement_temporary']);

// Below half the sustainable reset pace, preserve headroom by re-routing.
export const QUOTA_REROUTE_PACE_THRESHOLD = 0.5;
function underQuotaPressure(capacity) {
  return capacity?.quotaRemainingPercent === 0 || capacity?.quotaWindows?.some(w => w.remainingPercent === 0)
    // Untimed windows retain raw-percent cost weighting, not a burn-pace signal.
    || (capacity?.quotaWindows?.length
      ? capacity.quotaWindows.some(w => Number.isFinite(w.timeLeftFraction) && w.timeLeftFraction > 0
        && w.paceFactor < QUOTA_REROUTE_PACE_THRESHOLD)
      : typeof capacity?.quotaPaceFactor === "number" && capacity.quotaPaceFactor < QUOTA_REROUTE_PACE_THRESHOLD);
}

// A launch that ran or is running is an assignment; a failed, cancelled or pending row is not.
const ASSIGNED_STATUSES = new Set(["completed", "starting", "running", "in-flight", "in_flight"]);
/** The role's current assignment: its most recent accepted launch inside the hysteresis window, or null. */
function currentAssignment(ledger, role, now) {
  let latest = null;
  for (const row of Array.isArray(ledger) ? ledger : []) {
    if (!row?.adapterId || !row?.modelId || !ASSIGNED_STATUSES.has(row.status) || !Number.isFinite(row.at)) continue;
    if (typeof row.role === 'string' && roleIdsOnRead(row.role)[0] !== role) continue;
    if (row.at > now || now - row.at > ASSIGNMENT_HYSTERESIS.windowMs) continue;
    if (!latest || row.at > latest.at) latest = row;
  }
  return latest;
}

/**
 * Resolves one role to the real model Kairo would delegate to right now,
 * strictly from the approved ProjectStrategy — never the global QUALITY/
 * EFFICIENT team, and never a fabricated fallback.
 *
 * Blocking rules, checked in order:
 * 1. No strategy, or not ACTIVE (suggested/stale), or missing `projectTeam`
 *    entirely (an old strategy built before projectTeam existed) ->
 *    WAIT_FOR_PROJECT_TEAM, no blockedAssignment/suggestedAlternative
 *    (there's no real known assignment to block or suggest around). No
 *    silent migration — a pre-projectTeam strategy must be re-analyzed
 *    and re-approved.
 * 2. The role has no real projectTeam entry, or that entry's model is
 *    null (no real eligible candidate was ever found for it) ->
 *    WAIT_FOR_PROJECT_TEAM, same as above.
 * 3. The assigned model's own real `accessMode` isn't "automatic" (Cursor/
 *    OpenCode Go today, per resolveAccessMode — see isAutomatic) ->
 *    MANUAL_HANDOFF, still naming the real model/provider so the caller
 *    can show a concrete handoff ("Continue in Cursor with <model>"),
 *    never a bare "not supported".
 * 3.5 Live model entitlement (when `modelEntitlement[adapterId][modelId]`
 *    is present and status is denied or unverified) -> WAIT_FOR_PROJECT_TEAM with
 *    blockedAssignment naming the real CLI reason when available.
 *    Empty `{}` skips this gate for adapters proven another way; an absent Claude entry is no evidence (not executable).
 * 4. The assigned provider isn't currently eligible (quota/availability
 *    changed since the strategy was approved) -> WAIT_FOR_PROJECT_TEAM,
 *    with `blockedAssignment` naming the real unavailable model/reason and
 *    `suggestedAlternative` set to the strategy's own PERSISTED fallback
 *    for this role (see project-strategy.js) when that fallback is
 *    itself currently real-eligible and automatically executable —
 *    otherwise honestly null. This module never launches anything itself
 *    — it only ever decides what WOULD run — but by explicit, deliberate
 *    product decision the cockpit caller (app.js's onRequestExecute) does
 *    treat a real suggestedAlternative as automatically executable once
 *    the human has already asked for this task to run, narrating the
 *    substitution into the transcript instead of gating it behind an
 *    extra y/n prompt.
 * Quota pressure, after entitlement but before availability handling, can
 * re-route to a cheapest qualified live candidate. Without one, preserve
 * the existing route and availability gates, adding an explanatory notice.
 * 5. Otherwise -> ROUTED, with the real provider/model/assignmentSource
 *    this role delegates to.
 * @param {object} args
 * @param {string} args.role - given explicitly by the caller, never
 *   inferred from task text.
 * @param {object|null} args.strategy - the persisted ProjectStrategy, or
 *   null when none exists yet.
 * @param {Record<string, {ok: boolean, reason?: string}>} [args.eligibility] -
 *   CURRENT provider eligibility — may have changed since the strategy was
 *   built/approved.
 * @param {Record<string, Record<string, {status?: string, reason?: string|null}>>} [args.modelEntitlement] -
 *   live per-model entitlement, namespaced by adapter (adapterId → modelId → {status, reason}).
 *   Empty `{}` (default) does not gate adapters proven another way (Codex, Cursor, OpenCode); for Claude an absent entry is no access evidence and not executable.
 * @param {object} [args.providerCapacity] - Live quota %, reset windows and pace by provider.
 * @param {object[]} [args.models] - Real scored candidates, not synthetic fallbacks.
 * @param {object[]} [args.priceCatalog] - Full provider catalog for band classification, independent of selection constraints.
 * @param {object|null} [args.registry] - Shared capability evidence.
 * @param {object} [args.roleCapabilities] - Project aptitude requirements.
 * @param {object[]} [args.pool] - Optional qualified candidates for per-task distribution; absent keeps the approved model.
 * @param {object[]} [args.ledger] - Optional run history ({adapterId, modelId, status, at}) feeding the distribution.
 * @param {object} [args.capacity] - Optional capacity override for distribution (defaults to providerCapacity).
 * @param {number} [args.now] - Clock input for the distribution window.
 * @param {boolean} [args.admissionActive] - Default false. True only when the per-project admission contract is active; supplied by core callers from the one admission reader, never from a prompt or option. Active, the one-provider Builder pin and the team-wide Reviewer filter become per-task decisions; any other value keeps every route unchanged.
 * @param {number} [args.contextRemainingPercent] - Optional authoritative session context, informational only.
 * @returns {{decision: "ROUTED"|"MANUAL_HANDOFF"|"WAIT_FOR_PROJECT_TEAM", role: string, provider: string|null, model: object|null, assignmentSource: string|null, strategyFingerprint: string|null, blockedAssignment: {provider: string, model: object, assignmentSource: string}|null, suggestedAlternative: {provider: string, model: object}|null, why: string}}
 */
/**
 * Attach the decision class and, for a per-task replacement, the substitution record. The record is explanatory only: an exception while
 * building it never changes or breaks the route (no record, and a code says why), exactly like the eligibility view.
 */
export function attachRouteSubstitution(route, context, build = withRouteSubstitution) {
  try { return build(route, context); }
  catch { return { ...route, substitutionUnavailable: { code: 'substitution_record_failed' } }; }
}
/**
 * The route for one role, enforcing the hard limit of two roles per model INSIDE one task.
 * `assignedRoles` is the task's occupancy, `[{ role, adapterId, modelId }]` (the roles assigned and still active in this task, see
 * model-cap-occupancy.js); the caller reads it from the task's ledger rows. Without it (absent or empty) this is exactly the route of today.
 * With it, a route that would put a third role on a model identity (F7) is re-resolved with every full model removed from each selection
 * path (approved seat, tier band, rotation, availability fallback, quota reroute, admission, phase, independent review); a replacement is
 * recorded as a `model_cap` task-level substitution. A manual pick on a full model, or no model with room, blocks with
 * `blockedReason: 'model_cap_reached'`, `reapprovalRequired: false` and a remedy. The cap is never an exception and never silently exceeded.
 */
export function resolveProjectRoute({ assignedRoles, ...input }) {
  if (!input.strategy) return resolveBootstrapRoute({ assignedRoles, ...input });
  const first = resolveProjectRouteOnce({ ...input, assignedRoles });
  if (!Array.isArray(assignedRoles) || !assignedRoles.length) return first;
  const strategy = input.strategy;
  const view = createModelCapView({ occupancy: assignedRoles, role: input.role,
    models: [...(input.models ?? []), ...(input.priceCatalog ?? []), ...(input.pool ?? []), ...(strategy?.projectTeam ?? []).flatMap(row => [row?.model, row?.fallback])].filter(Boolean) });
  if (!first.model || !view.isCapped(first.model)) return first;
  const full = first.model;
  const holders = view.holders(full);
  const message = modelCapMessage(full, holders, view.limit);
  const seat = strategy?.status === 'active' && Array.isArray(strategy.projectTeam) ? strategy.projectTeam.find(row => row.role === first.role)?.model ?? null : null;
  const blockedByCap = detail => blocked(first.role, first.strategyFingerprint ?? null,
    `${message} ${detail} Blocked: ${MODEL_CAP_REMEDY}`,
    { blockedAssignment: assignmentRef(full, first.assignmentSource), suggestedAlternative: null, ...(seat ? { approvedModel: seat } : {}),
      reapprovalRequired: false, blockedReason: MODEL_CAP_BLOCKED_REASON, remedy: MODEL_CAP_REMEDY,
      modelCap: { limit: view.limit, holders, blocked: { provider: full.adapterId, modelId: full.modelId } } });
  // A manual pick is the user's explicit choice: it is neither silently allowed past the cap nor silently replaced.
  if (first.assignmentSource === 'manual') return blockedByCap('The manual pick cannot run.');
  const second = resolveProjectRouteOnce({ ...input, assignedRoles, modelCap: view });
  if (![PROJECT_ROUTE_DECISION.ROUTED, PROJECT_ROUTE_DECISION.MANUAL_HANDOFF].includes(second.decision) || !second.model || view.isCapped(second.model)) {
    return blockedByCap(second.decision === PROJECT_ROUTE_DECISION.ROUTED || !second.why ? 'No other eligible model has room.' : `No other eligible model has room (${second.why}).`);
  }
  // The primary cause of a replacement is unchanged (independent review stays independent review); the cap that also shaped the pick is recorded next to it.
  const substitution = second.substitution && second.substitution.cause !== 'model_cap' && Array.isArray(second.substitution.evidence)
    ? { ...second.substitution, evidence: second.substitution.evidence.some(row => row.kind === 'also_applied')
      ? second.substitution.evidence.map(row => row.kind === 'also_applied' ? { ...row, causes: [...new Set([...row.causes, 'model_cap'])] } : row)
      : [...second.substitution.evidence, { kind: 'also_applied', causes: ['model_cap'] }] } : second.substitution;
  return { ...second, ...(substitution ? { substitution } : {}), modelCap: { limit: view.limit, skipped: [{ provider: full.adapterId, modelId: full.modelId, holders }] },
    ...(second.why.includes(message) ? {} : { why: `${second.why} ${message}` }) };
}

/**
 * S26: a repository with no project strategy. The decision stays WAIT_FOR_PROJECT_TEAM with today's text (nothing launches and no
 * approval exists); `bootstrap` carries the provisional, in-memory Default Team (default-team-bootstrap.js) and the route the same role
 * would take through it. Only that ephemeral context routes with `admissionActive: true`, so the team-wide Builder provider veto does not
 * run and independence is decided per task from `excludedProviders` (the effective authors); the reviewer-independence and two-roles-per-model
 * rules are the router's own. Nothing is read from or written to disk here.
 */
function resolveBootstrapRoute({ assignedRoles, ...input }) {
  const legacy = resolveProjectRouteOnce({ ...input, assignedRoles });
  const hosted = hostRouteInputs({ ...input, priceCatalog: input.priceCatalog ?? input.models }, resolveActiveHost({ host: input.activeHost }));
  const eligibility = hosted.eligibility ?? {}, entitlement = input.modelEntitlement ?? {};
  const accessReason = model => accessExclusionReason(model, eligibility, entitlement) ?? true;
  // Stage 02 S3: the provisional team applies the one generation policy (slice 10) over the same rows: a superseded candidate is excluded
  // (justified_legacy only recommends an exception, never authorizes it), and is reported in `excluded` with gate `generation` and its reason.
  const generationInventory = [...(input.priceCatalog ?? []), ...(hosted.models ?? [])];
  const built = buildDefaultTeamBootstrap({ models: hosted.models ?? [], eligibility, registry: input.registry ?? null, providerCapacity: input.providerCapacity,
    teamProviders: input.teamProviders, roleCatalog: input.roleCatalog, routable: accessReason, generationInventory });
  // `constrainProvider` (the --provider option) selects the role's seat from that provider's candidates; without one the route is unconstrained.
  const wanted = typeof input.constrainProvider === "string" && input.constrainProvider ? input.constrainProvider : null;
  let strategy = built.strategy;
  if (strategy && wanted && built.roles.includes(legacy.role) && strategy.projectTeam.find(row => row.role === legacy.role)?.model?.adapterId !== wanted) {
    const only = buildDefaultTeamBootstrap({ models: (hosted.models ?? []).filter(model => model.adapterId === wanted), eligibility, registry: input.registry ?? null,
      providerCapacity: input.providerCapacity, teamProviders: input.teamProviders, roleCatalog: input.roleCatalog, routable: accessReason, generationInventory });
    const swapped = only.team.find(seat => seat.role === legacy.role);
    if (swapped) strategy = { ...strategy, projectTeam: [...strategy.projectTeam.filter(row => row.role !== legacy.role), { role: legacy.role, model: swapped.model, assignmentSource: "bootstrap" }] };
  }
  const seatRoute = strategy && built.roles.includes(legacy.role)
    ? resolveProjectRoute({ ...input, assignedRoles, role: legacy.role, strategy, admissionActive: true }) : null;
  // Persisted quota, access and entitlement are observations with a date, never a guarantee of current availability, and no snapshot launches anything.
  const observed = input.bootstrapEvidence && Number.isFinite(input.bootstrapEvidence.generatedAt) ? new Date(input.bootstrapEvidence.generatedAt).toISOString() : null;
  const seatRouteOut = seatRoute && observed
    ? { ...seatRoute, why: `${seatRoute.why} Quota, access and entitlement were observed ${observed} from persisted routing inputs; this is not a guarantee of current availability.` } : seatRoute;
  const reviews = role => withRoleCatalog(input.roleCatalog, () => currentRegistry()[role]?.independentReview === true);
  const reviewer = bootstrapReviewerStatus({ reviewerRoute: reviews(legacy.role) ? seatRoute : null, hasReviewerSeat: built.team.some(seat => reviews(seat.role)),
    excludedProviders: input.excludedProviders ?? [], unknownAuthorWriters: unknownWriterCount(input.unknownAuthorWriters) });
  const bootstrap = { provisional: true, persisted: false, approved: false, launchPermitted: false, humanConfirmationRequired: true, admissionActive: true,
    responsibilities: built.roles, team: built.team.map(({ model, ...seat }) => ({ ...seat, displayName: model.displayName ?? null })), excluded: built.excluded, withheld: built.withheld,
    unlisted: input.evidenceStale || input.evidenceError ? [] : built.unlisted, reviewer, route: seatRouteOut,
    ...(input.evidenceError ? { evidenceError: input.evidenceError } : {}), ...(input.bootstrapEvidence ? { evidence: input.bootstrapEvidence } : {}) };
  // Evidence that is not current (a local-only read with no fresh persisted inputs) is its own block, never "no eligible Builder".
  if (input.evidenceStale) return { ...legacy, blockedReason: BOOTSTRAP_EVIDENCE_STALE, remedy: BOOTSTRAP_EVIDENCE_STALE_REMEDY, bootstrap, ...(wanted ? { requestedProvider: wanted } : {}),
    why: `${legacy.why} Bootstrap blocked (${BOOTSTRAP_EVIDENCE_STALE}): ${input.evidenceStale}. ${BOOTSTRAP_EVIDENCE_STALE_REMEDY}` };
  if (built.blocked) return { ...legacy, blockedReason: built.blocked.code, remedy: built.blocked.remedy, bootstrap, ...(wanted ? { requestedProvider: wanted } : {}),
    why: `${legacy.why} Bootstrap blocked (${built.blocked.code}): ${built.blocked.remedy}` };
  if (wanted && !(seatRoute?.decision === PROJECT_ROUTE_DECISION.ROUTED && seatRoute.provider === wanted)) {
    const remedy = `Drop --provider ${wanted} or choose a provider with an eligible provisional candidate for ${legacy.role}; then approve a project team with kairo team analyze.`;
    return { ...legacy, blockedReason: BOOTSTRAP_PROVIDER_UNAVAILABLE, remedy, requestedProvider: wanted, bootstrap,
      why: `${legacy.why} The requested provider ${wanted} has no eligible provisional candidate for ${legacy.role} (access, quota, independence for this task or the two-roles-per-model limit). ${remedy}` };
  }
  return { ...legacy, ...(wanted ? { requestedProvider: wanted } : {}), blockedReason: BOOTSTRAP_PROVISIONAL, remedy: BOOTSTRAP_CONFIRM_REMEDY, bootstrap,
    why: `${legacy.why} A provisional bootstrap team is available for discovery only (${built.team.map(seat => `${seat.role}: ${seat.provider}/${seat.modelId}`).join(', ')}); it is not approved, not persisted and launches nothing. ${BOOTSTRAP_CONFIRM_REMEDY}` };
}

function resolveProjectRouteOnce({ contextRemainingPercent, activeHost, ...args }) {
  args = { ...args, role: roleIdsOnRead(args.role)[0], strategy: normalizeRoleDocument(args.strategy) };
  if (args.roleCapabilities) args.roleCapabilities = normalizeRoleCapabilities(args.roleCapabilities);
  const host = resolveActiveHost({ host: activeHost });
  const trace = { distribution: null };
  const hostedInputs = hostRouteInputs({ ...args, priceCatalog: args.priceCatalog ?? args.models }, host);
  let baseRoute = withRoleCatalog(args.roleCatalog, () => resolveRoute(hostedInputs, trace));
  if (baseRoute.provider && !hostAllowsProvider(host, baseRoute.provider)) {
    baseRoute = blocked(args.role, args.strategy?.profileFingerprint ?? null,
      `No qualified model is executable from active host ${host.id} for ${args.role}. Refresh routing inputs or select a compatible model.`);
  }
  let route = trace.distribution && !baseRoute.distribution ? { ...baseRoute, distribution: trace.distribution } : baseRoute;
  // Launch adapters consume the shared predicate's exclusions rather than
  // duplicating role lists or guessing frontier models from their names.
  if (trace.priceBandExclusions?.length) route = { ...route, priceBandExclusions: trace.priceBandExclusions };
  if (trace.generationKept?.length) route = { ...route, generationKept: trace.generationKept };
  if (trace.rejections?.size) {
    const rejections = [...trace.rejections.values()];
    route = { ...route, rejections, why: `${route.why} Rejected alternatives: ${rejections.map(row => `${row.provider}/${row.model}: ${row.reason}${row.detail ? ` (${row.detail})` : ''}`).join('; ')}.` };
  }
  if (trace.tierMigration) route = { ...route, reapprovalRequired: true, migration: trace.tierMigration,
    why: `${route.why} ${formatReapprovalNotice([trace.tierMigration])}` };
  // Stage 02 S5: the transport that launches the routed provider from this host (or null when nothing is routed), beside the host.
  if (host.id) {
    const excluded = hostExcludedProviders(args, host);
    route = { ...route, host, transport: route.provider ? hostTransport(host, route.provider) : null, ...(excluded.length ? { hostExcluded: excluded } : {}) };
  }
  // F5: additive eligibility views for the model this route names (or, when it blocks for reapproval, the approved one).
  const eligibilitySubject = route.model ?? route.approvedModel ?? null;
  // The view is explanatory only: an exception in it never changes or breaks the route (the view is absent and a code says why).
  if (eligibilitySubject && typeof trace.eligibilityFor === 'function') {
    try { route = { ...route, eligibility: trace.eligibilityFor(eligibilitySubject) }; }
    catch { route = { ...route, eligibilityUnavailable: { code: 'eligibility_view_failed' } }; }
  }
  // Stage 02 L12 (additive): a routed model names the kind of evidence it qualified on: confirmed (identity-confirmed role probe), indirect
  // (public intelligence index) or insufficient. Explanatory only: an exception in it never changes the route (the kind is then insufficient).
  if (route.decision === PROJECT_ROUTE_DECISION.ROUTED && route.model && typeof trace.qualificationEvidenceFor === 'function') {
    let evidence;
    try { evidence = trace.qualificationEvidenceFor(route.model); } catch { evidence = qualificationEvidence({ qualified: false, code: 'evidence_view_failed' }); }
    route = { ...route, qualificationEvidence: evidence };
  }
  const seat = args.strategy?.status === 'active' ? args.strategy.projectTeam?.find(row => row.role === args.role) : null;
  if (route.decision === PROJECT_ROUTE_DECISION.ROUTED && isCapabilityAcknowledged(seat) && route.model
      && route.model.adapterId === seat.model.adapterId && route.model.modelId === seat.model.modelId) {
    // The seat match is the same whether the capability is still unverified or already verified by owned evidence: the launch decision needs it in both states
    // (the cache pool holds no unscored model, so only this fact makes the seat's own model representable).
    route = { ...route, acknowledgedSeat: true };
    if (trace.seatCapabilityVerified !== true) {
      route = { ...route, capability: 'unverified', manualAssignment: true,
        why: `${route.why} Capability is unverified for ${route.model.displayName ?? route.model.modelId} in ${args.role}: this is your manual assignment and it gives no capability credit.` };
    }
  }
  if (trace.bandNote) route = { ...route, why: `${route.why} ${trace.bandNote}` };
  // Stage 02 S4: a compatible substitution is never silent; the route says why the approved model does not serve and what the policy allowed.
  const routed = route.decision === PROJECT_ROUTE_DECISION.ROUTED && route.model;
  if (routed && trace.succession) route = { ...route, why: `${route.why} The approved ${trace.approvedModel?.displayName ?? trace.approvedModel?.modelId} is ${trace.succession.detail}; ${route.model.displayName ?? route.model.modelId} qualifies for ${args.role} with its own evidence, so it serves as a compatible substitution inside the approved policy (no per-model approval).` };
  // Stage 03A S24: the scorer's verdict on the approved seat is never silent (additive; the route itself is decided above).
  if (trace.seatQualification) route = { ...route, seatQualification: trace.seatQualification };
  if (routed && trace.policySubstitution) route = { ...route, substitutionRule: trace.policySubstitution.rule,
    why: `${route.why} The approved ${trace.approvedModel?.displayName ?? trace.approvedModel?.modelId} ${trace.policySubstitution.lossText}; ${route.model.displayName ?? route.model.modelId} qualifies for ${args.role} with its own evidence inside the approved policy, so it serves this task as a recorded substitution (no reapproval).` };
  else if (routed && trace.succession) route = { ...route, substitutionRule: SUBSTITUTION_RULE.INSIDE_POLICY };
  if (routed && trace.hysteresis?.yielded) {
    const yielded = trace.hysteresis.yielded;
    route = { ...route, hysteresis: { yielded },
      why: `${route.why} ${args.role} does not keep its current assignment ${yielded.held.modelId}: its utility ${yielded.heldUtility} trails the re-evaluated ${yielded.reevaluated.modelId} (${yielded.reevaluatedUtility}) beyond the ${args.role} near-equivalence band (${yielded.band}), so keeping it would be demonstrably inefficient.` };
  }
  if (routed && trace.hysteresis?.notRetained) {
    const notRetained = trace.hysteresis.notRetained;
    route = { ...route, hysteresis: { notRetained },
      why: `${route.why} ${args.role} does not keep its current assignment ${notRetained.held.modelId}: it no longer clears the role's current quality floor.` };
  }
  if (routed && trace.hysteresis && route.assignmentSource === 'hysteresis') route ={ ...route, why: `${route.why} ${args.role} keeps its current assignment ${route.model.displayName ?? route.model.modelId} (${trace.hysteresis.band} price band, last assigned ${trace.hysteresis.at}): it is still valid, and peers inside a price band are equivalent, so the re-evaluated ${trace.hysteresis.reevaluated.displayName ?? trace.hysteresis.reevaluated.modelId} is no sufficient reason to change.` };
  if (routed && trace.reviewIndependence) {
    const level = reviewIndependenceLevel({ reviewer: route.model, authors: trace.reviewIndependence.levelAuthors ?? trace.reviewIndependence.authors });
    // `seatLabel` is true only for the seat the selector labelled alternative and the ladder accepted: the one same-provider review a task author's provider does not exclude.
    const seatLabel = level === 'alternative' && trace.labelledSeat === modelKey(route.model);
    if (level) route = { ...route, reviewIndependence: { level, authors: trace.reviewIndependence.authors, risks: trace.reviewIndependence.risks, ...(seatLabel ? { seatLabel: true } : {}) } };
  }
  if (trace.authorship) route = { ...route, authorship: trace.authorship };
  if (trace.manualNote) route = { ...route, manualNote: trace.manualNote, why: `${route.why} ${trace.manualNote}.` };
  if (trace.admission) route = { ...route, admission: trace.admission, why: `${route.why} ${trace.admission.reason}` };
  // Independence is claimed only when the selected provider is truly outside every Builder provider.
  if (trace.independence && route.decision === PROJECT_ROUTE_DECISION.ROUTED && route.model && !trace.independence.builderProviders?.has?.(route.model.adapterId)) {
    route = { ...route, independence: 'independent' };
  }
  if (typeof contextRemainingPercent === "number" && Number.isFinite(contextRemainingPercent)
      && contextRemainingPercent >= 0 && contextRemainingPercent <= 100) {
    route = { ...route, contextRemainingPercent, why: `${route.why} Context ${contextRemainingPercent}% left (informational).` };
  }
  // A qualified outside reviewer that exists but cannot run now (quota, temporary limit) is an explicit, still-waiting state with a remedy;
  // the legacy WAIT decision and its text stay as they are.
  if (route.decision === PROJECT_ROUTE_DECISION.WAIT_FOR_PROJECT_TEAM && !route.blockedReason && route.reapprovalRequired !== true && typeof trace.independentUnavailable === 'function') {
    try {
      const unavailable = trace.independentUnavailable();
      if (unavailable) route = { ...route, blockedReason: 'independent_reviewer_unavailable_now', reapprovalRequired: false, remedy: INDEPENDENT_REVIEWER_UNAVAILABLE_REMEDY,
        ...(unavailable.retryAfterMs != null ? { retryAfterMs: unavailable.retryAfterMs } : {}), ...(unavailable.retryAt ? { retryAt: unavailable.retryAt } : {}) };
    } catch { /* explanatory only: the legacy WAIT stands */ }
  }
  // 03A L4: a critical write (a cross-provider risk) is assigned only when an available, independent reviewer exists for every effective author of the change.
  route = withRoleCatalog(args.roleCatalog, () => guardCriticalWrite(route, { ...hostedInputs, role: args.role }));
  // Approved composition, per-task dynamic selection or a lasting loss that needs reapproval: one explicit class and, for a replacement, one record.
  route = attachRouteSubstitution(route, { approvedModel: trace.approvedModel ?? null, trace, providerCapacity: args.providerCapacity, priceCatalog: args.priceCatalog ?? args.models });
  return hintLast(route);
}

/**
 * 03A L4, composition. Before a write whose risk requires another provider is assigned, checkReviewerAvailability judges the routed writer against
 * the available reviewers of the team (its review seats, hydrated from the evidence catalog and filtered by the one access predicate) and against every
 * effective author of the change. With no available, independent reviewer the policy does not degrade: the write is not assigned. Any other route
 * (a role that does not write, a risk that does not require another provider, a route that is already blocked) is returned as it is.
 */
function guardCriticalWrite(route, { role, strategy, eligibility = {}, modelEntitlement = {}, models = [], priceCatalog = [], reviewRisks = [], effectiveAuthors = null }) {
  if (route?.decision !== PROJECT_ROUTE_DECISION.ROUTED || !route.model || currentRegistry()[role]?.builder !== true) return route;
  const risks = (Array.isArray(reviewRisks) ? reviewRisks : []).filter(risk => typeof risk === 'string' && risk);
  if (!effectiveReviewRisks({ role, risks }).some(risk => CROSS_PROVIDER_REVIEW_RISKS.includes(risk))) return route;
  const catalog = [...models, ...priceCatalog];
  const hydrate = candidate => catalog.find(row => row.adapterId === candidate.adapterId && row.modelId === candidate.modelId) ?? candidate;
  const seats = Array.isArray(strategy?.projectTeam) ? strategy.projectTeam.filter(row => currentRegistry()[row.role]?.independentReview === true && row.model?.adapterId) : [];
  const reviewers = [...new Map(seats.map(row => hydrate(row.model)).map(model => [modelKey(model), model])).values()]
    .map(model => ({ provider: model.adapterId, modelId: model.modelId, available: !!routableAlternative(model, eligibility, modelEntitlement) }));
  const supplied = effectiveAuthors && Array.isArray(effectiveAuthors.authors) ? effectiveAuthors : null;
  const check = checkReviewerAvailability({ candidates: [{ provider: route.model.adapterId, modelId: route.model.modelId }], reviewers, risks, role, alternativeAllowed: false,
    ...(supplied ? { authors: supplied.authors, authorsComplete: supplied.complete === true } : {}) });
  const reviewAvailability = { ok: check.ok, critical: check.critical, writers: check.writers, blocked: check.blocked,
    authors: supplied ? { complete: supplied.complete === true, gaps: [...(supplied.gaps ?? [])], count: supplied.authors.length } : null };
  if (check.ok) return { ...route, reviewAvailability };
  const refusals = [...new Set(check.blocked.flatMap(row => row.refusals))].join(', ');
  return blocked(role, route.strategyFingerprint ?? null,
    `${role} would write a change whose risk requires another provider, and no available, independent reviewer can review it (${refusals}); the write is not assigned and nothing was substituted. Blocked: ${NO_INDEPENDENT_REVIEWER_REMEDY}`,
    { blockedAssignment: assignmentRef(route.model, route.assignmentSource), suggestedAlternative: null, approvedModel: route.approvedModel ?? route.model,
      reapprovalRequired: false, blockedReason: 'no_independent_reviewer', remedy: NO_INDEPENDENT_REVIEWER_REMEDY, reviewAvailability });
}

function resolveRoute({ unscoredModels, ownedEvidenceStore = null, ownedEvidenceAccountKey = "default", role, strategy, teamProviders: suppliedTeamProviders, eligibility = {}, modelEntitlement = {}, providerCapacity = {}, models = [], priceCatalog = models, registry = null, roleCapabilities = strategy?.roleCapabilities, pool, ledger, samples, admissionLedger = ledger, capacity: distributionCapacity, now, manualPick = null, excludedProviders = [], unknownAuthorWriters = 0, admissionActive = false, modelCap = null, assignedRoles, aggregateQuota = true, reviewRisks = [], effectiveAuthors = null }, trace) {
  const strategyFingerprint = strategy?.profileFingerprint ?? null;
  // The authorized providers: the resolved teamProviders, else the one default of the provider policy (approval-authority.js authorizedProviderSet). A
  // caller that states none is limited by that default, never "not limited" (03B-L4, rule 3 strict).
  const teamProviders = [...authorizedProviderSet(suppliedTeamProviders)];

  if (!strategy) {
    return blocked(role, strategyFingerprint, "No project strategy exists yet — run /project to analyze and approve one.");
  }
  if (strategy.status !== "active") {
    return blocked(role, strategyFingerprint, `Project strategy is ${strategy.status?.toUpperCase() ?? "UNKNOWN"}, not ACTIVE — approve it before Kairo can delegate automatically.`);
  }
  if (!Array.isArray(strategy.projectTeam)) {
    return blocked(role, strategyFingerprint, "This project strategy was approved before projectTeam existed — re-analyze and approve to enable automatic delegation.");
  }

  const entry = strategy.projectTeam.find((e) => e.role === role);
  if (!entry || !entry.model) {
    return blocked(role, strategyFingerprint, `No real eligible model was assigned to ${role} in this project's team.`);
  }

  let { model, assignmentSource, fallback = null } = entry;
  const approvedModel = model;
  trace.approvedModel = approvedModel;
  if (modelCap) trace.modelCap = { limit: modelCap.limit, holders: modelCap.holders(approvedModel) };
  const qualificationModels = models;
  const projectDemand = storedProjectDemand(strategy);
  model = models.find(candidate => candidate.adapterId === model.adapterId && candidate.modelId === model.modelId) ?? model;
  // Hydrate stored references from the full evidence catalog. Quota and host
  // filtering must not change capability-based frontier classification.
  const catalog = [...priceCatalog, ...(pool ?? []), model, fallback].filter(Boolean);
  const compatibilityCatalog = catalog;
  // Only the newly forbidden frontier/non-authority combination was valid
  // under the previous gate. Preserve that approved identity, not alternatives.
  // The user's acknowledged manual assignment: its own model passes the capability gate and nothing else does because of it.
  // The seat then routes to that model alone: no pool, phase, tier-band, fallback or quota substitute replaces it.
  const isSeatModel = candidate => candidate?.adapterId === approvedModel.adapterId && candidate?.modelId === approvedModel.modelId;
  // The acknowledgement only matters while the capability is actually unverified: with a capability evaluation or valid owned probe evidence
  // for this role the seat is a verified seat and routes exactly like a seat with the same evidence and no acknowledgement (same function,
  // same inputs as the capability gate below).
  const acknowledgedSeat = isCapabilityAcknowledged(entry);
  if (acknowledgedSeat) {
    // The evidence catalog the gates join: a scored or unscored entry for this model. A saved team's model reference carries no evidence status, and a
    // cached route has no unscored models in `models`; the cache's own list of unscored identities (`unscoredModels`) is that join. Only a cache
    // written before that list existed falls back to the status the assignment recorded on the seat itself.
    const unscoredKnown = Array.isArray(unscoredModels) ? unscoredModels.some(isSeatModel) : entry.overrideEvidence?.evidenceStatus === 'unscored';
    const seatEvidenceModel = catalog.find(row => isSeatModel(row) && row.evidenceStatus) ?? (unscoredKnown ? { ...model, evidenceStatus: 'unscored' } : model);
    trace.seatCapabilityVerified = isSeatCapabilityVerified(entry, seatEvidenceModel, role, { store: ownedEvidenceStore, accountKey: ownedEvidenceAccountKey, evidence: entry.decisionEvidence?.ownedEvidence });
  }
  const lockedSeat = acknowledgedSeat && trace.seatCapabilityVerified !== true;
  const tierGrandfathered = candidate => candidate?.adapterId === approvedModel.adapterId
    && candidate?.modelId === approvedModel.modelId
    && modelRoleCompatibility(candidate, role, compatibilityCatalog).reason === 'frontier_non_authority';
  if (tierGrandfathered(model)) {
    const recommendations = buildAiTeam(qualificationModels.filter(candidate => routableAlternative(candidate, eligibility, modelEntitlement)),
      eligibility, registry, { [role]: roleCapabilities?.[role] ?? currentRegistry()[role].capabilities },
      { roleCatalog: { registry: currentRegistry() }, providerCapacity, teamProviders });
    const primary = recommendations.find(row => row.role === role)?.primary;
    const recommended = primary?.available ? primary : null;
    const migrated = tierReapprovalDocument(strategy, compatibilityCatalog, [{ role, primary: recommended }]);
    trace.tierMigration = reapprovalSeats(migrated).find(seat => seat.role === role);
  }
  let builderProvider = null;
  // Per-task admission (S98): providers that wrote for a linked task cannot review it. This only ever adds a
  // filter on top of today's gates, so an empty set leaves every existing decision untouched.
  const excluded = new Set(excludedProviders ?? []);
  // S101: with an active contract (supplied only by core callers from the one admission reader, never from a prompt or an
  // option) the two team-wide vetoes below become per-task decisions. Anything but the literal true keeps today's routes.
  const contractActive = admissionActive === true;
  // Per-task model cap: only a second pass with the task occupancy (resolveProjectRoute) supplies `modelCap`; without it nothing is capped.
  const capped = candidate => !!(modelCap && candidate && modelCap.isCapped(candidate));
  // Stage 02 S4, material change: a provider outside the approved team (`structure.teamProviders`, recorded at formation) is never brought in
  // automatically ("Incorporación de un nuevo proveedor": requires approval, D-OD1). A strategy without the record keeps today's providers.
  const approvedProviders = Array.isArray(strategy.structure?.teamProviders) && strategy.structure.teamProviders.length ? new Set(strategy.structure.teamProviders) : null;
  // 03B B1: the provider question has one answer (approval-authority.js providerAuthority): authorized (the resolved teamProviders or the central default, never "not limited": a
  // strategy without `structure.teamProviders` is limited by the teamProviders argument) and approved (the strategy record). Every candidate path below
  // asks it, the approved seat and a user's own choice included.
  const authorizedProvider = candidate => !!candidate && providerAuthority({ provider: candidate.adapterId, teamProviders }).authorized;
  const authorizationDetail = candidate => `${candidate?.adapterId} is not an authorized team provider (${[...teamProviders].join(', ')}); it is never used for ${role}.`;
  // The standing of one candidate in the approved policy.
  const standingOf = candidate => policyStanding({ approvedProviders, teamProviders, provider: candidate.adapterId, ownEvidence: ownEvidence(candidate) });
  const withinApproval = candidate => !approvedProviders || !candidate || isSeatModel(candidate) || providerAuthority({ provider: candidate.adapterId, teamProviders, approvedProviders }).approved;
  const materialDetail = candidate => `${candidate.adapterId} is not a provider of the approved team (${[...approvedProviders].join(', ')}); adding a provider is a material change that requires approval.`;
  // Stage 02 S4, review independence levels. The authors are the team's Builder seats (model level) and the providers that wrote for this task.
  // V6 stays where it applies; this gate adds what it does not cover: a model never reviews its own work (insufficient), and a review whose task
  // risk requires another provider never takes the alternative level (same provider, different model).
  const reviewsRole = currentRegistry()[role]?.independentReview === true;
  // Recorded task authors (providers) are the authors when present; otherwise the team's Builder seats are the presumed authors.
  const reviewAuthors = !reviewsRole ? [] : excluded.size ? [...excluded].map(provider => ({ provider, modelId: null }))
    : strategy.projectTeam.filter(row => currentRegistry()[row.role]?.builder && row.model?.adapterId).map(row => ({ provider: row.model.adapterId, modelId: row.model.modelId ?? null }));
  const risks = (Array.isArray(reviewRisks) ? reviewRisks : []).filter(risk => typeof risk === 'string' && risk);
  // 03A L4: the effective authorship of the change (every writer with its provider, requested, reported and served model, effort, execution and
  // provenance) decides the independence when a caller supplies it; the presumed Builder seats and the provider exclusions stay as they were.
  const taskAuthorship = reviewsRole && effectiveAuthors && Array.isArray(effectiveAuthors.authors) ? effectiveAuthors : null;
  const decisionAuthors = taskAuthorship?.authors.length ? taskAuthorship.authors : reviewAuthors;
  // 03A L4: the role's own risk joins the caller's and cannot be lowered (effectiveReviewRisks), and completeness is a fact of the authorship, never a
  // caller parameter: the supplied effective authorship states it; recorded provider authors are complete when no writer is unidentified; the presumed
  // Builder seats are the composition's own authors (no change is identified yet), and the launch decision closes on the real authorship at launch.
  const criticalRisk = effectiveReviewRisks({ role, risks }).some(risk => CROSS_PROVIDER_REVIEW_RISKS.includes(risk));
  const authorsComplete = taskAuthorship ? taskAuthorship.complete === true : excluded.size ? unknownWriterCount(unknownAuthorWriters) === 0 : true;
  const exhausted = candidate => {
    const capacity = providerCapacity[candidate.adapterId];
    return capacity?.quotaRemainingPercent === 0 || capacity?.quotaWindows?.some(window => window.remainingPercent === 0)
      || capacity?.exhaustion?.expiresAt > (now ?? Date.now());
  };
  // One effective independence policy (owner decision 2026-12-08). The seat the selector labelled `alternative` (a different model of the Builder's provider, seated because no other
  // provider was viable and sustainable) is judged by the ladder, never by "another provider is configured". It stands only while no other provider is viable NOW: a qualified candidate of
  // another provider (the pool) that is routable and has quota is preferred and used. A provider that wrote for the task excludes the seat only when the ladder refuses it. With a single
  // authorized provider nothing here applies and every provider-level rule stays as it was.
  const builderRefs = strategy.projectTeam.filter(row => currentRegistry()[row.role]?.builder && row.model?.adapterId).map(row => ({ provider: row.model.adapterId, modelId: row.model.modelId ?? null }));
  const labelledAuthors = () => taskAuthorship?.authors.length ? taskAuthorship.authors
    : excluded.size ? [...excluded].flatMap(name => builderRefs.some(ref => ref.provider === name) ? builderRefs.filter(ref => ref.provider === name) : [{ provider: name, modelId: null }])
    : builderRefs;
  let labelledSeat;
  const labelledSeatDecisionNow = () => {
    if (labelledSeat !== undefined) return labelledSeat;
    labelledSeat = null;
    if (!reviewsRole || new Set(teamProviders).size < 2) return labelledSeat;
    const builderSet = new Set(builderRefs.map(ref => ref.provider));
    const decision = labelledSeatDecision({ seat: entry, builders: builderRefs, authors: labelledAuthors(), risks, keyOf: catalog.length ? physicalIdentityKeyOf(catalog) : null, authorsComplete, requireFrozen: true,
      sameProviderAllowed: sameProviderAllowedFor(role, projectDemand) });
    if (!decision?.accepted || !builderSet.has(entry.model.adapterId)) return labelledSeat;
    // Another provider that is viable now takes the review; the label describes the moment the team was formed.
    const outsideViable = [...(Array.isArray(pool) ? pool : []), fallback].filter(Boolean).some(candidate => !builderSet.has(candidate.adapterId) && !excluded.has(candidate.adapterId)
      && authorizedProvider(candidate) && bandAllowedBase(candidate) && routableAlternative(candidate, eligibility, modelEntitlement) && !exhausted(candidate));
    labelledSeat = outsideViable ? null : decision;
    if (labelledSeat) trace.labelledSeat = modelKey(entry.model);
    return labelledSeat;
  };
  const labelledSeatStands = candidate => !!candidate && isSeatModel(candidate) && labelledSeatDecisionNow()?.accepted === true;
  const reviewRefusal = candidate => {
    // With no author at all, a review is refused only for a change that is identified (an effective authorship was supplied) and a cross-provider risk: a route
    // asked with no task describes the composition, which has no change to be authored.
    if (!reviewsRole || !candidate || (!decisionAuthors.length && !(criticalRisk && taskAuthorship))) return null;
    const decision = reviewIndependenceDecision({ reviewer: candidate, authors: decisionAuthors, risks, alternativeAllowed: true, role, authorsComplete });
    // The selector's label already weighed the role's own risk against the demand (an explicit security-critical requirement seats nobody here): the labelled seat is judged by the label.
    if (!decision.accepted && labelledSeatStands(candidate)) return null;
    return !decision.accepted && ['self_review', 'independence_required', 'authors_incomplete', 'author_required'].includes(decision.reasonCode) ? decision : null;
  };
  if (reviewsRole && reviewAuthors.length) trace.reviewIndependence = { authors: reviewAuthors, risks, levelAuthors: decisionAuthors };
  // The record the route carries when the authors matter: a cross-provider risk, or an authorship that is not complete.
  if (taskAuthorship && (criticalRisk || taskAuthorship.complete !== true)) {
    trace.authorship = { complete: taskAuthorship.complete === true, gaps: [...(taskAuthorship.gaps ?? [])], authors: taskAuthorship.authors };
  }
  const bandAllowedBase = candidate => {
    const evidenceModel = catalog.find(row => row.adapterId === candidate?.adapterId && row.modelId === candidate?.modelId && row.evidenceStatus) ?? candidate;
    return (!builderProvider || candidate?.adapterId === builderProvider)
      && (!excluded.has(candidate?.adapterId) || labelledSeatStands(candidate))
      && (isModelCompatibleWithRole(candidate, role, compatibilityCatalog) || tierGrandfathered(candidate))
      && (!seatNeedsCapabilityAcknowledgement(isSeatModel(candidate) ? entry : null, evidenceModel, role, { store: ownedEvidenceStore, accountKey: ownedEvidenceAccountKey, evidence: entry.decisionEvidence?.ownedEvidence })
        || (lockedSeat && isSeatModel(candidate)));
  };
  // A full model is skipped by every path below that asks bandAllowed (pool, fallback, manual, phase, replacement, quota reroute);
  // the price-band exclusions launch adapters read stay the capability facts alone.
  // Stage 02 S3: one generation policy for every routing path. A superseded model (published lifecycle first, catalog lineage second, with
  // proven access to the newer generation now) is outside ordinary selection for this role unless the shared classification finds it
  // justified_legacy here. Ordinary selection only: the user's manual pick, an explicitly assigned (override) seat and a locked
  // acknowledged seat are the user's own choices and keep their model.
  const generation = roleGenerationExclusions({ role, models: qualificationModels, inventory: catalog, registry, roleCapabilities, eligibility, providerCapacity,
    ownedEvidenceStore, accountKey: ownedEvidenceAccountKey, teamProviders, roleCatalog: { registry: currentRegistry() },
    successorAccessible: row => isAutomatic(row) && (block => !block || block.temporary === true)(blockingEntitlement(row, modelEntitlement)) });
  const manualKey = manualPick ? `${manualPick.adapterId}/${manualPick.model}` : null;
  const seatChosenByUser = lockedSeat || entry.assignmentSource === 'override';
  // B3.1a: the explicit Owner choice that keeps a replaced model (approval-authority.js legacyAuthorizationOf), or null. justified_legacy never does.
  const legacyAuthorization = candidate => (candidate ? legacyAuthorizationOf({ manualPick: modelKey(candidate) === manualKey,
    lockedSeat: lockedSeat && isSeatModel(candidate), overrideSeat: entry.assignmentSource === 'override' && isSeatModel(candidate) }) : null);
  const generationRecord = candidate => {
    if (!candidate || !generation.excluded.size) return null;
    const key = `${candidate.adapterId}::${candidate.modelId}`;
    if (!generation.excluded.has(key) || legacyAuthorization(candidate)) return null;
    return generation.records.get(key) ?? { detail: 'superseded; excluded from ordinary selection' };
  };
  const generationAllowed = candidate => !generationRecord(candidate);
  // Stage 03A M1 (B3.1a): the superseded rows this route keeps because the Owner chose them explicitly, with the authorization, the classification
  // (status, basis, successor) and the supersession, so no kept superseded candidate appears unexplained.
  const keptCandidates = new Map([...qualificationModels, ...(Array.isArray(pool) ? pool : []), approvedModel, fallback].filter(Boolean).map(candidate => [`${candidate.adapterId}::${candidate.modelId}`, candidate]));
  const generationKept = [...keptCandidates.entries()].filter(([key, candidate]) => generation.excluded.has(key) && legacyAuthorization(candidate)).map(([key, candidate]) => {
    const record = generation.records.get(key);
    const classified = record?.classified?.[role] ?? {};
    return { provider: candidate.adapterId, modelId: candidate.modelId, authorization: legacyAuthorization(candidate), status: classified.status ?? null, basis: classified.basis ?? null,
      successor: classified.successor ?? null, supersession: record?.supersession ?? null };
  });
  const generationKeptByKey = new Map(generationKept.map(item => [`${item.provider}::${item.modelId}`, item]));
  if (generationKept.length) trace.generationKept = generationKept;
  const bandAllowed = candidate => bandAllowedBase(candidate) && authorizedProvider(candidate) && !capped(candidate) && generationAllowed(candidate) && withinApproval(candidate) && !reviewRefusal(candidate);
  trace.priceBandExclusions = [...new Map(catalog.filter(candidate => !bandAllowedBase(candidate))
    .map(candidate => [modelKey(candidate), { provider: candidate.adapterId, modelId: candidate.modelId }])).values()];
  const compatibilityReason = candidate => {
    if (bandAllowedBase(candidate) && !authorizedProvider(candidate)) return authorizationDetail(candidate);
    if (bandAllowedBase(candidate) && reviewRefusal(candidate)) return reviewRefusal(candidate).reason;
    if (bandAllowedBase(candidate) && !withinApproval(candidate)) return materialDetail(candidate);
    if (bandAllowedBase(candidate) && capped(candidate)) return modelCapMessage(candidate, modelCap.holders(candidate), modelCap.limit);
    if (excluded.has(candidate?.adapterId)) return `${candidate.adapterId} wrote for this task, so it cannot review it independently.`;
    if (builderProvider && candidate?.adapterId !== builderProvider) return `All Builders must use ${builderProvider}; the other provider is reserved for independent review.`;
    const evidenceModel = catalog.find(row => row.adapterId === candidate?.adapterId && row.modelId === candidate?.modelId && row.evidenceStatus) ?? candidate;
    return seatNeedsCapabilityAcknowledgement(isSeatModel(candidate) ? entry : null, evidenceModel, role, { store: ownedEvidenceStore, accountKey: ownedEvidenceAccountKey, evidence: entry.decisionEvidence?.ownedEvidence })
      ? "capability_unverified: a validated local role probe is required for this AA-unmatched model."
      : FRONTIER_LABOR_REASON;
  };
  if (!bandAllowed(model)) trace.bandNote = compatibilityReason(model);
  if (Array.isArray(pool)) pool = pool.filter(bandAllowed);
  if (!bandAllowed(fallback)) fallback = null;

  const builderProviders = new Set(strategy.projectTeam
    .filter(row => currentRegistry()[row.role]?.builder).map(row => row.model?.adapterId).filter(Boolean));
  if (!contractActive && currentRegistry()[role]?.builder && new Set(teamProviders).size === 2
      && (strategy.projectTeam.filter(row => currentRegistry()[row.role]?.builder).length > 1
        || strategy.projectTeam.some(row => currentRegistry()[row.role]?.independentReview))) {
    if (builderProviders.size > 1) return blocked(role, strategyFingerprint,
      "All Builders must use one provider so review can use the other; rebuild and approve the team.");
    builderProvider = [...builderProviders][0] ?? null;
    if ((pool ?? []).some(candidate => !bandAllowed(candidate)) || (fallback && !bandAllowed(fallback))) {
      trace.bandNote = `All Builders must use ${builderProvider}; the other provider is reserved for independent review.`;
    }
    if (Array.isArray(pool)) pool = pool.filter(bandAllowed);
    if (!bandAllowed(fallback)) fallback = null;
  }
  const reviewsBuilders = new Set(teamProviders).size > 1 && currentRegistry()[role]?.independentReview === true && builderProviders.size > 0;
  // Hard gate only while the contract is inactive. Active, a linked Reviewer is limited by excludedProviders alone and an
  // unlinked one only prefers providers outside the Builder providers: no denial and no independence credit.
  const independent = reviewsBuilders && !contractActive;
  const preferOutside = reviewsBuilders && contractActive;
  const independentAllowed = candidate => candidate && (!builderProviders.has(candidate.adapterId) || labelledSeatStands(candidate));
  const outsideFirst = (rows, of = row => row) => { const outside = rows.filter(row => independentAllowed(of(row))); return outside.length ? outside : rows; };
  if (independent) trace.independence = { builderProviders, waitUntil: null };
  // `excludedProviders` is the recorded task authors; `unknownAuthorWriters` counts writers whose provider was not identified. Neither present means the
  // authors are unknown, which the substitution record reports as unverified (never as independence).
  const unknownAuthors = unknownWriterCount(unknownAuthorWriters);
  if (reviewsBuilders || excluded.size || unknownAuthors) trace.independenceEvidence = { mode: independent ? 'builder_provider_veto' : excluded.size || unknownAuthors ? 'task_exclusion' : 'builder_provider_preference', builderProviders: [...builderProviders], excludedProviders: [...excluded], ...(unknownAuthors ? { unknownAuthorWriters: unknownAuthors } : {}) };
  // No eligible, qualified independent reviewer: the review-requiring flow blocks with an explicit remedy. It is not a team change and never an exception.
  const noIndependentReviewer = (levelReason = null) => blocked(role, strategyFingerprint,
    levelReason
      ? `${role} has no eligible, qualified reviewer at the independence level this task requires: ${levelReason} Nothing was substituted; the review stays pending. Blocked: ${NO_INDEPENDENT_REVIEWER_REMEDY}`
      : `${role} needs a reviewer on a provider outside every Builder (${[...builderProviders, ...excluded].join(", ") || "none"}), but no eligible, qualified candidate exists; nothing was substituted. Blocked: ${NO_INDEPENDENT_REVIEWER_REMEDY}`,
    { blockedAssignment: assignmentRef(approvedModel, entry.assignmentSource), suggestedAlternative: null, approvedModel,
      reapprovalRequired: false, blockedReason: 'no_independent_reviewer', remedy: NO_INDEPENDENT_REVIEWER_REMEDY });
  if (lockedSeat && independent && !independentAllowed(model)) {
    return blocked(role, strategyFingerprint,
      `${role} keeps your manual assignment ${model.displayName ?? model.modelId}, but ${role} needs a different provider than every Builder (${[...builderProviders].join(", ")}); it is not replaced by another model.`,
      { blockedAssignment: assignmentRef(model, assignmentSource) });
  }
  // Every later path (admission, manual, phase, distribution and fallback) sees
  // only compatible independent candidates. Quota cannot reopen this gate.
  models = models.filter(candidate => bandAllowed(candidate) && (!independent || independentAllowed(candidate)));
  if (preferOutside) {
    // The preference covers the whole qualified set, not only the pool: the approved model and fallback count too, so a pool
    // that holds only Builder-provider models cannot displace an eligible approved candidate outside them. Soft: with nothing
    // usable outside, every list stays as it is (no denial), and nothing here ever records independence.
    const keyed = rows => [...new Map(rows.filter(Boolean).map(row => [modelKey(row), row])).values()];
    const outside = keyed([...(Array.isArray(pool) ? pool : []), model, fallback])
      .filter(candidate => independentAllowed(candidate) && bandAllowed(candidate) && routableAlternative(candidate, eligibility, modelEntitlement));
    models = outsideFirst(models);
    if (outside.length) {
      if (Array.isArray(pool)) pool = keyed([...pool.filter(independentAllowed), ...outside]);
      if (model && !independentAllowed(model) && !lockedSeat) { model = outside[0]; assignmentSource = 'independent-review'; }
      if (fallback && !independentAllowed(fallback)) fallback = outside.find(candidate => modelKey(candidate) !== modelKey(model)) ?? null;
    } else if (Array.isArray(pool)) pool = outsideFirst(pool);
  }
  if (independent) {
    // 03A L4: a candidate the independence level refuses (a model that wrote the work, or a provider the risk requires outside the authors) never re-enters through this pool.
    pool = (Array.isArray(pool) ? pool : [model, fallback].filter(Boolean)).filter(candidate => independentAllowed(candidate) && !reviewRefusal(candidate));
    if (!independentAllowed(fallback)) fallback = null;
    if (!independentAllowed(model)) {
      model = pool.find(candidate => routableAlternative(candidate, eligibility, modelEntitlement)) ?? pool[0] ?? null;
      assignmentSource = 'independent-review';
    }

  }

  if (lockedSeat && Array.isArray(pool)) pool = [model];

  // Stage 02 S3: every refused candidate carries its own concrete reason. The provider's eligibility reason is a quota or availability
  // fact and never explains a capability or independence refusal; each `unqualified` code states its own cause.
  let qualificationReasons = null;
  const qualificationReasonsMap = () => {
    try {
      qualificationReasons ??= roleQualificationReasons(qualificationModels, registry, { role, roleCapabilities, roleCatalog: { registry: currentRegistry() }, priceCatalog: catalog,
        ownedEvidenceStore, accountKey: ownedEvidenceAccountKey, projectDemand });
    } catch { qualificationReasons = new Map(); }
    return qualificationReasons;
  };
  const qualificationReason = candidate => qualificationReasonsMap().get(`${candidate.adapterId}::${candidate.modelId}`)?.detail ?? `not qualified for ${role} by the role's capability evidence`;
  // The scorer's verdict on the public evidence alone (no owned evidence store): the shared scorer lets a validated local proof qualify a model whatever its public evidence
  // says, so the negative public evidence is read here, where the proof cannot hide it (03B-L6: local evidence never invalidates current negative evidence).
  let publicVerdicts = null;
  const publicVerdictsMap = () => {
    try {
      publicVerdicts ??= roleQualificationReasons(qualificationModels, registry, { role, roleCapabilities, roleCatalog: { registry: currentRegistry() }, priceCatalog: catalog,
        ownedEvidenceStore: null, accountKey: ownedEvidenceAccountKey, projectDemand });
    } catch { publicVerdicts = new Map(); }
    return publicVerdicts;
  };
  const scorerVerdictFor = candidate => {
    if (!candidate) return null;
    const listed = qualificationModels.some(row => row.adapterId === candidate.adapterId && row.modelId === candidate.modelId);
    const verdict = listed ? publicVerdictsMap().get(`${candidate.adapterId}::${candidate.modelId}`) ?? null : null;
    const state = qualificationOf(verdict).state;
    if (state === QUALIFICATION.NOT_QUALIFIED) return verdict;
    if (state === QUALIFICATION.QUALIFIED) return trace.routerQualified?.has(modelKey(candidate)) ? { ...verdict, code: 'scorer_qualified' } : verdict;
    // The evidence does not cover the model: only the store's validated verdict (the one persistent evidence store of the call, read for this account) qualifies it, the same
    // function and inputs as the capability gate. The copy the approval stored on the seat (decisionEvidence.ownedEvidence) is a record of the approval, never qualifying
    // evidence; absent, corrupt or other-account evidence grants nothing and keeps the scorer's verdict (unknown).
    if (isSeatCapabilityVerified(isSeatModel(candidate) ? entry : null, { ...candidate, evidenceStatus: 'unscored' }, role,
      { store: ownedEvidenceStore, accountKey: ownedEvidenceAccountKey, evidence: null })) {
      return { qualified: true, code: 'owned_evidence_pass', source: 'owned_evidence', detail: 'a validated local role proof covers this model' };
    }
    return verdict;
  };
  // A manual gentle-ai pick pins this role: it joins the pool so admission assesses
  // it, and it is kept unless admission rejects it for quota.
  let manualModel = null;
  // An explicitly assigned seat is locked to its own model: a host-file pick naming any other model is never admitted.
  const conflictingPick = lockedSeat && manualPick && !(manualPick.adapterId === approvedModel.adapterId && manualPick.model === approvedModel.modelId);
  if (conflictingPick) trace.manualNote = `host pick ${manualPick.adapterId}/${manualPick.model} ignored: ${role} is an explicitly assigned seat locked to ${approvedModel.adapterId}/${approvedModel.modelId}`;
  else if (manualPick) {
    const { model: known, unresolved } = resolveManualModel(manualPick, [...(Array.isArray(pool) ? pool : []), ...models, model, fallback].filter(Boolean));
    if (independent && !independentAllowed(known ?? manualPick)) trace.manualNote = `manual pick ${manualPick.adapterId}/${manualPick.model} dropped: ${role} must stay independent of the Builder providers ${[...builderProviders].join(", ")}`;
    else if (!known && unresolved) trace.manualNote = unresolved;
    else if (!bandAllowed(known)) trace.manualNote = compatibilityReason(known);
    // 03B rule 8: a manual pick is judged like any candidate: only the scorer's verdict (or a validated local role proof) qualifies it, and it gets no credit for being picked.
    else if (qualificationOf(scorerVerdictFor(known)).state !== QUALIFICATION.QUALIFIED) trace.manualNote = `manual pick ${manualPick.adapterId}/${manualPick.model} is not qualified for ${role} (${qualificationOf(scorerVerdictFor(known)).code ?? 'no qualifying evidence'}); a manual pick gives no qualification`;
    else if (unresolved) trace.manualNote = unresolved;
    else if (!routableAlternative(known, eligibility, modelEntitlement)) trace.manualNote = `manual pick ${manualPick.adapterId}/${manualPick.model} is not routable now`;
    else {
      manualModel = known;
      if (Array.isArray(pool) && !pool.some(candidate => modelKey(candidate) === modelKey(known))) pool = [...pool, known];
    }
  }
  // Qualification is evaluated against the full evidence pool, never a cheap
  // builder cohort or a quota-filtered subset. Approved pool members retain
  // their qualification; new catalog alternatives must pass the shared scorer.
  const alternatives = [...new Map([...catalog, ...qualificationModels, manualModel].filter(Boolean)
    .map(candidate => [modelKey(candidate), candidate])).values()].filter(candidate => !lockedSeat || isSeatModel(candidate) || candidate === manualModel);
  // `callerSupplied` is what the caller handed in (pool, fallback, manual pick, the seat): the router trusts it without scoring it.
  // `routerQualified` is what the router's own scorer qualified: only these may be reported as meeting the quality floor.
  trace.callerSupplied = new Set([model, fallback, ...(pool ?? []), manualModel].filter(Boolean).map(modelKey));
  trace.routerQualified = new Set();
  const qualified = new Set(trace.callerSupplied);
  // The scorer calls `accept` only for candidates that passed its qualification, so every candidate it visits is scored-qualified.
  const scored = accept => candidate => { trace.routerQualified.add(modelKey(candidate)); return accept(candidate); };
  cheapestQualifiedAlternative(qualificationModels, Object.fromEntries(teamProviders.map(provider => [provider, { ok: true }])), registry, {
    role, roleCapabilities, priceCatalog: catalog, ownedEvidenceStore, accountKey: ownedEvidenceAccountKey, projectDemand,
    accept: scored(candidate => { qualified.add(modelKey(candidate)); return false; })
  });
  trace.rejections = new Map();
  // The legacy 'not entitled' label covers three different situations. A temporary limit expires by itself, an unverified or
  // missing entry is unknown (re-probe it), and only a denial (or an unrecognised status, treated conservatively) is a lasting loss.
  const entitlementCode = candidate => {
    const block = blockingEntitlement(candidate, modelEntitlement);
    if (!block) return 'not_entitled';
    if (block.status === BILLING_BLOCKED) return BILLING_BLOCKED;
    if (block.temporary) return 'entitlement_temporary';
    return block.status === ENTITLEMENT.DENIED ? 'not_entitled' : 'entitlement_unverified';
  };
  // The legacy `reason` string is unchanged; `code` is the verifiable cause behind it (four different causes share 'unqualified').
  const rejectionCause = candidate => {
    if (!authorizedProvider(candidate)) return { reason: 'provider not authorized', code: PROVIDER_NOT_IN_TEAM, detail: authorizationDetail(candidate) };
    const billing = catalogRowBillingGate(candidate);
    if (billing) return { reason: 'blocked by billing', code: BILLING_BLOCKED, detail: billing.message };
    const superseded = generationRecord(candidate);
    if (superseded) return { reason: 'superseded', code: 'generation_superseded', detail: superseded.detail };
    if (!withinApproval(candidate)) return { reason: 'material change', code: 'material_change', detail: materialDetail(candidate) };
    if (!isModelCompatibleWithRole(candidate, role, compatibilityCatalog) && !tierGrandfathered(candidate)) return { reason: 'outside band', code: 'outside_band' };
    if (!bandAllowedBase(candidate) || (independent && !independentAllowed(candidate)) || !qualified.has(modelKey(candidate))) {
      const code = builderProvider && candidate?.adapterId !== builderProvider ? 'provider_unity_veto'
        : excluded.has(candidate?.adapterId) ? 'independence_excluded'
        : independent && !independentAllowed(candidate) ? 'independence_veto'
        : !bandAllowedBase(candidate) ? 'capability_unverified' : 'not_in_qualified_set';
      return { reason: 'unqualified', code };
    }
    const review = reviewRefusal(candidate);
    if (review) return { reason: 'independence', code: review.reasonCode, detail: review.reason };
    if (capped(candidate)) return { reason: 'model cap', code: 'model_cap', detail: modelCapMessage(candidate, modelCap.holders(candidate), modelCap.limit) };
    const entitlement = modelEntitlement[candidate.adapterId]?.[candidate.modelId];
    if (entitlement && !ROUTABLE_ENTITLEMENTS.has(entitlement.status)) return { reason: 'not entitled', code: entitlementCode(candidate) };
    if (!entitlement && requiresEntitlementProof(candidate.adapterId)) return { reason: 'not entitled', code: entitlementCode(candidate) };
    if (!isAutomatic(candidate)) return { reason: 'unqualified', code: 'not_automatic' };
    // Non-quota ineligibility (CLI missing, unavailable) never contributes a reset wait.
    const ineligible = eligibility[candidate.adapterId];
    if (ineligible?.ok === false && ineligible.cause && !['quota_exhausted', 'quota_reserve'].includes(ineligible.cause)) return { reason: 'unqualified', code: 'provider_ineligible' };
    if (exhausted(candidate) || ['quota_exhausted', 'quota_reserve'].includes(eligibility[candidate.adapterId]?.cause)) return { reason: 'exhausted', code: 'quota_exhausted' };
    if (eligibility[candidate.adapterId]?.ok !== true) return { reason: 'unqualified', code: 'provider_ineligible' };
    return null;
  };
  const rejection = candidate => rejectionCause(candidate)?.reason ?? null;
  // F5: the three eligibility views for one candidate (additive on the route result). Capability and aptitude read only what
  // the approved seat recorded; the persistent aptitude store is never read here. Identity and containment are not
  // evaluated by a route (they are confirmed per launch), so they are reported as unevaluated, never as passed.
  trace.eligibilityFor = candidate => {
    const cause = rejectionCause(candidate);
    const code = cause?.code;
    const entitlementBlock = blockingEntitlement(candidate, modelEntitlement);
    const evidenceRow = catalog.find(row => row.adapterId === candidate.adapterId && row.modelId === candidate.modelId && row.evidenceStatus);
    const recorded = isSeatModel(candidate) ? entry.decisionEvidence : null;
    return buildEligibilityView({
      role, model: candidate,
      capability: { compatibility: modelRoleCompatibility(candidate, role, compatibilityCatalog), coverage: coverageFromDecisionEvidence(recorded), evidenceStatus: evidenceRow?.evidenceStatus ?? candidate.evidenceStatus ?? null },
      aptitude: recorded?.ownedEvidence ?? null,
      gates: {
        access: entitlementBlock ? { ok: false, code: { not_entitled: ELIGIBILITY_REASON.NOT_ENTITLED, entitlement_temporary: ELIGIBILITY_REASON.ENTITLEMENT_TEMPORARY, entitlement_unverified: ELIGIBILITY_REASON.ENTITLEMENT_UNVERIFIED, [BILLING_BLOCKED]: BILLING_BLOCKED }[entitlementCode(candidate)], detail: entitlementBlock.reason ?? entitlementBlock.status } : { ok: true },
        band: code === 'outside_band' ? { ok: false, code: ELIGIBILITY_REASON.OUTSIDE_BAND } : { ok: true },
        providerContract: ['provider_unity_veto', 'independence_excluded', 'independence_veto', 'not_automatic'].includes(code)
          ? { ok: false, code: code === 'provider_unity_veto' ? ELIGIBILITY_REASON.PROVIDER_UNITY_VETO : code } : { ok: true },
        quota: code === 'quota_exhausted' ? { ok: false, code: ELIGIBILITY_REASON.QUOTA_EXHAUSTED } : { ok: true }
      }
    });
  };
  const recordRejection = (candidate, reason, detail = null, code = null) => {
    trace.rejections.set(modelKey(candidate), { provider: candidate.adapterId, model: candidate.modelId, reason, ...(code ? { reasonCode: code } : {}), ...(detail ? { detail } : {}) });
  };
  // Stage 02 L12: the kind of evidence behind a routed model's qualification, read from the same stages (the rule itself is unchanged).
  trace.qualificationEvidenceFor = candidate => qualificationEvidence(qualificationReasonsMap().get(`${candidate.adapterId}::${candidate.modelId}`) ?? null);
  const unqualifiedDetail = (candidate, code) => {
    if (code === 'provider_unity_veto') return `All Builders must use ${builderProvider}; ${candidate.adapterId} is reserved for independent review.`;
    if (code === 'independence_excluded') return `${candidate.adapterId} wrote for this task, so it cannot review it independently.`;
    if (code === 'independence_veto') return `${role} needs a provider outside every Builder provider (${[...builderProviders].join(', ')}).`;
    if (code === 'capability_unverified') return 'a validated local role probe is required for this AA-unmatched model.';
    if (code === 'not_in_qualified_set') return qualificationReason(candidate);
    if (code === 'not_automatic') return `${candidate.adapterId} is not executable by Kairo automatically (access mode ${candidate.accessMode ?? 'unknown'}).`;
    return null;
  };
  for (const candidate of alternatives) {
    const cause = rejectionCause(candidate);
    if (cause) recordRejection(candidate, cause.reason, cause.detail ?? (cause.reason === 'unqualified' ? unqualifiedDetail(candidate, cause.code) : null)
      ?? modelEntitlement[candidate.adapterId]?.[candidate.modelId]?.reason
      ?? (requiresEntitlementProof(candidate.adapterId) && !modelEntitlement[candidate.adapterId]?.[candidate.modelId] ? 'no access evidence' : eligibility[candidate.adapterId]?.reason), cause.code);
  }
  const persistentSeats = strategy.projectTeam;
  const approvedCap = [strategy.modelRoleCap, ...persistentSeats.map(row => row?.selection?.modelRoleCap)].filter(value => Number.isFinite(value) && value > 0);
  const capLimit = approvedCap.length ? Math.min(...approvedCap) : null;
  // Rule 9: every persistent substitution (the four rules and the generation succession) never gives one physical model (modelIdentityKey: an alias and an effort
  // level are the same model) more seats than the approved cap. The seats counted are the persistent assignments that exist in the other roles (a substitution does
  // not reset the count; a Master seat of the team counts like any other); a per-task distribution pick is not a seat.
  const persistentCapRefusal = candidate => {
    const standing = capStanding({ candidate, role, seats: persistentSeats, limit: capLimit });
    return standing.within ? null : { reason: 'model cap', code: MODEL_CAP_REASON,
      detail: `${candidate.adapterId}/${candidate.modelId} already holds ${standing.held} persistent seat${standing.held === 1 ? '' : 's'} of the approved team (the cap is ${standing.limit} per physical model)` };
  };
  // The candidates a persistent substitution refused for the cap: the blocked answers carry them (cause model_cap) so a refusal is never silent.
  const capRefused = new Map();
  const withinPersistentCap = candidate => {
    const refusal = persistentCapRefusal(candidate);
    if (refusal) {
      recordRejection(candidate, refusal.reason, refusal.detail, refusal.code);
      capRefused.set(modelKey(candidate), { provider: candidate.adapterId, modelId: candidate.modelId, reasonCode: refusal.code, detail: refusal.detail });
    }
    return !refusal;
  };
  const capRefusedExtra = () => capRefused.size ? { substitutionRefused: { cause: MODEL_CAP_REASON, candidates: [...capRefused.values()] } } : {};
  // Stage 02 S4: once a superseded seat is replaced, only candidates with evidence of their own for this role (the shared scorer qualified
  // them in this call) may serve it: an approved model's aptitude is never inherited, and a caller pool alone is no evidence.
  let successionEvidenceOnly = false;
  const ownEvidence = candidate => !!candidate && trace.routerQualified.has(modelKey(candidate));
  const allRoutable = () => alternatives.filter(candidate => !rejection(candidate) && (!successionEvidenceOnly || ownEvidence(candidate)));
  // Stage 02 S3: a superseded approved seat is never selected while a newer generation of its family is accessible. It is a lasting
  // loss of ordinary admissibility, so the existing rule for one applies: nothing is substituted, reapproval is required, and the best
  // current candidate is a recommendation only. With no eligible current candidate the role waits and says why.
  const seatSuperseded = generationRecord(model);
  if (seatSuperseded && isSeatModel(model) && !manualModel) {
    const usable = candidate => candidate && bandAllowed(candidate) && (!independent || independentAllowed(candidate)) && !rejection(candidate) && withinPersistentCap(candidate);
    const eligibleNow = [...new Map([...(pool ?? []), fallback, ...allRoutable()].filter(usable).map(candidate => [modelKey(candidate), candidate])).values()]
      .sort((a, b) => (Number.isFinite(b.utility) ? b.utility : 0) - (Number.isFinite(a.utility) ? a.utility : 0));
    // Stage 02 S4: a successor or alternative that qualifies for this role with its own evidence is a compatible substitution inside the
    // approved policy (same role, scope, permissions and policies): it is taken automatically and recorded, without a per-model approval.
    const successor = eligibleNow.find(ownEvidence) ?? null;
    if (successor) {
      trace.succession = { supersession: seatSuperseded.supersession ?? null, detail: seatSuperseded.detail };
      model = successor;
      assignmentSource = 'generation-succession';
      successionEvidenceOnly = true;
      if (Array.isArray(pool)) pool = pool.filter(ownEvidence).length ? pool.filter(ownEvidence) : [successor];
      if (fallback && !ownEvidence(fallback)) fallback = null;
    } else {
      // Stage 03A S25: the shared authority decides between a reapproval proposal (an eligible alternative outside the policy: no evidence of
      // its own) and a blocked responsibility (no eligible alternative: reapproval would not resolve it, so none is requested).
      const decision = decideSubstitution({ candidates: eligibleNow.map(candidate => ({ model: candidate, ...standingOf(candidate) })) });
      const recommended = decision.proposal;
      const approvedName = approvedModel.displayName ?? approvedModel.modelId;
      const waiting = [...trace.rejections.values()].filter(row => row.reasonCode !== 'generation_superseded')
        .map(row => `${row.provider}/${row.model}: ${row.reason}${row.detail ? ` (${row.detail})` : ''}`);
      const withoutEvidence = eligibleNow.map(candidate => candidate.displayName ?? candidate.modelId);
      return blocked(role, strategyFingerprint,
        recommended
          ? `${role} keeps no substitute: the approved ${approvedName} is ${seatSuperseded.detail}. Reapproval is required before another model can be used; nothing was substituted. `
            + `Recommended alternative (not applied, not part of the approved team): ${recommended.displayName ?? recommended.modelId}. `
            + `No eligible model qualifies for ${role} with evidence of its own: ${withoutEvidence.join(', ')} ${withoutEvidence.length === 1 ? 'has' : 'have'} none for ${role}; an approved model's aptitude is never inherited.`
          : `${role} is blocked: the approved ${approvedName} is ${seatSuperseded.detail}; nothing was substituted. `
            + `No current-generation candidate is eligible for ${role} now${waiting.length ? `: ${waiting.join('; ')}` : ''}. `
            + `Reapproval would not resolve it; ${role} routes again when a current-generation candidate becomes eligible.`,
        { blockedAssignment: assignmentRef(model, assignmentSource), suggestedAlternative: null, reapprovalRequired: decision.reapprovalRequired, approvedModel: model,
          blockedReason: 'generation_superseded', supersession: seatSuperseded.supersession ?? null, substitutionRule: decision.rule, ...capRefusedExtra(),
          ...(decision.gap && recommended ? { policyGap: decision.gap } : {}),
          ...(recommended ? { recommendation: { provider: recommended.adapterId, model: recommended, assignmentSource: 'recommendation', applied: false } } : {}) });
    }
  }
  // Stage 03A S24: the router's own scorer re-evaluates the approved seat instead of trusting it. The scorer's verdict on the seat is always
  // reported (`seatQualification`). When the approval recorded the seat as qualified (its decision evidence, not provisional) and the
  // scorer's evidence now covers the seat without qualifying it for the role, the seat has LOST its qualification and the shared authority
  // applies the substitution rules (S25). A seat the evidence does not cover is unknown, not lost; a seat approved without recorded qualifying
  // evidence never had a qualification to lose: both route as before, with the verdict reported. The user's own choices (a manual pick, an
  // explicitly assigned or locked seat) and a frontier seat kept by the tier grandfathering keep their model.
  // 03B B2 (rules 5 to 7): the approved seat is judged through the one authority. Its qualification is the scorer's verdict alone (the seat, its approval
  // record, a cached pool row and a manual pick give none; evidence that does not cover the model is unknown). A seat that is not qualified routes only
  // under an existing express continuity policy (a standard seat, an acknowledged manual assignment), which names itself and gives no credit; otherwise
  // the four rules apply, whether or not the approval recorded decision evidence. A user's own choice keeps its model preference and the band and
  // generation exemptions already decided, nothing else.
  const seatContinuity = isStandardSeat(entry) ? CONTINUITY_POLICY.STANDARD_SEAT : lockedSeat ? CONTINUITY_POLICY.ACKNOWLEDGED_MANUAL : null;
  const seatStandingNow = !manualModel && !seatSuperseded && isSeatModel(model) ? seatStanding({ role, candidate: model, teamProviders,
    approvedProviders, approvedSeat: true, verdict: scorerVerdictFor(model), continuity: seatContinuity,
    requirementsMet: isModelCompatibleWithRole(model, role, compatibilityCatalog) || tierGrandfathered(model), cap: { seats: persistentSeats, limit: capLimit } }) : null;
  const recordedQualified = !!entry.decisionEvidence && typeof entry.decisionEvidence === 'object' && entry.decisionEvidence.isProvisional !== true;
  const seatLoss = seatStandingNow && seatStandingNow.qualification.code !== 'outside_band' ? seatNeedsSubstitution(seatStandingNow) : { required: false, code: null };
  if (seatStandingNow && seatStandingNow.qualification.state !== QUALIFICATION.QUALIFIED) {
    const { qualification, continuity } = seatStandingNow;
    trace.seatQualification = { state: seatLoss.required ? seatLoss.code : qualification.state, code: qualification.code, detail: qualification.detail, qualifiedAtApproval: recordedQualified,
      ...(continuity ? { continuity: { policy: continuity.policy, allowed: continuity.allowed, qualificationCredit: false } } : {}) };
  } else if (seatStandingNow?.qualification.source === 'owned_evidence') {
    // A seat qualified by the owned evidence (not the scorer) says so: the qualification, its code and its source (additive).
    const { qualification } = seatStandingNow;
    trace.seatQualification = { state: qualification.state, code: qualification.code, source: qualification.source, detail: null, qualifiedAtApproval: recordedQualified };
  }
  // One replacement of a seat that cannot serve the role (a lost qualification, a provider that is not authorized): the four rules of the shared authority.
  // `loss` states the cause; the answer is a recorded policy substitution (an eligible alternative inside the policy), a reapproval proposal or a blocked
  // responsibility. Returns the blocked route, or null once the substitution is applied.
  const replaceLostSeat = ({ loss, blockedReason, remedy, extra = {} }) => {
    const approvedName = approvedModel.displayName ?? approvedModel.modelId;
    const usable = candidate => candidate && !isSeatModel(candidate) && bandAllowed(candidate) && (!independent || independentAllowed(candidate)) && !rejection(candidate) && withinPersistentCap(candidate);
    const eligibleNow = [...new Map([...(pool ?? []), fallback, ...allRoutable()].filter(usable).map(candidate => [modelKey(candidate), candidate])).values()]
      .sort((a, b) => (Number.isFinite(b.utility) ? b.utility : 0) - (Number.isFinite(a.utility) ? a.utility : 0));
    const decision = decideSubstitution({ candidates: eligibleNow.map(candidate => ({ model: candidate, ...standingOf(candidate) })) });
    if (decision.rule === SUBSTITUTION_RULE.INSIDE_POLICY) {
      trace.policySubstitution = { rule: decision.rule, ...loss };
      model = decision.alternative;
      assignmentSource = 'policy-substitution';
      if (Array.isArray(pool)) pool = pool.filter(candidate => !isSeatModel(candidate));
      if (fallback && isSeatModel(fallback)) fallback = null;
      return null;
    }
    const proposal = decision.proposal;
    return blocked(role, strategyFingerprint,
      proposal
        ? `${role} keeps no substitute: the approved ${approvedName} ${loss.lossText}. The only eligible alternative is outside the approved policy (${decision.gap}): `
          + `Reapproval is required before another model can be used; nothing was substituted. Recommended alternative (not applied, not part of the approved team): ${proposal.displayName ?? proposal.modelId}.`
        : `${role} is blocked: the approved ${approvedName} ${loss.lossText}; nothing was substituted. No eligible alternative qualifies for ${role}; reapproval would not resolve it. ${remedy}`,
      { blockedAssignment: assignmentRef(model, assignmentSource), suggestedAlternative: null, reapprovalRequired: decision.reapprovalRequired, approvedModel: model,
        blockedReason, substitutionRule: decision.rule, ...extra, ...capRefusedExtra(),
        ...(proposal ? { policyGap: decision.gap, recommendation: { provider: proposal.adapterId, model: proposal, assignmentSource: 'recommendation', applied: false } } : {}) });
  };
  // 03B B1: an approved seat whose provider is not an authorized team provider never routes (a locked or explicitly assigned seat included: a user's own
  // choice keeps its model preference, never the authorization). The same four rules decide; the cause is the existing reason code `provider_not_in_team`.
  if (!manualModel && !seatSuperseded && isSeatModel(model) && !authorizedProvider(model)) {
    const detail = authorizationDetail(model);
    qualified.delete(modelKey(model));
    const refused = replaceLostSeat({ loss: { lossCode: PROVIDER_NOT_IN_TEAM, lossDetail: detail, lossText: `is on a provider that is not authorized (${detail})` },
      blockedReason: PROVIDER_NOT_IN_TEAM, remedy: `Authorize the provider or approve a team whose ${role} seat is on an authorized provider.` });
    if (refused) return refused;
  }
  if (seatLoss.required && isSeatModel(model)) {
    const lost = seatLoss.code === QUALIFICATION_LOST;
    const { qualification } = seatStandingNow;
    qualified.delete(modelKey(model));
    recordRejection(model, 'unqualified', qualification.detail ?? qualificationReason(model), seatLoss.code);
    const lossDetail = lost ? `${qualification.code}: ${qualification.detail ?? 'not qualified'}` : `qualification unknown: ${qualification.detail ?? 'the scorer evidence does not cover this model'}`;
    const refused = replaceLostSeat({ loss: { lossCode: seatLoss.code, lossDetail, lossText: lost ? `no longer qualifies for ${role} (${lossDetail})` : `has no qualifying evidence for ${role} (${lossDetail})` },
      blockedReason: seatLoss.code, remedy: `Refresh the role evidence or approve a team whose ${role} seat qualifies.`,
      extra: { qualificationLoss: { code: qualification.code, detail: qualification.detail ?? null, state: qualification.state } } });
    if (refused) return refused;
  }
  // A requirement of independence applies (a Builder-provider veto or a task exclusion; a soft preference does not). When a qualified outside
  // candidate exists and is held back only by quota or a temporary entitlement limit, the review is unavailable now, which differs from absent.
  trace.independentUnavailable = () => {
    if (!independent && !excluded.size) return null;
    const waiting = alternatives.filter(candidate => !excluded.has(candidate.adapterId) && (!independent || independentAllowed(candidate)) && bandAllowed(candidate) && qualified.has(modelKey(candidate)))
      .filter(candidate => ['quota_exhausted', 'entitlement_temporary', 'quota_not_admitted'].includes(rejectionCause(candidate)?.code ?? trace.rejections.get(modelKey(candidate))?.reasonCode));
    if (!waiting.length) return null;
    const clock = now ?? Date.now();
    const at = value => typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN;
    // A temporary-limit hint (`retryAfterMs`) is stable and reported as given. A quota reset is reported as an absolute time (`retryAt`): a
    // relative countdown would make the same route differ on every read.
    const resets = waiting.flatMap(candidate => {
      const capacity = providerCapacity[candidate.adapterId];
      return [at(eligibility[candidate.adapterId]?.limit?.resetsAt), at(capacity?.exhaustion?.expiresAt),
        ...(capacity?.quotaWindows ?? []).filter(window => window?.remainingPercent === 0).map(window => at(window.resetsAtIso ?? window.resetsAt)),
        ...(trace.admission?.candidates ?? []).filter(row => row.provider === candidate.adapterId && row.modelId === candidate.modelId).map(row => at(row.waitUntil))];
    }).filter(time => Number.isFinite(time) && time > clock);
    const hints = waiting.map(candidate => modelEntitlement?.[candidate.adapterId]?.[candidate.modelId]?.retryAfterMs).filter(value => Number.isFinite(value) && value >= 0);
    return { retryAfterMs: hints.length ? Math.min(...hints) : null, retryAt: resets.length ? new Date(Math.min(...resets)).toISOString() : null };
  };

  // The replacement the independent-review rule chose must itself be eligible and qualified. Only a wait for quota or a temporary
  // entitlement limit may remain; anything else (unqualified, not entitled, provider ineligible, not automatic) is never used.
  if (independent && assignmentSource === 'independent-review' && !lockedSeat) {
    const waitOnly = new Set(['quota_exhausted', 'entitlement_temporary']);
    const usable = candidate => !!candidate && independentAllowed(candidate) && bandAllowed(candidate) && (cause => !cause || waitOnly.has(cause.code))(rejectionCause(candidate));
    if (!usable(model)) {
      const peers = [...new Map([model, ...(pool ?? []), fallback, ...alternatives].filter(Boolean).map(candidate => [modelKey(candidate), candidate])).values()]
        .filter(candidate => independentAllowed(candidate) && bandAllowed(candidate));
      const peer = peers.find(candidate => !rejectionCause(candidate)) ?? peers.find(usable);
      if (!peer) return noIndependentReviewer();
      model = peer;
    }
  }

  // A validated manual replacement is a candidate even without an optional
  // distribution pool or persisted fallback. Resolve it before rejecting the team.
  if (!bandAllowed(model)) {
    // A provider that wrote for this task cannot review it: that replacement is the independent-review contract, not a band change.
    const levelRefusal = reviewRefusal(model);
    const independenceDriven = excluded.has(model?.adapterId) || !!levelRefusal;
    if (independenceDriven) trace.substitutionCause = 'independent_review';
    // A replacement forced by the independence level tries the preferred level (another provider) before the alternative level.
    const rank = candidate => levelRefusal && reviewIndependenceLevel({ reviewer: candidate, authors: decisionAuthors }) === 'alternative' ? 1 : 0;
    model = [manualModel, ...(pool ?? []), fallback, ...allRoutable()].filter(Boolean).map((candidate, index) => ({ candidate, index }))
      .sort((a, b) => rank(a.candidate) - rank(b.candidate) || a.index - b.index).map(entry => entry.candidate)
      .find(candidate => candidate && bandAllowed(candidate) && routableAlternative(candidate, eligibility, modelEntitlement))
      ?? cheapestQualifiedAlternative(qualificationModels, eligibility, registry, { role, roleCapabilities, roleCatalog: { registry: currentRegistry() }, projectDemand,
        priceCatalog: catalog, accept: scored(candidate => bandAllowed(candidate) && (!independent || independentAllowed(candidate)) && routableAlternative(candidate, eligibility, modelEntitlement)) });
    // A replacement made to satisfy independence is the independent-review contract, not a band yield.
    assignmentSource = independenceDriven ? 'independent-review' : 'tier-band';
    if (!model) return independenceDriven ? noIndependentReviewer(levelRefusal?.reason ?? null) : blocked(role, strategyFingerprint, `No role-compatible model is available for ${role}.`);
  }
  let admissionApplied = false;
  // The approved model is still the one this role would use when admission starts (no earlier band or independence rule moved it).
  const seatHeld = modelKey(model) === modelKey(approvedModel);

  // Reserve once per other active role and provider, not once per model or retry.
  const activeRolesByProvider = new Map();
  for (const held of aggregateQuota && Array.isArray(assignedRoles) ? assignedRoles : []) {
    const heldRole = typeof held?.role === 'string' ? roleIdsOnRead(held.role)[0] : null;
    if (!heldRole || heldRole === role || !held.adapterId) continue;
    if (!activeRolesByProvider.has(held.adapterId)) activeRolesByProvider.set(held.adapterId, new Set());
    activeRolesByProvider.get(held.adapterId).add(heldRole);
  }
  // Current windows can establish aggregate affordability even without historical samples.
  // Without current windows or historical admission inputs, preserve the legacy route.
  const aggregate = [...activeRolesByProvider.keys()].some(provider => providerCapacity[provider]?.quotaWindows?.length);
  if (aggregate || (Array.isArray(samples) && samples.length && Array.isArray(ledger))) {
    admissionApplied = true;
    const estimates = new Map();
    const costFor = (roleId, provider) => {
      if (!estimates.has(roleId)) estimates.set(roleId, estimateTaskCost({ role: roleId,
        ledger: admissionLedger ?? [], samples: Array.isArray(samples) ? samples : [] }));
      const estimate = estimates.get(roleId);
      return estimate.byProvider[provider] ?? estimate.defaultCost;
    };
    const assessCost = candidate => {
      const provider = candidate.adapterId;
      const reservedCosts = [...(activeRolesByProvider.get(provider) ?? [])].map(roleId => costFor(roleId, provider));
      const result = admit({ candidate, cost: costFor(role, provider), capacity: providerCapacity[provider], now, reservedCosts });
      return { result, reserved: reservedCosts.length > 0 };
    };
    // F5: the approved seat is a candidate of its own. A pool built without it (stale, narrowed or over-cut) must not make
    // admission silently pick another model: the seat is assessed like any member and kept while it stays admissible.
    const poolMembers = (Array.isArray(pool) ? pool : [model])
      .filter(candidate => routableAlternative(candidate, eligibility, modelEntitlement));
    const candidates = seatHeld && !poolMembers.some(isSeatModel) && routableAlternative(model, eligibility, modelEntitlement)
      ? [model, ...poolMembers] : poolMembers;
    const assess = candidate => {
      const { result, reserved } = assessCost(candidate);
      // Unknown observations are not evidence of exhaustion. Keep the chosen
      // in-band model rather than manufacturing WAIT until an unknown reset.
      if (!reserved && !result.admitted && result.reason.includes('is unknown') && !exhausted(candidate)) {
        return { ...result, admitted: true, reason: 'Quota unknown; retaining qualified candidate without a guessed refill.', model: candidate };
      }
      if (!result.admitted) recordRejection(candidate, 'exhausted', result.reason, 'quota_not_admitted');
      return { ...result, model: candidate };
    };
    const assessments = candidates.filter(candidate => !rejection(candidate)).map(assess);
    const seen = new Set(assessments.map(row => modelKey(row.model)));
    // Only widen a narrowed pool when it would otherwise WAIT. Normal
    // distribution and manual preferences keep their previous candidates.
    if (!assessments.some(row => row.admitted)) {
      for (const candidate of allRoutable()) {
        if (!seen.has(modelKey(candidate))) { assessments.push(assess(candidate)); seen.add(modelKey(candidate)); }
      }
    }
    // Exhaustion still supplies a real reset even when eligibility rejects a
    // provider before admission; it must never become an unknown-quota wait.
    for (const candidate of alternatives.filter(candidate => rejection(candidate) === 'exhausted')) {
      if (seen.has(modelKey(candidate))) continue;
      const { result } = assessCost(candidate);
      const reset = Date.parse(eligibility[candidate.adapterId]?.limit?.resetsAt);
      const waitUntil = result.waitUntil ?? (Number.isFinite(reset) ? reset : null);
      // Stage 03A M2: the router rejects this candidate as exhausted (its provider eligibility), whatever the availability check said: the
      // reason states that rejection, never the "Admitted ..." text of an assessment it overrides.
      const known = eligibility[candidate.adapterId]?.reason ?? null;
      assessments.push({ ...result, admitted: false, model: candidate,
        reason: result.reason.includes('is unknown') ? 'Rejected: provider is known exhausted; no current reset is recorded.'
          : result.admitted ? `Rejected: provider is known exhausted${known ? ` (${known})` : ''}; the availability check alone would have admitted it${Number.isFinite(waitUntil) ? `; wait until ${new Date(waitUntil).toISOString()}` : ''}.`
            : result.reason,
        waitUntil });
      seen.add(modelKey(candidate));
    }
    const admitted = assessments.filter(row => row.admitted);
    const score = row => Number.isFinite(row.model.utility) ? row.model.utility : 0;
    const independentAdmitted = independent ? admitted.filter(row => independentAllowed(row.model)) : preferOutside ? outsideFirst(admitted, row => row.model) : admitted;
    const selected = independentAdmitted;
    if (independent) {
      const resets = assessments.filter(row => independentAllowed(row.model) && !row.admitted && Number.isFinite(row.waitUntil)).map(row => row.waitUntil);
      trace.independence.waitUntil = resets.length ? Math.min(...resets) : null;
    }
    const bestNow = [...selected].sort((a, b) => score(b) - score(a))[0];
    const waits = assessments.filter(row => !row.admitted && Number.isFinite(row.waitUntil));
    const earliest = [...waits].sort((a, b) => a.waitUntil - b.waitUntil)[0];
    const wait = !bestNow ? earliest : null;
    // Catalog order first; candidates outside the catalog keep their assessment order after it.
    const order = new Map(assessments.map((row, index) => [row, alternatives.findIndex(candidate => modelKey(candidate) === modelKey(row.model)) >= 0
      ? alternatives.findIndex(candidate => modelKey(candidate) === modelKey(row.model)) : alternatives.length + index]));
    assessments.sort((a, b) => order.get(a) - order.get(b));
    // Stage 03A M1 (B3.1a): a superseded candidate the route keeps by an explicit Owner choice says so on its own admission row.
    const details = assessments.map(({ model: candidate, ...row }) => {
      const kept = generationKeptByKey.get(`${candidate.adapterId}::${candidate.modelId}`);
      return { ...row, modelId: candidate.modelId, ...(kept ? { generation: { status: kept.status, basis: kept.basis, successor: kept.successor, authorization: kept.authorization } } : {}) };
    });
    const reasons = details.map(row => `${row.provider}/${row.modelId}: ${row.reason}`).join(' ');
    trace.admission = { decision: !bestNow ? 'wait' : 'admitted', candidates: details,
      waitUntil: wait?.waitUntil ?? null,
      reason: `${reasons}${wait ? ` Wait until ${new Date(wait.waitUntil).toISOString()}.` : ''}` };
    if (!bestNow) return blocked(role, strategyFingerprint,
      trace.priceBandExclusions.length && !assessments.length
        ? `No role-compatible model is available for ${role}. ${trace.bandNote ?? ""}`
        : 'Task admission cannot fund this delegation now.', { blockedAssignment: assignmentRef(model, assignmentSource) });
    // All admitted band peers remain eligible for distribution.
    pool = selected.map(row => row.model);
    if (!pool.some(candidate => modelKey(candidate) === modelKey(model))) {
      // F5: an approved seat that is no longer admissible is never replaced here. The route blocks, asks for reapproval and
      // reports the best admitted alternative as a recommendation only. `suggestedAlternative` stays null on purpose: the
      // cockpit treats it as executable after one confirmation, which would be the substitution this rule forbids.
      const manualKept = !!manualModel && pool.some(candidate => modelKey(candidate) === modelKey(manualModel));
      const cause = rejectionCause(model);
      // Temporary causes (quota not fundable now, quota exhausted, provider unavailable, a temporary entitlement limit) are the
      // designed admission reroute: it stays, but it is labelled as a replacement below and never described as the approved
      // team. An unverified entitlement is handled just above (re-probe). Every other cause that can still reach this point
      // (entitlement denied, not in the qualified set, not automatic) is a lasting loss of admissibility and needs
      // reapproval. The tier-band, independent-review and builder-provider filters already replaced `model` before admission,
      // so they cannot be the cause here.
      const temporary = !cause || TEMPORARY_REJECTION_CODES.has(cause.code);
      if (seatHeld && !manualKept && cause?.code === 'entitlement_unverified') {
        // An unverified or stale entitlement is unknown, not lost: the remedy is a re-probe, never reapproval. The seat is
        // still not routable for this launch (no entitlement proof) and nothing is substituted in its place.
        const approvedName = approvedModel.displayName ?? approvedModel.modelId;
        const recommended = bestNow.model;
        const detail = blockingEntitlement(model, modelEntitlement)?.reason ?? 'account entitlement unverified';
        return blocked(role, strategyFingerprint,
          `${role} keeps no substitute: the approved ${approvedName} cannot be used until its account entitlement is verified (${detail}); nothing was substituted and reapproval is not needed yet. `
          + `Recommended alternative (not applied, not part of the approved team): ${recommended.displayName ?? recommended.modelId}. ${REPROBE_HINT}`,
          { blockedAssignment: assignmentRef(model, assignmentSource), suggestedAlternative: null,
            approvedModel: model, blockedReason: cause.code, substitutionRule: SUBSTITUTION_RULE.ACCESS_UNKNOWN, refreshEvidence: { ...REFRESH_EVIDENCE },
            recommendation: { provider: recommended.adapterId, model: recommended, assignmentSource: 'recommendation', applied: false } });
      }
      if (seatHeld && !manualKept && !temporary) {
        // Stage 03A S25 (replaces the F5 block): a lasting loss of the approved seat goes to the shared authority. An admitted alternative that
        // qualifies for the role with its own evidence inside the approved policy is substituted automatically and recorded; an admitted
        // alternative outside it is only a reapproval proposal.
        const blockedReason = cause.code;
        const detail = modelEntitlement[model.adapterId]?.[model.modelId]?.reason ?? cause.detail ?? cause.reason;
        const approvedName = approvedModel.displayName ?? approvedModel.modelId;
        const ranked = [...selected].sort((a, b) => score(b) - score(a)).map(row => row.model).filter(candidate => isSeatModel(candidate) || withinPersistentCap(candidate));
        const decision = decideSubstitution({ candidates: ranked.map(candidate => ({ model: candidate, ...standingOf(candidate) })) });
        if (decision.rule === SUBSTITUTION_RULE.INSIDE_POLICY) {
          trace.policySubstitution = { rule: decision.rule, lossCode: blockedReason, lossDetail: detail, lossText: `is no longer admissible (${blockedReason}: ${detail})` };
          model = decision.alternative;
          assignmentSource = 'policy-substitution';
        } else if (decision.rule === SUBSTITUTION_RULE.NO_ELIGIBLE) {
          // Every admitted alternative was refused by the persistent cap (rule 9): nothing may take the seat, so no alternative is recommended (a recommendation
          // would be a model that cannot hold it) and reapproval would not resolve it.
          return blocked(role, strategyFingerprint,
            `${role} is blocked: the approved ${approvedName} is no longer admissible (${blockedReason}: ${detail}); nothing was substituted. No admitted alternative may take the seat within the cap of two persistent seats per physical model; reapproval would not resolve it.`,
            { blockedAssignment: assignmentRef(model, assignmentSource), suggestedAlternative: null, reapprovalRequired: false, approvedModel: model, blockedReason,
              substitutionRule: decision.rule, ...capRefusedExtra() });
        } else {
          const recommended = decision.proposal ?? bestNow.model;
          return blocked(role, strategyFingerprint,
            `${role} keeps no substitute: the approved ${approvedName} is no longer admissible (${blockedReason}: ${detail}). Reapproval is required before another model can be used; nothing was substituted. `
            + `Recommended alternative (not applied, not part of the approved team): ${recommended.displayName ?? recommended.modelId}; it is outside the approved policy (${decision.gap ?? 'evidence_insufficient'}).`,
            { blockedAssignment: assignmentRef(model, assignmentSource), suggestedAlternative: null,
              reapprovalRequired: true, approvedModel: model, blockedReason, substitutionRule: SUBSTITUTION_RULE.OUTSIDE_POLICY, policyGap: decision.gap ?? 'evidence_insufficient', ...capRefusedExtra(),
              recommendation: { provider: recommended.adapterId, model: recommended, assignmentSource: 'recommendation', applied: false } });
        }
      } else {
        model = bestNow.model;
        assignmentSource = 'admission';
      }
    }
  }

  const pinned = !!manualModel && (!admissionApplied || (Array.isArray(pool) && pool.some(candidate => modelKey(candidate) === modelKey(manualModel))));
  if (pinned) { model = manualModel; assignmentSource = 'manual'; }

  // Prefer only a changed phase assignment from the qualified, admitted pool.
  // A phase never expands eligibility or bypasses task admission.
  const phase = currentTeamPhase(strategy.phasePlan, now ?? Date.now()).phase;
  const planned = phase?.team?.find(row => row.role === role)?.model;
  const ideal = strategy.phasePlan?.idealTeam?.find(row => row.role === role)?.model;
  const phaseModel = !pinned && !lockedSeat && planned && modelKey(planned) !== modelKey(ideal ?? approvedModel)
    ? (Array.isArray(pool) ? pool : models).find(candidate => bandAllowed(candidate) && modelKey(candidate) === modelKey(planned)
      && routableAlternative(candidate, eligibility, modelEntitlement)
      && providerCapacity[candidate.adapterId]?.quotaRemainingPercent !== 0
      && !providerCapacity[candidate.adapterId]?.exhaustion) : null;
  if (phaseModel) { model = phaseModel; assignmentSource = 'phase'; trace.phaseWindow = { startsAt: phase.startsAt ?? null, endsAt: phase.endsAt ?? null }; }

  // The pool is limited to the role's compatibility band (a light role's price band is applied at distribution, S19);
  // an approved model outside it (e.g. a demanding model on a light role) yields to the pool.
  if (!pinned && !phaseModel && Array.isArray(pool) && pool.length && !pool.some(candidate => modelKey(candidate) === modelKey(model))) {
    const inBand = pool.filter(candidate => routableAlternative(candidate, eligibility, modelEntitlement))
      .sort((a, b) => (Number.isFinite(b.utility) ? b.utility : 0) - (Number.isFinite(a.utility) ? a.utility : 0))[0];
    // A band yield after an independence-driven replacement keeps the more specific label; the evidence records both.
    if (inBand) { model = inBand; assignmentSource = trace.substitutionCause === 'independent_review' ? 'independent-review' : 'tier-band'; trace.bandYield = true; }
  }

  // H1 (2026-12-07, owner rule: never assign a model below the mandatory floor): cache membership is not qualification. Every cached
  // pool row (and any held assignment) is rechecked by the same scorer against the role's current floor, on the row's own evidence when
  // the evaluated models do not list it; a row the scorer does not qualify (below the floor or unscorable) neither rotates in nor is retained.
  const floorChecked = new Set();
  const floorCandidates = [...new Map([...(Array.isArray(pool) ? pool : []), ...qualificationModels].filter(row => row?.adapterId && row?.modelId)
    .map(row => [modelKey(row), row])).values()];
  cheapestQualifiedAlternative(floorCandidates, Object.fromEntries(teamProviders.map(provider => [provider, { ok: true }])), registry, {
    role, roleCapabilities, priceCatalog: catalog, ownedEvidenceStore, accountKey: ownedEvidenceAccountKey, projectDemand,
    accept: candidate => { floorChecked.add(modelKey(candidate)); return false; }
  });
  const currentFloorQualified = candidate => floorChecked.has(modelKey(candidate));

  // Optional per-task distribution (decision A): when the caller supplies the
  // qualified pool, the most under-served executable member replaces the
  // approved model for this task. Every existing gate below still runs.
  let distributed = !!phaseModel || pinned;
  try {
    // B1 (2026-12-07, owner precision: remove arbitrary C4 rotation): with every quota unknown there is no capacity signal, so
    // distribution is skipped as before and the approved seat stays. H1: every rotation candidate other than the current pick is
    // requalified against the role's current floor (currentFloorQualified).
    const allQuotaUnknown = [model, ...(pool ?? [])].every(candidate => {
      const value = providerCapacity[candidate.adapterId];
      return !Number.isFinite(value?.quotaRemainingPercent) && !value?.quotaWindows?.some(window => Number.isFinite(window.remainingPercent));
    });
    const rotationQualified = candidate => modelKey(candidate) === modelKey(model) || currentFloorQualified(candidate);
    const dist = (phaseModel || pinned || allQuotaUnknown) ? null : distributeAcrossPool({ role, pool, ledger, capacity: distributionCapacity ?? providerCapacity, providerCapacity, now, eligibility, modelEntitlement, preferred: model, priceCatalog: catalog, keepKey: entry.assignmentSource === "override" ? modelKey(approvedModel) : null,
      requalified: rotationQualified });
    if (dist?.applied) {
      const { pick, ...explanation } = dist;
      trace.distribution = explanation;
      distributed = true;
      if (modelKey(pick) !== modelKey(model)) { model = pick; assignmentSource = "distribution"; }
    } else if (dist) {
      trace.distribution = dist;
    }
  } catch (error) {
    trace.distribution = { applied: false, reason: `Distribution skipped: ${error?.message ?? error}.` };
  }

  // Stage 02 S4, decision stability (ASSIGNMENT_HYSTERESIS): without capacity rotation, a re-evaluation that would move the role off its
  // current assignment (its most recent accepted launch in the window) keeps that assignment while it stays valid and sits in the same price
  // band as the re-evaluated pick. Rotation, a manual pick, a phase, a locked seat and a succession keep their own rules.
  if (!distributed && !lockedSeat && !trace.succession && !trace.policySubstitution) {
    const current = currentAssignment(ledger, role, now ?? Date.now());
    if (current && modelKey(current) !== modelKey(model)) {
      const held = [...(Array.isArray(pool) ? pool : []), ...alternatives].find(candidate => modelKey(candidate) === modelKey(current)) ?? null;
      const tiers = providerPriceTiers(catalog);
      const band = held ? tiers.get(modelKey(held)) ?? null : null;
      // H1a: a held assignment is retained only while it passes the same current-floor requalification rotation uses.
      const floorOk = !held || currentFloorQualified(held);
      if (held && !floorOk) trace.hysteresis = { notRetained: { reason: 'below_current_floor', held: { provider: held.adapterId, modelId: held.modelId } } };
      const valid = !!held && floorOk && bandAllowed(held) && (!independent || independentAllowed(held)) && !rejection(held) && isAutomatic(held)
        && !!routableAlternative(held, eligibility, modelEntitlement) && !underQuotaPressure(providerCapacity?.[held.adapterId]) && !exhausted(held)
        && (!admissionApplied || (Array.isArray(pool) && pool.some(candidate => modelKey(candidate) === modelKey(held))));
      // D1 (2026-12-07): hysteresis never keeps a demonstrably inefficient assignment. The held model yields unless it is a
      // near-equivalent of the re-evaluated pick on the comparable quota-adjusted profile (capability and quota-adjusted
      // cost, each within the role's near-equivalence band): the same test rotation applies (M1).
      const nearBand = nearEquivalenceBandFor(role);
      const profiles = held ? efficiencyProfiles([held, model], providerCapacity, catalog) : new Map();
      const heldProfile = held ? profiles.get(modelKey(held)) : null, pickProfile = profiles.get(modelKey(model));
      const heldUtility = heldProfile?.capability, pickUtility = pickProfile?.capability;
      const inefficient = !!heldProfile && !!pickProfile && !nearEquivalentProfile(heldProfile, pickProfile, nearBand);
      if (valid && band && band === tiers.get(modelKey(model)) && inefficient) {
        trace.hysteresis = { yielded: { reason: 'utility_beyond_near_equivalence_band', held: { provider: held.adapterId, modelId: held.modelId }, heldUtility,
          heldCost: heldProfile.cost, reevaluated: { provider: model.adapterId, modelId: model.modelId }, reevaluatedUtility: pickUtility,
          reevaluatedCost: pickProfile.cost, band: nearBand } };
      } else if (valid && band && band === tiers.get(modelKey(model))) {
        trace.hysteresis = { reevaluated: model, band, at: new Date(current.at).toISOString() };
        model = held;
        assignmentSource = 'hysteresis';
      }
    }
  }

  if (!isAutomatic(model)) {
    return {
      decision: PROJECT_ROUTE_DECISION.MANUAL_HANDOFF, role, provider: model.adapterId, model, assignmentSource, strategyFingerprint,
      blockedAssignment: null, suggestedAlternative: null,
      why: `${model.adapterId} isn't executable by Kairo automatically — continue manually with ${model.displayName ?? model.modelId}.`
    };
  }

  const entitlementBlock = blockingEntitlement(model, modelEntitlement);
  if (entitlementBlock) {
    const reason = entitlementBlock.reason
      ?? (entitlementBlock.status === ENTITLEMENT.DENIED
        ? "account entitlement denied"
        : "account entitlement unverified");
    // S7: unverified (stale or never probed) evidence is recoverable; temporary limits and denials are not.
    const hint = (entitlementBlock.status === ENTITLEMENT.UNVERIFIED || entitlementBlock.status === NO_ACCESS_EVIDENCE) && !entitlementBlock.temporary
      ? ` ${REPROBE_HINT}` : "";
    // Rank substitutes with the same quota/task-cost policy as normal selection.
    const replacement = lockedSeat ? null : cheapestQualifiedAlternative(models, eligibility, registry, {
      role, roleCapabilities, providerCapacity, priceCatalog: catalog, projectDemand,
      accept: scored(candidate => !rejection(candidate))
    }) ?? allRoutable()[0];
    // A billing refusal is stated as such, never as a missing entitlement.
    const notUsable = entitlementBlock.status === BILLING_BLOCKED ? `is not executable (${reason})` : `is not currently entitled (${reason})`;
    if (replacement) {
      const retryAfterMs = modelEntitlement?.[model.adapterId]?.[model.modelId]?.retryAfterMs;
      trace.fallbackReason = { code: entitlementCode(model), detail: reason, ...(entitlementBlock.temporary && Number.isFinite(retryAfterMs) ? { retryAfterMs } : {}) };
    }
    if (replacement) return {
      decision: PROJECT_ROUTE_DECISION.ROUTED, role, provider: replacement.adapterId, model: replacement,
      assignmentSource: 'availability-fallback', strategyFingerprint,
      blockedAssignment: assignmentRef(model, assignmentSource), suggestedAlternative: null,
      why: `${model.displayName ?? model.modelId} ${notUsable} — ${role} uses qualified alternative ${replacement.displayName ?? replacement.modelId}.${hint}`
    };
    const suggestedAlternative = null;
    const why = `${model.displayName ?? model.modelId} ${notUsable} — no automatic alternative is available for ${role} right now.${hint}`;
    return blocked(role, strategyFingerprint, why, {
      blockedAssignment: assignmentRef(model, assignmentSource),
      suggestedAlternative
    });
  }

  let quotaNotice = "";
  const capacity = providerCapacity?.[model.adapterId];
  const unknownQuota = !Number.isFinite(capacity?.quotaRemainingPercent);
  // Missing readings alone are not pressure; preserve the chosen provider.
  if (!distributed && !trace.admission && underQuotaPressure(capacity)) {
    const alternative = lockedSeat ? null : cheapestQualifiedAlternative(models, eligibility, registry, {
      role, roleCapabilities, providerCapacity, priceCatalog: catalog, projectDemand,
      accept: scored(candidate => candidate.adapterId !== model.adapterId
        && bandAllowed(candidate) && (!independent || independentAllowed(candidate))
        && !!routableAlternative(candidate, eligibility, modelEntitlement)
        && !underQuotaPressure(providerCapacity?.[candidate.adapterId])
        && (!unknownQuota || hasKnownHealthyQuota(providerCapacity?.[candidate.adapterId])))
    });
    const windows = capacity?.quotaWindows ?? [];
    const quota = windows.length ? windows.map(w => `${w.kind ?? "quota"} ${w.remainingPercent}% left, reset ${w.resetsAtIso ?? w.resetsAt ?? "unknown"}`).join("; ")
      : `${capacity?.quotaRemainingPercent ?? "unknown"}% quota left, reset unknown`;
    const pressure = `${quota}; pace ${capacity?.quotaPaceFactor ?? "unknown"} (re-route below ${QUOTA_REROUTE_PACE_THRESHOLD})`;
    if (!unknownQuota || alternative) {
      quotaNotice = ` ${model.adapterId} ${pressure}; no qualified alternative is available.`;
      if (alternative || (eligibility[model.adapterId]?.ok === true && !exhausted(model))) return {
        decision: PROJECT_ROUTE_DECISION.ROUTED, role, provider: alternative?.adapterId ?? model.adapterId,
        model: alternative ?? model, assignmentSource: alternative ? "quota-reroute" : assignmentSource, strategyFingerprint,
        blockedAssignment: null, suggestedAlternative: null, rerouted: !!alternative,
        reroutedFrom: model, reroutedTo: alternative,
        why: alternative
          ? `${role} re-routed from ${model.displayName ?? model.modelId} to ${alternative.displayName ?? alternative.modelId}: ${model.adapterId} ${pressure}.`
          : `${role} keeps ${model.displayName ?? model.modelId}: ${model.adapterId} ${pressure}; no qualified alternative is available (not blocked).`
      };
    }
  }

  if (eligibility[model.adapterId]?.ok !== true) {
    const reason = eligibility[model.adapterId]?.reason ?? "unknown reason";
    const candidate = [fallback, ...allRoutable()].find(row => row && !rejection(row));
    const alternative = candidate ? { provider: candidate.adapterId, model: candidate } : null;
    const persistedFallback = !!(candidate && fallback && modelKey(candidate) === modelKey(fallback));
    // Preserve the persisted fallback preference, then exhaust every other
    // qualified, entitled, executable alternative before declaring WAIT.
    if (alternative) {
      trace.fallbackReason = { code: 'provider_ineligible', detail: reason };
      return {
        decision: PROJECT_ROUTE_DECISION.ROUTED, role, provider: alternative.provider, model: alternative.model,
        assignmentSource: "availability-fallback", strategyFingerprint,
        blockedAssignment: assignmentRef(model, assignmentSource), suggestedAlternative: null,
        why: persistedFallback
          ? `${model.displayName ?? model.modelId} is temporarily unavailable (${reason}) — ${role} uses its fallback ${alternative.model.displayName ?? alternative.model.modelId} until the team is recovered.${quotaNotice}`
          : `${model.displayName ?? model.modelId} is temporarily unavailable (${reason}) — ${role} uses ${alternative.model.displayName ?? alternative.model.modelId} for this task instead; it is not the persisted fallback (${fallback ? `the persisted fallback ${fallback.displayName ?? fallback.modelId} is not usable now` : 'no persisted fallback exists for this seat'}) and not part of the approved team.${quotaNotice}`
      };
    }
    return blocked(role, strategyFingerprint,
      `${model.adapterId} is not currently eligible (${reason}) — no automatic alternative is available for ${role} right now.${quotaNotice}`,
      { blockedAssignment: assignmentRef(model, assignmentSource), suggestedAlternative: null });
  }

  if (exhausted(model)) {
    const replacement = allRoutable()[0];
    if (replacement) return {
      decision: PROJECT_ROUTE_DECISION.ROUTED, role, provider: replacement.adapterId, model: replacement,
      assignmentSource: 'quota-reroute', strategyFingerprint, blockedAssignment: null, suggestedAlternative: null,
      rerouted: true, reroutedFrom: model, reroutedTo: replacement,
      why: `${role} re-routed from ${model.modelId} to ${replacement.modelId}: ${model.adapterId} exhausted; every qualified alternative was considered.`
    };
    return blocked(role, strategyFingerprint, `${role}: no qualified alternative is available; all compatible candidates are exhausted or unqualified.${quotaNotice}`,
      { blockedAssignment: assignmentRef(model, assignmentSource) });
  }

  const distributionReroute = distributed && !pinned && modelKey(model) !== modelKey(approvedModel)
    && underQuotaPressure(providerCapacity?.[approvedModel.adapterId]);
  const rerouteNotice = distributionReroute
    ? `${role} re-routed from ${approvedModel.displayName ?? approvedModel.modelId} to ${model.displayName ?? model.modelId}: ${approvedModel.adapterId} ${providerCapacity?.[approvedModel.adapterId]?.quotaRemainingPercent ?? "unknown"}% quota left. `
    : "";
  // F5: a model other than the approved one is never described as the approved team. Re-routes carry their own notice above.
  const replacementNotice = !pinned && !phaseModel && !distributionReroute && modelKey(model) !== modelKey(approvedModel)
    ? ` ${model.displayName ?? model.modelId} replaces the approved ${approvedModel.displayName ?? approvedModel.modelId} for this task (${assignmentSource}); it is not part of the approved project team, which changes only through reapproval.`
    : '';
  return {
    decision: PROJECT_ROUTE_DECISION.ROUTED, role, provider: model.adapterId, model, assignmentSource, strategyFingerprint,
    blockedAssignment: null, suggestedAlternative: null,
    ...(distributionReroute ? { rerouted: true, reroutedFrom: approvedModel, reroutedTo: model } : {}),
    why: pinned ? `${role} keeps your manual pick ${model.displayName ?? model.modelId} (reason: manual); it counts in quota and distribution and moves only if admission rejects it for quota.` : phaseModel ? `${role} delegates to ${model.displayName ?? model.modelId} per the current quota phase.` : distributed
      ? `${rerouteNotice}${role} delegates to ${model.displayName ?? model.modelId}: ${trace.distribution.reason}${replacementNotice}`
      : modelKey(model) === modelKey(approvedModel)
        ? `${role} delegates to ${model.displayName ?? model.modelId} per the approved project team.`
        : `${role} delegates to ${model.displayName ?? model.modelId}.${replacementNotice}`
  };
}
