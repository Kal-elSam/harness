// One quota view per provider (odd/tasks/runtime-stage-02.md S2). It keeps five values apart:
//   available   both windows hold a trusted, live observation (latestObservedWindows' rule) with quota left;
//   unknown     a window has no trusted live observation (nothing stored, legacy, unregistered, estimated or attributed rows, or a
//               stale observation). Unknown is never reported as available and never as exhausted;
//   reserved    the holds of live launch grants on the provider (launch authority), read only and only on request;
//   consumption the observed consumption: the used share of each trusted window, plus the history rows the per-task estimate reads;
//   estimate    the per-task estimate (estimateTaskCost) for one role and model, with its provenance (level and sample count). It is an
//               estimate from observed deltas, never observed consumption; without history its amount is unknown (no default percentage).
// The availability decision reads trusted observations only. The history rows keep feeding consumption deltas and pacing exactly as
// before (estimateTaskCost keeps its own attributable-source filter).
import { existsSync } from 'node:fs';
import { observedWindowsFromRows, readUsageSamples } from '../observability/usage-samples.js';
import { paceQuotaWindows } from '../intelligence/quota-pacing.js';
import { estimateTaskCost } from '../intelligence/task-admission.js';
import { accountLedgerPath, readAuthorityState } from './launch-authority.js';

export const QUOTA_AVAILABILITY = Object.freeze(['available', 'exhausted', 'unknown']);
const WINDOW_MINUTES = { '5h': 300, weekly: 7 * 24 * 60 };

const consumedOf = window => window.state === 'observed' ? Math.max(0, 100 - window.remainingPercent)
  : window.state === 'exhausted' ? 100 : null;

/** Pure: the view of rows already read (readUsageSamples output) at `now`. `reserved` defaults to "not read". */
export function quotaViewFromRows({ provider, rows = [], now, reserved = null }) {
  const windows = observedWindowsFromRows(rows, provider, now);
  const exhausted = windows.find(w => w.state === 'exhausted' || (w.state === 'observed' && w.remainingPercent <= 0));
  const availability = exhausted ? 'exhausted' : windows.every(w => w.state === 'observed') ? 'available' : 'unknown';
  const unknownReasons = windows.filter(w => !['observed', 'exhausted'].includes(w.state)).map(w => `${w.window}: ${w.state} (${w.reason})`);
  const trusted = windows.filter(w => ['observed', 'exhausted'].includes(w.state));
  return {
    provider, availability, windows,
    reason: availability === 'unknown' ? unknownReasons.join('; ') : null,
    observedAt: trusted.length ? Math.max(...trusted.map(w => w.observedAt)) : null,
    reserved: reserved ?? { state: 'not-read' },
    consumption: { windows: Object.fromEntries(windows.map(w => [w.window, consumedOf(w)])), history: Array.isArray(rows) ? rows : [] },
  };
}

/** The per-task estimate for `role` (and `model` when known), kept apart from availability: basis 'estimate' with its provenance, or
 * 'unknown-amount' when no level has history. */
export function taskEstimate(view, { role, model = null, ledger = [] }) {
  const { byProvider, defaultCost } = estimateTaskCost({ role, model, ledger, samples: view.consumption.history });
  const cost = byProvider[view.provider] ?? defaultCost;
  return { ...cost, basis: cost.amount === 'unknown' ? 'unknown-amount' : 'estimate' };
}

/**
 * Reserved quota: the holds of live grants on this provider, from the launch authority's read-only fold. Nothing is read (and no lock or
 * directory is created) when the authority ledger does not exist. A read failure is reported as unknown, never as zero.
 */
export async function readReservedQuota(homeDir, provider, { now = Date.now } = {}) {
  if (!existsSync(accountLedgerPath(homeDir))) return { state: 'none', fiveHourPercent: 0, weeklyPercent: 0, grants: 0, unknownAmountGrants: 0 };
  try {
    const state = await readAuthorityState({ homeDir, now });
    // An open unknown-amount reservation is reserved too, with no points: it is counted apart, never as zero spend.
    const held = state.grants.filter(grant => grant.reservation?.provider === provider && (grant.holds || grant.unknownAmountOpen));
    return { state: held.length ? 'held' : 'none', grants: held.length,
      fiveHourPercent: held.reduce((sum, grant) => sum + grant.held.fiveHourPercent, 0),
      weeklyPercent: held.reduce((sum, grant) => sum + grant.held.weeklyPercent, 0),
      unknownAmountGrants: held.filter(grant => grant.unknownAmountOpen).length };
  } catch (error) {
    return { state: 'unknown', reason: error.code ?? error.message };
  }
}

