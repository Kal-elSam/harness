import { routeSeat, sessionOrchestrator } from './team-routes-view.js';
import { readEscalationBudget } from './escalation-budget.js';
import { chooseEffort } from './effort-policy.js';
import { createPersistentRoleAptitudeEvidenceStore } from "../intelligence/role-aptitude-evidence.js";
import { isModelCompatibleWithRole, normalizeRoleDocument, normalizeRoleCapabilities, roleIdsOnRead } from "../intelligence/role-registry.js";
// Persistent routing inputs: refreshed with model intelligence, consumed without
// constructing a service (and therefore without recovery or provider probes).
import { readUsageSamples } from '../observability/usage-samples.js';
import { readQuotaView, trustedCapacity } from './quota-view.js';
import { launchLedgerPath, readExhaustionMarkers, readTaskOccupancy, withAttribution, UNKNOWN_MODEL } from './launch-ledger.js';
import { configuredDiffers } from './model-identity.js';
import { staticAgentRedirect } from './claude-hooks.js';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { harnessHomePaths, resolveHomeDir } from '../paths.js';
import { resolveActiveHost, hostAllowsProvider, hostTransport } from '../hosts/active-host.js';
import { TRANSPORT_DELIVERY_REFUSAL, fallbackTransportFor } from '../hosts/transport-agents.js';
import { listResponsibilities } from '../intelligence/responsibility-registry.js';
import { projectKeyForPath } from '../next/project-key.js';
import { writeAtomicText } from '../runtime/write-atomic-json.js';
import { readProjectStrategy, readTeamReform, unannouncedReform, reformNoticeLine, markReformAnnounced } from './project-strategy-store.js';
import { listRunRecords, runRecordsToLedger } from '../runtime/run-store.js';
import { resolveProjectRoot } from '../architect/architect-store.js';
import { resolveTeamProviders } from '../profile.js';
import { createCapabilityRegistry } from '../intelligence/model-capability-registry.js';
import { loadProjectRoleCatalog, agentNameToRole, isGentleOwnedActor, roleAgentName } from '../intelligence/role-catalog.js';
import { resolveProjectRoute, PROJECT_ROUTE_DECISION, officialTeamRoute } from './project-router.js';
import { readTeamSelection, TEAM_SELECTION } from './team-selection.js';
import { readOfficialTeamState, resolveOfficialRouteProviders } from './official-team-approval.js';
import { resolveTaskIdentity } from './task-identity.js';
import { catalogRowBillingGate } from '../intelligence/billing-policy.js';
import { effectiveReviewRisks, CROSS_PROVIDER_REVIEW_RISKS } from './route-substitution.js';
import { readBootstrapAuthors, readEffectiveTaskAuthors, bootstrapRouteArgs, findLocalProjectRoot, specificGitError } from './default-team-bootstrap.js';
import { DEFAULT_ENTITLEMENT_TTL_MS } from '../observability/claude-entitlement-store.js';
import { qualifiedRolePool, storedProjectDemand } from './project-strategy.js';
import { providerAuthority, PROVIDER_NOT_IN_TEAM } from './approval-authority.js';
import { readManualPicks, manualPickForRole } from './manual-picks.js';
import { builderQuotaPool } from '../intelligence/price-tier.js';
import { withRoleCatalog, currentRegistry, officialSeatRoleFor } from '../intelligence/role-registry.js';
import { sameProviderAllowedFor } from '../intelligence/model-intelligence.js';
import { providersWithUnusedQuota } from '../intelligence/quota-pacing.js';
import { evaluateReviewAdmission } from './task-governance.js';
import { declaresAdmission, readAdmissionContract, readEffectiveActivation, resolveAdmissionState } from './admission-contract.js';
import { decideLaunchDirective, roleContainment, containmentUnknown } from './launch-decision.js';
import { refreshReviewerSnapshot } from './reviewer-snapshot.js';
import { catalogNoticeLine, readCatalogNotice } from '../catalog/report.js';

export const ROUTING_INPUT_CACHE_SCHEMA = 'kairo.routing-input-cache/v2';
export const ROUTING_INPUT_CACHE_TTL_MS = 30 * 60_000;

export function routingInputCachePath(homeDir, projectRoot) {
  return join(harnessHomePaths(homeDir).sessionsDir, projectKeyForPath(projectRoot), 'routing-input-cache.json');
}

export async function writeRoutingInputCache(homeDir, projectRoot, inputs, deps = {}) {
  const path = routingInputCachePath(homeDir, projectRoot);
  const registry = inputs.registry?.listIdentities
    ? inputs.registry.listIdentities().map(identity => ({ ...identity, evidence: inputs.registry.getEvidence(identity.id) }))
    : inputs.registry;
  const doc = { ...inputs, registry, schema: ROUTING_INPUT_CACHE_SCHEMA };
  await (deps.mkdir ?? mkdir)(dirname(path), { recursive: true });
  await (deps.writeAtomicText ?? writeAtomicText)(path, `${JSON.stringify(doc)}\n`);
  return doc;
}

/** Shared persisted inputs used by routing and account pacing. */
export async function readRoutingInputCache(homeDir, projectRoot) {
  try { return normalizeRoleDocument(JSON.parse(await readFile(routingInputCachePath(homeDir, projectRoot), 'utf8'))); }
  catch { return null; }
}

/** Restore the registry API after its identities and evidence cross the JSON cache boundary. */
export function hydrateRoutingRegistry(identities = []) {
  const registry = createCapabilityRegistry();
  for (const identity of identities ?? []) {
    const id = registry.registerIdentity(identity.adapterId, identity.modelId, identity.displayName);
    for (const entry of identity.evidence ?? []) registry.addEvidence(id, entry);
  }
  return registry;
}

/**
 * The persisted routing inputs of this repository, read from disk and nothing else (the evidence source of `team route` for a repository with
 * no strategy, with or without `--local-only`). No provider CLI runs and no store is written or refreshed. The inputs count only while the
 * cache is fresh (schema v2, at most 30 minutes old, eligibility, entitlement and capacity present), and each piece of evidence also keeps
 * its own date and validity: a provider whose observed quota window has since reset is `expired` (its quota and eligibility are unknown
 * again, never granted and never exhausted) and a Claude entitlement older than its own validity is unverified again. Everything here is an
 * observation made at `generatedAt`, never a guarantee of current availability. Returns the intelligence snapshot shape the shared bootstrap
 * reads, the provenance (`evidence`) and, when nothing is usable, the reason (`stale`).
 * `acceptStale` (offline aptitude planning only, never routing) keeps a complete cache older than the TTL usable: the age is reported as
 * `evidence.state: 'stale'` with the same `stale` reason, and the per-evidence expiry rules below still apply.
 */
