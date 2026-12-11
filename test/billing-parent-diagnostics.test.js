// Public-preview blocker A (odd/tasks/public-preview-parent-diagnostics.md): when check-agent cannot find the parent message of an Agent call
// (parent_message_absent, parent_transcript_partial, parent_transcript_format_unknown, parent_transcript_unreadable) the refusal carries a
// metadata-only `diagnostic`, so a write-timing race can be told apart from a wrong path or session. Hypotheses H1-H7 are proven here with
// deterministic scratch fixtures, before any real launch. "No registrar contenido del transcript, secretos ni credenciales."
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import fs, { appendFileSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { billingWorld } from "./helpers/billing-world.js";
import { assistantMessage, writeTranscript } from "./helpers/claude-transcript.js";
import { runTeamCheckAgentCli } from "../src/global/team/claude-hooks.js";
import { agentLaunchBilling } from "../src/global/intelligence/effective-model.js";
import { buildRoutingTrace } from "../src/global/team/routing-trace.js";

const SESSION = "11111111-2222-4333-8444-555555555555";
const OTHER_SESSION = "99999999-8888-4777-8666-555555555555";
const TOOL_USE = "toolu_parent_1";
const SONNET = "claude-sonnet-5-5";
const SENTINEL = "SENTINEL-LEAK-4f9a1c";
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const ref = (id) => createHash("sha256").update(id).digest("hex").slice(0, 8);
const DIAGNOSTIC_KEYS = ["bytes", "mtimeMs", "tailTruncated", "parsed", "shaped", "assistant", "torn", "lastLineTorn", "lastRowAt", "sessionIdInRows", "toolUseIdRef", "idMentionedElsewhere", "checkedAt"];

function world(t) {
  const w = billingWorld();
  t.after(w.cleanup);
  const dir = join(w.project, ".claude", "agents");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "plain.md"), "---\nname: plain\n---\nDo the work.\n");
  return w;
}

/** Rows with their own timestamp field, as Claude Code writes it. */
const stamped = (rows, at) => rows.flat().map((row, index) => (typeof row === "string" ? row : { ...row, timestamp: new Date(Date.parse(at) + index * 1000).toISOString() }));

async function check(w, { transcriptPath, sessionId = SESSION, toolUseId = TOOL_USE } = {}) {
  const output = [];
  const verdict = await runTeamCheckAgentCli({ agent: "plain", cwd: w.project, json: true, ...(sessionId ? { sessionId } : {}), ...(transcriptPath ? { transcriptPath } : {}), ...(toolUseId ? { toolUseId } : {}) },
    { log: (line) => output.push(line), userHome: w.home, env: w.env, managedSettingsPath: null, resolveRoot: async () => w.project });
  assert.equal(output.pop(), JSON.stringify(verdict), "the JSON output is the verdict");
  return { verdict, json: JSON.stringify(verdict) };
}

const ABSENT_REASON = "Kairo billing denied this launch: a launch without an explicit model is blocked by billing (unknown): The assistant message that issued this Agent call is not in the parent session transcript. (requested: none; resolved: none; served: unknown)";
const withoutDiagnostic = (verdict) => { const { billing: { diagnostic, ...billing }, ...rest } = verdict; return { ...rest, billing }; };

// ---- H1: synchronization ----

test("H1 sync: a transcript without the row refuses parent_message_absent with a diagnostic; once the row is written the same call resolves", async (t) => {
  const w = world(t);
  const path = writeTranscript(w.home, SESSION, stamped([assistantMessage({ sessionId: SESSION, model: SONNET, toolUseIds: ["toolu_other"] })], "2026-12-11T10:00:00.000Z"));
  const before = Date.now();
  const { verdict } = await check(w, { transcriptPath: path });
  const after = Date.now();
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.code, "billing_blocked");
  assert.equal(verdict.billing.reason, "parent_message_absent");
  const { diagnostic } = verdict.billing;
  assert.deepEqual(Object.keys(diagnostic), DIAGNOSTIC_KEYS);
  const info = statSync(path);
  assert.deepEqual({ ...diagnostic, checkedAt: undefined }, { bytes: info.size, mtimeMs: info.mtimeMs, tailTruncated: false, parsed: 2, shaped: 2, assistant: 2, torn: 0, lastLineTorn: false,
    lastRowAt: "2026-12-11T10:00:01.000Z", sessionIdInRows: "match", toolUseIdRef: ref(TOOL_USE), idMentionedElsewhere: false, checkedAt: undefined });
  assert.match(diagnostic.checkedAt, ISO);
  assert.ok(Date.parse(diagnostic.checkedAt) >= before - 1 && Date.parse(diagnostic.checkedAt) <= after + 1);
  // The write lands later: the very same call (same session, path and id) resolves, with no diagnostic and nothing else changed.
  appendFileSync(path, JSON.stringify(assistantMessage({ sessionId: SESSION, model: SONNET, toolUseIds: [TOOL_USE] }).at(-1)) + "\n");
  assert.deepEqual((await check(w, { transcriptPath: path })).verdict, { allowed: true });
});

