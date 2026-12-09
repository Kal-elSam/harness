import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getActiveProcess,
  recoverRuns,
  startRun,
  stopRun
} from "../src/global/runtime/run-manager.js";
import { createRunRecord, readRunEvents, readRunState, writeRunState } from "../src/global/runtime/run-store.js";
import { createRunMetadata, RUN_STATES } from "../src/global/runtime/run-types.js";
import { hasRunHandoff, writeRunHandoff } from "../src/global/runtime/run-handoff.js";
import { writeCancelSignal } from "../src/global/runtime/run-cancel-signal.js";
import { transitionRunState } from "../src/global/runtime/run-events.js";
import { runPaths } from "../src/global/paths.js";
import {
  resetAfterMissedCancelCheckForTests,
  setAfterMissedCancelCheckForTests,
  spawnDetachedSupervisor
} from "../src/global/runtime/run-supervisor.js";
import { writeSupervisorLock } from "../src/global/runtime/run-supervisor-lock.js";
import { withStubExecutables } from "./helpers/stub-executables.js";
import { resolveExecutionAdapter } from "../src/global/runtime/execution-adapters/index.js";
import { readProviderUsage } from "../src/global/runtime/usage-store.js";
import { recordProviderUsage } from "../src/global/runtime/usage-manager.js";
import { mkdtempSync as hermeticMkdtemp, rmSync as hermeticRm } from "node:fs";
import { tmpdir as hermeticTmpdir } from "node:os";
import { join as hermeticJoin } from "node:path";
import { seedCodexAccountCatalog } from "./helpers/codex-catalog.js";

// Billing (slice 1, L8): a model-less Codex launch runs the account catalog default, validated against the last good catalog. This file
// launches the Codex adapter for other reasons, so it seeds that catalog in this process's scratch HOME (Unit B classification, L11).
seedCodexAccountCatalog();

// Hermetic: the Codex adapter reads the project trust state from CODEX_HOME (finding 10), so every launch in this file,
// in process or in a child that inherits the environment, sees an empty temporary Codex home, never the user's.
const hermeticCodexHome = hermeticMkdtemp(hermeticJoin(hermeticTmpdir(), "kairo-test-codex-home-"));
process.env.CODEX_HOME = hermeticCodexHome;
process.on("exit", () => hermeticRm(hermeticCodexHome, { recursive: true, force: true }));

// These tests exercise generic run-supervision mechanics (spawn/complete/
// cancel/detach), not any provider's real auth — so the adapter's real
// preflight (a real `codex login status` child-process spawn) is replaced
// with a no-op. Doing this via dependency injection, rather than relying on
// the PATH-stubbed `codex` binary to satisfy it, avoids spawning a real
// process per test purely for auth, which was empirically flaky here.
function resolveAdapterWithNoopPreflight(agentId) {
  const adapter = resolveExecutionAdapter(agentId);
  return { ...adapter, preflight: async () => ({ ok: true }) };
}

async function waitUntil(predicate, { timeoutMs = 3000, message = "condition not met" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(false, true, message);
}

function createFakeSpawn(lines, { exitCode = 0 } = {}) {
  return (_command, _args, _options) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = 4242;
    child.kill = () => {
      child.emit("close", 130);
    };

    setImmediate(() => {
      for (const line of lines) {
        child.stdout.emit("data", `${line}\n`);
      }
      child.emit("close", exitCode);
    });

    return child;
  };
}

