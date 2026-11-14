#!/usr/bin/env node
// Maintainer tool: builds the standard team lists (src/global/intelligence/standard-team.json) from evidence.
// Offline and deterministic: it reads three files, never the network, never a model, and never the home directory.
//
//   node scripts/build-standard-team.mjs --aa <model-intelligence.json> --openrouter <benchmarks.json>
//        [--catalog <catalog.json>] [--version <id>] [--generated-at <ISO date>] [--write] [--out <path>]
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
// "demanding" price band (price-tier.js, the band the selector already uses) go after every other tier A model, ordered the same
// way. Tier membership, tiers B and C, execution roles and the authority role are unchanged.
import { readFileSync, writeFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createCapabilityRegistry } from "../src/global/intelligence/model-capability-registry.js";
import { ingestArtificialAnalysisEvidence, ingestOpenRouterBenchmarksEvidence } from "../src/global/intelligence/model-capability-registry-sources.js";
import { scoreAvailableModels, roleFitByModel, resolveTotalPrice } from "../src/global/intelligence/model-intelligence.js";
import { hasCapabilityEvidence } from "../src/global/intelligence/capability-scoring.js";
import { ROLE_REGISTRY, isModelCompatibleWithRole } from "../src/global/intelligence/role-registry.js";
import { primaryCapabilities, roleDemandFloor } from "../src/global/intelligence/role-demand.js";
import { providerPriceTiers } from "../src/global/intelligence/price-tier.js";
import { STANDARD_TEAM_SCHEMA_VERSION, normalizeStandardTeam } from "../src/global/intelligence/standard-team.js";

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
 * An optional `audit` object receives, per role, the ordered `{ modelId, tier, fit, cost, index }` rows so the order can be inspected.
 * @returns {{ schemaVersion: number, version: string, generatedAt: string, source: string, roles: Record<string, Array<{adapterId: string, modelId: string}>> }}
 */
export function buildStandardTeam({ aaSnapshot, openRouterRows: rows, catalog = DEFAULT_CATALOG, version = null, generatedAt = null, audit = null }) {
  const aaModels = aaSnapshot?.models;
  if (!Array.isArray(aaModels)) throw new Error("The Artificial Analysis snapshot needs a `models` array.");
  const stamp = generatedAt ?? aaSnapshot.fetchedAt;
  if (typeof stamp !== "string" || Number.isNaN(Date.parse(stamp))) throw new Error("A generated date is needed: pass --generated-at or use a snapshot with fetchedAt.");
  const providerCatalogs = normalizeCatalog(catalog);
  const registry = createCapabilityRegistry();
  ingestArtificialAnalysisEvidence(registry, providerCatalogs, aaModels, { fetchedAt: stamp });
  ingestOpenRouterBenchmarksEvidence(registry, providerCatalogs, rows, { fetchedAt: stamp });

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
  // Classified against the full catalog, before any role filter, as price-tier.js requires; the price is the builder cost measure.
  const priceTiers = providerPriceTiers(candidates.map(model => ({ ...model, priceInputPerMTok: resolveTotalPrice(registry, model), priceOutputPerMTok: 0 })));

  const roles = {};
  for (const [role, definition] of Object.entries(ROLE_REGISTRY)) {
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
      const demanding = priceTiers.get(`${model.adapterId}/${model.modelId}`) === "demanding";
      return { model, fit: Number.isFinite(fit) ? fit : null, cost: Number.isFinite(cost) ? cost : null, gap, tier, demanding, index: Number.isFinite(model.intelligenceIndex) ? model.intelligenceIndex : null, position: position.get(keyOf(model)) };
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
 * entries flagged `demanding` (provider's demanding price band) after every other tier A entry; tiers B and C are unchanged.
 * An authority role exists for the hardest decisions and is ordered by fit alone. Entries carry `tier`, `fit` and `cost` so the
 * order can be audited (see `auditStandardTeam`).
 */
export function orderRole(entries, authority = false, capabilityFirst = false) {
  if (authority) return [...entries].sort(compare(byFit, byCatalog));
  const rank = { A: 0, B: 1, C: 2 };
  // Leadership and review roles: tier A by fit first, ties cheapest first; demanding-band (frontier-priced) models go last in tier A.
  const capability = (a, b) => a.tier === "A" && capabilityFirst ? Number(a.demanding === true) - Number(b.demanding === true) || Number(a.index == null) - Number(b.index == null) || (b.index ?? 0) - (a.index ?? 0) || byFit(a, b) || byCost(a, b) : 0;
  return [...entries].sort(compare((a, b) => rank[a.tier] - rank[b.tier], capability,
    (a, b) => a.tier === "B" ? Number(a.gap) - Number(b.gap) : 0, byCost, (a, b) => a.tier === "C" ? 0 : byFit(a, b), byCatalog));
}

function parseArgs(argv) {
  const options = { write: false };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === "--write") { options.write = true; continue; }
    const name = { "--aa": "aa", "--openrouter": "openrouter", "--catalog": "catalog", "--version": "version", "--generated-at": "generatedAt", "--out": "out" }[flag];
    if (!name || index + 1 >= argv.length) throw new Error(`Unknown or incomplete option ${flag}. See the header of scripts/build-standard-team.mjs.`);
    options[name] = argv[index += 1];
  }
  if (!options.aa || !options.openrouter) throw new Error("Both --aa <snapshot> and --openrouter <benchmarks> are required.");
  return options;
}

export function main(argv, { log = text => process.stdout.write(`${text}\n`) } = {}) {
  const options = parseArgs(argv);
  const readJson = path => JSON.parse(readFileSync(resolve(path), "utf8"));
  const document = buildStandardTeam({
    aaSnapshot: readJson(options.aa), openRouterRows: openRouterRows(readJson(options.openrouter)),
    catalog: options.catalog ? readJson(options.catalog) : DEFAULT_CATALOG, version: options.version ?? null, generatedAt: options.generatedAt ?? null
  });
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
