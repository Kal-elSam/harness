// R1: the official default team preset (`kairo team default`).
//
// An account-scope recommendation that needs no Git repository, no project strategy, no `team analyze`, no inference and
// no approved team. It is a thin adapter: persisted account evidence in (service.preflight local mode plus the cached
// model-intelligence snapshot), the shared bootstrap formation (bootstrapRouteArgs + buildDefaultTeamBootstrap, which call
// the shared buildAiTeam: ranking, aptitude floor, two-roles-per-model cap and Reviewer independence) in the middle, and
// strictly separated sections out. There is no second selector here.
//
// Read-only by construction: it starts no process, uses no network and writes nothing (no strategy, routing cache, ledger,
// usage sample or directory). It has no refresh option; fresh provider evidence comes from `kairo team preflight --refresh`.
//
// Recommendation, eligibility, launchability and authorization stay distinct:
//   recommended   seats backed by qualifying capability evidence (default-evidence.js policy: independent, role-relevant, de-duplicated
//                 by underlying benchmark; official snapshots, Design Arena and price are never sole evidence). Recommended is a
//                 statement about evidence only: it never sets, implies or widens launch permission.
//   provisional   seats the standard list or an unmeasured capability filled; never routable
//   unavailable   roles with no eligible candidate, each with a structured reason
//   access/quota  the persisted observations behind them, each with source, observedAt, age and validity
//   launchability the native launch agent of each seat, evaluated with the real agent discovery
//   authorization always granted false: the preset gives no operational permission
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { buildCompleteCandidateCatalog, buildGenerationInventory, buildScoredCandidatePools } from '../intelligence/model-candidate-catalog.js';
import { GENERATION_GATE, publishedLifecycleIndex, withPublishedLifecycle } from '../intelligence/generation-competitiveness.js';
import { readAnthropicDocs } from '../catalog/adapters/anthropic-docs.js';
import { readStoredCodexCatalog } from '../catalog/model-details.js';
import { scoreAvailableModels } from '../intelligence/model-intelligence.js';
import { generatedAgentName, loadProjectRoleCatalog } from '../intelligence/role-catalog.js';
import { shippedStandardTeam } from '../intelligence/standard-team.js';
import { readArtificialAnalysisModels } from '../observability/artificial-analysis-models.js';
import { ENTITLEMENT } from '../observability/claude-model-entitlement.js';
import { bootstrapRoleCapabilities, bootstrapRouteArgs, buildDefaultTeamBootstrap, findLocalProjectRoot } from './default-team-bootstrap.js';
import {
  INSUFFICIENT_EVIDENCE, buildDefaultEvidenceRegistry, countQualifyingCandidates, createEvidencePolicy, readOpenRouterCacheOnly, summarizeEvidence
} from './default-evidence.js';
import { evaluateAgentLaunch, readUserAgentNames } from './claude-hooks.js';
import { LAUNCH_REASON, NATIVE_AGENT_FOR_SEAT, mapSeatsToNativeAgents, nativeAgentCoverage, readInstalledAgents, resolveSeatLaunch } from './native-agent-map.js';

export { NATIVE_AGENT_FOR_SEAT, mapSeatsToNativeAgents };
import { PREFLIGHT_PROVIDERS, VALIDITY } from './preflight.js';
import { accessExclusionReason } from './project-router.js';
import { BLOCKED_ENTITLEMENTS } from './project-strategy.js';

export const DEFAULT_PRESET_SCHEMA = 'kairo.default-team-preset/v1';
export const DEFAULT_PRESET_MANIFEST_FILE = new URL('./default-preset.manifest.json', import.meta.url);
export const AUTHORIZATION_REASON = 'The default team preset grants no operational permission: it recommends and observes only. Governed launches require a Git project with an approved team and admission.';

