// LMArena leaderboard rows from the public Hugging Face dataset lmarena-ai/leaderboard-dataset (CC BY 4.0), read through
// the datasets-server API (no key, no inference). Slice 12 minimum: the configs agent_capability and webdev, and the
// coding category of text. Each row keeps the model name exactly as LMArena publishes it; mapping a name to a
// configuration (`adapterId::modelId::effort`) belongs to the per-source alias table of slice 7 (see
// resolveLmarenaRows in model-capability-registry-sources.js). LMArena is its own signal with no numeric weight (D2).
//
// Network only on an explicit refresh (`refresh: true`); every other read returns the stored snapshot. The cache and
// failure pause match Artificial Analysis: a snapshot younger than SNAPSHOT_FRESH_MS is reused without a request, and
// after a failed refresh no request is made for FAILED_ATTEMPT_PAUSE_MS. Fails closed: a failure keeps the last good
// snapshot (marked "cached", with its age) or reads "unknown"; it never fabricates a row.
//
// Row columns: model_name, organization, rank, category and leaderboard_publish_date, plus one score schema per row. The
// live refresh of 2026-11-26 (official-team-readiness L11) showed two: webdev and text publish rating, rating_lower,
// rating_upper and vote_count; agent_capability publishes index_score, index_score_lower, index_score_upper and
// session_count. Both are read: the score lands in `rating`/`ratingLower`/`ratingUpper` and the count in `voteCount` (the
// shape every consumer reads), and each row names the columns it came from in `scoreField` and `countField` (provenance).
// A row with neither score is dropped; a missing column reads null. The split "latest" is an assumption, not re-sampled.

import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { harnessHomePaths } from "../paths.js";
import { writeAtomicJson } from "../runtime/write-atomic-json.js";
import { FAILED_ATTEMPT_PAUSE_MS, SNAPSHOT_FRESH_MS } from "../observability/artificial-analysis-models.js";

export const LMARENA_DATASET = "lmarena-ai/leaderboard-dataset";
export const LMARENA_SOURCE = "lmarena leaderboard-dataset (huggingface datasets-server)";
export const LMARENA_SNAPSHOT_FRESH_MS = SNAPSHOT_FRESH_MS;
export const LMARENA_FAILED_ATTEMPT_PAUSE_MS = FAILED_ATTEMPT_PAUSE_MS;
export const LMARENA_ATTRIBUTION = Object.freeze({
  dataset: LMARENA_DATASET,
  license: "CC-BY-4.0",
  url: `https://huggingface.co/datasets/${LMARENA_DATASET}`,
  text: "LMArena leaderboard data (lmarena-ai/leaderboard-dataset), licensed CC BY 4.0"
});

const DATASETS_SERVER = "https://datasets-server.huggingface.co";
const SPLIT = "latest";
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_PAGE_LENGTH = 100;
const MAX_PAGES = 50;
const NO_REFRESH_ERROR = "no request was made: only an explicit refresh reads the network; this is the stored snapshot";

/** The configs read, in order. `signal` names the measurement a row belongs to. */
export const LMARENA_CONFIGS = Object.freeze([
  Object.freeze({ config: "agent_capability", signal: "agent_capability", category: null }),
  Object.freeze({ config: "webdev", signal: "webdev", category: null }),
  Object.freeze({ config: "text", signal: "text:coding", category: "coding" })
]);

/** What each signal measures, stated per source (provenance record). Arena ratings are in-the-wild preference. */
export const LMARENA_MEASURES = Object.freeze({
  agent_capability: "LMArena agent capability score as published (index_score with session_count, or rating with vote_count): in-the-wild pairwise preference of agent configurations from user sessions; not a fixed-task score",
  webdev: "LMArena WebDev rating: in-the-wild pairwise preference on web development requests; not a fixed-task score",
  "text:coding": "LMArena text arena rating in the coding category: in-the-wild pairwise preference on coding prompts; not a fixed-task score"
});

export const lmarenaCachePath = homeDir => join(harnessHomePaths(homeDir).root, "lmarena-leaderboard.json");

