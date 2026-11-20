import { buildAiTeam } from "../intelligence/model-intelligence.js";
import { currentRegistry, roleIdsOnRead, withRoleCatalog } from "../intelligence/role-registry.js";
import { isCreditBillingId } from "../catalog/hint-policy.js";
import { readTaskAuthorship } from "./task-authorship.js";

/**
 * S26: the provisional Default Team for a repository without a project strategy.
 *
 * It is a discovery and proposal artifact computed in memory on every read: never persisted, never approved, and never
 * permission to launch. The bootstrap analyst confirmation that approves a persistent strategy is untouched. Candidates come
 * from the catalog and access evidence the caller already holds (no fixed model ids); the roles are the minimal
 * responsibilities below, resolved through the shared role registry (`defaultTeam` metadata), not a second role list.
 */
export const BOOTSTRAP_RESPONSIBILITIES = Object.freeze(["Builder", "Test Runner", "Reviewer"]);
export const BOOTSTRAP_NO_BUILDER = "bootstrap_no_eligible_builder";
export const BOOTSTRAP_PROVISIONAL = "bootstrap_provisional";
export const BOOTSTRAP_PROVIDER_UNAVAILABLE = "bootstrap_provider_unavailable";
export const BOOTSTRAP_NO_BUILDER_REMEDY = "No provisional Builder can be formed from fresh routing inputs: verify provider access (kairo team verify-access --refresh), then run kairo team analyze to draft and approve a project team.";
export const BOOTSTRAP_CONFIRM_REMEDY = "Review this provisional team and approve a project team with kairo team analyze before delegating; the bootstrap is not an approved strategy and launches nothing.";
export const REVIEWER_HUMAN_APPROVAL_REASON = "No qualified independent Reviewer is certified for this task: the review needs human approval, never a certified automatic review.";

/** The roles the bootstrap seats, read from the registry; a role the registry does not mark `defaultTeam` is never seated. */
export function bootstrapRoles(roleCatalog = null) {
  return withRoleCatalog(roleCatalog, () => BOOTSTRAP_RESPONSIBILITIES
    .flatMap(role => roleIdsOnRead(role)).filter((role, index, all) => currentRegistry()[role]?.defaultTeam === true && all.indexOf(role) === index));
}

/**
 * Seats the minimal roles with the shared selector (same ranking, aptitude floor and hard two-roles-per-model cap as any team).
 * `routable(model)` is the router's own access predicate (automatic, eligible provider, verified entitlement): a candidate that fails
 * it, or whose capability evidence is unscored, never reaches a seat. A credit-billing family needs explicit owner consent and is
 * excluded and reported instead.
 * @returns {{ strategy: object|null, team: object[], excluded: object[], blocked: {code: string, remedy: string}|null, roles: string[] }}
 */
export function buildDefaultTeamBootstrap({ models = [], eligibility = {}, registry = null, providerCapacity = null, teamProviders, roleCatalog = null, routable = () => true } = {}) {
  return withRoleCatalog(roleCatalog, () => {
    const roles = bootstrapRoles();
    const excluded = [];
    const candidates = models.filter(model => {
      if (isCreditBillingId(model.modelId)) { excluded.push({ provider: model.adapterId, modelId: model.modelId, reason: "explicit_consent_required" }); return false; }
      if (!routable(model)) { excluded.push({ provider: model.adapterId, modelId: model.modelId, reason: "access_unverified_or_not_automatic" }); return false; }
      return true;
    });
    const capabilities = Object.fromEntries(roles.map(role => [role, currentRegistry()[role].capabilities]));
    const built = candidates.length
      ? buildAiTeam(candidates, eligibility, registry, capabilities, { roleCatalog: { registry: currentRegistry() }, providerCapacity, ...(teamProviders ? { teamProviders } : {}) })
      : [];
    const team = roles.map(role => built.find(entry => entry.role === role)).filter(entry => entry?.primary?.available)
      .map(entry => ({ role: entry.role, provider: entry.primary.adapterId, modelId: entry.primary.modelId, model: entry.primary, executable: true, reason: entry.reason ?? null }));
    const builder = team.find(seat => currentRegistry()[seat.role]?.builder === true);
    const blocked = builder ? null : { code: BOOTSTRAP_NO_BUILDER, remedy: BOOTSTRAP_NO_BUILDER_REMEDY };
    // The ephemeral strategy only feeds the router below; it is never written anywhere and carries no approval.
    const strategy = blocked ? null : {
      status: "active", provisional: true, profileFingerprint: null,
      projectTeam: team.map(seat => ({ role: seat.role, model: seat.model, assignmentSource: "bootstrap" }))
    };
    return { strategy, team, excluded, blocked, roles };
  });
}

/**
 * The Reviewer seat's certification for one task. A review is certified independent only when the task authors are known (`excludedProviders`
 * lists every provider that wrote for it, no writer is unidentified) and the routed Reviewer provider is outside them. Anything else is
 * human approval required, never a fictitious certified review.
 */
export function bootstrapReviewerStatus({ reviewerRoute = null, hasReviewerSeat, excludedProviders = [], unknownAuthorWriters = 0 }) {
  const authorsKnown = excludedProviders.length > 0 && !(unknownAuthorWriters > 0);
  const routed = reviewerRoute?.decision === "ROUTED" && reviewerRoute.provider;
  const certified = Boolean(hasReviewerSeat && authorsKnown && routed && !excludedProviders.includes(reviewerRoute.provider));
  return {
    certified, humanApprovalRequired: !certified,
    reason: certified ? null : !hasReviewerSeat ? REVIEWER_HUMAN_APPROVAL_REASON
      : !authorsKnown ? "The task authors are unknown, so no independent review can be certified: human approval is required."
      : REVIEWER_HUMAN_APPROVAL_REASON
  };
}

/**
 * The effective authors of a linked task, read-only, for the bootstrap route only (the configured-project admission contract is separate).
 * Only an independent-review role under a linked task reads them; anything unreadable or unlinked leaves the authors unknown, so the review
 * is never certified.
 */
export async function readBootstrapAuthors({ homeDir, projectRoot, taskId, role, catalog = null }, deps = {}) {
  const none = { excludedProviders: [], unknownAuthorWriters: 0 };
  if (typeof taskId !== "string" || !taskId) return none;
  if (!withRoleCatalog(catalog, () => currentRegistry()[role]?.independentReview === true)) return none;
  try {
    const authorship = await (deps.readTaskAuthorship ?? readTaskAuthorship)(homeDir, projectRoot, taskId, { catalog: catalog ?? undefined });
    if (authorship?.taskIdStatus !== "linked") return none;
    // Mirrors the holding conditions of computeTaskState (task-governance.js, not exported): incomplete coverage or a related anomaly means the
    // recorded authors may be partial. The providers already known stay excluded; the authors count as unknown, so nothing is certified.
    const incomplete = authorship.coverage !== "window" || (authorship.relatedAnomalies?.length ?? 0) > 0;
    const unknown = Number.isFinite(authorship.unknownProviderWriters) ? authorship.unknownProviderWriters : 0;
    return { excludedProviders: authorship.excludedProviders ?? [], unknownAuthorWriters: incomplete ? Math.max(unknown, 1) : unknown };
  } catch { return none; }
}