/** Why a role has no seat, most decisive first. */
const UNAVAILABLE_ORDER = ['quota_exhausted', 'access_denied', 'access_expired', 'access_unverified', 'provider_not_operational', 'no_candidate'];
const UNAVAILABLE_DETAIL = Object.freeze({
  quota_exhausted: 'the account of every candidate provider is out of quota (persisted exhaustion evidence)',
  access_denied: 'model access was denied for every candidate',
  access_expired: 'the access evidence of every candidate is expired',
  access_unverified: 'model access is not verified for any candidate',
  provider_not_operational: 'no candidate provider has any persisted model evidence: it is not operational',
  no_candidate: 'no accessible candidate clears this role'
});
const PROVISIONAL_SOURCE = Object.freeze({
  standard_list_without_aptitude: 'standard_list', capability_unscored: 'unmeasured_capability', below_role_floor: 'below_role_floor',
  [INSUFFICIENT_EVIDENCE]: 'insufficient_evidence'
});
const PROVISIONAL_REASON = Object.freeze({
  standard_list_without_aptitude: 'seated from the standard team list, which ranks by price position: provisional and not backed by capability evidence',
  capability_unscored: 'the capability of this model is not measured (no capability evidence): provisional',
  below_role_floor: 'the best candidate misses the absolute capability floor of this role: provisional',
  [INSUFFICIENT_EVIDENCE]: 'the selector seated this model but its evidence does not qualify (independent, role-relevant, de-duplicated by benchmark): provisional'
});

let manifest = null;
/** The committed manifest that ties the preset to a package release and a standard list version; read once per process. */
export function readDefaultPresetManifest() {
  manifest ??= JSON.parse(readFileSync(DEFAULT_PRESET_MANIFEST_FILE, 'utf8'));
  return manifest;
}

const ageText = (seconds) => (seconds == null ? 'unknown' : `${seconds}s`);

function quotaRow(provider) {
  const quota = provider.quota ?? { windows: [] };
  const windows = quota.windows ?? [];
  const exhausted = quota.exhausted === true || windows.some((window) => window.validity === VALIDITY.FRESH && !(window.remainingPercent > 0));
  return {
    providerId: provider.providerId, source: quota.source ?? null, observedAt: quota.observedAt ?? null, ageSeconds: quota.ageSeconds ?? null,
    ttlMs: quota.ttlMs ?? null, expiresAt: quota.expiresAt ?? null, validity: quota.validity ?? VALIDITY.UNKNOWN,
    // Availability is claimed only from fresh, non-empty evidence that shows no exhaustion.
    available: quota.available === true && quota.validity === VALIDITY.FRESH && !exhausted,
    exhausted, windows
  };
}

function accessRow(provider) {
  const access = provider.access ?? { models: [] };
  const models = (access.models ?? []).map((model) => ({
    modelId: model.modelId, status: model.status, source: model.source ?? null, observedAt: model.observedAt ?? null,
    ageSeconds: model.ageSeconds ?? null, ttlMs: model.ttlMs ?? null, expiresAt: model.expiresAt ?? null, validity: model.validity ?? VALIDITY.UNKNOWN,
    available: model.available === true && model.status === 'allowed' && model.validity === VALIDITY.FRESH, reason: model.reason ?? null
  }));
  return { providerId: provider.providerId, operational: PREFLIGHT_PROVIDERS.includes(provider.providerId) && models.length > 0,
    source: access.source ?? null, identityChecked: access.identityChecked === true, models };
}

/** The access code of one model, or null when the evidence lets it be considered. */
function accessCode(model, quota) {
  if (quota.exhausted) return 'quota_exhausted';
  if (model.status === 'denied') return 'access_denied';
  if (model.validity === VALIDITY.EXPIRED) return 'access_expired';
  if (!model.available) return 'access_unverified';
  return null;
}

function unavailableSeat(role, access, quotas) {
  const causes = [];
  for (const provider of access) {
    if (!provider.operational) { causes.push({ code: 'provider_not_operational', provider: provider.providerId, modelId: null }); continue; }
    const quota = quotas.find((row) => row.providerId === provider.providerId);
    for (const model of provider.models) {
      const code = accessCode(model, quota);
      if (code) causes.push({ code, provider: provider.providerId, modelId: model.modelId });
    }
  }
  const usable = access.some((provider) => provider.operational && provider.models.some((model) => !accessCode(model, quotas.find((row) => row.providerId === provider.providerId))));
  // A usable candidate exists but the role still has no seat (aptitude floor, independence or the model cap): no candidate fits.
  const reason = usable ? 'no_candidate' : UNAVAILABLE_ORDER.find((code) => causes.some((cause) => cause.code === code)) ?? 'no_candidate';
  return { role, reason, detail: UNAVAILABLE_DETAIL[reason], causes };
}

