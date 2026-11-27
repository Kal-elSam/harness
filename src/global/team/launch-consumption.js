// kairo.consumption/v1: passive per-execution consumption, kept beside the launch ledger in the private session area.
// It reads data that already exists locally (the ledger, usage samples, a Codex rollout, a Claude subagent transcript an exact resolver
// supplies) and never spawns a provider or contacts a model. Observed, estimated and unattributed values are separate fields:
//   tokens          observed usage from a provider artifact joined by an exact id (thread id, agent id); null when there is none, never 0
//   estimatedTokens a labelled estimate, never summed into tokens
//   quota.delta     a change in the account quota snapshot; per launch only when exactly one recorded launch overlaps the bracketed span
// A quota delta is never copied into tokens, and no per-model share is ever invented from it. This module changes no quota policy.
import { chmod, mkdir, open, readFile, readdir, rename, rm, stat } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { harnessHomePaths, resolveHomeDir } from '../paths.js';
import { resolveProjectRoot } from '../architect/architect-store.js';
import { launchLedgerPath } from './launch-ledger.js';
import { isProviderThreadId } from '../runtime/provider-session.js';
import { validExecutionId } from './task-identity.js';
import { readUsageSamples } from '../observability/usage-samples.js';
import { readCodexRolloutByThreadIds, summarizeClaudeTranscript } from '../observability/agent-session-telemetry.js';

export const CONSUMPTION_SCHEMA = 'kairo.consumption/v1';
export const CONSUMPTION_LEGEND = 'observed tokens come from the provider artifact joined by id; quota deltas are shown only when exactly one launch overlaps; otherwise ambiguous; nothing here changes quota policy.';
export const CONSUMPTION_USAGE = 'Use kairo team consumption collect [--since DURATION|ISO] [--json] or kairo team consumption [--json] [--since DURATION|ISO] [--limit N].';
export const DURATION_BASES = Object.freeze(['host_stop_bounded', 'process_exit', 'unknown']);
export const TOKEN_SOURCES = Object.freeze(['observed_usage', 'estimated', 'unknown']);
export const MEASURED_BY = Object.freeze(['claude_subagent_transcript', 'codex_rollout', 'claude_result_event', 'none']);
export const ATTRIBUTION_CONFIDENCES = Object.freeze(['exact', 'concurrent_ambiguous', 'none']);
export const QUOTA_ATTRIBUTIONS = Object.freeze(['observed_quota_delta', 'unattributed']);

const RETENTION_MS = 8 * 86400000;
const STALE_LOCK_MS = 30000;
/** A launch with no recorded end is treated as open for this long when judging overlap, and is recorded without an outcome after it. */
export const OPEN_LAUNCH_BOUND_MS = 6 * 3600000;
/** Two probes report the same reset time within a minute of jitter; a larger gap is a new quota window. */
const SAME_WINDOW_TOLERANCE_MS = 10 * 60000;
const MAX_IDS = 20;
const QUOTA_WINDOWS = Object.freeze(['weekly', '5h']);
const TOKEN_KEYS = Object.freeze(['input', 'output', 'cacheRead', 'cacheWrite']);
const SINCE_ERROR = 'Invalid --since. Use a duration such as 90m, 2h or 7d, or an ISO timestamp.';
const UNITS = { m: 60000, h: 3600000, d: 86400000 };

export function consumptionPath(homeDir, projectRoot) {
  return join(dirname(launchLedgerPath(homeDir, projectRoot)), 'consumption.jsonl');
}

export function parseSince(value, now) {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  const duration = /^([1-9]\d*)([mhd])$/.exec(text);
  if (duration) return now - Number(duration[1]) * UNITS[duration[2]];
  const iso = /^\d{4}-\d{2}-\d{2}/.test(text) ? Date.parse(text) : NaN;
  if (Number.isFinite(iso)) return iso;
  throw new Error(SINCE_ERROR);
}

