// Lifecycle of one `kairo team exec` child: supervised spawn (timeout, cancellation, process-group
// termination) and durable outcome persistence with recoverable evidence. No provider logic lives here.
import { mkdir, readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:os';
import { dirname, join } from 'node:path';
import { writeAtomicText } from '../runtime/write-atomic-json.js';
import { validExecutionId } from './task-identity.js';
import { createProviderSpawn } from '../runtime/provider-env.js';
import { providerSessionFromJsonl } from '../runtime/provider-session.js';

/**
 * Default wall-clock limit for one provider child: one hour. A routed coding task legitimately runs for tens of minutes, so a
 * shorter default would kill healthy work, while an unbounded run keeps a hung CLI (and its pending ledger row) forever.
 * `--timeout SECONDS` or KAIRO_EXEC_TIMEOUT_MS (milliseconds; 0 disables) override it; the flag wins.
 */
export const DEFAULT_EXEC_TIMEOUT_MS = 3600000;
/** Time between the graceful SIGTERM and the forced SIGKILL of the child process group. */
export const DEFAULT_KILL_GRACE_MS = 5000;
/** After SIGKILL, how long to wait for the child's streams to close before settling anyway. */
const POST_KILL_SETTLE_MS = 2000;

/**
 * Exit codes of the exec lifecycle. A provider failure keeps the child's own exit code (and 1 for a spawn error), so it is
 * never remapped; the codes below are the ones Kairo itself decides.
 */
export const EXEC_EXIT = Object.freeze({ timeout: 124, persistenceFailure: 74, spawnFailure: 1, cancelledSigint: 130, cancelledSigterm: 143, cancelledSighup: 129 });

/** Explicit states of an execution record. `unknown` is derived by readers for legacy rows, never written. */
export const EXEC_STATES = Object.freeze(['launched', 'completed', 'failed', 'timed_out', 'cancelled', 'persistence_failed', 'unknown']);
/** Distinct failure classes. */
export const EXEC_REASON_CODES = Object.freeze(['timeout', 'cancelled', 'provider_error', 'persistence_failure']);
/** The legacy ledger status each written state maps to, so older readers keep classifying rows exactly as before. */
export const STATE_TO_STATUS = Object.freeze({ completed: 'completed', failed: 'failed', timed_out: 'failed', cancelled: 'failed', persistence_failed: 'failed' });

const parseMs = (value, label) => {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) return value;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return Number(value.trim());
  throw new Error(`Invalid ${label}. Use a non-negative integer.`);
};

/** The flag value (ms, from --timeout) wins over KAIRO_EXEC_TIMEOUT_MS; 0 disables; otherwise the documented default. */
export function resolveExecTimeoutMs(option, env = process.env) {
  if (option !== undefined && option !== null) return parseMs(option, '--timeout');
  const fromEnv = env?.KAIRO_EXEC_TIMEOUT_MS;
  if (fromEnv !== undefined && fromEnv !== '') return parseMs(fromEnv, 'KAIRO_EXEC_TIMEOUT_MS');
  return DEFAULT_EXEC_TIMEOUT_MS;
}

export function resolveKillGraceMs(env = process.env) {
  const fromEnv = env?.KAIRO_EXEC_KILL_GRACE_MS;
  return fromEnv !== undefined && fromEnv !== '' ? parseMs(fromEnv, 'KAIRO_EXEC_KILL_GRACE_MS') : DEFAULT_KILL_GRACE_MS;
}

const CANCEL_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];
export const cancelExitCode = signal => signal === 'SIGINT' ? EXEC_EXIT.cancelledSigint : signal === 'SIGHUP' ? EXEC_EXIT.cancelledSighup : EXEC_EXIT.cancelledSigterm;