const REGISTER_REASONS = new Set([LAUNCH_REASON.NOT_INSTALLED, LAUNCH_REASON.NO_NATIVE_AGENT, LAUNCH_REASON.REJECTED]);
const MODEL_REASONS = new Set([LAUNCH_REASON.UNPINNED, LAUNCH_REASON.MISMATCH]);

/** How many seats are launchable, kept apart for recommended and provisional seats, and which are not and why. Advice is text only: nothing here runs. */
function summarizeLaunch(recommended, provisional) {
  const seats = [...recommended, ...provisional];
  const count = (list) => ({ seats: list.length, launchable: list.filter((seat) => seat.launch.launchable).length });
  const notLaunchable = seats.filter((seat) => !seat.launch.launchable).map((seat) => ({
    role: seat.role, provider: seat.provider, modelId: seat.modelId, tier: recommended.includes(seat) ? 'recommended' : 'provisional',
    reasonCode: seat.launch.reasonCode, reason: seat.launch.reason }));
  const advice = [];
  if (notLaunchable.some((entry) => REGISTER_REASONS.has(entry.reasonCode))) {
    advice.push('To register launch agents, install the kit with `kairo setup` or `kairo team roles sync` (advice only: not run by this command).');
  }
  if (notLaunchable.some((entry) => MODEL_REASONS.has(entry.reasonCode))) {
    advice.push('An installed agent that pins another model, or none, is reported and never repaired: this command changes neither the seat model nor any agent file.');
  }
  return { seats: seats.length, launchable: seats.filter((seat) => seat.launch.launchable).length, recommended: count(recommended), provisional: count(provisional), notLaunchable, advice };
}

/**
 * One row per official seat (G1, C4), in registry order: the seat the shared formation produced with its existing tier (recommended or
 * provisional, never promoted here), or `available: false` with the unavailable reason. Each row names the native agent of its seated
 * provider, or `no_native_agent` (`no_seat` when the role has no seat), and the static coverage of both providers (nativeAgentCoverage).
 */
function officialSeats(roles, recommended, provisional, unavailable) {
  const coverage = new Map(nativeAgentCoverage({ roles }).map((row) => [row.role, row.providers]));
  return roles.map((role) => {
    const providers = coverage.get(role);
    const held = recommended.find((seat) => seat.role === role) ?? provisional.find((seat) => seat.role === role) ?? null;
    if (!held) {
      const gap = unavailable.find((row) => row.role === role);
      return { role, available: false, tier: 'unavailable', provider: null, modelId: null, reasonCode: gap?.reason ?? 'no_candidate',
        reason: gap ? `${gap.reason}: ${gap.detail}` : 'no_candidate: no accessible candidate clears this role',
        nativeAgent: { agent: null, reasonCode: LAUNCH_REASON.NO_SEAT, reason: `${LAUNCH_REASON.NO_SEAT}: the role has no eligible candidate` },
        nativeAgentCoverage: providers, authorized: false };
    }
    const native = providers?.[held.provider] ?? { nativeAgent: null, reasonCode: LAUNCH_REASON.NO_NATIVE_AGENT, reason: `${LAUNCH_REASON.NO_NATIVE_AGENT}: no existing native agent maps to ${role} on ${held.provider}` };
    return { role, available: true, tier: recommended.includes(held) ? 'recommended' : 'provisional', provider: held.provider, modelId: held.modelId,
      displayName: held.displayName, reason: held.reason ?? null, routable: held.routable, confidence: held.confidence ?? held.evidence?.confidence ?? null,
      evidence: held.evidence ?? null, nativeAgent: { agent: native.nativeAgent, reasonCode: native.reasonCode, reason: native.reason },
      nativeAgentCoverage: providers, launch: held.launch, authorized: false };
  });
}

/**
 * The preset from one preflight result (local mode), the cached capability snapshot and the discovered native agents.
 * Pure: it reads nothing and writes nothing. `preflight.providers` outside the operational profile are dropped here.
 */