// ---- H2: correlation ----

test("H2 correlation: rows that carry another session id give sessionIdInRows mismatch; rows with no session id give none", async (t) => {
  const w = world(t);
  const other = writeTranscript(w.home, SESSION, [assistantMessage({ sessionId: OTHER_SESSION, model: SONNET, toolUseIds: ["toolu_other"] })]);
  const mismatch = (await check(w, { transcriptPath: other })).verdict;
  assert.equal(mismatch.billing.reason, "parent_message_absent");
  assert.equal(mismatch.billing.diagnostic.sessionIdInRows, "mismatch");
  const bare = writeTranscript(w.home, SESSION, [{ type: "assistant", message: { id: "m", model: SONNET, content: [{ type: "text", text: "x" }] } }]);
  const none = (await check(w, { transcriptPath: bare })).verdict;
  assert.equal(none.billing.reason, "parent_transcript_format_unknown");
  assert.equal(none.billing.diagnostic.sessionIdInRows, "none");
});

// ---- H3: tail window ----

test("H3 tail window: a file larger than maxBytes with the row only at its head refuses absent with tailTruncated true; a small read says false", async (t) => {
  const w = world(t);
  const filler = Array.from({ length: 80 }, (_, index) => assistantMessage({ sessionId: SESSION, model: SONNET, toolUseIds: [`toolu_filler_${index}`] })).flat();
  const path = writeTranscript(w.home, SESSION, [assistantMessage({ sessionId: SESSION, model: SONNET, toolUseIds: [TOOL_USE] }), ...filler]);
  assert.ok(statSync(path).size > 4000);
  const input = { agent: "plain", projectRoot: w.project, userHome: w.home, env: w.env, managedSettingsPath: null, parent: { sessionId: SESSION, transcriptPath: path, toolUseId: TOOL_USE } };
  const cut = agentLaunchBilling({ ...input, maxTranscriptBytes: 4000 });
  assert.equal(cut.gate.reason, "parent_message_absent");
  assert.equal(cut.gate.diagnostic.tailTruncated, true);
  assert.equal(cut.gate.diagnostic.bytes, statSync(path).size);
  assert.deepEqual(agentLaunchBilling(input).gate, null, "the whole file holds the row: the default window resolves it");
});

// ---- H4: torn last line, H5: id only in a non-parent row ----

test("H4 torn last line: parent_transcript_partial is kept and carries a diagnostic", async (t) => {
  const w = world(t);
  const path = writeTranscript(w.home, SESSION, [assistantMessage({ sessionId: SESSION, model: SONNET, toolUseIds: ["toolu_other"] }), '{"type":"assistant","sessionId":"11111111'], { trailingNewline: false });
  const { verdict } = await check(w, { transcriptPath: path });
  assert.equal(verdict.billing.reason, "parent_transcript_partial");
  assert.equal(verdict.billing.diagnostic.lastLineTorn, true);
  assert.equal(verdict.billing.diagnostic.torn, 1);
  assert.equal(verdict.billing.diagnostic.parsed, 2);
});

test("H5 foreign mention: the id only in a non-parent row keeps parent_transcript_format_unknown and says it was mentioned elsewhere", async (t) => {
  const w = world(t);
  const path = writeTranscript(w.home, SESSION, [assistantMessage({ sessionId: SESSION, model: SONNET, toolUseIds: ["toolu_other"] }), { type: "system", sessionId: SESSION, note: `moved ${TOOL_USE}` }]);
  const { verdict } = await check(w, { transcriptPath: path });
  assert.equal(verdict.billing.reason, "parent_transcript_format_unknown");
  assert.equal(verdict.billing.diagnostic.idMentionedElsewhere, true);
  assert.equal(verdict.billing.diagnostic.sessionIdInRows, "match");
});

test("an unreadable transcript refuses parent_transcript_unreadable with a diagnostic that names only what was not observed as null", async (t) => {
  const w = world(t);
  const missing = join(w.home, ".claude", "projects", "-scratch-project", "missing.jsonl");
  mkdirSync(join(w.home, ".claude", "projects", "-scratch-project"), { recursive: true });
  const { verdict } = await check(w, { transcriptPath: missing });
  assert.equal(verdict.billing.reason, "parent_transcript_unreadable");
  const { diagnostic } = verdict.billing;
  assert.deepEqual(Object.keys(diagnostic), DIAGNOSTIC_KEYS);
  assert.deepEqual({ ...diagnostic, checkedAt: undefined }, { bytes: null, mtimeMs: null, tailTruncated: null, parsed: null, shaped: null, assistant: null, torn: null, lastLineTorn: null,
    lastRowAt: null, sessionIdInRows: null, toolUseIdRef: ref(TOOL_USE), idMentionedElsewhere: null, checkedAt: undefined });
});

