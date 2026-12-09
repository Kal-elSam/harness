// Claude discovery adapter for the common catalog (kairo.catalog-snapshot/v1).
// Claude Code has no machine-readable model listing, so these sources are
// combined instead of relying on the static list alone:
//
//   hint        ids derived from cached public listings (Artificial Analysis slugs,
//               OpenRouter permaslugs). Unconfirmed: never launchable.
//   documented  the existing static list, wrapped without editing it (the offline
//               fallback), plus the Anthropic published pages (anthropic-docs.js):
//               their ids join as documented entries carrying context, efforts and
//               lifecycle as capabilities; a static id the deprecations page lists
//               gets its lifecycle, never a new entry.
//   observed    ids a real run reported (stream init, assistant message, modelUsage).
//
// Everything is read from local caches or injected readers. Nothing here spawns or
// probes, and nothing fetches unless the caller asks for an explicit published
// refresh (`deps.refreshPublished`): the default readers run in cache-only mode and
// get a fetch that throws. New generations show up as hints without editing the static list.
import { resolveLineage, stripLineageSuffixes } from "../../intelligence/model-candidate-catalog.js";
import { readClaudeModels } from "../../observability/claude-models.js";
import { readArtificialAnalysisModels } from "../../observability/artificial-analysis-models.js";
import { readOpenRouterBenchmarks } from "../../observability/openrouter-benchmarks.js";
import { PUBLISHED_SOURCE, readAnthropicDocs } from "./anthropic-docs.js";
import { EVIDENCE_SOURCE, EXISTENCE, PROBE_POLICY, normalizeEvidenceRef, normalizeModelEntry, normalizeRejectedHints, safeId, safeIso, safeText } from "../contract.js";
import { FRONTIER_CREDIT_FAMILIES, isWellFormedHintId } from "../hint-policy.js";

export const PROVIDER = "claude";
export const ADAPTER_ID = "claude-discovery";
export const ADAPTER_VERSION = "1";

export { FRONTIER_CREDIT_FAMILIES };

// Why a claude-looking listing slug did not become a hint candidate.
export const HINT_REJECTION = Object.freeze({ AMBIGUOUS_GENERATION: "ambiguous_generation", UNRECOGNIZED_SHAPE: "unrecognized_shape" });
// Both slug orders, generation tokens kept as raw digit runs so a fused or
// multi-digit token can be told apart from a real one:
//   family-first      claude-sonnet-4-5, claude-opus-5
//   generation-first  claude-3-5-sonnet, claude-35-sonnet, claude-4-sonnet
const SLUG = /^claude-(?:(opus|sonnet|fable|haiku)-(\d+(?:-\d+)*)|(\d+(?:-\d+)*)-(opus|sonnet|fable|haiku))$/;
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
 * Reads one listing slug. Returns null for anything that is not claude-looking
 * (nothing to record), `{ id }` for a provably well-formed undated id, or
 * `{ reason }` for a claude-looking slug that cannot safely become an id.
 *
 * Effort/reasoning suffixes, a provider prefix, a `:variant` tail and a date are
 * stripped; dots become dashes. A generation is a one-digit major with an
 * optional one-digit minor behind a separator (`3-5`). A digit run of two or
 * more (`35`, `10`) is ambiguous (3.5? 35?) and is never guessed. A minor of 0
 * is dropped (`4-0` is `4`). Every id is checked against the strict hint shape
 * and the shared lineage parser before it leaves this function.
 */