export function composeDefaultPreset({ preflight, aaModels = [], capability = null, openRouter = null, officialSnapshots, independentSnapshots,
  userAgents = new Set(), installedAgents = new Map(), cwd = null, standardTeam = shippedStandardTeam(), publishedLifecycle = null }) {
  const nowMs = Date.parse(preflight.observedAt);
  const providers = preflight.providers.filter((provider) => PREFLIGHT_PROVIDERS.includes(provider.providerId));
  const access = providers.map(accessRow);
  const quota = providers.map(quotaRow);
  const rowOf = (list, providerId) => list.find((row) => row.providerId === providerId);

  // The team providers are always the whole operational profile (Claude Code and Codex CLI), even when one has no evidence: the shared
  // formation then keeps Reviewer independence in force instead of letting the only provider with evidence review itself.
  // Account-level inputs for the shared formation. Eligibility is false only for evidence that rules a provider out
  // (exhausted account, no model evidence); unknown or expired quota keeps seats formable but never routable.
  const catalogs = access.filter((row) => row.operational).map((row) => ({ adapterId: row.providerId, models: row.models.map((model) => ({ id: model.modelId })) }));
  const eligibility = Object.fromEntries(access.map((row) => {
    const exhausted = rowOf(quota, row.providerId).exhausted;
    return [row.providerId, !row.operational ? { ok: false, cause: 'access_unknown', reason: `${row.providerId} has no persisted model evidence` }
      : exhausted ? { ok: false, cause: 'quota_exhausted', reason: `${row.providerId} account quota is exhausted (persisted evidence)` } : { ok: true }];
  }));
  // A Claude entitlement counts only when the evidence is fresh and allowed; denied stays denied, everything else is unverified.
  const entitlement = { claude: Object.fromEntries((rowOf(access, 'claude')?.models ?? []).map((model) => [model.modelId, {
    status: model.status === 'denied' ? ENTITLEMENT.DENIED : model.available ? ENTITLEMENT.ALLOWED : ENTITLEMENT.UNVERIFIED,
    reason: model.reason, probedAt: model.observedAt }])) };
  const providerCapacity = Object.fromEntries(quota.filter((row) => row.validity === VALIDITY.FRESH && !row.exhausted && row.windows.length)
    .map((row) => [row.providerId, { adapterId: row.providerId, quotaRemainingPercent: Math.min(...row.windows.map((window) => window.remainingPercent)) }]));
  const scoredAllRaw = scoreAvailableModels(catalogs, aaModels);
  const completeCatalog = buildCompleteCandidateCatalog(catalogs, aaModels, { modelEntitlement: entitlement });
  const { recommendationPool: scoredAll } = buildScoredCandidatePools(scoredAllRaw, completeCatalog);
  const unscoredModels = completeCatalog.filter((candidate) => candidate.evidenceStatus === 'unscored' && !BLOCKED_ENTITLEMENTS.has(candidate.entitlement))
    .map((candidate) => ({ adapterId: candidate.adapterId, modelId: candidate.modelId, displayName: candidate.rawDisplayName, candidateKey: candidate.candidateKey,
      accessMode: candidate.accessMode, lifecycle: candidate.lifecycle, entitlement: candidate.entitlement, entitlementReason: candidate.entitlementReason, warnings: ['capability_unverified'] }));
  const roleCatalog = loadProjectRoleCatalog({ projectRoot: null });
  // The full capability registry, cache-only: AA, OpenRouter (rows read by the caller), official and independent snapshots. The selector ranks on it
  // exactly as `team` does; the evidence policy reads the same rows to decide recommended versus provisional.
  const registry = buildDefaultEvidenceRegistry({ catalogs, aaModels, aaFetchedAt: capability?.fetchedAt ?? null, openRouter,
    ...(officialSnapshots ? { officialSnapshots } : {}), ...(independentSnapshots ? { independentSnapshots } : {}) });
  const evidencePolicy = createEvidencePolicy({ registry });
  const args = bootstrapRouteArgs({ role: 'Builder', intelligence: { scoredAll, unscoredModels, eligibility, modelEntitlement: entitlement, providerCapacity, registry },
    teamProviders: [...PREFLIGHT_PROVIDERS], roleCatalog });
  const routableModel = (model) => accessExclusionReason(model, args.eligibility, args.modelEntitlement) ?? true;
  // Slice 10: the lineage inventory of this account (every non-denied catalog row), with the stored published lifecycle attached, so the
  // shared selector excludes superseded configurations from ordinary selection (published lifecycle first, catalog lineage second).
  const generationInventory = withPublishedLifecycle(buildGenerationInventory(scoredAllRaw, completeCatalog), publishedLifecycle);
  const built = buildDefaultTeamBootstrap({ models: args.models, eligibility: args.eligibility, registry: args.registry, providerCapacity: args.providerCapacity,
    teamProviders: args.teamProviders, roleCatalog: args.roleCatalog, standardTeam, evidencePolicy, routable: routableModel, generationInventory });
  const roleCapabilities = bootstrapRoleCapabilities(roleCatalog);
  const evidenceSummary = summarizeEvidence({ snapshotModels: aaModels, registry, roles: countQualifyingCandidates({
    roles: built.roles, capabilitiesOf: (role) => roleCapabilities[role], candidates: args.models.filter((model) => routableModel(model) === true), policy: evidencePolicy }) });

  const displayName = (provider, modelId) => args.models.find((model) => model.adapterId === provider && model.modelId === modelId)?.displayName ?? null;
  const accessOf = (provider, modelId) => rowOf(access, provider)?.models.find((model) => model.modelId === modelId);
  const recommended = built.team.map((seat) => {
    const model = accessOf(seat.provider, seat.modelId);
    // Routable needs every condition at once; it never implies launchable or authorized.
    const routable = Boolean(model?.available && rowOf(access, seat.provider)?.operational && rowOf(quota, seat.provider)?.available);
    return { role: seat.role, provider: seat.provider, modelId: seat.modelId, displayName: displayName(seat.provider, seat.modelId), source: 'evidence', routable, reason: seat.reason ?? null,
      confidence: seat.evidence?.confidence ?? null, evidence: seat.evidence ?? null };
  });
  const provisional = built.withheld.map((held) => ({
    role: held.role, provider: held.provider, modelId: held.modelId, displayName: displayName(held.provider, held.modelId),
    source: PROVISIONAL_SOURCE[held.reason] ?? 'unmeasured_capability', reason: PROVISIONAL_REASON[held.reason] ?? held.reason, withheldCode: held.reason,
    ...(held.standard ? { standardListVersion: held.standard.version } : {}), ...(held.evidence ? { evidence: held.evidence } : {}), routable: false }));
  // Launch path per seat, recommended and provisional alike. It never promotes a seat and never authorizes one: operational authorization is a separate step.
  const launchOf = (seat) => resolveSeatLaunch({ seat, strictAgent: `kairo-${generatedAgentName(seat.role)}`, installedAgents, userAgents, roleCatalog });
  for (const seat of [...recommended, ...provisional]) Object.assign(seat, { launch: launchOf(seat), authorized: false });
  const seated = new Set([...recommended, ...provisional].map((seat) => seat.role));
  const generationCauses = (role) => built.excluded.filter((entry) => entry.gate === GENERATION_GATE && entry.roles.includes(role))
    .map((entry) => ({ code: entry.reason, provider: entry.provider, modelId: entry.modelId }));
  const unavailable = built.roles.filter((role) => !seated.has(role)).map((role) => {
    const row = unavailableSeat(role, access, quota);
    const superseded = generationCauses(role);
    return superseded.length ? { ...row, causes: [...row.causes, ...superseded] } : row;
  });

  const launchability = built.roles.map((role) => {
    const agent = `kairo-${generatedAgentName(role)}`;
    const verdict = evaluateAgentLaunch(agent, roleCatalog, userAgents);
    const seat = [...recommended, ...provisional].find((entry) => entry.role === role);
    const launch = seat ? seat.launch : { agent, source: null, launchable: false, modelPinned: false, pinnedModel: null, reasonCode: LAUNCH_REASON.NO_SEAT, reason: `${LAUNCH_REASON.NO_SEAT}: the role has no eligible candidate` };
    return { role, agent, launchable: verdict.allowed === true, reason: verdict.allowed === true ? null : verdict.reason, launch };
  });
  const launchSummary = summarizeLaunch(recommended, provisional);
  const seats = officialSeats(built.roles, recommended, provisional, unavailable);

  const manifestNow = readDefaultPresetManifest();
  return {
    schema: DEFAULT_PRESET_SCHEMA, action: 'default', ok: preflight.errors.length === 0, scope: 'account',
    presetVersion: `${manifestNow.kairoVersion}+${manifestNow.standardTeamVersion}`, kairoVersion: manifestNow.kairoVersion,
    standardTeamVersion: standardTeam?.version ?? manifestNow.standardTeamVersion, observedAt: new Date(nowMs).toISOString(),
    cwd, capabilityEvidence: { ...(capability ?? {}), ...evidenceSummary },
    seats, recommended, provisional, unavailable, excluded: built.excluded, access, quota, launchability, launchSummary,
    authorization: { granted: false, source: 'none', governedLaunchPermitted: false, reason: AUTHORIZATION_REASON },
    errors: preflight.errors
  };
}

