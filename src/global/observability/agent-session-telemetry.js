import { createHash } from "node:crypto";
import { readdir as defaultReaddir, readFile as defaultReadFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

// Codex wrapper subagents (team-*-codex) are deliberately absent: their Claude
// transcript only measures the wrapper; the real work lives in the Codex rollout.
export const DEFAULT_AGENT_ROLE_MAP = Object.freeze({
  "team-explorer": "Explorer",
  "team-builder": "Builder",
  "team-test-runner": "Test Repro Runner",
  "review-risk": "Reviewer",
  "review-resilience": "Reviewer",
  "review-readability": "Reviewer",
  "review-reliability": "Reviewer",
  "jd-judge-a": "Reviewer",
  "jd-judge-b": "Reviewer",
  "jd-fix-agent": "Builder",
  "team-researcher": "Explorer"
});

export const CODEX_WRAPPER_ROLE_MAP = Object.freeze({
  "team-builder-codex": "Builder",
  "team-reviewer-codex": "Reviewer",
  "team-plan-critic-codex": "Technical Lead",
  "team-jd-judge-codex": "Reviewer"
});

const hash = (value) => createHash("sha256").update(value).digest("hex");
const text = (value) => typeof value === "string" ? value : null;
const number = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function parseObject(value) {
  const parsed = JSON.parse(value);
  if (!object(parsed)) throw new Error("Invalid telemetry object");
  return parsed;
}

function parseRows(value) {
  return String(value).split(/\r?\n/).filter((line) => line.trim()).map(parseObject);
}

function timing(rows) {
  let first = null;
  let last = null;
  for (const row of rows) {
    const time = typeof row.timestamp === "string" ? Date.parse(row.timestamp) : NaN;
    if (!Number.isFinite(time)) continue;
    first = first === null ? time : Math.min(first, time);
    last = last === null ? time : Math.max(last, time);
  }
  return {
    startedAt: first === null ? null : new Date(first).toISOString(),
    completedAt: last === null ? null : new Date(last).toISOString(),
    durationMs: first === null ? null : last - first
  };
}

// Never follows symlinks or returns filesystem errors, which may contain private paths.
async function walk(directory, readdir, visit, result) {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error?.code !== "ENOENT") result.skipped += 1;
    return;
  }
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await walk(path, readdir, visit, result);
    else if (entry.isFile()) await visit(path);
  }
}

function include(record, since) {
  return !since || record.completedAt === null || Date.parse(record.completedAt) >= Date.parse(since);
}

// One entry per API message: a message logged once per content block shares its id, its requestId and identical usage, and streamed
// rows repeat a message with growing usage, so the last row of each message carries its final counts.
function claudeUsage(rows) {
  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  const messages = new Map();
  let anonymous = 0;
  let sessionId = null;
  let agentId = null;
  for (const row of rows) {
    sessionId ??= text(row.sessionId);
    agentId ??= text(row.agentId);
    if (row.type !== "assistant" || !object(row.message)) continue;
    const id = text(row.message.id) ?? text(row.requestId) ?? `anonymous:${anonymous++}`;
    messages.set(id, row.message);
  }
  const models = new Map();
  for (const message of messages.values()) {
    const model = text(message.model);
    if (model !== null) models.set(model, (models.get(model) ?? 0) + 1);
    const usage = message.usage;
    tokens.input += number(usage?.input_tokens);
    tokens.output += number(usage?.output_tokens);
    tokens.cacheRead += number(usage?.cache_read_input_tokens);
    tokens.cacheWrite += number(usage?.cache_creation_input_tokens);
  }
  tokens.total = tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
  return { tokens, model: [...models].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null, messageCount: messages.size, sessionId, agentId };
}

