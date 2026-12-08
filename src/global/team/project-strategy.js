import { resolveStandardTeamOption, standardListCoversRole, noStandardCandidateReason } from "../intelligence/standard-team.js";
import { isRoleCapabilityVerified, seatNeedsCapabilityAcknowledgement, isStandardSeat, isCapabilityAcknowledged, staleAcknowledgementNote } from "../intelligence/role-aptitude-selection.js";
import { buildPhasePlan } from "../intelligence/phase-planner.js";
import { ROLE_REGISTRY, withRoleCatalog, isModelCompatibleWithRole, currentRegistry } from "../intelligence/role-registry.js";
// Combines a real ProjectProfile (project-profile.js), a real, already-
// validated ProjectAnalysis from the Bootstrap Analyst (project-analysis.js
// — which the analyst produced by actually reading the project, not a
// fixed mechanical checklist), and the real candidate pool (scoreAvailableModels
// output, eligibility, and the Model Intelligence Foundation registry —
// exactly what buildAiTeam/buildEfficientTeam already need) into a
// ProjectStrategy: which roles THIS project actually needs, AND which
// real model wins each one — genuinely re-scored against the project's
// own real, analyst-derived capabilities per role, never just the generic
// global team filtered down to a subset of role names.
//
// bootstrapAnalyst is NOT decided in this module — by the time
// buildProjectStrategy runs, the human has already chosen and confirmed a
// real model (see computeBootstrapAnalystCatalog + ProjectOverlay's
// preflight/select/confirm/analyze flow),
// and that model has already produced the real analysis this module
// consumes. The analyst never picks the team; it only investigates.

import {
  buildAiTeam, buildEfficientTeam, cheapestQualifiedAlternative, ensureRegistry, modelIdentityKey, rankCandidatesByRequirements, roleGenerationExclusions,
  physicalIdentityKeyOf, sameProviderAllowedFor
} from "../intelligence/model-intelligence.js";
import { labelledSeatDecision } from "./route-substitution.js";

import { TEAM_PROVIDERS, projectDemand as deriveProjectDemand, roleTier } from "../intelligence/role-demand.js";
import { ROLE_CAPABILITIES } from "../intelligence/role-profiles.js";
import { computeRoleEvaluations } from "../intelligence/capability-scoring.js";
import { BOOTSTRAP_ANALYST_PROFILE } from "./bootstrap-analyst-profile.js";
import { ENTITLEMENT } from "../observability/claude-model-entitlement.js";
import { QUALIFICATION, classifyAnalystCatalog, compareAnalystRows } from "./analyst-qualification.js";

// The Bootstrap Analyst investigates read-only via askProvider
// (intelligence/quick-ask.js), which only actually supports these
// providers today — offering any other real candidate as an "alternative"
// here would be a menu item Kairo can't actually run. Exported: ASK mode's
// own real-time routing (service.js's planAsk) needs this exact same real
// constraint when it tries to route a plain question through a PROJECT
// TEAM role.
//
// Pure CAPABILITY (can askProvider invoke this adapter's CLI at all?),
// never a cost-risk judgment — OpenCode Zen's real PAYG billing risk is
// deliberately NOT re-litigated here; that's checkCandidate's own job
// (it hard-excludes opencode-zen unconditionally), and the real
// eligibility this module receives already reflects that exclusion. Both
// opencode-go and opencode-zen genuinely run through the same real
// askOpencode call (Kairo's own read-only agent — see
// intelligence/opencode-ask-agent.js), same as real execution routing
// already treats capability and cost-risk as two separate layers.
export const ASK_SUPPORTED_ADAPTERS = new Set(["codex", "claude", "cursor", "opencode-go", "opencode-zen"]);

// Project selection policy is independent of adapter capabilities and usage display.
export const KAIRO_ACTIVE_PROVIDERS = TEAM_PROVIDERS;

/** Whether any persisted assignment references a provider outside current policy. */
export function strategyUsesInactiveProvider(strategy, teamProviders = KAIRO_ACTIVE_PROVIDERS) {
  const assignments = [strategy?.bootstrapAnalyst, strategy?.orchestrator];
  for (const entry of strategy?.projectTeam ?? []) {
    assignments.push(entry?.model, entry?.fallback,
      entry?.recommendedAssignment?.model, entry?.recommendedAssignment?.fallback);
  }
  return assignments.some((model) => (
    model?.adapterId != null && !teamProviders.includes(model.adapterId)
  ));
}

// "Unavailable" means absent from every real selector entirely — never
// merely flagged with a warning tag. Denied and unverified are the two
// real per-model blocking statuses (see model-candidate-catalog.js's own
// resolveEntitlement); a candidate with either must never appear in the
// Bootstrap Analyst catalog or the project team role editor, scored or
// unscored. A model reappears only once a real check reports allowed or
// not_applicable.
export const BLOCKED_ENTITLEMENTS = new Set([ENTITLEMENT.DENIED, ENTITLEMENT.UNVERIFIED]);

// T20 (user decision, supersedes T10's "BLOCKED_ENTITLEMENTS unchanged" for
// UNVERIFIED only): the Bootstrap Analyst picker keeps UNVERIFIED-access
// models as selectable rows (access is UNKNOWN, not denied). They are never
// `available` (the safe-to-run-now flag), never starred, never a default and
// never picked by automatic recovery; the analyze path re-verifies access on
// selection. DENIED stays excluded everywhere. Every other surface (team edit
// catalog, unscored list, router) keeps using BLOCKED_ENTITLEMENTS.
const isAccessUnverified = (model) => model?.entitlement === ENTITLEMENT.UNVERIFIED;
const isAccessDenied = (model) => model?.entitlement === ENTITLEMENT.DENIED;

// The Bootstrap Analyst profile (single definition shared with the analyst
// prompt) lives in bootstrap-analyst-profile.js; re-exported here for the
// existing import sites.
export { BOOTSTRAP_ANALYST_PROFILE };

function modelRef(teamModel) {
  if (!teamModel) return null;
  return { adapterId: teamModel.adapterId, modelId: teamModel.modelId, displayName: teamModel.displayName ?? null };
}

/**
 * The richer model reference `projectTeam` entries carry — adds
 * `candidateKey` (the identity/scoring join key) and `accessMode`
 * (subscription/API/manual — see model-candidate-catalog.js) on top of
 * `modelRef`'s plain adapterId/modelId/displayName, since projectTeam is
 * the OPERATIONAL team a real router resolves against, not just
 * comparative evidence — it needs enough to actually route and launch.
 */
function projectModelRef(teamModel) {
  if (!teamModel) return null;
  return {
    candidateKey: teamModel.candidateKey ?? null, adapterId: teamModel.adapterId, modelId: teamModel.modelId,
    displayName: teamModel.displayName ?? null, accessMode: teamModel.accessMode ?? null
  };
}

/**
 * Whether a team-model entry from buildAiTeam/buildEfficientTeam is usable as
 * an operational assignment. `available === true` is the intentional ready
 * path; a missing `available` is treated as usable only for backward
 * compatibility with older fixtures that omit the flag. Explicit
 * `available: false` is never operational.
 */
function isOperationallyUsable(teamModel) {
  if (!teamModel) return false;
  return teamModel.available !== false;
}

/**
 * Pick the operational model for one efficient-team entry: usable primary,
 * else usable fallback, else keep the preferred primary for display and mark
 * the assignment blocked. Never invents a silent substitute outside that
 * primary/fallback pair. qualityTeam/efficientTeam keep comparative evidence.
 */
