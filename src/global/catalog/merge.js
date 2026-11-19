// Merges the per-source entries into one catalog and builds the read view.
//
// Existence precedence is observed > documented > hint. Access is NOT derived
// from existence: it comes from an injected access map (already expressed in the
// catalog's own access enum) or from a real run that reported the id. States stay
// separate. A hint is a pointer from a public listing: it never gains access, so
// a hint-only id stays `unverified` whatever the access map says (an id earns
// access only once it is documented or observed).
import {
  ACCESS, EVIDENCE_SOURCE, EXISTENCE, HINT_CLASS, discoveryState, normalizeModelEntry, safeIso
} from "./contract.js";
import { classifyHints, probePolicyForId } from "./hint-policy.js";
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
    // A frontier family keeps owner_consent even when its entry carried none.
    probePolicy: first((e) => e.probePolicy) ?? probePolicyForId(ordered[0].id).probePolicy
  };
  if (!Object.keys(merged.capabilities).length) delete merged.capabilities;
  return merged;
}

function resolveAccess(merged, accessMap) {
  if (merged.existence === EXISTENCE.HINT) return { access: ACCESS.UNVERIFIED, ref: null };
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
  const staged = [];
  for (const entries of groups.values()) {
    const merged = mergeGroup(entries);
    const { access, ref } = resolveAccess(merged, accessMap);
    const entry = normalizeModelEntry({ ...merged, access, evidenceRefs: ref ? [...merged.evidenceRefs, ref] : merged.evidenceRefs });
    if (entry) staged.push(entry);
  }
  // Hint class is relative to the documented models of this same merge. A hint
  // whose id is not well-formed is not kept: the adapter records it instead.
  const classes = classifyHints(staged);
  const out = [];
  for (const entry of staged) {
    if (entry.existence !== EXISTENCE.HINT) { out.push(applyEntryTtl(entry, nowMs)); continue; }
    const hintClass = classes.get(entry.id);
    if (hintClass === HINT_CLASS.UNCERTAIN) continue;
    out.push(applyEntryTtl({ ...entry, hintClass }, nowMs));
  }
  return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function viewEntry(entry) {
  // A hint-only id never reads as verified, even in a snapshot written with proven access.
  const access = entry.existence === EXISTENCE.HINT && entry.access === ACCESS.ALLOWED ? ACCESS.UNVERIFIED : entry.access;
  const view = {
    id: entry.id, displayName: entry.displayName ?? entry.id, family: entry.family, generation: entry.generation,
    aliases: entry.aliases, existence: entry.existence, access,
    discoveryState: discoveryState({ existence: entry.existence, access }), launchable: entry.launchable
  };
  if (entry.idDerived) view.idDerived = true;
  const probePolicy = entry.probePolicy ?? probePolicyForId(entry.id).probePolicy;
  if (probePolicy) view.probePolicy = probePolicy;
  return view;
}

// Records for hints that are not candidates: stored rejections plus any hint-only
// entry of an older snapshot whose id is malformed (one record per evidence slug).
function uncertainRecords(uncertainEntries, rejectedHints) {
  const byKey = new Map();
  for (const record of rejectedHints) byKey.set(`${record.source}\u0000${record.slug}`, record);
  for (const entry of uncertainEntries) {
    for (const ref of entry.evidenceRefs) {
      const key = `${ref.source}\u0000${ref.slug}`;
      if (!byKey.has(key)) byKey.set(key, { source: ref.source, slug: ref.slug, fetchedAt: ref.fetchedAt, reason: "malformed_id" });
    }
  }
  return [...byKey.values()].sort((a, b) => a.source.localeCompare(b.source) || a.slug.localeCompare(b.slug));
}

/**
 * The merged read view, four groups kept apart:
 *   models      documented and observed ids only (the legacy inventory: unverified
 *               ids are listed, never silently available);
 *   hints       {current, legacy, uncertain}. `current` hints are at or above the
 *               newest documented generation of their family, `legacy` hints are
 *               older generations (valid, kept as history), `uncertain` holds
 *               records {source, slug, fetchedAt, reason} that are never candidates;
 *   candidates  current + legacy hint entries, kept for older readers. A hint never
 *               grants access, aptitude or launchability.
 * The class is recomputed here from the model set, so a snapshot written before
 * `hintClass` existed reads the same way as a new one.
 */
export function buildCatalogView(models, { nowMs = Date.now(), rejectedHints = [] } = {}) {
  const live = applyTtl(models, nowMs);
  const classes = classifyHints(live);
  const hintEntries = live.filter((m) => m.existence === EXISTENCE.HINT);
  const ofClass = (hintClass) => hintEntries.filter((m) => classes.get(m.id) === hintClass);
  const withClass = (hintClass) => ofClass(hintClass).map((entry) => ({ ...viewEntry(entry), hintClass }));
  const current = withClass(HINT_CLASS.CURRENT);
  const legacy = withClass(HINT_CLASS.LEGACY);
  return {
    status: "merged",
    source: "kairo catalog (documented + observed + hint candidates)",
    models: live.filter((m) => m.existence !== EXISTENCE.HINT).map(viewEntry),
    candidates: [...current, ...legacy].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    hints: { current, legacy, uncertain: uncertainRecords(ofClass(HINT_CLASS.UNCERTAIN), rejectedHints) },
    error: null
  };
}
