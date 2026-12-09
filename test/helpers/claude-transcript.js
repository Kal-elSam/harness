// Synthetic Claude Code session transcripts for the inherited-model tests (Slice 1 continuation, L11). The record shape mirrors what a
// Claude Code session transcript holds for an assistant message: one JSONL line per content block, every line repeating message.id and
// message.model, plus requestedModel, sessionId and version on the line. Built by hand; never copied from a real transcript.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const TRANSCRIPT_VERSION = "2.1.332";

/**
 * The lines of one assistant message: a text block and one tool_use block per Agent call (each on its own line, as Claude Code logs it).
 * @param {{sessionId: string, messageId?: string, model: string, requestedModel?: string|null, toolUseIds?: string[], version?: string}} input
 */
export function assistantMessage({ sessionId, messageId = `msg_${Math.random().toString(36).slice(2)}`, model, requestedModel = null, toolUseIds = [], version = TRANSCRIPT_VERSION }) {
  const line = (block) => ({ type: "assistant", sessionId, version, ...(requestedModel === null ? {} : { requestedModel }),
    uuid: `u-${Math.random().toString(36).slice(2)}`, message: { id: messageId, type: "message", role: "assistant", model, content: [block] } });
  return [line({ type: "text", text: "Delegating." }),
    ...toolUseIds.map((id) => line({ type: "tool_use", id, name: "Agent", input: { subagent_type: "team-builder", prompt: "Do it." } }))];
}

/** A user line carrying the result of a tool call (it names the tool_use id but is never a parent). */
export function toolResult({ sessionId, toolUseId }) {
  return { type: "user", sessionId, version: TRANSCRIPT_VERSION, message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolUseId, content: "done" }] } };
}

/**
 * Write a transcript under `<home>/.claude/projects/<project>/<sessionId>.jsonl` (the Claude projects directory of that home).
 * @param {string} home
 * @param {string} sessionId
 * @param {Array<object|string>} records objects are serialized, strings written as raw lines (a torn or foreign line)
 * @param {{project?: string, trailingNewline?: boolean}} [options]
 * @returns {string} the transcript path
 */
export function writeTranscript(home, sessionId, records, { project = "-scratch-project", trailingNewline = true } = {}) {
  const dir = join(home, ".claude", "projects", project);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${sessionId}.jsonl`);
  const lines = records.flat().map((record) => (typeof record === "string" ? record : JSON.stringify(record)));
  writeFileSync(path, lines.join("\n") + (trailingNewline ? "\n" : ""));
  return path;
}
