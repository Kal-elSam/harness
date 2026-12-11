// Launch and outcome history shares the routing-input cache's project scope.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { mkdir, open, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { harnessHomePaths, resolveHomeDir } from '../paths.js';
import { projectKeyForPath } from '../next/project-key.js';
import { resolveProjectRoot } from '../architect/architect-store.js';
import { loadProjectRoleCatalog, agentNameToRole } from '../intelligence/role-catalog.js';
import { frontmatterModelField } from '../intelligence/effective-model.js';
import { roleIdsOnRead } from '../intelligence/role-registry.js';
import { readProjectStrategy } from './project-strategy-store.js';
import { isCapabilityAcknowledged, isSeatCapabilityVerified } from '../intelligence/role-aptitude-selection.js';
import { createPersistentRoleAptitudeEvidenceStore } from '../intelligence/role-aptitude-evidence.js';
import { readUsageSamples } from '../observability/usage-samples.js';
import { hasIdentity, identityFields, identityLabel, inferProvider, servedIdentityOf, OBSERVED_SOURCES, agentDefinitionDispatch, configuredIdentity, configuredDiffers } from './model-identity.js';
import { SELECTION_MODES, REASSIGNMENT_CODES, sanitizeLaunchFacts } from './effective-launch.js';
import { writeAtomicText } from '../runtime/write-atomic-json.js';
import { classifyCursorPool } from '../observability/cursor-entitlement.js';
import { invalidateCursorPoolAccess, readCursorAccessCache, writeCursorAccessCache } from '../observability/cursor-entitlement-store.js';

import { resolveTaskIdentity, isResolvedTaskIdentity, validExecutionId } from './task-identity.js';
import { EXEC_STATES, EXEC_REASON_CODES, STATE_TO_STATUS } from './exec-lifecycle.js';
import { sessionLinkProblem } from '../runtime/provider-session.js';
import { activeTaskOccupancy, modelCapBreach, modelCapMessage, MODEL_CAP_BLOCKED_REASON, MODEL_CAP_REMEDY } from './model-cap-occupancy.js';

const RETENTION_MS = 8 * 86400000;
const STALE_LOCK_MS = 30000;

export function launchLedgerPath(homeDir, projectRoot) {
  return join(harnessHomePaths(homeDir).sessionsDir, projectKeyForPath(projectRoot), 'launch-ledger.jsonl');
}

/**
 * The single account-scope authority ledger (launch grants and quota reservations): one file for the whole Kairo home, never per project,
 * because a reservation belongs to the account budget. Same module, same lock, same fsync discipline as the project ledgers.
 */
export function accountLedgerPath(homeDir) {
  return join(harnessHomePaths(homeDir).sessionsDir, '_account', 'authority-ledger.jsonl');
}

