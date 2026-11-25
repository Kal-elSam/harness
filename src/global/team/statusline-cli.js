// `kairo statusline`: Claude Code status line. Reads the status JSON on stdin,
// prints one line, never probes a provider (stale quota only starts the detached
// background refresh), and fails open.
import { resolveHomeDir } from '../paths.js';
import { resolveProjectRoot } from '../architect/architect-store.js';
import { readCachedUsage } from '../host/workspace-cache.js';
import { readRoutingInputCache, ROUTING_INPUT_CACHE_SCHEMA } from './routing-input-cache.js';
import { paceQuotaWindows } from '../intelligence/quota-pacing.js';
import { appendObservedWindows } from '../observability/usage-samples.js';

const FALLBACK = 'Kairo';
const USAGE_MAX_AGE_MS = 2 * 60_000;
const STDIN_TIMEOUT_MS = 200;
const REFRESH_TIMEOUT_MS = 200;
const PERSIST_TIMEOUT_MS = 150;
const PERSIST_LOCK_ATTEMPTS = 5; // about 100 ms of lock waiting at most

const percent = value => Number.isFinite(value) ? `${Math.round(Math.min(100, Math.max(0, value)))}%` : null;
const remaining = used => Number.isFinite(used) ? 100 - used : null;
const isText = value => typeof value === 'string' && value.trim() !== '';

async function readStdin(stdin = process.stdin) {
  if (stdin.isTTY) return '';
  const chunks = [];
  for await (const chunk of stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

function withTimeout(promise, ms, fallback) {
  let timer;
  const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(fallback), ms); timer.unref?.(); });
  return Promise.race([promise.catch(() => fallback), timeout]).finally(() => clearTimeout(timer));
}

function modelPart(input) {
  const model = input?.model?.display_name;
  if (!isText(model)) return null;
  const effort = input?.effort?.level;
  return isText(effort) ? `${model} (${effort})` : model;
}

/**
 * Codex quota from Kairo's cached reads only. Returns the newest usable windows with their age;
 * `stale` is true when any cached data is older than USAGE_MAX_AGE_MS, so the caller can refresh.
 */
async function codexWindows({ home, root, now }, deps) {
  const found = [];
  let stale = false;
  const consider = (savedAt, windows) => {
    const age = now - savedAt;
    if (!Number.isFinite(age) || age < 0) return;
    if (age > USAGE_MAX_AGE_MS) stale = true;
    // Always keep the last known value: an aged number beats no number while the refresh runs.
    // A window whose reset already passed is marked instead: its old percent is wrong, not just aged.
    const marked = windows.map(w => Date.parse(w.resetsAtIso) <= now ? { ...w, reset: true } : w);
    if (marked.some(w => w.reset)) stale = true;
    if (marked.length) found.push({ windows: marked, age });
  };
  const cached = await (deps.readCachedUsage ?? readCachedUsage)(home).catch(() => null);
  // Normalize at observation time: resets are only known relative to when the value was read.
  if (cached) consider(cached.savedAt, paceQuotaWindows(cached.value?.usage?.codex ?? {}, cached.savedAt));
  if (root && !found.some(entry => entry.age <= USAGE_MAX_AGE_MS)) {
    const routing = await (deps.readRoutingInputCache ?? readRoutingInputCache)(home, root).catch(() => null);
    if (routing?.schema === ROUTING_INPUT_CACHE_SCHEMA && Number.isFinite(routing.generatedAt)) {
      const windows = routing.providerCapacity?.codex?.quotaWindows;
      consider(routing.generatedAt, Array.isArray(windows) ? windows : []);
    }
  }
  found.sort((x, y) => x.age - y.age);
  return { windows: found[0]?.windows ?? [], age: found[0]?.age ?? null, stale };
}

/** Fire-and-forget background refresh; never throws and never delays the line beyond a short cap. */
async function requestRefresh({ home, root, now }, deps) {
  if (!root) return;
  try {
    const start = deps.startBackgroundRefresh ?? (await import('./background-refresh.js')).startBackgroundRefresh;
    await withTimeout(Promise.resolve().then(() => start({ homeDir: home, projectRoot: root }, { now: () => now })), REFRESH_TIMEOUT_MS, false);
  } catch { /* fail open: a refresh problem never changes the status line */ }
}

const ageText = age => age < 3_600_000 ? `${Math.floor(age / 60_000)}m` : age < 172_800_000 ? `${Math.floor(age / 3_600_000)}h` : `${Math.floor(age / 86_400_000)}d`;
const ageSuffix = age => age !== null && age > USAGE_MAX_AGE_MS ? ` (${ageText(age)} ago)` : '';