/**
 * Spawn one child in its own process group (POSIX), stream its output, and enforce the timeout and parent cancellation.
 * Termination is graceful first (SIGTERM to the whole group), forced after `graceMs` (SIGKILL to the group), and the group
 * is swept once more after the leader closes, so no descendant outlives a timeout or cancellation.
 * Resolves { code, stdout, stderr, termination, providerSession? } where providerSession is the captured Codex thread link (codex only, when the child printed one) and termination is null or { kind: 'timeout'|'cancelled', signal, forced };
 * rejects on a spawn error. A test double without a pid falls back to child.kill().
 *
 * This is the launch boundary of `kairo team exec`: `provider` is required and the environment of the child is rebuilt from
 * spawnOptions.env through the canonical provider environment policy (allowlist, then assertion) at the exact point the process is
 * created, so a caller or adapter that hands over a raw environment cannot reach a billing route. A missing or unknown provider, or
 * an extraEnv/keep that names a billing variable, rejects with a message that names variables only, and nothing is spawned.
 */
export function superviseChild({ spawn, provider, extraEnv, keep, command, args, spawnOptions, timeoutMs, graceMs, signals = process, platform = process.platform, killProcess = process.kill, onStdout, onStderr }) {
  return new Promise((resolve, reject) => {
    const group = platform !== 'win32';
    const child = createProviderSpawn({ provider, kind: 'exec', spawnImpl: spawn, extraEnv, keep })(command, args, { ...spawnOptions, ...(group ? { detached: true } : {}) });
    const out = [], err = [];
    let termination = null, settled = false, graceTimer, settleTimer, deadlineTimer;
    const send = signal => {
      try {
        if (group && Number.isInteger(child.pid) && child.pid > 1) killProcess(-child.pid, signal);
        else child.kill?.(signal);
      } catch { /* The group is already gone. */ }
    };
    const handlers = CANCEL_SIGNALS.map(signal => [signal, () => terminate('cancelled', signal)]);
    const cleanup = () => {
      clearTimeout(deadlineTimer); clearTimeout(graceTimer); clearTimeout(settleTimer);
      for (const [signal, handler] of handlers) signals.removeListener?.(signal, handler);
    };
    const finish = result => {
      if (settled) return;
      settled = true;
      cleanup();
      const stdout = Buffer.concat(out).toString('utf8');
      // The session link of a Codex child is read from what it printed so far, so a timeout, a cancellation and a nonzero exit keep it
      // too. Traceability only: never a served-model claim; absent when the child printed no thread.started.
      const providerSession = provider === 'codex' ? providerSessionFromJsonl(stdout) : null;
      resolve({ ...result, stdout, stderr: Buffer.concat(err).toString('utf8'), termination, ...(providerSession ? { providerSession } : {}) });
    };
    function terminate(kind, signal) {
      if (termination || settled) return;
      termination = { kind, signal, forced: false };
      send('SIGTERM');
      graceTimer = setTimeout(() => {
        termination.forced = true;
        send('SIGKILL');
        settleTimer = setTimeout(() => {
          child.stdout?.destroy?.(); child.stderr?.destroy?.();
          finish({ code: 128 + constants.signals.SIGKILL });
        }, POST_KILL_SETTLE_MS);
      }, graceMs);
    }
    for (const [signal, handler] of handlers) signals.on?.(signal, handler);
    child.stdout?.on('data', chunk => { out.push(Buffer.from(chunk)); onStdout?.(chunk); });
    child.stderr?.on('data', chunk => { err.push(Buffer.from(chunk)); onStderr?.(chunk); });
    child.once('error', error => { if (settled) return; settled = true; cleanup(); if (termination) send('SIGKILL'); reject(error); });
    child.once('close', (code, signal) => {
      // Sweep descendants that outlived the leader, only after a timeout or cancellation (a normal exit may leave intended daemons).
      if (termination) send('SIGKILL');
      finish({ code: code ?? (signal && constants.signals[signal] ? 128 + constants.signals[signal] : 1) });
    });
    if (timeoutMs > 0) deadlineTimer = setTimeout(() => terminate('timeout', 'SIGTERM'), timeoutMs);
  });
}

const oneLine = (value, max = 500) => String(value ?? '').replace(/[\r\n]+/g, ' ').slice(0, max);