/** Informational only: whether a Git root exists at or above `cwd`, by filesystem reads alone (no process). Never required. */
async function describeCwd(cwd) {
  const path = cwd ?? process.cwd();
  try { return { path, gitRoot: await findLocalProjectRoot(path) }; } catch { return { path, gitRoot: null }; }
}

/** The persisted model-intelligence snapshot, cache only: never a request, never a write. */
async function readCapabilitySnapshot({ homeDir, env }) {
  try { return await readArtificialAnalysisModels({ homeDir, cacheOnly: true, env }); } catch { return { status: 'unknown', models: [], fetchedAt: null }; }
}

/**
 * The published lifecycle of the stored provider pages (slice 10): the Anthropic published pages and the Codex model/list rows as last
 * stored. Files only: never a fetch, never a spawn. Unreadable stores give an empty index.
 */
export async function readPublishedLifecycle({ homeDir } = {}) {
  let anthropic = null;
  try { anthropic = await readAnthropicDocs({ homeDir }); } catch { anthropic = null; }
  let codexRows = [];
  try { codexRows = (await readStoredCodexCatalog(homeDir)).models ?? []; } catch { codexRows = []; }
  return publishedLifecycleIndex({ anthropic, codexRows });
}

/**
 * Reads the persisted evidence and composes the preset. `service` is the account-scope conversation service the preflight CLI
 * builds; only its local-mode `preflight` is called. `cwd` is informational.
 */
