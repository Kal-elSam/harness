import { chooseComparisonVariant, classifyEffortVariant } from "./benchmark-effort-variant.js";

// Robust multi-metric role scoring: percentile-normalized, confidence-aware,
// never a fabricated zero for missing evidence. Consumes the same raw
// CapabilityRegistry evidence (model-capability-registry.js) that AI TEAM
// always has — this module owns turning that evidence into a per-role
// score; it never collects evidence itself.
//
// Why percentiles, not the AA composite indices directly: AA's
// intelligenceIndex/codingIndex are already a blend Kairo doesn't control
// (which benchmarks, what weights) and mix 0-100/0-1 scales across
// sources. Ranking on percentile position within Kairo's own real,
// accessible candidate pool sidesteps the whole scale question — relative
// order is scale-invariant — and stops one blended vendor number from
// silently deciding a role Kairo could score on its own real component
// benchmarks instead.
//
// Percentile alone can't decide EVERYTHING, though: with Kairo's typical
// real candidate pool (2-3 accessible providers), a percentile rank is
// always exactly {0, 0.5, 1} — it encodes ORDER, never real magnitude, by
// construction. Two models 1% apart and two models 40% apart both just
// read "1 vs 0" with only two real candidates. So this module exports two
// parallel, deliberately different numbers per model: capabilityPercentile
// (robust rank position — decides WHO'S AHEAD) and a separate real,
// scale-normalized gap value (decides HOW CLOSE — near-equivalence bands
// and capability floors in model-intelligence.js compare THIS, never the
// percentile, so small pools keep real granularity instead of collapsing
// every non-winner to a floor-failing 0).

/**
 * @typedef {"reasoning"|"coding"|"terminalExecution"|"softwareExecution"|"instructionFollowing"|"agenticExecution"|"responseTime"} Capability
 */

/**
 * One real, distinct benchmark identity per row — `metricAliases` lists
 * every metric NAME any connected source uses for that SAME real
 * benchmark (e.g. AA's free API reports GPQA as "gpqa"; a manufacturer's
 * own launch-page table reports the identical benchmark as
 * "gpqa-diamond"). Deduplicated via bestEvidence-style pick (verified
 * first, then most recent) BEFORE ranking, so the same real benchmark
 * reported by two sources counts once, never twice in a capability's
 * median. Distinct real benchmarks (GPQA vs HLE — Humanity's Last Exam is
 * a different exam, not a rename) always stay separate rows.
 *
 * terminalBenchV2/terminalBenchHard and an explicit-2.0 terminal-bench row
 * are pooled as one identity here, inheriting the same grouping this
 * codebase's CANONICAL_CAPABILITIES table already uses elsewhere — not a
 * new decision introduced by this module. Terminal-Bench Science (0.1) and
 * each CursorBench version rank in their own cohorts, and a row whose
 * version is null or unknown joins none of these versioned cohorts.
 *
 * tauBanking is deliberately excluded from softwareExecution: it's kept
 * as a separate agentic/tool-use signal, never counted as software
 * engineering capability, per explicit product decision.
 * Each alias also carries its own real `scale` ("unit": 0-1 fraction, as
 * AA's free API and most independent evals report; "hundred": 0-100
 * score, as manufacturer launch tables tend to report) — used ONLY by the
 * real-gap calculation below, never by the percentile ranking (which is
 * scale-invariant by construction).
 * @type {Array<{benchmarkId: string, family?: string, benchmarkVersion?: string, prior?: boolean, supplementary?: boolean, variantSensitive?: boolean, weight?: number, capability: Capability, metricAliases: Array<{metric: string, scale: "unit"|"hundred", versions?: string[], exceptVersions?: string[], nameVersion?: string}>}>}
 */