function findWindow(windows, pattern) {
  return windows.find(w => pattern.test(w.kind ?? w.name ?? '') && Number.isFinite(w.remainingPercent)) ?? null;
}

async function projectRoot(cwd, deps) {
  try { return await (deps.resolveRoot ?? resolveProjectRoot)(cwd); }
  catch { return null; } // Outside a Git project there is no project routing cache.
}

/** Builds the full line. Throws on any unexpected error so the caller can fail open. */
export async function buildStatuslineLine(input, deps = {}) {
  const home = deps.homeDir ?? resolveHomeDir();
  const now = (deps.now ?? Date.now)();
  const cwd = input?.workspace?.current_dir ?? input?.cwd ?? deps.cwd ?? process.cwd();
  const root = await projectRoot(cwd, deps);
  const claude = input?.rate_limits ?? {};
  const { windows: codex, age: codexAge, stale: codexStale } = await codexWindows({ home, root, now }, deps);
  if (codexStale) await requestRefresh({ home, root, now }, deps);
  const fact = (label, value, suffix = '') => {
    const text = percent(value);
    return text ? `${label} ${text}${suffix}` : null;
  };
  const codexFiveHour = findWindow(codex, /5h|session/i);
  const codexWeek = findWindow(codex, /week/i);
  const codexFact = (label, window) => window?.reset ? `${label} reset` : fact(label, window?.remainingPercent, ageSuffix(codexAge));
  const codexUnavailable = input && codexFiveHour === null && codexWeek === null
    // A requested refresh fills the line on the next render; only no-refresh cases are unavailable.
    ? (codexStale && root ? 'Codex quota refreshing…' : 'Codex quota unavailable (missing or stale)') : null;
  const parts = [
    modelPart(input),
    fact('Context', input?.context_window?.remaining_percentage),
    fact('Claude 5h', remaining(claude.five_hour?.used_percentage)),
    fact('week', remaining(claude.seven_day?.used_percentage)),
    codexFact('Codex 5h', codexFiveHour),
    codexFact('week', codexWeek),
    codexUnavailable,
  ];
  return parts.filter(Boolean).join(' · ');
}

// Claude Code reports resets_at as epoch seconds; accept milliseconds too (a value below 1e12 is seconds).
function resetEpochMs(value, now) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  const ms = value < 1e12 ? value * 1000 : value;
  return ms > now ? ms : null; // a missing or already passed reset proves nothing
}

/**
 * Persist the Claude rate limits this render observed, with source 'claude-statusline'. Fails open and bounded:
 * never throws, never reads a provider, writes only when a home directory resolves, and gives up after a short
 * wait. Resolves with the rows written ([] when nothing was written).
 */
export async function persistClaudeRateLimits(input, deps = {}) {
  try {
    const home = deps.homeDir ?? (deps.resolveHome ?? resolveHomeDir)();
    if (!isText(home)) return [];
    const now = deps.now ?? Date.now;
    const at = now();
    const limits = input?.rate_limits;
    const windows = [['5h', limits?.five_hour], ['weekly', limits?.seven_day]].flatMap(([window, value]) => {
      const used = value?.used_percentage;
      const resetsAt = resetEpochMs(value?.resets_at, at);
      if (typeof used !== 'number' || !Number.isFinite(used) || resetsAt === null) return [];
      return [{ window, remainingPercent: Math.min(100, Math.max(0, 100 - used)), resetsAt, observedAt: at }];
    });
    if (!windows.length) return [];
    const record = deps.recordObservedWindows ?? appendObservedWindows;
    return await withTimeout(Promise.resolve().then(() => record(home, 'claude', windows, {
      now, fsOps: deps.fsOps, accountIdentifier: deps.accountIdentifier, source: 'claude-statusline', maxLockAttempts: PERSIST_LOCK_ATTEMPTS,
    })), deps.persistTimeoutMs ?? PERSIST_TIMEOUT_MS, []);
  } catch { return []; /* fail open: persistence never changes the status line */ }
}

/** Entry point for `kairo statusline`. Always resolves with the printed line and never throws. */
export async function runStatuslineCli(options = {}, deps = {}) {
  const log = deps.log ?? console.log;
  const raw = await withTimeout(Promise.resolve().then(() => (deps.readStdin ?? readStdin)()), STDIN_TIMEOUT_MS, '');
  let input = null;
  try { input = JSON.parse(raw); } catch { input = null; }
  if (input === null || typeof input !== 'object') input = null;
  let line;
  try { line = (await buildStatuslineLine(input, { ...deps, cwd: options.cwd })) || FALLBACK; }
  catch { line = modelPart(input) ?? FALLBACK; }
  log(line);
  await persistClaudeRateLimits(input, deps); // after the line is printed, so output is never delayed by the store
  return line;
}