function resolveOperationalAssignment(entry) {
  const preferredPrimary = entry?.primary ?? null;
  const preferredFallback = entry?.fallback ?? null;
  const decisionEvidence = entry?.decisionEvidence ?? null;
  const reason = entry?.reason ?? null;

  let model = null;
  let fallback = null;
  let assignmentState = "blocked";

  let independence = null;
  if (isOperationallyUsable(preferredPrimary)) {
    model = projectModelRef(preferredPrimary);
    fallback = preferredFallback ? projectModelRef(preferredFallback) : null;
    assignmentState = entry?.assignmentState === "degraded" ? "degraded" : "ready";
    // The selector's own label for this seat (same provider, different model), bound to the model it describes. Only the primary carries it:
    // a fallback or a blocked display model was not the seat the selector judged.
    if (entry?.independence?.level) independence = { ...entry.independence, provider: model.adapterId, modelId: model.modelId };
  } else if (isOperationallyUsable(preferredFallback)) {
    model = projectModelRef(preferredFallback);
    fallback = null;
    assignmentState = "ready";
  } else {
    model = projectModelRef(preferredPrimary);
    fallback = preferredFallback ? projectModelRef(preferredFallback) : null;
    assignmentState = "blocked";
  }

  // S3: the marker describes the seat that is usable (the chosen model), never a blocked display model.
  const evidenceGap = assignmentState !== "blocked" && entry?.evidenceGap ? entry.evidenceGap : null;
  // S6: the same for the standard marker; it is never combined with an evidence gap (the formation emits one or the other).
  const standard = assignmentState !== "blocked" && entry?.standard ? entry.standard : null;
  return {
    model,
    fallback,
    assignmentState,
    decisionEvidence,
    reason,
    ...(evidenceGap ? { evidenceGap } : {}),
    ...(standard ? { standard } : {}),
    ...(independence ? { independence } : {}),
    recommendedAssignment: { model, fallback, decisionEvidence, reason, assignmentState, ...(evidenceGap ? { evidenceGap } : {}), ...(standard ? { standard } : {}), ...(independence ? { independence } : {}) }
  };
}

/**
 * The project's own real role->capabilities map, straight from its (by
 * now analyst-derived) roleRequirements — never the generic global
 * table's OWN capability set. But whether a project-derived capability
 * is required or merely optional still comes from the global table's own
 * measured required/optional split (ROLE_CAPABILITIES[role].optional) —
 * `requirement.capabilities` itself is a flat array (project-analysis.js's
 * deriveRoleRequirements never distinguishes required from optional; the
 * Bootstrap Analyst's own schema doesn't ask for that distinction
 * either), and passing a flat array straight through would hit
 * normalizeRoleCapabilities' legacy branch — "every entry required" —
 * silently reintroducing the exact scarce-evidence problem the required/
 * optional split fixed globally (e.g. a project need citing
 * softwareExecution would make it a hard requirement again, per
 * role-profiles.js's own measured ~2-3-candidates-system-wide finding).
 * A capability the project cites that ALSO appears in the role's global
 * optional list stays optional here; everything else (the role's own
 * global-required capabilities, plus anything project-specific the
 * analyst found real evidence for that isn't in the global optional
 * list) stays required — the project's own real evidence is still
 * trusted, just not blindly promoted past what's already known to be
 * thin evidence system-wide.
 */
function projectRoleCapabilities(profile, roleCatalog = null) {
  const catalog = roleCatalog?.registry ?? ROLE_REGISTRY;
  return Object.fromEntries(profile.roleRequirements.filter(({ role }) => role !== "Orchestrator").map((requirement) => {
    const globalOptional = new Set(catalog[requirement.role]?.capabilities?.optional ?? ROLE_CAPABILITIES[requirement.role]?.optional ?? []);
    const required = requirement.capabilities.filter((capability) => !globalOptional.has(capability));
    const optional = requirement.capabilities.filter((capability) => globalOptional.has(capability));
    return [requirement.role, { required, optional }];
  }));
}

function candidateKeyOf(model) {
  return model.candidateKey ?? `${model.adapterId}::${model.modelId}`;
}

/**
 * The analyst order, from the SHARED quality evaluator (model-intelligence.js
 * rankCandidatesByRequirements — the machinery every team role already uses):
 * required capabilities first, comparable evidence before thin evidence,
 * optional capabilities only as a tie-break, a stable identifier last. Quality
 * is never multiplied by confidence and magnitudes of different benchmarks are
 * never mixed.
 *
 * Evidence is counted ONCE: routes that carry the same benchmark row (same AA
 * slug — the same model through several subscriptions) enter the comparison as
 * a single entry, then every route inherits that entry's evaluation and gets an
 * adjacent rank ordered by candidateKey.
 *
 * Returns, per candidateKey: `{rank, qualification, identityKey, evaluation}`.
 * A row without sufficient REQUIRED evidence has `rank: null`; nothing is
 * invented for it.
 * @param {object[]} pool - every non-denied, ask-supported scored candidate
 * @param {object|null} registry
 * @param {Set<string>|null} [rowKeys] - candidate keys that become catalog rows; the rest is evidence-only
 * @param {typeof BOOTSTRAP_ANALYST_PROFILE} [profile]
 * @returns {Map<string, {rank: number|null, qualification: string, identityKey: string, evaluation: object}>}
 */
function evaluateAnalystPool(pool, registry, rowKeys = null, profile = BOOTSTRAP_ANALYST_PROFILE) {
  const results = new Map();
  if (!pool.length) return results;
  const { required, optional } = profile.capabilities;
  const groups = new Map();
  for (const model of [...pool].sort((a, b) => candidateKeyOf(a).localeCompare(candidateKeyOf(b)))) {
    const evidenceKey = model.slug ?? candidateKeyOf(model);
    groups.set(evidenceKey, [...(groups.get(evidenceKey) ?? []), model]);
  }
  const groupOf = new Map([...groups.values()].flatMap((routes) => routes.map((route) => [candidateKeyOf(route), routes])));
  const representatives = [...groups.values()].map((routes) => routes[0]);
  const { ranked, unranked } = rankCandidatesByRequirements(
    representatives, ensureRegistry(representatives, registry), { role: profile.role, capabilities: { required, optional } }
  );
  const capabilityOrNull = (values, capability) => (typeof values?.[capability] === "number" ? values[capability] : null);
  let nextRank = 1;
  for (const entry of ranked) {
    const evaluation = {
      comparable: entry.comparable,
      confidence: entry.confidence,
      capabilities: { reasoning: capabilityOrNull(entry.capabilities, "reasoning"), coding: capabilityOrNull(entry.capabilities, "coding") },
      benchmarkCounts: { reasoning: entry.benchmarkCounts?.reasoning ?? null, coding: entry.benchmarkCounts?.coding ?? null },
      optionalEvidence: entry.optionalFit != null,
      missing: []
    };
    for (const route of groupOf.get(candidateKeyOf(entry.model))) {
      // Evidence-only routes (verified-denied) are compared but are never rows:
      // they take no rank, so the rows' ranks stay contiguous.
      const isRow = !rowKeys || rowKeys.has(candidateKeyOf(route));
      results.set(candidateKeyOf(route), {
        rank: isRow ? nextRank++ : null,
        qualification: entry.comparable ? QUALIFICATION.QUALIFIED : QUALIFICATION.PARTIAL,
        identityKey: modelIdentityKey(route), evaluation
      });
    }
  }
  for (const entry of unranked) {
    const evaluation = {
      comparable: null, confidence: null,
      capabilities: { reasoning: capabilityOrNull(entry.capabilities, "reasoning"), coding: capabilityOrNull(entry.capabilities, "coding") },
      benchmarkCounts: { reasoning: entry.benchmarkCounts?.reasoning ?? null, coding: entry.benchmarkCounts?.coding ?? null },
      optionalEvidence: false, missing: entry.missing
    };
    const hasAny = entry.missing.length < required.length;
    for (const route of groupOf.get(candidateKeyOf(entry.model))) {
      results.set(candidateKeyOf(route), {
        rank: null, qualification: hasAny ? QUALIFICATION.INSUFFICIENT : QUALIFICATION.NONE,
        identityKey: modelIdentityKey(route), evaluation
      });
    }
  }
  return results;
}

/** Evaluation of a model with no benchmark at all: every field unknown. */
const noEvaluation = () => ({
  comparable: null, confidence: null, capabilities: { reasoning: null, coding: null },
  benchmarkCounts: { reasoning: null, coding: null }, optionalEvidence: false, missing: [...BOOTSTRAP_ANALYST_PROFILE.capabilities.required]
});

function quotaFor(providerCapacity, adapterId) {
  return providerCapacity?.[adapterId]?.quotaRemainingPercent ?? null;
}

