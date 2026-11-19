// Claude discovery adapter for the common catalog (kairo.catalog-snapshot/v1).
// Claude Code has no machine-readable model listing, so three offline sources
// are combined instead of relying on the static list alone:
//
//   hint        ids derived from cached public listings (Artificial Analysis slugs,
//               OpenRouter permaslugs). Unconfirmed: never launchable.
//   documented  the existing static list, wrapped without editing it.
//   observed    ids a real run reported (stream init, assistant message, modelUsage).
//
// Everything is read from local caches or injected readers. Nothing here fetches,
// spawns or probes: the default readers run in cache-only mode and get a fetch
// that throws. New generations show up as hints without editing the static list.
import { resolveLineage, stripLineageSuffixes } from "../../intelligence/model-candidate-catalog.js";
import { readClaudeModels } from "../../observability/claude-models.js";
import { readArtificialAnalysisModels } from "../../observability/artificial-analysis-models.js";
import { readOpenRouterBenchmarks } from "../../observability/openrouter-benchmarks.js";
import { EVIDENCE_SOURCE, EXISTENCE, PROBE_POLICY, normalizeEvidenceRef, normalizeModelEntry, safeId, safeIso, safeText } from "../contract.js";

export const PROVIDER = "claude";
export const ADAPTER_ID = "claude-discovery";
export const ADAPTER_VERSION = "1";

// Families whose probe may bill credits or is frontier-priced. The catalog never
// probes them; only an explicit owner consent may.
export const FRONTIER_CREDIT_FAMILIES = Object.freeze(new Set(["fable"]));

const TIER = "(opus|sonnet|fable|haiku)";
const VERSION = "(\\d+(?:-\\d{1,2})?)";
const FORWARD = new RegExp(`^claude-${TIER}-${VERSION}$`);
const REORDERED = new RegExp(`^claude-${VERSION}-${TIER}$`);
const DATE_SUFFIX = /-\d{8}$/;
const SERVED_ID = /^claude-[a-z0-9.-]+$/;
const OBSERVED_SOURCES = new Set([EVIDENCE_SOURCE.STREAM_INIT, EVIDENCE_SOURCE.MODEL_USAGE]);

/** Family and generation from the shared lineage parser; nulls when it does not recognise the id. */
export function claudeIdentity(id) {
  const lineage = resolveLineage(id);
  if (!lineage) return { family: null, generation: null };
  return { family: lineage.lineageKey.replace(/^claude-/, ""), generation: lineage.generation };
}

const normalized = (entries) => entries.map(normalizeModelEntry).filter(Boolean);
const probePolicyFor = (family) => (FRONTIER_CREDIT_FAMILIES.has(family) ? { probePolicy: PROBE_POLICY.OWNER_CONSENT } : {});

/**
 * Canonical undated id from a listing slug, or null. Effort/reasoning suffixes,
 * a provider prefix, a `:variant` tail and a date are stripped; dots become
 * dashes. A dated id is never emitted: the date cannot be derived.
 */
export function deriveHintId(raw) {
  if (typeof raw !== "string") return null;
  let id = raw.trim().toLowerCase().replace(/^anthropic\//, "").replace(/:.*$/, "");
  id = id.replace(DATE_SUFFIX, "").replace(/\./g, "-").replace(/-(?:non-)?reasoning$/, "");
  id = stripLineageSuffixes(id).replace(DATE_SUFFIX, "");
  const forward = id.match(FORWARD);
  if (forward) return `claude-${forward[1]}-${forward[2]}`;
  const reordered = id.match(REORDERED);
  if (reordered) return `claude-${reordered[2]}-${reordered[1]}`;
  return null;
}

function hintEntry(id, ref) {
  const { family, generation } = claudeIdentity(id);
  return { id, family, generation, aliases: [], existence: EXISTENCE.HINT, evidenceRefs: [ref], idDerived: true, ...probePolicyFor(family) };
}

/** Hint candidates from cached Artificial Analysis models and OpenRouter rows. Evidence pointers only. */
export function parseHintCandidates({ aa, openRouter } = {}) {
  const byId = new Map();
  const add = (slug, fetchedAt, source) => {
    const id = deriveHintId(slug);
    if (!id) return;
    const ref = normalizeEvidenceRef({ source, slug, fetchedAt });
    if (!ref) return;
    if (byId.has(id)) byId.get(id).evidenceRefs.push(ref);
    else byId.set(id, hintEntry(id, ref));
  };
  for (const model of Array.isArray(aa?.models) ? aa.models : []) {
    if (model?.creator && model.creator !== "anthropic") continue;
    add(model?.slug, aa.fetchedAt, EVIDENCE_SOURCE.ARTIFICIAL_ANALYSIS);
  }
  for (const row of Array.isArray(openRouter?.rows) ? openRouter.rows : []) {
    const slug = row?.model_permaslug;
    if (typeof slug === "string" && slug.startsWith("anthropic/")) add(slug, openRouter.fetchedAt, EVIDENCE_SOURCE.OPENROUTER);
  }
  return normalized([...byId.values()]);
}

/** The documented list as catalog entries. `read` is readClaudeModels (sync); any failure yields no entries. */
export function documentedEntries(read = readClaudeModels) {
  let result;
  try { result = read(); } catch { return []; }
  if (result?.status !== "documented" || !Array.isArray(result.models)) return [];
  const out = [];
  for (const model of result.models) {
    const id = safeId(model?.id);
    if (!id) continue;
    const { family, generation } = claudeIdentity(id);
    out.push({
      id, displayName: model.displayName, family, generation, aliases: [], existence: EXISTENCE.DOCUMENTED,
      evidenceRefs: [{ source: EVIDENCE_SOURCE.DOCUMENTED, slug: id, fetchedAt: null }], ...probePolicyFor(family)
    });
  }
  return normalized(out);
}

// Claude Code appends a context-window marker such as "[1m]" to some ids.
function servedIdOf(value) {
  if (typeof value !== "string") return null;
  const id = value.trim().toLowerCase().replace(/\[[^\]]*\]$/, "");
  return SERVED_ID.test(id) ? safeId(id) : null;
}

