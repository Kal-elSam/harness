import { mkdir, open, readFile, rmdir, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { launchLedgerPath, readExhaustionMarkers, acknowledgedSeatLaunch, officialProvisionalLaunch, EXEC_SESSION_STATES } from './launch-ledger.js';
import { resolveHomeDir } from '../paths.js';
import { resolveProjectRoot } from '../architect/architect-store.js';
import { writeAtomicText } from '../runtime/write-atomic-json.js';
import { redactText } from '../runtime/run-redact.js';
import { FRONTIER_REFERENCE } from '../intelligence/frontier-reference.js';
import { CODEX_EVIDENCE_REASONS, CODEX_EVIDENCE_STATES, isClassifiedCodexEvidence, isCodexThreadId } from './codex-provider-evidence.js';
import { assessModelIdentity, compareLaunchModel, inferProvider, isClaudeAlias } from './model-identity.js';
import { buildEffectiveLaunch, sanitizeLaunchFacts, SELECTION_MODES, REASSIGNMENT_CODES } from './effective-launch.js';
import { sanitizeRouteSubstitution } from './route-substitution.js';

import { loadProjectRoleCatalog, agentNameToRole } from '../intelligence/role-catalog.js';

import { resolveTaskIdentity, isResolvedTaskIdentity, validExecutionId, bindTaskExecution } from './task-identity.js';
import { readAdmissionContract, declaresAdmission } from './admission-contract.js';
import { MATRIX } from './launch-decision.js';
import { readProjectStrategy } from './project-strategy-store.js';
import { readManualPicks, manualPickForRole } from './manual-picks.js';
import { roleIdsOnRead } from '../intelligence/role-registry.js';
import { isCapabilityAcknowledged } from '../intelligence/role-aptitude-selection.js';

const RETENTION_MS = 8 * 86400000;
const STALE_LOCK_MS = 30000;
const LOCK_WAIT_MS = 200;
const LOCK_STEP_MS = 20;
const text = value => typeof value === 'string' ? redactText(value).slice(0, 500) : null;
export const routingTracePath = (home, root) => join(dirname(launchLedgerPath(home, root)), 'routing-trace.jsonl');

const modelText = value => text(typeof value === 'object' && value !== null ? value.modelId : value);
function quotaSnapshot(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return 'unknown';
  const providers = {};
  for (const [name, provider] of Object.entries(input.providers ?? {})) {
    if (!provider || typeof provider !== 'object') continue;
    providers[text(name)] = { tier: text(provider.tier), windows: Array.isArray(provider.windows) ? provider.windows.filter(w => w != null).map(w => ({ name: text(w.name), remainingPercent: typeof w.remainingPercent === 'number' && Number.isFinite(w.remainingPercent) ? w.remainingPercent : null, resetsAt: text(w.resetsAt) })) : [] };
  }
  return { observedAt: text(input.generatedAt), stale: typeof input.stale === 'boolean' ? input.stale : null, providers, attribution: 'none' };
}

// Construct a new object from explicit fields only: never persist arbitrary input.
// Rebuilt from explicit fields and the fixed vocabulary; nothing here is ever read back for routing, admission or verdicts.
function providerEvidence(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const status = CODEX_EVIDENCE_STATES.includes(input.status) ? input.status : 'none-detected';
  const threadId = isCodexThreadId(input.threadId) ? input.threadId : null, executionId = validExecutionId(input.executionId);
  return {
    provider: 'codex', status, providerVerified: false, rolloutLinked: input.rolloutLinked === true,
    requestedModelId: text(input.requestedModelId), servedModelId: null, modelVerified: false, threadId, executionId, source: 'runtime-rollout',
    reasons: Array.isArray(input.reasons) ? CODEX_EVIDENCE_REASONS.filter(reason => input.reasons.includes(reason)) : [],
  };
}

// ---- T3 (S116): facts about the core-hook decision, persisted as explicit fields. The trace records facts and grants nothing. ----
const DIRECTIVE_PROTOCOL = 'kairo.launch-directive/v1';
const CONTAINMENT_TRACE = Object.freeze(['read-only', 'scratch-only']);
/** The kinds the trace may carry. operational and continuity are launch rows that never count as governed evidence. */
export const TRACE_KINDS = Object.freeze(['valid', 'invalid', 'absent', 'denied', 'caller_selected', 'operational', 'continuity']);
/** Structured coverage code of the known-reviewer snapshot (S115): a launch it could not cover. Never a denial, never protection. */
export const COVERAGE_INCOMPLETE = 'REVIEWER_SNAPSHOT_COVERAGE_INCOMPLETE';
export const COVERAGE_REASONS = Object.freeze(['no_match', 'expired', 'malformed', 'ambiguous_roots', 'cwd_unresolved', 'unreadable', 'invalid_entry', 'issued_in_the_future', 'admission_not_effective']);
/** What the host and the hook did with the directive or without one. */
export const APPLICATION_RESULTS = Object.freeze(['applied', 'denied_by_host', 'refused_invalid', 'transport']);
// The core's own matrix decides the class a directive row belongs to; a payload only names the row.
const ROW_CLASS = Object.freeze({ 'governed-provisional': 'evidence', operational: 'operational', continuity: 'operational', denied: 'legacy', legacy: 'legacy' });
const token = (value, max = 64) => typeof value === 'string' && value.length > 0 && value.length <= max && /^[A-Za-z0-9._:-]+$/.test(value) ? value : null;
const list = (value, allowed) => Array.isArray(value) ? [...new Set(value.filter(item => allowed.includes(item)))].sort() : [];

/**
 * The directive facts of a launch decision. Credit is NEVER read from the payload: it is the core's own matrix cell for the
 * named row, so a forged value cannot raise it. `consistent` says whether the payload's other claims agree with that row.
 */
function directiveFacts(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const rule = typeof input.row === 'string' && Object.hasOwn(MATRIX, input.row) ? MATRIX[input.row] : null;
  const claimedCredit = input.credit && typeof input.credit === 'object' ? input.credit.independence ?? input.credit.selection : input.credit;
  const consistent = Boolean(rule) && input.action === rule.action && input.reasonCode === rule.reasonCode && input.traceClass === rule.trace
    && (claimedCredit === undefined || claimedCredit === null || claimedCredit === rule.credit);
  const activation = input.activation && typeof input.activation === 'object' && !Array.isArray(input.activation)
    ? { state: input.activation.state === 'effective' ? 'effective' : null, protocolVersions: list(input.activation.protocolVersions, [DIRECTIVE_PROTOCOL]), consumers: list(input.activation.consumers, ['hook', 'team-exec', 'service-route']) }
    : null;
  return {
    id: typeof input.id === 'string' && /^[a-f0-9]{8,64}$/.test(input.id) ? input.id : null,
    protocolVersion: input.protocolVersion === DIRECTIVE_PROTOCOL ? DIRECTIVE_PROTOCOL : null,
    row: rule ? input.row : null, action: rule?.action ?? null, reasonCode: rule?.reasonCode ?? null, traceClass: rule?.trace ?? null,
    credit: rule?.credit ?? 'none', consistent,
    // Why a qualification failed when the core names a cause (a fixed word, never free text).
    ...(input.qualificationReason === 'capability_unverified' ? { qualificationReason: 'capability_unverified' } : {}),
    // L1: a P12u that redirects a read-only or scratch-only role to the contained transport (a closed vocabulary, never free text). It is not an
    // acknowledged manual seat, so it never carries the seat labels below.
    ...(CONTAINMENT_TRACE.includes(input.containment) ? { containment: input.containment } : {}),
    // The admission contract's own fact (identity.admissionBound of the directive), kept apart from containment: it says whether the launch is an
    // acknowledged seat. Only a strict true is recorded; a missing or other value says nothing.
    ...(input.admissionBound === true ? { admissionBound: true } : {}),
    attemptId: token(input.attemptId), identityState: ['linked', 'task_unreadable', 'unlinked', 'none'].includes(input.identityState) ? input.identityState : null,
    activation,
  };
}

/** How the launch decision was applied: a fixed vocabulary, the row that decided it, and a bounded reason. A declaration, never proof. */
function applicationFacts(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  return { result: APPLICATION_RESULTS.includes(input.result) ? input.result : null, row: typeof input.row === 'string' && /^(P\d+[ag]?|P12u|X[1-7S])$/.test(input.row) ? input.row : null, reason: text(input.reason) };
}

function coverageFacts(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || input.code !== COVERAGE_INCOMPLETE) return null;
  return { code: COVERAGE_INCOMPLETE, reason: COVERAGE_REASONS.includes(input.reason) ? input.reason : 'unknown' };
}