test("startRun supervises process, normalizes events, and completes", async () => {
  await withStubExecutables(["codex"], async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "kairo-run-manager-"));
    const lines = [
      JSON.stringify({ type: "tool_call", tool_name: "read_file", subtype: "started" }),
      JSON.stringify({
        type: "result",
        usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 }
      })
    ];

    const { runId, completion } = await startRun({
      homeDir,
      agentId: "codex",
      resolveAdapterImpl: resolveAdapterWithNoopPreflight,
      task: "run tests",
      cwd: homeDir,
      cliVersion: "0.2.1",
      spawnImpl: createFakeSpawn(lines)
    });

    assert.ok(runId);

    const final = await completion;
    const events = await readRunEvents(homeDir, runId);

    assert.equal(final.state, RUN_STATES.COMPLETED);
    assert.equal(final.exitCode, 0);
    assert.ok(events.some((event) => event.type === "run.completed"));
  });
});

function createHangingFakeSpawn() {
  return (_command, _args, _options) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = 4243;
    // A real SIGTERM kill: no exit code, not a normal 0/non-zero close —
    // matches how Node reports a process killed by signal.
    child.kill = () => { child.emit("close", null); };
    // Never emits data, never closes on its own — a genuine, indefinite hang.
    return child;
  };
}

function createSlowButActiveFakeSpawn(lines, { chunkDelayMs, exitCode = 0 } = {}) {
  return (_command, _args, _options) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = 4244;
    child.kill = () => { child.emit("close", null); };
    (async () => {
      for (const line of lines) {
        await new Promise((resolve) => setTimeout(resolve, chunkDelayMs));
        child.stdout.emit("data", `${line}\n`);
      }
      child.emit("close", exitCode);
    })();
    return child;
  };
}

function resolveAdapterWithIdleTimeout(agentId, idleTimeoutMs) {
  const adapter = resolveExecutionAdapter(agentId);
  return { ...adapter, preflight: async () => ({ ok: true }), idleTimeoutMs };
}

test("REGRESSION: an adapter's own idleTimeoutMs kills a genuinely silent run and marks it FAILED with a clear idle-timeout reason — this is the real detached-run path (no caller timeoutMs), the only one real production runs ever take", async () => {
  await withStubExecutables(["codex"], async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "kairo-run-idle-timeout-"));
    const { completion } = await startRun({
      homeDir,
      agentId: "codex",
      resolveAdapterImpl: (id) => resolveAdapterWithIdleTimeout(id, 50),
      task: "run tests",
      cwd: homeDir,
      cliVersion: "0.2.1",
      spawnImpl: createHangingFakeSpawn()
      // No timeoutMs passed — must fall back to the adapter's own idleTimeoutMs.
    });

    const final = await completion;
    assert.equal(final.state, RUN_STATES.FAILED);
    assert.match(final.error, /idle timeout/);
    assert.match(final.error, /likely hung/);
  });
});

test("REGRESSION: the idle timer resets on every real output chunk, so an active-but-slow run is never killed just for taking a while", async () => {
  await withStubExecutables(["codex"], async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "kairo-run-idle-active-"));
    const lines = [
      JSON.stringify({ type: "tool_call", tool_name: "read_file", subtype: "started" }),
      JSON.stringify({ type: "tool_call", tool_name: "read_file", subtype: "completed" }),
      JSON.stringify({ type: "result", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } })
    ];
    // Each individual gap (40ms) stays under the 60ms idle timeout, but the
    // real total run time (~120ms) exceeds it — proving the timer genuinely
    // resets per chunk rather than just being a longer absolute timeout.
    const { completion } = await startRun({
      homeDir,
      agentId: "codex",
      resolveAdapterImpl: (id) => resolveAdapterWithIdleTimeout(id, 60),
      task: "run tests",
      cwd: homeDir,
      cliVersion: "0.2.1",
      spawnImpl: createSlowButActiveFakeSpawn(lines, { chunkDelayMs: 40 })
    });

    const final = await completion;
    assert.equal(final.state, RUN_STATES.COMPLETED, "a run that keeps producing real output must never be killed as idle");
  });
});

