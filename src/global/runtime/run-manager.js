import { spawn } from "node:child_process";
import { isolatedLaunchScope } from "../team/isolated-scope.js";
import { createRunId, createRunMetadata, isTerminalRunState, RUN_STATES } from "./run-types.js";
import { createRunEvent, transitionRunState } from "./run-events.js";
import {
  appendRunEvent,
  appendRunStartedEvent,
  createRunRecord,
  listRunRecords,
  readRunState,
  reconcileActiveRuns,
  writeRunState
} from "./run-store.js";
import { resolveExecutionAdapter } from "./execution-adapters/index.js";
import { assertProviderNotExhausted } from "./usage-manager.js";
import { resolveProfileAgents } from "../profile.js";
import { resolveRuntimeOptions } from "./run-profile.js";
import { authorizeRunPermissions } from "./run-permissions.js";
import { assertDelegatedWriteAdmission, strictFloorRejectsPermissions } from "./delegated-write-admission.js";
import { cleanupStaleHandoffs, deleteRunHandoff, writeRunHandoff } from "./run-handoff.js";
import { isRunAlive } from "./run-liveness.js";
import { readSupervisorLock, writeSupervisorLock } from "./run-supervisor-lock.js";
import { writeCancelSignal } from "./run-cancel-signal.js";
import { isWithinStartingGrace } from "./run-starting.js";
import {
  admitRunLaunch,
  authorityLedgerPresent,
  authorizeRunLaunch,
  openLaunchGrants,
  reconcileLaunchAuthority,
  runIdOfExecution,
  runSettleOutcome,
  settleLaunchGrant
} from "../team/launch-gate.js";
import {
  forkDetachedSupervisor,
  readSupervisorLockForRun,
  supervisePreparedRun
} from "./run-supervisor.js";
import {
  assertManagedMinionExtension,
  assertOrchestratedAgent,
  createRootRunLineage,
  normalizeRunStrategy,
  RUN_STRATEGIES
} from "./run-strategy.js";
import {
  DAG_NODE_STATES,
  createDagNode,
  createOrchState,
  reconcileOrchState,
  saveOrchState
} from "./orchestration/index.js";

const activeProcesses = new Map();
const cancelledRuns = new Set();

export function getActiveProcess(runId) {
  return activeProcesses.get(runId) ?? null;
}

export function listActiveRunIds() {
  return [...activeProcesses.keys()];
}

async function isRunSupervisedAlive(homeDir, run) {
  if (listActiveRunIds().includes(run.runId)) {
    return true;
  }

  const lock = await readSupervisorLock(homeDir, run.runId);
  if (isWithinStartingGrace(run, lock)) {
    return true;
  }

  return isRunAlive(homeDir, run, { readSupervisorLockImpl: readSupervisorLockForRun });
}

/**
 * Stage 02 Unit 6: settle the launch grant of every run that has finished (completed, failed, cancelled or interrupted) while its grant is
 * still open: a detached run exits in its own supervisor process, and a run whose process crashed is marked interrupted above. Then the
 * authority's own reconcile releases expired grants and grants whose launch never happened (no run record). A home that never issued a
 * grant is not read. Recovery never fails a run command: a grant it cannot settle keeps holding until it is reconciled.
 */
async function settleFinishedRunGrants(homeDir) {
  if (!authorityLedgerPresent(homeDir)) return;
  try {
    for (const grant of await openLaunchGrants({ homeDir })) {
      const runId = runIdOfExecution(grant.executionId);
      if (!runId) continue;
      const run = await readRunState(homeDir, runId).catch(() => null);
      if (!run || !isTerminalRunState(run.state)) continue;
      await settleLaunchGrant({ homeDir, executionId: grant.executionId, outcome: runSettleOutcome(run) }).catch(() => {});
    }
    await reconcileLaunchAuthority({ homeDir });
  } catch {
    // Diagnostics only: an unreadable authority keeps every grant holding (the authority refuses more, never less).
  }
}

