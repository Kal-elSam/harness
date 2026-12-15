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
import { buildCompleteCandidateCatalog, buildGenerationInventory, buildScoredCandidatePools, configurationKey, modelConfigurations, resolveLineage } from '../intelligence/model-candidate-catalog.js';
import { candidateDimensions, contextWindowGate } from '../intelligence/eligibility-view.js';
import { catalogRowBillingGate } from '../intelligence/billing-policy.js';
import { classifyEffortVariant } from '../intelligence/benchmark-effort-variant.js';
import { ASSESSMENT_FLOOR_RAISE, ASSESSMENT_RAISED_ROLES, MAX_ASSESSMENT_FLOOR, roleContextMinimum, roleDemandFloor, roleTier } from '../intelligence/role-demand.js';
import { buildProviderCapacity } from '../intelligence/subscription-pressure-source.js';
import { readQuotaViews, readRoutingInputCache } from './routing-input-cache.js';
import { isRoutingQuotaUsable } from './quota-snapshot.js';
import { trustedCapacity } from './quota-view.js';
import { buildRoleTelemetry, kairoRunToTelemetryRecord } from '../intelligence/role-telemetry.js';
import { createPersistentRoleAptitudeEvidenceStore } from '../intelligence/role-aptitude-evidence.js';
import { listRunRecords } from '../runtime/run-store.js';
import { ROLE_REGISTRY, currentRegistry, isBuildRole, withRoleCatalog } from '../intelligence/role-registry.js';
import { probeForRole } from '../intelligence/role-aptitude-probes.js';
import { associateLmarenaRows, evidenceSourceRecord, LMARENA_SOURCE_ID, measuresOf } from '../intelligence/model-capability-registry-sources.js';
import { INDEPENDENT_BENCHMARK_SNAPSHOTS } from '../intelligence/independent-benchmark-snapshots.js';
import { OFFICIAL_BENCHMARK_SNAPSHOTS } from '../intelligence/official-benchmark-snapshots.js';
import { readLmarenaLeaderboard } from '../intelligence/lmarena-models.js';
import { GENERATION_GATE, hasNewerLineageEntry, publishedLifecycleIndex, withPublishedLifecycle } from '../intelligence/generation-competitiveness.js';
import { readAnthropicDocs } from '../catalog/adapters/anthropic-docs.js';
import { readStoredCodexCatalog } from '../catalog/model-details.js';
import { aliasEquivalenceOf, buildAiTeam, explainUnseatedRoles, physicalIdentityKeyOf, scoreAvailableModels } from '../intelligence/model-intelligence.js';
import { hostRunsSessionOn } from '../hosts/active-host.js';
import { aliasEquivalenceFromPublished } from '../intelligence/aa-identity.js';
import { allowedEfforts, chooseEffort } from './effort-policy.js';
import { roleAgentName, loadProjectRoleCatalog } from '../intelligence/role-catalog.js';
import { shippedStandardTeam } from '../intelligence/standard-team.js';
import { AA_FIELD_MEASURES, artificialAnalysisProvenance, readArtificialAnalysisModels } from '../observability/artificial-analysis-models.js';
import { ENTITLEMENT } from '../observability/claude-model-entitlement.js';
import { bootstrapRoleCapabilities, bootstrapRouteArgs, buildDefaultTeamBootstrap, findLocalProjectRoot } from './default-team-bootstrap.js';
import {
  INSUFFICIENT_EVIDENCE, buildDefaultEvidenceRegistry, classifyRoleEvidence, countQualifyingCandidates, createEvidencePolicy, describeEvidenceRow, readOpenRouterCacheOnly, summarizeEvidence
} from './default-evidence.js';
import { withAptitudeEvidence } from '../intelligence/role-aptitude-evidence.js';
import { readUserAgentNames } from './claude-hooks.js';
import { responsibilityLaunchState } from './responsibility-launch.js';
import { LAUNCH_REASON, NATIVE_AGENT_FOR_SEAT, mapSeatsToNativeAgents, nativeAgentCoverage, readInstalledAgents, resolveSeatLaunch } from './native-agent-map.js';

export { NATIVE_AGENT_FOR_SEAT, mapSeatsToNativeAgents };
import { PREFLIGHT_PROVIDERS, VALIDITY } from './preflight.js';
import { accessExclusionReason } from './project-router.js';
import { officialApprovalAdmission } from './official-team-approval.js';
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

/**
 * Unit A (S15): the real cause of an unseated role when access is usable, from the shared selector's own verdict (explainUnseatedRoles)
 * and the gates applied before it. Three causes are kept apart: no candidate is available (`billing_blocked`, `generation_superseded`,
 * `access_unverified`, `role_class`, `context_minimum`: the gate that removed most of the role's candidates), evidence is missing
 * (`unmeasured`, `evidence_insufficient`), or independence cannot be satisfied (`reviewer_independence`). `model_cap` names a role the
 * two-roles cap left empty; `no_candidate` remains only when the selector gives no other cause.
 */
const GATE_ORDER = ['generation_superseded', 'billing_blocked', 'access_unverified', 'role_class', 'context_minimum'];
const GATE_DETAIL = Object.freeze({
  generation_superseded: 'every candidate of this role is a superseded generation excluded from ordinary selection',
  billing_blocked: 'every candidate of this role is blocked by the billing gate',
  access_unverified: 'model access is not verified for any remaining candidate of this role',
  role_class: 'no remaining candidate belongs to the class this role admits',
  context_minimum: 'no remaining candidate meets the context minimum of this role'
});
function explainedUnavailable(row, cause, { role, billing, superseded, accessExcluded }) {
  if (row.reason !== 'no_candidate') return row;
  const extra = [...billing, ...superseded, ...accessExcluded];
  if (!cause || cause.code === 'no_candidate_available') {
    const gates = cause?.gates ?? {};
    const counts = {
      generation_superseded: new Set([...superseded.map((entry) => `${entry.provider}::${entry.modelId}`), ...(gates.generation ?? [])]).size,
      billing_blocked: billing.length, access_unverified: accessExcluded.length + (gates.access?.length ?? 0),
      role_class: gates.roleClass?.length ?? 0, context_minimum: gates.contextMinimum?.length ?? 0
    };
    const code = GATE_ORDER.filter((gate) => counts[gate] > 0).sort((a, b) => counts[b] - counts[a] || GATE_ORDER.indexOf(a) - GATE_ORDER.indexOf(b))[0];
    if (!code) return row;
    return { ...row, reason: code, detail: `${GATE_DETAIL[code]} (no candidate available)`, causes: [...row.causes, ...extra] };
  }
  if (cause.code === 'unmeasured' || cause.code === 'evidence_insufficient') {
    const missing = cause.unmeasuredCapabilities.length ? cause.unmeasuredCapabilities : cause.requiredCapabilities;
    const detail = cause.code === 'unmeasured'
      ? `no available candidate measures ${missing.join(', ')} (required by ${role}): evidence is missing, not access or independence`
      : `no available candidate forms a comparable evaluation of ${cause.requiredCapabilities.join(', ')} (required by ${role})${cause.unmeasuredCapabilities.length ? `; unmeasured: ${cause.unmeasuredCapabilities.join(', ')}` : ''}: evidence is insufficient, not access or independence`;
    return { ...row, reason: cause.code, detail, unmeasuredCapabilities: [...cause.unmeasuredCapabilities], causes: [...row.causes, ...extra] };
  }
  if (cause.code === 'reviewer_independence') {
    const others = cause.otherProviderCandidates ?? [];
    // The access state of the other providers, when it is why none of them holds an evidence candidate.
    const otherAccess = [...new Set(row.causes.filter((entry) => !cause.builderProviders.includes(entry.provider)).map((entry) => `${entry.provider}: ${entry.code}`))];
    return { ...row, reason: 'reviewer_independence', builderProviders: [...cause.builderProviders],
      detail: `no provider other than the Builder's (${cause.builderProviders.join(', ') || 'none seated'}) has a qualifying candidate`
        + (others.length ? `: ${others.join(', ')} miss the role floor` : `: no evidence candidate is on another provider${otherAccess.length ? ` (${otherAccess.join('; ')})` : ''}`)
        + (cause.reason?.includes('acceptance of the mandatory review stays pending') ? '; no different model of the Builder\'s provider clears the role floor either: acceptance of the mandatory review stays pending' : ''),
      causes: [...row.causes, ...extra] };
  }
  if (cause.code === 'model_cap') return { ...row, reason: 'model_cap', detail: 'every qualifying candidate already holds the two roles its physical model allows', causes: [...row.causes, ...extra] };
  return { ...row, detail: cause.reason ?? row.detail, causes: [...row.causes, ...extra] };
}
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
function summarizeLaunch(recommended, conditional, provisional) {
  const seats = [...recommended, ...conditional, ...provisional];
  const count = (list) => ({ seats: list.length, launchable: list.filter((seat) => seat.launch.launchable).length });
  const notLaunchable = seats.filter((seat) => !seat.launch.launchable).map((seat) => ({
    role: seat.role, provider: seat.provider, modelId: seat.modelId, tier: recommended.includes(seat) ? 'recommended' : conditional.includes(seat) ? 'conditional' : 'provisional',
    reasonCode: seat.launch.reasonCode, reason: seat.launch.reason }));
  const advice = [];
  if (notLaunchable.some((entry) => REGISTER_REASONS.has(entry.reasonCode))) {
    advice.push('To register launch agents, install the kit with `kairo setup` or `kairo team roles sync` (advice only: not run by this command).');
  }
  if (notLaunchable.some((entry) => MODEL_REASONS.has(entry.reasonCode))) {
    advice.push('An installed agent that pins another model, or none, is reported and never repaired: this command changes neither the seat model nor any agent file.');
  }
  return { seats: seats.length, launchable: seats.filter((seat) => seat.launch.launchable).length, recommended: count(recommended), conditional: count(conditional), provisional: count(provisional), notLaunchable, advice };
}

/**
 * One row per official seat (G1, C4), in registry order: the seat the shared formation produced with its existing tier (recommended or
 * provisional, never promoted here), or `available: false` with the unavailable reason. Each row names the native agent of its seated
 * provider, or `no_native_agent` (`no_seat` when the role has no seat), and the static coverage of both providers (nativeAgentCoverage).
 */