/**
 * The full real Bootstrap Analyst catalog — every real candidate from
 * KAIRO_ACTIVE_PROVIDERS (independent of ASK_SUPPORTED_ADAPTERS) askProvider could
 * actually run, scored AND unscored, not just the top Quality/Efficient
 * picks. A real, unscored model (no Artificial Analysis match) is still
 * included — honestly marked `evidenceStatus: "unscored"` — so a human
 * can still pick it manually; Kairo just never recommends one on its own.
 * The ORDER is the shared quality evaluator's (model-intelligence.js
 * rankCandidatesByRequirements, the machinery every team role uses) applied to
 * BOOTSTRAP_ANALYST_PROFILE.capabilities: required capabilities first,
 * comparable evidence before thin evidence, optional capabilities only as a
 * tie-break. This function never invents a second ranking formula; it projects
 * that one result (`rank`, `qualification`, `evaluation`) into the catalog and
 * only the "efficient" tag still comes from the Explorer efficiency balance.
 * @param {object} args - `scoredAll`, `eligibility`, `registry`,
 *   `providerCapacity`, `deniedScoredPool` (verified-denied scored candidates:
 *   comparison evidence and exclusion causes only, never rows), plus
 *   `unscoredModels` (real catalog models with no AA match — see
 *   conversation/service.js's own `unscoredModels`).
 * @returns {{recommendedModel: object|null, models: Array<{candidateKey: string, adapterId: string, modelId: string, displayName: string, evidenceStatus: string, available: boolean, accessVerified: boolean, selectable: boolean, cause: string|null, quota: number|null, rank: number|null, qualification: "qualified"|"partial_evidence"|"insufficient_evidence"|"no_evidence", identityKey: string, evaluation: {comparable: boolean|null, confidence: "high"|"medium"|"low"|null, capabilities: {reasoning: number|null, coding: number|null}, benchmarkCounts: {reasoning: number|null, coding: number|null}, optionalEvidence: boolean, missing: string[]}, recommendationTags: string[]}>, exclusions: Array<{candidateKey: string, adapterId: string, modelId: string, cause: string, reason: string|null}>}}
 */
export function computeBootstrapAnalystCatalog({
  scoredAll, manualSelectionScoredPool = scoredAll, deniedScoredPool = [], eligibility, registry,
  providerCapacity = null, unscoredModels = [], teamProviders = KAIRO_ACTIVE_PROVIDERS
}) {
  // Restrict the CANDIDATE POOL itself to active providers before
  // ranking — not a post-hoc check on the winner — so the real portfolio
  // logic picks the best real candidate among what Kairo can actually
  // invoke, the same way it would for any other real role. Filtering
  // after the fact would silently lose a genuinely real 2nd/3rd-place
  // candidate whenever the unsupported provider happened to rank #1.
  const activeProviderRecommended = scoredAll.filter((model) => teamProviders.includes(model.adapterId));
  const activeProviderScoredAll = manualSelectionScoredPool.filter((model) => (
    teamProviders.includes(model.adapterId) && !isAccessDenied(model)
  ));
  // The catalog keeps every accessible row, superseded ones included, as a manual choice (the catalog conserves historical models).
  // Stage 02 S3: the recommendation is ordinary selection, so it applies the one generation policy: a superseded model (with proven
  // access to its newer generation) is never starred or tagged (justified_legacy is only a recommendation, never an authorization); it carries `generation` with the reason.
  const activeProviderUnscored = unscoredModels.filter((model) => (
    teamProviders.includes(model.adapterId)
    && !isAccessDenied(model)
  ));
  const analystGeneration = roleGenerationExclusions({ role: "Explorer", models: activeProviderScoredAll, inventory: [...activeProviderScoredAll, ...activeProviderUnscored],
    registry, roleCapabilities: { Explorer: BOOTSTRAP_ANALYST_PROFILE.capabilities }, eligibility, providerCapacity: providerCapacity ?? {}, teamProviders,
    successorAccessible: (model) => !isAccessUnverified(model) && (model.accessMode ?? "automatic") === "automatic" });
  const analystSuperseded = (key) => analystGeneration.excluded.has(key);

  const roleCapabilities = { Explorer: BOOTSTRAP_ANALYST_PROFILE.capabilities };
  // ONE comparison for every route, verified or not: verification changes who
  // may be listed, never the order.
  // A verified-DENIED candidate is never a row, but its benchmark evidence still
  // takes part in the comparison: the order of the usable rows must not change
  // just because access to another model was checked (percentiles are
  // pool-relative). `deniedScoredPool` is evidence-only.
  const deniedActiveProviderScored = deniedScoredPool.filter((model) => teamProviders.includes(model.adapterId));
  const evaluations = evaluateAnalystPool(
    [...activeProviderScoredAll, ...deniedActiveProviderScored], registry, new Set(activeProviderScoredAll.map(candidateKeyOf))
  );
  const efficientTeam = buildEfficientTeam(activeProviderRecommended, eligibility, registry, { providerCapacity, roleCapabilities, teamProviders,
    ...(analystGeneration.excluded.size ? { generationInventory: [...activeProviderScoredAll, ...activeProviderUnscored] } : {}) });
  const efficient = efficientTeam.find((entry) => entry.role === "Explorer")?.primary ?? null;
  const efficientKey = efficient ? candidateKeyOf(efficient) : null;

  // Exclusion causes (machine-readable). Verified-denied models are absent
  // from `models` by design, so their cause travels in `exclusions` instead.
  // Unverified access (UNKNOWN, never unavailability) is selectable since T20
  // and lives in `models` with cause "access_unknown"; only unverified
  // UNSCORED models (hidden upstream) still surface here.
  const entitlementCause = (entitlement) => (
    entitlement === ENTITLEMENT.DENIED ? "unavailable_verified" : "access_unknown"
  );
  const scoredKeys = new Set([...activeProviderScoredAll, ...activeProviderUnscored].map(candidateKeyOf));
  const exclusions = [];
  const seenExcluded = new Set();
  for (const model of [...manualSelectionScoredPool, ...deniedScoredPool, ...unscoredModels]) {
    if (!teamProviders.includes(model.adapterId) || !BLOCKED_ENTITLEMENTS.has(model.entitlement)) continue;
    if (isAccessUnverified(model) && scoredKeys.has(candidateKeyOf(model))) continue;
    const key = candidateKeyOf(model);
    if (seenExcluded.has(key)) continue;
    seenExcluded.add(key);
    exclusions.push({
      candidateKey: key, adapterId: model.adapterId, modelId: model.modelId,
      cause: entitlementCause(model.entitlement), reason: model.entitlementReason ?? null
    });
  }
  // Unavailable (eligibility not ok): the router's own cause, else the
  // verified-unavailable default (checkCandidate only says !ok on real evidence).
  const unavailableCause = (adapterId) => eligibility[adapterId]?.cause ?? "unavailable_verified";

  const scoredEntries = activeProviderScoredAll.map((model) => {
    const key = candidateKeyOf(model);
    const unverified = isAccessUnverified(model);
    const providerOk = eligibility[model.adapterId]?.ok === true;
    const recommendationTags = [];
    // An unverified-access model is never starred or tagged, whatever the
    // caller's recommendation pool says. The "quality" tag/star is assigned
    // below, from the unified ranking (never the old Explorer/Pareto pick).
    if (!unverified && key === efficientKey && !analystSuperseded(key)) recommendationTags.push("efficient");
    const verdict = evaluations.get(key);
    const supersession = analystGeneration.records.get(key);
    return {
      candidateKey: key, adapterId: model.adapterId, modelId: model.modelId,
      displayName: model.modelName ?? model.displayName ?? model.modelId,
      evidenceStatus: model.evidenceStatus ?? "scored",
      entitlement: model.entitlement ?? null,
      entitlementReason: model.entitlementReason ?? null,
      // `available` = safe to run now. Unknown access is not that.
      available: providerOk && !unverified,
      accessVerified: !unverified,
      selectable: providerOk,
      cause: !providerOk ? unavailableCause(model.adapterId) : unverified ? "access_unknown" : null,
      causeReason: !providerOk ? (eligibility[model.adapterId]?.reason ?? null) : null,
      quota: quotaFor(providerCapacity, model.adapterId),
      rank: verdict?.rank ?? null,
      qualification: verdict?.qualification ?? QUALIFICATION.NONE,
      identityKey: verdict?.identityKey ?? modelIdentityKey(model),
      // The benchmark row the evidence comes from (AA slug): routes sharing it
      // carry the same evidence, counted once.
      evidenceKey: model.slug ?? null,
      evaluation: verdict?.evaluation ?? noEvaluation(),
      recommendationTags,
      ...(supersession ? { generation: { superseded: true, reason: supersession.reason, detail: supersession.detail } } : {})
    };
  });
  const unscoredEntries = activeProviderUnscored.map((model) => {
    const providerOk = eligibility[model.adapterId]?.ok === true;
    const unverified = isAccessUnverified(model);
    return {
    candidateKey: candidateKeyOf(model), adapterId: model.adapterId, modelId: model.modelId,
    displayName: model.displayName ?? model.modelId,
    evidenceStatus: "unscored",
    entitlement: model.entitlement ?? null,
    entitlementReason: model.entitlementReason ?? null,
    // Unknown access (no benchmark AND unverified) is a manual candidate that
    // is revalidated on confirm: selectable, never "safe to run now".
    available: providerOk && !unverified,
    accessVerified: !unverified,
    selectable: providerOk,
    // Unscored is a manual-only choice, not unavailability. When the
    // provider itself is unavailable right now, that verified cause wins so
    // the picker never hides why a whole provider is out.
    cause: !providerOk ? unavailableCause(model.adapterId) : unverified ? "access_unknown" : "unscored",
    causeReason: !providerOk ? (eligibility[model.adapterId]?.reason ?? null) : null,
    quota: quotaFor(providerCapacity, model.adapterId),
    // No benchmark exists: no rank, no evaluation, nothing invented.
    // Availability alone makes the model selectable (manual view).
    rank: null, qualification: QUALIFICATION.NONE, identityKey: modelIdentityKey(model), evidenceKey: null, evaluation: noEvaluation(),
    recommendationTags: []
    };
  });

  // Deterministic order (rank, then candidateKey), whatever the input order was.
  const models = [...scoredEntries, ...unscoredEntries].sort(compareAnalystRows);
  // The star: the first row of the ONE classification (same function the
  // picker curation uses) — a qualified, verified, available row, never a
  // per-provider pick and never a name/stack preference.
  const { star } = classifyAnalystCatalog(models.filter((row) => !analystSuperseded(row.candidateKey)));
  if (star) star.recommendationTags = ["quality", ...star.recommendationTags.filter((tag) => tag !== "quality")];
  const recommendedModel = star;
  return { recommendedModel, models, exclusions };
}

