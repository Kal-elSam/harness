// Provider preflight (MA52 / R3): account-level quota, model access and catalog evidence for Claude Code
// and Codex CLI, independent of any strategy, approved team or project. This module is pure: it turns
// what the service's existing readers returned (or what the persisted stores hold) into one report where
// every observation carries its source, observedAt, age and validity. It reads nothing, spawns nothing and
// writes nothing; the service composes the readers (service.js, `preflight`).
//
// Validity reuses the rules that already exist and invents no threshold:
//   quota window  expired once its reset passed (quota-pacing.js parsing); a persisted sample is also expired
//                 past QUOTA_CACHE_MAX_AGE_MS (quota-snapshot.js, the age routing already trusts)
//   Claude access resolveClaudeEntitlements (7 day TTL) decides allowed/denied vs unverified
//   Codex access  the last-good model/list window (24 hours), passed in by the service
//   catalog       ACCESS_ALLOWED_TTL_MS (catalog/ttl.js), the window catalog access evidence already uses
// Unknown or expired evidence is never available.
import { paceQuotaWindows } from '../intelligence/quota-pacing.js';
import { QUOTA_CACHE_MAX_AGE_MS } from './quota-snapshot.js';
import { ACCESS_ALLOWED_TTL_MS } from '../catalog/ttl.js';
import { CLAUDE_AUTH_ERRORS } from '../runtime/execution-adapters/claude.js';
import { DEFAULT_ENTITLEMENT_TTL_MS } from '../observability/claude-entitlement-store.js';

export const PREFLIGHT_SCHEMA = 'kairo.team-preflight/v1';
/** The MVP operational profile: only these providers are ever touched. */
export const PREFLIGHT_PROVIDERS = Object.freeze(['claude', 'codex']);
export const VALIDITY = Object.freeze({ FRESH: 'fresh', EXPIRED: 'expired', UNKNOWN: 'unknown' });
export const PREFLIGHT_ERROR = Object.freeze({
  UNRESPONSIVE: 'provider_unresponsive',
  NOT_INSTALLED: 'provider_not_installed',
  NOT_AUTHENTICATED: 'provider_not_authenticated',
  EVIDENCE_UNREADABLE: 'evidence_unreadable',
  CATALOG_REFRESH_FAILED: 'catalog_refresh_failed'
});

const MAX_MESSAGE = 300;
const AUTH_CODES = new Set(Object.values(CLAUDE_AUTH_ERRORS));

/** One structured error entry; never throws. Classification reuses the vocabulary of `team providers`. */
export function providerError(provider, error, fallbackCode = PREFLIGHT_ERROR.UNRESPONSIVE) {
  const message = String(error?.message ?? error ?? 'unknown error').slice(0, MAX_MESSAGE);
  let code = fallbackCode;
  if (error?.code === 'ENOENT' || /\bENOENT\b|command not found|not installed/i.test(message)) code = PREFLIGHT_ERROR.NOT_INSTALLED;
  else if (AUTH_CODES.has(error?.code) || /not logged in|not authenticated|login required/i.test(message)) code = PREFLIGHT_ERROR.NOT_AUTHENTICATED;
  return { provider, code, message };
}

/** An unreadable or invalid persisted evidence file: reported as such, never classified as a provider failure. */
export function evidenceError(provider, error) {
  return { provider, code: PREFLIGHT_ERROR.EVIDENCE_UNREADABLE, message: String(error?.message ?? error ?? 'unreadable evidence').slice(0, MAX_MESSAGE) };
}

const toIso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : null);
const ageSeconds = (observedMs, nowMs) => (Number.isFinite(observedMs) ? Math.max(0, Math.floor((nowMs - observedMs) / 1000)) : null);

// `ttlMs` is the real window the validity rule above uses (never a second copy); `expiresAt` is observedAt + ttlMs, or the
// earlier `capMs` (a quota window's own reset). Both are null when no window applies, so a reader never infers one.
function observation({ source, observedMs, nowMs, validity, ttlMs = null, capMs = null }) {
  const ttlEnd = Number.isFinite(observedMs) && Number.isFinite(ttlMs) ? observedMs + ttlMs : null;
  const ends = [ttlEnd, Number.isFinite(capMs) ? capMs : null].filter(Number.isFinite);
  return { source, observedAt: toIso(observedMs), ageSeconds: ageSeconds(observedMs, nowMs), validity,
    ttlMs: Number.isFinite(ttlMs) ? ttlMs : null, expiresAt: ends.length ? toIso(Math.min(...ends)) : null };
}

/** Aggregate validity of a set of windows: fresh only when every window is fresh. */
function aggregate(items) {
  if (!items.length) return VALIDITY.UNKNOWN;
  if (items.every((item) => item.validity === VALIDITY.FRESH)) return VALIDITY.FRESH;
  return items.some((item) => item.validity === VALIDITY.UNKNOWN) ? VALIDITY.UNKNOWN : VALIDITY.EXPIRED;
}