function officialSeats(roles, recommended, conditional, provisional, unavailable, { candidates = [], roleView = () => ({}), configurationOf = () => null, alternativesOf = () => ({ alternatives: [], blockedSubstitutions: [] }),
  provenanceOf = () => [] } = {}) {
  const coverage = new Map(nativeAgentCoverage({ roles }).map((row) => [row.role, row.providers]));
  return roles.map((role) => {
    const providers = coverage.get(role);
    const view = roleView(role);
    const held = recommended.find((seat) => seat.role === role) ?? conditional.find((seat) => seat.role === role) ?? provisional.find((seat) => seat.role === role) ?? null;
    if (!held) {
      const gap = unavailable.find((row) => row.role === role);
      return { role, available: false, tier: 'unavailable', provider: null, modelId: null, reasonCode: gap?.reason ?? 'no_candidate',
        reason: gap ? `${gap.reason}: ${gap.detail}` : 'no_candidate: no accessible candidate clears this role',
        nativeAgent: { agent: null, reasonCode: LAUNCH_REASON.NO_SEAT, reason: `${LAUNCH_REASON.NO_SEAT}: the role has no eligible candidate` },
        nativeAgentCoverage: providers, ...view, contextMinimum: view.contextMinimum ?? null, authorized: false };
    }
    // M2 S1: the agent the route hands the launch hook is the agent of the seat's own launch verdict (a role-named agent, the kairo-claude transport or the
    // kairo-codex bridge), so the route and the hook admit the same launch. A seat whose verdict is not launchable keeps the static mapping (or its reason).
    const mapped = providers?.[held.provider] ?? { nativeAgent: null, reasonCode: LAUNCH_REASON.NO_NATIVE_AGENT, reason: `${LAUNCH_REASON.NO_NATIVE_AGENT}: no existing native agent maps to ${role} on ${held.provider}` };
    const native = held.launch?.launchable === true && held.launch.agent ? { nativeAgent: held.launch.agent, reasonCode: null, reason: null } : mapped;
    const candidate = candidates.find((row) => row.provider === held.provider && row.modelId === held.modelId) ?? null;
    const measured = (candidate?.configurations ?? []).filter((row) => row.label === 'measured').map((row) => row.configurationKey);
    // L8, two levels. Physical: the shared selector's orientative ranking of the physical model with every attached signal (its tier is the
    // section the existing evidence rules put the seat in). Configuration: the seated adapter::model::effort, with the effort the route would
    // use; the seat qualifies only on that configuration's own evidence, never on a signal measured at another effort.
    const physicalTier = recommended.includes(held) ? 'recommended' : conditional.includes(held) ? 'conditional' : 'provisional';
    const configuration = configurationOf(role, held.provider, held.modelId)
      ?? { configurationKey: configurationKey({ adapterId: held.provider, modelId: held.modelId }), effort: null, effortSource: null, effortReason: null, evidence: null, tier: 'provisional' };
    const tier = physicalTier;
    const provisionalReason = tier === 'provisional'
      ? { level: 'physical', code: held.withheldCode ?? held.source ?? 'provisional', reason: held.reason ?? null } : null;
    // T12: alternatives compatible with the whole composition, each with its own two levels; rejected substitutions with their cause.
    const { alternatives, blockedSubstitutions } = alternativesOf(role, held);
    return { role, available: true, tier, physicalTier, provider: held.provider, modelId: held.modelId, rankPosition: held.rankPosition ?? null,
      displayName: held.displayName, reason: held.reason ?? null, routable: tier === 'recommended' && held.routable === true, confidence: held.confidence ?? held.evidence?.confidence ?? null,
      physicalRanking: { tier: physicalTier, basis: 'shared selector ranking of the physical model with every attached signal (orientative)', evidenceTier: held.evidence?.tier ?? null,
        confidence: held.confidence ?? held.evidence?.confidence ?? null },
      // Slice 11: the configurations whose signals the physical ranking used stay listed; the seat's own configuration is `configuration`.
      physicalKey: `${held.provider}::${held.modelId}`, configurationKey: configuration.configurationKey, configuration, configurationConfidence: configuration.tier, provisionalReason, measuredConfigurations: measured,
      dimensions: candidate?.dimensions ?? null, labels: candidate?.labels ?? [], ...view,
      contextMinimum: view.contextMinimum ? { ...view.contextMinimum, gate: contextWindowGate({ minimum: view.contextMinimum.minimum, contextWindow: candidate?.contextWindow?.value ?? null }) } : null,
      evidence: held.evidence ?? null, provenance: provenanceOf(role, held.provider, held.modelId, view.roleEvidence?.required ?? []),
      nativeAgent: { agent: native.nativeAgent, reasonCode: native.reasonCode, reason: native.reason },
      nativeAgentCoverage: providers, launch: held.launch, alternatives, blockedSubstitutions, authorized: false };
  });
}

// ---------- slice 8 and slice 11 minimum: candidate dimensions, configurations and labels (read view, no weight) ----------

const ANTHROPIC_PUBLISHED_SOURCE = 'anthropic published pages (stored)';
const CODEX_DECLARED_SOURCE = 'codex app-server model/list (stored)';
const EFFORT_NAME = /^[a-z][a-z0-9_-]{0,31}$/;
const EFFORT_WORDS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
const effortList = (value) => (Array.isArray(value) ? [...new Set(value.filter((effort) => typeof effort === 'string' && EFFORT_NAME.test(effort)))] : []);
const positiveCount = (value) => { const number = typeof value === 'string' ? Number(value) : value; return Number.isSafeInteger(number) && number > 0 ? number : null; };

/**
 * What the stored provider sources declare per model (`adapter::modelId`): listed efforts, default effort and context window, and
 * whether the Anthropic published pages were read at all (so an unlisted Claude model reads published false, not unknown).
 * A published undated alias declares what its dated snapshot declares (`aliasOf` names the snapshot), through the one published alias
 * map (aliasEquivalenceFromPublished), so every reader (candidates, seat configurations, Master, approval scope) sees the same limits.
 */
function declaredModels(publishedModels) {
  const index = new Map();
  const anthropicEntries = Array.isArray(publishedModels?.anthropic?.entries) ? publishedModels.anthropic.entries : null;
  for (const row of anthropicEntries ?? []) {
    if (typeof row?.id !== 'string' || !row.id) continue;
    index.set(`claude::${row.id}`, { source: ANTHROPIC_PUBLISHED_SOURCE, published: true, efforts: effortList(row.efforts),
      defaultEffort: EFFORT_NAME.test(row.defaultEffort ?? '') ? row.defaultEffort : null, contextWindow: positiveCount(row.contextWindow), lifecycleState: row.lifecycleState ?? null });
  }
  for (const { alias, snapshot } of aliasEquivalenceFromPublished(publishedModels?.anthropic)?.pairs ?? []) {
    const declared = index.get(`claude::${snapshot}`);
    if (declared && !index.has(`claude::${alias}`)) index.set(`claude::${alias}`, { ...declared, aliasOf: snapshot });
  }
  for (const row of publishedModels?.codexRows ?? []) {
    if (typeof row?.id !== 'string' || !row.id) continue;
    index.set(`codex::${row.id}`, { source: CODEX_DECLARED_SOURCE, published: null, efforts: effortList(row.supportedReasoningEfforts),
      defaultEffort: EFFORT_NAME.test(row.defaultReasoningEffort ?? '') ? row.defaultReasoningEffort : null, contextWindow: positiveCount(row.contextWindow) });
  }
  return { index, anthropicRead: anthropicEntries !== null };
}

/**
 * The effort one evidence row measured, from structured data only: an AA effort-variant tag, the effort the Terminal-Bench ingester
 * records (`<agent>, effort <effort>.`), or the LMArena alias resolution. `effort: null` means the source names no effort (the
 * effort-unspecified configuration); `outside` names a variant that is not an effort, kept apart instead of attached anywhere.
 */
function effortOfRow(row) {
  if (row.source === 'tbench-leaderboard') {
    const match = /effort ([a-z][a-z0-9_-]*)\./.exec(String(row.modelConfig ?? ''));
    return { effort: match ? match[1] : null };
  }
  if (row.source === 'artificial-analysis-free' && typeof row.modelConfig === 'string' && row.modelConfig) {
    const variant = classifyEffortVariant({ variant: row.modelConfig });
    if (EFFORT_WORDS.has(variant)) return { effort: variant };
    return variant ? { effort: null, outside: `variant_not_an_effort:${variant}` } : { effort: null };
  }
  return { effort: null };
}

// ---------- C7: per-source provenance and confidence (read view, no weight) ----------

/** The measurement text of one signal: the source's declaration (measuresOf), or a label saying none is declared (never invented). */
const describedMeasure = (source, metric) => measuresOf(source, metric) ?? `not described: ${source} declares no measurement text for ${metric}`;

/**
 * When each source was obtained (C7). `fetched`: Kairo fetched the source at `fetchedAt` (Artificial Analysis, OpenRouter, LMArena
 * caches). `retrieved`: a shipped independent snapshot records the date its curator retrieved it. `vendor_published`: a shipped vendor
 * snapshot records only the vendor's publication date, so `fetchedAt` is null and `asOf` names that date. `unknown` otherwise. `asOf`
 * is the date the row itself carries, kept apart from the fetch date.
 */
function sourceDating({ capability = null, openRouter = null, lmarenaFetchedAt = null, officialSnapshots = OFFICIAL_BENCHMARK_SNAPSHOTS,
  independentSnapshots = INDEPENDENT_BENCHMARK_SNAPSHOTS } = {}) {
  const retrieved = new Map();
  for (const snapshot of independentSnapshots ?? []) {
    if (snapshot?.source && typeof snapshot.retrieved === 'string' && !(retrieved.get(snapshot.source) > snapshot.retrieved)) retrieved.set(snapshot.source, snapshot.retrieved);
  }
  const vendor = new Set((officialSnapshots ?? []).map((snapshot) => snapshot?.source).filter(Boolean));
  const fetched = (at) => (at ? { fetchedAt: at, dateBasis: 'fetched' } : { fetchedAt: null, dateBasis: 'unknown' });
  return (source, rowDate = null) => {
    const id = evidenceSourceRecord(source)?.id ?? source;
    const asOf = typeof rowDate === 'string' && rowDate ? { asOf: rowDate } : {};
    if (id === 'artificial-analysis-free') return fetched(capability?.fetchedAt ?? null);
    if (id === 'openrouter-benchmarks') return fetched(openRouter?.fetchedAt ?? null);
    if (id === LMARENA_SOURCE_ID) return fetched(lmarenaFetchedAt);
    if (retrieved.has(source)) return { fetchedAt: retrieved.get(source), dateBasis: 'retrieved', ...asOf };
    if (vendor.has(source)) return { fetchedAt: null, dateBasis: 'vendor_published', ...asOf };
    return { fetchedAt: null, dateBasis: 'unknown', ...asOf };
  };
}

const UNRATED_NO_CAPABILITY = 'the source measures no capability a role uses, so the evidence policy gives it no confidence';
const LMARENA_UNRATED = 'LMArena is shown with no weight (D2): no capability-scoring alias reads it, so the evidence policy gives it no confidence';

/**
 * The confidence of a set of rows for some capabilities: the existing evidence policy (classifyRoleEvidence) read on those rows alone,
 * one level per capability it covers. No new formula: a source the policy covers nothing for is `unrated`, with the policy's reason.
 */
function policyConfidence(rows, capabilities, unratedReason = UNRATED_NO_CAPABILITY) {
  if (!rows.length || !capabilities.length) return { status: 'unrated', byCapability: {}, reason: unratedReason };
  const verdict = classifyRoleEvidence({ capabilities, rows });
  const byCapability = Object.fromEntries(Object.entries(verdict.capabilities).filter(([, slot]) => slot.covered).map(([capability, slot]) => [capability, slot.confidence]));
  return Object.keys(byCapability).length
    ? { status: 'rated', byCapability, basis: 'evidence policy (classifyRoleEvidence) on these rows alone' }
    : { status: 'unrated', byCapability: {}, reason: verdict.reason };
}

const measuredCapabilities = (rows) => [...new Set(rows.map((row) => describeEvidenceRow(row)?.capability).filter(Boolean))].sort();

/**
 * Per evidence source of one model (C7): what it measures (per metric it supplied), when it was obtained, the configurations its rows
 * measured (exact provenance per configuration, L8), the capabilities it covers and its confidence. With `required` (a seat), coverage
 * is read against the role's required capabilities and the confidence is the policy on the source's rows for that role.
 */
