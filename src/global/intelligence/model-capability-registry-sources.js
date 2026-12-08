// Feeds real evidence into a CapabilityRegistry (model-capability-registry.js).
// Two sources so far: Artificial Analysis (already integrated elsewhere in
// Kairo) and Hugging Face's per-benchmark leaderboard API, scoped to
// OpenCode Go's open-weight models only — verified live that HF's
// leaderboards have ZERO coverage of Codex/Claude (proprietary, not hosted
// on the HF Hub) and real coverage of Go's model family (GLM/Kimi/DeepSeek/
// Qwen/MiniMax, all HF-hosted). Adding another source (Epoch AI, OpenRouter
// metadata) means adding another `ingest*` function here, never changing
// the registry itself.

import { aliasEquivalenceOf, matchArtificialAnalysisScore } from "./model-intelligence.js";
import { classifyEffortVariant, describeEffortVariant, effortVariantTag, variantBaseSlug, VARIANT_CLASS_ORDER } from "./benchmark-effort-variant.js";
import { AA_FIELD_MEASURES } from "../observability/artificial-analysis-models.js";
import { LMARENA_ATTRIBUTION, LMARENA_MEASURES } from "./lmarena-models.js";
import { EXTERNAL_NAME_SOURCES, resolveExternalModelName } from "./aa-identity.js";
import { EVALUATION_EFFORT_CLASSES, evaluationDateOrNull, evaluationTextOrNull } from "./benchmark-provenance.js";

const AA_SOURCE_ID = "artificial-analysis-free";
export const LMARENA_SOURCE_ID = "lmarena";

// C7: the per-benchmark fields the AA reader keeps (AA_METRICS below) that AA_FIELD_MEASURES does not describe. Each names the
// benchmark Artificial Analysis reports under that field, on its own 0-1 scale (AA_METRIC_SCALE). A declaration only: no weight.
// Kept apart from the AA record's `measures`, which stays the reader's own provenance table (AA_FIELD_MEASURES); measuresOf reads
// it only for a metric that table does not describe.
const aaBenchmark = (benchmark) => Object.freeze({ kind: "benchmark", measures: `${benchmark} score as Artificial Analysis reports it (0-1 fraction)` });
const AA_BENCHMARK_MEASURES = Object.freeze({
  gpqa: aaBenchmark("GPQA Diamond"), hle: aaBenchmark("Humanity's Last Exam"), sciCode: aaBenchmark("SciCode"), mmluPro: aaBenchmark("MMLU-Pro"),
  liveCodeBench: aaBenchmark("LiveCodeBench"), ifBench: aaBenchmark("IFBench (instruction following)"), terminalBenchHard: aaBenchmark("Terminal-Bench Hard"),
  terminalBenchV2: aaBenchmark("Terminal-Bench 2"), terminalBenchV4: aaBenchmark("Terminal-Bench 4"), tau2: aaBenchmark("tau2-bench"),
  tauBanking: aaBenchmark("tau-bench banking")
});

