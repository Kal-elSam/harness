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
//   recommended   seats backed by capability evidence
//   provisional   seats the standard list or an unmeasured capability filled; never routable
//   unavailable   roles with no eligible candidate, each with a structured reason
//   access/quota  the persisted observations behind them, each with source, observedAt, age and validity
//   launchability the native launch agent of each seat, evaluated with the real agent discovery
//   authorization always granted false: the preset gives no operational permission
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { buildCompleteCandidateCatalog, buildScoredCandidatePools } from '../intelligence/model-candidate-catalog.js';
import { scoreAvailableModels } from '../intelligence/model-intelligence.js';
import { generatedAgentName, loadProjectRoleCatalog } from '../intelligence/role-catalog.js';
import { shippedStandardTeam } from '../intelligence/standard-team.js';
import { readArtificialAnalysisModels } from '../observability/artificial-analysis-models.js';
import { ENTITLEMENT } from '../observability/claude-model-entitlement.js';
import { bootstrapRouteArgs, buildDefaultTeamBootstrap, findLocalProjectRoot } from './default-team-bootstrap.js';
import { evaluateAgentLaunch, readUserAgentNames } from './claude-hooks.js';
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
  standard_list_without_aptitude: 'standard_list', capability_unscored: 'unmeasured_capability', below_role_floor: 'below_role_floor'
});
const PROVISIONAL_REASON = Object.freeze({
  standard_list_without_aptitude: 'seated from the standard team list, which ranks by price position: provisional and not backed by capability evidence',
  capability_unscored: 'the capability of this model is not measured (no capability evidence): provisional',
  below_role_floor: 'the best candidate misses the absolute capability floor of this role: provisional'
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
    validity: quota.validity ?? VALIDITY.UNKNOWN,
    // Availability is claimed only from fresh, non-empty evidence that shows no exhaustion.
    available: quota.available === true && quota.validity === VALIDITY.FRESH && !exhausted,
    exhausted, windows
  };
}