function sourceProvenance({ adapterId, modelId, rows, lmarena = [], dating, required = null }) {
  const bySource = new Map();
  for (const row of rows) bySource.set(row.source, [...(bySource.get(row.source) ?? []), row]);
  const entries = [...bySource].map(([source, own]) => {
    const record = evidenceSourceRecord(source);
    const measures = Object.fromEntries([...new Set(own.map((row) => row.metric))].map((metric) => [metric, describedMeasure(source, metric)]));
    const dates = own.map((row) => row.date).filter((date) => typeof date === 'string' && date).sort();
    const placed = own.map(effortOfRow);
    const configurations = [...new Set(placed.filter((entry) => !entry.outside).map((entry) => configurationKey({ adapterId, modelId, effort: entry.effort })))];
    const variantsNotAnEffort = [...new Set(placed.map((entry) => entry.outside).filter(Boolean))];
    const measured = measuredCapabilities(own);
    const coverage = required
      ? { required: [...required], covered: required.filter((capability) => measured.includes(capability)), missing: required.filter((capability) => !measured.includes(capability)) }
      : { capabilities: measured };
    return { source, authority: record?.authority ?? null, measures, ...dating(source, dates.at(-1) ?? null), configurations,
      ...(variantsNotAnEffort.length ? { variantsNotAnEffort } : {}), coverage, confidence: policyConfidence(own, required ?? measured) };
  });
  if (lmarena.length) {
    entries.push({ source: LMARENA_SOURCE_ID, authority: evidenceSourceRecord(LMARENA_SOURCE_ID)?.authority ?? null, weight: null,
      measures: Object.fromEntries([...new Set(lmarena.map((row) => `lmarena:${row.signal}`))].map((metric) => [metric, describedMeasure(LMARENA_SOURCE_ID, metric)])),
      ...dating(LMARENA_SOURCE_ID), configurations: [...new Set(lmarena.map((row) => row.configurationKey))],
      coverage: required ? { required: [...required], covered: [], missing: [...required] } : { capabilities: [] },
      confidence: { status: 'unrated', byCapability: {}, reason: LMARENA_UNRATED } });
  }
  return entries;
}

/**
 * One candidate's configurations (slice 11): the effort-unspecified configuration plus one per listed effort, none unlisted. A signal
 * attaches only to the configuration it measured; a configuration no signal measured is `unmeasured` (never interpolated). Signals
 * of an effort the model does not list stay visible in `signalsOutsideListedEfforts`. The cost signal is the configuration's own AA
 * API list price: information only, never a subscription consumption.
 */
function candidateConfigurations({ adapterId, modelId, efforts, rows, lmarena, dating = sourceDating() }) {
  const listed = efforts.length ? modelConfigurations({ adapterId, modelId, supportedEfforts: efforts }) : [];
  const keys = [configurationKey({ adapterId, modelId }), ...listed.map((row) => row.configurationKey)];
  const byKey = new Map(keys.map((key) => [key, []]));
  const outside = [];
  const place = (signal, effort, outsideReason = null) => {
    if (outsideReason) { outside.push({ ...signal, effort, reason: outsideReason }); return; }
    const key = configurationKey({ adapterId, modelId, effort });
    if (byKey.has(key)) byKey.get(key).push({ ...signal, effort });
    else outside.push({ ...signal, effort, reason: 'effort_not_listed' });
  };
  // C7: each signal keeps its own provenance (what it measures, when its source was fetched, the capability it covers).
  const provenanceOf = (source, metric, capability, date) => ({ measures: describedMeasure(source, metric), ...dating(source, date), coverage: capability ? [capability] : [] });
  for (const row of rows) {
    const { effort, outside: reason } = effortOfRow(row);
    const capability = describeEvidenceRow(row)?.capability ?? null;
    place({ source: row.source, metric: row.metric, value: row.value, capability, ...provenanceOf(row.source, row.metric, capability, row.date ?? null) }, effort, reason ?? null);
  }
  for (const row of lmarena) {
    place({ source: LMARENA_SOURCE_ID, metric: `lmarena:${row.signal}`, value: row.rating, capability: null, weight: null,
      ...provenanceOf(LMARENA_SOURCE_ID, `lmarena:${row.signal}`, null, null) }, row.effort ?? null);
  }
  const priceOf = (signals, metric) => signals.find((signal) => signal.source === 'artificial-analysis-free' && signal.metric === metric)?.value ?? null;
  return {
    configurations: keys.map((key) => {
      const signals = byKey.get(key);
      const input = priceOf(signals, 'priceInputPerMTok');
      const output = priceOf(signals, 'priceOutputPerMTok');
      return { configurationKey: key, effort: key.split('::')[2] ?? null, label: signals.length ? 'measured' : 'unmeasured', signals,
        costSignal: input == null && output == null ? null : { ...AA_FIELD_MEASURES.priceInputPerMTok, inputPerMTok: input, outputPerMTok: output } };
    }),
    signalsOutsideListedEfforts: outside
  };
}

/**
 * The evidence of one seated configuration (L8): the same evidence policy as the physical tier (classifyRoleEvidence: independent,
 * role-relevant, de-duplicated by benchmark), read on the rows measured at exactly this configuration. A row measured at another effort,
 * or with the effort unspecified when an effort is named, is never counted (no transfer between efforts); a row whose variant is not an
 * effort is never counted.
 * @param {{adapterId: string, modelId: string, effort?: string|null, capabilities: object, rows?: object[]}} input
 * @returns {{configurationKey: string, effort: string|null, status: 'qualified'|'insufficient', signals: number, measuredCapabilities: string[], missingCapabilities: string[], confidence: string|null, reason: string}}
 */
export function seatConfigurationEvidence({ adapterId, modelId, effort = null, capabilities, rows = [] }) {
  const own = (rows ?? []).filter((row) => { const placed = effortOfRow(row); return !placed.outside && (placed.effort ?? null) === (effort ?? null); });
  const verdict = classifyRoleEvidence({ capabilities, rows: own });
  const recommended = verdict.tier === 'recommended';
  return { configurationKey: configurationKey({ adapterId, modelId, effort }), effort: effort ?? null, status: recommended ? 'qualified' : 'insufficient', signals: own.length,
    measuredCapabilities: Object.entries(verdict.capabilities).filter(([, slot]) => slot.covered).map(([capability]) => capability),
    missingCapabilities: [...verdict.missing], confidence: verdict.confidence ?? null, reason: verdict.reason };
}

/** The candidate rows of the preset: every discovered model with its four dimensions, configurations, context window and labels. */
function buildCandidates({ access, quota, declared, registry, models, excluded, lmarena, dating = sourceDating() }) {
  const rows = [];
  for (const provider of access) {
    const quotaRow = quota.find((row) => row.providerId === provider.providerId);
    for (const model of provider.models) {
      const key = `${provider.providerId}::${model.modelId}`;
      const known = declared.index.get(key) ?? null;
      const published = provider.providerId === 'claude'
        ? (declared.anthropicRead ? { state: known?.published === true, sources: known ? [ANTHROPIC_PUBLISHED_SOURCE] : [], reason: known ? null : 'the stored Anthropic published pages do not list this model', lifecycleState: known?.lifecycleState ?? null }
          : { state: null, sources: [], reason: 'no stored Anthropic published pages (run kairo team catalog --refresh)' })
        : { state: null, sources: [], reason: `no published source is read for ${provider.providerId} models; the model list is the account discovery` };
      const entitled = { state: model.available ? true : model.status === 'denied' ? false : null, status: model.status ?? null, validity: model.validity ?? null,
        reason: model.available ? null : model.status === 'denied' ? 'model access was denied' : `access evidence is ${model.validity ?? 'unknown'} (${model.status ?? 'no status'})` };
      const row = models.find((entry) => entry.adapterId === provider.providerId && entry.modelId === model.modelId) ?? { adapterId: provider.providerId, modelId: model.modelId };
      const billing = catalogRowBillingGate(row);
      const generation = excluded.find((entry) => entry.gate === 'generation' && entry.provider === provider.providerId && entry.modelId === model.modelId && entry.roles.length);
      // B3.1a: every superseded row is blocked; justified_legacy only recommends an exception and is reported in the detail.
      const generationBlocked = Boolean(generation);
      const gates = {
        access: model.available ? { ok: true } : { ok: false, code: model.status === 'denied' ? 'not_entitled' : 'entitlement_unverified', detail: entitled.reason },
        identity: provider.identityChecked ? { ok: true } : { ok: null },
        quota: quotaRow?.exhausted ? { ok: false, code: 'quota_exhausted' } : quotaRow?.available ? { ok: true } : { ok: null },
        billing: billing ? { ok: false, code: billing.code, detail: billing.reason } : { ok: true },
        generation: generationBlocked ? { ok: false, code: generation.reason, detail: `${generation.detail}; excluded from ${generation.roles.join(', ')}` } : { ok: true }
      };
      const evidenceRows = registry.getEvidence(`${provider.providerId}:${model.modelId}`) ?? [];
      const arena = (lmarena ?? []).filter((entry) => entry.adapterId === provider.providerId && entry.modelId === model.modelId);
      const { configurations, signalsOutsideListedEfforts } = candidateConfigurations({ adapterId: provider.providerId, modelId: model.modelId,
        efforts: known?.efforts ?? [], rows: evidenceRows, lmarena: arena, dating });
      // C7: per-source provenance and the candidate's own confidence (the evidence policy on every row, per capability measured).
      const provenance = sourceProvenance({ adapterId: provider.providerId, modelId: model.modelId, rows: evidenceRows, lmarena: arena, dating });
      const aaRows = evidenceRows.filter((entry) => entry.source === 'artificial-analysis-free');
      const labels = [...new Set([
        ...(configurations.some((entry) => entry.label === 'unmeasured') ? ['unmeasured'] : []),
        ...(aaRows.length && !aaRows.some((entry) => entry.metric === 'codingIndex') ? ['coding_index_not_provided'] : []),
        ...(!aaRows.length ? ['no_artificial_analysis_row'] : []),
        ...(known?.contextWindow ? [] : ['context_window_unmeasured'])
      ])];
      rows.push({
        provider: provider.providerId, modelId: model.modelId, physicalKey: key,
        dimensions: candidateDimensions({ published, discovered: { state: true, sources: [provider.source].filter(Boolean) }, entitled, gates }),
        efforts: { listed: known?.efforts ?? [], defaultEffort: known?.defaultEffort ?? null, source: known?.efforts?.length ? known.source : null,
          ...(known?.aliasOf ? { aliasOf: known.aliasOf } : {}) },
        contextWindow: { value: known?.contextWindow ?? null, source: known?.contextWindow ? known.source : null, label: known?.contextWindow ? 'declared' : 'unmeasured' },
        configurations, signalsOutsideListedEfforts, labels, provenance, confidence: policyConfidence(evidenceRows, measuredCapabilities(evidenceRows))
      });
    }
  }
  return rows;
}

/** Per role: `evidence_insufficient` when no signal of any candidate measures a required capability (the capability is named). */
function roleEvidenceOf(capabilities, registry, candidates) {
  const measured = new Set();
  for (const candidate of candidates) {
    for (const row of registry.getEvidence(`${candidate.provider}:${candidate.modelId}`) ?? []) {
      const capability = describeEvidenceRow(row)?.capability;
      if (capability) measured.add(capability);
    }
  }
  const required = Array.isArray(capabilities) ? capabilities : capabilities?.required ?? [];
  const unmeasured = required.filter((capability) => !measured.has(capability));
  return { status: unmeasured.length ? 'evidence_insufficient' : 'measured', required: [...required], unmeasuredCapabilities: unmeasured };
}