// Every evidence source Kairo reads, with its authority and what it measures (provenance record, model-intelligence-design
// Evidence 1). A declaration only: it adds no weight and changes no ranking. `ingest` names the function that feeds the
// registry; the source ids are the `source` values those functions write. Terminal-Bench and the vendor snapshots keep
// their own modules; they are listed here so no existing source is dropped when another one is added.
export const EVIDENCE_SOURCES = Object.freeze([
  Object.freeze({ id: AA_SOURCE_ID, authority: "external", ingest: "ingestArtificialAnalysisEvidence",
    measures: AA_FIELD_MEASURES }),
  Object.freeze({ id: "openrouter-benchmarks", authority: "complementary", ingest: "ingestOpenRouterBenchmarksEvidence",
    measures: Object.freeze({
      openrouterCodingIndex: "Artificial Analysis Coding Index relayed by OpenRouter; same origin as the direct reader, counted once",
      agenticIndex: "Artificial Analysis Agentic Index relayed by OpenRouter; same origin as the direct reader, counted once",
      designArenaCodeWinRate: "Design Arena code-category win rate relayed by OpenRouter (pairwise preference)",
      gpqa_diamond: "GPQA Diamond accuracy run by OpenRouter", tau_bench_verified_airline: "tau-bench verified airline accuracy run by OpenRouter"
    }) }),
  // D2: its own signal, no numeric weight yet (no capability-scoring alias reads an lmarena metric).
  Object.freeze({ id: LMARENA_SOURCE_ID, authority: "external", ingest: "ingestLmarenaEvidence", weight: null,
    attribution: LMARENA_ATTRIBUTION, measures: LMARENA_MEASURES }),
  Object.freeze({ id: "huggingface-leaderboard", authority: "independent", ingest: "ingestHuggingFaceLeaderboardEvidence",
    measures: Object.freeze({ hle: "Humanity's Last Exam score of the Hugging Face dataset leaderboard (0-100)" }) }),
  Object.freeze({ id: "tbench-leaderboard", authority: "independent", ingest: "ingestIndependentBenchmarkEvidence (independent-benchmark-snapshots.js)",
    measures: Object.freeze({ "terminal-bench": "Terminal-Bench task completion in a terminal harness, per agent and effort (hand-curated snapshot)" }) }),
  Object.freeze({ id: "openai-official", authority: "official", ingest: "ingestOfficialSnapshotEvidence (official-benchmark-snapshots.js)",
    measures: Object.freeze({ "*": "vendor-reported benchmark results of OpenAI models (weighed half)" }) }),
  Object.freeze({ id: "anthropic-official", authority: "official", ingest: "ingestOfficialSnapshotEvidence (official-benchmark-snapshots.js)",
    measures: Object.freeze({ "*": "vendor-reported benchmark results of Anthropic models (weighed half)" }) }),
  Object.freeze({ id: "kairo-effort-eval", authority: "operational", ingest: "ingestEffortOutcomeEvidence (effort-outcome-source.js)",
    measures: Object.freeze({ "effort.passRate": "pass rate of Kairo's local effort evaluation tasks" }) }),
  Object.freeze({ id: "kairo-telemetry", authority: "operational", ingest: "ingestKairoTelemetryEvidence (kairo-telemetry-source.js)",
    measures: Object.freeze({ "*": "observed success, duration, total tokens and cost of real Kairo runs (operational, not a benchmark)" }) })
]);

/** The EVIDENCE_SOURCES record of one evidence row `source` (an OpenRouter relay is `openrouter-benchmarks:<origin>`), or null. */
export function evidenceSourceRecord(source) {
  const id = String(source ?? "");
  return EVIDENCE_SOURCES.find((entry) => entry.id === id || id.startsWith(`${entry.id}:`)) ?? null;
}

/**
 * What one metric of one source measures, from the declarations above (C7): the metric's own text, the source's `*` text, or
 * null when the source declares nothing for it (never invented). An AA domain index row (`domainIndex:<field>`) reads its field;
 * an LMArena metric (`lmarena:<signal>`) reads its signal.
 */
export function measuresOf(source, metric) {
  const record = evidenceSourceRecord(source);
  if (!record) return null;
  const name = String(metric ?? "");
  const key = name.startsWith("domainIndex:") ? name.slice("domainIndex:".length) : name.startsWith("lmarena:") ? name.slice("lmarena:".length) : name;
  const declared = record.measures?.[key] ?? (record.id === AA_SOURCE_ID ? AA_BENCHMARK_MEASURES[key] : null) ?? record.measures?.["*"] ?? null;
  const text = typeof declared === "string" ? declared : declared?.measures ?? null;
  return typeof text === "string" && text ? text : null;
}

// One evidence entry per real, non-null field AA reports — never a
// fabricated zero for a metric AA doesn't have for that model. The
// per-benchmark fields (gpqa, hle, ...) are real scores the free API
// already returns alongside the composite indices — verified live, an
// earlier assumption that free tier lacked them was wrong.
const AA_METRICS = [
  "intelligenceIndex", "codingIndex", "mathIndex", "priceInputPerMTok", "priceOutputPerMTok", "costPerTask", "outputTokensPerSecond",
  "agenticIndex", "endToEndSeconds",
  "gpqa", "hle", "sciCode", "mmluPro", "liveCodeBench", "ifBench", "terminalBenchHard", "terminalBenchV2", "terminalBenchV4", "tau2", "tauBanking"
];

