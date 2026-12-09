import { assertDelegatedWriteAdmission } from "./delegated-write-admission.js";
import { spawn } from "node:child_process";
import { isolatedLaunchScope } from "../team/isolated-scope.js";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { RUN_STATES } from "./run-types.js";
import {
  applyEventToMetadata,
  createRunEvent,
  normalizeAdapterEvent,
  transitionRunState
} from "./run-events.js";
import {
  appendRunEvent,
  readRunState,
  writeRunState
} from "./run-store.js";
import { resolveExecutionAdapter } from "./execution-adapters/index.js";
import { recordProviderUsage } from "./usage-manager.js";
import { consumeRunHandoff } from "./run-handoff.js";
import { isRunCancelRequested } from "./run-cancel-signal.js";
import { readSupervisorLock, touchSupervisorLock, writeSupervisorLock } from "./run-supervisor-lock.js";
import { shouldPersistTranscript } from "./run-redact.js";
import { createProviderSpawn } from "./provider-env.js";
import {
  ORCH_RUNTIME_ENV,
  buildOrchestratedRuntimeEnv,
  normalizeRunStrategy,
  resolveOrchestratedExtensionPath
} from "./run-strategy.js";
import { finalizeOrchState, RUN_STRATEGIES } from "./orchestration/index.js";
import { directiveBindingError, exhaustionState } from "../team/launch-gate.js";

async function shouldPreserveCancelledState(homeDir, runId) {
  const fresh = await readRunState(homeDir, runId);
  if (fresh?.state === RUN_STATES.CANCELLED) {
    return fresh;
  }
  if (await isRunCancelRequested(homeDir, runId)) {
    return fresh ?? null;
  }
  return null;
}

let afterMissedCancelCheckForTests = null;

/** Test seam: runs after a cancel-preserve miss, before writing FAILED/COMPLETED. */
export function setAfterMissedCancelCheckForTests(fn) {
  afterMissedCancelCheckForTests = fn;
}

export function resetAfterMissedCancelCheckForTests() {
  afterMissedCancelCheckForTests = null;
}

const workerPath = fileURLToPath(new URL("./run-supervisor-worker.js", import.meta.url));

export function spawnDetachedSupervisor({ homeDir, runId, spawnImpl = spawn }) {
  const child = spawnImpl(process.execPath, [workerPath], {
    env: {
      ...process.env,
      KAIRO_SUPERVISOR_HOME: homeDir,
      KAIRO_SUPERVISOR_RUN_ID: runId
    },
    detached: true,
    stdio: "ignore"
  });
  child.unref();
  return child.pid ?? null;
}

export const forkDetachedSupervisor = spawnDetachedSupervisor;

