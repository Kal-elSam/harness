// Read-only authorship evidence for one Architect task (S96 U2, S98 slice B).
// It correlates existing ledger and trace rows. It can only deny: an empty
// writers list means authorship unknown, never "no author". It takes no lock,
// writes nothing and never reads providerEvidence. A missing row never proves
// that an execution did not happen.
import { readFile } from 'node:fs/promises';
import { launchLedgerPath, isOperationalLedgerRow, authorFacts, withAttribution } from './launch-ledger.js';
import { routingTracePath, isOperationalTraceRow } from './routing-trace.js';
import { readCanonicalTaskRecord } from '../architect/architect-store.js';
import { assertTaskId } from '../architect/architect-types.js';
import { loadProjectRoleCatalog, agentNameToRole, isGentleOwnedActor } from '../intelligence/role-catalog.js';
import { roleIdsOnRead } from '../intelligence/role-registry.js';

const RETENTION_MS = 8 * 86400000;
// Roles that write besides registry builder true. Anything unresolved also counts as writing.
export const WRITING_ROLES = Object.freeze(['Documenter', 'DevOps', 'Test Designer']);
const TRACE_LAUNCH_SOURCES = new Set(['hook', 'exec', 'architect']);
const ANOMALY_STATUSES = new Set(['invalid', 'not_found', 'unreadable']);
const ENDED_OUTCOMES = new Set(['completed', 'failed', 'exhausted', 'stopped']);

const empty = (taskId, taskIdStatus, coverage) => ({
  taskId, taskIdStatus, writers: [], unknownProviderWriters: 0, excludedProviders: [],
  coverage, anomaliesInInterval: 0, unlinkedInInterval: 0, relatedAnomalies: [], unattributedWrites: [],
});

// Never throws: a failed read or an unparseable line marks the source unreadable.
export async function readJsonlRows(path) {
  let text;
  try { text = await readFile(path, 'utf8'); } catch (error) {
    return error?.code === 'ENOENT' ? { rows: [], unreadable: false } : { rows: [], unreadable: true };
  }
  const rows = [];
  let unreadable = false;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (row && typeof row === 'object' && !Array.isArray(row)) rows.push(row); else unreadable = true;
    } catch { unreadable = true; }
  }
  return { rows, unreadable };
}

const str = value => typeof value === 'string' && value.trim() ? value : null;

// Resolved writing verdict for a row's own role or agent, or null when unresolved.
function ownVerdict(row, catalog, byAgent) {
  // A bypass-eligible name never counts as a Reviewer (S97): a linked launch under it is a writer, which can only deny.
  if (isGentleOwnedActor(row.role) || isGentleOwnedActor(row.agent)) return true;
  const registry = catalog?.registry ?? {};
  const known = role => typeof role === 'string' && roleIdsOnRead(role).some(id => Object.hasOwn(registry, id));
  let role = row.role;
  if (!known(role) || role === 'task') role = byAgent?.get(row.agent);
  if (!known(role)) return null;
  return roleIdsOnRead(role).some(id => registry[id]?.builder === true || WRITING_ROLES.includes(id));
}

// Roles resolve per execution: a wrapper exec row carries no role, so it takes the
// verdicts of rows with the same executionId and of its parent execution. Any
// resolved writing verdict wins; with nothing resolved the row counts as writing.
function writingVerdicts(rows, catalog, byAgent) {
  const byExecution = new Map();
  for (const row of rows) {
    const id = str(row.executionId), verdict = ownVerdict(row, catalog, byAgent);
    if (id && verdict !== null) byExecution.set(id, [...(byExecution.get(id) ?? []), verdict]);
  }
  return new Map(rows.map(row => {
    const own = ownVerdict(row, catalog, byAgent);
    if (own !== null) return [row, own];
    const id = str(row.executionId), parent = str(row.parentExecutionId);
    const correlated = [...(id ? byExecution.get(id) ?? [] : []), ...(parent ? byExecution.get(parent) ?? [] : [])];
    return [row, correlated.length ? correlated.some(Boolean) : true];
  }));
}

