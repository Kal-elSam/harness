// Disk cache for Claude per-model entitlement probes. Mirrors the
// artificial-analysis-models.js pattern (read→null on any failure, mkdir +
// writeAtomicJson, fetchedAt / ageLabel) — not usage-store.js, whose
// whitelist is for real billing providers.

import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { harnessHomePaths } from "../paths.js";
import { writeAtomicJson } from "../runtime/write-atomic-json.js";
import { ENTITLEMENT, PROBE_TIMEOUT, TEMPORARY_LIMIT, clampRetryAfterMs } from "./claude-model-entitlement.js";
import { accountEvidenceUsable, computeAccountFingerprint } from "./account-fingerprint.js";

export const DEFAULT_ENTITLEMENT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
// A probe timeout is technical, transient evidence: it only suppresses an
// immediate re-probe. After this window it reads as "never tested" (its history
// stays in `lastProbe`) so a re-probe is permitted again.
export const PROBE_TIMEOUT_TTL_MS = 30 * 60 * 1000;

function ageLabel(fetchedAtIso, nowMs = Date.now()) {
  const fetchedAt = new Date(fetchedAtIso ?? "").getTime();
  if (!Number.isFinite(fetchedAt)) return null;
  const hours = (nowMs - fetchedAt) / 3_600_000;
  if (hours < 1) return "<1h";
  if (hours < 48) return `${Math.round(hours)}h`;
  return `${Math.round(hours / 24)}d`;
}

function isPersistableStatus(status) {
  return status === ENTITLEMENT.ALLOWED || status === ENTITLEMENT.DENIED;
}

// A temporary-limit result (429) is evidence with its own short TTL: stored
// as unverified + limit marker, never as a denial.
function isTemporaryLimit(entry) {
  return entry?.status === ENTITLEMENT.UNVERIFIED && entry?.limit === TEMPORARY_LIMIT;
}

function isProbeTimeoutEntry(entry) {
  return entry?.status === PROBE_TIMEOUT;
}

// A fresh probe result is a timeout only when the real probe says so.
function isProbeTimeoutResult(result) {
  return result?.status === ENTITLEMENT.UNVERIFIED && result?.cause === "timeout";
}

const positiveInt = (value) => (Number.isFinite(value) && value > 0 ? Math.round(value) : null);

// Structured timeout facts only: never the probe's reason, output or prompt.
function timeoutFacts(source) {
  const attempts = positiveInt(source?.attempts);
  const timeoutMs = positiveInt(source?.timeoutMs);
  return { ...(attempts ? { attempts } : {}), ...(timeoutMs ? { timeoutMs } : {}) };
}

const isoString = (value) => typeof value === "string" && Number.isFinite(Date.parse(value));
const strictPositiveInt = (value) => (Number.isInteger(value) && value > 0 ? value : null);

/**
 * The closed `lastProbe` shape: { outcome: "timeout", probedAt, attempts?, timeoutMs? }.
 * Anything else in a stored or merged value (extra keys, wrong types, another
 * outcome) is dropped, so a hand-edited store file never leaks into verify-access.
 * @returns {object|null} a fresh clean object, or null when nothing valid remains
 */
export function sanitizeLastProbe(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (value.outcome !== "timeout" || !isoString(value.probedAt)) return null;
  const attempts = strictPositiveInt(value.attempts);
  const timeoutMs = strictPositiveInt(value.timeoutMs);
  return { outcome: "timeout", probedAt: value.probedAt, ...(attempts ? { attempts } : {}), ...(timeoutMs ? { timeoutMs } : {}) };
}

const lastProbeField = (value) => {
  const clean = sanitizeLastProbe(value);
  return clean ? { lastProbe: clean } : {};
};

/** Copy of `models` where every entry's lastProbe is sanitized (removed when invalid); entries without one stay as they are. */
function withCleanLastProbes(models) {
  if (!models || typeof models !== "object" || Array.isArray(models)) return models;
  const out = Object.getPrototypeOf(models) === null ? Object.create(null) : {};
  for (const [modelId, entry] of Object.entries(models)) {
    if (entry && typeof entry === "object" && Object.hasOwn(entry, "lastProbe")) {
      const { lastProbe, ...rest } = entry;
      const clean = sanitizeLastProbe(lastProbe);
      out[modelId] = clean ? { ...rest, lastProbe: clean } : rest;
    } else out[modelId] = entry;
  }
  return out;
}

function emptyDoc(subscriptionType, fetchedAt = new Date().toISOString(), accountFingerprint = null) {
  return {
    subscriptionType: subscriptionType ?? null,
    accountFingerprint,
    fetchedAt,
    models: Object.create(null)
  };
}

