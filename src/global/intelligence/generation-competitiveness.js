// Generation competitiveness: how an older generation of a model lineage relates to its newer generations.
//
// Classification (soft partition): a successor is never promoted. Each (role, model) pair is classified as one of the states below.
// Official Team Readiness slice 10 adds the ordinary exclusion of SUPERSEDED rows (published lifecycle first, catalog lineage second; see
// generationExclusions below): such a row is excluded from every role, and justified_legacy only reports a recommended exception (B3.1a: a
// classification, never an authorization). A row that is not superseded is never removed. The states:
//   dominated_by_verified_successor  a newer generation of the same lineage on the same provider is verified, executable,
//                                    qualified for the role, at least as good on every required benchmark the predecessor
//                                    measures (same benchmark, same effort variant) and not costlier by LIST price;
//   upgrade_pending_qualification    a newer generation exists but at least one condition is unproven; the structured
//                                    pendingReasons name the evidence still to obtain;
//   justified_legacy                 the predecessor has a demonstrated, MATERIAL advantage over EVERY successor (owned qualified
//                                    aptitude, a task signal measured on the same benchmark at the same variant, or a measured
//                                    lower cost: list price, or costPerTask measured for the same variant on both). Material means
//                                    the shortfall of the successor exceeds the role's own near-equivalence band, as a relative
//                                    difference of the 0-1 magnitudes (the unit and test the selector already applies to role
//                                    scores); a speed signal (response time) is never an aptitude and is never a basis. An advantage
//                                    that is not material is reported as `advantage_not_material` and the status stays pending;
//   no_successor                     no newer generation of the lineage exists in the inventory.
// justified_legacy is a CLASSIFICATION that recommends a historical exception, whatever its basis (technical, economic or mixed). It is never an
// authorization to use a replaced generation: ordinary selection excludes every superseded row (see generationExclusions). Explicit Owner choices
// (manual pick, override seat, locked seat) are the router's own inputs, read through approval-authority.js, and are not decided here.
// Capability, access, aptitude and operational eligibility stay separate: only a QUALIFIED aptitude (never the role floor)
// lets a successor dominate, and an unverified, owner-consent or quota-restricted successor never does.
//
// This module is pure. It reads rows and answers from callbacks; it never executes a probe, reads a store of its own or
// writes anything. The lineage inventory is a view separate from the executable pool: a discovered or pending model is
// used here to plan its evaluation, never to pass an access or aptitude gate.
import { createCapResolver, normalizeModelId } from "./model-identity-equivalence.js";
import { currentProbeForRole } from "./role-aptitude-selection.js";
import { identityAdmitsOperationalProof, isProductionEnablingEvidence, normalizeAccountKey } from "./role-aptitude-evidence.js";
import { isCreditBillingId } from "../catalog/hint-policy.js";
import { nearEquivalenceBandFor } from "./role-demand.js";
import { aliasEquivalenceFromPublished } from "./aa-identity.js";

export const GENERATION_STATUS = Object.freeze({
  DOMINATED: "dominated_by_verified_successor",
  PENDING: "upgrade_pending_qualification",
  JUSTIFIED: "justified_legacy",
  NONE: "no_successor"
});

/** Pending reason codes in the fixed order a successor's reasons are listed. */
export const PENDING_CODES = Object.freeze([
  "owner_consent", "access_unverified", "quota_restricted", "aptitude_unqualified", "evidence_incomplete", "variant_unmatched", "advantage_not_material"
]);

export const APTITUDE = Object.freeze({ QUALIFIED: "QUALIFIED", PENDING: "PENDING_QUALIFICATION", NOT_QUALIFIED: "NOT_QUALIFIED", NO_PROBE: "no_probe" });

const AUTOMATIC_ENTITLEMENTS = new Set(["allowed", "not_applicable"]);
const EPSILON = 1e-9;
const finite = value => typeof value === "number" && Number.isFinite(value);
// A comparable generation is a real version (4.6, 5.5, 6.2). A bare two-digit token such as `claude-sonnet-35` (a legacy "3.5" id) is read
// by the lineage parser as generation 35: it is not a version, so it is never a predecessor or a successor of anything.
const MAX_COMPARABLE_GENERATION = 10;
export const comparable = value => finite(value) && value > 0 && value < MAX_COMPARABLE_GENERATION;
/** Capabilities that measure speed, never aptitude: a faster predecessor shows a lower thinking budget or a lighter model, not a better one. */
const SPEED_CAPABILITIES = new Set(["responseTime"]);
const keyOf = row => `${row.adapterId}::${row.modelId}`;
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const refOf = row => ({ adapterId: row.adapterId, modelId: row.modelId, generation: row.generation });

