// Per-model details of the Claude and Codex catalogs, from stored evidence only (Official Team Readiness T1, T2, T7):
// the sources that list a model, its efforts, default effort, context window and lifecycle, and one configuration key per
// listed effort. Also the association of the external evidence names (Artificial Analysis slugs, LMArena model names)
// with those models, unmatched names kept with their reason.
//
// Read-only: no fetch, no spawn, no write. The stores are written only by explicit refreshes: the Codex model/list
// last-good file (team catalog --refresh, model/list only; team preflight --refresh; team route --refresh), the Anthropic published pages, Artificial Analysis and
// LMArena (team catalog --refresh), the catalog snapshot (all of them).
import { readFile } from "node:fs/promises";
import { harnessHomePaths } from "../paths.js";
import { readAnthropicDocs } from "./adapters/anthropic-docs.js";
import { readCurrentSnapshot } from "./store.js";
import { modelConfigurations } from "../intelligence/model-candidate-catalog.js";
import { allowedEfforts } from "../team/effort-policy.js";
import { readArtificialAnalysisModels } from "../observability/artificial-analysis-models.js";
import { readLmarenaLeaderboard } from "../intelligence/lmarena-models.js";
import { associateArtificialAnalysisRows, associateLmarenaRows } from "../intelligence/model-capability-registry-sources.js";

export const CODEX_LIST_SOURCE = "codex app-server model/list";
export const CODEX_CATALOG_SOURCE = `${CODEX_LIST_SOURCE} (last good)`;
const NO_CODEX_LIST = "no stored Codex model list; run kairo team catalog --refresh";

const EFFORT = /^[a-z][a-z0-9_-]{0,31}$/;
const effortList = (value) => {
  const list = Array.isArray(value) ? [...new Set(value.filter((effort) => typeof effort === "string" && EFFORT.test(effort)))] : [];
  return list.length ? list : null;
};
const positiveInteger = (value) => {
  const number = typeof value === "string" ? Number(value) : value;
  return Number.isSafeInteger(number) && number > 0 ? number : null;
};
const text = (value) => (typeof value === "string" && value ? value : null);

/** The stored Codex account catalog (model/list rows as last read). Never spawns codex. */
export async function readStoredCodexCatalog(homeDir, { readFileImpl = readFile } = {}) {
  const unavailable = { status: "unavailable", source: CODEX_CATALOG_SOURCE, savedAt: null, models: [], reason: NO_CODEX_LIST };
  if (!homeDir) return unavailable;
  try {
    const saved = JSON.parse(await readFileImpl(harnessHomePaths(homeDir).codexModelsLastGoodPath, "utf8"));
    if (!Array.isArray(saved?.models) || !Number.isFinite(saved.savedAt)) return unavailable;
    return { status: "cached", source: CODEX_CATALOG_SOURCE, savedAt: new Date(saved.savedAt).toISOString(),
      models: saved.models.filter((row) => typeof row?.id === "string" && row.id) };
  } catch {
    return unavailable;
  }
}

function detail({ provider, id, displayName, sources, efforts, defaultEffort, contextWindow, lifecycle, hidden }) {
  const declared = effortList(efforts);
  const allowed = allowedEfforts({ provider, supportedEfforts: declared });
  return {
    provider, id, displayName: displayName ?? id, sources,
    efforts: declared, effortSource: allowed.source, defaultEffort: text(defaultEffort) && EFFORT.test(defaultEffort) ? defaultEffort : null,
    contextWindow: positiveInteger(contextWindow), lifecycle,
    configurations: modelConfigurations({ adapterId: provider, modelId: id, supportedEfforts: declared }).map((row) => row.configurationKey),
    ...(hidden === true ? { hidden: true } : {})
  };
}

/**
 * Claude model details from catalog entries (snapshot models: documented, observed and published merged; capabilities
 * carry the published efforts, context window and lifecycle). A capability the entry lacks is taken from the stored
 * published pages of the same id, so a catalog without a snapshot still shows what was published.
 * @param {Array<object>} entries catalog model entries (hint-only entries are not models and are skipped)
 * @param {{entries?: Array<object>, lifecycle?: Array<object>}|null} published readAnthropicDocs() result
 */
export function claudeModelDetails(entries, published = null) {
  const byId = new Map((Array.isArray(published?.entries) ? published.entries : []).map((row) => [row.id, row]));
  const lifecycleById = new Map((Array.isArray(published?.lifecycle) ? published.lifecycle : []).map((row) => [row.id, row]));
  const out = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry?.id || entry.existence === "hint") continue;
    const caps = entry.capabilities ?? {};
    const page = byId.get(entry.id) ?? {};
    const life = lifecycleById.get(entry.id) ?? {};
    const sources = [...new Set((entry.evidenceRefs ?? []).map((ref) => ref?.source).filter((source) => typeof source === "string" && source))].sort();
    out.push(detail({
      provider: "claude", id: entry.id, displayName: entry.displayName,
      sources, efforts: caps.efforts ?? page.efforts, defaultEffort: caps.defaultEffort ?? page.defaultEffort,
      contextWindow: caps.contextWindow ?? page.contextWindow,
      lifecycle: {
        state: text(caps.lifecycleState) ?? text(page.lifecycleState) ?? text(life.lifecycleState),
        retirementDate: text(caps.retirementDate) ?? text(page.retirementDate) ?? text(life.retirementDate),
        replacement: text(caps.replacement) ?? text(page.replacement) ?? text(life.replacement)
      }
    }));
  }
  return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Codex model details from the stored model/list rows; `upgrade` is the published successor (lifecycle replacement). */
