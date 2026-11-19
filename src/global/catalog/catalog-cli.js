// kairo team catalog [--json] [--provider claude] [--ack]
// Without --ack it is read-only: it prints the merged catalog view and never
// refreshes, fetches, probes or writes. With --ack it acknowledges the pending
// re-evaluation notice by its digest (notice.js acknowledgePendingReevaluation):
// one ack line appended to changes.jsonl, the notice removed, and nothing else
// touched (no snapshot, history, team, strategy or approval file; no probe).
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
  const homeDir = deps.homeDir ?? resolveHomeDir();
  if (options.ack) return acknowledgeNotice({ homeDir, provider, options, deps, log });
  const report = await readCatalogReport({
    homeDir, provider, nowMs: deps.nowMs ?? Date.now(),
    deps: deps.catalogDeps ?? (deps.readModels ? { readModels: deps.readModels } : {})
  });
  if (options.json) log(JSON.stringify(report));
  else for (const line of formatCatalogReport(report)) log(line);
  return report;
}