/**
 * Whether a row belongs to an owner-consent family: an explicit `probePolicy`, or the catalog's own fail-closed family rule
 * (whole-segment match of the normalized id or the row's family, hint-policy.js). Nothing here duplicates that rule.
 */
export function isOwnerConsentRow(row) {
  return row?.probePolicy === "owner_consent" || isCreditBillingId(row?.modelId, row?.family ?? null);
}

/** Full list price (input + output), or null unless both components are known. */
function listPriceOf(row) {
  if (!finite(row.priceInputPerMTok) || !finite(row.priceOutputPerMTok)) return null;
  return row.priceInputPerMTok + row.priceOutputPerMTok;
}

/**
 * The answer of an aptitude lookup over an owned evidence store, in the vocabulary of the role aptitude state: QUALIFIED
 * only for a validated operational real-bridge pass of the role's current probe whose identity permits approval,
 * NOT_QUALIFIED after a validated fail, PENDING_QUALIFICATION otherwise and `no_probe` for a role without a probe of its
 * own (such a role can never be QUALIFIED). Reads the store; never writes it.
 * @returns {(role: string, row: {adapterId: string, modelId: string}) => {state: string, probeId: string|null}}
 */
export function aptitudeLookupFromStore({ store = null, accountKey = "default", allowSynthetic = false } = {}) {
  return (role, row) => {
    const probe = currentProbeForRole(role);
    if (!probe) return { state: APTITUDE.NO_PROBE, probeId: null };
    const base = { probeId: probe.probeId };
    if (!store?.getValidatedVerdict) return { state: APTITUDE.PENDING, ...base };
    const validated = store.getValidatedVerdict({ adapterId: row.adapterId, modelId: row.modelId, accountKey: normalizeAccountKey(accountKey),
      role: probe.role, probeId: probe.probeId, probeVersion: probe.probeVersion });
    if (!validated) return { state: APTITUDE.PENDING, ...base };
    const current = (validated.validatorId == null || validated.validatorId === probe.validatorId)
      && (validated.validatorVersion == null || validated.validatorVersion === probe.validatorVersion);
    if (!current) return { state: APTITUDE.PENDING, ...base };
    if (validated.verdict === "fail" && (validated.origin === "operational" || (allowSynthetic && validated.origin === "synthetic"))) return { state: APTITUDE.NOT_QUALIFIED, ...base };
    if (isProductionEnablingEvidence(validated, { allowSynthetic }) && identityAdmitsOperationalProof(validated.identity)) return { state: APTITUDE.QUALIFIED, ...base };
    return { state: APTITUDE.PENDING, ...base };
  };
}

/** Whether any row of the inventory has a strictly newer generation of its own lineage on its own provider. */
export function hasSuccessorRelations(inventory) {
  const newest = new Map();
  const seen = new Map();
  for (const row of inventory ?? []) {
    if (row?.lineageKey == null || !comparable(row.generation)) continue;
    const group = `${row.adapterId}::${row.lineageKey}`;
    const generations = seen.get(group) ?? new Set();
    generations.add(row.generation);
    seen.set(group, generations);
    newest.set(group, Math.max(newest.get(group) ?? -Infinity, row.generation));
  }
  return [...seen.values()].some(generations => generations.size > 1);
}

/** The keys of every inventory row that shares a provider lineage with a row of another generation (predecessors and successors alike). */
export function relatedKeys(inventory) {
  const groups = new Map();
  for (const row of inventory ?? []) {
    if (row?.lineageKey == null || !comparable(row.generation)) continue;
    const group = `${row.adapterId}::${row.lineageKey}`;
    groups.set(group, [...(groups.get(group) ?? []), row]);
  }
  return new Set([...groups.values()].filter(rows => new Set(rows.map(row => row.generation)).size > 1).flatMap(rows => rows.map(keyOf)));
}