async function readRows(path) {
  let text;
  try { text = await readFile(path, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  return text.split('\n').filter(Boolean).flatMap(line => { try { const row = JSON.parse(line); return row && typeof row === 'object' && !Array.isArray(row) ? [row] : []; } catch { return []; } });
}

const isoOf = value => Number.isFinite(value) ? new Date(value).toISOString() : null;
const count = value => Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null;

/** Only the known numeric counters, each a non-negative integer; null unless every required counter is present. */
function cleanTokens(tokens) {
  if (!tokens || typeof tokens !== 'object') return null;
  const out = {};
  for (const key of TOKEN_KEYS) { const value = count(tokens[key]); if (value === null) return null; out[key] = value; }
  const reasoning = count(tokens.reasoning);
  if (reasoning !== null) out.reasoning = reasoning;
  return out;
}
/** An estimate may be partial: whichever counters are valid numbers are kept. */
function cleanEstimate(estimate) {
  if (!estimate || typeof estimate !== 'object') return null;
  const out = {};
  for (const key of [...TOKEN_KEYS, 'reasoning']) { const value = count(estimate[key]); if (value !== null) out[key] = value; }
  return Object.keys(out).length ? out : null;
}

/** The quota window to report: weekly first. A window counts for the delta only when both samples exist and belong to the same window. */
function quotaOf({ provider, samples, launchAt, outcomeAt, hasOutcome }) {
  const empty = { before: null, after: null, points: null, window: null, bracketed: false };
  if (!hasOutcome) return empty;
  const options = QUOTA_WINDOWS.map(window => {
    const rows = samples.filter(row => row?.provider === provider && row.window === window && Number.isFinite(row.timestamp) && Number.isFinite(row.resetsAt) && Number.isFinite(row.remainingPercent));
    const before = rows.filter(row => row.timestamp <= launchAt).sort((a, b) => b.timestamp - a.timestamp)[0] ?? null;
    const after = rows.filter(row => row.timestamp >= outcomeAt).sort((a, b) => a.timestamp - b.timestamp)[0] ?? null;
    const points = before && after && Math.abs(before.resetsAt - after.resetsAt) <= SAME_WINDOW_TOLERANCE_MS ? before.remainingPercent - after.remainingPercent : null;
    return { window, before, after, points: points !== null && points >= 1 ? points : null };
  });
  const chosen = options.find(option => option.points !== null) ?? options.find(option => option.before && option.after) ?? options.find(option => option.before || option.after);
  return chosen ? { ...chosen, bracketed: Boolean(chosen.before && chosen.after) } : empty;
}
const sampleRef = (row, window, provider) => row ? { provider, window, remainingPercent: row.remainingPercent, sampleAt: isoOf(row.timestamp) } : null;

/**
 * One record per execution. Pure: every input is explicit.
 *   launchAt, outcomeAt   epoch ms from the ledger launch and outcome rows (outcomeAt null when none was recorded)
 *   execDurationMs        the process duration an exec outcome recorded, when it did
 *   others                the other recorded launches of the same provider: { id, startAt, endAt|null }
 *   samples               the provider's usage samples
 *   measured              { source, tokens, model, ref } from an artifact joined by an exact id, or null
 *   estimate              a labelled estimate, or null
 */
export function buildConsumption(input) {
  const { executionId, provider, launchAt, outcomeAt = null, execDurationMs = null, others = [], samples = [], measured = null, estimate = null, collectedAt = Date.now() } = input;
  const hasOutcome = Number.isFinite(outcomeAt) && outcomeAt >= launchAt;
  const quota = quotaOf({ provider, samples, launchAt, outcomeAt, hasOutcome });
  // The quota delta spans from the sample before the launch to the sample after the outcome: any launch active anywhere in that span
  // may be inside it. Without samples the span is the launch window itself; an open launch is bounded.
  const spanStart = quota.before ? Math.min(launchAt, quota.before.timestamp) : launchAt;
  const spanEnd = hasOutcome ? (quota.after ? Math.max(outcomeAt, quota.after.timestamp) : outcomeAt) : launchAt + OPEN_LAUNCH_BOUND_MS;
  const overlapping = others.filter(other => other.id !== executionId && Number.isFinite(other.startAt)
    && other.startAt <= spanEnd && (Number.isFinite(other.endAt) ? other.endAt : other.startAt + OPEN_LAUNCH_BOUND_MS) >= spanStart);

  const tokens = measured && MEASURED_BY.includes(measured.source) && measured.source !== 'none' ? cleanTokens(measured.tokens) : null;
  const estimated = cleanEstimate(estimate);
  const single = overlapping.length === 0;
  const confidence = tokens ? 'exact' : hasOutcome && !single ? 'concurrent_ambiguous' : 'none';
  const exec = Number.isInteger(execDurationMs) && execDurationMs >= 0;
  return {
    schema: CONSUMPTION_SCHEMA, executionId, provider,
    launchAt: isoOf(launchAt), outcomeAt: isoOf(outcomeAt),
    durationMs: exec ? execDurationMs : hasOutcome ? outcomeAt - launchAt : null,
    durationBasis: exec ? 'process_exit' : hasOutcome ? 'host_stop_bounded' : 'unknown',
    tokens, tokenSource: tokens ? 'observed_usage' : estimated ? 'estimated' : 'unknown',
    measuredBy: tokens ? measured.source : 'none',
    ...(tokens && typeof measured.ref === 'string' ? { evidenceRef: measured.ref } : {}),
    ...(estimated ? { estimatedTokens: estimated } : {}),
    model: { reported: tokens && typeof measured.model === 'string' && measured.model ? measured.model : null },
    quota: {
      before: sampleRef(quota.before, quota.window, provider), after: sampleRef(quota.after, quota.window, provider),
      delta: quota.points !== null ? { points: quota.points, window: quota.window, attribution: single && quota.bracketed ? 'observed_quota_delta' : 'unattributed' } : null,
    },
    concurrency: { overlappingLaunches: overlapping.length, ids: overlapping.slice(0, MAX_IDS).map(other => other.id) },
    attributionConfidence: confidence,
    collectedAt: isoOf(collectedAt),
  };
}

// ---- the schema: allowlisted keys only; numbers, ids, enum strings, timestamps and opaque references ----

const REQUIRED = ['schema', 'executionId', 'provider', 'launchAt', 'outcomeAt', 'durationMs', 'durationBasis', 'tokens', 'tokenSource', 'measuredBy', 'model', 'quota', 'concurrency', 'attributionConfidence', 'collectedAt'];
const OPTIONAL = ['evidenceRef', 'estimatedTokens'];
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const isIso = value => typeof value === 'string' && ISO.test(value) && Number.isFinite(Date.parse(value));
const isCount = value => Number.isInteger(value) && value >= 0;
const isPlain = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function keys(value, allowed, required, path, problems) {
  if (!isPlain(value)) { problems.push(`${path || 'row'} must be an object`); return false; }
  for (const key of Object.keys(value)) if (!allowed.includes(key)) problems.push(`${path}${key} is not an allowed field`);
  for (const key of required) if (!(key in value)) problems.push(`${path}${key} is missing`);
  return true;
}
function tokensProblems(value, path, problems, partial) {
  if (!keys(value, [...TOKEN_KEYS, 'reasoning'], partial ? [] : TOKEN_KEYS, path, problems)) return;
  for (const [key, number] of Object.entries(value)) if (!isCount(number)) problems.push(`${path}${key} must be a non-negative integer`);
}
function sampleProblems(value, path, problems) {
  if (value === null) return;
  if (!keys(value, ['provider', 'window', 'remainingPercent', 'sampleAt'], ['provider', 'window', 'remainingPercent', 'sampleAt'], path, problems)) return;
  if (!/^[a-z][a-z0-9._-]{0,31}$/.test(value.provider)) problems.push(`${path}provider is invalid`);
  if (!QUOTA_WINDOWS.includes(value.window)) problems.push(`${path}window is invalid`);
  if (!(typeof value.remainingPercent === 'number' && value.remainingPercent >= 0 && value.remainingPercent <= 100)) problems.push(`${path}remainingPercent is invalid`);
  if (!isIso(value.sampleAt)) problems.push(`${path}sampleAt is invalid`);
}

/** The problems of one row against kairo.consumption/v1; an empty list means it is valid. Rejects any key outside the allowlist. */
export function validateConsumptionRow(row) {
  const problems = [];
  if (!keys(row, [...REQUIRED, ...OPTIONAL], REQUIRED, '', problems)) return problems;
  if (row.schema !== CONSUMPTION_SCHEMA) problems.push('schema is not kairo.consumption/v1');
  if (validExecutionId(row.executionId) === null) problems.push('executionId is invalid');
  if (!(typeof row.provider === 'string' && /^[a-z][a-z0-9._-]{0,31}$/.test(row.provider))) problems.push('provider is invalid');
  if (!isIso(row.launchAt)) problems.push('launchAt is invalid');
  if (row.outcomeAt !== null && !isIso(row.outcomeAt)) problems.push('outcomeAt is invalid');
  if (!isIso(row.collectedAt)) problems.push('collectedAt is invalid');
  if (row.durationMs !== null && !isCount(row.durationMs)) problems.push('durationMs is invalid');
  if (!DURATION_BASES.includes(row.durationBasis)) problems.push('durationBasis is invalid');
  if (!TOKEN_SOURCES.includes(row.tokenSource)) problems.push('tokenSource is invalid');
  if (!MEASURED_BY.includes(row.measuredBy)) problems.push('measuredBy is invalid');
  if (!ATTRIBUTION_CONFIDENCES.includes(row.attributionConfidence)) problems.push('attributionConfidence is invalid');
  if (row.tokens !== null) tokensProblems(row.tokens, 'tokens.', problems, false);
  if ('estimatedTokens' in row) tokensProblems(row.estimatedTokens, 'estimatedTokens.', problems, true);
  // An opaque basename: no directory, no whitespace, no mail address.
  if ('evidenceRef' in row && !(typeof row.evidenceRef === 'string' && /^[A-Za-z0-9._-]{1,200}$/.test(row.evidenceRef))) problems.push('evidenceRef must be an opaque file name');
  if (keys(row.model, ['reported'], ['reported'], 'model.', problems) && row.model.reported !== null
    && !(typeof row.model.reported === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:+/-]{0,119}$/.test(row.model.reported))) problems.push('model.reported is invalid');
  if (keys(row.quota, ['before', 'after', 'delta'], ['before', 'after', 'delta'], 'quota.', problems)) {
    sampleProblems(row.quota.before, 'quota.before.', problems);
    sampleProblems(row.quota.after, 'quota.after.', problems);
    const delta = row.quota.delta;
    if (delta !== null && keys(delta, ['points', 'window', 'attribution'], ['points', 'window', 'attribution'], 'quota.delta.', problems)) {
      if (!(Number.isInteger(delta.points) && delta.points >= 1)) problems.push('quota.delta.points must be an integer of at least 1');
      if (!QUOTA_WINDOWS.includes(delta.window)) problems.push('quota.delta.window is invalid');
      if (!QUOTA_ATTRIBUTIONS.includes(delta.attribution)) problems.push('quota.delta.attribution is invalid');
    }
  }
  if (keys(row.concurrency, ['overlappingLaunches', 'ids'], ['overlappingLaunches', 'ids'], 'concurrency.', problems)) {
    if (!isCount(row.concurrency.overlappingLaunches)) problems.push('concurrency.overlappingLaunches is invalid');
    if (!Array.isArray(row.concurrency.ids) || row.concurrency.ids.length > MAX_IDS || row.concurrency.ids.some(id => validExecutionId(id) === null)) problems.push('concurrency.ids must be execution ids');
  }
  // Consistency: observed tokens, their source and the confidence agree; an estimate or a quota delta never stands in for them.
  if ((row.tokens !== null) !== (row.tokenSource === 'observed_usage')) problems.push('tokenSource disagrees with tokens');
  if ((row.tokens !== null) !== (row.measuredBy !== 'none')) problems.push('measuredBy disagrees with tokens');
  if ((row.attributionConfidence === 'exact') !== (row.tokens !== null)) problems.push('attributionConfidence disagrees with tokens');
  return problems;
}

// ---- reading ----

/** Valid rows only, oldest first. Read-only: it creates nothing and takes no lock. */
export async function readConsumption(homeDir, projectRoot, { now = Date.now(), since, limit } = {}) {
  const cutoff = parseSince(since, now);
  const rows = (await readRows(consumptionPath(homeDir, projectRoot)))
    .filter(row => row.schema === CONSUMPTION_SCHEMA && validateConsumptionRow(row).length === 0)
    .filter(row => cutoff === null || Date.parse(row.launchAt) >= cutoff)
    .sort((a, b) => Date.parse(a.launchAt) - Date.parse(b.launchAt));
  return Number.isInteger(limit) && limit > 0 ? rows.slice(-limit) : rows;
}

const tokensText = tokens => `tokens in ${tokens.input} out ${tokens.output} cache ${tokens.cacheRead}/${tokens.cacheWrite}`;

/** The compact consumption fragment shared by this view and `team launches`. */
export function consumptionBrief(row) {
  const tokens = row.tokens ? tokensText(row.tokens) : row.estimatedTokens ? `tokens unknown (estimated in ${row.estimatedTokens.input ?? '-'} out ${row.estimatedTokens.output ?? '-'})` : 'tokens unknown';
  return `${tokens} [${row.attributionConfidence}]`;
}

/** The compact projection `team launches` attaches to a launch that has a consumption row. */
export function consumptionSummary(row) {
  return { tokens: row.tokens, tokenSource: row.tokenSource, ...(row.estimatedTokens ? { estimatedTokens: row.estimatedTokens } : {}), measuredBy: row.measuredBy,
    attributionConfidence: row.attributionConfidence, quotaDelta: row.quota.delta, durationMs: row.durationMs, durationBasis: row.durationBasis };
}

export function formatConsumptionLine(row) {
  const delta = row.quota?.delta;
  return [`${row.launchAt} ${row.provider} ${row.executionId.slice(0, 8)}`, consumptionBrief(row),
    delta ? `quota -${delta.points} ${delta.window} (${delta.attribution})` : 'quota no delta',
    ...(row.concurrency.overlappingLaunches ? [`concurrent ${row.concurrency.overlappingLaunches}`] : []),
    row.durationMs === null ? 'duration unknown' : `duration ${Math.round(row.durationMs / 1000)}s ${row.durationBasis}`,
    `by ${row.measuredBy}`].join(' | ');
}

// ---- collecting: the only writer ----

/** One ledger execution: its launch row and the last outcome row that carries the same execution id. */
function executionsOf(rows) {
  const map = new Map();
  for (const row of rows) {
    const id = validExecutionId(row.executionId);
    if (!id || !['launch', 'outcome'].includes(row.source)) continue;
    if (row.source === 'launch') { if (!map.has(id)) map.set(id, { launch: row, outcome: null }); continue; }
    const entry = map.get(id);
    if (entry && !(entry.outcome && Date.parse(entry.outcome.at) > Date.parse(row.at))) entry.outcome = row;
  }
  return map;
}

/** Every recorded launch of every project in this home, as an interval: overlap is account-wide because quota is. */
async function allIntervals(homeDir) {
  const sessionsDir = harnessHomePaths(homeDir).sessionsDir;
  const entries = await readdir(sessionsDir, { withFileTypes: true }).catch(() => []);
  const intervals = new Map();
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    for (const [id, { launch, outcome }] of executionsOf(await readRows(join(sessionsDir, entry.name, 'launch-ledger.jsonl')).catch(() => []))) {
      const startAt = Date.parse(launch.at);
      if (intervals.has(id) || !Number.isFinite(startAt) || typeof launch.adapterId !== 'string') continue;
      const endAt = outcome ? Date.parse(outcome.at) : NaN;
      intervals.set(id, { id, provider: launch.adapterId, startAt, endAt: Number.isFinite(endAt) && endAt >= startAt ? endAt : null });
    }
  }
  return intervals;
}

