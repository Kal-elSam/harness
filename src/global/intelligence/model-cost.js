import { quotaPressure } from "./quota-pacing.js";
import { classifyEffortVariant } from "./benchmark-effort-variant.js";

/**
 * Selection-only AA cost per task, falling back to input + output token price.
 * This is a comparison weight, not predicted task spend. Catalog rates and
 * observed USD/task are not substitutes for AA prices; missing AA stays unknown.
 */
export function resolveModelCost(model, providerCapacity = null, priceToTaskRatio = 1) {
  const valid = value => typeof value === "number" && Number.isFinite(value) && value >= 0;
  const input = model.priceInputPerMTok;
  const output = model.priceOutputPerMTok;
  const taskCost = valid(model.costPerTask) ? model.costPerTask : null;
  const price = valid(input) && valid(output) ? (input + output) * (valid(priceToTaskRatio) && priceToTaskRatio > 0 ? priceToTaskRatio : 1) : null;
  const baseCost = taskCost ?? price;
  const source = taskCost != null ? "aa-cost-per-task" : baseCost == null ? "unknown" : "aa-price";
  const remaining = providerCapacity?.[model.adapterId]?.quotaRemainingPercent;
  const quotaRemainingPercent = valid(remaining) && remaining <= 100 ? remaining : null;
  const pace = providerCapacity?.[model.adapterId]?.quotaPaceFactor;
  const quotaPaceFactor = valid(pace) && pace <= 4 ? pace : null;
  // Missing quota is neutral; zero remaining quota is never cheap, even at $0.
  const weight = baseCost == null || (quotaRemainingPercent === 0 || quotaPaceFactor === 0)
    ? Infinity
    : baseCost / (quotaPaceFactor ?? (quotaRemainingPercent == null ? 1 : quotaRemainingPercent / 100));
  return { baseCost, weight, source, quotaRemainingPercent, quotaPaceFactor };
}

/** Known readable headroom must also be healthy when a timed pace exists. */
export function hasKnownHealthyQuota(capacity) {
  const remaining = capacity?.quotaRemainingPercent;
  const pace = capacity?.quotaPaceFactor;
  return typeof remaining === "number" && Number.isFinite(remaining) && remaining > 0 && remaining <= 100
    && (pace == null || (Number.isFinite(pace) && pace >= .5 && pace <= 4));
}

/** A reported mandatory window can hard-block selection; aggregate quota alone is a ranking signal. */
export function hasExhaustedQuotaWindow(capacity) {
  return (capacity?.quotaWindows ?? []).some(window => window.remainingPercent === 0 || window.paceFactor === 0);
}

/** Median AA cost-per-task / price ratio that calibrates price-only models. */
function calibrateCosts(models) {
  const costs = models.map(model => resolveModelCost(model));
  const ratios = models.flatMap((model, i) => {
    const price = resolveModelCost({ ...model, costPerTask: null }).baseCost;
    return costs[i].source === "aa-cost-per-task" && costs[i].baseCost > 0 && price > 0
      ? [costs[i].baseCost / price] : [];
  }).sort((a, b) => a - b);
  const midpoint = Math.floor(ratios.length / 2);
  const ratio = ratios.length ? (ratios[midpoint] + ratios[Math.floor((ratios.length - 1) / 2)]) / 2 : 1;
  return { costs, ratios, ratio };
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return (sorted[Math.floor(sorted.length / 2)] + sorted[Math.floor((sorted.length - 1) / 2)]) / 2;
}

/**
 * S47 measured role cost: replace the AA task cost of models with a measured
 * median USD/run, and scale the rest by the median measured/AA ratio of models
 * that have both. With no overlap the measured data is ignored entirely.
 */