/**
 * The unverified rows that are the next generation of a lineage the same provider already serves with verified access:
 * the access probes worth reserving a place for. Rows of an owner-consent family are never listed (a probe may bill credits).
 * Order is deterministic: newest generation first, then id.
 * @param {Array<{adapterId: string, modelId: string, lineageKey: string|null, generation: number|null, accessVerified: boolean, probePolicy?: string}>} rows
 * @returns {Array<object>} the listed rows
 */
export function accessUpgradeRows(rows) {
  const verifiedFloor = new Map();
  for (const row of rows ?? []) {
    if (row.lineageKey == null || !comparable(row.generation) || row.accessVerified !== true) continue;
    const group = `${row.adapterId}::${row.lineageKey}`;
    verifiedFloor.set(group, Math.min(verifiedFloor.get(group) ?? Infinity, row.generation));
  }
  return (rows ?? []).filter(row => row.lineageKey != null && comparable(row.generation) && row.accessVerified !== true
    && !isOwnerConsentRow(row) && row.generation > (verifiedFloor.get(`${row.adapterId}::${row.lineageKey}`) ?? Infinity))
    .sort((a, b) => b.generation - a.generation || byText(a.modelId, b.modelId));
}

/** The share of a probe cap that pending upgrades may reserve: unrelated unverified models are never starved. */
export const UPGRADE_PROBE_SHARE = 0.5;

/**
 * Orders probe candidates (in their original order) so that at most `floor(cap * UPGRADE_PROBE_SHARE)` pending upgrades lead, every other
 * candidate follows in its own order, and the upgrades beyond the reserved share come last. Deterministic: `upgradeIds` is already
 * ordered (newest generation first, then id). With no upgrade the order is returned unchanged.
 */
export function orderWithBoundedUpgrades(items, upgradeIds, cap, idOf = item => item) {
  const upgrades = new Set(upgradeIds);
  const present = upgradeIds.filter(id => items.some(item => idOf(item) === id));
  if (!present.length) return items;
  const reservedIds = new Set(present.slice(0, Math.floor(cap * UPGRADE_PROBE_SHARE)));
  const byId = new Map(items.map(item => [idOf(item), item]));
  return [...present.filter(id => reservedIds.has(id)).map(id => byId.get(id)), ...items.filter(item => !upgrades.has(idOf(item))),
    ...present.filter(id => !reservedIds.has(id)).map(id => byId.get(id))];
}

/**
 * Classifies every inventory row for every role. Every successor of a predecessor is evaluated SEPARATELY and every piece of
 * evidence is bound to the successor it was measured against: a predecessor is justified_legacy only when it is justified
 * against EVERY successor, and dominated when ONE successor satisfies every condition.
 * @param {object} input
 * @param {Array<object>} input.inventory - every non-denied catalog row (the lineage inventory, a view separate from the pool).
 * @param {Array<object>} input.pool - the executable candidate rows (a successor must be one of them to dominate).
 * @param {Array<{role: string, required: string[]}>} input.roles - the role contracts.
 * @param {(row: object, capability: string) => Map<string, Map<string|null, number>>} input.measurementsOf
 *   the real measurements of a row for a required capability: benchmarkId -> effort-variant class -> magnitude (higher is better).
 *   Two rows are comparable on a signal ONLY when both list the same benchmark at the same variant class; an aggregate over different
 *   benchmarks, an imputed value or a value at another variant is never comparable.
 * @param {(role: string, row: object) => {state: string, probeId?: string|null}} input.aptitudeOf
 * @param {(adapterId: string) => Array<object>} [input.restrictionsOf] provider-level restrictions (quota), each `{code, evidence}`.
 * @param {(row: object) => string} [input.familyOf] id normalization of the cap identity (effort variants collapse).
 * @returns {{active: boolean, byRole: Map<string, Map<string, object>>}}
 */