function quotaSection({ windows, source, exhausted = false }) {
  const observed = windows.map((window) => Date.parse(window.observedAt)).filter(Number.isFinite);
  const observedMs = observed.length ? Math.max(...observed) : null;
  const validity = aggregate(windows);
  const expiries = windows.map((window) => Date.parse(window.expiresAt)).filter(Number.isFinite);
  const ttls = windows.map((window) => window.ttlMs).filter(Number.isFinite);
  return {
    source, observedAt: toIso(observedMs), ageSeconds: windows.length ? Math.min(...windows.map((window) => window.ageSeconds)) : null, validity,
    ttlMs: ttls.length ? Math.min(...ttls) : null, expiresAt: expiries.length ? toIso(Math.min(...expiries)) : null,
    // Availability is claimed only from fresh, non-empty evidence.
    available: !exhausted && windows.length > 0 && windows.every((window) => window.available),
    ...(exhausted ? { exhausted: true } : {}),
    windows
  };
}

/** A reset that is not a future timed window: passed (expired) or not interpretable (unknown). */
function rawResetState(raw, nowMs) {
  const reset = typeof raw === 'number' && Number.isFinite(raw) ? raw * 1000
    : typeof raw === 'string' && /^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(raw) ? Date.parse(raw) : NaN;
  return Number.isFinite(reset) && reset <= nowMs ? VALIDITY.EXPIRED : VALIDITY.UNKNOWN;
}

/**
 * Quota from one live usage read (refresh mode). Windows are parsed by the same function routing uses;
 * a window whose reset is not in the future is expired, one whose reset cannot be read is unknown.
 */
export function quotaFromUsage({ usage, source, nowMs }) {
  const observedMs = nowMs;
  const windows = usage?.status === 'unknown' || !usage ? [] : paceQuotaWindows(usage, nowMs).map((window) => {
    const validity = window.resetsAtIso ? VALIDITY.FRESH : rawResetState(window.resetsAt, nowMs);
    return { kind: window.kind, remainingPercent: window.remainingPercent, resetsAtIso: window.resetsAtIso,
      ...observation({ source, observedMs, nowMs, validity, capMs: Date.parse(window.resetsAtIso) }),
      available: validity === VALIDITY.FRESH && window.remainingPercent > 0 };
  });
  return quotaSection({ windows, source: usage?.source ?? source, exhausted: usage?.status === 'exhausted' || usage?.ordinaryUsageAllowed === false });
}

/** Quota from the persisted usage samples (local mode): the newest sample of each window. */
export function quotaFromSamples({ samples, source, nowMs }) {
  const newest = new Map();
  for (const sample of samples ?? []) {
    if (!newest.has(sample.window) || sample.timestamp > newest.get(sample.window).timestamp) newest.set(sample.window, sample);
  }
  let exhausted = false;
  const windows = ['5h', 'weekly'].filter((name) => newest.has(name)).map((name) => {
    const sample = newest.get(name);
    const validity = sample.resetsAt <= nowMs || nowMs - sample.timestamp > QUOTA_CACHE_MAX_AGE_MS ? VALIDITY.EXPIRED : VALIDITY.FRESH;
    // An account-level denial recorded with the newest sample of a window; a later unflagged probe supersedes it.
    // An expired sample is already not available, so it does not assert a current denial.
    if (sample.exhausted === true && validity === VALIDITY.FRESH) exhausted = true;
    return { kind: name, remainingPercent: sample.remainingPercent, resetsAtIso: toIso(sample.resetsAt),
      ...observation({ source, observedMs: sample.timestamp, nowMs, validity, ttlMs: QUOTA_CACHE_MAX_AGE_MS, capMs: sample.resetsAt }),
      available: validity === VALIDITY.FRESH && sample.remainingPercent > 0 };
  });
  return quotaSection({ windows, source, exhausted });
}

/**
 * Claude access from the resolved entitlement view. `evidenceOf` is the service's accessEvidenceState, so
 * verify-access and the preflight name the same evidence states. `ttlMs` is the entitlement TTL the resolver really
 * applied (a service override included); it defaults to the shipped one and is what `ttlMs` and `expiresAt` report.
 */
export function claudeAccess({ catalogIds, resolved, evidenceOf, source, identityChecked, nowMs, ttlMs = DEFAULT_ENTITLEMENT_TTL_MS }) {
  const models = catalogIds.map((modelId) => {
    const entry = resolved?.[modelId];
    const evidence = evidenceOf(entry);
    const status = entry?.status ?? 'unverified';
    const decided = status === 'allowed' || status === 'denied';
    const validity = decided ? VALIDITY.FRESH : evidence === 'expired' ? VALIDITY.EXPIRED : VALIDITY.UNKNOWN;
    return { modelId, status, evidence,
      ...observation({ source, observedMs: entry?.probedAt ? Date.parse(entry.probedAt) : null, nowMs, validity, ttlMs }),
      available: status === 'allowed' && validity === VALIDITY.FRESH,
      reason: entry?.reason ?? null };
  });
  return { source, identityChecked, models };
}