const capturedThread = outcome => {
  const link = outcome?.exec?.sessionRef;
  return link && link.threadIdState === 'captured' && typeof link.threadId === 'string' ? link.threadId.toLowerCase() : null;
};

/** Read only the exact session basename, never a time-neighbor or a subagent transcript. Duplicate matches fail closed. */
async function claudeTranscriptBySession(projectsDir, sessionId) {
  if (!isProviderThreadId(sessionId)) return null;
  const ref = `${sessionId}.jsonl`;
  const entries = await readdir(projectsDir, { withFileTypes: true }).catch(() => []);
  const matches = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const text = await readFile(join(projectsDir, entry.name, ref), 'utf8').catch(() => null);
    if (text !== null) matches.push({ text, ref });
  }
  return matches.length === 1 ? matches[0] : null;
}

async function stalePrivateLockBreak(lock, seen) {
  const victim = `${lock}.stale-${randomBytes(6).toString('hex')}`;
  try { await rename(lock, victim); } catch { return; }
  const moved = await stat(victim).catch(() => null);
  if (moved && moved.ino === seen.ino && moved.mtimeMs === seen.mtimeMs) await rm(victim, { recursive: true, force: true });
  else await rename(victim, lock).catch(() => {}); // a live lock was taken in between: put it back
}