export function classifyGenerations({ inventory = [], pool = [], roles = [], measurementsOf, aptitudeOf, restrictionsOf = () => [], familyOf = row => normalizeModelId(row.modelId), bandOf = nearEquivalenceBandFor } = {}) {
  const rows = (inventory ?? []).filter(row => row?.adapterId && row?.modelId);
  const byRole = new Map();
  if (!hasSuccessorRelations(rows)) return { active: false, byRole };
  const inPool = new Set((pool ?? []).map(keyOf));
  const resolver = createCapResolver(rows, { familyOf });
  const lineageGroups = new Map();
  for (const row of rows) {
    if (row.lineageKey == null || !comparable(row.generation)) continue;
    const group = `${row.adapterId}::${row.lineageKey}`;
    lineageGroups.set(group, [...(lineageGroups.get(group) ?? []), row]);
  }
  const label = variant => variant ?? "unlabeled";
  const labels = variants => [...variants].map(label).sort();

  const evaluate = (role, required, predecessor, successor) => {
    const failures = [];
    const advantages = [];
    const ref = refOf(successor);
    const add = (code, evidence) => failures.push({ code, successor: ref, evidence });
    if (isOwnerConsentRow(successor)) add("owner_consent", { probePolicy: "owner_consent", rule: "no probe, aptitude evaluation or promotion without explicit owner consent" });
    const entitled = AUTOMATIC_ENTITLEMENTS.has(successor.entitlement);
    if (!entitled || !inPool.has(keyOf(successor)) || (successor.accessMode ?? "automatic") !== "automatic") {
      add("access_unverified", { entitlement: successor.entitlement ?? null, accessMode: successor.accessMode ?? null, candidate: inPool.has(keyOf(successor)),
        needs: "verified automatic access (current evidence) before the successor can be a candidate" });
    }
    for (const restriction of restrictionsOf(successor.adapterId) ?? []) add(restriction.code, { ...restriction.evidence, attribution: restriction.attribution ?? "provider" });
    const aptitude = aptitudeOf(role, successor);
    if (aptitude.state !== APTITUDE.QUALIFIED) {
      add("aptitude_unqualified", { role, state: aptitude.state,
        detail: aptitude.state === APTITUDE.NO_PROBE ? "no_probe" : aptitude.state === APTITUDE.NOT_QUALIFIED ? "not_qualified" : "pending",
        probeId: aptitude.probeId ?? null,
        needs: aptitude.state === APTITUDE.NO_PROBE ? "the role has no probe: it can never be QUALIFIED" : "a validated operational pass of the role probe for this exact model" });
    }
    // Signals: per required capability, per benchmark the predecessor measures, at a variant both measured.
    const compared = [];
    for (const capability of required) {
      const own = measurementsOf(predecessor, capability);
      if (!own?.size) continue;
      const other = measurementsOf(successor, capability) ?? new Map();
      for (const [benchmark, ownVariants] of own) {
        const otherVariants = other.get(benchmark);
        if (!otherVariants) { add("evidence_incomplete", { capability, benchmark, needs: "this benchmark measured for the successor: a different benchmark is not comparable" }); continue; }
        const shared = [...ownVariants.keys()].filter(variant => otherVariants.has(variant));
        if (!shared.length) {
          add("variant_unmatched", { capability, benchmark, predecessorVariants: labels(ownVariants.keys()), successorVariants: labels(otherVariants.keys()) });
          continue;
        }
        for (const variant of shared) {
          const entry = { capability, benchmark, variant: label(variant), predecessor: ownVariants.get(variant), successor: otherVariants.get(variant) };
          compared.push(entry);
          if (entry.successor + EPSILON < entry.predecessor) advantages.push({ kind: "task_signal", ...entry });
        }
      }
    }
    if (!compared.length && !failures.some(item => item.code === "evidence_incomplete" || item.code === "variant_unmatched")) {
      add("evidence_incomplete", { capability: "required_signals", needs: "at least one required signal measured for both generations on the same benchmark at the same variant" });
    }
    // Cost. The LIST price is a mandatory condition of dominance (the successor must not be higher), always; costPerTask is only an
    // additional check, applied when both generations measured it for the same variant, and never replaces the list price.
    const ownList = listPriceOf(predecessor);
    const otherList = listPriceOf(successor);
    const listPrice = ownList == null || otherList == null ? null : { predecessor: ownList, successor: otherList };
    if (!listPrice) add("evidence_incomplete", { capability: "listPrice",
      missingFields: Object.fromEntries([["predecessor", predecessor], ["successor", successor]].map(([side, row]) =>
        [side, ["priceInputPerMTok", "priceOutputPerMTok"].filter(field => !finite(row[field]))])),
      needs: "input and output list prices for both generations" });
    else if (listPrice.successor > listPrice.predecessor + EPSILON) advantages.push({ kind: "efficiency", basis: "listPrice", ...listPrice });
    let costPerTask = null;
    if (finite(predecessor.costPerTask) && finite(successor.costPerTask) && (predecessor.costPerTaskVariant ?? null) === (successor.costPerTaskVariant ?? null)) {
      costPerTask = { variant: predecessor.costPerTaskVariant ?? null, predecessor: predecessor.costPerTask, successor: successor.costPerTask };
      if (costPerTask.successor > costPerTask.predecessor + EPSILON) advantages.push({ kind: "efficiency", basis: "costPerTask", ...costPerTask });
    }
    // Only a MATERIAL advantage can justify the predecessor. Dominance keeps using every advantage (any shortfall blocks it), so this
    // filter narrows the bases only. Every measure is a 0-1 magnitude, and the role's band is relative to it, exactly as the selector reads it.
    const band = bandOf(role);
    const verdictOf = advantage => {
      if (advantage.kind === "task_signal") {
        if (SPEED_CAPABILITIES.has(advantage.capability)) return "speed_not_aptitude";
        return (advantage.predecessor - advantage.successor) / (Math.abs(advantage.predecessor) || 1) > band + EPSILON ? null : "within_role_band";
      }
      return (advantage.successor - advantage.predecessor) / (Math.abs(advantage.successor) || 1) > band + EPSILON ? null : "within_role_band";
    };
    const judged = advantages.map(advantage => ({ advantage, reason: verdictOf(advantage) }));
    const immaterial = judged.filter(item => item.reason);
    const advantagesMaterial = judged.filter(item => !item.reason).map(item => item.advantage);
    if (immaterial.length && !advantagesMaterial.length) {
      add("advantage_not_material", { band, rule: "a predecessor is justified only by a shortfall of the successor larger than the role's near-equivalence band; a speed signal is never an aptitude",
        signals: immaterial.map(({ advantage, reason }) => ({ capability: advantage.capability ?? advantage.basis, ...(advantage.benchmark ? { benchmark: advantage.benchmark } : {}),
          ...(advantage.variant !== undefined ? { variant: advantage.variant } : {}), predecessor: advantage.predecessor, successor: advantage.successor, reason })) });
    }
    // The bases that justify the predecessor AGAINST THIS successor only.
    const own = aptitudeOf(role, predecessor);
    const bases = [];
    if (own.state === APTITUDE.QUALIFIED && aptitude.state !== APTITUDE.QUALIFIED) bases.push({ basis: "owned_aptitude", probeId: own.probeId ?? null, role });
    const signals = advantagesMaterial.filter(advantage => advantage.kind === "task_signal");
    if (signals.length) {
      bases.push({ basis: "task_signal", signals: [...new Set(signals.map(item => item.capability))].sort(),
        measured: signals.map(({ capability, benchmark, variant, predecessor: value, successor: other }) => ({ capability, benchmark, variant, predecessor: value, successor: other })) });
    }
    const efficiency = advantagesMaterial.filter(advantage => advantage.kind === "efficiency");
    if (efficiency.length) {
      bases.push({ basis: "efficiency", measured: efficiency.map(({ basis, variant, predecessor: value, successor: other }) => ({ basis, ...(variant === undefined ? {} : { variant }), predecessor: value, successor: other })),
        ...(listPrice ? { listPrice } : {}), ...(costPerTask ? { costPerTask } : {}) });
    }
    const dominates = !failures.length && !advantages.length;
    return { successor, failures: failures.sort((a, b) => PENDING_CODES.indexOf(a.code) - PENDING_CODES.indexOf(b.code)), advantages, compared, listPrice, costPerTask, aptitude, bases, dominates };
  };

  const classifyRow = (role, required, predecessor) => {
    const group = lineageGroups.get(`${predecessor.adapterId}::${predecessor.lineageKey}`) ?? [];
    const newer = predecessor.lineageKey == null || !comparable(predecessor.generation) ? []
      : group.filter(row => row.generation > predecessor.generation);
    if (!newer.length) return { status: GENERATION_STATUS.NONE };
    // One evaluation per successor identity (dated and undated twins, effort variants): the best row represents it.
    const buckets = new Map();
    const rank = item => [item.failures.length + item.advantages.length, inPool.has(keyOf(item.successor)) ? 0 : 1, item.successor.modelId];
    for (const row of newer) {
      const evaluation = evaluate(role, required, predecessor, row);
      const bucket = resolver.keyOf(row);
      const best = buckets.get(bucket);
      const [a, b] = best ? [rank(evaluation), rank(best)] : [null, null];
      const better = !best || a[0] < b[0] || (a[0] === b[0] && (a[1] < b[1] || (a[1] === b[1] && byText(a[2], b[2]) < 0)));
      if (better) buckets.set(bucket, evaluation);
    }
    const evaluations = [...buckets.values()].sort((a, b) => b.successor.generation - a.successor.generation || byText(a.successor.modelId, b.successor.modelId));
    const outcomeOf = item => (item.dominates ? "dominates" : item.bases.length ? "justified" : "pending");
    const successorResults = evaluations.map(item => ({ successor: refOf(item.successor), outcome: outcomeOf(item),
      ...(item.bases.length && !item.dominates ? { bases: item.bases } : {}), pendingCodes: [...new Set(item.failures.map(failure => failure.code))] }));
    const successors = evaluations.map(item => refOf(item.successor));
    const dominating = evaluations.find(item => item.dominates);
    const pendingReasons = evaluations.filter(item => !item.dominates).flatMap(item => item.failures);
    const common = { successors, successorResults, ...(pendingReasons.length ? { pendingReasons } : {}) };
    if (dominating) {
      return { status: GENERATION_STATUS.DOMINATED, successor: refOf(dominating.successor), ...common,
        evidence: { access: { entitlement: dominating.successor.entitlement ?? null, accessMode: dominating.successor.accessMode ?? "automatic" },
          aptitude: { state: APTITUDE.QUALIFIED, probeId: dominating.aptitude.probeId ?? null }, signals: dominating.compared,
          listPrice: dominating.listPrice, ...(dominating.costPerTask ? { costPerTask: dominating.costPerTask } : {}) } };
    }
    const lead = evaluations[0];
    // Justified only against EVERY successor: one unresolved successor keeps the predecessor pending.
    if (evaluations.every(item => item.bases.length)) {
      return { status: GENERATION_STATUS.JUSTIFIED, basis: lead.bases[0].basis, evidence: lead.bases[0], bases: lead.bases, successor: refOf(lead.successor), ...common };
    }
    return { status: GENERATION_STATUS.PENDING, successor: refOf(lead.successor), ...common, pendingReasons };
  };

  for (const { role, required } of roles) {
    const map = new Map();
    for (const row of rows) map.set(keyOf(row), classifyRow(role, required ?? [], row));
    byRole.set(role, map);
  }
  return { active: true, byRole };
}

