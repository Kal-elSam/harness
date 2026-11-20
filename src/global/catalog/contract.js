// kairo.catalog-snapshot/v1: provider-agnostic model catalog snapshot.
//
// A snapshot says WHICH model ids exist and HOW we know. It deliberately holds
// no qualification (that is the evidence store's job) and never promotes a
// discovered id into a team: existence and access are separate fields and the
// read-only `discoveryState` view is derived from them, never stored.
//
//   existence  hint | documented | observed
//     hint        id derived from a public benchmark/listing source; unconfirmed
//     documented  id from a static documented list
//     observed    id seen in a real run (stream init, modelUsage, ledger row)
//   access     unverified | allowed | denied | probe_timeout | stale
//     Defined here on purpose: the entitlement store's own states are mapped
//     onto this enum at integration time, not imported.
//
// `launchable` is derived, never trusted from input: false for a hint, true
// only when access is `allowed` on a documented or observed id.
//
// `evidenceRefs` are pointers {source, slug, fetchedAt} only: never benchmark
// numbers, account emails or secrets. Every free-text field passes `safeText`.
import { createHash } from "node:crypto";

export const CATALOG_SNAPSHOT_SCHEMA = "kairo.catalog-snapshot/v1";
export const MAX_SNAPSHOT_BYTES = 256 * 1024;

export const EXISTENCE = Object.freeze({ HINT: "hint", DOCUMENTED: "documented", OBSERVED: "observed" });
export const ACCESS = Object.freeze({
  UNVERIFIED: "unverified", ALLOWED: "allowed", DENIED: "denied", PROBE_TIMEOUT: "probe_timeout", STALE: "stale"
});
export const DISCOVERY_STATE = Object.freeze({
  DISCOVERED: "discovered", LISTED: "listed", ACCESS_VERIFIED: "access_verified",
  ACCESS_DENIED: "access_denied", PROBE_TIMEOUT: "probe_timeout", STALE: "stale"
});
// Class of a hint entry, relative to the newest documented generation of its
// family (hint-policy.js owns the rule). Stored on hint entries as a record;
// readers recompute it. `uncertain` is never stored on a model entry: such
// hints are kept as `rejectedHints` records on the snapshot instead.
export const HINT_CLASS = Object.freeze({ CURRENT: "current", LEGACY: "legacy", UNCERTAIN: "uncertain" });
const STORED_HINT_CLASSES = new Set([HINT_CLASS.CURRENT, HINT_CLASS.LEGACY]);

// A model whose probe may bill credits or is frontier-priced: the catalog never
// probes it; only an explicit owner consent may.
export const PROBE_POLICY = Object.freeze({ OWNER_CONSENT: "owner_consent" });

// Evidence source identifiers shared by adapters, merge and TTL.
export const EVIDENCE_SOURCE = Object.freeze({
  ARTIFICIAL_ANALYSIS: "artificial-analysis",
  OPENROUTER: "openrouter",
  DOCUMENTED: "documented",
  STREAM_INIT: "stream_init",
  MODEL_USAGE: "modelUsage",
  ENTITLEMENT: "entitlement"
});