export const BENCHMARK_IDENTITIES = [
  { benchmarkId: "gpqa", capability: "reasoning", metricAliases: [{ metric: "gpqa", scale: "unit" }, { metric: "gpqa-diamond", scale: "hundred" }, { metric: "gpqa_diamond", scale: "unit" }] },
  { benchmarkId: "hle", capability: "reasoning", metricAliases: [{ metric: "hle", scale: "unit" }] },
  { benchmarkId: "mmlu-pro", capability: "reasoning", metricAliases: [{ metric: "mmluPro", scale: "unit" }] },
  { benchmarkId: "livecodebench", capability: "coding", metricAliases: [{ metric: "liveCodeBench", scale: "unit" }] },
  { benchmarkId: "scicode", capability: "coding", metricAliases: [{ metric: "sciCode", scale: "unit" }] },
  { benchmarkId: "terminal-bench", benchmarkVersion: "2.0", family: "terminal-bench", capability: "terminalExecution", metricAliases: [
    // The metric name already identifies version 2.0: a null version is accepted, any other explicit version is rejected.
    // terminalBenchHard carries no version rule (unchanged pooling).
    { metric: "terminalBenchV2", scale: "unit", nameVersion: "2.0" }, { metric: "terminalBenchHard", scale: "unit" },
    // An entry joins this cohort only when it names version 2.0; a null, unknown or other version joins no cohort.
    { metric: "terminal-bench", scale: "hundred", versions: ["2.0"] }
  ] },
  // Terminal-Bench Science is a different task set than Terminal-Bench 2.0: its own cohort, never pooled with 2.0, 4.0 or 4.1.
  { benchmarkId: "terminal-bench-science", benchmarkVersion: "0.1", family: "terminal-bench", capability: "terminalExecution", metricAliases: [
    { metric: "terminal-bench-science", scale: "hundred", versions: ["0.1"] }
  ] },
  // Different versions rank in separate cohorts; either version covers
  // the same terminal-execution evidence family.
  { benchmarkId: "terminal-bench-v4", benchmarkVersion: "4.0", family: "terminal-bench", capability: "terminalExecution", metricAliases: [
    { metric: "terminalBenchV4", scale: "unit", nameVersion: "4.0" },
    // S15: vendor snapshots report the version on the entry, not in the metric name.
    { metric: "terminal-bench", scale: "hundred", versions: ["4.0"] }
  ] },
  // 4.1 is the independent tbench.ai leaderboard (a different task set and
  // run protocol than the 4.0 vendor tables), so it ranks in its own cohort
  // and never mixes values with 4.0; it still covers the same family.
  { benchmarkId: "terminal-bench-v4-1", benchmarkVersion: "4.1", family: "terminal-bench", capability: "terminalExecution", metricAliases: [
    { metric: "terminal-bench", scale: "hundred", versions: ["4.1"] }
  ] },
  // The vendor states CursorBench versions are not comparable, so each version ranks in its own cohort (same family, one coverage count).
  // A row with a null, unknown or other version joins neither cohort.
  { benchmarkId: "cursorbench", benchmarkVersion: "3.2.0", family: "cursorbench", capability: "softwareExecution", metricAliases: [
    { metric: "cursorbench", scale: "hundred", versions: ["3.2.0"] }
  ] },
  { benchmarkId: "cursorbench-v4", benchmarkVersion: "4.0", family: "cursorbench", capability: "softwareExecution", metricAliases: [
    { metric: "cursorbench", scale: "hundred", versions: ["4.0"] }
  ] },
  { benchmarkId: "effort-outcome", capability: "softwareExecution", prior: true, metricAliases: [{ metric: "effort.passRate", scale: "unit" }] },
  { benchmarkId: "kairo-success", capability: "softwareExecution", metricAliases: [{ metric: "kairo.success", scale: "unit" }] },
  { benchmarkId: "ifbench", capability: "instructionFollowing", metricAliases: [{ metric: "ifBench", scale: "unit" }] },
  // S29: AA's documented-endpoint agentic index (0-100) is its own multi-step
  // tool-use signal, never folded into coding or terminal execution.
  { benchmarkId: "aa-agentic-index", capability: "agenticExecution", metricAliases: [{ metric: "agenticIndex", scale: "hundred" }] },
  // Both agentic measurements cover the existing tool-use evidence family.
  { benchmarkId: "tau-airline", family: "aa-agentic-index", capability: "agenticExecution", metricAliases: [{ metric: "tau_bench_verified_airline", scale: "unit" }] },
  // Supplementary measurements score independently of comparable-family coverage.
  // Keep the frozen index separate from AA's existing composite fallback.
  { benchmarkId: "openrouter-aa-coding", capability: "coding", supplementary: true, metricAliases: [{ metric: "openrouterCodingIndex", scale: "hundred" }] },
  { benchmarkId: "design-arena-code", capability: "coding", supplementary: true, weight: 0.5, metricAliases: [{ metric: "designArenaCodeWinRate", scale: "hundred" }] },
  // S30: AA median end-to-end response time in seconds, LOWER is better (see
  // LOWER_IS_BETTER_METRICS). Only the Test Runner role lists this capability.
  // Latency is variant-sensitive: a Non-reasoning row and a Max row of the same model differ by a factor of ten or
  // more, so it is compared only among rows of one effort-variant class (see benchmark-effort-variant.js).
  { benchmarkId: "aa-end-to-end-time", capability: "responseTime", variantSensitive: true, metricAliases: [{ metric: "endToEndSeconds", scale: "seconds" }] }
];

// A capability falls back to AA's own composite index ONLY when none of
// its component benchmarks (above) produced a real, comparable cohort
// anywhere in the current candidate pool — never alongside real component
// benchmarks (that would double-count the same underlying capability:
// once via its real components, once via the blended index that already
// includes them).
export const COMPOSITE_FALLBACKS = { reasoning: "intelligenceIndex", coding: "codingIndex" };

/**
 * The one version rule of a metric alias, shared by scoring and the default preset's evidence reader.
 * - `versions`: only a listed version; a null or missing version is rejected.
 * - `nameVersion`: the metric name already identifies its version; a null version or that exact version is accepted, any other explicit version rejected.
 * - `exceptVersions`: every version but the listed ones (a null version is accepted).
 * - none of these: every version is accepted.
 * @param {{versions?: string[], exceptVersions?: string[], nameVersion?: string}} alias
 * @param {string|null|undefined} version the benchmarkVersion of the evidence entry
 */
export function aliasAcceptsVersion(alias, version) {
  const entryVersion = version ?? null;
  if (alias.versions) return alias.versions.includes(entryVersion);
  if (alias.nameVersion) return entryVersion === null || entryVersion === alias.nameVersion;
  if (alias.exceptVersions) return !alias.exceptVersions.includes(entryVersion);
  return true;
}

function scoringBenchmarkIdentities(capability) {
  return BENCHMARK_IDENTITIES.filter((identity) => identity.capability === capability && !identity.prior);
}

function activeBenchmarkIdentities(capability) {
  return scoringBenchmarkIdentities(capability).filter(identity => !identity.supplementary);
}

/** Whether any recognized canonical or supplementary measurement is usable. */
export function hasCapabilityEvidence(registry, model, capability) {
  const id = registry.getIdentity(`${model.adapterId}:${model.modelId}`)?.id;
  if (!id) return false;
  const identities = scoringBenchmarkIdentities(capability);
  if (COMPOSITE_FALLBACKS[capability]) {
    identities.push({ metricAliases: [{ metric: COMPOSITE_FALLBACKS[capability], scale: "hundred" }] });
  }
  return identities.some(identity => bestAcrossAliases(registry, id, identity, true) != null);
}

/** How many of a capability's real, distinct benchmark families exist at all — reasoning: 3 (gpqa/hle/mmlu-pro), coding: 2, terminalExecution/instructionFollowing: 1 each. Static reference data (never per-model) — used by /models --evidence to render "X/Y benchmarks" alongside a real model's own count. */
export function activeBenchmarkCountForCapability(capability) {
  return new Set(activeBenchmarkIdentities(capability).map((identity) => identity.family ?? identity.benchmarkId)).size;
}

/**
 * How many of this capability's real, distinct benchmark families this
 * EXACT model has real evidence for — counting identities (AA's "hle" and
 * Hugging Face's "hle" are the SAME real benchmark, counted once), never
 * raw evidence entries or sources. Deliberately independent of whether a
 * comparable cohort formed for ranking (percentileForBenchmark's own,
 * separate concern) — this measures how much of the capability THIS
 * candidate's own evidence actually covers, regardless of who else is in
 * the pool.
 * @param {ReturnType<import("./model-capability-registry.js").createCapabilityRegistry>} registry
 * @param {object} model
 * @param {Capability} capability
 * @returns {number}
 */
