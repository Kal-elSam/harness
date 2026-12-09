// Per-model data from Artificial Analysis's documented free endpoint
// (https://artificialanalysis.ai/api/v2/language/models/free). The free shape
// carries no per-benchmark scores; fields it does not carry stay null. Fails
// closed like every other observability probe: no API key or a failed fetch
// never fabricates a score, it falls back to the last successfully cached
// snapshot (marked "cached", with its real age) or "unknown" if there's no
// cache either.
//
// Request budget (documented free limit: 100 requests per 24 hours): a
// snapshot younger than SNAPSHOT_FRESH_MS is reused without a request, and
// after a failed fetch no new request is made for FAILED_ATTEMPT_PAUSE_MS.
// Both gates live in the cache file, so they hold across processes. One
// exclusive lock file next to the cache admits a single fetching process per
// Kairo home; the others return the cache without a request.

import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, stat, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { harnessHomePaths } from "../paths.js";
import { writeAtomicJson } from "../runtime/write-atomic-json.js";
import { AA_FREE_MODELS_URL, redact, resolveArtificialAnalysisKey } from "./artificial-analysis-key.js";

export const SOURCE = "artificial-analysis api v2 (language/models/free)";
export const SNAPSHOT_FRESH_MS = 6 * 3_600_000;
export const FAILED_ATTEMPT_PAUSE_MS = 3_600_000;
const DOCUMENTED_URL = AA_FREE_MODELS_URL;
const CACHE_ONLY_ERROR = "no request was made: cache-only mode reads the local snapshot and never refreshes or writes it";
const REFRESH_IN_PROGRESS_ERROR = "no request was made: a refresh is already in progress in another process; this is the last stored snapshot";
const DEFAULT_TIMEOUT_MS = 8000;
// One timer aborts the whole page loop at timeoutMs, so a live holder finishes
// (or is aborted) within timeoutMs plus one cache write. 60 s covers that with a
// wide margin for a slow disk; a longer timeoutMs raises it to twice that value.
export const LOCK_STALE_MS = 60_000;
const LOCK_CLOCK_SKEW_MS = 5000;

// The free fields the parent design (model-intelligence-design L2, D4) saw arrive on the free tier, by row field. Each
// field lists the placements it accepts, first usable value wins; the first placement is the live key of the 2026-11-26
// refresh (official-team-readiness L11: evaluations.artificial_analysis_<domain>_index,
// median_time_to_first_answer_token_seconds), the others are the earlier tolerant alternates. A field none of them carries
// stays null. intelligence_index_version is also read from the payload top level (pageField), where the live free
// endpoint puts it; a row-level value wins.
const DOMAIN_INDEX_KEYS = Object.freeze({
  financeAndAccounting: "finance_and_accounting", strategyAndOps: "strategy_and_ops", legal: "legal",
  healthcareAndMedical: "healthcare_and_medical", engineering: "engineering", economics: "economics"
});
const domainPaths = key => [["evaluations", `artificial_analysis_${key}_index`], ["evaluations", key], ["evaluations", `${key}_index`],
  ["evaluations", "domain_indices", key], ["domain_indices", key]];
export const AA_FREE_FIELD_PATHS = Object.freeze({
  releaseDate: [["release_date"]],
  intelligenceIndexVersion: [["intelligence_index_version"], ["evaluations", "intelligence_index_version"]],
  ttftSeconds: [["performance", "median_time_to_first_token_seconds"], ["median_time_to_first_token_seconds"]],
  timeToFirstAnswerTokenSeconds: [["performance", "median_time_to_first_answer_token_seconds"], ["median_time_to_first_answer_token_seconds"],
    ["performance", "median_time_to_first_answer_token"], ["median_time_to_first_answer_token"]],
  priceCacheHitPerMTok: [["pricing", "price_1m_cache_hit_tokens"], ["pricing", "price_1m_cached_input_tokens"]],
  priceCacheWritePerMTok: [["pricing", "price_1m_cache_write_tokens"]],
  ...Object.fromEntries(Object.entries(DOMAIN_INDEX_KEYS).map(([field, key]) => [field, domainPaths(key)]))
});