test("REGRESSION: an explicit caller timeoutMs overrides the adapter's own idleTimeoutMs default", async () => {
  await withStubExecutables(["codex"], async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "kairo-run-idle-override-"));
    const { completion } = await startRun({
      homeDir,
      agentId: "codex",
      // The adapter itself declares a long default (5 real minutes) — the
      // caller's short override must win, proving it isn't ignored.
      resolveAdapterImpl: (id) => resolveAdapterWithIdleTimeout(id, 5 * 60_000),
      task: "run tests",
      cwd: homeDir,
      cliVersion: "0.2.1",
      timeoutMs: 50,
      spawnImpl: createHangingFakeSpawn()
    });

    const final = await completion;
    assert.equal(final.state, RUN_STATES.FAILED);
    assert.match(final.error, /idle timeout/);
  });
});

test("REGRESSION: a real run.transcript event carries the real originating provider (adapter id) as its source — never the generic default \"kairo\"", async () => {
  await withStubExecutables(["codex"], async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "kairo-run-transcript-source-"));
    const lines = [
      JSON.stringify({ type: "assistant", content: [{ type: "text", text: "Reading the failing test…" }] })
    ];

    const { runId, completion } = await startRun({
      homeDir,
      agentId: "codex",
      resolveAdapterImpl: resolveAdapterWithNoopPreflight,
      task: "run tests",
      cwd: homeDir,
      cliVersion: "0.2.1",
      captureTranscript: true,
      spawnImpl: createFakeSpawn(lines)
    });

    await completion;
    const events = await readRunEvents(homeDir, runId);
    const transcriptEvent = events.find((event) => event.type === "run.transcript");
    assert.ok(transcriptEvent, "a real run.transcript event must have been persisted");
    assert.equal(transcriptEvent.source, "codex");
    assert.deepEqual(transcriptEvent.data.content, [{ type: "text", text: "Reading the failing test…" }]);
  });
});

test("REGRESSION: a real completed run records its real usage onto the provider's own cumulative total — exactly once, never per streamed event", async () => {
  await withStubExecutables(["codex"], async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "kairo-run-usage-record-"));
    const lines = [
      JSON.stringify({ type: "result", usage: { input_tokens: 30, output_tokens: 20, total_tokens: 50 } })
    ];

    const { completion } = await startRun({
      homeDir,
      agentId: "codex",
      resolveAdapterImpl: resolveAdapterWithNoopPreflight,
      task: "run tests",
      cwd: homeDir,
      cliVersion: "0.2.1",
      spawnImpl: createFakeSpawn(lines)
    });

    await completion;
    const record = await readProviderUsage(homeDir, "codex");
    assert.ok(record, "a real completed run with real usage must produce a real persisted provider usage record");
    assert.equal(record.totalTokens, 50);
    assert.equal(record.runCount, 1);
  });
});

test("REGRESSION: startRun refuses a provider whose real cumulative consumption already reached its own configured budget — no run is ever created", async () => {
  await withStubExecutables(["codex"], async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "kairo-run-usage-gate-"));
    await recordProviderUsage(homeDir, "codex", { total: 1000, cost: null });

    await assert.rejects(
      () => startRun({
        homeDir,
        agentId: "codex",
        resolveAdapterImpl: resolveAdapterWithNoopPreflight,
        task: "run tests",
        cwd: homeDir,
        cliVersion: "0.2.1",
        profile: { profile: { providerTokenBudgets: { codex: 1000 } }, sources: null },
        spawnImpl: createFakeSpawn([])
      }),
      /exhausted its configured token budget/
    );
  });
});

test("startRun marks failure on non-zero exit", async () => {
  await withStubExecutables(["codex"], async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "kairo-run-fail-"));

    const { completion } = await startRun({
      homeDir,
      agentId: "codex",
      resolveAdapterImpl: resolveAdapterWithNoopPreflight,
      task: "fail",
      cwd: homeDir,
      cliVersion: "0.2.1",
      spawnImpl: createFakeSpawn([], { exitCode: 2 })
    });

    const final = await completion;
    const saved = await readRunState(homeDir, final.runId);
    assert.equal(saved.state, RUN_STATES.FAILED);
    assert.equal(saved.exitCode, 2);
  });
});

