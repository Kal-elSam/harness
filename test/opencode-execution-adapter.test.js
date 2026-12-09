import test from "node:test";
import assert from "node:assert/strict";
import opencodeAdapter, { OPENCODE_IDLE_TIMEOUT_MS, parseOpencodeEventLine } from "../src/global/runtime/execution-adapters/opencode.js";

test("REGRESSION: the opencode adapter declares a real idle timeout — genuine 2026-09-18 hangs against a live account confirmed a real silent-hang failure mode for opencode-go", () => {
  assert.equal(opencodeAdapter.idleTimeoutMs, OPENCODE_IDLE_TIMEOUT_MS);
  assert.ok(OPENCODE_IDLE_TIMEOUT_MS > 0);
});

// Every fixture below is copied verbatim from a real `opencode run --format
// json` invocation against a live account (captured while investigating why
// OpenCode Go never competes in AI TEAM) — not invented event shapes.

const REAL_TOOL_USE_EVENT = JSON.stringify({
  type: "tool_use",
  timestamp: 1789235349832,
  sessionID: "ses_f69435135ffexoeIAklH7HEq8l",
  part: {
    type: "tool",
    tool: "bash",
    callID: "call_9F8pg0AAyA6jZwfb3AETv1zd",
    state: {
      status: "completed",
      input: { command: "cat test-file.txt", workdir: "/tmp" },
      output: "hello world\n",
      title: "cat test-file.txt"
    },
    id: "prt_096bcc881001UeopRaXd42TLCK",
    sessionID: "ses_f69435135ffexoeIAklH7HEq8l",
    messageID: "msg_096bcb1ed001SwNs6DGIxeU00B"
  }
});

const REAL_STEP_FINISH_EVENT = JSON.stringify({
  type: "step_finish",
  timestamp: 1789235326583,
  sessionID: "ses_f6943a4e7ffewQAxdx3Ga5nNcI",
  part: {
    id: "prt_096bc6e6d001Bh4FMRJtp4dC6U",
    reason: "stop",
    messageID: "msg_096bc5e9d001otd6CxJfqnR50g",
    sessionID: "ses_f6943a4e7ffewQAxdx3Ga5nNcI",
    type: "step-finish",
    tokens: { total: 32543, input: 3, output: 5, reasoning: 0, cache: { write: 32535, read: 0 } },
    cost: 0.00814035
  }
});

const REAL_ERROR_EVENT = JSON.stringify({
  type: "error",
  timestamp: 1789235575574,
  sessionID: "ses_f693fc809ffey00HAUw0sW4LKL",
  error: { name: "UnknownError", data: { message: "Unexpected server error. Check server logs for details.", ref: "err_45261f6f" } }
});

const REAL_TEXT_EVENT = JSON.stringify({
  type: "text",
  timestamp: 1789235326484,
  sessionID: "ses_f6943a4e7ffewQAxdx3Ga5nNcI",
  part: { id: "prt_096bc6ccf001NjRmdlf1hbrQwL", type: "text", text: "OK" }
});

test("parseOpencodeEventLine maps a real tool_use event to a tool_call, using its actual tool name and status", () => {
  const result = parseOpencodeEventLine(REAL_TOOL_USE_EVENT);
  assert.deepEqual(result, { type: "tool_call", tool_name: "bash", status: "completed" });
});

test("parseOpencodeEventLine maps a real step_finish event to usage with its actual tokens and cost", () => {
  const result = parseOpencodeEventLine(REAL_STEP_FINISH_EVENT);
  assert.deepEqual(result, { type: "usage", inputTokens: 3, outputTokens: 5, totalTokens: 32543, cost: 0.00814035 });
});

test("parseOpencodeEventLine passes a real error event through unmodified rather than inventing a shape for it", () => {
  const result = parseOpencodeEventLine(REAL_ERROR_EVENT);
  assert.equal(result.type, "error");
  assert.equal(result.error.name, "UnknownError");
});

test("parseOpencodeEventLine passes an unmodeled real event (text) through raw, same fallback as the other adapters", () => {
  const result = parseOpencodeEventLine(REAL_TEXT_EVENT);
  assert.equal(result.type, "text");
});

test("parseOpencodeEventLine returns null for unparseable noise lines (e.g. skill-registry log output mixed into stdout)", () => {
  assert.equal(parseOpencodeEventLine("[skill-registry] skipping refresh: not a project root: /"), null);
  assert.equal(parseOpencodeEventLine(""), null);
});

test("buildLaunch requests real JSON output and passes the caller's model ref through unmodified", () => {
  const launch = opencodeAdapter.buildLaunch({ task: "Fix the bug", cwd: "/tmp", model: "opencode-go/hy3", permissions: [] });
  assert.equal(launch.command, "opencode");
  assert.deepEqual(launch.args, ["run", "--format", "json", "--model", "opencode-go/hy3", "Fix the bug"]);
});

test("buildLaunch adds --auto only for yolo/force/all permissions, the real flag this CLI actually supports", () => {
  const launch = opencodeAdapter.buildLaunch({ task: "Fix the bug", cwd: "/tmp", permissions: ["yolo"] });
  assert.ok(launch.args.includes("--auto"));
});

test("REGRESSION: opencode adapter is launchable when the real CLI is on PATH — Go's real hang risk is covered by its own idle timeout, not a launchable:false gate", () => {
  const availability = opencodeAdapter.availability();
  assert.equal(availability.launchable, availability.available);
});

// Security closure after P1-C: OPENCODE_API_KEY is never consent. The Go plan key and the Zen PAYG key share one name, the adapter
// shares one id for both, and the tier is never inferred, so the launch strips the key and keeps opencode's own login store reachable.
test("opencode buildLaunch strips OPENCODE_API_KEY (no authorization names a tier) and keeps the login store variables", () => {
  const env = {
    PATH: "/bin", HOME: "/home/someone", XDG_DATA_HOME: "/home/someone/.local/share", XDG_CONFIG_HOME: "/home/someone/.config",
    OPENCODE_API_KEY: "canary-opencode-key", GH_TOKEN: "canary-gh-token", ANTHROPIC_API_KEY: "canary-anthropic", UNEXPECTED_INHERITED_VAR: "x"
  };
  for (const model of ["opencode-go/kimi-k2.7-code", "opencode/big-pickle", undefined]) {
    const launch = opencodeAdapter.buildLaunch({ task: "t", cwd: "/work", model, permissions: [], env });
    assert.deepEqual(launch.env, { PATH: "/bin", HOME: "/home/someone", XDG_DATA_HOME: "/home/someone/.local/share", XDG_CONFIG_HOME: "/home/someone/.config" }, String(model));
    assert.equal(JSON.stringify(launch).includes("canary-"), false, "no canary in the launch");
  }
});
