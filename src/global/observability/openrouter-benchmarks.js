// One bounded benchmark request per refresh, never an inference request.
// Persist only normalized rows, citation metadata and local freshness gates.
import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, stat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { harnessHomePaths } from "../paths.js";
import { writeAtomicJson } from "../runtime/write-atomic-json.js";
import { ATTRIBUTION, OPENROUTER_BENCHMARKS_URL, redact, resolveOpenRouterKey } from "./openrouter-key.js";

export const SOURCE = ATTRIBUTION;
export const SNAPSHOT_FRESH_MS = 24 * 3_600_000;
export const FAILED_ATTEMPT_PAUSE_MS = 3_600_000;
export const LOCK_STALE_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_BODY_BYTES = 16 * 1024 * 1024;
const MAX_ROWS = 20000;
const inFlight = new Map();
const ROW_FIELDS = [
  "source", "model_permaslug", "display_name", "intelligence_index", "coding_index",
  "agentic_index", "arena", "category", "elo", "win_rate", "benchmark_type",
  "accuracy", "accuracy_stddev", "total_tasks", "last_run_timestamp"
];
const ERROR_CLASSES = new Set(["rejected", "rate_limited", "unexpected", "unavailable"]);
const scalar = value => value === null || typeof value === "string" || typeof value === "number" && Number.isFinite(value);
function pick(value, fields) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(fields.filter(field => Object.hasOwn(value, field) && scalar(value[field]))
    .map(field => [field, value[field]]));
}
function normalizeRows(rows, key) {
  return redact(rows.filter(row => row && typeof row === "object" && !Array.isArray(row))
    .slice(0, MAX_ROWS).map(row => pick(row, ROW_FIELDS)), key);
}
export function openRouterBenchmarkPaths(homeDir) {
  const snapshot = join(harnessHomePaths(homeDir).root, "openrouter-benchmarks.json");
  return { snapshot, lock: snapshot + ".lock" };
}
const within = (iso, ms) => {
  const elapsed = Date.now() - Date.parse(iso);
  return elapsed >= 0 && elapsed < ms;
};
async function readCache(homeDir, key, deps) {
  try {
    const doc = JSON.parse(await (deps.readFile ?? readFile)(openRouterBenchmarkPaths(homeDir).snapshot, "utf8"));
    const snapshot = Array.isArray(doc?.rows) && typeof doc.fetchedAt === "string"
      ? { fetchedAt: doc.fetchedAt, rows: normalizeRows(doc.rows, key), meta: redact(pick(doc.meta, ["as_of", "citation"]), key) } : null;
    const attempt = typeof doc?.lastAttemptAt === "string" && Number.isFinite(Date.parse(doc.lastAttemptAt))
      ? { at: doc.lastAttemptAt, error: ERROR_CLASSES.has(doc.lastError) ? doc.lastError : "unavailable" } : null;
    return { snapshot, attempt };
  } catch { return { snapshot: null, attempt: null }; }
}
async function writeCache(homeDir, doc, deps) {
  const path = openRouterBenchmarkPaths(homeDir).snapshot;
  await (deps.mkdir ?? mkdir)(dirname(path), { recursive: true });
  await (deps.writeAtomicJson ?? writeAtomicJson)(path, doc);
}
function cached(snapshot, error, status = "unknown") {
  return {
    status: snapshot ? "cached" : status, source: SOURCE,
    fetchedAt: snapshot?.fetchedAt ?? null,
    rows: snapshot?.rows ?? [], meta: snapshot?.meta ?? {}, error
  };
}
// Exclusive admission with bounded stale-lock takeover. Failure to acquire a
// lock never permits an unbudgeted request. The token contains no credential.
async function acquireLock(homeDir, timeoutMs, deps) {
  const path = openRouterBenchmarkPaths(homeDir).lock;
  try { await (deps.mkdir ?? mkdir)(dirname(path), { recursive: true }); } catch { return null; }
  const token = randomUUID();
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const handle = await open(path, "wx", 0o600);
      try { await handle.writeFile(JSON.stringify({ token, pid: process.pid, at: new Date().toISOString() })); }
      catch { await unlink(path).catch(() => {}); return null; }
      finally { await handle.close(); }
      return { release: async () => {
        try { if (JSON.parse(await readFile(path, "utf8")).token === token) await unlink(path); } catch { /* Already released. */ }
      } };
    } catch (error) {
      if (error?.code !== "EEXIST") return null;
      let age;
      try { age = Date.now() - (await stat(path)).mtimeMs; } catch { continue; }
      if (age > -5000 && age < Math.max(LOCK_STALE_MS, timeoutMs * 2)) return null;
      const stale = path + ".stale-" + token;
      try { await rename(path, stale); await unlink(stale).catch(() => {}); } catch { /* Another taker won. */ }
    }
  }
  return null;
}
async function readBoundedResponse(response) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > MAX_BODY_BYTES) throw new Error("Benchmark response exceeds size limit.");
    chunks.push(bytes);
  }
  return JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
}
async function refresh({ homeDir, key, fetchImpl, timeoutMs, deps }) {
  const state = await readCache(homeDir, key, deps);
  const gated = current => {
    if (current.snapshot && within(current.snapshot.fetchedAt, SNAPSHOT_FRESH_MS)) return cached(current.snapshot, null);
    if (current.attempt && within(current.attempt.at, FAILED_ATTEMPT_PAUSE_MS)) return cached(current.snapshot, current.attempt.error);
    return null;
  };
  const early = gated(state);
  if (early) return early;
  const lock = await acquireLock(homeDir, timeoutMs, deps);
  if (!lock) return cached(state.snapshot, "refresh_in_progress");
  let timer;
  let lockedState = state;
  try {
    lockedState = await readCache(homeDir, key, deps);
    const settled = gated(lockedState);
    if (settled) return settled;
    const controller = new AbortController();
    timer = setTimeout(() => controller.abort(), timeoutMs);
    let error = "unavailable";
    let payload;
    try {
      const response = await fetchImpl(OPENROUTER_BENCHMARKS_URL, {
        method: "GET", headers: { Authorization: `Bearer ${key}` },
        redirect: "manual", signal: controller.signal
      });
      const status = response?.status;
      if (response?.type === "opaqueredirect" || status >= 300 && status < 400) error = "unexpected";
      else if (status === 401 || status === 403) error = "rejected";
      else if (status === 429) error = "rate_limited";
      else if (status >= 500) error = "unavailable";
      else if (!response?.ok) error = "unexpected";
      else {
        error = "unexpected";
        payload = await readBoundedResponse(response);
        if (Array.isArray(payload?.data)) error = null;
      }
    } catch { /* Never retain transport error text or reflected response bodies. */ }
    if (error) {
      const latest = (await readCache(homeDir, key, deps)).snapshot ?? lockedState.snapshot;
      await writeCache(homeDir, { ...(latest ?? {}), lastAttemptAt: new Date().toISOString(), lastError: error }, deps).catch(() => {});
      return cached(latest, error);
    }
    const snapshot = {
      fetchedAt: new Date().toISOString(), rows: normalizeRows(payload.data, key),
      meta: redact(pick(payload.meta, ["as_of", "citation"]), key)
    };
    await writeCache(homeDir, snapshot, deps).catch(() => {});
    return { status: "live", source: SOURCE, ...snapshot, error: null };
  } finally {
    clearTimeout(timer);
    await lock.release();
  }
}

/** Returns { status, source, fetchedAt, rows, meta, error }; never returns a key. */
export async function readOpenRouterBenchmarks({
  homeDir, env = process.env, fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS, cacheOnly = false, ...deps
} = {}) {
  const { key } = await resolveOpenRouterKey({ homeDir, env, ...deps });
  // These paths are deliberately outside admission: no mkdir, lock, or write.
  if (cacheOnly || !key) {
    const { snapshot } = await readCache(homeDir, key, deps);
    return cached(snapshot, !key ? "no_key" : "cache_only", !key ? "no_key" : "unknown");
  }
  const identity = openRouterBenchmarkPaths(homeDir).snapshot;
  if (inFlight.has(identity)) return inFlight.get(identity);
  const promise = refresh({ homeDir, key, fetchImpl, timeoutMs, deps });
  inFlight.set(identity, promise);
  try { return await promise; } finally { if (inFlight.get(identity) === promise) inFlight.delete(identity); }
}
