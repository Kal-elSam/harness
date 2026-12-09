#!/usr/bin/env node
// Maintainer tool: builds the standard team lists (src/global/intelligence/standard-team.json) from evidence.
// Offline and deterministic: it reads three files, never the network, never a model, and never the home directory.
//
//   node scripts/build-standard-team.mjs --aa <model-intelligence.json> --openrouter <benchmarks.json>
//        [--catalog <catalog.json>] [--version <id>] [--generated-at <ISO date>] [--write] [--out <path>]
//
// Class-only refresh: --reclassify <standard-team.json> [--version <id>] [--write]
// Preserves the maintained ranks, removes incompatible entries and puts frontier entries last.
// Does not invent scores or add candidates; use the evidence build to refresh preference lists.
//
// Inputs
//   --aa          an Artificial Analysis model snapshot ({ fetchedAt, models: [...] }, the format of model-intelligence.json)
//   --openrouter  an OpenRouter benchmarks file: the raw response ({ data: [...] }) or the stored snapshot ({ rows: [...] })
//   --catalog     { "<adapterId>": ["<modelId>", ...] }; the order is the maintainers' own preference
//   --version     the list version; defaults to YYYY.MM.DD of the generated date
//   --generated-at the list date; defaults to the snapshot's fetchedAt, so the same inputs give the same output
//   --write       writes the data file; without it the JSON is only printed
//
// Per role the catalog models that are compatible with the role class (a frontier model is never listed for a labor
// role) are ordered in tiers, cheapest first by the efficient builder's own cost measure so the default saves quota:
//   A  evidence in every primary capability and a fit at the role floor; B  a computed fit that does not qualify (models
//   without a gap first); C  no usable fit (unknown cost last). The catalog order breaks the remaining ties.
// An authority role is ordered by fit alone.
// Owner decision ("vamos con B"): execution roles keep the cost order above; a cell lead or an independent review role
// (registry fields `cellLead` and `independentReview`) orders tier A by capability: the Artificial Analysis intelligence index,
// highest first, then higher fit, then cheapest. The index is used instead of the fit alone because the fit is not comparable
// across model generations: older models still carry the frozen Artificial Analysis coding index (hundred scale) while current
// models only have a design-arena win rate, so the fit would rank last year's models first. The intelligence index is published
// for every model of every generation. A tier A model without an index follows the indexed ones. Models in the provider's
// frontier price level go after every non-frontier entry, across evidence tiers.
// The authority role contains only frontier entries and remains ordered by fit.
import { readFileSync, writeFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createCapabilityRegistry } from "../src/global/intelligence/model-capability-registry.js";
import { ingestArtificialAnalysisEvidence, ingestOpenRouterBenchmarksEvidence } from "../src/global/intelligence/model-capability-registry-sources.js";
import { scoreAvailableModels, roleFitByModel, resolveTotalPrice } from "../src/global/intelligence/model-intelligence.js";
import { hasCapabilityEvidence } from "../src/global/intelligence/capability-scoring.js";
import { ROLE_REGISTRY, isModelCompatibleWithRole } from "../src/global/intelligence/role-registry.js";
import { primaryCapabilities, roleDemandFloor } from "../src/global/intelligence/role-demand.js";
import { frontierEvidence } from "../src/global/intelligence/frontier-reference.js";
import { STANDARD_TEAM_SCHEMA_VERSION, normalizeStandardTeam, standardTeamRoleIds } from "../src/global/intelligence/standard-team.js";

export const DEFAULT_CATALOG = Object.freeze({
  claude: ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-opus-5", "claude-sonnet-5", "claude-haiku-4-5",
    "claude-haiku-4-5-20251001", "claude-fable-5-1", "claude-fable-5", "claude-opus-4-8", "claude-opus-4-7", "claude-opus-4-6", "claude-sonnet-4-6"],
  codex: ["gpt-6.1-sol", "gpt-6-astra", "gpt-6.1-terra", "gpt-6-sol", "gpt-6-luna", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna"]
});

