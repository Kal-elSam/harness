// Adaptive role-aptitude qualification planner (dry run, never an authorization).
//
// DESIGN (units, normalization, limits and tie-breaks are fixed BEFORE the weights).
//
// Question answered: which evaluations buy the most useful evidence for composing teams, per role, within a
// bounded exploration budget? Cheapest-first is not the goal; it only breaks ties between equal benefit.
//
// State per (candidate, role): QUALIFIED | NOT_QUALIFIED | PENDING_QUALIFICATION (role-aptitude-state.js).
//   QUALIFIED     -> excluded from new probes, reason `evidence_reused` (+ digest of the deciding row).
//   NOT_QUALIFIED -> excluded, reason `validated_fail_current_version` (planned again only when the probe
//                    or validator version changes, which turns the state into PENDING).
//   PENDING       -> eligible and scored. Reuse never discards or rewrites a stored record.
//
// Terms, all dimensionless in [0, 1]:
//   utility     capability / best KNOWN capability of the role's considered candidates (fraction of the role best).
//               Unknown capability is NEVER the maximum: it takes the median utility of the known candidates
//               (0.5 when none is known), `capabilityKnown: false`, and a wider uncertainty. The provisional
//               value only decides what to investigate; it is not an aptitude claim and is never stored.
//   uncertainty information still missing: by evidence reason (no_evidence/unreadable/account mismatch 0.6,
//               stale or non-operational or insufficient 0.5, error/timeout/age 0.4), plus 0.4 when capability
//               is unknown, capped at 1. Settled states carry 0.
//   coverage    1 when the role has no QUALIFIED candidate and the candidate is the best-ranked open candidate
//               of its provider (before this term), else 0.
//   cheapness   1 - costNorm. costNorm = x / (1 + x), x = cost / median finite cost of the role's considered
//               candidates (cost 0 -> 0; no median -> any positive cost is 1). cost = selection-only
//               task-equivalent cost of the repo's comparable cost weight (model-cost.js, measured role cost
//               when known), WITHOUT the quota divisor so quota is not counted twice. Unknown cost is the worst
//               (costNorm 1), never zero. `costUsd` is the per-call USD estimate from estimateModel, reported
//               next to it: per-model USD collapses when only a task cost is published, so it is not the order key.
//   headroom    provider capacity factor: quota pace factor when known, else remaining percent / 100, clamped to
//               [0, 1]; exhausted provider 0; unknown 0.5 with `headroomKnown: false`. Low headroom penalizes.
// Score = sum(weight * term) over utility, uncertainty, coverage, cheapness, headroom (weights sum to 1, so
// score is in [0, 1]); rounded to 9 decimals so equal inputs compare equal. Higher is better; a more expensive
// or quota-heavier evaluation lowers the score when the other terms are equal.
//
// Total order (independent of enumeration order): score desc, then lower cost (unknown last), then
// `adapterId::modelId` lexicographic. All inputs are sorted by that key before any computation.
//
// Exploration budget (bounded, explicit): at most `maxConsideredPerRole` ranked candidates per role; stage 1 is
// one model per provider (`maxStage1ModelsPerProvider`), the existing per-stage structure. Any candidate whose
// score is at least the lowest selected stage-1 score but that the one-per-provider rule left out is recorded in
// `excludedHighValue`, so the structure is visible and never a silent quota. Stage 2 keeps its existing rules
// (near-equivalence band of the best stage-1 capability, plus a strongest-known fallback only when the role has
// no QUALIFIED candidate) and uses the same ranking.
//
// Dominance (prune only with proof): d prunes c only when d is QUALIFIED (valid, same role contract, operational
// provenance, current), both are of the same provider, both capability and cost are KNOWN, d.capability >=
// c.capability and d.cost <= c.cost. `prunedBy` names d. A candidate with unknown capability or cost is never
// pruned, and neither an older model's evidence nor cheapness alone ever prunes it.
//
// Per-probe evaluation (T42): state is computed per (candidate, role, probe). A role is QUALIFIED for a candidate
// only when EVERY probe of the role is QUALIFIED (full coverage is never relaxed); one validated fail on any
// required probe version makes the role NOT_QUALIFIED for that version; partial coverage is PENDING
// `insufficient_evidence` and names the missing probes. Calls, estimates, totals and maxCalls count only the probes
// still missing (`probesByCandidate`); probes already QUALIFIED are reused, never re-run.
//
// Experiment scope (T42): `experimentScope: { providers }` restricts the candidate POOL for ONE plan (an integration
// experiment, for example validating one provider's execution path). It is recorded as
// `experimentScope: { providers, persisted: false }`, enters the fingerprint, is consumed by no router, strategy or
// team code and is never written anywhere. It never names a model: the algorithm still chooses the candidate from
// the restricted pool. A scoped plan plans no conditional stage 2: stage 2 needs the stored stage-1 snapshot and a
// new authorization (role-aptitude-run.js), never an experiment plan.
//
// Attempt-aware planning (T46): per candidate and probe the planner keeps four things apart, never one blended number.
//   capability uncertainty   whether a technical verdict on the probe exists yet (`information.capability`: open, partial,
//                            acquired);
//   identity uncertainty     whether the provider confirmed which model served the call (`information.identity`: none,
//                            open, mismatch);
//   acquired evidence        attempts and latest verdict already stored (never rewritten or discarded);
//   expected new information what one more probe could still add (`information.expectedNewInformation`: none, capability,
//                            identity, capability+identity).
// A pass whose served model is unconfirmed keeps its state (PENDING_QUALIFICATION `identity_unconfirmed`), but its probe is
// "pending identity reconciliation": repeating it adds nothing while the condition that made it unconfirmed is unchanged.
// The condition is the adapter's declared served-identity capability (source and version), the adapter version and the
// probe contract digest, as recorded on the row (`identity.identityCondition`) against the ones in force now; information
// missing on either side is never a change. Such a candidate is excluded `identity_reconciliation_pending` with its
// scoring terms and score computed exactly as for any other candidate: nothing is subtracted, no model is named, and a
// changed condition re-opens it. When an adapter declares NO served-identity source, no pass of any of its models can ever
// be QUALIFIED, so every open candidate of that adapter is excluded `adapter_identity_blocked` and one derived (never
// persisted, never a preference) blocker `identity_mechanism_unavailable` is reported at the top level: the planner does
// not promote other candidates of that adapter to spend the budget, other adapters are unaffected, and historical
// QUALIFIED rows remain reusable. Declarations come from the caller (`identityCapabilities`); without one nothing is
// blocked and the condition cannot differ on that side.
//
// Fingerprint (`plan.fingerprint` = sha256 of `plan.fingerprintInputs`, so anyone can recompute it). MATERIAL inputs:
//   selection and exact calls (stage 1 and stage 2 members with the probes each runs), exploration budget,
//   limits as exposed (maxCalls value, the owner-set absoluteTimeoutMs and maxOutputBytes values when the plan is
//   bound to them with `grantLimits` and null otherwise, enforced/requiredInGrant flags of both, tokens enforced
//   flag), experiment scope, criteria version and weights, alias table (including contract digests) and team
//   providers, candidate states with reason, attempts, latest verdict, evidence digest and per-probe
//   missing/reused lists, identity reconciliation, capability values with known flags, the served-identity declarations
//   and the blockers (each only when present), role contracts (probe id/version, validator
//   id/version and the evaluation-contract digest), evidence summary (readability, store status, account, max age).
// EXCLUDED on purpose: quota headroom, cost and USD, score, rank and token estimates. They drift continuously and
//   only matter through the selection, which IS material: drift that flips the selection changes the fingerprint,
//   drift that does not leaves a plan that is still the one authorized. The authorization binding additionally
//   pins the exact calls, call cap and snapshot digest. No raw prompts, outputs, tokens or authentication data
//   enter it.
import { withQuotaCosts } from "./model-cost.js";
import { nearEquivalenceBandFor, TEAM_PROVIDERS } from "./role-demand.js";
import { measuredRoleCosts } from "./role-telemetry.js";
import { comparable as comparableGeneration, isOwnerConsentRow } from "./generation-competitiveness.js";
import { ROLE_REGISTRY } from "./role-registry.js";
import { catalogRowBillingGate } from "./billing-policy.js";
import { APTITUDE_STATES, ROLE_ALIAS_TABLE, aptitudeStateOf, currentContractDigest, identityConditionChange, stableDigest } from "./role-aptitude-state.js";