// ---------- Official Team Readiness slice 10: ordinary exclusion of superseded configurations ----------
//
// A row is SUPERSEDED when its published lifecycle says so (first) or its catalog lineage does (second):
//   published_lifecycle  an Anthropic deprecation state (`deprecated`, `retired`) or a Codex `upgrade` naming another model;
//   lineage              the catalog lifecycle `superseded` (model-candidate-catalog.js applyLifecycle: a strictly newer generation of the
//                        same lineage on the same provider WITH access proof; an unverified or denied newer id never retires an older one).
// Ordinary selection excludes every superseded row, whatever the state machine above classifies (dominated, pending or justified_legacy).
// justified_legacy recommends a historical exception that needs an explicit Owner authorization; no new state is introduced. An excluded row
// stays visible with gate `generation` failed, its reason and its classification.

export const GENERATION_GATE = "generation";
export const GENERATION_EXCLUDED = "generation_superseded";
/** Anthropic published lifecycle states that supersede a model (`legacy` alone does not: the lineage decides it). */
export const SUPERSEDED_PUBLISHED_STATES = Object.freeze(["deprecated", "retired"]);
const ANTHROPIC_LIFECYCLE_SOURCE = "anthropic published model deprecations";
const CODEX_UPGRADE_SOURCE = "codex app-server model/list upgrade";

