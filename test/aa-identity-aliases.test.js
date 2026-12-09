// Slice 7 (official-team-readiness T7): one alias table per external source
// (Artificial Analysis slugs, LMArena names). A name resolves to {modelId, effort}
// against the catalog ids, or is rejected with a reason; never a guessed id.
import test from "node:test";
import assert from "node:assert/strict";
import {
  AA_CATALOG_IDENTITIES, EXTERNAL_ALIAS_TABLES, EXTERNAL_NAME_REJECTION, EXTERNAL_NAME_SOURCES, externalAliasTable, resolveExternalModelName
} from "../src/global/intelligence/aa-identity.js";

const CATALOG = ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-4-5", "claude-haiku-4-5-20251001", "gpt-6.1-sol", "gpt-6-astra", "gpt-5.6-luna"];
const AA = EXTERNAL_NAME_SOURCES.ARTIFICIAL_ANALYSIS;
const ARENA = EXTERNAL_NAME_SOURCES.LMARENA;
const resolve = (source, name, catalogIds = CATALOG) => resolveExternalModelName({ source, name, catalogIds });

test("one alias table per source; the AA table is the existing catalog identity table, inverted", () => {
  assert.deepEqual(Object.keys(EXTERNAL_ALIAS_TABLES).sort(), ["artificial-analysis", "lmarena"]);
  assert.deepEqual(externalAliasTable(AA), { "claude-4-5-haiku": "claude-haiku-4-5-20251001" });
  assert.deepEqual(AA_CATALOG_IDENTITIES, { "claude-haiku-4-5-20251001": "claude-4-5-haiku" });
  assert.deepEqual(externalAliasTable(ARENA), {});
  assert.equal(externalAliasTable("openrouter"), null);
});

test("AA slugs keep their effort", () => {
  assert.deepEqual(resolve(AA, "claude-sonnet-5-5-medium"), { matched: true, source: AA, name: "claude-sonnet-5-5-medium", modelId: "claude-sonnet-5-5", effort: "medium" });
  assert.deepEqual(resolve(AA, "gpt-6-1-sol-xhigh"), { matched: true, source: AA, name: "gpt-6-1-sol-xhigh", modelId: "gpt-6.1-sol", effort: "xhigh" });
  assert.deepEqual(resolve(AA, "gpt-6-astra"), { matched: true, source: AA, name: "gpt-6-astra", modelId: "gpt-6-astra", effort: null });
  // Explicit alias first: the AA Haiku 4.5 slug names the dated catalog release, never the undated sibling.
  assert.deepEqual(resolve(AA, "claude-4-5-haiku-high"), { matched: true, source: AA, name: "claude-4-5-haiku-high", modelId: "claude-haiku-4-5-20251001", effort: "high" });
});

test("LMArena names keep their effort", () => {
  assert.deepEqual(resolve(ARENA, "Claude Opus 5.5 (Max)"), { matched: true, source: ARENA, name: "Claude Opus 5.5 (Max)", modelId: "claude-opus-5-5", effort: "max" });
  assert.deepEqual(resolve(ARENA, "GPT-6.1 Sol (Medium)"), { matched: true, source: ARENA, name: "GPT-6.1 Sol (Medium)", modelId: "gpt-6.1-sol", effort: "medium" });
  assert.deepEqual(resolve(ARENA, "gpt-5.6-luna-high"), { matched: true, source: ARENA, name: "gpt-5.6-luna-high", modelId: "gpt-5.6-luna", effort: "high" });
});

test("unmatched, ambiguous, variant and garbage names are rejected with a reason", () => {
  const reject = (source, name, reason, catalogIds) => assert.deepEqual(resolve(source, name, catalogIds), { matched: false, source, name, reason }, String(name));
  reject(AA, "claude-opus-6-high", EXTERNAL_NAME_REJECTION.UNMATCHED);
  reject(ARENA, "Claude Opus 5.5 (Thinking)", EXTERNAL_NAME_REJECTION.UNRECOGNIZED_VARIANT);
  reject(AA, "", EXTERNAL_NAME_REJECTION.EMPTY_NAME);
  reject(AA, "   ", EXTERNAL_NAME_REJECTION.EMPTY_NAME);
  reject(ARENA, "???", EXTERNAL_NAME_REJECTION.UNMATCHED);
  reject(AA, "gpt-6-1-sol", EXTERNAL_NAME_REJECTION.AMBIGUOUS, ["gpt-6.1-sol", "gpt-6-1-sol"]);
  reject(AA, "gpt-6-astra", EXTERNAL_NAME_REJECTION.UNMATCHED, []);
  reject("openrouter", "gpt-6-astra", EXTERNAL_NAME_REJECTION.UNKNOWN_SOURCE);
  assert.deepEqual(resolveExternalModelName({ source: AA, name: 42, catalogIds: CATALOG }), { matched: false, source: AA, name: null, reason: EXTERNAL_NAME_REJECTION.EMPTY_NAME });
  // An alias whose target is not in the catalog is not guessed either.
  reject(AA, "claude-4-5-haiku", EXTERNAL_NAME_REJECTION.UNMATCHED, ["claude-haiku-4-5"]);
});
