import { buildCompleteCandidateCatalog } from "../intelligence/model-candidate-catalog.js";
import { buildAiTeam } from "../intelligence/model-intelligence.js";
import { currentRegistry, roleIdsOnRead, withRoleCatalog } from "../intelligence/role-registry.js";
import { catalogRowBillingGate } from "../intelligence/billing-policy.js";
import { readTaskAuthorship, effectiveAuthors } from "./task-authorship.js";
import { OFFICIAL_SEAT_ROLES } from "./native-agent-map.js";
import { lstat, readFile, realpath, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";

/**
 * S26: the provisional Default Team for a repository without a project strategy.
 *
 * It is a discovery and proposal artifact computed in memory on every read: never persisted, never approved, and never
 * permission to launch. The bootstrap analyst confirmation that approves a persistent strategy is untouched. Candidates come
 * from the catalog and access evidence the caller already holds (no fixed model ids); the roles are the nine official seats
 * (Official Team Readiness G1: the S3 cells, OFFICIAL_SEAT_ROLES from the registry's default catalog without Frontier Authority,
 * Execution Coordinator and Delivery Coordinator, D-A1), resolved through the shared role registry (`defaultTeam` metadata), not a
 * second role list. A responsibility catalog, not nine agents that run at once.
 */
export const BOOTSTRAP_RESPONSIBILITIES = OFFICIAL_SEAT_ROLES;
export const BOOTSTRAP_NO_BUILDER = "bootstrap_no_eligible_builder";
export const BOOTSTRAP_PROVISIONAL = "bootstrap_provisional";
export const BOOTSTRAP_PROVIDER_UNAVAILABLE = "bootstrap_provider_unavailable";
export const BOOTSTRAP_EVIDENCE_STALE = "bootstrap_evidence_stale";
export const BOOTSTRAP_EVIDENCE_STALE_REMEDY = "team route reads only the persisted routing inputs of this repository and none is current (live provider access and quota are never reconstructed from history, and a plain route never refreshes providers): they are written when a project team is approved or refreshed, so run kairo team analyze to draft and approve a project team; an explicit live read (kairo team route --refresh needs an approved team, kairo team verify-access --refresh) launches provider CLIs and needs your authorization.";
export const NOT_A_GIT_REPOSITORY = "not_a_git_repository";
export const BOOTSTRAP_NO_BUILDER_REMEDY = "No provisional Builder can be formed from fresh routing inputs: verify provider access (kairo team verify-access --refresh), then run kairo team analyze to draft and approve a project team.";
export const BOOTSTRAP_BELOW_FLOOR_REMEDY = "No candidate with usable access meets the Builder quality floor: refresh the local catalog and capability evidence (kairo team verify-access --refresh), then run kairo team analyze to draft and approve a project team.";
export const BOOTSTRAP_CONFIRM_REMEDY = "Review this provisional team and approve a project team with kairo team analyze before delegating; the bootstrap is not an approved strategy and launches nothing.";
export const REVIEWER_HUMAN_APPROVAL_REASON = "No qualified independent Reviewer is certified for this task: the review needs human approval, never a certified automatic review.";

/**
 * The Git project root of `cwd` by walking up to the nearest `.git` (directory or linked-worktree file), with filesystem reads only: no git
 * process runs, so `--local-only` stays free of any CLI invocation. No repository is the specific error below, never an Architect message.
 */
export async function findLocalProjectRoot(cwd) {
  const requested = await realpath(resolve(cwd ?? process.cwd()));
  for (let dir = requested; ; dir = dirname(dir)) {
    const marker = await lstat(resolve(dir, ".git")).catch(() => null);
    if (marker) {
      // A marker counts only when it leads to a real, readable repository: a `.git` directory with a HEAD, or a linked-worktree
      // file naming an existing gitdir with a HEAD. A dangling or hollow marker is the specific error (git itself refuses it).
      if (await isRealGitDir(marker.isDirectory() ? resolve(dir, ".git") : await gitdirOf(resolve(dir, ".git"), dir))) return dir;
      throw notAGitRepository(requested);
    }
    if (dirname(dir) === dir) throw notAGitRepository(requested);
  }
}
async function gitdirOf(file, dir) {
  try {
    const match = /^gitdir:\s*(.+?)\s*$/m.exec(await readFile(file, "utf8"));
    return match ? resolve(dir, match[1]) : null;
  } catch { return null; }
}
async function isRealGitDir(path) {
  if (!path) return false;
  const info = await stat(path).catch(() => null);
  if (!info?.isDirectory()) return false;
  return Boolean(await stat(resolve(path, "HEAD")).then(head => head.isFile()).catch(() => false));
}
export function notAGitRepository(path) {
  return Object.assign(new Error(`No Git repository found at or above ${path}: run git init there, or pass --cwd of a Git repository.`), { code: NOT_A_GIT_REPOSITORY });
}
/** The legacy shared root resolver names the Architect; a bootstrap-facing caller reports the specific error instead. */
export function specificGitError(error) {
  const match = /^Architect requires a Git repository: (.*)$/s.exec(String(error?.message ?? ""));
  return match ? notAGitRepository(match[1]) : error;
}

/** Scored evidence plus the explicitly unscored catalog identities: the one candidate list every bootstrap read starts from (CLI and service). */
export function modelEvidenceCatalog(intelligence = {}) {
  return [...(intelligence.scoredAll ?? []), ...(intelligence.unscoredModels ?? []).map(model => ({ ...model, evidenceStatus: "unscored" }))];
}

/** The routing inputs the bootstrap reads from one local model-intelligence snapshot; the same shape for the CLI and the service. */
export function bootstrapEvidenceInputs(intelligence = {}, teamProviders = null) {
  const models = modelEvidenceCatalog(intelligence).map(model => {
    if (model.evidenceStatus !== "unscored" || model.accessMode != null) return model;
    // Cached catalog identities omit accessMode: restore it through the canonical catalog, never a second provider policy.
    const [identity] = buildCompleteCandidateCatalog([{ adapterId: model.adapterId, models: [{ id: model.modelId }] }], []);
    return { ...model, accessMode: identity.accessMode };
  });
  return {
    models: Array.isArray(teamProviders) ? models.filter(model => teamProviders.includes(model.adapterId)) : models,
    eligibility: intelligence.eligibility ?? {}, modelEntitlement: intelligence.modelEntitlement ?? {},
    providerCapacity: intelligence.providerCapacity ?? {}, registry: intelligence.registry ?? null
  };
}

/**
 * The single place that turns the local evidence of a repository without a strategy into route arguments. `team route` and the conversation
 * service both build their bootstrap request here, so an equivalent snapshot gives the same composition, eligibility and block reasons.
 * Read-only: `intelligence` is a snapshot the caller already read locally (no model call, no refresh), `authors` the effective task authors.
 */
export function bootstrapRouteArgs({ role, intelligence, teamProviders, roleCatalog, activeHost, constrainProvider, authors, evidenceError, evidenceStale, evidence, occupancy } = {}) {
  const known = (authors?.excludedProviders?.length ?? 0) > 0 || (authors?.unknownAuthorWriters ?? 0) > 0;
  return {
    role, strategy: null, roleCatalog, teamProviders, ...(activeHost ? { activeHost } : {}), ...bootstrapEvidenceInputs(intelligence ?? {}, teamProviders),
    ...(constrainProvider ? { constrainProvider } : {}), ...(known ? { excludedProviders: authors.excludedProviders, unknownAuthorWriters: authors.unknownAuthorWriters, ...(authors.effective ? { effectiveAuthors: authors.effective } : {}) } : {}),
    ...(evidenceError ? { evidenceError } : {}), ...(evidenceStale ? { evidenceStale } : {}), ...(evidence ? { bootstrapEvidence: evidence } : {}),
    ...(occupancy?.assignedRoles?.length ? { assignedRoles: occupancy.assignedRoles, now: occupancy.now } : {})
  };
}

/**
 * The roles the bootstrap seats, read from the registry: the official seats the registry holds in its default catalog. A legacy or
 * available role is never seated. The official seats whose activation is signal-driven (`defaultTeam: false`, for example Documenter)
 * are seats of the official team all the same (G1): the official team is a responsibility catalog, never activated per project here.
 */
export function bootstrapRoles(roleCatalog = null) {
  return withRoleCatalog(roleCatalog, () => BOOTSTRAP_RESPONSIBILITIES
    .flatMap(role => roleIdsOnRead(role)).filter((role, index, all) => currentRegistry()[role]?.catalog === "default" && all.indexOf(role) === index));
}

/** The capability requirements of each seated role, read from the same registry the selector ranks with. */
export function bootstrapRoleCapabilities(roleCatalog = null) {
  return withRoleCatalog(roleCatalog, () => Object.fromEntries(bootstrapRoles().map(role => [role, currentRegistry()[role].capabilities])));
}

/**
 * The structured reason a seat the selector filled has no demonstrated aptitude, or null: a standard-list marker, an unscored capability, or a
 * `fallback` decision (the selector's own record of a missed role floor). It reads structured state only, never reason text, and accepts both a
 * raw selector entry (`primary`) and a stored strategy seat (`model`). The default team and the seat composition of an analyzed team share it.
 */
export function structuralWithheldReason(entry) {
  return entry?.standard ? "standard_list_without_aptitude" : (entry?.primary ?? entry?.model)?.evidenceStatus === "unscored" ? "capability_unscored"
    : entry?.decisionEvidence?.decisionType === "fallback" ? "below_role_floor" : null;
}

const EVIDENCE_RANK = Object.freeze({ recommended: 0, conditional: 1 });

/**
 * Seats the minimal roles with the shared selector (same ranking, aptitude floor and hard two-roles-per-model cap as any team).
 * `routable(model)` is the router's own access predicate (automatic, eligible provider, verified entitlement). It answers `true`, or the
 * reason the candidate cannot be routed (a string; any other falsy answer is the generic access reason): a candidate that fails it, or whose
 * capability evidence is unscored, never reaches a seat. A seat the selector could only fill below the role's absolute floor is withheld. A model billing does not admit (a credit-billing family, an
 * unrecognized line) is excluded and reported with reason `billing_blocked`, its billing state and reason. `standardTeam` (default `null`: no list is consulted, exactly as before) is an optional validated standard team list; a seat it
 * fills is never executable: it is returned in `withheld` with reason `standard_list_without_aptitude` and a `standard` marker (list version).
 * `evidencePolicy` (default `null`: no policy, exactly as before) is an optional pure verdict on the evidence behind a seat the selector filled;
 * it never changes the selector's ranking. A seat whose verdict tier is not `recommended` is withheld with reason `insufficient_evidence`; the
 * verdict (sources, confidence) is carried on the seat, recommended or withheld, as `evidence`.
 * `generationInventory` (default `null`: no generation policy, exactly as before) is the lineage inventory of the shared selector (slice 10):
 * a superseded candidate (published lifecycle first, catalog lineage second) is excluded from ordinary selection (justified_legacy only
 * recommends an exception; an explicit Owner choice is the only authorization), and is reported in `excluded` with gate `generation` failed, its reason and the roles it is excluded from.
 * `projectDemand`, `roleTelemetry` and `ownedEvidenceStore` (default `null`: not forwarded, exactly as before) are the selector's own demand,
 * measured role telemetry (Outcome Learning) and owned aptitude evidence inputs, forwarded unchanged to buildAiTeam.
 * `alternatives` (default `false`: no field is added, exactly as before) asks the shared selector for its substitution check (T12): each
 * seat, recommended or withheld, then carries `rankPosition` (its position in the selector's ranking of the role, or in the standard list
 * for a standard seat) and `substitutions` (`seatRank`, `ranking`, `admitted` and `blocked` candidates with their rank and blocking cause).
 * @returns {{ strategy: object|null, team: object[], excluded: object[], withheld: object[], unlisted: object[], blocked: {code: string, remedy: string}|null, roles: string[] }}
 */
export function buildDefaultTeamBootstrap(options = {}) {
  const gate = options.candidateAdmission;
  if (typeof gate !== "function" || typeof gate.listed !== "function" || options.stickyRoles) return formDefaultTeamBootstrap(options);
  // Incumbents stay (S1): a role whose approved alternatives still seat it (compatible, access, billing, generation, cap and independence as the selector
  // decides) admits ONLY those alternatives; a model outside them is admitted for a role (inside-policy recomposition) only when none of its approved
  // alternatives can seat it. The first run admits only the listed alternatives to find the roles they still seat; the second applies the rule.
  // The composition that keeps the most approved incumbents wins: the strict run seats only listed alternatives, so it is the floor the second run must not fall below.
  const keptOf = result => result.team.filter(seat => gate.listed(seat.role, { adapterId: seat.provider, modelId: seat.modelId })).length;
  const strict = formDefaultTeamBootstrap({ ...options, stickyRoles: "all" });
  const full = formDefaultTeamBootstrap({ ...options, stickyRoles: new Set(strict.team.map(seat => seat.role)) });
  return keptOf(full) >= keptOf(strict) ? full : strict;
}
function formDefaultTeamBootstrap({ models = [], eligibility = {}, registry = null, providerCapacity = null, teamProviders, roleCatalog = null, routable = () => true, standardTeam = null, evidencePolicy = null, generationInventory = null, alternatives = false,
  projectDemand = null, roleTelemetry = null, ownedEvidenceStore = null, candidateAdmission = null, stickyRoles = null } = {}) {
  return withRoleCatalog(roleCatalog, () => {
    const roles = bootstrapRoles();
    const excluded = [];
    // Policy before seats: `candidateAdmission(role, model, tier)` is a hard per-role gate (tier: the evidence verdict of the candidate for the role, or
    // null without an evidencePolicy). A candidate it refuses is never seated for that role; it is reported once in `proposals` (unapplied, needs
    // reapproval), with the policy gap `candidateAdmission.gapOf(role, model, tier)` names (default evidence_insufficient).
    const refusals = new Map();
    const answers = new Map();
    const admission = typeof candidateAdmission === "function" ? (role, model) => {
      const key = `${model.adapterId}::${model.modelId}`;
      const memo = `${role}\u0000${key}`;
      if (answers.has(memo)) return answers.get(memo);
      const tier = evidencePolicy ? evidencePolicy({ role, capabilities: currentRegistry()[role]?.capabilities, adapterId: model.adapterId, modelId: model.modelId })?.tier ?? null : null;
      const incumbentOnly = stickyRoles === "all" || stickyRoles?.has(role) === true;
      const listed = candidateAdmission.listed?.(role, model) === true;
      const retained = incumbentOnly && !listed;
      const admitted = !retained && candidateAdmission(role, model, tier) === true;
      answers.set(memo, admitted);
      if (admitted) return true;
      const row = refusals.get(key) ?? { provider: model.adapterId, modelId: model.modelId, physicalKey: key, roles: [], gaps: {} };
      if (!row.roles.includes(role)) { row.roles.push(role); row.gaps[role] = retained && candidateAdmission(role, model, tier) === true ? "approved_alternative_eligible" : candidateAdmission.gapOf?.(role, model, tier) ?? "evidence_insufficient"; }
      refusals.set(key, row);
      return false;
    } : null;
    const candidates = models.filter(model => {
      // Billing (slice 1): a model billing does not admit (credit family, unrecognized line) is reported, never seated.
      const billing = catalogRowBillingGate(model);
      if (billing) { excluded.push({ provider: model.adapterId, modelId: model.modelId, reason: billing.code, billingState: billing.state, billingReason: billing.reason }); return false; }
      const verdict = routable(model);
      if (verdict !== true && verdict !== undefined) { excluded.push({ provider: model.adapterId, modelId: model.modelId, reason: typeof verdict === "string" ? verdict : "access_unverified_or_not_automatic" }); return false; }
      return true;
    });
    const capabilities = Object.fromEntries(roles.map(role => [role, currentRegistry()[role].capabilities]));
    // `standardTeam: null` (the default) turns the shipped standard list off: a catalog name is never a provisional seat, whatever the list says.
    // The account-scope default preset passes a list so that its seats can be shown as provisional; a seat the list fills is always withheld below.
    const built = candidates.length
      ? buildAiTeam(candidates, eligibility, registry, capabilities, { roleCatalog: { registry: currentRegistry() }, providerCapacity, standardTeam, ...(teamProviders ? { teamProviders } : {}),
        ...(Array.isArray(generationInventory) ? { generationInventory } : {}), ...(alternatives === true ? { alternatives: true } : {}),
        // D2 (2026-12-07): the default preset reuses the selector's existing demand, Outcome Learning (role telemetry) and owned
        // aptitude inputs; each is forwarded only when given, so every other caller forms the same team as before.
        // M1b S3: the evidence verdict orders the candidates before the seats are assigned (recommended, then conditional, then the rest).
        ...(evidencePolicy ? { candidateEligibility: (role, model) => EVIDENCE_RANK[evidencePolicy({ role, capabilities: capabilities[role], adapterId: model.adapterId, modelId: model.modelId, candidates })?.tier] ?? 2 } : {}),
        ...(admission ? { candidateAdmission: admission } : {}),
        ...(projectDemand ? { projectDemand } : {}), ...(roleTelemetry ? { roleTelemetry } : {}), ...(ownedEvidenceStore ? { ownedEvidenceStore } : {}) })
      : [];
    // Slice 10: a superseded candidate the selector excluded stays visible next to the billing and access exclusions, gate `generation` failed.
    for (const record of built.generationExclusions ?? []) {
      if (!candidates.some(model => model.adapterId === record.adapterId && model.modelId === record.modelId)) continue;
      excluded.push({ provider: record.adapterId, modelId: record.modelId, reason: record.reason, gate: record.gate, passed: record.passed, detail: record.detail,
        supersession: record.supersession, roles: record.roles.filter(role => roles.includes(role)), justifiedFor: record.justifiedFor.filter(role => roles.includes(role)),
        statuses: Object.fromEntries(Object.entries(record.statuses).filter(([role]) => roles.includes(role))),
        ...(record.classified ? { classified: Object.fromEntries(Object.entries(record.classified).filter(([role]) => roles.includes(role))) } : {}) });
    }
    const seated = roles.map(role => built.find(entry => entry.role === role)).filter(entry => entry?.primary?.available);
    const verdicts = new Map(evidencePolicy ? seated.map(entry => [entry.role, evidencePolicy({
      role: entry.role, capabilities: capabilities[entry.role], adapterId: entry.primary.adapterId, modelId: entry.primary.modelId, candidates })]) : []);
    // A seat the selector could only fill without demonstrated aptitude is withheld, decided by structured state only (never by reason text):
    // a standard-list marker, an unscored capability, or a `fallback` decision (the selector's own record of a missed role floor).
    const withheldReason = entry => {
      const structural = structuralWithheldReason(entry);
      const tier = verdicts.get(entry.role)?.tier;
      if (structural && !(structural === "below_role_floor" && tier === "conditional")) return structural;
      return tier && !["recommended", "conditional"].includes(tier) ? "insufficient_evidence" : null;
    };
    // T12 carry-over: the selector's per-role rank position and substitution check ride on the seat only when asked for.
    const ranking = entry => alternatives === true && entry.substitutions ? { rankPosition: entry.substitutions.seatRank, substitutions: entry.substitutions } : {};
    const withheldAll = seated.filter(entry => withheldReason(entry))
      .map(entry => ({ role: entry.role, provider: entry.primary.adapterId, modelId: entry.primary.modelId, reason: withheldReason(entry),
        ...(entry.standard ? { standard: entry.standard } : {}), ...(verdicts.has(entry.role) ? { evidence: verdicts.get(entry.role) } : {}), ...ranking(entry) }));
    const teamAll = seated.filter(entry => !withheldAll.some(held => held.role === entry.role))
      .map(entry => ({ role: entry.role, provider: entry.primary.adapterId, modelId: entry.primary.modelId, model: entry.primary, executable: true, reason: entry.reason ?? null,
        ...(verdicts.has(entry.role) ? { evidence: verdicts.get(entry.role) } : {}), ...ranking(entry) }));
    // One admission answer for every seat, whichever selector path produced it (the standard list and the coverage fallbacks do not pass the per-candidate
    // gate): a seat the approval does not list, that the approved policy does not admit at its own evidence tier, or that is only a withheld (provisional)
    // seat, is never seated. The official approval evaluator reads the same listing and the same tier, so no seat left here can make an approval stale.
    const seatModel = entry => ({ adapterId: entry.provider, modelId: entry.modelId });
    const seatListed = entry => candidateAdmission?.listed?.(entry.role, seatModel(entry)) === true;
    const refuseSeat = (entry, gap) => {
      const key = `${entry.provider}::${entry.modelId}`;
      const row = refusals.get(key) ?? { provider: entry.provider, modelId: entry.modelId, physicalKey: key, roles: [], gaps: {} };
      if (!row.roles.includes(entry.role)) { row.roles.push(entry.role); row.gaps[entry.role] = gap; }
      refusals.set(key, row);
    };
    const withheld = admission ? withheldAll.filter(entry => seatListed(entry) || (refuseSeat(entry, `withheld_${entry.reason}`), false)) : withheldAll;
    const team = admission ? teamAll.filter(entry => seatListed(entry) || candidateAdmission(entry.role, seatModel(entry), entry.evidence?.tier ?? null) === true
      || (refuseSeat(entry, candidateAdmission.gapOf?.(entry.role, seatModel(entry), entry.evidence?.tier ?? null) ?? "evidence_insufficient"), false)) : teamAll;
    const builder = team.find(seat => currentRegistry()[seat.role]?.builder === true);
    const builderBelowFloor = withheld.some(held => currentRegistry()[held.role]?.builder === true);
    const blocked = builder ? null : { code: BOOTSTRAP_NO_BUILDER, remedy: builderBelowFloor ? BOOTSTRAP_BELOW_FLOOR_REMEDY : BOOTSTRAP_NO_BUILDER_REMEDY };
    // The ephemeral strategy only feeds the router below; it is never written anywhere and carries no approval.
    const strategy = blocked ? null : {
      status: "active", provisional: true, profileFingerprint: null,
      projectTeam: team.map(seat => ({ role: seat.role, model: seat.model, assignmentSource: "bootstrap" }))
    };
    // A team provider with no candidate row at all was never evaluated (model access for it is not verified): that is neither granted access
    // nor an exhausted quota, and it is reported apart from the excluded rows. The per-model exclusion of denied or unverified Claude models
    // happens upstream of the candidate list and is not reported here (documented limitation).
    const unlisted = [...new Set(teamProviders ?? [])].filter(provider => !models.some(model => model.adapterId === provider))
      .map(provider => ({ provider, reason: "no candidate models are listed for this provider: model access is not verified (neither granted nor exhausted)" }));
    // The unapplied proposals: a candidate the admission refused for a role is shown, never seated (the project router's recommended-alternative-not-applied shape).
    const proposals = [...refusals.values()].map(row => ({ provider: row.provider, modelId: row.modelId, physicalKey: row.physicalKey, roles: [...row.roles].sort(),
      policyGap: row.gaps[row.roles[0]], policyGaps: row.gaps, substitutionRule: "reapproval_proposal", reapprovalRequired: true, applied: false, assignmentSource: "recommendation" }));
    return { strategy, team, excluded, withheld, unlisted, blocked, roles, ...(admission ? { proposals } : {}) };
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
 * 03A L4. The effective authorship of one change in the shape the project router reads: every writer with its provider, requested, reported and
 * served model, effort, execution and provenance (the ledger or trace source and whether the served identity is confirmed), plus the providers of
 * related writing anomalies (provider only). Nothing is inferred: a requested or reported model is never promoted to a served one, and
 * `complete` is false whenever an author is unknown or the window is incomplete (task-authorship.js authorshipGaps).
 * @returns {{ authors: object[], complete: boolean, gaps: string[] }}
 */
export function effectiveAuthorsOf(authorship) {
  const { authors, complete, gaps } = effectiveAuthors(authorship);
  const writers = Array.isArray(authorship?.writers) ? authorship.writers : [];
  // effectiveAuthors lists the writers first and in order, then the related anomalies: the provenance is read from the same index.
  return { authors: authors.map((entry, index) => ({ ...entry, provenance: index < writers.length
    ? { source: Array.isArray(writers[index].source) ? [...writers[index].source] : [], servedIdentity: writers[index].servedIdentity === 'confirmed' ? 'confirmed' : 'unconfirmed' }
    : { source: ['related_anomaly'], servedIdentity: 'unconfirmed' } })), complete, gaps };
}

/**
 * 03A L4. The effective authorship of a linked task, read-only, for any route (configured project or bootstrap). A missing task id has no
 * authorship to read (null: nothing is claimed). An unreadable or unlinked task is an incomplete authorship, never "no author": the route
 * closes on it where the risk policy requires the authors.
 * @returns {Promise<{ authors: object[], complete: boolean, gaps: string[] }|null>}
 */
export async function readEffectiveTaskAuthors({ homeDir, projectRoot, taskId, role, catalog = null }, deps = {}) {
  if (typeof taskId !== "string" || !taskId) return null;
  try {
    const authorship = await (deps.readTaskAuthorship ?? readTaskAuthorship)(homeDir, projectRoot, taskId, { catalog: catalog ?? undefined });
    return effectiveAuthorsOf(authorship);
  } catch { return { authors: [], complete: false, gaps: ["authorship_unreadable"] }; }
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
    return { excludedProviders: authorship.excludedProviders ?? [], unknownAuthorWriters: incomplete ? Math.max(unknown, 1) : unknown, effective: effectiveAuthorsOf(authorship) };
  } catch { return none; }
}