export async function readLocalBootstrapEvidence({ homeDir, projectRoot, now = Date.now(), mode = 'local-only', acceptStale = false }) {
  const stored = await readRoutingInputCache(homeDir, projectRoot);
  const evidence = { mode, source: 'routing-input-cache', ttlMs: ROUTING_INPUT_CACHE_TTL_MS, state: 'missing', generatedAt: null, ageMs: null };
  if (!stored) return { intelligence: null, evidence, stale: 'no persisted routing inputs exist for this repository' };
  const generatedAt = Number.isFinite(stored.generatedAt) ? stored.generatedAt : null;
  Object.assign(evidence, { generatedAt, ageMs: generatedAt == null ? null : now - generatedAt });
  if (stored.schema !== ROUTING_INPUT_CACHE_SCHEMA || generatedAt == null || generatedAt > now || !stored.eligibility || !stored.modelEntitlement || !stored.providerCapacity) {
    return { intelligence: null, evidence: { ...evidence, state: 'invalid' }, stale: 'the persisted routing inputs are incomplete or from another schema' };
  }
  const staleReason = now - generatedAt > ROUTING_INPUT_CACHE_TTL_MS
    ? `the persisted routing inputs are ${Math.round((now - generatedAt) / 60000)} minutes old (fresh means at most ${ROUTING_INPUT_CACHE_TTL_MS / 60000})` : null;
  if (staleReason && !acceptStale) return { intelligence: null, evidence: { ...evidence, state: 'stale' }, stale: staleReason };
  const observedAt = new Date(generatedAt).toISOString();
  const resetMs = window => Number.isFinite(Date.parse(window?.resetsAtIso)) ? Date.parse(window.resetsAtIso)
    : Number.isFinite(window?.resetsAt) ? (window.resetsAt > 1e12 ? window.resetsAt : window.resetsAt * 1000)
    : typeof window?.resetsAt === 'string' && Number.isFinite(Date.parse(window.resetsAt)) ? Date.parse(window.resetsAt) : null;
  const eligibility = { ...stored.eligibility };
  const providers = {};
  for (const provider of new Set([...Object.keys(stored.eligibility), ...Object.keys(stored.providerCapacity)])) {
    const windows = (stored.providerCapacity[provider]?.quotaWindows ?? []).map(window => {
      const reset = resetMs(window);
      return { kind: window.kind ?? null, remainingPercent: window.remainingPercent ?? null, resetsAtIso: reset == null ? null : new Date(reset).toISOString(),
        state: reset != null && reset <= now ? 'expired' : 'observed' };
    });
    const expired = windows.some(window => window.state === 'expired');
    providers[provider] = { observedAt, state: expired ? 'expired' : 'observed', ...(windows.length ? { quotaWindows: windows } : {}) };
    if (expired) eligibility[provider] = { ok: false, cause: 'evidence_expired', reason: `a cached quota window of ${provider} reset after it was observed (${observedAt}); its quota and access are unknown again`, installed: stored.eligibility[provider]?.installed };
  }
  const entitlementExpired = [];
  const modelEntitlement = Object.fromEntries(Object.entries(stored.modelEntitlement).map(([adapter, models]) => [adapter, Object.fromEntries(Object.entries(models ?? {}).map(([modelId, entry]) => {
    const probedAt = Date.parse(entry?.probedAt);
    if (entry && (entry.status === 'allowed' || entry.status === 'denied') && (!Number.isFinite(probedAt) || probedAt > now || now - probedAt > DEFAULT_ENTITLEMENT_TTL_MS)) {
      entitlementExpired.push(`${adapter}/${modelId}`);
      return [modelId, { ...entry, status: 'unverified', reason: 'entitlement_evidence_expired' }];
    }
    return [modelId, entry];
  }))]));
  return {
    intelligence: { scoredAll: stored.models ?? [], unscoredModels: stored.unscoredModels ?? [], eligibility, modelEntitlement,
      providerCapacity: stored.providerCapacity, registry: hydrateRoutingRegistry(stored.registry) },
    evidence: { ...evidence, state: staleReason ? 'stale' : 'fresh', availability: 'observation_not_current_availability', providers, entitlementExpired: entitlementExpired.sort() }, stale: staleReason
  };
}

export async function refreshRoutingInputs({ homeDir, cwd }, deps = {}) {
  const service = deps.service ?? (await import('./service.js')).createConversationService({ homeDir });
  return service.refreshRoutingInputs({ cwd });
}

function routeError(code, message) { return Object.assign(new Error(message), { code }); }
function approvedRole(strategy, role) {
  if (strategy?.status !== 'active' || !strategy.projectTeam?.length) {
    throw routeError('no_approved_team', 'No approved team for this project. Analyze and approve a project team first.');
  }
  const entry = strategy.projectTeam.find(entry => entry.role === role && entry.model);
  if (!entry) throw routeError('unknown_role', `Unknown role "${role ?? ''}" in the approved team.`);
  return entry;
}
export function routeErrorJson(error) {
  return { decision: 'ERROR', code: error.code ?? 'route_failed', message: error.message, ...(error.transport ? { transport: error.transport } : {}) };
}

/** Account samples must see every recorded project role, not only the routed
 * role. Keep distribution's role filtering separate from cost attribution.
 */