/**
 * Pure parser for stream-json events. Returns one observation per distinct
 * (servedId, source): system/init and assistant `message.model` count as
 * `stream_init`, the keys of a successful result's `modelUsage` as `modelUsage`.
 * Token counts and costs are never read.
 */
export function parseObservedModels(events, { requestedId = null, observedAt = null, runRef = null } = {}) {
  if (!Array.isArray(events)) return [];
  const seen = new Map();
  const note = (served, source) => {
    const servedId = servedIdOf(served);
    if (!servedId) return;
    const key = `${servedId}|${source}`;
    if (!seen.has(key)) seen.set(key, { requestedId: safeText(requestedId, 128), servedId, source, observedAt: safeIso(observedAt), runRef: safeText(runRef, 128) });
  };
  for (const event of events) {
    if (!event || typeof event !== "object") continue;
    if (event.type === "system" && event.subtype === "init") note(event.model, EVIDENCE_SOURCE.STREAM_INIT);
    else if (event.type === "assistant") note(event.message?.model, EVIDENCE_SOURCE.STREAM_INIT);
    else if (event.type === "result" && event.is_error !== true && event.modelUsage && typeof event.modelUsage === "object") {
      for (const key of Object.keys(event.modelUsage)) note(key, EVIDENCE_SOURCE.MODEL_USAGE);
    }
  }
  return [...seen.values()];
}

/** Validated observations from ledger rows {requestedId, servedId, source, observedAt, runRef}. */
export function observationsFromRows(rows) {
  const out = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const servedId = servedIdOf(row?.servedId);
    const observedAt = safeIso(row?.observedAt);
    if (!servedId || !observedAt || !OBSERVED_SOURCES.has(row?.source)) continue;
    out.push({ requestedId: safeText(row.requestedId, 128), servedId, source: row.source, observedAt, runRef: safeText(row.runRef, 128) });
  }
  return out;
}

/** Observed catalog entries; the requested id becomes an alias when it differs from the served one. */
export function observedEntries(observations) {
  const byId = new Map();
  for (const obs of observations ?? []) {
    const id = safeId(obs?.servedId);
    if (!id) continue;
    const ref = normalizeEvidenceRef({ source: obs.source, slug: id, fetchedAt: obs.observedAt });
    const alias = obs.requestedId && obs.requestedId !== id ? safeText(obs.requestedId, 128) : null;
    const entry = byId.get(id) ?? (() => {
      const { family, generation } = claudeIdentity(id);
      const fresh = { id, family, generation, aliases: [], existence: EXISTENCE.OBSERVED, evidenceRefs: [], ...probePolicyFor(family) };
      byId.set(id, fresh);
      return fresh;
    })();
    if (ref) entry.evidenceRefs.push(ref);
    if (alias && !entry.aliases.includes(alias)) entry.aliases.push(alias);
  }
  return normalized([...byId.values()]);
}

const offline = () => { throw new Error("catalog discovery never fetches"); };

async function readCaches(homeDir, deps) {
  const guard = async (read) => { try { return await read(); } catch { return null; } };
  const fetchImpl = deps.fetchImpl ?? offline;
  const env = deps.env ?? process.env;
  const aa = await guard(deps.readAa ?? (() => readArtificialAnalysisModels({ homeDir, cacheOnly: true, fetchImpl, env })));
  const openRouter = await guard(deps.readOpenRouter ?? (() => readOpenRouterBenchmarks({ homeDir, cacheOnly: true, fetchImpl, env })));
  return { aa, openRouter };
}

/**
 * Reads the three sources. Hint sources come from local caches only (injectable
 * readers, cache-only defaults); the documented list from `readModels`; observed
 * identities from `readObservations` (default: none; the invoke path is wired
 * elsewhere).
 */
export async function collectClaudeSources({ homeDir, deps = {} } = {}) {
  const { aa, openRouter } = await readCaches(homeDir, deps);
  let observations = [];
  try { observations = observationsFromRows(await (deps.readObservations?.() ?? [])); } catch { observations = []; }
  return {
    hint: parseHintCandidates({ aa, openRouter }),
    documented: documentedEntries(deps.readModels ?? readClaudeModels),
    observed: observedEntries(observations)
  };
}