export function countModelBenchmarks(registry, model, capability) {
  const id = registry.registerIdentity(model.adapterId, model.modelId, model.displayName ?? null);
  const families = new Set();
  for (const identity of activeBenchmarkIdentities(capability)) {
    if (bestAcrossAliases(registry, id, identity)) families.add(identity.family ?? identity.benchmarkId);
  }
  return families.size;
}

// A capability is "comparable" once real, distinct benchmark coverage
// reaches at least half of its real active benchmark families, rounded UP —
// reasoning (3 active) needs 2, coding (2 active) needs 1, and a
// capability with only ever one real known benchmark (terminalExecution,
// instructionFollowing) needs just that one — the 50% floor never
// demands evidence the real catalog structurally can't provide. Below
// that floor, a candidate is "provisional" for the capability: it can
// still be scored and ranked (never excluded outright — a real single
// data point is still real evidence), but never wins outright over a
// real, more broadly comparable candidate — see model-intelligence.js's
// own comparable-before-provisional selection order.
const COMPARABILITY_THRESHOLD_RATIO = 0.5;

/**
 * @param {Capability} capability
 * @param {number} benchmarkCount - this model's own real distinct benchmark-family count for the capability (see countModelBenchmarks)
 * @returns {boolean}
 */
export function isCapabilityComparable(capability, benchmarkCount) {
  const active = activeBenchmarkCountForCapability(capability);
  if (active === 0) return true; // no known real benchmark for this capability at all — never gate on something unmeasurable
  return benchmarkCount >= Math.ceil(active * COMPARABILITY_THRESHOLD_RATIO);
}

// Metrics where a LOWER value is the better real result. Every metric in
// BENCHMARK_IDENTITIES today is higher-is-better; this stays a real,
// checked table (not a hardcoded assumption baked into the ranking math)
// so a future lower-is-better benchmark is handled correctly without
// silently ranking it backwards.
const LOWER_IS_BETTER_METRICS = new Set(["endToEndSeconds"]);

// A latency in seconds has no 0-1 magnitude of its own; map it monotonically
// to one (assumption: 30s scores .5, 0s scores 1) so gap math stays comparable.
export const LATENCY_HALF_SCORE_SECONDS = 30;

function modelKey(model) {
  return `${model.adapterId}::${model.modelId}`;
}

function directionFor(metric) {
  return LOWER_IS_BETTER_METRICS.has(metric) ? "lower" : "higher";
}

// `asMagnitude` is for the 0-1 gap values only; rankings keep the raw seconds
// and apply the metric's own lower-is-better direction.
function convertByScale(scale, value, asMagnitude = false) {
  if (scale === "seconds") return asMagnitude ? 1 / (1 + Math.max(0, value) / LATENCY_HALF_SCORE_SECONDS) : value;
  return scale === "hundred" ? value / 100 : value;
}

/**
 * The single most trustworthy real entry for a model across every metric
 * alias of one benchmark identity — verified first, then most recent,
 * exactly bestEvidence()'s own rule, just applied across aliases instead
 * of a single metric name. This is the dedup step: the same real
 * benchmark reported under two different source-specific key names never
 * produces two competing data points for the same model. Returns the
 * alias's own `scale` alongside the raw entry, for callers that need a
 * real, unit-converted value (the gap calculation) — percentile ranking
 * itself never needs this, since relative order is scale-invariant.
 * @param {ReturnType<import("./model-capability-registry.js").createCapabilityRegistry>} registry
 * @param {string} id
 * @param {{preferNewestVersion?: boolean, metricAliases: Array<{metric: string, scale: string, benchmarkId?: string, benchmarkVersion?: string}>}} identity
 */
function bestAcrossAliases(registry, id, identity, usableOnly = false, entryFilter = null) {
  let best = null;
  for (const alias of identity.metricAliases) {
    for (const entry of registry.getEvidence(id, alias.metric)) {
      if (usableOnly && !Number.isFinite(entry.value)) continue;
      if (entry.provenance === "unknown") continue; // no defined measurement: never a value, whatever number it carries
      if (entryFilter && !entryFilter(entry)) continue;
      if (!aliasAcceptsVersion(alias, entry.benchmarkVersion)) continue;
      // Version precedence is opt-in for family aggregation. Ordinary alias
      // selection retains verified-then-date precedence within its cohort.
      const version = alias.benchmarkVersion ?? entry.benchmarkVersion ?? "";
      const versionOrder = identity.preferNewestVersion && best
        ? version.localeCompare(best.version, "en", { numeric: true }) : 0;
      const isBetter = !best
        || (entry.verified && !best.entry.verified)
        || (entry.verified === best.entry.verified && (versionOrder > 0
          || (versionOrder === 0 && Date.parse(entry.date ?? "") > Date.parse(best.entry.date ?? ""))));
      // The evidence's OWN real scale (set by the ingestion source that
      // actually knows it) always wins over the alias's metric-name-based
      // guess — two sources can share one metric name ("hle") while
      // genuinely reporting in different real scales (AA: 0-1 fraction;
      // Hugging Face: 0-100, verified live — DeepSeek-V4.1-Flash's real
      // HLE via HF is 63.9, not 0.639). The alias scale stays a fallback
      // only for evidence that never declared its own.
      if (isBetter) best = { entry, scale: entry.scale ?? alias.scale, version, benchmarkId: alias.benchmarkId };
    }
  }
  return best;
}

/** The effort-variant class one evidence entry of a model was measured on; null when nothing says. */
function entryVariantClass(entry, model) {
  return classifyEffortVariant({ variant: entry.modelConfig ?? model.costPerTaskVariant ?? null, name: model.name ?? null, slug: model.slug ?? null });
}

/**
 * How a pool compares a variant-sensitive signal: every model's rows are classified by effort variant and ONE class
 * is chosen for the whole pool by the same rule for every model (chooseComparisonVariant). A model compares only
 * on its rows of that class; a model with usable rows in other classes only is unmeasured-for-comparison. With no
 * labeled row in the pool (or an identity that is not variant-sensitive) nothing is filtered, which is exactly the
 * behaviour before variants existed.
 * @returns {{compared: string|null, accepts: (model: object, entry: object) => boolean, classesOf: (key: string) => Set<string|null>}|null}
 */
