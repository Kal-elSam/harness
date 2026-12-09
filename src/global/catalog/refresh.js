// One offline refresh of the Claude catalog: collect the three sources from local
// caches, merge, snapshot, diff against history, persist, and leave a change
// notice. It writes ONLY under <catalogDir>/claude/. It never edits an approved
// team, strategy or any other store, never fetches, never probes: a change only
// becomes a pending notice for an explicit re-evaluation.
//
// Every successful refresh stores a snapshot (even an unchanged one): the
// two-snapshot removal rule counts consecutive successful snapshots. A failed
// collection stores nothing, so a failure can never look like a removal.
import { buildSnapshot } from "./contract.js";
import { diffSnapshots } from "./diff.js";
import { mergeCatalogSources } from "./merge.js";
import { recordCatalogChange } from "./notice.js";
import { listSnapshotHistory, withCatalogLock, writeCatalogSnapshot } from "./store.js";
import { ADAPTER_ID, ADAPTER_VERSION, PROVIDER, collectClaudeSources } from "./adapters/claude-discovery.js";

export const CLAUDE_SOURCE_ID = "claude-merged";

/**
 * @param {object} options
 * @param {string} options.homeDir
 * @param {() => number} [options.now]
 * @param {object} [options.deps] collectClaudeSources deps plus { readAccessMap, cliVersion }
 * @param {object} [options.lockOptions]
 * @returns {Promise<{status: "written"|"busy"|"failed"|"too_large"|"invalid", digest?: string, diff?: object, notice?: object, reason?: string}>}
 */
export async function refreshClaudeCatalog({ homeDir, now = Date.now, deps = {}, lockOptions } = {}) {
  const nowMs = now();
  const sources = await collectClaudeSources({ homeDir, deps });
  if (sources.documented.length === 0) return { status: "failed", reason: "no_documented_models" };
  let accessMap = {};
  try { accessMap = (await deps.readAccessMap?.()) ?? {}; } catch { accessMap = {}; }

  const outcome = await withCatalogLock(homeDir, PROVIDER, async () => {
    const history = await listSnapshotHistory(homeDir, PROVIDER);
    const models = mergeCatalogSources({ ...sources, previous: history[0] ?? null, accessMap, nowMs });
    const snapshot = buildSnapshot({
      provider: PROVIDER, adapter: ADAPTER_ID, sourceId: CLAUDE_SOURCE_ID,
      fetchedAt: new Date(nowMs).toISOString(), adapterVersion: ADAPTER_VERSION, cliVersion: deps.cliVersion, models, rejectedHints: sources.rejectedHints
    });
    const diff = diffSnapshots(snapshot, history);
    const written = await writeCatalogSnapshot(homeDir, PROVIDER, snapshot, { assumeLocked: true });
    if (written.status !== "written") return { status: written.status };
    const notice = await recordCatalogChange(homeDir, PROVIDER, { diff, at: snapshot.fetchedAt }, { assumeLocked: true });
    return { status: "written", digest: snapshot.digest, diff, notice };
  }, lockOptions);
  return outcome.locked ? outcome.value : { status: "busy" };
}