test("stopRun cancels active run", async () => {
  await withStubExecutables(["codex"], async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "kairo-run-stop-"));

    const { runId } = await startRun({
      homeDir,
      agentId: "codex",
        resolveAdapterImpl: resolveAdapterWithNoopPreflight,
      task: "long task",
      cwd: homeDir,
      cliVersion: "0.2.1",
      spawnImpl: (_command, _args, _options) => {
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.pid = 4242;
        child.kill = () => child.emit("close", 130);
        return child;
      }
    });

    const cancelled = await stopRun(homeDir, runId);
    assert.equal(cancelled.state, RUN_STATES.CANCELLED);

    const events = await readRunEvents(homeDir, runId);
    assert.ok(events.some((event) => event.type === "run.cancelled"));
  });
});

test("stopRun removes handoff payload", async () => {
  const homeDir = await mkdtemp(join(tmpdir(), "kairo-run-stop-handoff-"));
  const metadata = createRunMetadata({
    runId: "run_stop_handoff",
    agentId: "codex",
    provider: "Codex",
    task: "secret handoff task",
    cwd: homeDir,
    cliVersion: "0.2.1"
  });
  metadata.state = RUN_STATES.RUNNING;
  await createRunRecord(homeDir, metadata);
  await writeRunHandoff(homeDir, metadata.runId, {
    agentId: "codex",
    task: "secret handoff task",
    cwd: homeDir
  });

  await stopRun(homeDir, metadata.runId);
  assert.equal(hasRunHandoff(homeDir, metadata.runId), false);
});

test("recoverRuns marks orphaned active runs interrupted", async () => {
  const homeDir = await mkdtemp(join(tmpdir(), "kairo-run-recover-"));
  const metadata = createRunMetadata({
    runId: "run_orphan",
    agentId: "codex",
    provider: "Codex",
    task: "orphan",
    cwd: homeDir,
    cliVersion: "0.2.1"
  });
  metadata.state = RUN_STATES.RUNNING;
  await createRunRecord(homeDir, metadata);

  const interrupted = await recoverRuns(homeDir);
  const state = await readRunState(homeDir, metadata.runId);

  assert.equal(interrupted.length, 1);
  assert.equal(state.state, RUN_STATES.INTERRUPTED);
});

test("REGRESSION: opencode-go remains launchable for ordinary auditable runs (strict floor is opt-in)", async () => {
  await withStubExecutables(["opencode"], async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "kairo-run-opencode-"));
    const lines = [JSON.stringify({ type: "result", usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 } })];

    const { completion } = await startRun({
      homeDir,
      agentId: "opencode-go",
      task: "task",
      cwd: homeDir,
      cliVersion: "0.2.1",
      spawnImpl: createFakeSpawn(lines)
    });

    const final = await completion;
    assert.equal(final.state, RUN_STATES.COMPLETED);
  });
});

test("opencode-go is refused only when requireVerifiedWriteContainment is explicit", async () => {
  await withStubExecutables(["opencode"], async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "kairo-run-opencode-strict-"));
    const { DelegatedWriteAdmissionError } = await import("../src/global/runtime/delegated-write-admission.js");
    await assert.rejects(
      () => startRun({
        homeDir,
        agentId: "opencode-go",
        task: "task",
        cwd: homeDir,
        cliVersion: "0.2.1",
        requireVerifiedWriteContainment: true,
        spawnImpl: () => {
          throw new Error("spawn must not run");
        }
      }),
      (error) => error instanceof DelegatedWriteAdmissionError
        && error.code === "delegated_write_admission_denied"
    );
  });
});