// Metadata of a failed parent-message lookup of a billing denial (kairo team check-agent `billing.diagnostic`) plus the hook's own facts about what it passed.
// Every key is required and validated to its type, so no path, id, content or free text can enter: a count, a number, a boolean, an ISO date, an enum value or
// a short hex digest, each or null where the core did not observe it. Anything that does not validate drops the whole field.
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const nullable = check => value => value === null || check(value);
const isCount = value => Number.isSafeInteger(value) && value >= 0;
const isBool = value => typeof value === 'boolean';
const isInstant = value => typeof value === 'string' && ISO_INSTANT.test(value) && Number.isFinite(Date.parse(value));
const oneOf = (...values) => value => values.includes(value);
const PARENT_DIAGNOSTIC_FACTS = Object.freeze({
  bytes: nullable(isCount), mtimeMs: nullable(value => Number.isFinite(value) && value >= 0), tailTruncated: nullable(isBool), parsed: nullable(isCount), shaped: nullable(isCount),
  assistant: nullable(isCount), torn: nullable(isCount), lastLineTorn: nullable(isBool), lastRowAt: nullable(isInstant), sessionIdInRows: nullable(oneOf('match', 'mismatch', 'none')),
  toolUseIdRef: value => typeof value === 'string' && /^[0-9a-f]{8}$/.test(value), idMentionedElsewhere: nullable(isBool), checkedAt: isInstant,
  pathSource: oneOf('event', 'engine', 'none'), hasSessionId: isBool, hasTranscriptPath: isBool, hasToolUseId: isBool,
});
function parentDiagnosticFacts(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const facts = {};
  for (const [key, valid] of Object.entries(PARENT_DIAGNOSTIC_FACTS)) {
    if (!valid(input[key])) return null;
    facts[key] = input[key];
  }
  return facts;
}