const at = (entry, path) => path.reduce((value, key) => (value && typeof value === "object" ? value[key] : undefined), entry);
const firstOf = (entry, field, accept) => {
  for (const path of AA_FREE_FIELD_PATHS[field]) { const value = at(entry, path); if (accept(value)) return value; }
  return null;
};
const isText = value => typeof value === "string" && value.length > 0;
const isFiniteNumber = value => typeof value === "number" && Number.isFinite(value);
const isVersion = value => isFiniteNumber(value) || isText(value);

// Payload-level fields of the page a row came with (rows are the raw payload objects): row -> { intelligenceIndexVersion }.
// Never carried from one page to another.
function pageFieldsOf(payload) {
  const version = payload?.intelligence_index_version;
  return { intelligenceIndexVersion: isVersion(version) ? version : null };
}

// The live free payload's model_creator carries id and name but no slug. `creator` stays the published slug or null (never
// derived from the name); `creatorName` keeps the published name as it is, so the creator stays visible without a guess.
const creatorNameOf = creator => (typeof creator?.name === "string" && creator.name.trim() ? creator.name.trim().slice(0, 120) : null);

function freeFields(entry, page) {
  return {
    releaseDate: firstOf(entry, "releaseDate", isText),
    intelligenceIndexVersion: firstOf(entry, "intelligenceIndexVersion", isVersion) ?? page?.intelligenceIndexVersion ?? null,
    domainIndices: Object.fromEntries(Object.keys(DOMAIN_INDEX_KEYS).map(field => [field, firstOf(entry, field, isFiniteNumber)])),
    ttftSeconds: finiteCost(firstOf(entry, "ttftSeconds", isFiniteNumber)),
    timeToFirstAnswerTokenSeconds: finiteCost(firstOf(entry, "timeToFirstAnswerTokenSeconds", isFiniteNumber)),
    // API list prices: information only, never a measured subscription consumption (AA_FIELD_MEASURES).
    priceCacheHitPerMTok: finiteCost(firstOf(entry, "priceCacheHitPerMTok", isFiniteNumber)),
    priceCacheWritePerMTok: finiteCost(firstOf(entry, "priceCacheWritePerMTok", isFiniteNumber))
  };
}

function normalizeModel(entry, pageOf = null) {
  const evaluations = entry.evaluations ?? {};
  return {
    slug: entry.slug,
    // The slug exactly as Artificial Analysis published it (model plus effort). Matching to a configuration key
    // (`adapterId::modelId::effort`) belongs to the per-source alias table of slice 7; this reader never guesses one.
    rawSlug: entry.slug,
    name: entry.name,
    creator: entry.model_creator?.slug ?? null,
    creatorName: creatorNameOf(entry.model_creator),
    intelligenceIndex: evaluations.artificial_analysis_intelligence_index ?? null,
    codingIndex: evaluations.artificial_analysis_coding_index ?? null,
    mathIndex: evaluations.artificial_analysis_math_index ?? null,
    agenticIndex: evaluations.artificial_analysis_agentic_index ?? null,
    costPerTask: finiteCost(entry.artificial_analysis_intelligence_index_cost?.cost_per_task?.total_cost),
    costPerTaskVariant: null,
    // Documented-endpoint performance: median end-to-end response time in
    // seconds (lower is better). Only Test Runner reads it (capability-scoring.js).
    endToEndSeconds: finiteCost(entry.performance?.median_end_to_end_response_time_seconds),
    // Per-benchmark scores. The free tier does not return them: the parent
    // design check (model-intelligence-design L2, D4) found none of these keys
    // on the four free pages, and 0 of 771 snapshot rows held a value. The
    // fields stay for a payload that does carry them (Pro, or a later free
    // change) and are null otherwise. Real 0-1 scale values as AA reports
    // them, never rescaled or blended.
    gpqa: evaluations.gpqa ?? null,
    hle: evaluations.hle ?? null,
    sciCode: evaluations.scicode ?? null,
    mmluPro: evaluations.mmlu_pro ?? null,
    liveCodeBench: evaluations.livecodebench ?? null,
    ifBench: evaluations.ifbench ?? null,
    terminalBenchHard: evaluations.terminalbench_hard ?? null,
    terminalBenchV2: evaluations.terminalbench_v2_1 ?? null,
    terminalBenchV4: evaluations.terminalbench_v4_0 ?? null,
    tau2: evaluations.tau2 ?? null,
    tauBanking: evaluations.tau_banking ?? null,
    // Real reported numbers, not derived scores — used to flag the
    // cheapest/fastest real option among what you actually have access to,
    // never blended into a single invented composite.
    priceInputPerMTok: entry.pricing?.price_1m_input_tokens ?? null,
    priceOutputPerMTok: entry.pricing?.price_1m_output_tokens ?? null,
    // Median when numeric, else the v3 mean (the median fields return null from 10 December 2026).
    outputTokensPerSecond: finiteCost(entry.performance?.median_output_tokens_per_second)
      ?? finiteCost(entry.performance_v3?.mean_output_tokens_per_second)
      ?? null,
    ...freeFields(entry, pageOf?.get(entry) ?? null)
  };
}

