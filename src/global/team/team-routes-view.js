// Additive hierarchy and presentation for the public routes command.
import { ROLE_REGISTRY } from '../intelligence/role-registry.js';
import { resolveOrchestratorWrites } from './orchestrator-writes.js';

export const sessionOrchestrator = () => ({ role: 'Master Orchestrator', model: 'session model', permission: 'read-only' });

/** Cell leaders are the registry's decision seats, not every analysis/review seat. */
export function routeSeat(role, proposal, registry = ROLE_REGISTRY) {
  const seat = proposal?.seats?.find(entry => entry.role === role);
  const entry = registry[role] ?? registry[seat?.extends];
  if (entry?.class === 'authority') return { cell: null, seatKind: 'authority' };
  const proposed = proposal?.cells?.find(cell => cell.seats?.includes(role));
  const id = proposed?.id ?? entry?.cell;
  const name = proposed?.name ?? (id ? id[0].toUpperCase() + id.slice(1) : null);
  const lead = entry?.class === 'coordination' || entry?.class === 'verification'
    || (entry?.class === 'analysis' && entry?.cell === 'design');
  return { cell: id ? { id, name } : null, seatKind: lead ? 'lead' : 'worker' };
}

const PROVIDER_LABEL = Object.freeze({ claude: 'Claude', codex: 'Codex' });
const CLAUDE_MODEL = /^claude-(opus|sonnet|haiku)-(\d+)-(\d+)$/;
// Same wording as `kairo team default` (default-preset.js formatDefaultTeamSummary): Claude ids read family and version, every other id as it is.
const seatModelLabel = modelId => {
  const match = CLAUDE_MODEL.exec(modelId ?? '');
  return match ? `${match[1][0].toUpperCase()}${match[1].slice(1)} ${match[2]}.${match[3]}` : modelId;
};
const seatProviderLabel = id => PROVIDER_LABEL[id] ?? (id ? `${id[0].toUpperCase()}${id.slice(1)}` : null);
// Short state words for a seat that cannot launch for a reason other than the missing task.
const BLOCKED_STATE = Object.freeze({
  official_team_not_approved: 'team not approved', official_team_approval_invalid: 'approval not trusted', official_team_approval_stale: 'approval out of date',
  official_team_approval_unverifiable: 'approval cannot be checked', team_selection_unreadable: 'team selection unreadable'
});
/** The one sentence shown once instead of the same long reason on every blocked role. */
export const TASK_LINK_FOOTER = 'Roles run when a task is linked (Kairo-Task-Id).';

/**
 * Display facts of the approved official seat of a route (also while the route is blocked and carries no model): readable model and provider,
 * effort, and a short state word. Display only: routing rows, fingerprints and decisions never read it. Null when the route has no official seat.
 */
export function seatDisplay(route) {
  const seat = route?.officialTeam?.seat;
  if (!seat) return null;
  if (!seat.available || !seat.provider || !seat.modelId) return { available: false, provider: null, model: null, effort: null, state: 'unavailable', waitsForTask: false };
  const reasonCode = route.reasonCode ?? route.officialTeam?.execution?.reasonCode ?? null;
  const base = { available: true, provider: seatProviderLabel(seat.provider), model: seatModelLabel(seat.modelId), effort: seat.effort ?? null };
  if (route.decision === 'ROUTED') return { ...base, state: 'ready', waitsForTask: false };
  if (reasonCode === 'official_team_execution_not_authorized') return { ...base, state: 'ready', waitsForTask: true };
  return { ...base, state: `blocked: ${BLOCKED_STATE[reasonCode] ?? String(reasonCode ?? 'not routable').replace(/_/g, ' ')}`, waitsForTask: false };
}

/** The target cell text of a row that carries an approved seat instead of a routed model. */
export function seatTarget(seat) {
  return seat.available ? `${seat.model} (${[seat.provider, seat.effort].filter(Boolean).join(', ')})` : 'no eligible model';
}

/** Group only for display: JSON rows and routing fingerprints retain their order. */
export function renderTeamRoutesTree(plan) {
  const lines = [`${plan.orchestrator.role} (${plan.orchestrator.model})`];
  const cells = new Map();
  const other = [];
  const authorities = [];
  for (const row of plan.rows) {
    if (row.seatKind === 'authority') { authorities.push(row); continue; }
    if (!row.cell) { other.push(row); continue; }
    if (!cells.has(row.cell.id)) cells.set(row.cell.id, { name: row.cell.name, rows: [] });
    cells.get(row.cell.id).rows.push(row);
  }
  const hasSeat = row => !row.modelId && !row.displayName && row.seat;
  const renderRow = row => hasSeat(row) ? `  ${row.role} | ${seatTarget(row.seat)} | ${row.seat.state}`
    : `  ${row.role} | ${row.displayName || row.modelId || 'unknown'} (${row.provider || 'unknown'}) | ${row.decision}${row.waitUntil ? ` until ${row.waitUntil}` : ''}`;
  if (authorities.length) lines.push('Frontier Authority', ...authorities.map(renderRow));
  for (const cell of cells.values()) {
    lines.push(cell.name);
    for (const kind of ['lead', 'worker']) for (const row of cell.rows) if (row.seatKind === kind) lines.push(renderRow(row));
  }
  if (other.length) lines.push('Other', ...other.map(renderRow));
  if (plan.rows.some(row => hasSeat(row) && row.seat.waitsForTask)) lines.push('', TASK_LINK_FOOTER);
  return lines.join('\n');
}

export async function runTeamRoutesCli(options, deps = {}) {
  const log = deps.log ?? console.log;
  // Present in every JSON answer, also when the rest cannot be built; the resolver never throws.
  const orchestratorWrites = await resolveOrchestratorWrites({ cwd: options.cwd, homeDir: deps.homeDir }, deps);
  try {
    const { readTeamRoutes } = await import('./routing-input-cache.js');
    const { routeRow, routesFingerprint } = await import('./team-plan.js');
    const { status, routes, orchestrator, escalation } = await readTeamRoutes({ cwd: options.cwd, homeDir: deps.homeDir }, deps);
    const rows = routes.map(route => ({ ...routeRow(route), cell: route.cell, seatKind: route.seatKind }));
    const plan = { status, rows, fingerprint: routesFingerprint(rows), orchestrator, escalation, orchestratorWrites };
    log(options.json ? JSON.stringify(plan) : rows.length ? renderTeamRoutesTree(plan) : 'No approved team for this project.');
    return plan;
  } catch (error) {
    const result = { ok: false, action: 'routes', code: error.code ?? 'routes_failed', error: error.message, orchestratorWrites };
    log(options.json ? JSON.stringify(result) : error.message);
    process.exitCode = 1;
    return result;
  }
}
