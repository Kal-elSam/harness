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
// NOT AN AUTHORIZATION GATE YET (F9): this core proves "this exact binding was granted budget and was consumed once". It does not decide
// whether the binding is currently ALLOWED (approved strategy, official team, permissions). Slice B must supply that current-authorization
// check at consume time before any caller may rely on a consumed grant to launch.
//
// Slice B launch protocol requirements (the core cannot enforce them):
//   1. consume -> launch: immediately before spawning, re-read that the grant is STILL consumed and not released (reconcile may release a
//      grant whose launch row it could not see yet; a launch after that release would run without a reservation).
//   2. Write the project-ledger launch row with the consume's executionId, so reconcile's hasLaunchRow(executionId) can tell "died before
//      launching" from "running".
//   3. Refresh the trusted quota observation before settle where possible; the post-settle hold below only bounds the residual gap.
//
// Per-window holds (F1). A reservation reserves the five-hour part (fiveHourPercent) and the weekly part (fiveHourPercent/100 times the
// OBSERVED weekly conversion, exactly as admit() converts it; without an observed ratio the weekly part is zero and the weekly window is
// checked for availability only, stage 02 Unit 2). Each part stops at ITS OWN window reset, so work still running after the five-hour
// reset keeps holding the weekly budget. admit() takes one fiveHourPercent per reservation, so the holds are expressed by subtracting the
// held points from the trusted windows' remainingPercent and calling admit with NO reservedCosts (see admitAgainstHolds). With one window
// that is arithmetically identical to admit's own reservedCosts handling (a differential test pins it); thresholds stay admit's.
//
// Unknown amount (stage 02 Unit 2, owner decision of 2026-11-30). Without task-cost history at any estimate level the grant records an
// unknown-amount reservation (amount 'unknown', fiveHourPercent null, costBasis 'unknown-amount'): it is admitted by trusted availability
// only and holds no points, so it is capped instead: at most one open unknown-amount reservation per provider; a second one is refused
// with unknown_amount_open until the first settles (see openUnknownAmount). An estimated reservation records its provenance
// (estimate.level and estimate.samples) and is never observed consumption.
//
// Active holds never drop because of an observation (F2/F3). An observation taken after consume proves nothing about spend that has not
// happened yet, and a five-hour observation says nothing about the weekly charge. A consumed (or orphaned) grant holds its full parts until
// settle, release or the part's window reset.
//
// Post-settle hold (F2/F3). After settle the spend may not be visible in the observations yet, so a settled grant keeps holding until the
// first of: its window resets; maxPostSettleHoldMs (default 30 minutes) passes after settle; or a trusted observation of the SAME window
// instance (same resetsAt) taken at least settleLagMs after the settle shows a remainder strictly below the consume-time baseline recorded
// for THAT window, in which case the held part shrinks by the proven drop (never below zero; the total drop is allocated once across the
// settled grants of a budget, never claimed twice). A clean bracketed observedDelta on the settle row proves its five-hour part too. A
// higher or equal observation proves nothing and keeps the hold until the cap or the reset. maxPostSettleHoldMs is the explicit bound on
// the residual uncertainty: it is a decision for Sam, not a measured value. When uncertainty remains the core refuses more, never less.
//
// Integrity: every row carries an HMAC-SHA256 over its canonical JSON, keyed by a random per-home key (<home>/.harness/authority.key, mode
// 0600, exclusive create). This blocks forged flags, edited rows and rows copied from another home; it does NOT stop hostile code running
// as the same user, which can read the key. Fail closed (F5): when the ledger holds authority rows and the key is missing or unusable, or
// any authority row fails verification, every MUTATING operation refuses (key_lost / ledger_unauthenticated) and writes nothing; reads still
// work and report the condition. recoverAuthority is the explicit way out (archive, fresh key, freeze).
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { link, mkdir, open, readFile, realpath, rename, stat, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { harnessHomePaths } from '../paths.js';
import { projectKeyForPath } from '../next/project-key.js';
import { admit, estimateTaskCost, isUnknownAmount, sameTierRoles } from '../intelligence/task-admission.js';
import { latestObservedWindows, readUsageSamples } from '../observability/usage-samples.js';
import { accountLedgerPath, readLaunchLedger, withLedgerTransaction } from './launch-ledger.js';
import { roleIdsOnRead } from '../intelligence/role-registry.js';
import { validExecutionId } from './task-identity.js';

export { accountLedgerPath };

const MIN = 60000;
export const DEFAULT_GRANT_TTL_MS = 5 * MIN;
/** How long a consumed grant may run before it is treated as orphaned (still holding its reservation until reconciled). */
export const DEFAULT_MAX_RUN_MS = 35 * MIN;
/** An observation must post-date a settle by this much before it can prove that the settled spend is reflected. */
export const DEFAULT_SETTLE_LAG_MS = 60000;
/** The explicit residual-uncertainty bound: a settled reservation stops being held at most this long after settle. */
export const DEFAULT_MAX_POST_SETTLE_HOLD_MS = 30 * MIN;
/** Per-call bound for the injected launch-row lookup; a timeout or a throw means "unknown", which never releases anything. */
export const DEFAULT_LOOKUP_TIMEOUT_MS = 5000;
const RETENTION_MS = 8 * 86400000;
const SCHEMA = 'kairo.launch-authority/v1';
const KINDS = ['grant', 'consume', 'revoke', 'release', 'settle', 'violation', 'freeze'];
const OUTCOME_STATUSES = ['completed', 'failed', 'exhausted'];
const TEXT_FIELDS = ['role', 'agent', 'provider', 'model', 'taskId', 'scope', 'strategyFingerprint'];
const BINDING_FIELDS = ['role', 'agent', 'provider', 'model', 'effort', 'taskId', 'scope', 'permissions', 'workspace', 'strategyFingerprint'];
const LIMIT = { text: 200, effort: 80, permission: 80, requestId: 120 };

/** Typed refusal. `code` is stable and machine-readable; extra fields (fields, reason, waitUntil) are bounded diagnostics. */
export class AuthorityError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'AuthorityError';
    this.code = code;
    Object.assign(this, extra);
  }
}