export async function recoverRuns(homeDir) {
  const interrupted = await reconcileActiveRuns(homeDir, {
    isRunAliveImpl: isRunSupervisedAlive
  });
  await settleFinishedRunGrants(homeDir);
  await cleanupStaleHandoffs(homeDir, {
    exceptRunIds: listActiveRunIds(),
    isRunAliveImpl: isRunSupervisedAlive
  });
  for (const run of await listRunRecords(homeDir)) {
    if (normalizeRunStrategy(run.strategy ?? RUN_STRATEGIES.DIRECT) !== RUN_STRATEGIES.ORCHESTRATED) {
      continue;
    }
    if (await isRunSupervisedAlive(homeDir, run)) {
      continue;
    }
    try {
      await reconcileOrchState(run.runId, { homeDir });
    } catch {
      // Fail closed per root: never invent receipt evidence from corrupt state.
    }
  }
  return interrupted;
}

async function prepareRun({
  homeDir,
  agentId,
  task,
  cwd,
  model = null,
  permissions = [],
  allowUnsafePermissions = false,
  permissionSource = "cli",
  permissionConsentType = null,
  requireVerifiedWriteContainment = false,
  captureTranscript = false,
  cliVersion,
  profile = null,
  strategy = "direct",
  runId: requestedRunId = null,
  role = null,
  resolveAdapterImpl = resolveExecutionAdapter,
  admission = undefined
}) {
  const normalizedStrategy = assertOrchestratedAgent(agentId, strategy);
  const adapter = resolveAdapterImpl(agentId);
  const availability = adapter.availability({ cwd });

  if (!availability.available) {
    throw new Error(availability.reason ?? `${adapter.label} is not available.`);
  }

  if (!availability.launchable) {
    throw new Error(
      availability.reason
        ?? `${adapter.label} is not launchable for auditable Kairo runs in v1.`
    );
  }

  // Strict write floor is opt-in only — ordinary runs must not hit this gate. Codex and Claude are the adapters whose containment
  // can be proven at preflight (a receipt consumed by the second assert below); every other adapter, and any force/yolo request,
  // is refused here before a preflight can run.
  if (requireVerifiedWriteContainment && (!["codex", "claude"].includes(adapter.id)
    || strictFloorRejectsPermissions(permissions))) {
    assertDelegatedWriteAdmission(agentId, { cwd, permissions });
  }

  const preflight = await adapter.preflight({ cwd, permissions, requireVerifiedWriteContainment, role, model });
  if (requireVerifiedWriteContainment) {
    assertDelegatedWriteAdmission(agentId, { cwd, permissions, writeContainment: preflight?.writeContainment, launch: { role, model } });
  }
  // The one real, enforced budget gate this increment adds — refuses only
  // a provider whose real, cumulative consumption already reached its own
  // configured budget (usage-manager.js). No configured
  // profile.providerTokenBudgets.<agentId> means no gate: this never
  // blocks a provider nobody set a budget for.
  await assertProviderNotExhausted({ homeDir, provider: agentId, profile: profile?.profile ?? null });

  const authorized = authorizeRunPermissions({
    permissions,
    agentId,
    allowUnsafePermissions,
    source: permissionSource,
    consentType: permissionConsentType
  });

  if (normalizedStrategy === RUN_STRATEGIES.ORCHESTRATED) {
    await assertManagedMinionExtension(homeDir);
  }

  const runId = requestedRunId ?? createRunId();
  const lineage = createRootRunLineage(runId);
  const metadata = createRunMetadata({
    runId,
    agentId,
    provider: adapter.label,
    model,
    task,
    cwd,
    permissions: authorized.permissions,
    permissionAuthority: authorized.permissionAuthority,
    captureTranscript,
    cliVersion,
    profileSources: profile?.sources ?? null,
    strategy: normalizedStrategy,
    lineage,
    role
  });

  // MA2: the degraded X7 continuity decision is part of the run evidence (the handoff is consumed by the supervisor): no directive, no credit.
  if (admission?.kind === "degraded") {
    metadata.admission = { kind: "degraded", row: admission.row, state: admission.state, traceClass: "continuity", credit: admission.credit ?? { selection: "none", independence: "none" } };
  }

  await createRunRecord(homeDir, metadata);
  await appendRunStartedEvent(homeDir, metadata);
  await writeRunHandoff(homeDir, runId, {
    agentId,
    task,
    cwd,
    model,
    permissions: authorized.permissions,
    requireVerifiedWriteContainment: Boolean(requireVerifiedWriteContainment),
    captureTranscript,
    cliVersion,
    profile: profile?.profile ?? null,
    strategy: normalizedStrategy,
    // MA1: the exact admitted directive and decision; the supervisor revalidates them immediately before the spawn.
    ...(admission ? { admission } : {})
  });

  if (normalizedStrategy === RUN_STRATEGIES.ORCHESTRATED) {
    await saveOrchState(createOrchState({
      rootRunId: runId,
      strategy: normalizedStrategy,
      lineage,
      nodes: [createDagNode({
        taskId: lineage.taskId,
        runId,
        depth: 0,
        state: DAG_NODE_STATES.RUNNING
      })],
      cliVersion
    }), { homeDir });
  }

  return { runId, metadata };
}

