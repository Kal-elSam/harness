// Read-only views of the common catalog for operators: the merged model view,
// the last recorded diff and the pending re-evaluation notice. Nothing here
// writes, fetches, spawns or probes; acknowledging a notice is the separate
// `kairo team catalog --ack` path (catalog-cli.js, notice.js).
import { readClaudeCatalog } from "./adapters/claude-compat.js";
import { PROVIDER as CLAUDE, documentedEntries } from "./adapters/claude-discovery.js";
import { mergeCatalogSources } from "./merge.js";
import { readCatalogChanges, readPendingReevaluation } from "./notice.js";
import { readCurrentSnapshot } from "./store.js";
import { readExternalEvidenceAssociation, readProviderModelDetails } from "./model-details.js";
import { allowedEfforts } from "../team/effort-policy.js";

export const CATALOG_PROVIDERS = Object.freeze([CLAUDE]);
const LINE_IDS = 3;

const union = (docs, key) => [...new Set(docs.flatMap((change) => change.summary?.[key] ?? []))];

/** Compact summary of a pending-reevaluation document: ids, counts and dates only. */
export function summarizePendingNotice(doc, provider) {
  const changes = Array.isArray(doc?.changes) ? doc.changes : [];
  return {
    pending: true,
    provider,
    changeCount: Number.isFinite(doc?.changeCount) ? doc.changeCount : changes.length,
    firstDetectedAt: doc?.firstDetectedAt ?? null,
    updatedAt: doc?.updatedAt ?? null,
    added: union(changes, "added"),
    removed: union(changes, "removed"),
    accessChanged: union(changes, "accessChanged"),
    newerGenerationDetected: union(changes, "newerGenerationDetected"),
    note: doc?.note ?? null
  };
}

/** The pending notice summary, or null when none exists. Never throws. */
export async function readCatalogNotice(homeDir, provider = CLAUDE) {
  try {
    const doc = await readPendingReevaluation(homeDir, provider);
    return doc ? summarizePendingNotice(doc, provider) : null;
  } catch {
    return null;
  }
}

const idList = (ids) => `${ids.slice(0, LINE_IDS).join(", ")}${ids.length > LINE_IDS ? `, +${ids.length - LINE_IDS} more` : ""}`;

/** One line for `team route --refresh`. Approved teams are never modified by a catalog change. */
export function catalogNoticeLine(notice) {
  const parts = [];
  if (notice.added.length) parts.push(`${notice.added.length} new (${idList(notice.added)})`);
  if (notice.accessChanged.length) parts.push(`${notice.accessChanged.length} access change${notice.accessChanged.length > 1 ? "s" : ""} (${idList(notice.accessChanged)})`);
  if (notice.removed.length) parts.push(`${notice.removed.length} removed (${idList(notice.removed)})`);
  if (notice.newerGenerationDetected.length) parts.push(`newer generation (${idList(notice.newerGenerationDetected)})`);
  const detail = parts.length ? parts.join(", ") : `${notice.changeCount} change${notice.changeCount === 1 ? "" : "s"}`;
  return `Model catalog changed (${notice.provider}): ${detail}; approved teams unchanged. Run kairo team catalog to review.`;
}

/**
 * The merged catalog report for one provider. `models` holds documented and
 * observed ids; `hints` splits hint-only ids into `current`, `legacy` and
 * `uncertain` (records only); `candidates` is current + legacy (discovered, not
 * routable). Nothing a hint carries grants access, aptitude or launchability.
 * `providerModels` lists the Claude and the Codex models with their sources,
 * efforts, default effort, context window, lifecycle and configuration keys;
 * `externalEvidence` associates the stored Artificial Analysis and LMArena names
 * with those models (unmatched names kept with their reason). All from stored
 * evidence: nothing here fetches, spawns or writes.
 */
export async function readCatalogReport({ homeDir, provider = CLAUDE, nowMs = Date.now(), deps = {} } = {}) {
  let snapshot = deps.snapshot ?? null;
  if (!snapshot && homeDir) {
    try { snapshot = await readCurrentSnapshot(homeDir, CLAUDE); } catch { snapshot = null; }
  }
  const view = await readClaudeCatalog({ homeDir, nowMs, deps: { ...deps, ...(snapshot ? { snapshot } : {}) } });
  const entries = snapshot?.models ?? mergeCatalogSources({ documented: documentedEntries(deps.readModels), nowMs });
  const providerModels = await readProviderModelDetails({ homeDir, entries, deps });
  const externalEvidence = await readExternalEvidenceAssociation({ homeDir, details: providerModels, deps });
  let lastChange = null;
  try {
    const last = (await readCatalogChanges(homeDir, provider)).at(-1);
    if (last) lastChange = { at: last.at, fromDigest: last.fromDigest ?? null, toDigest: last.toDigest, summary: last.summary };
  } catch { lastChange = null; }
  const notice = await readCatalogNotice(homeDir, provider);
  return {
    provider,
    status: view.status,
    source: view.source,
    snapshot: view.snapshot,
    models: view.models,
    candidates: view.candidates,
    hints: view.hints,
    lastChange,
    pendingReevaluation: notice ?? { pending: false, provider },
    providerModels,
    externalEvidence
  };
}