/** The aptitude label of a role: `no_owned_aptitude` without a probe; with one, the preset reads no aptitude store (`aptitude_not_evaluated`). */
function aptitudeOf(role) {
  const probe = probeForRole(role);
  return probe ? { label: 'aptitude_not_evaluated', probeId: probe.probeId, reason: 'a role probe exists; the default preset reports no per-seat aptitude verdict and runs no probe (the selector still reads the stored role-aptitude evidence)' }
    : { label: 'no_owned_aptitude', probeId: null, reason: 'no aptitude probe exists for this role; measuring one needs inference' };
}

/**
 * The independence level of a review seat against the seated Builders, in the vocabulary the route policy already uses
 * (route-substitution INDEPENDENCE_LEVELS): `preferred` another provider, `alternative` the same provider with a different model
 * (a separate execution, never the Builder's own model), `insufficient` the Builder's own model. Null for an empty seat or no Builder.
 * The Builder's own model is compared by physical identity (`keyOf`, the selector's cap identity): an effort variant or a dated alias of
 * it is the same model, never another one.
 */
function independenceLevelOf(seat, builders, keyOf = (model) => model.modelId) {
  if (!seat?.available || !builders.length) return null;
  if (!builders.some((builder) => builder.provider === seat.provider)) return 'preferred';
  const identity = (held) => keyOf({ adapterId: held.provider, modelId: held.modelId });
  return builders.some((builder) => identity(builder) === identity(seat)) ? 'insufficient' : 'alternative';
}

/**
 * Whether independent review is satisfied: only with a Reviewer seated on a provider other than every seated Builder's (level
 * `preferred`), or on a different model of the Builder's provider (level `alternative`, honestly labelled; it never claims provider-level
 * independence). Another independent-review seat (Security Reviewer, Quality Lead) never stands in for the Reviewer.
 */
function reviewIndependenceOf(seats, roles, keyOf) {
  const builders = seats.filter((seat) => seat.available && currentRegistry()[seat.role]?.builder === true);
  const reviewer = seats.find((seat) => seat.role === 'Reviewer');
  const builderProviders = [...new Set(builders.map((seat) => seat.provider))];
  const level = independenceLevelOf(reviewer, builders, keyOf);
  const reasonCode = !roles.includes('Reviewer') || !reviewer?.available ? 'reviewer_unseated' : !builders.length ? 'builder_unseated'
    : level === 'insufficient' ? 'reviewer_on_builder_provider' : null;
  const reasons = {
    reviewer_unseated: 'no Reviewer is seated: independent review is not satisfied (another review seat never stands in for it); acceptance of the mandatory review stays pending',
    builder_unseated: 'no Builder is seated: independence from the implementation cannot be stated',
    reviewer_on_builder_provider: 'the Reviewer is the Builder\'s own model: not independent'
  };
  return { satisfied: reasonCode === null, reasonCode, reason: reasonCode ? reasons[reasonCode] : null, level,
    ...(level === 'alternative' ? { note: 'same provider, different model, separate execution: alternative independence, not provider-level independence' } : {}),
    builderProvider: builderProviders.length === 1 ? builderProviders[0] : builderProviders.length ? builderProviders : null, reviewerProvider: reviewer?.available ? reviewer.provider : null,
    reviewSeats: seats.filter((seat) => currentRegistry()[seat.role]?.independentReview === true)
      .map((seat) => ({ role: seat.role, provider: seat.provider, independent: seat.available ? independenceLevelOf(seat, builders, keyOf) !== 'insufficient' : null,
        level: independenceLevelOf(seat, builders, keyOf) })) };
}

// ---------- G3 (T13): the Master Orchestrator section, one function for `team default` and `team show` ----------

const MASTER_ROLE = 'Execution Coordinator';
/** The host sessions the Master section always reports, each limited to its own native providers. */
export const MASTER_HOSTS = Object.freeze(['claude-code', 'codex']);
// The Master Orchestrator and the Execution Coordinator are different responsibilities. No Master aptitude is measured, so the
// Execution Coordinator capabilities are only the starting criterion of the advisory, and that limitation is shown.
export const MASTER_CRITERION = Object.freeze({
  capabilitiesOf: MASTER_ROLE,
  status: 'starting_criterion',
  limitation: 'Master aptitude is not measured; the Execution Coordinator capabilities are a starting criterion, not a Master qualification.'
});
const MASTER_APTITUDE = Object.freeze({ status: 'not_measured',
  reason: 'no Master aptitude is measured; ranked with the Execution Coordinator capabilities as the starting criterion, never a Master qualification' });

/** The host session model, shown only when the host identifies it and accredits its provider; otherwise "not accredited". */
export function accreditedSessionModel(host) {
  const model = host?.model;
  const provider = model?.adapterId ?? model?.provider ?? null;
  return host?.id && model && provider && hostRunsSessionOn(host, provider) ? model : 'not accredited';
}

/**
 * The Master recommendation for one host session: the FINAL result of the shared selector (buildAiTeam, with the generation policy
 * when an inventory is given) over the candidates that host runs natively, after the billing gate. Names the model, the effort the
 * route would use (chooseEffort over the declared list, else the provider fallback) and the declared context window.
 */
function masterForHost({ host, pool, eligibility, registry, providerCapacity, generationInventory, declared, evidence }) {
  const candidates = pool.filter((model) => !catalogRowBillingGate(model) && hostRunsSessionOn(host, model.adapterId));
  const team = candidates.length ? buildAiTeam(candidates, eligibility ?? {}, registry ?? null, { [MASTER_ROLE]: ROLE_REGISTRY[MASTER_ROLE].capabilities },
    { providerCapacity, ...(Array.isArray(generationInventory) ? { generationInventory } : {}), alternatives: true }) : [];
  const row = team.find((entry) => entry.role === MASTER_ROLE);
  const model = row?.primary?.available ? row.primary : null;
  const reasonCode = model ? null : evidence?.status === 'unknown' ? 'evidence_unavailable' : 'no_qualified_candidate';
  const reason = model ? 'Suggested coordination fit only; your host session model is unchanged.'
    : reasonCode === 'evidence_unavailable' ? evidence?.note ?? 'Model evaluation data is unavailable, so no suggestion is made.'
      : `No qualified non-frontier coordination model is available on the active host ${host.id}.`;
  if (!model) return { host: host.id, model: null, reasonCode, reason, recommendation: null };
  const known = declared.index.get(`${model.adapterId}::${model.modelId}`) ?? null;
  const supportedEfforts = known?.efforts?.length ? known.efforts : null;
  const picked = chooseEffort({ role: MASTER_ROLE, tier: ROLE_REGISTRY[MASTER_ROLE].tier, provider: model.adapterId, supportedEfforts,
    quotaRemainingPercent: providerCapacity?.[model.adapterId]?.quotaRemainingPercent });
  const effort = picked?.effort ?? null;
  return { host: host.id, model, reasonCode, reason, recommendation: {
    provider: model.adapterId, modelId: model.modelId, displayName: model.displayName ?? null,
    configurationKey: configurationKey({ adapterId: model.adapterId, modelId: model.modelId, effort }), effort,
    effortSource: picked ? allowedEfforts({ provider: model.adapterId, supportedEfforts }).source : null, effortReason: picked?.reason ?? null,
    contextWindow: { value: known?.contextWindow ?? null, source: known?.contextWindow ? known.source : null, label: known?.contextWindow ? 'declared' : 'unmeasured' },
    rankPosition: row.substitutions?.seatRank ?? null, aptitude: MASTER_APTITUDE } };
}

/**
 * The read-only Master Orchestrator section (G3), the one computation `kairo team default` and `kairo team show` both render. The
 * active slot keeps the slice 9 fields (host, model, reasonCode, reason, sessionModel, criterion); `byHost` adds the recommendation of
 * every supported host session (claude-code, codex), each over its own native providers, so an unknown active host (host_unknown)
 * still shows them. Recommended (by Kairo) and the session model stay distinct; the session model is never changed.
 * Pure: it reads nothing and writes nothing. `pool` is the caller's evidence rows (already entitlement-filtered); `publishedModels` the
 * stored provider pages (declared efforts and context windows).
 */
export function masterOrchestratorSection({ pool = [], eligibility = {}, registry = null, providerCapacity = null, generationInventory = null, activeHost = null,
  evidence = null, publishedModels = null } = {}) {
  const declared = declaredModels(publishedModels);
  const inputs = { pool, eligibility, registry, providerCapacity, generationInventory, declared, evidence };
  const byHost = MASTER_HOSTS.map((id) => masterForHost({ ...inputs, host: { id } }));
  const host = activeHost?.id ?? null;
  const active = !host ? { host: null, model: null, reasonCode: 'host_unknown', recommendation: null,
    reason: activeHost?.reason ? `host_unknown: ${activeHost.reason} No provider is assumed and no model is suggested.`
      : 'host_unknown: no active host is bound (run inside Claude Code or Codex, or pass --host); no provider is assumed and no model is suggested.' }
    : byHost.find((entry) => entry.host === host) ?? masterForHost({ ...inputs, host: activeHost });
  const sessionModel = accreditedSessionModel(activeHost);
  return { advisory: true, host, model: active.model, reasonCode: active.reasonCode, reason: active.reason, sessionModel, criterion: MASTER_CRITERION,
    recommendation: active.recommendation,
    recommendedVsSession: { recommended: active.recommendation?.configurationKey ?? null, recommendedBy: 'kairo', session: sessionModel,
      sessionAccredited: sessionModel !== 'not accredited', sessionChanged: false },
    byHost, ...(evidence?.status ? { evidence: { status: evidence.status, age: evidence.age ?? null, note: evidence.note ?? undefined } } : {}) };
}

/** The text lines of the Master section, shared by both commands. */
export function formatMasterSection(master) {
  const session = typeof master.sessionModel === 'string' ? master.sessionModel : master.sessionModel.displayName ?? master.sessionModel.modelId;
  const lines = [
    `Master Orchestrator suggestion (advisory): ${master.model ? `${master.model.displayName ?? master.model.modelId} (${master.model.adapterId})${master.evidence?.note ? ` — ${master.evidence.note}` : ''}` : master.reason}`,
    `Session model: ${session}.`,
    `Starting criterion: ${master.criterion.capabilitiesOf} capabilities; ${master.criterion.limitation}`
  ];
  if (master.recommendedVsSession) {
    lines.push(`Recommended by Kairo: ${master.recommendedVsSession.recommended ?? 'none'}; session model: ${session} (never changed by Kairo).`);
  }
  for (const entry of master.byHost ?? []) {
    const rec = entry.recommendation;
    lines.push(rec ? `Master for ${entry.host}: ${rec.provider}/${rec.modelId} effort ${rec.effort ?? 'unspecified'}${rec.effortSource ? ` (${rec.effortSource === 'model' ? 'model list' : 'provider fallback list'})` : ''}, `
      + `context window ${rec.contextWindow?.value ?? 'unmeasured'}, rank ${rec.rankPosition ?? 'unknown'} for ${MASTER_ROLE}; Master aptitude not measured`
      : `Master for ${entry.host}: none: ${entry.reason}`);
  }
  return lines;
}

/**
 * The alternatives of one seat (T12, slice 13 minimum): the shared selector's substitution check (`substitutions`: each candidate of the
 * role ranking substituted alone into the whole composition), with each admitted candidate's own two levels (physical: the evidence policy
 * on the physical model; configuration: its own seated configuration) and each rejected one's blocking cause. Recomputed on every read.
 */
