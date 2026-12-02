// Offline aptitude planning (03A launch 1, S16): `kairo intelligence aptitude-plan --offline`.
//
// The ordinary plan reads its candidates through the service preflight (catalog mode), whose snapshot spawns provider CLIs (usage, model
// lists, auth), reads benchmark sources from the network and writes the routing-input cache. The offline plan reads ONLY the routing inputs
// already persisted for the repository (a copied cache), through the existing cache reader (readLocalBootstrapEvidence, with acceptStale so
// an older copy stays usable and its age is reported): no network, no provider call, no refresh, no write. What it plans is an observation
// made when the cache was written, never current availability.
//
// The coverage section answers what the plan covers beyond the roles that have a probe: both team providers, the nine official seats
// (OFFICIAL_SEAT_ROLES), the on-demand roles (default catalog roles that are not seats, plus the `available` catalog roles), the Master
// (the advisory section of `kairo team default`/`team show`, recomputed over the cached pool) and the evidence each role requires by risk.
// The evidence requirement is derived from the registry traits (permission, class) with the proportional-evidence proposal of the 03.0
// dry run (odd/tasks/runtime-stage-03.md, L3 "Minimal evaluation proposal" items 3 to 5). It is a planning statement, not the final
// evidence policy (`evidencePolicy.final` is false), and it never authorizes, promotes or lowers anything. Since 03A launch 4 each role also carries
// the statement of the one evidence policy (role-aptitude-evidence.js evidencePolicy, read on the facts of the role registry): what an unconfirmed pass
// (Codex requested_echo) could be worth for that role. It is information; no probe is run and no tier, seat or route changes because of it.
import { findLocalProjectRoot } from "../team/default-team-bootstrap.js";
import { readLocalBootstrapEvidence, routingInputCachePath } from "../team/routing-input-cache.js";
import { masterOrchestratorSection } from "../team/default-preset.js";
import { OFFICIAL_SEAT_ROLES } from "../team/native-agent-map.js";
import { DEFAULT_CATALOG_ROLES, ROLE_REGISTRY } from "./role-registry.js";
import { probeForRole } from "./role-aptitude-probes.js";
import { aptitudeEvidenceStatement } from "./role-aptitude-evidence.js";

export const OFFLINE_PLAN_SOURCE = "routing-input-cache";

/**
 * The persisted routing inputs of the repository at `cwd`, read from disk and nothing else. Throws (nothing written, nothing refreshed)
 * when the repository has no usable cache. Returns the candidate inputs the planner reads and the `offline` provenance block.
 */
export async function readOfflineAptitudeInputs({ homeDir, cwd, now = Date.now() } = {}) {
  const projectRoot = await findLocalProjectRoot(cwd);
  const cachePath = routingInputCachePath(homeDir, projectRoot);
  const local = await readLocalBootstrapEvidence({ homeDir, projectRoot, now, mode: "offline-plan", acceptStale: true });
  if (!local.intelligence) {
    throw new Error(`aptitude-plan --offline: no persisted routing inputs are usable for ${projectRoot} (${local.stale ?? local.evidence?.state ?? "unknown"}; expected ${cachePath}); nothing was refreshed and no provider was called. Copy a routing-input-cache.json into this home, or plan without --offline.`);
  }
  const { intelligence, evidence } = local;
  return {
    projectRoot,
    candidates: { scoredAll: intelligence.scoredAll, eligibility: intelligence.eligibility, registry: intelligence.registry,
      providerCapacity: intelligence.providerCapacity, modelEntitlement: intelligence.modelEntitlement },
    offline: {
      mode: "offline", source: OFFLINE_PLAN_SOURCE, cachePath, generatedAt: evidence.generatedAt, ageMs: evidence.ageMs,
      cacheState: evidence.state, ...(local.stale ? { staleReason: local.stale } : {}), availability: evidence.availability,
      providers: evidence.providers, entitlementExpired: evidence.entitlementExpired,
      refreshed: false, network: "none", providerCalls: "none",
      note: "planned from the persisted routing inputs only; an observation made at generatedAt, never current availability"
    }
  };
}

// Risk classes, from the registry traits only (permission first, then class). A role that changes something (writes, delivery, scratch
// commands) or decides whether work passes (gate, authority) carries a risk of its own; coordination and read-only roles do not.
function riskOf(entry) {
  const { permission, class: roleClass, cell } = entry;
  if (permission === "scoped-write" || permission === "docs-only") return "writes";
  if (permission === "authorized-delivery") return "delivery";
  if (permission === "scratch-only") return "scratch";
  // Read-only roles of the quality cell (Reviewer, Security Reviewer, Quality Lead, Change Verifier) decide whether work passes.
  if (cell === "quality" || roleClass === "verification") return "gate";
  if (roleClass === "authority") return "authority";
  if (roleClass === "coordination") return "coordination";
  return "read-only";
}
// 03.0 proposal items 3 and 4: an own role-probe pass for the roles that write, deliver, gate or decide; indirect evidence for read-only,
// coordination and scratch-only roles (their own probe stays optional). Item 5: a required probe that does not exist is a gap that stays
// pending, never lowered.
const REQUIRED_EVIDENCE = Object.freeze({
  writes: "own_probe_pass", delivery: "own_probe_pass", gate: "own_probe_pass", authority: "own_probe_pass",
  scratch: "indirect", coordination: "indirect", "read-only": "indirect"
});