// The REAL scale each AA metric is reported on — declared here, not
// guessed downstream by capability-scoring.js's metric-name-based
// fallback. AA's own per-benchmark fields (gpqa/hle/sciCode/mmluPro/
// liveCodeBench/ifBench/terminalBenchHard/terminalBenchV2/terminalBenchV4/tau2/
// tauBanking) are real 0-1 fractions. intelligenceIndex/codingIndex/
// mathIndex are AA's own 0-100 composite indices. price/speed aren't
// percentage-like values at all — no real "unit vs hundred" question
// applies, left undeclared (undefined here means addEvidence gets no
// scale for them, same as before this fix). endToEndSeconds is likewise
// left undeclared: the registry only accepts "unit"/"hundred", and the
// scoring alias supplies its seconds scale.
const AA_METRIC_SCALE = {
  gpqa: "unit", hle: "unit", sciCode: "unit", mmluPro: "unit", liveCodeBench: "unit", ifBench: "unit",
  terminalBenchHard: "unit", terminalBenchV2: "unit", terminalBenchV4: "unit", tau2: "unit", tauBanking: "unit",
  intelligenceIndex: "hundred", codingIndex: "hundred", mathIndex: "hundred",
  agenticIndex: "hundred"
};

// AA publishes one row per effort variant of a model. These metrics change meaning with the variant, so every
// variant row of the matched model is ingested for them (tagged with its class), next to the one default row.
const AA_VARIANT_METRICS = ["endToEndSeconds"];

// The free fields of slice 6 (T3), fed as evidence of their own (T11): latency, cache list prices and the six domain indices.
// No capability-scoring alias reads these metric names, so they carry no weight and change no ranking; a domain index is a
// domain-knowledge index (`domainIndex:<field>`), never a coding measurement. A field the row does not carry adds no row.
const AA_FREE_METRICS = ["ttftSeconds", "timeToFirstAnswerTokenSeconds", "priceCacheHitPerMTok", "priceCacheWritePerMTok"];
// A fetch time that was really read and supplied: a real ISO date or date-time that is not the epoch placeholder an undated cache
// is stamped with (default-evidence.js). Anything else is unknown, never a fact.
const attestedFetchTime = value => {
  const date = evaluationDateOrNull(value);
  return date !== null && Date.parse(date) !== 0 ? date : null;
};
// The evaluation facts an Artificial Analysis row states, read from the row that carries the measurement itself: the creator AA
// published for it, the source as the publisher, the effort label its own name or slug states (as published, with its class), and
// when it was read. AA states no harness, evaluator or evaluated date per value, and a bare slug with no stated label keeps the
// effort null. `labelInput` is what names the row's variant (a name and slug; for a task cost, the variant slug AA gave it first).
const aaEvaluation = (row, retrieved, labelInput) => {
  const described = describeEffortVariant(labelInput);
  const effort = described && EVALUATION_EFFORT_CLASSES.includes(described.variantClass) ? described.variantClass : null;
  const effortOriginal = effort ? evaluationTextOrNull(described.label) : null;
  return {
    modelMaker: evaluationTextOrNull(row.creatorName), publisher: AA_SOURCE_ID,
    ...(effortOriginal ? { configuration: { effortOriginal, effort } } : {}),
    dates: { retrieved }
  };
};
const finiteValue = value => typeof value === "number" && Number.isFinite(value);
function freeFieldEvidence(match) {
  const rows = AA_FREE_METRICS.filter(metric => finiteValue(match[metric])).map(metric => [metric, match[metric]]);
  for (const [field, value] of Object.entries(match.domainIndices ?? {})) if (finiteValue(value)) rows.push([`domainIndex:${field}`, value]);
  return rows;
}

/**
 * The effort rows of the matched model that differ from its default row: same slug once the variant suffix is
 * removed, a finite value for the metric and a recognizable class. One row per class (the lexically first slug, so
 * the choice never depends on the order of the AA rows); a class the default row already covers is skipped.
 */