test("recoverRuns preserves runs supervised by a live process", async () => {
  const homeDir = await mkdtemp(join(tmpdir(), "kairo-run-alive-"));
  const metadata = createRunMetadata({
    runId: "run_alive",
    agentId: "codex",
    provider: "Codex",
    task: "still running",
    cwd: homeDir,
    cliVersion: "0.2.1"
  });
  metadata.state = RUN_STATES.RUNNING;
  metadata.pid = process.pid;
  await createRunRecord(homeDir, metadata);

  const interrupted = await recoverRuns(homeDir);
  const state = await readRunState(homeDir, metadata.runId);

  assert.equal(interrupted.length, 0);
  assert.equal(state.state, RUN_STATES.RUNNING);
});

test("startRun with wait false detaches supervision", async () => {
  await withStubExecutables(["codex"], async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "kairo-run-detach-"));
    let forked = false;

    const result = await startRun({
      homeDir,
      agentId: "codex",
      resolveAdapterImpl: resolveAdapterWithNoopPreflight,
      task: "detached task",
      cwd: homeDir,
      cliVersion: "0.2.1",
      wait: false,
      forkDetachedSupervisorImpl: () => {
        forked = true;
        return 424242;
      }
    });

    assert.equal(forked, true);
    assert.equal(result.completion, null);
    assert.equal(result.metadata.supervisorPid, 424242);
    assert.equal(result.metadata.state, RUN_STATES.STARTING);
  });
});

test("supervisor preserves cancelled state written by another process", async () => {
  await withStubExecutables(["codex"], async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "kairo-run-cancel-persist-"));
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = 4242;
    child.kill = () => child.emit("close", 130);

    const { runId, completion } = await startRun({
      homeDir,
      agentId: "codex",
      resolveAdapterImpl: resolveAdapterWithNoopPreflight,
      task: "long task",
      cwd: homeDir,
      cliVersion: "0.2.1",
      spawnImpl: () => child
    });

    while (true) {
      try {
        const snapshot = await readRunState(homeDir, runId);
        if (snapshot?.state === RUN_STATES.RUNNING) break;
      } catch {
        // state.json may be mid-write while supervision starts
      }
      await new Promise((resolve) => setImmediate(resolve));
    }

    const current = await readRunState(homeDir, runId);
    await writeCancelSignal(homeDir, runId, {
      requested: true,
      signal: "SIGTERM",
      requestedAt: new Date().toISOString()
    });
    await writeRunState(homeDir, transitionRunState(current, RUN_STATES.CANCELLED, {
      error: "Run cancelled by user."
    }));

    child.emit("close", 0);

    const final = await completion;
    assert.equal(final.state, RUN_STATES.CANCELLED);
  });
});

test("stopRun cancel contract wins when kill closes synchronously", async () => {
  await withStubExecutables(["codex"], async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "kairo-run-stop-sync-close-"));
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = 6100;
    let closeCount = 0;
    child.kill = () => {
      closeCount += 1;
      child.emit("close", 130);
    };

    const { runId, completion } = await startRun({
      homeDir,
      agentId: "codex",
      resolveAdapterImpl: resolveAdapterWithNoopPreflight,
      task: "sync close cancel contract",
      cwd: homeDir,
      cliVersion: "0.5.1",
      spawnImpl: () => child
    });

    await waitUntil(async () => {
      const snapshot = await readRunState(homeDir, runId);
      return snapshot?.state === RUN_STATES.RUNNING
        && snapshot?.pid === child.pid
        && Boolean(getActiveProcess(runId));
    }, { message: "run did not reach RUNNING with persisted pid" });

    const cancelled = await stopRun(homeDir, runId);
    assert.equal(cancelled.state, RUN_STATES.CANCELLED);
    assert.equal(closeCount, 1, "stopRun must kill the active child once");

    // Duplicate close is a second symptom vector of the same race; completion
    // must already be settled CANCELLED and must ignore the late exit(0).
    child.emit("close", 0);
    const final = await Promise.race([
      completion,
      new Promise((_, reject) => {
        setTimeout(() => reject(new Error("supervisor completion did not settle")), 1_000);
      })
    ]);
    assert.equal(final.state, RUN_STATES.CANCELLED);

    const saved = await readRunState(homeDir, runId);
    assert.equal(saved.state, RUN_STATES.CANCELLED);

    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
  });
});