function roleCoverage(role, kind, plan) {
  const entry = ROLE_REGISTRY[role];
  const probe = probeForRole(role);
  const planned = probe ? plan.roles.find(item => item.role === probe.role) : undefined;
  const riskClass = riskOf(entry);
  const requiredEvidence = REQUIRED_EVIDENCE[riskClass];
  const status = !probe ? "no_probe" : planned ? "planned" : entry.catalog === "available" ? "planned_only_on_request" : "not_planned";
  return {
    role, kind, catalog: entry.catalog, probe: probe?.probeId ?? null, probeRole: probe?.role ?? null, status, evidence: aptitudeEvidenceStatement(role),
    ...(planned ? { plan: { stage1: planned.stage1.map(model => `${model.adapterId}::${model.modelId}`),
      stage2: planned.stage2.map(item => `${item.model.adapterId}::${item.model.modelId}`), excluded: planned.excluded.length } } : {}),
    risk: { class: riskClass, permission: entry.permission, roleClass: entry.class, cell: entry.cell, tier: entry.tier, requiredEvidence,
      ...(requiredEvidence === "own_probe_pass" && !probe ? { gap: "required evidence has no probe: stays pending, never lowered" } : {}) }
  };
}

/**
 * The coverage of one plan (offline mode). Pure over its inputs: it reads and writes nothing.
 * `providers` are the team providers plus claude and codex (the two the official team uses), each with its cached candidates, its cached
 * eligibility, its declared served-identity capability and the plan blocker that names it, if any.
 */
export function buildAptitudeCoverage({ plan, candidates = {}, teamProviders = [], identityCapabilities = {} }) {
  const pool = candidates.scoredAll ?? [];
  const providers = [...new Set(["claude", "codex", ...teamProviders])].sort().map(provider => {
    const blocker = (plan.blockers ?? []).find(item => item.adapterId === provider);
    const declaration = identityCapabilities?.[provider];
    return {
      provider, teamProvider: teamProviders.includes(provider),
      candidates: [...new Set(pool.filter(model => model.adapterId === provider).map(model => `${model.adapterId}::${model.modelId}`))].sort(),
      eligibility: candidates.eligibility?.[provider] ?? null,
      servedIdentity: declaration ? { source: declaration.source ?? null, version: declaration.version ?? null, reason: declaration.reason ?? null } : null,
      blocker: blocker?.code ?? null
    };
  });
  const seats = OFFICIAL_SEAT_ROLES.map(role => roleCoverage(role, "seat", plan));
  const onDemandRoles = [...DEFAULT_CATALOG_ROLES.filter(role => !OFFICIAL_SEAT_ROLES.includes(role)),
    ...Object.keys(ROLE_REGISTRY).filter(role => ROLE_REGISTRY[role].catalog === "available")];
  const onDemand = onDemandRoles.map(role => roleCoverage(role, "on-demand", plan));
  const section = masterOrchestratorSection({ pool, eligibility: candidates.eligibility ?? {}, registry: candidates.registry ?? null,
    providerCapacity: candidates.providerCapacity ?? null });
  const master = {
    advisory: true, aptitude: "not_measured", criterion: section.criterion,
    byHost: section.byHost.map(entry => ({ host: entry.host, recommendation: entry.recommendation
      ? { provider: entry.recommendation.provider, modelId: entry.recommendation.modelId, effort: entry.recommendation.effort } : null,
    reasonCode: entry.reasonCode, reason: entry.reason }))
  };
  return {
    providers, seats, onDemand, master,
    evidencePolicy: { final: false, source: "odd/tasks/runtime-stage-03.md L3, minimal evaluation proposal items 3 to 5 (03.0 dry run)",
      decidedIn: "03A launch 3 (evidence policy by responsibility, risk and effects)", policy: "role-aptitude-evidence.evidencePolicy", requiredEvidence: { ...REQUIRED_EVIDENCE } }
  };
}

/** Human lines of the offline block and the coverage (aptitude-plan --offline without --json). */
export function formatOfflineCoverage(plan) {
  const { offline, coverage } = plan;
  const lines = [
    `Offline: ${offline.source} ${offline.cachePath} (${offline.cacheState}, generated ${new Date(offline.generatedAt).toISOString()}, age ${Math.round(offline.ageMs / 60000)} min); no network, no provider call, nothing refreshed. ${offline.note}.`,
    `Coverage: providers ${coverage.providers.map(row => row.provider).join(", ")}; ${coverage.seats.length} seats; ${coverage.onDemand.length} on-demand roles; Master (advisory, aptitude ${coverage.master.aptitude}).`
  ];
  for (const row of coverage.providers) {
    lines.push(`Provider ${row.provider}: ${row.candidates.length} cached candidate(s)${row.candidates.length ? ` (${row.candidates.join(", ")})` : ""}; eligibility ${row.eligibility ? (row.eligibility.ok ? "ok" : row.eligibility.cause ?? "not ok") : "unknown"}; served identity source ${row.servedIdentity?.source ?? "none"}${row.blocker ? `; blocker ${row.blocker}` : ""}.`);
  }
  for (const row of [...coverage.seats, ...coverage.onDemand]) {
    const label = row.kind === "seat" ? "Seat" : "On-demand";
    lines.push(`${label} ${row.role}: ${row.risk.class}, required ${row.risk.requiredEvidence}, ${row.probe ? `probe ${row.probe} (${row.status})` : "no probe"}${row.risk.gap ? `; ${row.risk.gap}` : ""}.`);
  }
  for (const entry of coverage.master.byHost) {
    lines.push(`Master for ${entry.host}: ${entry.recommendation ? `${entry.recommendation.provider}/${entry.recommendation.modelId}` : `none (${entry.reasonCode})`}; advisory only, Master aptitude not measured.`);
  }
  lines.push(`Evidence by risk is a planning statement (final: false; ${coverage.evidencePolicy.decidedIn}).`);
  return lines;
}