function applyMeasuredCosts(models, measured) {
  if (!(measured instanceof Map) || !measured.size) return { models, measuredKeys: new Set() };
  const keyOf = model => `${model.adapterId}::${model.modelId}`;
  const valid = value => typeof value === "number" && Number.isFinite(value) && value >= 0;
  const { ratio } = calibrateCosts(models);
  const baselines = models.map(model => resolveModelCost(model, null, ratio).baseCost);
  const pairs = models.flatMap((model, i) => valid(measured.get(keyOf(model))) && measured.get(keyOf(model)) > 0 && baselines[i] > 0
    ? [measured.get(keyOf(model)) / baselines[i]] : []);
  if (!pairs.length) return { models, measuredKeys: new Set() };
  const scale = median(pairs);
  const measuredKeys = new Set();
  const adjusted = models.map((model, i) => {
    const value = measured.get(keyOf(model));
    if (valid(value)) {
      measuredKeys.add(keyOf(model));
      return { ...model, costPerTask: value };
    }
    return baselines[i] == null ? model : { ...model, costPerTask: baselines[i] * scale };
  });
  return { models: adjusted, measuredKeys };
}

const validCost = value => typeof value === "number" && Number.isFinite(value) && value >= 0;

/** The effort-variant class an AA task cost was measured on (null when nothing says), see benchmark-effort-variant.js. */
function costVariantOf(model) {
  return classifyEffortVariant({ variant: model.costPerTaskVariant ?? null, name: model.name ?? null, slug: model.slug ?? null });
}

/**
 * Which cost magnitude a pool may be ranked on. A per-task cost is a measurement of one task set on one effort
 * variant of one model, so it is comparable only when EVERY model that has any cost has a measured one and they all
 * share the variant class. Otherwise the pool is ranked on list prices alone (input + output): a measured task cost
 * is never set against a list price scaled by the pool's ratio as if the two were the same quantity.
 * @returns {"measured_task"|"list_price"|"price_only"}
 */
function comparableCostBasis(models) {
  const hasPrice = model => validCost(model.priceInputPerMTok) && validCost(model.priceOutputPerMTok);
  const costed = models.filter(model => validCost(model.costPerTask) || hasPrice(model));
  const measured = costed.filter(model => validCost(model.costPerTask));
  if (!measured.length) return "price_only";
  return measured.length === costed.length && new Set(measured.map(costVariantOf)).size === 1 ? "measured_task" : "list_price";
}

/**
 * Add internal numeric weights without mutating models or serialized snapshots.
 *
 * The weight that ranks candidates is on one comparable basis (comparableCostBasis); it carries the additive labels
 * `costBasis` and `taskCost` ("measured" | "estimated_from_list" | "unknown"). `consumptionEstimate` is a separate
 * labeled estimate of a task's spend (measured, or list price times the pool's measured/list ratio, labeled
 * "estimated_from_list") for quota consumption; it never ranks anything.
 */
export function withQuotaCosts(entries, providerCapacity, resolvePrice = (model, key) => model[key], measured = null) {
  const priced = entries.map(entry => ({
    ...entry.model,
    costPerTask: resolvePrice(entry.model, "costPerTask"),
    priceInputPerMTok: resolvePrice(entry.model, "priceInputPerMTok"),
    priceOutputPerMTok: resolvePrice(entry.model, "priceOutputPerMTok")
  }));
  const basis = comparableCostBasis(priced);
  const { ratio: poolRatio, ratios: poolRatios } = calibrateCosts(priced);
  const comparable = basis === "list_price" ? priced.map(model => ({ ...model, costPerTask: null })) : priced;
  const { models, measuredKeys } = applyMeasuredCosts(comparable, measured);
  const { ratio } = calibrateCosts(models);
  const taskPresent = models.some(model => validCost(model.costPerTask));
  return entries.map((entry, i) => {
    const cost = resolveModelCost(models[i], providerCapacity, ratio);
    const key = `${entry.model.adapterId}::${entry.model.modelId}`;
    const isMeasured = measuredKeys.has(key);
    const capacity = providerCapacity?.[entry.model.adapterId];
    const windows = capacity?.quotaWindows ?? [];
    const quotaExhausted = cost.quotaRemainingPercent === 0 || cost.quotaPaceFactor === 0 || hasExhaustedQuotaWindow(capacity);
    const readableWindows = windows.every(window => Number.isFinite(window.remainingPercent)
      && window.remainingPercent > 0 && window.remainingPercent <= 100);
    const ownTaskCost = validCost(priced[i].costPerTask) ? priced[i].costPerTask : null;
    const listPrice = resolveModelCost({ ...priced[i], costPerTask: null }).baseCost;
    const consumptionEstimate = isMeasured ? { value: models[i].costPerTask, source: "measured" }
      : ownTaskCost != null ? { value: ownTaskCost, source: "measured" }
        : validCost(models[i].costPerTask) ? { value: models[i].costPerTask, source: "estimated_from_list" }
          : listPrice != null && poolRatios.length ? { value: listPrice * poolRatio, source: "estimated_from_list" } : null;
    return { ...entry, quotaPolicy: quotaPressure(providerCapacity?.[entry.model.adapterId]), quotaCostWeight: cost.weight,
      costSource: isMeasured ? "measured-role-cost" : cost.source, costScale: taskPresent ? "task-equivalent" : "price",
      costBasis: measuredKeys.size ? "measured_role" : basis,
      taskCost: isMeasured ? "measured" : measuredKeys.size && cost.source === "aa-cost-per-task" ? "estimated_from_list" : basis === "measured_task" ? "measured" : "unknown",
      consumptionEstimate,
      knownHealthyQuota: !quotaExhausted && readableWindows && hasKnownHealthyQuota(capacity),
      quotaExhausted };
  });
}