test("supervisor prefers CANCELLED after missed cancel-preserve window", async () => {
  await withStubExecutables(["codex"], async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "kairo-run-missed-cancel-window-"));
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = 6200;
    child.kill = () => {};

    const { runId, completion } = await startRun({
      homeDir,
      agentId: "codex",
      resolveAdapterImpl: resolveAdapterWithNoopPreflight,
      task: "missed cancel window",
      cwd: homeDir,
      cliVersion: "0.5.1",
      spawnImpl: () => child
    });

    await waitUntil(async () => {
      const snapshot = await readRunState(homeDir, runId);
      return snapshot?.state === RUN_STATES.RUNNING
        && snapshot?.pid === child.pid
        && Boolean(getActiveProcess(runId));
    }, { message: "run did not reach RUNNING with persisted pid" });

    // Deterministic race: first preserve check misses, then cancel markers land
    // before FAILED is written — same two symptoms as the CI flake.
    setAfterMissedCancelCheckForTests(async () => {
      await writeCancelSignal(homeDir, runId, {
        requested: true,
        signal: "SIGTERM",
        requestedAt: new Date().toISOString()
      });
      const current = await readRunState(homeDir, runId);
      await writeRunState(homeDir, transitionRunState(current, RUN_STATES.CANCELLED, {
        error: "Run cancelled by user."
      }));
    });

    try {
      child.emit("close", 130);
      const final = await Promise.race([
        completion,
        new Promise((_, reject) => {
          setTimeout(() => reject(new Error("supervisor completion did not settle")), 1_000);
        })
      ]);
      assert.equal(final.state, RUN_STATES.CANCELLED);
      const saved = await readRunState(homeDir, runId);
      assert.equal(saved.state, RUN_STATES.CANCELLED);
    } finally {
      resetAfterMissedCancelCheckForTests();
    }
  });
});

test("stopRun against concurrent supervisor stress ends CANCELLED", async () => {
  await withStubExecutables(["codex"], async () => {
    for (let i = 0; i < 12; i++) {
      const homeDir = await mkdtemp(join(tmpdir(), `kairo-run-stop-stress-${i}-`));
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.pid = 5_000 + i;
      child.kill = () => child.emit("close", 130);

      const { runId, completion } = await startRun({
        homeDir,
        agentId: "codex",
        resolveAdapterImpl: resolveAdapterWithNoopPreflight,
        task: `stop stress ${i}`,
        cwd: homeDir,
        cliVersion: "0.5.1",
        spawnImpl: () => child
      });

      await waitUntil(async () => {
        const snapshot = await readRunState(homeDir, runId);
        return snapshot?.state === RUN_STATES.RUNNING && Boolean(getActiveProcess(runId));
      }, { message: `run did not reach RUNNING with active process (iteration ${i})` });

      const cancelled = await stopRun(homeDir, runId);
      assert.equal(cancelled.state, RUN_STATES.CANCELLED);

      const final = await Promise.race([
        completion,
        new Promise((_, reject) => {
          setTimeout(() => reject(new Error(`supervisor completion did not settle (iteration ${i})`)), 1_000);
        })
      ]);
      assert.equal(final.state, RUN_STATES.CANCELLED);
    }
  });
});