/** Reads the provider's rows once and builds its view. Routing never asks for `includeReserved`: a route query does not touch the authority ledger. */
export async function readQuotaView(homeDir, provider, { now = Date.now, readSamples = readUsageSamples, includeReserved = false } = {}) {
  const at = now();
  const rows = await readSamples(homeDir, provider, { now: () => at });
  const reserved = includeReserved ? await readReservedQuota(homeDir, provider, { now: at }) : null;
  return quotaViewFromRows({ provider, rows, now: at, reserved });
}

const capacityWindows = (view, now) => {
  const windows = view.windows.filter(w => ['observed', 'exhausted'].includes(w.state));
  const paced = paceQuotaWindows({ windows: windows.map(w => ({ name: w.window, windowDurationMins: WINDOW_MINUTES[w.window],
    remainingPercent: w.state === 'exhausted' ? 0 : w.remainingPercent, resetsAt: new Date(w.resetsAt).toISOString() })) }, now);
  return paced.map(row => {
    const source = windows.find(w => w.window === row.kind);
    return { ...row, observedAt: source.observedAt, source: source.source };
  });
};
const hasWindows = capacity => ['5h', 'weekly'].every(name => (capacity?.quotaWindows ?? [])
  .some(w => (name === '5h' ? /5h|session/i : /week/i).test(w.kind ?? w.window ?? '') && Number.isFinite(w.remainingPercent)));

/**
 * The routing capacity with trusted observations integrated. A trusted view replaces a provider's snapshot capacity only when the snapshot
 * has no usable windows (the snapshot says unknown) or the trusted observation is newer than the snapshot (`generatedAt`). An unknown view
 * leaves the snapshot exactly as it was. A trusted exhaustion marks the provider exhausted until the window's reset.
 */
export function trustedCapacity(capacity, views, { now, generatedAt = now } = {}) {
  const out = { ...(capacity ?? {}) };
  for (const view of Object.values(views ?? {})) {
    if (!view) continue;
    const snapshot = out[view.provider];
    // F2 (2026-12-07): an unknown view that still holds a fresh observed window (its sibling stale or missing) keeps that window's
    // pressure where the snapshot has no usable windows. The stale sibling is never treated as available: it is listed as unknown, and
    // the provider gets no known remaining percent (so it is never ranked as known-healthy quota).
    const partial = view.availability === 'unknown';
    const observed = (view.windows ?? []).filter(w => w.state === 'observed');
    if (partial && !observed.length) continue;
    // Second correction (2026-12-07): per-window freshness against a snapshot that holds both windows. Each observed window newer than the
    // snapshot replaces the same snapshot window; the others keep the snapshot row. A stale sibling in the merged set means no known remaining
    // percent (never known-healthy): the pressure of the fresh window rides on the windows themselves.
    if (partial && snapshot && hasWindows(snapshot)) {
      const sameWindow = (row, name) => (name === '5h' ? /5h|session/i : /week/i).test(row.kind ?? row.window ?? '');
      const newer = observed.filter(w => w.observedAt > (snapshot.quotaWindows.find(row => sameWindow(row, w.window))?.observedAt ?? generatedAt));
      if (!newer.length) continue;
      const fresh = capacityWindows({ windows: newer }, now);
      out[view.provider] = { ...snapshot, quotaSource: 'trusted-observation', quotaRemainingPercent: null,
        quotaWindows: [...snapshot.quotaWindows.filter(row => !newer.some(w => sameWindow(row, w.window))), ...fresh]
          .sort((a, b) => (/week/i.test(a.kind ?? '') ? 1 : 0) - (/week/i.test(b.kind ?? '') ? 1 : 0)),
        unknownWindows: view.windows.filter(w => !['observed', 'exhausted'].includes(w.state)).map(w => ({ window: w.window, reason: w.reason ?? w.state })) };
      continue;
    }
    if (!partial && snapshot && hasWindows(snapshot) && !(view.observedAt > generatedAt)) continue;
    const quotaWindows = capacityWindows(view, now);
    const remaining = quotaWindows.map(w => w.remainingPercent).filter(Number.isFinite);
    const next = { ...(snapshot ?? {}), quotaWindows, quotaRemainingPercent: !partial && remaining.length ? Math.min(...remaining) : null, quotaSource: 'trusted-observation',
      ...(partial ? { unknownWindows: view.windows.filter(w => !['observed', 'exhausted'].includes(w.state)).map(w => ({ window: w.window, reason: w.reason ?? w.state })) } : {}) };
    if (view.availability === 'exhausted' && !snapshot?.exhaustion) {
      const denied = view.windows.filter(w => w.state === 'exhausted' || (w.state === 'observed' && w.remainingPercent <= 0));
      next.exhaustion = { reason: `trusted observation (${denied.map(w => `${w.window} ${w.source}`).join(', ')})`,
        expiresAt: Math.max(...denied.map(w => w.resetsAt)), source: 'trusted-observation' };
    }
    out[view.provider] = next;
  }
  return out;
}