// ---- H6: no leakage ----

test("H6 no leakage: a sentinel in the message text, the path and the session id appears in no diagnostic, no check-agent JSON and no trace row", async (t) => {
  const w = world(t);
  const session = `${SESSION}-${SENTINEL}`;
  const rows = [assistantMessage({ sessionId: session, model: SONNET, toolUseIds: ["toolu_other"] })].flat().map((row) => ({ ...row, message: { ...row.message, content: [{ type: "text", text: `secret ${SENTINEL} sk-${SENTINEL}` }] } }));
  const path = writeTranscript(w.home, session, [...rows, { type: "system", sessionId: session, note: `moved ${TOOL_USE} ${SENTINEL}` }], { project: `-scratch-${SENTINEL}` });
  assert.ok(path.includes(SENTINEL));
  const { verdict, json } = await check(w, { transcriptPath: path, sessionId: session });
  assert.ok(verdict.billing.diagnostic, "the refusal carries a diagnostic");
  assert.equal(json.includes(SENTINEL), false, "check-agent JSON");
  assert.equal(JSON.stringify(verdict.billing.diagnostic).includes(SENTINEL), false, "diagnostic");
  const row = buildRoutingTrace({ source: "hook", agent: "plain", routingDecision: { kind: "denied", reason: verdict.reason },
    parentDiagnostic: { ...verdict.billing.diagnostic, pathSource: "event", hasSessionId: true, hasTranscriptPath: true, hasToolUseId: true } }, Date.UTC(2026, 11, 11));
  assert.ok(row.parentDiagnostic, "the trace row keeps the diagnostic");
  assert.equal(JSON.stringify(row).includes(SENTINEL), false, "trace row");
});

// ---- H7: no behavior change ----

test("H7 decision: allowed, code and reason are the pre-diagnostic ones for every failing case; only billing.diagnostic is added, last", async (t) => {
  const w = world(t);
  const cases = {
    parent_message_absent: writeTranscript(w.home, SESSION, [assistantMessage({ sessionId: SESSION, model: SONNET, toolUseIds: ["toolu_other"] })]),
    parent_transcript_partial: writeTranscript(w.home, `${SESSION}-b`, [assistantMessage({ sessionId: SESSION, model: SONNET, toolUseIds: ["toolu_other"] }), '{"type":'], { trailingNewline: false }),
    parent_transcript_format_unknown: writeTranscript(w.home, `${SESSION}-c`, [{ type: "system", sessionId: SESSION, note: TOOL_USE }]),
    parent_transcript_unreadable: join(w.home, ".claude", "projects", "-scratch-project", "missing.jsonl")
  };
  for (const [reason, path] of Object.entries(cases)) {
    const { verdict } = await check(w, { transcriptPath: path });
    assert.deepEqual(Object.keys(verdict), ["allowed", "reason", "code", "billing", "model"], reason);
    assert.deepEqual(Object.keys(verdict.billing), ["code", "state", "reason", "source", "diagnostic"], reason);
    assert.deepEqual(withoutDiagnostic(verdict), { allowed: false, code: "billing_blocked", reason: verdict.reason,
      billing: { code: "billing_blocked", state: "unknown", reason, source: "effective_model" }, model: { requested: null, resolved: null, served: null, effective: null, source: "inherited" } }, reason);
    assert.equal(verdict.reason.includes("diagnostic"), false, "the human reason text is unchanged");
    assert.ok(verdict.reason.startsWith("Kairo billing denied this launch: a launch without an explicit model is blocked by billing (unknown): "), reason);
    assert.ok(verdict.reason.endsWith("(requested: none; resolved: none; served: unknown)"), reason);
  }
  assert.equal((await check(w, { transcriptPath: cases.parent_message_absent })).verdict.reason, ABSENT_REASON, "byte-identical to the reason the base commit printed");
});

test("H7 one read: each call opens the transcript exactly once, refusing or resolving", async (t) => {
  const w = world(t);
  const path = writeTranscript(w.home, SESSION, [assistantMessage({ sessionId: SESSION, model: SONNET, toolUseIds: ["toolu_other"] })]);
  const opened = [];
  const real = fs.openSync;
  mock.method(fs, "openSync", (...args) => { if (String(args[0]).endsWith(".jsonl")) opened.push(args[0]); return real(...args); });
  syncBuiltinESMExports();
  t.after(() => { mock.restoreAll(); syncBuiltinESMExports(); });
  assert.equal((await check(w, { transcriptPath: path })).verdict.allowed, false);
  assert.equal(opened.length, 1, "refusal with a diagnostic: one read");
  appendFileSync(path, JSON.stringify(assistantMessage({ sessionId: SESSION, model: SONNET, toolUseIds: [TOOL_USE] }).at(-1)) + "\n");
  assert.deepEqual((await check(w, { transcriptPath: path })).verdict, { allowed: true });
  assert.equal(opened.length, 2, "resolving call: one more read");
});