/**
 * The project demand a stored strategy was formed with, as far as capability qualification reads it: the verified
 * assessment record (`demandAssessment` is the `assessment` of the formation-time project demand). Null when the
 * strategy carries none, which is what its own seating saw.
 */
export function storedProjectDemand(strategy) {
  return strategy?.demandAssessment ? { assessment: strategy.demandAssessment } : null;
}

/**
 * The full set of models Kairo's own logic qualifies for one role right now:
 * every eligible candidate of every provider that clears the role's capability
 * floor (the exact qualification cheapestQualifiedAlternative applies), each
 * carrying the utility the capability ranking computes. Reuses those
 * functions; no scoring is written here. Entitlement and executability are
 * enforced by the router on every member.
 */
export function qualifiedRolePool({ role, models, eligibility, registry, roleCapabilities, roleCatalog = null, ownedEvidenceStore = null, accountKey = "default", projectDemand = null, generationInventory = null }) {
  const qualified = [];
  cheapestQualifiedAlternative(models, eligibility, registry, {
    role, roleCatalog, ownedEvidenceStore, accountKey, projectDemand, ...(roleCapabilities ? { roleCapabilities } : {}), providerCapacity: {},
    accept: candidate => { qualified.push(candidate); return false; }
  });
  let utilityByKey = new Map();
  try {
    const { ranked } = rankCandidatesByRequirements(qualified, registry, { role, capabilities: roleCapabilities?.[role] });
    utilityByKey = new Map(ranked.map(entry => [modelIdentityKey(entry.model), entry.value]));
  } catch { /* utility only breaks ties; a missing ranking leaves it at 0 */ }
  const compatible = model => withRoleCatalog(roleCatalog, () => isModelCompatibleWithRole(model, role, models));
  const withUtility = model => ({ ...model, utility: utilityByKey.get(modelIdentityKey(model)) ?? 0 });
  // Stage 02 S3: the distribution pool applies the same generation exclusion as ordinary selection (a superseded model stays out;
  // justified_legacy only recommends an exception, never authorizes it); the excluded rows are reported with their reason, never silently dropped.
  const generation = roleGenerationExclusions({ role, models, ...(generationInventory ? { inventory: generationInventory } : {}), registry, roleCapabilities, eligibility, ownedEvidenceStore, accountKey, roleCatalog,
    successorAccessible: STRATEGY_SUCCESSOR_ACCESSIBLE });
  const excludedKey = model => generation.excluded.has(`${model.adapterId}::${model.modelId}`);
  const pool = qualified.filter(compatible).filter(model => !excludedKey(model)).map(withUtility);
  const generationExcluded = qualified.filter(compatible).filter(excludedKey)
    .map(model => ({ adapterId: model.adapterId, modelId: model.modelId, reason: "generation_superseded", detail: generation.records.get(`${model.adapterId}::${model.modelId}`)?.detail ?? null }));
  return { pool, note: null, all: pool, ...(generationExcluded.length ? { generationExcluded } : {}) };

}

// B3.1a: one proof of access to a newer generation for qualification and for seat selection, so both decide supersession alike.
const STRATEGY_SUCCESSOR_ACCESSIBLE = row => (row.accessMode ?? "automatic") === "automatic";

/**
 * The generation inventory the strategy decides supersession over: the supplied one (it also holds identities the benchmark does not score)
 * completed with the team selection pool. Absent or partial, it never hides a replaced model the pool can seat, and a stale supplied row never
 * outweighs the pool's current lifecycle or availability for the same model.
 */
export function completeGenerationInventory(supplied, teamSelectionPool) {
  const rows = new Map();
  const keyOf = row => `${row.adapterId}::${row.modelId}`;
  for (const row of Array.isArray(supplied) ? supplied : []) if (row?.adapterId && row?.modelId) rows.set(keyOf(row), row);
  // The pool is the live view of lifecycle and availability: where both hold a row, the pool's values win (the same precedence
  // roleGenerationExclusions applies to its own models), and a field only the supplied row carries is kept.
  for (const row of teamSelectionPool ?? []) if (row?.adapterId && row?.modelId) rows.set(keyOf(row), { ...(rows.get(keyOf(row)) ?? {}), ...row });
  return [...rows.values()];
}

// ---------------------------------------------------------------------------
// Structural snapshot: the facts an automatic re-form keys on (see
// runStructuralReform in team-recovery.js). Stamped on every strategy as
// `structure`, so the strategy itself carries the baseline it was formed for.
// ---------------------------------------------------------------------------

function classifyLoss(entry) {
  if (entry?.installed === false) return "not_installed";
  if (entry?.authenticated === false) return "not_authenticated";
  return "unavailable";
}

/**
 * The structural facts a re-form keys on. A provider is `present` while it is
 * usable or merely rate-limited, and `lost` when it is neither installed nor
 * logged in, or has no model in the catalog. `detail` carries the reason
 * (not_installed, not_authenticated, catalog_unknown) but never enters the key.
 * @param {{roles: string[], teamProviders: string[], eligibility?: object, models?: {adapterId: string}[]}} input
 */
export function structuralSnapshot({ roles, teamProviders, eligibility = {}, models = [] }) {
  const sortedRoles = [...new Set(roles)].sort();
  const sortedProviders = [...new Set(teamProviders)].sort();
  const providers = {};
  const detail = {};
  for (const id of sortedProviders) {
    const entry = eligibility?.[id];
    const hasModels = models.some(model => model.adapterId === id);
    if (entry?.ok !== true && !entry?.limit) { providers[id] = "lost"; detail[id] = classifyLoss(entry); }
    else if (!hasModels) { providers[id] = "lost"; detail[id] = "catalog_unknown"; }
    else providers[id] = "present";
  }
  const key = `roles=${sortedRoles.join(",")};providers=${sortedProviders.join(",")};state=${sortedProviders.map(id => `${id}:${providers[id]}`).join(",")}`;
  return { key, roles: sortedRoles, teamProviders: sortedProviders, providers, detail };
}

/** The recorded reasons separating two structural snapshots. */
export function structuralReasons(before, after) {
  const reasons = [];
  for (const role of after.roles.filter(role => !before.roles.includes(role))) reasons.push({ kind: "role_activated", role });
  for (const role of before.roles.filter(role => !after.roles.includes(role))) reasons.push({ kind: "role_deactivated", role });
  const added = after.teamProviders.filter(id => !before.teamProviders.includes(id));
  const removed = before.teamProviders.filter(id => !after.teamProviders.includes(id));
  if (added.length || removed.length) reasons.push({ kind: "team_providers_changed", added, removed });
  for (const id of after.teamProviders.filter(id => before.teamProviders.includes(id))) {
    if (before.providers[id] === "present" && after.providers[id] === "lost") reasons.push({ kind: "provider_lost", provider: id, reason: after.detail?.[id] ?? "unavailable" });
    if (before.providers[id] === "lost" && after.providers[id] === "present") reasons.push({ kind: "provider_restored", provider: id });
  }
  return reasons;
}

