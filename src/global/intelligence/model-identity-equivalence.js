// F7: the identity the "at most two roles per model" cap counts.
//
// Two ids of one catalog can name the same physical model: `claude-haiku-4-5` (an alias) and `claude-haiku-4-5-20251001` (a dated
// snapshot). The cap must count them as one model, otherwise the same model could take four roles. This is ONLY the cap identity.
// The evidence and aptitude stores key those ids separately on purpose (evidence was measured under one exact id) and never read
// this module: nothing here changes which evidence belongs to which id.
//
// Equivalence is never guessed from the shape of an id. A trailing eight digit date is stripped only when the catalog itself proves
// the link (rules a to e below). No other token is ever stripped (-5, -high, -max, version digits stay part of the identity), so two
// real versions (opus-5 and opus-5-5, haiku-4-5 and haiku-5-5, gpt-6-sol and gpt-6.1-sol) can never share an identity by accident.
//
//   a. An id is its own identity.
//   b. `${base}-YYYYMMDD` and `${base}` are one model when BOTH ids are in the catalog of the SAME adapter (catalog-backed).
//   c. An undated id with exactly one dated variant in that catalog is that variant: rule b with a single pair.
//   d. Ambiguity fails CLOSED for the cap, that is, toward counting together. An undated id with several dated variants may mean
//      any of them over time, so it shares one bucket with every one of them (the bucket is a union closure, so the alias also
//      bridges the dated variants to each other: two snapshots that are only linked through their alias count as one bucket, the
//      stricter reading). An eight digit suffix that is not a calendar date is ambiguous and is treated as a dated variant of its
//      base when the base is in the catalog. A dated id whose base is absent has nothing to merge with and stays its own identity;
//      a dated id is never merged with another date on its own.
//   e. An explicit identity contract (EXPLICIT_CAP_IDENTITY, empty by default) names groups of ids the catalog cannot prove; every
//      group is one bucket.
//
// Equal ids of different adapters stay one identity (the cap is deliberately cross adapter: the same model reached through two
// subscriptions is one model). A dated and an undated id are merged only inside one adapter's catalog; a link across adapters is not
// proven by any catalog, so it is not made (the provider cap, which counts per adapter, is unaffected either way).

/** Groups of ids declared one physical model by contract. Each group is an array of model ids (normalized like catalog ids). */
export const EXPLICIT_CAP_IDENTITY = Object.freeze([]);

const DATED = /^(.+)-(\d{4})(\d{2})(\d{2})$/;

/** Default normalization of an id: lowercase, runs of non alphanumerics become one hyphen. */
export function normalizeModelId(modelId) {
  return String(modelId ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

/** `{ base, wellFormed }` when the id ends in exactly `-` plus eight digits, else null. Nothing else is ever a date suffix. */
export function splitDatedId(id) {
  const match = DATED.exec(String(id ?? ""));
  if (!match) return null;
  const [, base, year, month, day] = match;
  const m = Number(month), d = Number(day);
  return { base, wellFormed: Number(year) >= 2000 && m >= 1 && m <= 12 && d >= 1 && d <= 31 };
}

/**
 * Cap buckets for a set of entries `{adapterId, modelId}`.
 * @param {Array<{adapterId: string, modelId: string}>} entries - the catalog (the candidate pool the selection already has).
 * @param {{familyOf?: (entry: object) => string, explicit?: ReadonlyArray<ReadonlyArray<string>>}} [options]
 *   `familyOf` is the caller's id normalization (the selection passes its effort-suffix-aware family); `explicit` the identity contract.
 * @returns {{keyOf: (entry: object) => string, add: (entries: Array<object>) => void}} keyOf returns the smallest id of the bucket,
 *   which equals the plain family when nothing merges, so an unaffected pool keeps its exact keys.
 */
export function createCapResolver(entries = [], { familyOf = entry => normalizeModelId(entry.modelId), explicit = EXPLICIT_CAP_IDENTITY } = {}) {
  const byAdapter = new Map();
  let keys = null;
  const add = list => {
    for (const entry of list ?? []) {
      if (!entry || entry.modelId == null) continue;
      const adapterId = String(entry.adapterId ?? "");
      const family = familyOf(entry);
      if (!family) continue;
      const set = byAdapter.get(adapterId) ?? new Set();
      if (!set.has(family)) { set.add(family); keys = null; }
      byAdapter.set(adapterId, set);
    }
  };
  const build = () => {
    const parent = new Map();
    const find = id => {
      if (!parent.has(id)) parent.set(id, id);
      let root = id;
      while (parent.get(root) !== root) root = parent.get(root);
      for (let node = id; parent.get(node) !== root; ) { const next = parent.get(node); parent.set(node, root); node = next; }
      return root;
    };
    const union = (a, b) => {
      const [x, y] = [find(a), find(b)];
      if (x !== y) parent.set(x < y ? y : x, x < y ? x : y); // the smaller id is always the root: deterministic, order independent
    };
    for (const set of byAdapter.values()) {
      for (const id of set) {
        find(id);
        const dated = splitDatedId(id);
        if (dated && set.has(dated.base)) union(id, dated.base); // rules b, c and d (an alias with several snapshots bridges them)
      }
    }
    for (const group of explicit) {
      const ids = group.map(id => familyOf({ modelId: id })).filter(Boolean);
      for (const id of ids) union(ids[0], id);
    }
    return { find };
  };
  const keyOf = entry => {
    add([entry]);
    keys ??= build();
    return keys.find(familyOf(entry));
  };
  add(entries);
  return { keyOf, add };
}

/**
 * The cap identity of one model against a catalog.
 * @param {{adapterId: string, modelId: string}} model
 * @param {Array<{adapterId: string, modelId: string}|string>} catalogIds - catalog entries; a bare string is read as an id of the model's own adapter.
 */
export function capIdentity(model, catalogIds = [], options = {}) {
  const entries = (catalogIds ?? []).map(item => typeof item === "string" ? { adapterId: model.adapterId, modelId: item } : item);
  return createCapResolver(entries, options).keyOf(model);
}
