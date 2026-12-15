import { createCapResolver } from "./model-identity-equivalence.js";
import { isModelCompatibleWithRole, modelRoleCompatibility, currentRegistry, implicitRoleRisks, withRoleCatalog, DEFAULT_ROLE_CAPABILITIES, normalizeBuilderRoles, rolesWhere } from "./role-registry.js";
// Cross-references the models Kairo can actually launch right now (each
// provider's real, discovered/documented catalog) with real Artificial
// Analysis benchmark scores — deliberately NOT "download every model AA
// tracks": only the ones we actually have access to matter for routing.
//
// A model with no confident match gets no score, never a guessed one —
// same fail-closed rule as everywhere else in Kairo's routing.

import { AA_CATALOG_IDENTITIES, EXTERNAL_NAME_SOURCES, aliasEquivalenceFromDocumented, equivalentModelIds, externalModelNameResolver } from "./aa-identity.js";
import { readClaudeModels } from "../observability/claude-models.js";

import { standardCandidates, standardSeatMarker, standardSeatReason, noStandardCandidateReason, resolveStandardTeamOption, STANDARD_FALLBACK_CAUSES } from "./standard-team.js";
import { BUILDER_FIT_MARGIN, TEAM_PROVIDERS, roleTier, roleFitScore, primaryCapabilities, isLightRole, nearEquivalenceBandFor, demandCandidates, floorMissReason, incompleteEvidencePenalty, incompleteEvidenceReason, estimateMissingSignal, medianOf, meetsRoleContextMinimum, roleDemandFloor, roleWorkVolume, roleTradeoffWeights, ASSESSMENT_CAPABILITY_RULES, tradeoffReason, withProjectReason } from "./role-demand.js";
import { balanceRoleCosts, providerTargetShares } from "./provider-balance.js";
import { MIN_ROLE_RUNS, measuredRoleCosts } from "./role-telemetry.js";
import { bestTradeoffCandidates, hasExhaustedQuotaWindow, lowestCostCandidates, withQuotaCosts } from "./model-cost.js";
import { providerPriceTiers, listPrice } from "./price-tier.js";
import { quotaPressure } from "./quota-pacing.js";
import { bestEvidence, createCapabilityRegistry } from "./model-capability-registry.js";
import { CONFIDENCE_RANK, computeRoleEvaluations, computeRoleGapValue, computeCapabilityGapValue, benchmarkMeasurements, weightedAverage, activeBenchmarkCountForCapability, isCapabilityComparable, hasCapabilityEvidence } from "./capability-scoring.js";
import { ROLE_CAPABILITIES, getRoleProfile } from "./role-profiles.js";
import { GENERATION_EXCLUDED, GENERATION_GATE, GENERATION_STATUS, aptitudeLookupFromStore, classifyGenerations, dominatedKeysOf, generationExclusions, hasSuccessorRelations, partitionSorter, relatedKeys, supersededRows } from "./generation-competitiveness.js";
import {
  collectOwnedEvidenceCompetitors,
  formatOwnedEvidenceReason,
  rankOwnedEvidenceEfficient,
  rankOwnedEvidenceQuality,
  currentProbeForRole
} from "./role-aptitude-selection.js";
import { identityAdmitsOperationalProof, normalizeAccountKey } from "./role-aptitude-evidence.js";

// Real per-benchmark metrics worth surfacing as corroborating evidence
// alongside a pick — never blended into the ranking itself, since
// Terminal-Bench/GPQA/HLE aren't the same measurement as AA's
// intelligenceIndex/codingIndex and averaging them would violate the
// registry's own no-blending contract.
const CORROBORATION_METRICS = [
  "terminal-bench", "terminal-bench-science", "gpqa-diamond", "hle", "cursorbench", "kairo.success",
  // AA's own real per-benchmark scores (0-1 scale, as AA reports them) —
  // verified live to already be in the free API response alongside the
  // composite indices, kept distinct from the manufacturer-reported
  // 0-100 scale metrics above.
  "gpqa", "sciCode", "mmluPro", "liveCodeBench", "ifBench", "terminalBenchHard", "terminalBenchV2", "terminalBenchV4", "tau2", "tauBanking"
];

/**
 * Attaches real registry evidence (Hugging Face, manufacturer snapshots,
 * Kairo's own telemetry) to a model, purely for transparency — never used
 * to change a ranking value. `registry` is optional; without one, models
 * pass through unchanged (existing callers/tests keep working).
 * @param {object} model - has adapterId/modelId
 * @param {ReturnType<import("./model-capability-registry.js").createCapabilityRegistry>|null} registry
 */
function withCorroboration(model, registry) {
  if (!registry) return model;
  const id = registry.registerIdentity(model.adapterId, model.modelId);
  const corroboration = [];
  for (const metric of CORROBORATION_METRICS) {
    const best = bestEvidence(registry, id, metric);
    if (best) corroboration.push({ metric, value: best.value, source: best.source });
  }
  return corroboration.length ? { ...model, corroboration } : model;
}

/**
 * @param {Array<object>} models - scoreAvailableModels() output
 * @param {ReturnType<import("./model-capability-registry.js").createCapabilityRegistry>|null} [registry]
 */
export function annotateWithRegistryEvidence(models, registry = null) {
  if (!registry) return models;
  return models.map((model) => withCorroboration(model, registry));
}

function normalizeId(id) {
  return String(id ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

let documentedEquivalence;
/** The documented Claude list relation (alias to dated snapshot), the fallback when no published alias map is handed in. */
function documentedAliasEquivalence() {
  if (documentedEquivalence === undefined) {
    try { documentedEquivalence = aliasEquivalenceFromDocumented(readClaudeModels().models); } catch { documentedEquivalence = null; }
  }
  return documentedEquivalence;
}
const isAliasEquivalence = (value) => Boolean(value && typeof value === "object" && Array.isArray(value.pairs) && typeof value.source === "string");

/**
 * The alias map the provider catalogs carry (`aliasEquivalence` on a catalog: the Anthropic published identities, passed by the
 * caller), or the documented Claude list relation (marked `fallback`) when none carries one.
 */
export function aliasEquivalenceOf(providerCatalogs) {
  return (providerCatalogs ?? []).map((catalog) => catalog?.aliasEquivalence).find(isAliasEquivalence) ?? documentedAliasEquivalence();
}

/**
 * Finds the Artificial Analysis entry for a real provider model id through the slice 7 alias resolver (resolveExternalModelName,
 * the same table `team catalog` shows): a row attaches only when its published slug resolves to this model id with no effort, so
 * the score measures the effort-unspecified configuration `adapterId::modelId` and nothing else. A slug naming an effort
 * ("gpt-6-luna-high") measured another configuration and never scores this one; a permuted or unmatched slug is rejected,
 * never guessed. Among several resolving rows the exact normalized slug wins, then the first one.
 * Alias equivalence (L8): an undated alias and the dated snapshot it points to are the same physical model, so a slug that resolves to
 * the snapshot also scores the alias. The relation comes from `aliasEquivalence` (the Anthropic published identities), or, when none
 * is given, from the documented Claude list (fallback).
 * @param {string} modelId
 * @param {Array<{slug: string, rawSlug?: string}>} aaModels
 * @param {Iterable<string>} [catalogIds] the catalog ids in use (default: this id only), so an ambiguous name stays rejected
 * @param {{pairs: Array<{alias: string, snapshot: string}>}|null} [aliasEquivalence] the alias map (default: the documented fallback)
 */
export function matchArtificialAnalysisScore(modelId, aaModels, catalogIds = [modelId], aliasEquivalence = null) {
  return matchWithEquivalence(modelId, aaModels, catalogIds, aliasEquivalence)?.row ?? null;
}

/** The matched row and, when it attached through the alias map, the equivalence used (`{alias, snapshot, source, fallback}`). */
function matchWithEquivalence(modelId, aaModels, catalogIds = [modelId], aliasEquivalence = null) {
  if (!normalizeId(modelId)) return null;
  const equivalence = isAliasEquivalence(aliasEquivalence) ? aliasEquivalence : documentedAliasEquivalence();
  const same = new Set([modelId, ...equivalentModelIds(modelId, equivalence)]);
  const ids = [...new Set([...same, ...catalogIds])];
  const source = EXTERNAL_NAME_SOURCES.ARTIFICIAL_ANALYSIS;
  const resolvedTo = new Map();
  const resolveName = externalModelNameResolver({ source, catalogIds: ids });
  const resolving = (aaModels ?? []).filter((model) => {
    const resolved = resolveName(model?.rawSlug ?? model?.slug);
    if (!resolved.matched || resolved.effort !== null || !same.has(resolved.modelId)) return false;
    resolvedTo.set(model, resolved.modelId);
    return true;
  });
  const identity = [...same].map((id) => AA_CATALOG_IDENTITIES[id]).find(Boolean) ?? modelId;
  const row = resolving.find((model) => normalizeId(model.rawSlug ?? model.slug) === normalizeId(identity)) ?? resolving[0] ?? null;
  if (!row) return null;
  const via = resolvedTo.get(row);
  if (via === modelId) return { row, equivalence: null };
  const pair = equivalence.pairs.find((entry) => (entry.alias === modelId && entry.snapshot === via) || (entry.snapshot === modelId && entry.alias === via));
  return { row, equivalence: { alias: pair.alias, snapshot: pair.snapshot, source: equivalence.source, fallback: equivalence.fallback === true } };
}

/** Every catalog id of the provider catalogs, the resolver's view of the catalogs in use. */
const catalogIdsOf = (providerCatalogs) => (providerCatalogs ?? []).flatMap(({ models }) => (models ?? []).map((entry) => (typeof entry === "string" ? entry : entry?.id)))
  .filter((id) => typeof id === "string" && id);

/**
 * @param {Array<{adapterId: string, models: Array<{id: string, displayName?: string}>}>} providerCatalogs
 *   - only the models each provider's own real catalog actually reports as
 *   available, e.g. `[{ adapterId: "codex", models: readCodexModels().models }]`
 * @param {Array<object>} aaModels - readArtificialAnalysisModels().models
 * @returns {Array<{adapterId: string, modelId: string, displayName: string|null, slug: string, name: string, intelligenceIndex: number|null, codingIndex: number|null, mathIndex: number|null}>}
 *   Only models Kairo actually has access to AND could confidently match — never a guessed score.
 */
export function scoreAvailableModels(providerCatalogs, aaModels) {
  const results = [];
  const catalogIds = catalogIdsOf(providerCatalogs);
  const aliasEquivalence = aliasEquivalenceOf(providerCatalogs);
  for (const { adapterId, models } of providerCatalogs) {
    for (const model of models ?? []) {
      const matched = matchWithEquivalence(model.id, aaModels, catalogIds, aliasEquivalence);
      if (!matched) continue;
      const score = matched.row;
      results.push({
        adapterId, modelId: model.id, displayName: model.displayName ?? null,
        slug: score.slug, name: score.name,
        costStatus: Number.isFinite(score.priceInputPerMTok) && Number.isFinite(score.priceOutputPerMTok) ? "known" : "unknown",
        resourceCost: typeof model.costInputPerMTok === "number" && typeof model.costOutputPerMTok === "number"
          ? { inputPerMTok: model.costInputPerMTok, outputPerMTok: model.costOutputPerMTok } : null,
        intelligenceIndex: score.intelligenceIndex, codingIndex: score.codingIndex, mathIndex: score.mathIndex,
        priceInputPerMTok: score.priceInputPerMTok ?? null, priceOutputPerMTok: score.priceOutputPerMTok ?? null,
        costPerTask: score.costPerTask ?? null, costPerTaskVariant: score.costPerTaskVariant ?? null,
        agenticIndex: score.agenticIndex ?? null,
        outputTokensPerSecond: score.outputTokensPerSecond ?? null,
        endToEndSeconds: score.endToEndSeconds ?? null,
        // Real per-benchmark scores AA's free API also returns — used as
        // optional role-specific tie-breakers in AI_TEAM_ROLE_DEFINITIONS,
        // never blended into the composite indices above.
        gpqa: score.gpqa ?? null, hle: score.hle ?? null, sciCode: score.sciCode ?? null,
        mmluPro: score.mmluPro ?? null, liveCodeBench: score.liveCodeBench ?? null, ifBench: score.ifBench ?? null,
        terminalBenchHard: score.terminalBenchHard ?? null, terminalBenchV2: score.terminalBenchV2 ?? null,
        terminalBenchV4: score.terminalBenchV4 ?? null,
        tau2: score.tau2 ?? null, tauBanking: score.tauBanking ?? null,
        // L8: the row reached this id through the alias map (same physical model); absent when the slug names this id itself.
        ...(matched.equivalence ? { aliasEquivalence: matched.equivalence } : {})
      });
    }
  }
  return annotateBestFit(results);
}

/**
 * How much of each provider's real catalog Kairo could actually match to
 * real Artificial Analysis data — separate from RUNTIME eligibility
 * (checkCandidate's quota/availability check): a provider can be fully
 * entitled and runtime-eligible yet still have unmatched models simply
 * because AA doesn't track them, or Kairo's own catalog is only
 * "documented" rather than a live discovery (Claude, today). Surfaces
 * that distinction so "Fable is the best model available now" is never
 * confused with "Fable is the only model Kairo could ever evaluate."
 * @param {Array<{adapterId: string, catalogStatus: string, models: Array<object|string>}>} providerCatalogs
 * @param {Array<object>} aaModels
 * @returns {Array<{adapterId: string, catalogStatus: string, totalModels: number, matchedModels: number}>}
 */
export function summarizeCatalogCoverage(providerCatalogs, aaModels) {
  const catalogIds = catalogIdsOf(providerCatalogs);
  const aliasEquivalence = aliasEquivalenceOf(providerCatalogs);
  return providerCatalogs.map(({ adapterId, catalogStatus, models, error = null }) => {
    const list = models ?? [];
    const matched = list.filter((entry) => {
      const id = typeof entry === "string" ? entry : entry.id;
      return matchArtificialAnalysisScore(id, aaModels, catalogIds, aliasEquivalence) != null;
    });
    return {
      adapterId, catalogStatus, totalModels: list.length, matchedModels: matched.length,
      // The real captured reason a catalog read failed (e.g. "Authentication
      // required") — never dropped in favor of a generic "unknown" status
      // with no explanation. Kairo can detect the real cause but can't fix
      // it (e.g. can't authenticate Cursor itself), so it must say so.
      ...(error ? { error } : {})
    };
  });
}

// listUnscoredModels used to live here — every real catalog model
// scoreAvailableModels() couldn't match to AA data, kept so /models
// --evidence could show it honestly instead of it just vanishing.
// model-candidate-catalog.js's buildCompleteCandidateCatalog now does
// this same real AA-match check as part of computing every candidate's
// evidenceStatus ("unscored" when unmatched) — a caller filters that
// catalog for evidenceStatus === "unscored" instead of calling a second,
// parallel function that duplicated the exact same real check.

// Which real, unweighted metric each model is best at among the models you
// actually have access to right now — never a blended/invented composite
// score. "better" says which direction wins for that metric (higher coding
// score is better; lower price is better).
const BEST_FIT_METRICS = [
  { key: "codingIndex", label: "best coding", better: "max" },
  { key: "intelligenceIndex", label: "best reasoning", better: "max" },
  { key: "outputTokensPerSecond", label: "fastest", better: "max" },
  { key: "priceInputPerMTok", label: "cheapest", better: "min" }
];

/**
 * @param {Array<object>} models
 * @param {(model: object) => number|null} getValue
 * @param {"max"|"min"} better
 */
function bestIndexForValue(models, getValue, better) {
  let bestIndex = -1;
  let bestValue = null;
  for (let i = 0; i < models.length; i += 1) {
    const value = getValue(models[i]);
    if (value == null) continue;
    const wins = bestValue == null || (better === "max" ? value > bestValue : value < bestValue);
    if (wins) { bestIndex = i; bestValue = value; }
  }
  return bestIndex;
}

function bestIndexFor(models, key, better) {
  return bestIndexForValue(models, (model) => model[key], better);
}

/**
 * The bottleneck (worst-case) of two real metrics — never their average or
 * a weighted blend. Used for roles that plausibly need both signals
 * (Reviewer) but have no distinct benchmark of their own: a
 * model is only as good at the composite job as its weaker real skill.
 * Null if either input is missing — never guesses with partial data.
 */
function minOfReal(a, b) {
  return a == null || b == null ? null : Math.min(a, b);
}

/**
 * Tags each model with which real metrics it wins, relative only to the
 * other models actually in this list — a purely relative, computed fact,
 * not a judgment call about which role/persona it "is."
 * @param {Array<object>} models - scoreAvailableModels' output (pre-tagging)
 */
function annotateBestFit(models) {
  const bestFor = models.map(() => []);
  for (const metric of BEST_FIT_METRICS) {
    const bestIndex = bestIndexFor(models, metric.key, metric.better);
    if (bestIndex !== -1) bestFor[bestIndex].push(metric.label);
  }
  return models.map((model, i) => ({ ...model, bestFor: bestFor[i] }));
}

// The seven reusable role profiles, each resolved from real metrics only —
// never a weighted blend, never an invented percentage. Three have a
// direct real benchmark (Architect/Planner, Implementer, Economy); the
// rest are honestly derived:
//   - Explorer: same real signal as Architect/Planner (intelligence) —
//     Kairo has no distinct "exploration" benchmark, so it doesn't
//     pretend otherwise with a different-looking number.
//   - Reviewer: the bottleneck (minimum, not an average) of
//     intelligence and coding — a model is only as good at either
//     composite job as its weaker real skill.
//   - Debugger (fix) / Test Author: the same real coding signal as Implementer — there is
//     no distinct testing benchmark in this data either.
// "Orchestrator" is deliberately not a role: it's Kairo itself, never a
// ranked model. "Terminal-required" and "autonomous execution" are real
// gaps (no Agentic Index at this API tier, verified against the live
// response) — logged as future work, not faked with a stand-in metric.
const ROLE_DEFINITIONS = [
  { role: "Explorer", compute: (m) => m.intelligenceIndex, better: "max" },
  { role: "Architect / Planner", compute: (m) => m.intelligenceIndex, better: "max" },
  { role: "Implementer", compute: (m) => m.codingIndex, better: "max" },
  { role: "Debugger (fix)", compute: (m) => m.codingIndex, better: "max" },
  { role: "Test Author", compute: (m) => m.codingIndex, better: "max" },
  { role: "Reviewer", compute: (m) => minOfReal(m.intelligenceIndex, m.codingIndex), better: "max" },
  { role: "Economy", compute: (m) => m.priceInputPerMTok, better: "min" }
];

/**
 * @param {Array<object>} models - scoreAvailableModels() output
 * @returns {Array<{role: string, adapterId: string, modelId: string, displayName: string|null}>}
 *   One entry per role that has a real winner; a role is simply omitted
 *   when no available model reports the metric(s) it needs.
 */
export function bestModelPerRole(models) {
  const entries = [];
  for (const { role, compute, better } of ROLE_DEFINITIONS) {
    const bestIndex = bestIndexForValue(models, compute, better);
    if (bestIndex === -1) continue;
    const winner = models[bestIndex];
    entries.push({ role, adapterId: winner.adapterId, modelId: winner.modelId, displayName: winner.displayName });
  }
  return entries;
}

// Every metric a role definition might ask for — re-ingested into a
// throwaway registry (see ensureRegistry) when the caller doesn't pass a
// real one, so role compute() functions always have exactly one code path
// (resolve via the registry) regardless of whether richer evidence
// (Hugging Face, manufacturer snapshots, Kairo's own telemetry) is
// actually available for this call.
const KNOWN_MODEL_METRICS = [
  "intelligenceIndex", "codingIndex", "mathIndex", "priceInputPerMTok", "priceOutputPerMTok", "costPerTask", "outputTokensPerSecond",
  "agenticIndex", "endToEndSeconds",
  "gpqa", "hle", "sciCode", "mmluPro", "liveCodeBench", "ifBench", "terminalBenchHard", "terminalBenchV2", "terminalBenchV4", "tau2", "tauBanking"
];

/**
 * Guarantees buildAiTeam always has a real registry to resolve role
 * requirements against — a role's compute() must have exactly one code
 * path (resolve via the registry) whether or not the caller supplied one.
 * Always seeds the AA fields already present on `models`
 * (scoreAvailableModels' output) into whichever registry ends up in
 * use — a fresh throwaway one when none is given, or the caller's own
 * real registry (service.js, wired to AA + Hugging Face + manufacturer
 * snapshots + Kairo's own telemetry) otherwise. This has to seed the
 * caller's registry too, not just the throwaway one: the robust
 * multi-metric engine (capability-scoring.js) resolves every role
 * purely through registry evidence, with no fallback to the raw
 * `model[metric]` field the old single-metric `resolveMetric` used —
 * so a real registry that hasn't separately ingested AA's
 * intelligenceIndex/codingIndex would otherwise silently lose that
 * evidence entirely. Never overwrites evidence the registry already
 * has for a given identity/metric pair.
 */
export function ensureRegistry(models, registry) {
  const effective = registry ?? createCapabilityRegistry();
  for (const model of models) {
    const id = effective.registerIdentity(model.adapterId, model.modelId, model.displayName ?? null);
    const existingMetrics = new Set(effective.getEvidence(id).map((entry) => entry.metric));
    for (const metric of KNOWN_MODEL_METRICS) {
      const value = model[metric];
      if (value == null || existingMetrics.has(metric)) continue;
      effective.addEvidence(id, { metric, value, source: "artificial-analysis-free", benchmarkVersion: null, modelConfig: metric === "costPerTask" ? model.costPerTaskVariant ?? null : null, date: null, verified: false });
    }
  }
  return effective;
}

/**
 * The absolute role fit (gapValue, with the incomplete-evidence penalty) the selector qualifies candidates on, per model
 * key, for one role. A model without any usable evidence for the role has no entry. Exported for the maintainer script
 * that orders the standard team lists; it computes nothing the selection does not already compute.
 * @returns {Map<string, number>}
 */
export function roleFitByModel(models, registry, role, capabilities) {
  const effectiveRegistry = ensureRegistry(models, registry);
  const { gapValueByRole } = buildAiTeamRoleDefinitions(effectiveRegistry, models, { [role]: capabilities });
  return gapValueByRole[role];
}

/**
 * Resolves one real metric for a model through the evidence registry
 * first (bestEvidence already prefers verified/most-recent across every
 * connected source — AA, Hugging Face, manufacturer snapshots, Kairo's
 * own telemetry), falling back to the field already on `model` only if
 * the registry somehow has nothing for it. This is what actually
 * "connects the registry to each role's requirements" instead of only
 * ever reading the one AA field baked onto the model object.
 *
 * Only safe for metrics with ONE real name across every source (today:
 * intelligenceIndex, codingIndex, priceInputPerMTok — nothing else calls
 * them anything different yet). A metric multiple sources name
 * differently (GPQA as AA's "gpqa" vs a manufacturer table's
 * "gpqa-diamond") is instead resolved through the robust multi-metric
 * percentile engine (capability-scoring.js's BENCHMARK_IDENTITIES) —
 * looking up one exact key here would silently miss every other source's
 * real evidence for the same real thing.
 */
function resolveMetric(registry, model, key) {
  const id = registry.registerIdentity(model.adapterId, model.modelId, model.displayName ?? null);
  const best = bestEvidence(registry, id, key);
  return best ? best.value : (model[key] ?? null);
}

// ROLE_CAPABILITIES's canonical home is role-profiles.js — it's the
// capabilities half of that module's RoleProfile (objective, allowed
// actions, risk, escalation — the OTHER half — live there too), imported
// above and re-exported here only so every existing caller of
// model-intelligence.js keeps working unchanged. Never edit the table
// itself here; see role-profiles.js for the real definition and its full
// reasoning (required-vs-optional split, softwareExecution/
// instructionFollowing measurements, etc.).
export { ROLE_CAPABILITIES };

/**
 * Normalizes a role's capability requirement — either the legacy plain
 * array shape (every entry required; still used by
 * conversation/project-strategy.js's project-derived roleCapabilities,
 * which analyzes a real project and doesn't yet distinguish required from
 * optional) or the {required, optional} shape above.
 */
function normalizeRoleCapabilities(capabilities) {
  if (Array.isArray(capabilities)) return { required: capabilities, optional: [] };
  return { required: capabilities.required ?? [], optional: capabilities.optional ?? [] };
}

/**
 * Resolve sparse project/catalog additions without weakening legacy base requirements. `universeFor(role)` (Unit A, S15) is the
 * evaluation universe of the role (default: every model given), so a candidate ordinary selection excludes never moves the sparse threshold.
 */
function poolAwareRoleCapabilities(registry, models, roleCapabilities, eligibility, projectDemand, universeFor = null) {
  return Object.fromEntries(Object.entries(roleCapabilities).map(([role, raw]) => {
    const { required, optional } = normalizeRoleCapabilities(raw);
    const definition = currentRegistry()[role];
    const base = new Set(definition?.capabilities.required ?? []);
    const additions = new Set(ASSESSMENT_CAPABILITY_RULES.filter(rule => rule.roles.includes(role)
      && (projectDemand?.assessment?.levels?.[rule.category] ?? 0) >= rule.minLevel).map(rule => rule.capability));
    const conditional = required.filter(capability => !base.has(capability) || additions.has(capability)
      || (definition?.promoted === true && Object.hasOwn(definition.metricWeights, capability)));
    if (!conditional.length) return [role, raw];
    const pool = universeFor ? universeFor(role) : models;
    const signals = new Map(required.map(capability => [capability, computeCapabilityGapValue(registry, pool, capability)]));
    const eligible = pool.filter(model => eligibility[model.adapterId]?.ok === true
      && required.some(capability => signals.get(capability).has(modelKey(model))));
    const sparse = conditional.filter(capability => !eligible.length
      || eligible.filter(model => signals.get(capability).has(modelKey(model))).length * 2 < eligible.length);
    return [role, { required: required.filter(capability => !sparse.includes(capability)),
      optional: [...new Set([...optional, ...sparse])] }];
  }));
}

// Signals whose pool-wide absence is data staleness, not a per-model deficit.
const POOL_SOFT_SIGNALS = new Set(["agenticExecution"]);

/**
 * S3: the primary capabilities each model lacks usable recognized evidence in (hasCapabilityEvidence), keyed by
 * modelKey, as `{ role, missing, measurable }`. Primaries come from the role's original required capabilities, never
 * from the pool-aware list the scoring uses. `measuredBy(model, capability)` answers for any universe model. `measurable` holds the primary capabilities that at least one model of
 * the evidence universe has evidence in. The universe is every scored model of the selection before provider
 * selection, eligibility, bands, phases, the class restriction or the model cap can shrink it, so disabling a provider
 * never makes a measurable capability look unmeasured. The kind of each gap is derived from it by resolveEvidenceGaps.
 */
function evidenceGapsFor(registry, models, role, required, metricWeights, universe = models, measuredBy = (model, capability) => hasCapabilityEvidence(registry, model, capability)) {
  const gaps = new Map();
  const primary = primaryCapabilities(required, metricWeights);
  if (!primary.length) return gaps;
  const measurable = new Set(primary.filter(capability => universe.some(model => measuredBy(model, capability))));
  for (const model of models) {
    const missing = primary.filter(entry => !hasCapabilityEvidence(registry, model, entry));
    if (missing.length) gaps.set(modelKey(model), { role, missing, measurable });
  }
  return gaps;
}

/**
 * S3: resolves the raw per-model gaps into the seat marker `{ role, capability, kind, reason }`. A capability some
 * model of the evidence universe has evidence in is measurable: a seated candidate without it has a relative gap.
 * Only when no model at all has evidence in it is the gap unmeasured. A seat with both kinds reports the relative one
 * (the one that needs action); the reason names every capability without evidence with its kind. Idempotent.
 */
function resolveEvidenceGaps(rolePool) {
  const raw = rolePool.evidenceGaps;
  if (!raw?.size || rolePool.evidenceGapsResolved) return;
  const resolved = new Map();
  for (const [key, { role, missing, measurable }] of raw) {
    const kinds = missing.map(capability => ({ capability, kind: measurable.has(capability) ? "relative" : "unmeasured" }));
    const lead = kinds.find(entry => entry.kind === "relative") ?? kinds[0];
    const list = kinds.map(entry => `${entry.capability} (${entry.kind})`).join(", ");
    resolved.set(key, { role, capability: lead.capability, kind: lead.kind,
      reason: lead.kind === "relative"
        ? `No usable ${lead.capability} evidence for this model, a primary capability of ${role}, while another model has it; no floor-qualified candidate with ${lead.capability} evidence is feasible for this seat. Primary capabilities without evidence: ${list}.`
        : `No evidence source measures ${lead.capability}, a primary capability of ${role}; no model has it. Primary capabilities without evidence: ${list}.` });
  }
  rolePool.evidenceGaps = resolved;
  rolePool.evidenceGapsResolved = true;
}

/**
 * Builds one role definition per team-vocabulary role (Explorer /
 * Architect / Builder / Debugger (fix) / Test Runner / Reviewer — the same six
 * RoleProfile owns, see role-profiles.js), scored via the robust
 * multi-metric percentile engine (capability-scoring.js). `compute()`
 * per role is a real, precomputed RoleEvaluation.capabilityPercentile
 * lookup (never recomputed per model — percentile is inherently relative
 * to the WHOLE candidate pool, so it's computed once per role, batched,
 * then looked up), and a model absent from that role's evaluations (zero
 * real primary evidence for any of its relevant capabilities) never
 * competes — same fail-closed contract `resolveMetric`-based compute()
 * functions already had. Built fresh per buildAiTeam()/
 * buildEfficientTeam() call (registry AND models differ per call).
 *
 * Economy is NOT one of these role definitions — it used to be a 7th
 * role competing for its own slot here (ranked purely by real price,
 * capability-floor-gated), but per the "PROJECT TEAM primero" plan it's
 * an EXECUTION POLICY any of the six real roles can run under (cheapest
 * real model that still clears that role's own requiredRoleFit),
 * evaluated at task-routing time, never a 7th competitor in QUALITY
 * TEAM/EFFICIENT TEAM's own rankings. Wiring that policy into real
 * routing is a later increment; this function no longer knows Economy
 * exists at all.
 * @param {ReturnType<import("./model-capability-registry.js").createCapabilityRegistry>} registry
 * @param {Array<object>} models
 * @param {Record<string, string[]|{required: string[], optional?: string[]}>} [roleCapabilities] -
 *   which real capabilities each role needs, defaulting to the generic
 *   global table above ({required, optional} — see normalizeRoleCapabilities
 *   for what that distinction gates). A caller building a PROJECT-specific
 *   team (see conversation/project-strategy.js) passes the project's own
 *   real, detected roleRequirements here instead, as a plain array (legacy
 *   shape — every entry treated as required) — e.g. a project with no real
 *   test command drops terminalExecution from Test Runner/Debugger (fix)'s real
 *   requirement entirely, which can genuinely change which model wins
 *   that role, not just whether the role is active at all.
 * @returns {{roleDefinitions: Array<{role: string, compute: (model: object) => number|null, better: string}>, evaluationsByRole: Record<string, Map<string, import("./capability-scoring.js").RoleEvaluation>>, optionalEvaluationsByRole: Record<string, Map<string, import("./capability-scoring.js").RoleEvaluation>>, gapValueByRole: Record<string, Map<string, number>>}}
 */
function buildAiTeamRoleDefinitions(registry, models, roleCapabilities = DEFAULT_ROLE_CAPABILITIES, { allowIncomplete = true, evidenceCapabilities = roleCapabilities, evidenceModels = models, universeFor = null, evidenceUniverseFor = null } = {}) {
  // Measurability reads the whole universe; models outside the scored list are registered in a private registry so the
  // registry used for scoring is never touched by them.
  const scoredKeys = new Set(models.map(modelKey));
  const extraModels = evidenceModels.filter(model => model.evidenceStatus !== "unscored" && !scoredKeys.has(modelKey(model)));
  const extraRegistry = extraModels.length ? ensureRegistry(extraModels, null) : null;
  const measuredBy = (model, capability) => hasCapabilityEvidence(registry, model, capability)
    || (extraRegistry != null && hasCapabilityEvidence(extraRegistry, model, capability));
  const evaluationsByRole = {};
  const optionalEvaluationsByRole = {};
  const gapValueByRole = {};
  const incompleteByRole = {};
  const evidenceGapByRole = {};
  const roleDefinitions = [];
  for (const [role, rawCapabilities] of Object.entries(roleCapabilities)) {
    const { required, optional } = normalizeRoleCapabilities(rawCapabilities);
    // Unit A (S15): every pool computation of the role (percentiles, magnitudes, the composite fallback, pool-wide absence, F5
    // estimates, measurability) runs over the role's evaluation universe; a model ordinary selection excludes is never part of it.
    const roleModels = universeFor ? universeFor(role) : models;
    // requiredRoleFit: capabilityPercentile computed ONLY from `required`
    // — this is the number that decides both ranking ORDER (compute()
    // below) and, via gapValueByRole, how CLOSE two real picks are for
    // near-equivalence-band purposes. optional capabilities never enter
    // either computation, so they can't smooth over a real required-
    // capability gap the way folding them into one shared median used to.
    const metricWeights = currentRegistry()[role]?.metricWeights ?? null; // S33; an unknown role keeps the legacy median
    const evaluations = computeRoleEvaluations(registry, roleModels, role, required, metricWeights);
    evaluationsByRole[role] = evaluations;
    // Real, scale-normalized magnitude per model — NOT the percentile
    // above. capabilityPercentile decides ORDER (robust, scale-invariant
    // rank position); this decides HOW CLOSE two real picks are for
    // near-equivalence-band/capability-floor purposes, which need real
    // granularity that percentile alone can't provide with Kairo's
    // typical 2-3-candidate pools (see capability-scoring.js). Same
    // required-only capability list as evaluations above — order and
    // closeness must agree on what "the role" actually means.
    gapValueByRole[role] = computeRoleGapValue(registry, roleModels, required, metricWeights);
    // S20: a model with evidence for only SOME required capabilities competes on
    // those, penalized (applied to both the percentile value and the gap value the
    // floors judge). "Missing" is judged on the same evaluation that gates ranking, so
    // every candidate lacking a comparable signal (including one with no percentile
    // cohort yet) is treated alike. A model with NONE has no evaluation and stays out.
    const incomplete = new Map();
    let signalGaps = null;
    // Missing is judged on the evaluation that gates ranking (no comparable
    // cohort counts as missing). One refinement for the newer agentic signal:
    // when NO candidate reports it (e.g. an AA cache from before it was
    // fetched) it says nothing about any one model, so it is not a deficit.
    const poolWideAbsent = (capability) => POOL_SOFT_SIGNALS.has(capability)
      && computeCapabilityGapValue(registry, roleModels, capability).size === 0;
    for (const model of roleModels) {
      const evaluation = evaluations.get(modelKey(model));
      if (!evaluation) continue;
      const missing = required.filter((capability) => evaluation.capabilities[capability] == null && !poolWideAbsent(capability));
      if (!missing.length) continue;
      const penalty = incompleteEvidencePenalty(missing.length, required.length);
      // F5: provisional imputation. A missing signal the model has no real magnitude for is estimated from the pool
      // (median minus one robust spread, see role-demand.js) and the role is scored on the completed vector; the S20
      // coverage penalty below stays on top. No pool observation of a signal means no estimate for it.
      signalGaps ??= Object.fromEntries(required.map((capability) => [capability, computeCapabilityGapValue(registry, roleModels, capability)]));
      const ownGaps = {};
      for (const capability of required) {
        const value = signalGaps[capability].get(modelKey(model));
        if (value != null) ownGaps[capability] = value;
      }
      const signals = {};
      for (const capability of missing) {
        if (ownGaps[capability] != null) continue; // a real magnitude without a comparable cohort is measured, not imputed
        const estimate = estimateMissingSignal([...signalGaps[capability].values()]);
        if (estimate) signals[capability] = estimate;
      }
      const imputed = Object.keys(signals).length > 0;
      // `held` names the missing signals other evidence sources do measure; a gap repair reports only the rest.
      incomplete.set(modelKey(model), { missing, present: required.filter((capability) => !missing.includes(capability)), penalty,
        held: missing.filter((capability) => measuredBy(model, capability)),
        // Additive trace of how the score was completed; `penalty` keeps its S20 meaning.
        imputed, signals,
        // F6: the missing signals the model does measure without a cohort (reported as measured, never as missing, in the seat reason).
        measured: missing.filter((capability) => ownGaps[capability] != null) });
      const gap = gapValueByRole[role].get(modelKey(model));
      if (gap != null) {
        const completed = { ...ownGaps, ...Object.fromEntries(Object.entries(signals).map(([capability, estimate]) => [capability, estimate.value])) };
        // Imputation can only LOWER a partial candidate: a model is never assumed better on what it has not shown than
        // on what it has (no evidence must not become an advantage, in either direction).
        const base = !imputed ? gap : Math.min(gap, metricWeights ? weightedAverage(completed, metricWeights) : medianOf(Object.values(completed)));
        gapValueByRole[role].set(modelKey(model), base - penalty);
      }
    }
    incompleteByRole[role] = incomplete;
    evidenceGapByRole[role] = evidenceGapsFor(registry, roleModels, role, normalizeRoleCapabilities(evidenceCapabilities[role] ?? rawCapabilities).required, metricWeights,
      evidenceUniverseFor ? evidenceUniverseFor(role) : evidenceModels, measuredBy);
    // optionalRoleFit: a completely separate RoleEvaluation, scored only
    // from `optional` capabilities. Never touches ranking order or
    // gapValue — used purely as a tiebreak (sortByCapabilityPriority)
    // among candidates already equally fit on required capabilities. A
    // role with no optional capabilities (Test Runner, Reviewer) gets an empty
    // map, never a crash — the tiebreak below treats a missing entry as
    // "no optional signal for this model", which ranks equal to every
    // other model with no entry (see sortByCapabilityPriority).
    optionalEvaluationsByRole[role] = optional.length ? computeRoleEvaluations(registry, roleModels, role, optional) : new Map();
    roleDefinitions.push({
      role, better: "max",
      // A model with real evidence on every REQUIRED capability competes on its
      // real requiredRoleFit (capabilityPercentile/gapValue). A model with real
      // values for only SOME required capabilities (S20) competes on those with
      // an explicit incomplete-evidence penalty (role-demand.js), so it never
      // outranks an equally scored fully-measured model. A model with NONE of the
      // required signals has no evaluation and stays out (null, filtered by
      // rankBy/rankEligible). Optional evidence never appears here at all.
      compute: (m) => {
        const evaluation = evaluations.get(modelKey(m));
        if (!evaluation) return null;
        const incompleteInfo = incomplete.get(modelKey(m));
        if (!allowIncomplete && incompleteInfo) return null;
        const penalty = incompleteInfo?.penalty ?? 0;
        return evaluation.capabilityPercentile - penalty;
      }
    });
  }
  return { roleDefinitions, evaluationsByRole, optionalEvaluationsByRole, gapValueByRole, incompleteByRole, evidenceGapByRole };
}

// modelName/candidateKey/accessMode/evidenceStatus/lineageKey/generation/
// lifecycle/resourceCost are real fields from a Recommendation Pool
// candidate (model-candidate-catalog.js) — passed through when present,
// never fabricated. A caller still passing raw scoreAvailableModels()
// output (no candidate-catalog join) simply gets null for all of them;
// this file never imports model-candidate-catalog.js itself, it just
// forwards whatever real identity fields the input model already
// carries, keeping the dependency one-directional.
function toTeamModel(model, available, registry = null) {
  const base = {
    adapterId: model.adapterId, modelId: model.modelId, displayName: model.displayName, available,
    modelName: model.modelName ?? null, candidateKey: model.candidateKey ?? null,
    accessMode: model.accessMode ?? null, evidenceStatus: model.evidenceStatus ?? null,
    lineageKey: model.lineageKey ?? null, generation: model.generation ?? null, lifecycle: model.lifecycle ?? null,
    resourceCost: model.resourceCost ?? null,
    ...(model.costPerTask != null ? { costPerTask: model.costPerTask, costPerTaskVariant: model.costPerTaskVariant ?? null } : {})
  };
  return withCorroboration(base, registry);
}

function rankBy(models, compute, better) {
  return models
    .map((model) => ({ model, value: compute(model) }))
    .filter((entry) => entry.value != null)
    .sort((a, b) => (better === "max" ? b.value - a.value : a.value - b.value));
}

function rankEligible(models, eligibility, compute, better) {
  return rankBy(models.filter((m) => eligibility[m.adapterId]?.ok === true), compute, better);
}

/**
 * Prefer broad evidence at similar strength, not over a decisively stronger
 * provisional candidate. Compare penalized absolute gaps (not pool percentiles)
 * using the role's existing near-equivalence band. S20 penalties remain applied
 * before this gate; candidates with no required evidence remain excluded.
 */
function preferComparableCandidates(ranked, roleEvaluations, role, providerCapacity = null) {
  if (!roleEvaluations || !ranked.length) return { pool: ranked, usedProvisionalFallback: false };
  // S31: light roles (Explorer, Test Runner) do not reward benchmark breadth over
  // role fit and cost. Thin-but-real evidence stays in the pool; the absolute
  // light floor and the cost-weighted trade-off decide.
  if (isLightRole(role)) return { pool: ranked, usedProvisionalFallback: ranked.every((entry) => roleEvaluations.get(modelKey(entry.model))?.isProvisional) };
  // S1: only a candidate with a real absolute fit is comparable; a null fit never displaces a real one.
  const comparable = ranked.filter((entry) => entry.gapValue != null
    && (entry.measuredQuality || !roleEvaluations.get(modelKey(entry.model))?.isProvisional));
  if (!comparable.length) return { pool: ranked, usedProvisionalFallback: true };
  const bestComparable = Math.max(...comparable.map(entry => entry.gapValue ?? -Infinity));
  const pool = ranked.filter(entry => comparable.includes(entry)
    || (entry.gapValue != null && Number.isFinite(bestComparable)
      && entry.gapValue - bestComparable > Math.abs(entry.gapValue) * nearEquivalenceBandFor(role)));
  // S23: comparable evidence on a provider already below the quota reserve must not
  // hide thin-evidence peers on a provider above it; the reserve step decides later.
  const belowReserve = entry => quotaPressure(providerCapacity?.[entry.model.adapterId]).belowReserve;
  if (!comparable.some(belowReserve)) return { pool, usedProvisionalFallback: false };
  const spare = ranked.filter(entry => !pool.includes(entry) && providerCapacity?.[entry.model.adapterId] && !belowReserve(entry));
  return { pool: spare.length ? ranked.filter(entry => pool.includes(entry) || spare.includes(entry)) : pool, usedProvisionalFallback: false };
}

// Apply quality before public comparability, floors, cost ordering and fallback
// construction so no later path can resurrect a measured below-floor model.
function withMeasuredQuality(ranked, telemetry, role, models, eligibility, floor) {
  const measured = telemetry?.roles?.[role];
  if (![...(measured?.values() ?? [])].some(data => data.resultRuns >= MIN_ROLE_RUNS)) return ranked;
  const qualityFor = model => {
    const data = measured.get(`${model.adapterId}::${model.modelId}`);
    return data?.resultRuns >= MIN_ROLE_RUNS && Number.isFinite(data.successRate)
      && data.successRate >= 0 && data.successRate <= 1 ? data : null;
  };
  const entries = [...ranked];
  for (const model of models) {
    if (eligibility[model.adapterId]?.ok && qualityFor(model)
        && !entries.some(entry => modelKey(entry.model) === modelKey(model))) entries.push({ model });
  }
  return entries.map(entry => {
    const quality = qualityFor(entry.model);
    return quality ? { ...entry, measuredQuality: quality, gapValue: quality.successRate, value: quality.successRate } : entry;
  }).filter(entry => !entry.measuredQuality || entry.measuredQuality.successRate >= floor)
    .sort((a, b) => b.value - a.value);
}

/**
 * Attaches each ranked entry's REAL, scale-normalized gap value (see
 * capability-scoring.js's computeRoleGapValue) — a separate number from
 * `.value` (the percentile compute() already produced), used only for
 * near-equivalence-band/capability-floor magnitude comparisons (see
 * capabilityPool/adequateCandidates/leaderAdvantage). `gapValueByModel`
 * being undefined leaves entries unchanged — defensive, no current
 * caller passes one without it.
 */
function attachGapValues(ranked, gapValueByModel, incompleteByModel = null) {
  if (!gapValueByModel) return ranked;
  return ranked.map((entry) => {
    const info = incompleteByModel?.get(modelKey(entry.model));
    // F5: a candidate scored on incomplete evidence says so (additive; absent for fully evidenced candidates).
    return { ...entry, gapValue: gapValueByModel.get(modelKey(entry.model)) ?? null,
      ...(info ? { evidenceCoverage: { present: info.present, missing: info.missing, imputed: info.imputed === true, penalty: info.penalty, signals: info.signals ?? {} } } : {}) };
  });
}


// Portfolio-level concentration limits — applied to BOTH teams while
// assigning roles, not just a per-role decision. Six independent
// per-role winners don't form a team: without these, the same one or two
// real models/providers can end up covering every technical role, which
// is a monoculture risk (a single outage or rate-limit takes out the
// whole portfolio) even when each individual pick was locally correct.
const MAX_TECHNICAL_ROLES_PER_PROVIDER = 3;
export const TECHNICAL_ROLES = rolesWhere("technical");

function modelKey(model) {
  return `${model.adapterId}::${model.modelId}`;
}

// Real, enumerable reasoning-effort/execution-mode tokens providers append
// to a model id (low/medium/high/xhigh/max/none/fast/thinking) — not part
// of the model's real identity, just how hard/fast it's asked to think.
// Confirmed empirically against Cursor's real ~220-model catalog (a single
// provider surfacing the same underlying model — e.g. Claude Opus 5 or
// Claude Fable 5.1 — under many ids like "claude-opus-5-low",
// "claude-opus-5-thinking-high", etc.) that MAX_ROLES_PER_MODEL's identity
// key (modelKey, exact adapterId::modelId) does NOT recognize these as the
// same underlying model, so two different reasoning-tier variants of the
// identical model could each separately reach the per-model role cap —
// real evasion of a real limit, verified by reading passesConcentration's
// own modelKey usage, not assumed.
//
// This does NOT mean AA scores them identically — live-tested against
// real Artificial Analysis data, each reasoning-tier variant matches its
// OWN distinct real AA benchmark entry (AA genuinely measures different
// effort settings separately), so RANKING must keep using the exact
// modelKey (capability evaluation, gapValue, confidence — all still keyed
// by modelKey below). Only CONCENTRATION/diversity accounting should
// collapse same-family variants — that's what familyKey is for, used
// exclusively in passesConcentration, the modelUsage tracking Map, and
// the diversity tiebreak in both team-builders' sort functions.
//
// Family grouping is also deliberately cross-adapter (no adapterId in the
// key): the same real model reachable via two access paths (e.g. Claude
// Fable 5.1 through the Claude subscription and through Cursor) is still
// one real model for concentration purposes — per-adapter monoculture
// risk is already covered separately by MAX_TECHNICAL_ROLES_PER_PROVIDER,
// which stays keyed by adapterId alone, unaffected by this change.
//
// The whitelist is intentionally narrow and never strips a token outside
// it — "mini"/"nano"/"sol"/"luna"/"terra"/"astra" etc. are real, distinct
// models or product lines, not effort settings, and must never be
// collapsed into the same family.
const CONCENTRATION_SUFFIX_TOKENS = new Set(["low", "medium", "high", "xhigh", "max", "none", "fast", "thinking"]);

function canonicalModelFamily(modelId) {
  const tokens = String(modelId ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").split("-").filter(Boolean);
  while (tokens.length > 1 && CONCENTRATION_SUFFIX_TOKENS.has(tokens[tokens.length - 1])) tokens.pop();
  return tokens.join("-");
}

function familyKey(model) {
  return canonicalModelFamily(model.modelId);
}

// F7: the identity the "roles per model" cap counts. familyKey stays the identity of every other use (evidence and aptitude keep
// their exact ids); capKey additionally treats a dated id and its undated base as one model, but ONLY when the catalog of the same
// adapter holds both forms (see model-identity-equivalence.js; an ambiguous alias fails closed into one bucket). With no such
// pair in the pool capKey equals familyKey, so an unaffected pool selects exactly as before. The resolver is scoped to one team
// build (like the active role catalog) because the cap is counted in dozens of helpers that only receive models, never the
// catalog; outside a build capKey is familyKey.
let activeCapResolver = null;
function withCapScope(models, fn) {
  const previous = activeCapResolver;
  activeCapResolver = createCapResolver(Array.isArray(models) ? models : [], { familyOf: familyKey });
  try { return fn(); } finally { activeCapResolver = previous; }
}
function capKey(model) {
  return activeCapResolver ? activeCapResolver.keyOf(model) : familyKey(model);
}
/** The cap identity (capKey) of a model against a given catalog, for callers outside a team build (the default preset's independence labels). */
export function physicalIdentityKeyOf(models) {
  return createCapResolver(Array.isArray(models) ? models : [], { familyOf: familyKey }).keyOf;
}

/**
 * The real capability leader's advantage over the rest of a pool, as a
 * fraction of its own REAL, scale-normalized gap value (see
 * capability-scoring.js's computeRoleGapValue — never the rank-only
 * capabilityPercentile, which is scale-invariant by construction and
 * would report every non-leader as "100% behind" with Kairo's typical
 * 2-3-candidate pools). A single-candidate pool is trivially decisive
 * (Infinity): there is nothing to concentrate away from. A leader with no
 * real gap value at all is likewise treated as trivially decisive —
 * there's no real magnitude to compare.
 */
function leaderAdvantage(pool, better) {
  if (pool.length < 2) return Infinity;
  const leader = pool[0];
  if (leader.gapValue == null) return Infinity;
  const scale = Math.abs(leader.gapValue) || 1;
  let minDiff = Infinity;
  for (let i = 1; i < pool.length; i += 1) {
    if (pool[i].gapValue == null) continue;
    const diff = better === "max" ? leader.gapValue - pool[i].gapValue : pool[i].gapValue - leader.gapValue;
    minDiff = Math.min(minDiff, diff / scale);
  }
  return minDiff;
}

/** A real decisive real-capability advantage (see ROLE_NEAR_EQUIVALENCE_BAND) is allowed to break the portfolio's concentration limits — a model that dramatically outclasses every other real candidate for a role should never be sacrificed just to spread load. */
function isDecisiveLeader(pool, better, role) {
  return leaderAdvantage(pool, better) > nearEquivalenceBandFor(role);
}

/**
 * Orders roles for coordinated assignment: demanding first when balancing,
 * then fewer real alternatives first,
 * so the most-constrained roles claim their pick before a more flexible
 * role could have taken it instead. Builder is always resolved before
 * Reviewer (its prerequisite), regardless of tier/pool ordering, since Reviewer's
 * independence constraint depends on knowing Builder's chosen provider.
 */
const isBuilder = role => currentRegistry()[role]?.builder === true;
// Owner decision D1 (2026-12-07, replaces S25's Builder exception): aptitude sets the quality floor and efficiency
// chooses among the eligible candidates. The Builder uses the same volume- and pressure-adjusted trade-off weights as
// every other role, from the first launch; the floors (demandCandidates, roleDemandFloor) and the quota reserve
// (reserveCandidates) are unchanged.
const isPolicyBuilder = role => role === "Builder";
const isIndependentReview = role => currentRegistry()[role]?.independentReview === true;

// Owner decision (official-team-readiness L8): the Reviewer is the review seat independence is stated on.
const REVIEWER_ROLE = "Reviewer";

function orderRolesForAssignment(rolePools, balancing = false) {
  const demanding = role => currentRegistry()[role]?.tier === "demanding" ? 0 : isBuilder(role) ? 1 : 2;
  const ordered = [...rolePools].sort((a, b) => (balancing ? demanding(a.role) - demanding(b.role) : 0) || a.pool.length - b.pool.length);
  for (const review of ordered.filter(entry => isIndependentReview(entry.role))) {
    const reviewerIndex = ordered.indexOf(review);
    const builderIndex = ordered.findLastIndex(entry => isBuilder(entry.role));
    if (reviewerIndex < builderIndex) {
      ordered.splice(reviewerIndex, 1);
      ordered.splice(builderIndex, 0, review);
    }
  }
  return reviewerFirstAmongEqualCriticality(ordered).map((r) => r.role);
}

/**
 * Owner decision (official-team-readiness L8): a deterministic ordering rule, not a weight. Among the independent-review roles of
 * the same contextual criticality as the Reviewer (compositionCriticality, unchanged), the Reviewer claims its seat first: it moves
 * to the earliest position any of them holds, and the others keep their existing relative order. Roles of another criticality,
 * the model cap, Builder-before-review ordering and provider independence are untouched.
 */
function reviewerFirstAmongEqualCriticality(ordered) {
  const reviewer = ordered.find(entry => entry.role === REVIEWER_ROLE);
  if (!reviewer || !isIndependentReview(REVIEWER_ROLE)) return ordered;
  const criticality = compositionCriticality(ordered.map(entry => entry.role), role => ordered.find(entry => entry.role === role)?.floor);
  const peers = ordered.filter(entry => entry !== reviewer && isIndependentReview(entry.role) && criticality.get(entry.role) === criticality.get(REVIEWER_ROLE));
  const first = peers.length ? ordered.indexOf(peers[0]) : -1;
  if (first < 0 || first > ordered.indexOf(reviewer)) return ordered;
  const rest = ordered.filter(entry => entry !== reviewer);
  rest.splice(rest.indexOf(peers[0]), 0, reviewer);
  return rest;
}

/**
 * Stage 2 of buildAiTeam's per-role search: only reached when the narrow
 * near-equivalence band (Stage 1) has NO real candidate that respects the
 * portfolio's concentration limits. Before repeating the leader or
 * invoking decisive-override, search the role's FULL real eligible pool
 * (`fullRanked` — every candidate with real required-capability evidence,
 * not just the ones inside the tight band) for a genuinely adequate real
 * alternative: real requiredRoleFit gapValue still >= EFFICIENT_CAPABILITY_FLOOR
 * (0.80) of the leader's own — the SAME real floor EFFICIENT TEAM already
 * uses to mean "not near-identical, but still genuinely good enough",
 * reused here rather than inventing a second threshold — AND respects
 * concentration itself. Capability-mode only: EFFICIENT already builds
 * its pool this wide from the very first stage (see buildEfficientTeam's
 * own `adequateCandidates` call), so it never needs this widening and
 * never reaches this function (guarded by the `mode === "capability"`
 * check at both call sites below).
 */
function findWiderAlternative({ modelRoleCap, floor = null, fullRanked, leader, better, role, modelUsage, providerTechnicalUsage, reviewerBuilderAdapter, sortWithinAllowed }) {
  if (!fullRanked) return null;
  const wide = demandCandidates(fullRanked, role, floor, { fallback: false }).pool
    .filter((candidate) => passesConcentration(candidate, role, modelUsage, providerTechnicalUsage, reviewerBuilderAdapter, modelRoleCap));
  if (!wide.length) return null;
  const chosen = sortWithinAllowed(wide)[0];
  return { entry: chosen, reasonKind: "wider-search-diversity" };
}

/**
 * Assigns one role's real winner under the portfolio's concentration
 * limits. Never a benchmark or an invented diversity score — diversity is
 * purely a hard constraint on an already-adequate real candidate pool,
 * applied in this order:
 *   1. Among the narrow near-equivalence band (`pool`), any real
 *      candidate that keeps every concentration limit intact competes;
 *      `sortWithinAllowed` picks among those (each team's own real
 *      priority order — see buildAiTeam/buildEfficientTeam). This is the
 *      common case — most roles have a clear leader with no real
 *      near-equivalent competitor at all.
 *   2. If NO candidate in that narrow band respects every limit
 *      (capability mode only — see findWiderAlternative), widen the
 *      search to the role's FULL real eligible pool at
 *      EFFICIENT_CAPABILITY_FLOOR (0.80) — genuinely adequate, even if
 *      not near-equivalent — and use the best real, concentration-safe
 *      candidate there instead. A portfolio limit must never force an
 *      incapable model in, or silently exceed itself, while a real
 *      80%+-adequate alternative sits unexamined outside the tight band.
 *   3. If even THAT wide floor-filtered pool has no real,
 *      concentration-safe candidate, a decisive real leader (see
 *      isDecisiveLeader) is kept anyway rather than handing the role to a
 *      real-but-meaningfully-worse candidate from the narrow band.
 *   4. Absolute last resort — nothing anywhere clears the floor and
 *      respects concentration, and the leader isn't decisively ahead of
 *      the narrow band either: the real leader is repeated anyway. A
 *      portfolio constraint must never force an incapable model in just
 *      to satisfy diversity for its own sake.
 * @param {object} params
 * @param {string} params.role
 * @param {Array<{model: object, value: number}>} params.pool - already
 *   filtered to this role's near-equivalence band (capability mode) or
 *   capability-floor pool (efficient mode, already this wide — see
 *   buildEfficientTeam).
 * @param {Array<{model: object, value: number}>|undefined} params.fullRanked -
 *   the role's FULL real eligible ranking (every candidate with required-
 *   capability evidence), used only by Stage 2's widened search.
 *   Capability mode only; efficient mode never reads this.
 * @param {"max"|"min"} params.better
 * @param {Map<string, number>} params.modelUsage
 * @param {Map<string, number>} params.providerTechnicalUsage
 * @param {Set<string>|null} params.reviewerBuilderAdapter - Builders' chosen
 *   adapterId, only when assigning Reviewer; null otherwise.
 * @param {(candidates: Array<{model: object, value: number}>) => Array<{model: object, value: number}>} params.sortWithinAllowed
 * @param {"capability"|"efficient"} params.mode
 * @returns {{entry: {model: object, value: number}, reasonKind: string|null}|null}
 */
function assignOneRole({ modelRoleCap, floor = null, role, pool, fullRanked, better, modelUsage, providerTechnicalUsage, reviewerBuilderAdapter, sortWithinAllowed, mode }) {
  // Independence is a hard gate: concentration overrides must never
  // restore the Builder's provider as the Reviewer.
  if (isIndependentReview(role) && reviewerBuilderAdapter?.size > 0) {
    const independent = pool.filter(candidate => passesConcentration(candidate, role, modelUsage, providerTechnicalUsage, reviewerBuilderAdapter, modelRoleCap));
    const wider = mode === "capability" && pool.length
      ? findWiderAlternative({ modelRoleCap, floor, fullRanked, leader: pool[0], better, role, modelUsage, providerTechnicalUsage, reviewerBuilderAdapter, sortWithinAllowed })
      : null;
    if (!independent.length) return wider ?? { entry: null, reasonKind: "reviewer_independence" };
    const chosen = sortWithinAllowed(independent)[0];
    return { entry: chosen, reasonKind: chosen === pool[0] ? null : "diversity", poolSize: independent.length };
  }
  if (!pool.length) return null;
  const leader = pool[0];
  const widen = () => (mode === "capability"
    ? findWiderAlternative({ modelRoleCap, floor, fullRanked, leader, better, role, modelUsage, providerTechnicalUsage, reviewerBuilderAdapter, sortWithinAllowed })
    : null);

  if (pool.length === 1) {
    const passes = passesConcentration(leader, role, modelUsage, providerTechnicalUsage, reviewerBuilderAdapter, modelRoleCap);
    if (passes) {
      // capability mode: a lone real winner needs no explanation — this is
      // the common case (most roles have a clear leader well outside their
      // own, much narrower per-role band). efficient mode: a lone adequate
      // candidate means nothing smaller cleared the capability floor —
      // worth saying.
      return { entry: leader, reasonKind: mode === "efficient" ? "only-adequate-floor" : null };
    }
    const wide = widen();
    if (wide) return wide;
    if (mode === "capability" && isDecisiveLeader(pool, better, role)) return { entry: leader, reasonKind: "decisive-override" };
    return { entry: leader, reasonKind: "only-adequate-concentration" };
  }

  const allowed = pool.filter((candidate) => passesConcentration(candidate, role, modelUsage, providerTechnicalUsage, reviewerBuilderAdapter, modelRoleCap));
  if (allowed.length) {
    // The real capability leader doesn't even hit a concentration limit
    // here (or a real near-equivalent alternative already does) — let the
    // narrow band compete normally (CAPABILITY's own diversity priority,
    // or EFFICIENT's real cost/duration/price/throughput chain), with no
    // need to widen the search at all.
    const chosen = sortWithinAllowed(allowed)[0];
    return { entry: chosen, reasonKind: chosen === leader ? null : "diversity", poolSize: allowed.length };
  }

  const wide = widen();
  if (wide) return wide;
  if (mode === "capability" && isDecisiveLeader(pool, better, role)) {
    // The leader IS blocked by concentration, and even the wide,
    // floor-filtered search (Stage 2) found no real concentration-safe
    // alternative — but its real capability advantage over the narrow
    // band is decisive (> this role's own near-equivalence band, see
    // ROLE_NEAR_EQUIVALENCE_BAND), so it's kept over handing the role to
    // a real-but-meaningfully-worse narrow-band candidate.
    return { entry: leader, reasonKind: "decisive-override" };
  }
  return { entry: leader, reasonKind: "only-adequate-concentration" };
}

/**
 * The concentration limit that blocks a candidate for a role, or null when
 * none does. Check order is the same as the original boolean gate:
 * model family cap, provider technical cap, Builder/Reviewer independence.
 * @returns {"model_cap"|"provider_cap"|"reviewer_independence"|null}
 */
function concentrationBlockCause(candidate, role, modelUsage, providerTechnicalUsage, reviewerBuilderAdapter, modelRoleCap) {
  const key = capKey(candidate.model);
  if ((modelUsage.get(key) ?? 0) >= modelRoleCap) return "model_cap";
  if (TECHNICAL_ROLES.includes(role) && (providerTechnicalUsage.get(candidate.model.adapterId) ?? 0) >= MAX_TECHNICAL_ROLES_PER_PROVIDER) return "provider_cap";
  if (isIndependentReview(role) && reviewerBuilderAdapter?.size > 0 && reviewerBuilderAdapter.has(candidate.model.adapterId)) return "reviewer_independence";
  return null;
}

function passesConcentration(candidate, role, modelUsage, providerTechnicalUsage, reviewerBuilderAdapter, modelRoleCap) {
  return concentrationBlockCause(candidate, role, modelUsage, providerTechnicalUsage, reviewerBuilderAdapter, modelRoleCap) === null;
}

/**
 * Small JSON-serializable audit record of what a role's selection evaluated:
 * every candidate of the role's ranked list, whether it sat in the narrow
 * band/floor pool, and which concentration limit (if any) blocked it given the
 * state BEFORE this role was assigned. Pure evidence; never feeds back into
 * selection.
 */
function coverageMap(candidates) {
  const rows = candidates.filter(candidate => candidate.evidenceCoverage)
    .map(candidate => [candidate.model.candidateKey ?? `${candidate.model.adapterId}::${candidate.model.modelId}`, candidate.evidenceCoverage]);
  return rows.length ? { evidenceCoverage: Object.fromEntries(rows) } : null;
}

function buildSelectionEvidence({ modelRoleCap, capOf = null, result, ranked, outsideBand = [], pool, role, modelUsage, providerTechnicalUsage, reviewerBuilderAdapter, volumes = null, excluded = null, selected = null }) {
  const inPool = new Set(pool.map((candidate) => modelKey(candidate.model)));
  const outsideKeys = new Set(outsideBand.map((candidate) => modelKey(candidate.model)));
  return {
    // Preserve the pre-S43 receipt shape when its effective cap is unchanged.
    ...(modelRoleCap !== 2 ? { modelRoleCap } : {}),
    ...(result.classReason ? { classReason: result.classReason } : {}),
    ...(result.capReason ? { capReason: result.capReason } : {}),
    volumeWeight: roleWorkVolume(role, volumes),
    totalVolume: result.totalVolume,
    providerVolumeBefore: result.providerVolumeBefore,
    reserveReason: result.reserveReason ?? null,
    reasonKind: result.reasonKind ?? null,
    poolSize: result.poolSize ?? null,
    // F5: candidates scored on incomplete evidence, by candidateKey (present, missing, imputed signals and the S20 penalty).
    // A separate map, so the shape of every `evaluated` row stays as it was; absent when every candidate is fully evidenced.
    ...(coverageMap([...ranked, ...outsideBand]) ?? {}),
    // Review correction (2026-12-07): the quota-adjusted cost the Builder reason claims, by candidateKey (a separate map, so
    // every `evaluated` row keeps its shape). Builder only, where the reason reports it.
    ...(isPolicyBuilder(role) ? { quotaAdjustedCost: Object.fromEntries([...ranked, ...outsideBand].map(candidate => [
      candidate.model.candidateKey ?? `${candidate.model.adapterId}::${candidate.model.modelId}`,
      Number.isFinite(candidate.quotaCostBase ?? candidate.quotaCostWeight) ? candidate.quotaCostBase ?? candidate.quotaCostWeight : null])) } : {}),
    evaluated: [...ranked, ...outsideBand].map((candidate) => ({
      candidateKey: candidate.model.candidateKey ?? `${candidate.model.adapterId}::${candidate.model.modelId}`,
      adapterId: candidate.model.adapterId,
      modelId: candidate.model.modelId,
      gapValue: candidate.gapValue ?? null,
      volumeWeight: roleWorkVolume(role, volumes),
      pressureShift: candidate.quotaPolicy?.pressure ?? 0,
      tradeoffWeights: roleTradeoffWeights(role, result.projectDemand, candidate.quotaPolicy?.pressure ?? 0, volumes),
      reserve: candidate.quotaPolicy?.reserve ?? false,
      ...(candidate.model.costPerTask != null ? {
        costPerTask: candidate.model.costPerTask, costPerTaskVariant: candidate.model.costPerTaskVariant ?? null,
        costSource: candidate.costSource ?? "aa-cost-per-task", costScale: candidate.costScale ?? null
      } : {}),
      inBand: inPool.has(modelKey(candidate.model)),
      // F7: the cap bucket this candidate is counted in, reported only when it differs from its own family (a merged dated/undated id).
      ...(capKey(candidate.model) !== familyKey(candidate.model) ? { capIdentity: capKey(candidate.model) } : {}),
      // The selected resource of a repaired seat is the seat's own holder, never blocked from it.
      blockedBy: excluded?.has(modelKey(candidate.model)) ? "evidence_gap"
        : selected && modelKey(candidate.model) === modelKey(selected) ? null
        : outsideKeys.has(modelKey(candidate.model)) ? "outside_band" : concentrationBlockCause(candidate, role, modelUsage, providerTechnicalUsage, reviewerBuilderAdapter, capOf ? capOf(candidate) : modelRoleCap),
      // S3: a candidate removed by the evidence guard names the capability it lacks; the original cohort stays listed.
      ...(excluded?.has(modelKey(candidate.model)) ? { evidenceGap: { capability: excluded.get(modelKey(candidate.model)).capability, reason: excluded.get(modelKey(candidate.model)).reason } } : {})
    }))
  };
}

/**
 * Runs the coordinated portfolio assignment across every role's pool,
 * tracking model/provider usage as it goes so later roles see the real
 * concentration state left by earlier ones. Shared by buildAiTeam and
 * buildEfficientTeam — they differ only in how each role's pool is built
 * and how candidates are ordered within it (`makeSorter`).
 * @param {Array<{role: string, better: string, pool: Array<{model: object, value: number}>, fullRanked?: Array<{model: object, value: number}>}>} rolePools -
 *   `fullRanked` (buildAiTeam only — see assignOneRole's Stage 2) is the
 *   role's full real eligible ranking, used only when `pool` (the narrow
 *   near-equivalence band) has no concentration-safe candidate.
 * @param {(role: string, modelUsage: Map<string, number>, providerTechnicalUsage: Map<string, number>) => (candidates: Array<{model: object, value: number}>) => Array<{model: object, value: number}>} makeSorter -
 *   receives the SAME live Map instances this function mutates as it
 *   assigns roles, so a role's sort always sees the real concentration
 *   state left by every role assigned before it.
 * @param {"capability"|"efficient"} mode
 */
// Internal counterfactual only: preserves the existing cost-only explanation
// when band/reuse selection leaves a seat unchanged. Never used for execution.
const COST_ONLY_EXPLANATION = Symbol("cost-only-explanation");

// Historical cost-only safeguard, used solely by the explanation reference.
function costOnlyCandidates(pool) {
  return pool.filter(entry => {
    const peers = pool.filter(peer => peer.model.adapterId === entry.model.adapterId && Number.isFinite(peer.quotaCostWeight));
    const maximum = Math.max(...peers.map(peer => peer.quotaCostWeight));
    return entry.quotaCostWeight !== maximum || !peers.some(peer => peer.quotaCostWeight < maximum);
  });
}

function withStableSelectionReasons(team, reference, models) {
  const tiers = providerPriceTiers(models);
  return team.map(entry => {
    if (entry.standard) return entry;
    const previous = reference.find(peer => peer.role === entry.role);
    if (!previous || !entry.primary?.available) return entry;
    const key = model => model && `${model.adapterId}/${model.modelId}`;
    if (entry.selection?.reasonKind === "evidence-gap-repair" || entry.selection?.reasonKind === "cap-repair") return entry;
    if (key(previous.primary) === key(entry.primary)) {
      const selection = entry.selection ? { ...entry.selection } : null;
      if (selection) for (const field of ["classReason", "capReason", "reserveReason", "reasonKind"]) {
        delete selection[field];
        if (previous.selection && Object.hasOwn(previous.selection, field)) selection[field] = previous.selection[field];
      }
      return { ...entry, reason: previous.reason, ...(selection ? { selection } : {}) };
    }
    if (entry.selection?.reasonKind === "builder-light-exchange" || entry.selection?.reasonKind === "evidence-gap-repair" || entry.selection?.reasonKind === "cap-repair") return entry;
    if (tiers.get(key(entry.primary)) !== roleTier(entry.role)
      || tiers.get(key(previous.primary)) === roleTier(entry.role)) return entry;
    const bandReason = `Role price band preference: ${roleTier(entry.role)}.`;
    return { ...entry, reason: `${entry.reason ?? ""} ${bandReason}`.trim(),
      selection: { ...entry.selection, bandReason } };
  });
}

// Shared availability order for formation and post-assignment exchanges.
function availableQuotaCandidates(entries) {
  const usable = entries.filter(entry => !entry.quotaExhausted);
  const available = usable.length ? usable : entries;
  const healthy = available.filter(entry => entry.knownHealthyQuota);
  return healthy.length ? healthy : available;
}

// Reserve never broadens the qualified pool or relaxes Reviewer independence.
function reserveCandidates(allPool, role = null, tiers = null) {
  const pressured = allPool.filter(entry => entry.quotaPolicy?.reserve);
  if (!pressured.length) return { pool: allPool, active: false, reason: null };
  const headroom = allPool.filter(entry => !entry.quotaPolicy?.reserve && entry.knownHealthyQuota);
  if (headroom.length) return { pool: headroom, active: true,
    reason: "Quota reserve: moved to a qualified provider with headroom." };
  // No provider is on pace, but one may still sit above the 10% reserve while another is already
  // inside it: spend the provider that can still afford it before the depleted one.
  const above = allPool.filter(entry => entry.quotaPolicy?.reserve && !entry.quotaPolicy.belowReserve && !entry.quotaExhausted);
  const moved = above.length > 0 && above.length < allPool.length && allPool.some(entry => entry.quotaPolicy?.belowReserve);
  let pool = moved ? above : allPool;
  if (roleTier(role) === "demanding" && tiers) {
    // Pressure downshifts demanding work one band before comparing costs.
    const kept = new Set(pool.filter(entry => !entry.quotaPolicy?.reserve));
    for (const provider of new Set(pool.filter(entry => entry.quotaPolicy?.reserve).map(entry => entry.model.adapterId))) {
      const members = pool.filter(entry => entry.model.adapterId === provider);
      const lower = members.filter(entry => tiers.get(`${entry.model.adapterId}/${entry.model.modelId}`) !== "demanding");
      for (const entry of rolePriceCandidates(lower.length ? lower : members, role, tiers)) kept.add(entry);
    }
    pool = pool.filter(entry => kept.has(entry));
  }
  const minimums = new Map();
  for (const entry of pool.filter(entry => entry.quotaPolicy?.reserve)) {
    const id = entry.model.adapterId;
    minimums.set(id, Math.min(minimums.get(id) ?? Infinity, entry.quotaCostWeight));
  }
  const cheaper = pool.some(entry => entry.quotaPolicy?.reserve && entry.quotaCostWeight > minimums.get(entry.model.adapterId));
  const downshift = cheaper ? (roleTier(role) === "demanding" && tiers
    ? "downshifted to the nearest qualified lower band within the provider, then compared cost inside that band."
    : "downshifted to the cheapest qualified model within the provider.")
    : "no qualified cheaper model exists; kept the assignment.";
  return { pool: pool.filter(entry => !entry.quotaPolicy?.reserve
      || entry.quotaCostWeight === minimums.get(entry.model.adapterId)), active: true,
    reason: `Quota reserve: ${moved ? "moved to a qualified provider above the 10% reserve; " : ""}${downshift}` };
}

// D1: the Builder choice states the efficiency rationale (quality floor met, then the lowest quota-adjusted cost per
// accepted task among the eligible candidates), its evidence, the quota pressure and every discarded alternative.
function builderChoiceExplanation(entry) {
  const evaluated = entry.selection?.evaluated ?? [];
  const chosen = evaluated.find(row => row.modelId === entry.primary?.modelId && row.adapterId === entry.primary?.adapterId);
  if (!chosen) return null;
  const quality = row => row.gapValue == null ? "unmeasured" : row.gapValue.toFixed(3);
  // The reason reports the quota-adjusted cost it ranks on, then the per-task cost when one is reported.
  const adjusted = row => {
    const value = entry.selection?.quotaAdjustedCost?.[row.candidateKey];
    return Number.isFinite(value) ? `quota-adjusted cost ${Number(value.toPrecision(3))}` : "quota-adjusted cost unknown";
  };
  const cost = row => `${adjusted(row)}, ${row.costPerTask == null ? "per-task cost unreported" : `${row.costPerTask} per task`}`;
  const discarded = evaluated.filter(row => row !== chosen).map(row => {
    const why = row.blockedBy ? `blocked by ${row.blockedBy}`
      : row.reserve ? "provider quota is in reserve" : "lower efficiency (quality/quota-adjusted cost trade-off)";
    return `${row.modelId} (quality ${quality(row)}, ${cost(row)}, ${why})`;
  });
  const weights = chosen.tradeoffWeights;
  return `Builder choice: evidence-based quality ${quality(chosen)} meets the role quality floor; among the eligible candidates it has the best efficiency, the role trade-off of quality and quota-adjusted cost (${cost(chosen)}${weights ? `; capability weight ${weights.capability.toFixed(2)}, cost weight ${weights.cost.toFixed(2)}` : ""}); quota pressure shift ${(chosen.pressureShift ?? 0).toFixed(2)} moves the weights toward cost, never below the floor.${discarded.length ? ` Discarded alternatives: ${discarded.join("; ")}.` : ""}`;
}

function withPolicyReasons(entries, volumes = null) {
  return entries.map(entry => {
    const selected = entry.selection?.evaluated.find(row => row.modelId === entry.primary?.modelId && row.adapterId === entry.primary?.adapterId);
    const weights = selected?.tradeoffWeights;
    const policy = `Relative volume weight ${roleWorkVolume(entry.role, volumes)}; pressure shift ${(selected?.pressureShift ?? 0).toFixed(2)}${weights ? ` (effective capability weight ${weights.capability.toFixed(2)}, cost weight ${weights.cost.toFixed(2)})` : " (no assignment)"}.`;
    return { ...entry, reason: [entry.reason, policy, isPolicyBuilder(entry.role) ? builderChoiceExplanation(entry) : null, entry.selection?.reserveReason, entry.selection?.classReason, entry.selection?.capReason].filter(Boolean).join(" ") };
  });
}

// D2 (2026-12-07): the selection-time band. A demanding role is never confined to its provider's most expensive band
// (that reserved frontier models by tier): its eligibility is the floors, capability rules, generation and entitlement,
// and its choice is the role trade-off utility. Standard and light roles keep their band preference (it already steers
// them away from the provider's priciest model). The band itself stays for the reserve downshift, repair tie-breaks and reports.
// D1: for a demanding role the band is only a preference among near-equivalents. The role's trade-off utility is scored once,
// across the whole eligible pool; the near-ties are the winners plus every candidate within the role's near-equivalence band of
// a winner on both quality (fit) and quota-adjusted cost. The band breaks those individual near-ties only (the band near-ties win);
// it never admits a band member that is not itself a near-tie (H2, 2026-12-07: re-scoring the smaller band pool alone could
// seat a pricier band model that is not cost-equivalent to the winner).
const selectionBandCandidates = (pool, role, tiers, weigh = null) => {
  const band = rolePriceCandidates(pool, role, tiers);
  if (roleTier(role) !== "demanding" || !weigh || !band.length || band.length === pool.length) return band;
  const scored = pool.map(entry => ({ ...entry, tradeoffWeights: entry.tradeoffWeights ?? weigh(entry) }));
  const winners = bestTradeoffCandidates(scored, scored[0].tradeoffWeights);
  const tolerance = nearEquivalenceBandFor(role);
  const nearEquivalent = (member, winner) => modelKey(member.model) === modelKey(winner.model)
    || ((winner.gapValue ?? 0) - (member.gapValue ?? 0) <= Math.abs(winner.gapValue ?? 0) * tolerance
      && Number.isFinite(member.quotaCostWeight) && Number.isFinite(winner.quotaCostWeight)
      && member.quotaCostWeight - winner.quotaCostWeight <= Math.abs(winner.quotaCostWeight) * tolerance);
  const nearTies = pool.filter(member => winners.some(winner => nearEquivalent(member, winner)));
  const bandKeys = new Set(band.map(entry => modelKey(entry.model)));
  const bandTies = nearTies.filter(member => bandKeys.has(modelKey(member.model)));
  // Without a band near-tie the whole pool goes on, as before (its later gates, the class guard among them, still apply).
  return bandTies.length ? bandTies : pool;
};

// S13: classify against the complete catalog. Unpriced/single-level providers
// stay neutral; a missing preferred band spills to its nearest band, not price.
function rolePriceCandidates(pool, role, tiers) {
  const tier = roleTier(role);
  const fallback = { demanding: ["standard", "light"], standard: ["light", "demanding"], light: ["standard", "demanding"] };
  const bandOf = entry => tiers.get(`${entry.model.adapterId}/${entry.model.modelId}`);
  const neutral = pool.filter(entry => !bandOf(entry) || bandOf(entry) === "any");
  for (const band of [tier, ...(fallback[tier] ?? [])]) {
    const members = pool.filter(entry => bandOf(entry) === band);
    if (members.length) return pool.filter(entry => members.includes(entry) || neutral.includes(entry));
  }
  return pool;
}

function nonExhaustedWhenAvailable(candidates) {
  const usable = candidates.filter(candidate => !candidate.quotaExhausted);
  return usable.length ? usable : candidates;
}

// A weekly window can be below reserve even when another window controls pacing.
const underReservePressure = entry => entry.quotaPolicy?.reserve || (entry.quotaPolicy?.belowReserve && !entry.quotaExhausted);

function sharedBuilderProvider(rolePools, providerCapacity, qualifiedByRole, allowSingleReservation) {
  const builders = rolePools.filter(entry => isBuilder(entry.role));
  const reviews = rolePools.filter(entry => isIndependentReview(entry.role));
  if (!builders.length || !reviews.length) return null;
  const single = builders.length === 1;
  if (single && !allowSingleReservation) return null;
  const candidates = entry => qualifiedByRole.get(entry.role);
  const providers = new Set(rolePools.flatMap(entry => candidates(entry).map(row => row.model.adapterId)));
  if (providers.size !== 2) return null; // Preserve S12's single-provider block.
  const qualified = builders.map(candidates);
  if (single) {
    if (!qualified[0].some(underReservePressure)) return null;
    qualified[0] = nonExhaustedWhenAvailable(qualified[0]);
  }
  const builderProviders = new Set(qualified.flatMap(pool => pool.map(entry => entry.model.adapterId)));
  // No reservation is needed when Builders already leave an unused provider.
  if ([...providers].some(id => !builderProviders.has(id))) return null;
  const common = [...providers].filter(id => qualified.every(pool => pool.some(entry => entry.model.adapterId === id))
    && reviews.every(entry => (single ? nonExhaustedWhenAvailable(candidates(entry)) : candidates(entry))
      .some(row => row.model.adapterId !== id)));
  // When both topologies work, leave a single Builder to normal quota and cost selection.
  if (single && common.length !== 1) return null;
  const shares = providerTargetShares(common, providerCapacity);
  return common.sort((a, b) => (shares.get(b) ?? 0) - (shares.get(a) ?? 0) || a.localeCompare(b))[0] ?? null;
}

function demandingClassCandidates(pool, eligibleModels, role, floor) {
  if (currentRegistry()[role]?.tier !== "demanding") return pool;
  const indexed = eligibleModels.filter(model => Number.isFinite(model.intelligenceIndex))
    .sort((a, b) => a.intelligenceIndex - b.intelligenceIndex);
  const bottomCount = Math.floor(indexed.length / 3);
  if (!bottomCount) return pool;
  const cutoff = indexed[bottomCount - 1].intelligenceIndex;
  const floorQualified = demandCandidates(pool, role, floor, { fallback: false }).pool;
  const usable = floorQualified.filter(entry => !entry.quotaExhausted);
  const available = usable.length ? usable : floorQualified;
  const healthy = available.filter(entry => entry.knownHealthyQuota);
  const qualified = healthy.length ? healthy : available;
  const qualifiedKeys = new Set(qualified.map(entry => modelKey(entry.model)));
  return pool.filter(entry => !qualifiedKeys.has(modelKey(entry.model))
    || !Number.isFinite(entry.model.intelligenceIndex)
    || entry.model.intelligenceIndex > cutoff
    || !qualified.some(peer => peer.model.intelligenceIndex > entry.model.intelligenceIndex));
}

/** An explicit security-critical requirement: the verified project assessment rates a Security Reviewer category (actions and security, money, personal data) at the critical level 5. */
const SECURITY_CRITICAL_CATEGORIES = Object.freeze(["actionsAndSecurity", "money", "personalData"]);
function securityCriticalRequired(projectDemand) {
  const levels = projectDemand?.assessment?.levels;
  return SECURITY_CRITICAL_CATEGORIES.some(name => Number.isInteger(levels?.[name]) && levels[name] >= 5);
}
/**
 * Whether step b of the ladder (a different model of the Builder's provider) may seat this review role. An explicit security-critical
 * requirement keeps the cross-provider hard gate only for the role that carries the security risk itself (the registry's `implicitRisks`,
 * the Security Reviewer); the Reviewer and the Quality Lead keep the same-provider alternative even then (owner policy 2026-12-07).
 */
export const sameProviderAllowedFor = (role, projectDemand) => !(securityCriticalRequired(projectDemand) && implicitRoleRisks(role).includes("security"));

/** A floor-qualified cross-provider alternative may bypass near-equivalence, never provider independence (step a of the ladder). */
function independenceLadder(role, viable, floor, builderAdapters) {
  const score = roleFitScore;
  // No other provider present at all is an availability block, not a quality shortfall: step a has nothing to offer there.
  if (!viable.some(entry => !builderAdapters.has(entry.model.adapterId))) return null;
  const qualified = viable.filter(entry => score(entry) != null && score(entry) >= floor);
  const byScore = (a, b) => score(b) - score(a);
  const other = qualified.filter(entry => !builderAdapters.has(entry.model.adapterId)).sort(byScore)[0];
  if (other) {
    return { entry: other, step: "a", reason: `${role} needs a different provider than every Builder; none was near-equivalent, so the best qualified model from another provider was used (step a: ${other.model.adapterId}, at or above the quality floor ${floor}).` };
  }
  return null;
}

/**
 * Step b of the ladder (owner decision 2026-12-07), reached only after every cross-provider route failed: a DIFFERENT model of the
 * Builder's provider, at or above the same role floor and with a free model slot. The Builder's own model is never a candidate, so no
 * agent reviews its own work. The seat is labelled `alternative` independence (same provider, different model), never provider-level
 * independence. Qualified siblings that are all at the model cap report the cap, not independence. No sibling: null (the mandatory review stays pending).
 * @returns {{entry: object, level: "alternative", reason: string}|{entry: null, capped: true}|null}
 */
function sameProviderIndependence(role, viable, floor, builderAdapters, { builderModelKeys, usage, cap, choose = null, classFilter = null }) {
  const score = roleFitScore;
  // The Builder's physical model is excluded by cap identity (capKey): an effort variant or a dated alias of it is the same model.
  const unfiltered = viable.filter(entry => score(entry) != null && score(entry) >= floor && builderAdapters.has(entry.model.adapterId)
    && !builderModelKeys.has(capKey(entry.model)));
  // The same demanding-class restriction every other seat of the role obeys: a model barred by class never seats through this path.
  const siblings = classFilter ? classFilter(unfiltered) : unfiltered;
  const withRoom = siblings.filter(entry => (usage.get(capKey(entry.model)) ?? 0) < cap);
  // The same quota-aware choice every other seat makes (reserve downshift, price band, role trade-off), among the qualified siblings with room.
  const sibling = withRoom.length ? (choose ? choose(withRoom) : withRoom.sort((a, b) => score(b) - score(a))[0]) : null;
  if (!sibling) return siblings.length ? { entry: null, capped: true } : null;
  return { entry: sibling, level: "alternative", reason: `${role} has no qualifying model from another provider, so a different model of the Builder's provider was used (step b: ${sibling.model.adapterId}/${sibling.model.modelId}, never the Builder's own model, at or above the quality floor ${floor}). Independence level: alternative (same provider, different model); not provider-level independence.` };
}

// Reserve enough model slots for remaining flexible roles. Sole-qualified roles
// may overflow and therefore must not consume another role's last alternative.
function canFitCappedRoles(pools, usage, cap) {
  const slots = new Map();
  const place = (index, seen) => {
    for (const entry of pools[index]) {
      const key = capKey(entry.model);
      if (seen.has(key)) continue;
      seen.add(key);
      const assigned = slots.get(key) ?? [];
      if (assigned.length < Math.max(0, cap - (usage.get(key) ?? 0))) {
        slots.set(key, [...assigned, index]);
        return true;
      }
      for (let i = 0; i < assigned.length; i++) {
        if (place(assigned[i], seen)) { assigned[i] = index; return true; }
      }
    }
    return false;
  };
  return pools.every((_, index) => place(index, new Set()));
}

/**
 * The distinct (provider, model family) pairs available to the team, so the same
 * model reached through two providers never collapses into one and raises the cap: eligible, in a configured
 * team provider (rolePools are built only from those) and inside the price band
 * of at least one active role. This count is the denominator of the equal-share
 * cap: ceil(assignable roles / available models).
 */
function availableTeamModels(rolePools) {
  const candidatesOf = entry => entry.reviewerRanked ?? entry.fullRanked ?? entry.ranked ?? entry.pool;
  const families = new Set();
  for (const entry of rolePools) {
    const members = candidatesOf(entry).map(candidate => candidate.model);
    // A stamped band is already the admitted set: count it as is, never re-band its prices.
    if (entry.banded) { for (const model of members) families.add(`${model.adapterId}::${capKey(model)}`); continue; }
    for (const model of members.filter(model => isModelCompatibleWithRole(model, entry.role))) families.add(`${model.adapterId}::${capKey(model)}`);
  }
  return families;
}

function restrictRoleBands(rolePools, roleRankings, roleBandPools, providerCapacity, registry, roleTelemetry) {
  if (!roleBandPools) return rolePools;
  return rolePools.map(pool => {
    const band = roleBandPools[pool.role];
    if (!Array.isArray(band)) return pool;
    const allowed = new Set(band.map(modelKey));
    const ranking = roleRankings.find(row => row.role === pool.role);
    const broad = ranking?.reviewerRanked ?? ranking?.ranked ?? [];
    const weighted = withQuotaCosts(broad.filter(row => allowed.has(modelKey(row.model))), providerCapacity,
      (model, key) => resolveMetric(registry, model, key), measuredRoleCosts(roleTelemetry, pool.role));
    const demand = demandCandidates(weighted, pool.role, pool.floor);
    // Evaluated-only rows: shown in the selection evidence, never assigned.
    const outsideBand = withQuotaCosts([...broad, ...(ranking?.priceExcluded ?? [])].filter(row => !allowed.has(modelKey(row.model))), providerCapacity,
      (model, key) => resolveMetric(registry, model, key), measuredRoleCosts(roleTelemetry, pool.role));
    return { ...pool, ...demand, pool: demand.pool, ranked: weighted, fullRanked: weighted, banded: true, bandKeys: allowed, outsideBand,
      reviewerRanked: isIndependentReview(pool.role) ? weighted : null, leader: weighted[0] ?? null };
  });
}

// Fallbacks and unavailable-leader primaries obey the stamped band too (S6).
function inRoleBand(rolePools, role, list) {
  const keys = rolePools.find(entry => entry.role === role)?.bandKeys;
  return keys ? list.filter(row => keys.has(modelKey(row.model))) : list;
}

/**
 * S3: the evidence gap that applies to one candidate, or null. Only a validated local role proof clears it
 * (an entry carrying owned evidence); measured telemetry or measured quality does not, and neither does an
 * acknowledgement. The public-evidence check itself is hasCapabilityEvidence, applied when the gaps are built.
 */
/**
 * The incomplete-evidence clause of a seat. A gap-repair seat was chosen because its resource holds the evidence the former
 * one lacked, so signals other sources measure are not reported missing; the clause names only what is still unmeasured.
 */
function seatIncompleteEvidence(info, result) {
  if (!info || result.reasonKind !== "evidence-gap-repair" || !info.held?.length) return info;
  const missing = info.missing.filter(capability => !info.held.includes(capability));
  if (!missing.length) return null;
  const required = info.missing.length + info.present.length;
  return { missing, present: [...info.present, ...info.held], penalty: incompleteEvidencePenalty(missing.length, required),
    signals: Object.fromEntries(Object.entries(info.signals ?? {}).filter(([capability]) => missing.includes(capability))),
    measured: (info.measured ?? []).filter(capability => missing.includes(capability)) };
}

function evidenceGapOf(rolePool, entry) {
  const gap = seatEvidenceGapOf(rolePool, entry);
  return gap?.kind === "relative" ? gap : null;
}

// The marker a seated candidate carries: relative or unmeasured. Only relative gaps drive the guard (evidenceGapOf).
function seatEvidenceGapOf(rolePool, entry) {
  if (entry.ownedEvidence) return null;
  return rolePool.evidenceGaps?.get(modelKey(entry.model)) ?? null;
}

/**
 * True when some independent-review role still to be assigned would keep no candidate on another provider, whichever of
 * `providers` the Builder ends up on. A candidate is a floor-qualified evidence candidate or, when `extraFor` names them,
 * a standard candidate of that role. One function for the evidence guard and for a standard Builder, so both decide the
 * Builder provider against the same reviewers.
 */
function laterReviewUnseatable(laterRolePools, providers, builderAdapters, extraFor = () => []) {
  return laterRolePools.filter(next => isIndependentReview(next.role)).some(next => {
    const candidates = next.reviewerRanked ?? next.fullRanked ?? next.ranked ?? next.pool ?? [];
    const qualified = [...demandCandidates(candidates, next.role, next.floor, { fallback: false }).pool, ...extraFor(next.role).map(model => ({ model }))];
    return providers.some(provider => !qualified.some(entry => entry.model.adapterId !== provider && !builderAdapters.has(entry.model.adapterId)));
  });
}

/**
 * S3 guard, assignment-aware: a candidate with an evidence gap in a primary capability leaves the role's
 * candidate lists only when another floor-qualified candidate without a gap stays feasible for this role
 * under the same rules the assignment applies next: reviewer independence from the Builder providers,
 * Builder provider unity, the frontier class restriction and the model cap. Otherwise nothing is removed
 * and a seated candidate with a gap carries the marker. Returns true when gap candidates were removed.
 */
/**
 * The gap-free, floor-qualified candidates a role could seat under reviewer independence, Builder provider unity and the
 * frontier class restriction. One derivation for the evidence guard and for the gap repair pass, so both restrict the
 * class from the same list: the gap-free one. `qualified` is already floor-qualified.
 */
function evidenceFeasibleCandidates(qualified, rolePool, role, { builderAdapters, builderProvider, eligibleModels }) {
  let feasible = qualified.filter(entry => !evidenceGapOf(rolePool, entry));
  if (isIndependentReview(role) && builderAdapters.size) feasible = feasible.filter(entry => !builderAdapters.has(entry.model.adapterId));
  if (isBuilder(role) && (builderProvider || builderAdapters.size)) {
    feasible = feasible.filter(entry => entry.model.adapterId === (builderProvider ?? [...builderAdapters][0]));
  }
  const restricted = new Set(demandingClassCandidates(feasible, eligibleModels, role, rolePool.floor).map(entry => modelKey(entry.model)));
  return feasible.filter(entry => restricted.has(modelKey(entry.model)));
}

function applyEvidenceGuard(rolePool, role, { builderAdapters, builderProvider, modelUsage, modelRoleCap, eligibleModels, laterRolePools }) {
  const lists = ["pool", "ranked", "fullRanked", "reviewerRanked"];
  const all = rolePool.reviewerRanked ?? rolePool.fullRanked ?? rolePool.ranked ?? rolePool.pool;
  if (!all?.some(entry => evidenceGapOf(rolePool, entry))) return false;
  const qualified = demandCandidates(all, role, rolePool.floor, { fallback: false }).pool;
  let feasible = evidenceFeasibleCandidates(qualified, rolePool, role, { builderAdapters, builderProvider, eligibleModels })
    .filter(entry => (modelUsage.get(capKey(entry.model)) ?? 0) < modelRoleCap);
  if (!feasible.length) return false;
  // Lookahead: a role that fixes a provider for later roles may drop gap candidates only when every independent
  // review role still to be assigned keeps a floor-qualified candidate on another provider, whichever provider the
  // remaining Builder candidates lead to. Otherwise the gap candidate stays and is seated with the marker.
  if (isBuilder(role)) {
    const providers = [...new Set(feasible.map(entry => entry.model.adapterId))];
    if (laterReviewUnseatable(laterRolePools, providers, builderAdapters)) return false;
  }
  rolePool.evidenceOriginal = all;
  rolePool.evidenceExcluded = new Map(all.filter(entry => evidenceGapOf(rolePool, entry)).map(entry => [modelKey(entry.model), evidenceGapOf(rolePool, entry)]));
  for (const key of lists) {
    if (Array.isArray(rolePool[key])) rolePool[key] = rolePool[key].filter(entry => !evidenceGapOf(rolePool, entry));
  }
  // The near-equivalence pool may have held only candidates with a gap, and the narrowed ranking may not hold the
  // feasible candidate at all (it lives only in the broad evidence ranking): rebuild from the remaining qualified ones.
  const remaining = all.filter(entry => !evidenceGapOf(rolePool, entry));
  if (!rolePool.pool?.length) rolePool.pool = demandCandidates(remaining, role, rolePool.floor, { fallback: false }).pool;
  for (const key of ["ranked", "fullRanked"]) if (Array.isArray(rolePool[key]) && !rolePool[key].length) rolePool[key] = remaining;
  return true;
}

/** The accessible models the standard team may seat: eligible providers only, inside the phase providers when a phase is planned. */
function standardContext(list, models, eligibility, phaseProviders, superseded = null) {
  if (!list) return null;
  // Slice 10: a superseded model ordinary selection excludes is never a standard-list seat either.
  const reachable = model => eligibility[model.adapterId]?.ok === true && (!phaseProviders || phaseProviders.includes(model.adapterId)) && !superseded?.has(modelKey(model));
  // `unreachableEvidence` holds the models that carry evidence but sit on a provider the team cannot use now; it only explains a fallback.
  // Unit A (S15): a superseded row is excluded by generation, not by provider access, so it never explains a fallback as unavailability.
  return { list, accessible: models.filter(reachable), unreachableEvidence: models.filter(model => !reachable(model) && !superseded?.has(modelKey(model)) && model.evidenceStatus !== "unscored"),
    gates: { generationExcluded: superseded ?? null } };
}

/** The team entry of a standard seat: marker and reason only, no fit, coverage or evidence ranking of any kind. */
function standardSeatEntry(role, result, registry, roleCapabilities) {
  const model = result.entry.model;
  return {
    role, primary: toTeamModel(model, true, registry),
    fallback: result.standardFallback ? toTeamModel(result.standardFallback, true, registry) : null,
    reason: standardSeatReason(role, model.displayName ?? model.modelId, result.standard, result.standardCause),
    coverage: null, confidence: null, standard: result.standard,
    decisionEvidence: buildDecisionEvidence({ evaluation: null, requiredCapabilities: roleCapabilities[role]?.required ?? [], decisionType: "fallback" })
  };
}

/** Why a role the standard list covers still has no seat, keyed by role. Carried on the returned array, never serialized. */
function withStandardDiagnosis(team, diagnosis, composition = null, generationExclusions = null, unseatedCauses = null) {
  if (diagnosis && Object.keys(diagnosis).length) Object.defineProperty(team, "standardDiagnosis", { value: diagnosis, enumerable: false });
  // Unit A (S15): why each unseated role holds no seat (unseatedRoleCauses); hidden from enumeration like the diagnosis.
  if (unseatedCauses && Object.keys(unseatedCauses).length) Object.defineProperty(team, "unseatedCauses", { value: unseatedCauses, enumerable: false });
  // T38: the composition search trace of a team whose greedy pass left seats incomplete; hidden from enumeration like the diagnosis.
  if (composition) Object.defineProperty(team, "composition", { value: composition, enumerable: false });
  // Slice 10: every superseded row ordinary selection excluded (gate `generation` failed), per row with its roles; hidden like the diagnosis.
  if (generationExclusions?.length) Object.defineProperty(team, "generationExclusions", { value: generationExclusions, enumerable: false });
  return team;
}

/**
 * Generation competitiveness (see generation-competitiveness.js), built only when the caller passes `options.generationInventory`
 * (every non-denied catalog row, a view separate from the executable `models`) and at least one row has a newer generation of its own
 * lineage on its own provider, or is superseded (published lifecycle first, catalog lineage second). Otherwise it is null and nothing
 * below changes a byte. It never promotes. Slice 10 (Official Team Readiness T8): a superseded row is excluded from a role's candidates
 * (B3.1a: whatever the classification, justified_legacy included, which only recommends an exception) (`exclusions`); the stable "non-dominated first" partition still orders the
 * rest. Built before the role rankings (they read the exclusions); `ownedPathRoles` is filled once the rankings exist.
 */
function buildGenerationPolicy({ options, models, registry, roleCapabilities, roles, eligibility, providerCapacity, compatibilityCatalog }) {
  const inventory = options.generationInventory;
  if (!Array.isArray(inventory)) return null;
  const superseded = supersededRows(inventory, { successorAccessible: options.successorAccessible ?? null });
  const lineage = hasSuccessorRelations(inventory);
  if (!lineage && !superseded.size) return null;
  const scored = inventory.filter(row => row.evidenceStatus !== "unscored");
  const poolKeys = new Set(models.map(modelKey));
  const universe = [...models.filter(model => model.evidenceStatus !== "unscored"), ...scored.filter(row => !poolKeys.has(modelKey(row)))];
  // A caller registry already holds every catalog row's evidence; without one the policy builds a private registry over the
  // whole universe, so a pending successor is measured like the pool and the caller's pool is never touched.
  const signalRegistry = registry ?? ensureRegistry(universe, null);
  // The real per-benchmark, per-effort-variant measurements: comparable only on the same benchmark at the same variant.
  const measurementCache = new Map();
  const measurementsOf = (row, capability) => {
    const key = `${modelKey(row)}|${capability}`;
    if (!measurementCache.has(key)) measurementCache.set(key, benchmarkMeasurements(signalRegistry, row, capability));
    return measurementCache.get(key);
  };
  const restrictionsOf = adapterId => {
    const capacity = providerCapacity?.[adapterId];
    if (!capacity) return [];
    const exhausted = capacity.quotaRemainingPercent === 0 || capacity.quotaPaceFactor === 0;
    const status = exhausted ? "exhausted" : quotaPressure(capacity).belowReserve ? "below_reserve" : null;
    // Quota is a provider fact shared by every model of the provider: it is never attributed to one model.
    return status ? [{ code: "quota_restricted", attribution: "provider", evidence: { provider: adapterId, status, quotaRemainingPercent: capacity.quotaRemainingPercent ?? null } }] : [];
  };
  const classification = lineage ? classifyGenerations({
    inventory, pool: models, measurementsOf, restrictionsOf, familyOf: row => canonicalModelFamily(row.modelId),
    roles: roles.map(role => ({ role, required: normalizeRoleCapabilities(roleCapabilities[role] ?? []).required })),
    aptitudeOf: aptitudeLookupFromStore({ store: options.ownedEvidenceStore ?? null, accountKey: options.accountKey ?? "default", allowSynthetic: options.allowSyntheticOwnedEvidence === true })
  }) : { active: false, byRole: new Map() };
  if (!classification.active && !superseded.size) return null;
  const exclusions = generationExclusions({ superseded, classification, roles });
  return { classification, inventory, related: relatedKeys(inventory), models, eligibility, compatibilityCatalog,
    ownedPathRoles: new Set(), teamProviders: options.teamProviders ?? TEAM_PROVIDERS, exclusions };
}

/** The keys ordinary selection excludes from one role (slice 10); an empty set without a policy. */
const NO_EXCLUSION = new Set();
function generationExcludedFor(policy, role) {
  return policy?.exclusions?.byRole.get(role) ?? NO_EXCLUSION;
}

/** The superseded keys excluded from at least one role: never a standard-list seat (a list seat carries no evidence that could justify it). */
function generationExcludedAny(policy) {
  return new Set((policy?.exclusions?.records ?? []).map(record => `${record.adapterId}::${record.modelId}`));
}

/**
 * Stage 02 S3: the generation exclusion of one role for a routing path (project route, distribution pool, bootstrap), built by the same
 * policy ordinary selection uses (buildGenerationPolicy, slice 10): a superseded row is excluded; justified_legacy for the role is reported on
 * its record (`justifiedFor`, `classified`) and never keeps it. `inventory` is every catalog row the path knows (lineage, generation, lifecycle and published lifecycle
 * travel on the rows); `models` the executable candidates. `successorAccessible` is the path's proof of access to the newer generation
 * (see supersessionOf). Returns the excluded keys and one record per excluded row with its reason; empty without any superseded row.
 * @returns {{excluded: Set<string>, records: Map<string, object>}}
 */
export function roleGenerationExclusions({ role, models = [], inventory = models, registry = null, roleCapabilities = null, eligibility = {}, providerCapacity = {},
  ownedEvidenceStore = null, accountKey = "default", successorAccessible = null, teamProviders = TEAM_PROVIDERS, roleCatalog = null }) {
  return withRoleCatalog(roleCatalog, () => {
    const empty = { excluded: new Set(), records: new Map() };
    const rows = [...new Map([...(inventory ?? []), ...(models ?? [])].filter(row => row?.adapterId && row?.modelId).map(row => [modelKey(row), row])).values()];
    if (!role || !rows.length) return empty;
    const capabilities = roleCapabilities?.[role] ?? currentRegistry()[role]?.capabilities ?? { required: [] };
    const policy = buildGenerationPolicy({ options: { generationInventory: rows, ownedEvidenceStore, accountKey, successorAccessible, teamProviders },
      models: (models ?? []).filter(row => row?.adapterId && row?.modelId), registry, roleCapabilities: { [role]: capabilities }, roles: [role],
      eligibility, providerCapacity, compatibilityCatalog: rows });
    if (!policy?.exclusions) return empty;
    const excluded = generationExcludedFor(policy, role);
    const records = new Map(policy.exclusions.records.filter(record => record.roles.includes(role)).map(record => [`${record.adapterId}::${record.modelId}`, record]));
    return { excluded: new Set(excluded), records };
  });
}

/**
 * Unit A (S15): the role definitions of buildAiTeam and buildEfficientTeam, scored over each role's evaluation universe. The universe
 * of a role holds only the candidates that pass the gates ordinary selection applies before ranking: the billing gate (applied by the
 * callers before the selector, so a blocked row never reaches `models`) and the generation gate (a superseded row is out of every role
 * it is excluded from, every role for a superseded row). Normalization (percentiles and the composite
 * fallback), coverage (the S20 penalty and pool-wide absence), scarcity (the pool-aware relaxation of sparse required capabilities),
 * the F5 estimates and measurability all read that universe, so an excluded row changes no score, coverage, fallback or band of a
 * current model. Excluded rows stay listed (`generationExclusions`). The generation policy itself is built exactly as before (from
 * the pool-aware capabilities of the whole scored list), so which rows are excluded does not change. Without a generation policy
 * nothing is excluded and the definitions are byte-identical to before.
 */
function evaluateRolesOverUniverse({ options, models, aaModels, registry, effectiveRegistry, roleCapabilities, eligibility, projectDemand, providerCapacity, evidenceModels }) {
  const evidenceCapabilities = roleCapabilities;
  const catalogCapabilities = poolAwareRoleCapabilities(effectiveRegistry, aaModels, roleCapabilities, eligibility, projectDemand);
  const generationPolicy = buildGenerationPolicy({ options, models, registry, roleCapabilities: catalogCapabilities, roles: Object.keys(catalogCapabilities), eligibility, providerCapacity, compatibilityCatalog: models });
  if (!generationPolicy?.exclusions?.records?.length) {
    return { generationPolicy, roleCapabilities: catalogCapabilities, evidenceCapabilities,
      ...buildAiTeamRoleDefinitions(effectiveRegistry, aaModels, catalogCapabilities, { evidenceCapabilities, evidenceModels }) };
  }
  const outsideExcluded = (list, role) => {
    const excluded = generationExcludedFor(generationPolicy, role);
    return excluded.size ? list.filter(model => !excluded.has(modelKey(model))) : list;
  };
  const universeFor = role => outsideExcluded(aaModels, role);
  const evidenceUniverseFor = role => outsideExcluded(evidenceModels, role);
  const effectiveCapabilities = poolAwareRoleCapabilities(effectiveRegistry, aaModels, roleCapabilities, eligibility, projectDemand, universeFor);
  return { generationPolicy, roleCapabilities: effectiveCapabilities, evidenceCapabilities,
    ...buildAiTeamRoleDefinitions(effectiveRegistry, aaModels, effectiveCapabilities, { evidenceCapabilities, evidenceModels, universeFor, evidenceUniverseFor }) };
}

/** The gate that kept an inventory row out of a role's candidate list (diagnostic only: such a row can never be seated). */
function generationFilter(policy, role, row) {
  if (!policy.teamProviders.includes(row.adapterId)) return { filteredBy: "provider_not_in_team" };
  if (generationExcludedFor(policy, role).has(modelKey(row))) return { filteredBy: GENERATION_EXCLUDED, gate: GENERATION_GATE, passed: false };
  const automatic = row.entitlement === "allowed" || row.entitlement === "not_applicable";
  if (!automatic || (row.accessMode ?? "automatic") !== "automatic") return { filteredBy: "access_unverified", entitlement: row.entitlement ?? null, accessMode: row.accessMode ?? null };
  if (!policy.models.some(model => modelKey(model) === modelKey(row))) return { filteredBy: "not_in_candidate_pool" };
  if (row.evidenceStatus === "unscored") return { filteredBy: "no_public_evidence" };
  const compatibility = modelRoleCompatibility(row, role, policy.compatibilityCatalog);
  if (!compatibility.compatible) return { filteredBy: "role_class", reason: compatibility.reason };
  // A role with owned operational evidence is decided among the models holding it; every other model is outside that competition.
  return { filteredBy: policy.ownedPathRoles.has(role) ? "owned_evidence_competition" : "not_ranked" };
}

/** Additive generation evidence on the seats of a team: a status on every evaluated row, diagnostic rows for filtered models, and the partition trace. */
function withGenerationEvidence(entries, policy) {
  if (!policy) return entries;
  // The trace is judged against the FINAL team: a seat can be moved after the greedy pass (exchanges, repairs), so the usage a row saw
  // when its role was assigned is not the state the seat finally stands in.
  const held = entries.filter(entry => entry.primary?.available);
  const finalUsage = new Map();
  for (const entry of held) finalUsage.set(capKey(entry.primary), (finalUsage.get(capKey(entry.primary)) ?? 0) + 1);
  const finalBuilderAdapters = new Set(held.filter(entry => isBuilder(entry.role)).map(entry => entry.primary.adapterId));
  const finalBlock = (entry, row) => {
    if (row.blockedBy === "outside_band" || row.blockedBy === "evidence_gap") return row.blockedBy;
    if ((finalUsage.get(capKey(row)) ?? 0) >= (entry.selection.modelRoleCap ?? HARD_MODEL_ROLE_CAP)) return "model_cap";
    if (isIndependentReview(entry.role) && finalBuilderAdapters.has(row.adapterId)) return "reviewer_independence";
    return row.blockedBy === "provider_cap" ? "provider_cap" : null;
  };
  // Slice 10: the superseded rows this role excludes stay visible on its selection, gate `generation` failed, with their reason.
  const excludedOf = role => (policy.exclusions?.records ?? []).filter(record => record.roles.includes(role))
    .map(({ adapterId, modelId, gate, passed, reason, detail, supersession, statuses }) => ({ candidateKey: `${adapterId}::${modelId}`, adapterId, modelId,
      gate, passed, reason, detail, supersession, generationStatus: statuses[role] }));
  return entries.map(entry => {
    const excluded = excludedOf(entry.role);
    const map = policy.classification.byRole.get(entry.role);
    if (entry.standard || !map || !Array.isArray(entry.selection?.evaluated)) {
      return excluded.length && entry.selection ? { ...entry, selection: { ...entry.selection, generationExcluded: excluded } } : entry;
    }
    const evaluated = entry.selection.evaluated.map(row => {
      const generation = map.get(`${row.adapterId}::${row.modelId}`);
      return generation ? { ...row, generation } : row;
    });
    const shown = new Set(evaluated.map(row => `${row.adapterId}::${row.modelId}`));
    const diagnostics = policy.inventory.filter(row => policy.related.has(modelKey(row)) && !shown.has(modelKey(row)) && map.has(modelKey(row)))
      .sort((a, b) => modelKey(a).localeCompare(modelKey(b)))
      .map(row => ({ candidateKey: row.candidateKey ?? modelKey(row), adapterId: row.adapterId, modelId: row.modelId, diagnostic: true, candidate: false,
        ...generationFilter(policy, entry.role, row), generation: map.get(modelKey(row)) }));
    const held = entry.primary?.available ? map.get(`${entry.primary.adapterId}::${entry.primary.modelId}`) : null;
    let generationTrace = null;
    if (held?.status === GENERATION_STATUS.DOMINATED) {
      // Said only when the condition was actually evaluated: every non-dominated competitor of the seat was blocked (against the final team) or outside its pool.
      const checked = evaluated.filter(row => row.generation?.status !== GENERATION_STATUS.DOMINATED
        && !(row.adapterId === entry.primary.adapterId && row.modelId === entry.primary.modelId))
        .map(row => ({ candidateKey: row.candidateKey, generationStatus: row.generation?.status ?? null, inBand: row.inBand, blockedBy: finalBlock(entry, row) }));
      if (checked.length && checked.every(row => row.blockedBy != null || row.inBand === false)) {
        generationTrace = { code: "no_qualified_non_dominated", role: entry.role,
          predecessor: { adapterId: entry.primary.adapterId, modelId: entry.primary.modelId }, successor: held.successor, checked };
      }
    }
    return { ...entry, selection: { ...entry.selection, evaluated, ...(diagnostics.length ? { generationDiagnostics: diagnostics } : {}),
      ...(generationTrace ? { generationTrace } : {}), ...(excluded.length ? { generationExcluded: excluded } : {}) } };
  });
}

/** Names the verified successor on a seat held by a dominated predecessor (structured fields stay the contract). */
function withGenerationReasons(team) {
  return team.map(entry => {
    const trace = entry.selection?.generationTrace;
    if (!trace) return entry;
    return { ...entry, reason: `${entry.reason ? `${entry.reason} ` : ""}Predecessor of ${trace.successor.modelId} (dominated by that verified successor); kept only because no non-dominated candidate qualified for this seat (${trace.code}).` };
  });
}

// Soft provider target (L126): names the seat that exceeds it, the reason and every evaluated alternative with its discard reason.
const DISCARD_REASON_TEXT = {
  provider_cap: "its provider already holds the technical target",
  model_cap: "it already holds all the roles its model cap allows (never more than two)",
  reviewer_independence: "it would break Reviewer independence from the Builder's provider",
  outside_band: "it sits outside the role's price band",
  evidence_gap: "it lacks evidence in a primary capability of the role"
};
function providerCapExcessTrace(result, role, held) {
  const selectedKey = modelKey(result.entry.model);
  const provider = result.entry.model.adapterId;
  const alternatives = (result.selection.evaluated ?? [])
    .filter(candidate => `${candidate.adapterId}::${candidate.modelId}` !== selectedKey)
    .map(candidate => ({
      candidateKey: candidate.candidateKey,
      discardedBecause: candidate.blockedBy ? DISCARD_REASON_TEXT[candidate.blockedBy] ?? candidate.blockedBy
        : "it ranked below the selected candidate on the role's quality and cost trade-off, or the qualified alternatives would cost more or lower quality"
    }));
  return {
    target: MAX_TECHNICAL_ROLES_PER_PROVIDER,
    providerRolesAfter: held + 1,
    reason: `Soft provider target of ${MAX_TECHNICAL_ROLES_PER_PROVIDER} technical roles exceeded: ${provider} takes technical role ${role} as its role number ${held + 1} because the alternatives below were discarded; a seat is never moved to a costlier or weaker model only to respect the target.`,
    alternatives
  };
}

// Hard limit of roles per model (L126). The scaled cap may be lower, never higher.
export const HARD_MODEL_ROLE_CAP = 2;

// T38 (S23 composition): when the greedy pass leaves seats incomplete under the hard cap, a bounded deterministic search over whole
// compositions decides which seats stay incomplete. Objective, in lexicographic order: (a) coverage of the roles the task needs,
// weighted by contextual criticality; (b) F6: cost-sensitive (light) roles seated outside their price band, so a qualified candidate
// inside the band always precedes a higher band unless coverage needs the seat; (c) aptitude (fit regret beyond each role's
// near-equivalence band, never relative to the greedy seat, and for a light role measured against the best candidate of its own
// band, never against a model of a higher band); (d) the remaining price band misses; (e) F6: soft provider balance (technical seats
// above the provider target); (f) efficiency (list price), then the provider distribution against the capacity-derived shares; then a
// stable key. The node budget bounds the work; when it runs out the greedy composition is kept and the trace says so.
const COMPOSITION_SEARCH_NODE_BUDGET = 20000;
const COMPOSITION_TIER_WEIGHT = Object.freeze({ demanding: 3, standard: 2, light: 1 });
const COMPOSITION_RISK_WEIGHT = Object.freeze({ high: 3, medium: 2, low: 1 });
const MICRO = 1e6;
const toMicro = value => Math.round(value * MICRO);
const COMPOSITION_PRODUCER_PERMISSIONS = new Set(["scoped-write", "docs-only", "authorized-delivery"]);
const COMPOSITION_EPSILON = 1e-9;
// Diagnostic option `compositionSearchBudget` (a positive integer) lowers or raises the node budget; anything else keeps the default.
const compositionBudgetOf = options => Number.isInteger(options?.compositionSearchBudget) && options.compositionSearchBudget > 0
  ? options.compositionSearchBudget : COMPOSITION_SEARCH_NODE_BUDGET;

/**
 * Contextual criticality of each role of the task team, in micro-units. Never an absolute by role name: it adds the role's demand
 * tier, the cost of a mistake (registry risk level), the number of roles of this very team that depend on its output, whether
 * the role produces a deliverable in the project (registry permission: a write role, which the task contract needs to be done),
 * and the quality requirement of the task (its floor, which already carries the project demand). The tier and risk weights are
 * ordinal (1 to 3); each dependent role and a deliverable-producing permission add one; the floor adds at most one.
 */
function compositionCriticality(roles, floorOf) {
  const dependsOn = role => getRoleProfile(role)?.dependencies?.dependsOn ?? [];
  const produces = role => COMPOSITION_PRODUCER_PERMISSIONS.has(currentRegistry()[role]?.permission);
  return new Map(roles.map(role => {
    const dependents = roles.filter(peer => peer !== role && dependsOn(peer).includes(role)).length;
    const quality = Math.min(1, Math.max(0, Number.isFinite(floorOf(role)) ? floorOf(role) : 0));
    return [role, toMicro((COMPOSITION_TIER_WEIGHT[roleTier(role)] ?? 2) + (COMPOSITION_RISK_WEIGHT[getRoleProfile(role)?.riskLevel] ?? 2)
      + dependents + (produces(role) ? 1 : 0) + quality)];
  }));
}

/**
 * The hard gate of one seat option against the seats already placed, shared by the composition search and by the substitution check
 * of the official team alternatives (T12): the model cap counted by cap identity (`family`, capKey: effort-suffixed ids and a dated id
 * with its undated base are one physical model), Builder provider unity, and provider independence between every Builder and every
 * independent-review role. `state` holds live occupancy maps (cap bucket, Builder providers, review providers). Returns the blocking
 * cause or null.
 * @returns {"model_cap"|"builder_provider_unity"|"reviewer_independence"|null}
 */
function compositionBlockCause(state, role, option) {
  const { usage, builderProviders, reviewProviders, hardCap, builderRoles, reviewRoles, independenceRequired, builderProvider, builderProviderLimit } = state;
  if ((usage.get(option.family) ?? 0) >= hardCap) return "model_cap";
  if (builderRoles.has(role)) {
    if (builderProvider != null && option.adapterId !== builderProvider) return "builder_provider_unity";
    const providers = new Set([...builderProviders.entries()].filter(([, count]) => count > 0).map(([provider]) => provider));
    providers.add(option.adapterId);
    if (providers.size > builderProviderLimit) return "builder_provider_unity";
    if (independenceRequired && (reviewProviders.get(option.adapterId) ?? 0) > 0) return "reviewer_independence";
  }
  if (reviewRoles.has(role) && independenceRequired && (builderProviders.get(option.adapterId) ?? 0) > 0) return "reviewer_independence";
  return null;
}

/**
 * Bounded deterministic branch and bound over seat assignments. `movable` roles carry their candidate options (sorted by the
 * caller) and may also stay incomplete; `fixed` seats (standard seats) only occupy capacity. Only a composition that covers
 * strictly more criticality than the baseline (the greedy composition) is ever returned, so an equal or worse alternative never
 * replaces it. Hard gates enforced here: the model cap, the Builder provider limit, Builder and Reviewer provider independence,
 * and (phase budgeting) no provider above its baseline volume. Role enumeration order never matters: roles are sorted by
 * criticality then name and ties end on a stable key.
 * Owner decision (official-team-readiness L8), the same ordering rule as the greedy pass (reviewerFirstAmongEqualCriticality): among
 * compositions of equal coverage that seat the same number of independent-review roles of the Reviewer's criticality, the one that
 * seats the Reviewer wins. An ordering rule, not a weight; it never trades coverage, and the other review roles keep the existing order.
 */
function searchComposition({ movable, fixed, criticality, builderRoles, reviewRoles, independenceRequired, builderProvider, builderProviderLimit,
  hardCap, shares, volumeOf, phaseVolumes, baselineKeys, maxNodes, technicalRoles = new Set(), providerTarget = Infinity }) {
  const crit = role => criticality.get(role) ?? 0;
  const roles = [...movable].sort((a, b) => crit(b.role) - crit(a.role) || a.role.localeCompare(b.role));
  const hasBuilderRole = [...criticality.keys()].some(role => builderRoles.has(role));
  const fixedBuilder = fixed.some(seat => builderRoles.has(seat.role));
  // The Reviewer rule applies only when the Reviewer is a movable seat with at least one review peer of its criticality.
  const reviewerMovable = reviewRoles.has(REVIEWER_ROLE) && roles.some(entry => entry.role === REVIEWER_ROLE);
  const reviewGroup = reviewerMovable ? new Set([...reviewRoles].filter(role => criticality.has(role) && crit(role) === crit(REVIEWER_ROLE))) : new Set();
  const reviewerRule = reviewGroup.size > 1;
  const score = chosen => {
    const seatedBuilder = fixedBuilder || roles.some(entry => builderRoles.has(entry.role) && chosen.get(entry.role));
    const value = role => reviewRoles.has(role) && hasBuilderRole && !seatedBuilder ? 0 : crit(role);
    const volume = new Map();
    const technical = new Map();
    let coverage = 0, loss = 0, band = 0, costBand = 0, price = 0, total = 0;
    const seat = (role, adapterId) => {
      coverage += value(role);
      const weight = volumeOf(role);
      volume.set(adapterId, (volume.get(adapterId) ?? 0) + weight);
      if (technicalRoles.has(role)) technical.set(adapterId, (technical.get(adapterId) ?? 0) + 1);
      total += weight;
    };
    for (const item of fixed) seat(item.role, item.adapterId);
    for (const entry of roles) {
      const option = chosen.get(entry.role);
      if (!option) continue;
      seat(entry.role, option.adapterId);
      loss += option.loss; band += option.bandMiss; costBand += option.costBand; price += option.price;
    }
    let excess = 0;
    for (const count of technical.values()) excess += Math.max(0, count - providerTarget);
    let spread = 0;
    if (total > 0 && shares.size) for (const provider of new Set([...shares.keys(), ...volume.keys()])) spread += Math.abs((volume.get(provider) ?? 0) / total - (shares.get(provider) ?? 0));
    const key = roles.map(entry => `${entry.role}=${chosen.get(entry.role)?.key ?? "-"}`).join("|");
    const incomplete = roles.filter(entry => !chosen.get(entry.role)).map(entry => entry.role);
    const seatedRole = role => fixed.some(item => item.role === role) || Boolean(chosen.get(role));
    const reviewerSeated = reviewerRule ? seatedRole(REVIEWER_ROLE) : null;
    const reviewGroupSeated = reviewerRule ? [...reviewGroup].filter(seatedRole).length : null;
    return { coverage, costBand, loss, band, excess, price, spread, key, incomplete, volume, reviewerSeated, reviewGroupSeated };
  };
  // Equal coverage and the same number of seated review roles of the Reviewer's criticality: the composition that seats the Reviewer.
  const reviewerFirst = (a, b) => reviewerRule && a.reviewGroupSeated === b.reviewGroupSeated && a.reviewerSeated !== b.reviewerSeated;
  const better = (a, b) => {
    if (a.coverage !== b.coverage) return a.coverage > b.coverage;
    if (reviewerFirst(a, b)) return a.reviewerSeated;
    if (a.costBand !== b.costBand) return a.costBand < b.costBand;
    if (a.loss !== b.loss) return a.loss < b.loss;
    if (a.band !== b.band) return a.band < b.band;
    if (a.excess !== b.excess) return a.excess < b.excess;
    if (Math.abs(a.price - b.price) > COMPOSITION_EPSILON) return a.price < b.price;
    if (Math.abs(a.spread - b.spread) > COMPOSITION_EPSILON) return a.spread < b.spread;
    return a.key.localeCompare(b.key) < 0;
  };
  const chosen = new Map();
  const baselineChosen = new Map(roles.map(entry => [entry.role, entry.options.find(option => option.key === baselineKeys.get(entry.role)) ?? null]));
  const baseline = score(baselineChosen);
  const usage = new Map(), builderProviders = new Map(), reviewProviders = new Map(), techUsage = new Map();
  const bump = (map, key, delta) => map.set(key, (map.get(key) ?? 0) + delta);
  for (const item of fixed) {
    bump(usage, item.family, 1);
    if (technicalRoles.has(item.role)) bump(techUsage, item.adapterId, 1);
    if (builderRoles.has(item.role)) bump(builderProviders, item.adapterId, 1);
    if (reviewRoles.has(item.role)) bump(reviewProviders, item.adapterId, 1);
  }
  // Roles are sorted by criticality, so the best `count` of the remaining roles are the next `count` entries: prefix sums give
  // their total in constant time.
  const prefix = new Array(roles.length + 1).fill(0);
  for (let i = 0; i < roles.length; i++) prefix[i + 1] = prefix[i] + crit(roles[i].role);
  const fixedCoverage = fixed.reduce((sum, item) => sum + crit(item.role), 0);
  const gateState = { usage, builderProviders, reviewProviders, hardCap, builderRoles, reviewRoles, independenceRequired, builderProvider, builderProviderLimit };
  const admits = (role, option) => compositionBlockCause(gateState, role, option) === null;
  const kept = [];
  let best = null, nodes = 0, evaluated = 0, pruned = 0, exhausted = false, partial = { coverage: 0, costBand: 0, loss: 0, band: 0, excess: 0, price: 0 };
  for (const count of techUsage.values()) partial.excess += Math.max(0, count - providerTarget);
  // Every partial term only grows as seats are added, so a partial composition that is already lexicographically worse than the best
  // one at the same coverage can never catch up.
  const worse = (p, b) => p.costBand !== b.costBand ? p.costBand > b.costBand : p.loss !== b.loss ? p.loss > b.loss
    : p.band !== b.band ? p.band > b.band : p.excess !== b.excess ? p.excess > b.excess : p.price > b.price + COMPOSITION_EPSILON;
  const recurse = index => {
    if (exhausted) return;
    if (++nodes > maxNodes) { exhausted = true; return; }
    // Optimistic ceiling: the remaining roles cannot use more seats than the models they could still take have room for.
    const families = new Set();
    let room = 0;
    for (let i = index; i < roles.length; i++) for (const option of roles[i].options) {
      if (!families.has(option.family)) { families.add(option.family); room += Math.max(0, hardCap - (usage.get(option.family) ?? 0)); }
    }
    const ceiling = fixedCoverage + partial.coverage + prefix[Math.min(roles.length, index + room)] - prefix[index];
    const threshold = best ? best.coverage : baseline.coverage;
    // The Reviewer rule precedes the partial terms: a branch that can still seat the Reviewer is never pruned on them against a best
    // composition without it (the rule could still prefer it at equal coverage). Otherwise the bound is unchanged.
    const reviewerOpen = reviewerRule && best && !best.reviewerSeated && chosen.get(REVIEWER_ROLE) !== null;
    if (ceiling < threshold || (ceiling === threshold && (!best || (worse(partial, best) && !reviewerOpen)))) { pruned++; return; }
    if (index === roles.length) {
      const phaseOk = !phaseVolumes || [...score(chosen).volume].every(([provider, volume]) => volume <= (phaseVolumes.get(provider) ?? 0) + COMPOSITION_EPSILON);
      if (!phaseOk) return;
      const leaf = score(chosen);
      evaluated++;
      const summary = { ...leaf, assignment: new Map(chosen) };
      delete summary.volume;
      kept.push(summary);
      if (kept.length > 12) { kept.sort((a, b) => better(a, b) ? -1 : 1); kept.length = 8; }
      if (leaf.coverage > baseline.coverage && (!best || better(leaf, best))) best = summary;
      return;
    }
    const { role, options } = roles[index];
    for (const option of options) {
      if (!admits(role, option)) continue;
      chosen.set(role, option);
      bump(usage, option.family, 1);
      if (builderRoles.has(role)) bump(builderProviders, option.adapterId, 1);
      if (reviewRoles.has(role)) bump(reviewProviders, option.adapterId, 1);
      const technicalSeat = technicalRoles.has(role);
      const pushesOver = technicalSeat && (techUsage.get(option.adapterId) ?? 0) >= providerTarget ? 1 : 0;
      if (technicalSeat) bump(techUsage, option.adapterId, 1);
      partial.coverage += crit(role); partial.loss += option.loss; partial.band += option.bandMiss; partial.costBand += option.costBand;
      partial.excess += pushesOver; partial.price += option.price;
      recurse(index + 1);
      partial.coverage -= crit(role); partial.loss -= option.loss; partial.band -= option.bandMiss; partial.costBand -= option.costBand;
      partial.excess -= pushesOver; partial.price -= option.price;
      if (technicalSeat) bump(techUsage, option.adapterId, -1);
      bump(usage, option.family, -1);
      if (builderRoles.has(role)) bump(builderProviders, option.adapterId, -1);
      if (reviewRoles.has(role)) bump(reviewProviders, option.adapterId, -1);
      chosen.delete(role);
      if (exhausted) return;
    }
    chosen.set(role, null);
    recurse(index + 1);
    chosen.delete(role);
  };
  recurse(0);
  kept.sort((a, b) => better(a, b) ? -1 : 1);
  return { baseline, best: exhausted ? null : best, kept, nodes, evaluated, pruned, exhausted, maxNodes };
}

/**
 * F6: whether the Builder/Reviewer feasibility clause of assignCoordinatedTeamOnce can act at all. A cheap over-approximation of its own
 * trigger (a provider that leaves some independent review role without a floor-qualified candidate on another provider, and a floor-qualified
 * Builder candidate on another provider): when false the clause is certainly a no-op and the team is built once, as before.
 */
function builderFeasibilityApplicable(rolePools, catalog, teamProviders) {
  if (new Set(teamProviders).size <= 1) return false;
  const builders = rolePools.filter(entry => isBuilder(entry.role));
  const reviews = rolePools.filter(entry => isIndependentReview(entry.role));
  if (!builders.length || !reviews.length) return false;
  const compatible = (entry, list) => (list ?? []).filter(candidate => isModelCompatibleWithRole(candidate.model, entry.role, catalog));
  const qualified = entry => demandCandidates(compatible(entry, entry.reviewerRanked ?? entry.fullRanked ?? entry.ranked ?? entry.pool), entry.role, entry.floor, { fallback: false }).pool;
  const reviewProviders = reviews.map(entry => new Set(qualified(entry).map(candidate => candidate.model.adapterId)));
  return builders.some(entry => {
    const providers = new Set([...compatible(entry, entry.pool), ...qualified(entry)].map(candidate => candidate.model.adapterId));
    const alternatives = new Set(qualified(entry).map(candidate => candidate.model.adapterId));
    return [...providers].some(provider => reviewProviders.some(set => ![...set].some(other => other !== provider))
      && [...alternatives].some(other => other !== provider));
  });
}

/**
 * The coordinated assignment. The Builder/Reviewer feasibility clause (F6, see assignCoordinatedTeamOnce) is a strict improvement or a no-op:
 * when it can act, the team is built with and without it on private copies of the role pools, and the clause is kept only when every seat the
 * team seats without it is still seated and at least one more seat is filled (in practice the independent Reviewer). Otherwise, and whenever the
 * pools cannot be copied, the baseline Builder choice stands. The real build then runs once, on the caller's pools, with the decided setting.
 */
function assignCoordinatedTeam(rolePools, makeSorter, mode, providerCapacity, projectDemand = null, volumes = null, strictModelCapRequested = false, phaseBudgeted = false, catalog = [], teamProviders = TEAM_PROVIDERS, standard = null, costOnlyExplanation = false, compositionBudget = COMPOSITION_SEARCH_NODE_BUDGET, builderFeasibility = true) {
  // `sameProvider` enables step b of the independence ladder (a different model of the Builder's provider). The variant comparison below always
  // runs without it, so cross-provider independence stays first; only the build that is returned may use it.
  const run = (pools, feasibility, singleReservation = false, sameProvider = false) => assignCoordinatedTeamOnce(pools, makeSorter, mode, providerCapacity, projectDemand, volumes, strictModelCapRequested, phaseBudgeted, catalog, teamProviders, standard, costOnlyExplanation, compositionBudget, feasibility, singleReservation, sameProvider);
  const seatedRoles = outcome => new Set(Object.keys(outcome.results).filter(role => outcome.results[role]?.entry));
  const keepsSeats = (before, after) => [...before].every(role => after.has(role));
  const builders = rolePools.filter(entry => isBuilder(entry.role));
  const builder = builders.length === 1 ? builders[0] : null;
  const tryReservation = !costOnlyExplanation && new Set(teamProviders).size > 1 && builder
    && rolePools.some(entry => isIndependentReview(entry.role))
    && (builder.fullRanked ?? builder.ranked ?? builder.pool).some(underReservePressure);
  const tryFeasibility = builderFeasibility && !costOnlyExplanation && builderFeasibilityApplicable(rolePools, catalog, teamProviders);
  if (!tryReservation && !tryFeasibility) return run(rolePools, false, false, true);
  let copies;
  try { copies = structuredClone(rolePools); } catch { return run(rolePools, false, false, true); }
  const baseline = run(copies, false);
  let selected = baseline;
  let feasibility = false;
  if (tryFeasibility) {
    const withClause = run(structuredClone(rolePools), true);
    const before = seatedRoles(baseline), after = seatedRoles(withClause);
    if (after.size > before.size && keepsSeats(before, after)) {
      selected = withClause;
      feasibility = true;
    }
  }
  if (tryReservation) {
    const reserved = run(structuredClone(rolePools), feasibility, true);
    const before = seatedRoles(selected), after = seatedRoles(reserved);
    const previousBuilder = selected.results[builder.role]?.entry?.model.adapterId;
    const reservedBuilder = reserved.results[builder.role]?.entry?.model.adapterId;
    // The provider topology alone does not account for the model cap or review ladder.
    // Keep a reservation only if it preserves all existing seats and either fills another or keeps the existing Builder provider.
    if (keepsSeats(before, after) && (after.size > before.size || reservedBuilder === previousBuilder)) {
      return run(rolePools, feasibility, true, true);
    }
  }
  return run(rolePools, feasibility, false, true);
}

function assignCoordinatedTeamOnce(rolePools, makeSorter, mode, providerCapacity, projectDemand = null, volumes = null, strictModelCapRequested = false, phaseBudgeted = false, catalog = [], teamProviders = TEAM_PROVIDERS, standard = null, costOnlyExplanation = false, compositionBudget = COMPOSITION_SEARCH_NODE_BUDGET, builderFeasibility = true, singleReservation = false, sameProvider = false) {
  // L126: the model cap is a hard 2 on every path. strictModelCap false used to select a looser, overflowing rule; that rule
  // is removed, so the option no longer changes the cap and both values take the strict path.
  const strictModelCap = true;
  // Gate on reported mandatory windows, even for standard-only providers. Aggregate quota
  // still affects ranking and generation policy, but historically allowed last-resort seats.
  const exhaustedAdapters = new Set(Object.keys(providerCapacity ?? {}).filter(id => hasExhaustedQuotaWindow(providerCapacity[id])));
  const windowBlocked = candidate => exhaustedAdapters.has(candidate.model.adapterId);
  for (const entry of rolePools) {
    const source = entry.reviewerRanked ?? entry.fullRanked ?? entry.ranked ?? entry.pool;
    const qualified = demandCandidates(source.filter(candidate => isModelCompatibleWithRole(candidate.model, entry.role, catalog)),
      entry.role, entry.floor, { fallback: false }).pool;
    entry.quotaBlocked = qualified.length > 0 && qualified.every(windowBlocked);
    // Every assignment path, including reservation, widening and cap recovery,
    // must start from the same currently usable candidates. Never restore exhausted rows.
    for (const key of ['pool', 'ranked', 'fullRanked', 'reviewerRanked']) {
      if (Array.isArray(entry[key])) entry[key] = entry[key].filter(candidate => !windowBlocked(candidate)
        && isModelCompatibleWithRole(candidate.model, entry.role, catalog));
    }
  }
  // F7: every model this assignment can seat (every candidate list of every role, and the accessible standard models) is part of
  // the catalog the cap identity is judged against, added before any usage is counted so a bucket never changes mid assignment.
  activeCapResolver?.add([
    ...rolePools.flatMap(entry => ["pool", "ranked", "fullRanked", "reviewerRanked", "outsideBand", "evidenceOriginal"]
      .flatMap(key => Array.isArray(entry[key]) ? entry[key].map(candidate => candidate.model) : [])),
    ...(standard?.accessible ?? [])
  ]);
  for (const entry of rolePools) resolveEvidenceGaps(entry);
  const eligibleModels = [...new Map(rolePools.flatMap(entry => (entry.reviewerRanked ?? entry.fullRanked ?? entry.ranked ?? entry.pool)
    .map(candidate => [capKey(candidate.model), candidate.model]))).values()];
  const qualifiedByRole = new Map(rolePools.map(entry => [entry.role,
    demandCandidates(entry.reviewerRanked ?? entry.fullRanked ?? entry.ranked ?? entry.pool,
      entry.role, entry.floor, { fallback: false }).pool]));
  // S6: standard candidates are fallback candidates of the same coordinated assignment. A role evidence cannot fill at all
  // (no candidate in any list) reserves its standard candidates like any qualified pool, so the remaining-role feasibility,
  // the model cap and the Builder provider logic below decide for evidence and standard candidates together.
  const standardFor = new Map();
  const standardBelowFloor = new Map();
  const standardDiagnosis = {};
  if (standard) {
    for (const entry of rolePools) {
      // The standard team serves candidates evidence cannot judge. A model with evidence in every primary capability whose fit is
      // below the role floor was judged insufficient: it is never a standard candidate (S5/S15 keep that role blocked).
      const compatible = standardCandidates(standard.list, entry.role, standard.accessible, standard.gates)
        .filter(model => isModelCompatibleWithRole(model, entry.role, catalog) && !exhaustedAdapters.has(model.adapterId));
      const all = entry.reviewerRanked ?? entry.fullRanked ?? entry.ranked ?? entry.pool;
      const judgedInsufficient = model => {
        const held = all.find(candidate => modelKey(candidate.model) === modelKey(model));
        if (!held || entry.evidenceGaps?.get(modelKey(model))) return false;
        const fit = roleFitScore(held);
        return fit != null && fit < entry.floor;
      };
      standardFor.set(entry.role, compatible.filter(model => !judgedInsufficient(model)));
      standardBelowFloor.set(entry.role, compatible.filter(judgedInsufficient));
    }
    for (const entry of rolePools) {
      const evidenceLess = (entry.reviewerRanked ?? entry.fullRanked ?? entry.ranked ?? entry.pool).length === 0;
      if ((evidenceLess || entry.quotaBlocked) && standardFor.get(entry.role).length) {
        qualifiedByRole.set(entry.role, standardFor.get(entry.role).map(model => ({ model, value: 0, gapValue: entry.floor, standard: true })));
      }
    }
  }
  const standardReserved = rolePools.filter(entry => standard && qualifiedByRole.get(entry.role)?.[0]?.standard === true);
  // Phase pools preserve evidence scores but contain only providers with budget.
  // The cap comes from that phase cohort: the distinct models available to the
  // team, not the unavailable originals and not only the models that clear a
  // role floor (floors still decide who may take a role, never how many models share).
  const availableModels = availableTeamModels(rolePools);
  const assignableRoles = rolePools.filter(entry =>
    !entry.quotaBlocked && (entry.reviewerRanked ?? entry.fullRanked ?? entry.ranked ?? entry.pool).length > 0).length + standardReserved.length;
  // Standard-only models and roles count toward the cap exactly like evidence ones; with no standard role nothing is added.
  const eligibleFamilies = new Set(eligibleModels.map(capKey));
  const standardOnly = new Set();
  for (const entry of standardReserved) {
    for (const candidate of qualifiedByRole.get(entry.role)) {
      availableModels.add(`${candidate.model.adapterId}::${capKey(candidate.model)}`);
      if (!eligibleFamilies.has(capKey(candidate.model))) standardOnly.add(capKey(candidate.model));
    }
  }
  const baseModelRoleCap = Math.min(HARD_MODEL_ROLE_CAP, Math.max(1, Math.ceil(assignableRoles / Math.max(1, availableModels.size))));
  const priceTiers = providerPriceTiers(catalog);
  const shares = providerTargetShares(rolePools.flatMap(entry => (entry.fullRanked ?? entry.ranked ?? entry.pool).map(candidate => candidate.model.adapterId)), providerCapacity);
  const balancing = [...shares.values()].filter(share => share > 0).length > 1
    && rolePools.some(entry => (entry.fullRanked ?? entry.ranked ?? entry.pool).some(candidate => Number.isFinite(candidate.quotaCostWeight)));
  const independenceRequired = new Set(teamProviders).size > 1;
  const builderProvider = independenceRequired ? sharedBuilderProvider(rolePools, providerCapacity, qualifiedByRole, singleReservation) : null;
  const order = orderRolesForAssignment(rolePools, balancing);
  const totalVolume = Math.round(order.reduce((sum, role) => sum + roleWorkVolume(role, volumes), 0) * 1e6) / 1e6;
  const providerRoleUsage = new Map();
  const modelUsage = new Map();
  const providerTechnicalUsage = new Map();
  const results = {};
  const builderAdapters = new Set();
  const builderModelKeys = new Set();
  const recordSeat = (role, model, volume) => {
    const provider = model.adapterId;
    providerRoleUsage.set(provider, (providerRoleUsage.get(provider) ?? 0) + volume);
    const key = capKey(model);
    modelUsage.set(key, (modelUsage.get(key) ?? 0) + 1);
    providerTechnicalUsage.set(provider, (providerTechnicalUsage.get(provider) ?? 0) + 1);
    if (independenceRequired && isBuilder(role)) { builderAdapters.add(provider); builderModelKeys.add(capKey(model)); }
  };
  // Step b of the independence ladder picks among its candidates exactly as the strict model cap step does: reserve downshift, available
  // quota, price band, then the role's own sorter. Nothing here is a second selector.
  const chooseSameProvider = (role, withRoom) => {
    const weigh = entry => roleTradeoffWeights(role, projectDemand, entry.quotaPolicy?.pressure ?? 0, volumes);
    const allowed = selectionBandCandidates(availableQuotaCandidates(reserveCandidates(withRoom, role, priceTiers).pool), role, priceTiers, weigh);
    return makeSorter(role, modelUsage, providerTechnicalUsage)(allowed.length ? allowed : withRoom)[0];
  };
  // Quota shares constrain phase availability before model concentration. One
  // indivisible role may cross a fractional share; subsequent roles use another
  // qualified provider with headroom. A sole qualified provider still wins.
  const withinPhaseBudget = (candidates, fallback = true) => {
    if (!phaseBudgeted || ![...shares.values()].some(share => share > 0)) return candidates;
    const budgeted = candidates.filter(entry => {
      const provider = entry.model.adapterId;
      const share = shares.get(provider) ?? 0;
      return share > 0 ? (providerRoleUsage.get(provider) ?? 0) < totalVolume * share - 1e-9
        : providerCapacity?.[provider]?.quotaRemainingPercent == null;
    });
    return budgeted.length || !fallback ? budgeted : candidates;
  };

  // S6: one standard seat for `role`, or the reason none exists. Candidates keep list order and pass the same gates the evidence
  // candidates pass in this loop: role class (already applied to standardFor), reviewer independence from every Builder
  // provider, Builder provider unity, the lookahead for later independent-review roles (laterReviewUnseatable, the guard's
  // own function) and the model cap reserved against the remaining roles with canFitCappedRoles.
  const pickStandardSeat = (role, cause) => {
    const listed = standard.list?.roles?.[role];
    const version = standard.list.version;
    if (!Array.isArray(listed)) return { seat: null, reason: `The standard team list ${version} has no list for ${role}.` };
    if (!listed.length) return { seat: null, reason: `The standard team list ${version} has an empty list for ${role}.` };
    const candidates = standardFor.get(role) ?? [];
    const below = standardBelowFloor.get(role) ?? [];
    const breaks = standardCandidates(standard.list, role, standard.accessible, standard.gates)
      .filter(model => !candidates.includes(model) && !below.includes(model)).map(model => [model, "the role class restriction (frontier or authority rule)"]);
    for (const model of below) breaks.push([model, "the evidence verdict: it was measured below the role floor, so the standard team does not rescue it"]);
    if (!candidates.length && !breaks.length) {
      return { seat: null, reason: `${noStandardCandidateReason(role)} None of the ${listed.length} models the standard team list ${version} names for it is accessible to you.` };
    }
    const index = order.indexOf(role);
    const reviewerProviders = new Set(order.filter(isIndependentReview).map(next => results[next]?.entry?.model.adapterId).filter(Boolean));
    const fixed = isBuilder(role) && (builderProvider || builderAdapters.size) ? (builderProvider ?? [...builderAdapters][0]) : null;
    let valid = [];
    for (const model of candidates) {
      if (isIndependentReview(role) && builderAdapters.has(model.adapterId)) breaks.push([model, "provider independence (it shares a Builder provider)"]);
      else if (fixed && model.adapterId !== fixed) breaks.push([model, `Builder provider unity (every Builder uses ${fixed})`]);
      else if (isBuilder(role) && independenceRequired && reviewerProviders.has(model.adapterId)) breaks.push([model, "provider independence (an independent-review seat already uses that provider)"]);
      else valid.push(model);
    }
    if (!valid.length) {
      return { seat: null, reason: `${noStandardCandidateReason(role)} Every accessible candidate of the standard team list ${version} breaks a rule: ${breaks.map(([model, rule]) => `${model.modelId} breaks ${rule}`).join("; ")}.` };
    }
    if (independenceRequired && isBuilder(role)) {
      const later = order.slice(index + 1).map(next => rolePools.find(entry => entry.role === next));
      const looked = valid.filter(model => !laterReviewUnseatable(later, [model.adapterId], builderAdapters, next => standardFor.get(next) ?? []));
      if (looked.length) valid = looked;
    }
    const usageOf = model => modelUsage.get(capKey(model)) ?? 0;
    let pool = valid.filter(model => usageOf(model) < baseModelRoleCap);
    if (strictModelCap && pool.length) {
      const remaining = order.slice(index + 1).map(next => qualifiedByRole.get(next)).filter(list => list.length);
      const feasible = pool.filter(model => {
        const usage = new Map(modelUsage);
        usage.set(capKey(model), usageOf(model) + 1);
        return canFitCappedRoles(remaining, usage, baseModelRoleCap);
      });
      if (feasible.length) pool = feasible;
    }
    // Hard cap: with no room anywhere the standard seat stays unassigned and names the restriction and the candidates it
    // discarded, as the evidence path does when every qualified model is full.
    if (!pool.length) {
      return { seat: null, reason: `${noStandardCandidateReason(role)} Strict model cap (${baseModelRoleCap}): every accessible candidate of the standard team list ${version} already holds ${baseModelRoleCap} roles (${valid.map(model => `${model.modelId} holds ${usageOf(model)}`).join("; ")}).` };
    }
    const chosen = pool[0];
    const fallback = isIndependentReview(role) ? null : valid.find(model => model.adapterId !== chosen.adapterId) ?? null;
    return { seat: { entry: { model: chosen, value: 0, gapValue: rolePools.find(entry => entry.role === role).floor, standard: true },
      reasonKind: "standard", standard: standardSeatMarker(standard.list), standardFallback: fallback, standardCause: cause } };
  };

  for (const role of order) {
    const rolePool = rolePools.find((r) => r.role === role);
    if (rolePool.quotaBlocked) {
      const picked = standard ? pickStandardSeat(role, STANDARD_FALLBACK_CAUSES.unavailable).seat : null;
      results[role] = picked ?? { entry: null, reasonKind: "quota_exhausted" };
      if (picked) recordSeat(role, picked.entry.model, roleWorkVolume(role, volumes));
      continue;
    }
    const laterRolePools = order.slice(order.indexOf(role) + 1).map(next => rolePools.find(entry => entry.role === next));
    // S14: widen only this role's cap, and only to two, before losing evidence
    // or its preferred band. Independence, floor and phase eligibility stay hard.
    const weighRole = entry => roleTradeoffWeights(role, projectDemand, entry.quotaPolicy?.pressure ?? 0, volumes);
    let modelRoleCap = baseModelRoleCap;
    let lightSecondRole = false;
    let secondRoleKeys = null;
    if (!costOnlyExplanation && baseModelRoleCap < 2) {
      let qualified = qualifiedByRole.get(role).filter(entry =>
        !isIndependentReview(role) || !builderAdapters.has(entry.model.adapterId));
      if (isBuilder(role) && (builderProvider || builderAdapters.size)) {
        qualified = qualified.filter(entry => entry.model.adapterId === (builderProvider ?? [...builderAdapters][0]));
      }
      qualified = demandingClassCandidates(qualified, eligibleModels, role, rolePool.floor);
      qualified = withinPhaseBudget(qualified, false);
      const measured = qualified.filter(entry => !seatEvidenceGapOf(rolePool, entry));
      const reusable = measured.filter(entry => (modelUsage.get(capKey(entry.model)) ?? 0) < 2);
      const preferred = selectionBandCandidates(reserveCandidates(reusable, role, priceTiers).pool, role, priceTiers, weighRole);
      if (preferred.length && !preferred.some(entry => (modelUsage.get(capKey(entry.model)) ?? 0) < baseModelRoleCap)) {
        modelRoleCap = 2;
      }
      // R-a: the preferred band (price band, reserve pressure) may hold no measured resource while every candidate
      // with room has a relative primary-capability gap. Measured evidence outranks the band: widen to two roles so the
      // evidence guard can seat the measured resource instead of leaving the seat with a gap that activation refuses.
      if (modelRoleCap < 2) {
        const withRoom = qualified.filter(entry => (modelUsage.get(capKey(entry.model)) ?? 0) < baseModelRoleCap);
        const measuredFull = qualified.filter(entry => !evidenceGapOf(rolePool, entry)
          && (modelUsage.get(capKey(entry.model)) ?? 0) >= baseModelRoleCap && (modelUsage.get(capKey(entry.model)) ?? 0) < 2);
        if (measuredFull.length && withRoom.every(entry => evidenceGapOf(rolePool, entry))) modelRoleCap = 2;
      }
      // D1 (S13 R3/R4): a light role takes the cheapest floor-qualified resource with room, and a resource holding one
      // role has room for a second. A pricier free resource must not push the light role past a cheaper qualified one;
      // the selector's own cost ordering decides who is cheapest. Every other gate stays hard and unchanged.
      if (modelRoleCap < 2 && isLightRole(role)) {
        // Same candidate set the free-resource case sees: only a relative primary-capability gap removes a candidate;
        // an unmeasured capability is a marker, not a blocker, so it does not hide a cheaper qualified resource.
        const lightPreferred = selectionBandCandidates(reserveCandidates(qualified.filter(entry => !evidenceGapOf(rolePool, entry)
          && (modelUsage.get(capKey(entry.model)) ?? 0) < 2), role, priceTiers).pool, role, priceTiers);
        const cheapestQualified = lightPreferred.length
          ? bestTradeoffCandidates(lightPreferred, roleTradeoffWeights(role, projectDemand, 0, volumes)) : [];
        // The Builder/light exchange below already gives a stronger Builder the pricier resource and the light role the
        // cheaper one; a second role here would only block that exchange, so it stays the single owner of that case.
        const exchangeApplies = order.filter(isBuilder).some(builderRole => {
          const builder = results[builderRole];
          if (!builder?.entry || builder.standard) return false;
          const builderFit = roleFitScore(builder.entry);
          return cheapestQualified.some(entry => modelKey(entry.model) === modelKey(builder.entry.model))
            && lightPreferred.some(entry => {
              const forBuilder = qualifiedByRole.get(builderRole).find(peer => modelKey(peer.model) === modelKey(entry.model));
              return forBuilder && !cheapestQualified.includes(entry)
                && roleFitScore(forBuilder) - builderFit >= BUILDER_FIT_MARGIN;
            });
        });
        if (!exchangeApplies && cheapestQualified.length
          && !cheapestQualified.some(entry => (modelUsage.get(capKey(entry.model)) ?? 0) < baseModelRoleCap)) {
          modelRoleCap = 2;
          lightSecondRole = true;
          // The allowance belongs to the cheapest qualified candidates only; every other candidate keeps the base cap.
          secondRoleKeys = new Set(cheapestQualified.map(entry => capKey(entry.model)));
        }
      }
    }
    const capOf = entry => secondRoleKeys && !secondRoleKeys.has(capKey(entry.model)) ? baseModelRoleCap : modelRoleCap;
    if (applyEvidenceGuard(rolePool, role, { builderAdapters, builderProvider, modelUsage, modelRoleCap, eligibleModels, laterRolePools })) {
      qualifiedByRole.set(role, qualifiedByRole.get(role).filter(entry => !evidenceGapOf(rolePool, entry)));
    }
    const { better, ranked } = rolePool;
    let { fullRanked } = rolePool;
    const evidenceRanked = rolePool.evidenceOriginal ?? rolePool.reviewerRanked ?? fullRanked ?? ranked ?? rolePool.pool;
    let { pool } = rolePool;
    // Independence and the unchanged absolute floor are both hard gates.
    // Neither a near-equivalent score nor price can rescue an under-floor peer.
    let independenceUnmet = false;
    let ladder = null;
    if (balancing) pool = demandCandidates(fullRanked ?? ranked ?? pool, role, rolePool.floor).pool;
    if (isIndependentReview(role) && builderAdapters.size > 0) {
      const candidates = rolePool.reviewerRanked ?? fullRanked ?? ranked ?? pool;
      const viable = nonExhaustedWhenAvailable(candidates);
      const independent = viable.filter(entry => {
        const gap = roleFitScore(entry);
        return !builderAdapters.has(entry.model.adapterId) && gap != null
          && gap >= rolePool.floor;
      });
      const demand = demandCandidates(independent, role, rolePool.floor, { fallback: false });
      pool = demand.pool;
      if (demand.floorMiss && pool.length) {
        const bestIndependent = Math.max(...pool.map(roleFitScore));
        pool = pool.filter(entry => roleFitScore(entry) === bestIndependent);
      }
      rolePool.floorMiss = demand.floorMiss;
      rolePool.independentFloorMiss = demand.floorMiss;
      independenceUnmet = !pool.length;
      if (independenceUnmet) {
        ladder = independenceLadder(role, viable, rolePool.floor, builderAdapters);
      }
      rolePool.pool = pool;
    }
    const beforeClassPool = pool;
    const classSource = isIndependentReview(role) && builderAdapters.size > 0 ? pool : fullRanked ?? ranked ?? pool;
    const classPool = demandingClassCandidates(classSource, eligibleModels, role, rolePool.floor);
    const classRestricted = classPool.length < classSource.length;
    if (classRestricted) {
      const allowed = new Set(classPool.map(entry => modelKey(entry.model)));
      pool = pool.filter(entry => allowed.has(modelKey(entry.model)));
      if (!pool.length) pool = demandCandidates(classPool, role, rolePool.floor).pool;
      if (fullRanked) fullRanked = fullRanked.filter(entry => allowed.has(modelKey(entry.model)));
    }
    // Qualification and known-quota priority precede the soft workload cost.
    const weights = roleTradeoffWeights(role, projectDemand, 0, volumes);
    const volume = roleWorkVolume(role, volumes);
    if (isBuilder(role) && (builderProvider || builderAdapters.size)) {
      // Reservation qualifies against the full eligible ranking, not QUALITY's
      // price-tied capability band, which may omit this qualified provider.
      pool = demandCandidates(fullRanked ?? ranked ?? pool, role, rolePool.floor, { fallback: false }).pool
        .filter(entry => entry.model.adapterId === (builderProvider ?? [...builderAdapters][0]));
    }
    // F6: the first Builder fixes the provider the independent Reviewer must avoid. A provider that leaves a later independent review role
    // without any floor-qualified candidate on another provider is dropped from the Builder pool when a gap-free, floor-qualified
    // Builder exists elsewhere; with none, nothing changes and the Reviewer gap is reported as before. assignCoordinatedTeam enables this clause
    // only when the team built with it seats everything the baseline seats and more (it also checks the cap load of the other roles).
    let reviewerInfeasible = null;
    // An empty pool (the Builder comes from the standard list) is never replaced: the clause only narrows or reorders a pool that has candidates.
    if (builderFeasibility && independenceRequired && isBuilder(role) && !builderProvider && !builderAdapters.size && pool.length) {
      const providers = new Set([...pool, ...qualifiedByRole.get(role)].map(entry => entry.model.adapterId));
      const infeasible = new Set([...providers].filter(provider => laterReviewUnseatable(laterRolePools, [provider], builderAdapters)));
      const alternative = qualifiedByRole.get(role).filter(entry => !infeasible.has(entry.model.adapterId) && !evidenceGapOf(rolePool, entry) && !entry.quotaExhausted);
      if (infeasible.size && alternative.length) {
        reviewerInfeasible = infeasible;
        const feasibleOnly = list => list.filter(entry => !infeasible.has(entry.model.adapterId));
        pool = feasibleOnly(pool).length ? feasibleOnly(pool) : alternative;
        if (fullRanked && feasibleOnly(fullRanked).length) fullRanked = feasibleOnly(fullRanked);
      }
    }
    const beforeBuilderCost = pool;
    if (costOnlyExplanation && isBuilder(role)) pool = costOnlyCandidates(pool);
    pool = withinPhaseBudget(pool);
    if (secondRoleKeys) {
      const atBase = list => list.filter(entry => (modelUsage.get(capKey(entry.model)) ?? 0) < capOf(entry));
      if (atBase(pool).length) pool = atBase(pool);
      if (fullRanked && atBase(fullRanked).length) fullRanked = atBase(fullRanked);
    }
    const builderRestricted = pool.length < beforeBuilderCost.length || (isBuilder(role) && builderProvider != null);
    // Catalog caps cannot hide cheaper light-role peers before reserve/cost
    // selection. Prefer a cheap overflow to a cap-driven class promotion.
    const hasCatalog = rolePools.some(entry => currentRegistry()[entry.role]?.promoted === true);
    const modelSafe = pool.filter(entry => (modelUsage.get(capKey(entry.model)) ?? 0) < modelRoleCap);
    if (hasCatalog && !isLightRole(role) && modelSafe.length) pool = modelSafe;
    const scoredPool = pool.map(entry => ({ ...entry,
      tradeoffWeights: roleTradeoffWeights(role, projectDemand, entry.quotaPolicy?.pressure ?? 0, volumes) }));
    const builderPool = scoredPool;
    const reserved = reserveCandidates(builderPool, costOnlyExplanation ? null : role, costOnlyExplanation ? null : priceTiers);
    // Quota reserve/availability precede band preference, preserving downshift.
    const bandSource = availableQuotaCandidates(reserved.pool);
    const withRoom = bandSource.filter(entry => (modelUsage.get(capKey(entry.model)) ?? 0) < modelRoleCap);
    const pricedBands = bandSource.some(entry => ["light", "standard", "demanding"].includes(priceTiers.get(`${entry.model.adapterId}/${entry.model.modelId}`)));
    const reservePool = costOnlyExplanation ? reserved : { ...reserved, pool: selectionBandCandidates(strictModelCap && pricedBands && withRoom.length ? withRoom : bandSource, role, priceTiers, weighRole) };
    const unbalanced = bestTradeoffCandidates(reservePool.pool, weights);
    // Adapt the count-based surcharge to projected load: used + volume,
    // with the team's total volume as its budget (concentration caps stay counts).
    const projectedUsage = new Map([...shares.keys()].map(id => [id, (providerRoleUsage.get(id) ?? 0) + volume - 1]));
    const weightedPool = balancing ? balanceRoleCosts(reservePool.pool, shares, projectedUsage, totalVolume) : reservePool.pool;
    const cheapest = bestTradeoffCandidates(weightedPool, weights);
    const costRestricted = cheapest.length < (isBuilder(role) ? beforeBuilderCost.length : pool.length);
    // Snapshot the concentration state as it stood BEFORE this role was
    // assigned — describeEfficiencyDecision must explain a decision using
    // the state that was actually true when it was made, never the
    // portfolio's final state after every later role has also been
    // assigned (which would misattribute a plain capability/price/etc.
    // pick made before any concentration existed as if it had been a
    // deliberate concentration-avoidance move).
    const modelUsageSnapshot = new Map(modelUsage);
    const providerUsageSnapshot = new Map(providerTechnicalUsage);
    const minimumCost = cheapest[0]?.quotaCostWeight ?? Infinity;
    const knownHealthy = cheapest.some(entry => entry.knownHealthyQuota);
    const costSafeWider = fullRanked?.filter(entry => entry.quotaCostWeight <= minimumCost && (!knownHealthy || entry.knownHealthyQuota));
    const initialSelectionPool = costRestricted ? cheapest : weightedPool;
    const selectionPool = costOnlyExplanation && isLightRole(role)
      && initialSelectionPool.some(entry => (modelUsage.get(capKey(entry.model)) ?? 0) >= modelRoleCap)
      ? costOnlyCandidates(initialSelectionPool) : initialSelectionPool;
    let result = independenceUnmet ? (ladder
      ? { entry: ladder.entry, reasonKind: "independent_provider", independenceReason: ladder.reason }
      : { entry: null, reasonKind: "reviewer_independence" }) : assignOneRole({
      modelRoleCap, floor: rolePool.floor, role, pool: selectionPool, fullRanked: selectionPool.length < initialSelectionPool.length || builderRestricted || reservePool.active || balancing || (isIndependentReview(role) && builderAdapters.size > 0) ? null : costSafeWider, better, modelUsage, providerTechnicalUsage,
      reviewerBuilderAdapter: isIndependentReview(role) ? builderAdapters : null,
      sortWithinAllowed: makeSorter(role, modelUsage, providerTechnicalUsage), mode
    });
    // A cost restriction may leave only an independent Reviewer already at
    // its concentration cap. Repeat that qualified independent model rather
    // than spend more or falsely report that no independent model exists.
    if (result?.reasonKind === "reviewer_independence" && cheapest.length) {
      result = { entry: makeSorter(role, modelUsage, providerTechnicalUsage)(cheapest)[0], reasonKind: "only-adequate-concentration" };
    }
    if (strictModelCap && result?.entry) {
      const qualified = qualifiedByRole.get(role);
      let candidates = isBuilder(role) && (builderProvider || builderAdapters.size)
        ? qualified.filter(entry => entry.model.adapterId === (builderProvider ?? [...builderAdapters][0])) : qualified;
      if (isIndependentReview(role) && builderAdapters.size) {
        candidates = qualified.filter(entry => !builderAdapters.has(entry.model.adapterId));
      }
      if (reviewerInfeasible && candidates.some(entry => !reviewerInfeasible.has(entry.model.adapterId))) {
        candidates = candidates.filter(entry => !reviewerInfeasible.has(entry.model.adapterId));
      }
      // Provider shares are a preference, never permission to overflow while
      // another budget-qualified model has room. Dead-time admission is applied
      // to phase pools before coordination, not by hiding capped alternatives.
      const room = entry => (modelUsage.get(capKey(entry.model)) ?? 0) < capOf(entry);
      const safe = candidates.filter(room);
      const remaining = order.slice(order.indexOf(role) + 1)
        .map(next => qualifiedByRole.get(next))
        .filter(pool => new Set(pool.map(entry => capKey(entry.model))).size > 1);
      const feasible = safe.filter(entry => {
        const usage = new Map(modelUsage);
        const key = capKey(entry.model);
        usage.set(key, (usage.get(key) ?? 0) + 1);
        return canFitCappedRoles(remaining, usage, modelRoleCap);
      });
      // A cap move never promotes a candidate whose provider quota is unknown over one whose quota is known.
      const phaseSafe = withinPhaseBudget(feasible.length ? feasible : safe, false);
      const knownQuota = phaseSafe.filter(entry => Number.isFinite(providerCapacity?.[entry.model.adapterId]?.quotaRemainingPercent));
      const budgeted = knownQuota.length ? knownQuota : phaseSafe;
      // The set the cap step may keep or move to follows the selection pass order: reserve, then quota availability (known healthy
      // quota first), then the price band. Without the availability step a pick the selection pass made on known healthy quota
      // (for example a provider whose depleted window resets within 15 minutes) was moved by this step to a candidate the pass
      // had already discarded, and the move was reported as a cap move although no model held a role.
      const allowed = costOnlyExplanation ? budgeted : selectionBandCandidates(availableQuotaCandidates(reserveCandidates(budgeted, role, priceTiers).pool), role, priceTiers, weighRole);
      const currentAllowed = allowed.some(entry => modelKey(entry.model) === modelKey(result.entry.model));
      if (phaseBudgeted && safe.length && !allowed.length) {
        result = { entry: null, reasonKind: "phase_budget",
          strictCapReason: `Strict model cap (${modelRoleCap}): qualified models with room have no provider workload headroom; waiting for budget instead of overflowing.` };
      } else if (!currentAllowed && allowed.length) {
        result.entry = makeSorter(role, modelUsage, providerTechnicalUsage)(allowed)[0];
        result.strictCapReason = `Strict model cap (${modelRoleCap}) moved this role to the next qualified model with room above the role quality floor.`;
        result.reasonKind = "diversity";
      } else if (currentAllowed && qualified[0] && !room(qualified[0])
        && capKey(qualified[0].model) !== capKey(result.entry.model)) {
        result.strictCapReason = `Strict model cap (${modelRoleCap}) moved this role to the next qualified model with room above the role quality floor.`;
      } else if (!allowed.length && !room(result.entry) && [result.entry, ...candidates].some(entry => (modelUsage.get(capKey(entry.model)) ?? 0) < HARD_MODEL_ROLE_CAP)) {
        // The scaled cap (below two) is a preference; the hard cap is the limit. Before the seat is reported incomplete, a
        // model that holds fewer than two roles takes it as its second role: a qualified candidate when one exists, else the
        // candidate the selection already retained for this role (for example a floor-miss retention).
        const hardRoom = candidates.filter(entry => (modelUsage.get(capKey(entry.model)) ?? 0) < HARD_MODEL_ROLE_CAP);
        if (hardRoom.length) result.entry = makeSorter(role, modelUsage, providerTechnicalUsage)(hardRoom)[0];
        result.strictCapReason = `Strict model cap (${HARD_MODEL_ROLE_CAP}): the scaled cap of ${modelRoleCap} left no model with room, so this model holds a second role instead of leaving the seat incomplete.`;
        result.reasonKind = "diversity";
      } else if (!allowed.length && !room(result.entry)) {
        // Hard cap: no qualified model has room, so the seat stays unassigned. The repair pass after the loop may still
        // complete it by moving an earlier seat to another qualified model; otherwise the team reports it as incomplete
        // with the violated restriction and every candidate discarded, never an overflow.
        const load = entry => modelUsage.get(capKey(entry.model)) ?? 0;
        const seen = new Set();
        const discarded = [];
        for (const entry of evidenceRanked) {
          const key = modelKey(entry.model);
          if (seen.has(key)) continue;
          seen.add(key);
          const held = qualified.some(peer => modelKey(peer.model) === key);
          const reason = rolePool.evidenceExcluded?.has(key) ? "evidence gap in a primary capability"
            : !held ? "does not clear this role's quality floor or class restriction"
            : isBuilder(role) && (builderProvider || builderAdapters.size) && entry.model.adapterId !== (builderProvider ?? [...builderAdapters][0]) ? "Builder provider unity"
            : isIndependentReview(role) && builderAdapters.has(entry.model.adapterId) ? "reviewer independence from the Builder's provider"
            : `model cap (${load(entry)} of ${modelRoleCap} roles used)`;
          discarded.push({ candidateKey: entry.model.candidateKey ?? `${entry.model.adapterId}::${entry.model.modelId}`, reason });
        }
        const restriction = `Strict model cap (${modelRoleCap}): every qualified model for this role already holds ${modelRoleCap} roles.`;
        result = { entry: null, reasonKind: "model_cap", capLimit: modelRoleCap, capRestriction: restriction, capDiscarded: discarded,
          strictCapReason: `${restriction} The team is incomplete for this seat; no qualified candidate remains without exceeding the cap.` };
      }
    }
    // S6: no usable evidence assignment for this role (none at all, independence unmet without a ladder seat, no room under the
    // cap): the standard candidates are tried, in list order, under the rules this loop applies to every candidate.
    if (standard && !result?.entry) {
      // The cause of the fallback is known here: what kept evidence from seating the role.
      const evidenceList = rolePool.reviewerRanked ?? rolePool.fullRanked ?? rolePool.ranked ?? rolePool.pool;
      const cause = independenceUnmet || result?.reasonKind === "reviewer_independence" ? STANDARD_FALLBACK_CAUSES.independence
        : result?.reasonKind === "model_cap" || result?.reasonKind === "phase_budget" ? STANDARD_FALLBACK_CAUSES.modelCap
        : !evidenceList.length && standard.unreachableEvidence?.some(model => isModelCompatibleWithRole(model, role, catalog)) ? STANDARD_FALLBACK_CAUSES.unavailable
        : STANDARD_FALLBACK_CAUSES.noEvidence;
      const picked = pickStandardSeat(role, cause);
      if (picked.seat) result = picked.seat;
      else if (picked.reason) standardDiagnosis[role] = picked.reason;
    }
    // Owner decision 2026-12-07, step b of the ladder, in-loop only when no other provider can supply this role at all (no qualified or floor-clearing
    // candidate of another provider, none merely out of quota): nothing the later feasibility and repair passes do can seat it across providers, and a
    // mandatory review seat must not lose its model slot to the light roles that follow. Otherwise seatSameProviderReviewers runs last.
    if (sameProvider && independenceUnmet && !ladder && !result?.entry && result?.reasonKind === "reviewer_independence" && sameProviderAllowedFor(role, projectDemand)
      && ![...exhaustedAdapters].some(adapter => !builderAdapters.has(adapter))
      && !(qualifiedByRole.get(role) ?? []).some(entry => !builderAdapters.has(entry.model.adapterId))
      && !(rolePool.reviewerRanked ?? rolePool.fullRanked ?? rolePool.ranked ?? rolePool.pool).some(entry => !builderAdapters.has(entry.model.adapterId) && roleFitScore(entry) != null && roleFitScore(entry) >= rolePool.floor)) {
      const sibling = sameProviderIndependence(role, nonExhaustedWhenAvailable(rolePool.reviewerRanked ?? rolePool.fullRanked ?? rolePool.ranked ?? rolePool.pool), rolePool.floor, builderAdapters,
        { builderModelKeys, usage: modelUsage, cap: HARD_MODEL_ROLE_CAP, choose: withRoom => chooseSameProvider(role, withRoom),
          classFilter: siblings => demandingClassCandidates(siblings, eligibleModels, role, rolePool.floor) });
      if (sibling?.entry) result = { entry: sibling.entry, reasonKind: "independent_provider", independenceReason: sibling.reason, independenceLevel: sibling.level };
    }
    if (result) {
      result.evidenceGap = result.entry && !result.standard ? seatEvidenceGapOf(rolePool, result.entry) : null;
      result.classReason = classRestricted ? "Demanding class guard: excluded bottom-third AA intelligence models while stronger qualified candidates exist." : null;
      // Existing unchanged two-role demanding overrides keep their legacy reason.
      result.capReason = !costOnlyExplanation && modelRoleCap > baseModelRoleCap && result.entry
        && (modelUsage.get(capKey(result.entry.model)) ?? 0) === 1
        ? [result.strictCapReason,
          lightSecondRole && secondRoleKeys.has(capKey(result.entry.model)) && !result.strictCapReason?.includes("exceeded")
            ? "Light role took a second role on a cheaper qualified model instead of seating a pricier free one."
            : "Evidence/band reuse: this qualified resource holds a second role instead of a primary evidence gap or wrong-band spill."].filter(Boolean).join(" ")
        : strictModelCap ? result.strictCapReason ?? null : (modelRoleCap !== 2 || classRestricted || hasCatalog || isLightRole(role)) && result.entry && (modelUsage.get(capKey(result.entry.model)) ?? 0) >= modelRoleCap
        ? `Model cap overflow: retained a qualified model beyond the scaled cap of ${modelRoleCap} instead of crossing role classes or cost safeguards.` : null;
      result.costRestricted = costRestricted;
      result.totalVolume = totalVolume;
      result.projectDemand = projectDemand;
      result.providerVolumeBefore = Object.fromEntries(providerRoleUsage);
      result.reserveReason = reservePool.reason;
      result.builderProviderReason = isBuilder(role) && builderProvider
        ? order.filter(isBuilder).length === 1
          ? `Builder provider reservation: selected ${builderProvider}, the only qualified Builder provider that preserves reviewer independence.`
          : `Builder provider reservation: shared ${builderProvider} to preserve reviewer independence; selected the common qualified provider with the most paced quota headroom.`
        : reviewerInfeasible ? `Reviewer feasibility: ${[...reviewerInfeasible].join(", ")} left out as Builder provider because no floor-qualified independent Reviewer candidate would remain on another provider; a qualified Builder on another provider exists.` : null;
      result.independenceSelected = isIndependentReview(role) && builderAdapters.size > 0 && !independenceUnmet;
      result.modelUsageSnapshot = modelUsageSnapshot;
      result.providerUsageSnapshot = providerUsageSnapshot;
      if (!result.standard) result.selection = buildSelectionEvidence({
        modelRoleCap, capOf, result, ranked: evidenceRanked, outsideBand: rolePool.outsideBand ?? [], pool: isBuilder(role) ? beforeBuilderCost : classRestricted ? beforeClassPool : pool, role,
        modelUsage: modelUsageSnapshot, providerTechnicalUsage: providerUsageSnapshot,
        reviewerBuilderAdapter: isIndependentReview(role) ? builderAdapters : null, volumes, excluded: rolePool.evidenceExcluded ?? null
      });
      if (!result.entry) {
        results[role] = result;
        continue;
      }
      // L126: the provider technical cap is a soft target. A seat that takes the provider past it stays valid, but the team
      // result records why, which alternatives were evaluated and why each was discarded. The strict model cap is never relaxed.
      if (result.selection && TECHNICAL_ROLES.includes(role)
        && (providerTechnicalUsage.get(result.entry.model.adapterId) ?? 0) >= MAX_TECHNICAL_ROLES_PER_PROVIDER) {
        result.selection.providerCapExcess = providerCapExcessTrace(result, role, providerTechnicalUsage.get(result.entry.model.adapterId) ?? 0);
      }
      if (balancing && !result.standard) {
        const unbalancedResult = assignOneRole({ modelRoleCap, floor: rolePool.floor, role, pool: unbalanced, fullRanked: null, better,
          modelUsage, providerTechnicalUsage, reviewerBuilderAdapter: isIndependentReview(role) ? builderAdapters : null,
          sortWithinAllowed: makeSorter(role, modelUsage, providerTechnicalUsage), mode });
        const previous = unbalancedResult?.entry ?? unbalanced[0];
        if (previous && previous.model.adapterId !== result.entry.model.adapterId) {
          const id = previous.model.adapterId;
          result.balanceReason = `Quota balancing: ${id} holds ${(providerRoleUsage.get(id) ?? 0).toFixed(2)}/${totalVolume.toFixed(2)} relative work volume; selected ${result.entry.model.adapterId} for its quota share.`;
        }
      }
      recordSeat(role, result.entry.model, volume);
    }
    results[role] = result;
  }
  if (costOnlyExplanation) return { results, modelUsage, providerTechnicalUsage, standardDiagnosis };
  // S13: bands are preferences; never leave stronger Builder aptitude doing
  // light work when a true exchange preserves every hard assignment gate.
  // Every exchange strictly raises one Builder's fit; the finite candidate
  // set terminates. Revisit earlier light roles after other Builders improve.
  let exchanged;
  do {
    exchanged = false;
    for (const lightRole of order.filter(isLightRole)) {
      const light = results[lightRole];
      if (!light?.entry || light.standard) continue;
      for (const builderRole of order.filter(isBuilder)) {
        const builder = results[builderRole];
        if (!builder?.entry || builder.standard) continue;
        const forBuilder = qualifiedByRole.get(builderRole).find(entry => modelKey(entry.model) === modelKey(light.entry.model));
        const builderFit = roleFitScore(builder.entry);
        const challengerFit = forBuilder && roleFitScore(forBuilder);
        if (!Number.isFinite(builderFit) || !Number.isFinite(challengerFit)
          || challengerFit - builderFit < BUILDER_FIT_MARGIN) continue;
        const builderPool = rolePools.find(entry => entry.role === builderRole);
        const lightPool = rolePools.find(entry => entry.role === lightRole);
        if (evidenceGapOf(builderPool, forBuilder) && !evidenceGapOf(builderPool, builder.entry)) continue;
        const proposedBuilders = new Set(order.filter(isBuilder).map(role =>
          (role === builderRole ? forBuilder : results[role]?.entry)?.model.adapterId).filter(Boolean));
        if (proposedBuilders.size > 1 || order.filter(isIndependentReview).some(role =>
          proposedBuilders.has(results[role]?.entry?.model.adapterId))) continue;
        // Recount actual seats: earlier exchanges may have changed occupancy.
        const occupied = new Map();
        for (const role of order) {
          if (role === builderRole || role === lightRole || !results[role]?.entry) continue;
          const key = capKey(results[role].entry.model);
          occupied.set(key, (occupied.get(key) ?? 0) + 1);
        }
        const builderKey = capKey(forBuilder.model);
        if ((occupied.get(builderKey) ?? 0) >= 2) continue;
        occupied.set(builderKey, (occupied.get(builderKey) ?? 0) + 1);
        const feasibleLight = qualifiedByRole.get(lightRole).filter(entry => {
          if ((occupied.get(capKey(entry.model)) ?? 0) >= 2
            || (evidenceGapOf(lightPool, entry) && !evidenceGapOf(lightPool, light.entry))) return false;
          if (isIndependentReview(lightRole) && proposedBuilders.has(entry.model.adapterId)) return false;
          // Preserve phase provider workload; cheaper sharing cannot bypass it.
          if (phaseBudgeted) {
            const delta = new Map();
            for (const [model, volume] of [
              [builder.entry.model, -roleWorkVolume(builderRole, volumes)],
              [light.entry.model, -roleWorkVolume(lightRole, volumes)],
              [forBuilder.model, roleWorkVolume(builderRole, volumes)],
              [entry.model, roleWorkVolume(lightRole, volumes)]
            ]) delta.set(model.adapterId, (delta.get(model.adapterId) ?? 0) + volume);
            if ([...delta.values()].some(value => value > 1e-9)) return false;
          }
          return true;
        });
        // R3: sharing counts as room. Unknown prices cannot beat a known cheap resource.
        const lightReserve = reserveCandidates(feasibleLight, lightRole, priceTiers);
        const quotaLight = availableQuotaCandidates(lightReserve.pool).filter(entry => !entry.quotaExhausted);
        const priced = quotaLight.filter(entry => Number.isFinite(listPrice(entry.model)))
          .sort((a, b) => listPrice(a.model) - listPrice(b.model)
            || modelKey(a.model).localeCompare(modelKey(b.model)));
        const forLight = priced[0] ?? quotaLight.find(entry => modelKey(entry.model) === modelKey(builder.entry.model));
        if (!forLight) continue;
        exchanged = true;
        for (const [entry, delta] of [[builder.entry, -1], [light.entry, -1], [forBuilder, 1], [forLight, 1]]) {
          const key = capKey(entry.model);
          modelUsage.set(key, (modelUsage.get(key) ?? 0) + delta);
          const provider = entry.model.adapterId;
          providerTechnicalUsage.set(provider, (providerTechnicalUsage.get(provider) ?? 0) + delta);
        }
        for (const [role, result, entry, rolePool] of [
          [builderRole, builder, forBuilder, builderPool], [lightRole, light, forLight, lightPool]
        ]) {
          result.entry = entry;
          result.evidenceGap = seatEvidenceGapOf(rolePool, entry);
          result.reasonKind = "builder-light-exchange";
          result.costRestricted = false;
          result.poolSize = qualifiedByRole.get(role).length;
          result.balanceReason = null;
          result.bandReason = null;
          result.reserveReason = role === lightRole ? lightReserve.reason
            : reserveCandidates([entry], role, priceTiers).reason;
          // Retain an overflow as historical evidence, not as the new seat's cause.
          const previousOverflow = /exceeded|overflow/i.test(result.strictCapReason ?? result.capReason ?? "")
            ? result.strictCapReason ?? result.capReason : null;
          result.strictCapReason = null;
          result.capReason = [previousOverflow ? `Before exchange: ${previousOverflow}` : null,
            "Builder/light-role exchange: measured Builder fit improves by at least the margin; light work shares the cheapest qualified resource with room while floors, independence and the two-role cap remain satisfied."].filter(Boolean).join(" ");
          result.modelUsageSnapshot = new Map(modelUsage);
          result.modelUsageSnapshot.set(capKey(entry.model), (modelUsage.get(capKey(entry.model)) ?? 0) - 1);
          result.providerUsageSnapshot = new Map(providerTechnicalUsage);
          result.providerUsageSnapshot.set(entry.model.adapterId, (providerTechnicalUsage.get(entry.model.adapterId) ?? 0) - 1);
          result.providerVolumeBefore = {};
          for (const peer of order) {
            const model = peer === builderRole ? forBuilder.model : peer === lightRole ? forLight.model : results[peer]?.entry?.model;
            if (peer !== role && model) result.providerVolumeBefore[model.adapterId] =
              (result.providerVolumeBefore[model.adapterId] ?? 0) + roleWorkVolume(peer, volumes);
          }
          result.selection = buildSelectionEvidence({ modelRoleCap: 2,
            result, ranked: rolePool.evidenceOriginal ?? rolePool.reviewerRanked ?? rolePool.fullRanked ?? rolePool.ranked ?? rolePool.pool,
            pool: qualifiedByRole.get(role), role, modelUsage: result.modelUsageSnapshot,
            providerTechnicalUsage: result.providerUsageSnapshot, reviewerBuilderAdapter: isIndependentReview(role) ? proposedBuilders : null,
            volumes, excluded: rolePool.evidenceExcluded ?? null });
        }
      }
    }
  } while (exchanged);
  const composition = repairEvidenceGaps();
  traceFinalProviderExcess();
  if (sameProvider) seatSameProviderReviewers();
  return { results, modelUsage, providerTechnicalUsage, standardDiagnosis, composition, substitutions: substitutionAlternatives() };

  /** Sets aside every review seat the in-loop step b gave (usage released, seat empty for independence); returns what is needed to restore it. */
  function setAsideSameProviderSeats() {
    const aside = [];
    for (const role of order.filter(isIndependentReview)) {
      const held = results[role];
      if (!held?.entry || held.independenceLevel !== "alternative") continue;
      aside.push({ role, saved: { ...held } });
      const model = held.entry.model;
      const provider = model.adapterId;
      providerRoleUsage.set(provider, (providerRoleUsage.get(provider) ?? 0) - roleWorkVolume(role, volumes));
      modelUsage.set(capKey(model), (modelUsage.get(capKey(model)) ?? 0) - 1);
      providerTechnicalUsage.set(provider, (providerTechnicalUsage.get(provider) ?? 0) - 1);
      const { independenceLevel, independenceReason, selection, ...rest } = held;
      results[role] = { ...rest, entry: null, evidenceGap: null, reasonKind: "reviewer_independence" };
    }
    return aside;
  }

  /** A seat set aside gets its original record back when its model is still free and is not a Builder's own; any other goes through step b again. */
  function restoreSameProviderSeats(aside) {
    const builderKeys = new Set(order.filter(isBuilder).map(role => results[role]?.entry && capKey(results[role].entry.model)).filter(Boolean));
    for (const { role, saved } of aside) {
      const model = saved.entry.model;
      const key = capKey(model);
      if (results[role].entry || builderKeys.has(key) || (modelUsage.get(key) ?? 0) >= HARD_MODEL_ROLE_CAP) continue;
      results[role] = saved;
      recordSeat(role, model, roleWorkVolume(role, volumes));
    }
  }

  /**
   * Step b of the independence ladder (owner decision 2026-12-07), applied last: after the cross-provider assignment, the Builder/Reviewer
   * feasibility clause and the repair passes had every chance to seat a review role on another provider. A review seat that is still empty
   * for independence takes a different model of the Builder's provider (never the Builder's own), above its role floor and under the hard
   * model cap, labelled `alternative` independence. Nothing else in the team moves.
   */
  function seatSameProviderReviewers() {
    const builders = order.filter(isBuilder).map(role => results[role]?.entry?.model).filter(Boolean);
    if (!builders.length) return;
    const builderProviders = new Set(builders.map(model => model.adapterId));
    const builderModelKeys = new Set(builders.map(model => capKey(model)));
    // A provider out of quota for now is a wait for that provider (it returns), not an absent one: independence across providers stays first.
    if ([...exhaustedAdapters].some(adapter => !builderProviders.has(adapter))) return;
    for (const role of order.filter(isIndependentReview)) {
      const held = results[role];
      if (!held || held.entry || held.reasonKind !== "reviewer_independence" || !sameProviderAllowedFor(role, projectDemand)) continue;
      const rolePool = rolePools.find(entry => entry.role === role);
      const candidates = rolePool.reviewerRanked ?? rolePool.fullRanked ?? rolePool.ranked ?? rolePool.pool;
      // Another provider that qualifies but is out of quota for now keeps the wait: independence across providers comes first, and the
      // quota rules (not this step) decide when it is reachable again. Only a provider with no qualifying model at all frees the step.
      if (candidates.some(entry => !builderProviders.has(entry.model.adapterId) && roleFitScore(entry) != null && roleFitScore(entry) >= rolePool.floor)) continue;
      const viable = nonExhaustedWhenAvailable(candidates);
      const usage = new Map();
      for (const peer of order) if (results[peer]?.entry) usage.set(capKey(results[peer].entry.model), (usage.get(capKey(results[peer].entry.model)) ?? 0) + 1);
      const sibling = sameProviderIndependence(role, viable, rolePool.floor, builderProviders, { builderModelKeys, usage, cap: HARD_MODEL_ROLE_CAP, choose: withRoom => chooseSameProvider(role, withRoom),
        classFilter: siblings => demandingClassCandidates(siblings, eligibleModels, role, rolePool.floor) });
      if (sibling?.entry) {
        Object.assign(held, { entry: sibling.entry, reasonKind: "independent_provider", independenceReason: sibling.reason, independenceLevel: sibling.level });
        recordSeat(role, sibling.entry.model, roleWorkVolume(role, volumes));
      } else if (sibling?.capped) {
        Object.assign(held, { reasonKind: "model_cap", capLimit: HARD_MODEL_ROLE_CAP,
          capRestriction: `Strict model cap (${HARD_MODEL_ROLE_CAP}): every different model of the Builder's provider that qualifies for this review role already holds ${HARD_MODEL_ROLE_CAP} roles.`, capDiscarded: [],
          strictCapReason: `Strict model cap (${HARD_MODEL_ROLE_CAP}): every qualified different model of the Builder's provider already holds ${HARD_MODEL_ROLE_CAP} roles; the Builder's own model is never a reviewer. The team is incomplete for this seat.` });
      }
    }
  }

  /**
   * T12 (Official Team Readiness, slice 13 minimum): for each seated role, every candidate of its ranking substituted, alone, into the
   * FINAL composition. A candidate is admitted only when the composer's own gates still hold for the whole team: the eligibility gates
   * of the composition search (role floor, evidence guard, class restriction, quota; the same derivation as its candidate options) and
   * compositionBlockCause (the search's hard gate: the model cap of HARD_MODEL_ROLE_CAP by cap identity, so effort variants and dated
   * snapshots are one physical model; Builder provider unity; Builder and independent-review provider independence). A rejected
   * candidate names its blocking cause. The soft provider target (F6, never a gate) is reported, never enforced. Read-only: nothing
   * here changes a seat. A standard-list seat lists the other accessible models of the same list (its own billing and generation gates).
   */
  function substitutionAlternatives() {
    const seatsNow = order.filter(role => results[role]?.entry).map(role => ({ role, model: results[role].entry.model }));
    const builderRoles = new Set(order.filter(isBuilder));
    const reviewRoles = new Set(order.filter(isIndependentReview));
    const builderProviderLimit = Math.max(1, new Set(seatsNow.filter(seat => builderRoles.has(seat.role)).map(seat => seat.model.adapterId)).size);
    const classKeys = new Map();
    const classAllowed = (role, rolePool, entry) => {
      if (!classKeys.has(role)) {
        classKeys.set(role, new Set(evidenceFeasibleCandidates(qualifiedByRole.get(role), rolePool, role,
          { builderAdapters: new Set(), builderProvider: null, eligibleModels }).map(peer => modelKey(peer.model))));
      }
      return classKeys.get(role).has(modelKey(entry.model));
    };
    const stateWithout = role => {
      const usage = new Map(), builderProviders = new Map(), reviewProviders = new Map(), holders = new Map();
      for (const seat of seatsNow.filter(peer => peer.role !== role)) {
        usage.set(capKey(seat.model), (usage.get(capKey(seat.model)) ?? 0) + 1);
        holders.set(capKey(seat.model), [...(holders.get(capKey(seat.model)) ?? []), seat.role]);
        if (builderRoles.has(seat.role)) builderProviders.set(seat.model.adapterId, (builderProviders.get(seat.model.adapterId) ?? 0) + 1);
        if (reviewRoles.has(seat.role)) reviewProviders.set(seat.model.adapterId, (reviewProviders.get(seat.model.adapterId) ?? 0) + 1);
      }
      return { usage, builderProviders, reviewProviders, holders, hardCap: HARD_MODEL_ROLE_CAP, builderRoles, reviewRoles, independenceRequired, builderProvider, builderProviderLimit };
    };
    const detailOf = (cause, role, model, state) => {
      if (cause === "model_cap") return `${model.adapterId}/${model.modelId} is one physical model with seats already held by ${(state.holders.get(capKey(model)) ?? []).join(", ")}: the cap is ${HARD_MODEL_ROLE_CAP} roles per physical model (an effort does not make another model)`;
      if (cause === "builder_provider_unity") return `every Builder role stays on one provider (${builderProvider ?? [...state.builderProviders.keys()].join(", ")})`;
      if (cause === "reviewer_independence") return builderRoles.has(role)
        ? `the Builder cannot share a provider with a seated independent-review role (${model.adapterId})`
        : `an independent-review role cannot share a Builder's provider (${model.adapterId})`;
      return null;
    };
    const ELIGIBILITY_DETAIL = {
      below_role_floor: "does not clear this role's quality floor",
      evidence_gap: "has an evidence gap in a primary capability of this role",
      class_restriction: "is outside this role's class restriction",
      quota_exhausted: "its provider quota is exhausted"
    };
    const out = {};
    for (const role of order) {
      const result = results[role];
      if (!result?.entry) continue;
      const rolePool = rolePools.find(entry => entry.role === role);
      const state = stateWithout(role);
      const currentKey = modelKey(result.entry.model);
      const technicalAfter = model => TECHNICAL_ROLES.includes(role)
        ? seatsNow.filter(seat => seat.role !== role && TECHNICAL_ROLES.includes(seat.role) && seat.model.adapterId === model.adapterId).length + 1 : null;
      const ranking = result.standard
        ? (standardFor.get(role) ?? []).map(model => ({ model, standard: true }))
        : (rolePool.evidenceOriginal ?? rolePool.reviewerRanked ?? rolePool.fullRanked ?? rolePool.ranked ?? rolePool.pool);
      const seen = new Set();
      const ranked = ranking.filter(entry => !seen.has(modelKey(entry.model)) && seen.add(modelKey(entry.model)));
      const admitted = [], blocked = [];
      ranked.forEach((entry, index) => {
        const key = modelKey(entry.model);
        if (key === currentKey) return;
        const row = { adapterId: entry.model.adapterId, modelId: entry.model.modelId, candidateKey: entry.model.candidateKey ?? key, rank: index + 1, ...(entry.standard ? { standard: true } : {}) };
        let cause = null;
        if (!entry.standard) {
          const held = qualifiedByRole.get(role).find(peer => modelKey(peer.model) === key);
          cause = rolePool.evidenceExcluded?.has(key) ? "evidence_gap" : !held ? "below_role_floor" : evidenceGapOf(rolePool, held) ? "evidence_gap"
            : held.quotaExhausted ? "quota_exhausted" : !classAllowed(role, rolePool, held) ? "class_restriction" : null;
          if (cause) { blocked.push({ ...row, cause, detail: ELIGIBILITY_DETAIL[cause] }); return; }
        }
        cause = compositionBlockCause(state, role, { family: capKey(entry.model), adapterId: entry.model.adapterId });
        if (cause) { blocked.push({ ...row, cause, detail: detailOf(cause, role, entry.model, state) }); return; }
        const after = technicalAfter(entry.model);
        admitted.push({ ...row, ...(after != null && after > MAX_TECHNICAL_ROLES_PER_PROVIDER
          ? { softProviderTarget: { target: MAX_TECHNICAL_ROLES_PER_PROVIDER, technicalRolesAfter: after, exceeded: true } } : {}) });
      });
      const seatRank = ranked.findIndex(entry => modelKey(entry.model) === currentKey);
      out[role] = { seatRank: seatRank >= 0 ? seatRank + 1 : null, ranking: result.standard ? "standard_list" : "role_ranking", admitted, blocked };
    }
    return out;
  }

  /**
   * F6: the provider technical target is soft, and its trace describes the FINAL team. After the greedy pass, the exchanges, the repairs
   * and the composition search, every technical seat that takes a provider past the target (in assignment order) carries the trace, and so
   * does every seat a repair step placed on a provider above the target: those seats were moved after the greedy pass wrote its trace, or
   * rebuilt their evidence without it. A trace the greedy pass wrote stays byte for byte when it still describes the seat; a trace on a
   * provider that ended at or below the target (a repair moved seats away) is removed, never left stale. Additive: no other field changes.
   */
  function traceFinalProviderExcess() {
    const held = new Map();
    for (const role of order) {
      if (TECHNICAL_ROLES.includes(role) && results[role]?.entry) held.set(results[role].entry.model.adapterId, [...(held.get(results[role].entry.model.adapterId) ?? []), role]);
    }
    for (const [provider, roles] of held) {
      roles.forEach((role, index) => {
        const result = results[role];
        if (!result.selection) return;
        const placedByRepair = ["cap-repair", "evidence-gap-repair", "builder-light-exchange"].includes(result.reasonKind);
        if (roles.length <= MAX_TECHNICAL_ROLES_PER_PROVIDER || (index < MAX_TECHNICAL_ROLES_PER_PROVIDER && !placedByRepair)) {
          delete result.selection.providerCapExcess;
          return;
        }
        const beyondTarget = index >= MAX_TECHNICAL_ROLES_PER_PROVIDER;
        if (beyondTarget && result.selection.providerCapExcess?.providerRolesAfter === index + 1) return;
        // A seat beyond the target keeps "role number k"; a repair-placed seat inside the first three reports the provider's final total.
        const trace = providerCapExcessTrace(result, role, beyondTarget ? index : roles.length - 1);
        trace.reason = `Soft provider target of ${MAX_TECHNICAL_ROLES_PER_PROVIDER} technical roles exceeded: ${provider} holds ${roles.length} technical roles in the final team; ${role} ${beyondTarget ? `is its role number ${index + 1}` : "is one of them"}${placedByRepair ? `, placed there by the ${result.reasonKind} step` : ""}; the alternatives below were discarded and a seat is never moved to a costlier or weaker model only to respect the target.`;
        result.selection.providerCapExcess = trace;
      });
    }
    for (const role of order) {
      const result = results[role];
      if (!result?.entry && result?.selection?.providerCapExcess) delete result.selection.providerCapExcess;
    }
  }

  /**
   * S14 gap repair: teams are chosen jointly. The greedy role order may let earlier roles take the measured resource
   * first, so a later seat is left with a relative primary-capability gap that activation refuses. For each such seat,
   * seat a floor-qualified resource that has the evidence; when that resource is full (two roles), move one of its
   * seats to a gap-free floor-qualified replacement first, preferring the smallest drop in measured fit, then the
   * price band of the moved seat's tier, then list price. Every hard gate stays: floors, reviewer independence, one
   * Builder provider, quota, class restriction, phase workload and two roles per resource. Two passes at most.
   */
  function repairEvidenceGaps() {
    const roleOf = role => rolePools.find(entry => entry.role === role);
    // Same derivation as applyEvidenceGuard (evidenceFeasibleCandidates): the class restriction comes from the gap-free list.
    let classKeys = new Map();
    const classAllowed = (role, entry) => {
      if (!classKeys.has(role)) {
        // A Builder keeps no provider filter: a repair may move the Builder provider, and proposalHolds decides unity.
        const builderAdapters = isBuilder(role) ? new Set() : new Set(order.filter(isBuilder).map(peer => results[peer]?.entry?.model.adapterId).filter(Boolean));
        classKeys.set(role, new Set(evidenceFeasibleCandidates(qualifiedByRole.get(role), roleOf(role), role, { builderAdapters, builderProvider: null, eligibleModels })
          .map(candidate => modelKey(candidate.model))));
      }
      return classKeys.get(role).has(modelKey(entry.model));
    };
    const seated = role => results[role]?.entry && !results[role].standard;
    const gapOfSeat = role => seated(role) ? evidenceGapOf(roleOf(role), results[role].entry) : null;
    const usageOf = (proposed, key) => order.filter(role => proposed[role]).filter(role => capKey(proposed[role].model) === key).length;
    const currentSeats = () => Object.fromEntries(order.filter(role => results[role]?.entry).map(role => [role, results[role].entry]));
    // A candidate for `role` under every hard gate except occupancy, which the whole proposal checks below.
    const eligible = (role, entry) => {
      const held = qualifiedByRole.get(role).find(candidate => modelKey(candidate.model) === modelKey(entry.model));
      return held && !evidenceGapOf(roleOf(role), held) && !held.quotaExhausted && classAllowed(role, held) ? held : null;
    };
    const proposalHolds = (proposed, changed) => {
      for (const entry of Object.values(proposed)) if (usageOf(proposed, capKey(entry.model)) > 2) return false;
      const builderProviders = new Set(order.filter(isBuilder).map(role => proposed[role]?.model.adapterId).filter(Boolean));
      const before = new Set(order.filter(isBuilder).map(role => results[role]?.entry?.model.adapterId).filter(Boolean));
      if (builderProviders.size > Math.max(1, before.size)) return false;
      if (order.filter(isIndependentReview).some(role => proposed[role] && builderProviders.has(proposed[role].model.adapterId))) return false;
      if (phaseBudgeted) {
        const delta = new Map();
        for (const role of changed) {
          const volume = roleWorkVolume(role, volumes);
          if (results[role].entry) delta.set(results[role].entry.model.adapterId, (delta.get(results[role].entry.model.adapterId) ?? 0) - volume);
          delta.set(proposed[role].model.adapterId, (delta.get(proposed[role].model.adapterId) ?? 0) + volume);
        }
        if ([...delta.values()].some(value => value > 1e-9)) return false;
      }
      return true;
    };
    const price = entry => Number.isFinite(listPrice(entry.model)) ? listPrice(entry.model) : Infinity;
    const compare = (a, b) => a.drop - b.drop || a.band - b.band || a.price - b.price || a.key.localeCompare(b.key);
    const planFor = gapRole => {
      const gap = gapOfSeat(gapRole);
      const seats = currentSeats();
      const measured = qualifiedByRole.get(gapRole).map(entry => eligible(gapRole, entry)).filter(Boolean)
        .filter(entry => modelKey(entry.model) !== modelKey(results[gapRole].entry.model));
      const options = [];
      for (const resource of measured) {
        const key = capKey(resource.model);
        const proposedBase = { ...seats, [gapRole]: resource };
        if (usageOf(seats, key) < 2) {
          if (proposalHolds(proposedBase, [gapRole])) {
            const bandPool = rolePriceCandidates(measured, gapRole, priceTiers);
            options.push({ moves: [], resource, drop: -(roleFitScore(resource) ?? 0), band: bandPool.includes(resource) ? 0 : 1, price: price(resource), key: modelKey(resource.model) });
          }
          continue;
        }
        for (const heldRole of order.filter(role => role !== gapRole && seated(role)
          && capKey(results[role].entry.model) === key)) {
          const candidates = qualifiedByRole.get(heldRole).map(entry => eligible(heldRole, entry)).filter(Boolean)
            .filter(entry => capKey(entry.model) !== key);
          const bandPool = rolePriceCandidates(candidates, heldRole, priceTiers);
          const currentFit = roleFitScore(results[heldRole].entry);
          for (const replacement of candidates) {
            const proposed = { ...proposedBase, [heldRole]: replacement };
            if (!proposalHolds(proposed, [gapRole, heldRole])) continue;
            const fit = roleFitScore(replacement);
            options.push({ moves: [{ role: heldRole, entry: replacement }], resource,
              drop: Number.isFinite(currentFit) && Number.isFinite(fit) ? currentFit - fit : 0,
              band: bandPool.includes(replacement) ? 0 : 1, price: price(replacement), key: modelKey(replacement.model) });
          }
        }
      }
      options.sort(compare);
      // Room first: a resource with a free seat needs no move at all.
      return { gap, plan: options.find(option => !option.moves.length) ?? options[0] ?? null };
    };
    const reseat = (role, entry, reason, kind = "evidence-gap-repair") => {
      const result = results[role];
      const rolePool = roleOf(role);
      const previous = result.entry;
      for (const [model, delta] of [[previous?.model, -1], [entry.model, 1]]) {
        if (!model) continue;
        modelUsage.set(capKey(model), (modelUsage.get(capKey(model)) ?? 0) + delta);
        providerTechnicalUsage.set(model.adapterId, (providerTechnicalUsage.get(model.adapterId) ?? 0) + delta);
      }
      classKeys = new Map();
      result.entry = entry;
      result.evidenceGap = seatEvidenceGapOf(rolePool, entry);
      result.reasonKind = kind;
      result.repairReason = reason;
      result.costRestricted = false;
      result.poolSize = qualifiedByRole.get(role).length;
      result.balanceReason = null;
      result.bandReason = null;
      result.strictCapReason = null;
      result.capReason = null;
      result.reserveReason = reserveCandidates([entry], role, priceTiers).reason;
      result.modelUsageSnapshot = new Map(modelUsage);
      result.modelUsageSnapshot.set(capKey(entry.model), (modelUsage.get(capKey(entry.model)) ?? 0) - 1);
      result.providerUsageSnapshot = new Map(providerTechnicalUsage);
      result.providerUsageSnapshot.set(entry.model.adapterId, (providerTechnicalUsage.get(entry.model.adapterId) ?? 0) - 1);
      result.providerVolumeBefore = {};
      for (const peer of order) {
        const model = peer === role ? null : results[peer]?.entry?.model;
        if (model) result.providerVolumeBefore[model.adapterId] = (result.providerVolumeBefore[model.adapterId] ?? 0) + roleWorkVolume(peer, volumes);
      }
      const builderProviders = new Set(order.filter(isBuilder).map(peer => results[peer]?.entry?.model.adapterId).filter(Boolean));
      result.selection = buildSelectionEvidence({ modelRoleCap: 2, result,
        ranked: rolePool.evidenceOriginal ?? rolePool.reviewerRanked ?? rolePool.fullRanked ?? rolePool.ranked ?? rolePool.pool,
        pool: qualifiedByRole.get(role), role, modelUsage: result.modelUsageSnapshot,
        providerTechnicalUsage: result.providerUsageSnapshot, reviewerBuilderAdapter: isIndependentReview(role) ? builderProviders : null,
        volumes, excluded: rolePool.evidenceExcluded ?? null, selected: entry.model });
    };
    // Hard cap repair: a seat left unassigned because every qualified model already holds the cap is completed only by a
    // valid composition: a qualified model with room, or an earlier seat moved to another qualified model with room so the
    // freed model can take it. Same hard gates as the gap repair (floors, class, independence, one Builder provider, quota,
    // phase workload) plus the seat's own cap. When none exists the seat stays incomplete and keeps its restriction.
    const nameOf = entry => entry.model.displayName ?? entry.model.modelId;
    for (const role of order.filter(peer => !results[peer]?.entry && results[peer]?.reasonKind === "model_cap" && results[peer].capRestriction)) {
      const limit = results[role].capLimit;
      const seats = currentSeats();
      const options = [];
      for (const candidate of qualifiedByRole.get(role)) {
        const resource = eligible(role, candidate);
        if (!resource) continue;
        const key = capKey(resource.model);
        const proposedBase = { ...seats, [role]: resource };
        if (usageOf(seats, key) < limit) {
          if (proposalHolds(proposedBase, [role])) {
            options.push({ moves: [], resource, drop: -(roleFitScore(resource) ?? 0), band: 0, price: price(resource), key: modelKey(resource.model) });
          }
          continue;
        }
        for (const heldRole of order.filter(peer => seated(peer) && capKey(results[peer].entry.model) === key)) {
          const candidates = qualifiedByRole.get(heldRole).map(entry => eligible(heldRole, entry)).filter(Boolean)
            .filter(entry => capKey(entry.model) !== key && usageOf(seats, capKey(entry.model)) < limit);
          const bandPool = rolePriceCandidates(candidates, heldRole, priceTiers);
          const currentFit = roleFitScore(results[heldRole].entry);
          for (const replacement of candidates) {
            const proposed = { ...proposedBase, [heldRole]: replacement };
            if (!proposalHolds(proposed, [role, heldRole])) continue;
            const fit = roleFitScore(replacement);
            options.push({ moves: [{ role: heldRole, entry: replacement }], resource,
              drop: Number.isFinite(currentFit) && Number.isFinite(fit) ? currentFit - fit : 0,
              band: bandPool.includes(replacement) ? 0 : 1, price: price(replacement), key: modelKey(replacement.model) });
          }
        }
      }
      options.sort(compare);
      const plan = options.find(option => !option.moves.length) ?? options[0];
      if (!plan) continue;
      const moved = plan.moves[0];
      if (moved) {
        const from = nameOf(results[moved.role].entry);
        reseat(moved.role, moved.entry, `Strict model cap repair: moved from ${from} to ${nameOf(moved.entry)} so ${from} can take ${role}; the replacement is floor-qualified and keeps every hard constraint.`, "cap-repair");
      }
      const restriction = results[role].capRestriction;
      reseat(role, plan.resource, `Strict model cap repair: seated ${nameOf(plan.resource)} for ${role} after the greedy order left it incomplete (${restriction})${moved ? `; ${moved.role} moved to ${nameOf(moved.entry)} to free it` : ""}.`, "cap-repair");
      delete results[role].capRestriction;
      delete results[role].capDiscarded;
      delete results[role].capLimit;
      delete standardDiagnosis[role];
    }
    // The gap passes see the team as the cross-provider rules leave it: a step b review seat sits on the Builder's provider, so it would block a
    // repair that moves a Builder onto the model it holds. Such a seat is set aside for these passes (the cap repair before them and the
    // composition search after them still see it, so its slot is never given away) and seated again straight after.
    const setAside = sameProvider ? setAsideSameProviderSeats() : [];
    for (let pass = 0; pass < 2; pass++) {
      let repaired = false;
      for (const gapRole of order) {
        if (!gapOfSeat(gapRole)) continue;
        const { gap, plan } = planFor(gapRole);
        if (!plan) continue;
        const name = entry => entry.model.displayName ?? entry.model.modelId;
        const former = name(results[gapRole].entry);
        const moved = plan.moves[0];
        const movedFrom = moved ? name(results[moved.role].entry) : null;
        if (moved) {
          reseat(moved.role, moved.entry, `Evidence gap repair: moved from ${movedFrom} to ${name(moved.entry)} so ${movedFrom} can take ${gapRole}, which had no usable ${gap.capability} evidence; the replacement is floor-qualified and keeps every hard constraint.`);
        }
        reseat(gapRole, plan.resource, `Evidence gap repair: seated ${name(plan.resource)} for ${gapRole} because ${former} had no usable ${gap.capability} evidence while this resource does${moved ? `; ${moved.role} moved to ${name(moved.entry)} to free it` : ""}.`);
        repaired = true;
      }
      if (!repaired) break;
    }
    if (setAside.length) { restoreSameProviderSeats(setAside); seatSameProviderReviewers(); }
    return repairComposition();

    /**
     * T38 composition repair. After the greedy pass, the exchanges and the one-move repairs, a seat can stay incomplete because
     * every qualified model holds the hard cap. The greedy order then decides which seats are lost, not the task. This search
     * looks at whole compositions (reseat, swap, choose which seats stay incomplete) inside a fixed node budget and adopts one
     * only when it covers strictly more criticality than the greedy composition; see searchComposition for the objective.
     * Every hard gate stays: floors, evidence guard, class and quota eligibility (only `eligible` candidates are seated), the
     * model cap, Builder provider unity, Reviewer independence and phase workload. It never seats an unqualified model.
     */
    function repairComposition() {
      const incompleteNow = order.filter(role => !results[role]?.entry && results[role]?.reasonKind === "model_cap");
      if (!incompleteNow.length) return null;
      const fixed = order.filter(role => results[role]?.entry && results[role].standard)
        .map(role => ({ role, adapterId: results[role].entry.model.adapterId, family: capKey(results[role].entry.model) }));
      // The search moves Builders and Reviewers together, so the class restriction cannot depend on where the greedy pass happened to
      // seat the Builders: it is derived from the gap-free list without a provider filter, and independence is a search constraint.
      const compositionClassKeys = new Map();
      const eligibleForComposition = (role, candidate) => {
        if (!compositionClassKeys.has(role)) {
          compositionClassKeys.set(role, new Set(evidenceFeasibleCandidates(qualifiedByRole.get(role), roleOf(role), role,
            { builderAdapters: new Set(), builderProvider: null, eligibleModels }).map(entry => modelKey(entry.model))));
        }
        const held = qualifiedByRole.get(role).find(entry => modelKey(entry.model) === modelKey(candidate.model));
        return held && !evidenceGapOf(roleOf(role), held) && !held.quotaExhausted && compositionClassKeys.get(role).has(modelKey(held.model)) ? held : null;
      };
      const fit = entry => { const value = roleFitScore(entry); return Number.isFinite(value) ? value : 0; };
      const priceOf = entry => Number.isFinite(listPrice(entry.model)) ? listPrice(entry.model) : 1e6;
      const movable = [];
      for (const role of order) {
        const current = results[role]?.entry && !results[role].standard ? results[role].entry : null;
        if (!current && !incompleteNow.includes(role)) continue;
        const entries = new Map();
        for (const candidate of qualifiedByRole.get(role)) {
          const held = eligibleForComposition(role, candidate);
          if (held) entries.set(modelKey(held.model), held);
        }
        if (current && !entries.has(modelKey(current.model))) entries.set(modelKey(current.model), current);
        if (!entries.size) continue;
        const list = [...entries.values()];
        const inBand = new Set(rolePriceCandidates(list, role, priceTiers).map(entry => modelKey(entry.model)));
        // Aptitude regret: how far the candidate's fit falls below the role's best eligible fit, beyond the role's own near-equivalence
        // band (inside the band candidates are equivalent and efficiency decides). It never depends on the greedy seat.
        // F6: a cost-sensitive (light) role measures the regret against the best candidate of its own price band when the band holds
        // one, so a model of a higher band can neither make the in-band candidates look like a loss nor win the seat on regret alone.
        const costSensitive = isLightRole(role);
        const reference = costSensitive && inBand.size ? list.filter(entry => inBand.has(modelKey(entry.model))) : list;
        const bestFit = Math.max(...reference.map(fit));
        const band = nearEquivalenceBandFor(role);
        const regret = entry => bestFit > 0 ? Math.max(0, (bestFit - fit(entry)) / bestFit - band) : 0;
        const options = list.map(entry => ({ key: modelKey(entry.model), entry, adapterId: entry.model.adapterId, family: capKey(entry.model),
          fit: fit(entry), loss: toMicro(regret(entry)), bandMiss: inBand.has(modelKey(entry.model)) ? 0 : 1,
          costBand: costSensitive && !inBand.has(modelKey(entry.model)) ? 1 : 0, price: priceOf(entry) }))
          .sort((a, b) => a.costBand - b.costBand || a.loss - b.loss || a.bandMiss - b.bandMiss || a.price - b.price || a.key.localeCompare(b.key));
        movable.push({ role, options, currentKey: current ? modelKey(current.model) : null });
      }
      const floorOf = role => roleOf(role)?.floor;
      const criticality = compositionCriticality(order, floorOf);
      const builderRoles = new Set(order.filter(isBuilder));
      const reviewRoles = new Set(order.filter(isIndependentReview));
      const builderProviderLimit = Math.max(1, new Set(order.filter(isBuilder).map(role => results[role]?.entry?.model.adapterId).filter(Boolean)).size);
      const phaseVolumes = phaseBudgeted ? new Map() : null;
      if (phaseVolumes) for (const role of order) {
        const model = results[role]?.entry?.model;
        if (model) phaseVolumes.set(model.adapterId, (phaseVolumes.get(model.adapterId) ?? 0) + roleWorkVolume(role, volumes));
      }
      const search = searchComposition({ movable, fixed, criticality, builderRoles, reviewRoles, independenceRequired, builderProvider,
        builderProviderLimit, hardCap: HARD_MODEL_ROLE_CAP, shares, volumeOf: role => roleWorkVolume(role, volumes), phaseVolumes,
        baselineKeys: new Map(movable.map(entry => [entry.role, entry.currentKey])), maxNodes: compositionBudget,
        technicalRoles: new Set(TECHNICAL_ROLES), providerTarget: MAX_TECHNICAL_ROLES_PER_PROVIDER });
      const num = value => Math.round(value) / MICRO;
      const nameOf = entry => entry.model.displayName ?? entry.model.modelId;
      const adopted = Boolean(search.best);
      const before = Object.fromEntries(movable.map(entry => [entry.role, entry.currentKey]));
      const changes = adopted ? movable.filter(entry => (search.best.assignment.get(entry.role)?.key ?? null) !== entry.currentKey) : [];
      const constraints = ["model cap: at most 2 roles per model", "floors, evidence guard, class and quota eligibility: only qualified candidates are seated",
        builderProviderLimit > 1 || builderProvider == null ? "Builder provider unity" : `Builder provider unity (${builderProvider})`,
        ...(independenceRequired ? ["Reviewer provider independence from every Builder"] : []),
        ...(phaseBudgeted ? ["phase provider workload never rises"] : [])];
      const describe = leaf => ({ incompleteSeats: leaf.incomplete, coverage: num(leaf.coverage), aptitudeLoss: num(leaf.loss), priceBandMisses: leaf.band,
        listPrice: Math.round(leaf.price * 1e6) / 1e6 });
      const reasonAgainst = (leaf, winner) => !winner ? "not better than the greedy composition: no composition within the budget covers more criticality"
        : leaf.coverage < winner.coverage ? `lower coverage (${num(leaf.coverage)} against ${num(winner.coverage)}): it leaves ${leaf.incomplete.join(", ") || "no seat"} incomplete`
        : leaf.reviewerSeated === false && winner.reviewerSeated === true && leaf.reviewGroupSeated === winner.reviewGroupSeated
          ? "same coverage; among review roles of equal criticality the Reviewer is seated first (ordering rule, not a weight)"
        : leaf.loss > winner.loss ? `same coverage, more aptitude lost (${num(leaf.loss)} against ${num(winner.loss)})`
        : leaf.band > winner.band ? "same coverage and aptitude, more seats outside their price band"
        : Math.abs(leaf.price - winner.price) > COMPOSITION_EPSILON ? "same coverage and aptitude, higher list price"
        : "same coverage, aptitude and price, worse provider distribution or stable-key order";
      const trace = {
        algorithm: "bounded deterministic branch and bound",
        objective: ["coverage of the roles the task needs, weighted by contextual criticality", "cost-sensitive (light) roles inside their price band",
          "aptitude (fit regret beyond each role's near-equivalence band; a light role is measured against the best candidate of its own band)", "remaining price band misses",
          "soft provider balance (technical seats above the provider target)", "efficiency (list price), then provider distribution"],
        search: { exhausted: search.exhausted, evaluated: search.evaluated, nodes: search.nodes, pruned: search.pruned, maxNodes: search.maxNodes },
        constraints,
        criticality: Object.fromEntries(order.map(role => [role, num(criticality.get(role))])),
        greedy: describe(search.baseline),
        adopted,
        chosen: adopted ? describe(search.best) : null,
        alternatives: { evaluated: search.evaluated + 1,
          rejected: [{ composition: "greedy", ...describe(search.baseline), reason: adopted ? reasonAgainst(search.baseline, search.best) : "kept: no composition within the budget covers more criticality" },
            ...search.kept.filter(leaf => leaf !== search.best).slice(0, 3).map(leaf => ({ composition: "searched", ...describe(leaf), reason: reasonAgainst(leaf, search.best ?? search.baseline) }))] }
      };
      if (!adopted) {
        trace.justification = search.exhausted
          ? `The composition search ran out of its budget of ${search.maxNodes} nodes after ${search.evaluated} compositions and could not prove an optimal composition; the greedy composition is kept.`
          : `No valid composition covers more criticality than the greedy one (${search.evaluated} alternatives evaluated, ${search.pruned} branches pruned by the coverage bound); ${search.baseline.incomplete.join(", ")} stay incomplete because every qualified model is held by a seat of equal or higher criticality or blocked by another hard constraint.`;
        trace.coveredSeats = order.filter(role => results[role]?.entry);
        trace.incompleteSeats = order.filter(role => !results[role]?.entry).map(role => ({ role, criticality: num(criticality.get(role)), reasonKind: results[role]?.reasonKind ?? null,
          ...(results[role]?.capDiscarded ? { reason: results[role].capDiscarded.map(item => `${item.candidateKey}: ${item.reason}`).join("; ") } : {}) }));
        // The owner decision requires the trace to be recorded even when the greedy composition stands: every seat the cap left incomplete carries it.
        for (const role of incompleteNow) if (results[role]?.reasonKind === "model_cap") results[role].composition = trace;
        return trace;
      }
      // Detach every changed seat first so occupancy never passes the cap while the new seats are applied.
      for (const change of changes) {
        const result = results[change.role];
        if (result.entry) {
          for (const model of [result.entry.model]) {
            modelUsage.set(capKey(model), (modelUsage.get(capKey(model)) ?? 0) - 1);
            providerTechnicalUsage.set(model.adapterId, (providerTechnicalUsage.get(model.adapterId) ?? 0) - 1);
          }
          result.entry = null;
        }
      }
      const coverageGain = `covered criticality ${num(search.baseline.coverage)} to ${num(search.best.coverage)}`;
      for (const change of changes) {
        const target = search.best.assignment.get(change.role);
        if (!target) continue;
        const restriction = results[change.role].capRestriction;
        const was = change.currentKey ? change.options.find(option => option.key === change.currentKey) : null;
        reseat(change.role, target.entry, was
          ? `Composition repair: moved ${change.role} from ${nameOf(was.entry)} to ${nameOf(target.entry)} so a more critical seat could be covered (${coverageGain}); the replacement is floor-qualified and keeps every hard constraint.`
          : `Composition repair: seated ${nameOf(target.entry)} for ${change.role} after the greedy order left it incomplete${restriction ? ` (${restriction})` : ""} (${coverageGain}); the composition keeps every hard constraint.`, "cap-repair");
        delete results[change.role].capRestriction;
        delete results[change.role].capDiscarded;
        delete results[change.role].capLimit;
        delete standardDiagnosis[change.role];
      }
      const finalBuilderProviders = new Set(order.filter(isBuilder).map(role => results[role]?.entry?.model.adapterId).filter(Boolean));
      const left = order.filter(role => !results[role]?.entry && (results[role]?.reasonKind === "model_cap" || changes.some(change => change.role === role)));
      for (const role of left) {
        const result = results[role];
        const rolePool = roleOf(role);
        const load = entry => modelUsage.get(capKey(entry.model)) ?? 0;
        const seen = new Set();
        const discarded = [];
        for (const entry of rolePool.evidenceOriginal ?? rolePool.reviewerRanked ?? rolePool.fullRanked ?? rolePool.ranked ?? rolePool.pool) {
          const key = modelKey(entry.model);
          if (seen.has(key)) continue;
          seen.add(key);
          const held = qualifiedByRole.get(role).some(peer => modelKey(peer.model) === key);
          const reason = rolePool.evidenceExcluded?.has(key) ? "evidence gap in a primary capability"
            : !held ? "does not clear this role's quality floor or class restriction"
            : isBuilder(role) && builderProvider != null && entry.model.adapterId !== builderProvider ? "Builder provider unity"
            : isIndependentReview(role) && independenceRequired && finalBuilderProviders.has(entry.model.adapterId) ? "reviewer independence from the Builder's provider"
            : load(entry) >= HARD_MODEL_ROLE_CAP ? `model cap (${load(entry)} of ${HARD_MODEL_ROLE_CAP} roles used)`
            : "kept out by the composition search: seating it would cost more criticality than it covers";
          discarded.push({ candidateKey: entry.model.candidateKey ?? `${entry.model.adapterId}::${entry.model.modelId}`, reason });
        }
        const restriction = `Strict model cap (${HARD_MODEL_ROLE_CAP}): no qualified model for this role has room once the more critical seats are covered.`;
        const wasSeated = changes.some(change => change.role === role);
        Object.assign(result, { entry: null, reasonKind: "model_cap", capLimit: HARD_MODEL_ROLE_CAP, capRestriction: restriction, capDiscarded: discarded,
          evidenceGap: null, strictCapReason: `${restriction} The team is incomplete for this seat; the composition search left it incomplete because it is the least critical seat that cannot be covered without exceeding the cap.` });
        if (wasSeated) { delete result.repairReason; result.capReason = null; }
        result.selection = buildSelectionEvidence({ modelRoleCap: HARD_MODEL_ROLE_CAP, result, ranked: rolePool.evidenceOriginal ?? rolePool.reviewerRanked ?? rolePool.fullRanked ?? rolePool.ranked ?? rolePool.pool,
          outsideBand: rolePool.outsideBand ?? [], pool: qualifiedByRole.get(role), role, modelUsage, providerTechnicalUsage,
          reviewerBuilderAdapter: isIndependentReview(role) ? finalBuilderProviders : null, volumes, excluded: rolePool.evidenceExcluded ?? null });
      }
      trace.coveredSeats = order.filter(role => results[role]?.entry);
      trace.incompleteSeats = left.map(role => ({ role, criticality: num(criticality.get(role)),
        reason: results[role].capDiscarded.map(item => `${item.candidateKey}: ${item.reason}`).join("; ") }));
      trace.changes = changes.map(change => ({ role: change.role, from: change.currentKey, to: search.best.assignment.get(change.role)?.key ?? null }));
      // F6: a cost-sensitive (light) seat outside its price band is allowed only with a measurable reason: no model of the band clears the
      // role floor and the eligibility gates (floor_not_met), every qualified model of the band already holds the cap (capacity), or seating
      // one would uncover a more critical seat (coverage).
      const tierOf = entry => priceTiers.get(`${entry.model.adapterId}/${entry.model.modelId}`);
      const familyLoad = new Map();
      for (const item of fixed) familyLoad.set(item.family, (familyLoad.get(item.family) ?? 0) + 1);
      for (const option of search.best.assignment.values()) if (option) familyLoad.set(option.family, (familyLoad.get(option.family) ?? 0) + 1);
      trace.bandJustifications = movable.filter(entry => isLightRole(entry.role) && search.best.assignment.get(entry.role)).flatMap(entry => {
        const seatOption = search.best.assignment.get(entry.role);
        const seatTier = tierOf(seatOption.entry);
        const preferredBand = roleTier(entry.role);
        if (!seatTier || seatTier === "any" || seatTier === preferredBand) return [];
        const inBand = entry.options.filter(option => { const tier = tierOf(option.entry); return !tier || tier === "any" || tier === preferredBand; });
        const names = inBand.map(option => nameOf(option.entry)).join(", ");
        const free = inBand.filter(option => (familyLoad.get(option.family) ?? 0) - (option.family === seatOption.family ? 1 : 0) < HARD_MODEL_ROLE_CAP);
        const [kind, reason] = !inBand.length
          ? ["floor_not_met", `no ${preferredBand}-band model clears the ${entry.role} floor (${floorOf(entry.role)}) and the eligibility gates (evidence, quota, class); the nearest band (${seatTier}) was used`]
          : !free.length ? ["capacity", `every qualified ${preferredBand}-band model (${names}) already holds ${HARD_MODEL_ROLE_CAP} roles in this composition`]
          : ["coverage", `${names} could take it, but seating one there would leave a seat of higher criticality uncovered`];
        return [{ role: entry.role, model: seatOption.key, bandTier: seatTier, preferredBand, kind, reason }];
      });
      trace.justification = `Composition search (compositions evaluated: ${search.evaluated}, branches pruned: ${search.pruned}, budget ${search.maxNodes} nodes, not exhausted): ${coverageGain}. ${left.map(role => `${role} (criticality ${num(criticality.get(role))})`).join(", ")} ${left.length === 1 ? "stays" : "stay"} incomplete: with the model cap of ${HARD_MODEL_ROLE_CAP}, covering ${left.length === 1 ? "it" : "them"} would uncover seats of higher criticality. Aptitude regret beyond the near-equivalence bands: ${num(search.best.loss)}.`;
      for (const role of left) results[role].composition = trace;
      return trace;
    }
  }
}

/**
 * The real near-equivalence pool for a role: the percentile-ranked leader
 * (`ranked[0]` — order comes from requiredRoleFit/capabilityPercentile)
 * plus every other candidate within that role's own near-equivalence band
 * (see ROLE_NEAR_EQUIVALENCE_BAND) of the leader's REAL, scale-normalized
 * gap value (never the percentile itself — see leaderAdvantage's own
 * comment). A candidate with no real gap value at all can't be honestly
 * compared, so it's excluded from the pool rather than guessed into or
 * out of it.
 */
function capabilityPool(ranked, better, role) {
  if (!ranked.length) return [];
  const leader = ranked[0];
  if (leader.gapValue == null) return [leader];
  const scale = Math.abs(leader.gapValue) || 1;
  const band = nearEquivalenceBandFor(role);
  return ranked.filter((entry) => entry.gapValue != null && Math.abs(leader.gapValue - entry.gapValue) / scale <= band);
}

/**
 * CAPABILITY priority: real requiredRoleFit value first, then — for a
 * real exact tie — which real pick has more trustworthy evidence behind
 * it (RoleEvaluation.confidence: high beats medium beats low, never the
 * score's own magnitude), then optionalRoleFit (a real pick with real
 * evidence on the role's optional capabilities — e.g. instructionFollowing
 * — beats one with none, purely as a tiebreak; never moves a model that's
 * behind on required capabilities ahead of one that's tied or ahead —
 * this only fires when `.value` is already an exact tie), then portfolio
 * diversity (least-used model, then least-used provider), then a stable
 * tiebreak.
 * `getConfidenceRank`/`getOptionalFitRank` default to "always tied" for
 * callers with no such signal (e.g. none was computed for this role).
 */
function sortByCapabilityPriority(candidates, better, modelUsage, providerTechnicalUsage, getConfidenceRank = () => 0, getOptionalFitRank = () => 0) {
  return [...candidates].sort((a, b) => {
    if (a.value !== b.value) return better === "max" ? b.value - a.value : a.value - b.value;
    const aConfidence = getConfidenceRank(a.model);
    const bConfidence = getConfidenceRank(b.model);
    if (aConfidence !== bConfidence) return bConfidence - aConfidence; // higher confidence wins
    const aOptionalFit = getOptionalFitRank(a.model);
    const bOptionalFit = getOptionalFitRank(b.model);
    if (aOptionalFit !== bOptionalFit) return bOptionalFit - aOptionalFit; // higher optionalRoleFit wins
    const aModelUsage = modelUsage.get(capKey(a.model)) ?? 0;
    const bModelUsage = modelUsage.get(capKey(b.model)) ?? 0;
    if (aModelUsage !== bModelUsage) return aModelUsage - bModelUsage;
    const aProviderUsage = providerTechnicalUsage.get(a.model.adapterId) ?? 0;
    const bProviderUsage = providerTechnicalUsage.get(b.model.adapterId) ?? 0;
    if (aProviderUsage !== bProviderUsage) return aProviderUsage - bProviderUsage;
    const adapterCompare = a.model.adapterId.localeCompare(b.model.adapterId);
    return adapterCompare !== 0 ? adapterCompare : a.model.modelId.localeCompare(b.model.modelId);
  });
}

/**
 * The model identity used to decide "same model": the existing concentration
 * family (see canonicalModelFamily) — reasoning-effort/mode suffixes are not
 * a different model, and the family is deliberately cross-adapter, so the same
 * model reached through several subscriptions shares one identity. Nothing
 * beyond that whitelist is ever collapsed.
 * @param {{modelId: string}} model
 * @returns {string}
 */
export function modelIdentityKey(model) {
  return familyKey(model);
}

/**
 * The shared quality evaluation, exposed for callers that need the WHOLE
 * order instead of one role winner (the Bootstrap Analyst picker): the same
 * machinery buildAiTeam/bestModelPerRoleGlobal run per role, with no
 * portfolio coordination.
 *  1. REQUIRED capabilities first: a candidate needs real evidence on every
 *     required capability (buildAiTeamRoleDefinitions' compute gate); the
 *     value is the required-only capability percentile (per-benchmark ranks,
 *     never a mix of magnitudes from different benchmarks).
 *  2. Comparable before provisional (preferComparableCandidates' rule): thin
 *     evidence is ranked after every comparable candidate, never dropped.
 *  3. Inside an exact tie: evidence confidence, then OPTIONAL fit (a pure
 *     tiebreak: absent optional evidence never lowers a required-capability
 *     lead), then a stable identifier (adapterId, modelId) — never input order.
 * Quality is never multiplied by confidence.
 *
 * Callers must pass ONE entry per distinct piece of evidence: percentiles are
 * pool-relative, so the same benchmark row listed twice counts twice.
 * @param {Array<object>} models - scoreAvailableModels()-shaped candidates
 * @param {object|null} registry
 * @param {{role?: string, capabilities: {required: string[], optional?: string[]}}} requirements
 * @returns {{ranked: Array<{model: object, value: number, comparable: boolean, confidence: "high"|"medium"|"low", optionalFit: number|null, capabilities: Record<string, number>, benchmarkCounts: Record<string, number>}>, unranked: Array<{model: object, missing: string[], capabilities: Record<string, number>, benchmarkCounts: Record<string, number>}>}}
 */
export function rankCandidatesByRequirements(models, registry = null, { role = "Evaluation", capabilities } = {}) {
  const effectiveRegistry = ensureRegistry(models, registry);
  const { roleDefinitions, evaluationsByRole, optionalEvaluationsByRole } = buildAiTeamRoleDefinitions(effectiveRegistry, models, { [role]: capabilities }, { allowIncomplete: false });
  const { compute } = roleDefinitions[0];
  const evaluations = evaluationsByRole[role];
  const optionalEvaluations = optionalEvaluationsByRole[role];
  const { required } = normalizeRoleCapabilities(capabilities);

  const scored = rankBy(models, compute, "max");
  const rankedKeys = new Set(scored.map((entry) => modelKey(entry.model)));
  const comparableOf = (entry) => !evaluations.get(modelKey(entry.model))?.isProvisional;
  const confidenceRank = (model) => CONFIDENCE_RANK[evaluations.get(modelKey(model))?.confidence] ?? 0;
  const optionalRank = (model) => optionalEvaluations.get(modelKey(model))?.capabilityPercentile ?? 0;
  const sortGroup = (group) => sortByCapabilityPriority(group, "max", new Map(), new Map(), confidenceRank, optionalRank);
  const ordered = [
    ...sortGroup(scored.filter(comparableOf)),
    ...sortGroup(scored.filter((entry) => !comparableOf(entry)))
  ];
  const ranked = ordered.map((entry) => {
    const evaluation = evaluations.get(modelKey(entry.model));
    return {
      model: entry.model, value: entry.value, comparable: comparableOf(entry),
      confidence: evaluation.confidence,
      optionalFit: optionalEvaluations.get(modelKey(entry.model))?.capabilityPercentile ?? null,
      capabilities: { ...evaluation.capabilities },
      benchmarkCounts: { ...evaluation.benchmarkCountsByCapability }
    };
  });
  const unranked = models
    .filter((model) => !rankedKeys.has(modelKey(model)))
    .map((model) => {
      const evaluation = evaluations.get(modelKey(model));
      return {
        model, missing: required.filter((capability) => evaluation?.capabilities?.[capability] == null),
        capabilities: { ...(evaluation?.capabilities ?? {}) }, benchmarkCounts: { ...(evaluation?.benchmarkCountsByCapability ?? {}) }
      };
    })
    .sort((a, b) => modelKey(a.model).localeCompare(modelKey(b.model)));
  return { ranked, unranked };
}

/**
 * BEST FIT GLOBAL: el ganador de capability real por rol, sin ninguna
 * coordinación de portafolio — nunca cede un rol a otro modelo por límite
 * de familia, distribución por proveedor, o independencia Builder/
 * Reviewer. Ese tipo de coordinación existe para PROJECT TEAM (buildAiTeam),
 * un equipo real que se va a ejecutar en conjunto; esta función responde
 * una pregunta distinta — "¿cuál es honestamente el mejor modelo para
 * este rol, sin nada más en juego?" — así que Muse Spark nunca gana
 * Architect aquí solo porque Astra ya esté "usado" en otro rol.
 *
 * Usa el mismo sistema de roles que buildAiTeam/buildEfficientTeam
 * (buildAiTeamRoleDefinitions/ROLE_CAPABILITIES) — no el bestModelPerRole
 * legado (ROLE_DEFINITIONS, con "Test Author" en vez de "Test Runner") — para
 * que BEST FIT GLOBAL, EFFICIENT GLOBAL y PROJECT TEAM compartan
 * exactamente el mismo conjunto de roles.
 * @param {Array<object>} models - scoreAvailableModels() output
 * @param {Record<string, {ok: boolean, reason?: string}>} [eligibility]
 * @param {ReturnType<import("./model-capability-registry.js").createCapabilityRegistry>|null} [registry]
 * @param {Record<string, string[]>} [roleCapabilities]
 * @returns {Array<{role: string, primary: object, fallback: object|null, reason: string|null}>}
 */
/** An optional `roleCatalog` (role-catalog.js) scopes role metadata to the project's catalog; omitted, behavior is unchanged. */
export function bestModelPerRoleGlobal(models, eligibility = {}, registry = null, roleCapabilities = DEFAULT_ROLE_CAPABILITIES, roleCatalog = null) {
  return withRoleCatalog(roleCatalog, () => bestModelPerRoleGlobalImpl(models, eligibility, registry, roleCapabilities));
}
function bestModelPerRoleGlobalImpl(models, eligibility, registry, roleCapabilities) {
  const effectiveRegistry = ensureRegistry(models, registry);
  const { roleDefinitions } = buildAiTeamRoleDefinitions(effectiveRegistry, models, roleCapabilities);
  const entries = [];
  for (const { role, compute, better } of roleDefinitions) {
    const allowedModels = models.filter(model => isModelCompatibleWithRole(model, role, models));
    const globalRanked = rankBy(allowedModels, compute, better);
    if (!globalRanked.length) continue;
    const leader = globalRanked[0];
    if (eligibility[leader.model.adapterId]?.ok === true) {
      entries.push({ role, primary: toTeamModel(leader.model, true, effectiveRegistry), fallback: null, reason: null });
      continue;
    }
    const eligibleRanked = rankEligible(allowedModels, eligibility, compute, better);
    const fallback = eligibleRanked[0] ?? null;
    entries.push({
      role, primary: toTeamModel(leader.model, false, effectiveRegistry),
      fallback: fallback ? toTeamModel(fallback.model, true, effectiveRegistry) : null,
      reason: fallback
        ? `Real capability leader is temporarily unavailable (${eligibility[leader.model.adapterId]?.reason ?? "not eligible"}).`
        : "No eligible provider currently covers this role."
    });
  }
  return entries;
}

/**
 * EFFICIENT GLOBAL: el ganador real de eficiencia por rol, con el mismo
 * piso de capacidad (capabilityFloor) que buildEfficientTeam, pero sin
 * ninguna coordinación de portafolio — el par natural de
 * bestModelPerRoleGlobal. Pasa Maps de uso vacíos a sortByEfficiencyPriority
 * a propósito: sin memoria de asignaciones previas, el desempate por
 * "menos usado" nunca puede activarse, así que la elección cae siempre en
 * la cadena real de eficiencia (costo/duración/precio/throughput) y,
 * recién al final, en el desempate estable por adapterId/modelId.
 * @param {Array<object>} models - scoreAvailableModels() output
 * @param {Record<string, {ok: boolean, reason?: string}>} [eligibility]
 * @param {ReturnType<import("./model-capability-registry.js").createCapabilityRegistry>|null} [registry]
 * @param {{capabilityFloor?: number, providerCapacity?: object|null, roleCapabilities?: Record<string,string[]>}} [options]
 * @returns {Array<{role: string, primary: object, fallback: object|null, reason: string|null}>}
 */
export function bestEfficientModelPerRoleGlobal(models, eligibility = {}, registry = null, options = {}) {
  return withRoleCatalog(options.roleCatalog, () => bestEfficientModelPerRoleGlobalImpl(models, eligibility, registry, options));
}
function bestEfficientModelPerRoleGlobalImpl(models, eligibility, registry, options) {
  const { capabilityFloor = null, providerCapacity = null, roleCapabilities = DEFAULT_ROLE_CAPABILITIES } = options;
  const effectiveRegistry = ensureRegistry(models, registry);
  const { roleDefinitions, gapValueByRole } = buildAiTeamRoleDefinitions(effectiveRegistry, models, roleCapabilities);
  const noPortfolioUsage = new Map();
  const entries = [];
  for (const { role, compute, better } of roleDefinitions) {
    const allowedModels = models.filter(model => isModelCompatibleWithRole(model, role, models));
    const globalRanked = rankBy(allowedModels, compute, better);
    if (!globalRanked.length) continue;
    const eligibleRanked = attachGapValues(rankEligible(allowedModels, eligibility, compute, better), gapValueByRole[role]);
    const globalLeader = globalRanked[0];

    if (!eligibleRanked.length) {
      entries.push({ role, primary: toTeamModel(globalLeader.model, false, effectiveRegistry), fallback: null, reason: "No eligible provider currently covers this role." });
      continue;
    }

    const pool = adequateCandidates(eligibleRanked, eligibleRanked[0], better, resolveEfficientFloor(role, capabilityFloor));
    const chosen = sortByEfficiencyPriority(pool, effectiveRegistry, providerCapacity, noPortfolioUsage, noPortfolioUsage, eligibleRanked[0], role)[0];

    const globalLeaderEligible = eligibility[globalLeader.model.adapterId]?.ok === true;
    const globalLeaderIsStrictlyBetter = better === "max" ? globalLeader.value > eligibleRanked[0].value : globalLeader.value < eligibleRanked[0].value;
    if (!globalLeaderEligible && globalLeaderIsStrictlyBetter) {
      entries.push({
        role, primary: toTeamModel(globalLeader.model, false, effectiveRegistry), fallback: toTeamModel(chosen.model, true, effectiveRegistry),
        reason: `Real capability leader is temporarily unavailable (${eligibility[globalLeader.model.adapterId]?.reason ?? "not eligible"}).`
      });
      continue;
    }

    const fallbackEntry = eligibleRanked.find((r) => r.model.adapterId !== chosen.model.adapterId);
    entries.push({
      role, primary: toTeamModel(chosen.model, true, effectiveRegistry),
      fallback: fallbackEntry ? toTeamModel(fallbackEntry.model, true, effectiveRegistry) : null,
      reason: describeEfficiencyDecision(chosen, eligibleRanked[0], effectiveRegistry, providerCapacity, noPortfolioUsage, noPortfolioUsage, pool.length, role, pool).reason
    });
  }
  return entries;
}

/**
 * The "AI TEAM" distribution policy: decides which real, eligible provider
 * actually gets reserved for each role, coordinated across the whole
 * portfolio rather than seven independent per-role decisions — seven
 * individual winners don't form a team. The policy, in order:
 *
 * Required evidence, comparable coverage and absolute role-demand floors
 * gate candidates first. Known healthy quota precedes unknown quota, then
 * quota-adjusted provider/AA price plus a soft surcharge above each
 * provider's usable-quota role share wins; unknown costs rank last.
 * A floor miss keeps the best-scoring candidate. Reviewer requires an
 * independent provider: below-floor evidence must also be near-equivalent,
 * otherwise the role blocks visibly, never using Builder's provider.
 * With no readable quota budget, cost ties retain near-equivalence bands.
 * Genuine cost ties retain the existing capability, confidence, optional-fit
 * and concentration tiebreaks. Concentration alone cannot force a costlier
 * qualified model. No prices or quota multipliers are inferred from names.
 *
 * A temporarily unavailable real leader (quota/rate-limit) still never
 * just disappears: if the true global winner (across every candidate,
 * eligible or not) is stronger than the eligible pick, it's shown as the
 * primary, honestly flagged unavailable, with the eligible pick surfaced
 * as the fallback instead.
 * @param {Array<object>} models - scoreAvailableModels() output, computed
 *   across every candidate provider regardless of current eligibility.
 * @param {Record<string, {ok: boolean, reason?: string}>} eligibility -
 *   checkCandidate() results per adapterId.
 * @param {ReturnType<import("./model-capability-registry.js").createCapabilityRegistry>|null} [registry] -
 *   when given, each primary/fallback also carries `corroboration` (real
 *   Hugging Face / manufacturer-snapshot / Kairo-telemetry evidence for
 *   that exact model) — purely informational, never part of the ranking.
 * @param {Record<string, string[]>} [roleCapabilities] - see
 *   buildAiTeamRoleDefinitions's own doc — overrides the generic global
 *   role->capability table with a PROJECT-specific one (project-strategy.js),
 *   so the actual model selection responds to a real project's own
 *   detected needs, not just which roles are active.
 * @returns {Array<{role: string, primary: object, fallback: object|null, reason: string|null}>}
 */
/**
 * Unit A (S15): why each role holds no seat, keyed by role, judged against the final team. Three causes are kept apart:
 *   - no candidate is available: every model of the team providers is out by access (eligibility), generation, role class or the
 *     context minimum (`no_candidate_available`, with the keys each gate removed; billing is applied before the selector);
 *   - evidence is missing: available candidates exist but none has a usable role evaluation (`unmeasured` when none measures any
 *     required capability, `evidence_insufficient` otherwise, naming the unmeasured capabilities); the required capabilities are the
 *     role's own, before any pool-aware relaxation (`roleCapabilities`), so a relaxed role never reports an empty requirement;
 *   - independence cannot be satisfied: evidence candidates exist, but no provider other than the Builder's has one that qualifies
 *     (`reviewer_independence`, with the Builder providers).
 * A role the model cap left empty reports `model_cap`; anything else reports `no_qualified_candidate` with the selector's reason.
 */
function unseatedRoleCauses({ entries, roles, models, eligibility, generationPolicy, compatibilityCatalog, registry, roleCapabilities, roleRankings, sameProviderReview = () => false }) {
  const seated = entry => entry?.primary?.available === true;
  const builderModels = new Set(entries.filter(entry => isBuilder(entry.role) && seated(entry)).map(entry => capKey(entry.primary)));
  const builderProviders = [...new Set(entries.filter(entry => isBuilder(entry.role) && seated(entry)).map(entry => entry.primary.adapterId))].sort();
  const causes = {};
  for (const role of roles) {
    const entry = entries.find(item => item.role === role);
    if (seated(entry)) continue;
    const excluded = generationExcludedFor(generationPolicy, role);
    const gates = { access: [], generation: [], roleClass: [], contextMinimum: [] };
    const available = [];
    for (const model of models) {
      if (excluded.has(modelKey(model))) gates.generation.push(modelKey(model));
      else if (eligibility[model.adapterId]?.ok !== true) gates.access.push(modelKey(model));
      else if (!isModelCompatibleWithRole(model, role, compatibilityCatalog)) gates.roleClass.push(modelKey(model));
      else if (!meetsRoleContextMinimum(model, role)) gates.contextMinimum.push(modelKey(model));
      else available.push(model);
    }
    if (!available.length) {
      const named = Object.entries(gates).filter(([, keys]) => keys.length).map(([gate, keys]) => `${gate}: ${keys.join(", ")}`);
      causes[role] = { code: "no_candidate_available", gates,
        reason: `No candidate is available for ${role}${named.length ? ` (${named.join("; ")})` : " (no model reaches the selector)"}.` };
      continue;
    }
    const ranking = roleRankings.find(item => item.role === role);
    const ranked = ranking?.reviewerRanked ?? ranking?.ranked ?? [];
    if (!ranked.length) {
      const required = normalizeRoleCapabilities(roleCapabilities[role] ?? []).required;
      const unmeasured = required.filter(capability => !available.some(model => model.evidenceStatus !== "unscored" && hasCapabilityEvidence(registry, model, capability)));
      const code = unmeasured.length === required.length ? "unmeasured" : "evidence_insufficient";
      causes[role] = { code, requiredCapabilities: required, unmeasuredCapabilities: unmeasured,
        reason: code === "unmeasured"
          ? `No candidate has usable evidence for ${role}: no available candidate measures ${unmeasured.join(", ")}.`
          : `No candidate has usable evidence for ${role}: no available candidate forms a comparable evaluation of ${required.join(", ")}${unmeasured.length ? `; unmeasured: ${unmeasured.join(", ")}` : ""}.` };
      continue;
    }
    // A different model of the Builder's provider is an eligible reviewer (alternative independence): when one exists and the seat is
    // still empty, independence is not the cause; the model cap is.
    const siblingExists = sameProviderReview(role) && isIndependentReview(role)
      && ranked.some(item => builderProviders.includes(item.model.adapterId) && !builderModels.has(capKey(item.model)));
    if (!(siblingExists && entry?.failureCode === "model_cap")
      && (entry?.failureCode === "reviewer_independence" || (isIndependentReview(role) && builderProviders.length && ranked.every(item => builderProviders.includes(item.model.adapterId))))) {
      const others = ranked.filter(item => !builderProviders.includes(item.model.adapterId));
      causes[role] = { code: "reviewer_independence", builderProviders,
        otherProviderCandidates: others.map(item => modelKey(item.model)),
        reason: `No provider other than the Builder's (${builderProviders.join(", ") || "none seated"}) has a qualifying candidate for ${role}: `
          + (others.length ? `${others.map(item => modelKey(item.model)).join(", ")} miss the role floor.` : "no evidence candidate is on another provider.")
          + (sameProviderReview(role) ? ` No different model of the Builder's provider clears the role floor either: acceptance of the mandatory review stays pending.` : "") };
      continue;
    }
    if (entry?.failureCode === "model_cap") { causes[role] = { code: "model_cap", reason: entry.reason ?? `Every qualified candidate for ${role} already holds the roles its model cap allows.` }; continue; }
    causes[role] = { code: "no_qualified_candidate", reason: entry?.reason ?? `No qualified candidate is seated for ${role}.` };
  }
  return causes;
}

/** Unit A (S15): a blocked entry names its real cause; reviewer_independence is never reported for a role that has no evidence candidate. */
function withUnseatedCauses(entries, causes) {
  return entries.map(entry => {
    const cause = causes[entry.role];
    if (!cause || entry.primary?.available === true) return entry;
    if (entry.failureCode === "reviewer_independence" && cause.code !== "reviewer_independence") return { ...entry, failureCode: cause.code, reason: cause.reason };
    if (entry.assignmentState === "blocked" && !entry.failureCode) return { ...entry, failureCode: cause.code, reason: `${entry.reason ? `${entry.reason} ` : ""}${cause.reason}` };
    return entry;
  });
}

/**
 * Unit A (S15): why each role holds no seat (unseatedRoleCauses), for a caller that has the same inputs as a buildAiTeam call but not its
 * team (the default preset reads its seats through the bootstrap). One run of the same selector, without the cost-only reference build,
 * which only rewrites reasons; the seats and causes are those of buildAiTeam with the same arguments.
 * @returns {Record<string, {code: string, reason: string}>}
 */
export function explainUnseatedRoles(models, eligibility = {}, registry = null, roleCapabilities = DEFAULT_ROLE_CAPABILITIES, options = {}) {
  return withCapScope(models, () => withRoleCatalog(options.roleCatalog, () => buildAiTeamImpl(models, eligibility, registry, roleCapabilities, options).unseatedCauses ?? {}));
}

export function buildAiTeam(models, eligibility = {}, registry = null, roleCapabilities = DEFAULT_ROLE_CAPABILITIES, options = {}) {
  return withCapScope(models, () => withRoleCatalog(options.roleCatalog, () => {
    const form = formOptions => {
      const team = buildAiTeamImpl(models, eligibility, registry, roleCapabilities, formOptions);
      if (formOptions[COST_ONLY_EXPLANATION]) return team;
      const reference = buildAiTeamImpl(models, eligibility, registry, roleCapabilities, { ...formOptions, [COST_ONLY_EXPLANATION]: true });
      return withStandardDiagnosis(withGenerationReasons(withStableSelectionReasons(team, reference, models)), team.standardDiagnosis, team.composition, team.generationExclusions, team.unseatedCauses);
    };
    return typeof options.candidateEligibility === "function" && !options[COST_ONLY_EXPLANATION] ? seatAmongEligible(form, options) : form(options);
  }));
}

/**
 * Eligibility before seats. `options.candidateEligibility(role, model)` is a rank (0 best) of one candidate's evidence tier. The seat of a role is taken
 * among the candidates of its best present rank, so a higher-ranked candidate whose evidence is worse never takes it while a better one exists; every
 * constraint of the shared selector (model cap, reviewer independence, coverage, access gates) is still applied to that smaller set. The preference is
 * soft: a role keeps it only when the whole team still seats every role the unrestricted team seats at the same independence level, otherwise that
 * role is selected as before. Roles are tried in order, each on top of the roles already kept. With no mixed rank the result is the unrestricted team.
 */
function seatAmongEligible(form, options) {
  const mixed = new Set();
  const seats = team => new Map(team.filter(entry => entry.primary?.available === true).map(entry => [entry.role, entry.independence?.level ?? null]));
  const keeps = (base, candidate) => { const held = seats(candidate); return [...seats(base)].every(([role, level]) => held.has(role) && held.get(role) === level); };
  const restricted = form({ ...options, eligibilityRestrict: "all", eligibilityMixed: mixed });
  if (!mixed.size) return restricted;
  const base = form({ ...options, eligibilityRestrict: null });
  if (keeps(base, restricted)) return restricted;
  let chosen = base;
  const kept = new Set();
  for (const role of mixed) {
    const attempt = form({ ...options, eligibilityRestrict: new Set([...kept, role]) });
    if (keeps(base, attempt)) { kept.add(role); chosen = attempt; }
  }
  return chosen;
}
/**
 * Policy before seats. `options.candidateAdmission(role, model)` is a HARD per-role gate (unlike the soft `candidateEligibility` preference): a
 * candidate it does not admit for a role is never ranked, seated or offered as an alternative for that role. Absent, every candidate is admitted.
 */
function admittedForRole(options, role, model) {
  return typeof options.candidateAdmission !== "function" || options.candidateAdmission(role, model) === true;
}
function buildAiTeamImpl(models, eligibility, registry, roleCapabilities, options) {
  const { ownedEvidenceStore = null, accountKey = "default", allowSyntheticOwnedEvidence = false, providerCapacity = null, projectDemand = null, roleTelemetry = null } = options;
  const volumes = roleTelemetry?.volumes ?? null;
  const evidenceModels = options.evidenceModels ?? models;
  const standardTeam = resolveStandardTeamOption(options.standardTeam);
  models = models.filter(model => (options.teamProviders ?? TEAM_PROVIDERS).includes(model.adapterId));
  // Catalog-only competitors have no public evidence; partial AA rows may
  // lack composite indices while retaining real registry benchmarks.
  const aaModels = models.filter((model) => model.evidenceStatus !== "unscored");
  const effectiveRegistry = ensureRegistry(aaModels, registry);
  roleCapabilities = Object.fromEntries(normalizeBuilderRoles(Object.entries(roleCapabilities)
    .map(([role, capabilities]) => ({ role, capabilities })))
    .map(({ role, capabilities }) => [role, capabilities]));
  // Slice 10: the generation policy is built before the rankings, so a superseded row it excludes from a role never enters that role's candidates.
  // Unit A (S15): nor does it enter the role's evaluation universe (normalization, coverage, scarcity, fallbacks and bands).
  const evaluated = evaluateRolesOverUniverse({ options, models, aaModels, registry, effectiveRegistry, roleCapabilities, eligibility, projectDemand, providerCapacity, evidenceModels });
  roleCapabilities = evaluated.roleCapabilities;
  const { roleDefinitions, evaluationsByRole, optionalEvaluationsByRole, gapValueByRole, incompleteByRole, evidenceGapByRole, generationPolicy } = evaluated;
  const compatibilityCatalog = models;
  const roleRankings = roleDefinitions.map(({ role, compute, better }) => {
    const excluded = generationExcludedFor(generationPolicy, role);
    // Slice 11: a role that declares a context minimum never takes a model below it (or with an unknown window).
    const compatible = model => isModelCompatibleWithRole(model, role, compatibilityCatalog) && !excluded.has(modelKey(model)) && meetsRoleContextMinimum(model, role)
      && admittedForRole(options, role, model);
    const owned = collectOwnedEvidenceCompetitors({
      models: models.filter(compatible), eligibility, store: ownedEvidenceStore, role, accountKey,
      allowSynthetic: allowSyntheticOwnedEvidence
    });
    if (owned.path === "owned") {
      return { role, compute, better, ranked: withMeasuredQuality(rankOwnedEvidenceQuality(owned.competitors), roleTelemetry, role, [], eligibility, roleDemandFloor(role, projectDemand)), usedProvisionalFallback: false, ownedPath: true };
    }
    // S18: a model that failed this role's own probe is discarded, not re-ranked on public scores.
    const roleModels = aaModels.filter(model => compatible(model) && !owned.failed.has(`${model.adapterId}::${model.modelId}`));
    const eligibleRanked = withMeasuredQuality(attachGapValues(rankEligible(roleModels, eligibility, compute, better), gapValueByRole[role], incompleteByRole[role]), roleTelemetry, role, models.filter(model => compatible(model) && !owned.failed.has(`${model.adapterId}::${model.modelId}`)), eligibility, roleDemandFloor(role, projectDemand));
    // Broad evidence wins at similar strength; clearly stronger thin evidence
    // still competes after the incomplete-evidence penalty.
    const { pool: ranked, usedProvisionalFallback } = preferComparableCandidates(eligibleRanked, evaluationsByRole[role], role, providerCapacity);
    return { role, compute, better, ranked, reviewerRanked: eligibleRanked, usedProvisionalFallback };
  });

  for (const ranking of roleRankings) {
    const allowed = entry => isModelCompatibleWithRole(entry.model, ranking.role, compatibilityCatalog);
    ranking.priceExcluded = ranking.ranked.filter(entry => !allowed(entry));
    ranking.ranked = ranking.ranked.filter(allowed);
    if (ranking.reviewerRanked) ranking.reviewerRanked = ranking.reviewerRanked.filter(allowed);
  }

  // Eligibility before seats: keep, per role, the candidates of the best evidence rank present (see seatAmongEligible).
  if (typeof options.candidateEligibility === "function") {
    for (const ranking of roleRankings.filter(row => !row.ownedPath)) {
      const bestOf = list => Math.min(...list.map(entry => options.candidateEligibility(ranking.role, entry.model)));
      const narrow = list => { const best = bestOf(list); return list.filter(entry => options.candidateEligibility(ranking.role, entry.model) === best); };
      const broad = ranking.reviewerRanked ?? ranking.ranked;
      if (!broad.length || narrow(broad).length === broad.length) continue;
      options.eligibilityMixed?.add(ranking.role);
      if (options.eligibilityRestrict !== "all" && !options.eligibilityRestrict?.has(ranking.role)) continue;
      ranking.ranked = ranking.ranked.length ? narrow(ranking.ranked) : ranking.ranked;
      if (ranking.reviewerRanked) ranking.reviewerRanked = narrow(ranking.reviewerRanked);
    }
  }

  if (generationPolicy) generationPolicy.ownedPathRoles = new Set(roleRankings.filter(ranking => ranking.ownedPath).map(ranking => ranking.role));
  let rolePools = roleRankings.map(({ role, better, ranked, reviewerRanked, ownedPath }) => {
    const weighted = withQuotaCosts(ranked, providerCapacity, (model, key) => resolveMetric(effectiveRegistry, model, key), measuredRoleCosts(roleTelemetry, role));
    const demand = demandCandidates(weighted, role, roleDemandFloor(role, projectDemand, normalizeRoleCapabilities(roleCapabilities[role]).required));
    const tiedCosts = lowestCostCandidates(demand.pool).length === demand.pool.length;
    return { role, better, reviewerRanked: isIndependentReview(role) ? withQuotaCosts(reviewerRanked ?? ranked, providerCapacity, (model, key) => resolveMetric(effectiveRegistry, model, key), measuredRoleCosts(roleTelemetry, role)) : null, ...demand, pool: tiedCosts && !ownedPath ? capabilityPool(demand.pool, better, role) : demand.pool, fullRanked: weighted,
      evidenceGaps: ownedPath ? null : evidenceGapByRole[role] };
  });
  rolePools = restrictRoleBands(rolePools, roleRankings, options.roleBandPools, providerCapacity, effectiveRegistry, roleTelemetry);
  const makeSorter = (role, modelUsage, providerTechnicalUsage) => {
    const { better } = rolePools.find((r) => r.role === role);
    const roleEvaluations = evaluationsByRole[role];
    const roleOptionalEvaluations = optionalEvaluationsByRole[role];
    const getConfidenceRank = (model) => CONFIDENCE_RANK[roleEvaluations?.get(modelKey(model))?.confidence] ?? 0;
    const getOptionalFitRank = (model) => roleOptionalEvaluations?.get(modelKey(model))?.capabilityPercentile ?? 0;
    return partitionSorter((candidates) => sortByCapabilityPriority(candidates, better, modelUsage, providerTechnicalUsage, getConfidenceRank, getOptionalFitRank),
      generationPolicy ? dominatedKeysOf(generationPolicy.classification, role) : null);
  };
  const { results, standardDiagnosis, composition, substitutions } = assignCoordinatedTeam(rolePools, makeSorter, "capability", providerCapacity, projectDemand, volumes, options.strictModelCap === true, false, compatibilityCatalog, options.teamProviders ?? TEAM_PROVIDERS,
    standardContext(standardTeam, models, eligibility, null, generationExcludedAny(generationPolicy)), options[COST_ONLY_EXPLANATION] === true, compositionBudgetOf(options), options.builderReviewerFeasibility !== false);
  // T12: the substitution check of every seated role, attached only on request (`alternatives: true`), so every other caller is byte-identical.
  const withSubstitutions = (entry, role) => options.alternatives === true && substitutions?.[role] ? { ...entry, substitutions: substitutions[role] } : entry;

  const entries = [];
  for (const { role, compute, better } of roleDefinitions) {
    const result = results[role];
    if (result?.standard) { entries.push(withSubstitutions(standardSeatEntry(role, result, effectiveRegistry, roleCapabilities), role)); continue; }
    const ranking = roleRankings.find((r) => r.role === role);
    const { ranked: eligibleRanked, usedProvisionalFallback } = ranking;
    const globalRanked = withMeasuredQuality(rankBy(aaModels.filter(model => isModelCompatibleWithRole(model, role, compatibilityCatalog) && !generationExcludedFor(generationPolicy, role).has(modelKey(model)) && meetsRoleContextMinimum(model, role)), compute, better), roleTelemetry, role, [], eligibility, roleDemandFloor(role, projectDemand));
    if (result?.reasonKind !== "reviewer_independence" && !eligibleRanked.length && !globalRanked.length && ![...(roleTelemetry?.roles?.[role]?.values() ?? [])].some(data => data.resultRuns >= MIN_ROLE_RUNS)) {
      // S21: an unfilled tier-restricted seat (authority or cell lead) stays visible; any other seat keeps the earlier skip.
      const tierSeat = currentRegistry()[role];
      if (tierSeat?.class === "authority" || tierSeat?.cellLead === true) entries.push({ role, primary: null, fallback: null, assignmentState: "blocked",
        reason: tierSeat.class === "authority" ? "No qualified frontier authority is available." : "No qualified non-frontier model is available for this seat." });
      continue;
    }
    // Real coverage/confidence for the model actually shown as primary
    // (see RoleEvaluation) — surfaced honestly as null rather than
    // fabricated when absent. Purely informational — /models --evidence's
    // own "UNSCORED"/incomplete-coverage detail, never part of the
    // ranking itself, which already happened above.
    const evalFor = (model) => evaluationsByRole[role]?.get(modelKey(model)) ?? null;

    const requiredCapabilities = roleCapabilities[role]?.required ?? [];
    if (!eligibleRanked.length && [...(roleTelemetry?.roles?.[role]?.values() ?? [])].some(data => data.resultRuns >= MIN_ROLE_RUNS)) {
      entries.push({ role, primary: null, fallback: null, assignmentState: "blocked",
        reason: "No eligible model meets the role quality floor after measured success rate evidence." });
      continue;
    }
    if (result?.reasonKind === "quota_exhausted") {
      entries.push({ role, primary: null, fallback: null, assignmentState: "blocked", failureCode: "quota_exhausted",
        reason: "No composition is executable now: every qualified provider for this role has an exhausted quota window." });
      continue;
    }
    if (result?.reasonKind === "model_cap") {
      entries.push({ role, primary: null, fallback: null, reason: [result.strictCapReason, standardDiagnosis[role]].filter(Boolean).join(" "),
        selection: result.selection, assignmentState: "blocked", failureCode: "model_cap",
        ...(result.capRestriction ? { restriction: result.capRestriction, discardedCandidates: result.capDiscarded } : {}),
        ...(result.composition ? { composition: result.composition } : {}) });
      continue;
    }
    if (result?.reasonKind === "reviewer_independence") {
      entries.push({
        role, primary: null, fallback: null, assignmentState: "blocked", failureCode: "reviewer_independence",
        reason: role === "Reviewer" ? "Reviewer needs a different provider than the Builder; none is available, eligible and near-equivalent." : `${role} needs a different provider than every Builder; none is available, eligible and near-equivalent.`,
        selection: result.selection,
        decisionEvidence: buildDecisionEvidence({ evaluation: null, requiredCapabilities, decisionType: "fallback" })
      });
      continue;
    }


    if (!result) {
      const globalLeader = globalRanked[0] ?? eligibleRanked[0];
      const evaluation = evalFor(globalLeader.model);
      entries.push({
        role, primary: toTeamModel(globalLeader.model, false, effectiveRegistry), fallback: null,
        reason: "No eligible provider currently covers this role.",
        coverage: evaluation?.coverage ?? null, confidence: evaluation?.confidence ?? null,
        decisionEvidence: buildDecisionEvidence({ evaluation, requiredCapabilities, decisionType: "fallback" })
      });
      continue;
    }

    const chosen = result.entry;
    const roleBand = rolePools.find(entry => entry.role === role);
    const banded = Boolean(roleBand?.bandKeys);
    // The admitted band constrains executable choices, not the display of a
    // stronger unavailable capability leader. Keep that leader advisory only,
    // and require its own unchanged floor before using the existing fallback.
    const comparativeLeader = globalRanked[0];
    const leaderFit = comparativeLeader ? roleFitScore({ ...comparativeLeader,
      gapValue: gapValueByRole[role]?.get(modelKey(comparativeLeader.model)) }) : null;
    const unavailableLeader = comparativeLeader && eligibility[comparativeLeader.model.adapterId]?.ok !== true
      && leaderFit != null && leaderFit >= roleBand.floor ? comparativeLeader : null;
    const globalLeader = unavailableLeader ?? (banded ? (inRoleBand(rolePools, role, globalRanked)[0] ?? chosen) : (globalRanked[0] ?? eligibleRanked[0]));
    const globalLeaderEligible = eligibility[globalLeader.model.adapterId]?.ok === true;
    const globalLeaderIsStrictlyBetter = better === "max" ? globalLeader.value > chosen.value : globalLeader.value < chosen.value;
    if (!ranking.ownedPath && !isIndependentReview(role) && !globalLeaderEligible && globalLeaderIsStrictlyBetter) {
      const evaluation = evalFor(globalLeader.model);
      entries.push({
        role, primary: toTeamModel(globalLeader.model, false, effectiveRegistry), fallback: toTeamModel(chosen.model, true, effectiveRegistry),
        reason: `Real capability leader is temporarily unavailable (${eligibility[globalLeader.model.adapterId]?.reason ?? "not eligible"}).`,
        selection: result.selection,
        coverage: evaluation?.coverage ?? null, confidence: evaluation?.confidence ?? null,
        ...(result.evidenceGap ? { evidenceGap: result.evidenceGap } : {}),
        decisionEvidence: buildDecisionEvidence({ evaluation, requiredCapabilities, decisionType: "fallback" })
      });
      continue;
    }

    const fallbackEntry = isIndependentReview(role) ? null : inRoleBand(rolePools, role, eligibleRanked)
      .find(r => r.model.adapterId !== chosen.model.adapterId && !hasExhaustedQuotaWindow(providerCapacity?.[r.model.adapterId]));
    const pool = rolePools.find((r) => r.role === role).pool;
    const reviewerLeaderWasBuilderAdapter = isIndependentReview(role) && pool.length
      && pool[0].model.adapterId === entries.find((e) => e.role === "Builder")?.primary?.adapterId;
    let reason;
    let decisionType;
    const ownedEvidence = chosen.ownedEvidence ?? null;
    if (ranking.ownedPath && ownedEvidence) {
      decisionType = "owned-evidence";
      if (reviewerLeaderWasBuilderAdapter && chosen.model.adapterId !== pool[0].model.adapterId) {
        reason = `${formatOwnedEvidenceReason(ownedEvidence, "quality")} Kept independent from Builder's provider.`;
      } else if (result.reasonKind === "diversity" || result.reasonKind === "wider-search-diversity") {
        reason = `${formatOwnedEvidenceReason(ownedEvidence, "quality")} Near-equivalent owned passes — diversified providers.`;
      } else {
        reason = formatOwnedEvidenceReason(ownedEvidence, "quality");
      }
    } else if (result.reasonKind === "evidence-gap-repair" || result.reasonKind === "cap-repair") {
      reason = result.repairReason;
      decisionType = "diversity";
    } else if (result.reasonKind === "builder-light-exchange") {
      reason = "Reassigned a floor-qualified resource after comparing measured Builder fit.";
      decisionType = "diversity";
    } else if (result.costRestricted) {
      reason = tradeoffReason(role, projectDemand, chosen.quotaPolicy?.pressure ?? 0, false, volumes);
      decisionType = "efficient";
    } else if (usedProvisionalFallback) {
      // Every real eligible candidate for this role was provisional (real
      // evidence, just too thin on a required capability to be genuinely
      // comparable) — this pick is a real, honest fallback among them,
      // never presented as an ordinary capability win. Takes priority
      // over the other reason kinds below since it explains something
      // more fundamental about the WHOLE pool, not just this one pick.
      reason = "Only provisional evidence available for this role — no real candidate cleared comparable benchmark coverage.";
      decisionType = "fallback";
    } else if (reviewerLeaderWasBuilderAdapter && chosen.model.adapterId !== pool[0].model.adapterId) {
      reason = "Kept independent from Builder's provider.";
      decisionType = "diversity";
    } else if (result.reasonKind === "only-adequate-concentration") {
      reason = "Only adequate option — no real alternative avoids concentration without forcing a repeat.";
      decisionType = "fallback";
    } else if (result.reasonKind === "decisive-override") {
      reason = "Decisive real capability advantage — kept despite exceeding the concentration limit.";
      decisionType = "leader";
    } else if (result.reasonKind === "diversity") {
      reason = "Near-equivalent alternatives — assigned to a different model/provider to avoid concentration.";
      decisionType = "diversity";
    } else if (result.reasonKind === "wider-search-diversity") {
      reason = "No near-equivalent alternative avoided concentration — widened the search to the full real catalog and assigned a genuinely adequate model/provider instead.";
      decisionType = "diversity";
    } else {
      reason = null;
      decisionType = "leader";
    }
    const demand = rolePools.find(entry => entry.role === role);
    if (demand.floorMiss) { reason = floorMissReason(role, demand.floor, projectDemand, chosen.quotaPolicy?.pressure ?? 0, false, volumes); decisionType = "fallback"; }
    if (demand.independentFloorMiss) {
      reason = `${floorMissReason(role, demand.floor, projectDemand, chosen.quotaPolicy?.pressure ?? 0, true, volumes)} Selected below the demanding floor (${demand.floor}), chosen for independence from Builder's provider.`;
      decisionType = "fallback";
    }
    if (result.independenceSelected && !/independen/i.test(reason ?? "")) {
      reason = `${reason ? `${reason} ` : ""}Kept independent from Builder's provider.`;
      if (decisionType === "leader") decisionType = "diversity";
    }
    if (result.builderProviderReason) reason = `${reason ?? ""} ${result.builderProviderReason}`.trim();
    if (result.balanceReason) reason = `${reason ?? ""} ${result.balanceReason}`.trim();
    const incomplete = seatIncompleteEvidence(incompleteByRole[role]?.get(modelKey(chosen.model)), result);
    if (incomplete) reason = `${reason ? `${reason} ` : ""}${incompleteEvidenceReason(incomplete)}`;
    reason = withMeasuredCostReason(reason, chosen, roleTelemetry?.roles?.[role]);
    reason = withWeightsReason(reason, evalFor(chosen.model));
    if (result.independenceReason) reason = result.independenceReason;
    if (chosen.measuredQuality) reason = `${reason ? `${reason} ` : ""}Measured success rate ${Math.round(chosen.measuredQuality.successRate * 100)}% from ${chosen.measuredQuality.resultRuns} results used as role fit instead of public benchmarks.`;
    const evaluation = evalFor(chosen.model);
    entries.push(withSubstitutions({
      role, primary: toTeamModel(chosen.model, true, effectiveRegistry),
      fallback: fallbackEntry ? toTeamModel(fallbackEntry.model, true, effectiveRegistry) : null,
      reason, selection: result.selection, coverage: evaluation?.coverage ?? null, confidence: evaluation?.confidence ?? null,
      ...(result.independenceLevel ? { independence: { level: result.independenceLevel, basis: "same_provider_different_model" } } : {}),
      ...(result.evidenceGap ? { evidenceGap: result.evidenceGap } : {}),
      decisionEvidence: buildDecisionEvidence({ evaluation, requiredCapabilities, decisionType, ownedEvidence })
    }, role));
  }
  const unseatedCauses = unseatedRoleCauses({ entries, roles: roleDefinitions.map(definition => definition.role), models, eligibility, generationPolicy, compatibilityCatalog,
    registry: effectiveRegistry, roleCapabilities: evaluated.evidenceCapabilities, roleRankings, sameProviderReview: role => sameProviderAllowedFor(role, projectDemand) });
  return withStandardDiagnosis(withGenerationEvidence(withProjectReason(withPolicyReasons(withUnseatedCauses(entries, unseatedCauses), volumes), projectDemand), options[COST_ONLY_EXPLANATION] ? null : generationPolicy), standardDiagnosis, composition, generationPolicy?.exclusions?.records ?? null, unseatedCauses);
}

// The real, per-MODEL signals EFFICIENT TEAM checks, in priority order, to
// choose among candidates that already clear EFFICIENT_CAPABILITY_FLOOR
// (see buildEfficientTeam) — never a blended score, each one only decides
// when the previous ones don't (unknown or tied). This is the
// "ModelEfficiency" side of the split: real per-task economics that
// genuinely differ model to model.
//
// Provider quota (ProviderCapacity, see subscription-pressure-source.js)
// is deliberately NOT one of these — it isn't a per-model measurement at
// all (every model under a provider shares the exact same real number),
// so it's resolved separately, by adapterId, and checked only as the very
// last tiebreak (see sortByEfficiencyPriority/describeEfficiencyDecision) —
// strictly after every real per-model signal AND the portfolio's own
// concentration state have been exhausted. Builder/Explorer are the scoped
// exception: near-equivalent capability permits live quota before public
// price, but never before real observed consumption, cost or duration.
const EFFICIENCY_DIMENSIONS = [
  { key: "kairo.totalTokens", better: "min", label: "lower real observed token consumption" },
  { key: "kairo.cost", better: "min", label: "lower real observed cost per task" },
  { key: "kairo.durationMs", better: "min", label: "lower real observed duration" },
  // The real FULL price (input + output) — a public-price fallback, never
  // a fake stand-in for an already-paid subscription's real marginal
  // cost (the three kairo.* dimensions above are that real cost; this is
  // what's left when Kairo hasn't actually run the model yet). Falls
  // back to input-only when a real output price isn't known — never
  // invents one.
  { key: "totalPricePerMTok", better: "min", label: "lower real full input+output price", resolve: resolveTotalPrice },
  { key: "outputTokensPerSecond", better: "max", label: "higher reported throughput" }
];

/**
 * The cost measure the efficient builder ranks on (full input + output price; input only when the output price is unknown;
 * null when unknown). Exported for the maintainer script that orders the standard team lists.
 */
export function resolveTotalPrice(registry, model) {
  const input = resolveMetric(registry, model, "priceInputPerMTok");
  if (input == null) return null;
  const output = resolveMetric(registry, model, "priceOutputPerMTok");
  return output == null ? input : input + output;
}

/** Resolves one EFFICIENCY_DIMENSIONS entry's real value for a model — its own `resolve` when it has one (a derived value, e.g. totalPricePerMTok), otherwise the plain registry/model field lookup every other dimension already used. */
function resolveDimension(dimension, registry, model) {
  return dimension.resolve ? dimension.resolve(registry, model) : resolveMetric(registry, model, dimension.key);
}

/**
 * Resolves a real ProviderCapacity signal for a model's adapter — never
 * the model's own identity. Two models under the same adapter always
 * resolve to the exact same value here, because quota genuinely is an
 * account-wide, not per-model, real fact.
 * @param {Record<string, import("./subscription-pressure-source.js").ProviderCapacity>|null} providerCapacity
 * @param {{adapterId: string}} model
 */
function resolveProviderCapacity(providerCapacity, model) {
  return providerCapacity?.[model.adapterId]?.quotaRemainingPercent ?? null;
}

// EFFICIENT TEAM's capability floor: a candidate must retain at least this
// fraction of the real capability leader's score (see "retention" below)
// to be considered "adequate" for a role — a genuinely different policy
// from NEAR_EQUIVALENCE_BAND's "almost identical" test. NEAR_EQUIVALENCE_BAND
// (0.08, ~8%) keeps governing maximum-capability equivalence (AI TEAM's
// near-equivalence pool, Reviewer independence) — it no longer governs
// EFFICIENT TEAM. This floor is intentionally much wider: EFFICIENT
// TEAM's job is "the minimum model that's still genuinely sufficient for
// the role," not "whichever near-identical model happens to be cheaper."
//
// The floor is now risk-based, sourced from role-profiles.js's own
// RoleProfile.riskLevel (already a real, deliberate per-role judgment —
// see role-profiles.js's own doc for why Architect/Debugger (fix)/Reviewer are
// "high" and Explorer is "low") rather than one flat number for every
// role: a mistake from Architect/Debugger (fix)/Reviewer compounds across the
// whole team or hits during a live failure, so EFFICIENT can afford to
// give up less capability there than it can for Explorer, whose mistakes
// are cheap to catch and retry. EFFICIENT_CAPABILITY_FLOOR (0.80) stays
// exported as the "low"-risk value and the real fallback for a role with
// no RoleProfile (a future addition, or a project-derived role name not
// among the canonical six) — never calibrated against measured data the
// way NEAR_EQUIVALENCE_BAND was, since "sufficient" is a product
// decision, not something derivable from benchmark gaps alone.
// `options.capabilityFloor` on buildEfficientTeam/bestEfficientModelPerRoleGlobal
// still overrides ALL of this with one explicit number when a caller
// wants that instead — resolveEfficientFloor only applies when it wasn't given.
export const EFFICIENT_CAPABILITY_FLOOR = 0.80;

const EFFICIENT_FLOOR_BY_RISK = { high: 0.90, medium: 0.85, low: EFFICIENT_CAPABILITY_FLOOR };

/**
 * The real capability floor a role's EFFICIENT pick must clear — an
 * explicit `options.capabilityFloor` always wins (a caller's deliberate
 * override); otherwise resolved from the role's own real RoleProfile.riskLevel.
 * @param {string} role
 * @param {number|null} explicitFloor - `options.capabilityFloor`, or null/undefined when not overridden.
 * @returns {number}
 */
function resolveEfficientFloor(role, explicitFloor) {
  if (explicitFloor != null) return explicitFloor;
  const profile = getRoleProfile(role);
  return (profile && EFFICIENT_FLOOR_BY_RISK[profile.riskLevel]) ?? EFFICIENT_CAPABILITY_FLOOR;
}

/**
 * Picks the single real EFFICIENCY_DIMENSIONS entry to use as the Pareto
 * frontier's resource axis for one role's candidate pool — the
 * HIGHEST-PRIORITY dimension that at least one real candidate actually
 * has a value for (kairo.* real telemetry first, public price as
 * fallback, throughput last). Deliberately a SINGLE dimension, never a
 * blend: comparing retention against two different candidates' two
 * different real metrics would be comparing unlike things.
 * @returns {{key: string, better: "min"|"max", label: string, resolve?: Function}|null}
 */
// Keep telemetry/Pareto/quota priorities intact; replace only the public-price
// axis when the pool contains documented task costs, using the same calibration
// as coordinated team selection. Agentic index is deliberately not a signal.
function efficiencyDimensions(registry, candidates, providerCapacity) {
  if (!candidates.some(entry => resolveMetric(registry, entry.model, "costPerTask") != null)) return EFFICIENCY_DIMENSIONS;
  const weighted = withQuotaCosts(candidates, providerCapacity, (model, key) => resolveMetric(registry, model, key));
  const costs = new Map(weighted.map(entry => [modelKey(entry.model), entry.quotaCostWeight]));
  return EFFICIENCY_DIMENSIONS.map(dimension => dimension.key === "totalPricePerMTok"
    ? { ...dimension, label: "lower quota-adjusted AA task-equivalent cost",
      resolve: (_registry, model) => costs.get(modelKey(model)) ?? null }
    : dimension);
}

// S30: end-to-end latency is a scored tie-break for the short interactive
// Test Runner role only. It sits before raw throughput in the cascade and never
// becomes the Pareto resource axis.
const TESTER_LATENCY_ROLES = new Set(["Test Runner", "Test Repro Runner"]);
const TESTER_LATENCY_DIMENSION = { key: "endToEndSeconds", better: "min", label: "lower median end-to-end response time" };
function cascadeDimensions(dimensions, role) {
  if (!TESTER_LATENCY_ROLES.has(role)) return dimensions;
  const at = dimensions.findIndex(dimension => dimension.key === "outputTokensPerSecond");
  return at < 0 ? [...dimensions, TESTER_LATENCY_DIMENSION] : [...dimensions.slice(0, at), TESTER_LATENCY_DIMENSION, ...dimensions.slice(at)];
}

function resolveResourceDimension(registry, candidates, dimensions = EFFICIENCY_DIMENSIONS) {
  for (const dimension of dimensions) {
    if (candidates.some((c) => resolveDimension(dimension, registry, c.model) != null)) return dimension;
  }
  return null;
}

/**
 * A real candidate's raw value on the chosen resource dimension — just a
 * thin resolveDimension wrapper kept separate so computeBalanceScores
 * reads clearly. Deliberately NOT normalized against another candidate's
 * value here (see computeBalanceScores's own doc for why a ratio against
 * the pool's cheapest candidate is wrong, and breaks outright on a real
 * free/zero-cost model).
 */
function resourceValue(dimension, registry, model) {
  return dimension ? resolveDimension(dimension, registry, model) : null;
}

/**
 * The real Pareto balance-point scores for one role's pool — computed
 * once across the whole pool, never pairwise, because a "balance point"
 * is inherently relative to the pool's own real extremes. For every
 * candidate with a real value on the chosen resource dimension, both real
 * retention (gapValue as a fraction of the leader's) and real resource
 * pressure are normalized DIRECTLY against the POOL's own real min/max on
 * each axis — `(value - min) / (max - min)` for a "min is better"
 * dimension (0 at the pool's own cheapest/fastest-draining, 1 at its
 * worst), or `(max - value) / (max - min)` for a "max is better" one
 * (e.g. throughput) — then scored `retentionNorm - pressureNorm`.
 * Maximizing this rewards the candidate closest to the "good corner" —
 * high real retention AND low real resource pressure RELATIVE TO ITS
 * PEERS — a genuine knee/balance point.
 *
 * This is deliberately NOT retention/pressure (a plain ratio dividing by
 * the pool's cheapest real value): besides always anchoring the cheapest
 * candidate's own pressure at 1.0 (collapsing EFFICIENT into ECONOMY —
 * see the git history for that bug), a real free/zero-cost model in the
 * pool (Artificial Analysis's own raw dataset carries hundreds of these,
 * even where none currently reach an eligible provider catalog) makes
 * that division either NaN (0/0, when it's also the cheapest) or Infinity
 * (anything/0 elsewhere), silently corrupting the whole pool's comparison
 * and always forcing the capability leader to win by default. Direct
 * min/max normalization has
 * no such division and handles a real zero exactly like any other value.
 *
 * With exactly two candidates, the two extremes always score identically
 * (0 each, by construction — there is no "middle" to find with only two
 * points), so a real two-way choice correctly falls through to
 * EFFICIENCY_DIMENSIONS' own cascade (see sortByEfficiencyPriority)
 * instead of this function arbitrarily favoring either endpoint.
 * @returns {Map<string, number>|null} modelKey -> balance score, or null
 *   when there's no real leader/dimension/enough real data to compare.
 */
function computeBalanceScores(candidates, leader, dimension, registry) {
  if (!leader?.gapValue || !dimension) return null;
  const points = candidates
    .map((c) => ({
      key: modelKey(c.model),
      retention: (c.gapValue ?? 0) / leader.gapValue,
      value: resourceValue(dimension, registry, c.model)
    }))
    .filter((p) => p.value != null && Number.isFinite(p.value));
  if (points.length < 2) return null;
  const retentions = points.map((p) => p.retention);
  const values = points.map((p) => p.value);
  const minRet = Math.min(...retentions);
  const retRange = Math.max(...retentions) - minRet || 1;
  const minValue = Math.min(...values);
  const maxValue = Math.max(...values);
  const hasValueRange = maxValue > minValue;
  const valueRange = maxValue - minValue || 1;
  const scores = new Map();
  for (const p of points) {
    const retentionNorm = (p.retention - minRet) / retRange;
    const pressureNorm = !hasValueRange ? 0
      : dimension.better === "min" ? (p.value - minValue) / valueRange : (maxValue - p.value) / valueRange;
    scores.set(p.key, retentionNorm - pressureNorm);
  }
  return scores;
}

/**
 * Builder/Explorer may prefer live account headroom to public price only
 * inside the role's existing near-equivalence band around its real leader.
 * Missing quota or capability evidence leaves the previous ordering intact.
 */
function compareNearEquivalentQuota(a, b, leader, role, providerCapacity) {
  if (role !== "Builder" && role !== "Explorer") return 0;
  if (leader?.gapValue == null) return 0;
  const scale = Math.abs(leader.gapValue) || 1;
  const band = nearEquivalenceBandFor(role);
  if ([a, b].some(entry => entry.gapValue == null || Math.abs(leader.gapValue - entry.gapValue) / scale > band)) return 0;
  const aQuota = resolveProviderCapacity(providerCapacity, a.model);
  const bQuota = resolveProviderCapacity(providerCapacity, b.model);
  return Number.isFinite(aQuota) && Number.isFinite(bQuota) ? bQuota - aQuota : 0;
}

/**
 * Orders real adequate candidates by their Pareto balance-point score
 * first (see computeBalanceScores's own doc — a real knee/balance point
 * relative to the pool's own extremes, never just "cheapest wins" or
 * "closest to QUALITY wins") when a real role leader is given; the EFFICIENCY_DIMENSIONS
 * priority chain (real per-model economics) then only ever breaks a
 * genuine tie in that score. Falls through to the portfolio's own
 * concentration state (prefer the less-used model, then the less-used
 * provider), then a real ProviderCapacity signal (quota, resolved
 * per-adapter, never per-model), and only then a stable adapterId/modelId
 * tiebreak so the same real near-tie always resolves the same way run to
 * run. For near-equivalent Builder/Explorer candidates, live quota precedes
 * public price (including price-based Pareto scores), not observed telemetry.
 * @param {Array<{model: object, value: number, gapValue?: number}>} candidates
 * @param {ReturnType<import("./model-capability-registry.js").createCapabilityRegistry>} registry
 * @param {Record<string, import("./subscription-pressure-source.js").ProviderCapacity>|null} providerCapacity
 * @param {Map<string, number>} modelUsage
 * @param {Map<string, number>} providerTechnicalUsage
 * @param {string|null} [role] - scopes the quota-before-price exception.
 * @param {{model: object, gapValue?: number}|null} [leader] - the role's real QUALITY leader (retention reference); when omitted, falls back to the plain EFFICIENCY_DIMENSIONS-only ordering (no real gapValue reference to compute retention against).
 */
function sortByEfficiencyPriority(candidates, registry, providerCapacity, modelUsage, providerTechnicalUsage, leader = null, role = null) {
  const dimensions = efficiencyDimensions(registry, candidates, providerCapacity);
  const dimension = leader ? resolveResourceDimension(registry, candidates, dimensions) : null;
  const balanceScores = dimension ? computeBalanceScores(candidates, leader, dimension, registry) : null;
  return [...candidates].sort((a, b) => {
    const quotaComparison = compareNearEquivalentQuota(a, b, leader, role, providerCapacity);
    // Price-based Pareto scores must not preempt the same quota-before-price
    // rule. Real observed consumption/cost/duration still decide first.
    if (dimension?.key === "totalPricePerMTok" && quotaComparison) return quotaComparison;
    if (balanceScores) {
      const aScore = balanceScores.get(modelKey(a.model));
      const bScore = balanceScores.get(modelKey(b.model));
      if (aScore != null && bScore != null && aScore !== bScore) return bScore - aScore; // higher real balance score wins
    }
    for (const dim of cascadeDimensions(dimensions, role)) {
      if (dim.key === "totalPricePerMTok" && quotaComparison) return quotaComparison;
      const av = resolveDimension(dim, registry, a.model);
      const bv = resolveDimension(dim, registry, b.model);
      if (av == null || bv == null || av === bv) continue;
      return dim.better === "max" ? bv - av : av - bv;
    }
    const aModelUsage = modelUsage.get(capKey(a.model)) ?? 0;
    const bModelUsage = modelUsage.get(capKey(b.model)) ?? 0;
    if (aModelUsage !== bModelUsage) return aModelUsage - bModelUsage;
    const aProviderUsage = providerTechnicalUsage.get(a.model.adapterId) ?? 0;
    const bProviderUsage = providerTechnicalUsage.get(b.model.adapterId) ?? 0;
    if (aProviderUsage !== bProviderUsage) return aProviderUsage - bProviderUsage;
    const aQuota = resolveProviderCapacity(providerCapacity, a.model);
    const bQuota = resolveProviderCapacity(providerCapacity, b.model);
    if (aQuota != null && bQuota != null && aQuota !== bQuota) return bQuota - aQuota; // higher headroom wins
    const adapterCompare = a.model.adapterId.localeCompare(b.model.adapterId);
    return adapterCompare !== 0 ? adapterCompare : a.model.modelId.localeCompare(b.model.modelId);
  });
}

/**
 * Names the real dimension that actually decided an EFFICIENT TEAM pick
 * AND classifies the decision itself (for /models --evidence's structured
 * decisionEvidence — see buildDecisionEvidence) — never recalculated by
 * the UI, just labeled here where the real decision already happened.
 * Returns `{ reason: null, decisionType: "leader", savings: null }` when
 * chosen IS the unremarkable capability leader itself.
 * @param {{model: object, value: number}} chosen
 * @param {{model: object, value: number}} leader
 * @param {ReturnType<import("./model-capability-registry.js").createCapabilityRegistry>} registry
 * @param {Record<string, import("./subscription-pressure-source.js").ProviderCapacity>|null} providerCapacity
 * @param {Map<string, number>} modelUsage
 * @param {Map<string, number>} providerTechnicalUsage
 * @param {number} poolSize - how many real candidates were actually being
 *   compared when this pick was made — a resource-dimension win over only
 *   2 real candidates is always a "tiebreak" (two points can never have a
 *   real Pareto "middle" — see computeBalanceScores's own doc), while 3+
 *   real candidates is a genuine "pareto" balance-point decision.
 * @param {string|null} [role] - scopes the quota-before-price explanation.
 * @returns {{reason: string|null, decisionType: "leader"|"pareto"|"tiebreak"|"diversity", savings: {dimension: string, label: string, from: number, to: number}|null}}
 */
function describeEfficiencyDecision(chosen, leader, registry, providerCapacity, modelUsage, providerTechnicalUsage, poolSize, role = null, comparisonPool = [chosen, leader]) {
  if (chosen.model.adapterId === leader.model.adapterId && chosen.model.modelId === leader.model.modelId) {
    return { reason: null, decisionType: "leader", savings: null };
  }
  // Real retention against the role's own QUALITY leader — "how much
  // real capability did this Pareto balance-point pick actually keep" —
  // prefixed onto every reason below, not just the resource-dimension
  // one, since it's real context for ANY reason a non-leader was chosen.
  const retentionPct = leader.gapValue ? Math.round(((chosen.gapValue ?? 0) / leader.gapValue) * 100) : null;
  const retentionPrefix = retentionPct != null ? `Retains ~${retentionPct}% of QUALITY's real capability — ` : "Adequate capability — ";
  const dimension = resolveResourceDimension(registry, comparisonPool, efficiencyDimensions(registry, comparisonPool, providerCapacity));
  if (!dimension?.key.startsWith("kairo.") && compareNearEquivalentQuota(chosen, leader, leader, role, providerCapacity) < 0) {
    return { reason: `${retentionPrefix}chosen for lower real provider quota pressure (more real headroom).`, decisionType: "tiebreak", savings: null };
  }
  if (dimension) {
    const chosenValue = resolveDimension(dimension, registry, chosen.model);
    const leaderValue = resolveDimension(dimension, registry, leader.model);
    if (chosenValue != null && leaderValue != null && chosenValue !== leaderValue) {
      const chosenIsBetter = dimension.better === "max" ? chosenValue > leaderValue : chosenValue < leaderValue;
      if (chosenIsBetter) {
        return {
          reason: `${retentionPrefix}chosen for ${dimension.label}.`,
          decisionType: poolSize >= 3 ? "pareto" : "tiebreak",
          savings: { dimension: dimension.key, label: dimension.label, from: leaderValue, to: chosenValue }
        };
      }
      // this dimension didn't favor the switch; a later real signal must
      // have — no real number to report from THIS one, fall through.
    }
  }
  if (TESTER_LATENCY_ROLES.has(role)) {
    const chosenSeconds = resolveMetric(registry, chosen.model, "endToEndSeconds");
    const leaderSeconds = resolveMetric(registry, leader.model, "endToEndSeconds");
    if (chosenSeconds != null && leaderSeconds != null && chosenSeconds < leaderSeconds) {
      return { reason: `${retentionPrefix}chosen for ${TESTER_LATENCY_DIMENSION.label}.`, decisionType: "tiebreak",
        savings: { dimension: TESTER_LATENCY_DIMENSION.key, label: TESTER_LATENCY_DIMENSION.label, from: leaderSeconds, to: chosenSeconds } };
    }
  }
  const chosenModelUsage = modelUsage.get(capKey(chosen.model)) ?? 0;
  const leaderModelUsage = modelUsage.get(capKey(leader.model)) ?? 0;
  const chosenProviderUsage = providerTechnicalUsage.get(chosen.model.adapterId) ?? 0;
  const leaderProviderUsage = providerTechnicalUsage.get(leader.model.adapterId) ?? 0;
  if (chosenModelUsage < leaderModelUsage || chosenProviderUsage < leaderProviderUsage) {
    return { reason: `${retentionPrefix}assigned to a different model/provider to avoid concentration.`, decisionType: "diversity", savings: null };
  }
  const chosenQuota = resolveProviderCapacity(providerCapacity, chosen.model);
  const leaderQuota = resolveProviderCapacity(providerCapacity, leader.model);
  if (chosenQuota != null && leaderQuota != null && chosenQuota > leaderQuota) {
    return { reason: `${retentionPrefix}chosen for lower real provider quota pressure.`, decisionType: "tiebreak", savings: null };
  }
  return {
    reason: `${retentionPrefix}chosen by a stable tiebreak, no real consumption/cost/duration/price/speed/concentration/quota signal distinguished them.`,
    decisionType: "tiebreak", savings: null
  };
}

/**
 * The single, real decision receipt behind one team entry — real per-
 * capability benchmark coverage (identities, not sources — see
 * activeBenchmarkCountForCapability/isCapabilityComparable), real
 * confidence/provisional state, and — only for EFFICIENT, where these
 * concepts actually apply — real retention against the QUALITY leader,
 * the real risk-based floor that had to be cleared, and the real
 * decisionType/savings a Pareto/tiebreak/diversity pick actually used.
 * Computed once here, during selection, so /models --evidence only ever
 * RENDERS this — it never recalculates coverage, retention, or savings
 * itself.
 * @param {{evaluation: import("./capability-scoring.js").RoleEvaluation|null, requiredCapabilities: string[], decisionType: "leader"|"pareto"|"tiebreak"|"diversity"|"fallback", retention?: number|null, requiredFloor?: number|null, riskLevel?: string|null, savings?: object|null}} params
 */
function withMeasuredCostReason(reason, chosen, measured) {
  if (chosen?.costSource !== "measured-role-cost") return reason;
  const runs = measured?.get?.(`${chosen.model.adapterId}::${chosen.model.modelId}`)?.runs;
  return `${reason ? `${reason} ` : ""}Measured role cost${runs ? ` from ${runs} runs` : ""}.`;
}

function withWeightsReason(reason, evaluation) {
  const weights = evaluation?.weights;
  if (!weights || Object.keys(weights).length < 2) return reason;
  const text = `Role weights: ${Object.entries(weights).map(([c, w]) => `${c} ${w.toFixed(2)}`).join(", ")}.`;
  return reason ? `${reason} ${text}` : text;
}

function buildDecisionEvidence({ evaluation, requiredCapabilities, decisionType, retention = null, requiredFloor = null, riskLevel = null, savings = null, ownedEvidence = null }) {
  const coverage = {};
  for (const capability of requiredCapabilities ?? []) {
    const have = evaluation?.benchmarkCountsByCapability?.[capability] ?? 0;
    const active = activeBenchmarkCountForCapability(capability);
    coverage[capability] = { have, active, comparable: active > 0 ? isCapabilityComparable(capability, have) : true };
  }
  return {
    coverage,
    confidence: evaluation?.confidence ?? null,
    isProvisional: evaluation?.isProvisional ?? false,
    decisionType,
    retention,
    requiredFloor,
    riskLevel,
    savings,
    weights: evaluation?.weights ?? null,
    // Unit A (S15): the metric each scored capability came from (component benchmarks or the composite index), never mixed on one scale.
    ...(evaluation?.signalSources ? { signalSources: evaluation.signalSources } : {}),
    ...(evaluation?.metricNotComparable ? { metricNotComparable: evaluation.metricNotComparable } : {}),
    ...(ownedEvidence ? {
      ownedEvidence: {
        origin: ownedEvidence.origin,
        adapterId: ownedEvidence.adapterId,
        modelId: ownedEvidence.modelId,
        executionKind: ownedEvidence.executionKind,
        probeId: ownedEvidence.probeId,
        probeVersion: ownedEvidence.probeVersion,
        validatorId: ownedEvidence.validatorId,
        validatorVersion: ownedEvidence.validatorVersion,
        accountKey: ownedEvidence.accountKey,
        verdict: ownedEvidence.verdict,
        cost: ownedEvidence.cost ?? null,
        durationMs: ownedEvidence.durationMs ?? null
      }
    } : {})
  };
}

/**
 * Which eligible, ranked candidates are "adequate" for a role under the
 * capability-floor policy — retain at least `capabilityFloor` fraction of
 * the real leader's score. Every current real role is ranked "max"
 * (higher capability wins); a defensive `better !== "max"` early return
 * exists below for any future "min"-ranked role (lower-is-better, e.g. a
 * real cost signal) — applying a capability floor to a value that isn't
 * a capability score at all would be applying it to the wrong axis
 * entirely, so such a role's every eligible candidate is treated as
 * already "adequate" rather than floor-filtered.
 */
function adequateCandidates(eligibleRanked, leader, better, capabilityFloor) {
  if (!eligibleRanked.length) return [];
  if (better !== "max") return eligibleRanked;
  // The floor compares REAL, scale-normalized gap values (never the
  // rank-only percentile — see leaderAdvantage's comment), so a genuinely
  // 85%-capable real alternative still clears an 80% floor even with only
  // 2 real candidates, instead of reading as a flat 0% (percentile's
  // runner-up value with 2 candidates).
  if (leader.gapValue == null) return [leader];
  const floorValue = leader.gapValue * capabilityFloor;
  return eligibleRanked.filter((entry) => entry.gapValue != null && entry.gapValue >= floorValue);
}

function efficientPublicRoleRanking(models, eligibility, compute, better, gaps, evaluations, role, providerCapacity = null, qualityOptions = null, incompleteByModel = null) {
  const entries = eligibility ? rankEligible(models, eligibility, compute, better) : rankBy(models, compute, better);
  const publicRanked = attachGapValues(entries, gaps, incompleteByModel);
  const eligibleRanked = qualityOptions ? withMeasuredQuality(publicRanked, ...qualityOptions) : publicRanked;
  return { ...preferComparableCandidates(eligibleRanked, evaluations, role, providerCapacity), eligibleRanked };
}

// Live routing shares the team's evidence tier, aptitude floor, and AA cost.
// Qualify against the full pool BEFORE rejecting pressured/unroutable routes.
export function cheapestQualifiedAlternative(models, eligibility, registry, { role, roleCapabilities = ROLE_CAPABILITIES, providerCapacity, accept, roleCatalog = null, priceCatalog = models, ownedEvidenceStore = null, accountKey = "default", projectDemand = null }) {
  return withRoleCatalog(roleCatalog, () => cheapestQualifiedAlternativeImpl(models, eligibility, registry, { role, roleCapabilities, providerCapacity, accept, priceCatalog, ownedEvidenceStore, accountKey, projectDemand }));
}
// The qualification stages of one role, shared by cheapestQualifiedAlternative (which picks) and roleQualificationReasons (which explains):
// one policy, never a second selector. Null when the role has no definition.
function roleQualificationStages(models, eligibility, registry, { role, roleCapabilities, priceCatalog, ownedEvidenceStore, accountKey, projectDemand }) {
  const owned = collectOwnedEvidenceCompetitors({
    models: models.filter(model => isModelCompatibleWithRole(model, role, priceCatalog)),
    eligibility, store: ownedEvidenceStore, role, accountKey
  });
  if (owned.path === "owned") {
    const candidates = demandCandidates(rankOwnedEvidenceEfficient(owned.competitors), role,
      roleDemandFloor(role), { fallback: false }).pool;
    return { path: "owned", owned, qualified: candidates };
  }
  const aaModels = models.filter(model => model.evidenceStatus !== "unscored");
  const effectiveRegistry = ensureRegistry(aaModels, registry);
  // D2: qualify with the same effective capabilities seating uses, so a capability seating treats as optional
  // (no usable pool evidence) never drops a model that clears the role floor there.
  roleCapabilities = poolAwareRoleCapabilities(effectiveRegistry, aaModels, roleCapabilities, eligibility, projectDemand);
  const { roleDefinitions, evaluationsByRole, gapValueByRole, incompleteByRole } = buildAiTeamRoleDefinitions(effectiveRegistry, aaModels, roleCapabilities);
  const definition = roleDefinitions.find(entry => entry.role === role);
  if (!definition) return null;
  const { compute, better } = definition;
  const compatibilityCatalog = priceCatalog;
  const { pool, eligibleRanked } = efficientPublicRoleRanking(aaModels.filter(model => isModelCompatibleWithRole(model, role, compatibilityCatalog)), null, compute, better, gapValueByRole[role], evaluationsByRole[role], role);
  const required = normalizeRoleCapabilities(roleCapabilities[role]).required;
  const floor = roleDemandFloor(role, null, required);
  const { pool: qualified } = demandCandidates(pool.filter(entry => isModelCompatibleWithRole(entry.model, role, compatibilityCatalog)), role, floor, { fallback: false });
  return { path: "public", owned, qualified, pool, eligibleRanked, floor, required, incomplete: incompleteByRole[role] ?? new Map(), effectiveRegistry };
}
function cheapestQualifiedAlternativeImpl(models, eligibility, registry, { role, roleCapabilities, providerCapacity, accept, priceCatalog, ownedEvidenceStore, accountKey, projectDemand }) {
  const stages = roleQualificationStages(models, eligibility, registry, { role, roleCapabilities, priceCatalog, ownedEvidenceStore, accountKey, projectDemand });
  if (!stages) return null;
  if (stages.path === "owned") return stages.qualified.filter(row => accept(row.model))[0]?.model ?? null;
  const available = stages.qualified.filter(entry => eligibility[entry.model.adapterId]?.ok === true && accept(entry.model));
  const weighted = withQuotaCosts(available, providerCapacity, (model, key) => resolveMetric(stages.effectiveRegistry, model, key));
  return lowestCostCandidates(weighted).find(entry => Number.isFinite(entry.quotaCostWeight))?.model ?? null;
}

/** What the owned-evidence store holds for one model and the role's probe, in words: never a qualification by itself (stage 02 S3). */
function ownedEvidenceNote(store, model, role, accountKey) {
  const probe = currentProbeForRole(role);
  if (!probe || !store?.getValidatedVerdict) return null;
  const validated = store.getValidatedVerdict({ adapterId: model.adapterId, modelId: model.modelId, accountKey: normalizeAccountKey(accountKey),
    role: probe.role, probeId: probe.probeId, probeVersion: probe.probeVersion });
  if (!validated) return null;
  const when = validated.finishedAt ?? validated.startedAt ?? null;
  const ref = `${probe.probeId} v${probe.probeVersion}${when ? ` (${when})` : ""}`;
  if (validated.verdict === "fail") return `its ${ref} validated verdict is a fail`;
  if (validated.verdict !== "pass") return null;
  if (!validated.identity) return `its ${ref} pass is a historical record without a served-model identity, which never certifies a new admission`;
  if (!identityAdmitsOperationalProof(validated.identity)) {
    return `its ${ref} pass has a served identity that is ${validated.identity.identityConfidence ?? "unconfirmed"} (requested ${validated.identity.requestedModelId ?? model.modelId}, served ${validated.identity.servedModelId ?? "unknown"}, source ${validated.identity.identitySource ?? "none"}, provider ${validated.identity.provider ?? model.adapterId}): it stays pending and never qualifies`;
  }
  return null;
}

/**
 * Stage 02 S3: why each model is or is not in the role's qualified set, from the same stages cheapestQualifiedAlternative applies
 * (owned-evidence competition first, else public evidence against the role demand floor). Evidence counts per responsibility: only the
 * role's own probe is read. Every provider counts as eligible here, as in the router's qualification. Returns modelKey -> {qualified, code, detail}.
 */
export function roleQualificationReasons(models, registry, { role, roleCapabilities = ROLE_CAPABILITIES, roleCatalog = null, priceCatalog = models, ownedEvidenceStore = null, accountKey = "default", projectDemand = null }) {
  return withRoleCatalog(roleCatalog, () => {
    const out = new Map();
    const eligibility = Object.fromEntries([...new Set(models.map(model => model.adapterId))].map(id => [id, { ok: true }]));
    const stages = roleQualificationStages(models, eligibility, registry, { role, roleCapabilities, priceCatalog, ownedEvidenceStore, accountKey, projectDemand });
    const note = model => ownedEvidenceNote(ownedEvidenceStore, model, role, accountKey);
    const withNote = (detail, model) => { const extra = note(model); return extra ? `${detail}; ${extra}` : detail; };
    for (const model of models) {
      const key = modelKey(model);
      if (!isModelCompatibleWithRole(model, role, priceCatalog)) { out.set(key, { qualified: false, code: "outside_band", detail: `${role}: the model class does not belong in this role's band` }); continue; }
      if (!stages) { out.set(key, { qualified: false, code: "role_undefined", detail: `${role} has no capability definition` }); continue; }
      const qualifiedEntry = stages.qualified.find(entry => modelKey(entry.model) === key);
      if (qualifiedEntry) { out.set(key, { qualified: true, code: stages.path === "owned" ? "owned_evidence_pass" : "public_evidence", detail: null }); continue; }
      if (stages.path === "owned") {
        const probe = stages.owned.probe;
        const holders = stages.owned.competitors.map(row => `${row.model.adapterId}/${row.model.modelId}`).join(", ");
        out.set(key, { qualified: false, code: stages.owned.failed.has(key) ? "aptitude_not_qualified" : "owned_evidence_competition",
          detail: withNote(`${role} is decided among the models holding a validated, identity-confirmed pass of ${probe.probeId} (${holders}); this model holds none`, model) });
        continue;
      }
      if (model.evidenceStatus === "unscored") { out.set(key, { qualified: false, code: "no_public_evidence", detail: withNote("no public benchmark evidence", model) }); continue; }
      const ranked = stages.eligibleRanked.find(entry => modelKey(entry.model) === key);
      if (!ranked) {
        out.set(key, { qualified: false, code: "capability_unmeasured", detail: withNote(`no measurement for any required capability of ${role} (${stages.required.join(", ")})`, model) });
        continue;
      }
      const missing = stages.incomplete.get(key)?.missing ?? [];
      const unmeasured = missing.length ? `; no measurement for: ${missing.join(", ")}` : "";
      if (!stages.pool.some(entry => modelKey(entry.model) === key)) {
        out.set(key, { qualified: false, code: "evidence_not_comparable", detail: withNote(`provisional evidence where comparable candidates of similar strength exist${unmeasured}`, model) });
        continue;
      }
      const fit = roleFitScore(ranked);
      out.set(key, { qualified: false, code: "below_role_floor",
        detail: withNote(`role fit ${Number.isFinite(fit) ? Math.round(fit * 1000) / 1000 : "unknown"} is below the ${role} demand floor ${stages.floor}${unmeasured}`, model) });
    }
    return out;
  });
}

/**
 * EFFICIENT TEAM: the lowest quota-adjusted cost among eligible models
 * clearing the absolute normalized role-demand floor (.60 demanding, .60
 * standard, .35 light; an explicit capabilityFloor overrides it). Known
 * healthy quota precedes unknown quota, then unknown cost ranks last.
 * A floor miss keeps the best-scoring candidate with an explicit reason.
 * Reviewer independence is a hard gate: no same-provider fallback is allowed. Cost ties retain
 * the existing balance-point, efficiency and concentration tiebreaks.
 * Costs come only from provider catalog prices, matched AA prices, or
 * validated owned role observations; no model-name cost inference exists.
 * @param {Array<object>} models - scoreAvailableModels() output, computed
 *   across every candidate provider regardless of current eligibility.
 * @param {Record<string, {ok: boolean, reason?: string}>} eligibility
 * @param {ReturnType<import("./model-capability-registry.js").createCapabilityRegistry>|null} [registry]
 * @param {object} [options]
 * @param {number} [options.capabilityFloor] - Absolute normalized required-capability
 *   floor override; otherwise roleDemandFloor supplies the tier value.
 * @param {string[]} [options.teamProviders] - Allowed team providers (default TEAM_PROVIDERS).
 * @param {Record<string, import("./subscription-pressure-source.js").ProviderCapacity>|null} [options.providerCapacity] -
 *   real per-adapter quota headroom. Effective cost is base cost divided by
 *   the remaining quota fraction; missing quota makes no adjustment.
 * @returns {Array<{role: string, primary: object, fallback: object|null, reason: string|null}>}
 */
export function buildEfficientTeam(models, eligibility = {}, registry = null, options = {}) {
  return withCapScope(models, () => withRoleCatalog(options.roleCatalog, () => {
    const team = buildEfficientTeamImpl(models, eligibility, registry, options);
    if (options[COST_ONLY_EXPLANATION]) return team;
    const reference = buildEfficientTeamImpl(models, eligibility, registry, { ...options, [COST_ONLY_EXPLANATION]: true });
    return withStandardDiagnosis(withGenerationReasons(withStableSelectionReasons(team, reference, models)), team.standardDiagnosis, team.composition, team.generationExclusions, team.unseatedCauses);
  }));
}
function buildEfficientTeamImpl(models, eligibility, registry, options) {
  let roleCapabilities = options.roleCapabilities ?? DEFAULT_ROLE_CAPABILITIES;
  const { capabilityFloor = null, providerCapacity = null, ownedEvidenceStore = null, accountKey = "default", allowSyntheticOwnedEvidence = false, projectDemand = null, roleTelemetry = null } = options;
  const volumes = roleTelemetry?.volumes ?? null;
  const evidenceModels = options.evidenceModels ?? models;
  const standardTeam = resolveStandardTeamOption(options.standardTeam);
  models = models.filter(model => (options.teamProviders ?? TEAM_PROVIDERS).includes(model.adapterId));
  // Catalog-only competitors have no public evidence; partial AA rows may
  // lack composite indices while retaining real registry benchmarks.
  const aaModels = models.filter((model) => model.evidenceStatus !== "unscored");
  const effectiveRegistry = ensureRegistry(aaModels, registry);
  roleCapabilities = Object.fromEntries(normalizeBuilderRoles(Object.entries(roleCapabilities)
    .map(([role, capabilities]) => ({ role, capabilities })))
    .map(({ role, capabilities }) => [role, capabilities]));
  // Slice 10: as in buildAiTeam, the generation policy precedes the rankings and its exclusions narrow each role's candidates and
  // (Unit A, S15) each role's evaluation universe.
  const evaluated = evaluateRolesOverUniverse({ options, models, aaModels, registry, effectiveRegistry, roleCapabilities, eligibility, projectDemand, providerCapacity, evidenceModels });
  roleCapabilities = evaluated.roleCapabilities;
  const { roleDefinitions, evaluationsByRole, gapValueByRole, incompleteByRole, evidenceGapByRole, generationPolicy } = evaluated;
  const compatibilityCatalog = models;
  const roleRankings = roleDefinitions.map(({ role, compute, better }) => {
    const excluded = generationExcludedFor(generationPolicy, role);
    // Slice 11: a role that declares a context minimum never takes a model below it (or with an unknown window).
    const compatible = model => isModelCompatibleWithRole(model, role, compatibilityCatalog) && !excluded.has(modelKey(model)) && meetsRoleContextMinimum(model, role)
      && admittedForRole(options, role, model);
    const owned = collectOwnedEvidenceCompetitors({
      models: models.filter(compatible), eligibility, store: ownedEvidenceStore, role, accountKey,
      allowSynthetic: allowSyntheticOwnedEvidence
    });
    if (owned.path === "owned") {
      return { role, compute, better, ranked: withMeasuredQuality(rankOwnedEvidenceEfficient(owned.competitors), roleTelemetry, role, [], eligibility, capabilityFloor ?? roleDemandFloor(role, projectDemand)), usedProvisionalFallback: false, ownedPath: true };
    }
    // Same strength-aware comparability gate and S20 penalties as QUALITY;
    // apply the absolute role floor to the resulting candidates.
    const { pool: ranked, eligibleRanked, usedProvisionalFallback } = efficientPublicRoleRanking(aaModels.filter(model => compatible(model) && !owned.failed.has(`${model.adapterId}::${model.modelId}`)), eligibility, compute, better, gapValueByRole[role], evaluationsByRole[role], role, providerCapacity, [roleTelemetry, role, models.filter(model => compatible(model) && !owned.failed.has(`${model.adapterId}::${model.modelId}`)), eligibility, capabilityFloor ?? roleDemandFloor(role, projectDemand)], incompleteByRole[role]);
    return { role, compute, better, ranked, reviewerRanked: eligibleRanked, usedProvisionalFallback };
  });

  for (const ranking of roleRankings) {
    const allowed = entry => isModelCompatibleWithRole(entry.model, ranking.role, compatibilityCatalog);
    ranking.priceExcluded = ranking.ranked.filter(entry => !allowed(entry));
    ranking.ranked = ranking.ranked.filter(allowed);
    if (ranking.reviewerRanked) ranking.reviewerRanked = ranking.reviewerRanked.filter(allowed);
  }

  // Eligibility before seats: keep, per role, the candidates of the best evidence rank present (see seatAmongEligible).
  if (typeof options.candidateEligibility === "function") {
    for (const ranking of roleRankings.filter(row => !row.ownedPath)) {
      const bestOf = list => Math.min(...list.map(entry => options.candidateEligibility(ranking.role, entry.model)));
      const narrow = list => { const best = bestOf(list); return list.filter(entry => options.candidateEligibility(ranking.role, entry.model) === best); };
      const broad = ranking.reviewerRanked ?? ranking.ranked;
      if (!broad.length || narrow(broad).length === broad.length) continue;
      options.eligibilityMixed?.add(ranking.role);
      if (options.eligibilityRestrict !== "all" && !options.eligibilityRestrict?.has(ranking.role)) continue;
      ranking.ranked = ranking.ranked.length ? narrow(ranking.ranked) : ranking.ranked;
      if (ranking.reviewerRanked) ranking.reviewerRanked = narrow(ranking.reviewerRanked);
    }
  }

  if (generationPolicy) generationPolicy.ownedPathRoles = new Set(roleRankings.filter(ranking => ranking.ownedPath).map(ranking => ranking.role));
  let rolePools = roleRankings.map(({ role, better, ranked, reviewerRanked, ownedPath }) => {
    const weighted = withQuotaCosts(ranked, providerCapacity, (model, key) => resolveMetric(effectiveRegistry, model, key), measuredRoleCosts(roleTelemetry, role));
    return {
      role, better,
      reviewerRanked: isIndependentReview(role) ? withQuotaCosts(reviewerRanked ?? ranked, providerCapacity, (model, key) => resolveMetric(effectiveRegistry, model, key), measuredRoleCosts(roleTelemetry, role)) : null,
      ...demandCandidates(weighted, role, capabilityFloor ?? roleDemandFloor(role, projectDemand, normalizeRoleCapabilities(roleCapabilities[role]).required)),
      leader: weighted[0] ?? null,
      ranked: weighted,
      evidenceGaps: ownedPath ? null : evidenceGapByRole[role]
    };
  });
  rolePools = restrictRoleBands(rolePools, roleRankings, options.roleBandPools, providerCapacity, effectiveRegistry, roleTelemetry);
  // Phase forecasts retain the original evidence cohort: removing an exhausted
  // provider before scoring would change percentiles and admit weaker models.
  const qualifiedLadders = options.phaseProviders ? new Map(rolePools.map(pool => {
    const ranking = roleRankings.find(entry => entry.role === pool.role);
    const all = withQuotaCosts((ranking.reviewerRanked ?? ranking.ranked).filter(entry => !options.roleBandPools?.[pool.role] || options.roleBandPools[pool.role].some(model => modelKey(model) === modelKey(entry.model))), providerCapacity,
      (model, key) => resolveMetric(effectiveRegistry, model, key), measuredRoleCosts(roleTelemetry, pool.role));
    return [pool.role, demandCandidates(all, pool.role, pool.floor, { fallback: false }).pool];
  })) : null;
  if (options.phaseProviders) {
    rolePools = rolePools.map(pool => {
      const qualified = qualifiedLadders.get(pool.role)
        .filter(entry => options.phaseProviders.includes(entry.model.adapterId)
          && (!options.phaseRoleProviderAllowed || options.phaseRoleProviderAllowed(pool.role, entry.model.adapterId)));
      return { ...pool, pool: qualified, ranked: qualified, fullRanked: qualified,
        reviewerRanked: isIndependentReview(pool.role) ? qualified : null, leader: qualified[0] ?? null };
    });
  }
  const makeSorter = (role, modelUsage, providerTechnicalUsage) => {
    const ranking = roleRankings.find((r) => r.role === role);
    const dominated = generationPolicy ? dominatedKeysOf(generationPolicy.classification, role) : null;
    if (ranking?.ownedPath) {
      // Prefer observed owned cost/duration (encoded in `.value`), then diversity.
      return partitionSorter((candidates) => [...candidates].sort((a, b) => {
        if (a.value !== b.value) return b.value - a.value;
        const aModelUsage = modelUsage.get(capKey(a.model)) ?? 0;
        const bModelUsage = modelUsage.get(capKey(b.model)) ?? 0;
        if (aModelUsage !== bModelUsage) return aModelUsage - bModelUsage;
        const aProviderUsage = providerTechnicalUsage.get(a.model.adapterId) ?? 0;
        const bProviderUsage = providerTechnicalUsage.get(b.model.adapterId) ?? 0;
        if (aProviderUsage !== bProviderUsage) return aProviderUsage - bProviderUsage;
        const adapterCompare = a.model.adapterId.localeCompare(b.model.adapterId);
        return adapterCompare !== 0 ? adapterCompare : a.model.modelId.localeCompare(b.model.modelId);
      }), dominated);
    }
    const { leader } = rolePools.find((r) => r.role === role);
    return partitionSorter((candidates) => sortByEfficiencyPriority(candidates, effectiveRegistry, providerCapacity, modelUsage, providerTechnicalUsage, leader, role), dominated);
  };
  const { results, standardDiagnosis, composition } = assignCoordinatedTeam(rolePools, makeSorter, "efficient", providerCapacity, projectDemand, volumes, options.strictModelCap === true, options.phaseProviders != null, compatibilityCatalog, options.teamProviders ?? TEAM_PROVIDERS,
    standardContext(standardTeam, models, eligibility, options.phaseProviders ?? null, generationExcludedAny(generationPolicy)), options[COST_ONLY_EXPLANATION] === true, compositionBudgetOf(options), options.builderReviewerFeasibility !== false);

  const entries = [];
  for (const { role, compute, better } of roleDefinitions) {
    const result = results[role];
    if (result?.standard) { entries.push(standardSeatEntry(role, result, effectiveRegistry, roleCapabilities)); continue; }
    const ranking = roleRankings.find((r) => r.role === role);
    const { ranked: eligibleRanked, usedProvisionalFallback } = ranking;
    const globalRanked = withMeasuredQuality(rankBy(aaModels.filter(model => isModelCompatibleWithRole(model, role, compatibilityCatalog) && !generationExcludedFor(generationPolicy, role).has(modelKey(model)) && meetsRoleContextMinimum(model, role)), compute, better), roleTelemetry, role, [], eligibility, capabilityFloor ?? roleDemandFloor(role, projectDemand));
    if (result?.reasonKind !== "reviewer_independence" && !eligibleRanked.length && !globalRanked.length && ![...(roleTelemetry?.roles?.[role]?.values() ?? [])].some(data => data.resultRuns >= MIN_ROLE_RUNS)) {
      // S21: an unfilled tier-restricted seat (authority or cell lead) stays visible; any other seat keeps the earlier skip.
      const tierSeat = currentRegistry()[role];
      if (tierSeat?.class === "authority" || tierSeat?.cellLead === true) entries.push({ role, primary: null, fallback: null, assignmentState: "blocked",
        reason: tierSeat.class === "authority" ? "No qualified frontier authority is available." : "No qualified non-frontier model is available for this seat." });
      continue;
    }

    if (options.phaseProviders && !result?.entry) {
      entries.push({ role, primary: null, fallback: null, assignmentState: "blocked",
        reason: "No qualified budgeted assignment is available in this phase." });
      continue;
    }

    const requiredCapabilities = roleCapabilities[role]?.required ?? [];
    if (!eligibleRanked.length && [...(roleTelemetry?.roles?.[role]?.values() ?? [])].some(data => data.resultRuns >= MIN_ROLE_RUNS)) {
      entries.push({ role, primary: null, fallback: null, assignmentState: "blocked",
        reason: "No eligible model meets the role quality floor after measured success rate evidence." });
      continue;
    }
    if (result?.reasonKind === "quota_exhausted") {
      entries.push({ role, primary: null, fallback: null, assignmentState: "blocked", failureCode: "quota_exhausted",
        reason: "No composition is executable now: every qualified provider for this role has an exhausted quota window." });
      continue;
    }
    if (result?.reasonKind === "model_cap") {
      entries.push({ role, primary: null, fallback: null, reason: [result.strictCapReason, standardDiagnosis[role]].filter(Boolean).join(" "),
        selection: result.selection, assignmentState: "blocked", failureCode: "model_cap",
        ...(result.capRestriction ? { restriction: result.capRestriction, discardedCandidates: result.capDiscarded } : {}),
        ...(result.composition ? { composition: result.composition } : {}) });
      continue;
    }
    if (result?.reasonKind === "reviewer_independence") {
      entries.push({
        role, primary: null, fallback: null, assignmentState: "blocked", failureCode: "reviewer_independence",
        reason: role === "Reviewer" ? "Reviewer needs a different provider than the Builder; none is available, eligible and near-equivalent." : `${role} needs a different provider than every Builder; none is available, eligible and near-equivalent.`,
        selection: result.selection,
        decisionEvidence: buildDecisionEvidence({ evaluation: null, requiredCapabilities, decisionType: "fallback" })
      });
      continue;
    }

    const requiredFloor = capabilityFloor ?? roleDemandFloor(role, projectDemand, normalizeRoleCapabilities(roleCapabilities[role]).required);
    const riskLevel = getRoleProfile(role)?.riskLevel ?? null;

    if (!result?.entry) {
      const globalLeader = globalRanked[0] ?? eligibleRanked[0];
      entries.push({
        role, primary: globalLeader ? toTeamModel(globalLeader.model, false, effectiveRegistry) : null, fallback: null,
        assignmentState: "blocked", reason: "No eligible model meets the role quality floor.",
        decisionEvidence: buildDecisionEvidence({ evaluation: null, requiredCapabilities, decisionType: "fallback", requiredFloor, riskLevel })
      });
      continue;
    }

    const leader = eligibleRanked[0];
    const chosen = result.entry;
    const evalFor = (model) => evaluationsByRole[role]?.get(modelKey(model)) ?? null;
    const retention = leader.gapValue ? (chosen.gapValue ?? 0) / leader.gapValue : null;

    const banded = Boolean(rolePools.find(entry => entry.role === role)?.bandKeys);
    const globalLeader = banded ? (inRoleBand(rolePools, role, globalRanked)[0] ?? leader) : (globalRanked[0] ?? eligibleRanked[0]);
    const globalLeaderEligible = eligibility[globalLeader.model.adapterId]?.ok === true;
    const globalLeaderIsStrictlyBetter = better === "max" ? globalLeader.value > leader.value : globalLeader.value < leader.value;
    if (!ranking.ownedPath && !isIndependentReview(role) && !globalLeaderEligible && globalLeaderIsStrictlyBetter) {
      // Same "unavailable real leader" transparency AI TEAM has — never
      // hidden, with the efficient real pick among the rest as fallback.
      entries.push({
        role, primary: toTeamModel(globalLeader.model, false, effectiveRegistry), fallback: toTeamModel(chosen.model, true, effectiveRegistry),
        reason: `Real capability leader is temporarily unavailable (${eligibility[globalLeader.model.adapterId]?.reason ?? "not eligible"}).`,
        selection: result.selection,
        ...(result.evidenceGap ? { evidenceGap: result.evidenceGap } : {}),
        decisionEvidence: buildDecisionEvidence({ evaluation: evalFor(chosen.model), requiredCapabilities, decisionType: "fallback", retention, requiredFloor, riskLevel })
      });
      continue;
    }

    const fallbackPool = options.phaseProviders ? rolePools.find(pool => pool.role === role).ranked : inRoleBand(rolePools, role, eligibleRanked);
    const fallbackEntry = isIndependentReview(role) ? null : fallbackPool
      .find(r => r.model.adapterId !== chosen.model.adapterId && !hasExhaustedQuotaWindow(providerCapacity?.[r.model.adapterId]));
    let reason;
    let decisionType;
    let savings = null;
    const ownedEvidence = chosen.ownedEvidence ?? null;
    if (ranking.ownedPath && ownedEvidence) {
      reason = formatOwnedEvidenceReason(ownedEvidence, "efficient");
      decisionType = "owned-evidence";
    } else if (result.reasonKind === "evidence-gap-repair" || result.reasonKind === "cap-repair") {
      reason = result.repairReason;
      decisionType = "diversity";
    } else if (result.reasonKind === "builder-light-exchange") {
      reason = "Reassigned a floor-qualified resource after comparing measured Builder fit.";
      decisionType = "diversity";
    } else if (result.costRestricted) {
      const retentionPrefix = `Meets absolute demand floor ${requiredFloor} — `;
      reason = `${retentionPrefix}${tradeoffReason(role, projectDemand, chosen.quotaPolicy?.pressure ?? 0, false, volumes)}`;
      decisionType = "efficient";
    } else if (usedProvisionalFallback) {
      reason = "Only provisional evidence available for this role — no real candidate cleared comparable benchmark coverage.";
      decisionType = "fallback";
    } else if (result.reasonKind === "only-adequate-floor") {
      reason = "Only adequate option — no real alternative clears the capability floor.";
      decisionType = "fallback";
    } else if (result.reasonKind === "only-adequate-concentration") {
      reason = "Only adequate option — no real alternative avoids concentration without forcing a repeat.";
      decisionType = "fallback";
    } else if (result.reasonKind === "decisive-override") {
      reason = "Decisive real capability advantage — kept despite exceeding the concentration limit.";
      decisionType = "leader";
    } else {
      const decision = describeEfficiencyDecision(chosen, leader, effectiveRegistry, providerCapacity, result.modelUsageSnapshot, result.providerUsageSnapshot, result.poolSize ?? 1, role);
      reason = decision.reason?.replace(/^Retains ~[\d.]+% of QUALITY's real capability[^—]*— /, `Meets absolute demand floor ${requiredFloor} — `);
      decisionType = decision.decisionType;
      savings = decision.savings;
    }
    const demand = rolePools.find(entry => entry.role === role);
    if (demand.floorMiss) { reason = floorMissReason(role, demand.floor, projectDemand, chosen.quotaPolicy?.pressure ?? 0, false, volumes); decisionType = "fallback"; }
    if (demand.independentFloorMiss) {
      reason = `${floorMissReason(role, demand.floor, projectDemand, chosen.quotaPolicy?.pressure ?? 0, true, volumes)} Selected below the demanding floor (${demand.floor}), chosen for independence from Builder's provider.`;
      decisionType = "fallback";
    }
    if (result.independenceSelected && !/independen/i.test(reason ?? "")) {
      reason = `${reason ? `${reason} ` : ""}Kept independent from Builder's provider.`;
      if (decisionType === "leader") decisionType = "diversity";
    }
    if (result.builderProviderReason) reason = `${reason ?? ""} ${result.builderProviderReason}`.trim();
    if (result.balanceReason) reason = `${reason ?? ""} ${result.balanceReason}`.trim();
    const incomplete = seatIncompleteEvidence(incompleteByRole[role]?.get(modelKey(chosen.model)), result);
    if (incomplete) reason = `${reason ? `${reason} ` : ""}${incompleteEvidenceReason(incomplete)}`;
    reason = withMeasuredCostReason(reason, chosen, roleTelemetry?.roles?.[role]);
    reason = withWeightsReason(reason, evalFor(chosen.model));
    if (result.independenceReason) reason = result.independenceReason;
    if (chosen.measuredQuality) reason = `${reason ? `${reason} ` : ""}Measured success rate ${Math.round(chosen.measuredQuality.successRate * 100)}% from ${chosen.measuredQuality.resultRuns} results used as role fit instead of public benchmarks.`;
    entries.push({
      role, primary: toTeamModel(chosen.model, true, effectiveRegistry),
      fallback: fallbackEntry ? toTeamModel(fallbackEntry.model, true, effectiveRegistry) : null,
      reason,
      selection: result.selection,
      ...(result.independenceLevel ? { independence: { level: result.independenceLevel, basis: "same_provider_different_model" } } : {}),
      ...(result.evidenceGap ? { evidenceGap: result.evidenceGap } : {}),
      decisionEvidence: buildDecisionEvidence({ evaluation: evalFor(chosen.model), requiredCapabilities, decisionType, retention, requiredFloor, riskLevel, savings, ownedEvidence })
    });
  }
  const unseatedCauses = unseatedRoleCauses({ entries, roles: roleDefinitions.map(definition => definition.role), models, eligibility, generationPolicy, compatibilityCatalog,
    registry: effectiveRegistry, roleCapabilities: evaluated.evidenceCapabilities, roleRankings, sameProviderReview: role => sameProviderAllowedFor(role, projectDemand) });
  const team = withGenerationEvidence(withProjectReason(withPolicyReasons(withUnseatedCauses(entries, unseatedCauses), volumes), projectDemand), options[COST_ONLY_EXPLANATION] ? null : generationPolicy);
  return withStandardDiagnosis(options.phaseProviders ? team.map(entry => ({ ...entry,
    qualifiedAlternatives: (qualifiedLadders.get(entry.role) ?? []).map(candidate => toTeamModel(candidate.model, true, effectiveRegistry))
  })) : team, standardDiagnosis, composition, generationPolicy?.exclusions?.records ?? null, unseatedCauses);
}