/**
 * The published lifecycle per `adapterId::modelId` from the stored provider pages (pure: the caller reads them). A published undated
 * alias carries its snapshot's lifecycle (`aliasOf` names the snapshot), through the published alias map (aliasEquivalenceFromPublished).
 * @param {{anthropic?: {entries?: Array<object>, lifecycle?: Array<object>}|null, codexRows?: Array<{id: string, upgrade?: string}>}} input
 * @returns {Map<string, {source: string, state: string|null, replacement: string|null, retirementDate?: string|null, aliasOf?: string}>}
 */
export function publishedLifecycleIndex({ anthropic = null, codexRows = [] } = {}) {
  const index = new Map();
  const text = value => (typeof value === "string" && value ? value : null);
  for (const row of [...(anthropic?.entries ?? []), ...(anthropic?.lifecycle ?? [])]) {
    const id = text(row?.id);
    if (!id) continue;
    const known = index.get(`claude::${id}`);
    index.set(`claude::${id}`, { source: ANTHROPIC_LIFECYCLE_SOURCE, state: text(row.lifecycleState) ?? known?.state ?? null,
      replacement: text(row.replacement) ?? known?.replacement ?? null, retirementDate: text(row.retirementDate) ?? known?.retirementDate ?? null });
  }
  // An undated alias is the same physical model as the dated snapshot it points to (the published alias map, the one relation the
  // composition uses): the snapshot's published lifecycle reaches the alias, unless the alias carries a lifecycle state of its own.
  for (const { alias, snapshot } of aliasEquivalenceFromPublished(anthropic)?.pairs ?? []) {
    const published = index.get(`claude::${snapshot}`);
    const own = index.get(`claude::${alias}`);
    if (published && !own?.state) index.set(`claude::${alias}`, { ...published, aliasOf: snapshot });
  }
  for (const row of codexRows ?? []) {
    const id = text(row?.id);
    const upgrade = text(row?.upgrade);
    if (id && upgrade && upgrade !== id) index.set(`codex::${id}`, { source: CODEX_UPGRADE_SOURCE, state: null, replacement: upgrade });
  }
  return index;
}