/** Codex access from a model/list result: live (measured) or the last good one, with its own age rule. */
export function codexAccess({ models, source, observedMs, maxAgeMs, identityChecked = false, nowMs }) {
  const valid = (Array.isArray(models) ? models : []).filter((model) => typeof model?.id === 'string' && model.id.trim());
  const validity = !Number.isFinite(observedMs) ? VALIDITY.UNKNOWN
    : observedMs > nowMs || nowMs - observedMs > maxAgeMs ? VALIDITY.EXPIRED : VALIDITY.FRESH;
  return { source, identityChecked, models: valid.map((model) => ({ modelId: model.id, status: 'allowed', evidence: 'catalog',
    ...observation({ source, observedMs, nowMs, validity, ttlMs: maxAgeMs }),
    available: validity === VALIDITY.FRESH,
    reason: 'Offered by account model/list (catalog evidence, not an execution probe)' })) };
}

export const emptyAccess = (source, identityChecked = false) => ({ source, identityChecked, models: [] });

/** Catalog snapshot section from a merged catalog view (claude-compat.js) and an optional refresh outcome. */
export function catalogSection({ view, nowMs, refresh }) {
  const fetchedMs = view?.snapshot?.fetchedAt ? Date.parse(view.snapshot.fetchedAt) : NaN;
  const validity = !Number.isFinite(fetchedMs) ? VALIDITY.UNKNOWN : nowMs - fetchedMs > ACCESS_ALLOWED_TTL_MS || fetchedMs > nowMs ? VALIDITY.EXPIRED : VALIDITY.FRESH;
  const access = {};
  for (const model of view?.models ?? []) access[model.access ?? 'unverified'] = (access[model.access ?? 'unverified'] ?? 0) + 1;
  return {
    ...observation({ source: view?.snapshot ? 'catalog snapshot (claude)' : 'documented catalog (no snapshot recorded)', observedMs: fetchedMs, nowMs, validity }),
    snapshot: view?.snapshot ? { digest: view.snapshot.digest, fetchedAt: view.snapshot.fetchedAt } : null,
    modelCount: (view?.models ?? []).length, access,
    ...(refresh ? { refresh } : {})
  };
}

export function assemblePreflight({ mode, nowMs, providers, catalog, errors }) {
  return { schema: PREFLIGHT_SCHEMA, action: 'preflight', ok: errors.length === 0, mode, observedAt: toIso(nowMs), evidenceScope: 'account',
    providers, catalog: { claude: catalog }, errors };
}

const age = (seconds) => (seconds == null ? 'unknown' : `${seconds}s`);
const observed = (item) => `${item.validity}; source ${item.source}; observed ${item.observedAt ?? 'never'} (age ${age(item.ageSeconds)})`;

export function formatPreflight(result) {
  const lines = [result.mode === 'refresh'
    ? 'Team preflight (refresh: Claude and Codex probed; only provider evidence stores written)'
    : 'Team preflight (local: persisted evidence only; no process started, nothing written)'];
  for (const provider of result.providers) {
    lines.push(`${provider.providerId}: quota ${provider.quota.available ? 'available' : 'not available'} (${provider.quota.validity})`);
    for (const window of provider.quota.windows) {
      lines.push(`  ${window.kind}: ${window.remainingPercent}% remaining; resets ${window.resetsAtIso ?? 'unknown'}; ${observed(window)}`);
    }
    lines.push(`  access (${provider.access.identityChecked ? 'account identity checked' : 'account identity not rechecked'}): ${provider.access.models.filter((m) => m.available).length}/${provider.access.models.length} available`);
    for (const model of provider.access.models) {
      lines.push(`    ${model.modelId}: ${model.status}${model.available ? '' : ' (not available)'}; ${observed(model)}`);
    }
  }
  const catalog = result.catalog.claude;
  lines.push(`catalog (claude): ${catalog.snapshot ? `snapshot ${catalog.snapshot.digest.slice(0, 12)}` : 'no snapshot'}; ${catalog.modelCount} models; ${observed(catalog)}`);
  if (catalog.refresh) lines.push(`  catalog refresh: ${catalog.refresh.state}${catalog.refresh.reason ? ` (${catalog.refresh.reason})` : ''}`);
  for (const error of result.errors) lines.push(`${error.provider} ${error.code}: ${error.message}`);
  return lines.join('\n');
}
