import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PROVIDER_SESSION_STATES, isProviderThreadId, captureProviderSession, providerSessionFromEvent, providerSessionFromJsonl,
  cappedProviderCliVersion, resolveProviderCliVersion, createProviderCliVersionCache, buildSessionLink, sessionLinkProblem
} from "../src/global/runtime/provider-session.js";
import { applyEventToMetadata, normalizeAdapterEvent } from "../src/global/runtime/run-events.js";
import { createRunMetadata } from "../src/global/runtime/run-types.js";
import { writeRunState, readRunState } from "../src/global/runtime/run-store.js";
import { writeRunHandoff } from "../src/global/runtime/run-handoff.js";
import { supervisePreparedRun } from "../src/global/runtime/run-supervisor.js";
import codexAdapter from "../src/global/runtime/execution-adapters/codex.js";
import { isCodexThreadId } from "../src/global/team/codex-provider-evidence.js";
import { ingestKairoTelemetryEvidence } from "../src/global/intelligence/kairo-telemetry-source.js";
import { createCapabilityRegistry } from "../src/global/intelligence/model-capability-registry.js";
import { kairoRunToTelemetryRecord } from "../src/global/intelligence/role-telemetry.js";

const ID_A = "0196a4c2-7b1e-7c3a-9d2f-4e5a6b7c8d9e";
const ID_B = "0196a4c2-7b1e-7c3a-9d2f-4e5a6b7c8d9f";
const started = (id, source = "codex") => ({ type: "agent.system", source, timestamp: "2026-11-19T00:00:00Z", data: { rawType: "thread.started", payload: { thread_id: id } } });
const base = () => createRunMetadata({ runId: "run_x", agentId: "codex", provider: "codex", task: "t", cwd: "/tmp", cliVersion: "9.9.9" });

test("the UUID validator is shared with the Codex evidence module", () => {
  assert.equal(isProviderThreadId(ID_A), true);
  assert.equal(isProviderThreadId(ID_A.toUpperCase()), true);
  for (const bad of ["", "not-a-uuid", `${ID_A}x`, ` ${ID_A}`, null, undefined, 42, {}, [ID_A]]) assert.equal(isProviderThreadId(bad), false);
  assert.equal(isCodexThreadId, isProviderThreadId, "codex-provider-evidence re-exports the shared validator");
  assert.deepEqual([...PROVIDER_SESSION_STATES], ["captured", "conflict", "invalid"]);
});

test("captureProviderSession: valid once, conflict on a differing id, invalid for a non-UUID, never fabricated", () => {
  assert.deepEqual(captureProviderSession(undefined, ID_A), { threadId: ID_A, state: "captured" });
  assert.deepEqual(captureProviderSession({ threadId: ID_A, state: "captured" }, ID_A), { threadId: ID_A, state: "captured" }, "same id twice stays captured");
  assert.deepEqual(captureProviderSession({ threadId: ID_A, state: "captured" }, ID_B), { threadId: null, state: "conflict" });
  assert.deepEqual(captureProviderSession({ threadId: null, state: "conflict" }, ID_A), { threadId: null, state: "conflict" }, "a conflict is final");
  assert.deepEqual(captureProviderSession({ threadId: ID_A, state: "captured" }, "garbage"), { threadId: null, state: "conflict" });
  assert.deepEqual(captureProviderSession(undefined, "secret-looking-garbage-value"), { threadId: null, state: "invalid" });
  assert.deepEqual(captureProviderSession(undefined, undefined), { threadId: null, state: "invalid" }, "a thread.started without an id is malformed, not absent");
  assert.deepEqual(captureProviderSession({ threadId: null, state: "invalid" }, "again-bad"), { threadId: null, state: "invalid" });
  assert.deepEqual(captureProviderSession({ threadId: null, state: "invalid" }, ID_A), { threadId: null, state: "conflict" });
});

test("applyEventToMetadata captures a codex thread.started once and leaves other metadata alone", () => {
  const first = applyEventToMetadata(base(), started(ID_A));
  assert.deepEqual(first.providerSession, { threadId: ID_A, state: "captured" });
  assert.equal(first.cliVersion, "9.9.9", "the Kairo version field is never touched");
  assert.equal(Object.hasOwn(first, "providerCliVersion"), false);
  const again = applyEventToMetadata(first, started(ID_A));
  assert.deepEqual(again.providerSession, { threadId: ID_A, state: "captured" });
  const conflict = applyEventToMetadata(first, started(ID_B));
  assert.deepEqual(conflict.providerSession, { threadId: null, state: "conflict" });
});