/**
 * The class of a persisted row for every consumer. operational: distribution and telemetry only, never authorship, review or
 * independence. evidence: a governed-provisional decision of the core's matrix. legacy: a row without a directive, read exactly
 * as before (an old row keeps its old meaning and gains nothing). mixed: contradictory fields, which can never satisfy credit.
 */
export function traceRowClass(row) {
  const operationalKind = row?.routingDecision?.kind === 'operational' || row?.routingDecision?.kind === 'continuity';
  if (row?.routingClass === 'operational') return operationalKind || !row.directive ? 'operational' : 'mixed';
  if (row?.routingClass === 'mixed') return 'mixed';
  if (row?.routingClass === 'evidence') return operationalKind ? 'mixed' : 'evidence';
  return operationalKind ? 'operational' : 'legacy';
}
export const isOperationalTraceRow = row => traceRowClass(row) === 'operational';
/** Credit needs the core's own matrix to say so for this exact row. A legacy row keeps its prior meaning; nothing else is credit. */
export const traceRowDeclaresCredit = row => { const cls = traceRowClass(row); return cls === 'legacy' || (cls === 'evidence' && row.directive?.consistent === true && row.directive?.credit === 'provisional'); };

/** A structured, bounded description of why an append failed. It names no path and no raw error text. */
export function classifyPersistenceFailure(error, surface) {
  const code = typeof error?.code === 'string' ? error.code : null;
  const reason = /busy/i.test(error?.message ?? '') ? 'lock_timeout' : ['EISDIR', 'EACCES', 'EPERM', 'ENOTDIR'].includes(code) ? 'unreadable' : 'io_error';
  return { schema: 'kairo.persistence-failure/v1', surface, reason, code, recorded: false };
}

