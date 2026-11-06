// Read-only authorship evidence for one Architect task (S96 U2).
// It correlates existing ledger and trace rows. It can only deny: an empty
// writers list means authorship unknown, never "no author". It takes no lock,
// writes nothing and never reads providerEvidence.
import { readFile } from 'node:fs/promises';
import { launchLedgerPath } from './launch-ledger.js';
import { routingTracePath } from './routing-trace.js';
import { readTaskRecord } from '../architect/architect-store.js';
import { assertTaskId } from '../architect/architect-types.js';
import { loadProjectRoleCatalog, agentNameToRole } from '../intelligence/role-catalog.js';
import { roleIdsOnRead } from '../intelligence/role-registry.js';

const RETENTION_MS = 8 * 86400000;
// Roles that write besides registry builder true. Anything unresolved also counts as writing.
export const WRITING_ROLES = Object.freeze(['Documenter', 'DevOps', 'Test Designer']);
const TRACE_LAUNCH_SOURCES = new Set(['hook', 'exec', 'architect']);
const ANOMALY_STATUSES = new Set(['invalid', 'not_found', 'unreadable']);

const empty = (taskId, taskIdStatus, coverage) => ({
  taskId, taskIdStatus, writers: [], unknownProviderWriters: 0, excludedProviders: [],
  coverage, anomaliesInInterval: 0, unlinkedInInterval: 0,
});

// Never throws: a failed read or an unparseable line marks the source unreadable.
async function readRows(path) {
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
  try { record = await (deps.readTaskRecord ?? readTaskRecord)(projectRoot, taskId); }
  catch { return empty(taskId, 'unreadable', 'unreadable'); }
  if (!record) return empty(taskId, 'not_found', 'unreadable');

  let catalog = deps.catalog ?? null, byAgent = null;
  try { catalog ??= loadProjectRoleCatalog({ projectRoot }); byAgent = agentNameToRole(catalog).byAgent; } catch { /* unresolved agents count as writing */ }

  const [ledger, trace] = await Promise.all([
    readRows(launchLedgerPath(homeDir, projectRoot)), readRows(routingTracePath(homeDir, projectRoot)),
  ]);
  const created = Date.parse(record.status?.createdAt);
  const coverage = ledger.unreadable || trace.unreadable ? 'unreadable'
    : !Number.isFinite(created) || now - created > RETENTION_MS ? 'truncated' : 'window';

  const observed = new Set(trace.rows.filter(row => row.source === 'observation' && str(row.executionId)).map(row => row.executionId));
  const launches = [
    ...ledger.rows.filter(row => row.source === 'launch').map(row => ({ row, source: 'ledger', provider: str(row.adapterId) })),
    ...trace.rows.filter(row => TRACE_LAUNCH_SOURCES.has(row.source) && row.routingDecision?.kind !== 'denied')
      .map(row => ({ row, source: 'trace', provider: str(row.effectiveLaunch?.provider) })),
  ];

  const verdicts = writingVerdicts(launches.map(entry => entry.row), catalog, byAgent);
  const pairs = new Map(), unknown = new Map(), seen = new Set();
  let anomaliesInInterval = 0, unlinkedInInterval = 0, anonymous = 0;
  for (const { row, source, provider } of launches) {
    const executionId = str(row.executionId);
    const identity = executionId ?? `anon-${anonymous++}`;
    const at = Date.parse(row.at);
    if (Number.isFinite(created) && Number.isFinite(at) && at >= created && !seen.has(identity)) {
      seen.add(identity);
      if (row.taskIdStatus === 'absent') unlinkedInInterval++;
      else if (ANOMALY_STATUSES.has(row.taskIdStatus)) anomaliesInInterval++;
    }
    if (row.taskIdStatus !== 'linked' || row.taskId !== taskId || !verdicts.get(row)) continue;
    if (!provider) { unknown.set(identity, true); continue; }
    const key = `${identity}\0${provider}`;
    const entry = pairs.get(key) ?? { provider, executionId, source: [], level: 'DECLARED', at: row.at, observedEvidence: executionId ? observed.has(executionId) : false };
    if (!entry.source.includes(source)) entry.source.push(source);
    if (Date.parse(row.at) < Date.parse(entry.at)) entry.at = row.at;
    pairs.set(key, entry);
  }
  const writers = [...pairs.values()].map(entry => ({ ...entry, source: [...entry.source].sort() }));
  const withProvider = new Set(writers.map(entry => entry.executionId).filter(Boolean));
  const unknownProviderWriters = [...unknown.keys()].filter(key => !withProvider.has(key)).length;
  return {
    taskId, taskIdStatus: 'linked', writers, unknownProviderWriters,
    excludedProviders: [...new Set(writers.map(entry => entry.provider))].sort(),
    coverage, anomaliesInInterval, unlinkedInInterval,
  };
}