// A number or a function; sampled INSIDE the locked transaction (F8) so the recorded time is the time the decision was made under the lock.
const clock = now => {
  const value = typeof now === 'function' ? now() : now ?? Date.now();
  if (!Number.isFinite(value)) throw new AuthorityError('clock_invalid', 'A finite time is required.');
  return value;
};
const text = value => typeof value === 'string' && value.trim().length > 0;
const bounded = (value, length = 200) => typeof value === 'string' ? value.slice(0, length) : null;
const round = value => Math.round(value * 1e9) / 1e9;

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

/** Read-only key lookup: `problem` is null, 'missing' or 'unusable' (malformed or unreadable). Never creates anything. */
async function readKey(homeDir) {
  try {
    const content = await readFile(authorityKeyPath(homeDir), 'utf8');
    return /^[0-9a-f]{64}$/.test(content) ? { key: Buffer.from(content, 'hex'), problem: null } : { key: null, problem: 'unusable' };
  } catch (error) { return { key: null, problem: error.code === 'ENOENT' ? 'missing' : 'unusable' }; }
}

/** A fully written 0600 key file under a temporary name, ready to be published with link() or rename(). */
async function stageKey(path) {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`, material = randomBytes(32);
  const handle = await open(temp, 'wx', 0o600);
  try { await handle.writeFile(material.toString('hex')); await handle.sync(); } finally { await handle.close(); }
  return { temp, key: material };
}

/** First use only: the first creator wins (link fails with EEXIST for the others); the key then appears complete with its final mode. */
async function createKey(homeDir) {
  const path = authorityKeyPath(homeDir), staged = await stageKey(path);
  try { await link(staged.temp, path); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  finally { await unlink(staged.temp).catch(() => {}); }
  const { key } = await readKey(homeDir);
  if (!key) throw new AuthorityError('key_unusable', 'The authority key could not be created or read.');
  return key;
}

const macOf = (body, key) => createHmac('sha256', key).update(canonical(body)).digest('hex');
const sealRow = (row, key) => ({ ...row, mac: macOf(row, key) });
function verifyRow(row, key) {
  if (typeof row.mac !== 'string' || !/^[0-9a-f]{64}$/.test(row.mac)) return false;
  const { mac, ...body } = row;
  return timingSafeEqual(Buffer.from(macOf(body, key), 'hex'), Buffer.from(mac, 'hex'));
}

// ---------------------------------------------------------------------------------------------------------------------------------
// The fold.

const isClosed = entry => Boolean(entry.settle || entry.release || entry.revoke);

/** An unknown-amount reservation (no task-cost history at any estimate level): it records no points, only that its amount is unknown. */
const unknownAmountReservation = r => r?.amount === 'unknown' && r.fiveHourPercent === null;

function validGrant(row) {
  const r = row.reservation;
  return text(row.grantId) && Number.isFinite(row.issuedAt) && Number.isFinite(row.expiresAt) && row.expiresAt > row.issuedAt && r && typeof r === 'object'
    && text(r.provider) && text(r.budgetKey) && (Number.isFinite(r.fiveHourPercent) || unknownAmountReservation(r))
    && Number.isFinite(r.fiveHourResetsAt) && Number.isFinite(r.weeklyResetsAt);
}

function foldRows(rows, key) {
  const grants = new Map(), violations = [], freezes = [], invalid = [];
  for (const row of rows) {
    if (!verifyRow(row, key)) { invalid.push(row); continue; }
    if (row.source === 'violation') { violations.push(row); continue; }
    if (row.source === 'freeze') { if (Number.isFinite(row.freezeUntil)) freezes.push(row); continue; }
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
  return { grants, violations, freezes, invalid };
}

function deriveState(entry, at) {
  if (entry.settle) return 'settled';
  if (entry.release) return 'released';
  if (entry.revoke) return 'revoked';
  if (entry.consume) return at >= entry.consume.activeUntil ? 'orphaned' : 'consumed';
  return at >= entry.grant.expiresAt ? 'expired' : 'issued';
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Holds: what each live reservation takes from each window.

// Two budgets overlap when they are the same key, or when one is the provider-shared key (the account behind it is unknown, so it may be
// the other one). Reservations of other providers never overlap. Conservative on purpose: it can only refuse more, never over-commit.
const budgetsOverlap = (a, b, provider) => a === b || a === provider || b === provider;

/** The weekly points a reservation holds: the same conversion admit() applies. Only an OBSERVED weekly/5h ratio converts; without one the
 * reservation holds no weekly points (the weekly window is then checked for availability only, never charged the five-hour points 1:1). */
const weeklyPoints = r => Number.isFinite(r.weeklyPercentPerBurst) && r.weeklyPercentPerBurst > 0 ? round(r.fiveHourPercent / 100 * r.weeklyPercentPerBurst) : 0;

const WINDOW_PARTS = [['five', 'fiveHour', 'fiveHourResetsAt'], ['weekly', 'weekly', 'weeklyResetsAt']];

/**
 * `{ grantId, five, weekly }` for every grant that holds anything at `at` on the budget (excluding `excludeGrantId`). `windows` is
 * `{ five, weekly }` of trusted OBSERVED windows (either may be absent). See the header for the rules; in short: issued, consumed and
 * orphaned grants hold both parts until each part's window resets; a settled grant holds until the cap, the reset or a proven drop.
 */
function computeHolds({ grants, provider, budgetKey, at, windows = {}, settleLagMs, maxPostSettleHoldMs, excludeGrantId }) {
  const relevant = [...grants.values()].filter(entry => entry.grant.grantId !== excludeGrantId && entry.grant.reservation.provider === provider
    && budgetsOverlap(entry.grant.reservation.budgetKey, budgetKey, provider));
  const holding = entry => entry.settle && at < entry.settle.settledAt + maxPostSettleHoldMs;
  const claims = new Map();
  for (const [part, baselineKey, resetKey] of WINDOW_PARTS) {
    const observed = windows[part];
    if (!observed) continue;
    const candidates = [];
    for (const entry of relevant.filter(holding)) {
      const baseline = entry.consume.baseline?.[baselineKey], r = entry.grant.reservation;
      if (!baseline || !Number.isFinite(baseline.remainingPercent) || baseline.resetsAt !== r[resetKey]) continue;
      if (observed.resetsAt !== r[resetKey] || observed.observedAt < entry.settle.settledAt + settleLagMs) continue;
      const drop = baseline.remainingPercent - observed.remainingPercent;
      if (drop > 0) candidates.push({ entry, drop });
    }
    // The observed drop is one physical quantity: it is shared out once across the settled grants (earliest consume first), never claimed by each.
    let pool = Math.max(0, ...candidates.map(candidate => candidate.drop));
    for (const { entry, drop } of candidates.sort((a, b) => a.entry.consume.consumedAt - b.entry.consume.consumedAt)) {
      const claim = Math.min(drop, pool);
      pool -= claim;
      claims.set(entry.grant.grantId, { ...claims.get(entry.grant.grantId), [part]: claim });
    }
  }
  const holds = [];
  for (const entry of relevant) {
    const r = entry.grant.reservation, state = deriveState(entry, at);
    const alive = { five: at < r.fiveHourResetsAt, weekly: at < r.weeklyResetsAt };
    let five = 0, weekly = 0;
    // An unknown amount holds no points: it is capped instead (one open per provider, see openUnknownAmount).
    if (unknownAmountReservation(r)) continue;
    if (state === 'issued' || state === 'consumed' || state === 'orphaned') {
      five = alive.five ? r.fiveHourPercent : 0;
      weekly = alive.weekly ? weeklyPoints(r) : 0;
    } else if (state === 'settled' && holding(entry)) {
      const claim = claims.get(entry.grant.grantId) ?? {};
      const bracket = Number.isFinite(entry.settle.observedDelta?.deltaPercent) ? entry.settle.observedDelta.deltaPercent : 0;
      five = alive.five ? Math.max(0, round(r.fiveHourPercent - Math.max(claim.five ?? 0, bracket))) : 0;
      weekly = alive.weekly ? Math.max(0, round(weeklyPoints(r) - (claim.weekly ?? 0))) : 0;
    }
    if (five > 0 || weekly > 0) holds.push({ grantId: entry.grant.grantId, five, weekly });
  }
  return holds;
}

/**
 * The open unknown-amount grants of `provider` at `at` (owner decision, 2026-11-30: one unknown reservation per provider at a time). An
 * unknown-amount grant is open while it is issued, consumed or orphaned, and after settle until a trusted five-hour observation taken at
 * least settleLagMs after the settle can show its spend, or maxPostSettleHoldMs passes. Released, revoked and expired grants are closed.
 */
function openUnknownAmount({ grants, provider, at, five, settleLagMs, maxPostSettleHoldMs, excludeGrantId }) {
  return [...grants.values()].filter(entry => {
    const r = entry.grant.reservation;
    if (entry.grant.grantId === excludeGrantId || r.provider !== provider || !unknownAmountReservation(r)) return false;
    const state = deriveState(entry, at);
    if (state === 'issued' || state === 'consumed' || state === 'orphaned') return true;
    if (state !== 'settled') return false;
    const settledAt = entry.settle.settledAt;
    return at < settledAt + maxPostSettleHoldMs && !(Number.isFinite(five?.observedAt) && five.observedAt >= settledAt + settleLagMs);
  });
}

const totalHeld = holds => ({ five: round(holds.reduce((sum, hold) => sum + hold.five, 0)), weekly: round(holds.reduce((sum, hold) => sum + hold.weekly, 0)) });

/**
 * admit() with per-window holds: the held points are taken off each trusted window's remainingPercent and admit runs with an empty
 * reservedCosts. For one reservation this is the same decision admit makes with reservedCosts (weekly < weeklyCost, fiveHour < burstCost and
 * spendAvailable < cost are the same inequalities once the holds are subtracted; refills are always 0 inside admit's horizon); with no
 * reservation it is admit unchanged. Only waitUntil can differ (it no longer sees the reserved points in burstCost).
 */
export function admitAgainstHolds({ candidate, cost, quotaWindows, held, now }) {
  const take = (window, points) => ({ ...window, remainingPercent: Math.max(0, round(window.remainingPercent - points)) });
  const adjusted = quotaWindows.map(window => /week/i.test(window.kind ?? window.window) ? take(window, held.weekly)
    : /5h|session/i.test(window.kind ?? window.window) ? take(window, held.five) : window);
  return admit({ candidate, cost, capacity: { quotaWindows: adjusted }, now, reservedCosts: [] });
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
const baselineOf = w => ({ remainingPercent: w.remainingPercent, resetsAt: w.resetsAt, observedAt: w.observedAt });

/** The real path, or null: there is no lexical fallback, an unresolvable workspace binds to nothing (F13). */
async function resolveWorkspace(workspace) {
  if (typeof workspace !== 'string' || !workspace.trim()) return null;
  try { return await realpath(resolve(workspace)); } catch { return null; }
}

/**
 * Strict binding for ISSUE. Nothing is truncated or repaired: a missing field is `missing`, an over-long or malformed one is `invalid`
 * (F13). The workspace must resolve through realpath.
 */
async function normalizeBinding(binding) {
  const missing = [], invalid = [], value = {};
  for (const field of TEXT_FIELDS) {
    const raw = binding?.[field];
    if (raw === undefined || raw === null || (typeof raw === 'string' && !raw.trim())) missing.push(field);
    else if (typeof raw !== 'string' || raw.length > LIMIT.text) invalid.push(field);
    else value[field] = raw;
  }
  if (typeof value.provider === 'string' && !/^[a-z][a-z0-9-]*$/.test(value.provider)) invalid.push('provider');
  const effort = binding?.effort;
  if (effort === undefined || effort === null || effort === '') value.effort = null;
  else if (typeof effort !== 'string' || effort.length > LIMIT.effort) invalid.push('effort');
  else value.effort = effort;
  const permissions = binding?.permissions;
  if (permissions === undefined || permissions === null || (Array.isArray(permissions) && !permissions.length)) missing.push('permissions');
  else if (!Array.isArray(permissions) || !permissions.every(item => text(item) && item.length <= LIMIT.permission)) invalid.push('permissions');
  else value.permissions = [...new Set(permissions)].sort();
  if (binding?.workspace === undefined || binding?.workspace === null || binding?.workspace === '') missing.push('workspace');
  else if (typeof binding.workspace !== 'string') invalid.push('workspace');
  else {
    const real = await resolveWorkspace(binding.workspace);
    if (real) { value.workspace = real; value.workspaceKey = projectKeyForPath(real); } else missing.push('workspace');
  }
  return { value, missing: [...new Set(missing)], invalid: [...new Set(invalid)] };
}

/** The comparable form of a consume request: raw values, never repaired. An unusable field becomes null and so mismatches the grant. */
async function comparableRequest(request) {
  const out = {};
  for (const field of TEXT_FIELDS) out[field] = typeof request?.[field] === 'string' ? request[field] : null;
  out.effort = typeof request?.effort === 'string' && request.effort ? request.effort : null;
  out.permissions = Array.isArray(request?.permissions) && request.permissions.every(item => typeof item === 'string') ? [...new Set(request.permissions)].sort() : null;
  const real = await resolveWorkspace(request?.workspace);
  out.workspace = real;
  out.workspaceKey = real ? projectKeyForPath(real) : null;
  return out;
}

function bindingMismatches(grant, request) {
  const same = field => field === 'permissions' ? canonical(grant.permissions) === canonical(request.permissions) : (grant[field] ?? null) === (request[field] ?? null);
  const fields = BINDING_FIELDS.filter(field => !same(field));
  if (!fields.includes('workspace') && grant.workspaceKey !== request.workspaceKey) fields.push('workspace');
  return fields;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Transaction wrapper.

/**
 * Closed grants and unused expired grants past retention disappear with all their rows, and so do old violations, old freezes and
 * unparsable lines. An OPEN consumed grant is pruned only once nothing of it can still be held (its run allowance and both windows ended
 * before the cutoff); until then it stays and is reported by reconcile as overdue instead.
 */
function retainPolicy(folded, at) {
  const cutoff = at - RETENTION_MS, doomed = new Set();
  for (const [id, entry] of folded.grants) {
    const r = entry.grant.reservation;
    const end = entry.settle?.settledAt ?? entry.release?.releasedAt ?? entry.revoke?.revokedAt
      ?? (entry.consume ? Math.max(entry.consume.activeUntil, r.fiveHourResetsAt, r.weeklyResetsAt) : entry.grant.expiresAt);
    if (Number.isFinite(end) && end < cutoff) doomed.add(id);
  }
  return row => !KINDS.includes(row.source) || !(doomed.has(row.grantId) || (row.source === 'violation' && Date.parse(row.at) < cutoff)
    || (row.source === 'freeze' && row.freezeUntil < cutoff));
}

/**
 * Runs `body(ctx)` inside ONE locked ledger transaction. `ctx` has the fold (grants, violations, freezes), `at` (the clock sampled once the
 * lock is held), `seal(row)` and `row(source, fields)`. body returns `{ append: [rows], result }`; rows without a MAC are sealed here. A
 * refusal is `result.refuse`, thrown AFTER the commit, so a refusal can still record its violation row. `observe` makes it read-only.
 * A mutating transaction refuses to start on an unauthenticated history (F5): key_lost, ledger_unauthenticated or key_unusable.
 */
async function transact(homeDir, { now, prune = false, observe = false, ledgerDeps }, body) {
  let keyState = await readKey(homeDir);
  let result;
  try {
    result = await withLedgerTransaction(accountLedgerPath(homeDir), async rows => {
      const at = clock(now);
      const authorityRows = rows.filter(row => KINDS.includes(row.source));
      if (!keyState.key) keyState = await readKey(homeDir); // another process may have created it since the first look
      let key = keyState.key, condition = 'ok';
      if (!key) {
        if (authorityRows.length) {
          condition = 'key_lost';
          if (!observe) throw new AuthorityError('key_lost', 'The ledger holds authority rows but the authority key is missing or unusable; nothing can be authorized until recoverAuthority.');
        } else if (!observe) {
          if (keyState.problem === 'unusable') throw new AuthorityError('key_unusable', 'The authority key is unusable; use recoverAuthority.');
          key = await createKey(homeDir);
        }
      }
      const folded = key ? foldRows(authorityRows, key) : { grants: new Map(), violations: [], freezes: [], invalid: authorityRows };
      if (key && folded.invalid.length) {
        condition = 'ledger_unauthenticated';
        if (!observe) throw new AuthorityError('ledger_unauthenticated', `${folded.invalid.length} authority row(s) failed verification; nothing can be authorized until recoverAuthority.`, { invalidRows: folded.invalid.length });
      }
      const sealKey = key;
      const row = (source, fields) => ({ schema: SCHEMA, source, at: new Date(at).toISOString(), ...fields });
      const out = await body({ ...folded, at, condition, row, seal: r => sealRow(r, sealKey) });
      const append = (out.append ?? []).map(r => r.mac ? r : sealRow(r, sealKey));
      return { append, result: out.result, retain: prune && key ? retainPolicy(folded, at) : undefined };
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

/**
 * The cost is derived HERE and only here (F6): estimateTaskCost over the real project-ledger history of the role's tier plus the
 * provider's samples, in proximity order for the bound model (same model and tier, same family and tier, provider and tier). Without
 * history at any level the amount is unknown (no default percentage): the grant records an unknown-amount reservation. Callers cannot
 * supply it.
 */
async function derivedCost(homeDir, bound, at, history, seams) {
  if (seams?.estimate) return seams.estimate;
  const samples = await readUsageSamples(homeDir, bound.provider, { now: () => at });
  const { byProvider, defaultCost } = estimateTaskCost({ role: bound.role, model: bound.model, ledger: history, samples });
  return byProvider[bound.provider] ?? defaultCost;
}

/** The project launch rows of every role of the bound role's tier (the estimate's levels all hold the tier). The ledger reads legacy role
 * names under their canonical id, so each canonical id is read once (reading a legacy alias again would duplicate its rows). */
async function projectHistory(homeDir, bound) {
  const rows = [];
  for (const role of new Set(sameTierRoles(bound.role).map(role => roleIdsOnRead(role)[0] ?? role))) {
    try { rows.push(...await readLaunchLedger(homeDir, bound.workspace, role)); } catch { /* an unreadable ledger is no history */ }
  }
  return rows;
}

/** What a reservation records about its amount: an estimate with its provenance, or an unknown amount. Never observed consumption. */
function reservationAmount(cost) {
  const provenance = cost?.provenance ?? null;
  const estimate = { level: provenance?.level ?? null, samples: Number.isInteger(provenance?.samples) ? provenance.samples : 0 };
  if (isUnknownAmount(cost)) return { amount: 'unknown', fiveHourPercent: null, weeklyPercentPerBurst: null, costBasis: 'unknown-amount', estimate: { ...estimate, level: 'none' } };
  return { amount: 'estimated', fiveHourPercent: cost.fiveHourPercent,
    weeklyPercentPerBurst: Number.isFinite(cost.weeklyPercentPerBurst) ? cost.weeklyPercentPerBurst : null, costBasis: 'estimate', estimate };
}

/**
 * Issue a grant and reserve its quota in ONE transaction. Refuses (typed AuthorityError, nothing written) when the binding is incomplete or
 * malformed, the authority is frozen after a recovery, any window is not trusted-observed (quota_unknown | quota_stale | quota_exhausted),
 * or admit() rejects against the per-window holds of every other live grant on the same budget (admit_rejected, with `waitUntil`).
 * `requestId` makes a retry idempotent: the same id and binding returns the existing grant and writes nothing; the same id with another
 * binding is refused (request_id_conflict). `internalTestSeams` is for tests only; production callers never pass it.
 */
export async function issueGrant({ homeDir, binding, now, ttlMs = DEFAULT_GRANT_TTL_MS, requestId, settleLagMs = DEFAULT_SETTLE_LAG_MS,
  maxPostSettleHoldMs = DEFAULT_MAX_POST_SETTLE_HOLD_MS, ledgerDeps, internalTestSeams }) {
  const { value: bound, missing, invalid } = await normalizeBinding(binding);
  if (invalid.length) throw new AuthorityError('binding_invalid', `Grant binding is malformed or too long: ${invalid.join(', ')}.`, { fields: invalid });
  if (missing.length) throw new AuthorityError('binding_incomplete', `Grant binding is incomplete: ${missing.join(', ')}.`, { fields: missing });
  if (!Number.isInteger(ttlMs) || ttlMs <= 0) throw new AuthorityError('ttl_invalid', 'ttlMs must be a positive integer.');
  if (requestId !== undefined && (typeof requestId !== 'string' || !requestId || requestId.length > LIMIT.requestId)) throw new AuthorityError('request_id_invalid', 'requestId must be a non-empty string of at most 120 characters.');
  const history = await projectHistory(homeDir, bound);
  return transact(homeDir, { now, prune: true, ledgerDeps }, async ctx => {
    const { at } = ctx;
    const summary = grant => ({ grantId: grant.grantId, grant, reservation: grant.reservation, expiresAt: grant.expiresAt });
    if (requestId !== undefined) {
      const existing = [...ctx.grants.values()].find(entry => entry.grant.requestId === requestId);
      if (existing) {
        if (bindingMismatches(existing.grant, bound).length) return refuse('request_id_conflict', 'The requestId was already used with a different binding.');
        return { result: { value: { ...summary(existing.grant), replayed: true } } };
      }
    }
    const frozenUntil = Math.max(0, ...ctx.freezes.map(freeze => freeze.freezeUntil));
    if (at < frozenUntil) return refuse('authority_frozen', 'Issuing is frozen after an authority recovery until any lost running grant must have ended.', { waitUntil: frozenUntil });
    const windows = await trustedWindows(homeDir, bound.provider, at);
    if (windows.refusal) return refuse(windows.refusal.code, windows.refusal.message, windows.refusal);
    const cost = await derivedCost(homeDir, bound, at, history, internalTestSeams);
    if (isUnknownAmount(cost)) {
      const open = openUnknownAmount({ grants: ctx.grants, provider: bound.provider, at, five: windows.five, settleLagMs, maxPostSettleHoldMs });
      if (open.length) {
        return refuse('unknown_amount_open', `Another launch with an unknown task cost is already open on ${bound.provider} (grant ${open[0].grant.grantId}); at most one unknown-amount reservation per provider, wait until it settles.`,
          { waitUntil: null, openGrantId: open[0].grant.grantId });
      }
    }
    const held = totalHeld(computeHolds({ grants: ctx.grants, provider: bound.provider, budgetKey: windows.budget.budgetKey, at,
      windows: { five: windows.five, weekly: windows.weekly }, settleLagMs, maxPostSettleHoldMs }));
    const decision = admitAgainstHolds({ candidate: { adapterId: bound.provider }, cost, quotaWindows: windows.quotaWindows, held, now: at });
    if (!decision.admitted) return refuse('admit_rejected', decision.reason, { waitUntil: decision.waitUntil ?? null, reason: decision.reason });
    const grant = ctx.seal(ctx.row('grant', {
      grantId: randomUUID(), issuedAt: at, expiresAt: at + ttlMs, ...bound, ...(requestId !== undefined ? { requestId } : {}),
      reservation: { provider: bound.provider, budgetKey: windows.budget.budgetKey, budgetScope: windows.budget.scope, ...reservationAmount(cost),
        fiveHourResetsAt: windows.five.resetsAt, weeklyResetsAt: windows.weekly.resetsAt, observedAt: windows.five.observedAt },
      evidence: { fiveHour: evidenceOf(windows.five), weekly: evidenceOf(windows.weekly) },
    }));
    return { append: [grant], result: { value: summary(grant) } };
  });
}

/**
 * Consume a grant exactly once. Re-verifies everything at the moment of use, under the lock: state, every binding field against the
 * request, and the budget against FRESH trusted windows with the holds of all OTHER grants on the grant's STORED budget. A refusal that
 * proves misuse (binding mismatch, double consume, untrusted quota, a changed account) appends a violation row; a refusal for lack of
 * capacity does not. A refused consume leaves the grant issued and its reservation intact. The consume row records the quota baseline of
 * both windows, which the post-settle hold later compares against.
 */
export async function consumeGrant({ homeDir, grantId, request, now, executionId, maxRunMs = DEFAULT_MAX_RUN_MS, settleLagMs = DEFAULT_SETTLE_LAG_MS,
  maxPostSettleHoldMs = DEFAULT_MAX_POST_SETTLE_HOLD_MS, ledgerDeps }) {
  if (executionId !== undefined && !validExecutionId(executionId)) throw new AuthorityError('execution_id_invalid', 'Invalid execution id.');
  if (!Number.isInteger(maxRunMs) || maxRunMs <= 0) throw new AuthorityError('max_run_invalid', 'maxRunMs must be a positive integer.');
  const requested = await comparableRequest(request);
  return transact(homeDir, { now, ledgerDeps }, async ctx => {
    const { at } = ctx;
    const entry = ctx.grants.get(grantId);
    if (!entry) return refuse('grant_not_found', 'No such grant.');
    if (entry.consume) return { append: [violation(ctx, 'double_consume', grantId, { executionId: bounded(entry.consume.executionId, 64) })], ...refuse('grant_consumed', 'The grant was already consumed.') };
    if (entry.revoke) return refuse('grant_revoked', 'The grant was revoked.');
    if (entry.release) return refuse('grant_released', 'The grant was released.');
    if (at < entry.grant.issuedAt) return refuse('clock_regression', 'The clock is before the grant was issued.');
    if (at >= entry.grant.expiresAt) return refuse('grant_expired', 'The grant expired before use.');
    const fields = bindingMismatches(entry.grant, requested);
    if (fields.length) return { append: [violation(ctx, 'binding_mismatch', grantId, { fields: fields.slice(0, 12) })], ...refuse('binding_mismatch', `The request does not match the grant binding: ${fields.join(', ')}.`, { fields }) };
    const id = executionId ?? randomUUID();
    if ([...ctx.grants.values()].some(other => other.consume?.executionId === id)) return refuse('execution_id_in_use', 'The execution id already belongs to another grant.');
    const r = entry.grant.reservation;
    const windows = await trustedWindows(homeDir, r.provider, at);
    if (windows.refusal) return { append: [violation(ctx, windows.refusal.code, grantId)], ...refuse(windows.refusal.code, windows.refusal.message, windows.refusal) };
    // The grant stays on the budget it was issued against; a different account behind the quota now is never migrated to silently.
    if (windows.budget.budgetKey !== r.budgetKey) return { append: [violation(ctx, 'account_changed', grantId)], ...refuse('account_changed', 'The trusted quota now belongs to a different budget than the one this grant reserved.') };
    const held = totalHeld(computeHolds({ grants: ctx.grants, provider: r.provider, budgetKey: r.budgetKey, at,
      windows: { five: windows.five, weekly: windows.weekly }, settleLagMs, maxPostSettleHoldMs, excludeGrantId: grantId }));
    const decision = admitAgainstHolds({ candidate: { adapterId: r.provider }, cost: { fiveHourPercent: r.fiveHourPercent, weeklyPercentPerBurst: r.weeklyPercentPerBurst, amount: r.amount ?? 'estimated' },
      quotaWindows: windows.quotaWindows, held, now: at });
    if (!decision.admitted) return refuse('admit_rejected', decision.reason, { waitUntil: decision.waitUntil ?? null, reason: decision.reason });
    const consume = ctx.seal(ctx.row('consume', { grantId, grantMac: entry.grant.mac, executionId: id, consumedAt: at, activeUntil: at + maxRunMs,
      baseline: { fiveHour: baselineOf(windows.five), weekly: baselineOf(windows.weekly) } }));
    return { append: [consume], result: { value: { grantId, executionId: id, consumedAt: at, activeUntil: at + maxRunMs, grant: entry.grant } } };
  });
}

function normalizeOutcome(outcome) {
  if (!OUTCOME_STATUSES.includes(outcome?.status)) throw new AuthorityError('outcome_invalid', `Outcome status must be one of ${OUTCOME_STATUSES.join(', ')}.`);
  return { status: outcome.status, ...(text(outcome.reason) ? { reason: outcome.reason.slice(0, 200) } : {}),
    ...(Number.isInteger(outcome.durationMs) && outcome.durationMs >= 0 ? { durationMs: outcome.durationMs } : {}),
    ...(Number.isInteger(outcome.exitCode) ? { exitCode: outcome.exitCode } : {}) };
}

const validReading = reading => reading && typeof reading === 'object' && typeof reading.remainingPercent === 'number' && Number.isFinite(reading.remainingPercent)
  && reading.remainingPercent >= 0 && reading.remainingPercent <= 100 && Number.isFinite(reading.observedAt) && Number.isFinite(reading.resetsAt);

/**
 * 'bracketed' means exactly this and no more: the caller supplied two readings of the SAME five-hour window instance that enclose the
 * consume (before <= consumedAt < after <= settle time), the quota only went down, and no other Kairo grant on this budget was active in
 * [before, after]. It does NOT exclude usage by anything outside Kairo, so it is an audit record, never an automatic attribution: nothing in
 * this module feeds it into cost estimates (invariant 10). The only use of the delta is to shrink the post-settle HOLD of this grant's own
 * five-hour part. Every other case is attribution 'none' with no delta.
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
 * Close the active run of a consumed grant exactly once. A repeated or concurrent settle returns the first result and appends nothing.
 * The reservation does not vanish at settle: it moves to the post-settle hold described in the header.
 */
export async function settleGrant({ homeDir, grantId, outcome, observed, now, ledgerDeps }) {
  const normalized = normalizeOutcome(outcome);
  return transact(homeDir, { now, ledgerDeps }, async ctx => {
    const { at } = ctx;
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
  return transact(homeDir, { now, ledgerDeps }, async ctx => {
    const entry = ctx.grants.get(grantId);
    if (!entry) return refuse('grant_not_found', 'No such grant.');
    if (entry.revoke) return { result: { value: { grantId, replayed: true, revoke: entry.revoke } } };
    if (entry.consume) return refuse('grant_consumed', 'A consumed grant cannot be revoked; settle or reconcile it.');
    if (entry.release) return { result: { value: { grantId, replayed: true, release: entry.release } } };
    const revoke = ctx.seal(ctx.row('revoke', { grantId, revokedAt: ctx.at, reason: bounded(reason) ?? 'revoked' }));
    return { append: [revoke], result: { value: { grantId, replayed: false, revoke } } };
  });
}

/** The injected lookup with a bound: true, false, or null (unknown: a throw, a timeout or any other answer). Only false can ever release. */
async function lookup(fn, executionId, timeoutMs) {
  let timer;
  try {
    const answer = await Promise.race([Promise.resolve().then(() => fn(executionId)), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('lookup timeout')), timeoutMs); })]);
    return answer === true ? true : answer === false ? false : null;
  } catch { return null; } finally { clearTimeout(timer); }
}

/**
 * Idempotent compensation, safe to run any number of times and concurrently:
 *  1. a read-only fold lists the orphan candidates (consumed, no settle, past activeUntil);
 *  2. `hasLaunchRow(executionId)` is awaited for each OUTSIDE any lock, each call bounded by `lookupTimeoutMs`; a throw or a timeout is unknown;
 *  3. ONE transaction re-folds and releases an issued grant past expiresAt ('expired'), and releases a candidate ('no-launch') only if it is
 *     still orphaned with the very same consume row AND the lookup said false.
 * True or unknown (or no function at all) leaves an orphan holding its reservation until it settles or its windows reset. A grant TTL alone
 * never releases an active execution. Slice B must make a launch impossible after a release (header, protocol point 1).
 */
export async function reconcile({ homeDir, now, hasLaunchRow, lookupTimeoutMs = DEFAULT_LOOKUP_TIMEOUT_MS, ledgerDeps }) {
  const lookups = new Map();
  if (typeof hasLaunchRow === 'function') {
    const candidates = await transact(homeDir, { now, observe: true }, async ctx => ({ result: { value: [...ctx.grants.values()]
      .filter(entry => deriveState(entry, ctx.at) === 'orphaned').map(entry => ({ grantId: entry.grant.grantId, executionId: entry.consume.executionId, consumeMac: entry.consume.mac })) } }));
    for (const candidate of candidates) lookups.set(candidate.grantId, { consumeMac: candidate.consumeMac, launched: await lookup(hasLaunchRow, candidate.executionId, lookupTimeoutMs) });
  }
  return transact(homeDir, { now, prune: true, ledgerDeps }, async ctx => {
    const { at } = ctx;
    const append = [], released = [], orphaned = [], overdue = [];
    const release = (grantId, reason) => { append.push(ctx.seal(ctx.row('release', { grantId, releasedAt: at, reason }))); released.push({ grantId, reason }); };
    for (const [grantId, entry] of ctx.grants) {
      const state = deriveState(entry, at);
      if (state === 'expired') release(grantId, 'expired');
      else if (state === 'orphaned') {
        const found = lookups.get(grantId);
        if (found && found.consumeMac === entry.consume.mac && found.launched === false) release(grantId, 'no-launch');
        else {
          orphaned.push(grantId);
          if (at >= entry.consume.activeUntil + RETENTION_MS) overdue.push(grantId);
        }
      }
    }
    return { append, result: { value: { released, orphaned, overdue } } };
  });
}

/** Release unused expired grants only; consumed grants are never touched. */
export const releaseExpired = ({ homeDir, now, ledgerDeps }) => reconcile({ homeDir, now, ledgerDeps });

/**
 * The explicit recovery from a lost key or an unauthenticated ledger (F5). Requires `confirm: true`. Under the ledger lock it archives the
 * old ledger (and key) next to the originals as `.lost-<timestamp>-<id>` files, publishes a fresh key and a fresh ledger that starts with a
 * FREEZE row, so issueGrant refuses until `now + DEFAULT_MAX_RUN_MS + DEFAULT_GRANT_TTL_MS` (the longest a lost consumed grant could still
 * be running). The swap order is crash-safe: every intermediate state is one the fail-closed checks refuse, and recovery can be repeated.
 */
export async function recoverAuthority({ homeDir, confirm, now, ledgerDeps }) {
  if (confirm !== true) throw new AuthorityError('confirmation_required', 'recoverAuthority archives the ledger and key; pass confirm: true.');
  const ledger = accountLedgerPath(homeDir), keyPath = authorityKeyPath(homeDir);
  const exists = async path => Boolean(await stat(path).catch(() => null));
  try {
    return await withLedgerTransaction(ledger, async (_rows, tx) => {
      const at = clock(now);
      const stamp = `${new Date(at).toISOString().replace(/[:.]/g, '-')}-${randomBytes(3).toString('hex')}`;
      const staged = await stageKey(keyPath);
      const freezeUntil = at + DEFAULT_MAX_RUN_MS + DEFAULT_GRANT_TTL_MS;
      const freeze = sealRow({ schema: SCHEMA, source: 'freeze', at: new Date(at).toISOString(), recoveredAt: at, freezeUntil, reason: 'recovery' }, staged.key);
      const fresh = `${ledger}.recovering.${stamp}`;
      const handle = await open(fresh, 'wx', 0o600);
      try { await handle.writeFile(JSON.stringify(freeze) + '\n'); await handle.sync(); } finally { await handle.close(); }
      await tx.fence();
      const archivedLedger = await exists(ledger) ? `${ledger}.lost-${stamp}` : null;
      const archivedKey = await exists(keyPath) ? `${keyPath}.lost-${stamp}` : null;
      if (archivedLedger) await link(ledger, archivedLedger);
      if (archivedKey) await link(keyPath, archivedKey);
      await rename(fresh, ledger);
      await rename(staged.temp, keyPath);
      return { result: { archivedLedger, archivedKey, freezeUntil } };
    }, ledgerDeps);
  } catch (error) {
    if (!error.code && /busy/i.test(error.message)) throw new AuthorityError('ledger_busy', 'The authority ledger is busy; nothing was recovered.');
    throw error;
  }
}

/** Read-only view of the fold at `now` for diagnostics and tests: no row is written. `condition` reports ok | key_lost | ledger_unauthenticated. */
export async function readAuthorityState({ homeDir, now, settleLagMs = DEFAULT_SETTLE_LAG_MS, maxPostSettleHoldMs = DEFAULT_MAX_POST_SETTLE_HOLD_MS }) {
  return transact(homeDir, { now, observe: true }, async ctx => {
    const { at } = ctx;
    const observed = new Map();
    for (const provider of new Set([...ctx.grants.values()].map(entry => entry.grant.reservation.provider))) {
      const windows = await latestObservedWindows(homeDir, provider, { now: () => at });
      observed.set(provider, Object.fromEntries([['five', '5h'], ['weekly', 'weekly']].flatMap(([part, name]) => {
        const window = windows.find(w => w.window === name);
        return window?.state === 'observed' ? [[part, window]] : [];
      })));
    }
    const holdsFor = new Map();
    const grants = [...ctx.grants.values()].map(entry => {
      const r = entry.grant.reservation, id = `${r.provider}|${r.budgetKey}`;
      if (!holdsFor.has(id)) holdsFor.set(id, computeHolds({ grants: ctx.grants, provider: r.provider, budgetKey: r.budgetKey, at, windows: observed.get(r.provider), settleLagMs, maxPostSettleHoldMs }));
      const held = holdsFor.get(id).find(hold => hold.grantId === entry.grant.grantId);
      const unknownOpen = unknownAmountReservation(r) && openUnknownAmount({ grants: new Map([[entry.grant.grantId, entry]]), provider: r.provider, at,
        five: observed.get(r.provider)?.five, settleLagMs, maxPostSettleHoldMs }).length > 0;
      return { grantId: entry.grant.grantId, state: deriveState(entry, at), holds: Boolean(held), held: { fiveHourPercent: held?.five ?? 0, weeklyPercent: held?.weekly ?? 0 },
        amount: unknownAmountReservation(r) ? 'unknown' : 'estimated', unknownAmountOpen: unknownOpen,
        ...Object.fromEntries([...BINDING_FIELDS, 'workspaceKey', 'issuedAt', 'expiresAt', 'reservation', 'requestId'].map(field => [field, entry.grant[field]])),
        executionId: entry.consume?.executionId ?? null, consumedAt: entry.consume?.consumedAt ?? null, activeUntil: entry.consume?.activeUntil ?? null,
        releaseReason: entry.release?.reason ?? null, revokeReason: entry.revoke?.reason ?? null, settle: entry.settle ?? null, baseline: entry.consume?.baseline ?? null };
    });
    return { result: { value: { grants, violations: ctx.violations, invalidRows: ctx.invalid.length, condition: ctx.condition,
      freezeUntil: Math.max(0, ...ctx.freezes.map(freeze => freeze.freezeUntil)) } } };
  });
}
