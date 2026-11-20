import { createCapResolver } from '../intelligence/model-identity-equivalence.js';
import { modelIdentityKey } from '../intelligence/model-intelligence.js';
import { roleIdsOnRead } from '../intelligence/role-registry.js';
import { DEFAULT_EXEC_TIMEOUT_MS, DEFAULT_KILL_GRACE_MS } from './exec-lifecycle.js';

// The per-task side of the hard "at most two roles per model" limit.
//
// Formation (model-intelligence.js HARD_MODEL_ROLE_CAP) counts the roles of the approved team. This module counts the roles that are
// really assigned and active inside ONE task, so the router and the launch record can refuse a third role on a model while a task
// activates specialists on demand, substitutes, falls back or runs several roles at once. Pure functions over plain rows: it reads no
// file, writes nothing and owns no identity logic (the F7 identity is model-identity-equivalence.js through modelIdentityKey).
//
// What counts: a ROLE once per model (a role relaunched or retried on the same model is the same responsibility), keyed by the F7 cap
// identity, so a dated and an undated twin of one model are one model. A launch holds its slot until its execution has an outcome row.
// A launch with no outcome row stops counting after the timeout that was in force for it plus the kill grace (a crashed or never-reported
// launch must not block the task forever): `team exec` records that timeout on the launch row (`timeoutMs`, 0 = none configured), and a row
// without one (a hook-launched agent) uses the default exec timeout. A launch with no timeout, or one longer than the safety ceiling, is
// bounded by the ceiling.

/** Must equal HARD_MODEL_ROLE_CAP in model-intelligence.js (a test pins the two together). */
export const MODEL_ROLE_CAP = 2;
export const MODEL_CAP_BLOCKED_REASON = 'model_cap_reached';
export const MODEL_CAP_REMEDY = 'every eligible model already holds two roles in this task: finish or release a role (a launch with an outcome frees its slot), or wait; no model may hold a third role.';
/** A launch without an outcome row is treated as ended after this long. */
export const ACTIVE_LAUNCH_WINDOW_MS = DEFAULT_EXEC_TIMEOUT_MS + DEFAULT_KILL_GRACE_MS;
/** Hard upper bound of any hold without an outcome: no launch is assumed to run longer than a day. */
export const ACTIVE_LAUNCH_CEILING_MS = 24 * 3600000;

/** How long a launch row holds its slot while it has no outcome: its recorded timeout plus the kill grace, bounded by the ceiling. */
export function launchHoldWindowMs(row) {
  const timeoutMs = row?.timeoutMs;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 0) return ACTIVE_LAUNCH_WINDOW_MS;
  return timeoutMs === 0 ? ACTIVE_LAUNCH_CEILING_MS : Math.min(ACTIVE_LAUNCH_CEILING_MS, timeoutMs + DEFAULT_KILL_GRACE_MS);
}

const ENDED_STATUSES = new Set(['completed', 'failed', 'exhausted', 'stopped']);
const roleIdOf = role => typeof role === 'string' && role.trim() && role !== 'task' ? roleIdsOnRead(role)[0] ?? null : null;
const usable = row => row && typeof row === 'object' && typeof row.adapterId === 'string' && row.adapterId && typeof row.modelId === 'string' && row.modelId;

/**
 * The distinct `{ role, adapterId, modelId }` a task holds right now, from launch and outcome ledger rows.
 * @param {object[]} rows - parsed ledger rows (any order).
 * @param {string} taskId
 * @param {{now?: number, windowMs?: number|null, knownRole?: (roleId: string) => boolean}} [options]
 */
export function activeTaskOccupancy(rows, taskId, { now = Date.now(), windowMs = null, knownRole = () => true } = {}) {
  if (typeof taskId !== 'string' || !taskId || !Array.isArray(rows)) return [];
  const ended = new Set(rows.filter(row => row?.source === 'outcome' && typeof row.executionId === 'string' && row.executionId
    && (row.status === undefined || ENDED_STATUSES.has(row.status))).map(row => row.executionId));
  const held = new Map();
  for (const row of rows) {
    if (row?.source !== 'launch' || row.taskIdStatus !== 'linked' || row.taskId !== taskId || !usable(row)) continue;
    const role = roleIdOf(row.role);
    if (!role || !knownRole(role)) continue;
    const at = Date.parse(row.at);
    if ((row.executionId && ended.has(row.executionId)) || (Number.isFinite(at) && now - at > (windowMs ?? launchHoldWindowMs(row)))) continue;
    held.set(`${role}\0${row.adapterId}\0${row.modelId}`, { role, adapterId: row.adapterId, modelId: row.modelId });
  }
  return [...held.values()];
}

/**
 * Occupancy as seen from one role. `models` is the catalog the F7 identity is proven against (the same candidate pool the selection has);
 * with none, ids still merge by the family rule alone, which is the formation's own fallback.
 * @param {{occupancy?: Array<{role: string, adapterId: string, modelId: string}>, models?: object[], role?: string, limit?: number}} input
 */
export function createModelCapView({ occupancy = [], models = [], role = null, limit = MODEL_ROLE_CAP } = {}) {
  const rows = (Array.isArray(occupancy) ? occupancy : []).filter(usable).map(row => ({ ...row, role: roleIdOf(row.role) })).filter(row => row.role);
  const resolver = createCapResolver([...(Array.isArray(models) ? models : []).filter(usable), ...rows], { familyOf: entry => modelIdentityKey(entry) });
  const self = roleIdOf(role);
  const bucketOf = model => resolver.keyOf(model);
  /** The other roles (each once) that hold the model's identity in this task. */
  const holders = model => {
    if (!usable(model)) return [];
    const key = bucketOf(model);
    return [...new Set(rows.filter(row => row.role !== self && bucketOf(row) === key).map(row => row.role))].sort();
  };
  const isCapped = model => holders(model).length >= limit;
  return { limit, role: self, holders, isCapped, bucketOf };
}

/** Would starting `role` on `model` put a third distinct role on that model's identity? Returns the holders when it would, else null. */
export function modelCapBreach({ occupancy, role, model, models = [], limit = MODEL_ROLE_CAP }) {
  const view = createModelCapView({ occupancy, models, role, limit });
  return view.isCapped(model) ? { limit, holders: view.holders(model) } : null;
}

export function modelCapMessage(model, holders, limit = MODEL_ROLE_CAP) {
  const name = model?.displayName ?? model?.modelId ?? 'this model';
  return `${name} already holds ${holders.length} roles (${holders.join(', ')}) in this task; the limit is ${limit} roles per model.`;
}