/**
 * @param {string} homeDir
 * @param {object} [deps]
 * @returns {Promise<object|null>}
 */
export async function readClaudeEntitlementCache(homeDir, deps = {}) {
  const read = deps.readFile ?? readFile;
  try {
    const raw = await read(harnessHomePaths(homeDir).claudeEntitlementPath, "utf8");
    const doc = JSON.parse(raw);
    if (!doc || typeof doc !== "object") return null;
    if (typeof doc.fetchedAt !== "string") return null;
    if (!doc.models || typeof doc.models !== "object" || Array.isArray(doc.models)) return null;
    return { ...doc, models: withCleanLastProbes(doc.models) };
  } catch {
    return null;
  }
}

/**
 * @param {string} homeDir
 * @param {object} doc
 * @param {object} [deps]
 */
export async function writeClaudeEntitlementCache(homeDir, doc, deps = {}) {
  const mkdirImpl = deps.mkdir ?? mkdir;
  const writeJson = deps.writeAtomicJson ?? writeAtomicJson;
  const path = harnessHomePaths(homeDir).claudeEntitlementPath;
  await mkdirImpl(dirname(path), { recursive: true });
  await writeJson(path, doc && typeof doc === "object" ? { ...doc, models: withCleanLastProbes(doc.models) } : doc);
}

/**
 * Pure resolver: map catalog ids → live entitlement view from cache.
 * Invalidates the entire cache when subscriptionType differs. When the caller
 * passes `accountIdentifier` (key present, even null/undefined) the cache is
 * also invalidated unless the current account is identifiable and matches the
 * cached `accountFingerprint`. A legacy cache without a fingerprint is
 * unidentifiable and is therefore not reused once identity is supplied.
 *
 * @param {{
 *   cache: object|null,
 *   subscriptionType: string|null,
 *   catalogIds: string[],
 *   now?: number,
 *   ttlMs?: number
 * }} options
 * @returns {Record<string, { status: string, reason: string|null, age: string|null, probedAt: string|null }>}
 */
export function resolveClaudeEntitlements({
  cache,
  subscriptionType,
  catalogIds = [],
  now = Date.now(),
  ttlMs = DEFAULT_ENTITLEMENT_TTL_MS,
  probeTimeoutTtlMs = PROBE_TIMEOUT_TTL_MS,
  ...identity
} = {}) {
  const usable = cache
    && typeof cache === "object"
    && cache.subscriptionType === subscriptionType
    && accountEvidenceUsable(cache, identity)
    && cache.models
    && typeof cache.models === "object"
    ? cache
    : null;

  const resolved = Object.create(null);
  for (const modelId of catalogIds) {
    const entry = usable?.models?.[modelId] ?? null;
    if (isTemporaryLimit(entry)) {
      const probedAtMs = new Date(entry.probedAt ?? "").getTime();
      const retryMs = clampRetryAfterMs((entry.retryAfterMs ?? 0) / 1000);
      if (Number.isFinite(probedAtMs) && now - probedAtMs <= retryMs) {
        resolved[modelId] = {
          status: ENTITLEMENT.UNVERIFIED,
          reason: entry.reason ?? null,
          limit: TEMPORARY_LIMIT,
          retryAfterMs: retryMs,
          age: ageLabel(entry.probedAt, now),
          probedAt: entry.probedAt
        };
        continue;
      }
      resolved[modelId] = {
        status: ENTITLEMENT.UNVERIFIED,
        reason: null,
        age: ageLabel(entry.probedAt, now),
        probedAt: entry.probedAt ?? null
      };
      continue;
    }
    if (isProbeTimeoutEntry(entry)) {
      const probedAtMs = new Date(entry.probedAt ?? "").getTime();
      const probe = { outcome: "timeout", probedAt: entry.probedAt ?? null, ...timeoutFacts(entry) };
      if (Number.isFinite(probedAtMs) && now - probedAtMs <= probeTimeoutTtlMs) {
        // Never access: unverified like a model nobody tested, but with a probe time and the timeout evidence.
        resolved[modelId] = {
          status: ENTITLEMENT.UNVERIFIED,
          reason: null,
          evidenceState: "probe_timeout",
          probe,
          age: ageLabel(entry.probedAt, now),
          probedAt: entry.probedAt
        };
      } else {
        // Past its own TTL: indistinguishable from never tested for gating, history kept.
        resolved[modelId] = {
          status: ENTITLEMENT.UNVERIFIED,
          reason: null,
          evidenceState: "never_tested",
          ...lastProbeField({ outcome: "timeout", probedAt: entry.probedAt, ...timeoutFacts(entry) }),
          age: null,
          probedAt: null
        };
      }
      continue;
    }
    if (!entry || !isPersistableStatus(entry.status)) {
      resolved[modelId] = {
        status: ENTITLEMENT.UNVERIFIED,
        reason: null,
        age: null,
        probedAt: null
      };
      continue;
    }

    const probedAtMs = new Date(entry.probedAt ?? "").getTime();
    if (!Number.isFinite(probedAtMs) || now - probedAtMs > ttlMs) {
      resolved[modelId] = {
        status: ENTITLEMENT.UNVERIFIED,
        reason: null,
        age: ageLabel(entry.probedAt, now),
        probedAt: entry.probedAt ?? null
      };
      continue;
    }

    resolved[modelId] = {
      status: entry.status,
      reason: entry.reason ?? null,
      age: ageLabel(entry.probedAt, now),
      probedAt: entry.probedAt,
      // Additive: a later timeout recorded beside this evidence (it never changed the status).
      ...lastProbeField(entry.lastProbe)
    };
  }
  return resolved;
}