const DEFAULT_OUTPUT = resolve(dirname(fileURLToPath(import.meta.url)), "../src/global/intelligence/standard-team.json");
const keyOf = model => `${model.adapterId}::${model.modelId}`;
const totalPrice = model => Number.isFinite(model.priceInputPerMTok) ? model.priceInputPerMTok + (Number.isFinite(model.priceOutputPerMTok) ? model.priceOutputPerMTok : 0) : null;

/** Rows of an OpenRouter benchmarks file: the raw response (`data`) or the stored snapshot (`rows`). */
export function openRouterRows(document) {
  if (Array.isArray(document?.data)) return document.data;
  if (Array.isArray(document?.rows)) return document.rows;
  throw new Error("The OpenRouter benchmarks file needs a `data` array (raw response) or a `rows` array (stored snapshot).");
}

/** The read time an OpenRouter stored snapshot states for itself (`fetchedAt`), else null: a raw response carries none. */
export function openRouterFetchedAt(document) {
  return typeof document?.fetchedAt === "string" && document.fetchedAt ? document.fetchedAt : null;
}

function normalizeCatalog(catalog) {
  const entries = Object.entries(catalog ?? {});
  if (!entries.length) throw new Error("The catalog needs at least one provider with models.");
  for (const [adapterId, ids] of entries) {
    if (!Array.isArray(ids) || ids.some(id => typeof id !== "string" || !id)) throw new Error(`Catalog entry ${adapterId} must be an array of model ids.`);
  }
  return entries.map(([adapterId, ids]) => ({ adapterId, models: ids.map(id => ({ id, displayName: id })) }));
}

/**
 * Builds the standard team document from an Artificial Analysis snapshot, OpenRouter benchmark rows and a catalog.
 * Pure: the same inputs always give the same document.
 * An optional `audit` object receives, per role, the ordered `{ modelId, tier, fit, cost, index }` rows so the order can be inspected,
 * and under `registry` the evidence registry the build filled (so the rows each source stored can be inspected).
 * `generatedAt` stamps the list and the legacy row dates; it is never a retrieval date. Each source's own read time is its attested
 * `retrieved` date: the Artificial Analysis snapshot's `fetchedAt`, and `openRouterFetchedAt` (null when the input states none).
 * @returns {{ schemaVersion: number, version: string, generatedAt: string, source: string, roles: Record<string, Array<{adapterId: string, modelId: string}>> }}
 */
