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
// imports it).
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

/** Comparable form: lower case, separators as single dashes, Claude generation-first slugs in family-first order. */
function nameKey(value) {
  const key = String(value).trim().toLowerCase().replace(PROVIDER_PREFIX, "")
    .replace(/[\s._/]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
  const reordered = key.match(CLAUDE_GENERATION_FIRST);
  return reordered ? `claude-${reordered[2]}-${reordered[1]}` : key;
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

/**
 * Whether `name`, read by the ordinary name rule alone, names `modelId` exactly (no effort), while the source's alias table sends
 * that name to another catalog id. Today the only case is the AA Haiku 4.5 slug: the alias names the dated release, and the S28
 * automatic candidate is its undated id. The scoring match keeps that undated id scored (S28) and reports it as an alias conflict;
 * resolveExternalModelName itself is unchanged.
 */
export function aliasDivertedName({ source, name, modelId } = {}) {
  const aliases = externalAliasTable(source);
  if (!aliases || typeof name !== "string" || !name.trim() || typeof modelId !== "string" || !modelId) return false;
  const key = nameKey(name);
  return key === nameKey(modelId) && Object.keys(aliases).some((alias) => nameKey(alias) === key && aliases[alias] !== modelId);
}

/**
 * Resolves one external model name to a catalog configuration.
 * @param {{source: string, name: string, catalogIds?: Iterable<string>}} input
 *   catalogIds: the ids of the provider catalogs in use; without them only the alias table can match
 * @returns {{matched: true, source: string, name: string, modelId: string, effort: string|null}
 *   | {matched: false, source: string, name: string|null, reason: string}}
 */
export function resolveExternalModelName({ source, name, catalogIds = [] } = {}) {
  const text = typeof name === "string" ? name : null;
  const reject = (reason) => ({ matched: false, source, name: text, reason });
  const aliases = externalAliasTable(source);
  if (!aliases) return reject(EXTERNAL_NAME_REJECTION.UNKNOWN_SOURCE);
  if (!text || !text.trim()) return reject(EXTERNAL_NAME_REJECTION.EMPTY_NAME);
  const ids = [...new Set([...catalogIds].filter((id) => typeof id === "string" && id))];
  // Whole name first: a catalog id that itself ends in an effort word (for example a "-max" model) is that model, effort unspecified.
  // Only a name that names no catalog id or alias as a whole has its trailing effort split off.
  if (!/\)\s*$/.test(text)) {
    const wholeKey = nameKey(text);
    const wholeAlias = Object.keys(aliases).find((key) => nameKey(key) === wholeKey);
    const wholeIds = wholeAlias ? [] : ids.filter((id) => nameKey(id) === wholeKey);
    if (wholeIds.length > 1) return reject(EXTERNAL_NAME_REJECTION.AMBIGUOUS);
    if (wholeIds.length === 1) return { matched: true, source, name: text, modelId: wholeIds[0], effort: null };
  }
  const split = splitEffort(text);
  if (split.variant !== undefined) return reject(EXTERNAL_NAME_REJECTION.UNRECOGNIZED_VARIANT);
  const matched = (modelId) => ({ matched: true, source, name: text, modelId, effort: split.effort });
  const baseKey = nameKey(split.base);
  const aliasKey = Object.keys(aliases).find((key) => nameKey(key) === baseKey);
  if (aliasKey) return ids.includes(aliases[aliasKey]) ? matched(aliases[aliasKey]) : reject(EXTERNAL_NAME_REJECTION.UNMATCHED);
  const candidates = ids.filter((id) => nameKey(id) === baseKey);
  if (candidates.length > 1) return reject(EXTERNAL_NAME_REJECTION.AMBIGUOUS);
  return candidates.length ? matched(candidates[0]) : reject(EXTERNAL_NAME_REJECTION.UNMATCHED);
}