export function buildRoutingTrace(input, now = Date.now(), taskIdentity, catalog = null, admissionContract = null, exhaustedMarker = null) {
  const decision = input.routingDecision ?? {};
  const effective = input.effectiveLaunch ?? {};
  const selectedProvider = text(input.selectedProvider), selectedModel = text(input.selectedModel);
  const kind = TRACE_KINDS.includes(decision.kind) ? decision.kind : 'absent';
  const denied = kind === 'denied';
  const claim = input.nameClaim === true;
  // Catalog warnings mean the project catalog was unreadable or invalid; do not
  // mistake the loader's built-in fallback for confirmed project governance.
  let governance = null;
  if (catalog && !catalog.warnings.length) {
    // A gentle-ai name claim (S97 OD-U-4) is never governed: nothing authenticated it and nothing was routed.
    governance = claim ? 'observable' : denied ? 'denied' : kind === 'operational' || kind === 'continuity' ? kind : ['exec', 'architect'].includes(input.source) ? 'governed'
      : !agentNameToRole(catalog).byAgent.has(input.agent) ? 'observable'
      : input.override === true ? 'override' : ['invalid', 'absent'].includes(kind) ? 'degraded' : 'governed';
  }
  const provider = denied ? null : text(effective.provider), model = denied ? null : text(effective.model);
  let fallbackDetected = null, fallbackReason = null;
  if (denied) fallbackDetected = false;
  else if (kind === 'invalid' || kind === 'absent') { fallbackDetected = true; fallbackReason = text(decision.reason) ?? 'Launch without a valid route'; }
  else if (provider && selectedProvider && provider !== selectedProvider) { fallbackDetected = true; fallbackReason = (kind === 'caller_selected' ? text(input.selectionReason) : null) ?? 'Provider differs from routing decision'; }
  else if (model && selectedModel) {
    // An alias without an observation proves nothing: the comparison lives in the identity core.
    const launch = compareLaunchModel({ selectedProvider, selectedModel, launchedProvider: provider, launchedModel: model });
    fallbackDetected = launch.fallbackDetected;
    if (fallbackDetected) fallbackReason = (kind === 'caller_selected' ? text(input.selectionReason) : null) ?? 'Model differs from routing decision';
  }
  // Only an observation row carries observed evidence; a launch row is always unverified.
  const observing = input.source === 'observation';
  const observedList = observing && Array.isArray(input.observedModels) ? input.observedModels.map(text).filter(Boolean) : [];
  const dispatchedAlias = !denied && provider === 'claude' && isClaudeAlias(model) ? model : null;
  const identity = assessModelIdentity({ requestedProvider: selectedProvider, requestedModel: selectedModel, dispatchedAlias, observedProvider: observing ? text(input.observedProvider) : null, observedModels: observedList });
  let effectiveProvider = provider, effectiveModel = model, evidence = !denied && ['requested', 'dispatched', 'confirmed', 'unknown'].includes(effective.evidence) ? effective.evidence : 'unknown';
  if (observing && !denied) {
    fallbackDetected = identity.identityStatus === 'matched' ? false : identity.identityStatus === 'mismatch' ? true : null;
    fallbackReason = identity.identityStatus === 'mismatch'
      ? `Model ${identity.divergence} differs from routing decision: requested ${identity.requestedModelId}, observed ${identity.observedModelId}` : null;
    if (identity.observedModelId && identity.identityStatus !== 'unverified') {
      effectiveModel = identity.observedModelId; effectiveProvider = inferProvider(identity.observedModelId) ?? text(input.observedProvider) ?? provider; evidence = 'confirmed';
    }
  }
  // The core derives enforcement from what happened to the launch (S100): a denial the hook returned is prevented; a
  // payload can only report that a non-routed decision was not enforced, never claim prevention for a launch that ran.
  const enforcement = denied ? 'prevented' : input.enforcement === 'not_prevented' ? 'not_prevented' : null;
  const directive = directiveFacts(input.directive);
  let routingClass = 'legacy';
  if (directive) {
    const byRow = directive.consistent ? ROW_CLASS[directive.traceClass] : 'mixed';
    const operationalKind = kind === 'operational' || kind === 'continuity';
    routingClass = byRow === 'evidence' ? (['valid', 'caller_selected'].includes(kind) ? 'evidence' : 'mixed')
      : byRow === 'operational' ? (operationalKind ? 'operational' : 'mixed') : byRow === 'legacy' ? (operationalKind ? 'mixed' : 'legacy') : 'mixed';
  } else if (kind === 'operational' || kind === 'continuity') routingClass = 'operational';
  const application = applicationFacts(input.application), coverage = coverageFacts(input.coverage);
  const parentDiagnostic = denied ? parentDiagnosticFacts(input.parentDiagnostic) : null;
  const priorFailures = Number.isInteger(input.persistence?.priorFailures) && input.persistence.priorFailures > 0 ? Math.min(input.persistence.priorFailures, 1000000) : 0;
  const traceId = typeof input.traceId === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(input.traceId) ? input.traceId : randomUUID();
  // Fixed vocabulary only: raw error text or paths are never persisted.
  const reason = input.identityReason === undefined ? {} : { identityReason: ['unreadable', 'no-model'].includes(input.identityReason) ? input.identityReason : null };
  // A caller may declare how the model was selected and why it was reassigned (fixed vocabularies only); the core never trusts any other value.
  const declaredMode = SELECTION_MODES.includes(input.selectionMode) ? input.selectionMode : null;
  const declaredReassignment = REASSIGNMENT_CODES.includes(input.reassignmentCode) ? input.reassignmentCode : null;
  // The route's own per-task substitution record (kairo.route-substitution/v1), rebuilt from explicit fields; an invalid one is dropped whole.
  const routeSubstitution = sanitizeRouteSubstitution(input.routeSubstitution);
  const row = {
    schema: 'kairo.routing-trace/v2', at: new Date(now).toISOString(), traceId,
    executionId: null, parentExecutionId: validExecutionId(input.parentExecutionId), governance,
    ...(isResolvedTaskIdentity(taskIdentity) ? taskIdentity : { taskId: null, taskIdStatus: 'absent' }),
    // Core's own read of the project file (S98). Never evidence of provider or authorship; it can only withhold credit.
    ...(['active', 'inactive', 'invalid'].includes(admissionContract) ? { admissionContract } : {}),
    ...(enforcement ? { enforcement } : {}),
    // Persisting a denial proves nothing about the host: the row is a declaration by the caller, never evidence of enforcement.
    ...(enforcement === 'prevented' ? { enforcementEvidence: 'declared' } : {}),
    routingClass,
    ...(directive ? { directive } : {}),
    ...(application ? { application } : {}),
    ...(coverage ? { coverage } : {}),
    ...(parentDiagnostic ? { parentDiagnostic } : {}),
    // The caller lost earlier rows (lock, timeout, unreadable file). A lost row is never read as "nothing ran".
    ...(priorFailures ? { persistence: { priorFailures } } : {}),
    ...(claim ? { nameClaim: 'unauthenticated' } : {}),
    // Core's own read of a current exhaustion marker for the launched provider; evidence of a risk, never of credit.
    ...(exhaustedMarker && !denied ? { exhaustedProviderRisk: { provider: text(exhaustedMarker.provider), expiresAt: new Date(exhaustedMarker.expiresAt).toISOString() } } : {}),
    role: text(input.role)?.trim() ? text(input.role) : 'unknown', agent: text(input.agent), cell: text(input.cell), source: ['exec', 'observation', 'architect', 'outcome'].includes(input.source) ? input.source : 'hook',
    candidates: Array.isArray(input.candidates) ? input.candidates.filter(c => c != null).map(c => ({ provider: text(c.provider), model: modelText(c.model) })) : [],
    selectedProvider, selectedModel,
    rejectionReasons: Array.isArray(input.rejectionReasons) ? input.rejectionReasons.filter(c => c != null).map(c => ({ provider: text(c.provider), model: modelText(c.model), reason: text([c.reason, c.detail].filter(v => typeof v === 'string' && v).join(': ')) })) : [],
    selectionReason: text(input.selectionReason), routingDecision: { kind, code: text(decision.code), reason: text(decision.reason) },
    // Stage 02 Unit 6 (carry-over of S5): the launch facts (host, transport, authorized, dispatched and reported model) are kept additively,
    // only when valid; a row without them keeps the fixed four-key shape.
    effectiveLaunch: { agent: denied ? null : text(effective.agent), provider: effectiveProvider, model: effectiveModel, evidence, ...(denied ? {} : sanitizeLaunchFacts(effective)) },
    requestedModelId: identity.requestedModelId, dispatchedModelAlias: identity.dispatchedModelAlias, observedModelId: identity.observedModelId,
    identityStatus: identity.identityStatus, identityDivergence: identity.divergence, ...reason,
    fallbackDetected, fallbackReason, override: input.override === true,
    quotaSnapshot: quotaSnapshot(input.quotaSnapshot), policyVersion: { frontier: FRONTIER_REFERENCE.version, strategyFingerprint: text(input.strategyFingerprint) },
    capabilityUsed: text(input.capabilityUsed) ?? 'unknown', estimatedConsumption: 'unknown', observedConsumption: 'unknown', attempts: Number.isInteger(input.attempts) && input.attempts > 0 ? input.attempts : 'unknown', rework: 'unknown', outcome: ['completed', 'failed', 'exhausted', 'stopped', 'unknown'].includes(input.outcome) ? input.outcome : 'unknown', verdict: 'unknown',
    // Only an object the in-process classifier produced may appear; any other value, including a JSON payload, is dropped whole.
    // Exec only, closed set: whether the provider proved a subscription session for this launch; any other value is dropped.
    ...(input.source === 'exec' && EXEC_SESSION_STATES.includes(input.session) ? { session: input.session } : {}),
    ...(input.source === 'exec' && isClassifiedCodexEvidence(input.providerEvidence) ? { providerEvidence: providerEvidence(input.providerEvidence) } : {}),
    ...(declaredMode ? { selectionMode: declaredMode } : {}),
    ...(declaredReassignment ? { reassignmentCode: declaredReassignment } : {}),
    ...(routeSubstitution ? { routeSubstitution } : {}),
  };
  // kairo.effective-launch/v1, built from this row alone: the recommendation (selected*), the request after policy (the launched model, before an
  // observation replaces it), what the process reported and a served model that stays null. Additive; no reader of the row above changes.
  if (!denied) row.launchRecord = buildEffectiveLaunch({ traceRows: [row], launched: { provider, model }, reportedIds: observedList, native: true });
  return row;
}