/** The role's price band and its band-first pool across the given models (compact refs). */
function roleShape(role, { models, eligibility, registry, roleCapabilities, roleCatalog, projectDemand }) {
  const { pool } = qualifiedRolePool({ role, models, eligibility, registry, roleCapabilities, roleCatalog, projectDemand });
  return {
    band: withRoleCatalog(roleCatalog, () => roleTier(role)),
    pool: pool.map(({ adapterId, modelId, displayName, utility }) => ({ adapterId, modelId, displayName: displayName ?? null, utility }))
  };
}

/**
 * Builds a "suggested" ProjectStrategy — never "active" (that only happens
 * via explicit human approval, see project-strategy-store.js +
 * conversation/service.js's approveProjectStrategy).
 *
 * orchestrator is the real, project-rescored Architect pick — a decision
 * SEPARATE from bootstrapAnalyst (given in, already confirmed and run by
 * this point), even when they happen to land on the same real model
 * because only one real candidate is accessible right now.
 * @param {object} profile - computeProjectProfile() result, with
 *   roleRequirements already replaced by project-analysis.js's
 *   deriveRoleRequirements() output (analyst-justified roles, or the
 *   mechanical safety floor when the analyst yielded none)
 * @param {object} candidates - the real candidate pool: `scoredAll`
 *   (scoreAvailableModels output, filtered to KAIRO_ACTIVE_PROVIDERS before
 *   balancing primaries and fallbacks), `eligibility`
 *   (checkCandidate results per adapterId), `registry` (Model Intelligence
 *   Foundation registry), `providerCapacity` (optional, for EFFICIENT's
 *   quota tiebreak) — exactly what conversation/service.js's snapshot()
 *   already attaches to modelIntelligence for this purpose.
 * @param {{model: object, choice?: "quality"|"efficient"|null, selectionSource?: "recommended"|"manual", recommendationTags?: string[]}} bootstrapAnalyst -
 *   the real model the human already chose, confirmed, and ran. `choice`
 *   remains persisted for backward compatibility with existing strategies;
 *   any real catalog pick (including a manual/unscored one that fits
 *   neither bucket) is honestly `choice: null`, never forced into one.
 *   `selectionSource`/`recommendationTags` are the real, current contract —
 *   defaulted to "recommended"/`[bootstrapAnalyst.choice]` when a caller
 *   doesn't supply them, for the legacy path's own backward compatibility.
 * @param {boolean} [options.teamShape] - stamp each projectTeam entry with `band` and `pool` and the strategy with
 *   the `structure` it was formed for (automatic re-forming baseline). Off by default so direct callers keep the legacy shape.
 * @returns {object} ProjectStrategy (status: "suggested")
 */
/**
 * The ladder's decision for a seat the selector labelled `alternative` (same provider, different model), or null when the seat carries no valid label.
 * Team approval, recovery and the router all ask this one function; it reads the label the selector wrote in the same decision and copies none
 * of the ladder's rules (route-substitution.js labelledSeatDecision). The Builders are the team's Builder seats, compared by cap identity.
 * @returns {{level: string|null, accepted: boolean, reasonCode: string, reason: string}|null}
 */
export function labelledReviewSeat({ entry, projectTeam, models = [], strategy = null, registry = currentRegistry(), risks = [] }) {
  const builders = (projectTeam ?? []).filter(row => registry[row.role]?.builder && row.model?.adapterId)
    .map(row => ({ provider: row.model.adapterId, modelId: row.model.modelId ?? null }));
  return labelledSeatDecision({ seat: entry, builders, risks, keyOf: models?.length ? physicalIdentityKeyOf(models) : null, requireFrozen: true,
    sameProviderAllowed: sameProviderAllowedFor(entry?.role, storedProjectDemand(strategy)) });
}

/**
 * Validate the final operational assignments, including carried human overrides.
 * `options.admissionActive` (S101) is true only when the caller read an enabled admission contract file; then a split-provider
 * Builder team and a Reviewer on a Builder provider are no longer refused here, because independence is decided per task. Formation
 * never passes it, so a suggested team is formed exactly as before. Any value other than the literal true keeps the refusals.
 */
export function assertCompatibleProjectTeam(strategy, models, roleCatalog = null, ownedEvidenceStore = null, accountKey = "default", teamProviders = TEAM_PROVIDERS, { admissionActive = false, evidenceGapGate = true } = {}) {
  const contractActive = admissionActive === true;
  return withRoleCatalog(roleCatalog, () => {
    const independenceRequired = new Set(teamProviders).size > 1;
    const team = strategy.projectTeam ?? [];
    const tiers = models;
    const builders = new Set(team.filter(entry => currentRegistry()[entry.role]?.builder)
      .map(entry => entry.model?.adapterId).filter(Boolean));
    if (!contractActive && new Set(teamProviders).size === 2 && builders.size > 1) {
      throw Object.assign(new Error("All Builders must use one provider so review can use the other; no split-provider team can be approved."), { code: "reviewer_independence" });
    }
    for (const entry of team) {
      if (!entry.model) continue;
      let code = null;
      let reason = null;
      if (!isModelCompatibleWithRole(entry.model, entry.role, tiers)) {
        code = 'role_incompatible';
        reason = `${entry.role}: model is not compatible with the role class; rebuild the team before approving.`;
      }
      const evidenceModel = models.find(model => model.adapterId === entry.model.adapterId && model.modelId === entry.model.modelId) ?? entry.model;
      // The seat's own acknowledged manual assignment is the only exception; it never covers another model.
      // S3: the seat itself is checked, so a seat with an evidence gap is never capability verified on public data alone.
      // Formation passes `evidenceGapGate: false`: a draft may carry the marker; approval and rebuild validation do not.
      if (seatNeedsCapabilityAcknowledgement(evidenceGapGate || isStandardSeat(entry) ? entry : null, evidenceModel, entry.role, { store: ownedEvidenceStore, accountKey,
        evidence: entry.decisionEvidence?.ownedEvidence }) && !isCapabilityAcknowledged(entry)) {
        code = "capability_unverified";
        reason = evidenceGapGate && entry.evidenceGap && !staleAcknowledgementNote(entry)
          ? `${entry.role}: capability_unverified; ${entry.evidenceGap.reason} A seat-specific acknowledgement or a validated local role probe is required before approving it.`
          : `${entry.role}: capability_unverified;${staleAcknowledgementNote(entry) || " a validated local role probe is required before approving this AA-unmatched model."}`;
      }
      if (!contractActive && independenceRequired && currentRegistry()[entry.role]?.independentReview && builders.has(entry.model.adapterId)
          && !labelledReviewSeat({ entry, projectTeam: team, models, strategy })?.accepted) {
        code = 'reviewer_independence';
        reason = `${entry.role} needs a different provider than every Builder; no same-provider review can be activated.`;
      }
      if (code) throw Object.assign(new Error(reason), { code, role: entry.role });
    }
  });
}

