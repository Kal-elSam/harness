// Live per-model Claude entitlement probe. Kept separate from
// claude-models.js on purpose: that module is sync, free, and pure, and
// three of its four callers sit on hot paths. This module is the only
// place that interprets the real `claude -p … --output-format json`
// response for account access — fail-closed, never inventing allowed.

import { spawn as defaultSpawn } from "node:child_process";
import { createProviderSpawn } from "../runtime/provider-env.js";
import { confirmedExhaustionReason } from "../intelligence/quick-ask.js";

export const ENTITLEMENT = Object.freeze({
  ALLOWED: "allowed",
  DENIED: "denied",
  UNVERIFIED: "unverified",
  // Non-Claude providers: their live/documented catalog IS access proof.
  NOT_APPLICABLE: "not_applicable"
});

// Persisted status of a probe that timed out on every attempt. A technical
// result, never a verdict: it is not allowed, not denied, and not "never tested".
// Resolved views keep `status: "unverified"` so every gate keeps failing closed.
export const PROBE_TIMEOUT = "probe_timeout";

// Explicit denials only. A bare 429 is a TEMPORARY limit, not a permission
// denial (see classifyClaudeEntitlementResponse).
const DENIED_ERROR_CODES = new Set(["credits_required"]);
const DENIED_HTTP_STATUSES = new Set([402, 403]);
const DENIED_MESSAGE_PATTERN = /requires usage credits/i;

// Marker carried on an UNVERIFIED result: the access state is unknown only
// because of a temporary limit. Consumers gating on DENIED/UNVERIFIED keep
// failing closed; the evidence just expires quickly (retryAfterMs).
export const TEMPORARY_LIMIT = "temporary";
export const TEMPORARY_LIMIT_DEFAULT_RETRY_MS = 5 * 60 * 1000;
export const TEMPORARY_LIMIT_MAX_RETRY_MS = 60 * 60 * 1000;
const TEMPORARY_LIMIT_MIN_RETRY_MS = 5 * 1000;

/** Retry-After (seconds, as number or numeric string) -> clamped ms; default when absent/invalid. */
export function clampRetryAfterMs(retryAfterSeconds) {
  const seconds = typeof retryAfterSeconds === "string" ? Number(retryAfterSeconds) : retryAfterSeconds;
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) {
    return TEMPORARY_LIMIT_DEFAULT_RETRY_MS;
  }
  return Math.min(TEMPORARY_LIMIT_MAX_RETRY_MS, Math.max(TEMPORARY_LIMIT_MIN_RETRY_MS, Math.round(seconds * 1000)));
}
const DEFAULT_TIMEOUT_MS = 30_000;
// A timeout is inconclusive, not a verdict: one bounded retry per model, after
// the first child is terminated and reaped (SIGTERM, then SIGKILL).
const MAX_ATTEMPTS = 2;
const DEFAULT_RETRY_PAUSE_MS = 1_000;
const DEFAULT_KILL_GRACE_MS = 1_500;
const SIGKILL_WAIT_MS = 500;
const PROBE_ARGS_PREFIX = Object.freeze(["-p", "hi", "--model"]);
const PROBE_ARGS_SUFFIX = Object.freeze(["--output-format", "json"]);

/**
 * Pure classifier for a parsed Claude CLI `--output-format json` result.
 * The only place that interprets the real JSON shape for entitlement.
 *
 * @param {object|null|undefined} parsed
 * 429 without an explicit denial code/text is a temporary limit: status
 * UNVERIFIED + `limit: "temporary"` + `retryAfterMs`, never DENIED/ALLOWED.
 *
 * @returns {{ status: string, reason: string|null, limit?: string, retryAfterMs?: number }}
 */