test("applyEventToMetadata: invalid ids store no raw value, absent stays absent, other sources and types are ignored", () => {
  const raw = "super-secret-raw-value-that-must-not-persist";
  const invalid = applyEventToMetadata(base(), started(raw));
  assert.deepEqual(invalid.providerSession, { threadId: null, state: "invalid" });
  assert.equal(JSON.stringify(invalid).includes(raw), false);
  const noPayload = applyEventToMetadata(base(), { type: "agent.system", source: "codex", data: { rawType: "thread.started" } });
  assert.deepEqual(noPayload.providerSession, { threadId: null, state: "invalid" });
  const plain = applyEventToMetadata(base(), { type: "agent.system", source: "codex", data: { rawType: "turn.started", payload: { thread_id: ID_A } } });
  assert.equal(Object.hasOwn(plain, "providerSession"), false);
  assert.equal(Object.hasOwn(applyEventToMetadata(base(), started(ID_A, "claude")), "providerSession"), false);
  assert.equal(Object.hasOwn(applyEventToMetadata(base(), started(ID_A, "cursor")), "providerSession"), false);
  assert.equal(Object.hasOwn(applyEventToMetadata(base(), { type: "process.stdout", source: "codex", data: { line: "x" } }), "providerSession"), false);
  assert.equal(providerSessionFromEvent(undefined, started(ID_A, "claude")), undefined);
});

test("a real codex thread.started line, normalized, is captured and the UUID is not redacted", () => {
  const event = normalizeAdapterEvent("codex", { type: "thread.started", thread_id: ID_A });
  assert.equal(event.data.payload.thread_id, ID_A);
  assert.deepEqual(applyEventToMetadata(base(), { ...event, runId: "run_x" }).providerSession, { threadId: ID_A, state: "captured" });
});

test("providerSessionFromJsonl reads raw codex JSONL: absent is null, one id captured, two differing conflict, junk ignored", () => {
  const line = id => JSON.stringify({ type: "thread.started", thread_id: id });
  assert.equal(providerSessionFromJsonl(""), null);
  assert.equal(providerSessionFromJsonl("not json\n" + JSON.stringify({ type: "turn.started" }) + "\n"), null);
  assert.deepEqual(providerSessionFromJsonl(`junk\n${line(ID_A)}\n{"type":"turn.completed"}\n`), { threadId: ID_A, state: "captured" });
  assert.deepEqual(providerSessionFromJsonl(`${line(ID_A)}\n${line(ID_A)}\n`), { threadId: ID_A, state: "captured" });
  assert.deepEqual(providerSessionFromJsonl(`${line(ID_A)}\n${line(ID_B)}\n`), { threadId: null, state: "conflict" });
  const invalid = providerSessionFromJsonl(`${line("raw-garbage-id")}\n`);
  assert.deepEqual(invalid, { threadId: null, state: "invalid" });
  assert.equal(JSON.stringify(invalid).includes("raw-garbage"), false);
  assert.equal(providerSessionFromJsonl(undefined), null);
  assert.deepEqual(providerSessionFromJsonl(`${line(ID_A)}\n{"type":"turn.started"`), { threadId: ID_A, state: "captured" }, "a torn tail keeps what was read");
});

test("cappedProviderCliVersion keeps a plain version and drops anything else", () => {
  assert.equal(cappedProviderCliVersion("0.170.0"), "0.170.0");
  assert.equal(cappedProviderCliVersion(" 0.170.0-alpha.1 "), "0.170.0-alpha.1");
  for (const bad of ["", "   ", null, undefined, 7, "x".repeat(65), "0.1 && rm -rf", "a\nb", "0.1\u0000"]) assert.equal(cappedProviderCliVersion(bad), null);
});

test("resolveProviderCliVersion: probe result is read once per adapter and cached; failure is null and never throws", () => {
  const cache = createProviderCliVersionCache();
  let calls = 0;
  const probe = (command, args, options) => {
    calls++;
    assert.equal(command, "codex");
    assert.deepEqual(args, ["--version"]);
    assert.equal(options.provider, "codex");
    return { ok: true, stdout: "codex-cli 0.170.0" };
  };
  assert.deepEqual(resolveProviderCliVersion("codex", { probe, cache }), { value: "0.170.0", source: "probe" });
  assert.deepEqual(resolveProviderCliVersion("codex", { probe, cache }), { value: "0.170.0", source: "probe" });
  assert.equal(calls, 1, "cached per process");
  const failing = createProviderCliVersionCache();
  assert.deepEqual(resolveProviderCliVersion("codex", { probe: () => ({ ok: false, stdout: "", error: "ENOENT" }), cache: failing }), { value: null, source: null });
  assert.deepEqual(resolveProviderCliVersion("codex", { probe: () => { throw new Error("boom"); }, cache: createProviderCliVersionCache() }), { value: null, source: null });
  assert.deepEqual(resolveProviderCliVersion("codex", { probe: () => ({ ok: true, stdout: "garbage no digits" }), cache: createProviderCliVersionCache() }), { value: null, source: null });
  assert.deepEqual(resolveProviderCliVersion("claude", { probe: () => assert.fail("only codex has a session link"), cache: createProviderCliVersionCache() }), { value: null, source: null });
});