function seatAlternatives({ role, held, evidencePolicy, capabilities, configurationOf, models }) {
  const substitutions = held.substitutions;
  if (!substitutions) return { alternatives: [], blockedSubstitutions: [] };
  const physicalLevel = (row) => {
    if (row.standard) return { tier: 'provisional', code: 'standard_list_without_aptitude' };
    const model = models.find((entry) => entry.adapterId === row.adapterId && entry.modelId === row.modelId);
    if (model?.evidenceStatus === 'unscored') return { tier: 'provisional', code: 'capability_unscored' };
    const verdict = evidencePolicy({ role, capabilities, adapterId: row.adapterId, modelId: row.modelId });
    return ['recommended', 'conditional'].includes(verdict.tier) ? { tier: verdict.tier, code: null, evidence: verdict } : { tier: 'provisional', code: INSUFFICIENT_EVIDENCE, evidence: verdict };
  };
  const alternatives = substitutions.admitted.map((row) => {
    const physical = physicalLevel(row);
    const configuration = configurationOf(role, row.adapterId, row.modelId);
    const tier = physical.tier;
    const provisionalReason = tier === 'provisional'
      ? { level: 'physical', code: physical.code, reason: PROVISIONAL_REASON[physical.code] ?? physical.code } : null;
    const source = row.standard ? `position ${row.rank} of the standard team list for ${role}` : `rank ${row.rank} in the shared selector ranking of ${role}`;
    return { provider: row.adapterId, modelId: row.modelId, physicalKey: `${row.adapterId}::${row.modelId}`, rankPosition: row.rank, ranking: substitutions.ranking,
      physicalTier: physical.tier, configurationKey: configuration.configurationKey, configuration, configurationConfidence: configuration.tier, tier, provisionalReason,
      reason: `${source}; substituting it for ${held.provider}/${held.modelId} keeps the whole composition valid (at most 2 roles per physical model, `
        + `Builder provider unity, reviewer independence; floor, evidence, class and quota gates passed); ${tier === 'provisional' ? `provisional at the ${provisionalReason.level} level` : `${tier} physical evidence; configuration ${configuration.tier}`}`,
      ...(row.softProviderTarget ? { softProviderTarget: row.softProviderTarget } : {}), evidence: physical.evidence ?? null, routable: false, authorized: false };
  });
  const blockedSubstitutions = substitutions.blocked.map((row) => ({ provider: row.adapterId, modelId: row.modelId, physicalKey: `${row.adapterId}::${row.modelId}`,
    rankPosition: row.rank, cause: row.cause, detail: row.detail }));
  return { alternatives, blockedSubstitutions };
}

/**
 * D2 (2026-12-07): HIGH, MEDIUM and LOW are levels of complexity, demand and depth of the work, never consumption levels or model
 * power classes. Each is mapped onto the selector's existing vocabulary, so the same selector computes the three teams:
 *   high   - the assessment demand level "high" (ASSESSMENT_FLOOR_RAISE.high on the assessment-raised roles, never "critical",
 *            which would force capability weight 1) and risk "high" for the effort policy (chooseEffort) on those raised roles only;
 *   medium - the base floors and the base effort: identical to the preset without a level;
 *   low    - the base floors (the quality floor is never lowered) and the effort one level below the base, never below `low`,
 *            and never lowered for an independent-review role (assumption, recorded with the change).
 */
export const PRESET_LEVELS = Object.freeze(['high', 'medium', 'low']);
export const DEFAULT_PRESET_LEVEL = 'medium';

/** The selector's project demand for a level: the existing assessment-level floor raise on the roles it raises, or null (base floors). */
export function presetLevelDemand(level, roles) {
  const raise = level === 'high' ? ASSESSMENT_FLOOR_RAISE.high : null;
  if (!raise) return null;
  const floors = {};
  const reasons = {};
  for (const role of roles.filter((role) => ASSESSMENT_RAISED_ROLES.includes(role) && !isBuildRole(role) && roleTier(role) === 'demanding')) {
    const base = roleDemandFloor(role);
    floors[role] = Math.min(MAX_ASSESSMENT_FLOOR, Math.round((base + raise) * 100) / 100);
    reasons[role] = `Raised demand floor ${base} to ${floors[role]}: preset level HIGH (assessment demand level high).`;
  }
  return { floors, reasons, assessment: { source: 'preset-level', demandLevel: 'high' } };
}

/**
 * The effort a level applies on top of the effort policy's pick: HIGH raises it through risk only on a role whose floor the level
 * raised (F1, 2026-12-07: every other role keeps the minimum sufficient effort), LOW steps one level down (never below low).
 */
function levelEffort(level, { role, tier, provider, supportedEfforts, quotaRemainingPercent, raised = false }) {
  const picked = chooseEffort({ role, tier, provider, supportedEfforts, quotaRemainingPercent, ...(level === 'high' && raised ? { risk: 'high' } : {}) });
  if (!picked || level !== 'low' || currentRegistry()[role]?.independentReview === true) return picked;
  const { levels } = allowedEfforts({ provider, supportedEfforts });
  const index = levels.indexOf(picked.effort);
  const lowest = Math.max(0, levels.indexOf('low'));
  if (index <= lowest) return picked;
  const effort = levels[index - 1];
  return { effort, reason: `${picked.reason.replace(/\.$/, '')}, preset level LOW lowers it to ${effort}.` };
}

/**
 * The preset from one preflight result (local mode), the cached capability snapshot and the discovered native agents.
 * Pure: it reads nothing and writes nothing. `preflight.providers` outside the operational profile are dropped here.
 */