// Three notions kept apart. A run the host reports is a CLIENT OBSERVATION
// (stated by the Claude Code process itself). A PROVIDER ATTESTATION would be an
// independent server statement: none exists today, so `attestation` is always
// "none". PROBE-CONFIRMED access comes only from the entitlement map (probe
// results bound to subscription type and account fingerprint).
export const OBSERVATION_SOURCE = Object.freeze({ CLIENT: "client" });
export const ATTESTATION = Object.freeze({ NONE: "none" });
export const OBSERVATION_GRANT = Object.freeze({ OBSERVED_VERIFIED: "observed_verified", NONE: "none" });
// Why an observation did not grant access. Codes only, never free text.
export const OBSERVATION_REASON = Object.freeze({
  ALIAS_REQUESTED: "alias_requested",
  ACCOUNT_UNBOUND: "account_unbound",
  ACCOUNT_MISMATCH: "account_mismatch",
  IDENTITY_UNCONFIRMED: "identity_unconfirmed",
  PROVENANCE_MISSING: "provenance_missing",
  STALE: "stale",
  OWNER_CONSENT: "owner_consent",
  ACCESS_MAP_WINS: "access_map_wins"
});
// Same word as the strict multi-source identity vocabulary of
// intelligence/role-aptitude-evidence.js (IDENTITY_REASONS); a test pins them equal.
export const IDENTITY_CONSISTENT = "client_reported_consistent";
const OBSERVATION_REASON_VALUES = new Set(Object.values(OBSERVATION_REASON));
const RUN_EVIDENCE_SOURCES = new Set([EVIDENCE_SOURCE.STREAM_INIT, EVIDENCE_SOURCE.MODEL_USAGE]);
const FINGERPRINT = /^[a-f0-9]{32}$/;
const IDENTITY_STATUS = /^[a-z][a-z_]{0,47}$/;

const EXISTENCE_VALUES = new Set(Object.values(EXISTENCE));
const ACCESS_VALUES = new Set(Object.values(ACCESS));
const MAX_TEXT = 200;
const MAX_MODELS = 2000;
const MAX_REJECTED_HINTS = 200;
const REJECTION_REASON = /^[a-z][a-z_]{0,47}$/;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/;
const SECRET = /\b(?:sk|pk|key|tok|token|secret|api)[-_][A-Za-z0-9_-]{12,}|\bBearer\s+\S+/i;
const SAFE_ID = /^[a-z0-9][a-z0-9._:-]{0,127}$/;
const SAFE_NAME = /^[a-z0-9][a-z0-9._-]{0,31}$/;

/** A bounded printable string with no email or secret-looking content, else null. */
export function safeText(value, max = MAX_TEXT) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text || text.length > max || /[\u0000-\u001f\u007f]/.test(text)) return null;
  if (EMAIL.test(text) || SECRET.test(text)) return null;
  return text;
}

export function safeId(value) {
  const text = safeText(value, 128);
  return text && SAFE_ID.test(text.toLowerCase()) && text === text.toLowerCase() ? text : null;
}

/** Provider/adapter style names: short, lowercase, path-safe. */
export function safeName(value) {
  return typeof value === "string" && SAFE_NAME.test(value) ? value : null;
}

export function safeIso(value) {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) return null;
  return value;
}

export function normalizeEvidenceRef(ref) {
  if (!ref || typeof ref !== "object") return null;
  const source = safeText(ref.source, 64);
  const slug = safeText(ref.slug, 160);
  if (!source || !slug) return null;
  const out = { source, slug, fetchedAt: safeIso(ref.fetchedAt) };
  // Provenance of a host-observed run, additive and only on run sources. Absent
  // keys stay absent so refs written before these fields existed are unchanged.
  if (RUN_EVIDENCE_SOURCES.has(source)) {
    const runRef = safeText(ref.runRef, 128);
    const requestedId = safeText(ref.requestedId, 128);
    const subscriptionType = safeText(ref.subscriptionType, 32);
    if (runRef) out.runRef = runRef;
    if (requestedId) out.requestedId = requestedId;
    if (typeof ref.accountFingerprint === "string" && FINGERPRINT.test(ref.accountFingerprint)) out.accountFingerprint = ref.accountFingerprint;
    if (subscriptionType) out.subscriptionType = subscriptionType;
    if (typeof ref.identityStatus === "string" && IDENTITY_STATUS.test(ref.identityStatus)) out.identityStatus = ref.identityStatus;
    // Set by the merge: false when the observation did not grant access.
    if (typeof ref.verified === "boolean") out.verified = ref.verified;
  }
  return out;
}