test("buildSessionLink and sessionLinkProblem: strict canonical shape, no extra keys, version never without a probe source", () => {
  const link = buildSessionLink({ threadId: ID_A, state: "captured" }, { value: "0.170.0", source: "probe" });
  assert.deepEqual(link, { threadId: ID_A, threadIdState: "captured", providerCliVersion: "0.170.0", providerCliVersionSource: "probe" });
  assert.equal(sessionLinkProblem(link), null);
  assert.deepEqual(buildSessionLink({ threadId: null, state: "conflict" }, null), { threadId: null, threadIdState: "conflict", providerCliVersion: null, providerCliVersionSource: null });
  assert.equal(buildSessionLink(undefined, { value: "1.0.0", source: "probe" }), null, "no capture means no link");
  assert.equal(buildSessionLink({ threadId: "bad", state: "captured" }, null), null, "an inconsistent capture is dropped, never repaired");
  const bad = [
    { ...link, extra: 1 }, { ...link, threadId: "nope" }, { ...link, threadIdState: "other" }, { ...link, threadId: null },
    { ...link, threadIdState: "conflict" }, { ...link, providerCliVersion: "x".repeat(65) }, { ...link, providerCliVersionSource: null },
    { ...link, providerCliVersion: null }, null, [], "str"
  ];
  for (const value of bad) assert.notEqual(sessionLinkProblem(value), null, JSON.stringify(value));
});

test("supervisor: the thread id reaches state.json while the run is live, survives a kill and never touches cliVersion", async t => {
  const homeDir = mkdtempSync(join(tmpdir(), "provider-session-sup-"));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const runId = "run_session_capture";
  const handoff = { agentId: "codex", task: "t", cwd: homeDir, permissions: ["read-only"], model: "m" };
  await writeRunState(homeDir, createRunMetadata({ ...handoff, runId, provider: "codex", cliVersion: "9.9.9" }));
  await writeRunHandoff(homeDir, runId, handoff);
  const adapter = { ...codexAdapter, preflight: async () => ({ ok: true }), buildLaunch: () => ({ command: "codex", args: ["exec"], cwd: homeDir, env: {} }) };
  let child;
  const done = supervisePreparedRun({ homeDir, runId, resolveAdapterImpl: () => adapter, spawnImpl: () => {
    child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.pid = 4243;
    setImmediate(() => {
      child.stdout.emit("data", Buffer.from(`${JSON.stringify({ type: "thread.started", thread_id: ID_A })}\n`));
      // The process dies without a result: the link was already persisted.
      setTimeout(() => child.emit("close", 143), 30);
    });
    return child;
  } });
  const final = await done;
  const persisted = await readRunState(homeDir, runId);
  assert.deepEqual(persisted.providerSession, { threadId: ID_A, state: "captured" });
  assert.equal(final.providerSession?.threadId, ID_A);
  assert.equal(persisted.cliVersion, "9.9.9");
  assert.equal(Object.hasOwn(persisted, "providerCliVersion"), false);
  assert.notEqual(persisted.state, "completed");
});

test("telemetry sources read named fields only: a run state carrying providerSession never forwards the thread id", () => {
  const run = { ...base(), agentId: "codex", model: "m", state: "completed", completedAt: "2026-11-19T00:00:00Z", role: "Builder", tokenUsage: { input: 1, output: 1, total: 2 },
    providerSession: { threadId: ID_A, state: "captured" } };
  const registry = ingestKairoTelemetryEvidence(createCapabilityRegistry(), [run]);
  const evidence = registry.getEvidence(registry.registerIdentity("codex", "m"));
  assert.ok(evidence.length > 0, "the run was ingested");
  assert.equal(JSON.stringify(evidence).includes(ID_A), false);
  assert.equal(JSON.stringify(kairoRunToTelemetryRecord(run)).includes(ID_A), false);
});