async function readText(path) {
  try { return await readFile(path, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return ''; throw error; }
}

function parseLine(line) {
  try { return JSON.parse(line); } catch { return null; }
}

/** Read-only: even expired rows are only pruned by the recording path. */
export async function readLaunchLedger(homeDir, projectRoot, role) {
  return (await readText(launchLedgerPath(homeDir, projectRoot))).split('\n')
    .map(parseLine)
    .filter(row => row?.source === 'launch' && roleIdsOnRead(row.role)[0] === roleIdsOnRead(role)[0]
      && typeof row.adapterId === 'string' && row.adapterId
      && typeof row.modelId === 'string' && row.modelId && Number.isFinite(Date.parse(row.at)))
    .map(row => ({ adapterId: row.adapterId, modelId: row.modelId, role, status: 'completed', at: Date.parse(row.at) }));
}

/**
 * Read-only: the distinct `{ role, adapterId, modelId }` one task holds right now (launches of the task without an outcome yet, a role once
 * per model). It is what the router counts against the per-task model cap. No task id, or an unreadable ledger, holds nothing.
 */
export async function readTaskOccupancy(homeDir, projectRoot, taskId, { now = Date.now, knownRole } = {}) {
  if (typeof taskId !== 'string' || !taskId) return [];
  try {
    const rows = (await readText(launchLedgerPath(homeDir, projectRoot))).split('\n').filter(Boolean).map(parseLine).filter(Boolean);
    return activeTaskOccupancy(rows, taskId, { now: now(), ...(knownRole ? { knownRole } : {}) });
  } catch { return []; }
}

// Additive and optional: modelId keeps meaning "requested", so readers that pair, count or rank are untouched.
function identityColumns(record) {
  if (!hasIdentity(record)) return {};
  return { ...(record.requestedModelId ? { requestedModelId: record.requestedModelId } : {}),
    // L2 T6b: the model of the agent file, a different identity from the selected one; only the launch row carries it.
    ...(typeof record.defaultModelId === 'string' && record.defaultModelId ? { defaultModelId: record.defaultModelId } : {}),
    ...(record.dispatchedModelAlias ? { dispatchedModelAlias: record.dispatchedModelAlias } : {}),
    ...(record.observedModelId ? { observedModelId: record.observedModelId } : {}),
    // 03A L3: where the observed id came from (fixed vocabulary). Without it, or as requested_echo, the id is reported, never served.
    ...(record.observedModelId && OBSERVED_SOURCES.includes(record.observedSource) ? { observedSource: record.observedSource } : {}),
    identityStatus: record.identityStatus,
    // Only observed-model evidence names an observed provider; the requested or dispatched model never does.
    ...(record.observedModelId && inferProvider(record.observedModelId) ? { observedProvider: inferProvider(record.observedModelId) } : {}) };
}

// T3.2 (S116): a launch row separates what was requested, what the Router operationally selected, what was attempted (adapterId and
// modelId, as always) and what was observed. The directive's provider is never recorded as the provider that ran, and an observed
// provider exists only on an outcome row that carries observed-model evidence. launchClass says which consumers may read the row:
// operational and continuity rows feed distribution and telemetry only (never authorship, review or independence); evidence is a
// launch of an admission-bound task; a row without the field is a legacy row and keeps its old meaning.
export const LAUNCH_CLASSES = Object.freeze(['evidence', 'operational', 'continuity']);
export const isOperationalLedgerRow = row => row?.launchClass === 'operational' || row?.launchClass === 'continuity';
const EFFORT_TOKEN = /^[a-z][a-z0-9_-]{0,63}$/;
const providerToken = value => typeof value === 'string' && /^[a-z][a-z0-9._-]{0,31}$/.test(value) ? value : null;
/** The configured identity facts of a record, bounded: a provider token, a model id, an effort token. Nothing here is a served identity. */
function configuredFacts(record) {
  return providerToken(record?.configuredProvider) ? { configuredProvider: record.configuredProvider,
    ...(typeof record.configuredModelId === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/#-]{0,119}$/.test(record.configuredModelId) ? { configuredModelId: record.configuredModelId } : {}),
    ...(typeof record.configuredEffort === 'string' && EFFORT_TOKEN.test(record.configuredEffort) ? { configuredEffort: record.configuredEffort } : {}),
    launchTransport: 'provider-cli' } : {};
}

/**
 * L2 U1: append-only attribution. A launch row written before the configured identity was recorded (or by a path that could not read the definition) can be reconciled
 * by a row of source `attribution` beside it, bound to the same executionId and naming the configured provider, model and effort. The original rows are never edited
 * or removed. An OUTCOME (or any later row) of an execution is joined to its LAUNCH row by execution id before any credit is calculated: when that launch row, or an
 * attribution row, states a configured identity that differs from what the row records, the row carries the configured fields, configuredDiffers() is true, and no served
 * identity, per-model credit, aptitude or independence credit follows (its observed consumption is kept). The latest such row wins, so an attribution row appended
 * after the launch still reconciles it. Every reader that must not credit a requested identity the work did not run under
 * reads a row through withAttribution. Pure.
 */
export function withAttribution(row, rows = []) {
  const id = validExecutionId(row?.executionId);
  if (!id || configuredDiffers(row)) return row;
  const last = (Array.isArray(rows) ? rows : []).filter(other => (other?.source === 'attribution' || other?.source === 'launch') && other.executionId === id && providerToken(other.configuredProvider)).at(-1);
  if (!last) return row;
  const merged = { ...row, ...configuredFacts(last) };
  return configuredDiffers(merged) ? merged : row;
}

function launchFacts(record) {
  const requestedProvider = providerToken(record.requestedProvider), selectedProvider = providerToken(record.selectedProvider);
  return { ...(typeof record.effort === 'string' && /^[a-z][a-z0-9_-]{0,63}$/.test(record.effort) ? { effort: record.effort } : {}),
    // L2 T6b follow-up (L26): `effortApplied: true` only beside the effort a launch bound (written by team exec); `false` only beside the effort that was requested and
    // not applied (a native launch). Neither is ever recorded without its effort, so no row claims an applied effort it does not name.
    ...(record.effortApplied === true && typeof record.effort === 'string' && EFFORT_TOKEN.test(record.effort) ? { effortApplied: true } : {}),
    ...(record.effortApplied === false && typeof record.requestedEffort === 'string' && EFFORT_TOKEN.test(record.requestedEffort) ? { requestedEffort: record.requestedEffort, effortApplied: false } : {}),
    // L2 U1: the configured identity of a hand-made provider agent (what its definition dispatches), written by the core from the definition, beside the requested one.
    ...configuredFacts(record),
    ...(LAUNCH_CLASSES.includes(record.launchClass) ? { launchClass: record.launchClass } : {}),
    // Official provisional seats are operational evidence only, even if a caller supplied a conflicting class.
    ...(record.provisional === true ? { provisional: true, launchClass: 'operational', capabilityUsed: 'unverified' } : {}),
    // MA30-A: a launch through the user's acknowledged manual seat, capability unverified. Set only by the core, from the decision of this launch.
    ...(record.override === true && record.capabilityUsed === 'unverified' ? { override: true, capabilityUsed: 'unverified' } : {}),
    // The exec timeout in force for this launch (ms, 0 = none configured): the per-task model cap holds the slot for exactly that long without an outcome.
    ...(Number.isInteger(record.timeoutMs) && record.timeoutMs >= 0 ? { timeoutMs: record.timeoutMs } : {}),
    ...(requestedProvider ? { requestedProvider } : {}), ...(selectedProvider ? { selectedProvider } : {}),
    // kairo.effective-launch/v1 declarations, additive and optional: a fixed vocabulary or a bounded model id, never anything else.
    // modelId keeps meaning the request after policy; recommendedModelId is the selector's earlier recommendation, a different identity.
    ...(SELECTION_MODES.includes(record.selectionMode) ? { selectionMode: record.selectionMode } : {}),
    ...(typeof record.recommendedModelId === 'string' && record.recommendedModelId.trim() ? { recommendedModelId: record.recommendedModelId.trim().slice(0, 120) } : {}),
    ...(REASSIGNMENT_CODES.includes(record.reassignmentCode) ? { reassignmentCode: record.reassignmentCode } : {}) };
}

/**
 * 03A L3. The authorship facts of one execution, read from its ledger launch row and the rows of the same execution: the provider
 * that was attempted, the model that was requested, the effort, the model the process reported and the model served. The served
 * model comes only from a confirming source (servedIdentityOf); a requested model is never recorded as served. The latest outcome
 * of the same execution is the freshest observation. Pure: it reads the rows it is given.
 */
export function authorFacts(plainRow, rows = []) {
  const launchRow = withAttribution(plainRow, rows);
  const same = (Array.isArray(rows) ? rows : []).filter(row => row?.source === 'outcome' && launchRow?.executionId && row.executionId === launchRow.executionId);
  const observed = [launchRow, ...same].filter(row => typeof row?.observedModelId === 'string' && row.observedModelId.trim());
  const latest = observed.at(-1) ?? null;
  const confirmed = [...observed].reverse().find(row => servedIdentityOf(row).servedModelId) ?? null;
  return {
    provider: providerToken(launchRow?.adapterId),
    requestedModelId: launchRow?.requestedModelId ?? launchRow?.modelId ?? null,
    effort: typeof launchRow?.effort === 'string' ? launchRow.effort : null,
    // L2 U1: what the launched agent definition dispatches, when it differs from the requested identity (never a served identity).
    ...(configuredDiffers(launchRow) ? { configuredProvider: providerToken(launchRow.configuredProvider), configuredModelId: launchRow.configuredModelId ?? null, configuredEffort: launchRow.configuredEffort ?? null } : {}),
    reportedModelId: latest?.observedModelId ?? null,
    ...servedIdentityOf(confirmed),
  };
}

/**
 * True when the approved team seats `role` with exactly this provider and model as a manual assignment acknowledged as capability unverified
 * AND that capability is still unverified now: the markers come from the current qualification, never from the acknowledgement alone.
 * Once real owned evidence verifies the model for the role the launch is a verified one and carries no marker.
 * Read from the approved team at the moment of the call; a read failure is false.
 */
export async function acknowledgedSeatLaunch(homeDir, projectRoot, { role, adapterId, modelId }) {
  try {
    const strategy = await readProjectStrategy(homeDir, projectRoot);
    if (strategy?.status !== 'active' || !role) return false;
    const roleId = roleIdsOnRead(role)[0];
    const seat = (strategy.projectTeam ?? []).find(entry => entry.role === roleId);
    if (!(isCapabilityAcknowledged(seat) && seat.model.adapterId === adapterId && seat.model.modelId === modelId)) return false;
    return await seatCapabilityUnverified(homeDir, projectRoot, seat, roleId);
  } catch { return false; }
}

/**
 * Whether this launch runs the selected official team's provisional seat for the role (same provider and model). Read by the core at
 * record time from the same selection and official composition the route reads (readTeamSelection, readOfficialTeamState,
 * officialSeatOf), never from a caller flag, so a hook-recorded launch carries the same mark as a team exec launch.
 * Returns true (the provisional seat), false (no official selection, a non-provisional seat, or another model than the seat) or
 * null when the official team is selected but the selection or the seat cannot be read now; the caller fails closed on null for
 * a credit-bearing launch.
 */
export async function officialProvisionalLaunch(homeDir, projectRoot, { role, adapterId, modelId }, deps = {}) {
  try {
    const { readTeamSelection, TEAM_SELECTION } = await import('./team-selection.js');
    const selection = await (deps.readTeamSelection ?? readTeamSelection)({ homeDir, projectRoot });
    if (!selection || selection.team === TEAM_SELECTION.PROJECT) return false;
    if (selection.unreadable || !selection.team) return null;
  } catch { return null; }
  try {
    const { readOfficialTeamState, officialSeatOf } = await import('./official-team-approval.js');
    const { resolveActiveHost } = await import('../hosts/active-host.js');
    const env = deps.env ?? process.env;
    const host = resolveActiveHost({ env });
    const state = deps.officialTeamState ?? await readOfficialTeamState({ homeDir, env, now: deps.now, activeHost: host.id ? host : null }, deps);
    const seat = officialSeatOf(state?.preset, roleIdsOnRead(role)[0]);
    if (!seat?.available || !seat.provider || !seat.modelId) return null;
    if (seat.provider !== adapterId || seat.modelId !== modelId) return false;
    return seat.tier === 'provisional';
  } catch { return null; }
}

/**
 * The seat's capability as the route reads it: same predicate, same inputs (persistent owned evidence under the default account, the evidence
 * of the seat's decision) and the same evidence-model join over the routing cache (project-router resolveRoute). Without a readable cache the
 * seat stays an unscored candidate (the acknowledgement exists because it is one), so evidence alone can still verify it.
 */
async function seatCapabilityUnverified(homeDir, projectRoot, seat, role) {
  const { readRoutingInputCache } = await import('./routing-input-cache.js');
  const cache = await readRoutingInputCache(homeDir, projectRoot);
  const isSeatModel = candidate => candidate?.adapterId === seat.model.adapterId && candidate?.modelId === seat.model.modelId;
  const catalog = [...(cache?.models ?? []), ...(cache?.roles?.[role]?.pool ?? []), seat.model];
  const unscoredKnown = Array.isArray(cache?.unscoredModels) ? cache.unscoredModels.some(isSeatModel)
    : cache ? seat.overrideEvidence?.evidenceStatus === 'unscored' : true;
  const evidenceModel = catalog.find(row => isSeatModel(row) && row.evidenceStatus) ?? (unscoredKnown ? { ...seat.model, evidenceStatus: 'unscored' } : seat.model);
  const store = await createPersistentRoleAptitudeEvidenceStore({ homeDir });
  return !isSeatCapabilityVerified(seat, evidenceModel, role, { store, accountKey: 'default', evidence: seat.decisionEvidence?.ownedEvidence });
}

/** The markers of the launch row of the same execution: fixed at admission, never recomputed. Empty when that launch carried none. */
function inheritedMarkers(lines, executionId) {
  if (!executionId) return {};
  for (let index = lines.length - 1; index >= 0; index--) {
    if (!lines[index].includes(executionId)) continue;
    const row = parseLine(lines[index]);
    if (row?.source === 'launch' && row.executionId === executionId) return {
      ...(row.provisional === true ? { provisional: true, launchClass: 'operational', capabilityUsed: 'unverified' } : {}),
      ...(row.override === true && row.capabilityUsed === 'unverified' ? { override: true, capabilityUsed: 'unverified' } : {})
    };
  }
  return {};
}

/** Identity options map to ledger fields only when a caller asks for tracking; the core decides the status. */
function identityFromOptions(options, defaultModelId) {
  const observed = typeof options.observedModel === 'string' ? options.observedModel.split(',').map(v => v.trim()).filter(Boolean) : [];
  if (!options.trackIdentity && !options.dispatchedAlias && !observed.length) return {};
  return identityFields({ adapterId: options.adapter, modelId: options.model, dispatchedModelAlias: options.dispatchedAlias, observedModels: observed, defaultModelId });
}

/**
 * L2 T6b (L17): the model the agent FILE names, the "default" identity of a launch. Read by the core, never taken from the caller, with the host's own
 * lookup order (the project's agents before the user's, by file name) and the one parser of the `model` field (frontmatterModelField). An absent file,
 * an absent field, `inherit` and an unparseable value name no model: nothing is recorded, never a guess. It is a record of what the file says; the
 * file model is never the authority of a selection.
 */
export function agentFileModel({ agent, projectRoot, userHome }) {
  const text = agentDefinitionText({ agent, projectRoot, userHome });
  if (text === null) return null;
  const field = frontmatterModelField(/^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? '');
  return field.present && typeof field.value === 'string' && field.value.toLowerCase() !== 'inherit' ? field.value : null;
}

/** The text of the agent definition as the host loads it (the project's agents before the user's, by file name), or null when there is none. */
export function agentDefinitionText({ agent, projectRoot, userHome }) {
  if (typeof agent !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(agent)) return null;
  for (const dir of [projectRoot ? join(projectRoot, '.claude', 'agents') : null, userHome ? join(userHome, '.claude', 'agents') : null]) {
    if (!dir) continue;
    try { return readFileSync(join(dir, `${agent}.md`), 'utf8'); } catch { /* the next directory */ }
  }
  return null;
}

/**
 * L2 U1 (ledger attribution): the CONFIGURED identity of a launch, read by the core from the definition of the launched agent (never from the caller). Only a hand-made
 * agent that runs a provider CLI of its own fixes one; its row names provider, model and effort as the definition states them, beside the requested identity, never
 * instead of it. Nothing here is a served identity: the row stays unverified until a confirming source observes it, and consumers read configuredDiffers().
 */
export function configuredLaunchFields({ agent, projectRoot, userHome }) {
  const configured = configuredIdentity(agentDefinitionDispatch(agent, agentDefinitionText({ agent, projectRoot, userHome }), { launcherOnly: true }));
  if (configured?.kind !== 'provider-cli') return {};
  return { configuredProvider: configured.provider, ...(configured.model ? { configuredModelId: configured.model } : {}), ...(configured.effort ? { configuredEffort: configured.effort } : {}), launchTransport: 'provider-cli' };
}

/** Serialize prune + append across CLI processes, so compaction cannot lose a launch. */
export async function appendLaunchRecord(homeDir, projectRoot, record, deps = {}) {
  return appendLedgerRecord(homeDir, projectRoot, record, 'launch', deps);
}

/**
 * Take the ledger lock (a directory; mkdir is atomic). A lock older than STALE_LOCK_MS can only belong to a crashed writer (one
 * append takes milliseconds). Breaking it is serialized by a claim directory and identity-checked: the claimant removes the lock
 * only when it is still the very directory (inode and mtime) that was judged stale, so a fresh lock another process took in
 * between is never destroyed and two breakers can never remove each other's fresh lock.
 * Returns the owner token the release must present.
 */
async function acquireLedgerLock(lock, now, onStale) {
  const token = randomUUID(), claim = lock + '.breaking';
  for (let attempt = 0; ; attempt++) {
    try { await mkdir(lock); await writeFile(join(lock, 'owner'), token).catch(() => {}); return token; }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const seen = await stat(lock).catch(() => null);
      if (seen && now() - seen.mtimeMs > STALE_LOCK_MS) {
        await onStale?.(lock);
        if (await mkdir(claim).then(() => true, () => false)) {
          try {
            const again = await stat(lock).catch(() => null);
            if (again && again.ino === seen.ino && again.mtimeMs === seen.mtimeMs) await rm(lock, { recursive: true, force: true });
          } finally { await rm(claim, { recursive: true, force: true }); }
          continue;
        }
        // Another process is breaking it; a claim older than the stale window belongs to a crashed breaker.
        const held = await stat(claim).catch(() => null);
        if (held && now() - held.mtimeMs > STALE_LOCK_MS) await rm(claim, { recursive: true, force: true });
      }
      if (attempt >= 100) throw new Error('Launch ledger is busy; recording skipped.');
      await delay(20);
    }
  }
}

/** Release only a lock this writer still owns; a lock another process took over is left alone. */
async function releaseLedgerLock(lock, token) {
  const owner = await readFile(join(lock, 'owner'), 'utf8').catch(() => null);
  if (owner !== null && owner !== token) return;
  await rm(lock, { recursive: true, force: true });
}

/** The candidate catalog the F7 identity is proven against: the routing cache's models. An unreadable cache proves nothing (the family rule alone applies). */
async function cachedModelCatalog(homeDir, projectRoot) {
  try {
    const { readRoutingInputCache } = await import('./routing-input-cache.js');
    const models = (await readRoutingInputCache(homeDir, projectRoot))?.models;
    return Array.isArray(models) ? models : [];
  } catch { return []; }
}

/**
 * The per-task model cap at record time, run under the ledger lock on the same text the append reads, so two simultaneous launches can
 * never both take the last slot. A launch of a task-linked role that would create a third distinct role on one model identity throws
 * `model_cap_reached` (with `remedy`) and writes nothing. Launches without a linked task, or of no team role, are not counted.
 */
export async function assertModelCapRoom({ lines, now, task, record, homeDir, projectRoot, deps = {} }) {
  if (task.taskIdStatus !== 'linked' || typeof task.taskId !== 'string' || !task.taskId) return;
  const rows = lines.map(parseLine).filter(Boolean);
  const occupancy = activeTaskOccupancy(rows, task.taskId, { now });
  if (!occupancy.length) return;
  const models = await (deps.modelCapCatalog ?? (() => cachedModelCatalog(homeDir, projectRoot)))();
  const breach = modelCapBreach({ occupancy, role: record.role, model: { adapterId: record.adapterId, modelId: record.modelId }, models });
  if (!breach) return;
  throw Object.assign(new Error(`Launch refused: ${modelCapMessage({ modelId: record.modelId }, breach.holders, breach.limit)} ${MODEL_CAP_REMEDY}`),
    { code: MODEL_CAP_BLOCKED_REASON, remedy: MODEL_CAP_REMEDY, holders: breach.holders, limit: breach.limit });
}

/**
 * The same cap check WITHOUT the lock and without writing, for a launch whose ledger row another component owns (`team exec --no-record`).
 * Not atomic with that component's own record: it refuses a launch that the current ledger already shows to be a third role, nothing more.
 */
export async function assertTaskModelCapRoom(homeDir, projectRoot, { taskIdentity, role, adapterId, modelId }, deps = {}) {
  if (taskIdentity?.taskIdStatus !== 'linked' || !role) return;
  const lines = (await readText(launchLedgerPath(homeDir, projectRoot))).split('\n').filter(Boolean);
  await assertModelCapRoom({ lines, now: (deps.now ?? Date.now)(), task: taskIdentity, record: { role, adapterId, modelId }, homeDir, projectRoot, deps });
}

async function appendLedgerRecord(homeDir, projectRoot, record, source, { now = Date.now, onStaleLock, modelCapCatalog } = {}) {
  const path = launchLedgerPath(homeDir, projectRoot);
  const lock = path + '.lock';
  await mkdir(dirname(path), { recursive: true });
  const token = await acquireLedgerLock(lock, now, onStaleLock);
  try {
    const at = now();
    const text = await readText(path);
    const lines = text.split('\n').filter(Boolean);
    const retained = lines.filter(line => {
      const time = Date.parse(parseLine(line)?.at);
      return !Number.isFinite(time) || time >= at - RETENTION_MS;
    });
    if (source !== 'verdict' && retained.length !== lines.length) {
      await writeAtomicText(path, retained.length ? retained.join('\n') + '\n' : '');
    }
    if (typeof record === 'function') record = record(text);
    const task = source === 'verdict' ? {} : {
      ...(isResolvedTaskIdentity(record.taskIdentity) ? record.taskIdentity : await resolveTaskIdentity(projectRoot, record.taskId)),
      executionId: validExecutionId(record.executionId) ?? (source === 'launch' ? randomUUID() : null),
    };
    const row = { at: new Date(at).toISOString(), role: record.role, agent: record.agent,
      adapterId: record.adapterId, modelId: record.modelId, source,
      ...identityColumns(record), ...task,
      ...(source === 'launch' ? launchFacts(record) : {}),
      ...(source === 'launch' && record.switchedFrom ? { switchedFrom: record.switchedFrom, reason: record.reason } : {}),
      ...(source === 'verdict' ? { outcomeKey: record.outcomeKey, result: record.result,
        ...(record.retry === true ? { retry: true } : {}),
        // Additive and only when the verdict is bound by --execution-id (S98): the admission is recomputed at verdict time.
        ...(record.executionId ? { executionId: record.executionId, taskId: record.taskId ?? null, admission: record.admission } : {}) } : {}),
      ...(source === 'outcome' ? inheritedMarkers(lines, task.executionId) : {}),
      ...(source === 'outcome' ? { status: record.status, ...(record.reason ? { reason: record.reason } : {}),
        ...(record.result != null ? { result: record.result } : {}),
        ...(record.retry === true ? { retry: true } : {}),
        // S23: consumption (for example tokens) is kept next to the attempt; absent or malformed values add nothing.
        ...(record.consumption && typeof record.consumption === 'object' && !Array.isArray(record.consumption) ? { consumption: record.consumption } : {}),
        ...(record.expiresAt ? { expiresAt: record.expiresAt } : {}),
        ...(record.exec ? { exec: record.exec } : {}) } : {}) };
    if (source === 'launch') await assertModelCapRoom({ lines, now: at, task, record, homeDir, projectRoot, deps: { modelCapCatalog } });
    // One write of one complete line. A torn tail left by a crash (no trailing newline) is closed first, so the new row never
    // glues onto it and both stay separately readable or ignorable.
    const handle = await open(path, 'a');
    try { await handle.write((text && !text.endsWith('\n') ? '\n' : '') + JSON.stringify(row) + '\n'); await handle.sync(); }
    finally { await handle.close(); }
    return row;
  } finally {
    await releaseLedgerLock(lock, token);
  }
}

/**
 * Fence: true ownership of the ledger lock is the owner token in the lock directory. A writer whose callback outlived the stale-lock
 * window may have been displaced by another process; it must not write on a view that the new owner has already moved past.
 */
async function assertLockOwned(lock, token) {
  const owner = await readFile(join(lock, 'owner'), 'utf8').catch(() => null);
  if (owner !== token) throw Object.assign(new Error('Launch ledger lock was lost during the transaction; nothing was written.'), { code: 'lock_lost' });
}

/**
 * One locked read-decide-append transaction over any JSONL ledger, on the same lock as appendLedgerRecord (no second locking
 * implementation). `fn(rows)` receives every parsed row (unparsable lines are skipped) while the lock is held and returns
 * `{ append: [rows], result, retain }`:
 *   - `append` is written in ONE write call followed by fsync; a torn tail left by a crash is closed first. If the write fails, writes
 *     fewer bytes than asked (`short_write`) or the fsync fails, the file is truncated back to its pre-transaction size (best effort), so a
 *     failed transaction leaves no row behind. A callback that throws appends nothing.
 *   - `retain(row)` (optional) drops the rows it rejects, and every unparsable line, through an atomic rewrite before the append.
 * Fencing: after `fn` returns and before ANY write (also before a retain rewrite, and before handing back a result) the lock directory must
 * still carry this transaction's owner token; if another process took the lock over (a callback slower than the stale-lock window), the
 * transaction throws `lock_lost` and writes nothing. The check narrows the displacement window to the gap between the check and the write;
 * it is not a kernel lock, so callbacks must stay far shorter than the stale window (30 s) and do their slow I/O outside the transaction.
 * `now` clocks the LOCK only (stale-lock judgment against file mtimes); keep it the real clock, never a logical test clock.
 * `fn` also receives `{ fence }`, the same ownership check, for a callback that must do its own file operations under the lock.
 * `fsOps.open` is an internal fault-injection seam. Returns `result`.
 */
export async function withLedgerTransaction(path, fn, { now = Date.now, onStaleLock, fsOps = {} } = {}) {
  const openFile = fsOps.open ?? open;
  const lock = path + '.lock';
  await mkdir(dirname(path), { recursive: true });
  const token = await acquireLedgerLock(lock, now, onStaleLock);
  try {
    let text = await readText(path);
    const entries = text.split('\n').filter(Boolean).map(line => ({ line, row: parseLine(line) }));
    const isRow = entry => entry.row !== null && typeof entry.row === 'object';
    const { append = [], result, retain } = (await fn(entries.filter(isRow).map(entry => entry.row), { fence: () => assertLockOwned(lock, token) })) ?? {};
    await assertLockOwned(lock, token);
    if (typeof retain === 'function') {
      const kept = entries.filter(entry => isRow(entry) && retain(entry.row));
      if (kept.length !== entries.length) {
        text = kept.length ? kept.map(entry => entry.line).join('\n') + '\n' : '';
        await writeAtomicText(path, text);
      }
    }
    if (!append.length) return result;
    const payload = (text && !text.endsWith('\n') ? '\n' : '') + append.map(row => JSON.stringify(row)).join('\n') + '\n';
    const size = (await stat(path).catch(() => null))?.size ?? 0;
    const handle = await openFile(path, 'a');
    try {
      try {
        const written = await handle.write(payload);
        if (written?.bytesWritten !== Buffer.byteLength(payload)) {
          throw Object.assign(new Error(`Short write to the ledger (${written?.bytesWritten ?? 'unknown'} of ${Buffer.byteLength(payload)} bytes); rolled back.`), { code: 'short_write' });
        }
        await handle.sync();
      } catch (error) {
        try { await handle.truncate(size); } catch { /* rollback is best effort; a torn or surplus tail is ignored by every reader */ }
        throw error;
      }
    } finally { await handle.close(); }
    return result;
  } finally {
    await releaseLedgerLock(lock, token);
  }
}

export async function runRecordLaunchCli(options, deps = {}) {
  const log = deps.log ?? console.log;
  try {
    for (const key of ['agent', 'adapter', 'model']) {
      if (typeof options[key] !== 'string' || !options[key].trim()) throw new Error(`Missing --${key}. Use kairo team record-launch --agent NAME --adapter ID --model ID.`);
    }
    // L26: an applied effort is recorded only by team exec, where it is bound to the launch; a caller can never declare one here (the CLI parser refuses it too).
    if (options.effortApplied !== undefined && options.effortApplied !== false) throw new Error('--effort-applied only accepts false on record-launch: an applied effort is recorded by team exec, where it is bound to the launch.');
    const projectRoot = await (deps.resolveRoot ?? resolveProjectRoot)(options.cwd);
    const role = agentNameToRole(loadProjectRoleCatalog({ projectRoot })).byAgent.get(options.agent);
    if (!role) throw new Error(`Unknown agent "${options.agent}" in the project role catalog.`);
    const homeDir = deps.homeDir ?? resolveHomeDir();
    // A launch through the user's acknowledged manual seat is marked by the core, with or without a contract: the seat is read here, never taken from
    // the caller. A governed launch of the evidence class never goes through such a seat (it is P12 on verified capability).
    const markers = options.launchClass !== 'evidence' && await acknowledgedSeatLaunch(homeDir, projectRoot, { role, adapterId: options.adapter, modelId: options.model })
      ? { override: true, capabilityUsed: 'unverified' } : {};
    // S6 (L11): a launch on the selected official team's provisional seat is marked by the core here too, whatever class the caller
    // declared: the hook records official launches through this command, not through team exec, and earns no verified credit.
    // When the official seat cannot be read now, a launch that would otherwise count as evidence is marked too (fail closed).
    const official = await officialProvisionalLaunch(homeDir, projectRoot, { role, adapterId: options.adapter, modelId: options.model }, deps);
    if (official === true || (official === null && !isOperationalLedgerRow({ launchClass: options.launchClass }))) markers.provisional = true;
    return await appendLaunchRecord(homeDir, projectRoot, {
      role, agent: options.agent, adapterId: options.adapter, modelId: options.model, ...identityFromOptions(options, options.trackIdentity ? agentFileModel({ agent: options.agent, projectRoot, userHome: deps.userHome ?? homedir() }) : null), ...configuredLaunchFields({ agent: options.agent, projectRoot, userHome: deps.userHome ?? homedir() }), ...markers,
      taskId: options.taskId, executionId: options.executionId,
      launchClass: options.launchClass, requestedProvider: options.requestedProvider, selectedProvider: options.selectedProvider,
      selectionMode: options.selectionMode, recommendedModelId: options.recommendedModel, reassignmentCode: options.reassignmentCode,
      ...(options.effortApplied === false ? { requestedEffort: options.requestedEffort, effortApplied: false } : {}),
    });
  } catch (error) {
    log(error.message);
    // Invariant D: a failed append is a structured, bounded marker beside the message, never silence.
    if (/busy|EISDIR|EACCES|EPERM|EIO|ENOSPC|EROFS/.test(`${error.message} ${error.code ?? ''}`)) (deps.error ?? console.error)(JSON.stringify({ schema: 'kairo.persistence-failure/v1', surface: 'launch-ledger', reason: /busy/i.test(error.message) ? 'lock_timeout' : 'io_error', code: error.code ?? null, recorded: false }));
    process.exitCode = 1;
    return null;
  }
}

/** Closed set of session verdicts an exec outcome may carry: the provider proved a subscription session, or could not be asked. */
export const EXEC_SESSION_STATES = Object.freeze(['verified', 'unverified']);

/**
 * Explicit lifecycle column of an exec outcome: only known keys (the launch facts included), an explicit null for an unverified confirmed model, and a state that
 * agrees with the legacy status (a failed state can never sit on a completed row, and a completed state never on a failed one).
 */
function execColumn(exec, status) {
  if (!exec || typeof exec !== 'object' || Array.isArray(exec)) throw new Error('Invalid exec facts.');
  if (!EXEC_STATES.includes(exec.state) || exec.state === 'unknown' || exec.state === 'launched') throw new Error(`Invalid exec state "${exec.state}".`);
  if (exec.reasonCode !== undefined && !EXEC_REASON_CODES.includes(exec.reasonCode) && exec.reasonCode !== 'launch_error') throw new Error(`Invalid exec reason code "${exec.reasonCode}".`);
  if ((exec.state === 'completed') !== (status === 'completed') || (exec.state !== 'completed' && !['failed', 'exhausted'].includes(status))
      || (exec.state !== 'failed' && exec.state !== 'completed' && STATE_TO_STATUS[exec.state] !== status)) throw new Error(`Exec state "${exec.state}" does not agree with status "${status}".`);
  const text = value => typeof value === 'string' && value ? value.slice(0, 200) : null;
  const int = value => Number.isInteger(value) ? value : null;
  return { state: exec.state, ...(exec.reasonCode ? { reasonCode: exec.reasonCode } : {}), provider: text(exec.provider), requestedModel: text(exec.requestedModel),
    confirmedModel: text(exec.confirmedModel), exitCode: int(exec.exitCode), signal: text(exec.signal), forced: exec.forced === true, durationMs: int(exec.durationMs),
    ...(EXEC_SESSION_STATES.includes(exec.session) ? { session: exec.session } : {}),
    // Optional private link to the provider session (thread id, CLI version). Only a canonical link is kept: a malformed one is
    // dropped, never repaired, and never costs the outcome row.
    ...(sessionLinkProblem(exec.sessionRef) === null ? { sessionRef: canonicalSessionLink(exec.sessionRef) } : {}),
    // Stage 02 Unit 6 (carry-over of S5): host, transport and the authorized, dispatched and client-reported model, additive and only
    // when valid (sanitizeLaunchFacts, the same rule the trace row and the effective-launch reader apply); older rows read unchanged.
    ...sanitizeLaunchFacts(exec) };
}

const SESSION_LINK_KEYS = ['threadId', 'threadIdState', 'providerCliVersion', 'providerCliVersionSource'];
const canonicalSessionLink = link => Object.fromEntries(SESSION_LINK_KEYS.map(key => [key, link[key]]));
/** A row without its private session link, for every default reader and output; the link is shown only by explicit inspection. */
function withoutSessionRef(row) {
  if (!row?.exec || !Object.hasOwn(row.exec, 'sessionRef')) return row;
  const { sessionRef, ...exec } = row.exec;
  return { ...row, exec };
}

/** Exhaustion markers are immutable observations, not launch counts. */
export async function appendOutcomeRecord(homeDir, projectRoot, record, deps = {}) {
  if (!['completed', 'failed', 'exhausted'].includes(record.status)) throw new Error('Invalid --status. Use completed|failed|exhausted.');
  if (record.result != null && !['pass', 'fail'].includes(record.result)) throw new Error('Invalid --result. Use pass|fail.');
  if (record.exec !== undefined) record = { ...record, exec: execColumn(record.exec, record.status) };
  const at = (deps.now ?? Date.now)();
  let expiresAt;
  if (record.status === 'exhausted') {
    const samples = await (deps.readUsageSamples ?? readUsageSamples)(homeDir, record.adapterId, { now: () => at });
    const current = samples.filter(row => row.window === '5h' && row.timestamp <= at
      && row.resetsAt > at && row.resetsAt <= at + 5 * 3600000)
      .sort((a, b) => b.timestamp - a.timestamp)[0];
    let reset = current?.resetsAt;
    if (!reset) {
      // This is the same project-local cache read by `team route`; no probes.
      let cache;
      try { cache = JSON.parse(await readText(join(dirname(launchLedgerPath(homeDir, projectRoot)), 'routing-input-cache.json'))); }
      catch { cache = null; }
      if (cache?.schema === 'kairo.routing-input-cache/v2' && Number.isFinite(cache.generatedAt)
          && cache.generatedAt <= at && at - cache.generatedAt <= 30 * 60000) {
        const window = cache.providerCapacity?.[record.adapterId]?.quotaWindows?.find(row => /5h|session/i.test(row.kind ?? row.window));
        const value = window?.resetsAtIso ?? window?.resetsAt;
        const time = typeof value === 'number' ? value : Date.parse(value);
        if (time > at && time <= at + 5 * 3600000) reset = time;
      }
    }
    expiresAt = new Date(reset ?? at + 30 * 60000).toISOString();
  }
  const row = await appendLedgerRecord(homeDir, projectRoot, { ...record, expiresAt }, 'outcome', { ...deps, now: () => at });
  if (record.status === 'exhausted' && record.adapterId === 'cursor') await invalidateExhaustedCursorPool(homeDir, record.modelId, deps);
  return row;
}

/** A real limit hit outranks the cached probe: drop only that pool's entry now. Fail-open. */
async function invalidateExhaustedCursorPool(homeDir, modelId, deps) {
  try {
    const pool = classifyCursorPool({ id: modelId });
    const cache = await (deps.readCursorAccessCache ?? readCursorAccessCache)(homeDir);
    if (!cache?.pools || !(pool in cache.pools)) return;
    await (deps.writeCursorAccessCache ?? writeCursorAccessCache)(homeDir, invalidateCursorPoolAccess(cache, pool));
  } catch { /* cache hygiene must never fail outcome recording */ }
}

/** Read-only, account-provider markers within this project's ledger scope. */
export async function readExhaustionMarkers(homeDir, projectRoot, { now = Date.now } = {}) {
  const at = now(), markers = {};
  for (const row of (await readText(launchLedgerPath(homeDir, projectRoot))).split('\n').map(parseLine)) {
    const expiry = Date.parse(row?.expiresAt), observed = Date.parse(row?.at);
    if (row?.source !== 'outcome' || row.status !== 'exhausted'
        || typeof row.adapterId !== 'string' || !row.adapterId || !Number.isFinite(observed)
        || observed > at || !(expiry > at) || expiry <= observed || expiry - observed > 5 * 3600000) continue;
    if (!markers[row.adapterId] || markers[row.adapterId].expiresAt < expiry) {
      markers[row.adapterId] = { expiresAt: expiry, reason: row.reason ?? 'Provider usage limit reached.' };
    }
  }
  return markers;
}

export async function runRecordOutcomeCli(options, deps = {}) {
  const log = deps.log ?? console.log;
  try {
    for (const key of ['agent', 'adapter', 'model', 'status']) {
      if (typeof options[key] !== 'string' || !options[key].trim() || options[key].startsWith('--')) throw new Error(`Missing --${key}. Use kairo team record-outcome --agent NAME --adapter ID --model ID --status completed|failed|exhausted.`);
    }
    if (!['completed', 'failed', 'exhausted'].includes(options.status)) throw new Error('Invalid --status. Use completed|failed|exhausted.');
    const projectRoot = await (deps.resolveRoot ?? resolveProjectRoot)(options.cwd);
    const role = agentNameToRole(loadProjectRoleCatalog({ projectRoot })).byAgent.get(options.agent);
    if (!role) throw new Error(`Unknown agent "${options.agent}" in the project role catalog.`);
    return await appendOutcomeRecord(deps.homeDir ?? resolveHomeDir(), projectRoot, {
      role, agent: options.agent, adapterId: options.adapter, modelId: options.model,
      status: options.status, reason: options.reason, result: options.result, retry: options.retry,
      taskId: options.taskId, executionId: options.executionId,
      ...identityFromOptions(options),
    }, deps);
  } catch (error) {
    log(error.message);
    process.exitCode = 1;
    return null;
  }
}

// New observability columns must not change attribution keys or reader projections.
// claimedTaskId (S98 R2) is such a column: it may deny credit later and must never move an outcome key.
function withoutTaskIdentity({ taskId, taskIdStatus, executionId, claimedTaskId, ...row }) { return row; }

/** Stable references also cover legacy outcomes with no identifier. `raw`, when given, maps each outcome key to the row's own executionId, taskId and launch fields. */
function attributedOutcomes(text, raw = null) {
  const occurrences = new Map();
  const outcomes = new Map();
  for (const line of text.split('\n').filter(Boolean)) {
    const row = parseLine(line);
    if (row?.source === 'outcome' && Number.isFinite(Date.parse(row.at))) {
      const legacy = withoutTaskIdentity(row);
      const keyLine = ['taskId', 'taskIdStatus', 'executionId', 'claimedTaskId'].some(key => key in row) ? JSON.stringify(legacy) : line;
      const hash = createHash('sha256').update(keyLine).digest('hex');
      const ordinal = occurrences.get(hash) ?? 0;
      occurrences.set(hash, ordinal + 1);
      outcomes.set(`${hash}:${ordinal}`, legacy);
      raw?.set(`${hash}:${ordinal}`, { executionId: validExecutionId(row.executionId), taskId: typeof row.taskId === 'string' ? row.taskId : null });
    } else if (row?.source === 'verdict' && ['pass', 'fail'].includes(row.result)) {
      const outcome = outcomes.get(row.outcomeKey);
      if (outcome && outcome.result == null && outcome.agent === row.agent) {
        outcomes.set(row.outcomeKey, { ...outcome, result: row.result,
          ...(row.retry === true ? { retry: true } : {}) });
      }
    }
  }
  return outcomes;
}

/** Read attributed outcomes without converting verdicts into extra task counts. */
export async function readOutcomeRecords(homeDir, projectRoot, { showSession = false } = {}) {
  const text = await readText(launchLedgerPath(homeDir, projectRoot));
  const all = text.split('\n').map(parseLine).filter(Boolean);
  // L2 U1: an outcome of an execution whose agent definition dispatched another identity than the requested one carries the configured identity, so no credit moves to the requested model.
  const raw = new Map();
  const rows = [...attributedOutcomes(text, raw)].map(([key, row]) => {
    // The outcome keeps its legacy shape (no execution id); the id is only the key that finds its attribution.
    const executionId = raw.get(key)?.executionId;
    return executionId && configuredDiffers(withAttribution({ ...row, executionId }, all)) ? { ...row, ...configuredFacts(withAttribution({ ...row, executionId }, all)) } : row;
  });
  return showSession ? rows : rows.map(withoutSessionRef);
}

/**
 * State of a pending-verdict row as the record itself proves it: the explicit lifecycle state when present, otherwise the legacy
 * status. A row whose status cannot be read (legacy gaps, foreign values) is 'unknown' and is listed, never dropped or promoted.
 */
function recordedState(row) {
  if (EXEC_STATES.includes(row.exec?.state) && row.exec.state !== 'unknown') return row.exec.state;
  return ['completed', 'failed'].includes(row.status) ? row.status : 'unknown';
}

/** Outcomes still awaiting a verdict, each with its state, reason and execution reference. Read-only; legacy rows are untouched. */
export async function readPendingVerdicts(homeDir, projectRoot, { showSession = false } = {}) {
  const raw = new Map();
  const outcomes = attributedOutcomes(await readText(launchLedgerPath(homeDir, projectRoot)), raw);
  return [...outcomes].filter(([, row]) => row.result == null && row.status !== 'exhausted')
    .map(([key, row]) => ({ ...(showSession ? row : withoutSessionRef(row)), verdict: 'pending', state: recordedState(row), executionId: raw.get(key).executionId }));
}

export async function runVerdictCli(options, deps = {}) {
  const log = deps.log ?? console.log;
  try {
    if (!options.pending && !['pass', 'fail'].includes(options.result)) throw new Error('Invalid --result. Use pass|fail.');
    if (options.pending && (options.agent != null || options.result != null || options.retry || options.executionId !== undefined)) {
      throw new Error('Use --pending without --agent, --result, --retry or --execution-id.');
    }
    if (options.executionId !== undefined && !validExecutionId(options.executionId)) throw new Error('Invalid --execution-id.');
    const projectRoot = await (deps.resolveRoot ?? resolveProjectRoot)(options.cwd);
    const homeDir = deps.homeDir ?? resolveHomeDir();
    if (options.pending) {
      // The provider session link is private: it is read and shown only when --show-session asks for it.
      const showSession = options.showSession === true;
      const rows = await readPendingVerdicts(homeDir, projectRoot, { showSession });
      // The Identity column appears only when a row carries identity evidence; State, Reason and Execution are appended after the legacy columns.
      const withIdentity = rows.some(hasIdentity);
      const cell = value => String(value ?? '').replace(/[\t\r\n]+/g, ' ').trim() || '-';
      log(options.json ? JSON.stringify(rows) : rows.length
        ? [`Agent\tModel\tFinished${withIdentity ? '\tIdentity' : ''}\tState\tReason\tExecution${showSession ? '\tSession' : ''}`, ...rows.map(row => `${row.agent}\t${row.modelId}\t${row.at}${withIdentity ? `\t${hasIdentity(row) ? identityLabel(row) : '-'}` : ''}\t${row.state}\t${cell(row.reason)}\t${cell(row.executionId)}${showSession ? `\t${cell(row.exec?.sessionRef ? (row.exec.sessionRef.threadId ?? row.exec.sessionRef.threadIdState) : null)}` : ''}`)].join('\n')
        : 'No pending verdicts.');
      return rows;
    }
    if (typeof options.agent !== 'string' || !options.agent.trim() || options.agent.startsWith('--')) {
      throw new Error('Missing --agent. Use kairo team verdict --agent NAME --result pass|fail.');
    }
    // The ledger may hold names the catalog lacks (for example transport wrappers); a pending outcome is enough.
    const hasPending = (await readOutcomeRecords(homeDir, projectRoot)).some(row => row.agent === options.agent && row.result == null && row.status !== 'exhausted');
    if (!hasPending && !agentNameToRole(loadProjectRoleCatalog({ projectRoot })).byAgent.has(options.agent)) {
      throw new Error(`Unknown agent "${options.agent}" in the project role catalog.`);
    }
    // The agent name alone never correlates credit: --execution-id selects the pending outcome by its raw row executionId.
    const bound = options.executionId;
    const selectPending = text => {
      const raw = new Map();
      const outcomes = [...attributedOutcomes(text, raw)];
      if (bound !== undefined && !outcomes.some(([key]) => raw.get(key).executionId === bound)) throw new Error(`Unknown execution id "${bound}".`);
      const pending = outcomes.filter(([key, row]) => row.agent === options.agent && row.result == null && row.status !== 'exhausted'
        && (bound === undefined || raw.get(key).executionId === bound));
      const latest = pending.at(-1);
      if (!latest) throw new Error(bound === undefined ? `No pending outcome for agent "${options.agent}".` : `No pending outcome for agent "${options.agent}" with execution id "${bound}".`);
      return { latest, task: raw.get(latest[0]) };
    };
    // Admission is recomputed now, through the same predicate, and stored without ever refusing the verdict.
    // Verdict is a core command, so the file alone decides here.
    let admission;
    if (bound !== undefined) {
      const { latest: [, outcome], task } = selectPending(await readText(launchLedgerPath(homeDir, projectRoot)));
      // Governance trouble never refuses a verdict (S96): the result is recorded unchanged with fixed no-credit metadata.
      try {
        const governance = await (deps.loadGovernance ?? (() => import('./task-governance.js')))();
        const gate = await (deps.evaluateReviewAdmission ?? governance.evaluateReviewAdmission)({ homeDir, projectRoot, taskId: task.taskId ?? undefined,
          role: outcome.role, provider: outcome.adapterId, model: outcome.modelId, declared: true,
          // The same lazy reader as the exec gate; it is read only when the reviewer wrote for the task's own provider.
          models: async () => (await import('./team-exec.js')).readReviewerModelList({ cwd: projectRoot, readCatalogs: deps.readCatalogs }) },
        { readProjectStrategy: deps.readProjectStrategy });
        admission = governance.admissionRecord(gate);
        if (gate.contract.state === 'invalid') (deps.error ?? console.error)(`Admission contract configuration is invalid (${gate.contract.reason}); admission is inactive and earns no credit through this route.`);
      } catch {
        admission = { state: 'unavailable', decision: 'ADMISSION_UNAVAILABLE', reason: 'admission_unavailable', excludedProviders: [] };
      }
    }
    // Select and append inside the same lock: simultaneous verdicts cannot claim one outcome.
    const row = await appendLedgerRecord(homeDir, projectRoot, text => {
      const { latest: [outcomeKey, outcome], task } = selectPending(text);
      return { ...outcome, outcomeKey, result: options.result, retry: options.retry === true || outcome.retry === true,
        ...(bound !== undefined ? { executionId: bound, taskId: task.taskId, admission } : {}) };
    }, 'verdict', deps);
    log(options.json ? JSON.stringify(row) : `Verdict ${row.result}: ${row.agent} (${identityLabel(row)}).`);
    return row;
  } catch (error) {
    log(options.json ? JSON.stringify({ decision: 'ERROR', message: error.message }) : error.message);
    process.exitCode = 1;
    return null;
  }
}


/** Pair legacy records in append order; each outcome consumes one preceding launch. */
export async function readRunningLaunches(homeDir, projectRoot, { now = Date.now } = {}) {
  const pending = [];
  const ordinals = new Map();
  const rows = (await readText(launchLedgerPath(homeDir, projectRoot))).split('\n').map(parseLine);
  const at = now();
  for (const input of rows) {
    const row = input && withoutTaskIdentity(input);
    if (!row || !['launch', 'outcome'].includes(row.source) || !Number.isFinite(Date.parse(row.at))
      || Date.parse(row.at) > at || ![row.role, row.agent, row.adapterId, row.modelId].every(v => typeof v === 'string' && v)) continue;
    if (row.source === 'launch') {
      const hash = createHash('sha256').update(JSON.stringify(row)).digest('hex');
      const ordinal = ordinals.get(hash) ?? 0;
      ordinals.set(hash, ordinal + 1);
      pending.push({ ...row, id: `${hash}:${ordinal}` });
    }
    else if (['completed', 'failed', 'exhausted'].includes(row.status)) {
      const match = pending.findIndex(item => item.role === row.role && item.agent === row.agent
        && item.adapterId === row.adapterId && item.modelId === row.modelId && Date.parse(item.at) <= Date.parse(row.at));
      if (match >= 0) pending.splice(match, 1);
    }
  }
  const result = { running: [], abandoned: [] };
  for (const row of pending) {
    const elapsedMs = at - Date.parse(row.at);
    const abandoned = elapsedMs > 2 * 3600000;
    result[abandoned ? 'abandoned' : 'running'].push({ ...row, elapsedMs, status: abandoned ? 'possibly abandoned' : 'running' });
  }
  return result;
}

/** Launches per model and provider: today (local calendar day) and the last 7 days. */
/** The model attribution of consumption whose model nothing proved (a launch that ran under another identity than the requested one). */
export const UNKNOWN_MODEL = 'unknown';
export async function readModelDistribution(homeDir, projectRoot, { now = Date.now } = {}) {
  const at = now();
  const dayStart = new Date(at); dayStart.setHours(0, 0, 0, 0);
  const windows = { today: dayStart.getTime(), last7Days: at - 7 * 86400000 };
  const counts = { today: new Map(), last7Days: new Map() };
  const all = (await readText(launchLedgerPath(homeDir, projectRoot))).split('\n').map(parseLine);
  for (const plain of all) {
    const row = withAttribution(plain, all);
    const time = Date.parse(row?.at);
    if (row?.source !== 'launch' || !Number.isFinite(time) || time > at
      || ![row.adapterId, row.modelId].every(v => typeof v === 'string' && v)) continue;
    // L2 U1: a launch whose agent definition dispatched another identity than the requested one is no consumption of the requested model, and nothing proved the
    // configured model either. It is still consumption: it is kept, under the provider that was configured and the model attribution 'unknown', never dropped.
    const unattributed = configuredDiffers(row);
    for (const [name, start] of Object.entries(windows)) {
      if (time < start) continue;
      const key = unattributed ? `${UNKNOWN_MODEL}\u0000${row.configuredProvider ?? row.adapterId}` : `${row.modelId}\u0000${row.adapterId}`;
      counts[name].set(key, (counts[name].get(key) ?? 0) + 1);
    }
  }
  const list = map => [...map].map(([key, launches]) => {
    const [modelId, adapterId] = key.split('\u0000');
    return { modelId, adapterId, launches };
  }).sort((a, b) => b.launches - a.launches);
  return { today: list(counts.today), last7Days: list(counts.last7Days) };
}