async function withStoreLock(path, work) {
  const lock = `${path}.lock`, token = randomBytes(8).toString('hex');
  await mkdir(dirname(path), { recursive: true });
  for (let attempt = 0; ; attempt++) {
    try { await mkdir(lock); await open(join(lock, 'owner'), 'w', 0o600).then(async handle => { await handle.writeFile(token); await handle.close(); }).catch(() => {}); break; }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const seen = await stat(lock).catch(() => null);
      if (seen && Date.now() - seen.mtimeMs > STALE_LOCK_MS) { await stalePrivateLockBreak(lock, seen); continue; }
      if (attempt >= 100) throw new Error('Consumption store is busy; collection skipped.');
      await delay(20);
    }
  }
  try { return await work(); }
  finally {
    const owner = await readFile(join(lock, 'owner'), 'utf8').catch(() => null);
    if (owner === null || owner === token) await rm(lock, { recursive: true, force: true });
  }
}

async function writePrivate(path, text) {
  const temp = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const handle = await open(temp, 'wx', 0o600);
  try { await handle.writeFile(text); await handle.sync(); } finally { await handle.close(); }
  await rename(temp, path);
}

/**
 * Write the missing rows (idempotent by execution id; never a duplicate) and prune rows older than the ledger's eight days.
 * `deps.claudeTranscriptFor(launchRow, outcomeRow)` may return { text, ref } for a host subagent launch whose transcript an exact
 * key identifies. Claude exec uses the captured session id and the existing transcript summarizer; host launches without a key stay null.
 */