function variantSiblings(match, aaModels, metric) {
  const base = variantBaseSlug(match.slug);
  const own = classifyEffortVariant({ variant: match.costPerTaskVariant ?? null, name: match.name ?? null, slug: match.slug });
  const byClass = new Map();
  for (const row of aaModels) {
    if (row === match || row.slug === match.slug || variantBaseSlug(row.slug) !== base) continue;
    if (!Number.isFinite(row[metric]) || row[metric] < 0) continue;
    const variantClass = classifyEffortVariant({ name: row.name ?? null, slug: row.slug });
    if (variantClass == null || variantClass === own) continue;
    const kept = byClass.get(variantClass);
    if (!kept || String(row.slug) < String(kept.slug)) byClass.set(variantClass, row);
  }
  const rank = variantClass => { const index = VARIANT_CLASS_ORDER.indexOf(variantClass); return index === -1 ? VARIANT_CLASS_ORDER.length : index; };
  return [...byClass].sort((a, b) => rank(a[0]) - rank(b[0]) || (a[0] < b[0] ? -1 : 1));
}

/**
 * Registers every real, matched (provider catalog ↔ Artificial Analysis)
 * model as an identity, and records one evidence entry per real metric it
 * reports. AA's free tier never independently verifies a result the way a
 * leaderboard's per-submission `verified` flag would, so every entry here
 * is honestly `verified: false` — that distinction matters once a source
 * that does verify (e.g. Hugging Face leaderboards) is added.
 * @param {ReturnType<import("./capability-registry.js").createCapabilityRegistry>} registry
 * @param {Array<{adapterId: string, models: Array<object|string>}>} providerCatalogs
 * @param {Array<object>} aaModels
 * @param {{fetchedAt?: string, retrievedAt?: string|null}} [options] - `fetchedAt` is the legacy row date; `retrievedAt` the attested read time
 */
export function ingestArtificialAnalysisEvidence(registry, providerCatalogs, aaModels, options = {}) {
  // The legacy row `date` keeps taking the default `now`. `retrieved` is declared only for a fetch time the caller really attests:
  // `retrievedAt` when the caller states it (a caller whose `fetchedAt` is itself a fallback passes null or the real time), else the
  // supplied `fetchedAt`. The default `now` and the epoch placeholder are never attested.
  const fetchedAt = options.fetchedAt === undefined ? new Date().toISOString() : options.fetchedAt;
  const retrieved = attestedFetchTime(options.retrievedAt !== undefined ? options.retrievedAt : options.fetchedAt);
  const catalogIds = [...catalogOwners(providerCatalogs).keys()];
  // L8: the same alias map as the scoring (carried by the catalogs, else the documented fallback), so evidence and score agree.
  const aliasEquivalence = aliasEquivalenceOf(providerCatalogs);
  for (const { adapterId, models } of providerCatalogs) {
    for (const entry of models ?? []) {
      const model = typeof entry === "string" ? { id: entry, displayName: entry } : entry;
      const match = matchArtificialAnalysisScore(model.id, aaModels, catalogIds, aliasEquivalence);
      if (!match) continue;
      const id = registry.registerIdentity(adapterId, model.id, model.displayName ?? null);
      for (const metric of AA_METRICS) {
        const value = match[metric];
        if (value == null) continue;
        registry.addEvidence(id, {
          metric, value, source: "artificial-analysis-free", scale: AA_METRIC_SCALE[metric] ?? null,
          benchmarkVersion: null, modelConfig: metric === "costPerTask" ? match.costPerTaskVariant ?? null : null, date: fetchedAt, verified: false,
          provenance: "measured",
          evaluation: aaEvaluation(match, retrieved, { variant: metric === "costPerTask" ? match.costPerTaskVariant ?? null : null, name: match.name ?? null, slug: match.slug ?? null })
        });
      }
      for (const [metric, value] of freeFieldEvidence(match)) {
        registry.addEvidence(id, {
          metric, value, source: "artificial-analysis-free", scale: null, benchmarkVersion: null, modelConfig: null, date: fetchedAt, verified: false,
          provenance: "measured", evaluation: aaEvaluation(match, retrieved, { name: match.name ?? null, slug: match.slug ?? null })
        });
      }
      for (const metric of AA_VARIANT_METRICS) {
        for (const [variantClass, row] of variantSiblings(match, aaModels, metric)) {
          registry.addEvidence(id, {
            metric, value: row[metric], source: "artificial-analysis-free", scale: AA_METRIC_SCALE[metric] ?? null,
            benchmarkVersion: null, modelConfig: effortVariantTag(variantClass), date: fetchedAt, verified: false, provenance: "measured",
            evaluation: aaEvaluation(row, retrieved, { name: row.name ?? null, slug: row.slug ?? null })
          });
        }
      }
    }
  }
  return registry;
}

