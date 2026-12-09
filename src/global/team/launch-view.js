// Read-only view of launches: joins the routing trace, the launch ledger and the verdict rows by execution id into kairo.effective-launch/v1
// records, and attaches a compact consumption summary when a kairo.consumption/v1 row exists for the execution. It spawns nothing, writes nothing
// and takes no lock. Old rows are shown as legacy; a missing piece is shown as missing.
import { readFile } from 'node:fs/promises';
import { resolveHomeDir } from '../paths.js';
import { resolveProjectRoot } from '../architect/architect-store.js';
import { launchLedgerPath } from './launch-ledger.js';
import { routingTracePath } from './routing-trace.js';
import { buildEffectiveLaunch } from './effective-launch.js';
import { consumptionBrief, consumptionSummary, parseSince, readConsumption } from './launch-consumption.js';

export const LAUNCH_LEGEND = 'recommended is not the executed model; reported is client-declared; served unknown unless attested.';
const TRACE_SOURCES = ['hook', 'exec', 'observation', 'outcome'];

async function readRows(path) {
  let text;
  try { text = await readFile(path, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  return text.split('\n').filter(Boolean).flatMap(line => { try { const row = JSON.parse(line); return row && typeof row === 'object' && !Array.isArray(row) ? [row] : []; } catch { return []; } });
}

/** One record per execution: the trace rows and ledger rows that share an execution id (a trace id for rows the hook wrote). */
export async function readLaunchViews(home, root, { now = Date.now(), since, role, limit } = {}) {
  const cutoff = parseSince(since, now);
  const [traceRows, ledgerRows, consumption] = await Promise.all([readRows(routingTracePath(home, root)), readRows(launchLedgerPath(home, root)), readConsumption(home, root, { now })]);
  const consumed = new Map(consumption.map(row => [row.executionId, row]));
  const groups = new Map();
  const group = key => { if (!groups.has(key)) groups.set(key, { traceRows: [], ledgerRows: [], verdictRows: [] }); return groups.get(key); };
  for (const row of traceRows) {
    const key = row.executionId ?? row.traceId;
    if (TRACE_SOURCES.includes(row.source) && typeof key === 'string') group(key).traceRows.push(row);
  }
  ledgerRows.forEach((row, index) => {
    if (row.source === 'verdict') return;
    if (!['launch', 'outcome'].includes(row.source)) return;
    const key = typeof row.executionId === 'string' ? row.executionId : row.source === 'launch' ? `ledger-legacy:${index}` : null;
    if (key === null) return;
    // An outcome whose launch is gone creates no launch of its own.
    if (row.source === 'outcome' && !groups.has(key)) return;
    group(key).ledgerRows.push(row);
  });
  // Verdicts join last, so a verdict never depends on where its launch sits in the file; an unbound or orphan verdict creates nothing.
  for (const row of ledgerRows) if (row.source === 'verdict' && typeof row.executionId === 'string') groups.get(row.executionId)?.verdictRows.push(row);
  const wanted = typeof role === 'string' && role.trim() ? role.trim().toLowerCase() : null;
  const records = [...groups.values()]
    .filter(entry => entry.traceRows.length || entry.ledgerRows.some(row => row.source === 'launch'))
    .map(entry => buildEffectiveLaunch(entry))
    .map(record => consumed.has(record.executionId) ? { ...record, consumption: consumptionSummary(consumed.get(record.executionId)) } : record)
    .filter(record => !wanted || record.role?.toLowerCase() === wanted)
    .filter(record => cutoff === null || (record.at && Date.parse(record.at) >= cutoff))
    .sort((a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0));
  return Number.isInteger(limit) && limit > 0 ? records.slice(-limit) : records;
}

/** One compact line: recommended -> requested [reassignment] -> reported [source]. The three are different identities and are never merged. */
export function formatLaunchLine(record) {
  const requested = record.requested ? `${record.requested.modelId}${record.requested.reassignment ? ` [${record.requested.reassignment.reasonCode}, ${record.requested.reassignment.provenance}]` : ''}` : '-';
  const ids = record.reported?.ids ?? [];
  const reported = ids.length ? `${ids.join(',')} [${(record.reported.sources ?? []).join(',')}]` : 'none';
  const verdict = record.outcome?.quality?.verdict;
  const warnings = (record.warnings ?? []).map(warning => warning.code);
  return [`${record.at ?? '-'} ${record.role ?? '-'} ${record.agent ?? '-'}`,
    `recommended ${record.recommended?.modelId ?? '-'} -> requested ${requested} -> reported ${reported}`,
    `identity ${record.identity?.status ?? 'unverified'}`, `mode ${record.selectionMode ?? 'unknown'}`,
    `outcome ${record.outcome?.status ?? 'unknown'}${verdict && verdict !== 'none' ? ` (${verdict})` : ''}`,
    ...(record.consumption ? [consumptionBrief(record.consumption)] : []),
    ...(warnings.length ? [`warn ${warnings.join(',')}`] : []), ...(record.legacy ? ['legacy'] : [])].join(' | ');
}

export async function runTeamLaunchesCli(options, deps = {}) {
  const log = deps.log ?? console.log;
  try {
    const home = deps.homeDir ?? resolveHomeDir();
    const root = await (deps.resolveRoot ?? resolveProjectRoot)(options.cwd);
    const records = await readLaunchViews(home, root, { now: (deps.now ?? Date.now)(), since: options.since, role: options.role, limit: options.limit });
    log(options.json ? JSON.stringify(records) : records.length ? [...records.map(formatLaunchLine), '', `Legend: ${LAUNCH_LEGEND}`].join('\n') : 'No launches recorded.');
    return records;
  } catch (error) {
    (deps.error ?? console.error)(error.message);
    process.exitCode = 1;
    return null;
  }
}