// What each row field measures, stated by this source itself (provenance record, design Evidence 1). The indices are
// Artificial Analysis's own; a domain index measures domain knowledge and is never a coding measurement (S4). Prices
// are API list prices: information only, never the consumption of a subscription.
const DOMAIN_LABEL = { financeAndAccounting: "finance and accounting", strategyAndOps: "strategy and operations", legal: "legal",
  healthcareAndMedical: "healthcare and medical", engineering: "engineering", economics: "economics" };
const apiPrice = what => ({ kind: "api_price", use: "information_only",
  measures: `${what} in USD per 1M tokens on the provider API; information only, never a measured subscription consumption` });
export const AA_FIELD_MEASURES = Object.freeze({
  intelligenceIndex: { kind: "capability_index", measures: "Artificial Analysis Intelligence Index (composite of its own evaluation suite; version in intelligenceIndexVersion)" },
  codingIndex: { kind: "capability_index", measures: "Artificial Analysis Coding Index; a Pro field, not provided on the free tier" },
  agenticIndex: { kind: "capability_index", measures: "Artificial Analysis Agentic Index; a Pro field, not provided on the free tier" },
  mathIndex: { kind: "capability_index", measures: "Artificial Analysis Math Index" },
  ...Object.fromEntries(Object.entries(DOMAIN_LABEL).map(([field, label]) => [field,
    { kind: "domain_index", measures: `Artificial Analysis ${label} domain index; a domain-knowledge index, not a coding measurement` }])),
  releaseDate: { kind: "metadata", measures: "model release date as Artificial Analysis publishes it" },
  intelligenceIndexVersion: { kind: "metadata", measures: "version of the Intelligence Index methodology behind intelligenceIndex" },
  ttftSeconds: { kind: "latency", measures: "median time to first token on the provider API, in seconds; not a host session latency" },
  timeToFirstAnswerTokenSeconds: { kind: "latency", measures: "median time to the first answer token on the provider API, in seconds; not a host session latency" },
  endToEndSeconds: { kind: "latency", measures: "median end-to-end response time on the provider API, in seconds" },
  outputTokensPerSecond: { kind: "throughput", measures: "median output tokens per second on the provider API" },
  costPerTask: { kind: "api_price", use: "information_only", measures: "API cost of running the Intelligence Index suite; information only, never a measured subscription consumption" },
  priceInputPerMTok: apiPrice("input token list price"),
  priceOutputPerMTok: apiPrice("output token list price"),
  priceCacheHitPerMTok: apiPrice("cache-hit input token list price"),
  priceCacheWritePerMTok: apiPrice("cache-write token list price")
});