export function buildStandardTeam({ aaSnapshot, openRouterRows: rows, catalog = DEFAULT_CATALOG, version = null, generatedAt = null, openRouterFetchedAt: openRouterReadAt = null, audit = null }) {
  const aaModels = aaSnapshot?.models;
  if (!Array.isArray(aaModels)) throw new Error("The Artificial Analysis snapshot needs a `models` array.");
  const stamp = generatedAt ?? aaSnapshot.fetchedAt;
  if (typeof stamp !== "string" || Number.isNaN(Date.parse(stamp))) throw new Error("A generated date is needed: pass --generated-at or use a snapshot with fetchedAt.");
  const providerCatalogs = normalizeCatalog(catalog);
  const registry = createCapabilityRegistry();
  // `fetchedAt` stays the legacy row date (the stamp); `retrievedAt` is the read time each input really states, else null.
  ingestArtificialAnalysisEvidence(registry, providerCatalogs, aaModels, { fetchedAt: stamp, retrievedAt: aaSnapshot.fetchedAt ?? null });
  ingestOpenRouterBenchmarksEvidence(registry, providerCatalogs, rows, { fetchedAt: stamp, retrievedAt: openRouterReadAt ?? null });
  if (audit) audit.registry = registry;

  const scored = new Map(scoreAvailableModels(providerCatalogs, aaModels).map(model => [keyOf(model), model]));
  const candidates = [];
  for (const { adapterId, models } of providerCatalogs) {
    for (const { id } of models) {
      const known = scored.get(`${adapterId}::${id}`);
      if (known) { candidates.push(known); continue; }
      const identity = registry.getIdentity(`${adapterId}:${id}`)?.id;
      // No Artificial Analysis match: the model is still a candidate; it counts as evidenced only through other sources.
      candidates.push({ adapterId, modelId: id, displayName: id, ...(identity && registry.getEvidence(identity).length ? {} : { evidenceStatus: "unscored" }) });
    }
  }
  const position = new Map(candidates.map((model, index) => [keyOf(model), index]));
  // Classify against the full catalog before role filtering, using list prices,
  // never the task-cost measure used for efficiency ordering.
  const frontier = new Set(candidates.filter(model => frontierEvidence(model, candidates).status === "frontier").map(keyOf));

  const roles = {};
  // Available responsibilities (catalog "available") get no list: no default models for unseated roles.
  for (const role of standardTeamRoleIds()) {
    const definition = ROLE_REGISTRY[role];
    const compatible = candidates.filter(model => isModelCompatibleWithRole(model, role, candidates));
    const evaluable = compatible.filter(model => model.evidenceStatus !== "unscored");
    const required = definition.capabilities.required;
    const primary = primaryCapabilities(required, definition.metricWeights);
    const floor = roleDemandFloor(role, null, required);
    const fits = evaluable.length ? roleFitByModel(evaluable, registry, role, definition.capabilities) : new Map();
    const ordered = orderRole(compatible.map(model => {
      const fit = fits.get(keyOf(model));
      const cost = resolveTotalPrice(registry, model);
      const gap = primary.some(capability => !hasCapabilityEvidence(registry, model, capability));
      const tier = !Number.isFinite(fit) ? "C" : !gap && fit >= floor ? "A" : "B";
      const demanding = frontier.has(keyOf(model));
      return { model, fit: Number.isFinite(fit) ? fit : null, cost: Number.isFinite(cost) ? cost : null, gap, tier, demanding, frontier: demanding, index: Number.isFinite(model.intelligenceIndex) ? model.intelligenceIndex : null, position: position.get(keyOf(model)) };
    }), definition.class === "authority", definition.cellLead === true || definition.independentReview === true);
    if (audit) audit[role] = ordered.map(({ model, tier, fit, cost, index }) => ({ modelId: model.modelId, tier, fit, cost, index }));
    roles[role] = ordered.map(entry => ({ adapterId: entry.model.adapterId, modelId: entry.model.modelId }));
  }
  const date = stamp.slice(0, 10).replaceAll("-", ".");
  return normalizeStandardTeam({ schemaVersion: STANDARD_TEAM_SCHEMA_VERSION, version: version ?? date, generatedAt: stamp, source: "Kairo maintainers", roles });
}

const byCost = (a, b) => (a.cost ?? Infinity) - (b.cost ?? Infinity);
const byFit = (a, b) => (b.fit ?? -Infinity) - (a.fit ?? -Infinity);
const byCatalog = (a, b) => a.position - b.position;
const compare = (...rules) => (a, b) => { for (const rule of rules) { const result = rule(a, b); if (result) return result; } return 0; };

/**
 * One role's order. Tier A (evidence in every primary capability and fit at the role floor): cheapest first by the efficient
 * builder's cost measure, then higher fit, then catalog order. Tier B (a computed fit that does not qualify): models without a
 * gap before models with one, then the same. Tier C (no usable fit): cheapest first, unknown cost last, then catalog order.
 * With `capabilityFirst` (cell lead or independent review role) tier A is ordered by intelligence index (entries without one after those with one), then higher fit, then cheapest, and
 * frontier entries follow every non-frontier entry across evidence tiers.
 * An authority role exists for the hardest decisions and is ordered by fit alone. Entries carry `tier`, `fit` and `cost` so the
 * order can be audited (see `auditStandardTeam`).
 */