/** The inventory rows with their published lifecycle attached (`publishedLifecycle`); rows without one are returned unchanged. */
export function withPublishedLifecycle(inventory, index) {
  if (!index?.size) return inventory;
  return (inventory ?? []).map(row => (index.has(keyOf(row)) ? { ...row, publishedLifecycle: index.get(keyOf(row)) } : row));
}

/**
 * Why one inventory row is superseded (published lifecycle first, lineage second), or null when it is not.
 * `successorAccessible` (optional, stage 02 S3) is the caller's proof of access at decision time: when it is given, a lineage
 * supersession holds only while a strictly newer generation of the same lineage on the same provider passes it (supersession needs
 * proven access to the newer generation). Without it the catalog lifecycle decides alone, exactly as before.
 */
export function supersessionOf(row, inventory = [], { successorAccessible = null } = {}) {
  const published = row?.publishedLifecycle;
  if (published && (SUPERSEDED_PUBLISHED_STATES.includes(published.state) || (published.source === CODEX_UPGRADE_SOURCE && published.replacement))) {
    return { basis: "published_lifecycle", source: published.source, state: published.state ?? null, replacement: published.replacement ?? null,
      ...(published.retirementDate ? { retirementDate: published.retirementDate } : {}), ...(published.aliasOf ? { aliasOf: published.aliasOf } : {}) };
  }
  if (row?.lifecycle === "superseded") {
    const newer = (inventory ?? []).filter(other => other.adapterId === row.adapterId && other.lineageKey === row.lineageKey
      && comparable(other.generation) && other.generation > row.generation && AUTOMATIC_ENTITLEMENTS.has(other.entitlement)
      && (typeof successorAccessible !== "function" || successorAccessible(other)))
      .sort((a, b) => b.generation - a.generation || byText(a.modelId, b.modelId));
    if (typeof successorAccessible === "function" && !newer.length) return null;
    return { basis: "lineage", source: "catalog lineage", lineageKey: row.lineageKey, generation: row.generation, successor: newer[0]?.modelId ?? null };
  }
  return null;
}

/**
 * Whether the inventory holds a strictly newer generation of the row's lineage on the same adapter. Unlike supersessionOf this asks about the
 * catalog only: no entitlement or access proof is read, so a newer model whose access is unverified still counts. It is a display question
 * (an older model with a newer sibling is not worth listing); selection never calls it.
 */
