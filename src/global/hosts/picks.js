import { readTeamRoute } from "../team/routing-input-cache.js";
import { catalogRowBillingGate } from "../intelligence/billing-policy.js";
import { isGentleOwnedActor } from "../intelligence/role-catalog.js";

/**
 * Read-only picks per catalog role from the T5 route. A STALE route falls back
 * to the approved assignment (source "approved-fallback"). Roles that are not
 * in the approved team follow their `sourceRole` / `extendsRole` base role.
 * Billing (correction batch L8): a model the billing policy does not admit is
 * never a pick, so roles sync never materializes it in an agent file; it is not
 * replaced by another model and not left model-less (which would inherit the
 * host model). The role is reported in `billingBlocked` and in a note instead.
 * @returns {Promise<{picks: Record<string, {adapterId: string, model: string, source: string, viaRole?: string}>, notes: string[],
 *   billingBlocked: Record<string, {adapterId: string, model: string, code: string, state: string, reason: string, message: string}>}>}
 */
export async function collectRolePicks({ catalog, projectRoot, homeDir, host, readRoute = readTeamRoute } = {}) {
  const picks = {};
  const notes = [];
  const billingBlocked = {};
  const cache = new Map();
  const route = async (role) => {
    if (!cache.has(role)) {
      cache.set(role, readRoute({ role, cwd: projectRoot, homeDir, ...(host ? { activeHost: host } : {}) }).catch((error) => ({ error })));
    }
    return cache.get(role);
  };
  for (const [id, entry] of Object.entries(catalog.registry)) {
    const candidates = [id, entry.sourceRole, entry.extendsRole].filter((value, index, all) => typeof value === "string" && all.indexOf(value) === index);
    for (const role of candidates) {
      const result = await route(role);
      if (result.error) {
        if (result.error.code === "no_approved_team") { notes.push(result.error.message); return { picks: {}, notes, billingBlocked: {} }; }
        continue;
      }
      const model = result.model;
      // A route that withheld its approved model for billing (the STALE fallback revalidates billing) reports the role as billing-blocked.
      const withheld = result.blockedAssignment?.billing;
      if (!model?.modelId && withheld?.code) {
        const blocked = result.blockedAssignment.model ?? {};
        billingBlocked[id] = { adapterId: result.blockedAssignment.provider ?? blocked.adapterId ?? null, model: blocked.modelId ?? null, code: withheld.code,
          state: withheld.state, reason: withheld.reason, message: typeof result.why === "string" ? result.why : withheld.reason };
        // gentle-ai roles never get a Kairo role file, so only Kairo roles carry the note.
        if (!isGentleOwnedActor(id)) notes.push(`${id}: billing-blocked, no role file written: ${billingBlocked[id].message}`);
        break;
      }
      if (!model?.modelId || (result.decision !== "ROUTED" && result.decision !== "STALE")) continue;
      const adapterId = result.provider ?? model.adapterId;
      const billing = catalogRowBillingGate({ ...model, adapterId: model.adapterId ?? adapterId });
      if (billing) {
        billingBlocked[id] = { adapterId, model: model.modelId, code: billing.code, state: billing.state, reason: billing.reason, message: billing.message };
        if (!isGentleOwnedActor(id)) notes.push(`${id}: billing-blocked, no role file written: ${billing.message}`);
        break;
      }
      picks[id] = {
        adapterId,
        model: model.modelId,
        source: result.decision === "STALE" ? "approved-fallback" : "route",
        ...(role === id ? {} : { viaRole: role })
      };
      break;
    }
  }
  return { picks, notes, billingBlocked };
}