export function buildProjectStrategy(profile, { scoredAll, teamSelectionPool = scoredAll, teamProviders = TEAM_PROVIDERS, eligibility, registry, providerCapacity = null, ownedEvidenceStore = null, ownedEvidenceAccountKey = "default", roleTelemetry = null, roleCatalog = null, projectGoal = null, orchestrator = null, now = Date.now(), quotaSamples = {}, teamShape = false, standardTeam, generationInventory = null }, bootstrapAnalyst) {
  const activeProviderScored = teamSelectionPool.filter(model => teamProviders.includes(model.adapterId));
  const roleCapabilities = projectRoleCapabilities(profile, roleCatalog);
  // S14: the profile's own risks/architecture raise demand floors for THIS project only.
  const projectDemand = deriveProjectDemand(profile);
  const roleBandPools = Object.fromEntries(Object.keys(roleCapabilities).map(role => [role,
    qualifiedRolePool({ role, models: activeProviderScored, eligibility, registry, roleCapabilities, roleCatalog, ownedEvidenceStore, accountKey: ownedEvidenceAccountKey, projectDemand,
      generationInventory: completeGenerationInventory(generationInventory, teamSelectionPool) }).pool]));
  // B3.1a: seat selection never runs without the generation policy. The supplied inventory is completed with the rows the team can be formed
  // from, so a missing or partial inventory cannot let the standard list or any other path seat a replaced model.
  const generationOption = { generationInventory: completeGenerationInventory(generationInventory, teamSelectionPool), successorAccessible: STRATEGY_SUCCESSOR_ACCESSIBLE };
  const aiTeam = buildAiTeam(activeProviderScored, eligibility, registry, roleCapabilities, { ...generationOption, strictModelCap: true, evidenceModels: teamSelectionPool, standardTeam, roleBandPools, teamProviders, providerCapacity, projectDemand, ownedEvidenceStore, accountKey: ownedEvidenceAccountKey, roleTelemetry, roleCatalog });
  const efficientTeam = buildEfficientTeam(activeProviderScored, eligibility, registry, { ...generationOption, strictModelCap: true, evidenceModels: teamSelectionPool, standardTeam, roleBandPools, teamProviders, providerCapacity, projectDemand, roleCapabilities, ownedEvidenceStore, accountKey: ownedEvidenceAccountKey, roleTelemetry, roleCatalog });

  const failure = [...aiTeam, ...efficientTeam].find(entry => entry.failureCode === 'reviewer_independence');
  const missingReview = withRoleCatalog(roleCatalog, () => {
    if (new Set(teamProviders).size < 2 || !profile.roleRequirements.some(entry => currentRegistry()[entry.role]?.builder)) return null;
    return profile.roleRequirements.find(({ role }) => currentRegistry()[role]?.independentReview
      && !efficientTeam.some(entry => entry.role === role && entry.primary?.available));
  });
  if (failure || missingReview) {
    const role = failure?.role ?? missingReview.role;
    // S6: when the standard team lists this role and no accessible model can take it, the failure names the actual reason the
    // coordinated formation recorded (no accessible model, or the rule every accessible candidate breaks).
    const standardList = resolveStandardTeamOption(standardTeam);
    const diagnosis = efficientTeam.standardDiagnosis?.[role] ?? aiTeam.standardDiagnosis?.[role];
    const standardNote = diagnosis ? ` ${diagnosis}` : standardListCoversRole(standardList, role) ? ` ${noStandardCandidateReason(role)}` : "";
    // Hard model cap: a seat left incomplete by the cap names the violated restriction and every discarded candidate.
    const capSeat = [efficientTeam, aiTeam].map(team => team.find(entry => entry.role === role && entry.failureCode === 'model_cap' && entry.restriction)).find(Boolean);
    const capNote = capSeat ? ` ${capSeat.restriction} Discarded candidates: ${capSeat.discardedCandidates.map(candidate => `${candidate.candidateKey} (${candidate.reason})`).join('; ')}.` : '';
    const error = new Error(`${failure?.reason ?? `${role} needs a different provider than every Builder; no compatible cross-provider model is available.`}${standardNote}${capNote}`);
    error.code = 'reviewer_independence';
    error.role = role;
    if (capSeat) Object.assign(error, { restriction: capSeat.restriction, discardedCandidates: capSeat.discardedCandidates });
    throw error;
  }

  const byRoleCapability = new Map(aiTeam.map((entry) => [entry.role, entry]));
  const byRoleEfficient = new Map(efficientTeam.map((entry) => [entry.role, entry]));

  // Only a role the profile's own real evidence asked for (roleRequirements)
  // AND that has a real pick (against THIS project's own capability mix)
  // is "active" — a required role with no real eligible model is honestly
  // dropped, never filled with a guess.
  const activeRoles = profile.roleRequirements
    .map((requirement) => requirement.role)
    .filter((role) => byRoleCapability.has(role));
  // A required role that got no seat stays visible and assignable. It is a plain list next to projectTeam, not an
  // assignment state: approval, routing and launch gates read projectTeam only, so listing a role here blocks nothing.
  const unseatedRoles = [...new Set(profile.roleRequirements.map((requirement) => requirement.role))]
    .filter((role) => !byRoleCapability.has(role))
    // S6: a role the standard list covers but no accessible model can take carries the actual reason, not the generic one.
    .map((role) => {
      const diagnosis = efficientTeam.standardDiagnosis?.[role] ?? aiTeam.standardDiagnosis?.[role];
      return { role, reason: diagnosis ? `${UNSEATED_REASON} ${diagnosis}` : UNSEATED_REASON };
    });

  const qualityTeam = activeRoles.map((role) => {
    const entry = byRoleCapability.get(role);
    return { role, model: modelRef(entry.primary), reason: entry.reason ?? null, selection: entry.selection ?? null };
  });
  const efficientRoles = activeRoles.map((role) => {
    const entry = byRoleEfficient.get(role);
    return entry ? { role, model: modelRef(entry.primary), reason: entry.reason ?? null, selection: entry.selection ?? null } : { role, model: null, reason: null, selection: null };
  });

  // The OPERATIONAL team a real router resolves against (see
  // project-router.js) — reuses the exact same real Pareto/risk-floor
  // balance already computed above for efficientTeam (byRoleEfficient),
  // never a third selection formula. qualityTeam/efficientTeam remain
  // comparative evidence only; projectTeam is what Kairo actually
  // delegates to. `assignmentSource` is always "recommended" here — a
  // human override (per-role, never touching this computed ranking) is a
  // separate, later cockpit action that sets it to "override".
  //
  // `fallback` persists the SAME real next-best candidate
  // buildEfficientTeam already computed for this role (its own `fallback`
  // field — the next real eligible candidate under a different adapter,
  // see model-intelligence.js) — never a new alternative-ranking formula.
  // The router uses this, PERSISTED here at analysis time, as its own
  // real `suggestedAlternative` when the primary assignment's eligibility
  // is lost later — alternative selection is domain policy, computed
  // once here, never re-derived independently by the UI/CLI/router (which
  // would risk drifting to different answers for the same real state).
  // recommendedAssignment freezes the real original pick (model, fallback,
  // decisionEvidence) — immutable, never touched by a later override. The
  // top-level model/fallback/decisionEvidence fields are the CURRENT
  // OPERATIONAL assignment (what project-router.js actually resolves
  // against) — identical to recommendedAssignment until a human overrides
  // this role (see applyProjectTeamOverride), at which point they diverge
  // and overrideEvidence records the real access/evidence state behind
  // that specific override, never reusing the original recommendation's
  // own evidence as if it justified a different model.
  // Operational projectTeam: usable primary, else usable fallback, else a
  // blocked preferred-primary display — never a blocked comparative leader
  // as the live assignment when a validated fallback exists. qualityTeam /
  // efficientTeam stay comparative evidence only.
  const projectTeam = activeRoles.map((role) => {
    const entry = byRoleEfficient.get(role);
    const resolved = resolveOperationalAssignment(entry);
    // The team is roles and bands: `model` stays the default pick, `band` and
    // `pool` are what per-launch routing chooses from across configured providers.
    // Opt-in (`teamShape`): the service sets it; direct callers keep the legacy shape.
    const evidenceShape = teamShape ? roleShape(role, { models: activeProviderScored, eligibility, registry, roleCapabilities, roleCatalog, projectDemand }) : {};
    // S6: a standard seat has no evidence-qualified pool by definition; its pool is the seat and its fallback, so a re-form and routing see a usable seat.
    const shape = teamShape && resolved.standard && !evidenceShape.pool?.length
      ? { ...evidenceShape, pool: [resolved.model, resolved.fallback].filter(Boolean).map(({ adapterId, modelId, displayName }) => ({ adapterId, modelId, displayName: displayName ?? null, utility: 0 })) }
      : evidenceShape;
    return {
      role,
      ...shape,
      model: resolved.model,
      fallback: resolved.fallback,
      decisionEvidence: resolved.decisionEvidence,
      reason: resolved.reason,
      assignmentState: resolved.assignmentState,
      ...(resolved.evidenceGap ? { evidenceGap: resolved.evidenceGap } : {}),
      ...(resolved.standard ? { standard: resolved.standard } : {}),
      ...(resolved.independence ? { independence: resolved.independence } : {}),
      assignmentSource: "recommended",
      recommendedAssignment: resolved.recommendedAssignment,
      overrideEvidence: null
    };
  });

  assertCompatibleProjectTeam({ projectTeam, demandAssessment: projectDemand?.assessment ?? null }, activeProviderScored, roleCatalog, ownedEvidenceStore, ownedEvidenceAccountKey, teamProviders, { evidenceGapGate: false });

  const phasePlan = buildPhasePlan({ idealTeam: projectTeam, providerCapacity, samples: quotaSamples, now,
    selectTeam: (capacity, available, phaseRoleProviderAllowed) => {
      const providers = teamProviders.filter(provider => !providerCapacity?.[provider]
        || available.includes(provider));
      const entries = buildEfficientTeam(activeProviderScored, eligibility, registry, {
        ...generationOption, strictModelCap: true, evidenceModels: teamSelectionPool, standardTeam, roleBandPools, teamProviders, providerCapacity: capacity, phaseProviders: providers, phaseRoleProviderAllowed,
        projectDemand, roleCapabilities, ownedEvidenceStore, accountKey: ownedEvidenceAccountKey, roleTelemetry, roleCatalog
      });
      // Always use the coordinated selection for projected capacity. Restoring
      // ideal picks independently would bypass provider shares and current caps.
      return activeRoles.map(role => {
        const entry = entries.find(entry => entry.role === role);
        const resolved = resolveOperationalAssignment(entry);
        return { role, model: resolved.assignmentState === "blocked" ? null : resolved.model,
          fallback: resolved.fallback, reason: resolved.reason, assignmentState: resolved.assignmentState,
          decisionEvidence: resolved.decisionEvidence, selection: entry?.selection ?? null, qualifiedAlternatives: entry?.qualifiedAlternatives ?? [] };
      });
    }
  });

  return {
    status: "suggested",
    bootstrapAnalyst: bootstrapAnalyst.model,
    bootstrapAnalystChoice: bootstrapAnalyst.choice ?? null,
    bootstrapAnalystSelectionSource: bootstrapAnalyst.selectionSource ?? "recommended",
    bootstrapAnalystRecommendationTags: bootstrapAnalyst.recommendationTags ?? (bootstrapAnalyst.choice ? [bootstrapAnalyst.choice] : []),
    ...(typeof projectGoal === "string" && projectGoal.trim() ? { projectGoal: projectGoal.trim() } : {}),
    // Kairo assigns subagents only. The host session owns orchestration.
    orchestrator: orchestrator?.source === "host" ? { source: "host", model: orchestrator.model ?? null } : { source: "host", model: null },
    activeRoles,
    ...(unseatedRoles.length ? { unseatedRoles } : {}),
    roleCapabilities,
    qualityTeam,
    efficientTeam: efficientRoles,
    providerCapacity: providerCapacity ?? null,
    projectTeam,
    phasePlan,
    profileFingerprint: profile.fingerprint,
    // The structure this team was formed for: the baseline automatic re-forming compares against.
    ...(teamShape ? { structure: structuralSnapshot({ roles: projectTeam.map(({ role }) => role), teamProviders, eligibility, models: scoredAll }) } : {}),
    // S35: the verified analyst assessment and the raises it caused (null when
    // the mechanical fallback applied).
    demandAssessment: projectDemand?.assessment ?? null,
    approvedAt: null
  };
}