function variantContext(registry, models, identity) {
  if (!identity.variantSensitive) return null;
  const perModel = new Map();
  for (const model of models) {
    const id = registry.registerIdentity(model.adapterId, model.modelId, model.displayName ?? null);
    const classes = new Set();
    for (const alias of identity.metricAliases) {
      for (const entry of registry.getEvidence(id, alias.metric)) if (Number.isFinite(entry.value) && entry.provenance !== "unknown") classes.add(entryVariantClass(entry, model));
    }
    perModel.set(modelKey(model), classes);
  }
  const compared = chooseComparisonVariant([...perModel.values()].flatMap(classes => [...classes]));
  return { compared, accepts: (model, entry) => entryVariantClass(entry, model) === compared, classesOf: key => perModel.get(key) ?? new Set() };
}

const entryFilterFor = (context, model) => context && (entry => context.accepts(model, entry));

/**
 * The models that have usable evidence for a variant-sensitive capability but none in the class the pool compares on,
 * keyed by modelKey. They are UNMEASURED for comparison: they are left out of that capability's percentile and gap
 * value, so the existing missing-signal path (F5 imputation and the coverage penalty) handles them, instead of being
 * compared across effort variants.
 * @returns {Map<string, {capability: string, reason: "variant_unmatched", variant: string, comparedVariant: string}>}
 */
export function variantUnmatchedFor(registry, models, capability) {
  const result = new Map();
  for (const identity of scoringBenchmarkIdentities(capability).filter(identity => identity.variantSensitive)) {
    const context = variantContext(registry, models, identity);
    if (context.compared == null) continue;
    for (const model of models) {
      const classes = context.classesOf(modelKey(model));
      if (!classes.size || classes.has(context.compared) || result.has(modelKey(model))) continue;
      const own = [...classes].sort((a, b) => (a ?? "~").localeCompare(b ?? "~"))[0];
      result.set(modelKey(model), { capability, reason: "variant_unmatched", variant: own ?? "unlabeled", comparedVariant: context.compared });
    }
  }
  return result;
}

/**
 * The real measurements of one model for one capability, per underlying benchmark and per effort-variant class: a Map of
 * benchmarkId -> Map(variant class -> 0-1 magnitude, higher is better; a latency is mapped like the gap math maps it). Only a
 * usable, defined measurement counts (an unknown value or an imputed estimate is never listed), and nothing is aggregated:
 * two models are comparable on a benchmark only when both list it, and only at a variant class both list. A model with no
 * component benchmark of the capability falls back to the capability's composite index (id `composite:<metric>`), exactly the
 * fallback the scoring itself uses, so the composite is compared only with another composite.
 * Version policy: this reader does not choose a family version. Each version is reported under its own benchmark id, and its consumer
 * (generation-competitiveness) compares a benchmark only when both generations list that same id ("a different benchmark is not
 * comparable"), so a comparison never mixes versions and needs no cohort. Rank and floor decisions read the one family choice instead
 * (preferredFamilyBenchmarks).
 * @returns {Map<string, Map<string|null, number>>}
 */
export function benchmarkMeasurements(registry, model, capability) {
  const id = registry.registerIdentity(model.adapterId, model.modelId, model.displayName ?? null);
  // The effort variant of a measurement comes from the entry's own tag, then the row's display name and slug (the same
  // classifier the scoring uses). The row's cost variant is a cost label, never the variant of its benchmark scores.
  const variantOf = entry => classifyEffortVariant({ variant: entry.modelConfig ?? null, name: model.name ?? null, slug: model.slug ?? null });
  const classesOf = identity => {
    const classes = new Set();
    for (const alias of identity.metricAliases) {
      for (const entry of registry.getEvidence(id, alias.metric)) {
        if (Number.isFinite(entry.value) && entry.provenance !== "unknown") classes.add(variantOf(entry));
      }
    }
    return classes;
  };
  const measure = identity => {
    const byVariant = new Map();
    for (const variant of classesOf(identity)) {
      const best = bestAcrossAliases(registry, id, identity, true, entry => variantOf(entry) === variant);
      if (best) byVariant.set(variant, convertByScale(best.scale, best.entry.value, true));
    }
    return byVariant;
  };
  const found = new Map();
  for (const identity of scoringBenchmarkIdentities(capability)) {
    const byVariant = measure(identity);
    if (byVariant.size) found.set(identity.benchmarkId, byVariant);
  }
  if (!found.size && COMPOSITE_FALLBACKS[capability]) {
    const metric = COMPOSITE_FALLBACKS[capability];
    const byVariant = measure({ metricAliases: [{ metric, scale: "hundred" }] });
    if (byVariant.size) found.set(`composite:${metric}`, byVariant);
  }
  return found;
}

// Versioned cohorts remain independent for ranking. For each model, only
// one version of their family may contribute to capability aggregation, and
// THIS is the one place that chooses it: the percentile (rank) and the gap
// value (magnitude, which the selector's capability floor compares) both read
// it, so a model is ranked and judged on the same version.
//   1. Among the versions that formed a comparable cohort for the model, the
//      existing precedence decides (verified first, then newest, then date).
//      A lone newer-version row with no cohort never hides a valid older one.
//   2. A model with no cohort in any version still has a standalone magnitude
//      (an absolute reading needs no cohort, see computeCapabilityGapValue);
//      it is read from the best of its own versions by the same precedence.
// Non-versioned signals that share coverage (e.g. AA agentic and tau-airline)
// remain distinct measurements, not competing versions of a benchmark.
// `cohortOf(identity)` is the identity's percentile map (modelKey -> rank); the
// percentile path passes the cohorts it already computed, the gap path leaves
// it out and the cohorts are built on demand, only for a family in which some
// model actually holds two versions.
function preferredFamilyBenchmarks(registry, models, identities, cohortOf = null) {
  const families = new Map();
  for (const identity of identities) {
    if (!identity.family || !identity.benchmarkVersion) continue;
    if (!families.has(identity.family)) families.set(identity.family, []);
    families.get(identity.family).push(identity);
  }
  const aliasesOf = (identity) => identity.metricAliases.map(alias => ({
    ...alias, benchmarkId: identity.benchmarkId, benchmarkVersion: identity.benchmarkVersion
  }));
  const own = new Map();
  const cohort = (identity) => {
    if (cohortOf) return cohortOf(identity);
    if (!own.has(identity)) own.set(identity, percentileForBenchmark(registry, models, identity));
    return own.get(identity);
  };
  const best = (id, members) => bestAcrossAliases(registry, id, { metricAliases: members.flatMap(aliasesOf), preferNewestVersion: true })?.benchmarkId;
  return new Map(models.map(model => {
    const id = registry.registerIdentity(model.adapterId, model.modelId, model.displayName ?? null);
    const key = modelKey(model);
    return [key, new Map([...families].map(([family, members]) => {
      const held = members.filter(identity => bestAcrossAliases(registry, id, identity));
      if (held.length < 2) return [family, held[0]?.benchmarkId];
      const ranked = held.filter(identity => cohort(identity).has(key));
      return [family, best(id, ranked.length ? ranked : held)];
    }))];
  }));
}

