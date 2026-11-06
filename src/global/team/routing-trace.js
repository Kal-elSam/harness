import { mkdir, open, readFile, rmdir, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { launchLedgerPath, readExhaustionMarkers } from './launch-ledger.js';
import { resolveHomeDir } from '../paths.js';
import { resolveProjectRoot } from '../architect/architect-store.js';
import { writeAtomicText } from '../runtime/write-atomic-json.js';
import { redactText } from '../runtime/run-redact.js';
import { FRONTIER_REFERENCE } from '../intelligence/frontier-reference.js';
import { CODEX_EVIDENCE_REASONS, CODEX_EVIDENCE_STATES, isClassifiedCodexEvidence, isCodexThreadId } from './codex-provider-evidence.js';
import { assessModelIdentity, compareLaunchModel, inferProvider, isClaudeAlias } from './model-identity.js';

import { loadProjectRoleCatalog, agentNameToRole } from '../intelligence/role-catalog.js';

import { resolveTaskIdentity, isResolvedTaskIdentity, validExecutionId, bindTaskExecution } from './task-identity.js';
import { readAdmissionContract, declaresAdmission } from './admission-contract.js';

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

export function buildRoutingTrace(input, now = Date.now(), taskIdentity, catalog = null, admissionContract = null, exhaustedMarker = null) {
  const decision = input.routingDecision ?? {};
  const effective = input.effectiveLaunch ?? {};
  const selectedProvider = text(input.selectedProvider), selectedModel = text(input.selectedModel);
  const kind = ['valid', 'invalid', 'absent', 'denied', 'caller_selected'].includes(decision.kind) ? decision.kind : 'absent';
  const denied = kind === 'denied';
  const claim = input.nameClaim === true;
  // Catalog warnings mean the project catalog was unreadable or invalid; do not
  // mistake the loader's built-in fallback for confirmed project governance.
  let governance = null;
  if (catalog && !catalog.warnings.length) {
    // A gentle-ai name claim (S97 OD-U-4) is never governed: nothing authenticated it and nothing was routed.
    governance = claim ? 'observable' : denied ? 'denied' : ['exec', 'architect'].includes(input.source) ? 'governed'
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
  const traceId = typeof input.traceId === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(input.traceId) ? input.traceId : randomUUID();
  // Fixed vocabulary only: raw error text or paths are never persisted.
  const reason = input.identityReason === undefined ? {} : { identityReason: ['unreadable', 'no-model'].includes(input.identityReason) ? input.identityReason : null };
  return {
    schema: 'kairo.routing-trace/v2', at: new Date(now).toISOString(), traceId,
    executionId: null, parentExecutionId: validExecutionId(input.parentExecutionId), governance,
    ...(isResolvedTaskIdentity(taskIdentity) ? taskIdentity : { taskId: null, taskIdStatus: 'absent' }),
    // Core's own read of the project file (S98). Never evidence of provider or authorship; it can only withhold credit.
    ...(['active', 'inactive', 'invalid'].includes(admissionContract) ? { admissionContract } : {}),
    ...(enforcement ? { enforcement } : {}),
    ...(claim ? { nameClaim: 'unauthenticated' } : {}),
    // Core's own read of a current exhaustion marker for the launched provider; evidence of a risk, never of credit.
    ...(exhaustedMarker && !denied ? { exhaustedProviderRisk: { provider: text(exhaustedMarker.provider), expiresAt: new Date(exhaustedMarker.expiresAt).toISOString() } } : {}),
    role: text(input.role)?.trim() ? text(input.role) : 'unknown', agent: text(input.agent), cell: text(input.cell), source: ['exec', 'observation', 'architect', 'outcome'].includes(input.source) ? input.source : 'hook',
    candidates: Array.isArray(input.candidates) ? input.candidates.filter(c => c != null).map(c => ({ provider: text(c.provider), model: modelText(c.model) })) : [],
    selectedProvider, selectedModel,
    rejectionReasons: Array.isArray(input.rejectionReasons) ? input.rejectionReasons.filter(c => c != null).map(c => ({ provider: text(c.provider), model: modelText(c.model), reason: text([c.reason, c.detail].filter(v => typeof v === 'string' && v).join(': ')) })) : [],
    selectionReason: text(input.selectionReason), routingDecision: { kind, code: text(decision.code), reason: text(decision.reason) },
    effectiveLaunch: { agent: denied ? null : text(effective.agent), provider: effectiveProvider, model: effectiveModel, evidence },
    requestedModelId: identity.requestedModelId, dispatchedModelAlias: identity.dispatchedModelAlias, observedModelId: identity.observedModelId,
    identityStatus: identity.identityStatus, identityDivergence: identity.divergence, ...reason,
    fallbackDetected, fallbackReason, override: input.override === true,
    quotaSnapshot: quotaSnapshot(input.quotaSnapshot), policyVersion: { frontier: FRONTIER_REFERENCE.version, strategyFingerprint: text(input.strategyFingerprint) },
    capabilityUsed: text(input.capabilityUsed) ?? 'unknown', estimatedConsumption: 'unknown', observedConsumption: 'unknown', attempts: Number.isInteger(input.attempts) && input.attempts > 0 ? input.attempts : 'unknown', rework: 'unknown', outcome: ['completed', 'failed', 'exhausted', 'stopped', 'unknown'].includes(input.outcome) ? input.outcome : 'unknown', verdict: 'unknown',
    // Only an object the in-process classifier produced may appear; any other value, including a JSON payload, is dropped whole.
    ...(input.source === 'exec' && isClassifiedCodexEvidence(input.providerEvidence) ? { providerEvidence: providerEvidence(input.providerEvidence) } : {}),
  };
}

export async function appendRoutingTrace(home, root, input, deps = {}) {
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
    return await appendRoutingTrace(deps.homeDir ?? resolveHomeDir(), root, { ...input, taskIdentity: bindTaskExecution(await resolveTaskIdentity(root, input.taskId), validExecutionId(input.executionId)) });
  } catch (error) { (deps.error ?? console.error)(error.message); process.exitCode = 1; return null; }
}
