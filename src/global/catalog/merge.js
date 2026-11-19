// Merges the per-source entries into one catalog and builds the read view.
//
// Existence precedence is observed > documented > hint. Access is NOT derived
// from existence: it comes from an injected access map (already expressed in the
// catalog's own access enum) or from a real run that reported the id. States stay
// separate; a hint with proven access is still not launchable (contract.js).
import {
  ACCESS, EVIDENCE_SOURCE, EXISTENCE, discoveryState, normalizeModelEntry, safeIso
} from "./contract.js";
import { applyEntryTtl, applyTtl } from "./ttl.js";

const RANK = { [EXISTENCE.HINT]: 1, [EXISTENCE.DOCUMENTED]: 2, [EXISTENCE.OBSERVED]: 3 };
// Precedence for descriptive fields (name, family, generation).
const FIELD_ORDER = [EXISTENCE.OBSERVED, EXISTENCE.DOCUMENTED, EXISTENCE.HINT];
const RUN_SOURCES = new Set([EVIDENCE_SOURCE.STREAM_INIT, EVIDENCE_SOURCE.MODEL_USAGE]);
const ACCESS_VALUES = new Set(Object.values(ACCESS));

const timeOf = (iso) => { const t = Date.parse(iso ?? ""); return Number.isFinite(t) ? t : null; };

function mergeGroup(entries) {
  const ordered = [...entries].sort((a, b) => FIELD_ORDER.indexOf(a.existence) - FIELD_ORDER.indexOf(b.existence));
  const first = (pick) => { for (const entry of ordered) { const v = pick(entry); if (v != null) return v; } return null; };
  const merged = {
    id: ordered[0].id,
    displayName: first((e) => e.displayName),
    family: first((e) => e.family),
    generation: first((e) => e.generation),
    existence: ordered[0].existence,
    aliases: ordered.flatMap((e) => e.aliases ?? []),
    evidenceRefs: ordered.flatMap((e) => e.evidenceRefs ?? []),
    capabilities: Object.assign({}, ...[...ordered].reverse().map((e) => e.capabilities ?? {})),
    idDerived: ordered.every((e) => e.idDerived === true),
    probePolicy: first((e) => e.probePolicy)
  };
  if (!Object.keys(merged.capabilities).length) delete merged.capabilities;
  return merged;
}

function resolveAccess(merged, accessMap) {
  const mapped = accessMap?.[merged.id];
  const map = mapped && ACCESS_VALUES.has(mapped.access) ? { access: mapped.access, at: timeOf(mapped.fetchedAt), fetchedAt: safeIso(mapped.fetchedAt) } : null;
  let run = null;
  for (const ref of merged.evidenceRefs) {
    const at = RUN_SOURCES.has(ref.source) ? timeOf(ref.fetchedAt) : null;
    if (at !== null && (run === null || at > run)) run = at;
  }
  // A dated real run newer than the dated map entry wins; an undated map entry is the explicit statement.
  if (run !== null && (!map || (map.at !== null && run > map.at))) return { access: ACCESS.ALLOWED, ref: null };
  if (map && map.access !== ACCESS.UNVERIFIED) {
    return { access: map.access, ref: { source: EVIDENCE_SOURCE.ENTITLEMENT, slug: merged.id, fetchedAt: map.fetchedAt } };
  }
  return { access: ACCESS.UNVERIFIED, ref: null };
}

/** Observed existence never expires, so previous observed ids are carried forward with their run evidence only. */
function carriedObserved(previous) {
  return (previous?.models ?? []).filter((m) => m.existence === EXISTENCE.OBSERVED).map((m) => ({
    ...m, evidenceRefs: m.evidenceRefs.filter((ref) => RUN_SOURCES.has(ref.source))
  }));
}

/**
 * @param {object} input
 * @param {Array} [input.hint] @param {Array} [input.documented] @param {Array} [input.observed]
 * @param {object|null} [input.previous] previous snapshot (observed ids carry over)
 * @param {Record<string,{access:string,fetchedAt:string|null}>} [input.accessMap]
 * @param {number} [input.nowMs]
 * @returns {Array} normalized model entries sorted by id, TTL applied
 */
export function mergeCatalogSources({ hint = [], documented = [], observed = [], previous = null, accessMap = {}, nowMs = Date.now() } = {}) {
  const groups = new Map();
  for (const entry of [...hint, ...documented, ...observed, ...carriedObserved(previous)]) {
    const normalized = normalizeModelEntry(entry);
    if (!normalized) continue;
    if (!groups.has(normalized.id)) groups.set(normalized.id, []);
    groups.get(normalized.id).push(normalized);
  }
  const out = [];
  for (const entries of groups.values()) {
    const merged = mergeGroup(entries);
    const { access, ref } = resolveAccess(merged, accessMap);
    const entry = normalizeModelEntry({ ...merged, access, evidenceRefs: ref ? [...merged.evidenceRefs, ref] : merged.evidenceRefs });
    if (entry) out.push(applyEntryTtl(entry, nowMs));
  }
  return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function viewEntry(entry) {
  const view = {
    id: entry.id, displayName: entry.displayName ?? entry.id, family: entry.family, generation: entry.generation,
    aliases: entry.aliases, existence: entry.existence, access: entry.access,
    discoveryState: discoveryState(entry), launchable: entry.launchable
  };
  if (entry.idDerived) view.idDerived = true;
  if (entry.probePolicy) view.probePolicy = entry.probePolicy;
  return view;
}

/**
 * The merged read view. `models` holds documented and observed ids only (the
 * legacy inventory: unverified ids are listed, never silently available);
 * `candidates` holds hint-only ids in a separate field so a consumer of the
 * model list can never launch or show a hint-only id by accident.
 */
export function buildCatalogView(models, { nowMs = Date.now() } = {}) {
  const live = applyTtl(models, nowMs);
  return {
    status: "merged",
    source: "kairo catalog (documented + observed + hint candidates)",
    models: live.filter((m) => m.existence !== EXISTENCE.HINT).map(viewEntry),
    candidates: live.filter((m) => m.existence === EXISTENCE.HINT).map(viewEntry),
    error: null
  };
}