function pageUrl({ config, category }, offset, length) {
  const base = `dataset=${encodeURIComponent(LMARENA_DATASET)}&config=${encodeURIComponent(config)}&split=${SPLIT}`;
  if (!category) return `${DATASETS_SERVER}/rows?${base}&offset=${offset}&length=${length}`;
  const where = encodeURIComponent(`"category"='${category}'`);
  return `${DATASETS_SERVER}/filter?${base}&where=${where}&offset=${offset}&length=${length}`;
}

const finite = value => (typeof value === "number" && Number.isFinite(value) ? value : null);
const text = value => (typeof value === "string" && value.length > 0 ? value : null);

// The score schemas a row may use, first match wins: the column names of the score, its bounds and its count.
const SCORE_SCHEMAS = Object.freeze([
  Object.freeze({ score: "rating", lower: "rating_lower", upper: "rating_upper", count: "vote_count" }),
  Object.freeze({ score: "index_score", lower: "index_score_lower", upper: "index_score_upper", count: "session_count" })
]);

function normalizeRow(raw, entry) {
  const row = raw?.row;
  const modelName = text(row?.model_name);
  const schema = modelName ? SCORE_SCHEMAS.find(candidate => finite(row[candidate.score]) != null) : null;
  if (!schema) return null;
  // The category filter is also applied here, so a server that ignores `where` still yields only the asked category.
  if (entry.category && row.category !== entry.category) return null;
  const count = finite(row[schema.count]);
  return {
    signal: entry.signal, config: entry.config, category: text(row.category), modelName, organization: text(row.organization),
    rating: row[schema.score], ratingLower: finite(row[schema.lower]), ratingUpper: finite(row[schema.upper]), voteCount: count,
    scoreField: schema.score, countField: count == null ? null : schema.count,
    rank: finite(row.rank), publishDate: text(row.leaderboard_publish_date)
  };
}

/** How many rows use each value of `field` (scoreField or countField); rows without one are not counted. */
function tally(rows, field) {
  const out = {};
  for (const row of rows) if (typeof row?.[field] === "string") out[row[field]] = (out[row[field]] ?? 0) + 1;
  return out;
}

function ageLabel(fetchedAtIso) {
  const fetchedAt = Date.parse(fetchedAtIso ?? "");
  if (!Number.isFinite(fetchedAt)) return null;
  const hours = (Date.now() - fetchedAt) / 3_600_000;
  if (hours < 1) return "<1h";
  if (hours < 48) return `${Math.round(hours)}h`;
  return `${Math.round(hours / 24)}d`;
}

// Past by less than windowMs; a future timestamp (clock moved back) is never inside a window.
function within(iso, windowMs) {
  const elapsed = Date.now() - Date.parse(iso);
  return elapsed >= 0 && elapsed < windowMs;
}

async function readCache(homeDir, deps) {
  try {
    const doc = JSON.parse(await (deps.readFile ?? readFile)(lmarenaCachePath(homeDir), "utf8"));
    const snapshot = Array.isArray(doc?.rows) && typeof doc.fetchedAt === "string" ? { fetchedAt: doc.fetchedAt, rows: doc.rows } : null;
    const attempt = typeof doc?.lastAttemptAt === "string" && Number.isFinite(Date.parse(doc.lastAttemptAt))
      ? { at: doc.lastAttemptAt, error: typeof doc.lastError === "string" ? doc.lastError : "lmarena refresh failed" } : null;
    return { snapshot, attempt };
  } catch {
    return { snapshot: null, attempt: null };
  }
}

async function writeCache(homeDir, doc, deps) {
  const path = lmarenaCachePath(homeDir);
  await (deps.mkdir ?? mkdir)(dirname(path), { recursive: true });
  await (deps.writeAtomicJson ?? writeAtomicJson)(path, doc);
}