test("recoverRuns preserves starting run within grace and keeps handoff", async () => {
  const homeDir = await mkdtemp(join(tmpdir(), "kairo-run-starting-grace-"));
  const metadata = createRunMetadata({
    runId: "run_starting",
    agentId: "codex",
    provider: "Codex",
    task: "starting",
    cwd: homeDir,
    cliVersion: "0.2.1"
  });
  metadata.state = RUN_STATES.STARTING;
  await createRunRecord(homeDir, metadata);
  await writeRunHandoff(homeDir, metadata.runId, {
    agentId: "codex",
    task: "secret prompt",
    cwd: homeDir
  });
  await writeSupervisorLock(homeDir, metadata.runId, {
    startingAt: new Date().toISOString(),
    supervisorPid: null,
    agentPid: null
  });

  const interrupted = await recoverRuns(homeDir);
  const state = await readRunState(homeDir, metadata.runId);

  assert.equal(interrupted.length, 0);
  assert.equal(state.state, RUN_STATES.STARTING);
  assert.equal(hasRunHandoff(homeDir, metadata.runId), true);
});

test("startRun deletes handoff when detached supervisor fails to spawn", async () => {
  await withStubExecutables(["codex"], async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "kairo-run-handoff-fail-"));

    await assert.rejects(
      () => startRun({
        homeDir,
        agentId: "codex",
        task: "secret prompt must not linger",
        cwd: homeDir,
        cliVersion: "0.2.1",
        wait: false,
        forkDetachedSupervisorImpl: () => {
          throw new Error("spawn failed");
        }
      }),
      /spawn failed/
    );

    const runs = await import("../src/global/runtime/run-store.js").then((mod) => mod.listRunRecords(homeDir));
    assert.equal(runs.length, 1);
    assert.equal(runs[0].state, RUN_STATES.FAILED);
    assert.equal(hasRunHandoff(homeDir, runs[0].runId), false);
  });
});

test("recoverRuns cleans orphan handoffs for terminal runs", async () => {
  const homeDir = await mkdtemp(join(tmpdir(), "kairo-run-handoff-clean-"));
  const metadata = createRunMetadata({
    runId: "run_handoff_orphan",
    agentId: "codex",
    provider: "Codex",
    task: "orphan prompt",
    cwd: homeDir,
    cliVersion: "0.2.1"
  });
  metadata.state = RUN_STATES.INTERRUPTED;
  await createRunRecord(homeDir, metadata);

  const { handoffPath } = (() => {
    const { runDir } = runPaths(homeDir, metadata.runId);
    return { handoffPath: join(runDir, "handoff.json") };
  })();
  await writeFile(handoffPath, `${JSON.stringify({ task: "orphan prompt" })}\n`, "utf8");
  assert.equal(existsSync(handoffPath), true);

  await recoverRuns(homeDir);
  assert.equal(existsSync(handoffPath), false);
});

test("spawnDetachedSupervisor uses spawn without ipc channel", () => {
  let spawnOptions = null;
  const child = new EventEmitter();
  child.pid = 51515;
  child.unref = () => {};

  const pid = spawnDetachedSupervisor({
    homeDir: "/tmp/home",
    runId: "run_spawn",
    spawnImpl: (_execPath, _args, options) => {
      spawnOptions = options;
      return child;
    }
  });

  assert.equal(pid, 51515);
  assert.equal(spawnOptions.detached, true);
  assert.deepEqual(spawnOptions.stdio, "ignore");
  assert.equal(child.channel, undefined);
});

test("S45 startRun records the delegated role on the run record; omitted role stays null", async () => {
  await withStubExecutables(["codex"], async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "kairo-run-manager-"));
    const lines = [JSON.stringify({ type: "result", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } })];
    const run = role => startRun({ homeDir, agentId: "codex", resolveAdapterImpl: resolveAdapterWithNoopPreflight,
      task: "run tests", cwd: homeDir, cliVersion: "0.2.1", spawnImpl: createFakeSpawn(lines), ...(role ? { role } : {}) });
    const withRole = await run("Builder");
    assert.equal((await withRole.completion).role, "Builder");
    const without = await run(null);
    assert.equal((await without.completion).role, null);
  });
});