// The index fields whose coverage is reported per snapshot, so a field the tier never fills shows as not provided.
const COVERAGE_FIELDS = ["intelligenceIndex", "codingIndex", "agenticIndex", "mathIndex", ...Object.keys(DOMAIN_INDEX_KEYS)];
const fieldValue = (model, field) => (field in DOMAIN_INDEX_KEYS ? model?.domainIndices?.[field] : model?.[field]);

/** Provenance of one snapshot: authority, what each field measures, and per-field coverage. Absence is reported, never imputed. */
export function artificialAnalysisProvenance(models) {
  const rows = Array.isArray(models) ? models : [];
  const coverage = Object.fromEntries(COVERAGE_FIELDS.map(field => {
    const provided = rows.filter(model => isFiniteNumber(fieldValue(model, field))).length;
    // An empty snapshot says nothing about the tier: no_data, not not_provided.
    return [field, { provided, total: rows.length, status: rows.length === 0 ? "no_data" : provided > 0 ? "provided" : "not_provided" }];
  }));
  return { source: SOURCE, authority: "external", attribution: "Artificial Analysis (artificialanalysis.ai)", measures: AA_FIELD_MEASURES,
    coverage, notProvided: COVERAGE_FIELDS.filter(field => coverage[field].status === "not_provided") };
}

function ageLabel(fetchedAtIso) {
  const fetchedAt = new Date(fetchedAtIso ?? "").getTime();
  if (!Number.isFinite(fetchedAt)) return null;
  const hours = (Date.now() - fetchedAt) / 3_600_000;
  if (hours < 1) return "<1h";
  if (hours < 48) return `${Math.round(hours)}h`;
  return `${Math.round(hours / 24)}d`;
}

// The file holds the last good snapshot ({ fetchedAt, models }) and, after a
// failed fetch, { lastAttemptAt, lastError }. A file with no snapshot yet may
// hold only the attempt. Unreadable or malformed content reads as empty.
async function readCache(homeDir, deps) {
  const read = deps.readFile ?? readFile;
  try {
    const doc = JSON.parse(await read(harnessHomePaths(homeDir).modelIntelligencePath, "utf8"));
    const snapshot = Array.isArray(doc?.models) && typeof doc.fetchedAt === "string"
      ? { fetchedAt: doc.fetchedAt, models: doc.models } : null;
    const attempt = typeof doc?.lastAttemptAt === "string" && Number.isFinite(Date.parse(doc.lastAttemptAt))
      ? { at: doc.lastAttemptAt, error: typeof doc.lastError === "string" ? doc.lastError : "artificial analysis fetch failed" } : null;
    return { snapshot, attempt };
  } catch {
    return { snapshot: null, attempt: null };
  }
}

async function writeCache(homeDir, doc, deps) {
  const mkdirImpl = deps.mkdir ?? mkdir;
  const writeJson = deps.writeAtomicJson ?? writeAtomicJson;
  const path = harnessHomePaths(homeDir).modelIntelligencePath;
  await mkdirImpl(dirname(path), { recursive: true });
  await writeJson(path, doc);
}

function fromCache(snapshot, error) {
  if (!snapshot) return { status: "unknown", source: SOURCE, fetchedAt: null, age: null, models: [], error };
  return { status: "cached", source: SOURCE, fetchedAt: snapshot.fetchedAt, age: ageLabel(snapshot.fetchedAt), models: snapshot.models, error };
}

// True when the timestamp lies in the past by less than windowMs. A timestamp in
// the future (the clock moved backwards) is never inside a window, so a bad
// clock cannot freeze refreshes: the entry is ignored as a gate.
function within(iso, windowMs) {
  const elapsed = Date.now() - Date.parse(iso);
  return elapsed >= 0 && elapsed < windowMs;
}

const lockPathFor = homeDir => `${harnessHomePaths(homeDir).modelIntelligencePath}.lock`;