export function interpretHintSlug(raw) {
  if (typeof raw !== "string") return null;
  let id = raw.trim().toLowerCase().replace(/^anthropic\//, "").replace(/:.*$/, "");
  if (!id.startsWith("claude-")) return null;
  id = id.replace(DATE_SUFFIX, "").replace(/\./g, "-").replace(/-(?:non-)?reasoning$/, "");
  id = stripLineageSuffixes(id).replace(DATE_SUFFIX, "");
  const match = id.match(SLUG);
  if (!match) return { reason: HINT_REJECTION.UNRECOGNIZED_SHAPE };
  const tier = match[1] ?? match[4];
  const parts = (match[2] ?? match[3]).split("-");
  if (parts.length <= 2 && parts.some((part) => part.length > 1)) return { reason: HINT_REJECTION.AMBIGUOUS_GENERATION };
  if (parts.length > 2 || parts[0] === "0") return { reason: HINT_REJECTION.UNRECOGNIZED_SHAPE };
  const generation = parts[1] && parts[1] !== "0" ? `${parts[0]}-${parts[1]}` : parts[0];
  const derived = `claude-${tier}-${generation}`;
  return isWellFormedHintId(derived) ? { id: derived } : { reason: HINT_REJECTION.UNRECOGNIZED_SHAPE };
}

/** Canonical undated id from a listing slug, or null. A dated id is never emitted: the date cannot be derived. */
export function deriveHintId(raw) {
  return interpretHintSlug(raw)?.id ?? null;
}

function hintEntry(id, ref) {
  const { family, generation } = claudeIdentity(id);
  return { id, family, generation, aliases: [], existence: EXISTENCE.HINT, evidenceRefs: [ref], idDerived: true, ...probePolicyFor(family) };
}

/**
 * Hint candidates and rejected-slug records from cached Artificial Analysis
 * models and OpenRouter rows. Evidence pointers only. A claude-looking slug that
 * cannot safely become an id is recorded with its reason, never guessed.
 * @returns {{candidates: Array, rejected: Array<{source: string, slug: string, fetchedAt: string|null, reason: string}>}}
 */
export function parseHintSources({ aa, openRouter } = {}) {
  const byId = new Map();
  const rejected = [];
  const add = (slug, fetchedAt, source) => {
    const read = interpretHintSlug(slug);
    if (!read) return;
    if (!read.id) {
      rejected.push({ source, slug, fetchedAt, reason: read.reason });
      return;
    }
    const ref = normalizeEvidenceRef({ source, slug, fetchedAt });
    if (!ref) return;
    if (byId.has(read.id)) byId.get(read.id).evidenceRefs.push(ref);
    else byId.set(read.id, hintEntry(read.id, ref));
  };
  for (const model of Array.isArray(aa?.models) ? aa.models : []) {
    if (model?.creator && model.creator !== "anthropic") continue;
    add(model?.slug, aa.fetchedAt, EVIDENCE_SOURCE.ARTIFICIAL_ANALYSIS);
  }
  for (const row of Array.isArray(openRouter?.rows) ? openRouter.rows : []) {
    const slug = row?.model_permaslug;
    if (typeof slug === "string" && slug.startsWith("anthropic/")) add(slug, openRouter.fetchedAt, EVIDENCE_SOURCE.OPENROUTER);
  }
  return { candidates: normalized([...byId.values()]), rejected: normalizeRejectedHints(rejected) };
}

/** Hint candidates only (see parseHintSources for the rejected records). */
export function parseHintCandidates(sources = {}) {
  return parseHintSources(sources).candidates;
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

// Catalog capabilities hold strings, booleans and string lists only (contract.js),
// so figures are kept as decimal strings.
function publishedCapabilities(record) {
  const out = {};
  if (record.contextWindow) out.contextWindow = String(record.contextWindow);
  if (record.maxOutput) out.maxOutput = String(record.maxOutput);
  if (record.efforts) out.efforts = [...record.efforts];
  if (record.defaultEffort) out.defaultEffort = record.defaultEffort;
  if (record.lifecycleState) out.lifecycleState = record.lifecycleState;
  if (record.retirementDate) out.retirementDate = record.retirementDate;
  if (record.replacement) out.replacement = record.replacement;
  return Object.keys(out).length ? out : undefined;
}

/** Published overview ids as documented catalog entries with an `anthropic-docs` evidence ref. */
export function publishedEntries(published) {
  const out = [];
  for (const record of Array.isArray(published?.entries) ? published.entries : []) {
    const id = safeId(record?.id);
    if (!id) continue;
    const { family, generation } = claudeIdentity(id);
    out.push({
      id, displayName: record.displayName ?? undefined, family, generation,
      aliases: record.alias ? [record.alias] : [], existence: EXISTENCE.DOCUMENTED,
      evidenceRefs: [{ source: PUBLISHED_SOURCE, slug: id, fetchedAt: published.fetchedAt ?? null }],
      capabilities: publishedCapabilities(record), ...probePolicyFor(family)
    });
  }
  return normalized(out);
}

/** Lifecycle of the deprecations page on static entries the overview does not list; never adds an id. */
function withPublishedLifecycle(entries, published, listed) {
  const lifecycle = new Map((Array.isArray(published?.lifecycle) ? published.lifecycle : []).map((record) => [record.id, record]));
  return entries.map((entry) => {
    const record = listed.has(entry.id) ? null : lifecycle.get(entry.id);
    const capabilities = record ? publishedCapabilities({ lifecycleState: record.lifecycleState, retirementDate: record.retirementDate, replacement: record.replacement }) : undefined;
    return capabilities ? normalizeModelEntry({ ...entry, capabilities: { ...(entry.capabilities ?? {}), ...capabilities } }) : entry;
  });
}

// Claude Code appends a context-window marker such as "[1m]" to some ids.
function servedIdOf(value) {
  if (typeof value !== "string") return null;
  const id = value.trim().toLowerCase().replace(/\[[^\]]*\]$/, "");
  return SERVED_ID.test(id) ? safeId(id) : null;
}

const FINGERPRINT = /^[a-f0-9]{32}$/;
const FULL_ID = /^claude-[a-z0-9.-]+$/;
const accountFingerprintOf = (value) => (typeof value === "string" && FINGERPRINT.test(value) ? value : null);
// Provenance carried from the caller; every field is optional and null when not supplied.
const provenanceOf = (ctx) => ({
  requestedId: safeText(ctx?.requestedId, 128), observedAt: safeIso(ctx?.observedAt), runRef: safeText(ctx?.runRef, 128),
  accountFingerprint: accountFingerprintOf(ctx?.accountFingerprint), subscriptionType: safeText(ctx?.subscriptionType, 32)
});

/**
 * Identity status of one served id inside one run, in the strict multi-source
 * vocabulary of role-aptitude-evidence.js (IDENTITY_REASONS). `client_reported_consistent`
 * needs the init event, an assistant message and a successful result modelUsage to
 * all report exactly this id, and the request to be that same full id. It stays
 * client-reported: the process states it, nothing attests it.
 */
function identityStatusOf(servedId, requestedId, seen) {
  if (requestedId && requestedId !== servedId && !FULL_ID.test(requestedId)) return "alias_requested";
  if (requestedId && requestedId.includes("[")) return "alias_requested";
  const checks = [["init", "no_init_model"], ["message", "no_message_model"], ["usage", "no_model_usage"]];
  for (const [key, missing] of checks) if (seen[key].size === 0) return missing;
  for (const [key] of checks) if (seen[key].size !== 1 || !seen[key].has(servedId)) return "model_mismatch";
  return requestedId === servedId ? "client_reported_consistent" : "identity_unconfirmed";
}

/**
 * Pure parser for stream-json events. Returns one observation per distinct
 * (servedId, source): system/init and assistant `message.model` count as
 * `stream_init`, the keys of a successful result's `modelUsage` as `modelUsage`.
 * Token counts and costs are never read.
 *
 * Each observation carries the provenance the caller supplies (observedAt, runRef,
 * requestedId, accountFingerprint, subscriptionType; null when absent) and
 * `identityStatus`. These are client-reported facts: the merge decides whether
 * they may count as access, and without account, run and time provenance they never do.
 */
export function parseObservedModels(events, ctx = {}) {
  if (!Array.isArray(events)) return [];
  const provenance = provenanceOf(ctx);
  const seen = { init: new Set(), message: new Set(), usage: new Set() };
  const order = new Map();
  const note = (served, source, kind) => {
    const servedId = servedIdOf(served);
    if (!servedId) return;
    seen[kind].add(servedId);
    const key = `${servedId}|${source}`;
    if (!order.has(key)) order.set(key, { servedId, source });
  };
  for (const event of events) {
    if (!event || typeof event !== "object") continue;
    if (event.type === "system" && event.subtype === "init") note(event.model, EVIDENCE_SOURCE.STREAM_INIT, "init");
    else if (event.type === "assistant") note(event.message?.model, EVIDENCE_SOURCE.STREAM_INIT, "message");
    else if (event.type === "result" && event.is_error !== true && event.modelUsage && typeof event.modelUsage === "object") {
      for (const key of Object.keys(event.modelUsage)) note(key, EVIDENCE_SOURCE.MODEL_USAGE, "usage");
    }
  }
  return [...order.values()].map(({ servedId, source }) => ({
    ...provenance, servedId, source, identityStatus: identityStatusOf(servedId, provenance.requestedId, seen)
  }));
}

/**
 * Validated observations from ledger rows {requestedId, servedId, source, observedAt, runRef,
 * accountFingerprint, subscriptionType, identityStatus}. A row without servedId, a run source or
 * observedAt is dropped. Provenance a row lacks stays null: the row is then non-granting evidence
 * (the merge decides), never a proof of access.
 */
export function observationsFromRows(rows) {
  const out = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const servedId = servedIdOf(row?.servedId);
    const observedAt = safeIso(row?.observedAt);
    if (!servedId || !observedAt || !OBSERVED_SOURCES.has(row?.source)) continue;
    out.push({
      ...provenanceOf({ ...row, observedAt }), servedId, source: row.source,
      identityStatus: typeof row.identityStatus === "string" ? row.identityStatus : null
    });
  }
  return out;
}