/** Provenance of a snapshot: authority, no numeric weight (D2), what each signal measures, and rows and score/count columns per signal. */
export function lmarenaProvenance(rows) {
  const list = Array.isArray(rows) ? rows : [];
  return { source: LMARENA_SOURCE, authority: "external", weight: null, attribution: LMARENA_ATTRIBUTION, measures: LMARENA_MEASURES,
    coverage: Object.fromEntries(LMARENA_CONFIGS.map(({ signal }) => {
      const of = list.filter(row => row.signal === signal);
      return [signal, { rows: of.length, scoreFields: tally(of, "scoreField"), countFields: tally(of, "countField") }];
    })) };
}

function outcome(status, snapshot, error) {
  const rows = snapshot?.rows ?? [];
  return { status: snapshot ? status : "unknown", source: LMARENA_SOURCE, attribution: LMARENA_ATTRIBUTION,
    fetchedAt: snapshot?.fetchedAt ?? null, age: snapshot ? (status === "live" ? "<1h" : ageLabel(snapshot.fetchedAt)) : null,
    rows, error, provenance: lmarenaProvenance(rows) };
}

/**
 * @param {object} options
 * @param {string} options.homeDir - the cache lives under this harness home
 * @param {boolean} [options.refresh] - true reads the network (subject to the freshness and failure gates); otherwise cache only
 * @param {typeof fetch} [options.fetchImpl]
 * @param {number} [options.timeoutMs] - one timer for the whole refresh
 * @param {number} [options.pageLength] - rows per datasets-server request (at most 100)
 */
export async function readLmarenaLeaderboard({
  homeDir, refresh = false, fetchImpl = fetch, timeoutMs = DEFAULT_TIMEOUT_MS, pageLength = DEFAULT_PAGE_LENGTH, ...deps
} = {}) {
  const state = await readCache(homeDir, deps);
  if (!refresh) return outcome("cached", state.snapshot, NO_REFRESH_ERROR);
  if (state.snapshot && within(state.snapshot.fetchedAt, LMARENA_SNAPSHOT_FRESH_MS)) return outcome("cached", state.snapshot, null);
  if (state.attempt && within(state.attempt.at, LMARENA_FAILED_ATTEMPT_PAUSE_MS)) return outcome("cached", state.snapshot, state.attempt.error);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const length = Math.max(1, Math.min(DEFAULT_PAGE_LENGTH, Math.trunc(pageLength) || DEFAULT_PAGE_LENGTH));
  const readConfig = async entry => {
    const rows = [];
    for (let page = 0, offset = 0; ; page++) {
      if (page >= MAX_PAGES) throw new Error(`lmarena ${entry.config}: more than ${MAX_PAGES} pages`);
      const response = await fetchImpl(pageUrl(entry, offset, length), { signal: controller.signal });
      if (!response.ok) throw new Error(`lmarena datasets-server returned ${response.status} for ${entry.config}`);
      const payload = await response.json();
      if (!Array.isArray(payload?.rows) || !Number.isInteger(payload.num_rows_total) || payload.num_rows_total < 0) {
        throw new Error(`invalid lmarena datasets-server page for ${entry.config}`);
      }
      rows.push(...payload.rows.map(raw => normalizeRow(raw, entry)).filter(Boolean));
      offset += payload.rows.length;
      if (offset >= payload.num_rows_total) return rows;
      if (payload.rows.length === 0) throw new Error(`lmarena ${entry.config}: incomplete page at offset ${offset}`);
    }
  };
  try {
    const rows = [];
    for (const entry of LMARENA_CONFIGS) rows.push(...await readConfig(entry));
    const snapshot = { fetchedAt: new Date().toISOString(), rows };
    await writeCache(homeDir, { ...snapshot, attribution: LMARENA_ATTRIBUTION }, deps).catch(() => {});
    return outcome("live", snapshot, null);
  } catch (error) {
    const message = error?.name === "AbortError" ? "lmarena refresh timed out" : String(error?.message ?? "lmarena refresh failed");
    const latest = (await readCache(homeDir, deps)).snapshot ?? state.snapshot;
    await writeCache(homeDir, { ...(latest ? { ...latest, attribution: LMARENA_ATTRIBUTION } : {}), lastAttemptAt: new Date().toISOString(), lastError: message }, deps).catch(() => {});
    return outcome("cached", latest, message);
  } finally {
    clearTimeout(timer);
  }
}