function normalizeObservation(raw) {
  if (!raw || typeof raw !== "object" || raw.source !== OBSERVATION_SOURCE.CLIENT) return undefined;
  const grant = raw.grant === OBSERVATION_GRANT.OBSERVED_VERIFIED ? OBSERVATION_GRANT.OBSERVED_VERIFIED : OBSERVATION_GRANT.NONE;
  const out = { source: OBSERVATION_SOURCE.CLIENT, attestation: ATTESTATION.NONE, grant };
  const reasons = [...new Set((Array.isArray(raw.reasons) ? raw.reasons : []).filter((r) => OBSERVATION_REASON_VALUES.has(r)))].sort();
  if (grant === OBSERVATION_GRANT.NONE) out.reasons = reasons;
  return out;
}

function normalizeRefs(refs) {
  const byKey = new Map();
  for (const raw of Array.isArray(refs) ? refs : []) {
    const ref = normalizeEvidenceRef(raw);
    if (!ref) continue;
    const key = `${ref.source}\u0000${ref.slug}`;
    const known = byKey.get(key);
    if (!known || Date.parse(ref.fetchedAt ?? "") > Date.parse(known.fetchedAt ?? "")) byKey.set(key, ref);
  }
  return [...byKey.values()].sort((a, b) => a.source.localeCompare(b.source) || a.slug.localeCompare(b.slug));
}

function normalizeCapabilities(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out = {};
  for (const key of Object.keys(raw).sort()) {
    const name = safeText(key, 64);
    if (!name) continue;
    const value = raw[key];
    if (typeof value === "boolean") out[name] = value;
    else if (typeof value === "string") {
      const text = safeText(value, 64);
      if (text) out[name] = text;
    } else if (Array.isArray(value)) {
      const list = value.map((item) => safeText(item, 64)).filter(Boolean);
      if (list.length === value.length) out[name] = list;
    }
  }
  return Object.keys(out).length ? out : undefined;
}

/** True only for a documented or observed id whose access is proven. Hints never launch. */
export function isLaunchable({ existence, access }) {
  return existence !== EXISTENCE.HINT && access === ACCESS.ALLOWED;
}

/** Read-only view of the two stored fields; never persisted. */
export function discoveryState({ existence, access }) {
  if (access === ACCESS.ALLOWED) return DISCOVERY_STATE.ACCESS_VERIFIED;
  if (access === ACCESS.DENIED) return DISCOVERY_STATE.ACCESS_DENIED;
  if (access === ACCESS.PROBE_TIMEOUT) return DISCOVERY_STATE.PROBE_TIMEOUT;
  if (access === ACCESS.STALE) return DISCOVERY_STATE.STALE;
  return existence === EXISTENCE.HINT ? DISCOVERY_STATE.DISCOVERED : DISCOVERY_STATE.LISTED;
}

export function normalizeModelEntry(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = safeId(raw.id);
  if (!id) return null;
  const existence = EXISTENCE_VALUES.has(raw.existence) ? raw.existence : EXISTENCE.HINT;
  const access = ACCESS_VALUES.has(raw.access) ? raw.access : ACCESS.UNVERIFIED;
  const aliases = [...new Set((Array.isArray(raw.aliases) ? raw.aliases : []).map((a) => safeText(a, 128)).filter(Boolean))].sort();
  const entry = {
    id,
    family: safeText(raw.family, 32)?.toLowerCase() ?? null,
    generation: typeof raw.generation === "number" && Number.isFinite(raw.generation) ? raw.generation : null,
    aliases,
    existence,
    access,
    evidenceRefs: normalizeRefs(raw.evidenceRefs),
    launchable: isLaunchable({ existence, access })
  };
  const displayName = safeText(raw.displayName, 120);
  if (displayName) entry.displayName = displayName;
  const capabilities = normalizeCapabilities(raw.capabilities);
  if (capabilities) entry.capabilities = capabilities;
  if (raw.idDerived === true) entry.idDerived = true;
  if (existence === EXISTENCE.HINT && STORED_HINT_CLASSES.has(raw.hintClass)) entry.hintClass = raw.hintClass;
  if (raw.probePolicy === PROBE_POLICY.OWNER_CONSENT) entry.probePolicy = PROBE_POLICY.OWNER_CONSENT;
  const observation = normalizeObservation(raw.observation);
  if (observation) entry.observation = observation;
  return entry;
}