export async function buildDefaultPreset({ service, homeDir, cwd, env = process.env, userHome, readModelIntelligence = readCapabilitySnapshot,
  readOpenRouter = readOpenRouterCacheOnly, officialSnapshots, independentSnapshots } = {}) {
  const preflight = await service.preflight({});
  const snapshot = await readModelIntelligence({ homeDir, env });
  const openRouter = await readOpenRouter({ homeDir, env });
  const agentsDir = join(userHome ?? homedir(), '.claude', 'agents');
  const userAgents = await readUserAgentNames([agentsDir]);
  const installedAgents = await readInstalledAgents(agentsDir);
  const models = Array.isArray(snapshot?.models) ? snapshot.models : [];
  const publishedLifecycle = await readPublishedLifecycle({ homeDir });
  return composeDefaultPreset({
    preflight, aaModels: models, userAgents, installedAgents, cwd: await describeCwd(cwd), openRouter, officialSnapshots, independentSnapshots, publishedLifecycle,
    capability: { source: 'model-intelligence snapshot (cache only)', fetchedAt: snapshot?.fetchedAt ?? null, models: models.length,
      openRouter: { source: 'openrouter benchmarks snapshot (cache only)', status: openRouter?.status ?? 'unknown', fetchedAt: openRouter?.fetchedAt ?? null, rows: openRouter?.rows?.length ?? 0 } }
  });
}

const seatLine = (seat) => `  ${seat.role}: ${seat.provider}/${seat.modelId}${seat.displayName ? ` (${seat.displayName})` : ''}`;