export async function readRoutingLaunchLedger(homeDir, projectRoot) {
  let text;
  try { text = await readFile(launchLedgerPath(homeDir, projectRoot), 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  // L2 U1: a launch that ran under another identity than the requested one (its configured provider or model differs, or an attribution row says so) earns no
  // distribution credit: neither the requested model, which did not run, nor the configured one, which nothing proved.
  const parsed = text.split('\n').flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
  return parsed.flatMap(original => {
    const row = original?.source === 'launch' ? withAttribution(original, parsed) : original;
    // The launch is kept as consumption of the configured provider with the model attribution 'unknown': it counts toward account-usage overlap, and it credits no model.
    if (row?.source === 'launch' && configuredDiffers(row) && typeof row.role === 'string' && row.role && Number.isFinite(Date.parse(row.at))) {
      return [{ adapterId: row.configuredProvider ?? row.adapterId, modelId: UNKNOWN_MODEL, role: row.role, status: 'completed', at: Date.parse(row.at), attribution: 'unknown' }];
    }
    if (row?.source !== 'launch' || typeof row.role !== 'string' || !row.role
      || typeof row.adapterId !== 'string' || !row.adapterId
      || typeof row.modelId !== 'string' || !row.modelId || !Number.isFinite(Date.parse(row.at))) return [];
    return [{ adapterId: row.adapterId, modelId: row.modelId, role: row.role,
      status: 'completed', at: Date.parse(row.at) }];
  });
}

/** Enrich count-only ledger entries without changing distribution history.
 * Other roles/projects remain visible to reject overlapping account usage.
 */
export async function readTaskAdmissionInputs(homeDir, records, launches, providers, now, deps = {}) {
  // One read per provider through the quota view (S2): its history rows are the samples, and its trusted windows are integrated into
  // the capacity below. A caller that already holds the views (readTeamRoute) passes them in `deps.quotaViews`.
  const views = deps.quotaViews ?? await readQuotaViews(homeDir, providers, now, deps);
  const samples = [...new Set(providers)].flatMap(provider => views[provider]?.consumption.history ?? []);
  const admissionLedger = [...records.map(run => ({ adapterId: run.agentId ?? run.provider,
    modelId: run.model?.replace(/^opencode(-go)?\//, ''), role: run.role,
    status: run.state, at: Date.parse(run.startedAt), endAt: Date.parse(run.completedAt) })), ...launches];
  const markers = deps.projectRoot ? await (deps.readExhaustionMarkers ?? readExhaustionMarkers)(homeDir, deps.projectRoot, { now: () => now }) : {};
  // The trusted windows are integrated only for a caller that names its snapshot time (readTeamRoute, the cached capacity). The service
  // route passes a live snapshot without one and keeps its capacity as before (stage 02 S2 leaves that path to the single routing policy).
  const trusted = deps.providerCapacity && deps.capacityGeneratedAt !== undefined
    ? trustedCapacity(deps.providerCapacity, views, { now, generatedAt: deps.capacityGeneratedAt }) : (deps.providerCapacity ?? {});
  const providerCapacity = Object.fromEntries(Object.entries(trusted).map(([provider, value]) =>
    [provider, markers[provider] ? { ...value, quotaRemainingPercent: 0, exhaustion: markers[provider] } : value]));
  for (const [provider, marker] of Object.entries(markers)) {
    providerCapacity[provider] = { ...providerCapacity[provider], quotaRemainingPercent: 0, exhaustion: marker };
    // Marker evidence activates admission even without observed quota samples.
    // No window or remainder: this cannot become a measured task-cost sample.
    samples.push({ provider, exhaustion: marker });
  }
  return { samples, admissionLedger, ...(deps.providerCapacity ? { providerCapacity, capacity: providerCapacity } : {}) };
}

/** The quota view of each provider, one usage-sample read each (deps.readUsageSamples stays the injectable reader). */
export async function readQuotaViews(homeDir, providers, now, deps = {}) {
  const unique = [...new Set(providers)].filter(Boolean);
  const views = await Promise.all(unique.map(provider => readQuotaView(homeDir, provider, { now: () => now, readSamples: deps.readUsageSamples ?? readUsageSamples })));
  return Object.fromEntries(unique.map((provider, index) => [provider, views[index]]));
}

/** Only local strategy, routing cache, run-store and launch-ledger reads; never recovers runs. */
// roles.json lists each provider's agents without the host they live on: a Codex-host agent
// ("explorer", ~/.codex/agents) is not launchable inside Claude Code. There a mapped name must
// exist as a Claude agent; otherwise the router falls back to its kairo-<provider> wrapper.
function hostTargetAgent(name, host, { homeDir, projectRoot }) {
  if (!name || host.id !== 'claude-code') return name ?? null;
  const file = `${name}.md`;
  return [join(projectRoot, '.claude', 'agents', file), join(homeDir, '.claude', 'agents', file)].some(existsSync) ? name : null;
}

/** One read of strategy, cache and history for a whole decision (the same snapshot readTeamRoutes shares across roles). */
export async function readRoutingSnapshot({ cwd, homeDir = resolveHomeDir() }, deps = {}) {
  const projectRoot = await (deps.resolveRoot ?? resolveProjectRoot)(cwd);
  const strategy = await (deps.readProjectStrategy ?? readProjectStrategy)(homeDir, projectRoot);
  const cache = await readRoutingInputCache(homeDir, projectRoot);
  const teamProviders = deps.teamProviders ?? await resolveTeamProviders({ homeDir, workspaceRoot: projectRoot });
  const records = await (deps.listRunRecords ?? listRunRecords)(homeDir);
  const launches = await readRoutingLaunchLedger(homeDir, projectRoot);
  const manualPicks = await (deps.readManualPicks ?? readManualPicks)({ homeDir, catalog: loadProjectRoleCatalog({ projectRoot }) });
  return { projectRoot, strategy, cache, teamProviders, records, launches, manualPicks };
}

/**
 * kairo.launch-directive/v1: reached ONLY when the caller negotiated the protocol (launchProtocol present). The decision
 * is core.decideLaunch; this function supplies the shared scorer and one routing snapshot, and applies nothing itself.
 * The legacy route below is not consulted for the answer, so without negotiation nothing here runs.
 */
export async function readLaunchDirective({ role, agent, cwd, activeHost, homeDir = resolveHomeDir(), launchProtocol, launchFacts }, deps = {}) {
  const projectRoot = await (deps.resolveRoot ?? resolveProjectRoot)(cwd);
  let rawFacts = launchFacts;
  if (typeof launchFacts === 'string') {
    try { const parsed = JSON.parse(launchFacts); rawFacts = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? { ...(agent ? { agent } : {}), ...(role ? { role } : {}), ...parsed } : parsed; } catch { /* decideLaunchDirective reports the invalid request */ }
  } else if (launchFacts && typeof launchFacts === 'object') rawFacts = { ...(agent ? { agent } : {}), ...(role ? { role } : {}), ...launchFacts };
  let officialTeamState = deps.officialTeamState;
  // Set only when the snapshot read found the official team selected. The negotiated offer is then this caller's admission
  // declaration for the official route (the hook passes --admission-contract 1 only on its legacy route). Project-team scoring
  // never receives it, so its qualification and rerank stay exactly as before.
  let officialSelected = false;
  const answer = await (deps.decideLaunchDirective ?? decideLaunchDirective)({ offered: launchProtocol, rawFacts, cwd, homeDir, projectRoot, now: deps.now, activeHost, readers: deps.launchReaders,
    scorer: ({ risk, ...target }, scorerDeps) => readTeamRoute({ ...target, ...(officialSelected ? { admissionContract: 1 } : {}) },
      { ...deps, ...scorerDeps, ...(officialTeamState ? { officialTeamState } : {}), ...(risk === 'high' ? { risk } : {}) }),
    snapshotReader: async input => {
      const snapshot = await readRoutingSnapshot(input, { ...deps, resolveRoot: async () => projectRoot });
      const selection = await (deps.readTeamSelection ?? readTeamSelection)({ homeDir, projectRoot });
      if (selection?.team !== TEAM_SELECTION.DEFAULT || selection.unreadable) return snapshot;
      officialSelected = true;
      officialTeamState ??= await readOfficialTeamState({ homeDir, env: deps.env ?? process.env, now: deps.now, activeHost }, deps);
      // Qualification's model pool must belong to the selected team, not the project's cached team.
      const roles = Object.fromEntries((officialTeamState.preset?.seats ?? []).map(seat => [seat.role, {
        pool: seat.available ? [{ adapterId: seat.provider, modelId: seat.modelId }] : []
      }]));
      return { ...snapshot, cache: { ...snapshot.cache, roles }, launchCatalog: [...(snapshot.cache?.models ?? []), ...officialCatalog(officialTeamState.preset)] };
    } });
  // A successful negotiated answer is fresh core evidence: bring the known-reviewer snapshot (S114) in line when its content would
  // change. Short lock wait (the hook gives the route two seconds) and never an effect on the answer. Not for an unsupported protocol.
  if (answer?.state !== 'protocol_unsupported') {
    try { await refreshReviewerSnapshot(homeDir, projectRoot, { trigger: 'route', lockWaitMs: 300 }); } catch { /* the answer stands */ }
  }
  return answer;
}

/**
 * Stage 02 S5: with a known active host, the route names the host and the transport that would launch the routed provider (null when
 * nothing is routed). Host, provider, model, effort and transport stay separate fields; a host-neutral route carries neither.
 */
function hostFields(host, route) {
  if (!host?.id) return {};
  return { host, transport: route?.provider ? hostTransport(host, route.provider) : null };
}

/**
 * The legacy route answer. L11 (N1): for a role whose permission requires containment (read-only or scratch-only) a routed answer also carries that containment word, an additive optional field,
 * so the hook redirects a Claude launch through the contained kairo-claude transport instead of launching it natively (also when it switches the route to Claude for an explicit model).
 * A route of a role that needs none states `containment: null`. The field is ALWAYS derived here from the role registry (roleContainment) and overwrites any value the upstream reader carried; an unregistered role
 * whose registry read succeeded needs none (null), and a failed registry read leaves the field absent. The fact is the one the launch directive uses (roleContainment).
 */
export async function readTeamRoute(args, deps = {}) {
  const route = await (deps.readTeamRouteDecided ?? readTeamRouteDecided)(args, deps);
  if (args.launchProtocol !== undefined || route?.decision !== 'ROUTED') return route;
  // L2 U2 F3: the canonical agent name of the routed role (roleAgentName: the ONE derivation), an additive optional field, so a consumer never derives it
  // itself. null: the role has no role agent (its name would collide with a transport wrapper). A pure derivation of the role: it does not depend on the registry read below.
  const roleAgent = roleAgentName(route.role ?? args.role);
  try {
    const projectRoot = deps.snapshot?.projectRoot ?? await (deps.resolveRoot ?? resolveProjectRoot)(args.cwd);
    const catalog = loadProjectRoleCatalog({ projectRoot });
    // L14 (R2): the catalog never throws; a roles file that exists but could not be read, parsed or validated comes back as `source` plus warnings, with the built-in roles only. A custom role's
    // permission is then unknown, so its containment is unknown (absent), never `null`. A successful read (no warnings) keeps null for an unregistered role.
    let role = route.role ?? args.role;
    if (args.agent) { try { role = agentNameToRole(catalog).byAgent.get(args.agent) ?? role; } catch { /* the route's role stays */ } }
    if (containmentUnknown(role, catalog)) throw new Error(`the containment of role ${role} is unknown: ${catalog.warnings[0]}`);
    const containment = roleContainment(role, catalog.registry);
    // null: the core read the role registry and the role needs no containment. An answer without the field is unverified (an older core, a failed read), and the hook fails closed on it.
    // L2 U4: the contained transport that launches this Claude responsibility when no role agent is installed, an additive optional field present only
    // when it applies: the host is Claude Code, the role is a responsibility whose permission allows a transport launch (a delivering role has none until
    // T6, MA55) and kairo-claude is installed. The plugin's plan table reads it; nothing is derived there. Same rule as the team tree (fallbackTransportFor).
    // `launchTransportRefusal` (P2): for a delivering role with an installed kairo-claude, the reason it is not launched through it (L2 T6, MA55), so the plan table can say so.
    const transport = launchTransportOf({ route, role, catalog, args, deps, projectRoot });
    return { ...staticAgentOf(route, { args, projectRoot }), containment: containment ?? null, roleAgentName: roleAgent, ...transport };
  } catch {
    // L13 (R2): the registry could not be read, so the role's containment is unknown: the field is absent (never a value the upstream reader may have left), and the hook fails closed on it.
    const { containment: _unverified, ...unstated } = route;
    return { ...unstated, roleAgentName: roleAgent };
  }
}

/**
 * L2 S15: on Claude Code, a static agent the route maps (roles.json plus an installed definition) is kept when its definition runs the route's provider, model and effort, and
 * otherwise redirected through the governed transport of that provider or refused (staticAgentRedirect, claude-hooks.js: it never selects anything). The agent definitions are the
 * ones hostTargetAgent looked for: the project's agents before the user's (the harness home, as there). Any other host, and an answer that names no agent, are unchanged.
 */
function staticAgentOf(route, { args, projectRoot }) {
  try {
    if (typeof route.targetAgent !== 'string' || resolveActiveHost({ host: args.activeHost }).id !== 'claude-code') return route;
    return staticAgentRedirect(route, { projectRoot, userHome: args.homeDir ?? resolveHomeDir() });
  } catch { return route; }
}

function launchTransportOf(input) {
  // Additive and best effort: a failure here never touches the containment verdict, it only leaves the fields out.
  try { return launchTransportRead(input); } catch { return {}; }
}

function launchTransportRead({ route, role, catalog, args, deps, projectRoot }) {
  if (route.provider !== 'claude' || resolveActiveHost({ host: args.activeHost }).id !== 'claude-code') return {};
  if (!listResponsibilities(catalog).some(entry => entry.role === role)) return {};
  const available = fallbackTransportFor(route.provider);
  const file = `${available}.md`;
  if (![join(projectRoot, '.claude', 'agents', file), join(deps.userHome ?? homedir(), '.claude', 'agents', file)].some(existsSync)) return {};
  const transport = fallbackTransportFor(route.provider, catalog.registry[role]?.permission ?? null);
  return transport ? { launchTransport: transport } : { launchTransportRefusal: TRANSPORT_DELIVERY_REFUSAL(available) };
}

async function readTeamRouteDecided({ role, agent, provider, cwd, activeHost, homeDir = resolveHomeDir(), taskId, admissionContract, launchProtocol, launchFacts, occupancyTaskId, bootstrap = false, localOnly = false, reviewRisks }, deps = {}) {
  if (launchProtocol !== undefined) return readLaunchDirective({ role, agent, cwd, activeHost, homeDir, launchProtocol, launchFacts }, deps);
  role = roleIdsOnRead(role)[0];
  // Return before reading strategy/cache: even unconfigured projects must leave
  // provider-bound review actors unchanged.
  if (isGentleOwnedActor(agent) || isGentleOwnedActor(role)) return {
    decision: 'NOT_ROUTED', role: role ?? agent, provider: null, model: null,
    agentName: null, targetAgent: null, targetModel: null, why: 'owned by gentle-ai'
  };
  const host = resolveActiveHost({ host: activeHost });
  if (provider && !hostAllowsProvider(host, provider)) {
    // Stage 02 S5: the message is unchanged; the refused transport answer (with its reason) is an added field.
    throw Object.assign(routeError('host_provider_unavailable', `${provider} is not executable from active host ${host.id}.`), { transport: hostTransport(host, provider) });
  }
  // `deps.snapshot` (from readTeamRoutes) supplies strategy, cache, providers and
  // history read once for many roles; absent, every input is read here as before.
  const snapshot = deps.snapshot;
  const projectRoot = snapshot?.projectRoot ?? await (deps.resolveRoot ?? resolveProjectRoot)(cwd);
  const catalog = loadProjectRoleCatalog({ projectRoot });
  let names;
  if (agent !== undefined && agent !== null) {
    names = agentNameToRole(catalog);
    const resolvedRole = names.byAgent.get(agent);
    if (!resolvedRole) throw routeError('unknown_agent', `Unknown agent "${agent}" in the project role catalog.`);
    if (role && role !== resolvedRole) throw routeError('agent_role_mismatch', `Agent "${agent}" belongs to role "${resolvedRole}", not "${role}".`);
    if (isGentleOwnedActor(resolvedRole)) return {
      decision: 'NOT_ROUTED', role: resolvedRole, provider: null, model: null,
      agentName: null, targetAgent: null, targetModel: null, why: 'owned by gentle-ai'
    };
    role = resolvedRole;
  }
  // G5 (T15): a selection of the official default team (per project, else global) governs instead of the project team. Its seats are
  // launchable only with valid approval, a linked task and active project admission. No other team stands in. Without a selection record, or with `project` selected, nothing below changes.
  const selection = await (deps.readTeamSelection ?? readTeamSelection)({ homeDir, projectRoot });
  if (selection && selection.team !== TEAM_SELECTION.PROJECT) return officialSelectionRoute({ role, selection, homeDir, host, projectRoot, taskId: taskId ?? occupancyTaskId, provider, catalog,
    declared: declaresAdmission(admissionContract) }, deps);
  // Per-task admission (S98) applies only to a linked task, an independentReview role and an active contract: the
  // project file enabled AND this caller declaring --admission-contract 1. In every other case none of this runs
  // and the route is exactly today's. Any provider that wrote for the task can only be excluded, never credited.
  let gate = null;
  // Active means the project file is enabled AND this caller declared the capability; it is also what unlocks the
  // confirmed-exhaustion fields (S100), for every role and with or without a task.
  let contractActive = false;
  if (taskId !== undefined || admissionContract !== undefined) {
    const evaluated = await (deps.evaluateReviewAdmission ?? evaluateReviewAdmission)({ homeDir, projectRoot, taskId, role, declared: declaresAdmission(admissionContract), catalog });
    contractActive = evaluated.contract?.state === 'active';
    if (evaluated.applicable) gate = evaluated;
  }
  const excludedProviders = gate?.excludedProviders ?? [];
  // Writers whose provider the authorship reader could not identify: the route record then reports the independence as unverified
  // (the same count the conversation service passes), never as verified.
  const unknownAuthorWriters = Number.isFinite(gate?.unknownProviderWriters) ? gate.unknownProviderWriters : 0;
  // 03A L4: the effective authorship of the linked task (provider, models, effort, execution, provenance), read for a task under an active gate. The route
  // decides independence from it and carries it when the authors matter; with no task, or no gate, nothing is read and the route is what it was.
  const taskAuthorship = typeof taskId === 'string' && taskId && (gate || effectiveReviewRisks({ role, risks: reviewRisks }).some(risk => CROSS_PROVIDER_REVIEW_RISKS.includes(risk))) ? await readEffectiveTaskAuthors({ homeDir, projectRoot, taskId, role, catalog }, deps) : null;
  const incompleteNote = authorship => authorship && authorship.complete !== true ? ` The recorded authorship of the task is incomplete (${authorship.gaps.join(', ') || 'unknown'}): no review is certified on it.` : '';
  const withAuthors = args => ({ ...(excludedProviders.length || unknownAuthorWriters ? { ...args, excludedProviders, unknownAuthorWriters } : args), ...(taskAuthorship ? { effectiveAuthors: taskAuthorship } : {}) });
  const strategy = snapshot ? snapshot.strategy : await (deps.readProjectStrategy ?? readProjectStrategy)(homeDir, projectRoot);
  const waitForReview = fingerprint => ({ decision: 'WAIT_FOR_INDEPENDENT_REVIEW', role, provider: null, model: null, assignmentSource: null,
    strategyFingerprint: fingerprint ?? null, blockedAssignment: null, suggestedAlternative: null,
    why: `Independent review of task ${taskId} has no eligible provider: ${excludedProviders.join(', ')} wrote for it.${incompleteNote(taskAuthorship)}` });
  // Work aliases follow their base when only that base was approved. A split
  // builder team supplies the generic Builder launch from its first approved
  // implementation role; exact approved assignments always take precedence.
  const requestedRole = role;
  const hasPick = id => strategy?.projectTeam?.some(entry => entry.role === id && entry.model);
  if (!hasPick(role)) {
    const base = catalog.registry[role]?.sourceRole ?? catalog.registry[role]?.extendsRole;
    if (base && hasPick(base)) role = base;
    else if (role === 'Builder' || base === 'Builder') {
      role = strategy?.projectTeam?.find(entry => ['Backend Builder', 'Frontend Builder'].includes(entry.role) && entry.model)?.role ?? role;
    }
  }
  // S26: only the `team route` command asks for the bootstrap, and only a repository with no strategy at all gets it (a suggested, stale or
  // legacy strategy keeps its error). Like the baseline route it reads the persisted routing inputs only: it launches no provider CLI, refreshes nothing and
  // writes no strategy, approval or cache. The request is formed by the shared bootstrapRouteArgs, exactly as the service forms it.
  if (bootstrap === true && !strategy) {
    if (!Object.hasOwn(catalog.registry, role)) throw routeError('unknown_role', `Unknown role "${role ?? ''}".`);
    const providers = deps.teamProviders ?? snapshot?.teamProviders ?? await resolveTeamProviders({ homeDir, workspaceRoot: projectRoot });
    const at = (deps.now ?? Date.now)();
    const local = await readLocalBootstrapEvidence({ homeDir, projectRoot, now: at, mode: localOnly ? 'local-only' : 'persisted-cache' });
    const { intelligence, evidence } = local;
    const evidenceStale = local.stale ?? undefined;
    const authors = await readBootstrapAuthors({ homeDir, projectRoot, taskId, role, catalog }, deps);
    // The roles this task already holds per model (the service reads the same ledger): never a third role on one model inside one task.
    const held = typeof taskId === 'string' && taskId ? await readTaskOccupancy(homeDir, projectRoot, taskId, { now: () => at }) : [];
    const answer = resolveProjectRoute(bootstrapRouteArgs({ role, intelligence, teamProviders: providers, roleCatalog: catalog, activeHost: host.id ? host : undefined,
      constrainProvider: provider, authors, evidenceStale, evidence, occupancy: { assignedRoles: held, now: at } }));
    return { ...answer, ...(authors.excludedProviders.length ? { excludedProviders: authors.excludedProviders, taskId } : {}), ...hostFields(host, answer) };
  }
  const entry = approvedRole(strategy, role);
  const cache = snapshot ? snapshot.cache : await readRoutingInputCache(homeDir, projectRoot);
  const now = (deps.now ?? Date.now)();
  // Confirmed exhaustion is a current Router marker and nothing else: never pacing, quota readings or a prompt.
  const exhaustedProviders = contractActive ? Object.keys(await (deps.readExhaustionMarkers ?? readExhaustionMarkers)(homeDir, projectRoot, { now: () => now })).sort() : [];
  const waitForProvider = fingerprint => ({ decision: PROJECT_ROUTE_DECISION.WAIT_FOR_AVAILABLE_PROVIDER, role, provider: null, model: null, assignmentSource: null,
    strategyFingerprint: fingerprint ?? null, blockedAssignment: null, suggestedAlternative: null,
    why: `No eligible provider is available for ${role} right now: ${exhaustedProviders.join(', ')} confirmed exhausted by the Router. An exhausted provider is never launched automatically.` });
  // Providers the user disabled never receive routed work, even under an approved team.
  const teamProviders = deps.teamProviders ?? snapshot?.teamProviders ?? await resolveTeamProviders({ homeDir, workspaceRoot: projectRoot });
  // 03B: the provider question has one answer (approval-authority.js providerAuthority): a cached row of a provider outside teamProviders is never read
  // back into a pool, the requalification or the price catalog.
  const isConfigured = row => providerAuthority({ provider: row?.adapterId, teamProviders }).authorized;
  const disabledProviders = [...new Set([entry.model?.adapterId, ...(cache?.models ?? []).map(row => row.adapterId)]
    .filter(id => id && !providerAuthority({ provider: id, teamProviders }).authorized))];
  const disabledNote = disabledProviders.length ? `Not configured for team roles: ${disabledProviders.join(', ')}.` : null;
  const stale = cache?.schema !== ROUTING_INPUT_CACHE_SCHEMA
    || !Number.isFinite(cache.generatedAt) || cache.generatedAt > now
    || now - cache.generatedAt > ROUTING_INPUT_CACHE_TTL_MS
    || !strategy.approvedAt || cache.approvedAt !== strategy.approvedAt
    || !Array.isArray(cache.roles?.[role]?.pool)
    || !cache.eligibility || !cache.modelEntitlement || !cache.providerCapacity;
  let route;
  let bandNote = null;
  // The trusted capacity (cached snapshot plus trusted observations) also feeds the routed effort below.
  let effectiveCapacity = null;
  if (stale) {
    if (provider) throw routeError('stale_forced_route', 'Refresh routing inputs before selecting a provider.');
    const compatible = hostAllowsProvider(host, entry.model.adapterId);
    // Billing is revalidated before the approved assignment can stand in for a route (correction batch L8): a model billing does not
    // admit is never offered as a fallback, and no other model is chosen in its place.
    const billing = catalogRowBillingGate(entry.model);
    // 03B: a STALE route keeps the historical identity of the seat (blockedAssignment) but never stands in for a provider outside teamProviders.
    const seatAuthority = providerAuthority({ provider: entry.model.adapterId, teamProviders });
    const standsIn = compatible && !billing && seatAuthority.authorized;
    route = { decision: 'STALE', role, provider: standsIn ? entry.model.adapterId : null, model: standsIn ? entry.model : null,
      assignmentSource: entry.assignmentSource ?? null, strategyFingerprint: strategy.profileFingerprint ?? null,
      blockedAssignment: billing ? { provider: entry.model.adapterId, model: entry.model, assignmentSource: entry.assignmentSource ?? null,
        billing: { code: billing.code, state: billing.state, reason: billing.reason, source: billing.source } }
        : !seatAuthority.authorized ? { provider: entry.model.adapterId, model: entry.model, assignmentSource: entry.assignmentSource ?? null, reasonCode: PROVIDER_NOT_IN_TEAM } : null,
      suggestedAlternative: null,
      why: billing ? `Routing inputs are missing, stale, or from a different approval, and the approved model cannot stand in: ${billing.message} Run kairo team route --refresh.`
        : !seatAuthority.authorized ? `Routing inputs are missing, stale, or from a different approval, and the approved model cannot stand in: ${entry.model.adapterId} is not an authorized team provider (${teamProviders.join(', ')}). Run kairo team route --refresh.`
        : 'Routing inputs are missing, stale, or from a different approval. Run kairo team route --refresh.' };
    if (excludedProviders.includes(route.provider)) route = waitForReview(strategy.profileFingerprint);
  } else {
    const records = snapshot ? snapshot.records : await (deps.listRunRecords ?? listRunRecords)(homeDir);
    // Cached qualification is never expanded from catalog price peers. The
    // shared predicate rechecks the fixed capability frontier before admission.
    const eligibility = { ...cache.eligibility, ...Object.fromEntries(disabledProviders.map(id => [id, { ok: false }])) };
    const configuredModels = (cache.models ?? []).filter(isConfigured);
    const registry = hydrateRoutingRegistry(cache.registry);
    // Local-probe evidence is read from the evidence file (already stripped), under the LIVE account, like the live path.
    const owned = { store: deps.ownedEvidenceStore ?? await createPersistentRoleAptitudeEvidenceStore({ homeDir }), accountKey: deps.ownedEvidenceAccountKey ?? 'default' };
    // S2: every provider's usage samples are read once, through the quota view. Its trusted windows are integrated into the cached
    // capacity (the snapshot), so a snapshot that says unknown no longer hides a trusted observation.
    const quotaViews = await readQuotaViews(homeDir, [...Object.keys(cache.providerCapacity), ...(cache.roles[role].pool ?? []).map(row => row?.adapterId),
      ...configuredModels.map(row => row.adapterId)], now, deps);
    effectiveCapacity = trustedCapacity(cache.providerCapacity, quotaViews, { now, generatedAt: cache.generatedAt });
    let bandedPool = cache.roles[role].pool.filter(row => isConfigured(row)
      && isModelCompatibleWithRole(row, role, configuredModels, catalog.registry));
    // A provider constraint can outlive its cached cohort. Requalify from
    // capability evidence, never from price peers or a manual pick alone.
    if (provider && !bandedPool.some(row => row.adapterId === provider)) {
      bandedPool = qualifiedRolePool({ role, models: configuredModels, eligibility, registry, ownedEvidenceStore: owned.store, accountKey: owned.accountKey,
        roleCapabilities: normalizeRoleCapabilities(strategy.roleCapabilities), roleCatalog: catalog, projectDemand: storedProjectDemand(strategy) }).pool;
    }
    // Quota-aware S26: Builders take the cheapest qualified model unless pacing projects unused quota.
    if (withRoleCatalog(catalog, () => currentRegistry()[role]?.builder === true)) {
      const samples = Object.keys(cache.providerCapacity).flatMap(name => quotaViews[name]?.consumption.history ?? []);
      const markers = await (deps.readExhaustionMarkers ?? readExhaustionMarkers)(homeDir, projectRoot, { now: () => now });
      const capacity = Object.fromEntries(Object.entries(effectiveCapacity).map(([name, value]) =>
        [name, markers[name] ? { ...value, exhaustion: markers[name] } : value]));
      const builder = builderQuotaPool(bandedPool, bandedPool,
        providersWithUnusedQuota(capacity, samples, now));
      bandedPool = builder.pool;
      bandNote = [bandNote, builder.note].filter(Boolean).join(' ') || null;
    }
    const pool = bandedPool.filter(row => !provider || row.adapterId === provider);
    if (provider && !pool.length) throw routeError('unqualified_provider', `No ${provider} model is admitted for ${role}: none passes the role's capability, band, access and quota gates.`);
    if (provider && (effectiveCapacity[provider]?.exhaustion || effectiveCapacity[provider]?.quotaRemainingPercent === 0)) {
      throw routeError('exhausted_provider', `${provider} has no quota available.`);
    }
    // Constrain candidates, not approved assignments: the shared resolver
    // derives provider independence from the original approved team.
    // A manual gentle-ai pick on this role pins it; admission can still move it for quota.
    const picks = snapshot?.manualPicks ?? await (deps.readManualPicks ?? readManualPicks)({ homeDir, catalog });
    const picked = manualPickForRole(picks, role, host.id) ?? (requestedRole !== role ? manualPickForRole(picks, requestedRole, host.id) : null);
    const manualPick = picked && (!provider || picked.adapterId === provider) ? picked : null;
    const launches = snapshot ? snapshot.launches : await readRoutingLaunchLedger(homeDir, projectRoot);
    // The roles this task already holds, per model: the router never puts a third role on one model identity inside one task.
    const occupancyTask = typeof taskId === 'string' && taskId ? taskId : occupancyTaskId;
    const occupancy = typeof occupancyTask === 'string' && occupancyTask ? await readTaskOccupancy(homeDir, projectRoot, occupancyTask, { now: () => now, knownRole: id => Object.hasOwn(catalog.registry ?? {}, id) }) : [];
    const admissionDeps = { ...deps, quotaViews, capacityGeneratedAt: cache.generatedAt };
    const admission = await readTaskAdmissionInputs(homeDir, records, launches, pool.map(row => row.adapterId), now, { ...admissionDeps, projectRoot, providerCapacity: cache.providerCapacity });
    // contractActive comes from the one admission reader above (file enabled and capability declared); it is the only
    // source of the router's admissionActive, so a caller option or a prompt can never switch the contract on.
    // S121: V5 and V6 retire only with an effective activation; an enabled file without a valid record keeps the legacy vetoes.
    const vetoRemoval = contractActive && await readEffectiveActivation(homeDir, projectRoot);
    // The hook may supply an occupancy-only task reference for the model cap. It does not opt into task quota admission.
    // Stage 02 S4: the task's risk classes (security, authorization, concurrency) decide whether a review may take the alternative independence level.
    const risks = Array.isArray(reviewRisks) ? reviewRisks.filter(risk => typeof risk === 'string' && risk) : [];
    const argsFor = inputs => ({ ...(risks.length ? { reviewRisks: risks } : {}), ...(occupancy.length && !taskId ? { aggregateQuota: false } : {}), ...(vetoRemoval ? { admissionActive: true } : {}), ...(occupancy.length ? { assignedRoles: occupancy, now } : {}), ownedEvidenceStore: owned.store, ownedEvidenceAccountKey: owned.accountKey, role, roleCatalog: catalog, activeHost: host.id ? host : undefined, strategy, teamProviders, eligibility,
      modelEntitlement: cache.modelEntitlement, providerCapacity: effectiveCapacity,
      models: provider ? pool : configuredModels, priceCatalog: configuredModels, registry, ...(Array.isArray(cache.unscoredModels) ? { unscoredModels: cache.unscoredModels } : {}), ...(manualPick ? { manualPick } : {}),
      ...((provider || pool.length || inputs.samples.length) ? { pool, ledger: [...runRecordsToLedger(records, { projectRoot, role }), ...launches.filter(row => row.role === role)], capacity: cache.providerCapacity, now, ...inputs } : {}) });
    const routeArgs = argsFor(admission);
    route = resolveProjectRoute(withAuthors(routeArgs));
    // No candidate remains because of the exclusion (and only because of it): WAIT_FOR_INDEPENDENT_REVIEW. A route
    // that was already unroutable without the exclusion keeps today's decision.
    const capBlocked = route.blockedReason === 'model_cap_reached';
    if (excludedProviders.length && !capBlocked && !['ROUTED', 'MANUAL_HANDOFF'].includes(route.decision)
        && ['ROUTED', 'MANUAL_HANDOFF'].includes(resolveProjectRoute(routeArgs).decision)) route = waitForReview(route.strategyFingerprint);
    // S100: a route that would launch a confirmed-exhausted provider, or has no candidate only because of the markers,
    // waits for an available provider. Reading the inputs without markers shows whether exhaustion is the cause.
    if (exhaustedProviders.length) {
      if (route.decision === PROJECT_ROUTE_DECISION.ROUTED && exhaustedProviders.includes(route.provider)) route = waitForProvider(route.strategyFingerprint);
      else if (route.decision === PROJECT_ROUTE_DECISION.WAIT_FOR_PROJECT_TEAM && !capBlocked) {
        const unmarked = await readTaskAdmissionInputs(homeDir, records, launches, pool.map(row => row.adapterId), now, { ...admissionDeps, projectRoot: undefined, providerCapacity: cache.providerCapacity });
        const without = argsFor(unmarked);
        if (['ROUTED', 'MANUAL_HANDOFF'].includes(resolveProjectRoute(withAuthors(without)).decision)) route = waitForProvider(route.strategyFingerprint);
      }
    }
  }
  // A constraint on a provider that wrote for the task has no candidate: wait instead of reporting an unavailable route.
  if (provider && excludedProviders.includes(provider) && route.provider !== provider) route = waitForReview(route.strategyFingerprint);
  if (provider && exhaustedProviders.includes(provider) && route.provider !== provider && route.decision !== 'WAIT_FOR_INDEPENDENT_REVIEW') route = waitForProvider(route.strategyFingerprint);
  if (bandNote) route = { ...route, why: `${route.why} ${bandNote}` };
  if (disabledNote) route = { ...route, why: `${route.why} ${disabledNote}` };
  if (provider && route.provider !== provider && route.blockedReason !== 'model_cap_reached' && !['WAIT_FOR_INDEPENDENT_REVIEW', PROJECT_ROUTE_DECISION.WAIT_FOR_AVAILABLE_PROVIDER].includes(route.decision)) throw routeError('provider_unavailable', `No launchable ${provider} route for ${role}.`);
  // S16: effort rides with every routed role; routes without role or capacity data simply carry none.
  // Slice 7 (T7 carry-over): the routed model's own declared effort list is the source of the levels (stored Codex model/list row,
  // Claude catalog snapshot or published pages; files only, never a fetch or a spawn). A model with no declared list keeps the static fallback.
  const tier = withRoleCatalog(catalog, () => currentRegistry()[role]?.tier);
  const supportedEfforts = route.decision === 'ROUTED' ? await routedModelEfforts({ homeDir, provider: route.provider, model: route.model?.modelId }, deps) : null;
  const picked = route.decision === 'ROUTED' ? // The declared task risk is an extra signal only where it adds value: a light role (its tier is the lightest need) keeps its own effort.
  chooseEffort({ role, tier, provider: route.provider, risk: tier === 'light' ? undefined : deps.risk,
    quotaRemainingPercent: (effectiveCapacity ?? cache?.providerCapacity)?.[route.provider]?.quotaRemainingPercent, supportedEfforts }) : null;
  return { ...route, ...(gate ? { excludedProviders, taskId } : {}), ...(contractActive ? { admissionContract: 'active', exhaustedProviders } : {}), ...(picked ? { effort: picked.effort, effortReason: picked.reason } : {}), ...hostFields(host, route), ...(requestedRole !== role ? { requestedRole } : {}), agentName: route.provider ? `team-${role.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${route.provider}` : null,
    ...(names ? { targetAgent: hostTargetAgent(names.byRole.get(role)?.get(route.provider), host, { homeDir, projectRoot }), targetModel: route.model?.modelId ?? null } : {}) };
}

/** The physical models of the official composition (candidates and seats), the catalog the cap identity of an alias or effort variant is judged against. */
const officialCatalog = preset => [...(preset?.candidates ?? []).map(row => ({ adapterId: row.provider, modelId: row.modelId })), ...(preset?.seats ?? []).filter(row => row.available).map(row => ({ adapterId: row.provider, modelId: row.modelId }))]
  .filter(row => row.adapterId && row.modelId);

/**
 * The route while the official team is selected (G5, governed first run S6). The approval state and the official seat come from the same
 * read-only composition `kairo team default` runs (persisted evidence only); `deps.officialTeamState` (one read for many roles) or
 * `deps.officialTeam` (tests: service, fixture evidence) may supply it. An unreadable selection never composes anything.
 */
async function officialSelectionRoute({ role, selection, homeDir, host, projectRoot, taskId, provider, catalog, declared = false }, deps) {
  if (!selection.team || selection.unreadable) { const answer = officialTeamRoute({ role, selection }); return { ...answer, ...hostFields(host, answer) }; }
  const state = deps.officialTeamState ?? await readOfficialTeamState({ homeDir, env: deps.env ?? process.env, now: deps.now, activeHost: host.id ? host : null }, deps);
  // M2 T4 (S5): an available responsibility that is no seat itself (Researcher, Change Verifier) is governed by the seat of the role it specialises, when it asks for no more than
  // that role (officialSeatRoleFor). The answer is then the seat role's answer, so every check of that role (containment, independence, linked task, approval) applies unchanged.
  const requestedRole = role;
  const seated = row => state.preset?.seats?.some((seat) => seat.role === row) === true;
  const seatRole = seated(role) ? null : officialSeatRoleFor(role, catalog.registry);
  if (seatRole && seated(seatRole)) role = seatRole;
  const held = state.preset?.seats?.find((row) => row.role === role) ?? null;
  // The preset's label (its own wording) is what the live composition decided for this seat; it is completed here, where the seat is read, with the provider and model it describes,
  // in the shape the ladder consumer checks. officialTeamRoute never builds one.
  const presetLabel = held?.available && held.independence?.level === 'alternative' && held.independence.basis === 'same provider, different model'
    ? { level: 'alternative', basis: 'same_provider_different_model', provider: held.provider, modelId: held.modelId } : null;
  const seat = held ? { role: held.role, available: held.available === true, tier: held.tier ?? null, provider: held.provider ?? null, modelId: held.modelId ?? null,
    physicalKey: held.available ? held.physicalKey ?? `${held.provider}::${held.modelId}` : null, configurationKey: held.configurationKey ?? null,
    nativeAgent: held.nativeAgent ?? null, effort: held.configuration?.effort ?? null, ...(presetLabel ? { independence: presetLabel } : {}), ...(held.available ? {} : { reasonCode: held.reasonCode ?? null }) } : null;
  // The seated Builders (model level): the authors the ladder compares a labelled review seat with.
  const builders = (state.preset?.seats ?? []).filter((row) => row.available && row.provider && row.modelId && catalog.registry?.[row.role]?.builder === true)
    .map((row) => ({ provider: row.provider, modelId: row.modelId }));
  // Qualification intentionally suppresses task admission for project-team scoring. Official authorization instead reads
  // the actual project contract and canonical task identity; an occupancy-only reference is never trusted without resolving it.
  // Active admission means what it means for project routing: the project file enabled AND this caller's declaration.
  const identity = await resolveTaskIdentity(projectRoot, taskId);
  const contract = await resolveAdmissionState(homeDir, projectRoot, { declared });
  const linked = identity.taskIdStatus === 'linked';
  const admissionActive = contract.state === 'active';
  const gate = linked && admissionActive
    ? await evaluateReviewAdmission({ homeDir, projectRoot, taskId: identity.taskId, role, provider, declared: true, catalog }) : null;
  // 03B corrective batches 2 to 4: the provider limits apply before the seat is judged, as an intersection (resolveOfficialRouteProviders, shared with the service route): the
  // LIVE explicit global list, the LIVE explicit project list and the official team's own providers. The injected list (the override, else the snapshot's) is an ADDITIONAL
  // restriction subordinate to those: it can only narrow, never replace or widen them. An empty limit or intersection authorizes nothing; the router is never left to its default.
  // An inaccessible profile path, an unreadable or invalid profile and an invalid injected list reject: nothing is authorized.
  const teamProviders = await resolveOfficialRouteProviders({ homeDir, workspaceRoot: projectRoot, injected: deps.teamProviders ?? deps.snapshot?.teamProviders ?? null, preset: state.preset });
  // The stored explicit security-critical requirement of the project (its demand assessment), read only for a labelled seat: it keeps the role that carries the security risk cross-provider.
  let sameProviderAllowed = true;
  if (presetLabel) {
    let demand = null;
    try { demand = storedProjectDemand(await (deps.readProjectStrategy ?? readProjectStrategy)(homeDir, projectRoot)); } catch { /* no stored demand */ }
    sameProviderAllowed = withRoleCatalog(catalog, () => sameProviderAllowedFor(role, demand));
  }
  const answer = officialTeamRoute({ role, selection, approval: state.approval, seat, linked, admissionActive, provider,
    excludedProviders: gate?.excludedProviders ?? [], host, teamProviders, builders, models: officialCatalog(state.preset), sameProviderAllowed });
  return { ...answer, ...hostFields(host, answer), ...(requestedRole !== role ? { requestedRole } : {}) };
}

/** The effort list a source declares for the routed model, or null (no source lists one, or it cannot be read). Reads stored files only. */
async function routedModelEfforts({ homeDir, provider, model }, deps = {}) {
  if (typeof model !== 'string' || !model) return null;
  try {
    const read = deps.readDeclaredEfforts ?? (await import('../catalog/model-details.js')).readDeclaredEfforts;
    return await read({ homeDir, provider, model });
  } catch { return null; }
}

/** Route every approved role from one read of strategy, cache and history.
 * Same per-role logic as readTeamRoute; performs no writes and never refreshes.
 */
export async function readTeamRoutes({ cwd, homeDir = resolveHomeDir() }, deps = {}) {
  const projectRoot = await (deps.resolveRoot ?? resolveProjectRoot)(cwd);
  const { used, cap, remaining } = await readEscalationBudget(homeDir, projectRoot, deps);
  const escalation = { used, cap, remaining };
  const strategy = await (deps.readProjectStrategy ?? readProjectStrategy)(homeDir, projectRoot);
  if (strategy?.status !== 'active' || !strategy.projectTeam?.length) return { status: 'none', routes: [], orchestrator: sessionOrchestrator(), escalation };
  const cache = await readRoutingInputCache(homeDir, projectRoot);
  const teamProviders = deps.teamProviders ?? await resolveTeamProviders({ homeDir, workspaceRoot: projectRoot });
  const records = await (deps.listRunRecords ?? listRunRecords)(homeDir);
  const launches = await readRoutingLaunchLedger(homeDir, projectRoot);
  const manualPicks = await (deps.readManualPicks ?? readManualPicks)({ homeDir, catalog: loadProjectRoleCatalog({ projectRoot }) });
  const snapshot = { projectRoot, strategy, cache, teamProviders, records, launches, manualPicks };
  const roles = [...new Set(strategy.projectTeam.filter(entry => entry.model).map(entry => entry.role))];
  // G5: with the official team selected, its composition and approval are read once for every role (each route stays non-launchable).
  const selection = await (deps.readTeamSelection ?? readTeamSelection)({ homeDir, projectRoot });
  if (selection?.team === TEAM_SELECTION.DEFAULT && !deps.officialTeamState) {
    deps = { ...deps, officialTeamState: await readOfficialTeamState({ homeDir, env: deps.env ?? process.env, now: deps.now }, deps) };
  }
  const routes = [];
  for (const role of roles) {
    // Read-only team routes are core-owned: the project file alone decides, like exec and the service routes.
    try { routes.push(await readTeamRoute({ role, cwd, homeDir, admissionContract: 1 }, { ...deps, snapshot })); }
    catch (error) { routes.push({ ...routeErrorJson(error), role, provider: null, model: null }); }
  }
  const catalog = loadProjectRoleCatalog({ projectRoot });
  return { status: strategy.status, routes: routes.map(route => ({ ...route, ...routeSeat(route.role, strategy.proposal, catalog.registry) })), orchestrator: sessionOrchestrator(), escalation };
}

export async function runTeamRouteCli(options, deps = {}) {
  const homeDir = deps.homeDir ?? resolveHomeDir();
  const log = deps.log ?? console.log;
  const localOnly = options.localOnly === true;
  const rootOf = localOnly ? findLocalProjectRoot : (deps.resolveRoot ?? resolveProjectRoot);
  try {
    let result;
    if (localOnly && (options.refresh || options.launchProtocol !== undefined)) {
      throw routeError('local_only_unsupported', '--local-only reads persisted evidence only and cannot be combined with --refresh or --launch-protocol (both read or refresh providers).');
    }
    if (options.refresh) {
      result = await refreshRoutingInputs({ homeDir, cwd: options.cwd }, deps);
    } else {
      if (!options.role && !options.agent) throw routeError('missing_role', 'Missing --role or --agent. Use kairo team route --role ROLE_ID, --agent NAME, or --refresh.');
      const host = resolveActiveHost({ host: options.roleHost, env: deps.env ?? process.env });
      if (options.launchProtocol !== undefined) {
        // Negotiated V1: the answer is a directive or an explicit envelope, printed alone (no reform notice, no legacy notices).
        const answer = await readTeamRoute({ role: options.role, agent: options.agent, cwd: options.cwd, homeDir, activeHost: host.id ? host : undefined,
          launchProtocol: options.launchProtocol, launchFacts: options.launchFacts }, deps);
        log(JSON.stringify(answer));
        return answer;
      }
      result = await readTeamRoute({ role: options.role, agent: options.agent, provider: options.provider, cwd: options.cwd, homeDir, activeHost: host.id ? host : undefined,
        taskId: options.taskId ?? undefined, admissionContract: options.admissionContract, bootstrap: true, localOnly },
        { ...(localOnly ? { resolveRoot: findLocalProjectRoot } : {}), ...(deps.now ? { now: deps.now } : {}), ...(deps.readTaskAuthorship ? { readTaskAuthorship: deps.readTaskAuthorship } : {}) });
      // An invalid configuration is an explicit error on stderr, so stdout stays byte-identical to the inactive route.
      if (options.admissionContract !== undefined || options.taskId != null) {
        try {
          const contract = await readAdmissionContract(homeDir, await rootOf(options.cwd));
          if (contract.state === 'invalid') (deps.error ?? console.error)(`Admission contract configuration is invalid (${contract.reason}); admission is inactive for this route and earns no credit through it.`);
        } catch { /* the notice is informational */ }
      }
    }
    // One line when the team re-formed since anyone was told. JSON stays machine
    // readable (a `reform` field) and never marks the notice as announced.
    let pending = null;
    let projectRoot = null;
    // --local-only never announces: marking a re-form as announced would write a store.
    if (!localOnly) try {
      projectRoot = await rootOf(options.cwd);
      pending = unannouncedReform(await readTeamReform(homeDir, projectRoot));
    } catch { /* the notice is informational */ }
    // A pending catalog re-evaluation notice (refresh only): one line, or an additive JSON field. Read-only; approved teams are never modified.
    const catalogNotice = options.refresh ? await readCatalogNotice(homeDir) : null;
    if (options.json) {
      const extra = { ...(pending ? { reform: pending } : {}), ...(catalogNotice ? { catalogReevaluation: catalogNotice } : {}) };
      log(JSON.stringify(Object.keys(extra).length && result && typeof result === 'object' ? { ...result, ...extra } : result));
    } else {
      if (pending) log(reformNoticeLine(pending));
      if (catalogNotice) log(catalogNoticeLine(catalogNotice));
      if (result?.catalogRefresh?.state === 'failed') log(`Model catalog refresh failed (${result.catalogRefresh.reason}); routing inputs were refreshed and the approved team is unchanged.`);
      // An unavailable catalog never re-forms the approved team: say so and what would have changed.
      for (const entry of result?.catalogUnavailable ?? []) {
        const kinds = [...new Set((result.reformHeld?.reasons ?? []).map(reason => reason.kind))].join(', ');
        log(`${entry.provider} catalog unavailable (${entry.reason}); approved team unchanged${kinds ? ` (a re-form would have applied: ${kinds})` : ''}. Run kairo team rebuild to review a re-form.`);
      }
      log(result.why ?? 'Routing inputs refreshed.');
      if (pending) await markReformAnnounced(homeDir, projectRoot, pending);
    }
    return result;
  } catch (raw) {
    // Only bootstrap-facing reads rewrite the legacy root error; refresh, launch protocol and agent routes keep baseline output.
    const bootstrapRead = !options.refresh && options.launchProtocol === undefined && !options.agent;
    const error = bootstrapRead ? specificGitError(raw) : raw;
    if (options.json) log(JSON.stringify(routeErrorJson(error)));
    else log(error.message);
    process.exitCode = 1;
    return null;
  }
}