// ---- Previous behavior of the code the change shares ----

test("previous behavior: refusals that are not about a missing parent row carry no diagnostic and keep their shape", async (t) => {
  const w = world(t);
  const mismatched = writeTranscript(w.home, SESSION, [assistantMessage({ sessionId: OTHER_SESSION, model: SONNET, toolUseIds: [TOOL_USE] })]);
  const session = (await check(w, { transcriptPath: mismatched })).verdict;
  assert.equal(session.billing.reason, "parent_session_mismatch");
  assert.deepEqual(Object.keys(session.billing), ["code", "state", "reason", "source"]);
  writeFileSync(join(w.home, "elsewhere.jsonl"), "{}\n");
  const outside = (await check(w, { transcriptPath: join(w.home, "elsewhere.jsonl") })).verdict;
  assert.equal(outside.billing.reason, "parent_transcript_outside_projects");
  assert.equal("diagnostic" in outside.billing, false);
  const unspecified = (await check(w, { transcriptPath: mismatched, toolUseId: null })).verdict;
  assert.equal(unspecified.billing.reason, "inherited_parent_unspecified");
  assert.equal("diagnostic" in unspecified.billing, false);
});

// ---- Trace row: the core keeps only validated metadata, and only for a denial ----

const FACTS = { bytes: 1234, mtimeMs: 1781172000123.5, tailTruncated: false, parsed: 3, shaped: 3, assistant: 2, torn: 0, lastLineTorn: false, lastRowAt: "2026-12-11T10:00:01.000Z",
  sessionIdInRows: "match", toolUseIdRef: "a1b2c3d4", idMentionedElsewhere: false, checkedAt: "2026-12-11T10:00:02.000Z" };
const HOOK = { pathSource: "engine", hasSessionId: true, hasTranscriptPath: true, hasToolUseId: true };
const NOW = Date.UTC(2026, 11, 11, 10, 0, 3);
const denied = (extra = {}) => ({ source: "hook", agent: "plain", routingDecision: { kind: "denied", reason: "Kairo billing denied this launch: x" }, effectiveLaunch: { evidence: "unknown" }, ...extra });

test("trace row: a billing denial keeps the allowlisted diagnostic and hook facts; unknown keys and free text are dropped", () => {
  const row = buildRoutingTrace(denied({ parentDiagnostic: { ...FACTS, ...HOOK, transcriptPath: `/home/${SENTINEL}/x.jsonl`, content: SENTINEL } }), NOW);
  assert.deepEqual(row.parentDiagnostic, { ...FACTS, ...HOOK });
  assert.equal(JSON.stringify(row).includes(SENTINEL), false);
});

test("trace row: a diagnostic that does not validate (path in an enum, long string, wrong type, bad date) is dropped whole", () => {
  for (const bad of [{ pathSource: `/home/${SENTINEL}/x.jsonl` }, { toolUseIdRef: "0123456789abcdef01" }, { bytes: "12" }, { checkedAt: "yesterday" }, { sessionIdInRows: SENTINEL }, { hasToolUseId: "yes" }, { lastRowAt: `${SENTINEL}` }]) {
    const row = buildRoutingTrace(denied({ parentDiagnostic: { ...FACTS, ...HOOK, ...bad } }), NOW);
    assert.equal("parentDiagnostic" in row, false, JSON.stringify(bad));
  }
  assert.equal("parentDiagnostic" in buildRoutingTrace(denied({ parentDiagnostic: "x" }), NOW), false);
});

test("trace row: not a denial, or no diagnostic, leaves the row exactly as before", () => {
  const plain = denied();
  assert.equal("parentDiagnostic" in buildRoutingTrace(plain, NOW), false);
  const valid = { source: "hook", agent: "plain", routingDecision: { kind: "valid" }, selectedProvider: "claude", selectedModel: "claude-sonnet-5-5", effectiveLaunch: { evidence: "unknown" } };
  const withField = buildRoutingTrace({ ...valid, parentDiagnostic: { ...FACTS, ...HOOK } }, NOW);
  assert.equal("parentDiagnostic" in withField, false, "a launch that was not denied never carries it");
  const shape = (row) => JSON.stringify(row).replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<id>");
  assert.equal(shape(withField), shape(buildRoutingTrace(valid, NOW)));
});