function accessRow(provider) {
  const access = provider.access ?? { models: [] };
  const models = (access.models ?? []).map((model) => ({
    modelId: model.modelId, status: model.status, source: model.source ?? null, observedAt: model.observedAt ?? null,
    ageSeconds: model.ageSeconds ?? null, validity: model.validity ?? VALIDITY.UNKNOWN,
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

/**
 * The preset from one preflight result (local mode), the cached capability snapshot and the discovered native agents.
 * Pure: it reads nothing and writes nothing. `preflight.providers` outside the operational profile are dropped here.
 */
export function composeDefaultPreset({ preflight, aaModels = [], capability = null, userAgents = new Set(), cwd = null, standardTeam = shippedStandardTeam() }) {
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
  const args = bootstrapRouteArgs({ role: 'Builder', intelligence: { scoredAll, unscoredModels, eligibility, modelEntitlement: entitlement, providerCapacity, registry: null },
    teamProviders: [...PREFLIGHT_PROVIDERS], roleCatalog });
  const built = buildDefaultTeamBootstrap({ models: args.models, eligibility: args.eligibility, registry: args.registry, providerCapacity: args.providerCapacity,
    teamProviders: args.teamProviders, roleCatalog: args.roleCatalog, standardTeam,
    routable: (model) => accessExclusionReason(model, args.eligibility, args.modelEntitlement) ?? true });

  const displayName = (provider, modelId) => args.models.find((model) => model.adapterId === provider && model.modelId === modelId)?.displayName ?? null;
  const accessOf = (provider, modelId) => rowOf(access, provider)?.models.find((model) => model.modelId === modelId);
  const recommended = built.team.map((seat) => {
    const model = accessOf(seat.provider, seat.modelId);
    // Routable needs every condition at once; it never implies launchable or authorized.
    const routable = Boolean(model?.available && rowOf(access, seat.provider)?.operational && rowOf(quota, seat.provider)?.available);
    return { role: seat.role, provider: seat.provider, modelId: seat.modelId, displayName: displayName(seat.provider, seat.modelId), source: 'evidence', routable, reason: seat.reason ?? null };
  });
  const provisional = built.withheld.map((held) => ({
    role: held.role, provider: held.provider, modelId: held.modelId, displayName: displayName(held.provider, held.modelId),
    source: PROVISIONAL_SOURCE[held.reason] ?? 'unmeasured_capability', reason: PROVISIONAL_REASON[held.reason] ?? held.reason, withheldCode: held.reason,
    ...(held.standard ? { standardListVersion: held.standard.version } : {}), routable: false }));
  const seated = new Set([...recommended, ...provisional].map((seat) => seat.role));
  const unavailable = built.roles.filter((role) => !seated.has(role)).map((role) => unavailableSeat(role, access, quota));

  const launchability = built.roles.map((role) => {
    const agent = `kairo-${generatedAgentName(role)}`;
    const verdict = evaluateAgentLaunch(agent, roleCatalog, userAgents);
    return { role, agent, launchable: verdict.allowed === true, reason: verdict.allowed === true ? null : verdict.reason };
  });

  const manifestNow = readDefaultPresetManifest();
  return {
    schema: DEFAULT_PRESET_SCHEMA, action: 'default', ok: preflight.errors.length === 0, scope: 'account',
    presetVersion: `${manifestNow.kairoVersion}+${manifestNow.standardTeamVersion}`, kairoVersion: manifestNow.kairoVersion,
    standardTeamVersion: standardTeam?.version ?? manifestNow.standardTeamVersion, observedAt: new Date(nowMs).toISOString(),
    cwd, capabilityEvidence: capability,
    recommended, provisional, unavailable, access, quota, launchability,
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
 * Reads the persisted evidence and composes the preset. `service` is the account-scope conversation service the preflight CLI
 * builds; only its local-mode `preflight` is called. `cwd` is informational.
 */
export async function buildDefaultPreset({ service, homeDir, cwd, env = process.env, userHome, readModelIntelligence = readCapabilitySnapshot } = {}) {
  const preflight = await service.preflight({});
  const snapshot = await readModelIntelligence({ homeDir, env });
  const userAgents = await readUserAgentNames([join(userHome ?? homedir(), '.claude', 'agents')]);
  const models = Array.isArray(snapshot?.models) ? snapshot.models : [];
  return composeDefaultPreset({
    preflight, aaModels: models, userAgents, cwd: await describeCwd(cwd),
    capability: { source: 'model-intelligence snapshot (cache only)', fetchedAt: snapshot?.fetchedAt ?? null, models: models.length }
  });
}

const seatLine = (seat) => `  ${seat.role}: ${seat.provider}/${seat.modelId}${seat.displayName ? ` (${seat.displayName})` : ''}`;

export function formatDefaultPreset(result) {
  const lines = [
    `Kairo official default team ${result.presetVersion} (account scope; persisted evidence only: no process, no network, nothing written)`,
    `Observed ${result.observedAt}. Git root: ${result.cwd?.gitRoot ?? 'none (not required)'}.`,
    `Capability evidence: ${result.capabilityEvidence?.models ?? 0} models${result.capabilityEvidence?.fetchedAt ? ` (snapshot ${result.capabilityEvidence.fetchedAt})` : ' (no snapshot)'}.`,
    '',
    `recommended (backed by capability evidence): ${result.recommended.length}`
  ];
  for (const seat of result.recommended) lines.push(`${seatLine(seat)}; routable ${seat.routable ? 'yes' : 'no'}`);
  lines.push('', `provisional (standard list or unmeasured capability; never routable): ${result.provisional.length}`);
  for (const seat of result.provisional) lines.push(`${seatLine(seat)}; ${seat.source}${seat.standardListVersion ? ` ${seat.standardListVersion}` : ''}: ${seat.reason}`);
  lines.push('', `unavailable (no eligible candidate): ${result.unavailable.length}`);
  for (const seat of result.unavailable) lines.push(`  ${seat.role}: ${seat.reason}: ${seat.detail}`);
  lines.push('', 'access (persisted observations):');
  for (const provider of result.access) {
    lines.push(`  ${provider.providerId}: ${provider.operational ? 'operational' : 'not operational'}; source ${provider.source}; ${provider.models.filter((model) => model.available).length}/${provider.models.length} available`);
    for (const model of provider.models) lines.push(`    ${model.modelId}: ${model.status}${model.available ? '' : ' (not available)'}; ${model.validity}; observed ${model.observedAt ?? 'never'} (age ${ageText(model.ageSeconds)})`);
  }
  lines.push('', 'quota (available only on fresh evidence):');
  for (const provider of result.quota) {
    lines.push(`  ${provider.providerId}: ${provider.available ? 'available' : 'not available'} (${provider.validity}${provider.exhausted ? ', exhausted' : ''}); source ${provider.source}; observed ${provider.observedAt ?? 'never'} (age ${ageText(provider.ageSeconds)})`);
    for (const window of provider.windows) lines.push(`    ${window.kind}: ${window.remainingPercent}% remaining; resets ${window.resetsAtIso ?? 'unknown'}; ${window.validity}`);
  }
  lines.push('', 'launchability (native launch agent per seat):');
  for (const row of result.launchability) lines.push(`  ${row.role}: ${row.agent}: ${row.launchable ? 'launchable' : `unlaunchable: ${row.reason}`}`);
  lines.push('', `authorization: granted ${result.authorization.granted}; source ${result.authorization.source}; governed launch permitted ${result.authorization.governedLaunchPermitted}`, `  ${result.authorization.reason}`);
  for (const error of result.errors) lines.push(`${error.provider} ${error.code}: ${error.message}`);
  return lines.join('\n');
}
