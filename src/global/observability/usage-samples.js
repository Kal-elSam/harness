// Account-wide, append-only observations in the routing cache's Kairo home
// area. Compaction is the only rewrite and shares the append lock.
import { randomBytes } from 'node:crypto';
import { mkdir, open, readFile, rename, rmdir, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { harnessHomePaths } from '../paths.js';
import { writeAtomicText } from '../runtime/write-atomic-json.js';
import { paceQuotaWindows } from '../intelligence/quota-pacing.js';
import { computeAccountFingerprint } from './account-fingerprint.js';
// Used only at call time: routing-input-cache imports this module back.
import { ROUTING_INPUT_CACHE_TTL_MS } from '../team/routing-input-cache.js';

const RETENTION_MS = 8 * 86400000;
const STALE_LOCK_MS = 30000;
const DEDUPE_WINDOW_MS = 60000;
const WINDOWS = ['5h', 'weekly'];

// kind says how a row was obtained. Only 'observed' rows (a real read of the
// provider, with a source) can prove availability. 'attributed' (consumption
// assigned to an account or launch) and 'estimated' (modelled burn) rows never
// count as availability. This phase writes neither: it only defines the values
// and the read-side rule in latestObservedWindows.
export const OBSERVATION_KINDS = ['observed', 'attributed', 'estimated'];

// Closed provenance vocabulary. A label outside it never proves availability.
// attributable: the row's consumption may be assigned to an agent run (estimateTaskCost). A statusline sample
// reflects the whole interactive session, so it is observation only: a global quota change must never be
// attributed automatically to an agent. The probe sources are point-in-time reads of the account quota, so they are
// attributable: 'codex-app-server' (Codex app-server account/rateLimits/read) and 'claude-usage' (Claude Code's
// zero-cost `claude -p "/usage"` local command, observability/claude-usage.js; registered in stage 02 Unit 2: before, its
// rows were written as 'unregistered' and the Claude quota stayed unknown under the trusted rule). Read side only:
// 'legacy' (no source on the row; attributable as before, proves nothing about availability) and 'unregistered'
// (written for a provider without a registered source; neither trusted nor attributable).
export const OBSERVATION_SOURCES = Object.freeze({
  'claude-statusline': Object.freeze({ provider: 'claude', attributable: false }),
  'claude-usage': Object.freeze({ provider: 'claude', attributable: true }),
  'codex-app-server': Object.freeze({ provider: 'codex', attributable: true }),
});
const LEGACY_SOURCE = 'legacy';
const UNREGISTERED_SOURCE = 'unregistered';
// The probe each provider's appendUsageSamples rows come from (the service records its Codex and Claude usage probes through it).
const DEFAULT_SOURCE_BY_PROVIDER = { codex: 'codex-app-server', claude: 'claude-usage' };

export function usageSamplesPath(homeDir, provider) {
  if (typeof provider !== 'string' || !/^[a-z][a-z0-9-]*$/.test(provider)) throw new Error('Invalid usage sample provider.');
  return join(harnessHomePaths(homeDir).sessionsDir, 'usage-samples', `${provider}.jsonl`);
}

async function readText(path) {
  try { return await readFile(path, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return ''; throw error; }
}
function parseLine(line) { try { return JSON.parse(line); } catch { return null; } }
function validRow(row, provider, at, includeNewer = false) {
  return row?.provider === provider && ['5h', 'weekly'].includes(row.window)
    && Number.isFinite(row.timestamp) && row.timestamp >= at - RETENTION_MS && (includeNewer || row.timestamp <= at)
    && Number.isFinite(row.resetsAt) && row.resetsAt > row.timestamp
    && typeof row.remainingPercent === 'number' && Number.isFinite(row.remainingPercent)
    && row.remainingPercent >= 0 && row.remainingPercent <= 100;
}

/** Read-only: pruning is performed only by append, never by a reader. */
export async function readUsageSamples(homeDir, provider, { now = Date.now } = {}) {
  const text = await readText(usageSamplesPath(homeDir, provider));
  const at = now();
  return text.split('\n').map(parseLine).filter(row => validRow(row, provider, at));
}

const isText = value => typeof value === 'string' && value.trim() !== '';

/** Read-side view of a row: legacy rows (no source) get source and kind 'legacy', which prove nothing. */
export function normalizeSampleRow(row) {
  const source = isText(row?.source) ? row.source : LEGACY_SOURCE;
  const kind = row?.kind === undefined
    ? (source === LEGACY_SOURCE ? 'legacy' : 'observed')
    : OBSERVATION_KINDS.includes(row.kind) ? row.kind : 'invalid';
  return { ...row, source, kind };
}

/** True when the row's consumption may be attributed to an agent run: legacy and registered attributable sources only. */
export function isAttributableSample(row) {
  const { source } = normalizeSampleRow(row);
  return source === LEGACY_SOURCE || OBSERVATION_SOURCES[source]?.attributable === true;
}

/** Account identity for a row: 'verified' only from a fingerprint of a supplied identifier; the identifier itself is never stored. */
export function resolveObservationAccount(accountIdentifier) {
  const fingerprint = computeAccountFingerprint(accountIdentifier);
  return fingerprint ? { identity: 'verified', fingerprint } : { identity: 'unknown' };
}

const accountBucket = row => row.account?.identity === 'verified' && isText(row.account.fingerprint) ? row.account.fingerprint : 'unknown';
const accountOf = row => accountBucket(row) === 'unknown' ? { identity: 'unknown' } : { identity: 'verified', fingerprint: row.account.fingerprint };

function windowState(window, provider, rows, at) {
  const own = rows.map(normalizeSampleRow).filter(row => row.window === window);
  const unknown = (reason, accounts = 0) => ({ window, state: 'unknown', remainingPercent: null, reason,
    budget: { scope: 'provider-shared', budgetKey: provider, accounts } });
  if (!own.length) return unknown('no-observation');
  // Structural trust: a real observation from a source registered for this provider, with usable times.
  const trusted = own.filter(row => row.kind === 'observed' && OBSERVATION_SOURCES[row.source]?.provider === provider
    && Number.isFinite(row.observedAt) && row.observedAt <= at && Number.isFinite(row.validUntil));
  if (!trusted.length) return unknown(own.every(row => row.source === LEGACY_SOURCE) ? 'legacy-only' : 'no-trusted-evidence');
  // Latest trusted row per account (a verified fingerprint, or one bucket for every unknown account).
  const latestBy = new Map();
  for (const row of trusted) {
    const key = accountBucket(row), best = latestBy.get(key);
    if (!best || row.observedAt >= best.observedAt) latestBy.set(key, row);
  }
  // Within one bucket the remainder is the MINIMUM over every live trusted row of the latest window instance (same resetsAt): remaining
  // only falls inside one instance, so for a verified account this equals the latest row, while several indistinguishable accounts in the
  // 'unknown' bucket keep the lowest reading instead of whichever account happened to report last.
  const latest = [...latestBy].map(([bucket, best]) => {
    const instance = trusted.filter(row => accountBucket(row) === bucket && row.resetsAt === best.resetsAt && row.validUntil > at);
    return instance.length && best.validUntil > at ? { ...best, remainingPercent: Math.min(...instance.map(row => row.remainingPercent)) } : best;
  });
  const live = latest.filter(row => row.resetsAt > at && row.validUntil > at);
  const scoped = live.length ? live : latest;
  const verifiedOnly = scoped.length === 1 && accountBucket(scoped[0]) !== 'unknown';
  const budget = verifiedOnly
    ? { scope: 'account', budgetKey: `${provider}:${accountBucket(scoped[0])}`, accounts: 1 }
    : { scope: 'provider-shared', budgetKey: provider, accounts: scoped.length };
  const info = row => ({ resetsAt: row.resetsAt, observedAt: row.observedAt, validUntil: row.validUntil, source: row.source,
    kind: row.kind, account: accountOf(row), budget });
  if (!live.length) {
    const newest = latest.reduce((best, row) => row.observedAt >= best.observedAt ? row : best);
    return { window, state: 'stale', remainingPercent: null, reason: newest.resetsAt <= at ? 'reset-passed' : 'ttl-expired', ...info(newest) };
  }
  // Any account in scope that is exhausted makes the shared window exhausted.
  const denied = live.find(row => row.exhausted === true);
  if (denied) return { window, state: 'exhausted', remainingPercent: null, reason: 'exhausted', ...info(denied) };
  // Conservative: the smallest remainder among the latest rows of every account.
  const lowest = live.reduce((min, row) => row.remainingPercent < min.remainingPercent ? row : min);
  return { window, state: 'observed', remainingPercent: lowest.remainingPercent, reason: null, ...info(lowest) };
}

/**
 * Single read path for quota that can still be trusted at `now`. One entry per window, always, in exactly four states:
 * 'observed' (live trusted evidence and its conservative percent), 'exhausted', 'stale' (the newest trusted evidence is
 * past its validity or reset) or 'unknown' (no trusted evidence: nothing stored, legacy, unregistered, estimated or
 * attributed rows). Only 'observed' carries a percent. `budget` says whose quota the percent is: scope 'account' only
 * when one verified account supplies the live rows, else 'provider-shared'. Estimated and attributed rows never count.
 */
export async function latestObservedWindows(homeDir, provider, { now = Date.now } = {}) {
  const at = now();
  const rows = await readUsageSamples(homeDir, provider, { now: () => at });
  return observedWindowsFromRows(rows, provider, at);
}

/** The same trust rule as latestObservedWindows over rows already read (readUsageSamples output), so one read can serve both the
 * trusted windows and the consumption history. Rows of another provider or outside the retention are ignored. */
export function observedWindowsFromRows(rows, provider, at) {
  const own = (Array.isArray(rows) ? rows : []).filter(row => validRow(row, provider, at));
  return WINDOWS.map(window => windowState(window, provider, own, at));
}

/** Record each fresh probe's observed windows, not repeated cache deliveries.
 * Uses launch-ledger's bounded directory lock and stale-lock recovery, with
 * atomic compaction so pruning cannot overwrite a concurrent append.
 */
export async function appendUsageSamples(homeDir, provider, usage, { now = Date.now, fsOps = {}, accountIdentifier, source } = {}) {
  usageSamplesPath(homeDir, provider); // validate the provider before any work
  const at = now();
  // Additive: an account-level denial (same condition quotaFromUsage uses) is persisted so local reads never claim availability.
  const denied = usage?.status === 'exhausted' || usage?.ordinaryUsageAllowed === false;
  const observedAt = Number.isFinite(usage?.observedAt) ? Math.min(usage.observedAt, at) : at;
  // Default source for the providers with a registered probe source (codex, claude); any other provider is recorded as 'unregistered'.
  const label = OBSERVATION_SOURCES[source]?.provider === provider ? source : (DEFAULT_SOURCE_BY_PROVIDER[provider] ?? UNREGISTERED_SOURCE);
  const stamp = observationStamp({ source: label, observedAt, accountIdentifier });
  const rows = paceQuotaWindows(usage, at).flatMap(window => {
    const name = /week/i.test(window.kind) ? 'weekly' : /5h|session/i.test(window.kind) ? '5h' : null;
    const reset = Date.parse(window.resetsAtIso);
    return name && Number.isFinite(reset) ? [{ provider, window: name,
      remainingPercent: window.remainingPercent, resetsAt: reset, timestamp: at, ...(denied ? { exhausted: true } : {}),
      ...stamp(reset) }] : [];
  });
  return commitRows(homeDir, provider, rows, { now, fsOps });
}

function observationStamp({ source, observedAt, accountIdentifier }) {
  const account = resolveObservationAccount(accountIdentifier);
  return reset => ({ source, kind: 'observed', observedAt,
    validUntil: Math.min(observedAt + ROUTING_INPUT_CACHE_TTL_MS, reset), account });
}

/**
 * Persist observed windows read outside a probe (for example the Claude statusline). `source` must be a registered
 * OBSERVATION_SOURCES label for this provider.
 * `windows`: [{ window: '5h'|'weekly', remainingPercent, resetsAt (epoch ms), observedAt? (epoch ms), exhausted? }].
 * Same lock and compaction as appendUsageSamples. A window whose last stored row is under 60 seconds old with the
 * same remainingPercent is skipped so a frequently rendered status line does not flood the store.
 */
export async function appendObservedWindows(homeDir, provider, windows, { now = Date.now, fsOps = {}, source, accountIdentifier, maxLockAttempts } = {}) {
  usageSamplesPath(homeDir, provider);
  // The vocabulary is closed: an unregistered source, or one registered for another provider, writes nothing.
  if (OBSERVATION_SOURCES[source]?.provider !== provider) return [];
  const at = now();
  const rows = (Array.isArray(windows) ? windows : []).flatMap(item => {
    const observedAt = Number.isFinite(item?.observedAt) ? Math.min(item.observedAt, at) : at;
    if (!WINDOWS.includes(item?.window) || !Number.isFinite(item.resetsAt) || item.resetsAt <= at
      || typeof item.remainingPercent !== 'number' || !Number.isFinite(item.remainingPercent)
      || item.remainingPercent < 0 || item.remainingPercent > 100) return [];
    return [{ provider, window: item.window, remainingPercent: item.remainingPercent, resetsAt: item.resetsAt, timestamp: at,
      ...(item.exhausted === true ? { exhausted: true } : {}),
      ...observationStamp({ source, observedAt, accountIdentifier })(item.resetsAt) }];
  });
  return commitRows(homeDir, provider, rows, { now, fsOps, dedupe: true, maxLockAttempts });
}

// Shared by every writer: one bounded directory lock, atomic compaction, append.
async function commitRows(homeDir, provider, rows, { now, fsOps, dedupe = false, maxLockAttempts = 100 }) {
  const fs = { mkdir, rename, rmdir, stat, ...fsOps }; // fsOps is an internal test seam
  const path = usageSamplesPath(homeDir, provider);
  const at = now();
  if (!rows.length) return [];
  const lock = path + '.lock';
  await mkdir(dirname(path), { recursive: true });
  let ownIno;
  for (let attempt = 0; ; attempt++) {
    try { await fs.mkdir(lock); ownIno = (await fs.stat(lock).catch(() => null))?.ino; break; }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      // One bound for every retry path, so a crashed reclaimer cannot stall callers.
      if (attempt >= maxLockAttempts) throw new Error('Usage samples are busy; recording skipped.');
      const seen = await fs.stat(lock).catch(() => null);
      if (!seen) { await delay(5); continue; } // released between mkdir and stat
      // A busy reclaim guard returns at once: wait briefly instead of spinning.
      if (now() - seen.mtimeMs > STALE_LOCK_MS) { await removeStaleLock(fs, lock, now); await delay(5); continue; }
      await delay(20);
    }
  }
  try {
    const lines = (await readText(path)).split('\n').filter(Boolean);
    // A writer may acquire the lock after a newer probe: preserve its rows.
    const retained = lines.filter(line => validRow(parseLine(line), provider, at, true));
    if (retained.length !== lines.length) await writeAtomicText(path, retained.length ? retained.join('\n') + '\n' : '');
    const fresh = dedupe ? rows.filter(row => !repeatsRecentRow(retained, row, at)) : rows;
    if (!fresh.length) return [];
    const handle = await open(path, 'a');
    try { await handle.write(fresh.map(row => JSON.stringify(row)).join('\n') + '\n'); }
    finally { await handle.close(); }
    return fresh;
  } finally {
    // Release only our own lock; a takeover may have replaced it.
    const held = await fs.stat(lock).catch(() => null);
    if (held && held.ino === ownIno) await fs.rmdir(lock).catch(() => {});
  }
}

function repeatsRecentRow(lines, row, at) {
  for (let i = lines.length - 1; i >= 0; i--) {
    const last = parseLine(lines[i]);
    if (last?.window !== row.window) continue;
    return Number.isFinite(last.timestamp) && at - last.timestamp < DEDUPE_WINDOW_MS && last.remainingPercent === row.remainingPercent;
  }
  return false;
}

// Remove only the exact lock judged stale. Reclaimers serialize on a guard
// directory and re-judge staleness inside it; the lock is moved aside and its
// identity confirmed before deletion, and restored if it is not the stale one.
async function removeStaleLock(fs, lock, now) {
  const guard = `${lock}.reclaim`;
  try { await fs.mkdir(guard); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const held = await fs.stat(guard).catch(() => null);
    if (held && now() - held.mtimeMs > STALE_LOCK_MS) await fs.rmdir(guard).catch(() => {});
    return;
  }
  try {
    const seen = await fs.stat(lock).catch(() => null);
    if (!seen || now() - seen.mtimeMs <= STALE_LOCK_MS) return;
    const victim = `${lock}.stale-${randomBytes(6).toString('hex')}`;
    try { await fs.rename(lock, victim); } catch { return; }
    const moved = await fs.stat(victim).catch(() => null);
    if (moved && moved.ino === seen.ino && moved.mtimeMs === seen.mtimeMs) await fs.rmdir(victim).catch(() => {});
    else await fs.rename(victim, lock).catch(() => {}); // a live lock was grabbed: put it back
  } finally { await fs.rmdir(guard).catch(() => {}); }
}