export function codexModelDetails(rows) {
  return (Array.isArray(rows) ? rows : []).filter((row) => typeof row?.id === "string" && row.id).map((row) => detail({
    provider: "codex", id: row.id, displayName: row.displayName, sources: [CODEX_LIST_SOURCE],
    efforts: row.supportedReasoningEfforts, defaultEffort: row.defaultReasoningEffort, contextWindow: row.contextWindow,
    lifecycle: { state: null, retirementDate: null, replacement: text(row.upgrade) }, hidden: row.hidden
  }));
}

/**
 * Both providers' details. `entries` are the Claude catalog entries the report already reads (snapshot or documented list).
 * @returns {Promise<{claude: Array<object>, codex: {status: string, source: string, savedAt: string|null, models: Array<object>, reason?: string}}>}
 */
export async function readProviderModelDetails({ homeDir, entries, deps = {} } = {}) {
  let published = null;
  try { published = await (deps.readPublished ? deps.readPublished() : readAnthropicDocs({ homeDir })); } catch { published = null; }
  const codex = await (deps.readCodexCatalog ? deps.readCodexCatalog() : readStoredCodexCatalog(homeDir));
  const { models: rows, ...rest } = codex;
  return { claude: claudeModelDetails(entries, published), codex: { ...rest, models: codexModelDetails(rows) } };
}

/**
 * The external evidence names associated with the catalogs in use (the Claude entries and the stored Codex rows), read
 * from the stored snapshots only (Artificial Analysis cache-only, LMArena without refresh).
 */
export async function readExternalEvidenceAssociation({ homeDir, details, deps = {} } = {}) {
  const catalogs = [
    { adapterId: "claude", models: (details?.claude ?? []).map((row) => row.id) },
    { adapterId: "codex", models: (details?.codex?.models ?? []).map((row) => row.id) }
  ];
  let aa;
  try { aa = await (deps.readAa ? deps.readAa() : readArtificialAnalysisModels({ homeDir, cacheOnly: true })); }
  catch { aa = { status: "unknown", fetchedAt: null, models: [], provenance: null }; }
  let arena;
  try { arena = await (deps.readLmarena ? deps.readLmarena() : readLmarenaLeaderboard({ homeDir })); }
  catch { arena = { status: "unknown", fetchedAt: null, rows: [], attribution: null, provenance: null }; }
  return {
    artificialAnalysis: { status: aa?.status ?? "unknown", fetchedAt: aa?.fetchedAt ?? null, provenance: aa?.provenance ?? null,
      ...associateArtificialAnalysisRows(aa?.models ?? [], catalogs) },
    lmarena: { status: arena?.status ?? "unknown", fetchedAt: arena?.fetchedAt ?? null, attribution: arena?.attribution ?? null,
      provenance: arena?.provenance ?? null, ...associateLmarenaRows(arena?.rows ?? [], catalogs) }
  };
}

/**
 * The model's own effort list for an effort check (team exec --effort), or null when no source declares one. Codex: the
 * stored model/list row; Claude: the catalog snapshot capabilities, else the stored published pages (by id or alias).
 */
export async function readDeclaredEfforts({ homeDir, provider, model, deps = {} } = {}) {
  if (typeof model !== "string" || !model) return null;
  if (provider === "codex") {
    const codex = await (deps.readCodexCatalog ? deps.readCodexCatalog() : readStoredCodexCatalog(homeDir));
    return effortList(codex.models.find((row) => row.id === model)?.supportedReasoningEfforts);
  }
  if (provider === "claude") {
    let snapshotEntry = null;
    try {
      const snapshot = deps.snapshot ?? (homeDir ? await readCurrentSnapshot(homeDir, "claude") : null);
      snapshotEntry = (snapshot?.models ?? []).find((entry) => entry?.id === model && entry.existence !== "hint") ?? null;
    } catch { snapshotEntry = null; }
    const fromSnapshot = effortList(snapshotEntry?.capabilities?.efforts);
    if (fromSnapshot) return fromSnapshot;
    let published = null;
    try { published = await (deps.readPublished ? deps.readPublished() : readAnthropicDocs({ homeDir })); } catch { published = null; }
    const page = (published?.entries ?? []).find((row) => row.id === model || row.alias === model);
    return effortList(page?.efforts);
  }
  return null;
}