export async function collectConsumption({ homeDir = resolveHomeDir(), projectRoot, since, now = Date.now, sessionsDir, claudeProjectsDir = join(process.env.CLAUDE_CONFIG_DIR || join(homeDir, '.claude'), 'projects'), claudeTranscriptFor, pendingGraceMs = OPEN_LAUNCH_BOUND_MS, ...rest } = {}) {
  const at = now();
  const cutoff = parseSince(since, at);
  const executions = executionsOf(await readRows(launchLedgerPath(homeDir, projectRoot)));
  const path = consumptionPath(homeDir, projectRoot);
  const existing = new Set((await readRows(path)).map(row => row.executionId));
  const report = { added: [], skipped: { existing: 0, pending: 0 }, unjoinable: 0, artifactMissing: 0, pruned: 0, summary: { exact: 0, concurrent_ambiguous: 0, none: 0 } };

  const candidates = [];
  for (const [id, entry] of executions) {
    const launchAt = Date.parse(entry.launch.at);
    if (!Number.isFinite(launchAt) || (cutoff !== null && launchAt < cutoff)) continue;
    if (existing.has(id)) { report.skipped.existing += 1; continue; }
    if (!entry.outcome && at - launchAt < pendingGraceMs) { report.skipped.pending += 1; continue; }
    candidates.push({ id, launchAt, ...entry });
  }

  const threads = new Set(candidates.filter(item => item.launch.adapterId === 'codex').map(item => capturedThread(item.outcome)).filter(Boolean));
  const rollouts = await readCodexRolloutByThreadIds({ ...(sessionsDir ? { sessionsDir } : {}), threadIds: threads, ...rest });
  const intervals = candidates.length ? await allIntervals(homeDir) : new Map();
  const samplesBy = new Map();
  const samplesFor = async provider => {
    if (!samplesBy.has(provider)) samplesBy.set(provider, await readUsageSamples(homeDir, provider, { now: () => at }).catch(() => []));
    return samplesBy.get(provider);
  };

  const rows = [];
  for (const item of candidates) {
    const provider = item.launch.adapterId;
    let measured = null, keyed = false;
    const thread = capturedThread(item.outcome);
    if (provider === 'codex' && thread) {
      keyed = true;
      const found = rollouts.records.get(thread);
      if (found) measured = { source: 'codex_rollout', tokens: found.tokens, model: null, ref: found.ref };
    } else if (provider === 'claude' && (thread || claudeTranscriptFor)) {
      keyed = Boolean(thread);
      const transcript = thread ? await claudeTranscriptBySession(claudeProjectsDir, thread)
        : await claudeTranscriptFor(item.launch, item.outcome).catch(() => null);
      if (transcript && typeof transcript.text === 'string') {
        keyed = true;
        const summary = summarizeClaudeTranscript(transcript.text);
        if (summary) measured = { source: 'claude_subagent_transcript', tokens: summary.tokens, model: summary.model, ref: typeof transcript.ref === 'string' ? transcript.ref : null };
      }
    }
    if (!keyed) report.unjoinable += 1; else if (!measured) report.artifactMissing += 1;
    const outcomeAt = item.outcome ? Date.parse(item.outcome.at) : null;
    const row = buildConsumption({
      executionId: item.id, provider, launchAt: item.launchAt, outcomeAt: Number.isFinite(outcomeAt) ? outcomeAt : null,
      execDurationMs: item.outcome?.exec?.durationMs,
      others: [...intervals.values()].filter(interval => interval.provider === provider && interval.id !== item.id),
      samples: await samplesFor(provider), measured, collectedAt: at,
    });
    report.summary[row.attributionConfidence] += 1;
    rows.push(row);
  }

  const expired = row => Number.isFinite(Date.parse(row?.launchAt)) && Date.parse(row.launchAt) < at - RETENTION_MS;
  const needsPrune = (await readRows(path)).some(expired);
  if (!rows.length && !needsPrune) return report;
  await withStoreLock(path, async () => {
    const current = await readRows(path);
    const kept = current.filter(row => !expired(row));
    report.pruned = current.length - kept.length;
    const have = new Set(kept.map(row => row.executionId));
    const fresh = rows.filter(row => !have.has(row.executionId));
    report.added = fresh;
    if (!fresh.length && !report.pruned) return;
    // One complete write: a prune replaces the file atomically; rows only ever append.
    const text = [...kept, ...fresh].map(row => JSON.stringify(row)).join('\n') + '\n';
    if (report.pruned) await writePrivate(path, text);
    else {
      const handle = await open(path, 'a', 0o600);
      try { await handle.write(fresh.map(row => JSON.stringify(row)).join('\n') + '\n'); await handle.sync(); } finally { await handle.close(); }
    }
    await chmod(path, 0o600);
  });
  // A concurrent collector may have written an id since the first read: report it as existing, not added.
  report.skipped.existing += rows.length - report.added.length;
  return report;
}

