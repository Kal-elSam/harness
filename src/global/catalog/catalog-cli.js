// kairo team catalog [--json] [--provider claude] [--refresh | --ack]
// Without --refresh or --ack it is read-only: it prints the merged catalog view and
// never refreshes, fetches, probes or writes. With --ack it acknowledges the pending
// re-evaluation notice by its digest (notice.js acknowledgePendingReevaluation):
// one ack line appended to changes.jsonl, the notice removed, and nothing else
// touched (no snapshot, history, team, strategy or approval file; no probe).
// With --refresh it is the explicit refresh of the published sources (Anthropic
// docs, Artificial Analysis free, LMArena; service.refreshPublishedSources): the
// only network of this command. It also refreshes the Codex account model list
// through `codex app-server` (JSON-RPC initialize and model/list only, into the
// same last-good store the preflight writes; a failed read keeps the last good
// list). It then records the catalog snapshot through the shared catalog refresh
// step and prints the report. It never spawns claude, never runs codex exec, never
// reads usage, rate limits or auth, never probes entitlement or aptitude, and never
// edits a team or strategy.
import { resolveHomeDir } from "../paths.js";
import { acknowledgePendingReevaluation, readPendingReevaluation } from "./notice.js";
import { CATALOG_PROVIDERS, formatCatalogReport, readCatalogReport } from "./report.js";

async function acknowledgeNotice({ homeDir, provider, options, deps, log }) {
  const readPending = deps.readPending ?? ((home, name) => readPendingReevaluation(home, name));
  const pending = await readPending(homeDir, provider);
  if (!pending) {
    if (options.json) log(JSON.stringify({ provider, acknowledged: false, pending: false }));
    else log(`No pending re-evaluation notice to acknowledge (${provider}).`);
    return { provider, acknowledged: false, pending: false };
  }
  const outcome = await acknowledgePendingReevaluation(homeDir, provider, { digest: pending.toDigest, at: new Date(deps.nowMs ?? Date.now()).toISOString() }, deps.lockOptions);
  if (outcome.status === "nothing_pending") {
    if (options.json) log(JSON.stringify({ provider, acknowledged: false, pending: false }));
    else log(`No pending re-evaluation notice to acknowledge (${provider}).`);
    return { provider, acknowledged: false, pending: false };
  }
  if (outcome.status !== "acknowledged") {
    const reason = outcome.status === "busy" ? "busy" : "digest_mismatch";
    const message = reason === "busy"
      ? `The catalog is being updated (${provider}); the notice was not acknowledged. Retry in a moment.`
      : `The pending notice changed while acknowledging (${provider}); it was not acknowledged. Run kairo team catalog to review, then retry.`;
    if (options.json) log(JSON.stringify({ provider, acknowledged: false, pending: true, reason }));
    else log(message);
    process.exitCode = 1;
    return { provider, acknowledged: false, pending: true, reason };
  }
  const result = { provider, acknowledged: true, digest: outcome.digest, changeCount: outcome.changeCount, firstDetectedAt: outcome.firstDetectedAt, at: outcome.at };
  if (options.json) log(JSON.stringify(result));
  else {
    log(`Acknowledged the catalog re-evaluation notice (${provider}): ${outcome.changeCount} change${outcome.changeCount === 1 ? "" : "s"} since ${outcome.firstDetectedAt ?? "unknown"}, digest ${outcome.digest.slice(0, 8)}.`);
    log("Approved teams are not modified. Change history and snapshots are kept; a later catalog change raises a new notice.");
  }
  return result;
}

export async function runTeamCatalogCli(options = {}, deps = {}) {
  const log = deps.log ?? console.log;
  const provider = options.provider ?? CATALOG_PROVIDERS[0];
  if (!CATALOG_PROVIDERS.includes(provider)) {
    log(`Unknown catalog provider "${provider}". Use ${CATALOG_PROVIDERS.join(", ")}.`);
    process.exitCode = 1;
    return null;
  }
  if (options.refresh && options.ack) {
    log("Use --refresh or --ack, not both.");
    process.exitCode = 1;
    return null;
  }
  const homeDir = deps.homeDir ?? resolveHomeDir();
  if (options.ack) return acknowledgeNotice({ homeDir, provider, options, deps, log });
  let publishedRefresh = null;
  if (options.refresh) {
    const service = deps.getService ? await deps.getService() : await buildRefreshService(homeDir, deps.env ?? process.env);
    publishedRefresh = await service.refreshPublishedSources();
  }
  const report = await readCatalogReport({
    homeDir, provider, nowMs: deps.nowMs ?? Date.now(),
    deps: deps.catalogDeps ?? (deps.readModels ? { readModels: deps.readModels } : {})
  });
  const result = publishedRefresh ? { ...report, publishedRefresh } : report;
  if (options.json) log(JSON.stringify(result));
  else {
    if (publishedRefresh) for (const line of formatPublishedRefresh(publishedRefresh)) log(line);
    for (const line of formatCatalogReport(report)) log(line);
  }
  return result;
}

/** The account-scope service the preflight uses: it never routes and needs no project. */
async function buildRefreshService(homeDir, env) {
  const { createConversationService } = await import("../team/service.js");
  return createConversationService({ homeDir, env, accountScope: true, recoverRuns: async () => {}, writeRoutingInputCache: async () => {} });
}

/** One line per published source of an explicit refresh, plus the catalog snapshot step. */
export function formatPublishedRefresh(refresh) {
  const docs = refresh.anthropicDocs ?? {};
  const aa = refresh.artificialAnalysis ?? {};
  const arena = refresh.lmarena ?? {};
  const codex = refresh.codexModels ?? {};
  const catalog = refresh.catalog ?? {};
  const note = (value) => (value ? ` (${value})` : "");
  return [
    "Published sources refreshed:",
    `  Anthropic docs: ${docs.status ?? "unknown"}, ${docs.entries ?? 0} models${note(docs.reason)}`,
    `  Artificial Analysis: ${aa.status ?? "unknown"}${aa.fetchedAt ? ` from ${aa.fetchedAt}` : ""}${note(aa.error)}`,
    `  LMArena: ${arena.status ?? "unknown"}, ${arena.rows ?? 0} rows${note(arena.error)}`,
    `  Codex model/list: ${codex.status ?? "unknown"}, ${codex.models ?? 0} models${note(codex.error)}`,
    `  Catalog snapshot: ${catalog.state ?? "unknown"}${catalog.reason ? ` (${catalog.reason})` : catalog.changed ? " (changed; see the pending re-evaluation)" : ""}`
  ];
}