function isPreferredFamilyBenchmark(preferred, key, identity) {
  return !identity.benchmarkVersion || preferred.get(key)?.get(identity.family) === identity.benchmarkId;
}

/**
 * Percentile rank (0-1) of each real, comparable result for one benchmark
 * identity, among the given candidate models — scale-invariant (only
 * relative order matters, so 0-1 fractions and 0-100 scores from
 * different sources never need unit conversion here). Requires at least
 * two distinct models with a real result for this exact benchmark WHEN
 * other real candidate models exist in the pool but simply lack evidence
 * for this one benchmark (that reduces coverage honestly instead of
 * inventing a comparison with nobody). The one exception: when the ENTIRE
 * candidate pool is a single model (the only accessible real provider —
 * a real, common case, not a data gap), that lone model gets percentile 1
 * for any benchmark it has real evidence for — being the only real
 * option available IS the real, correct result, not a fabricated one.
 * @param {ReturnType<import("./model-capability-registry.js").createCapabilityRegistry>} registry
 * @param {Array<object>} models
 * @param {{metricAliases: Array<{metric: string, scale: string}>}} identity
 * @returns {Map<string, {value: number, verified: boolean}>} modelKey -> percentile + whether the deciding real entry was independently verified
 */
function percentileForBenchmark(registry, models, identity, eligibleKeys = null) {
  const direction = directionFor(identity.metricAliases[0].metric);
  const variant = variantContext(registry, models, identity);
  const results = [];
  for (const model of models) {
    const id = registry.registerIdentity(model.adapterId, model.modelId, model.displayName ?? null);
    if (identity.prior && !eligibleKeys?.has(modelKey(model))) continue;
    const best = bestAcrossAliases(registry, id, identity, false, entryFilterFor(variant, model));
    // Different models can win bestAcrossAliases via different metric
    // aliases of the SAME real benchmark identity (e.g. one model's best
    // evidence is a 0-1 "unit" alias, another's is a 0-100 "hundred"
    // alias) — comparing their raw entry.value would rank 0.64 below 57.9
    // even though 0.64 (64%) is actually ahead of 57.9/100 (57.9%).
    // Percentile ranking is scale-invariant only WITHIN one common scale,
    // so every result is normalized to the same 0-1 scale before sorting.
    if (best) results.push({ model, entry: best.entry, normalizedValue: convertByScale(best.scale, best.entry.value) });
  }
  if (results.length < 2 && models.length > 1) return new Map();
  if (!results.length) return new Map();

  const sorted = [...results].sort((a, b) => (direction === "higher" ? a.normalizedValue - b.normalizedValue : b.normalizedValue - a.normalizedValue));
  const percentiles = new Map();
  const n = sorted.length;
  sorted.forEach((entry, index) => {
    // Ties share the same percentile (their shared rank position), so a
    // real dead-heat is never arbitrarily broken by array order here —
    // portfolio-level tiebreaks happen later, on the final score.
    let rankIndex = index;
    while (rankIndex > 0 && sorted[rankIndex - 1].normalizedValue === entry.normalizedValue) rankIndex -= 1;
    const percentile = n > 1 ? rankIndex / (n - 1) : 1;
    percentiles.set(modelKey(entry.model), { value: percentile, verified: entry.entry.verified, weight: identity.weight ?? evidenceWeight(entry.entry) });
  });
  return percentiles;
}

/**
 * @param {number[]} values
 */
// S15: vendor-reported values count half of an independent measurement.
const VENDOR_REPORTED_WEIGHT = 0.5;
const evidenceWeight = entry => entry.prior || entry.metric?.startsWith("effort.") ? 0.25 : entry.vendorReported ? VENDOR_REPORTED_WEIGHT : 1;

