import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  ENTITLEMENT,
  probeClaudeModelEntitlement,
  probeClaudeModelEntitlements
} from "../src/global/observability/claude-model-entitlement.js";

const FAST = { retryPauseMs: 1, killGraceMs: 20 };
const allowedJson = JSON.stringify({ is_error: false, api_error_status: null, result: "hi" });
const deniedJson = JSON.stringify({ is_error: true, api_error_status: 403, result: "requires usage credits" });

// A scripted child. mode "hang" never closes until killed; kills are logged and
// the child closes on kill (a reaped process).
function scriptedSpawn(script, log = []) {
  let index = 0;
  const spawn = () => {
    const step = script[Math.min(index, script.length - 1)];
    const id = index;
    index += 1;
    log.push({ event: "spawn", id });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {
      log.push({ event: "kill", id });
      setTimeout(() => child.emit("close", null, "SIGTERM"), 2);
    };
    if (step.hang) return child;
    setTimeout(() => {
      if (step.error) return child.emit("error", step.error);
      if (step.stdout) child.stdout.emit("data", step.stdout);
      child.emit("close", step.code ?? 0, step.signal ?? null);
    }, 0);
    return child;
  };
  spawn.count = () => index;
  return spawn;
}

const probe = (spawn, extra = {}) =>
  probeClaudeModelEntitlement({ modelId: "claude-opus-5", spawn, timeoutMs: 10, ...FAST, ...extra });

test("a timeout then success is allowed on the second attempt", async () => {
  const spawn = scriptedSpawn([{ hang: true }, { stdout: allowedJson }]);
  const result = await probe(spawn);
  assert.equal(result.status, ENTITLEMENT.ALLOWED);
  assert.equal(spawn.count(), 2);
});

test("two timeouts stay unverified with cause timeout, exactly 2 spawns, first child reaped before the second spawn", async () => {
  const log = [];
  const spawn = scriptedSpawn([{ hang: true }], log);
  const result = await probe(spawn);
  assert.equal(result.status, ENTITLEMENT.UNVERIFIED);
  assert.equal(result.cause, "timeout");
  assert.match(result.reason, /inconclusive after 2 attempts/);
  assert.equal(spawn.count(), 2);
  const kill0 = log.findIndex((e) => e.event === "kill" && e.id === 0);
  const spawn1 = log.findIndex((e) => e.event === "spawn" && e.id === 1);
  assert.ok(kill0 !== -1 && kill0 < spawn1, "first child is killed before the second spawn");
});

test("a denied result is not retried", async () => {
  const spawn = scriptedSpawn([{ stdout: deniedJson }]);
  const result = await probe(spawn);
  assert.equal(result.status, ENTITLEMENT.DENIED);
  assert.equal(spawn.count(), 1);
});

test("each non-timeout unverified outcome carries its cause and is not retried", async () => {
  const cases = [
    ["spawn", { error: new Error("spawn claude ENOENT") }],
    ["exit", { signal: "SIGKILL" }],
    ["exit", { stdout: allowedJson, code: 2 }],
    ["parse", { stdout: "not-json{" }],
    ["parse", { stdout: "" }],
    ["api", { stdout: JSON.stringify({ is_error: true, api_error_status: 529, result: "overloaded" }) }]
  ];
  for (const [cause, step] of cases) {
    const spawn = scriptedSpawn([step]);
    const result = await probe(spawn);
    assert.equal(result.status, ENTITLEMENT.UNVERIFIED);
    assert.equal(result.cause, cause);
    assert.equal(spawn.count(), 1);
  }
  const throwing = await probe(() => { throw new Error("boom"); });
  assert.equal(throwing.cause, "spawn");
  assert.equal((await probeClaudeModelEntitlement({ modelId: "" })).cause, "skipped");
});

test("maxProbes still bounds total spawns, with at most 2 attempts per model", async () => {
  const spawn = scriptedSpawn([{ hang: true }]);
  const results = await probeClaudeModelEntitlements({
    modelIds: ["claude-haiku-4-1", "claude-opus-4-2", "claude-sonnet-4-3"],
    maxProbes: 2,
    spawn,
    timeoutMs: 10,
    ...FAST
  });
  assert.equal(results.length, 2);
  assert.equal(spawn.count(), 4);
});