// Create the lock with the exclusive flag. Returns { release } when this process
// owns it, null when another live process does. A lock older than staleMs, or
// dated in the future, is moved aside (rename, so only one taker wins) and the
// create is tried once more. Any other filesystem failure (for example a stubbed
// no-write caller with no directory) proceeds without admission, as before.
async function acquireLock(homeDir, deps, staleMs) {
  const path = lockPathFor(homeDir);
  try { await (deps.mkdir ?? mkdir)(dirname(path), { recursive: true }); } catch { return { release: async () => {} }; }
  const token = randomUUID();
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const handle = await open(path, "wx");
      try { await handle.writeFile(JSON.stringify({ token, pid: process.pid, at: new Date().toISOString() })); } finally { await handle.close(); }
      return { release: async () => {
        // Only remove the lock this process created: a taken-over lock belongs to its new owner.
        try { if (JSON.parse(await readFile(path, "utf8")).token === token) await unlink(path); } catch { /* already gone */ }
      } };
    } catch (error) {
      if (error?.code !== "EEXIST") return { release: async () => {} };
      let age;
      try { age = Date.now() - (await stat(path)).mtimeMs; } catch { continue; }
      // File times can round a few ms ahead of Date.now(); only a clearly future lock counts as a bad clock.
      if (age > -LOCK_CLOCK_SKEW_MS && age < staleMs) return null;
      try { await rename(path, `${path}.stale-${token}`); await unlink(`${path}.stale-${token}`).catch(() => {}); } catch { /* another process took it over */ }
    }
  }
  return null;
}

const finiteCost = value => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
const bareSlug = slug => String(slug ?? "").replace(/-(?:low|medium|high|xhigh)$/, "");

// Kairo cannot set effort: prefer bare, then medium, then lower median cost.
// Unknown costs sort last; lexical slug breaks equal-cost ties independently
// of response/page order. This is a representative measurement, not a blend.
function mergeDocumented(models, entries, pageOf = null) {
  const groups = new Map();
  for (const entry of entries) {
    if (typeof entry.slug !== "string" || !entry.slug) continue;
    const bare = bareSlug(entry.slug);
    if (!groups.has(bare)) groups.set(bare, []);
    groups.get(bare).push(entry);
  }
  const bySlug = new Map(models.map(model => [model.slug, model]));
  for (const [bare, variants] of groups) {
    const ordered = [...variants].sort((a, b) => {
      const ac = finiteCost(a.artificial_analysis_intelligence_index_cost?.cost_per_task?.total_cost);
      const bc = finiteCost(b.artificial_analysis_intelligence_index_cost?.cost_per_task?.total_cost);
      return (ac ?? Infinity) - (bc ?? Infinity) || a.slug.localeCompare(b.slug);
    });
    const priced = ordered.filter(entry => finiteCost(entry.artificial_analysis_intelligence_index_cost?.cost_per_task?.total_cost) != null);
    const selected = ordered.find(entry => entry.slug === bare)
      ?? ordered.find(entry => entry.slug === bare + "-medium")
      ?? (priced.length ? priced[Math.floor((priced.length - 1) / 2)] : ordered[0]);
    const normalized = normalizeModel(selected, pageOf);
    const legacy = bySlug.get(bare);
    bySlug.set(bare, {
      ...(legacy ?? { ...normalized, slug: bare }),
      costPerTask: normalized.costPerTask,
      costPerTaskVariant: selected.slug,
      agenticIndex: normalized.agenticIndex,
      endToEndSeconds: normalized.endToEndSeconds ?? legacy?.endToEndSeconds ?? null
    });
  }
  return [...bySlug.values()];
}

/**
 * The key comes from the shared resolver: a well-formed ARTIFICIAL_ANALYSIS_API_KEY
 * wins, then the user's stored key file, otherwise none (degraded mode: cached
 * snapshot with its age, or "unknown"). Never expose transport errors or
 * reflected response strings containing the key (redact).
 */
export async function readArtificialAnalysisModels(options = {}) {
  const result = await readSnapshot(options);
  // Additive: every outcome (live, cached, unknown) carries the provenance of the rows it returns.
  return { ...result, provenance: artificialAnalysisProvenance(result.models) };
}