export async function supervisePreparedRun({
  homeDir,
  runId,
  follow = false,
  timeoutMs = null,
  spawnImpl = spawn,
  cancelledRuns = null,
  activeProcesses = null,
  resolveAdapterImpl = resolveExecutionAdapter
}) {
  // 03A: the isolated-home guard comes first, so a refusal leaves the handoff in place.
  isolatedLaunchScope(homeDir);
  const handoff = await consumeRunHandoff(homeDir, runId);
  const adapter = resolveAdapterImpl(handoff.agentId);
  // A caller-supplied timeoutMs always wins; otherwise the adapter's own
  // declared idleTimeoutMs applies automatically — this is the ONLY path
  // real detached runs (the production `wait: false` case) ever take,
  // since the handoff itself never carries a caller timeoutMs (see
  // run-manager.js's writeRunHandoff), so an adapter-level default is the
  // only way a real detached opencode-go run ever gets one at all.
  const effectiveTimeoutMs = timeoutMs ?? adapter.idleTimeoutMs ?? null;
  let metadata = await readRunState(homeDir, runId);

  if (!metadata) {
    throw new Error(`Run "${runId}" not found.`);
  }

  const captureTranscript = handoff.captureTranscript === true;
  const strategy = normalizeRunStrategy(handoff.strategy ?? metadata.strategy ?? "direct");
  const extensionPath = resolveOrchestratedExtensionPath(homeDir, strategy);
  metadata = {
    ...metadata,
    state: RUN_STATES.RUNNING,
    supervisorPid: process.pid,
    updatedAt: new Date().toISOString()
  };
  await writeRunState(homeDir, metadata);
  await writeSupervisorLock(homeDir, runId, {
    supervisorPid: process.pid,
    agentPid: null,
    startedAt: new Date().toISOString(),
    lastHeartbeat: new Date().toISOString()
  });

  let launchCwd = handoff.cwd;
  // The admission result of a strict write run: Claude's launch is built only from the record it carries (srt whole-process).
  let writeAdmission = null;
  const launchRole = metadata.role ?? null;
  try {
    const preflight = await adapter.preflight({ cwd: handoff.cwd, permissions: handoff.permissions ?? [],
      requireVerifiedWriteContainment: handoff.requireVerifiedWriteContainment === true, role: launchRole, model: handoff.model ?? null });
    if (handoff.requireVerifiedWriteContainment === true) {
      const admission = assertDelegatedWriteAdmission(handoff.agentId, { cwd: handoff.cwd, permissions: handoff.permissions ?? [],
        writeContainment: preflight?.writeContainment, launch: { role: launchRole, model: handoff.model ?? null } });
      launchCwd = admission.root ?? launchCwd;
      writeAdmission = admission;
    }
  } catch (error) {
    metadata = transitionRunState(metadata, RUN_STATES.FAILED, { error: error.message });
    await writeRunState(homeDir, metadata);
    await appendRunEvent(homeDir, createRunEvent({
      runId, type: "run.failed", data: { error: error.message }
    }), { captureTranscript: shouldPersistTranscript(captureTranscript) });
    throw error;
  }
  // MA1: the directive admitted at the gate is revalidated with the same rule at the last moment before the spawn. An expired or inconsistent
  // directive, or a pair other than the admitted one, means no provider process and a typed refusal.
  const admission = handoff.admission;
  // MA2: a degraded X7 launch (corrupt contract, no directive) is still bound by a confirmed current exhaustion of the provider about to run.
  if (admission?.kind === "degraded") {
    const exhausted = await exhaustionState({ homeDir, projectRoot: admission.projectRoot, provider: handoff.agentId });
    if (exhausted === "marker") {
      const message = "Launch refused (a confirmed exhaustion of the provider is current) at spawn: nothing was launched.";
      const refusal = Object.assign(new Error(message), { code: "LAUNCH_REFUSED", reason: "DIRECTIVE_INVALID_AT_SPAWN" });
      metadata = transitionRunState(metadata, RUN_STATES.FAILED, { error: message });
      await writeRunState(homeDir, metadata);
      await appendRunEvent(homeDir, createRunEvent({ runId, type: "run.failed", data: { error: message } }), { captureTranscript: shouldPersistTranscript(captureTranscript) });
      throw refusal;
    }
  }
  if (admission?.directive) {
    // MA1b: the same reader as the gate; a confirmed current exhaustion of the provider about to run means the admitted directive no longer holds.
    // MA1d: an unreadable source does not refuse here: the admitted decision already accounts for it (P13 continuity); only reuse is blocked by it.
    // MA1c: it is awaited FIRST, so the binding check below reads a fresh clock and nothing is awaited between that check and the spawn.
    const exhausted = await exhaustionState({ homeDir, projectRoot: admission.projectRoot, provider: handoff.agentId });
    const why = directiveBindingError(admission.directive, { attemptId: admission.attemptId, projectRoot: admission.projectRoot, role: admission.role,
      originalProvider: admission.originalProvider, originalModel: admission.originalModel, provider: handoff.agentId, model: handoff.model ?? null, now: Date.now() })
      ?? (exhausted === "marker" ? "a confirmed exhaustion of the provider is current" : undefined);
    if (why) {
      const message = `Launch refused (${why}) at spawn: nothing was launched.`;
      const refusal = Object.assign(new Error(message), { code: "LAUNCH_REFUSED", reason: "DIRECTIVE_INVALID_AT_SPAWN", directive: admission.directive });
      metadata = transitionRunState(metadata, RUN_STATES.FAILED, { error: message });
      await writeRunState(homeDir, metadata);
      await appendRunEvent(homeDir, createRunEvent({ runId, type: "run.failed", data: { error: message } }), { captureTranscript: shouldPersistTranscript(captureTranscript) });
      throw refusal;
    }
  }

  // The launch is built here, after every awaited admission step and right before the spawn, so the adapter's Codex trust lookup
  // is as close to the start of the child as this code can put it.
  let launch;
  try {
    launch = adapter.buildLaunch({
      task: handoff.task,
      cwd: launchCwd,
      model: handoff.model,
      permissions: handoff.permissions ?? [],
      requireVerifiedWriteContainment: handoff.requireVerifiedWriteContainment === true,
      role: launchRole,
      admittedWrite: writeAdmission?.claudeWriteContainment ?? null,
      profile: handoff.profile ?? null,
      strategy,
      extensionPath
    });
  } catch (error) {
    // A launch the adapter refuses (for example an unknown Codex trust state) fails the run with its reason; nothing is spawned.
    metadata = transitionRunState(metadata, RUN_STATES.FAILED, { error: error.message });
    await writeRunState(homeDir, metadata);
    await appendRunEvent(homeDir, createRunEvent({
      runId, type: "run.failed", data: { error: error.message }
    }), { captureTranscript: shouldPersistTranscript(captureTranscript) });
    throw error;
  }
  // The launch boundary: the environment is rebuilt through the canonical provider environment policy (allowlist, then assertion)
  // right where the process is created, so an adapter that hands back a raw or missing env still cannot reach a billing route.
  // The orchestrated runtime variables are kairo's own and are carried explicitly; an unknown adapter id refuses with nothing spawned.
  let child;
  try {
    child = createProviderSpawn({ provider: adapter.id, kind: "exec", spawnImpl, keep: Object.values(ORCH_RUNTIME_ENV) })(launch.command, launch.args, {
      cwd: launch.cwd,
      env: buildOrchestratedRuntimeEnv({
        homeDir,
        rootRunId: runId,
        rootTaskId: metadata.lineage?.taskId,
        cliVersion: metadata.cliVersion,
        strategy,
        baseEnv: launch.env ?? process.env
      }),
      stdio: ["ignore", "pipe", "pipe"]
    });
  } catch (error) {
    // A launch that carries a cleanup (Claude's per-run srt settings file) releases it when nothing was spawned.
    try { launch.cleanup?.(); } catch { /* the file lives in a Kairo-owned temp directory */ }
    if (error?.name !== "ProviderEnvPolicyError") throw error;
    // A refused environment spawns nothing: the run fails with the names-only reason, like any launch the adapter refuses.
    metadata = transitionRunState(metadata, RUN_STATES.FAILED, { error: error.message });
    await writeRunState(homeDir, metadata);
    await appendRunEvent(homeDir, createRunEvent({
      runId, type: "run.failed", data: { error: error.message }
    }), { captureTranscript: shouldPersistTranscript(captureTranscript) });
    throw error;
  }
  activeProcesses?.set(runId, child);

  let stdoutBuffer = "";
  let stderrBuffer = "";
  let timeoutHandle = null;
  let processing = Promise.resolve();
  let stateWrites = Promise.resolve();
  let launchEventError = null;

  const enqueue = (work) => {
    processing = processing.then(work);
  };

  const serializeStateWrite = (work) => {
    stateWrites = stateWrites.then(work);
    return stateWrites;
  };

  const persistEvent = async (event) => {
    await serializeStateWrite(async () => {
      metadata = applyEventToMetadata(metadata, event);
      await appendRunEvent(homeDir, event, { captureTranscript: shouldPersistTranscript(captureTranscript) });
      await writeRunState(homeDir, metadata);
    });
  };

  const handleLine = async (line, stream) => {
    const structured = adapter.parseEventLine(line, { runId, cwd: handoff.cwd });
    launchEventError ??= adapter.checkLaunchEvent?.(structured, launch) ?? null;
    const normalized = structured
      ? normalizeAdapterEvent(adapter.id, structured, { captureTranscript })
      : normalizeAdapterEvent(adapter.id, line, { captureTranscript });

    if (!normalized) return;

    const event = {
      ...normalized,
      runId,
      timestamp: normalized.timestamp ?? new Date().toISOString()
    };

    if (captureTranscript && (event.type === "agent.assistant" || event.type === "agent.result")) {
      await persistEvent({
        ...createRunEvent({
          runId,
          type: "run.transcript",
          data: event.data,
          captureTranscript: true
        }),
        runId,
        // createRunEvent defaults source to "kairo" — the real event this
        // is mirrored from already carries the real adapter id (see
        // normalizeAdapterEvent's own `source: adapterId`), so this must
        // be explicitly propagated, or every provider's transcript would
        // collapse to a generic "kairo" label with no way to tell whether
        // a given line came from Codex, Claude, or another real provider.
        source: event.source ?? adapter.id,
        timestamp: event.timestamp
      });
    }

    await persistEvent(event);

    if (follow && stream === "stdout") {
      process.stdout.write(`${line}\n`);
    }
    if (follow && stream === "stderr") {
      process.stderr.write(`${line}\n`);
    }
  };

  const flushBuffer = async (buffer, stream) => {
    const lines = buffer.split("\n");
    const remainder = lines.pop() ?? "";
    for (const line of lines) {
      await handleLine(line, stream);
    }
    return remainder;
  };

  const completion = new Promise((resolve, reject) => {
    let settled = false;
    const settleResolve = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const settleReject = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };

    const settleCancelled = async () => {
      cancelledRuns?.delete(runId);
      try {
        const fresh = await readRunState(homeDir, runId);
        if (fresh?.state === RUN_STATES.CANCELLED) {
          settleResolve(fresh);
          return;
        }
        settleResolve({ ...(fresh ?? metadata), state: RUN_STATES.CANCELLED });
      } catch {
        settleResolve({ ...metadata, state: RUN_STATES.CANCELLED });
      }
    };

    const preferCancelled = async () => {
      const preserved = await shouldPreserveCancelledState(homeDir, runId);
      if (preserved || cancelledRuns?.has(runId)) {
        await settleCancelled();
        return true;
      }
      return false;
    };

    child.on("error", async (error) => {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      activeProcesses?.delete(runId);

      try {
        await serializeStateWrite(async () => {
          if (await preferCancelled()) return;

          if (afterMissedCancelCheckForTests) {
            await afterMissedCancelCheckForTests({ runId, homeDir, phase: "error" });
          }
          if (await preferCancelled()) return;

          metadata = transitionRunState(metadata, RUN_STATES.FAILED, {
            error: error.message
          });
          await writeRunState(homeDir, metadata);
          await appendRunEvent(homeDir, createRunEvent({
            runId,
            type: "run.failed",
            data: { error: error.message }
          }), { captureTranscript: shouldPersistTranscript(captureTranscript) });
        });
        if (!settled) settleReject(error);
      } catch (handlerError) {
        settleReject(handlerError);
      }
    });

    child.on("close", async (exitCode) => {
      if (settled) return;

      try {
        if (timeoutHandle) clearTimeout(timeoutHandle);
        activeProcesses?.delete(runId);

        await processing;
        await stateWrites;

        if (stdoutBuffer.trim()) {
          await handleLine(stdoutBuffer.trim(), "stdout");
          stdoutBuffer = "";
        }
        if (stderrBuffer.trim()) {
          await handleLine(stderrBuffer.trim(), "stderr");
          stderrBuffer = "";
        }

        await processing;
        await stateWrites;

        await serializeStateWrite(async () => {
          if (settled) return;
          if (await preferCancelled()) return;

          if (afterMissedCancelCheckForTests) {
            await afterMissedCancelCheckForTests({ runId, homeDir, phase: "close", exitCode });
          }
          if (settled) return;
          if (await preferCancelled()) return;

          const failed = exitCode !== 0 || launchEventError !== null;
          const nextState = failed ? RUN_STATES.FAILED : RUN_STATES.COMPLETED;
          const failureReason = launchEventError ?? (timedOutByIdle
            ? `No real output for ${effectiveTimeoutMs}ms (idle timeout) — likely hung, not a normal completion`
            : `Process exited with code ${exitCode}`);
          metadata = transitionRunState(metadata, nextState, {
            exitCode,
            error: failed ? failureReason : null
          });
          await writeRunState(homeDir, metadata);
          await appendRunEvent(homeDir, createRunEvent({
            runId,
            type: failed ? "run.failed" : "run.completed",
            data: { exitCode }
          }), { captureTranscript: shouldPersistTranscript(captureTranscript) });
          // Recorded exactly once, here, at the real terminal state — never
          // on intermediate streamed usage events, which would double-count
          // as they arrive. A run whose adapter never reported real usage
          // (tokenUsage.total stays null) records nothing.
          await recordProviderUsage(homeDir, adapter.id, {
            input: metadata.tokenUsage?.input,
            output: metadata.tokenUsage?.output,
            total: metadata.tokenUsage?.total,
            cost: metadata.cost
          });
          if (!failed && strategy === RUN_STRATEGIES.ORCHESTRATED) {
            await finalizeOrchState(runId, { homeDir, recovered: false });
          }
          settleResolve(metadata);
        });
      } catch (error) {
        settleReject(error);
      }
    });
  });

  // An IDLE timeout, never an absolute one: a real, legitimate task can run
  // for many minutes while still producing real output, so the timer is
  // rearmed on every real stdout/stderr chunk (see opencode.js's own
  // idleTimeoutMs doc — this only ever exists to catch genuine silence,
  // like the real hang confirmed there, not to cap a working run's length).
  let timedOutByIdle = false;
  const armIdleTimeout = () => {
    if (effectiveTimeoutMs == null || effectiveTimeoutMs <= 0) return;
    if (timeoutHandle) clearTimeout(timeoutHandle);
    timeoutHandle = setTimeout(() => {
      timedOutByIdle = true;
      child.kill("SIGTERM");
    }, effectiveTimeoutMs);
  };

  child.stdout.on("data", (chunk) => {
    armIdleTimeout();
    enqueue(async () => {
      stdoutBuffer += chunk.toString();
      stdoutBuffer = await flushBuffer(stdoutBuffer, "stdout");
    });
  });

  child.stderr.on("data", (chunk) => {
    armIdleTimeout();
    enqueue(async () => {
      stderrBuffer += chunk.toString();
      stderrBuffer = await flushBuffer(stderrBuffer, "stderr");
    });
  });

  armIdleTimeout();

  // The per-run settings file of a strict Claude launch is removed once the run has settled, whatever its outcome.
  if (typeof launch.cleanup === "function") {
    const release = () => { try { launch.cleanup(); } catch { /* the file lives in a Kairo-owned temp directory */ } };
    completion.then(release, release);
  }

  void serializeStateWrite(async () => {
    metadata = {
      ...metadata,
      pid: child.pid ?? null
    };
    await writeRunState(homeDir, metadata);
    await touchSupervisorLock(homeDir, runId, { agentPid: child.pid ?? null });
  });

  return completion;
}

export async function readSupervisorLockForRun(homeDir, runId) {
  return readSupervisorLock(homeDir, runId);
}