/** Observed catalog entries; the requested id becomes an alias when it differs from the served one. */
export function observedEntries(observations) {
  const byId = new Map();
  for (const obs of observations ?? []) {
    const id = safeId(obs?.servedId);
    if (!id) continue;
    const ref = normalizeEvidenceRef({
      source: obs.source, slug: id, fetchedAt: obs.observedAt, runRef: obs.runRef, requestedId: obs.requestedId,
      accountFingerprint: obs.accountFingerprint, subscriptionType: obs.subscriptionType, identityStatus: obs.identityStatus
    });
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
 * Reads the three sources (plus `rejectedHints`: hint slugs that were not
 * turned into candidates, with a reason, and `published`: status, fetchedAt, entry count
 * and reason of the Anthropic published pages). Hint sources come from local caches only (injectable
 * readers, cache-only defaults); the documented list from `readModels` plus the published
 * pages (stored result; fetched only with `deps.refreshPublished`); observed
 * identities from `readObservations` (default: none; the invoke path is wired
 * elsewhere).
 */
export async function collectClaudeSources({ homeDir, deps = {} } = {}) {
  const { aa, openRouter } = await readCaches(homeDir, deps);
  let observations = [];
  try { observations = observationsFromRows(await (deps.readObservations?.() ?? [])); } catch { observations = []; }
  const { candidates, rejected } = parseHintSources({ aa, openRouter });
  let published = null;
  try {
    published = await (deps.readPublished
      ? deps.readPublished()
      : readAnthropicDocs({ homeDir, refresh: deps.refreshPublished === true, fetchImpl: deps.refreshPublished === true ? deps.fetchImpl : undefined }));
  } catch { published = null; }
  const fromDocs = publishedEntries(published);
  const listed = new Set(fromDocs.map((entry) => entry.id));
  return {
    hint: candidates,
    rejectedHints: rejected,
    documented: [...withPublishedLifecycle(documentedEntries(deps.readModels ?? readClaudeModels), published, listed), ...fromDocs],
    observed: observedEntries(observations),
    published: {
      status: published?.status ?? "unavailable", fetchedAt: published?.fetchedAt ?? null,
      entries: fromDocs.length, reason: published?.reason ?? (published ? null : "published_read_failed")
    }
  };
}
