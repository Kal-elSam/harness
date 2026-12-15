// Catalog identities only: prices and benchmark values always come from AA.
// This dated Claude catalog ID names the same Haiku 4.5 release as AA's slug.
export const AA_CATALOG_IDENTITIES = Object.freeze({
  "claude-haiku-4-5-20251001": "claude-4-5-haiku"
});

// External model names (slice 7, official-team-readiness T7). One explicit alias
// table per external source maps a name to a catalog id; any other name resolves
// only when its normalized form equals exactly one catalog id. The effort a name
// carries (a trailing word or a parenthesized one) is kept, never discarded. An
// unmatched, ambiguous or unrecognized name is a rejected record with a reason,
// never a guessed id. This module stays dependency-free (model-intelligence.js
// imports it): every relation it needs, such as the alias equivalence below, is passed in as data.
export const EXTERNAL_NAME_SOURCES = Object.freeze({ ARTIFICIAL_ANALYSIS: "artificial-analysis", LMARENA: "lmarena" });

export const EXTERNAL_NAME_REJECTION = Object.freeze({
  UNKNOWN_SOURCE: "unknown_source",
  EMPTY_NAME: "empty_name",
  UNMATCHED: "unmatched_name",
  AMBIGUOUS: "ambiguous_name",
  UNRECOGNIZED_VARIANT: "unrecognized_variant"
});

const invert = (table) => Object.freeze(Object.fromEntries(Object.entries(table).map(([catalogId, name]) => [name, catalogId])));

/** External name -> catalog id, per source. The AA table is AA_CATALOG_IDENTITIES inverted, so both stay one table. */
export const EXTERNAL_ALIAS_TABLES = Object.freeze({
  [EXTERNAL_NAME_SOURCES.ARTIFICIAL_ANALYSIS]: invert(AA_CATALOG_IDENTITIES),
  [EXTERNAL_NAME_SOURCES.LMARENA]: Object.freeze({})
});

/** The alias table of one source, or null for a source without one. */
export function externalAliasTable(source) {
  return Object.hasOwn(EXTERNAL_ALIAS_TABLES, source) ? EXTERNAL_ALIAS_TABLES[source] : null;
}

const EFFORT_WORDS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
const PROVIDER_PREFIX = /^(?:anthropic|openai)\//;
const CLAUDE_GENERATION_FIRST = /^claude-(\d+(?:-\d+)?)-(opus|sonnet|fable|haiku)$/;

// nameKey is pure in its input and sits on the hot path of every external-name resolution (each alias key and catalog id is keyed for
// every row of an external source), so its results are memoized. The memo is bounded: past the limit it is dropped, never grown.
const NAME_KEY_MEMO_LIMIT = 16384;
const nameKeyMemo = new Map();