export function orderRole(entries, authority = false, capabilityFirst = false) {
  if (authority) return [...entries].sort(compare(byFit, byCatalog));
  const rank = { A: 0, B: 1, C: 2 };
  // Leadership and review roles: tier A by index, then fit and cost;
  // frontier entries follow non-frontier entries across every tier.
  const capability = (a, b) => a.tier === "A" && capabilityFirst ? Number(a.demanding === true) - Number(b.demanding === true) || Number(a.index == null) - Number(b.index == null) || (b.index ?? 0) - (a.index ?? 0) || byFit(a, b) || byCost(a, b) : 0;
  return [...entries].sort(compare((a, b) => Number(a.frontier === true) - Number(b.frontier === true),
    (a, b) => rank[a.tier] - rank[b.tier], capability,
    (a, b) => a.tier === "B" ? Number(a.gap) - Number(b.gap) : 0, byCost, (a, b) => a.tier === "C" ? 0 : byFit(a, b), byCatalog));
}

/** Reclassify maintained lists without raw evidence or an invented new ranking. */
export function reclassifyStandardTeam(document) {
  const normalized = normalizeStandardTeam(document);
  const catalog = Object.values(normalized.roles).flat();
  const roles = Object.fromEntries(Object.entries(normalized.roles).map(([role, rows]) => {
    const compatible = rows.filter(row => isModelCompatibleWithRole(row, role, catalog));
    const frontier = row => frontierEvidence(row, catalog).status === "frontier";
    return [role, [...compatible.filter(row => !frontier(row)), ...compatible.filter(frontier)]];
  }));
  return normalizeStandardTeam({ ...normalized, roles });
}

function parseArgs(argv) {
  const options = { write: false };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === "--write") { options.write = true; continue; }
    const name = { "--reclassify": "reclassify", "--aa": "aa", "--openrouter": "openrouter", "--catalog": "catalog", "--version": "version", "--generated-at": "generatedAt", "--out": "out" }[flag];
    if (!name || index + 1 >= argv.length) throw new Error(`Unknown or incomplete option ${flag}. See the header of scripts/build-standard-team.mjs.`);
    options[name] = argv[index += 1];
  }
  if (options.reclassify && (options.aa || options.openrouter || options.catalog)) throw new Error("--reclassify cannot be combined with --aa, --openrouter or --catalog.");
  if (!options.reclassify && (!options.aa || !options.openrouter)) throw new Error("Both --aa <snapshot> and --openrouter <benchmarks> are required, or use --reclassify <standard-team.json>.");
  return options;
}

export function main(argv, { log = text => process.stdout.write(`${text}\n`) } = {}) {
  const options = parseArgs(argv);
  const readJson = path => JSON.parse(readFileSync(resolve(path), "utf8"));
  const document = options.reclassify ? normalizeStandardTeam({
    ...reclassifyStandardTeam(readJson(options.reclassify)),
    ...(options.version ? { version: options.version } : {}),
    ...(options.generatedAt ? { generatedAt: options.generatedAt } : {})
  }) : (() => {
    const openRouterDocument = readJson(options.openrouter);
    return buildStandardTeam({
      aaSnapshot: readJson(options.aa), openRouterRows: openRouterRows(openRouterDocument), openRouterFetchedAt: openRouterFetchedAt(openRouterDocument),
      catalog: options.catalog ? readJson(options.catalog) : DEFAULT_CATALOG, version: options.version ?? null, generatedAt: options.generatedAt ?? null
    });
  })();
  const text = `${JSON.stringify(document, null, 2)}\n`;
  if (options.write) {
    writeFileSync(resolve(options.out ?? DEFAULT_OUTPUT), text);
    log(`Wrote ${resolve(options.out ?? DEFAULT_OUTPUT)} (version ${document.version}, ${Object.keys(document.roles).length} roles).`);
  } else log(text.trimEnd());
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(process.argv.slice(2)); }
  catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 1; }
}