// Weighted median interpolated between cumulative weight midpoints: equal
// weights give exactly median(); a half-weight value pulls half as far.
function weightedMedian(items) {
  if (!items.length) return null;
  const sorted = [...items].sort((a, b) => a.value - b.value);
  const total = sorted.reduce((sum, item) => sum + item.weight, 0);
  let cumulative = 0;
  const points = sorted.map(item => { const at = cumulative + item.weight / 2; cumulative += item.weight; return { at, value: item.value }; });
  const target = total / 2;
  if (target <= points[0].at) return points[0].value;
  for (let i = 1; i < points.length; i++) {
    if (target <= points[i].at) {
      const [a, b] = [points[i - 1], points[i]];
      return a.value + (b.value - a.value) * (target - a.at) / (b.at - a.at);
    }
  }
  return points[points.length - 1].value;
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

/**
 * One capability's real percentile per model: the median across every
 * real benchmark identity in that capability that produced a comparable
 * cohort (see percentileForBenchmark) — median, not mean, so one real
 * outlier benchmark can't swing the capability score on its own. Falls
 * back to AA's own composite index (also percentile-ranked, same
 * scale-invariance) ONLY when NOT ONE component benchmark produced any
 * real cohort anywhere in the pool — never blended alongside real
 * components.
 * @param {ReturnType<import("./model-capability-registry.js").createCapabilityRegistry>} registry
 * @param {Array<object>} models
 * @param {Capability} capability
 * @returns {Map<string, {percentile: number, benchmarkCount: number, verifiedCount: number}>}
 */
export function computeCapabilityPercentile(registry, models, capability) {
  return capabilityPercentileDetail(registry, models, capability).scores;
}

/**
 * Unit A (S15): computeCapabilityPercentile plus where each model's percentile came from (`sources`, keyed by modelKey):
 * `{ basis: "components", metrics: [benchmarkId, ...] }` for the component benchmarks (canonical or supplementary) that gave the model a
 * percentile, `{ basis: "composite", metrics: [compositeMetric] }` when the capability fell back to its composite index (only when no
 * component benchmark formed a cohort anywhere in `models`), or `{ basis: "not_comparable", metrics: [compositeMetric], comparedOn:
 * [benchmarkId, ...] }` for a model that holds only the composite while the pool compares on component benchmarks: the composite is
 * set aside, never placed on the component scale (GPQA and the Intelligence Index are not one scale). Priors are adjustments, not
 * sources, and are never listed. `models` is the evaluation universe: the caller decides which candidates it holds.
 */
function capabilityPercentileDetail(registry, models, capability) {
  const identities = scoringBenchmarkIdentities(capability);
  const cohorts = new Map(identities.map(identity => [identity, percentileForBenchmark(registry, models, identity)]));
  const preferred = preferredFamilyBenchmarks(registry, models, identities, identity => cohorts.get(identity));
  const perModel = new Map(models.map((m) => [modelKey(m), { percentiles: [], benchmarkCount: 0, verifiedCount: 0, metrics: [], composite: null }]));
  let anyComponentCohort = false;
  const cohortIds = [];

  for (const identity of identities) {
    const percentiles = cohorts.get(identity);
    if (!percentiles.size) continue;
    if (!identity.supplementary) { anyComponentCohort = true; cohortIds.push(identity.benchmarkId); }
    for (const [key, { value, verified, weight }] of percentiles) {
      if (!isPreferredFamilyBenchmark(preferred, key, identity)) continue;
      const bucket = perModel.get(key);
      bucket.percentiles.push({ value, weight });
      bucket.metrics.push(identity.benchmarkId);
      if (!identity.prior && !identity.supplementary) {
        bucket.benchmarkCount += 1;
        if (verified) bucket.verifiedCount += 1;
      }
    }
  }

  const compositeMetric = COMPOSITE_FALLBACKS[capability] ?? null;
  const fallbackIdentity = compositeMetric ? { metricAliases: [{ metric: compositeMetric, scale: "hundred" }] } : null;
  if (!anyComponentCohort && fallbackIdentity) {
    const percentiles = percentileForBenchmark(registry, models, fallbackIdentity);
    for (const [key, { value, verified, weight }] of percentiles) {
      const bucket = perModel.get(key);
      const model = models.find(model => modelKey(model) === key);
      const id = registry.registerIdentity(model.adapterId, model.modelId, model.displayName ?? null);
      // Own supplementary evidence suppresses the composite even without a cohort.
      if (identities.some(identity => identity.supplementary && bestAcrossAliases(registry, id, identity))) continue;
      bucket.percentiles.push({ value, weight });
      bucket.composite = compositeMetric;
      bucket.benchmarkCount += 1;
      if (verified) bucket.verifiedCount += 1;
    }
  }

  const sources = new Map();
  for (const model of models) {
    const bucket = perModel.get(modelKey(model));
    if (bucket.composite) sources.set(modelKey(model), { basis: "composite", metrics: [bucket.composite] });
    else if (bucket.metrics.length) sources.set(modelKey(model), { basis: "components", metrics: [...new Set(bucket.metrics)] });
    else if (anyComponentCohort && fallbackIdentity) {
      const id = registry.registerIdentity(model.adapterId, model.modelId, model.displayName ?? null);
      if (bestAcrossAliases(registry, id, fallbackIdentity, true)) {
        sources.set(modelKey(model), { basis: "not_comparable", metrics: [compositeMetric], comparedOn: [...new Set(cohortIds)] });
      }
    }
  }

  // Priors can adjust only buckets populated by real percentile cohorts.
  const eligibleKeys = new Set([...perModel].filter(([, bucket]) => bucket.percentiles.length).map(([key]) => key));
  for (const identity of BENCHMARK_IDENTITIES.filter(identity => identity.capability === capability && identity.prior)) {
    for (const [key, { value, weight }] of percentileForBenchmark(registry, models, identity, eligibleKeys)) {
      perModel.get(key).percentiles.push({ value, weight });
    }
  }

  const result = new Map();
  for (const [key, bucket] of perModel) {
    if (!bucket.percentiles.length) continue; // no real, comparable evidence at all — absent, never zero
    result.set(key, {
      percentile: weightedMedian(bucket.percentiles),
      benchmarkCount: bucket.benchmarkCount,
      verifiedCount: bucket.verifiedCount
    });
  }
  return { scores: result, sources };
}

/**
 * One capability's real, scale-normalized magnitude per model — the
 * median of each real benchmark identity's own best real value, converted
 * to a common 0-1 scale via that alias's real `scale`. Unlike
 * computeCapabilityPercentile, this needs no 2-model cohort (it's each
 * model's own real value, not a rank), so it keeps real granularity even
 * for a lone runner-up — exactly what a near-equivalence band or
 * capability floor needs to mean anything with only 2-3 real candidates.
 * Falls back to AA's own composite index under the same real rule as the
 * percentile side: only when NOT ONE component benchmark has any real
 * value anywhere in the pool, never blended alongside real components.
 * @param {ReturnType<import("./model-capability-registry.js").createCapabilityRegistry>} registry
 * @param {Array<object>} models
 * @param {Capability} capability
 * @returns {Map<string, number>} modelKey -> real 0-1 magnitude
 */
export function computeCapabilityGapValue(registry, models, capability) {
  const identities = scoringBenchmarkIdentities(capability);
  const preferred = preferredFamilyBenchmarks(registry, models, identities);
  const perModel = new Map(models.map((m) => [modelKey(m), []]));
  let anyComponentValue = false;

  for (const identity of identities) {
    const variant = variantContext(registry, models, identity);
    for (const model of models) {
      if (!isPreferredFamilyBenchmark(preferred, modelKey(model), identity)) continue;
      const id = registry.registerIdentity(model.adapterId, model.modelId, model.displayName ?? null);
      const best = bestAcrossAliases(registry, id, identity, false, entryFilterFor(variant, model));
      if (!best) continue;
      if (!identity.supplementary) anyComponentValue = true;
      perModel.get(modelKey(model)).push({ value: convertByScale(best.scale, best.entry.value, true), weight: identity.weight ?? evidenceWeight(best.entry) });
    }
  }

  if (!anyComponentValue && COMPOSITE_FALLBACKS[capability]) {
    const fallbackIdentity = { metricAliases: [{ metric: COMPOSITE_FALLBACKS[capability], scale: "hundred" }] };
    for (const model of models) {
      if (perModel.get(modelKey(model)).length) continue;
      const id = registry.registerIdentity(model.adapterId, model.modelId, model.displayName ?? null);
      const best = bestAcrossAliases(registry, id, fallbackIdentity);
      if (best) perModel.get(modelKey(model)).push({ value: convertByScale(best.scale, best.entry.value, true), weight: evidenceWeight(best.entry) });
    }
  }

  // Unlike ranks, a real magnitude does not require a shared cohort: a model with no cohort in any version of a family keeps its
  // standalone value (preferredFamilyBenchmarks), while a model that ranks is judged on the version it ranks on.
  const eligibleKeys = new Set([...perModel].filter(([, values]) => values.length).map(([key]) => key));
  for (const identity of BENCHMARK_IDENTITIES.filter(identity => identity.capability === capability && identity.prior)) {
    for (const model of models) {
      if (!eligibleKeys.has(modelKey(model))) continue;
      const id = registry.registerIdentity(model.adapterId, model.modelId, model.displayName ?? null);
      const best = bestAcrossAliases(registry, id, identity);
      if (best) perModel.get(modelKey(model)).push({ value: convertByScale(best.scale, best.entry.value, true), weight: evidenceWeight(best.entry) });
    }
  }

  const result = new Map();
  for (const [key, values] of perModel) {
    if (values.length) result.set(key, weightedMedian(values));
  }
  return result;
}

/**
 * A role's real, scale-normalized magnitude per model — the median across
 * its relevant capabilities' own real gap values (see
 * computeCapabilityGapValue). This is what model-intelligence.js's
 * NEAR_EQUIVALENCE_BAND and EFFICIENT_CAPABILITY_FLOOR actually compare —
 * never RoleEvaluation.capabilityPercentile, which only encodes rank
 * order and collapses to {0, 0.5, 1} with Kairo's typical small candidate
 * pools.
 * @param {ReturnType<import("./model-capability-registry.js").createCapabilityRegistry>} registry
 * @param {Array<object>} models
 * @param {Capability[]} relevantCapabilities
 * @returns {Map<string, number>} modelKey -> real 0-1 magnitude
 */
export function computeRoleGapValue(registry, models, relevantCapabilities, weights = null) {
  const perCapability = relevantCapabilities.map((capability) => computeCapabilityGapValue(registry, models, capability));
  const result = new Map();
  for (const model of models) {
    const key = modelKey(model);
    if (weights) {
      const byCapability = {};
      relevantCapabilities.forEach((capability, i) => {
        const v = perCapability[i].get(key);
        if (v != null) byCapability[capability] = v;
      });
      const value = weightedAverage(byCapability, weights);
      if (value != null) result.set(key, value);
      continue;
    }
    const values = perCapability.map((m) => m.get(key)).filter((v) => v != null);
    if (values.length) result.set(key, median(values));
  }
  return result;
}

/**
 * S33: weighted mean of per-capability values with the given weights
 * (capability -> weight). Only capabilities that have a value count; their
 * weights are renormalized to sum to 1, so a model missing a signal is judged
 * on the signals it has (the S20 penalty for the missing one is applied
 * separately, never here). A capability without a listed weight gets the mean
 * of the listed weights among the present ones.
 * @param {Record<string, number>} valuesByCapability
 * @param {Record<string, number>} weights
 * @returns {number|null}
 */
export function weightedAverage(valuesByCapability, weights) {
  const applied = renormalizedWeights(Object.keys(valuesByCapability), weights);
  const keys = Object.keys(applied);
  if (!keys.length) return null;
  return keys.reduce((sum, key) => sum + applied[key] * valuesByCapability[key], 0);
}

/**
 * Weights renormalized over exactly `capabilities` (sum 1). Unlisted
 * capabilities (e.g. added by the project profile, S14) get the mean of the
 * listed ones; with no listed weight at all the split is equal.
 * @param {string[]} capabilities
 * @param {Record<string, number>} weights
 * @returns {Record<string, number>}
 */
export function renormalizedWeights(capabilities, weights) {
  if (!capabilities.length) return {};
  const known = capabilities.map((c) => weights?.[c]).filter((w) => Number.isFinite(w) && w > 0);
  const mean = known.length ? known.reduce((a, b) => a + b, 0) / known.length : 1;
  const raw = Object.fromEntries(capabilities.map((c) => [c, Number.isFinite(weights?.[c]) && weights[c] > 0 ? weights[c] : mean]));
  const total = Object.values(raw).reduce((a, b) => a + b, 0);
  return Object.fromEntries(Object.entries(raw).map(([c, w]) => [c, Math.round(w / total * 1e6) / 1e6]));
}

/**
 * @typedef {object} RoleEvaluation
 * @property {string} role
 * @property {number} capabilityPercentile - median across the role's relevant capabilities, each already a median across that capability's real benchmarks
 * @property {number} coverage - fraction of the role's relevant capabilities that produced a real score (0-1)
 * @property {"high"|"medium"|"low"} confidence
 * @property {number} benchmarkCount - total real benchmark identities that contributed, across all relevant capabilities
 * @property {Record<string, number>} capabilities - per-capability percentile, only for capabilities with real evidence
 * @property {Record<string, number>} benchmarkCountsByCapability - this model's own real, distinct benchmark-family count per relevant capability (see countModelBenchmarks) — never a source count (AA HLE + Hugging Face HLE is one benchmark, not two).
 * @property {Record<string, number>} benchmarkCoverage - benchmarkCountsByCapability[capability] / activeBenchmarkCountForCapability(capability), 0-1, per relevant capability.
 * @property {string[]} provisionalCapabilities - relevant capabilities where this model's real coverage falls below the comparability floor (isCapabilityComparable) — empty when every relevant capability clears it.
 * @property {boolean} isProvisional - true whenever provisionalCapabilities is non-empty.
 * @property {Array<{capability: string, reason: "variant_unmatched", variant: string, comparedVariant: string}>} [variantUnmatched] - present only when a relevant capability is unmeasured-for-comparison because the model was measured on another effort variant than the pool compares on.
 * @property {Record<string, number>|null} weights - S33 applied weights (sum 1) over the capabilities this model has evidence for; null when scored by the legacy median.
 * @property {Record<string, {basis: "components"|"composite", metrics: string[]}>} signalSources - Unit A (S15): per scored capability, the metric(s) its percentile came from (component benchmark ids, or the composite index).
 * @property {Array<{capability: string, reason: "metric_not_comparable", metric: string, comparedOn: string[]}>} [metricNotComparable] - present only when a relevant capability is unscored because the model holds only its composite index while the pool compares on component benchmarks.
 */

/**
 * Confidence tiers, from real coverage and provenance only — never from
 * the score's magnitude:
 *   high:   >=70% of the role's relevant capabilities scored, AND at
 *           least one contributing benchmark was independently verified.
 *   medium: >=40% coverage, OR at least two distinct real benchmark
 *           identities contributed (even if coverage is thin).
 *   low:    anything short of that.
 * A provisional candidate (real benchmark-identity coverage below the
 * comparability floor for at least one relevant capability — see
 * isCapabilityComparable) can never reach "high", even with a real,
 * independently-verified single data point: one verified benchmark is
 * real evidence, but not YET broad enough evidence to be that confident.
 */
function confidenceFor(coverage, benchmarkCount, verifiedCount, isProvisional = false) {
  if (coverage >= 0.7 && verifiedCount >= 1 && !isProvisional) return "high";
  if (coverage >= 0.4 || benchmarkCount >= 2) return "medium";
  return "low";
}

/**
 * Computes one RoleEvaluation per candidate model for a role defined by
 * its relevant capabilities. A model with zero real evidence across every
 * relevant capability gets no evaluation at all (absent from the
 * returned map) — per explicit rule, it never competes for the role
 * rather than being scored as if it were the weakest real option.
 * @param {ReturnType<import("./model-capability-registry.js").createCapabilityRegistry>} registry
 * @param {Array<object>} models
 * @param {string} role
 * @param {Capability[]} relevantCapabilities
 * @returns {Map<string, RoleEvaluation>}
 */
export function computeRoleEvaluations(registry, models, role, relevantCapabilities, roleWeights = null) {
  const perCapability = relevantCapabilities.map((capability) => ({
    capability, ...capabilityPercentileDetail(registry, models, capability)
  }));

  // Additive trace: a model measured only on an effort variant the pool does not compare on (see variantUnmatchedFor).
  const unmatched = relevantCapabilities.map((capability) => variantUnmatchedFor(registry, models, capability));
  const evaluations = new Map();
  for (const model of models) {
    const key = modelKey(model);
    const capabilities = {};
    let benchmarkCount = 0;
    let verifiedCount = 0;
    for (const { capability, scores } of perCapability) {
      const entry = scores.get(key);
      if (!entry) continue;
      capabilities[capability] = entry.percentile;
      benchmarkCount += entry.benchmarkCount;
      verifiedCount += entry.verifiedCount;
    }
    const scoredCapabilities = Object.keys(capabilities);
    if (!scoredCapabilities.length) continue; // no real primary evidence anywhere — doesn't compete for this role

    // Benchmark-LEVEL coverage per relevant capability — independent of
    // whether a percentile cohort formed (that's a ranking concern; this
    // is "how much of the capability does THIS model's own evidence
    // cover"). Counts real, distinct benchmark families, never sources or versions.
    const benchmarkCountsByCapability = {};
    const benchmarkCoverage = {};
    const provisionalCapabilities = [];
    for (const capability of Object.keys(capabilities)) {
      const count = countModelBenchmarks(registry, model, capability);
      const active = activeBenchmarkCountForCapability(capability);
      benchmarkCountsByCapability[capability] = count;
      benchmarkCoverage[capability] = active ? count / active : 0;
      // A score of 0 real component-benchmark identities can only mean
      // this capability's real score came entirely from the composite-
      // index fallback (computeCapabilityPercentile's own pool-wide
      // switch) — the best real signal available in that mode, coarse
      // but not partial, so it's never "provisional" for lacking
      // component benchmarks it structurally couldn't have used anyway.
      // Only real, PARTIAL component-benchmark coverage (count > 0, but
      // still below the comparability floor) is provisional.
      if (count > 0 && !isCapabilityComparable(capability, count)) provisionalCapabilities.push(capability);
    }
    const isProvisional = provisionalCapabilities.length > 0;
    const variantUnmatched = unmatched.map((byModel) => byModel.get(key)).filter((trace) => trace && capabilities[trace.capability] == null);
    // Unit A (S15): the metric each scored capability came from, and the capabilities whose only evidence (a composite index) is not
    // comparable with the component benchmarks the pool compares on.
    const signalSources = Object.fromEntries(perCapability.filter(({ capability }) => capabilities[capability] != null)
      .map(({ capability, sources }) => [capability, sources.get(key)]));
    const metricNotComparable = perCapability.filter(({ capability, sources }) => capabilities[capability] == null && sources.get(key)?.basis === "not_comparable")
      .map(({ capability, sources }) => ({ capability, reason: "metric_not_comparable", metric: sources.get(key).metrics[0], comparedOn: sources.get(key).comparedOn }));

    const coverage = scoredCapabilities.length / relevantCapabilities.length;
    const weights = roleWeights ? renormalizedWeights(scoredCapabilities, roleWeights) : null;
    evaluations.set(key, {
      role,
      capabilityPercentile: weights ? weightedAverage(capabilities, roleWeights) : median(scoredCapabilities.map((c) => capabilities[c])),
      weights,
      coverage,
      confidence: confidenceFor(coverage, benchmarkCount, verifiedCount, isProvisional),
      benchmarkCount,
      capabilities,
      benchmarkCountsByCapability, benchmarkCoverage, provisionalCapabilities, isProvisional, signalSources,
      ...(variantUnmatched.length ? { variantUnmatched } : {}),
      ...(metricNotComparable.length ? { metricNotComparable } : {})
    });
  }
  return evaluations;
}

/** Ordinal rank so confidence can be compared/sorted (higher is more confident). */
export const CONFIDENCE_RANK = { high: 2, medium: 1, low: 0 };