// Conservative fixture-run allowance including context/tool turns, not a spending grant.
export const DEFAULT_APTITUDE_TOKENS_PER_CALL = 200_000;
export const APTITUDE_CRITERIA_VERSION = "1";
export const APTITUDE_WEIGHTS = Object.freeze({ utility: .15, uncertainty: .25, coverage: .10, cheapness: .30, headroom: .20 });
export const APTITUDE_EXPLORATION_BUDGET = Object.freeze({ maxConsideredPerRole: 64, maxStage1ModelsPerProvider: 1,
  topGroupRule: "score >= lowest selected stage-1 score" });
const UNCERTAINTY = Object.freeze({
  no_evidence: .6, evidence_unreadable: .6, account_mismatch: .6, stale_probe_version: .5, stale_validator_version: .5,
  non_operational_origin: .5, insufficient_evidence: .5, technical_error: .4, timeout: .4, stale_age: .4,
  // A pass whose served model the provider did not confirm (or that differs from the requested one) approves nothing:
  // the information is as missing as with no evidence. Explicit so the table states it instead of the default.
  identity_unconfirmed: .6, identity_mismatch: .6
});
const UNKNOWN_CAPABILITY_WIDENING = .4;
const UNKNOWN_HEADROOM = .5;
const keyOf = model => `${model.adapterId}::${model.modelId}`;
const nonnegative = value => typeof value === "number" && Number.isFinite(value) && value >= 0;
const round = (value, places = 6) => Math.round(value * 10 ** places) / 10 ** places;
const clamp01 = value => Math.min(1, Math.max(0, value));
const byKey = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function estimateModel(model, calls, measured) {
  const hasMeasured = nonnegative(measured?.medianTokens);
  const tokens = calls * (hasMeasured ? measured.medianTokens : DEFAULT_APTITUDE_TOKENS_PER_CALL);
  // S47 currently retains total tokens, not the input/output split. Never infer
  // a split from independent medians of cost and tokens.
  const input = measured?.medianInputTokens;
  const output = measured?.medianOutputTokens;
  const hasSplit = hasMeasured && nonnegative(input) && nonnegative(output) && input + output > 0;
  const inputFraction = hasSplit ? input / (input + output) : 0;
  const outputPrice = model.priceOutputPerMTok;
  const inputPrice = model.priceInputPerMTok;
  const rate = nonnegative(outputPrice) && (!hasSplit || nonnegative(inputPrice))
    ? (hasSplit ? inputFraction * inputPrice + (1 - inputFraction) * outputPrice : outputPrice)
    : null;
  return {
    calls, tokens, usd: rate == null ? null : tokens * rate / 1e6,
    tokenSource: hasMeasured ? "measured" : "default",
    priceAssumption: hasSplit ? "measured input/output token ratio; AA prices per MTok"
      : "unknown input/output ratio: all tokens at AA output price (upper bound assuming output price >= input price)"
  };
}