async function readSnapshot({
  homeDir, fetchImpl = fetch, timeoutMs = DEFAULT_TIMEOUT_MS, cacheOnly = false, ...deps
} = {}) {
  const { key: apiKey } = await resolveArtificialAnalysisKey({ homeDir, env: deps.env ?? process.env });
  const state = await readCache(homeDir, deps);
  const { snapshot } = state;
  const cached = (error, from = snapshot) => redact(fromCache(from, error), apiKey);
  // cacheOnly: never a request, never a write, whatever the age of the snapshot.
  if (cacheOnly) return cached(CACHE_ONLY_ERROR);
  if (!apiKey) return cached("no API key configured (add your own with: kairo aa-key set); data is unavailable or cached, never current");
  const gated = current => {
    if (current.snapshot && within(current.snapshot.fetchedAt, SNAPSHOT_FRESH_MS)) return cached(null, current.snapshot);
    if (current.attempt && within(current.attempt.at, FAILED_ATTEMPT_PAUSE_MS)) return cached(current.attempt.error, current.snapshot);
    return null;
  };
  const early = gated(state);
  if (early) return early;
  const lock = await acquireLock(homeDir, deps, Math.max(LOCK_STALE_MS, timeoutMs * 2));
  if (!lock) return cached(REFRESH_IN_PROGRESS_ERROR);
  // Re-read under the lock: another process may have published while this one waited.
  const lockedState = await readCache(homeDir, deps);
  const settled = gated(lockedState);
  if (settled) { await lock.release(); return settled; }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const request = async url => {
    // redirect "manual": the key header must never follow a redirect to another origin.
    const response = await fetchImpl(url, { headers: { "x-api-key": apiKey }, signal: controller.signal, redirect: "manual" });
    if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
      throw new Error("artificial analysis api gave an unexpected answer (a redirect was refused)");
    }
    if (!response.ok) throw new Error(`artificial analysis api returned ${response.status}`);
    const payload = await response.json();
    if (!Array.isArray(payload?.data)) throw new Error("invalid artificial analysis data");
    return payload;
  };
  const pageOf = new WeakMap();
  const documented = async () => {
    const entries = [];
    for (let page = 1; ; page++) {
      const payload = await request(page === 1 ? DOCUMENTED_URL : `${DOCUMENTED_URL}?page=${page}`);
      const fields = pageFieldsOf(payload);
      for (const row of payload.data) if (row && typeof row === "object") pageOf.set(row, fields);
      entries.push(...payload.data);
      const pagination = payload.pagination;
      if (!pagination) {
        if (page !== 1) throw new Error("missing artificial analysis pagination");
        break;
      }
      if (pagination.page !== page || !Number.isInteger(pagination.total_pages)
        || pagination.total_pages < page || pagination.total_pages > 100
        || pagination.has_more !== (page < pagination.total_pages)) throw new Error("invalid artificial analysis pagination");
      if (!pagination.has_more) break;
    }
    return entries;
  };
  try {
    // Each documented page once per refresh. No retries: preserve the free tier's
    // limited daily request budget.
    const entries = await documented();
    const models = redact(mergeDocumented(entries.map(entry => normalizeModel(entry, pageOf)), entries, pageOf), apiKey);
    const fetchedAt = new Date().toISOString();
    await writeCache(homeDir, { fetchedAt, models }, deps).catch(() => {});
    return { status: "live", source: SOURCE, fetchedAt, age: "<1h", models, error: null };
  } catch (error) {
    const message = redact(error?.message ?? "artificial analysis fetch failed", apiKey);
    // Record the attempt on top of whatever the file holds now, never on top of the
    // state captured at start: a newer snapshot published meanwhile must survive.
    // The error text is redacted: the key never reaches the file.
    const latest = (await readCache(homeDir, deps)).snapshot ?? lockedState.snapshot;
    await writeCache(homeDir, { ...(latest ?? {}), lastAttemptAt: new Date().toISOString(), lastError: message }, deps).catch(() => {});
    return cached(message, latest);
  } finally {
    clearTimeout(timer);
    await lock.release();
  }
}