export async function readTaskAuthorship(homeDir, projectRoot, taskId, deps = {}) {
  const now = (deps.now ?? Date.now)();
  let valid = true;
  try { assertTaskId(taskId); } catch { valid = false; }
  if (!valid) return empty(taskId, 'invalid', 'unreadable');
  let record;
  try { record = await (deps.readTaskRecord ?? readCanonicalTaskRecord)(projectRoot, taskId); }
  catch { return empty(taskId, 'unreadable', 'unreadable'); }
  if (!record) return empty(taskId, 'not_found', 'unreadable');

  let catalog = deps.catalog ?? null, byAgent = null;
  try { catalog ??= loadProjectRoleCatalog({ projectRoot }); byAgent = agentNameToRole(catalog).byAgent; } catch { /* unresolved agents count as writing */ }

  const [ledger, trace] = await Promise.all([
    readJsonlRows(launchLedgerPath(homeDir, projectRoot)), readJsonlRows(routingTracePath(homeDir, projectRoot)),
  ]);
  const created = Date.parse(record.status?.createdAt);
  // A caller that lost trace rows says so on its next successful write (persistence.priorFailures). A lost row may have been a
  // launch, so from the task's creation on the window is incomplete: it holds the task and never clears an exclusion or grants credit.
  const persistenceLoss = trace.rows.some(row => Number.isInteger(row.persistence?.priorFailures) && row.persistence.priorFailures > 0 && Date.parse(row.at) >= created);
  const coverage = ledger.unreadable || trace.unreadable ? 'unreadable'
    : !Number.isFinite(created) || now - created > RETENTION_MS ? 'truncated' : persistenceLoss ? 'persistence_loss' : 'window';

  const observed = new Set(trace.rows.filter(row => row.source === 'observation' && str(row.executionId)).map(row => row.executionId));
  const launches = [
    // L2 U1: a launch whose agent definition dispatches another provider than the requested one has two plausible authors and neither is proved: both enter the writers
    // (independence reads every author, so neither can later be the independent reviewer), the configured one with the identity its definition states, never as served.
    ...ledger.rows.filter(row => row.source === 'launch').flatMap(plain => {
      const row = withAttribution(plain, ledger.rows);
      const facts = authorFacts(row, ledger.rows), operational = isOperationalLedgerRow(row);
      const extra = facts.configuredProvider && facts.configuredProvider !== str(row.adapterId)
        ? [{ row, source: 'ledger', provider: facts.configuredProvider, operational, facts: { ...facts, provider: facts.configuredProvider, requestedModelId: null, effort: facts.configuredEffort ?? null, reportedModelId: null, servedModelId: null, servedIdentity: 'unconfirmed' }, configured: true }] : [];
      return [{ row, source: 'ledger', provider: str(row.adapterId), operational, facts }, ...extra];
    }),
    ...trace.rows.filter(row => TRACE_LAUNCH_SOURCES.has(row.source) && row.routingDecision?.kind !== 'denied')
      .map(row => ({ row, source: 'trace', provider: str(row.effectiveLaunch?.provider), operational: isOperationalTraceRow(row),
        // A trace row names the requested model of the launch only: it never carries a reported or served one.
        facts: { requestedModelId: str(row.effectiveLaunch?.model), effort: null, reportedModelId: null, servedModelId: null, servedIdentity: 'unconfirmed' } })),
  ];

  const verdicts = writingVerdicts(launches.map(entry => entry.row), catalog, byAgent);
  // Execution end time: the latest outcome-like row per executionId. No row means still open, never "never ran".
  const ended = new Map();
  for (const row of [...ledger.rows.filter(row => row.source === 'outcome'),
    ...trace.rows.filter(row => row.source === 'outcome' || (row.source === 'exec' && ENDED_OUTCOMES.has(row.outcome)))]) {
    const id = str(row.executionId), at = Date.parse(row.at);
    if (id && Number.isFinite(at) && at > (ended.get(id) ?? -Infinity)) ended.set(id, at);
  }
  const endedAt = id => ended.has(id) ? new Date(ended.get(id)).toISOString() : null;
  const linkedHere = row => row.taskIdStatus === 'linked' && row.taskId === taskId;
  const linkedExecutions = new Set(launches.filter(({ row }) => linkedHere(row) && str(row.executionId)).map(({ row }) => row.executionId));

  const relatedToTask = (row, executionId) => {
    const status = row.taskIdStatus, parent = str(row.parentExecutionId);
    return (executionId && linkedExecutions.has(executionId)) || (parent && linkedExecutions.has(parent))
      || (ANOMALY_STATUSES.has(status) && row.claimedTaskId === taskId);
  };
  const pairs = new Map(), unknown = new Map(), seen = new Set(), related = new Map(), unattributed = new Map();
  let anomaliesInInterval = 0, unlinkedInInterval = 0, anonymous = 0;
  for (const { row, source, provider, operational, facts, configured } of launches) {
    const executionId = str(row.executionId);
    const identity = executionId ?? `anon-${anonymous++}`;
    const at = Date.parse(row.at);
    if (Number.isFinite(created) && Number.isFinite(at) && at >= created && !seen.has(identity)) {
      seen.add(identity);
      if (row.taskIdStatus === 'absent') unlinkedInInterval++;
      else if (ANOMALY_STATUSES.has(row.taskIdStatus)) anomaliesInInterval++;
    }
    // T3.3: an operational or continuity row feeds distribution and telemetry only. Unlinked, it is never authorship, never a
    // related anomaly and never an exclusion (a bookkeeping row cannot exclude a provider from S5). A row that is linked to this
    // task yet labelled operational contradicts itself: it still counts as a writer, which can only deny.
    // S117 F1: unless a concrete R1/R2 relation to this task holds. A related operational row can only restrict (anomaly hold and
    // exclusion, as any related row); it still never becomes authorship or a review.
    if (operational && !linkedHere(row) && !relatedToTask(row, executionId)) continue;
    const writing = verdicts.get(row);
    if (!linkedHere(row)) {
      const status = row.taskIdStatus;
      if (status === 'linked' || (status !== 'absent' && !ANOMALY_STATUSES.has(status))) continue;
      // S98 relations. R1: the row shares or descends from an execution linked to this task. R2: it claimed this task.
      const parent = str(row.parentExecutionId);
      const relation = (executionId && linkedExecutions.has(executionId)) || (parent && linkedExecutions.has(parent)) ? 'R1'
        : ANOMALY_STATUSES.has(status) && row.claimedTaskId === taskId ? 'R2' : null;
      if (relation) {
        const known = related.get(identity);
        if (!known) related.set(identity, { executionId, relation, taskIdStatus: status, provider, providers: new Set(provider ? [provider] : []), writing, at: row.at });
        else {
          if (relation === 'R1') known.relation = 'R1';
          known.provider ??= provider; if (provider) known.providers.add(provider); known.writing ||= writing;
          if (Date.parse(row.at) < Date.parse(known.at)) known.at = row.at;
        }
      } else if (writing) {
        const known = unattributed.get(identity);
        if (!known) unattributed.set(identity, { executionId, kind: status === 'absent' ? 'UNLINKED' : 'ANOMALY', provider, at: row.at, endedAt: executionId ? endedAt(executionId) : null });
        else { known.provider ??= provider; if (Date.parse(row.at) < Date.parse(known.at)) known.at = row.at; }
      }
      continue;
    }
    if (!writing) continue;
    if (!provider) { unknown.set(identity, true); continue; }
    const key = `${identity}\0${provider}`;
    // 03A L3: provider, requested model, effort, reported and served model of the effective execution. The ledger row fills first; the trace row
    // only completes what is missing. A served model needs a confirming source (servedIdentityOf), never the requested or reported id.
    const entry = pairs.get(key) ?? { provider, executionId, source: [], level: 'DECLARED', at: row.at, observedEvidence: executionId ? observed.has(executionId) : false,
      requestedModelId: null, effort: null, reportedModelId: null, servedModelId: null, servedIdentity: 'unconfirmed' };
    for (const field of ['requestedModelId', 'effort', 'reportedModelId']) entry[field] ??= facts[field] ?? null;
    if (configured) { entry.basis = 'configured'; entry.configuredModelId ??= facts.configuredModelId ?? null; }
    if (facts.servedModelId && !entry.servedModelId) { entry.servedModelId = facts.servedModelId; entry.servedIdentity = 'confirmed'; }
    if (!entry.source.includes(source)) entry.source.push(source);
    if (Date.parse(row.at) < Date.parse(entry.at)) entry.at = row.at;
    pairs.set(key, entry);
  }
  const writers = [...pairs.values()].map(entry => ({ ...entry, source: [...entry.source].sort(), endedAt: entry.executionId ? endedAt(entry.executionId) : null }));
  const relatedAnomalies = [...related.values()].map(row => ({ ...row, providers: [...row.providers].sort() })).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  for (const row of relatedAnomalies) if (row.writing && !row.providers.length) unknown.set(row.executionId ?? `related-${row.at}`, true);
  const withProvider = new Set(writers.map(entry => entry.executionId).filter(Boolean));
  const unknownProviderWriters = [...unknown.keys()].filter(key => !withProvider.has(key)).length;
  // A related writing anomaly can only deny: its provider joins the exclusions, nothing else changes.
  const excluded = new Set([...writers.map(entry => entry.provider), ...relatedAnomalies.filter(row => row.writing).flatMap(row => row.providers)]);
  return {
    taskId, taskIdStatus: 'linked', writers, unknownProviderWriters,
    excludedProviders: [...excluded].sort(),
    coverage, anomaliesInInterval, unlinkedInInterval, relatedAnomalies,
    unattributedWrites: [...unattributed.values()].sort((a, b) => Date.parse(a.at) - Date.parse(b.at)),
  };
}