/**
 * An "available" responsibility (registry catalog "available") is not a seat of any team: its probe is planned only when the
 * role is requested by name, never by default.
 */
export const isAvailableAptitudeRole = role => ROLE_REGISTRY[role]?.catalog === "available";

/** Roles whose probes have no editable paths (derived from probe definitions). */
export function readOnlyAptitudeRoles(probes = []) {
  const roles = [...new Set(probes.map(probe => probe.role))];
  return roles.filter(role => probes.filter(probe => probe.role === role)
    .every(probe => !(probe.editablePaths?.length > 0)));
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? (sorted[Math.floor(sorted.length / 2)] + sorted[Math.floor((sorted.length - 1) / 2)]) / 2 : null;
}

function headroomOf(capacity) {
  const remaining = capacity?.quotaRemainingPercent;
  const pace = capacity?.quotaPaceFactor;
  if (remaining === 0 || pace === 0) return { value: 0, known: true };
  if (nonnegative(pace)) return { value: clamp01(pace), known: true };
  if (nonnegative(remaining) && remaining <= 100) return { value: clamp01(remaining / 100), known: true };
  return { value: UNKNOWN_HEADROOM, known: false };
}

const IDENTITY_REASONS = Object.freeze(["identity_unconfirmed", "identity_mismatch"]);

/** Reconciliation of one probe whose pass the provider did not confirm: pending while the condition is unchanged. */
function reconciliationOf(result, probe, capability) {
  if (result.state !== APTITUDE_STATES.PENDING || result.reason !== "identity_unconfirmed" || !result.detail.identity) return null;
  const change = identityConditionChange(result.detail.identity, {
    ...(capability ? { source: capability.source, version: capability.version, ...(capability.adapterVersion == null ? {} : { adapterVersion: capability.adapterVersion }) } : {}),
    contractDigest: currentContractDigest(probe)
  });
  return { probeId: probe.probeId, pending: change.unchanged, change, attemptIdentity: {
    identitySource: result.detail.identity.identitySource, identityConfidence: result.detail.identity.identityConfidence, adapterVersion: result.detail.identity.adapterVersion,
    ...(result.detail.identity.identityReason === undefined ? {} : { identityReason: result.detail.identity.identityReason }) } };
}

/**
 * One state per (candidate, role) from one state per probe: any validated fail blocks, all probes QUALIFIED
 * qualifies, otherwise PENDING (`insufficient_evidence` when some probes already qualify). Probes pending identity
 * reconciliation keep the state machine's output but are not offered for a repeat (`missingProbes`).
 */
function roleState(model, role, roleProbes, evidence, table, capability) {
  const perProbe = roleProbes.map(probe => {
    const result = aptitudeStateOf({ candidate: model, role, probe, evidence, table });
    return { probeId: probe.probeId, result, reconciliation: reconciliationOf(result, probe, capability) };
  });
  if (!perProbe.length) {
    return { state: APTITUDE_STATES.PENDING, reason: "no_evidence", missingProbes: [], reusedProbes: [], reconciliations: [], probeInfo: [],
      detail: { attempts: 0, latestVerdict: null, evidenceRef: stableDigest({ none: true }) } };
  }
  const qualified = perProbe.filter(item => item.result.state === APTITUDE_STATES.QUALIFIED);
  const pendingProbes = perProbe.filter(item => item.result.state === APTITUDE_STATES.PENDING);
  const failed = perProbe.find(item => item.result.state === APTITUDE_STATES.NOT_QUALIFIED);
  let decisive;
  let state;
  let reason;
  if (failed) { decisive = failed.result; state = APTITUDE_STATES.NOT_QUALIFIED; reason = decisive.reason; }
  else if (!pendingProbes.length) { decisive = perProbe[0].result; state = APTITUDE_STATES.QUALIFIED; reason = decisive.reason; }
  else { decisive = pendingProbes[0].result; state = APTITUDE_STATES.PENDING; reason = qualified.length ? "insufficient_evidence" : decisive.reason; }
  const historical = perProbe.flatMap(item => item.result.detail.historicalUnderAlias ?? []);
  const viaAlias = perProbe.flatMap(item => (item.result.detail.viaAlias ? [item.result.detail.viaAlias] : []));
  return {
    state, reason, reusedProbes: qualified.map(item => item.probeId),
    missingProbes: state === APTITUDE_STATES.PENDING ? pendingProbes.filter(item => !item.reconciliation?.pending).map(item => item.probeId) : [],
    reconciliations: perProbe.flatMap(item => (item.reconciliation ? [item.reconciliation] : [])),
    // Per probe: has a technical verdict been acquired, and is the identity of that verdict still open?
    probeInfo: perProbe.map(item => ({ probeId: item.probeId, reason: item.result.reason,
      acquired: item.result.state !== APTITUDE_STATES.PENDING || IDENTITY_REASONS.includes(item.result.reason),
      identity: item.result.reason === "identity_unconfirmed" ? "open" : item.result.reason === "identity_mismatch" ? "mismatch" : "none" })),
    detail: {
      attempts: perProbe.reduce((sum, item) => sum + (item.result.detail.attempts ?? 0), 0), latestVerdict: decisive.detail.latestVerdict ?? null,
      evidenceRef: perProbe.length === 1 ? decisive.detail.evidenceRef : stableDigest(perProbe.map(item => item.result.detail.evidenceRef)),
      ...(historical.length ? { historicalUnderAlias: historical } : {}),
      ...(viaAlias.length ? { viaAlias } : {})
    }
  };
}