export async function appendRoutingTrace(home, root, input, deps = {}) {
  try { return await appendRoutingTraceUnchecked(home, root, input, deps); }
  catch (error) {
    // The failure stays visible and structured; it never becomes a row, so it can never read as "nothing ran".
    if (error && typeof error === 'object') error.persistence = classifyPersistenceFailure(error, 'routing-trace');
    throw error;
  }
}

async function launchedThroughAcknowledgedSeat(home, root, row, catalog = null) {
  if (row.routingDecision?.kind === 'denied' || !row.selectedProvider || !row.selectedModel) return null;
  // A launch decided by a directive carries no role of its own (the row says unknown): the seat's role is the one the catalog gives its agent.
  let named = row.role && row.role !== 'unknown' ? row.role : null;
  if (!named && catalog && row.agent) { try { named = agentNameToRole(catalog).byAgent.get(row.agent) ?? null; } catch { named = null; } }
  if (!named) return null;
  try {
    const strategy = await readProjectStrategy(home, root);
    if (strategy?.status !== 'active') return null;
    const role = roleIdsOnRead(named)[0];
    const seat = (strategy.projectTeam ?? []).find(entry => entry.role === role);
    if (!(isCapabilityAcknowledged(seat) && seat.model.adapterId === row.selectedProvider && seat.model.modelId === row.selectedModel)) return null;
    // Acknowledged is not enough: the markers need the capability to be unverified now (the one shared rule of the ledger).
    if (!await acknowledgedSeatLaunch(home, root, { role: named, adapterId: row.selectedProvider, modelId: row.selectedModel })) return null;
    // A host-file pick for this role that names another model was ignored by the route; the row says which one.
    let hostPickIgnored = null;
    try {
      const pick = manualPickForRole(await readManualPicks({ homeDir: home, catalog: loadProjectRoleCatalog({ projectRoot: root }) }), role);
      if (pick && !(pick.adapterId === seat.model.adapterId && pick.model === seat.model.modelId)) hostPickIgnored = { host: text(pick.host), provider: text(pick.adapterId), model: text(pick.model) };
    } catch { /* the pick is an aid to the reader; the row is still written */ }
    return { hostPickIgnored };
  } catch { return null; }
}

