// Merges the per-source entries into one catalog and builds the read view.
//
// Existence precedence is observed > documented > hint. Access is NOT derived
// from existence: it comes from an injected access map (already expressed in the
// catalog's own access enum) or from a verified host observation (see
// judgeObservation: explicit id, account binding, consistent client-reported
// identity, provenance, freshness; never an owner_consent family). Any other
// observation is kept as non-granting evidence with reason codes. States stay
// separate. A hint is a pointer from a public listing: it never gains access, so
// a hint-only id stays `unverified` whatever the access map says (an id earns
// access only once it is documented or observed).
import {
  ACCESS, ATTESTATION, EVIDENCE_SOURCE, EXISTENCE, HINT_CLASS, IDENTITY_CONSISTENT, OBSERVATION_GRANT, OBSERVATION_REASON,
  OBSERVATION_SOURCE, PROBE_POLICY, discoveryState, normalizeModelEntry, safeIso
} from "./contract.js";
import { classifyHints, probePolicyForId } from "./hint-policy.js";
import { ACCESS_ALLOWED_TTL_MS, applyEntryTtl, applyTtl } from "./ttl.js";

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
    probePolicy: first((e) => e.probePolicy) ?? probePolicyForId(ordered[0].id, first((e) => e.family)).probePolicy
  };
  if (!Object.keys(merged.capabilities).length) delete merged.capabilities;
  return merged;
}

const FULL_CLAUDE_ID = /^claude-[a-z0-9.-]+$/;
// An observation dated ahead of the merge clock is accepted only within this clock-skew tolerance (core and host run on one machine).
export const OBSERVED_AT_FUTURE_TOLERANCE_MS = 60 * 1000;
// An id that is itself a marker (`-latest`) is not an explicit full model id.
const ALIAS_MARKER_ID = /-latest$/;
// A map entry in one of these states always wins over an observation.
const MAP_ALWAYS_WINS = new Set([ACCESS.DENIED, ACCESS.PROBE_TIMEOUT]);

/**
 * Judges the host observation of one id. A run counts as access only when ALL hold:
 *   alias       the requested id is the explicit full id, not an alias or marker;
 *   account     the refs carry the accountFingerprint and subscriptionType equal to
 *               the account in use (`accountBinding`, the entitlement store's);
 *   identity    stream_init and modelUsage refs of the same run both carry the
 *               strict client-reported consistent status (init, assistant message
 *               and result modelUsage agree). Still client-reported: attestation
 *               stays "none", there is no provider attestation;
 *   provenance  runRef and observedAt present;
 *   freshness   observedAt within the access TTL (the entitlement store's 7 days);
 *   consent     the family is not owner_consent (Fable): never granted here.
 * @returns {{reasons: string[], at: number|null}|null} null when there is no run ref
 */
function judgeObservation(merged, accountBinding, nowMs) {
  // One ref per run source: the newest (a carried-forward ref may sit next to a fresh one).
  const newestOf = (source) => merged.evidenceRefs.filter((ref) => ref.source === source)
    .reduce((best, ref) => (best === null || (timeOf(ref.fetchedAt) ?? -1) > (timeOf(best.fetchedAt) ?? -1) ? ref : best), null);
  const init = newestOf(EVIDENCE_SOURCE.STREAM_INIT);
  const usage = newestOf(EVIDENCE_SOURCE.MODEL_USAGE);
  const refs = [init, usage].filter(Boolean);
  if (refs.length === 0) return null;
  const reasons = new Set();
  if (merged.probePolicy === PROBE_POLICY.OWNER_CONSENT) reasons.add(OBSERVATION_REASON.OWNER_CONSENT);
  // Judged on the merged id itself: an alias or marker id never counts, even when the run requested exactly that id.
  if (!FULL_CLAUDE_ID.test(merged.id) || ALIAS_MARKER_ID.test(merged.id)) reasons.add(OBSERVATION_REASON.ALIAS_REQUESTED);
  if (!init || !usage) reasons.add(OBSERVATION_REASON.IDENTITY_UNCONFIRMED);
  if (init && usage && init.runRef && usage.runRef && init.runRef !== usage.runRef) reasons.add(OBSERVATION_REASON.IDENTITY_UNCONFIRMED);
  const currentFingerprint = accountBinding?.accountFingerprint;
  const currentSubscription = accountBinding?.subscriptionType ?? null;
  for (const ref of refs) {
    if (ref.requestedId == null) reasons.add(OBSERVATION_REASON.IDENTITY_UNCONFIRMED);
    else if (ref.requestedId !== merged.id) {
      reasons.add(!FULL_CLAUDE_ID.test(ref.requestedId) ? OBSERVATION_REASON.ALIAS_REQUESTED : OBSERVATION_REASON.IDENTITY_UNCONFIRMED);
    }
    if (ref.identityStatus === OBSERVATION_REASON.ALIAS_REQUESTED) reasons.add(OBSERVATION_REASON.ALIAS_REQUESTED);
    else if (ref.identityStatus !== IDENTITY_CONSISTENT) reasons.add(OBSERVATION_REASON.IDENTITY_UNCONFIRMED);
    if (!ref.runRef || timeOf(ref.fetchedAt) === null) reasons.add(OBSERVATION_REASON.PROVENANCE_MISSING);
    if (!ref.accountFingerprint || typeof currentFingerprint !== "string" || !currentFingerprint) reasons.add(OBSERVATION_REASON.ACCOUNT_UNBOUND);
    else if (ref.accountFingerprint !== currentFingerprint) reasons.add(OBSERVATION_REASON.ACCOUNT_MISMATCH);
    // A subscription type missing on the run or on the account proves nothing: two nulls are not a match.
    else if (typeof currentSubscription !== "string" || !currentSubscription || typeof ref.subscriptionType !== "string" || !ref.subscriptionType) reasons.add(OBSERVATION_REASON.ACCOUNT_UNBOUND);
    else if (ref.subscriptionType !== currentSubscription) reasons.add(OBSERVATION_REASON.ACCOUNT_MISMATCH);
  }
  const times = refs.map((ref) => timeOf(ref.fetchedAt));
  const dated = times.every((t) => t !== null);
  // The older of the run refs bounds both freshness and the comparison with the map.
  const at = dated ? Math.min(...times) : null;
  if (at !== null) {
    if (at > nowMs + OBSERVED_AT_FUTURE_TOLERANCE_MS) reasons.add(OBSERVATION_REASON.PROVENANCE_MISSING);
    else if (nowMs - at > ACCESS_ALLOWED_TTL_MS) reasons.add(OBSERVATION_REASON.STALE);
  }
  return { reasons: [...reasons].sort(), at };
}