/** Capability, identity, acquired evidence and expected new information of one candidate (see the attempt-aware block). */
function informationOf(row) {
  const acquired = row.probeInfo.filter(item => item.acquired).length;
  const capability = !row.probeInfo.length || acquired === 0 ? "open" : acquired === row.probeInfo.length ? "acquired" : "partial";
  const identity = row.probeInfo.some(item => item.identity === "open") ? "open" : row.probeInfo.some(item => item.identity === "mismatch") ? "mismatch" : "none";
  const kinds = new Set();
  if (!row.excluded || !["adapter_identity_blocked", "identity_reconciliation_pending", "evidence_reused", "validated_fail_current_version"].includes(row.excluded.reason)) {
    for (const probeId of row.missingProbes) {
      const info = row.probeInfo.find(item => item.probeId === probeId);
      kinds.add(info?.identity === "open" || info?.identity === "mismatch" ? "identity" : "capability");
    }
  }
  return { capability, identity, acquired: { attempts: row.detail.attempts, latestVerdict: row.detail.latestVerdict },
    expectedNewInformation: kinds.size ? [...kinds].sort().join("+") : "none" };
}

/** Compact traceability of the identity reconciliation of one candidate, or null when it has no unconfirmed attempt. */
function reconciliationSummary(row) {
  if (!row.reconciliations.length) return null;
  const pending = row.reconciliations.filter(item => item.pending);
  const reopened = row.reconciliations.filter(item => !item.pending);
  const lead = pending[0] ?? reopened[0];
  const { change } = lead;
  return {
    pending: pending.length > 0, reason: "identity_unconfirmed", probes: pending.map(item => item.probeId),
    ...(reopened.length ? { reopenedProbes: reopened.map(item => item.probeId) } : {}),
    attemptIdentity: lead.attemptIdentity,
    condition: {
      recorded: change.recorded, sourceAtAttempt: change.atAttempt.source, currentSource: change.current.source,
      versionAtAttempt: change.atAttempt.version, currentVersion: change.current.version,
      adapterVersionAtAttempt: change.atAttempt.adapterVersion, currentAdapterVersion: change.current.adapterVersion,
      unchanged: change.unchanged, changed: change.changed
    }
  };
}

function normalizeBudget(override) {
  const budget = { ...APTITUDE_EXPLORATION_BUDGET, ...(override ?? {}) };
  for (const name of ["maxConsideredPerRole", "maxStage1ModelsPerProvider"]) {
    if (!Number.isSafeInteger(budget[name]) || budget[name] < 1) throw new Error(`Invalid aptitude exploration budget: ${name} must be a positive integer`);
  }
  return budget;
}

/** Owner-set grant limits bound into ONE plan: strict positive safe integers, each optional. */
function normalizeGrantLimits(limits) {
  const normalized = { absoluteTimeoutMs: null, maxOutputBytes: null };
  if (limits == null) return normalized;
  for (const name of Object.keys(normalized)) {
    if (!Object.hasOwn(limits, name) || limits[name] === undefined) continue;
    const value = limits[name];
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`Invalid aptitude grant limit: ${name} must be a positive integer`);
    normalized[name] = value;
  }
  return normalized;
}

function normalizeScope(scope, teamProviders, candidates) {
  if (scope == null) return null;
  const list = scope.providers;
  if (!Array.isArray(list) || !list.length) throw new Error("Invalid aptitude experiment scope: at least one provider is required");
  if (list.some(name => typeof name !== "string" || !name.trim())) throw new Error("Invalid aptitude experiment scope: provider names must be non-empty strings");
  const providers = [...new Set(list.map(name => name.trim()))].sort();
  const unknown = providers.filter(name => !teamProviders.includes(name));
  if (unknown.length) throw new Error(`Unknown aptitude experiment provider(s): ${unknown.join(", ")}. Valid providers: ${[...teamProviders].sort().join(", ")}`);
  const empty = providers.filter(name => !candidates.some(model => model.adapterId === name));
  if (empty.length) throw new Error(`Invalid aptitude experiment scope: no candidates for experiment provider(s): ${empty.join(", ")}`);
  return { providers, persisted: false };
}

/**
 * Served-identity declarations by adapter: `{ source: string|null, version: string, adapterVersion?: string, reason?: string }`.
 * Returns only the adapters of the candidate pool, sorted, or null when none applies (so a plan without declarations keeps
 * the previous shape and fingerprint).
 */
function normalizeIdentityCapabilities(capabilities, adapterIds) {
  if (capabilities == null) return null;
  const filled = value => typeof value === "string" && value.trim() !== "";
  const entries = [];
  for (const [adapterId, value] of Object.entries(capabilities)) {
    const bad = why => { throw new Error(`Invalid aptitude identity capability for ${adapterId}: ${why}`); };
    if (!value || typeof value !== "object" || Array.isArray(value)) bad("an object is required");
    if (value.source !== null && !filled(value.source)) bad("source must be a non-empty string or null");
    if (!filled(value.version)) bad("version must be a non-empty string");
    if (value.adapterVersion != null && !filled(value.adapterVersion)) bad("adapterVersion must be a non-empty string");
    if (adapterIds.includes(adapterId)) {
      entries.push([adapterId, { source: value.source, version: value.version, ...(value.adapterVersion == null ? {} : { adapterVersion: value.adapterVersion }),
        ...(filled(value.reason) ? { reason: value.reason } : {}) }]);
    }
  }
  return entries.length ? Object.fromEntries(entries.sort(([a], [b]) => byKey(a, b))) : null;
}

const ordering = (a, b) => (b.score - a.score)
  || ((a.cost ?? Infinity) === (b.cost ?? Infinity) ? 0 : (a.cost ?? Infinity) < (b.cost ?? Infinity) ? -1 : 1)
  || byKey(a.key, b.key);