/** Comparable form: lower case, separators as single dashes, Claude generation-first slugs in family-first order. */
function nameKey(value) {
  const text = String(value);
  const memoized = nameKeyMemo.get(text);
  if (memoized !== undefined) return memoized;
  const key = text.trim().toLowerCase().replace(PROVIDER_PREFIX, "")
    .replace(/[\s._/]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
  const reordered = key.match(CLAUDE_GENERATION_FIRST);
  const result = reordered ? `claude-${reordered[2]}-${reordered[1]}` : key;
  if (nameKeyMemo.size >= NAME_KEY_MEMO_LIMIT) nameKeyMemo.clear();
  nameKeyMemo.set(text, result);
  return result;
}

/** Splits the effort off a name: "(Max)" or a trailing "-high". Returns {base, effort} or {variant} for a non-effort parenthesis. */
function splitEffort(name) {
  let base = name.trim();
  let effort = null;
  const paren = base.match(/^(.*?)\s*\(([^()]*)\)\s*$/);
  if (paren) {
    const word = paren[2].trim().toLowerCase();
    if (!EFFORT_WORDS.has(word)) return { variant: word };
    base = paren[1];
    effort = word;
  }
  const tokens = nameKey(base).split("-");
  if (!effort && tokens.length > 1 && EFFORT_WORDS.has(tokens[tokens.length - 1])) {
    effort = tokens.pop();
    base = tokens.join("-");
  }
  return { base, effort };
}

// Alias equivalence (official-team-readiness L8): an undated Claude alias and the dated snapshot it points to are the same physical
// model. The relation is data handed in by the caller, never imported here: the Anthropic published identities (the overview's alias
// column, read by the T2 adapter) first; with no published data, the documented Claude list relation, marked `fallback`.
export const ALIAS_EQUIVALENCE_SOURCE = Object.freeze({ PUBLISHED: "anthropic-docs", DOCUMENTED: "documented-claude-models" });

const CLAUDE_MODEL_ID = /^claude-[a-z0-9-]+$/;
const DATED_SUFFIX = /^(claude-[a-z0-9-]+)-(\d{8})$/;
const isClaudeId = (value) => typeof value === "string" && CLAUDE_MODEL_ID.test(value);
const byAlias = (a, b) => a.alias.localeCompare(b.alias) || a.snapshot.localeCompare(b.snapshot);

/**
 * The published alias map from the Anthropic published pages result (`readAnthropicDocs`: `{entries: [{id, alias}], fetchedAt}`):
 * one pair per entry whose alias differs from its id. Null when the result has no entries (no published data).
 * @returns {{source: string, fallback: false, fetchedAt: string|null, pairs: Array<{alias: string, snapshot: string}>}|null}
 */
export function aliasEquivalenceFromPublished(published) {
  const entries = Array.isArray(published?.entries) ? published.entries : [];
  if (!entries.length) return null;
  const pairs = entries.filter((entry) => isClaudeId(entry?.id) && isClaudeId(entry?.alias) && entry.alias !== entry.id)
    .map((entry) => ({ alias: entry.alias, snapshot: entry.id })).sort(byAlias);
  return { source: ALIAS_EQUIVALENCE_SOURCE.PUBLISHED, fallback: false, fetchedAt: typeof published.fetchedAt === "string" ? published.fetchedAt : null, pairs };
}

/**
 * The fallback alias map from the documented Claude list (`readClaudeModels().models`): a dated id (`<base>-YYYYMMDD`) whose undated
 * base is listed with the same display name is that base's snapshot. Null when the list relates no pair.
 * @returns {{source: string, fallback: true, fetchedAt: null, pairs: Array<{alias: string, snapshot: string}>}|null}
 */
export function aliasEquivalenceFromDocumented(models) {
  const list = (Array.isArray(models) ? models : []).filter((entry) => isClaudeId(entry?.id));
  const nameOf = new Map(list.map((entry) => [entry.id, entry.displayName ?? null]));
  const pairs = [];
  for (const entry of list) {
    const base = entry.id.match(DATED_SUFFIX)?.[1];
    if (base && nameOf.has(base) && nameOf.get(base) != null && nameOf.get(base) === entry.displayName) pairs.push({ alias: base, snapshot: entry.id });
  }
  return pairs.length ? { source: ALIAS_EQUIVALENCE_SOURCE.DOCUMENTED, fallback: true, fetchedAt: null, pairs: pairs.sort(byAlias) } : null;
}

/** The ids the alias map makes the same physical model as `modelId` (itself excluded). */
export function equivalentModelIds(modelId, equivalence) {
  const out = new Set();
  for (const pair of Array.isArray(equivalence?.pairs) ? equivalence.pairs : []) {
    if (pair?.alias === modelId && isClaudeId(pair.snapshot)) out.add(pair.snapshot);
    if (pair?.snapshot === modelId && isClaudeId(pair.alias)) out.add(pair.alias);
  }
  return [...out];
}

/**
 * The resolver of one source over one set of catalog ids: `name => record` (the record resolveExternalModelName documents). The id
 * index (normalized id -> ids, in first-seen order) is built once, lazily, on the first name that needs it, so resolving many names
 * (an external source's rows) keys each catalog id once instead of once per name. Nothing is cached across calls of this function: a
 * different id set or alias table always gets its own index, and every record is a fresh object.
 * @param {{source: string, catalogIds?: Iterable<string>}} input
 * @returns {(name: string) => object}
 */
export function externalModelNameResolver({ source, catalogIds = [] } = {}) {
  let idsByKey = null;
  const index = () => {
    if (idsByKey) return idsByKey;
    idsByKey = new Map();
    for (const id of new Set([...catalogIds].filter((candidate) => typeof candidate === "string" && candidate))) {
      const idKey = nameKey(id);
      const bucket = idsByKey.get(idKey);
      if (bucket) bucket.push(id); else idsByKey.set(idKey, [id]);
    }
    return idsByKey;
  };
  return (name) => {
    const text = typeof name === "string" ? name : null;
    const reject = (reason) => ({ matched: false, source, name: text, reason });
    const aliases = externalAliasTable(source);
    if (!aliases) return reject(EXTERNAL_NAME_REJECTION.UNKNOWN_SOURCE);
    if (!text || !text.trim()) return reject(EXTERNAL_NAME_REJECTION.EMPTY_NAME);
    const byKey = index();
    const idsFor = (key) => byKey.get(key) ?? [];
    // Whole name first: a catalog id that itself ends in an effort word (for example a "-max" model) is that model, effort unspecified.
    // Only a name that names no catalog id or alias as a whole has its trailing effort split off.
    if (!/\)\s*$/.test(text)) {
      const wholeKey = nameKey(text);
      const wholeAlias = Object.keys(aliases).find((key) => nameKey(key) === wholeKey);
      const wholeIds = wholeAlias ? [] : idsFor(wholeKey);
      if (wholeIds.length > 1) return reject(EXTERNAL_NAME_REJECTION.AMBIGUOUS);
      if (wholeIds.length === 1) return { matched: true, source, name: text, modelId: wholeIds[0], effort: null };
    }
    const split = splitEffort(text);
    if (split.variant !== undefined) return reject(EXTERNAL_NAME_REJECTION.UNRECOGNIZED_VARIANT);
    const matched = (modelId) => ({ matched: true, source, name: text, modelId, effort: split.effort });
    const baseKey = nameKey(split.base);
    const aliasKey = Object.keys(aliases).find((key) => nameKey(key) === baseKey);
    if (aliasKey) return idsFor(nameKey(aliases[aliasKey])).includes(aliases[aliasKey]) ? matched(aliases[aliasKey]) : reject(EXTERNAL_NAME_REJECTION.UNMATCHED);
    const candidates = idsFor(baseKey);
    if (candidates.length > 1) return reject(EXTERNAL_NAME_REJECTION.AMBIGUOUS);
    return candidates.length ? matched(candidates[0]) : reject(EXTERNAL_NAME_REJECTION.UNMATCHED);
  };
}

/**
 * Resolves one external model name to a catalog configuration.
 * @param {{source: string, name: string, catalogIds?: Iterable<string>}} input
 *   catalogIds: the ids of the provider catalogs in use; without them only the alias table can match
 * @returns {{matched: true, source: string, name: string, modelId: string, effort: string|null}
 *   | {matched: false, source: string, name: string|null, reason: string}}
 */
export function resolveExternalModelName({ source, name, catalogIds = [] } = {}) {
  return externalModelNameResolver({ source, catalogIds })(name);
}