export function hasNewerLineageEntry(row, inventory = []) {
  if (!row?.lineageKey || !comparable(row.generation)) return false;
  return (inventory ?? []).some(other => other.adapterId === row.adapterId && other.lineageKey === row.lineageKey
    && comparable(other.generation) && other.generation > row.generation);
}

/** Every superseded row of the inventory, keyed by `adapterId::modelId` (`successorAccessible`: see supersessionOf). */
export function supersededRows(inventory, { successorAccessible = null } = {}) {
  const out = new Map();
  for (const row of inventory ?? []) {
    if (!row?.adapterId || !row?.modelId) continue;
    const supersession = supersessionOf(row, inventory, { successorAccessible });
    if (supersession) out.set(keyOf(row), { row, supersession });
  }
  return out;
}

/**
 * Per role, the rows ordinary selection excludes: EVERY superseded row. justified_legacy (technical, economic or mixed basis) is a classification
 * that recommends a historical exception; it never authorizes using the replaced generation. Only an explicit Owner choice (manual pick, override
 * seat, locked seat: the router's own inputs, read through approval-authority.js) keeps such a model, and none of them is decided here.
 * @returns {{byRole: Map<string, Set<string>>, records: Array<object>}} records: one per excluded row, with the roles it is excluded from, the
 *   roles the classification recommends it for (`justifiedFor`, never an authorization), the generation status per role and the classification
 *   of each role (`classified`: status, basis, successor), gate `generation`, passed false.
 */
export function generationExclusions({ superseded, classification = null, roles = [] }) {
  const byRole = new Map(roles.map(role => [role, new Set()]));
  const records = [];
  for (const [key, { row, supersession }] of superseded ?? []) {
    const statuses = {};
    const classified = {};
    const justifiedFor = [];
    for (const role of roles) {
      const result = classification?.byRole?.get(role)?.get(key);
      const status = result?.status ?? GENERATION_STATUS.NONE;
      statuses[role] = status;
      classified[role] = { status, basis: result?.basis ?? null, successor: result?.successor?.modelId ?? null };
      if (status === GENERATION_STATUS.JUSTIFIED) justifiedFor.push(role);
      byRole.get(role).add(key);
    }
    if (!roles.length) continue;
    const why = supersession.basis === "published_lifecycle"
      ? `published lifecycle (${supersession.source})${supersession.aliasOf ? ` of ${supersession.aliasOf}, the published snapshot of this alias` : ""}`
        + `${supersession.state ? `: ${supersession.state}` : ""}${supersession.replacement ? `, replacement ${supersession.replacement}` : ""}`
      : `lineage: a newer generation of ${supersession.lineageKey} with access proof${supersession.successor ? ` (${supersession.successor})` : ""}`;
    records.push({ adapterId: row.adapterId, modelId: row.modelId, gate: GENERATION_GATE, passed: false, reason: GENERATION_EXCLUDED,
      detail: `superseded by ${why}; excluded from ordinary selection${justifiedFor.length ? "; justified_legacy only recommends an exception and needs an explicit Owner authorization" : ""}`,
      supersession, roles: [...roles], justifiedFor, statuses, classified });
  }
  return { byRole, records: records.sort((a, b) => byText(keyOf(a), keyOf(b))) };
}

/**
 * Stable partition "non-dominated first" over a sorter: a candidate classified dominated_by_verified_successor is ordered after
 * every other candidate of the same list, nothing is removed and the relative order inside both groups is the sorter's own.
 * With no dominated key the sorter itself is returned, so an unaffected team is byte-identical.
 */
export function partitionSorter(sorter, dominatedKeys) {
  if (!dominatedKeys?.size) return sorter;
  return candidates => {
    const sorted = sorter(candidates);
    if (!sorted.some(candidate => dominatedKeys.has(keyOf(candidate.model)))) return sorted;
    return [...sorted.filter(candidate => !dominatedKeys.has(keyOf(candidate.model))), ...sorted.filter(candidate => dominatedKeys.has(keyOf(candidate.model)))];
  };
}

/** The keys classified dominated for one role, or an empty set. */
export function dominatedKeysOf(classification, role) {
  const map = classification?.byRole.get(role);
  return new Set(map ? [...map].filter(([, generation]) => generation.status === GENERATION_STATUS.DOMINATED).map(([key]) => key) : []);
}