function planRole({ role, probes, models, providerCapacity, roleTelemetry, capabilityByRole, evidence, table, budget, planStage2, identityCapabilities }) {
  const sorted = [...models].sort((a, b) => byKey(keyOf(a), keyOf(b)));
  const weights = new Map(withQuotaCosts(sorted.map(model => ({ model })), {}, undefined, measuredRoleCosts(roleTelemetry, role))
    .map(entry => [keyOf(entry.model), entry.quotaCostWeight]));
  const costOf = model => (nonnegative(weights.get(keyOf(model))) ? weights.get(keyOf(model)) : null);
  const medianCost = median(sorted.flatMap(model => (costOf(model) == null ? [] : [costOf(model)])));
  const capabilityOf = model => capabilityByRole?.[role]?.get(keyOf(model));
  const knownCaps = sorted.filter(model => nonnegative(capabilityOf(model))).map(capabilityOf);
  const bestCap = knownCaps.length ? Math.max(...knownCaps) : null;
  const utilityOf = model => (bestCap > 0 ? clamp01(capabilityOf(model) / bestCap) : .5);
  const provisional = median(knownCaps.map(value => (bestCap > 0 ? clamp01(value / bestCap) : .5))) ?? .5;
  const rows = sorted.map(model => {
    const key = keyOf(model);
    const capabilityKnown = nonnegative(capabilityOf(model));
    const verdict = roleState(model, role, probes, evidence, table, identityCapabilities?.[model.adapterId]);
    const cost = costOf(model);
    const x = cost == null ? Infinity : medianCost > 0 ? cost / medianCost : cost > 0 ? Infinity : 0;
    const costNorm = x === Infinity ? 1 : x / (1 + x);
    const head = headroomOf(providerCapacity?.[model.adapterId]);
    const settled = verdict.state !== APTITUDE_STATES.PENDING;
    const uncertainty = settled ? 0 : Math.min(1, (UNCERTAINTY[verdict.reason] ?? .6) + (capabilityKnown ? 0 : UNKNOWN_CAPABILITY_WIDENING));
    return {
      model, key, adapterId: model.adapterId, modelId: model.modelId, state: verdict.state, reason: verdict.reason,
      detail: verdict.detail, capability: capabilityKnown ? capabilityOf(model) : null, capabilityKnown,
      utility: capabilityKnown ? utilityOf(model) : provisional, uncertainty, cost, costNorm, headroom: head.value, headroomKnown: head.known,
      coverage: 0, costUsd: estimateModel(model, 1, roleTelemetry?.roles?.[role]?.get(key)).usd,
      missingProbes: verdict.missingProbes, reusedProbes: verdict.reusedProbes,
      reconciliations: verdict.reconciliations, probeInfo: verdict.probeInfo,
      excluded: null, rank: null, score: null
    };
  });
  const base = row => APTITUDE_WEIGHTS.utility * row.utility + APTITUDE_WEIGHTS.uncertainty * row.uncertainty
    + APTITUDE_WEIGHTS.cheapness * (1 - row.costNorm) + APTITUDE_WEIGHTS.headroom * row.headroom;
  // Settled states leave the open pool; dominance prunes only on proof.
  for (const row of rows) {
    if (row.state === APTITUDE_STATES.QUALIFIED) row.excluded = { reason: "evidence_reused", evidenceRef: row.detail.evidenceRef };
    else if (row.state === APTITUDE_STATES.NOT_QUALIFIED) row.excluded = { reason: "validated_fail_current_version", evidenceRef: row.detail.evidenceRef };
  }
  // An adapter that declares no served-identity source can never confirm a pass; a probe pending identity reconciliation
  // under an unchanged condition would add no information. Neither is penalized: the terms stay as computed above.
  for (const row of rows.filter(item => !item.excluded)) {
    const declaration = identityCapabilities?.[row.adapterId];
    if (declaration && declaration.source === null) row.excluded = { reason: "adapter_identity_blocked", adapterId: row.adapterId };
    else if (row.state === APTITUDE_STATES.PENDING && !row.missingProbes.length && row.reconciliations.some(item => item.pending)) {
      row.excluded = { reason: "identity_reconciliation_pending", evidenceRef: row.detail.evidenceRef };
      row.score = round(base(row), 9);
    }
  }
  const anchors = rows.filter(row => row.state === APTITUDE_STATES.QUALIFIED && row.capabilityKnown && row.cost != null);
  for (const row of rows.filter(item => !item.excluded && item.capabilityKnown && item.cost != null)) {
    const dominator = anchors.filter(anchor => anchor.adapterId === row.adapterId && anchor.capability >= row.capability && anchor.cost <= row.cost)
      .sort((a, b) => a.cost - b.cost || byKey(a.key, b.key))[0];
    if (dominator) row.excluded = { reason: "dominated", prunedBy: dominator.key, evidenceRef: dominator.detail.evidenceRef };
  }
  const open = rows.filter(row => !row.excluded);
  const roleCovered = rows.some(row => row.state === APTITUDE_STATES.QUALIFIED);
  for (const row of open) row.score = base(row);
  const leaders = new Map();
  for (const row of [...open].sort(ordering)) if (!leaders.has(row.adapterId)) leaders.set(row.adapterId, row);
  for (const leader of leaders.values()) leader.coverage = roleCovered ? 0 : 1;
  for (const row of open) row.score = round(base(row) + APTITUDE_WEIGHTS.coverage * row.coverage, 9);
  const ranked = [...open].sort(ordering);
  ranked.forEach((row, index) => { row.rank = index + 1; });
  for (const row of ranked.slice(budget.maxConsideredPerRole)) row.excluded = { reason: "exploration_budget" };
  const pool = ranked.filter(row => !row.excluded);

  const stage1Rows = [];
  const perProvider = new Map();
  for (const row of pool) {
    const taken = perProvider.get(row.adapterId) ?? 0;
    if (taken < budget.maxStage1ModelsPerProvider) { perProvider.set(row.adapterId, taken + 1); stage1Rows.push(row); }
  }
  const stage1Keys = new Set(stage1Rows.map(row => row.key));
  const floor = stage1Rows.length ? Math.min(...stage1Rows.map(row => row.score)) : null;
  const firstScores = [...stage1Rows, ...rows.filter(row => row.state === APTITUDE_STATES.QUALIFIED)].filter(row => row.capabilityKnown).map(row => row.capability);
  const bestFirst = firstScores.length ? Math.max(...firstScores) : null;
  const band = nearEquivalenceBandFor(role);
  const rest = pool.filter(row => !stage1Keys.has(row.key));
  const inBand = rest.filter(row => row.capabilityKnown && bestFirst != null
    && Math.abs(row.capability - bestFirst) / (Math.abs(bestFirst) || 1) <= band);
  const strongest = pool.filter(row => row.capabilityKnown).reduce((best, row) => (!best || row.capability > best.capability ? row : best), null);
  const stage2Rows = planStage2 ? inBand.map(row => ({ row, reason: "within-near-equivalence-band" })) : [];
  if (planStage2 && strongest && !stage1Keys.has(strongest.key) && !inBand.includes(strongest) && !roleCovered) {
    stage2Rows.push({ row: strongest, reason: "fallback-if-stage1-fails" });
  }
  const stage2Keys = new Set(stage2Rows.map(item => item.row.key));
  const excludedHighValue = floor == null ? [] : rest.filter(row => row.score >= floor).map(row => ({
    key: row.key, score: row.score, rank: row.rank, reason: "one_per_provider_structure",
    displacedBy: stage1Rows.find(item => item.adapterId === row.adapterId).key, alsoInStage2: stage2Keys.has(row.key)
  }));

  const total = pool.length;
  for (const row of rows) {
    const selection = row.excluded ? "excluded" : stage1Keys.has(row.key) ? "stage1" : stage2Keys.has(row.key) ? "stage2" : "unselected";
    row.selection = selection;
    row.justification = row.excluded
      ? `excluded: ${row.excluded.reason}${row.excluded.prunedBy ? ` by ${row.excluded.prunedBy}` : ""}; state ${row.state}/${row.reason}`
      : `rank ${row.rank}/${total} score ${row.score}: state ${row.state}/${row.reason}; `
        + `utility ${round(row.utility, 3)} (${row.capabilityKnown ? "capability known" : "capability unknown, provisional role median"}); `
        + `uncertainty ${round(row.uncertainty, 3)}; coverage ${row.coverage}; cost ${row.cost == null ? "unknown" : round(row.cost, 4)} (norm ${round(row.costNorm, 3)}); `
        + `headroom ${round(row.headroom, 3)} (${row.headroomKnown ? "known" : "unknown, neutral"})`;
  }
  const settledRows = rows.filter(row => row.excluded).sort((a, b) => byKey(a.key, b.key));
  const order = [...ranked, ...settledRows.filter(row => !ranked.includes(row))];
  const criteria = order.map(row => ({
    key: row.key, adapterId: row.adapterId, modelId: row.modelId, state: row.state, reason: row.reason,
    capability: row.capability, capabilityKnown: row.capabilityKnown, utility: round(row.utility), uncertainty: round(row.uncertainty),
    coverage: row.coverage, costUsd: row.costUsd == null ? null : round(row.costUsd, 9), cost: row.cost == null ? null : round(row.cost, 9),
    costNorm: round(row.costNorm), headroom: round(row.headroom), headroomKnown: row.headroomKnown,
    score: row.score, rank: row.rank, selection: row.selection, evidenceRef: row.detail.evidenceRef,
    attempts: row.detail.attempts, latestVerdict: row.detail.latestVerdict,
    missingProbes: row.missingProbes, reusedProbes: row.reusedProbes,
    information: informationOf(row), ...(reconciliationSummary(row) ? { identityReconciliation: reconciliationSummary(row) } : {}),
    ...(row.detail.historicalUnderAlias ? { historicalUnderAlias: row.detail.historicalUnderAlias } : {}),
    ...(row.detail.viaAlias ? { viaAlias: row.detail.viaAlias } : {}),
    ...(row.excluded ? { excluded: row.excluded } : {}), justification: row.justification
  }));
  const excluded = settledRows.map(row => ({ key: row.key, adapterId: row.adapterId, modelId: row.modelId, state: row.state,
    reason: row.excluded.reason, ...(row.excluded.evidenceRef ? { evidenceRef: row.excluded.evidenceRef } : {}),
    ...(row.excluded.prunedBy ? { prunedBy: row.excluded.prunedBy } : {}) }));
  const probesByCandidate = Object.fromEntries([...stage1Rows, ...stage2Rows.map(item => item.row)]
    .sort((a, b) => byKey(a.key, b.key)).map(row => [row.key, [...row.missingProbes]]));
  // Generation policy, planning only: a pending model that is the next generation of a lineage another candidate of the same provider
  // already holds lists the evidence it still needs. It never changes a stage, a call or an estimate, and an owner-consent family (recognized
  // from its id family by the catalog's own rule, not from an annotation) is never listed (nothing about it may be probed without the owner's consent). Absent when there is no such successor.
  const upgrades = rows.filter(row => row.state === APTITUDE_STATES.PENDING && !isOwnerConsentRow(row.model) && row.model.lineageKey != null
    && comparableGeneration(row.model.generation))
    .map(row => ({ row, predecessors: rows.filter(other => other.adapterId === row.adapterId && other.model.lineageKey === row.model.lineageKey
      && comparableGeneration(other.model.generation) && other.model.generation < row.model.generation) }))
    .filter(item => item.predecessors.length > 0)
    .sort((a, b) => byKey(a.row.key, b.row.key))
    .map(({ row, predecessors }) => ({ key: row.key, predecessors: predecessors.map(other => other.key).sort(byKey), state: row.state, reason: row.reason,
      missingProbes: [...row.missingProbes], selection: row.selection, planningOnly: true }));
  return {
    stage1: stage1Rows.map(row => row.model), stage2: stage2Rows.map(item => ({ model: item.row.model, reason: item.reason })),
    candidates: order.map(row => row.model), criteria, excluded, excludedHighValue, probesByCandidate, ...(upgrades.length ? { upgrades } : {})
  };
}