export function recoveryEvidenceDir(ledgerPath) { return join(dirname(ledgerPath), 'launch-ledger.recovery'); }

/** Evidence of an outcome that could not reach the ledger: no stdout, no environment, no tokens. Returns the path or null. */
export async function writeRecoveryEvidence(ledgerPath, intended, error) {
  const id = validExecutionId(intended.executionId) ?? randomUUID();
  const path = join(recoveryEvidenceDir(ledgerPath), `${id}.${intended.exec?.state ?? 'outcome'}.json`);
  const evidence = { schema: 'kairo.exec-recovery/v1', state: 'persistence_failed', at: new Date().toISOString(),
    intended: { role: intended.role, agent: intended.agent, adapterId: intended.adapterId, modelId: intended.modelId, executionId: validExecutionId(intended.executionId),
      status: intended.status, ...(intended.reason ? { reason: oneLine(intended.reason) } : {}), ...(intended.exec ? { exec: intended.exec } : {}) },
    persistenceError: { code: error?.code ?? null, message: oneLine(error?.message) } };
  try {
    await mkdir(recoveryEvidenceDir(ledgerPath), { recursive: true });
    await writeAtomicText(path, JSON.stringify(evidence, null, 2) + '\n');
    return path;
  } catch { return null; }
}

/** Evidence files left by failed persistence, oldest first; a torn or foreign file is skipped. */
export async function readRecoveryEvidence(ledgerPath) {
  const { readdir } = await import('node:fs/promises');
  let names;
  try { names = await readdir(recoveryEvidenceDir(ledgerPath)); } catch { return []; }
  const rows = [];
  for (const name of names.filter(n => n.endsWith('.json')).sort()) {
    try {
      const evidence = JSON.parse(await readFile(join(recoveryEvidenceDir(ledgerPath), name), 'utf8'));
      if (evidence?.schema === 'kairo.exec-recovery/v1') rows.push(evidence);
    } catch { /* torn evidence file */ }
  }
  return rows;
}

async function alreadyRecorded(ledgerPath, row) {
  if (!validExecutionId(row.executionId)) return false;
  try {
    return (await readFile(ledgerPath, 'utf8')).split('\n').some(line => {
      if (!line.includes(row.executionId) || !line.includes('"source":"outcome"')) return false;
      try { const parsed = JSON.parse(line); return parsed.executionId === row.executionId && parsed.exec?.state === row.exec?.state; } catch { return false; }
    });
  } catch { return false; }
}

/**
 * Append one outcome row and report whether it is durable. One retry covers a transient lock timeout; before it, the ledger is
 * checked so a write that failed only after the row landed is never duplicated. On final failure the intended row is kept as
 * recoverable evidence beside the ledger and a structured kairo.persistence-failure/v1 line goes to stderr.
 * Resolves { ok: true, row } or { ok: false, error, evidencePath }.
 */
export async function persistOutcome({ append, args, ledgerPath, intended, stderr, sleep = ms => new Promise(r => setTimeout(r, ms)) }) {
  let failure;
  for (let attempt = 0; attempt < 2; attempt++) {
    try { return { ok: true, row: await append(...args, intended) }; }
    catch (error) {
      failure = error;
      if (await alreadyRecorded(ledgerPath, intended)) return { ok: true, row: null };
      if (attempt === 0) await sleep(50);
    }
  }
  const evidencePath = await writeRecoveryEvidence(ledgerPath, intended, failure);
  try {
    stderr.write(JSON.stringify({ schema: 'kairo.persistence-failure/v1', surface: 'launch-ledger', reason: /busy/i.test(failure?.message ?? '') ? 'lock_timeout' : 'io_error',
      code: failure?.code ?? null, recorded: false, executionId: validExecutionId(intended.executionId), state: intended.exec?.state ?? null, evidence: evidencePath }) + '\n');
  } catch { /* Diagnostics must not affect the exit code. */ }
  return { ok: false, error: failure, evidencePath };
}