export async function startRun({
  homeDir,
  agentId,
  task,
  cwd,
  model = null,
  permissions = [],
  allowUnsafePermissions = false,
  permissionSource = "cli",
  permissionConsentType = null,
  requireVerifiedWriteContainment = false,
  captureTranscript = false,
  cliVersion,
  profile = null,
  strategy = "direct",
  follow = false,
  timeoutMs = null,
  wait = true,
  spawnImpl = spawn,
  forkDetachedSupervisorImpl = forkDetachedSupervisor,
  runId: requestedRunId = null,
  role = null,
  resolveAdapterImpl = resolveExecutionAdapter,
  // S122: the admission control every internal caller passes through. A valid directive bound to this attempt is reused (no second
  // negotiation); otherwise the core decides before any run exists. `pinned` marks a launch that measures the exact provider/model it names
  // (aptitude probes, benchmarks): it can only make the control stricter (a redirect is refused), never exempt it.
  taskId = null,
  launchDirective = null,
  attemptId = null,
  originalProvider = undefined,
  originalModel = undefined,
  pinned = false,
  admissionDeps = {}
}) {
  // 03A: the isolated-home guard comes first, before the admission decision and every write of this run (grant, run record, events, handoff, lock).
  isolatedLaunchScope(homeDir);
  const admitted = await admitRunLaunch({ homeDir, cwd, agentId, model, role, task, taskId: taskId ?? undefined, launchDirective, attemptId,
    ...(originalProvider !== undefined ? { originalProvider } : {}), ...(originalModel !== undefined ? { originalModel } : {}), pinned, deps: admissionDeps });
  agentId = admitted.agentId;
  model = admitted.model;
  // Stage 02 Unit 6: the launch grant of this run, issued and consumed at the launch boundary (after admission, before the run record and
  // the spawn) and settled exactly once when the run exits or fails; a detached run and a crashed one are settled by recoverRuns.
  const runIdForLaunch = requestedRunId ?? createRunId();
  const authority = await authorizeRunLaunch({ homeDir, admitted, runId: runIdForLaunch, role, task, taskId: taskId ?? undefined, permissions });
  let settled = null;
  const settleAuthority = (outcome) => {
    if (authority.kind !== "granted") return Promise.resolve();
    settled ??= authority.settle(outcome).catch(() => {
      // The grant stays consumed until recoverRuns or the authority's reconcile closes it.
    });
    return settled;
  };
  let prepared;
  try {
    prepared = await prepareRun({
      homeDir,
      agentId,
      task,
      cwd,
      model,
      permissions,
      allowUnsafePermissions,
      permissionSource,
      permissionConsentType,
      requireVerifiedWriteContainment,
      captureTranscript,
      cliVersion,
      profile,
      strategy: normalizeRunStrategy(strategy),
      runId: runIdForLaunch,
      role,
      resolveAdapterImpl,
      admission: admitted.admission
    });
  } catch (error) {
    await settleAuthority({ status: "failed", reason: "run not prepared" });
    throw error;
  }
  const { runId, metadata } = prepared;
  // Protocol point 1 of launch-authority.js: the grant must still be consumed now that the run record (this path's launch row) exists.
  if (authority.kind === "granted" && !await authority.stillConsumed()) {
    await deleteRunHandoff(homeDir, runId);
    await writeRunState(homeDir, transitionRunState(metadata, RUN_STATES.FAILED, { error: "Launch authority grant is no longer consumed." }));
    throw new Error("Launch refused (launch authority: the grant is no longer consumed): nothing was launched.");
  }

  if (!wait) {
    const startingAt = new Date().toISOString();
    await writeRunState(homeDir, {
      ...metadata,
      state: RUN_STATES.STARTING,
      updatedAt: startingAt
    });
    await writeSupervisorLock(homeDir, runId, {
      startingAt,
      supervisorPid: null,
      agentPid: null,
      lastHeartbeat: startingAt
    });

    let supervisorPid;
    try {
      supervisorPid = forkDetachedSupervisorImpl({ homeDir, runId });
      if (!supervisorPid) {
        throw new Error("Failed to start detached supervisor.");
      }
      await writeSupervisorLock(homeDir, runId, {
        startingAt,
        supervisorPid,
        agentPid: null,
        startedAt: startingAt,
        lastHeartbeat: startingAt
      });
    } catch (error) {
      await deleteRunHandoff(homeDir, runId);
      const failed = transitionRunState(
        { ...metadata, state: RUN_STATES.STARTING },
        RUN_STATES.FAILED,
        { error: error instanceof Error ? error.message : String(error) }
      );
      await writeRunState(homeDir, failed);
      await settleAuthority({ status: "failed", reason: "supervisor not started" });
      throw error;
    }

    const detachedMetadata = {
      ...metadata,
      state: RUN_STATES.STARTING,
      supervisorPid,
      updatedAt: startingAt
    };
    await writeRunState(homeDir, detachedMetadata);
    return {
      runId,
      metadata: detachedMetadata,
      completion: null
    };
  }

  const supervised = supervisePreparedRun({
    homeDir,
    runId,
    follow,
    timeoutMs,
    spawnImpl,
    cancelledRuns,
    activeProcesses,
    resolveAdapterImpl
  });
  // An ungoverned run keeps its completion promise unchanged; a granted one settles before its completion resolves or rejects.
  const completion = authority.kind !== "granted" ? supervised : supervised.then(
    async (final) => { await settleAuthority(runSettleOutcome(final)); return final; },
    async (error) => { await settleAuthority({ status: "failed", reason: "run supervision failed" }); throw error; }
  );

  return {
    runId,
    metadata,
    completion
  };
}