export function classifyClaudeEntitlementResponse(parsed) {
  if (!parsed || typeof parsed !== "object") {
    return { status: ENTITLEMENT.UNVERIFIED, reason: null };
  }

  const isError = parsed.is_error === true;
  const status = parsed.api_error_status;
  const code = parsed.api_error_code;
  const message = typeof parsed.result === "string" && parsed.result.trim()
    ? parsed.result
    : null;

  if (
    isError
    && (DENIED_ERROR_CODES.has(code) || DENIED_HTTP_STATUSES.has(status))
  ) {
    return { status: ENTITLEMENT.DENIED, reason: message };
  }

  if (isError && status === 429) {
    if (message && DENIED_MESSAGE_PATTERN.test(message)) {
      return { status: ENTITLEMENT.DENIED, reason: message };
    }
    return {
      status: ENTITLEMENT.UNVERIFIED,
      reason: message,
      limit: TEMPORARY_LIMIT,
      retryAfterMs: clampRetryAfterMs(parsed.retry_after ?? parsed.retry_after_seconds)
    };
  }

  if (parsed.is_error === false && (status === null || status === undefined)) {
    return { status: ENTITLEMENT.ALLOWED, reason: null };
  }

  return { status: ENTITLEMENT.UNVERIFIED, reason: message };
}

function probeArgv(modelId) {
  return [...PROBE_ARGS_PREFIX, modelId, ...PROBE_ARGS_SUFFIX];
}