/** Cost is primary; callers retain their existing order for genuine ties. */
export function lowestCostCandidates(entries) {
  const usable = entries.filter(entry => !entry.quotaExhausted);
  const available = usable.length ? usable : entries;
  const known = available.filter(entry => entry.knownHealthyQuota);
  const pool = known.length ? known : available;
  const minimum = Math.min(...pool.map(entry => entry.quotaCostWeight));
  return pool.filter(entry => entry.quotaCostWeight === minimum);
}

export const TRADEOFF_TIE_BAND = .002;
export const CAPABILITY_REFERENCE_SPAN = .10;
/**
 * Role-weighted choice (S19): same availability filters as lowestCostCandidates
 * (exhausted quota out, known-healthy quota first), then max utility =
 * scaledCapability * capabilityWeight - cost/scale * costWeight. Scale is the pool's
 * largest pre-balance finite cost, so a provider-balance surcharge stays a
 * penalty larger than the whole price range. Unknown cost ranks last; entries
 * within TRADEOFF_TIE_BAND of the best are ties and keep the caller's order.
 */
export function bestTradeoffCandidates(entries, { capability: capabilityWeight, cost: costWeight }) {
  const usable = entries.filter(entry => !entry.quotaExhausted);
  const available = usable.length ? usable : entries;
  const known = available.filter(entry => entry.knownHealthyQuota);
  const pool = known.length ? known : available;
  const finite = pool.map(entry => entry.quotaCostBase ?? entry.quotaCostWeight).filter(Number.isFinite);
  const scale = Math.max(0, ...finite) || 1;
  // Capability is put on the same 0..1 scale as cost: distance above the pool's
  // weakest candidate over the pool spread, with a floor on the span so a pool of
  // near-equals is not stretched into a full 0..1 difference. Raw gap values differ
  // by ~0.05 while normalized cost spans ~0.2-1, so unscaled they could never matter.
  // S25: a pass verdict proves aptitude for one contract, not capability 1.0; capability is the measured fit.
  const capabilityOf = entry => entry.gapValue ?? 0;
  const capabilities = pool.map(capabilityOf);
  const weakest = Math.min(...capabilities);
  const span = Math.max(CAPABILITY_REFERENCE_SPAN, Math.max(...capabilities) - weakest);
  const utility = entry => {
    if (!Number.isFinite(entry.quotaCostWeight)) return -Infinity;
    const weights = entry.tradeoffWeights ?? { capability: capabilityWeight, cost: costWeight };
    return (capabilityOf(entry) - weakest) / span * weights.capability - entry.quotaCostWeight / scale * weights.cost;
  };
  const scored = pool.map(entry => ({ entry, value: utility(entry) }));
  const best = Math.max(...scored.map(item => item.value));
  if (best === -Infinity) return pool;
  return scored.filter(item => item.value >= best - TRADEOFF_TIE_BAND).map(item => item.entry);
}