export async function runTeamConsumptionCli(options, deps = {}) {
  const log = deps.log ?? console.log;
  try {
    const action = options.consumptionAction;
    if (action !== undefined && action !== 'collect') throw new Error(CONSUMPTION_USAGE);
    const home = deps.homeDir ?? resolveHomeDir();
    const root = await (deps.resolveRoot ?? resolveProjectRoot)(options.cwd);
    const now = deps.now ?? Date.now;
    if (action === 'collect') {
      const report = await collectConsumption({ ...deps, homeDir: home, projectRoot: root, since: options.since, now });
      const { exact, concurrent_ambiguous: ambiguous, none } = report.summary;
      log(options.json ? JSON.stringify(report) : [
        `Consumption: added ${report.added.length}, skipped ${report.skipped.existing} existing and ${report.skipped.pending} pending, pruned ${report.pruned}.`,
        `Attribution of the added rows: exact ${exact}, concurrent_ambiguous ${ambiguous}, no evidence ${none}. Launches with no exact join key (unjoinable ${report.unjoinable}) and keyed launches whose artifact was not found (artifact missing ${report.artifactMissing}) have unknown tokens, never zero.`,
        `Legend: ${CONSUMPTION_LEGEND}`].join('\n'));
      return report;
    }
    const rows = await readConsumption(home, root, { now: now(), since: options.since, limit: options.limit });
    log(options.json ? JSON.stringify(rows) : rows.length ? [...rows.map(formatConsumptionLine), '', `Legend: ${CONSUMPTION_LEGEND}`].join('\n') : 'No consumption recorded. Run kairo team consumption collect to read the existing local records.');
    return rows;
  } catch (error) {
    (deps.error ?? console.error)(error.message);
    process.exitCode = 1;
    return null;
  }
}
