// Launch grants and quota reservations: ONE account-scope authority ledger (a single instance of the launch-ledger module: same lock, same
// fsync append, same torn-tail handling, see withLedgerTransaction). A grant row ALREADY CONTAINS its quota reservation, so issuing a grant
// and reserving its budget is one atomic row: there is no instant at which one exists without the other (invariant 4).
//
// State is a pure fold over the rows, keyed by grantId:
//   issued -> consumed -> settled              (normal path)
//   issued -> expired (derived at read time from expiresAt; a release row only records the compensation)
//   issued -> revoked
//   consumed -> orphaned (derived: no settle and past activeUntil) -> released ('no-launch', when no launch row ever existed) or settled
//
// Integrity: every row carries an HMAC-SHA256 over its canonical JSON, keyed by a random per-home key (<home>/.harness/authority.key, mode
// 0600, exclusive create). This blocks forged flags, edited rows and rows copied from another home; it does NOT stop hostile code running
// as the same user, which can read the key. A row that fails verification is ignored by the fold and recorded as ONE violation row
// (per distinct row digest) on the next write.
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { link, mkdir, open, readFile, realpath, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { harnessHomePaths } from '../paths.js';
import { canonicalizeProjectPath, projectKeyForPath } from '../next/project-key.js';
import { admit, estimateTaskCost } from '../intelligence/task-admission.js';
import { latestObservedWindows, readUsageSamples } from '../observability/usage-samples.js';
import { accountLedgerPath, withLedgerTransaction } from './launch-ledger.js';
import { validExecutionId } from './task-identity.js';

export { accountLedgerPath };

const MIN = 60000;
export const DEFAULT_GRANT_TTL_MS = 5 * MIN;
/** How long a consumed grant may run before it is treated as orphaned (still holding its reservation until reconciled). */
export const DEFAULT_MAX_RUN_MS = 35 * MIN;
/** An observation must post-date a consume by this much before it is assumed to already contain that execution's spend. */
export const DEFAULT_SETTLE_LAG_MS = 60000;
const RETENTION_MS = 8 * 86400000;
const SCHEMA = 'kairo.launch-authority/v1';
const KINDS = ['grant', 'consume', 'revoke', 'release', 'settle', 'violation'];
const OUTCOME_STATUSES = ['completed', 'failed', 'exhausted'];
const TEXT_FIELDS = ['role', 'agent', 'provider', 'model', 'taskId', 'scope', 'strategyFingerprint'];
const BINDING_FIELDS = ['role', 'agent', 'provider', 'model', 'effort', 'taskId', 'scope', 'permissions', 'workspace', 'strategyFingerprint'];

/** Typed refusal. `code` is stable and machine-readable; extra fields (fields, reason, waitUntil) are bounded diagnostics. */
export class AuthorityError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'AuthorityError';
    this.code = code;
    Object.assign(this, extra);
  }
}

const clock = now => {
  const value = typeof now === 'function' ? now() : now ?? Date.now();
  if (!Number.isFinite(value)) throw new AuthorityError('clock_invalid', 'A finite time is required.');
  return value;
};
const text = value => typeof value === 'string' && value.length > 0;
const bounded = (value, length = 200) => typeof value === 'string' ? value.slice(0, length) : null;

// ---------------------------------------------------------------------------------------------------------------------------------
// Integrity: canonical JSON, key, seal, verify.

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(item => item === undefined ? 'null' : canonical(item)).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).filter(key => value[key] !== undefined).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export const authorityKeyPath = homeDir => join(harnessHomePaths(homeDir).root, 'authority.key');

