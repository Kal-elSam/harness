// Pure task affordability: quota observations are account-wide, never model prices.
import { currentRegistry } from './role-registry.js';
import { capacityUntil, weeklyCostPerBurst } from './window-capacity.js';
import { isAttributableSample } from '../observability/usage-samples.js';
import { resolveLineage } from './model-candidate-catalog.js';

const BURST = 5 * 3600000;
const time = value => typeof value === 'number' ? value : Date.parse(value);
const percent = value => Number.isFinite(value) && value >= 0 && value <= 100;
const median = values => {
  const sorted = [...values].sort((a, b) => a - b), i = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[i] : (sorted[i - 1] + sorted[i]) / 2;
};

// Audit: admit() reads capacity.quotaWindows from the routing-input cache (service probe, 30 minute TTL, fails
// closed on unknown), never from usage samples. Samples feed only this estimate, pacing and the exhaustion reset
// lookup. A global quota change must not be attributed automatically to an agent, so only attributable samples
// (legacy rows and registered attributable sources) take part here; a statusline sample reflects the whole
// interactive session and is observation only. Pacing and the reset lookup keep reading every observed row.

/** Proximity order of the per-task estimate (owner decision, 2026-11-30): same model and tier, then same family and
 * tier, then provider and tier. 'none' means no level had enough isolated observations: the amount is unknown. */
export const ESTIMATE_LEVELS = Object.freeze(['model-tier', 'family-tier', 'provider-tier']);
const MIN_ISOLATED_OBSERVATIONS = 3;
const tierOf = role => currentRegistry()[role]?.tier ?? null;
// The family is the shared lineage parser's key (the generation policy's own), never a model list: gpt-6-astra and
// gpt-6.2-astra share 'gpt-astra'; astra and luna never mix.
const familyOf = modelId => typeof modelId === 'string' && modelId ? resolveLineage(modelId)?.lineageKey ?? null : null;

/** The roles whose history counts for `role`: the roles of its tier, or the role alone when it has no tier. */
export function sameTierRoles(role) {
  const tier = tierOf(role);
  if (!tier) return [role];
  return Object.entries(currentRegistry()).filter(([, entry]) => entry?.tier === tier).map(([id]) => id);
}

/** True when the cost carries no known amount (no history at any level, or a caller-supplied unknown). */
export const isUnknownAmount = cost => !percent(cost?.fiveHourPercent) || cost.fiveHourPercent === 0;

const unknownAmount = ({ tier, samples = 0, weeklyPercentPerBurst = null }) => ({ fiveHourPercent: null, amount: 'unknown',
  withoutHistory: true, observations: samples, weeklyPercentPerBurst, provenance: { kind: 'estimate', level: 'none', samples, tier } });

/** The isolated before/after five-hour deltas of one provider's completed runs (every role and model). */
function isolatedDeltas(provider, ledger, samples) {
  const rows = samples.filter(row => row.provider === provider && row.window === '5h' && percent(row.remainingPercent)
    && Number.isFinite(time(row.timestamp)) && time(row.resetsAt) > time(row.timestamp))
    .sort((a, b) => time(a.timestamp) - time(b.timestamp));
  // Collapse duplicate records (same launch observed in both stores).
  const runs = [...new Map(ledger.filter(row => row.adapterId === provider)
    .map(row => [`${row.modelId ?? ''}:${row.role}:${time(row.at)}`, row])).values()];
  const deltas = [];
  const usedPairs = new Set();
  for (const run of runs) {
    if (!['completed', 'succeeded'].includes(run.status)) continue;
    const start = time(run.at), end = time(run.endAt);
    const before = rows.findLast(row => time(row.timestamp) <= start);
    const after = rows.find(row => time(row.timestamp) >= (Number.isFinite(end) ? end : start)
      && time(row.timestamp) > time(before?.timestamp));
    if (!before || !after || time(before.resetsAt) !== time(after.resetsAt)) continue;
    const a = time(before.timestamp), b = time(after.timestamp);
    if (b >= time(before.resetsAt) || b - a > BURST || (Number.isFinite(end) && end < start)) continue;
    const overlaps = runs.filter(other => {
      const s = time(other.at), e = time(other.endAt);
      return Number.isFinite(s) && s <= b && (Number.isFinite(e) ? e >= a : s >= a);
    });
    const key = `${a}:${b}`;
    const spent = before.remainingPercent - after.remainingPercent;
    if (overlaps.length !== 1 || usedPairs.has(key) || !(spent > 0)) continue;
    // Conflicting snapshots cannot be resolved by input order.
    if (rows.some(row => [a, b].includes(time(row.timestamp))
      && (row.remainingPercent !== (time(row.timestamp) === a ? before : after).remainingPercent
        || time(row.resetsAt) !== time(before.resetsAt)))) continue;
    deltas.push({ run, spent });
    usedPairs.add(key);
  }
  return deltas;
}

