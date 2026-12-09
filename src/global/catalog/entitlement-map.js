// Maps the Claude entitlement store's resolved states onto the catalog's own
// access enum (contract.js ACCESS), at integration time. The catalog contract
// itself imports nothing from the store; this adapter-side module imports the
// store's exported vocabulary constants only and never edits the store.
//
//   allowed                                  -> allowed
//   denied                                   -> denied
//   unverified + evidenceState probe_timeout -> probe_timeout (technical, transient)
//   unverified, never tested / expired /
//   temporary limit / anything else          -> not mapped (reads as unverified)
//
// An unmapped id is left out on purpose: an undated "unverified" entry would
// otherwise outrank newer run evidence in merge.js. `stale` is never produced
// here; the catalog TTL (ttl.js) derives it from the dated evidence itself.
import { ENTITLEMENT, PROBE_TIMEOUT } from "../observability/claude-model-entitlement.js";
import { ACCESS, safeId, safeIso } from "./contract.js";

/**
 * @param {Record<string, {status?: string, evidenceState?: string, probedAt?: string|null}>} resolved
 *   the output of resolveClaudeEntitlements (or the service's claudeEntitlement view)
 * @returns {Record<string, {access: string, fetchedAt: string}>}
 */
export function claudeEntitlementsToAccessMap(resolved) {
  const out = {};
  if (!resolved || typeof resolved !== "object" || Array.isArray(resolved)) return out;
  for (const [rawId, entry] of Object.entries(resolved)) {
    const id = safeId(rawId);
    if (!id || !entry || typeof entry !== "object") continue;
    let access = null;
    if (entry.status === ENTITLEMENT.ALLOWED) access = ACCESS.ALLOWED;
    else if (entry.status === ENTITLEMENT.DENIED) access = ACCESS.DENIED;
    else if (entry.status === ENTITLEMENT.UNVERIFIED && entry.evidenceState === PROBE_TIMEOUT) access = ACCESS.PROBE_TIMEOUT;
    const fetchedAt = safeIso(entry.probedAt);
    // Evidence without a usable time cannot be aged: it is not proof.
    if (access && fetchedAt) out[id] = { access, fetchedAt };
  }
  return out;
}