export function composeDefaultPreset({ preflight, aaModels = [], capability = null, openRouter = null, officialSnapshots, independentSnapshots,
  userAgents = new Set(), installedAgents = new Map(), cwd = null, standardTeam = shippedStandardTeam(), publishedLifecycle = null, publishedModels = null, lmarenaRows = [],
  lmarenaFetchedAt = null, activeHost = null, level = DEFAULT_PRESET_LEVEL, telemetryRecords = [], roleTelemetry = null, ownedEvidenceStore = null,
  routingCapacity = null, roleCatalog = loadProjectRoleCatalog({ projectRoot: null }), approvalRecord = null }) {
  if (!PRESET_LEVELS.includes(level)) throw new Error(`Unknown preset level ${level}: use high, medium or low.`);
  const nowMs = Date.parse(preflight.observedAt);
  const providers = preflight.providers.filter((provider) => PREFLIGHT_PROVIDERS.includes(provider.providerId));
  const access = providers.map(accessRow);
  const quota = providers.map(quotaRow);
  const rowOf = (list, providerId) => list.find((row) => row.providerId === providerId);

  // The team providers are always the whole operational profile (Claude Code and Codex CLI), even when one has no evidence: the shared
  // formation then keeps Reviewer independence in force instead of letting the only provider with evidence review itself.
  // Account-level inputs for the shared formation. Eligibility is false only for evidence that rules a provider out
  // (exhausted account, no model evidence); unknown or expired quota keeps seats formable but never routable.
  // L8: the Anthropic published identities (alias to dated snapshot) ride on the Claude catalog, so scoring and the evidence registry read the
  // same alias map; with no stored published pages both fall back to the documented Claude list relation (marked fallback).
  const publishedAliases = aliasEquivalenceFromPublished(publishedModels?.anthropic);
  const catalogs = access.filter((row) => row.operational).map((row) => ({ adapterId: row.providerId, models: row.models.map((model) => ({ id: model.modelId })),
    ...(row.providerId === 'claude' && publishedAliases ? { aliasEquivalence: publishedAliases } : {}) }));
  const aliasEquivalence = publishedAliases ?? aliasEquivalenceOf(catalogs);
  const eligibility = Object.fromEntries(access.map((row) => {
    const exhausted = rowOf(quota, row.providerId).exhausted;
    return [row.providerId, !row.operational ? { ok: false, cause: 'access_unknown', reason: `${row.providerId} has no persisted model evidence` }
      : exhausted ? { ok: false, cause: 'quota_exhausted', reason: `${row.providerId} account quota is exhausted (persisted evidence)` } : { ok: true }];
  }));
  // A Claude entitlement counts only when the evidence is fresh and allowed; denied stays denied, everything else is unverified.
  const entitlement = { claude: Object.fromEntries((rowOf(access, 'claude')?.models ?? []).map((model) => [model.modelId, {
    status: model.status === 'denied' ? ENTITLEMENT.DENIED : model.available ? ENTITLEMENT.ALLOWED : ENTITLEMENT.UNVERIFIED,
    reason: model.reason, probedAt: model.observedAt }])) };
  // D2: the full quota windows (5h, weekly, reset timing) ride on the capacity, paced by the shared pacing helper, so quotaPressure sees
  // every window and the time left to its reset, not only the lowest remaining percent. quotaRemainingPercent keeps that minimum.
  // Owner precision (2026-12-07): one quota evidence for presets, pacing and routing. `routingCapacity` is the routing reader's
  // capacity (readQuotaViews + trustedCapacity, the trusted observations routing integrates); buildDefaultPreset always supplies it.
  // Without it (a direct pure call) the preflight rows are used as before.
  const freshQuota = quota.filter((row) => row.validity === VALIDITY.FRESH && !row.exhausted && row.windows.length);
  const providerCapacity = routingCapacity ? Object.fromEntries(Object.entries(routingCapacity)
    .filter(([provider]) => PREFLIGHT_PROVIDERS.includes(provider))) : buildProviderCapacity(
    Object.fromEntries(freshQuota.map((row) => [row.providerId, Math.min(...row.windows.map((window) => window.remainingPercent))])),
    Object.fromEntries(freshQuota.map((row) => [row.providerId, { windows: row.windows.map((window) => ({ name: window.kind, remainingPercent: window.remainingPercent,
      resetsAtIso: window.resetsAtIso ?? null, ...(Number.isFinite(window.windowDurationMins) ? { windowDurationMins: window.windowDurationMins } : {}) })) }])), nowMs);
  const scoredAllRaw = scoreAvailableModels(catalogs, aaModels);
  const completeCatalog = buildCompleteCandidateCatalog(catalogs, aaModels, { modelEntitlement: entitlement });
  const { recommendationPool: scoredAll } = buildScoredCandidatePools(scoredAllRaw, completeCatalog);
  const unscoredModels = completeCatalog.filter((candidate) => candidate.evidenceStatus === 'unscored' && !BLOCKED_ENTITLEMENTS.has(candidate.entitlement))
    .map((candidate) => ({ adapterId: candidate.adapterId, modelId: candidate.modelId, displayName: candidate.rawDisplayName, candidateKey: candidate.candidateKey,
      accessMode: candidate.accessMode, lifecycle: candidate.lifecycle, entitlement: candidate.entitlement, entitlementReason: candidate.entitlementReason, warnings: ['capability_unverified'] }));
  // The full capability registry, cache-only: AA, OpenRouter (rows read by the caller), official and independent snapshots. The selector ranks on it
  // exactly as `team` does; the evidence policy reads the same rows to decide recommended versus provisional.
  const registry = buildDefaultEvidenceRegistry({ catalogs, aaModels, aaFetchedAt: capability?.fetchedAt ?? null, openRouter,
    ...(officialSnapshots ? { officialSnapshots } : {}), ...(independentSnapshots ? { independentSnapshots } : {}) });
  // One authority (03A L4): the seat policy plus the statement of the role-aptitude evidence policy; tiers, seats and rankings are the seat policy's own.
  const evidencePolicy = withAptitudeEvidence(createEvidencePolicy({ registry }));
  const declared = declaredModels(publishedModels);
  const args = bootstrapRouteArgs({ role: 'Builder', intelligence: { scoredAll, unscoredModels, eligibility, modelEntitlement: entitlement, providerCapacity, registry },
    teamProviders: [...PREFLIGHT_PROVIDERS], roleCatalog });
  // Slice 11: the declared context window rides on each candidate, so a role that declares a context minimum can apply it.
  args.models = args.models.map((model) => {
    const window = declared.index.get(`${model.adapterId}::${model.modelId}`)?.contextWindow ?? null;
    return window ? { ...model, contextWindow: window } : model;
  });
  const routableModel = (model) => accessExclusionReason(model, args.eligibility, args.modelEntitlement) ?? true;
  // Slice 10: the lineage inventory of this account (every non-denied catalog row), with the stored published lifecycle attached, so the
  // shared selector excludes superseded configurations from ordinary selection (published lifecycle first, catalog lineage second).
  const generationInventory = withPublishedLifecycle(buildGenerationInventory(scoredAllRaw, completeCatalog), publishedLifecycle);
  const levelDemand = presetLevelDemand(level, withRoleCatalog(roleCatalog, () => Object.keys(currentRegistry())));
  const effectiveTelemetry = roleTelemetry ?? presetRoleTelemetry(telemetryRecords, args.models);
  // Policy before seats: with a stored approval, only the candidates its policy admits for a role are seated for it (see officialApprovalAdmission);
  // the preview of a new approval (no record) is unfiltered.
  const candidateAdmission = approvalRecord ? officialApprovalAdmission(approvalRecord, { teamProviders: args.teamProviders }) : null;
  const built = buildDefaultTeamBootstrap({ models: args.models, eligibility: args.eligibility, registry: args.registry, providerCapacity: args.providerCapacity,
    teamProviders: args.teamProviders, roleCatalog: args.roleCatalog, standardTeam, evidencePolicy, routable: routableModel, generationInventory, alternatives: true,
    projectDemand: levelDemand, roleTelemetry: effectiveTelemetry, ownedEvidenceStore, ...(candidateAdmission ? { candidateAdmission } : {}) });
  // T12: the selector's substitution check per seated role (recommended or withheld), kept apart from the section rows.
  const substitutionsOf = new Map([...built.team, ...built.withheld].filter((seat) => seat.substitutions).map((seat) => [seat.role, seat.substitutions]));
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
      confidence: seat.evidence?.confidence ?? null, evidence: seat.evidence ?? null, rankPosition: seat.rankPosition ?? null };
  });
  const conditional = recommended.filter(seat => seat.evidence?.tier === 'conditional');
  for (const seat of conditional) recommended.splice(recommended.indexOf(seat), 1);
  const provisional = built.withheld.map((held) => ({
    role: held.role, provider: held.provider, modelId: held.modelId, displayName: displayName(held.provider, held.modelId),
    source: PROVISIONAL_SOURCE[held.reason] ?? 'unmeasured_capability', reason: PROVISIONAL_REASON[held.reason] ?? held.reason, withheldCode: held.reason,
    ...(held.standard ? { standardListVersion: held.standard.version } : {}), ...(held.evidence ? { evidence: held.evidence } : {}), routable: false, rankPosition: held.rankPosition ?? null }));
  // Launch path per seat, recommended and provisional alike. It never promotes a seat and never authorizes one: operational authorization is a separate step.
  const launchOf = (seat) => resolveSeatLaunch({ seat, strictAgent: roleAgentName(seat.role), installedAgents, userAgents, roleCatalog });
  for (const seat of [...recommended, ...conditional, ...provisional]) Object.assign(seat, { launch: launchOf(seat), authorized: false });
  const seated = new Set([...recommended, ...conditional, ...provisional].map((seat) => seat.role));
  const generationCauses = (role) => built.excluded.filter((entry) => entry.gate === GENERATION_GATE && entry.roles.includes(role))
    .map((entry) => ({ code: entry.reason, provider: entry.provider, modelId: entry.modelId }));
  // Unit A (S15): the shared selector's own cause for each unseated role, from the same inputs as the bootstrap's call (one more run of the
  // same selector; nothing is composed here).
  const selectorCauses = withRoleCatalog(roleCatalog, () => {
    const reaching = args.models.filter((model) => !catalogRowBillingGate(model) && routableModel(model) === true);
    const capabilities = Object.fromEntries(built.roles.map((role) => [role, currentRegistry()[role].capabilities]));
    return reaching.length ? explainUnseatedRoles(reaching, args.eligibility, args.registry, capabilities, { roleCatalog: { registry: currentRegistry() }, providerCapacity: args.providerCapacity,
      standardTeam, ...(args.teamProviders ? { teamProviders: args.teamProviders } : {}), ...(Array.isArray(generationInventory) ? { generationInventory } : {}),
      ...(levelDemand ? { projectDemand: levelDemand } : {}), ...(effectiveTelemetry ? { roleTelemetry: effectiveTelemetry } : {}), ...(ownedEvidenceStore ? { ownedEvidenceStore } : {}),
      ...(candidateAdmission ? { candidateAdmission: (role, model) => candidateAdmission(role, model, evidencePolicy({ role, capabilities: capabilities[role], adapterId: model.adapterId, modelId: model.modelId })?.tier ?? null) } : {}) }) : {};
  });
  const billingCauses = built.excluded.filter((entry) => entry.reason === 'billing_blocked').map((entry) => ({ code: 'billing_blocked', provider: entry.provider, modelId: entry.modelId }));
  const accessExcluded = built.excluded.filter((entry) => entry.reason !== 'billing_blocked' && entry.gate !== GENERATION_GATE)
    .map((entry) => ({ code: 'access_unverified', provider: entry.provider, modelId: entry.modelId, detail: entry.reason }));
  const unavailable = built.roles.filter((role) => !seated.has(role)).map((role) => {
    const row = unavailableSeat(role, access, quota);
    const superseded = generationCauses(role);
    if (row.reason === 'no_candidate') return explainedUnavailable(row, selectorCauses[role], { role, billing: billingCauses, superseded, accessExcluded });
    return superseded.length ? { ...row, causes: [...row.causes, ...superseded] } : row;
  });

  // The launch state of each role comes from the responsibility registry (L2 U3): `state` is launchable, registered, unregistered or not-a-responsibility.
  const knownAgents = new Set([...userAgents, ...installedAgents.keys()]);
  const launchability = built.roles.map((role) => {
    const seat = [...recommended, ...conditional, ...provisional].find((entry) => entry.role === role);
    const { state, agent, launchable, launchAgent, transport, reason } = responsibilityLaunchState({ role, catalog: roleCatalog, known: knownAgents, provider: seat?.provider });
    const launch = seat ? seat.launch : { agent, source: null, launchable: false, modelPinned: false, pinnedModel: null, reasonCode: LAUNCH_REASON.NO_SEAT, reason: `${LAUNCH_REASON.NO_SEAT}: the role has no eligible candidate` };
    return { role, agent, launchable, launchAgent, ...(transport ? { transport } : {}), state, reason, launch };
  });
  const launchSummary = summarizeLaunch(recommended, conditional, provisional);
  const arena = associateLmarenaRows(lmarenaRows ?? [], catalogs).matched;
  // C7: one dating rule for every source (the same snapshots the registry ingested; undefined means the shipped defaults there too).
  const dating = sourceDating({ capability, openRouter, lmarenaFetchedAt, ...(officialSnapshots ? { officialSnapshots } : {}), ...(independentSnapshots ? { independentSnapshots } : {}) });
  const candidates = buildCandidates({ access, quota, declared, registry, models: args.models, excluded: built.excluded, lmarena: arena, dating });
  const roleView = (role) => withRoleCatalog(roleCatalog, () => {
    const minimum = roleContextMinimum(role);
    return { roleEvidence: roleEvidenceOf(roleCapabilities[role], registry, candidates), aptitude: aptitudeOf(role),
      contextMinimum: minimum ? { minimum } : null };
  });
  // L8: the seated configuration of each seat, with the effort the route would use (chooseEffort over the model's declared list, else the
  // provider fallback, under the same quota rule), judged on its own evidence.
  const configurationOf = (role, provider, modelId) => withRoleCatalog(roleCatalog, () => {
    const listed = declared.index.get(`${provider}::${modelId}`)?.efforts ?? [];
    const supportedEfforts = listed.length ? listed : null;
    const picked = levelEffort(level, { role, tier: currentRegistry()[role]?.tier, provider, supportedEfforts, quotaRemainingPercent: providerCapacity[provider]?.quotaRemainingPercent,
      raised: levelDemand?.floors?.[role] != null });
    const evidence = seatConfigurationEvidence({ adapterId: provider, modelId, effort: picked?.effort ?? null, capabilities: roleCapabilities[role],
      rows: registry.getEvidence(`${provider}:${modelId}`) ?? [] });
    const { configurationKey: key, effort, ...rest } = evidence;
    return { configurationKey: key, effort, effortSource: picked ? allowedEfforts({ provider, supportedEfforts }).source : null, effortReason: picked?.reason ?? null,
      evidence: rest, tier: evidence.status === 'qualified' ? 'qualified' : 'provisional' };
  });
  const alternativesOf = (role, held) => withRoleCatalog(roleCatalog, () => seatAlternatives({ role, held: { ...held, substitutions: substitutionsOf.get(role) },
    evidencePolicy, capabilities: roleCapabilities[role], configurationOf, models: args.models }));
  // C7: the seat's per-source provenance, coverage read against the role's required capabilities (every row of the physical model, each
  // source naming the configurations it measured; the seat's own configuration evidence stays in `configuration`).
  const provenanceOf = (role, provider, modelId, required) => sourceProvenance({ adapterId: provider, modelId, rows: registry.getEvidence(`${provider}:${modelId}`) ?? [],
    lmarena: arena.filter((entry) => entry.adapterId === provider && entry.modelId === modelId), dating, required });
  const seats = officialSeats(built.roles, recommended, conditional, provisional, unavailable, { candidates, roleView, configurationOf, alternativesOf, provenanceOf });
  // The independence of every seated review seat against the seated Builders, labelled honestly (`alternative` is never provider-level independence).
  const physicalKeyOf = physicalIdentityKeyOf(args.models);
  withRoleCatalog(roleCatalog, () => {
    const builders = seats.filter((seat) => seat.available && currentRegistry()[seat.role]?.builder === true);
    for (const seat of seats.filter((row) => row.available && currentRegistry()[row.role]?.independentReview === true)) {
      const level = independenceLevelOf(seat, builders, physicalKeyOf);
      if (level) seat.independence = { level, basis: level === 'preferred' ? 'another provider' : level === 'alternative' ? 'same provider, different model' : 'the Builder\'s own model' };
    }
  });
  // G3 (T13): the Master section, the same function `team show` renders, over this preset's routable candidates.
  const suggestedMasterOrchestrator = masterOrchestratorSection({ pool: args.models.filter((model) => routableModel(model) === true), eligibility: args.eligibility,
    registry: args.registry, providerCapacity: args.providerCapacity, generationInventory, activeHost, publishedModels });
  const reviewIndependence = withRoleCatalog(roleCatalog, () => reviewIndependenceOf(seats, built.roles, physicalKeyOf));

  const manifestNow = readDefaultPresetManifest();
  return {
    schema: DEFAULT_PRESET_SCHEMA, action: 'default', ok: preflight.errors.length === 0, scope: 'account',
    presetVersion: `${manifestNow.kairoVersion}+${manifestNow.standardTeamVersion}`, kairoVersion: manifestNow.kairoVersion,
    // D2: the level of the computed team; MEDIUM (the default) adds nothing else, so its output equals the preset without a level.
    ...(level !== DEFAULT_PRESET_LEVEL ? { level: { id: level, demandLevel: levelDemand?.assessment.demandLevel ?? null, floors: levelDemand?.floors ?? {},
      effort: level === 'high' ? 'raised (risk high)' : 'one level lower, never below low, never for independent review' } } : {}),
    standardTeamVersion: standardTeam?.version ?? manifestNow.standardTeamVersion, observedAt: new Date(nowMs).toISOString(),
    // C7: the Artificial Analysis provenance (what each field measures, per-field coverage; a free-tier field such as codingIndex is
    // reported not provided, never imputed) and LMArena's own signal, shown with no numeric weight (D2).
    cwd, capabilityEvidence: { ...(capability ?? {}), ...evidenceSummary, artificialAnalysis: (({ coverage, notProvided, attribution }) => ({ attribution, coverage, notProvided }))(artificialAnalysisProvenance(aaModels)),
      lmarena: { weight: null, matchedRows: arena.length }, aliasEquivalence: aliasEquivalence ?? null },
    seats, reviewIndependence, suggestedMasterOrchestrator, candidates, recommended, conditional, provisional, unavailable, excluded: built.excluded, access, quota, launchability, launchSummary,
    // Candidates the stored approval's policy does not admit for a role: unapplied proposals (never seated); present only when an approval filtered the composition.
    ...(built.proposals ? { proposals: built.proposals } : {}),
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
  return publishedLifecycleIndex(await readPublishedModels({ homeDir }));
}