const modelLine = (m) => {
  const policy = m.probePolicy ? ` probePolicy=${m.probePolicy} (owner consent required before any probe)` : "";
  return `  ${m.id} (${m.displayName}) existence=${m.existence} access=${m.access} state=${m.discoveryState}${policy}`;
};

const uncertainLine = (r) => `  ${r.slug} [${r.source}] reason=${r.reason}`;

function changeLine(change) {
  const s = change.summary ?? {};
  const parts = [];
  if (s.added?.length) parts.push(`added ${s.added.join(", ")}`);
  if (s.removed?.length) parts.push(`removed ${s.removed.join(", ")}`);
  if (s.accessChanged?.length) parts.push(`access changed ${s.accessChanged.join(", ")}`);
  if (s.aliasChanged?.length) parts.push(`alias changed ${s.aliasChanged.join(", ")}`);
  if (s.newerGenerationDetected?.length) parts.push(`newer generation ${s.newerGenerationDetected.join(", ")}`);
  return `Last change: ${change.at} ${parts.length ? parts.join("; ") : "coverage changed"}`;
}

const UNMATCHED_SHOWN = 10;
const effortText = (m) => {
  const { levels, source } = allowedEfforts({ provider: m.provider, supportedEfforts: m.efforts });
  return `${levels.length ? levels.join(",") : "none"} (${source})`;
};

function detailLine(m) {
  const life = m.lifecycle ?? {};
  return `  ${m.provider} ${m.id} sources=${m.sources.length ? m.sources.join(",") : "none"} efforts=${effortText(m)} default=${m.defaultEffort ?? "none"}`
    + ` context=${m.contextWindow ?? "unknown"} lifecycle=${life.state ?? "unknown"}`
    + `${life.retirementDate ? ` retires=${life.retirementDate}` : ""}${life.replacement ? ` replacement=${life.replacement}` : ""}`;
}

const unmatchedList = (rows) => `${rows.slice(0, UNMATCHED_SHOWN).map((row) => `${row.name ?? "(no name)"} (${row.reason})`).join(", ")}`
  + `${rows.length > UNMATCHED_SHOWN ? `, +${rows.length - UNMATCHED_SHOWN} more (see --json)` : ""}`;

/** Plain text rendering of readCatalogReport(). */
export function formatCatalogReport(report) {
  const launchable = report.models.filter((m) => m.launchable);
  const listed = report.models.filter((m) => !m.launchable);
  const lines = [report.snapshot
    ? `Model catalog (${report.provider}): snapshot ${report.snapshot.digest.slice(0, 8)} from ${report.snapshot.fetchedAt}`
    : `Model catalog (${report.provider}): no snapshot yet; documented list only. Run kairo team route --refresh to record one.`];
  lines.push("Launchable models:", ...(launchable.length ? launchable.map(modelLine) : ["  none"]));
  lines.push("Listed, not launchable (access not verified):", ...(listed.length ? listed.map(modelLine) : ["  none"]));
  // `hints` is absent only on a report built by an older caller: fall back to the flat list.
  const hints = report.hints ?? { current: report.candidates, legacy: [], uncertain: [] };
  lines.push("Candidates (hints: discovered, not routable):", ...(hints.current.length ? hints.current.map(modelLine) : ["  none"]));
  lines.push("Legacy hints (older generations than the newest documented one; valid history, not routable):", ...(hints.legacy.length ? hints.legacy.map(modelLine) : ["  none"]));
  lines.push("Uncertain hints (ambiguous or malformed listing slugs; records only, never candidates):", ...(hints.uncertain.length ? hints.uncertain.map(uncertainLine) : ["  none"]));
  if (report.providerModels) {
    const codex = report.providerModels.codex;
    lines.push("Model details (sources, efforts, default effort, context window, lifecycle):",
      ...report.providerModels.claude.map(detailLine), ...codex.models.map(detailLine));
    if (codex.status !== "cached") lines.push(`  codex: ${codex.reason ?? codex.status}`);
  }
  if (report.externalEvidence) {
    const { artificialAnalysis: aa, lmarena: arena } = report.externalEvidence;
    lines.push(`External evidence: Artificial Analysis ${aa.matched.length} matched, ${aa.unmatched.length} unmatched; LMArena ${arena.matched.length} matched, ${arena.unmatched.length} unmatched (no numeric weight).`);
    if (aa.unmatched.length) lines.push(`  Unmatched Artificial Analysis names: ${unmatchedList(aa.unmatched)}`);
    if (arena.unmatched.length) lines.push(`  Unmatched LMArena names: ${unmatchedList(arena.unmatched)}`);
  }
  lines.push(report.lastChange ? changeLine(report.lastChange) : "Last change: none recorded");
  const pending = report.pendingReevaluation;
  lines.push(pending.pending
    ? `Pending re-evaluation: yes (${pending.changeCount} change${pending.changeCount === 1 ? "" : "s"} since ${pending.firstDetectedAt}); approved teams are not modified.`
    : "Pending re-evaluation: none");
  return lines;
}