function resolveAccess(merged, accessMap, { accountBinding, nowMs }) {
  if (merged.existence === EXISTENCE.HINT) return { access: ACCESS.UNVERIFIED, ref: null, observation: null, grants: false };
  const mapped = accessMap?.[merged.id];
  const map = mapped && ACCESS_VALUES.has(mapped.access) ? { access: mapped.access, at: timeOf(mapped.fetchedAt), fetchedAt: safeIso(mapped.fetchedAt) } : null;
  const judged = judgeObservation(merged, accountBinding, nowMs);
  const reasons = judged ? [...judged.reasons] : [];
  let grants = false;
  if (judged && reasons.length === 0) {
    // A denied or probe_timeout map entry wins over any observation; an undated map
    // entry is the explicit statement; otherwise only a strictly newer run overrides.
    const mapWins = map && (MAP_ALWAYS_WINS.has(map.access) || map.at === null || judged.at <= map.at);
    if (mapWins) reasons.push(OBSERVATION_REASON.ACCESS_MAP_WINS);
    else grants = true;
  }
  const observation = judged
    ? { source: OBSERVATION_SOURCE.CLIENT, attestation: ATTESTATION.NONE, grant: grants ? OBSERVATION_GRANT.OBSERVED_VERIFIED : OBSERVATION_GRANT.NONE, reasons }
    : null;
  if (grants) return { access: ACCESS.ALLOWED, ref: null, observation, grants };
  if (map && map.access !== ACCESS.UNVERIFIED) {
    return { access: map.access, ref: { source: EVIDENCE_SOURCE.ENTITLEMENT, slug: merged.id, fetchedAt: map.fetchedAt }, observation, grants };
  }
  return { access: ACCESS.UNVERIFIED, ref: null, observation, grants };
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
 * @param {{accountFingerprint: string, subscriptionType: string|null}|null} [input.accountBinding]
 *        the account in use (the entitlement store's fingerprint and subscription type); without it no observation grants access
 * @param {Record<string,{access:string,fetchedAt:string|null}>} [input.accessMap]
 * @param {number} [input.nowMs]
 * @returns {Array} normalized model entries sorted by id, TTL applied
 */
export function mergeCatalogSources({ hint = [], documented = [], observed = [], previous = null, accessMap = {}, accountBinding = null, nowMs = Date.now() } = {}) {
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
    const { access, ref, observation, grants } = resolveAccess(merged, accessMap, { accountBinding, nowMs });
    // Every run ref is marked with the verdict, so a non-granting observation never dates access (ttl.js).
    const refs = merged.evidenceRefs.map((r) => (RUN_SOURCES.has(r.source) ? { ...r, verified: grants } : r));
    const entry = normalizeModelEntry({ ...merged, access, observation, evidenceRefs: ref ? [...refs, ref] : refs });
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
  if (entry.observation) view.observation = entry.observation;
  const probePolicy = entry.probePolicy ?? probePolicyForId(entry.id, entry.family).probePolicy;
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