/**
 * The stored provider pages as read (slices 4, 5): the Anthropic published pages and the Codex model/list rows. Files only: never a
 * fetch, never a spawn. An unreadable store gives null (Anthropic) or no rows (Codex).
 */
export async function readPublishedModels({ homeDir } = {}) {
  let anthropic = null;
  try { anthropic = await readAnthropicDocs({ homeDir }); } catch { anthropic = null; }
  let codexRows = [];
  try { codexRows = (await readStoredCodexCatalog(homeDir)).models ?? []; } catch { codexRows = []; }
  return { anthropic, codexRows };
}

/** The stored LMArena leaderboard, no refresh: never a fetch (readLmarenaLeaderboard without `refresh`). Unreadable gives no rows. */
async function readLmarenaCacheOnly({ homeDir }) {
  try {
    const stored = await readLmarenaLeaderboard({ homeDir });
    return { rows: stored?.rows ?? [], fetchedAt: stored?.fetchedAt ?? null };
  } catch { return { rows: [], fetchedAt: null }; }
}

/**
 * Outcome Learning for the preset (D2): the telemetry records of the recorded Kairo runs, read-only. Any failure means no records.
 */
export async function readPresetRoleTelemetry({ homeDir } = {}) {
  try { return (await listRunRecords(homeDir)).map(kairoRunToTelemetryRecord).filter(Boolean); } catch { return []; }
}

/** The measured per-role volume and cost over the preset's candidates, through the telemetry builder the team service uses, or null. */
function presetRoleTelemetry(records, models) {
  try {
    const built = records?.length ? buildRoleTelemetry(records, models) : null;
    return built && (Object.keys(built.roles ?? {}).length || built.volumes) ? built : null;
  } catch { return null; }
}

/** The owned role-aptitude evidence store (read on open; nothing is recorded here). An unreadable store gives none. */
export async function readPresetOwnedEvidence({ homeDir } = {}) {
  try { return await createPersistentRoleAptitudeEvidenceStore({ homeDir }); } catch { return null; }
}

/**
 * Reads the persisted evidence and composes the preset. `service` is the account-scope conversation service the preflight CLI
 * builds; only its local-mode `preflight` is called. `cwd` is informational. `level` is high, medium (default) or low (D2).
 */