/** Estimate one task's five-hour percentage points per provider from observed before/after consumption deltas.
 * At least three isolated observations are required at a level. Launch-only rows use their enclosing adjacent
 * sample pair; completed runs use samples bracketing their start and end. Concurrent/ambiguous work and reset
 * crossings never establish history. The result is an ESTIMATE: it always carries its provenance (level and
 * sample count) and is never observed consumption. Without history at any level the amount is unknown
 * (`fiveHourPercent: null`); there is no default percentage. `model` (a model id) enables the model and family levels.
 */
export function estimateTaskCost({ role, model = null, ledger = [], samples: observed = [] }) {
  const samples = observed.filter(isAttributableSample);
  const tier = tierOf(role);
  const sameTier = run => tier ? tierOf(run.role) === tier : run.role === role;
  const family = familyOf(model);
  const levels = [
    ...(model ? [['model-tier', run => run.modelId === model, { model }]] : []),
    ...(family ? [['family-tier', run => familyOf(run.modelId) === family, { family }]] : []),
    ['provider-tier', () => true, {}],
  ];
  const defaultCost = unknownAmount({ tier });
  const byProvider = {};
  const providers = new Set([...ledger.map(row => row.adapterId), ...samples.map(row => row.provider)].filter(Boolean));
  for (const provider of providers) {
    const providerSamples = samples.filter(row => row.provider === provider);
    const weeklyPercentPerBurst = weeklyCostPerBurst(providerSamples);
    const deltas = isolatedDeltas(provider, ledger, samples).filter(({ run }) => sameTier(run));
    let estimate = null;
    for (const [level, matches, label] of levels) {
      const costs = deltas.filter(({ run }) => matches(run)).map(({ spent }) => spent);
      if (costs.length < MIN_ISOLATED_OBSERVATIONS) continue;
      estimate = { fiveHourPercent: median(costs), amount: 'estimated', withoutHistory: false, observations: costs.length,
        weeklyPercentPerBurst, provenance: { kind: 'estimate', level, samples: costs.length, tier, ...label } };
      break;
    }
    byProvider[provider] = estimate ?? unknownAmount({ tier, samples: deltas.length, weeklyPercentPerBurst });
  }
  return { defaultCost, byProvider };
}

/** "30% task cost (estimate: model-tier, 3 samples)": a reported cost always names its provenance when it has one. */
export function describeTaskCost(cost, points = cost?.fiveHourPercent) {
  const p = cost?.provenance;
  return `${points}% task cost${p?.level ? ` (estimate: ${p.level}, ${p.samples} samples)` : ''}`;
}

/** A known, current pair of quota windows must fund the task. The weekly window is charged only through an OBSERVED weekly/5h
 * ratio (weeklyPercentPerBurst); without one it is checked for trusted availability only, never charged the five-hour points 1:1.
 * Reservations use the same per-role estimates, not provider-attributed usage.
 * An unknown amount (no history) is admitted by trusted availability only: every window must be known and have
 * quota left after the known reservations, and at most one unknown-amount reservation may be open per provider.
 * Future resets are opportunities, not promises: callers must route again.
 */