function normalizeHfId(id) {
  return String(id ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

function sortedTokens(normalizedId) {
  return normalizedId.split("-").filter(Boolean).sort().join("-");
}

/**
 * Finds every real leaderboard entry for a model id — plural, never just
 * the first hit, because the same model can legitimately appear more than
 * once in one dataset with different real configs/harnesses (e.g. "with
 * tools" vs. not) and those aren't the same measurement. HF's `modelId` is
 * "org/model" (e.g. "zai-org/GLM-5.3"); only the model part is compared,
 * since Kairo's own catalog ids never carry an org prefix.
 * @param {string} modelId
 * @param {Array<{modelId: string}>} hfEntries
 */
export function matchHuggingFaceEntries(modelId, hfEntries) {
  const normalized = normalizeHfId(modelId);
  if (!normalized) return [];
  const withModelPart = hfEntries.map((entry) => {
    const raw = String(entry.modelId ?? "");
    const modelPart = raw.includes("/") ? raw.slice(raw.lastIndexOf("/") + 1) : raw;
    return { entry, normalized: normalizeHfId(modelPart) };
  });
  const exact = withModelPart.filter((c) => c.normalized === normalized);
  if (exact.length) return exact.map((c) => c.entry);
  const tokens = sortedTokens(normalized);
  return withModelPart.filter((c) => sortedTokens(c.normalized) === tokens).map((c) => c.entry);
}

/**
 * Registers real leaderboard evidence for one benchmark (one HF dataset =
 * one benchmark — there's no cross-benchmark aggregate endpoint). Every
 * real match becomes its own evidence entry (never averaged, never
 * deduplicated to "the first one") so different real configs/harnesses for
 * the same model stay distinguishable, exactly like the registry's own
 * contract requires. `verified` is real per-entry data from HF (an
 * independent-verification flag on that specific submission), unlike AA's
 * free tier which never verifies anything.
 * @param {ReturnType<import("./model-capability-registry.js").createCapabilityRegistry>} registry
 * @param {Array<{adapterId: string, models: Array<object|string>}>} providerCatalogs
 * @param {Array<{modelId: string, value: number|null, verified: boolean, notes?: string|null}>} hfEntries
 * @param {{metric: string, scale?: "unit"|"hundred", benchmarkVersion?: string|null, fetchedAt?: string}} options -
 *   `scale` is the REAL scale this exact HF dataset reports on — the
 *   caller's own responsibility to know, since a different source can
 *   report the SAME metric name in a genuinely different real scale (see
 *   the real bug this parameter fixes: HLE via Hugging Face reports 0-100,
 *   verified live — DeepSeek-V4.1-Flash's real value is 63.9, not 0.639 —
 *   while Artificial Analysis's own "hle" field is a real 0-1 fraction;
 *   both used to share capability-scoring.js's single metric-name-based
 *   "unit" assumption, silently treating HF's 63.9 as if it were already
 *   a fraction). Omit only when genuinely unknown — capability-scoring.js
 *   falls back to its own metric-name guess, which is exactly the
 *   behavior that produced the bug.
 */
export function ingestHuggingFaceLeaderboardEvidence(registry, providerCatalogs, hfEntries, { metric, scale = null, benchmarkVersion = null, fetchedAt = new Date().toISOString() }) {
  for (const { adapterId, models } of providerCatalogs) {
    for (const entry of models ?? []) {
      const model = typeof entry === "string" ? { id: entry, displayName: entry } : entry;
      const matches = matchHuggingFaceEntries(model.id, hfEntries);
      if (!matches.length) continue;
      const id = registry.registerIdentity(adapterId, model.id, model.displayName ?? null);
      for (const match of matches) {
        if (match.value == null) continue;
        registry.addEvidence(id, {
          metric, value: match.value, source: "huggingface-leaderboard", scale,
          benchmarkVersion, modelConfig: match.notes ?? match.modelId ?? null,
          date: fetchedAt, verified: match.verified === true, provenance: "measured"
        });
      }
    }
  }
  return registry;
}

/**
 * Ingest already-fetched OpenRouter benchmark rows; never fetches or uses a key.
 * Catalog shape matches the other ingesters. Only this source strips dates.
 * @param {ReturnType<import("./model-capability-registry.js").createCapabilityRegistry>} registry
 * @param {Array<{adapterId: string, models: Array<object|string>}>} providerCatalogs
 * @param {Array<object>} rows
 * @param {{fetchedAt?: string|null, retrievedAt?: string|null}} options - `fetchedAt` is the legacy row date; `retrievedAt`, when stated
 *   (null included), alone decides the attested read time, and when absent `fetchedAt` is used as before
 */
export function ingestOpenRouterBenchmarksEvidence(registry, providerCatalogs, rows, { fetchedAt = null, retrievedAt } = {}) {
  const retrieved = attestedFetchTime(retrievedAt !== undefined ? retrievedAt : fetchedAt);
  const entries = (Array.isArray(rows) ? rows : [])
    .filter(row => row && typeof row === "object" && !Array.isArray(row) && typeof row.model_permaslug === "string")
    .map(row => ({ ...row, modelId: row.model_permaslug }));
  const undated = entries.map(row => ({ ...row, modelId: String(row.modelId ?? "").replace(/-\d{8}$/, "") }));
  for (const { adapterId, models } of providerCatalogs) {
    for (const entry of models ?? []) {
      const model = typeof entry === "string" ? { id: entry, displayName: entry } : entry;
      const exact = matchHuggingFaceEntries(model.id, entries);
      const normalized = matchHuggingFaceEntries(model.id, undated);
      const measurement = row => JSON.stringify(row.source === "artificial-analysis"
        ? [row.source] : row.source === "design-arena"
          ? [row.source, row.arena, row.category] : [row.source, row.benchmark_type]);
      const timestamp = row => Number.isFinite(Date.parse(row.last_run_timestamp)) ? Date.parse(row.last_run_timestamp) : -Infinity;
      // Sort before deduplication so input order cannot decide equal-date ties.
      const candidates = [...exact.map(row => ({ row, exact: true })), ...normalized.map(row => ({ row, exact: false }))];
      const order = [...new Set(candidates.map(({ row }) => measurement(row)))];
      candidates.sort((a, b) => Number(b.exact) - Number(a.exact) || timestamp(b.row) - timestamp(a.row)
          || JSON.stringify(a.row).localeCompare(JSON.stringify(b.row)));
      const preferred = new Map();
      for (const { row } of candidates) if (!preferred.has(measurement(row))) preferred.set(measurement(row), row);
      const matches = order.map(key => preferred.get(key));
      for (const row of matches) {
        let measurements = [];
        if (row.source === "artificial-analysis") {
          // Same upstream origin as the direct Artificial Analysis reader. The relayed copy stays visible here; it counts
          // once because default-evidence.js groups it with the direct value (describeEvidenceRow, one independent group).
          measurements = [
            ["openrouterCodingIndex", row.coding_index, "hundred"],
            ["agenticIndex", row.agentic_index, "hundred"]
          ];
        } else if (row.source === "design-arena" && row.arena === "models" && row.category === "codecategories") {
          measurements = [["designArenaCodeWinRate", row.win_rate, "hundred"]];
        } else if (row.source === "openrouter" && ["gpqa_diamond", "tau_bench_verified_airline"].includes(row.benchmark_type)) {
          measurements = [[row.benchmark_type, row.accuracy, "unit"]];
        }
        for (const [metric, value, scale] of measurements) {
          if (!Number.isFinite(value) || value < 0 || value > (scale === "unit" ? 1 : 100)) continue;
          const id = registry.registerIdentity(adapterId, model.id, model.displayName ?? null);
          registry.addEvidence(id, {
            metric, value, scale, source: `openrouter-benchmarks:${row.source}`,
            benchmarkVersion: null, modelConfig: row.model_permaslug,
            date: row.last_run_timestamp ?? fetchedAt, verified: false, provenance: "measured",
            // The relay publishes. `source` is an aggregation origin, not a statement of who ran the evaluation, so an evaluator is named
            // only for the rows OpenRouter itself runs ("run by OpenRouter"); a relayed row keeps it null. `last_run_timestamp` is not
            // documented as the evaluated date of the value, so it stays in `date` and no evaluated date is claimed.
            evaluation: {
              publisher: "openrouter-benchmarks", evaluator: row.source === "openrouter" ? "openrouter" : null,
              benchmark: { id: row.source === "openrouter" ? evaluationTextOrNull(row.benchmark_type) : null },
              dates: { retrieved }
            }
          });
        }
      }
    }
  }
  return registry;
}

/**
 * The T7 seam for LMArena: which rows name a model of a provider catalog. `resolveName(rawName)` is the per-source alias
 * table of slice 7 and returns `{ modelId, effort }` or null. Without it no row attaches (reason `alias_table_pending`);
 * an unresolved name is `unmatched_name`; a resolved id that no catalog lists is `not_in_catalog`. Nothing is guessed.
 * @param {Array<object>} rows - readLmarenaLeaderboard().rows
 * @param {Array<{adapterId: string, models: Array<object|string>}>} providerCatalogs
 * @param {((rawName: string) => ({modelId: string, effort?: string|null}|null))|null} [resolveName]
 */
export function resolveLmarenaRows(rows, providerCatalogs, resolveName = null) {
  const owners = new Map();
  for (const { adapterId, models } of providerCatalogs ?? []) {
    for (const entry of models ?? []) {
      const id = typeof entry === "string" ? entry : entry?.id;
      if (id && !owners.has(id)) owners.set(id, adapterId);
    }
  }
  const matched = [];
  const rejected = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const reject = reason => rejected.push({ modelName: row.modelName, signal: row.signal, reason });
    if (typeof resolveName !== "function") { reject("alias_table_pending"); continue; }
    const resolved = resolveName(row.modelName);
    // A resolver that states why a name did not match (resolveExternalModelName) keeps that reason.
    if (!resolved?.modelId) { reject(typeof resolved?.reason === "string" ? resolved.reason : "unmatched_name"); continue; }
    const adapterId = owners.get(resolved.modelId);
    if (!adapterId) { reject("not_in_catalog"); continue; }
    matched.push({ adapterId, modelId: resolved.modelId, effort: resolved.effort ?? null, row });
  }
  return { matched, rejected };
}

/**
 * LMArena rows as their own evidence: metric `lmarena:<signal>`, the Arena rating as published (no scale: it is a
 * rating, not a 0-1 or 0-100 score), the raw LMArena name as `modelConfig`. No capability-scoring alias reads these
 * metrics, so they carry no numeric weight (D2). Only rows the alias resolver matches attach; see resolveLmarenaRows.
 * @param {ReturnType<import("./model-capability-registry.js").createCapabilityRegistry>} registry
 * @param {Array<{adapterId: string, models: Array<object|string>}>} providerCatalogs
 * @param {Array<object>} rows
 * @param {{resolveName?: Function|null, fetchedAt?: string|null}} [options]
 */
export function ingestLmarenaEvidence(registry, providerCatalogs, rows, { resolveName = null, fetchedAt = null } = {}) {
  for (const { adapterId, modelId, row } of resolveLmarenaRows(rows, providerCatalogs, resolveName).matched) {
    const id = registry.registerIdentity(adapterId, modelId, null);
    registry.addEvidence(id, {
      metric: `lmarena:${row.signal}`, value: row.rating, source: LMARENA_SOURCE_ID, scale: null,
      benchmarkVersion: row.publishDate ?? null, modelConfig: row.modelName, date: row.publishDate ?? fetchedAt,
      verified: false, provenance: "measured"
    });
  }
  return registry;
}

/** The provider that lists each catalog id (first listing wins, as in resolveLmarenaRows). */
function catalogOwners(providerCatalogs) {
  const owners = new Map();
  for (const { adapterId, models } of providerCatalogs ?? []) {
    for (const entry of models ?? []) {
      const id = typeof entry === "string" ? entry : entry?.id;
      if (id && !owners.has(id)) owners.set(id, adapterId);
    }
  }
  return owners;
}

const configurationKeyOf = (adapterId, modelId, effort) => (effort ? `${adapterId}::${modelId}::${effort}` : `${adapterId}::${modelId}`);

/**
 * The per-source alias resolver of slice 7 over the provider catalogs in use: resolveExternalModelName with their ids.
 * Returns the resolver's own record, so a rejection keeps its reason (unmatched, ambiguous, unrecognized variant).
 * @param {string} source EXTERNAL_NAME_SOURCES value
 * @param {Array<{adapterId: string, models: Array<object|string>}>} providerCatalogs
 */
export function externalNameResolver(source, providerCatalogs) {
  const catalogIds = [...catalogOwners(providerCatalogs).keys()];
  return name => resolveExternalModelName({ source, name, catalogIds });
}

/**
 * Artificial Analysis rows associated with catalog configurations by their published slug (`rawSlug`, else `slug`), through
 * the AA alias resolver. Every row is kept: a matched one names its configuration key, an unmatched one its reason. This is
 * an association view only; the scoring match (matchArtificialAnalysisScore) is not changed by it.
 * @param {Array<object>} aaModels readArtificialAnalysisModels().models
 * @param {Array<{adapterId: string, models: Array<object|string>}>} providerCatalogs
 * @returns {{matched: Array<{name: string, adapterId: string, modelId: string, effort: string|null, configurationKey: string}>, unmatched: Array<{name: string|null, reason: string}>}}
 */
export function associateArtificialAnalysisRows(aaModels, providerCatalogs) {
  const owners = catalogOwners(providerCatalogs);
  const resolve = externalNameResolver(EXTERNAL_NAME_SOURCES.ARTIFICIAL_ANALYSIS, providerCatalogs);
  const matched = [];
  const unmatched = [];
  for (const row of Array.isArray(aaModels) ? aaModels : []) {
    const resolved = resolve(row?.rawSlug ?? row?.slug);
    if (!resolved.matched) { unmatched.push({ name: resolved.name, reason: resolved.reason }); continue; }
    const adapterId = owners.get(resolved.modelId);
    matched.push({ name: resolved.name, adapterId, modelId: resolved.modelId, effort: resolved.effort,
      configurationKey: configurationKeyOf(adapterId, resolved.modelId, resolved.effort) });
  }
  return { matched, unmatched };
}

/**
 * LMArena rows associated with catalog configurations through the LMArena alias resolver (resolveLmarenaRows). The rating is
 * shown as published; it carries no numeric weight (D2). Every unmatched name stays listed with its reason.
 * @param {Array<object>} rows readLmarenaLeaderboard().rows
 * @param {Array<{adapterId: string, models: Array<object|string>}>} providerCatalogs
 */
export function associateLmarenaRows(rows, providerCatalogs) {
  const { matched, rejected } = resolveLmarenaRows(rows, providerCatalogs, externalNameResolver(EXTERNAL_NAME_SOURCES.LMARENA, providerCatalogs));
  return {
    weight: null,
    matched: matched.map(({ adapterId, modelId, effort, row }) => ({ name: row.modelName, signal: row.signal, adapterId, modelId, effort,
      configurationKey: configurationKeyOf(adapterId, modelId, effort), rating: row.rating, voteCount: row.voteCount ?? null })),
    unmatched: rejected.map(({ modelName, signal, reason }) => ({ name: modelName, signal, reason }))
  };
}