/** Stable JSON: object keys sorted, arrays kept in order. */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().filter((k) => value[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function withoutTimestamps(entry) {
  return { ...entry, evidenceRefs: entry.evidenceRefs.map(({ source, slug }) => ({ source, slug })) };
}

/** sha256 of the canonical JSON of the models sorted by id, timestamps excluded. */
export function computeDigest(models) {
  const sorted = [...models].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).map(withoutTimestamps);
  return createHash("sha256").update(canonicalJson(sorted)).digest("hex");
}

function normalizeModels(models) {
  if (!Array.isArray(models) || models.length > MAX_MODELS) return null;
  const byId = new Map();
  for (const raw of models) {
    const entry = normalizeModelEntry(raw);
    if (entry && !byId.has(entry.id)) byId.set(entry.id, entry);
  }
  return [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * Hint slugs that did not become a candidate: {source, slug, fetchedAt, reason}.
 * Records only (never a model id): bounded, unique per source+slug, sorted.
 */
export function normalizeRejectedHints(raw) {
  const byKey = new Map();
  for (const item of Array.isArray(raw) ? raw : []) {
    if (!item || typeof item !== "object") continue;
    const source = safeText(item.source, 64);
    const slug = safeText(item.slug, 160);
    const reason = typeof item.reason === "string" && REJECTION_REASON.test(item.reason) ? item.reason : null;
    if (!source || !slug || !reason) continue;
    const key = `${source}\u0000${slug}`;
    if (!byKey.has(key)) byKey.set(key, { source, slug, fetchedAt: safeIso(item.fetchedAt), reason });
  }
  return [...byKey.values()].sort((a, b) => a.source.localeCompare(b.source) || a.slug.localeCompare(b.slug)).slice(0, MAX_REJECTED_HINTS);
}

function normalizeVersion(value) {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return safeText(value, 64);
}

/**
 * Validates and canonicalizes a snapshot. Returns null for anything that is not
 * a well-formed v1 snapshot, including one whose stored digest does not match
 * its models (a hand-edited or corrupt file).
 */
export function normalizeSnapshot(raw, { verifyDigest = true } = {}) {
  if (!raw || typeof raw !== "object" || raw.schema !== CATALOG_SNAPSHOT_SCHEMA) return null;
  const provider = safeName(raw.provider);
  const adapter = safeName(raw.adapter);
  const sourceId = safeName(raw.sourceId);
  const fetchedAt = safeIso(raw.fetchedAt);
  const adapterVersion = normalizeVersion(raw.adapterVersion);
  const models = normalizeModels(raw.models);
  if (!provider || !adapter || !sourceId || !fetchedAt || !adapterVersion || !models) return null;
  const digest = computeDigest(models);
  if (verifyDigest && raw.digest !== digest) return null;
  const snapshot = { schema: CATALOG_SNAPSHOT_SCHEMA, provider, adapter, sourceId, fetchedAt, adapterVersion };
  const cliVersion = normalizeVersion(raw.cliVersion);
  if (cliVersion) snapshot.cliVersion = cliVersion;
  // Additive and optional: absent on every snapshot written before it existed, and
  // outside the digest (the digest covers models only).
  const rejectedHints = normalizeRejectedHints(raw.rejectedHints);
  return { ...snapshot, digest, models, ...(rejectedHints.length ? { rejectedHints } : {}) };
}

/** Builds a snapshot from adapter output; throws on an invalid envelope. */
export function buildSnapshot(input) {
  const snapshot = normalizeSnapshot({ ...input, schema: CATALOG_SNAPSHOT_SCHEMA }, { verifyDigest: false });
  if (!snapshot) throw new TypeError("invalid catalog snapshot input");
  return snapshot;
}