/**
 * Whether a persisted, previously-approved ProjectStrategy is STALE — its
 * real underlying evidence (the ProjectProfile it was built from) has
 * genuinely changed, not just "some time has passed". A suggested (never
 * approved) strategy is never marked stale — it wasn't a commitment yet.
 * @param {object|null} strategy - the persisted ProjectStrategy, or null (NOT_ANALYZED)
 * @param {object} currentProfile - a freshly computed ProjectProfile
 * @returns {boolean}
 */
export function isStrategyStale(strategy, currentProfile) {
  if (!strategy || strategy.status !== "active") return false;
  return strategy.profileFingerprint !== currentProfile.fingerprint;
}

// projectTeam editing (section 4 — "Edición persistida del PROJECT TEAM").
// A SUGGESTED strategy only, never active/stale (see applyProjectTeamOverride/
// resetProjectTeamAssignment's own guards) — the review-before-approval
// window, not a way to silently mutate an already-running team.

/**
 * The real edit catalog for one role — every real
 * candidate (scored AND unscored) from active providers, each with
 * its own real accessMode/availability/evidenceStatus and (when the
 * registry has real evidence for it) a real RoleEvaluation for this
 * SPECIFIC role — reused via capability-scoring.js's own
 * computeRoleEvaluations, never a new scoring formula. The role's
 * required capabilities come from the GLOBAL role-profiles.js table
 * (ROLE_CAPABILITIES), not the project's own analyst-derived
 * requirements — the persisted ProjectStrategy doesn't carry the full
 * ProjectProfile forward, only its fingerprint, so the project-specific
 * capability mix isn't available again at edit time; the global table is
 * real, existing data, not an invented substitute. The host displays the
 * persisted current assignment separately; this catalog never rewrites it.
 * @param {string} role
 * @param {object} candidates - `scoredAll`, `eligibility`, `registry`, `unscoredModels`
 * @returns {{role: string, models: Array<{candidateKey: string, adapterId: string, modelId: string, displayName: string, accessMode: string|null, evidenceStatus: string, available: boolean, roleEvaluation: object|null}>}}
 */
export function computeProjectTeamEditCatalog(role, {
  scoredAll = [], manualSelectionScoredPool = scoredAll, eligibility = {}, registry = null, unscoredModels = [], teamProviders = KAIRO_ACTIVE_PROVIDERS
}) {
  const capabilities = ROLE_REGISTRY[role]?.capabilities;
  if (!capabilities) return { role, models: [] };

  const teamScored = manualSelectionScoredPool.filter((model) => (
    teamProviders.includes(model.adapterId) && !BLOCKED_ENTITLEMENTS.has(model.entitlement)
  ));
  // Lifecycle never excludes a candidate: access is the only exclusion.
  const teamUnscored = unscoredModels.filter((model) => (
    teamProviders.includes(model.adapterId)
    && !BLOCKED_ENTITLEMENTS.has(model.entitlement)
  ));
  // Same real registry-seeding every other role computation relies on
  // (buildAiTeam/buildEfficientTeam's own ensureRegistry) — a caller's
  // real registry might already have richer evidence (Hugging Face,
  // manufacturer snapshots, Kairo's own telemetry); a bare/empty one gets
  // scoreAvailableModels' own AA fields seeded in, never left empty.
  const effectiveRegistry = ensureRegistry(teamScored, registry);
  const evaluations = computeRoleEvaluations(effectiveRegistry, teamScored, role, capabilities.required);

  const scoredEntries = teamScored.map((model) => {
    const key = candidateKeyOf(model);
    return {
      candidateKey: key, adapterId: model.adapterId, modelId: model.modelId,
      displayName: model.modelName ?? model.displayName ?? model.modelId,
      accessMode: model.accessMode ?? null, evidenceStatus: model.evidenceStatus ?? "scored",
      entitlement: model.entitlement ?? null, entitlementReason: model.entitlementReason ?? null,
      available: eligibility[model.adapterId]?.ok === true,
      roleEvaluation: evaluations.get(`${model.adapterId}::${model.modelId}`) ?? null
    };
  });
  const unscoredEntries = teamUnscored.map((model) => ({
    candidateKey: candidateKeyOf(model), adapterId: model.adapterId, modelId: model.modelId,
    displayName: model.displayName ?? model.modelId,
    accessMode: model.accessMode ?? null, evidenceStatus: "unscored",
    entitlement: model.entitlement ?? null, entitlementReason: model.entitlementReason ?? null,
    available: eligibility[model.adapterId]?.ok === true,
    roleEvaluation: null
  }));

  return { role, models: [...scoredEntries, ...unscoredEntries] };
}

/**
 * Whether two real model references identify the SAME real candidate —
 * prefers candidateKey (the real identity/scoring join key), but falls
 * back to adapterId+modelId when either side lacks one, so "is this the
 * same real model as the recommendation" stays correct even for a real
 * model reference that predates the candidateKey join.
 */
function sameModel(a, b) {
  if (!a || !b) return false;
  if (a.candidateKey && b.candidateKey) return a.candidateKey === b.candidateKey;
  return a.adapterId === b.adapterId && a.modelId === b.modelId;
}

const UNSEATED_REASON = "No model with a capability evaluation for this role is available.";