// Why a result is UNVERIFIED: timeout | spawn | exit | parse | api | skipped.
// Only `timeout` is persisted (as a distinct technical status, see PROBE_TIMEOUT);
// no cause is ever stored as access evidence.
function unverifiedResult(modelId, reason = null, cause = "api", extra = {}) {
  return {
    modelId,
    status: ENTITLEMENT.UNVERIFIED,
    reason: reason == null ? null : String(reason),
    cause,
    ...extra,
    probedAt: new Date().toISOString()
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Terminate a child and wait until it is closed (bounded); never leaves it running. */
async function terminateAndReap(child, closed, graceMs) {
  const waitClosed = (ms) => Promise.race([closed.then(() => true), sleep(ms).then(() => false)]);
  try { child.kill?.("SIGTERM"); } catch { /* best effort */ }
  if (await waitClosed(graceMs)) return;
  try { child.kill?.("SIGKILL"); } catch { /* best effort */ }
  await waitClosed(SIGKILL_WAIT_MS);
}

/**
 * Probe a single Claude model id via the measured CLI shape. A timeout is
 * retried once (never more); every other outcome is final.
 * @param {{ modelId: string, spawn?: typeof defaultSpawn, cwd?: string, env?: NodeJS.ProcessEnv, timeoutMs?: number, retryPauseMs?: number, killGraceMs?: number }} options
 */
export async function probeClaudeModelEntitlement({
  modelId,
  spawn = defaultSpawn,
  cwd = process.cwd(),
  env = process.env,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  retryPauseMs = DEFAULT_RETRY_PAUSE_MS,
  killGraceMs = DEFAULT_KILL_GRACE_MS
} = {}) {
  if (typeof modelId !== "string" || !modelId) {
    return unverifiedResult(modelId ?? "", "modelId is required", "skipped");
  }

  // Billing boundary (slice 1): a probe is a real inference, so a model that billing does not admit is never spawned,
  // whichever caller asked. The skipped result is not access evidence and is never persisted.
  // Loaded lazily: billing-policy -> hint-policy -> model-candidate-catalog imports this module back.
  const { billingGateFor } = await import("../intelligence/billing-policy.js");
  const billing = billingGateFor({ adapterId: "claude", modelId });
  if (billing) {
    return unverifiedResult(modelId, billing.message, "skipped",
      { reasonCode: billing.code, billing: { state: billing.state, reason: billing.reason, source: billing.source } });
  }

  const exhausted = await confirmedExhaustionReason({ provider: "claude", cwd, env });
  if (exhausted) return unverifiedResult(modelId, `probe skipped: ${exhausted}`, "skipped");

  let result;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    result = await probeAttempt({ modelId, spawn, cwd, env, timeoutMs, killGraceMs });
    if (result.cause !== "timeout") return result;
    if (attempt < MAX_ATTEMPTS) await sleep(retryPauseMs);
  }
  return unverifiedResult(
    modelId,
    `claude entitlement probe was inconclusive after ${MAX_ATTEMPTS} attempts (timed out after ${timeoutMs}ms each)`,
    "timeout",
    // Structured facts the entitlement store persists for a timeout (no text, no output).
    { attempts: MAX_ATTEMPTS, timeoutMs }
  );
}

function probeAttempt({ modelId, spawn, cwd, env, timeoutMs, killGraceMs }) {
  let child;
  try {
    // Launch boundary: claude/probe allowlist (subscription login only); a refusal is caught below as a spawn failure.
    child = createProviderSpawn({ provider: "claude", kind: "probe", spawnImpl: spawn })("claude", probeArgv(modelId), {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"]
    });
  } catch (error) {
    return Promise.resolve(unverifiedResult(modelId, error?.message ?? error, "spawn"));
  }

  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let finished = false;
    let timedOut = false;
    let markClosed;
    const closed = new Promise((resolveClosed) => { markClosed = resolveClosed; });
    const timer = setTimeout(async () => {
      timedOut = true;
      // Terminate and reap before reporting, so no retry starts beside a live child.
      await terminateAndReap(child, closed, killGraceMs);
      finish(unverifiedResult(modelId, `claude entitlement probe timed out after ${timeoutMs}ms`, "timeout"));
    }, timeoutMs);

    function finish(result) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (!timedOut) {
        try { child.kill?.(); } catch { /* best effort */ }
      }
      resolve(result);
    }

    child.stdout?.on("data", (chunk) => { stdout += chunk; });
    child.stderr?.on("data", (chunk) => { stderr += chunk; });
    child.once?.("error", (error) => {
      markClosed();
      if (timedOut) return;
      finish(unverifiedResult(modelId, error?.message ?? error, "spawn"));
    });
    child.once?.("close", (code, signal) => {
      markClosed();
      if (timedOut) return;
      if (signal) {
        return finish(unverifiedResult(
          modelId,
          `claude entitlement probe was killed by signal ${signal}${stderr ? `: ${stderr.trim()}` : ""}`,
          "exit"
        ));
      }

      let parsed = null;
      try {
        const trimmed = String(stdout ?? "").trim();
        parsed = trimmed ? JSON.parse(trimmed) : null;
      } catch {
        return finish(unverifiedResult(
          modelId,
          `claude entitlement probe returned invalid JSON${stderr ? `: ${stderr.trim()}` : ""}`,
          "parse"
        ));
      }

      const classified = classifyClaudeEntitlementResponse(parsed);
      // A non-zero exit with a classifiable JSON body still trusts the body —
      // the measured denied probe exits 0, but broken/unknown shapes stay
      // unverified regardless of exit code. Never promote a failed spawn to
      // allowed just because exit was 0 with empty stdout (parsed null →
      // unverified above).
      if (classified.status === ENTITLEMENT.ALLOWED && code !== 0) {
        return finish(unverifiedResult(
          modelId,
          `claude entitlement probe exited with code ${code}${stderr ? `: ${stderr.trim()}` : ""}`,
          "exit"
        ));
      }

      finish({
        modelId,
        status: classified.status,
        reason: classified.reason,
        ...(classified.status === ENTITLEMENT.UNVERIFIED ? { cause: parsed ? "api" : "parse" } : {}),
        ...(classified.limit ? { limit: classified.limit, retryAfterMs: classified.retryAfterMs } : {}),
        probedAt: new Date().toISOString()
      });
    });
  });
}

/**
 * Probe many model ids sequentially (never Promise.all). Caps at maxProbes.
 * @param {{
 *   modelIds: string[],
 *   maxProbes?: number,
 *   onProgress?: (event: { modelId: string, index: number, total: number, result: object }) => void,
 *   spawn?: typeof defaultSpawn,
 *   cwd?: string,
 *   env?: NodeJS.ProcessEnv,
 *   timeoutMs?: number
 * }} options
 */
export async function probeClaudeModelEntitlements({
  modelIds = [],
  maxProbes = 12,
  onProgress = null,
  ...probeOpts
} = {}) {
  const ids = Array.isArray(modelIds) ? modelIds.slice(0, Math.max(0, maxProbes)) : [];
  const results = [];
  for (let index = 0; index < ids.length; index += 1) {
    const modelId = ids[index];
    const result = await probeClaudeModelEntitlement({ modelId, ...probeOpts });
    results.push(result);
    if (typeof onProgress === "function") {
      onProgress({ modelId, index, total: ids.length, result });
    }
  }
  return results;
}
