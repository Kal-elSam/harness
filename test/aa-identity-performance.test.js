// Router latency (m2-delegation-recovery T6, B1): the external-name resolver keys every catalog id once per id set and memoizes the
// pure name key, so reading the routing evidence no longer re-normalizes the catalog for each of the AA rows. The result of every
// name must stay exactly what the uncached algorithm answered, and nothing may leak between id sets.
import test from "node:test";
import assert from "node:assert/strict";
import {
  EXTERNAL_ALIAS_TABLES, EXTERNAL_NAME_REJECTION, EXTERNAL_NAME_SOURCES, externalAliasTable, externalModelNameResolver, resolveExternalModelName
} from "../src/global/intelligence/aa-identity.js";

const AA = EXTERNAL_NAME_SOURCES.ARTIFICIAL_ANALYSIS;
const ARENA = EXTERNAL_NAME_SOURCES.LMARENA;
const IDS_A = ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-4-5", "claude-haiku-4-5-20251001", "gpt-6.1-sol", "gpt-6-astra", "gpt-5.6-luna", "gpt-5.1-codex-max"];
const IDS_B = ["gpt-6.1-sol", "gpt-6-1-sol", "claude-haiku-4-5", "gpt-5.1-codex-max", "gpt-5.1-codex"];
const IDS_C = [];