/** Pure dry-run plan. Totals include conditional stage 2, never an authorization. */
export function buildAptitudePlan({ probes = [], candidates = [], teamProviders = TEAM_PROVIDERS, providerCapacity = {}, roleTelemetry = null, capabilityByRole = {}, roles: onlyRoles, evidence, aliasTable = ROLE_ALIAS_TABLE, experimentScope, explorationBudget, grantLimits, identityCapabilities: declaredCapabilities } = {}) {
  if (onlyRoles != null) {
    const valid = [...new Set(probes.map(probe => probe.role))];
    const unknown = onlyRoles.filter(role => !valid.includes(role));
    // A registered available role without a probe of its own has nothing to plan; Reviewer's probe is never reused for it.
    const unprobed = unknown.filter(isAvailableAptitudeRole);
    if (unprobed.length) throw new Error(`No role-specific probe for ${unprobed.join(", ")}: nothing to plan. Another role's probe is never used for it. Roles with a probe: ${valid.join(", ")}`);
    if (unknown.length) throw new Error(`Unknown aptitude role(s): ${unknown.join(", ")}. Valid roles: ${valid.join(", ")}`);
    probes = probes.filter(probe => onlyRoles.includes(probe.role));
  } else {
    // Default role set: available responsibilities are unseated and planned only on request (--roles).
    probes = probes.filter(probe => !isAvailableAptitudeRole(probe.role));
  }
  const scope = normalizeScope(experimentScope, teamProviders, candidates);
  const budget = normalizeBudget(explorationBudget);
  const bound = normalizeGrantLimits(grantLimits);
  const inScope = candidates.filter(model => teamProviders.includes(model.adapterId) && (!scope || scope.providers.includes(model.adapterId)));
  // Billing (slice 1) at the intake: a model billing does not admit is never planned (planning leads to invocations); it is reported apart.
  const billingBlocked = [...new Map(inScope.flatMap(model => {
    const gate = catalogRowBillingGate(model);
    return gate ? [[keyOf(model), { key: keyOf(model), adapterId: model.adapterId, modelId: model.modelId, reason: gate.code, billingState: gate.state, billingReason: gate.reason }]] : [];
  })).values()].sort((a, b) => byKey(a.key, b.key));
  const eligible = inScope.filter(model => !catalogRowBillingGate(model));
  const identityCapabilities = normalizeIdentityCapabilities(declaredCapabilities, [...new Set(eligible.map(model => model.adapterId))]);
  const byRole = new Map();
  for (const probe of probes) {
    if (!byRole.has(probe.role)) byRole.set(probe.role, new Map());
    if (!byRole.get(probe.role).has(probe.probeId)) byRole.get(probe.role).set(probe.probeId, probe);
  }
  const totals = { calls: 0, tokens: 0, usd: 0 };
  const roles = [...byRole].map(([role, byId]) => {
    const unique = [...new Map(eligible.map(model => [keyOf(model), model])).values()];
    const roleProbes = [...byId.values()].sort((a, b) => byKey(a.probeId, b.probeId));
    const planned = planRole({ role, probes: roleProbes, models: unique, providerCapacity, roleTelemetry, capabilityByRole, evidence, table: aliasTable, budget, planStage2: !scope, identityCapabilities });
    const estimate = Object.fromEntries([...planned.stage1, ...planned.stage2.map(entry => entry.model)].map(model => {
      const value = estimateModel(model, planned.probesByCandidate[keyOf(model)].length, roleTelemetry?.roles?.[role]?.get(keyOf(model)));
      totals.calls += value.calls;
      totals.tokens += value.tokens;
      totals.usd = totals.usd == null || value.usd == null ? null : totals.usd + value.usd;
      return [keyOf(model), value];
    }));
    const contracts = roleProbes.map(probe => ({ probeId: probe.probeId, probeVersion: probe.probeVersion ?? null, validatorId: probe.validatorId ?? null,
      validatorVersion: probe.validatorVersion ?? null, contractDigest: currentContractDigest(probe) }));
    return { role, probes: roleProbes.map(probe => probe.probeId), contracts, ...planned, estimate };
  });
  const blockers = Object.entries(identityCapabilities ?? {}).filter(([, declaration]) => declaration.source === null).flatMap(([adapterId, declaration]) => {
    const affectedCandidates = [...new Set(roles.flatMap(entry => entry.excluded.filter(item => item.adapterId === adapterId && item.reason === "adapter_identity_blocked").map(item => item.key)))].sort();
    return affectedCandidates.length ? [{
      scope: "adapter", adapterId, code: "identity_mechanism_unavailable", reason: declaration.reason ?? null,
      declaration: { source: null, version: declaration.version },
      detail: `the adapter declares no reliable served-model source${declaration.reason ? ` (${declaration.reason})` : ""}: no probe of this adapter can be confirmed, so no pass of any of its models can become QUALIFIED; it is a property of the adapter, not of a model`,
      affectedCandidates, resolution: "declare a reliable served-model source for this adapter, then replan"
    }] : [];
  });
  const headroom = Object.entries(providerCapacity ?? {}).flatMap(([provider, capacity]) => {
    const remaining = capacity?.quotaRemainingPercent;
    const pace = capacity?.quotaPaceFactor ?? 1;
    return nonnegative(remaining) && remaining <= 100 && nonnegative(pace) && pace <= 4
      ? [{ provider, value: remaining * pace }] : [];
  }).sort((a, b) => b.value - a.value || a.provider.localeCompare(b.provider));
  const limits = {
    maxCalls: { value: totals.calls, enforced: true, by: "executor call cap and per-model ledger", note: scope ? "experiment scope: stage 1 only, no conditional stage 2; the authorization binds the exact number" : "envelope including conditional stage 2; the authorization binds the exact number" },
    absoluteTimeoutMs: { value: bound.absoluteTimeoutMs, requiredInGrant: true, enforced: true, by: "runner deadline aborts the call; cleanup gets a bounded grace period and an unsettled call retains its workspace" },
    maxOutputBytes: { value: bound.maxOutputBytes, requiredInGrant: true, enforced: true,
      enforcedAs: "bound on captured provider output, checked when it is read: the captured transcript for roles with a structured answer, the captured provider event stream for Builder and Test Runner (no transcript); an over-limit capture is recorded as an error and never a pass; not a cap on what the provider generates" },
    tokens: { value: totals.tokens, enforced: false, label: "estimate (not enforced by the execution mechanism)" }
  };
  const authModality = {
    modality: "subscription login through the subscription bridge",
    billingCertaintyRequired: "no_additional_charge",
    payAsYouGo: false,
    note: "a run is refused when a provider API key is present in the run environment or billing cannot be verified; bridge receipts are mandatory"
  };
  const evidenceInfo = { consulted: evidence != null, readable: evidence == null ? null : evidence.readable === true,
    storeStatus: evidence?.storeStatus ?? null, accountKey: evidence?.accountKey ?? null, maxAgeMs: evidence?.maxAgeMs ?? null };
  const byState = {};
  for (const entry of roles) for (const item of entry.criteria) byState[item.state] = (byState[item.state] ?? 0) + 1;
  const fingerprintInputs = {
    criteriaVersion: APTITUDE_CRITERIA_VERSION, weights: APTITUDE_WEIGHTS, explorationBudget: budget,
    limits: Object.fromEntries(Object.entries(limits).map(([name, value]) => [name, name === "tokens"
      ? { enforced: value.enforced } : { value: value.value, enforced: value.enforced, requiredInGrant: value.requiredInGrant ?? false }])),
    aliasTable: stableDigest(aliasTable), teamProviders: [...teamProviders].sort(), experimentScope: scope, evidence: evidenceInfo,
    ...(identityCapabilities ? { identityCapabilities: Object.fromEntries(Object.entries(identityCapabilities).map(([adapterId, value]) => [adapterId,
      { source: value.source, version: value.version, adapterVersion: value.adapterVersion ?? null }])) } : {}),
    ...(blockers.length ? { blockers } : {}),
    roles: roles.map(entry => ({
      role: entry.role,
      contracts: entry.contracts,
      calls: {
        stage1: entry.stage1.map(model => ({ key: keyOf(model), adapterId: model.adapterId, modelId: model.modelId, probes: entry.probesByCandidate[keyOf(model)] }))
          .sort((a, b) => byKey(a.key, b.key)),
        stage2: entry.stage2.map(item => ({ key: keyOf(item.model), adapterId: item.model.adapterId, modelId: item.model.modelId, reason: item.reason, probes: entry.probesByCandidate[keyOf(item.model)] }))
          .sort((a, b) => byKey(a.key, b.key))
      },
      candidates: [...entry.criteria].sort((a, b) => byKey(a.key, b.key)).map(item => ({
        key: item.key, state: item.state, reason: item.reason, attempts: item.attempts, latestVerdict: item.latestVerdict,
        evidenceRef: item.evidenceRef, capability: item.capability, capabilityKnown: item.capabilityKnown,
        selection: item.selection, missingProbes: item.missingProbes, reusedProbes: item.reusedProbes,
        ...(item.identityReconciliation ? { identityReconciliation: { pending: item.identityReconciliation.pending, probes: item.identityReconciliation.probes,
          unchanged: item.identityReconciliation.condition.unchanged } } : {})
      }))
    })).sort((a, b) => byKey(a.role, b.role))
  };
  const fingerprint = stableDigest(fingerprintInputs);
  return {
    readOnly: true, planningIsNotAuthorization: true, criteriaVersion: APTITUDE_CRITERIA_VERSION, fingerprint, fingerprintInputs,
    experimentScope: scope,
    ...(identityCapabilities ? { identityCapabilities } : {}), ...(blockers.length ? { blockers } : {}), ...(billingBlocked.length ? { billingBlocked } : {}),
    roles, totals, headroomProvider: headroom[0]?.provider ?? null,
    weights: APTITUDE_WEIGHTS, explorationBudget: budget, limits, authModality,
    evidence: { ...evidenceInfo, byState }, aliasTable: { version: aliasTable?.version ?? null },
    defaults: { tokensPerCall: DEFAULT_APTITUDE_TOKENS_PER_CALL },
    stage2Policy: scope
      ? "Experiment scope: no conditional stage 2 is planned. A later stage 2 needs the stored stage-1 snapshot of an authorized run, its stage-1 results and a new authorization; the scope is never persisted."
      : "Stage 2 runs only after stage 1 deterministic validator results and only with a new authorization; fallback runs only if no stage-1 model passes.",
    totalsAssumption: "Upper planning envelope including conditional stage 2; not committed spend. USD uses Artificial Analysis prices, null when unavailable."
  };
}
