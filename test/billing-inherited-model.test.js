// Slice 1 continuation, Unit B (odd/tasks/model-intelligence-design.md, L11): the effective inherited model of a native Agent launch is
// read from the exact parent message of the Agent call in the session transcript, and every way that identification can fail blocks.
// "Identificar el mensaje padre exacto que originó el Agent, no simplemente el último message.model."
// "Bloquear cuando la identidad heredada o su facturación no puedan establecerse con suficiente certeza."
// Driven through the public check-agent handler (`kairo team check-agent`), with synthetic transcripts in a scratch HOME.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { billingWorld } from "./helpers/billing-world.js";
import { assistantMessage, toolResult, writeTranscript, TRANSCRIPT_VERSION } from "./helpers/claude-transcript.js";
import { runTeamCheckAgentCli } from "../src/global/team/claude-hooks.js";
import { agentLaunchBilling } from "../src/global/intelligence/effective-model.js";

const SESSION = "11111111-2222-4333-8444-555555555555";
const OTHER_SESSION = "99999999-8888-4777-8666-555555555555";
const SONNET = "claude-sonnet-5-5", OPUS = "claude-opus-5-5", FABLE = "claude-fable-5-2";

const worldFor = (t, spec = {}) => { const w = billingWorld(spec); t.after(w.cleanup); return w; };

