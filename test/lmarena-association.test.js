// Official Team Readiness T7 (alias association): resolveExternalModelName is the resolver of the LMArena rows and of the
// Artificial Analysis rawSlug association, over the provider catalogs in use. A name that matches nothing is rejected with
// its reason and stays visible; nothing is guessed and LMArena keeps no numeric weight (D2). Offline: fixtures only.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  associateArtificialAnalysisRows, associateLmarenaRows, externalNameResolver, resolveLmarenaRows
} from "../src/global/intelligence/model-capability-registry-sources.js";
import { EXTERNAL_NAME_SOURCES } from "../src/global/intelligence/aa-identity.js";

const catalogs = [
  { adapterId: "claude", models: [{ id: "claude-opus-5-5" }, { id: "claude-sonnet-5-5" }, { id: "claude-haiku-4-5-20251001" }] },
  { adapterId: "codex", models: [{ id: "gpt-6.1-sol" }, { id: "gpt-6.1-sol-mini" }] }
];

async function arenaRows() {
  const data = JSON.parse(await readFile(new URL("./fixtures/evidence/lmarena-datasets-server.json", import.meta.url), "utf8"));
  const signals = { agent_capability: "agent_capability", webdev: "webdev", text: "text:coding" };
  // The fixture keeps the live schemas: agent_capability publishes index_score and session_count, the others rating and vote_count.
  return Object.entries(data).flatMap(([config, doc]) => doc.rows.map(({ row }) => row)
    .filter(row => config !== "text" || row.category === "coding")
    .map(row => ({ signal: signals[config], config, modelName: row.model_name, rating: row.rating ?? row.index_score,
      voteCount: row.vote_count ?? row.session_count ?? null })));
}

test("T7: the LMArena resolver is resolveExternalModelName over the catalogs in use; the effort a name carries is kept", async () => {
  const resolveName = externalNameResolver(EXTERNAL_NAME_SOURCES.LMARENA, catalogs);
  const { matched, rejected } = resolveLmarenaRows(await arenaRows(), catalogs, resolveName);
  assert.deepEqual(matched.map(entry => [entry.row.signal, entry.row.modelName, entry.adapterId, entry.modelId, entry.effort]), [
    ["agent_capability", "Claude Opus 5.5 (Max)", "claude", "claude-opus-5-5", "max"],
    ["agent_capability", "GPT-6.1 Sol (Medium)", "codex", "gpt-6.1-sol", "medium"],
    ["webdev", "gpt-6.1-sol", "codex", "gpt-6.1-sol", null],
    ["text:coding", "claude-opus-5-5", "claude", "claude-opus-5-5", null],
    ["text:coding", "gpt-6.1-sol", "codex", "gpt-6.1-sol", null]
  ]);
  assert.deepEqual(rejected, [
    { modelName: "open-model-x", signal: "agent_capability", reason: "unmatched_name" },
    { modelName: "claude-opus-5-5-thinking", signal: "webdev", reason: "unmatched_name" }
  ]);
});

test("T7: the resolver's own rejection reason reaches the LMArena record (ambiguous, unrecognized variant), never a guess", () => {
  const ambiguous = [{ adapterId: "claude", models: [{ id: "model-x" }] }, { adapterId: "codex", models: [{ id: "model.x" }] }];
  const rows = [
    { signal: "webdev", modelName: "Model X", rating: 1200 },
    { signal: "webdev", modelName: "claude-opus-5-5 (preview)", rating: 1300 }
  ];
  const ambiguousResult = resolveLmarenaRows(rows.slice(0, 1), ambiguous, externalNameResolver(EXTERNAL_NAME_SOURCES.LMARENA, ambiguous));
  assert.deepEqual(ambiguousResult, { matched: [], rejected: [{ modelName: "Model X", signal: "webdev", reason: "ambiguous_name" }] });
  const variant = resolveLmarenaRows(rows.slice(1), catalogs, externalNameResolver(EXTERNAL_NAME_SOURCES.LMARENA, catalogs));
  assert.deepEqual(variant.rejected, [{ modelName: "claude-opus-5-5 (preview)", signal: "webdev", reason: "unrecognized_variant" }]);
  // Without a resolver the existing seam still rejects every row as alias_table_pending (unchanged).
  assert.deepEqual(resolveLmarenaRows(rows, catalogs).rejected.map(entry => entry.reason), ["alias_table_pending", "alias_table_pending"]);
});

test("T7: the LMArena association lists matched configurations and every unmatched name with its reason; no numeric weight", async () => {
  const association = associateLmarenaRows(await arenaRows(), catalogs);
  assert.equal(association.weight, null);
  assert.deepEqual(association.matched.map(entry => [entry.name, entry.signal, entry.configurationKey, entry.rating]), [
    ["Claude Opus 5.5 (Max)", "agent_capability", "claude::claude-opus-5-5::max", 1412.3],
    ["GPT-6.1 Sol (Medium)", "agent_capability", "codex::gpt-6.1-sol::medium", 1398.7],
    ["gpt-6.1-sol", "webdev", "codex::gpt-6.1-sol", 1460.2],
    ["claude-opus-5-5", "text:coding", "claude::claude-opus-5-5", 1470],
    ["gpt-6.1-sol", "text:coding", "codex::gpt-6.1-sol", 1455]
  ]);
  assert.deepEqual(association.unmatched, [
    { name: "open-model-x", signal: "agent_capability", reason: "unmatched_name" },
    { name: "claude-opus-5-5-thinking", signal: "webdev", reason: "unmatched_name" }
  ]);
});

test("T7: the Artificial Analysis rawSlug association uses the same resolver: alias table, effort suffix, unmatched kept", () => {
  const aaModels = [
    { slug: "claude-sonnet-5-5", rawSlug: "claude-sonnet-5-5-medium", name: "Claude Sonnet 5.5" },
    { slug: "gpt-6-1-sol", rawSlug: "gpt-6-1-sol-xhigh", name: "GPT-6.1 Sol" },
    { slug: "claude-4-5-haiku", rawSlug: "claude-4-5-haiku", name: "Claude Haiku 4.5" },
    { slug: "llama-9-405b", rawSlug: "llama-9-405b", name: "Llama 9" },
    { slug: "older-row-without-raw-slug", name: "Older" },
    { name: "no slug at all" }
  ];
  const association = associateArtificialAnalysisRows(aaModels, catalogs);
  assert.deepEqual(association.matched, [
    { name: "claude-sonnet-5-5-medium", adapterId: "claude", modelId: "claude-sonnet-5-5", effort: "medium", configurationKey: "claude::claude-sonnet-5-5::medium" },
    { name: "gpt-6-1-sol-xhigh", adapterId: "codex", modelId: "gpt-6.1-sol", effort: "xhigh", configurationKey: "codex::gpt-6.1-sol::xhigh" },
    { name: "claude-4-5-haiku", adapterId: "claude", modelId: "claude-haiku-4-5-20251001", effort: null, configurationKey: "claude::claude-haiku-4-5-20251001" }
  ]);
  assert.deepEqual(association.unmatched, [
    { name: "llama-9-405b", reason: "unmatched_name" },
    { name: "older-row-without-raw-slug", reason: "unmatched_name" },
    { name: null, reason: "empty_name" }
  ]);
});
