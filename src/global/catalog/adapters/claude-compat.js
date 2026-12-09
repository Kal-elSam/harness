// Merged Claude catalog reader. A sibling of readClaudeModels() (which is not
// modified): it returns the stored snapshot's view with hint candidates in a
// separate field. Read-only: no fetch, no probe, no write.
import { buildCatalogView, mergeCatalogSources } from "../merge.js";
import { readCurrentSnapshot } from "../store.js";
import { PROVIDER, documentedEntries } from "./claude-discovery.js";

/**
 * @param {object} [options]
 * @param {string} [options.homeDir] harness home; without it only the documented list is used
 * @param {number} [options.nowMs]
 * @param {object} [options.deps] { snapshot, readModels }
 */
export async function readClaudeCatalog({ homeDir, nowMs = Date.now(), deps = {} } = {}) {
  let snapshot = deps.snapshot ?? null;
  if (!snapshot && homeDir) {
    try { snapshot = await readCurrentSnapshot(homeDir, PROVIDER); } catch { snapshot = null; }
  }
  const models = snapshot?.models
    ?? mergeCatalogSources({ documented: documentedEntries(deps.readModels), nowMs });
  return { ...buildCatalogView(models, { nowMs, rejectedHints: snapshot?.rejectedHints ?? [] }), snapshot: snapshot ? { digest: snapshot.digest, fetchedAt: snapshot.fetchedAt } : null };
}