/**
 * 03A L3. Why the recorded authorship of a task cannot be taken as complete, in the vocabulary the task state and the launch decision
 * already use. An empty list means every writer is identified inside a complete window. A task that is not linked has no authorship.
 */
export function authorshipGaps(authorship) {
  if (!authorship || authorship.taskIdStatus !== 'linked') return ['task_not_linked'];
  const gaps = [];
  if (!authorship.writers?.length) gaps.push('no_writers');
  if (authorship.unknownProviderWriters > 0) gaps.push('unknown_provider_writer');
  if (authorship.coverage !== 'window') gaps.push(`coverage_${authorship.coverage}`);
  if (authorship.relatedAnomalies?.length) gaps.push('related_anomaly');
  return gaps;
}

/**
 * 03A L3. The effective authors of a change: every writer with the identities of its execution, plus the providers of related writing
 * anomalies (provider only). `complete` is false whenever authorshipGaps names a reason: an unknown or lost author is never "no author".
 * @returns {{ authors: object[], complete: boolean, gaps: string[] }}
 */
export function effectiveAuthors(authorship) {
  const gaps = authorshipGaps(authorship);
  if (!authorship || authorship.taskIdStatus !== 'linked') return { authors: [], complete: false, gaps };
  const authors = (authorship.writers ?? []).map(writer => ({ provider: writer.provider, requestedModelId: writer.requestedModelId ?? null, effort: writer.effort ?? null,
    reportedModelId: writer.reportedModelId ?? null, servedModelId: writer.servedModelId ?? null, executionId: writer.executionId ?? null,
    ...(writer.basis === 'configured' ? { basis: 'configured', configuredModelId: writer.configuredModelId ?? null } : {}) }));
  for (const anomaly of authorship.relatedAnomalies ?? []) {
    if (anomaly?.writing !== true) continue;
    for (const provider of anomaly.providers ?? []) {
      authors.push({ provider, requestedModelId: null, effort: null, reportedModelId: null, servedModelId: null, executionId: anomaly.executionId ?? null });
    }
  }
  return { authors, complete: gaps.length === 0, gaps };
}