/** A TTL for reading: days from two days up (7d), then hours (24h), then minutes (30m). */
export function ttlText(ttlMs) {
  if (!Number.isFinite(ttlMs)) return 'none';
  if (ttlMs >= 172_800_000) return `${Math.round(ttlMs / 86_400_000)}d`;
  if (ttlMs >= 3_600_000) return `${Math.round(ttlMs / 3_600_000)}h`;
  return `${Math.round(ttlMs / 60_000)}m`;
}
const expiryText = (row) => `TTL ${ttlText(row.ttlMs)}, expires ${row.expiresAt ?? 'unknown'}`;
const launchLine = (seat) => {
  const launch = seat.launch;
  const pin = launch.modelPinned ? `; pins ${launch.pinnedModel}` : '; pins no model';
  return launch.launchable ? `    launch: ${launch.agent} (${launch.source})${pin}; launchable; authorized no (operational authorization is a separate step)`
    : `    launch: ${launch.agent ?? 'none'}: not launchable: ${launch.reason}; authorized no (operational authorization is a separate step)`;
};
const sourceText = (source) => `${source.source} [${source.verified ? 'verified' : 'unverified'}; ${source.capability}; group ${source.independentGroup}]`;

/** The evidence a seat rests on, one line: counted sources with verified flag, role relevance and group, and the declared confidence. */
function evidenceLine(seat) {
  const evidence = seat.evidence;
  if (!evidence) return null;
  const counted = evidence.sources.filter((source) => source.counted).map(sourceText);
  const ignored = evidence.sources.filter((source) => source.relevantToRole && !source.counted).map(sourceText);
  return `    evidence check: ${evidence.tier === 'recommended' ? 'qualifies' : 'does not qualify'}; confidence ${evidence.confidence ?? 'none'}; ${evidence.independentGroups} independent group(s); `
    + `counted ${counted.length ? counted.join(', ') : 'none'}${ignored.length ? `; not counted ${ignored.join(', ')}` : ''}; ${evidence.reason}`;
}

function headerLines(result) {
  const evidence = result.capabilityEvidence ?? {};
  const usable = evidence.usableSnapshotRows ?? {};
  const lines = [
    `Capability snapshot: ${evidence.snapshotRows ?? 0} rows${evidence.fetchedAt ? ` (snapshot ${evidence.fetchedAt})` : ' (no snapshot)'}; a row count is not capability evidence.`,
    `Usable snapshot values (rows with a number): intelligence ${usable.intelligence ?? 0}, coding ${usable.coding ?? 0}, agentic ${usable.agentic ?? 0}.`,
    `Evidence registry (cache only; AA, OpenRouter ${evidence.openRouter?.status ?? 'unknown'} ${evidence.openRouter?.rows ?? 0} rows, official and independent snapshots): `
      + `${evidence.registry?.evidenceRows ?? 0} evidence rows over ${evidence.registry?.identities ?? 0} model identities.`
  ];
  for (const [role, row] of Object.entries(evidence.roles ?? {})) {
    lines.push(`Role threshold ${role}: ${row.meetingThreshold}/${row.candidates} candidates have qualifying independent evidence for every required capability (${row.required.join(', ') || 'none'}).`);
  }
  return lines;
}