async function loadKey(homeDir) {
  const path = authorityKeyPath(homeDir);
  const read = async () => { try { return await readFile(path, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } };
  let content = await read();
  if (content === null) {
    await mkdir(dirname(path), { recursive: true });
    // Publish with link(): the key appears fully written with its final mode or not at all, and the first creator wins.
    const temp = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    const handle = await open(temp, 'wx', 0o600);
    try { await handle.writeFile(randomBytes(32).toString('hex')); await handle.sync(); } finally { await handle.close(); }
    try { await link(temp, path); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    finally { await unlink(temp).catch(() => {}); }
    content = await read();
  }
  if (!/^[0-9a-f]{64}$/.test(content ?? '')) throw new AuthorityError('key_unusable', 'The authority key is missing or malformed; no grant can be trusted.');
  return Buffer.from(content, 'hex');
}

const macOf = (body, key) => createHmac('sha256', key).update(canonical(body)).digest('hex');
const sealRow = (row, key) => ({ ...row, mac: macOf(row, key) });
function verifyRow(row, key) {
  if (typeof row.mac !== 'string' || !/^[0-9a-f]{64}$/.test(row.mac)) return false;
  const { mac, ...body } = row;
  return timingSafeEqual(Buffer.from(macOf(body, key), 'hex'), Buffer.from(mac, 'hex'));
}
const digestOf = row => createHash('sha256').update(canonical(row)).digest('hex').slice(0, 32);

// ---------------------------------------------------------------------------------------------------------------------------------
// The fold.

const isClosed = entry => Boolean(entry.settle || entry.release || entry.revoke);

function validGrant(row) {
  const r = row.reservation;
  return text(row.grantId) && Number.isFinite(row.issuedAt) && Number.isFinite(row.expiresAt) && row.expiresAt > row.issuedAt && r && typeof r === 'object'
    && text(r.provider) && text(r.budgetKey) && Number.isFinite(r.fiveHourPercent) && Number.isFinite(r.fiveHourResetsAt) && Number.isFinite(r.weeklyResetsAt);
}

function foldRows(rows, key) {
  const grants = new Map(), violations = [], invalid = [];
  for (const row of rows) {
    if (!KINDS.includes(row.source)) continue; // not an authority row: ignored without noise
    if (!verifyRow(row, key)) { invalid.push(row); continue; }
    if (row.source === 'violation') { violations.push(row); continue; }
    const entry = grants.get(row.grantId);
    if (row.source === 'grant') {
      if (!entry && validGrant(row)) grants.set(row.grantId, { grant: row, consume: null, settle: null, release: null, revoke: null });
    } else if (!entry) {
      continue;
    } else if (row.source === 'consume') {
      // A consume row binds to the exact grant row by its MAC and must fall inside the grant's life. Replays are inert: only the first counts.
      if (!entry.consume && !isClosed(entry) && row.grantMac === entry.grant.mac && Number.isFinite(row.consumedAt) && Number.isFinite(row.activeUntil)
        && row.consumedAt >= entry.grant.issuedAt && row.consumedAt < entry.grant.expiresAt && text(row.executionId)) entry.consume = row;
    } else if (row.source === 'revoke') {
      if (!entry.consume && !isClosed(entry)) entry.revoke = row;
    } else if (row.source === 'release') {
      if (!isClosed(entry)) entry.release = row;
    } else if (row.source === 'settle') {
      if (entry.consume && !isClosed(entry)) entry.settle = row;
    }
  }
  return { grants, violations, invalid };
}

function deriveState(entry, at) {
  if (entry.settle) return 'settled';
  if (entry.release) return 'released';
  if (entry.revoke) return 'revoked';
  if (entry.consume) return at >= entry.consume.activeUntil ? 'orphaned' : 'consumed';
  return at >= entry.grant.expiresAt ? 'expired' : 'issued';
}

// Two budgets overlap when they are the same key, or when one is the provider-shared key (the account behind it is unknown, so it may be
// the other one). Reservations of other providers never overlap. Conservative on purpose: it can only refuse more, never over-commit.
const budgetsOverlap = (a, b, provider) => a === b || a === provider || b === provider;

/**
 * Does this grant's reservation reduce what may be committed at `at`?
 * - Only issued (unexpired), consumed or orphaned grants hold. Expired, revoked, released and settled ones do not. A grant whose TTL passed
 *   while it is consumed and active still holds (invariant 8): expiry never releases a possibly running execution.
 * - A reservation is void once the earlier of its two windows has reset (D8): the budget it was carved from no longer exists.
 * - Reconciliation (invariant 9): a CONSUMED or orphaned grant stops being subtracted once a trusted observation of the same five-hour
 *   window instance was taken at least `settleLagMs` after its consume. That observation already contains the grant's spend, so subtracting
 *   the reservation as well would count it twice. An ISSUED grant has spent nothing yet and is always subtracted.
 */
function holdsBudget(entry, at, { five, settleLagMs }) {
  const state = deriveState(entry, at);
  if (state !== 'issued' && state !== 'consumed' && state !== 'orphaned') return false;
  const r = entry.grant.reservation;
  if (!(at < Math.min(r.fiveHourResetsAt, r.weeklyResetsAt))) return false;
  if (state !== 'issued' && five && five.observedAt >= entry.consume.consumedAt + settleLagMs && five.resetsAt === r.fiveHourResetsAt) return false;
  return true;
}

function reservedCostsFor({ grants, provider, budgetKey, at, five, settleLagMs, excludeGrantId }) {
  const costs = [];
  for (const entry of grants.values()) {
    const r = entry.grant.reservation;
    if (entry.grant.grantId === excludeGrantId || r.provider !== provider || !budgetsOverlap(r.budgetKey, budgetKey, provider)) continue;
    if (holdsBudget(entry, at, { five, settleLagMs })) costs.push({ fiveHourPercent: r.fiveHourPercent, weeklyPercentPerBurst: r.weeklyPercentPerBurst });
  }
  return costs;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Quota evidence and binding.

/** Trusted observed windows only (latestObservedWindows). Anything but 'observed' refuses: there is no default or estimated quota. */
async function trustedWindows(homeDir, provider, at) {
  const windows = await latestObservedWindows(homeDir, provider, { now: () => at });
  const five = windows.find(w => w.window === '5h'), weekly = windows.find(w => w.window === 'weekly');
  for (const w of [five, weekly]) {
    if (w?.state !== 'observed') {
      return { refusal: { code: `quota_${w?.state ?? 'unknown'}`, message: `Quota for the ${w?.window ?? 'unknown'} window is ${w?.state ?? 'unknown'} (${w?.reason ?? 'no evidence'}); no grant without trusted observed quota.`, reason: w?.reason ?? null, window: w?.window ?? null } };
    }
  }
  if (five.budget.budgetKey !== weekly.budget.budgetKey) {
    return { refusal: { code: 'quota_budget_mismatch', message: 'The five-hour and weekly windows belong to different budgets.' } };
  }
  const iso = w => new Date(w.resetsAt).toISOString();
  return { five, weekly, budget: five.budget,
    quotaWindows: [{ kind: '5h', remainingPercent: five.remainingPercent, resetsAtIso: iso(five) }, { kind: 'weekly', remainingPercent: weekly.remainingPercent, resetsAtIso: iso(weekly) }] };
}

const evidenceOf = w => ({ observedAt: w.observedAt, validUntil: w.validUntil, resetsAt: w.resetsAt, source: w.source, kind: w.kind, remainingPercent: w.remainingPercent });

async function resolveWorkspace(workspace) {
  if (!text(workspace)) return null;
  try { return await realpath(resolve(workspace)); } catch { return null; }
}

/** Normalizes a binding or a consume request to its comparable form. `missing` lists the unusable fields; nothing is guessed. */
async function normalizeBinding(binding) {
  const missing = [], value = {};
  for (const field of TEXT_FIELDS) { if (text(binding?.[field])) value[field] = binding[field].slice(0, 200); else missing.push(field); }
  if (value.provider && !/^[a-z][a-z0-9-]*$/.test(value.provider)) missing.push('provider');
  value.effort = text(binding?.effort) ? binding.effort.slice(0, 80) : null;
  const permissions = Array.isArray(binding?.permissions) ? [...new Set(binding.permissions)] : [];
  if (permissions.length && permissions.every(text)) value.permissions = permissions.map(item => item.slice(0, 80)).sort(); else missing.push('permissions');
  const real = await resolveWorkspace(binding?.workspace);
  if (real) { value.workspace = real; value.workspaceKey = projectKeyForPath(real); }
  else missing.push('workspace');
  return { value, missing: [...new Set(missing)] };
}

function bindingMismatches(grant, request) {
  const same = field => field === 'permissions' ? canonical(grant.permissions) === canonical(request.permissions) : (grant[field] ?? null) === (request[field] ?? null);
  const fields = BINDING_FIELDS.filter(field => !same(field));
  if (!fields.includes('workspace') && grant.workspaceKey !== request.workspaceKey) fields.push('workspace');
  return fields;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Transaction wrapper.

function integrityViolations(folded, row) {
  const known = new Set(folded.violations.filter(v => v.code === 'mac_invalid').map(v => v.rowDigest));
  const out = [];
  for (const bad of folded.invalid) {
    const digest = digestOf(bad);
    if (known.has(digest) || out.some(v => v.rowDigest === digest)) continue;
    out.push(row('violation', { code: 'mac_invalid', rowDigest: digest, rowSource: bounded(bad.source, 20), grantId: bounded(bad.grantId, 80) }));
    if (out.length >= 20) break;
  }
  return out;
}

/** Closed grants and unused expired grants past retention disappear with all their rows; so do old violations and unparsable lines. */
function retainPolicy(folded, at) {
  const cutoff = at - RETENTION_MS, doomed = new Set();
  for (const [id, entry] of folded.grants) {
    const end = entry.settle?.settledAt ?? entry.release?.releasedAt ?? entry.revoke?.revokedAt ?? (entry.consume ? null : entry.grant.expiresAt);
    if (Number.isFinite(end) && end < cutoff) doomed.add(id);
  }
  return row => !KINDS.includes(row.source) || !(doomed.has(row.grantId) || (row.source === 'violation' && Date.parse(row.at) < cutoff));
}

/**
 * Runs `body(ctx)` inside ONE locked ledger transaction. `ctx` has the fold (grants, violations, invalid), `seal(row)` and `row(source, fields)`.
 * body returns `{ append: [rows], result }`; rows without a MAC are sealed here. A refusal is `result.refuse`, thrown AFTER the commit, so a
 * refusal can still record its violation row. `observe` makes it read-only (no integrity rows).
 */
async function transact(homeDir, { at, prune = false, observe = false, ledgerDeps }, body) {
  const key = await loadKey(homeDir);
  const row = (source, fields) => ({ schema: SCHEMA, source, at: new Date(at).toISOString(), ...fields });
  let result;
  try {
    result = await withLedgerTransaction(accountLedgerPath(homeDir), async rows => {
      const folded = foldRows(rows, key);
      const out = await body({ ...folded, seal: r => sealRow(r, key), row });
      const append = [...(out.append ?? []), ...(observe ? [] : integrityViolations(folded, row))].map(r => r.mac ? r : sealRow(r, key));
      return { append, result: out.result, retain: prune ? retainPolicy(folded, at) : undefined };
    }, ledgerDeps);
  } catch (error) {
    if (!error.code && /busy/i.test(error.message)) throw new AuthorityError('ledger_busy', 'The authority ledger is busy; nothing was granted.');
    throw error;
  }
  if (result?.refuse) { const { code, message, ...extra } = result.refuse; throw new AuthorityError(code, message, extra); }
  return result?.value;
}

const refuse = (code, message, extra = {}) => ({ result: { refuse: { code, message, ...extra } } });
const violation = (ctx, code, grantId, extra = {}) => ctx.row('violation', { code, grantId: bounded(grantId, 80), ...extra });

// ---------------------------------------------------------------------------------------------------------------------------------
// Operations.

async function costFor(homeDir, binding, at, estimate) {
  if (estimate) return estimate;
  const samples = await readUsageSamples(homeDir, binding.provider, { now: () => at });
  const { byProvider, defaultCost } = estimateTaskCost({ role: binding.role, samples });
  return byProvider[binding.provider] ?? defaultCost;
}

/**
 * Issue a grant and reserve its quota in ONE transaction. Refuses (typed AuthorityError, nothing written) when the binding is incomplete,
 * when any window is not trusted-observed (quota_unknown | quota_stale | quota_exhausted), or when admit() rejects against the reservations
 * of every other live grant on the same budget (admit_rejected, with `waitUntil`). Thresholds are admit/estimateTaskCost's, untouched.
 */
export async function issueGrant({ homeDir, binding, now, ttlMs = DEFAULT_GRANT_TTL_MS, estimate, settleLagMs = DEFAULT_SETTLE_LAG_MS, ledgerDeps }) {
  const at = clock(now);
  const { value: bound, missing } = await normalizeBinding(binding);
  if (missing.length) throw new AuthorityError('binding_incomplete', `Grant binding is incomplete: ${missing.join(', ')}.`, { fields: missing });
  if (!Number.isInteger(ttlMs) || ttlMs <= 0) throw new AuthorityError('ttl_invalid', 'ttlMs must be a positive integer.');
  return transact(homeDir, { at, prune: true, ledgerDeps }, async ctx => {
    const windows = await trustedWindows(homeDir, bound.provider, at);
    if (windows.refusal) return refuse(windows.refusal.code, windows.refusal.message, windows.refusal);
    const cost = await costFor(homeDir, bound, at, estimate);
    const reservedCosts = reservedCostsFor({ grants: ctx.grants, provider: bound.provider, budgetKey: windows.budget.budgetKey, at, five: windows.five, settleLagMs });
    const decision = admit({ candidate: { adapterId: bound.provider }, cost, capacity: { quotaWindows: windows.quotaWindows }, now: at, reservedCosts });
    if (!decision.admitted) return refuse('admit_rejected', decision.reason, { waitUntil: decision.waitUntil ?? null, reason: decision.reason });
    const grant = ctx.seal(ctx.row('grant', {
      grantId: randomUUID(), issuedAt: at, expiresAt: at + ttlMs, ...bound,
      reservation: { provider: bound.provider, budgetKey: windows.budget.budgetKey, budgetScope: windows.budget.scope,
        fiveHourPercent: cost.fiveHourPercent, weeklyPercentPerBurst: Number.isFinite(cost.weeklyPercentPerBurst) ? cost.weeklyPercentPerBurst : null,
        fiveHourResetsAt: windows.five.resetsAt, weeklyResetsAt: windows.weekly.resetsAt, observedAt: windows.five.observedAt,
        costBasis: cost.withoutHistory === false ? 'history' : 'default-tier', observations: Number.isInteger(cost.observations) ? cost.observations : 0 },
      evidence: { fiveHour: evidenceOf(windows.five), weekly: evidenceOf(windows.weekly) },
    }));
    return { append: [grant], result: { value: { grantId: grant.grantId, grant, reservation: grant.reservation, expiresAt: grant.expiresAt } } };
  });
}

/**
 * Consume a grant exactly once. Re-verifies everything at the moment of use: MAC, state, every binding field against the request, and the
 * budget against FRESH trusted windows with the reservations of all OTHER grants. A refusal that proves misuse (binding mismatch, double
 * consume, untrusted quota) appends a violation row; a refusal for lack of capacity does not. A refused consume leaves the grant issued
 * and its reservation intact. `request` carries the same fields as the grant binding; the workspace is compared by real path and key.
 */
export async function consumeGrant({ homeDir, grantId, request, now, executionId, maxRunMs = DEFAULT_MAX_RUN_MS, settleLagMs = DEFAULT_SETTLE_LAG_MS, ledgerDeps }) {
  const at = clock(now);
  if (executionId !== undefined && !validExecutionId(executionId)) throw new AuthorityError('execution_id_invalid', 'Invalid execution id.');
  if (!Number.isInteger(maxRunMs) || maxRunMs <= 0) throw new AuthorityError('max_run_invalid', 'maxRunMs must be a positive integer.');
  const requested = (await normalizeBinding(request)).value;
  const requestedWorkspace = requested.workspace ?? (text(request?.workspace) ? canonicalizeProjectPath(request.workspace) : null);
  if (!requested.workspace) { requested.workspace = requestedWorkspace; requested.workspaceKey = requestedWorkspace ? projectKeyForPath(requestedWorkspace) : null; }
  return transact(homeDir, { at, ledgerDeps }, async ctx => {
    const entry = ctx.grants.get(grantId);
    if (!entry) {
      if (ctx.invalid.some(bad => bad.grantId === grantId)) return refuse('mac_invalid', 'The grant row failed integrity verification.');
      return refuse('grant_not_found', 'No such grant.');
    }
    if (entry.consume) return { append: [violation(ctx, 'double_consume', grantId, { executionId: bounded(entry.consume.executionId, 64) })], ...refuse('grant_consumed', 'The grant was already consumed.') };
    if (entry.revoke) return refuse('grant_revoked', 'The grant was revoked.');
    if (entry.release) return refuse('grant_released', 'The grant was released.');
    if (at >= entry.grant.expiresAt) return refuse('grant_expired', 'The grant expired before use.');
    const fields = bindingMismatches(entry.grant, requested);
    if (fields.length) return { append: [violation(ctx, 'binding_mismatch', grantId, { fields: fields.slice(0, 12) })], ...refuse('binding_mismatch', `The request does not match the grant binding: ${fields.join(', ')}.`, { fields }) };
    const id = executionId ?? randomUUID();
    if ([...ctx.grants.values()].some(other => other.consume?.executionId === id)) return refuse('execution_id_in_use', 'The execution id already belongs to another grant.');
    const r = entry.grant.reservation;
    const windows = await trustedWindows(homeDir, r.provider, at);
    if (windows.refusal) return { append: [violation(ctx, windows.refusal.code, grantId)], ...refuse(windows.refusal.code, windows.refusal.message, windows.refusal) };
    const reservedCosts = reservedCostsFor({ grants: ctx.grants, provider: r.provider, budgetKey: windows.budget.budgetKey, at, five: windows.five, settleLagMs, excludeGrantId: grantId });
    const decision = admit({ candidate: { adapterId: r.provider }, cost: { fiveHourPercent: r.fiveHourPercent, weeklyPercentPerBurst: r.weeklyPercentPerBurst },
      capacity: { quotaWindows: windows.quotaWindows }, now: at, reservedCosts });
    if (!decision.admitted) return refuse('admit_rejected', decision.reason, { waitUntil: decision.waitUntil ?? null, reason: decision.reason });
    const consume = ctx.seal(ctx.row('consume', { grantId, grantMac: entry.grant.mac, executionId: id, consumedAt: at, activeUntil: at + maxRunMs }));
    return { append: [consume], result: { value: { grantId, executionId: id, consumedAt: at, activeUntil: at + maxRunMs, grant: entry.grant } } };
  });
}

function normalizeOutcome(outcome) {
  if (!OUTCOME_STATUSES.includes(outcome?.status)) throw new AuthorityError('outcome_invalid', `Outcome status must be one of ${OUTCOME_STATUSES.join(', ')}.`);
  return { status: outcome.status, ...(text(outcome.reason) ? { reason: outcome.reason.slice(0, 200) } : {}),
    ...(Number.isInteger(outcome.durationMs) && outcome.durationMs >= 0 ? { durationMs: outcome.durationMs } : {}),
    ...(Number.isInteger(outcome.exitCode) ? { exitCode: outcome.exitCode } : {}) };
}

const validReading = reading => reading && typeof reading === 'object' && Number.isFinite(reading.remainingPercent) && reading.remainingPercent >= 0 && reading.remainingPercent <= 100
  && Number.isFinite(reading.observedAt) && Number.isFinite(reading.resetsAt) && typeof reading.remainingPercent === 'number';

/**
 * 'bracketed' means exactly this and no more: the caller supplied two readings of the SAME five-hour window instance that enclose the
 * consume (before <= consumedAt < after <= settle time), the quota only went down, and no other Kairo grant on this budget was active in
 * [before, after]. It does NOT exclude usage by anything outside Kairo, so it is an audit record, never an automatic attribution: nothing in
 * this module feeds it into cost estimates (invariant 10). Every other case is attribution 'none' with no delta.
 */
function attributionFor(entry, observed, ctx, at) {
  const none = { attribution: 'none' };
  const { before, after } = observed ?? {};
  const r = entry.grant.reservation, consumedAt = entry.consume.consumedAt;
  if (!validReading(before) || !validReading(after) || before.resetsAt !== r.fiveHourResetsAt || after.resetsAt !== r.fiveHourResetsAt
    || !(before.observedAt <= consumedAt && consumedAt < after.observedAt && after.observedAt <= at) || before.remainingPercent < after.remainingPercent) return none;
  for (const other of ctx.grants.values()) {
    const o = other.grant.reservation;
    if (other === entry || !other.consume || o.provider !== r.provider || !budgetsOverlap(o.budgetKey, r.budgetKey, r.provider)) continue;
    const ended = other.settle?.settledAt ?? other.release?.releasedAt ?? Infinity;
    if (other.consume.consumedAt <= after.observedAt && ended >= before.observedAt) return none;
  }
  return { attribution: 'bracketed', observedDelta: { window: '5h', beforePercent: before.remainingPercent, afterPercent: after.remainingPercent,
    deltaPercent: before.remainingPercent - after.remainingPercent, from: before.observedAt, to: after.observedAt } };
}

/**
 * Close the reservation of a consumed grant exactly once. A repeated or concurrent settle returns the first result and appends nothing.
 * The outcome is stored as given (bounded fields); see attributionFor for the only case that records an observed delta.
 */
export async function settleGrant({ homeDir, grantId, outcome, observed, now, ledgerDeps }) {
  const at = clock(now);
  const normalized = normalizeOutcome(outcome);
  return transact(homeDir, { at, ledgerDeps }, async ctx => {
    const entry = ctx.grants.get(grantId);
    if (!entry) return refuse('grant_not_found', 'No such grant.');
    if (entry.settle) return { result: { value: { grantId, replayed: true, settle: entry.settle } } };
    if (!entry.consume) return refuse('grant_not_consumed', 'Only a consumed grant can be settled.');
    if (entry.release) return refuse('grant_released', 'The reservation was already released as a compensation.');
    const settle = ctx.seal(ctx.row('settle', { grantId, settledAt: at, outcome: normalized, ...attributionFor(entry, observed, ctx, at) }));
    return { append: [settle], result: { value: { grantId, replayed: false, settle } } };
  });
}

/** Revoke an issued (unconsumed) grant and release its reservation. A consumed grant is refused: it settles or reconciles instead. Idempotent. */
export async function revokeGrant({ homeDir, grantId, reason, now, ledgerDeps }) {
  const at = clock(now);
  return transact(homeDir, { at, ledgerDeps }, async ctx => {
    const entry = ctx.grants.get(grantId);
    if (!entry) return refuse('grant_not_found', 'No such grant.');
    if (entry.revoke) return { result: { value: { grantId, replayed: true, revoke: entry.revoke } } };
    if (entry.consume) return refuse('grant_consumed', 'A consumed grant cannot be revoked; settle or reconcile it.');
    if (entry.release) return { result: { value: { grantId, replayed: true, release: entry.release } } };
    const revoke = ctx.seal(ctx.row('revoke', { grantId, revokedAt: at, reason: bounded(reason) ?? 'revoked' }));
    return { append: [revoke], result: { value: { grantId, replayed: false, revoke } } };
  });
}

/**
 * Idempotent compensation, safe to run any number of times and concurrently (each run is one locked transaction over the fold):
 *  - an issued grant past expiresAt gets a release row 'expired' (its reservation already stopped counting when it expired);
 *  - a consumed grant with no settle and past activeUntil is orphaned. `hasLaunchRow(executionId)` is asked: false means the process died
 *    between consume and launch, so it is released as 'no-launch'; true (or an unknown answer, a throw, or no function at all) leaves it
 *    orphaned and still holding its reservation until it settles or its window resets. A grant TTL alone never releases an active execution.
 */
export async function reconcile({ homeDir, now, hasLaunchRow, ledgerDeps }) {
  const at = clock(now);
  return transact(homeDir, { at, prune: true, ledgerDeps }, async ctx => {
    const append = [], released = [], orphaned = [];
    const release = (grantId, reason) => { append.push(ctx.seal(ctx.row('release', { grantId, releasedAt: at, reason }))); released.push({ grantId, reason }); };
    for (const [grantId, entry] of ctx.grants) {
      const state = deriveState(entry, at);
      if (state === 'expired') release(grantId, 'expired');
      else if (state === 'orphaned') {
        let launched = null;
        if (typeof hasLaunchRow === 'function') { try { launched = await hasLaunchRow(entry.consume.executionId); } catch { launched = null; } }
        if (launched === false) release(grantId, 'no-launch'); else orphaned.push(grantId);
      }
    }
    return { append, result: { value: { released, orphaned } } };
  });
}

/** Release unused expired grants only; consumed grants are never touched. */
export const releaseExpired = ({ homeDir, now, ledgerDeps }) => reconcile({ homeDir, now, ledgerDeps });

/** Read-only view of the fold at `now` for diagnostics and tests: no row is written, even for invalid rows. */
export async function readAuthorityState({ homeDir, now, settleLagMs = DEFAULT_SETTLE_LAG_MS }) {
  const at = clock(now);
  return transact(homeDir, { at, observe: true }, async ctx => {
    const five = new Map();
    for (const provider of new Set([...ctx.grants.values()].map(entry => entry.grant.reservation.provider))) {
      const window = (await latestObservedWindows(homeDir, provider, { now: () => at })).find(w => w.window === '5h');
      if (window?.state === 'observed') five.set(provider, window);
    }
    const grants = [...ctx.grants.values()].map(entry => ({
      grantId: entry.grant.grantId, state: deriveState(entry, at), holds: holdsBudget(entry, at, { five: five.get(entry.grant.reservation.provider), settleLagMs }),
      ...Object.fromEntries([...BINDING_FIELDS, 'workspaceKey', 'issuedAt', 'expiresAt', 'reservation'].map(field => [field, entry.grant[field]])),
      executionId: entry.consume?.executionId ?? null, consumedAt: entry.consume?.consumedAt ?? null, activeUntil: entry.consume?.activeUntil ?? null,
      releaseReason: entry.release?.reason ?? null, revokeReason: entry.revoke?.reason ?? null, settle: entry.settle ?? null,
    }));
    return { result: { value: { grants, violations: ctx.violations, invalidRows: ctx.invalid.length } } };
  });
}