export async function buildDefaultPreset({ service, homeDir, cwd, env = process.env, userHome, readModelIntelligence = readCapabilitySnapshot,
  readOpenRouter = readOpenRouterCacheOnly, readLmarena = readLmarenaCacheOnly, officialSnapshots, independentSnapshots, activeHost = null,
  level = DEFAULT_PRESET_LEVEL, readRoleTelemetry = readPresetRoleTelemetry, readOwnedEvidence = readPresetOwnedEvidence, readUsageSamples = undefined,
  resolveRoot = findLocalProjectRoot, readRoutingCache = readRoutingInputCache, approvalRecord = null } = {}) {
  const preflight = await service.preflight({});
  // The routing quota reader (one usage-sample read per provider, trusted observations only), at the preflight's own time.
  const quotaNow = Date.parse(preflight.observedAt);
  const quotaViews = await readQuotaViews(homeDir, PREFLIGHT_PROVIDERS, quotaNow, readUsageSamples ? { readUsageSamples } : {});
  // The base capacity is the routing-input cache snapshot (what pacing and routing read first, usable for 30 minutes), with the trusted
  // observations integrated over it exactly as routing does. Outside a repository, or with no usable cache, the observations stand alone.
  const cache = await Promise.resolve().then(() => resolveRoot(cwd)).then((root) => readRoutingCache(homeDir, root)).catch(() => null);
  const usableCache = isRoutingQuotaUsable(cache, quotaNow) ? cache : null;
  const routingCapacity = trustedCapacity(usableCache?.providerCapacity ?? {}, quotaViews, { now: quotaNow, generatedAt: usableCache?.generatedAt });
  const snapshot = await readModelIntelligence({ homeDir, env });
  const openRouter = await readOpenRouter({ homeDir, env });
  const agentsDir = join(userHome ?? homedir(), '.claude', 'agents');
  const userAgents = await readUserAgentNames([agentsDir]);
  const installedAgents = await readInstalledAgents(agentsDir);
  const models = Array.isArray(snapshot?.models) ? snapshot.models : [];
  const publishedModels = await readPublishedModels({ homeDir });
  const publishedLifecycle = publishedLifecycleIndex(publishedModels);
  // An injected reader may return the rows alone (no fetch date) or `{ rows, fetchedAt }` like the cache reader.
  const lmarena = await readLmarena({ homeDir });
  const lmarenaRows = Array.isArray(lmarena) ? lmarena : lmarena?.rows ?? [];
  const lmarenaFetchedAt = Array.isArray(lmarena) ? null : lmarena?.fetchedAt ?? null;
  const telemetryRecords = await readRoleTelemetry({ homeDir });
  const ownedEvidenceStore = await readOwnedEvidence({ homeDir });
  return composeDefaultPreset({
    preflight, aaModels: models, userAgents, installedAgents, cwd: await describeCwd(cwd), openRouter, officialSnapshots, independentSnapshots, publishedLifecycle,
    publishedModels, lmarenaRows, lmarenaFetchedAt, activeHost, level, telemetryRecords, ownedEvidenceStore, routingCapacity, approvalRecord,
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

// ---------- the short readable view (`kairo team default`); the full report below stays behind `--details` ----------

const SUMMARY_WIDTH = 96;
const SUMMARY_INDENT = ' '.repeat(13);
const CELL_ORDER = ['design', 'implementation', 'quality', 'delivery'];
const PROVIDER_LABEL = Object.freeze({ claude: 'Claude', codex: 'Codex' });
const providerLabel = (id) => PROVIDER_LABEL[id] ?? (id ? `${id[0].toUpperCase()}${id.slice(1)}` : 'unknown');
const CLAUDE_MODEL = /^claude-(opus|sonnet|haiku)-(\d+)-(\d+)$/;
/** A readable model name: a Claude family id reads family and version (Opus 5.5); every other id is shown as it is. */
const modelLabel = (modelId) => {
  const match = CLAUDE_MODEL.exec(modelId ?? '');
  return match ? `${match[1][0].toUpperCase()}${match[1].slice(1)} ${match[2]}.${match[3]}` : modelId;
};
const UNSEATED_REASON = Object.freeze({
  no_candidate: 'no accessible model clears this role', quota_exhausted: 'provider quota is exhausted', access_denied: 'model access was denied',
  access_expired: 'access information has expired', access_unverified: 'model access is not confirmed', provider_not_operational: 'the provider is not usable',
  generation_superseded: 'only older-generation models are left', billing_blocked: 'the models are blocked by billing', role_class: 'no model of the right kind',
  context_minimum: 'no model has enough context', reviewer_independence: 'no independent reviewer is available', unmeasured: 'not enough measurements yet',
  evidence_insufficient: 'not enough measurements yet', model_cap: 'the available models already hold the maximum roles'
});
const STALE_REASON = Object.freeze({
  composition_policy_changed: 'the team rules changed', safety_constraint_changed: 'the safety limits changed', role_responsibility_changed: 'a role changed',
  new_provider: 'a provider you did not approve joined the team', model_outside_authorized_set: 'a model you did not approve joined the team',
  effort_outside_authorized_limits: 'an effort is outside what you approved', declared_limits_changed: 'a model changed its limits'
});

/**
 * The short cause of an unseated role. A stored approval filters the candidates before the seats are taken (default-team-bootstrap.js); a
 * candidate it refuses for the role is listed in `proposals` with its policy gap. The generic reason of the seat counts gates and can name the
 * generation gate when the approval is the real cause, so a refusal for the role comes first.
 */
function unseatedReason(seat, proposals) {
  const refused = (proposals ?? []).filter((row) => row.policyGaps?.[seat.role]);
  if (refused.length) {
    const names = refused.map((row) => row.modelId);
    const shown = names.length > 3 ? `${names.slice(0, 3).join(', ')} +${names.length - 3} more` : names.join(', ');
    const evidence = refused.every((row) => /^(evidence_insufficient|withheld_)/.test(row.policyGaps[seat.role]));
    return `your approval blocks ${shown} (${evidence ? 'not enough evidence' : 'not in the approved team'})`;
  }
  return UNSEATED_REASON[seat.reasonCode] ?? UNSEATED_REASON.no_candidate;
}

/** Word-wraps `text` after `first`, continuing lines after `rest`, within SUMMARY_WIDTH columns. */
function wrapText(first, rest, text) {
  const lines = [];
  let line = first;
  let empty = true;
  for (const word of text.split(' ')) {
    if (!empty && line.length + 1 + word.length > SUMMARY_WIDTH) { lines.push(line); line = rest + word; }
    else line += (empty ? '' : ' ') + word;
    empty = false;
  }
  lines.push(line);
  return lines;
}

function summaryStatus(approval) {
  if (!approval || approval.state === 'none') return 'Status: not approved · run kairo team default approve';
  if (approval.state === 'valid') {
    const date = approval.approvedAt ? new Date(approval.approvedAt) : null;
    const when = date && !Number.isNaN(date.getTime()) ? `, ${date.toLocaleString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })}` : '';
    return `Status: approved (v${approval.version}${when}) · Kairo is using this team`;
  }
  if (approval.state === 'stale') {
    const events = [...new Set((approval.staleEvents ?? []).map((event) => event.event))];
    const first = STALE_REASON[events[0]] ?? 'the team changed since you approved it';
    return `Status: approval out of date: ${first}${events.length > 1 ? ` (+${events.length - 1} more)` : ''}`;
  }
  return 'Status: approval out of date: the stored approval cannot be trusted';
}

/**
 * The models Kairo considered (access and generation gate passed) and the ones that are not available, grouped by plain reason.
 * Older-generation models (a generation-gate exclusion, with or without roles, and their dated aliases) are not shown at all, and neither is
 * a model with a newer model of its lineage in the catalog, whatever its access (that newer model's access may simply be unverified).
 */
function summaryModels(result) {
  const excluded = result.excluded ?? [];
  const keyOf = (provider, modelId) => `${provider}::${modelId}`;
  const older = excluded.filter((entry) => entry.gate === GENERATION_GATE);
  const billing = excluded.filter((entry) => entry.reason === 'billing_blocked');
  const taken = new Set([...older, ...billing].map((entry) => keyOf(entry.provider, entry.modelId)));
  const considered = [];
  const noAccess = [], expired = [], unconfirmed = [];
  const DATED = /-\d{8}$/;
  for (const provider of result.access ?? []) {
    const names = [];
    const listed = new Set(provider.models.map((model) => model.modelId));
    const lineageRows = provider.models.map((model) => ({ adapterId: provider.providerId, ...(resolveLineage(model.modelId) ?? {}) }));
    for (const [index, model] of provider.models.entries()) {
      if (taken.has(keyOf(provider.providerId, model.modelId))) continue;
      if (hasNewerLineageEntry(lineageRows[index], lineageRows)) continue;
      // A dated snapshot id is an alias of its undated model: it follows the lineage's generation verdict, and is never listed twice.
      if (DATED.test(model.modelId)) {
        const base = model.modelId.replace(DATED, '');
        if (older.some((entry) => keyOf(entry.provider, entry.modelId) === keyOf(provider.providerId, base))) continue;
        if (listed.has(base)) continue;
      }
      if (model.available) names.push(modelLabel(model.modelId));
      else (model.status === 'denied' ? noAccess : model.validity === VALIDITY.EXPIRED ? expired : unconfirmed).push(model.modelId);
    }
    if (names.length) considered.push({ provider: providerLabel(provider.providerId), names });
  }
  const unique = (list) => [...new Set(list)];
  const classes = [['blocked by billing', billing.map((entry) => entry.modelId)], ['no access', noAccess],
    ['access expired', expired], ['access not confirmed', unconfirmed]].map(([label, names]) => [label, unique(names)]).filter(([, names]) => names.length);
  const lines = ['Models'];
  const width = Math.max(0, ...considered.map((row) => row.provider.length)) + 2;
  considered.forEach((row, index) => lines.push(...wrapText(`${index === 0 ? 'Considered   ' : SUMMARY_INDENT}${`${row.provider}:`.padEnd(width)}`, `${SUMMARY_INDENT}${' '.repeat(width)}`, row.names.join(', '))));
  if (!considered.length) lines.push('Considered   none');
  if (classes.length) lines.push('Not available');
  classes.forEach(([label, names]) => lines.push(...wrapText(SUMMARY_INDENT, SUMMARY_INDENT, `${label} (${names.length}): ${names.join(', ')}`)));
  return lines;
}

/**
 * The short, readable view `kairo team default` prints: the proposed team per cell (role, model, provider, effort), its approval status, a
 * warning per role without a model, and the models Kairo considered or left out. It reads the same preset result as the full report and shows
 * no evidence, threshold, TTL, rank or signal. `approval` defaults to `result.approval`; `host` is the active host id when known.
 */
export function formatDefaultTeamSummary(result, { approval = result?.approval ?? null, host = null } = {}) {
  const seats = result.seats ?? [];
  const providers = (result.access ?? []).filter((row) => row.operational).map((row) => providerLabel(row.providerId));
  const seated = [...new Set(seats.filter((seat) => seat.available).map((seat) => providerLabel(seat.provider)))];
  const providerText = (providers.length ? providers : seated).join(', ') || 'none';
  const builderProvider = seats.find((seat) => seat.available && ROLE_REGISTRY[seat.role]?.builder === true)?.provider ?? null;
  const rows = seats.map((seat) => ({ seat, cell: ROLE_REGISTRY[seat.role]?.cell ?? 'other', lead: ROLE_REGISTRY[seat.role]?.cellLead === true,
    model: seat.available ? modelLabel(seat.modelId) : '—', provider: providerLabel(seat.provider), effort: seat.configuration?.effort ?? 'unspecified' }));
  const cells = [...CELL_ORDER, ...new Set(rows.map((row) => row.cell).filter((cell) => !CELL_ORDER.includes(cell)))];
  const seated2 = rows.filter((row) => row.seat.available);
  const widths = { role: Math.max(0, ...rows.map((row) => row.seat.role.length)) + 2, model: Math.max(0, ...rows.map((row) => row.model.length)) + 2,
    provider: Math.max(0, ...seated2.map((row) => row.provider.length)) + 2, effort: Math.max(0, ...seated2.map((row) => row.effort.length)) + 2 };
  const lines = [`Kairo team (proposed for ${host ?? 'this machine'} · providers: ${providerText})`];
  for (const cell of cells) {
    const members = rows.filter((row) => row.cell === cell).sort((a, b) => Number(b.lead) - Number(a.lead));
    if (!members.length) continue;
    lines.push('', `${cell[0].toUpperCase()}${cell.slice(1)}`);
    for (const row of members) {
      const { seat } = row;
      if (!seat.available) { lines.push(`  ${seat.role.padEnd(widths.role)}${'—'.padEnd(widths.model)}no eligible model: ${unseatedReason(seat, result.proposals)}`); continue; }
      const note = seat.independence?.level === 'preferred' && builderProvider && builderProvider !== seat.provider ? `(reviews ${providerLabel(builderProvider)}'s work)` : '';
      lines.push(`  ${seat.role.padEnd(widths.role)}${row.model.padEnd(widths.model)}${row.provider.padEnd(widths.provider)}${note ? row.effort.padEnd(widths.effort) + note : row.effort}`);
    }
  }
  lines.push('', summaryStatus(approval));
  for (const seat of seats.filter((entry) => !entry.available)) lines.push(`Warning: ${seat.role} has no model`);
  lines.push('', ...summaryModels(result), '', 'Approve:  kairo team default approve', 'Details:  kairo team default --details');
  return lines.join('\n');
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
      + `${result.seats.filter((seat) => seat.tier === 'recommended').length} recommended, ${result.seats.filter((seat) => seat.tier === 'conditional').length} conditional, ${result.seats.filter((seat) => seat.tier === 'provisional').length} provisional, `
      + `${result.seats.filter((seat) => !seat.available).length} unavailable`);
    for (const seat of result.seats) {
      const native = seat.nativeAgent?.agent ? `native agent ${seat.nativeAgent.agent}` : seat.nativeAgent?.reasonCode ?? 'no_native_agent';
      lines.push(seat.available ? `  ${seat.role}: ${seat.tier}: ${seat.provider}/${seat.modelId}; ${native}` : `  ${seat.role}: unavailable: ${seat.reason}; ${native}`);
      const labels = [seat.roleEvidence?.status === 'evidence_insufficient' ? `evidence_insufficient (${seat.roleEvidence.unmeasuredCapabilities.join(', ')})` : null,
        seat.aptitude?.label ?? null, ...(seat.labels ?? [])].filter(Boolean);
      if (seat.available) {
        const configuration = seat.configuration ?? {};
        const effortText = configuration.effort ? `effort ${configuration.effort}, ${configuration.effortSource === 'model' ? 'model list' : 'provider fallback list'}` : 'effort unspecified';
        const missing = configuration.evidence?.missingCapabilities ?? [];
        lines.push(`    physical ranking ${seat.physicalTier}; configuration ${seat.configurationKey} (${effortText}): confidence ${seat.configurationConfidence}; evidence ${configuration.evidence?.status ?? 'unknown'}`
          + `${missing.length ? ` (missing ${missing.join(', ')})` : ''}${seat.provisionalReason ? `; provisional: ${seat.provisionalReason.code} (${seat.provisionalReason.level} level)` : ''}`);
        lines.push(`    signals ranked from ${seat.measuredConfigurations?.join(', ') || 'none'}; eligible ${seat.dimensions?.eligible?.status ?? 'unknown'}${labels.length ? `; ${labels.join('; ')}` : ''}`);
        if (Array.isArray(seat.alternatives)) {
          lines.push(`    rank ${seat.rankPosition ?? 'unknown'}; alternatives (compatible with the whole composition): ${seat.alternatives.length
            ? seat.alternatives.map((row) => `${row.provider}/${row.modelId} rank ${row.rankPosition} ${row.tier}${row.provisionalReason ? ` (${row.provisionalReason.code})` : ''}`).join(', ') : 'none'}`);
          if (seat.blockedSubstitutions?.length) lines.push(`    blocked substitutions: ${seat.blockedSubstitutions.map((row) => `${row.provider}/${row.modelId} ${row.cause}`).join(', ')}`);
        }
      }
      else if (labels.length) lines.push(`    ${labels.join('; ')}`);
    }
    if (result.reviewIndependence) {
      lines.push(`independent review: ${result.reviewIndependence.satisfied ? `satisfied (Reviewer on ${result.reviewIndependence.reviewerProvider}, Builder on ${result.reviewIndependence.builderProvider})` : `not satisfied: ${result.reviewIndependence.reason}`}`);
    }
    if (result.suggestedMasterOrchestrator) lines.push(...formatMasterSection(result.suggestedMasterOrchestrator));
    lines.push('');
  }
  lines.push(`recommended by the physical model ranking (orientative: qualifying capability evidence of the model; each seat's qualification is per configuration, above; says nothing about launch permission): ${result.recommended.length}`);
  for (const seat of result.recommended) { lines.push(`${seatLine(seat)}; routable ${seat.routable ? 'yes' : 'no'}; confidence ${seat.confidence ?? 'none'}`); const line = evidenceLine(seat); if (line) lines.push(line); if (seat.launch) lines.push(launchLine(seat)); }
  lines.push('', `provisional by the physical model ranking (standard list, unmeasured or insufficient evidence; never routable): ${result.provisional.length}`);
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
    lines.push('', `Launchable seats: ${summary.launchable} of ${summary.seats} (recommended ${summary.recommended.launchable}/${summary.recommended.seats}, conditional ${summary.conditional.launchable}/${summary.conditional.seats}, provisional ${summary.provisional.launchable}/${summary.provisional.seats}); launchability never changes a tier and grants no authorization.`);
    for (const entry of summary.notLaunchable) lines.push(`  not launchable: ${entry.role} (${entry.tier}) ${entry.provider}/${entry.modelId}: ${entry.reason}`);
    for (const advice of summary.advice) lines.push(`  ${advice}`);
  }
  lines.push('', 'launchability (native launch agent per seat):');
  for (const row of result.launchability) lines.push(`  ${row.role}: ${row.agent}: ${row.launchable ? `launchable${row.launchAgent && row.launchAgent !== row.agent ? ` (through ${row.launchAgent})` : ''}` : `unlaunchable: ${row.reason}`}`);
  lines.push('', `authorization: granted ${result.authorization.granted}; source ${result.authorization.source}; governed launch permitted ${result.authorization.governedLaunchPermitted}`, `  ${result.authorization.reason}`);
  for (const error of result.errors) lines.push(`${error.provider} ${error.code}: ${error.message}`);
  return lines.join('\n');
}