/** The strategy with an unseated role turned into an empty, blocked seat the override can then fill. Other roles pass through. */
function seatUnseatedRole(strategy, role) {
  const unseated = (strategy?.unseatedRoles ?? []).find((row) => row.role === role);
  if (!unseated || strategy.status !== "suggested" || !Array.isArray(strategy.projectTeam) || strategy.projectTeam.some((entry) => entry.role === role)) return strategy;
  const frozen = { model: null, fallback: null, decisionEvidence: null, reason: unseated.reason ?? UNSEATED_REASON, assignmentState: "blocked", unseated: true };
  const remaining = strategy.unseatedRoles.filter((row) => row.role !== role);
  const { unseatedRoles: _dropped, ...rest } = strategy;
  return {
    ...rest, ...(remaining.length ? { unseatedRoles: remaining } : {}),
    activeRoles: [...(strategy.activeRoles ?? []), role],
    projectTeam: [...strategy.projectTeam, { role, model: null, fallback: null, decisionEvidence: null, reason: frozen.reason,
      assignmentState: "blocked", assignmentSource: "recommended", recommendedAssignment: frozen, overrideEvidence: null }]
  };
}

function findProjectTeamEntry(strategy, role) {
  if (!strategy) throw new Error("No project strategy to edit — run /project analyze first.");
  if (strategy.status !== "suggested") throw new Error(`Cannot edit a ${strategy.status?.toUpperCase() ?? "UNKNOWN"} project strategy — only a SUGGESTED one is editable.`);
  if (!Array.isArray(strategy.projectTeam)) throw new Error("This project strategy was approved before projectTeam existed — re-analyze and approve to enable editing.");
  const index = strategy.projectTeam.findIndex((entry) => entry.role === role);
  if (index === -1) throw new Error(`"${role}" is not part of this project's team.`);
  return index;
}

/**
 * Applies a manual override to one role — the real, edit-catalog-sourced
 * `candidate` becomes the role's real operational model. Picking the same
 * candidate as the role's own real recommendation is treated as a reset
 * (see resetProjectTeamAssignment), not a redundant override — the plan's
 * own "choosing the recommended model again removes the override" rule.
 * recommendedAssignment is NEVER touched; a legacy entry that predates
 * this field (recommendedAssignment undefined) has its own current real
 * model/fallback/decisionEvidence captured as the recommendation here,
 * lazily, since that WAS this project's real original recommendation
 * before any override existed — never lost, never guessed.
 * @param {object} strategy - the persisted SUGGESTED ProjectStrategy
 * @param {string} role
 * @param {{candidateKey: string, adapterId: string, modelId: string, displayName: string, accessMode?: string|null, available?: boolean, evidenceStatus?: string, roleEvaluation?: object|null}} candidate -
 *   one real entry from computeProjectTeamEditCatalog's own output.
 * @returns {object} the updated ProjectStrategy (still status: "suggested")
 */
export function applyProjectTeamOverride(strategy, role, candidate) {
  strategy = seatUnseatedRole(strategy, role);
  const index = findProjectTeamEntry(strategy, role);
  const entry = strategy.projectTeam[index];
  const recommendedAssignment = entry.recommendedAssignment
    ?? { model: entry.model, fallback: entry.fallback ?? null, decisionEvidence: entry.decisionEvidence ?? null, reason: entry.reason ?? null, assignmentState: entry.assignmentState ?? "ready" };

  // An explicit acknowledgement for the recommended model itself (a marked seat accepted as it is) is kept, bound to
  // this role and model; any other same-model choice is the plain reset to the recommendation.
  const sameAsRecommended = sameModel(recommendedAssignment.model, candidate);
  if (sameAsRecommended && candidate.capabilityAcknowledged !== true) {
    return resetProjectTeamAssignment(strategy, role);
  }

  // S3: the marker described the recommended model; a manual assignment is judged by its own acknowledgement.
  // The independence label describes the seat the selector chose; a manual assignment is a different seat and never inherits it.
  const { evidenceGap: _recommendedGap, standard: _recommendedStandard, independence: _recommendedIndependence, ...withoutMarker } = entry;
  const updatedEntry = {
    ...withoutMarker,
    ...(sameAsRecommended && entry.evidenceGap ? { evidenceGap: entry.evidenceGap } : {}),
    ...(sameAsRecommended && entry.standard ? { standard: entry.standard } : {}),
    recommendedAssignment,
    model: {
      candidateKey: candidate.candidateKey ?? null, adapterId: candidate.adapterId, modelId: candidate.modelId,
      displayName: candidate.displayName ?? null, accessMode: candidate.accessMode ?? null
    },
    // The real recommendation's own fallback/decisionEvidence/reason
    // describe THAT candidate's Pareto selection, never a human
    // override's — an override has no real computed fallback, decision
    // receipt, or ranking reason of its own (it wasn't chosen by the
    // ranking at all), so all three are honestly cleared rather than left
    // pointing at evidence for a different model, which would
    // misrepresent it as if it applied here.
    fallback: null,
    decisionEvidence: null,
    reason: null,
    assignmentState: "ready",
    assignmentSource: "override",
    overrideEvidence: {
      accessMode: candidate.accessMode ?? null, available: candidate.available ?? null,
      evidenceStatus: candidate.evidenceStatus ?? null, roleEvaluation: candidate.roleEvaluation ?? null,
      entitlement: candidate.entitlement ?? null, entitlementReason: candidate.entitlementReason ?? null,
      // Written only for an explicit assignment that accepted the missing capability evidence, for this role and this model.
      ...(candidate.capabilityAcknowledged === true
        ? { capabilityAcknowledged: true, acknowledgedModel: { role, adapterId: candidate.adapterId, modelId: candidate.modelId } } : {})
    }
  };
  const projectTeam = [...strategy.projectTeam];
  projectTeam[index] = updatedEntry;
  return { ...strategy, projectTeam };
}

/**
 * Removes a role's override (if any) and restores its real original
 * recommendation — model, fallback, and decisionEvidence exactly as
 * recommendedAssignment froze them. A no-op-shaped call on a role that
 * was never overridden just re-confirms the same real recommendation.
 * @param {object} strategy - the persisted SUGGESTED ProjectStrategy
 * @param {string} role
 * @returns {object} the updated ProjectStrategy (still status: "suggested")
 */
export function resetProjectTeamAssignment(strategy, role) {
  const index = findProjectTeamEntry(strategy, role);
  const entry = strategy.projectTeam[index];
  const recommendedAssignment = entry.recommendedAssignment
    ?? { model: entry.model, fallback: entry.fallback ?? null, decisionEvidence: entry.decisionEvidence ?? null, reason: entry.reason ?? null, assignmentState: entry.assignmentState ?? "ready" };
  if (recommendedAssignment.unseated === true) {
    // A role that had no seat goes back to the list of roles without one; nothing of the manual choice stays behind.
    const { activeRoles = [], unseatedRoles = [] } = strategy;
    return { ...strategy, activeRoles: activeRoles.filter((id) => id !== role),
      unseatedRoles: [...unseatedRoles, { role, reason: recommendedAssignment.reason ?? UNSEATED_REASON }],
      projectTeam: strategy.projectTeam.filter((_, position) => position !== index) };
  }
  const { evidenceGap: _currentGap, standard: _currentStandard, independence: _currentIndependence, ...withoutMarker } = entry;
  const updatedEntry = {
    ...withoutMarker,
    ...(recommendedAssignment.evidenceGap ? { evidenceGap: recommendedAssignment.evidenceGap } : {}),
    ...(recommendedAssignment.standard ? { standard: recommendedAssignment.standard } : {}),
    ...(recommendedAssignment.independence ? { independence: recommendedAssignment.independence } : {}),
    recommendedAssignment,
    model: recommendedAssignment.model, fallback: recommendedAssignment.fallback,
    decisionEvidence: recommendedAssignment.decisionEvidence, reason: recommendedAssignment.reason ?? null,
    assignmentState: recommendedAssignment.assignmentState ?? "ready",
    assignmentSource: "recommended",
    overrideEvidence: null
  };
  const projectTeam = [...strategy.projectTeam];
  projectTeam[index] = updatedEntry;
  return { ...strategy, projectTeam };
}

/** Select a forecast interval without treating its horizon as an expiry. */
export function currentTeamPhase(phasePlan, now = Date.now()) {
  const phases = [...(phasePlan?.phases ?? [])].sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt));
  const index = phases.findIndex(phase => Date.parse(phase.startsAt) <= now
    && (phase.endsAt == null || now < Date.parse(phase.endsAt)));
  return { phases, index, phase: phases[index] ?? null };
}