export function admit({ candidate, cost, capacity, now, reservedCosts = [] }) {
  const exhaustion = capacity?.exhaustion;
  if (exhaustion?.expiresAt > now) {
    return { provider: candidate.adapterId, cost, admitted: false, waitUntil: exhaustion.expiresAt,
      reason: `Rejected: provider exhausted (${exhaustion.reason}); wait until ${new Date(exhaustion.expiresAt).toISOString()}.` };
  }
  const windows = capacity?.quotaWindows ?? [];
  const fiveHour = windows.find(w => /5h|session/i.test(w.kind ?? w.window));
  const weekly = windows.find(w => /week/i.test(w.kind ?? w.window));
  const reset = w => time(w?.resetsAtIso ?? w?.resetsAt);
  const fiveReset = reset(fiveHour), weekReset = reset(weekly);

  const base = { provider: candidate.adapterId, cost, admitted: false, waitUntil: null };
  if (!percent(fiveHour?.remainingPercent) || !percent(weekly?.remainingPercent)
    || !Number.isFinite(now) || !(fiveReset > now) || fiveReset - now > BURST || !(weekReset > now)) {
    return { ...base, reason: 'Rejected: current 5h/weekly capacity or task cost is unknown; refresh quota inputs.' };
  }
  const reservedKnown = reservedCosts.filter(entry => !isUnknownAmount(entry));
  // The observed weekly points per full five-hour window, or null: an unknown ratio is never replaced by a guess (no 1:1 charge).
  const conversionFor = entry => Number.isFinite(entry?.weeklyPercentPerBurst) && entry.weeklyPercentPerBurst > 0
    ? entry.weeklyPercentPerBurst : null;
  const heldFive = reservedKnown.reduce((sum, reservation) => sum + reservation.fiveHourPercent, 0);
  const heldWeekly = reservedKnown.reduce((sum, reservation) => sum + reservation.fiveHourPercent / 100 * (conversionFor(reservation) ?? 0), 0);
  const at = iso => new Date(iso).toISOString();

  if (isUnknownAmount(cost)) {
    if (reservedKnown.length < reservedCosts.length) {
      return { ...base, reason: `Rejected: another launch with an unknown task cost is already open on ${candidate.adapterId}; at most one unknown-amount reservation per provider, wait until it settles.` };
    }
    const held = reservedKnown.length ? ' after reservations' : '';
    if (!(weekly.remainingPercent - heldWeekly > 0)) {
      return { ...base, waitUntil: weekReset, reason: `Rejected: weekly ${weekly.remainingPercent}% left: no quota available${held} for a task without cost history; wait until ${at(weekReset)}.` };
    }
    if (!(fiveHour.remainingPercent - heldFive > 0)) {
      return { ...base, waitUntil: fiveReset, reason: `Rejected: 5h ${fiveHour.remainingPercent}% left: no quota available${held} for a task without cost history; wait until ${at(fiveReset)}.` };
    }
    return { ...base, admitted: true, reason: `Admitted by availability: no task-cost history (unknown amount); 5h ${fiveHour.remainingPercent}% and weekly ${weekly.remainingPercent}% are available${held}.` };
  }

  const points = cost.fiveHourPercent;
  const burstCost = points + heldFive;
  const conversion = conversionFor(cost);
  const weeklyCost = conversion ? points / 100 * conversion + heldWeekly : null;
  if (conversion && weekly.remainingPercent < weeklyCost) {
    return { ...base, waitUntil: weeklyCost <= 100 ? Math.max(weekReset, fiveHour.remainingPercent < burstCost ? fiveReset : now) : null,
      reason: `Rejected: weekly ${weekly.remainingPercent}% left cannot cover ${describeTaskCost(cost, weeklyCost)}; 5h reset alone cannot help.` };
  }
  if (!conversion && !(weekly.remainingPercent - heldWeekly > 0)) {
    return { ...base, waitUntil: weekReset,
      reason: `Rejected: weekly ${weekly.remainingPercent}% left: no weekly quota available (no observed weekly/5h ratio, availability only); wait until ${at(weekReset)}.` };
  }
  // With a known ratio the weekly-capped spend must also fund the task; without one, the five-hour window alone bounds it.
  const available = conversion ? capacityUntil({ fiveHour, weekly, conversion, now, horizon: Math.min(fiveReset, weekReset) }) : null;
  if (fiveHour.remainingPercent < burstCost || (available && !reservedCosts.length && available.spendAvailable < points / 100)) {
    return { ...base, waitUntil: burstCost <= 100 ? fiveReset : null,
      reason: `Rejected: 5h ${fiveHour.remainingPercent}% left cannot cover ${describeTaskCost(cost, burstCost)}; wait until ${at(fiveReset)}.` };
  }
  const provenance = cost.provenance?.level ? ` (estimate: ${cost.provenance.level}, ${cost.provenance.samples} samples)` : '';
  const weeklyText = conversion ? `weekly ${weekly.remainingPercent}% covers ${weeklyCost}%` : `weekly ${weekly.remainingPercent}% available (no observed weekly/5h ratio, not charged)`;
  return { ...base, admitted: true, reason: `Admitted: 5h ${fiveHour.remainingPercent}% covers ${burstCost}%; ${weeklyText}${provenance}.` };
}