function agentFile(w, name, model) {
  const dir = join(w.project, ".claude", "agents");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.md`), `---\nname: ${name}\n${model ? `model: ${model}\n` : ""}---\nDo the work.\n`);
}

/** check-agent for a model-less (or explicit) launch whose parent is identified by session, transcript and tool call id. */
async function check(w, { agent = "plain", model, sessionId = SESSION, transcriptPath, toolUseId = "toolu_parent_1", env } = {}) {
  const output = [];
  const verdict = await runTeamCheckAgentCli({ agent, cwd: w.project, json: true, ...(model !== undefined ? { model } : {}),
    ...(sessionId ? { sessionId } : {}), ...(transcriptPath ? { transcriptPath } : {}), ...(toolUseId ? { toolUseId } : {}) },
  { log: (line) => output.push(line), userHome: w.home, env: env ?? w.env, managedSettingsPath: null, resolveRoot: async () => w.project });
  assert.equal(output.pop(), JSON.stringify(verdict), "the JSON output is the verdict");
  return verdict;
}

/** A world with a model-less agent and one transcript whose parent message for `toolu_parent_1` runs `model`. */
function inheritedWorld(t, { model = SONNET, requestedModel = null, settings, env, records } = {}) {
  const w = worldFor(t, { ...(settings ? { claudeSettings: settings } : {}), ...(env ? { env } : {}) });
  agentFile(w, "plain");
  const transcriptPath = writeTranscript(w.home, SESSION, records ?? [assistantMessage({ sessionId: SESSION, model, requestedModel, toolUseIds: ["toolu_parent_1"] })]);
  return { w, transcriptPath };
}

const blockedFor = (verdict, reason) => verdict.allowed === false && verdict.code === "billing_blocked" && verdict.billing?.reason === reason;

// ---- The owner's seven scenarios ----

test("known allowed effective model: a model-less agent inheriting an included parent model launches", async (t) => {
  const { w, transcriptPath } = inheritedWorld(t, { model: SONNET });
  assert.deepEqual(await check(w, { transcriptPath }), { allowed: true });
});

test("unknown effective model: a parent model whose line is not recognized, or a synthetic one, blocks inheritance", async (t) => {
  for (const model of ["claude-mystery-9", "<synthetic>"]) {
    const { w, transcriptPath } = inheritedWorld(t, { model });
    const verdict = await check(w, { transcriptPath });
    assert.ok(blockedFor(verdict, "unrecognized_claude_model"), `${model}: ${JSON.stringify(verdict)}`);
    assert.equal(verdict.billing.state, "unknown");
    assert.equal(verdict.model.served, model);
  }
});

test("persistent config differs from the active model: the transcript wins over the settings model", async (t) => {
  const opus = inheritedWorld(t, { model: OPUS, settings: { model: "fable" } });
  assert.deepEqual(await check(opus.w, { transcriptPath: opus.transcriptPath }), { allowed: true }, "settings fable, transcript opus: opus decides");
  const fable = inheritedWorld(t, { model: FABLE, settings: { model: "sonnet" } });
  const verdict = await check(fable.w, { transcriptPath: fable.transcriptPath });
  assert.ok(blockedFor(verdict, "credit_family_without_billing_evidence"), JSON.stringify(verdict));
  assert.equal(verdict.model.served, FABLE, "settings sonnet, transcript fable: fable decides");
});

test("model switched mid-session: the exact parent message of each Agent call decides, not the last message.model", async (t) => {
  const records = [assistantMessage({ sessionId: SESSION, model: OPUS, toolUseIds: ["toolu_before_switch"] }),
    toolResult({ sessionId: SESSION, toolUseId: "toolu_before_switch" }),
    assistantMessage({ sessionId: SESSION, model: FABLE, toolUseIds: ["toolu_after_switch"] }),
    assistantMessage({ sessionId: SESSION, model: SONNET, toolUseIds: [] })];
  const { w, transcriptPath } = inheritedWorld(t, { records });
  assert.deepEqual(await check(w, { transcriptPath, toolUseId: "toolu_before_switch" }), { allowed: true }, "opus parent, although the last message is sonnet");
  const after = await check(w, { transcriptPath, toolUseId: "toolu_after_switch" });
  assert.ok(blockedFor(after, "credit_family_without_billing_evidence"), JSON.stringify(after));
});

test("concurrent sessions with different models: each launch reads its own session, and a crossed pair is refused", async (t) => {
  const w = worldFor(t);
  agentFile(w, "plain");
  const a = writeTranscript(w.home, SESSION, [assistantMessage({ sessionId: SESSION, model: SONNET, toolUseIds: ["toolu_a"] })]);
  const b = writeTranscript(w.home, OTHER_SESSION, [assistantMessage({ sessionId: OTHER_SESSION, model: FABLE, toolUseIds: ["toolu_b"] })]);
  assert.deepEqual(await check(w, { sessionId: SESSION, transcriptPath: a, toolUseId: "toolu_a" }), { allowed: true });
  assert.ok(blockedFor(await check(w, { sessionId: OTHER_SESSION, transcriptPath: b, toolUseId: "toolu_b" }), "credit_family_without_billing_evidence"));
  assert.ok(blockedFor(await check(w, { sessionId: SESSION, transcriptPath: b, toolUseId: "toolu_b" }), "parent_session_mismatch"), "session A launching from B's transcript");
});

test("explicit versus inherited: an explicit or definition model replaces the parent model; inherit runs the parent model", async (t) => {
  const { w, transcriptPath } = inheritedWorld(t, { model: FABLE });
  agentFile(w, "def-sonnet", "sonnet");
  agentFile(w, "def-inherit", "inherit");
  assert.deepEqual(await check(w, { transcriptPath, model: "sonnet" }), { allowed: true }, "explicit sonnet under a Fable parent");
  assert.deepEqual(await check(w, { transcriptPath, agent: "def-sonnet" }), { allowed: true }, "definition sonnet under a Fable parent");
  for (const input of [{ model: "inherit" }, { agent: "def-inherit" }, {}]) {
    const verdict = await check(w, { transcriptPath, ...input });
    assert.ok(blockedFor(verdict, "credit_family_without_billing_evidence"), `${JSON.stringify(input)}: ${JSON.stringify(verdict)}`);
    assert.equal(verdict.model.source, "inherited");
  }
  const sonnetParent = inheritedWorld(t, { model: SONNET });
  const explicitFable = await check(sonnetParent.w, { transcriptPath: sonnetParent.transcriptPath, model: "fable" });
  assert.ok(blockedFor(explicitFable, "credit_family_without_billing_evidence"), "an explicit Fable under an included parent is still blocked");
});

test("stale or contradictory information: stale settings and environment never override the parent message; contradictory records block", async (t) => {
  const stale = inheritedWorld(t, { model: SONNET, settings: { model: "fable" }, env: { ANTHROPIC_MODEL: FABLE } });
  assert.deepEqual(await check(stale.w, { transcriptPath: stale.transcriptPath }), { allowed: true },
    "a personal /model switch away from the configured model is never blocked");
  const contradictory = inheritedWorld(t, { records: [assistantMessage({ sessionId: SESSION, messageId: "msg_a", model: SONNET, toolUseIds: ["toolu_parent_1"] }),
    assistantMessage({ sessionId: SESSION, messageId: "msg_b", model: OPUS, toolUseIds: ["toolu_parent_1"] })] });
  assert.ok(blockedFor(await check(contradictory.w, { transcriptPath: contradictory.transcriptPath }), "parent_transcript_contradictory"));
});

// ---- The owner's transcript table ----

test("transcript missing, unreadable or not given: inheritance blocks", async (t) => {
  const { w, transcriptPath } = inheritedWorld(t);
  assert.ok(blockedFor(await check(w, { transcriptPath: join(w.home, ".claude", "projects", "-scratch-project", "gone.jsonl") }), "parent_transcript_unreadable"));
  const dir = join(w.home, ".claude", "projects", "-scratch-project", "a-directory.jsonl");
  mkdirSync(dir, { recursive: true });
  assert.ok(blockedFor(await check(w, { transcriptPath: dir }), "parent_transcript_outside_projects"), "a directory is not a regular file");
  const fifo = join(w.home, ".claude", "projects", "-scratch-project", "fifo.jsonl");
  execFileSync("mkfifo", [fifo]);
  assert.ok(blockedFor(await check(w, { transcriptPath: fifo }), "parent_transcript_outside_projects"), "a FIFO is never opened");
  for (const missing of [{ transcriptPath: undefined }, { transcriptPath, sessionId: null }, { transcriptPath, toolUseId: null }]) {
    assert.ok(blockedFor(await check(w, missing), "inherited_parent_unspecified"), JSON.stringify(missing));
  }
});

test("a transcript outside the Claude projects directory, directly or through a link, is not trusted", async (t) => {
  const { w } = inheritedWorld(t);
  const outside = join(w.home, "elsewhere");
  mkdirSync(outside, { recursive: true });
  const stray = join(outside, `${SESSION}.jsonl`);
  writeFileSync(stray, assistantMessage({ sessionId: SESSION, model: SONNET, toolUseIds: ["toolu_parent_1"] }).map((r) => JSON.stringify(r)).join("\n") + "\n");
  assert.ok(blockedFor(await check(w, { transcriptPath: stray }), "parent_transcript_outside_projects"));
  const link = join(w.home, ".claude", "projects", "-scratch-project", "link.jsonl");
  symlinkSync(stray, link);
  assert.ok(blockedFor(await check(w, { transcriptPath: link }), "parent_transcript_outside_projects"));
  assert.ok(blockedFor(await check(w, { transcriptPath: "relative/path.jsonl" }), "parent_transcript_outside_projects"));
});

test("unknown format: records without the known shape block, they are never read as an absent parent", async (t) => {
  const { w, transcriptPath } = inheritedWorld(t, { records: [{ kind: "event", payload: { model: SONNET, call: "toolu_parent_1" } }, { kind: "event" }] });
  assert.ok(blockedFor(await check(w, { transcriptPath }), "parent_transcript_format_unknown"));
});

test("partial write: a torn last line with no parent blocks; a parent found before a torn line still decides", async (t) => {
  const torn = inheritedWorld(t, { records: [assistantMessage({ sessionId: SESSION, model: SONNET, toolUseIds: ["toolu_other"] }), '{"type":"assistant","sessionId":"' + SESSION + '","message":{"id":"m","model":"claude-son'] });
  assert.ok(blockedFor(await check(torn.w, { transcriptPath: torn.transcriptPath }), "parent_transcript_partial"));
  const found = inheritedWorld(t, { records: [assistantMessage({ sessionId: SESSION, model: SONNET, toolUseIds: ["toolu_parent_1"] }), '{"type":"assistant","sessionId":"' + SESSION + '","mess'] });
  assert.deepEqual(await check(found.w, { transcriptPath: found.transcriptPath }), { allowed: true });
  const absent = inheritedWorld(t, { records: [assistantMessage({ sessionId: SESSION, model: SONNET, toolUseIds: ["toolu_other"] })] });
  assert.ok(blockedFor(await check(absent.w, { transcriptPath: absent.transcriptPath }), "parent_message_absent"), "the parent line is not written (yet)");
});

test("several Agent calls in one message: each tool_use id finds the same parent message", async (t) => {
  const records = [assistantMessage({ sessionId: SESSION, messageId: "msg_multi", model: OPUS, toolUseIds: ["toolu_first", "toolu_second", "toolu_third"] })];
  const { w, transcriptPath } = inheritedWorld(t, { records });
  for (const toolUseId of ["toolu_first", "toolu_second", "toolu_third"]) assert.deepEqual(await check(w, { transcriptPath, toolUseId }), { allowed: true }, toolUseId);
  // One line holding two tool_use blocks is the same parent too.
  const both = { type: "assistant", sessionId: SESSION, version: TRANSCRIPT_VERSION, message: { id: "msg_two", model: FABLE,
    content: [{ type: "tool_use", id: "toolu_x", name: "Agent", input: {} }, { type: "tool_use", id: "toolu_y", name: "Agent", input: {} }] } };
  const single = inheritedWorld(t, { records: [both] });
  for (const toolUseId of ["toolu_x", "toolu_y"]) assert.ok(blockedFor(await check(single.w, { transcriptPath: single.transcriptPath, toolUseId }), "credit_family_without_billing_evidence"), toolUseId);
});

test("temporary provider fallback: requested and served models differ, both are evaluated and either blocked or unknown blocks", async (t) => {
  const fallback = inheritedWorld(t, { model: SONNET, requestedModel: OPUS });
  assert.deepEqual(await check(fallback.w, { transcriptPath: fallback.transcriptPath }), { allowed: true }, "opus requested, sonnet served: both included");
  for (const [requestedModel, model, served] of [[FABLE, SONNET, SONNET], [SONNET, FABLE, FABLE], ["claude-mystery-9", SONNET, SONNET]]) {
    const w = inheritedWorld(t, { model, requestedModel });
    const verdict = await check(w.w, { transcriptPath: w.transcriptPath });
    assert.equal(verdict.allowed, false, `${requestedModel} -> ${model}`);
    assert.equal(verdict.code, "billing_blocked");
    assert.equal(verdict.model.served, served);
    assert.equal(verdict.model.parent.requestedModel, requestedModel);
  }
});

test("another session's transcript: a parent line of another session is refused", async (t) => {
  const { w, transcriptPath } = inheritedWorld(t, { records: [assistantMessage({ sessionId: OTHER_SESSION, model: SONNET, toolUseIds: ["toolu_parent_1"] })] });
  assert.ok(blockedFor(await check(w, { transcriptPath }), "parent_session_mismatch"));
});

test("Fable parent blocks inheritance; an explicit included subagent model under a Fable parent is decided on its own model", async (t) => {
  const { w, transcriptPath } = inheritedWorld(t, { model: FABLE });
  const inherited = await check(w, { transcriptPath });
  assert.ok(blockedFor(inherited, "credit_family_without_billing_evidence"), JSON.stringify(inherited));
  assert.equal(inherited.model.served, FABLE);
  assert.deepEqual(await check(w, { transcriptPath, model: "claude-haiku-5-5" }), { allowed: true });
});

test("format change after an update: a parent call whose model or session field moved fails closed", async (t) => {
  const renamed = { type: "assistant", sessionId: SESSION, version: "9.0.0", message: { id: "msg_r", modelId: SONNET, content: [{ type: "tool_use", id: "toolu_parent_1", name: "Agent", input: {} }] } };
  const moved = { type: "assistant_turn", session: SESSION, version: "9.0.0", turn: { model: SONNET, calls: [{ kind: "tool_use", id: "toolu_parent_1" }] } };
  const noSession = { type: "assistant", version: "9.0.0", message: { id: "msg_s", model: SONNET, content: [{ type: "tool_use", id: "toolu_parent_1", name: "Agent", input: {} }] } };
  for (const record of [renamed, moved, noSession]) {
    const { w, transcriptPath } = inheritedWorld(t, { records: [assistantMessage({ sessionId: SESSION, model: SONNET, toolUseIds: [] }), record] });
    assert.ok(blockedFor(await check(w, { transcriptPath }), "parent_transcript_format_unknown"), JSON.stringify(record));
  }
});

// ---- Precedence, the decision record and the bounded read ----

test("the decision names the requested, resolved and served models and records the transcript version", async (t) => {
  const { w, transcriptPath } = inheritedWorld(t, { model: FABLE, requestedModel: "fable" });
  const verdict = await check(w, { transcriptPath });
  assert.equal(verdict.model.requested, null, "the launch requested no model");
  assert.equal(verdict.model.resolved, "fable", "Claude Code resolves the inherited parent conversation model");
  assert.equal(verdict.model.served, FABLE, "the parent message was served by this model");
  assert.equal(verdict.model.parent.version, TRANSCRIPT_VERSION);
  assert.equal(verdict.model.parent.sessionId, SESSION);
  assert.match(verdict.reason, /requested: none; resolved: fable; served: claude-fable-5-2/);
});

test("Claude Code precedence: invocation model, then the definition model, then CLAUDE_CODE_SUBAGENT_MODEL, then the parent model", async (t) => {
  // CLAUDE_CODE_SUBAGENT_MODEL stands before the parent: a model-less launch with it set needs no transcript.
  const envWorld = worldFor(t, { env: { CLAUDE_CODE_SUBAGENT_MODEL: SONNET } });
  agentFile(envWorld, "plain");
  assert.deepEqual(await check(envWorld, { transcriptPath: undefined }), { allowed: true });
  // The definition model stands before CLAUDE_CODE_SUBAGENT_MODEL (the variable is still evaluated: background work may run on it).
  const defWorld = worldFor(t, { env: { CLAUDE_CODE_SUBAGENT_MODEL: "claude-mystery-9" } });
  agentFile(defWorld, "def-opus", "opus");
  const def = await check(defWorld, { agent: "def-opus" });
  assert.equal(def.model.resolved, "opus");
  assert.equal(def.model.source, "agent_definition");
  // CLAUDE_CODE_SUBAGENT_MODEL=inherit falls through to the parent model.
  const inherit = inheritedWorld(t, { model: FABLE, env: { CLAUDE_CODE_SUBAGENT_MODEL: "inherit" } });
  assert.ok(blockedFor(await check(inherit.w, { transcriptPath: inherit.transcriptPath }), "credit_family_without_billing_evidence"));
});

test("CLAUDE_CODE_SUBAGENT_MODEL_FORCE: the invocation model is ignored, so a launch with no forced model inherits the parent model", async (t) => {
  const { w, transcriptPath } = inheritedWorld(t, { model: FABLE, env: { CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "1" } });
  const verdict = await check(w, { transcriptPath, model: "sonnet" });
  assert.ok(blockedFor(verdict, "credit_family_without_billing_evidence"), JSON.stringify(verdict));
  assert.equal(verdict.model.source, "inherited");
  // An explicit blocked model stays refused even when the force variable would ignore it (L8: an explicit selection is no billing authorization).
  const forced = inheritedWorld(t, { model: SONNET, env: { CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "1", CLAUDE_CODE_SUBAGENT_MODEL: SONNET } });
  assert.equal((await check(forced.w, { transcriptPath: forced.transcriptPath, model: "fable" })).code, "billing_blocked");
});

test("the transcript read is size-bounded: a parent beyond the tail window is not found and blocks", (t) => {
  const records = [assistantMessage({ sessionId: SESSION, model: SONNET, toolUseIds: ["toolu_parent_1"] }),
    ...Array.from({ length: 50 }, () => assistantMessage({ sessionId: SESSION, model: SONNET, toolUseIds: [] }))];
  const { w, transcriptPath } = inheritedWorld(t, { records });
  const parent = { sessionId: SESSION, transcriptPath, toolUseId: "toolu_parent_1" };
  const bounded = agentLaunchBilling({ agent: "plain", projectRoot: w.project, userHome: w.home, env: w.env, managedSettingsPath: null, parent, maxTranscriptBytes: 4096 });
  assert.equal(bounded.gate?.reason, "parent_message_absent");
  const whole = agentLaunchBilling({ agent: "plain", projectRoot: w.project, userHome: w.home, env: w.env, managedSettingsPath: null, parent });
  assert.equal(whole.gate, null);
});

test("Claude Code helper agents and gentle-ai actors keep their rules: a helper without a model runs its built-in model, no transcript needed", async (t) => {
  const w = worldFor(t);
  assert.deepEqual(await check(w, { agent: "claude-code-guide", transcriptPath: undefined }), { allowed: true });
});

// ---- Correction batch after the independent verifier (L11): probes P11, P11b, P11c and P5 ----

test("P11, P11b, P11c: a present requestedModel that is not a string (object, number, array) blocks as an unknown format", async (t) => {
  for (const requestedModel of [{ id: "claude-fable-5-1" }, 42, ["claude-fable-5-1"]]) {
    const records = assistantMessage({ sessionId: SESSION, model: SONNET, toolUseIds: ["toolu_parent_1"] }).map((line) => ({ ...line, requestedModel }));
    const { w, transcriptPath } = inheritedWorld(t, { records });
    const verdict = await check(w, { transcriptPath });
    assert.ok(blockedFor(verdict, "parent_transcript_format_unknown"), `${JSON.stringify(requestedModel)}: ${JSON.stringify(verdict)}`);
  }
  // An absent requestedModel keeps the previous behavior: the served model decides.
  const absent = inheritedWorld(t, { model: SONNET });
  assert.deepEqual(await check(absent.w, { transcriptPath: absent.transcriptPath }), { allowed: true });
});

test("P5: another line of the parent message with a different model or requestedModel blocks as contradictory", async (t) => {
  const lines = (sibling) => {
    const [text, toolUse] = assistantMessage({ sessionId: SESSION, messageId: "msg_p5", model: SONNET, toolUseIds: ["toolu_parent_1"] });
    const thinking = { ...text, message: { ...text.message, content: [{ type: "thinking", thinking: "..." }] }, ...sibling.row, message: { ...text.message, content: [{ type: "thinking", thinking: "..." }], ...sibling.message } };
    return [text, thinking, toolUse];
  };
  for (const sibling of [{ message: { model: FABLE } }, { row: { requestedModel: FABLE } }]) {
    const { w, transcriptPath } = inheritedWorld(t, { records: lines(sibling) });
    const verdict = await check(w, { transcriptPath });
    assert.ok(blockedFor(verdict, "parent_transcript_contradictory"), `${JSON.stringify(sibling)}: ${JSON.stringify(verdict)}`);
  }
  // Sibling lines that agree with the tool_use line keep the launch allowed.
  const agree = inheritedWorld(t, { records: lines({}) });
  assert.deepEqual(await check(agree.w, { transcriptPath: agree.transcriptPath }), { allowed: true });
});