export function formatDefaultPreset(result) {
  const lines = [
    `Kairo official default team ${result.presetVersion} (account scope; persisted evidence only: no process, no network, nothing written)`,
    `Observed ${result.observedAt}. Git root: ${result.cwd?.gitRoot ?? 'none (not required)'}.`,
    ...headerLines(result),
    ''
  ];
  if (Array.isArray(result.seats)) {
    lines.push(`seats (the ${result.seats.length} official roles; a responsibility catalog, not agents that run at once): `
      + `${result.seats.filter((seat) => seat.tier === 'recommended').length} recommended, ${result.seats.filter((seat) => seat.tier === 'provisional').length} provisional, `
      + `${result.seats.filter((seat) => !seat.available).length} unavailable`);
    for (const seat of result.seats) {
      const native = seat.nativeAgent?.agent ? `native agent ${seat.nativeAgent.agent}` : seat.nativeAgent?.reasonCode ?? 'no_native_agent';
      lines.push(seat.available ? `  ${seat.role}: ${seat.tier}: ${seat.provider}/${seat.modelId}; ${native}` : `  ${seat.role}: unavailable: ${seat.reason}; ${native}`);
    }
    lines.push('');
  }
  lines.push(`recommended (qualifying capability evidence; says nothing about launch permission): ${result.recommended.length}`);
  for (const seat of result.recommended) { lines.push(`${seatLine(seat)}; routable ${seat.routable ? 'yes' : 'no'}; confidence ${seat.confidence ?? 'none'}`); const line = evidenceLine(seat); if (line) lines.push(line); if (seat.launch) lines.push(launchLine(seat)); }
  lines.push('', `provisional (standard list, unmeasured or insufficient evidence; never routable): ${result.provisional.length}`);
  for (const seat of result.provisional) {
    lines.push(`${seatLine(seat)}; ${seat.source}${seat.standardListVersion ? ` ${seat.standardListVersion}` : ''}: ${seat.reason}`);
    const line = seat.source === 'standard_list' ? null : evidenceLine(seat);
    if (line) lines.push(line);
    if (seat.launch) lines.push(launchLine(seat));
  }
  lines.push('', `unavailable (no eligible candidate): ${result.unavailable.length}`);
  for (const seat of result.unavailable) lines.push(`  ${seat.role}: ${seat.reason}: ${seat.detail}`);
  const superseded = (result.excluded ?? []).filter((entry) => entry.gate === GENERATION_GATE);
  if (superseded.length) {
    lines.push('', `excluded by the generation gate (superseded; shown, never seated): ${superseded.length}`);
    for (const entry of superseded) lines.push(`  ${entry.provider}/${entry.modelId}: ${entry.reason}: ${entry.detail}; roles ${entry.roles.join(', ')}`);
  }
  lines.push('', 'access (persisted observations; a cached entitlement or model list within its TTL is not a confirmed account identity):');
  for (const provider of result.access) {
    lines.push(`  ${provider.providerId}: ${provider.operational ? 'operational' : 'not operational'}; source ${provider.source}; identityChecked ${provider.identityChecked}${provider.identityChecked ? '' : ' (identity not verified)'}; ${provider.models.filter((model) => model.available).length}/${provider.models.length} available`);
    for (const model of provider.models) lines.push(`    ${model.modelId}: ${model.status}${model.available ? '' : ' (not available)'}; ${model.validity}${model.validity === VALIDITY.FRESH ? ` within ${ttlText(model.ttlMs)} TTL` : ''}; observed ${model.observedAt ?? 'never'} (age ${ageText(model.ageSeconds)}); ${expiryText(model)}`);
  }
  lines.push('', 'quota (available only on fresh evidence):');
  for (const provider of result.quota) {
    lines.push(`  ${provider.providerId}: ${provider.available ? 'available' : 'not available'} (${provider.validity}${provider.exhausted ? ', exhausted' : ''}); source ${provider.source}; observed ${provider.observedAt ?? 'never'} (age ${ageText(provider.ageSeconds)}); ${expiryText(provider)}`);
    for (const window of provider.windows) lines.push(`    ${window.kind}: ${window.remainingPercent}% remaining; resets ${window.resetsAtIso ?? 'unknown'}; ${window.validity}; ${expiryText(window)}`);
  }
  const summary = result.launchSummary;
  if (summary) {
    lines.push('', `Launchable seats: ${summary.launchable} of ${summary.seats} (recommended ${summary.recommended.launchable}/${summary.recommended.seats}, provisional ${summary.provisional.launchable}/${summary.provisional.seats}); launchability never changes a tier and grants no authorization.`);
    for (const entry of summary.notLaunchable) lines.push(`  not launchable: ${entry.role} (${entry.tier}) ${entry.provider}/${entry.modelId}: ${entry.reason}`);
    for (const advice of summary.advice) lines.push(`  ${advice}`);
  }
  lines.push('', 'launchability (native launch agent per seat):');
  for (const row of result.launchability) lines.push(`  ${row.role}: ${row.agent}: ${row.launchable ? 'launchable' : `unlaunchable: ${row.reason}`}`);
  lines.push('', `authorization: granted ${result.authorization.granted}; source ${result.authorization.source}; governed launch permitted ${result.authorization.governedLaunchPermitted}`, `  ${result.authorization.reason}`);
  for (const error of result.errors) lines.push(`${error.provider} ${error.code}: ${error.message}`);
  return lines.join('\n');
}