// The pre-memoization algorithm, verbatim, as the oracle: every key recomputed for every call.
const EFFORT_WORDS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
function oracleKey(value) {
  const key = String(value).trim().toLowerCase().replace(/^(?:anthropic|openai)\//, "")
    .replace(/[\s._/]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
  const reordered = key.match(/^claude-(\d+(?:-\d+)?)-(opus|sonnet|fable|haiku)$/);
  return reordered ? `claude-${reordered[2]}-${reordered[1]}` : key;
}
function oracleSplit(name) {
  let base = name.trim();
  let effort = null;
  const paren = base.match(/^(.*?)\s*\(([^()]*)\)\s*$/);
  if (paren) {
    const word = paren[2].trim().toLowerCase();
    if (!EFFORT_WORDS.has(word)) return { variant: word };
    base = paren[1];
    effort = word;
  }
  const tokens = oracleKey(base).split("-");
  if (!effort && tokens.length > 1 && EFFORT_WORDS.has(tokens[tokens.length - 1])) {
    effort = tokens.pop();
    base = tokens.join("-");
  }
  return { base, effort };
}
function oracle({ source, name, catalogIds = [] }) {
  const text = typeof name === "string" ? name : null;
  const reject = (reason) => ({ matched: false, source, name: text, reason });
  const aliases = externalAliasTable(source);
  if (!aliases) return reject(EXTERNAL_NAME_REJECTION.UNKNOWN_SOURCE);
  if (!text || !text.trim()) return reject(EXTERNAL_NAME_REJECTION.EMPTY_NAME);
  const ids = [...new Set([...catalogIds].filter((id) => typeof id === "string" && id))];
  if (!/\)\s*$/.test(text)) {
    const wholeKey = oracleKey(text);
    const wholeAlias = Object.keys(aliases).find((key) => oracleKey(key) === wholeKey);
    const wholeIds = wholeAlias ? [] : ids.filter((id) => oracleKey(id) === wholeKey);
    if (wholeIds.length > 1) return reject(EXTERNAL_NAME_REJECTION.AMBIGUOUS);
    if (wholeIds.length === 1) return { matched: true, source, name: text, modelId: wholeIds[0], effort: null };
  }
  const split = oracleSplit(text);
  if (split.variant !== undefined) return reject(EXTERNAL_NAME_REJECTION.UNRECOGNIZED_VARIANT);
  const matched = (modelId) => ({ matched: true, source, name: text, modelId, effort: split.effort });
  const baseKey = oracleKey(split.base);
  const aliasKey = Object.keys(aliases).find((key) => oracleKey(key) === baseKey);
  if (aliasKey) return ids.includes(aliases[aliasKey]) ? matched(aliases[aliasKey]) : reject(EXTERNAL_NAME_REJECTION.UNMATCHED);
  const candidates = ids.filter((id) => oracleKey(id) === baseKey);
  if (candidates.length > 1) return reject(EXTERNAL_NAME_REJECTION.AMBIGUOUS);
  return candidates.length ? matched(candidates[0]) : reject(EXTERNAL_NAME_REJECTION.UNMATCHED);
}

const NAMES = [
  "claude-sonnet-5-5", "claude-sonnet-5-5-medium", "Claude Opus 5.5 (Max)", "anthropic/claude-opus-5-5", "claude-5-5-opus", // whole, effort split, parenthesized, prefixed, generation-first
  "claude-4-5-haiku", "claude-4-5-haiku-high", "claude-haiku-4-5", "claude-haiku-4-5-20251001", // alias and its siblings
  "gpt-6-1-sol", "gpt-6.1-sol", "gpt-6-1-sol-xhigh", "GPT-6.1 Sol (Medium)", // ambiguous under IDS_B
  "gpt-5-1-codex-max", "gpt-5.1-codex-max", "gpt-5-1-codex-max-high", "gpt-5.1-codex", // a catalog id that itself ends in an effort word
  "Claude Opus 5.5 (Thinking)", "claude-opus-6-high", "???", "", "   ", 42, null, undefined // unrecognized variant, unmatched, empty, not a string
];

test("B1: the resolver answers exactly what the uncached algorithm answered, for every name, source and id set", () => {
  for (const source of [AA, ARENA, "openrouter"]) {
    for (const catalogIds of [IDS_A, IDS_B, IDS_C]) {
      const resolver = externalModelNameResolver({ source, catalogIds });
      for (const name of NAMES) {
        const expected = oracle({ source, name, catalogIds });
        assert.deepEqual(resolver(name), expected, `${source} ${JSON.stringify(name)} ${catalogIds.length} ids`);
        assert.deepEqual(resolveExternalModelName({ source, name, catalogIds }), expected, `single ${source} ${JSON.stringify(name)}`);
        // A repeated name is answered again, never from a stale record.
        assert.deepEqual(resolver(name), expected, `repeat ${source} ${JSON.stringify(name)}`);
      }
    }
  }
});

test("B1: the answers cover whole-name, effort-split, alias, ambiguous, unmatched and unrecognized-variant names", () => {
  const rejected = (reason) => ({ matched: false, source: AA, reason });
  const pick = (record) => ({ matched: record.matched, modelId: record.modelId, effort: record.effort, reason: record.reason });
  const a = externalModelNameResolver({ source: AA, catalogIds: IDS_A });
  assert.deepEqual(pick(a("gpt-5-1-codex-max")), { matched: true, modelId: "gpt-5.1-codex-max", effort: null, reason: undefined });
  assert.deepEqual(pick(a("claude-sonnet-5-5-medium")), { matched: true, modelId: "claude-sonnet-5-5", effort: "medium", reason: undefined });
  assert.deepEqual(pick(a("claude-4-5-haiku-high")), { matched: true, modelId: "claude-haiku-4-5-20251001", effort: "high", reason: undefined });
  assert.equal(a("claude-opus-6-high").reason, rejected(EXTERNAL_NAME_REJECTION.UNMATCHED).reason);
  assert.equal(externalModelNameResolver({ source: ARENA, catalogIds: IDS_A })("Claude Opus 5.5 (Thinking)").reason, EXTERNAL_NAME_REJECTION.UNRECOGNIZED_VARIANT);
  assert.equal(externalModelNameResolver({ source: AA, catalogIds: IDS_B })("gpt-6-1-sol").reason, EXTERNAL_NAME_REJECTION.AMBIGUOUS);
});

test("B1: nothing leaks between id sets, and a mutated id list is read again by the next resolution", () => {
  // The same name under three id sets: the memoized key is shared, the answer is not.
  assert.equal(resolveExternalModelName({ source: AA, name: "gpt-6-1-sol", catalogIds: ["gpt-6.1-sol"] }).modelId, "gpt-6.1-sol");
  assert.equal(resolveExternalModelName({ source: AA, name: "gpt-6-1-sol", catalogIds: ["gpt-6.1-sol", "gpt-6-1-sol"] }).reason, EXTERNAL_NAME_REJECTION.AMBIGUOUS);
  assert.equal(resolveExternalModelName({ source: AA, name: "gpt-6-1-sol", catalogIds: [] }).reason, EXTERNAL_NAME_REJECTION.UNMATCHED);
  assert.equal(resolveExternalModelName({ source: AA, name: "gpt-6-1-sol", catalogIds: ["gpt-6.1-sol"] }).modelId, "gpt-6.1-sol");
  // One live list mutated between two resolutions: each resolution reads the list as it is then.
  const live = ["claude-opus-5-5"];
  assert.equal(resolveExternalModelName({ source: AA, name: "claude-4-5-haiku", catalogIds: live }).reason, EXTERNAL_NAME_REJECTION.UNMATCHED);
  live.push("claude-haiku-4-5-20251001");
  assert.equal(resolveExternalModelName({ source: AA, name: "claude-4-5-haiku", catalogIds: live }).modelId, "claude-haiku-4-5-20251001");
  live.length = 0;
  assert.equal(resolveExternalModelName({ source: AA, name: "claude-4-5-haiku", catalogIds: live }).reason, EXTERNAL_NAME_REJECTION.UNMATCHED);
  // A resolver is bound to the ids it was made with: another resolver over other ids answers its own set.
  const first = externalModelNameResolver({ source: AA, catalogIds: ["claude-opus-5-5"] });
  const second = externalModelNameResolver({ source: AA, catalogIds: ["claude-sonnet-5-5"] });
  assert.equal(first("claude-opus-5-5").matched, true);
  assert.equal(second("claude-opus-5-5").matched, false);
  assert.equal(second("claude-sonnet-5-5").matched, true);
  assert.equal(first("claude-sonnet-5-5").matched, false);
});

test("B1: the alias tables are frozen, so no cached alias key can go stale", () => {
  assert.equal(Object.isFrozen(EXTERNAL_ALIAS_TABLES), true);
  for (const source of Object.keys(EXTERNAL_ALIAS_TABLES)) assert.equal(Object.isFrozen(externalAliasTable(source)), true, source);
  assert.throws(() => { externalAliasTable(AA)["claude-5-5-opus-alias"] = "claude-opus-5-5"; }, TypeError);
});

test("B1: a resolver keys its catalog ids once, however many names it resolves", () => {
  let iterations = 0;
  const catalogIds = { *[Symbol.iterator]() { iterations += 1; yield* IDS_A; } };
  const resolver = externalModelNameResolver({ source: AA, catalogIds });
  assert.equal(iterations, 0, "lazy: nothing is read before the first name");
  for (let i = 0; i < 300; i += 1) resolver(`claude-sonnet-5-5-variant-${i}`);
  assert.equal(resolver("claude-sonnet-5-5-low").modelId, "claude-sonnet-5-5");
  assert.equal(iterations, 1);
});

test("B1: the name memo is bounded and stays correct after it is dropped", () => {
  const resolver = externalModelNameResolver({ source: AA, catalogIds: IDS_A });
  for (let i = 0; i < 20000; i += 1) resolver(`model-${i}`);
  for (const name of NAMES) assert.deepEqual(resolver(name), oracle({ source: AA, name, catalogIds: IDS_A }), JSON.stringify(name));
});