function claudeRecord(rows, meta, file, roleMap) {
  const { tokens, model, sessionId, agentId } = claudeUsage(rows);
  const agentType = text(meta.agentType);
  // Only project explicitly permitted metadata; never access the description field.
  return {
    source: "claude-subagent",
    provider: "claude",
    model,
    agentType,
    role: Object.hasOwn(roleMap, agentType) ? text(roleMap[agentType]) : null,
    // Tuple encoding avoids collisions between different session/agent boundaries.
    runKey: hash(JSON.stringify([
      sessionId ?? basename(dirname(dirname(file))), agentId ?? basename(file, ".jsonl")
    ])),
    ...timing(rows),
    tokens,
    outcome: meta.finished === true ? "completed" : "unknown"
  };
}

/**
 * The JSON object rows of a Claude transcript text (one JSON object per line). A torn or foreign line is never a row; `torn` counts the
 * non-empty lines that did not parse and `lastLineTorn` tells whether the last non-empty line is one of them (a write in progress).
 */
function transcriptRows(fileText) {
  const rows = [];
  let torn = 0;
  let lastLineTorn = false;
  for (const line of String(fileText ?? "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    let row = null;
    try { row = JSON.parse(line); } catch { row = null; }
    if (object(row)) { rows.push(row); lastLineTorn = false; } else { torn += 1; lastLineTorn = true; }
  }
  return { rows, torn, lastLineTorn };
}

// A raw field value as a comparable identity: absent and every JSON value stay distinct.
const identityOf = (value) => (value === undefined ? "<absent>" : JSON.stringify(value));

/**
 * The assistant record(s) of a Claude session transcript whose content holds a tool_use block with exactly this id: the parent message of
 * that tool call. One API message is logged once per content block, so the matching line is the one carrying that block. Returns only
 * allowlisted identity fields (never content): per match the row's sessionId, message.id, message.model (served), requestedModel and
 * version, plus the shape facts a caller needs to fail closed: how many rows parsed, how many have the known record shape (a string
 * `type` and `sessionId`), how many lines were torn, whether the last line is torn, and how many rows mention the id without being a
 * well-formed parent (a renamed or moved field after a Claude Code update).
 * Each match also says whether its requestedModel is present but not a string (`requestedModelMalformed`) and whether another line
 * of the same message.id names a different message.model or requestedModel (`siblingConflict`).
 * Diagnostic facts, metadata only: `assistant` (rows of type assistant), `lastRowAt` (the last row's own `timestamp` as ISO, or null) and,
 * when `sessionId` is given, `sessionIdInRows` (match: a row carries it; mismatch: rows carry other session ids; none: no row carries one).
 */
export function findClaudeToolUseParent(fileText, toolUseId, sessionId) {
  const id = typeof toolUseId === "string" ? toolUseId : "";
  const { rows, torn, lastLineTorn } = transcriptRows(fileText);
  const matches = [];
  const others = [];
  let shaped = 0, assistant = 0, sawSession = false, sessionMatch = false;
  for (const row of rows) {
    if (typeof row.type === "string" && typeof row.sessionId === "string") shaped += 1;
    if (row.type === "assistant") assistant += 1;
    if (typeof row.sessionId === "string") { sawSession = true; if (row.sessionId === sessionId) sessionMatch = true; }
    const content = object(row.message) && Array.isArray(row.message.content) ? row.message.content : null;
    const parent = id && row.type === "assistant" && content?.some((block) => object(block) && block.type === "tool_use" && block.id === id);
    if (parent) {
      matches.push({ sessionId: text(row.sessionId), messageId: text(row.message.id), model: text(row.message.model),
        requestedModel: text(row.requestedModel), version: text(row.version),
        // A requestedModel that is present but not a string is a record shape this reader does not understand (never ignored).
        requestedModelMalformed: Object.hasOwn(row, "requestedModel") && typeof row.requestedModel !== "string",
        // Every line of the same API message must name the same served and requested model as the tool_use line.
        siblingConflict: rows.some((other) => other !== row && other.type === "assistant" && object(other.message) && typeof row.message.id === "string"
          && other.message.id === row.message.id && (identityOf(other.message.model) !== identityOf(row.message.model)
            || identityOf(other.requestedModel) !== identityOf(row.requestedModel))) });
    } else if (row.type !== "user") others.push(row);
  }
  // Only when no parent was found: a user row carries the tool_result of a call (tool_use_id); any other row naming the id is not a
  // parent this reader understands.
  const foreignMentions = id && !matches.length && String(fileText ?? "").includes(id) ? others.filter((row) => JSON.stringify(row).includes(id)).length : 0;
  const stamp = Date.parse(rows.at(-1)?.timestamp);
  return { matches, rows: rows.length, shaped, torn, lastLineTorn, foreignMentions, assistant, lastRowAt: Number.isFinite(stamp) ? new Date(stamp).toISOString() : null,
    sessionIdInRows: sessionMatch ? "match" : sawSession ? "mismatch" : "none" };
}

/**
 * Passive usage of one Claude subagent transcript (its file text), deduplicated by message.id. Returns only numeric counts, the most
 * frequent reported model and the message count, never any content; null when the transcript holds no assistant message.
 */
export function summarizeClaudeTranscript(fileText) {
  const { rows } = transcriptRows(fileText);
  const { tokens, model, messageCount } = claudeUsage(rows);
  if (messageCount === 0) return null;
  const { total, ...counts } = tokens;
  return { tokens: counts, model, messageCount };
}

/** Read local Claude subagent pairs. Returns only allowlisted metrics, never transcript content. */
export async function readClaudeSubagentTelemetry({
  projectsDir = join(homedir(), ".claude", "projects"),
  roleMap = DEFAULT_AGENT_ROLE_MAP,
  since,
  readdir = defaultReaddir,
  readFile = defaultReadFile
} = {}) {
  const result = { records: [], skipped: 0 };
  await walk(projectsDir, readdir, async (file) => {
    if (basename(dirname(file)) !== "subagents" || !/^agent-.+\.jsonl$/.test(basename(file))) return;
    try {
      const meta = parseObject(await readFile(file.replace(/\.jsonl$/, ".meta.json"), "utf8"));
      const rows = parseRows(await readFile(file, "utf8"));
      const record = claudeRecord(rows, meta, file, roleMap);
      if (include(record, since)) result.records.push(record);
    } catch {
      result.skipped += 1;
    }
  }, result);
  return result;
}

function codexTokens(usage) {
  return {
    input: number(usage.input_tokens),
    output: number(usage.output_tokens),
    cacheRead: number(usage.cached_input_tokens),
    cacheWrite: number(usage.cache_write_input_tokens),
    reasoning: number(usage.reasoning_output_tokens),
    total: number(usage.total_tokens)
  };
}

function codexRecord(rows, file) {
  let model = null;
  let originator = null;
  for (const row of rows) {
    if (row.type === "session_meta") originator = text(row.payload?.originator);
    if (row.type === "turn_context") model = text(row.payload?.model);
  }
  const tokens = codexSegments(rows) ?? codexTokens({});
  return {
    source: "codex-rollout", provider: "codex", model, agentType: null, role: null,
    originator, linkedBy: null,
    runKey: hash(basename(file)), ...timing(rows), tokens, outcome: rows.some(row => row.payload?.type === "task_complete") ? "completed" : "unknown"
  };
}

// Cumulative counters sum their completed segments when the total resets; null when no token_count record exists.
function codexSegments(rows) {
  let previous = null;
  let seen = false;
  const tokens = codexTokens({});
  for (const row of rows) {
    if (row.type !== "token_count" && row.payload?.type !== "token_count") continue;
    const usage = row.payload?.info?.total_token_usage;
    if (!object(usage)) continue;
    seen = true;
    const current = codexTokens(usage);
    if (previous && current.total < previous.total) {
      for (const key of Object.keys(tokens)) tokens[key] += previous[key];
    }
    previous = current;
  }
  if (previous) for (const key of Object.keys(tokens)) tokens[key] += previous[key];
  return seen ? tokens : null;
}

/** Numeric usage of one rollout's text. Only lines naming token_count are parsed: conversation content is never read. */
export function summarizeCodexRolloutTokens(fileText) {
  const rows = [];
  for (const line of String(fileText ?? "").split(/\r?\n/)) {
    if (!line.includes("token_count")) continue;
    try { const row = JSON.parse(line); if (object(row)) rows.push(row); } catch { /* skip */ }
  }
  const tokens = codexSegments(rows);
  if (!tokens) return null;
  const { total, ...counts } = tokens;
  return counts;
}

const ROLLOUT_THREAD = /^rollout-.+-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

/**
 * Join rollouts to exact thread ids by the id in the file name, never by time. Returns records (thread id -> numeric tokens and the
 * file's basename as an opaque reference) and the ids that matched more than one file (ambiguous, never guessed). Regular files only.
 */
export async function readCodexRolloutByThreadIds({
  sessionsDir = join(process.env.CODEX_HOME || join(homedir(), ".codex"), "sessions"),
  threadIds,
  readdir = defaultReaddir,
  readFile = defaultReadFile
} = {}) {
  const wanted = new Set([...(threadIds ?? [])].map((id) => String(id).toLowerCase()));
  const result = { records: new Map(), ambiguous: new Set(), skipped: 0 };
  if (wanted.size === 0) return result;
  const files = new Map();
  await walk(sessionsDir, readdir, async (file) => {
    const id = ROLLOUT_THREAD.exec(basename(file))?.[1]?.toLowerCase();
    if (!id || !wanted.has(id)) return;
    files.set(id, [...(files.get(id) ?? []), file]);
  }, result);
  for (const [id, matches] of files) {
    if (matches.length > 1) { result.ambiguous.add(id); continue; }
    try {
      const tokens = summarizeCodexRolloutTokens(await readFile(matches[0], "utf8"));
      if (tokens) result.records.set(id, { tokens, ref: basename(matches[0]) });
    } catch {
      result.skipped += 1;
    }
  }
  return result;
}

/** Read cumulative Codex usage, summing completed counter segments when totals reset. */
export async function readCodexRolloutTelemetry({
  sessionsDir = join(process.env.CODEX_HOME || join(homedir(), ".codex"), "sessions"),
  since,
  readdir = defaultReaddir,
  readFile = defaultReadFile
} = {}) {
  const result = { records: [], skipped: 0 };
  await walk(sessionsDir, readdir, async (file) => {
    if (!/^rollout-.+\.jsonl$/.test(basename(file))) return;
    try {
      const record = codexRecord(parseRows(await readFile(file, "utf8")), file);
      if (include(record, since)) result.records.push(record);
    } catch {
      result.skipped += 1;
    }
  }, result);
  return result;
}

/** Each reader fails soft independently; skipped counts never expose paths or error text. */
export async function readAgentSessionTelemetry(options = {}) {
  const claude = await readClaudeSubagentTelemetry(options);
  const codex = await readCodexRolloutTelemetry(options);
  const { wrapperRoleMap = CODEX_WRAPPER_ROLE_MAP } = options;
  const wrappers = claude.records.filter((record) =>
    Object.hasOwn(wrapperRoleMap, record.agentType) &&
    record.startedAt !== null && record.completedAt !== null);
  let linked = 0;
  let ambiguous = 0;
  for (const record of codex.records) {
    if (record.originator !== "codex_exec" || record.role !== null ||
        record.startedAt === null || record.completedAt === null) continue;
    const roles = new Set(wrappers.filter((wrapper) =>
      Date.parse(record.startedAt) >= Date.parse(wrapper.startedAt) - 5000 &&
      Date.parse(record.completedAt) <= Date.parse(wrapper.completedAt) + 5000)
      .map((wrapper) => text(wrapperRoleMap[wrapper.agentType])));
    if (roles.size > 1) {
      record.linkedBy = "ambiguous";
      ambiguous += 1;
    } else if (roles.size === 1 && !roles.has(null)) {
      record.role = [...roles][0];
      record.linkedBy = "wrapper-window";
      linked += 1;
    }
  }
  return { records: [...claude.records, ...codex.records], skipped: claude.skipped + codex.skipped,
    linked, ambiguous };
}
