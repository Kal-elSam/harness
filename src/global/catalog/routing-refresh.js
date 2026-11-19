// The catalog step of the routing refresh. It runs the offline Claude catalog
// refresh and reports only what a caller must know: a failure (reason code
// only) or a recorded change. A clean refresh with nothing to report returns
// null, so the routing refresh result keeps its previous shape.
//
// It can never break or alter routing: every error is caught here, and the
// refresh writes only under the catalog directory (refresh.js). It never edits
// an approved team or strategy, never promotes a discovered model, never probes.
import { refreshClaudeCatalog } from "./refresh.js";
import { claudeEntitlementsToAccessMap } from "./entitlement-map.js";

// Nothing documented to snapshot (an unreadable model list): not a catalog
// failure worth reporting, and there is no state to record.
const SKIPPED = new Set(["no_documented_models"]);
const REASON_CODE = /^[a-z][a-z0-9_]{0,63}$/;

const failed = (reason) => ({ state: "failed", reason: REASON_CODE.test(reason ?? "") ? reason : "catalog_refresh_failed" });

/**
 * @param {object} options
 * @param {string} options.homeDir
 * @param {() => number} [options.now]
 * @param {object} [options.entitlement] resolved Claude entitlement view (resolveClaudeEntitlements output)
 * @param {Function} [options.readModels] the documented-model reader the service already uses
 * @param {object} [options.deps] extra refreshClaudeCatalog deps (injected readers); also { refresh } to replace the refresh itself
 * @returns {Promise<null | {state: "failed", reason: string} | {state: "written", changed: true, digest: string}>}
 */
export async function refreshCatalogForRouting({ homeDir, now = Date.now, entitlement, readModels, deps = {} } = {}) {
  try {
    const { refresh = refreshClaudeCatalog, ...rest } = deps;
    const accessMap = claudeEntitlementsToAccessMap(entitlement);
    const outcome = await refresh({ homeDir, now, deps: {
      ...(readModels ? { readModels } : {}), readAccessMap: async () => accessMap, ...rest
    } });
    if (outcome?.status === "written") {
      return outcome.notice?.recorded === true ? { state: "written", changed: true, digest: outcome.digest } : null;
    }
    if (SKIPPED.has(outcome?.reason)) return null;
    return failed(outcome?.reason ?? outcome?.status);
  } catch {
    return failed("catalog_refresh_error");
  }
}
