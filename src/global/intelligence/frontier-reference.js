// Frozen AA fallback reference: current first-party generalist coding families from
// OpenAI, Anthropic and Google, one default/highest-effort catalog identity per
// family. Includes providers absent from the configured team. No quota, price,
// entitlement, or live catalog determines membership. Updating the cohort or
// evidence requires a new version; scores are the normalized AA cache values.
export const FRONTIER_REFERENCE = Object.freeze({
  version: "aa-generalist-2026-10-29/v1",
  fetchedAt: "2026-10-29T17:05:02.316Z",
  metric: "intelligenceIndex",
  quantile: 0.75,
  // Nearest-rank Q3; ties at the boundary are included.
  pool: Object.freeze([
  {
    "slug": "gpt-6-astra",
    "intelligenceIndex": 56.9
  },
  {
    "slug": "gpt-6-1-sol",
    "intelligenceIndex": 54.5
  },
  {
    "slug": "gpt-6-1-terra",
    "intelligenceIndex": 51
  },
  {
    "slug": "gpt-6-luna",
    "intelligenceIndex": 27.8
  },
  {
    "slug": "claude-opus-5-5",
    "intelligenceIndex": 58.4
  },
  {
    "slug": "claude-sonnet-5-5",
    "intelligenceIndex": 54.2
  },
  {
    "slug": "claude-fable-5-1",
    "intelligenceIndex": 49
  },
  {
    "slug": "claude-haiku-5-5",
    "intelligenceIndex": 36.2
  },
  {
    "slug": "gemini-4-carbon",
    "intelligenceIndex": 59.4
  },
  {
    "slug": "gemini-4-argon",
    "intelligenceIndex": 50.4
  },
  {
    "slug": "gemini-3-8-flash",
    "intelligenceIndex": 30.5
  },
  {
    "slug": "gemini-3-5-flash-lite",
    "intelligenceIndex": 11.7
  }
].map(Object.freeze))
});
const values = FRONTIER_REFERENCE.pool.map(row => row.intelligenceIndex).sort((a, b) => a - b);
export const FRONTIER_CUTOFF = values[Math.ceil(values.length * FRONTIER_REFERENCE.quantile) - 1];

/** Frozen index fallback for providers/resources without any catalog price. */
export function indexFrontierEvidence(model) {
  // The row's own index judges the model. For a model the frozen reference lists, the cohort's unrounded score caps it: live snapshot
  // indexes are rounded to integers, which would move a model that sits just under the cutoff over it.
  const listed = cohortRowOf(model);
  const own = model?.intelligenceIndex;
  const value = listed && Number.isFinite(own) ? Math.min(own, listed.intelligenceIndex) : own;
  const verified = model?.evidenceStatus !== "unscored" && Number.isFinite(value) && value >= 0;
  return { version: FRONTIER_REFERENCE.version, cutoff: FRONTIER_CUTOFF,
    status: verified ? (value >= FRONTIER_CUTOFF ? "frontier" : "non_frontier") : "capability_unverified" };
}

/** The frozen cohort's own row for a model (by normalized id, dated suffix ignored), or null when the cohort does not list it. */
export function cohortRowOf(model) {
  const identity = priceIdentity(String(model?.modelId ?? "").replace(/-\d{8}$/, ""));
  return FRONTIER_REFERENCE.pool.find(row => priceIdentity(row.slug) === identity) ?? null;
}


// Versioned catalog data, not classification rules. Superseded generations retain
// their own price level. Catalog rows override matching reference rows; access and
// enabled-model filters must never redefine the provider's known price levels.
export const FRONTIER_PRICE_REFERENCE = Object.freeze({
  version: "provider-list-price-2026-11-14/v1",
  metric: "inputPlusOutputPerMTok",
  source: "Catalog list prices captured for the 2026-11-14 T9 replay",
  providers: Object.freeze({
    claude: Object.freeze([
      ["claude-fable-5-1", 60], ["claude-fable-5", 60],
      ["claude-opus-5-5", 24], ["claude-sonnet-5-5", 12],
      ["claude-haiku-4-5", 6], ["claude-haiku-5-5", 0.6]
    ].map(Object.freeze)),
    codex: Object.freeze([
      ["gpt-6-astra", 60], ["gpt-6.1-sol", 12],
      ["gpt-6.1-terra", 6], ["gpt-6-luna", 0.6]
    ].map(Object.freeze))
  })
});
const validPrice = value => typeof value === "number" && Number.isFinite(value) && value >= 0;
// Shared with price-tier.js without importing its role-registry dependency.
export function listPriceOf(model) {
  if (!validPrice(model?.priceInputPerMTok) || !validPrice(model?.priceOutputPerMTok)) return null;
  const total = model.priceInputPerMTok + model.priceOutputPerMTok;
  return Number.isFinite(total) ? total : null;
}
const priceIdentity = id => String(id ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-");

/** S9: provider-relative catalog list price, not a general intelligence index. */
export function frontierEvidence(model, catalog = []) {
  const reference = new Map(FRONTIER_PRICE_REFERENCE.providers[model?.adapterId] ?? []);
  const normalizedReference = new Map([...reference].map(([id, price]) => [priceIdentity(id), price]));
  const prices = new Map();
  const normalizedPrices = new Map();
  // Levels belong to observations, not identity keys: normalization must never
  // erase a distinct resource's price or a level retained by the shipped table.
  const levels = new Set(reference.values());
  // The caller supplies the full catalog, not the enabled pool. Keep unpriced
  // catalog rows backed by the reference rather than dropping their generations.
  for (const row of Array.isArray(catalog) ? catalog : []) {
    const price = listPriceOf(row);
    if (row.adapterId === model?.adapterId && price != null) {
      prices.set(row.modelId, price);
      normalizedPrices.set(priceIdentity(row.modelId), price);
      levels.add(price);
    }
  }
  const identity = priceIdentity(model?.modelId);
  const undatedId = String(model?.modelId ?? "").replace(/-\d{8}$/, "");
  const undatedIdentity = priceIdentity(undatedId);
  const price = prices.get(model?.modelId) ?? listPriceOf(model) ?? normalizedPrices.get(identity)
    ?? prices.get(undatedId) ?? normalizedPrices.get(undatedIdentity)
    ?? reference.get(model?.modelId) ?? normalizedReference.get(identity)
    ?? reference.get(undatedId) ?? normalizedReference.get(undatedIdentity) ?? null;
  if (price == null) return indexFrontierEvidence(model);
  levels.add(price);
  const cutoff = levels.size > 1 ? Math.max(...levels) : null;
  return { version: FRONTIER_PRICE_REFERENCE.version, cutoff, price,
    status: cutoff != null && price === cutoff ? "frontier" : "non_frontier" };
}
