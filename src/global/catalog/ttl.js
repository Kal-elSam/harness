// Freshness rules for catalog entries. Pure: they return a new entry/snapshot
// and are applied at refresh time and again at read time (idempotent); the TTL
// state is never written back on its own.
import { ACCESS, EVIDENCE_SOURCE, EXISTENCE, isLaunchable } from "./contract.js";

const HOUR_MS = 3_600_000;

// How often each hint source is expected to refresh (artificial-analysis-models.js
// SNAPSHOT_FRESH_MS 6h, openrouter-benchmarks.js SNAPSHOT_FRESH_MS 24h). Kept as
// constants so this subsystem imports no fetching module.
export const HINT_FETCH_WINDOW_MS = Object.freeze({
  [EVIDENCE_SOURCE.ARTIFICIAL_ANALYSIS]: 6 * HOUR_MS,
  [EVIDENCE_SOURCE.OPENROUTER]: 24 * HOUR_MS
});
// A hint goes stale at this multiple of its source's fetch window.
export const HINT_STALE_FACTOR = 3;
// `allowed` follows the entitlement store's 7-day TTL
// (observability/claude-entitlement-store.js DEFAULT_ENTITLEMENT_TTL_MS). The
// entitlement code owns the real value; both must stay equal.
export const ACCESS_ALLOWED_TTL_MS = 7 * 24 * HOUR_MS;
// Transient evidence: C0 (claude-entitlement-store.js PROBE_TIMEOUT_TTL_MS) owns
// the real value; both must stay equal. After it, a timeout reads as never tested.
export const PROBE_TIMEOUT_TTL_MS = 30 * 60 * 1000;

// Evidence that proves or disproves access: the entitlement store and real runs.
export const ACCESS_EVIDENCE_SOURCES = Object.freeze(new Set([
  EVIDENCE_SOURCE.ENTITLEMENT, EVIDENCE_SOURCE.STREAM_INIT, EVIDENCE_SOURCE.MODEL_USAGE
]));

function newest(refs, accept) {
  let best = null;
  for (const ref of refs) {
    if (!accept(ref)) continue;
    const at = Date.parse(ref.fetchedAt ?? "");
    if (Number.isFinite(at) && (best === null || at > best)) best = at;
  }
  return best;
}

/**
 * Newest timestamp (ms) of the access evidence, or null when there is none. A run
 * ref the merge marked `verified: false` is a non-granting observation: it never
 * dates (or extends) access.
 */
export function accessEvidenceAt(entry) {
  return newest(entry.evidenceRefs ?? [], (ref) => ACCESS_EVIDENCE_SOURCES.has(ref.source) && ref.verified !== false);
}

function hintIsStale(entry, nowMs) {
  const refs = (entry.evidenceRefs ?? []).filter((ref) => HINT_FETCH_WINDOW_MS[ref.source] && Date.parse(ref.fetchedAt ?? "") >= 0);
  if (refs.length === 0) return false;
  // Any still-fresh hint source keeps the candidate alive.
  return refs.every((ref) => nowMs - Date.parse(ref.fetchedAt) > HINT_STALE_FACTOR * HINT_FETCH_WINDOW_MS[ref.source]);
}

function withAccess(entry, access) {
  return { ...entry, access, launchable: isLaunchable({ existence: entry.existence, access }) };
}

/**
 * Observed existence never expires; observed access can go stale. Documented
 * existence never expires either.
 */
export function applyEntryTtl(entry, nowMs) {
  if (entry.access === ACCESS.UNVERIFIED && entry.existence === EXISTENCE.HINT) {
    return hintIsStale(entry, nowMs) ? withAccess(entry, ACCESS.STALE) : entry;
  }
  if (entry.access === ACCESS.ALLOWED) {
    const at = accessEvidenceAt(entry);
    // No dated proof: fail closed rather than keep a launchable id nobody can date.
    return at === null || nowMs - at > ACCESS_ALLOWED_TTL_MS ? withAccess(entry, ACCESS.STALE) : entry;
  }
  if (entry.access === ACCESS.PROBE_TIMEOUT) {
    const at = accessEvidenceAt(entry);
    return at === null || nowMs - at > PROBE_TIMEOUT_TTL_MS ? withAccess(entry, ACCESS.UNVERIFIED) : entry;
  }
  return entry;
}

export function applyTtl(models, nowMs) {
  return models.map((entry) => applyEntryTtl(entry, nowMs));
}