/**
 * Whether a launch row (hook, exec or architect, not denied) runs the selected official team's provisional seat. Fail closed as in
 * record-launch: when the official team is selected but the selection or the seat cannot be read now, a row that is not operational
 * is marked too. Without an official selection nothing is read beyond the selection file and the row is unchanged.
 */
async function officialProvisionalTraceRow(home, root, row, priorRows, catalog, deps = {}) {
  if (!['hook', 'exec', 'architect'].includes(row.source) || row.routingDecision?.kind === 'denied') return false;
  if (priorRows.some(prior => prior.provisional === true)) return true;
  let role = row.role && row.role !== 'unknown' ? row.role : null;
  if (!role && catalog && row.agent) { try { role = agentNameToRole(catalog).byAgent.get(row.agent) ?? null; } catch { role = null; } }
  const official = await officialProvisionalLaunch(home, root, { role,
    adapterId: row.effectiveLaunch?.provider ?? row.selectedProvider, modelId: row.effectiveLaunch?.model ?? row.selectedModel }, deps);
  return official === true || (official === null && traceRowClass(row) !== 'operational');
}

async function appendRoutingTraceUnchecked(home, root, input, deps = {}) {
  const now = deps.now ?? Date.now, wait = deps.delay ?? delay;
  const path = routingTracePath(home, root), lock = path + '.lock';
  await mkdir(dirname(path), { recursive: true });
  const started = now();
  for (;;) {
    try { await mkdir(lock); break; } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const age = await stat(lock).then(s => now() - s.mtimeMs, () => 0);
      const removed = age > STALE_LOCK_MS && await rmdir(lock).then(() => true, () => false);
      if (now() - started >= LOCK_WAIT_MS) throw new Error('Routing trace is busy; recording skipped.');
      if (!removed) await wait(LOCK_STEP_MS);
    }
  }
  try {
    const timestamp = now();
    const old = await readFile(path, 'utf8').catch(error => { if (error.code === 'ENOENT') return ''; throw error; });
    const lines = old.split('\n').filter(Boolean);
    const retained = lines.filter(line => { try { const at = Date.parse(JSON.parse(line).at); return !Number.isFinite(at) || at >= timestamp - RETENTION_MS; } catch { return true; } });
    if (retained.length !== lines.length) await writeAtomicText(path, retained.length ? retained.join('\n') + '\n' : '');
    const identity = isResolvedTaskIdentity(input.taskIdentity) ? input.taskIdentity : await resolveTaskIdentity(root, input.taskId);
    const taskIdentity = 'executionId' in identity ? identity : bindTaskExecution(identity, validExecutionId(input.executionId));
    let catalog = null;
    try { catalog = loadProjectRoleCatalog({ projectRoot: root }); } catch { /* Unreadable governance stays unknown. */ }
    // exec is core-owned, so the file alone decides there; every other source also needs the hook's capability declaration.
    const contract = await readAdmissionContract(home, root);
    const admissionContract = contract.state === 'invalid' ? 'invalid'
      : contract.state === 'active' && (input.source === 'exec' || declaresAdmission(input.admissionContract)) ? 'active' : 'inactive';
    // Only a launch decision (hook or exec row) can run into an exhausted provider; the read is the core's own, never the payload's.
    let exhaustedMarker = null;
    const launched = ['exec', 'observation', 'architect', 'outcome'].includes(input.source) ? input.source : 'hook';
    const launchProvider = text(input.effectiveLaunch?.provider);
    if (['hook', 'exec'].includes(launched) && launchProvider && input.routingDecision?.kind !== 'denied') {
      try {
        const marker = (await readExhaustionMarkers(home, root, { now: () => timestamp }))[launchProvider];
        if (marker) exhaustedMarker = { provider: launchProvider, expiresAt: marker.expiresAt };
      } catch { /* A failed read leaves the risk unrecorded; the row is still written. */ }
    }
    const row = buildRoutingTrace(input, timestamp, taskIdentity, catalog, admissionContract, exhaustedMarker);
    // A launch through the user's acknowledged manual seat is recorded as an override that claims no demonstrated capability.
    // The seat is read here, from the approved team, never from the payload, so no caller can set or clear these two facts.
    // The markers are fixed at admission and never recomputed from the strategy as it is later: every row of an execution after its first
    // inherits them from the first one; the first row takes them from the decision (a P12u directive sets them, a P12 or P12g directive never
    // does) and, when no directive decided it, from the seat as it is at that instant.
    const priorRows = row.executionId ? retained.filter(line => line.includes(row.executionId)).map(line => { try { return JSON.parse(line); } catch { return null; } })
      .filter(prior => prior && prior.executionId === row.executionId) : [];
    let seatLaunch = null;
    if (priorRows.length) {
      const first = priorRows.find(prior => prior.override === true && prior.capabilityUsed === 'unverified');
      if (first) seatLaunch = { hostPickIgnored: first.hostPickIgnored ?? null };
    } else if (row.directive?.consistent === true && row.directive.row === 'P12u' && row.directive.containment) {
      // L1/L6/L7: containment says how the launch runs, never whether it is an acknowledged seat, and identity (identityState) is not admission. Only the
      // admission contract's own fact (identity.admissionBound of the directive, strictly true) can make it one, and then the seat is read from the approved
      // team when it can be; a containment-only redirect (even for a linked identity) carries no seat label.
      if (row.directive.admissionBound === true) seatLaunch = (await launchedThroughAcknowledgedSeat(home, root, row, catalog)) ?? { hostPickIgnored: null };
    } else if (row.directive?.consistent === true && row.directive.row === 'P12u') seatLaunch = (await launchedThroughAcknowledgedSeat(home, root, row, catalog)) ?? { hostPickIgnored: null };
    else if (!(row.directive?.consistent === true && ['P12', 'P12g'].includes(row.directive.row))) seatLaunch = await launchedThroughAcknowledgedSeat(home, root, row, catalog);
    if (seatLaunch) Object.assign(row, { override: true, capabilityUsed: 'unverified', ...(seatLaunch.hostPickIgnored ? { hostPickIgnored: seatLaunch.hostPickIgnored } : {}) });
    // S6 (L12): the hook writes this row before it fires record-launch and never waits for it, so a lost launch row must not leave the
    // seat tier unrecorded. The core derives it here with the same rule record-launch uses (officialProvisionalLaunch), never from the
    // payload, and a row of an execution an earlier row already marked keeps the mark.
    if (await officialProvisionalTraceRow(home, root, row, priorRows, catalog, deps.official)) Object.assign(row, { provisional: true, capabilityUsed: 'unverified' });
    const handle = await open(path, 'a');
    try { await handle.write(JSON.stringify(row) + '\n'); } finally { await handle.close(); }
    return row;
  } finally { await rmdir(lock).catch(() => {}); }
}

export async function runRecordTraceCli(options, deps = {}) {
  try {
    if (typeof options.payload !== 'string') throw new Error('Missing --payload JSON.');
    const input = JSON.parse(options.payload);
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Payload must be a JSON object.');
    const root = await (deps.resolveRoot ?? resolveProjectRoot)(options.cwd);
    // Only the official-seat readers are forwarded (tests inject them); the trace's own clock and lock wait stay the defaults.
    const official = { ...(deps.officialTeamState ? { officialTeamState: deps.officialTeamState } : {}), ...(deps.readTeamSelection ? { readTeamSelection: deps.readTeamSelection } : {}), ...(deps.env ? { env: deps.env } : {}) };
    return await appendRoutingTrace(deps.homeDir ?? resolveHomeDir(), root, { ...input, taskIdentity: bindTaskExecution(await resolveTaskIdentity(root, input.taskId), validExecutionId(input.executionId)) }, { official });
  } catch (error) {
    const report = deps.error ?? console.error;
    report(error.message);
    // Invariant D: a failed append is reported as a structured, bounded marker, never as the absence of an execution.
    if (error.persistence) report(JSON.stringify(error.persistence));
    process.exitCode = 1;
    return null;
  }
}