export async function stopRun(homeDir, runId, { signal = "SIGTERM" } = {}) {
  const state = await readRunState(homeDir, runId);
  if (!state) {
    throw new Error(`Run "${runId}" not found.`);
  }

  if (state.state === RUN_STATES.COMPLETED || state.state === RUN_STATES.FAILED || state.state === RUN_STATES.CANCELLED) {
    return state;
  }

  // Persist cancel markers BEFORE kill/close so the supervisor close handler
  // cannot lose the race and finalize as FAILED while promises stay pending.
  await writeCancelSignal(homeDir, runId, {
    requested: true,
    signal,
    requestedAt: new Date().toISOString()
  });
  await deleteRunHandoff(homeDir, runId);

  const metadata = transitionRunState(state, RUN_STATES.CANCELLED, {
    error: "Run cancelled by user."
  });
  cancelledRuns.add(runId);
  await writeRunState(homeDir, metadata);
  await appendRunEvent(homeDir, createRunEvent({
    runId,
    type: "run.cancelled",
    data: { signal }
  }));

  const lock = await readSupervisorLock(homeDir, runId);
  const child = activeProcesses.get(runId);

  if (child) {
    child.kill(signal);
  } else {
    const targets = [lock?.agentPid, state.pid, lock?.supervisorPid].filter(Boolean);
    for (const pid of targets) {
      try {
        process.kill(pid, signal);
      } catch {
        // Process may already be gone.
      }
    }
  }

  activeProcesses.delete(runId);
  return metadata;
}

export async function resolveRunAgent(profile, requestedAgent, detectedAgentIds = []) {
  const agents = resolveProfileAgents(profile?.profile ?? profile, detectedAgentIds);
  const runtime = resolveRuntimeOptions(profile, { agentId: requestedAgent });
  const agentId = runtime.agentId ?? agents[0] ?? null;

  if (!agentId) {
    throw new Error("No agent specified and no default agent available.");
  }

  return { agentId, runtime };
}