// A timeout never demotes allowed/denied evidence that is still within its TTL:
// it is recorded beside it as `lastProbe`. Anything else (no entry, expired
// evidence, a temporary limit, an older timeout) becomes the timeout entry.
function mergeTimeout(existing, result, probedAt) {
  const facts = timeoutFacts(result);
  const existingMs = new Date(existing?.probedAt ?? "").getTime();
  const keeps = isPersistableStatus(existing?.status)
    && Number.isFinite(existingMs)
    && new Date(probedAt).getTime() - existingMs <= DEFAULT_ENTITLEMENT_TTL_MS;
  if (keeps) {
    const { lastProbe: _previous, ...rest } = existing;
    return { ...rest, ...lastProbeField({ outcome: "timeout", probedAt, ...(facts.attempts ? { attempts: facts.attempts } : {}) }) };
  }
  return { status: PROBE_TIMEOUT, cause: "timeout", ...facts, probedAt };
}

/**
 * Merge fresh probe results into a cache doc. Discards status "unknown"
 * and plain unverified — only allowed/denied evidence, temporary-limit
 * (short-TTL) evidence and probe timeouts (distinct technical status, own TTL)
 * are persisted. Never stores raw account identifiers,
 * only the one-way `accountFingerprint`.
 *
 * @param {object|null} cache
 * @param {{ subscriptionType: string|null, catalogIds?: string[], results: Array<{ modelId: string, status: string, reason?: string|null, probedAt?: string }> }} payload
 */
export function mergeEntitlementResults(cache, { subscriptionType, results = [], ...identity } = {}) {
  const enforcing = Object.hasOwn(identity, "accountIdentifier");
  const fingerprint = enforcing ? computeAccountFingerprint(identity.accountIdentifier) : null;
  const sameAccount = !enforcing || (fingerprint !== null && cache?.accountFingerprint === fingerprint);
  const base = cache
    && typeof cache === "object"
    && cache.subscriptionType === subscriptionType
    && sameAccount
    && cache.models
    && typeof cache.models === "object"
    ? {
      subscriptionType: cache.subscriptionType,
      accountFingerprint: cache.accountFingerprint ?? null,
      fetchedAt: cache.fetchedAt,
      models: { ...withCleanLastProbes(cache.models) }
    }
    : emptyDoc(subscriptionType, undefined, fingerprint);
  if (enforcing) base.accountFingerprint = fingerprint;

  let newestProbedAt = base.fetchedAt;
  for (const result of results) {
    if (!result || typeof result.modelId !== "string") continue;
    if (result.status === "unknown") continue;
    const temporary = isTemporaryLimit(result);
    const timeout = isProbeTimeoutResult(result);
    if (!temporary && !timeout && !isPersistableStatus(result.status)) continue;
    const probedAt = typeof result.probedAt === "string"
      ? result.probedAt
      : new Date().toISOString();
    if (timeout) {
      base.models[result.modelId] = mergeTimeout(base.models[result.modelId], result, probedAt);
      if (!newestProbedAt || probedAt > newestProbedAt) newestProbedAt = probedAt;
      continue;
    }
    base.models[result.modelId] = temporary
      ? {
        status: ENTITLEMENT.UNVERIFIED,
        limit: TEMPORARY_LIMIT,
        retryAfterMs: clampRetryAfterMs((result.retryAfterMs ?? 0) / 1000),
        reason: result.reason ?? null,
        probedAt
      }
      : { status: result.status, reason: result.reason ?? null, probedAt };
    if (!newestProbedAt || probedAt > newestProbedAt) newestProbedAt = probedAt;
  }

  base.fetchedAt = newestProbedAt ?? new Date().toISOString();
  base.subscriptionType = subscriptionType ?? null;
  return base;
}
