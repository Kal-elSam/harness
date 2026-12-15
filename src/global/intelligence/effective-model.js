// Effective launch identity (Model Intelligence slice 1, correction batch L8): the one place that resolves which model a governed
// launch would REALLY run, so the billing policy (billing-policy.js) evaluates the effective identity and configuration, not only the
// requested name. Every governed launch site calls this module; it never decides billing itself and never chooses another model.
//
//   Claude: an alias (sonnet, opus, haiku, ...) can be remapped by ANTHROPIC_DEFAULT_<ALIAS>_MODEL from the launch environment or
//   from the env block of the Claude settings files (user, project, project local). A child also runs background and subagent work
//   on ANTHROPIC_SMALL_FAST_MODEL, the haiku remap and CLAUDE_CODE_SUBAGENT_MODEL when they are set, so those identities are
//   evaluated too. An inherited launch of a new session (kairo continue) resolves ANTHROPIC_MODEL, else the settings `model` by
//   precedence (local, project, user). A native Agent launch that inherits runs the parent conversation model instead: it is read from
//   the exact parent message of the Agent call in the session transcript (agentLaunchBilling, L11), never from settings. Every candidate
//   value is evaluated; one blocked or unknown identity blocks the launch.
//   Codex: the effective model is the explicit one, else the Codex config `model` (project, then user config; skipped when the
//   launch passes --ignore-user-config), else the account catalog default (last good model/list). It is validated against that
//   account catalog and passed explicitly by the caller.
//
// Reads local files and the given environment only; never runs a provider CLI. Synchronous on purpose: launch builders are sync.
import { createHash } from "node:crypto";
import { closeSync, constants as fsConstants, fstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve as resolvePath, sep } from "node:path";
import { billingGateFor, billingStateOf, unknownBillingGate, BILLING_GOVERNED_ADAPTERS } from "./billing-policy.js";
import { findClaudeToolUseParent } from "../observability/agent-session-telemetry.js";
import { harnessHomePaths, resolveHomeDir } from "../paths.js";

// Only the documented alias remaps. An alias without one here (fable included) is evaluated as itself: a variable Claude Code may not
// honor can never turn a blocked alias into an included one.
const ALIAS_REMAP_VARIABLES = Object.freeze({
  sonnet: "ANTHROPIC_DEFAULT_SONNET_MODEL",
  opus: "ANTHROPIC_DEFAULT_OPUS_MODEL",
  haiku: "ANTHROPIC_DEFAULT_HAIKU_MODEL"
});
// Models a Claude child runs besides its main model, whenever they are configured.
const BACKGROUND_VARIABLES = Object.freeze(["ANTHROPIC_SMALL_FAST_MODEL", "CLAUDE_CODE_SUBAGENT_MODEL"]);

const text = (value) => (typeof value === "string" ? value.trim() : "");
const homeOf = (env) => text(env?.HOME) || homedir();

// Bounded, non-blocking read: only a regular file (a link to one included) of at most 1 MiB is read; a FIFO, a directory or an oversized
// file is unreadable (it blocks the resolution, fail closed) and never blocks the caller. A missing file is absent.
const MAX_CONFIG_BYTES = 1024 * 1024;
function readOptional(path, readText) {
  try {
    const info = statSync(path);
    if (!info.isFile()) return { error: Object.assign(new Error(`${path} is not a regular file`), { code: "ENOTREG" }) };
    if (info.size > MAX_CONFIG_BYTES) return { error: Object.assign(new Error(`${path} is too large`), { code: "EFBIG" }) };
    return { text: readText(path) };
  } catch (error) { return error?.code === "ENOENT" || error?.code === "ENOTDIR" ? { text: null } : { error }; }
}

const defaultReadText = (path) => readFileSync(path, "utf8");

/**
 * The Claude Code managed (enterprise) settings file of a platform, the documented location, or null. Managed settings take precedence
 * over every other settings source.
 */
export function managedSettingsPathFor(platform = process.platform) {
  if (platform === "darwin") return "/Library/Application Support/ClaudeCode/managed-settings.json";
  if (platform === "linux") return "/etc/claude-code/managed-settings.json";
  if (platform === "win32") return "C:\\ProgramData\\ClaudeCode\\managed-settings.json";
  return null;
}

/**
 * Claude settings sources in precedence order, lowest first: user, project, project local, the --settings value of an argv Kairo builds
 * (`settingsFlag`: a file path or inline JSON; Kairo builds none today), managed settings (`managedSettingsPath`: undefined is the
 * platform default, null skips it, a path is a test seam). A host session started by the user with --settings cannot be seen here.
 */
function claudeSettings({ env, cwd, readText, managedSettingsPath, settingsFlag }) {
  const userDir = text(env?.CLAUDE_CONFIG_DIR) || join(homeOf(env), ".claude");
  const flag = text(settingsFlag);
  const managed = managedSettingsPath === undefined ? managedSettingsPathFor() : managedSettingsPath;
  const sources = [join(userDir, "settings.json"), ...(cwd ? [join(cwd, ".claude", "settings.json"), join(cwd, ".claude", "settings.local.json")] : []),
    ...(flag ? [flag.startsWith("{") ? { inline: flag, path: "--settings (inline)" } : (cwd ? resolvePath(cwd, flag) : resolvePath(flag))] : []),
    ...(managed ? [managed] : [])];
  const files = [];
  for (const source of sources) {
    const path = typeof source === "string" ? source : source.path;
    const read = typeof source === "string" ? readOptional(path, readText) : { text: source.inline };
    if (read.error) return { files, unreadable: path };
    if (read.text === null) continue;
    let value;
    try { value = JSON.parse(read.text); } catch { return { files, unreadable: path }; }
    if (!value || typeof value !== "object" || Array.isArray(value)) return { files, unreadable: path };
    files.push({ path, model: text(value.model) || null, env: value.env && typeof value.env === "object" ? value.env : {} });
  }
  return { files, unreadable: null };
}

/** Every distinct value a variable takes across the launch environment and the settings env blocks, with where it came from. */
function valuesOf(name, env, files) {
  const values = [];
  const add = (value, via) => { const v = text(value); if (v && !values.some((entry) => entry.value === v)) values.push({ value: v, via }); };
  add(env?.[name], `${name} (launch environment)`);
  for (const file of files) add(file.env?.[name], `${name} (${file.path})`);
  return values;
}

/**
 * The Claude identities a launch would run.
 * @param {{model?: string|null, inherit?: boolean, env?: object, cwd?: string|null, readText?: Function}} input
 *   inherit: the launch passes no model and runs the session model (kairo continue, a model-less native agent).
 * @returns {{requested: string|null, identities: Array<{modelId: string, requested: string, via: string|null, role: string}>,
 *   unresolved: {reason: string, via: string|null}|null}}
 */
export function resolveClaudeIdentities({ model = null, inherit = false, env = process.env, cwd = null, readText = defaultReadText, managedSettingsPath, settingsFlag } = {}) {
  const settings = claudeSettings({ env, cwd, readText, managedSettingsPath, settingsFlag });
  if (settings.unreadable) return { requested: text(model) || null, identities: [], unresolved: { reason: "claude_settings_unreadable", via: settings.unreadable } };
  const { files } = settings;
  let primary = text(model) ? [{ value: text(model), via: null }] : [];
  if (!primary.length && inherit) {
    primary = valuesOf("ANTHROPIC_MODEL", env, files);
    if (!primary.length) {
      const fromSettings = [...files].reverse().find((file) => file.model);
      if (fromSettings) primary = [{ value: fromSettings.model, via: `model (${fromSettings.path})` }];
    }
  }
  if (!primary.length) return { requested: null, identities: [], unresolved: { reason: "model_unspecified", via: null } };
  const identities = [];
  const expand = (value, via, role) => {
    const remaps = Object.hasOwn(ALIAS_REMAP_VARIABLES, value.toLowerCase()) ? valuesOf(ALIAS_REMAP_VARIABLES[value.toLowerCase()], env, files) : [];
    if (!remaps.length) identities.push({ modelId: value, requested: value, via, role });
    for (const remap of remaps) identities.push({ modelId: remap.value, requested: value, via: remap.via, role });
  };
  for (const entry of primary) expand(entry.value, entry.via, "primary");
  // `inherit` is not a model: CLAUDE_CODE_SUBAGENT_MODEL=inherit means subagents run the parent model, which the caller resolves.
  for (const name of BACKGROUND_VARIABLES) for (const entry of valuesOf(name, env, files)) if (entry.value.toLowerCase() !== "inherit") expand(entry.value, entry.via, "background");
  // The haiku remap is what Claude Code runs its background work on when it is set, even for a sonnet or opus session.
  for (const entry of valuesOf(ALIAS_REMAP_VARIABLES.haiku, env, files)) {
    if (!identities.some((identity) => identity.modelId === entry.value)) identities.push({ modelId: entry.value, requested: "haiku", via: entry.via, role: "background" });
  }
  return { requested: primary[0].value, identities, unresolved: null };
}

function describedGate(gate, identity) {
  const remapped = identity.via && identity.modelId !== identity.requested;
  const prefix = remapped ? `${identity.requested} resolves to ${identity.modelId} through ${identity.via}: `
    : identity.via && identity.role === "background" ? `${identity.via} = ${identity.modelId}: ` : identity.via ? `${identity.requested} (from ${identity.via}): ` : "";
  return Object.freeze({ ...gate, requested: identity.requested, effectiveModel: identity.modelId, via: identity.via, message: `${prefix}${gate.message}` });
}

/**
 * The billing refusal of a Claude launch over every identity it would run, or null when all are included.
 * @returns {object|null} a billing-policy gate plus `requested`, `effectiveModel` and `via`.
 */
export function claudeLaunchBillingGate(input = {}) {
  const resolved = resolveClaudeIdentities(input);
  if (resolved.unresolved) {
    const gate = resolved.unresolved.reason === "model_unspecified"
      ? billingGateFor({ adapterId: "claude", modelId: null })
      : unknownBillingGate(resolved.requested, resolved.unresolved.reason);
    return Object.freeze({ ...gate, requested: resolved.requested, effectiveModel: null, via: resolved.unresolved.via,
      message: resolved.unresolved.via ? `${gate.message} (${resolved.unresolved.via})` : gate.message });
  }
  for (const identity of resolved.identities) {
    const gate = billingGateFor({ adapterId: "claude", modelId: identity.modelId });
    if (gate) return describedGate(gate, identity);
  }
  return null;
}

/** Top-level `model = "..."` of a Codex config.toml (before any table header), or null. */
function codexConfigModel(path, readText) {
  const read = readOptional(path, readText);
  if (read.error || read.text === null) return { model: null, unreadable: Boolean(read.error) };
  for (const line of read.text.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) break;
    const match = /^\s*model\s*=\s*(?:"([^"]*)"|'([^']*)')\s*(?:#.*)?$/.exec(line);
    if (match) return { model: text(match[1] ?? match[2]) || null, unreadable: false };
  }
  return { model: null, unreadable: false };
}

/**
 * The last good Codex account catalog (model/list) Kairo keeps, or null when it cannot be read. The Kairo home is HARNESS_HOME (the launch
 * environment's, else this process's), else the launch environment's HOME: the same home resolveHomeDir gives when the launch environment
 * is this process's own.
 */
function codexCatalog({ env, readText }) {
  const kairoHome = text(env?.HARNESS_HOME) || text(process.env.HARNESS_HOME) || homeOf(env);
  const read = readOptional(harnessHomePaths(resolveHomeDir({ HARNESS_HOME: kairoHome })).codexModelsLastGoodPath, readText);
  if (read.error || read.text === null) return null;
  try {
    const value = JSON.parse(read.text);
    return Array.isArray(value?.models) ? value.models.filter((row) => row && typeof row.id === "string") : null;
  } catch { return null; }
}

/**
 * The Codex model a launch would run.
 * @param {{model?: string|null, env?: object, cwd?: string|null, ignoreUserConfig?: boolean, readText?: Function}} input
 * @returns {{modelId: string|null, source: string}} source: explicit, codex_project_config, codex_config, account_catalog_default or unresolved.
 */
export function resolveCodexModel({ model = null, env = process.env, cwd = null, ignoreUserConfig = false, readText = defaultReadText } = {}) {
  if (text(model)) return { modelId: text(model), source: "explicit" };
  if (!ignoreUserConfig) {
    const project = cwd ? codexConfigModel(join(cwd, ".codex", "config.toml"), readText) : { model: null };
    if (project.model) return { modelId: project.model, source: "codex_project_config" };
    const codexHome = text(env?.CODEX_HOME) || join(homeOf(env), ".codex");
    const user = codexConfigModel(join(codexHome, "config.toml"), readText);
    if (user.model) return { modelId: user.model, source: "codex_config" };
    if (project.unreadable || user.unreadable) return { modelId: null, source: "unresolved" };
  }
  const fallback = codexCatalog({ env, readText })?.find((row) => row.isDefault === true && row.hidden !== true);
  return fallback ? { modelId: fallback.id, source: "account_catalog_default" } : { modelId: null, source: "unresolved" };
}

/**
 * The Codex model to pass explicitly and its billing refusal (null when the account catalog lists it as visible).
 * @returns {{model: string|null, source: string, gate: object|null}}
 */
export function codexLaunchBilling(input = {}) {
  const resolved = resolveCodexModel(input);
  if (!resolved.modelId) return { model: null, source: resolved.source, gate: unknownBillingGate(null, "codex_model_unresolved") };
  const catalog = codexCatalog({ env: input.env ?? process.env, readText: input.readText ?? defaultReadText });
  if (!catalog) return { model: resolved.modelId, source: resolved.source, gate: unknownBillingGate(resolved.modelId, "codex_catalog_unavailable") };
  const rows = catalog.filter((row) => row.id === resolved.modelId);
  const gate = billingGateFor({ adapterId: "codex", modelId: resolved.modelId, listed: rows.length > 0, hidden: rows.some((row) => row.hidden === true) });
  return { model: resolved.modelId, source: resolved.source, gate };
}

/**
 * One entry for every governed launch site: the model to pass explicitly and the billing refusal, if any. Providers the policy does
 * not govern (BILLING_GOVERNED_ADAPTERS) are returned unchanged with no gate.
 * @param {{provider: string, model?: string|null, inherit?: boolean, env?: object, cwd?: string|null, ignoreUserConfig?: boolean}} input
 * @returns {{provider: string, model: string|null, gate: object|null}}
 */
export function effectiveLaunchBilling({ provider, ...input } = {}) {
  const id = text(provider).toLowerCase();
  if (id === "codex") {
    const codex = codexLaunchBilling(input);
    return { provider: id, model: codex.model, gate: codex.gate };
  }
  // The model to pass is the requested value the identity resolution settled on (explicit, or the inherited session model).
  if (id === "claude") return { provider: id, model: resolveClaudeIdentities(input).requested, gate: claudeLaunchBillingGate(input) };
  if (!BILLING_GOVERNED_ADAPTERS.has(id) && id) return { provider: text(provider), model: input.model ?? null, gate: null };
  return { provider: id, model: input.model ?? null, gate: billingGateFor({ adapterId: id, modelId: input.model ?? null }) };
}

// ---- Native agents (kairo team check-agent, called by the kairo-router hook before every Agent launch) ----------------------------

// Claude Code's own helper agents: without an explicit or definition model they run their built-in model, which Kairo does not choose.
const HOST_HELPER_AGENTS = new Set(["claude-code-guide", "statusline-setup"]);

function frontmatter(textValue) {
  return /^---\r?\n([\s\S]*?)\r?\n---/.exec(textValue)?.[1] ?? null;
}

function scalar(front, key) {
  const raw = new RegExp(`^${key}:[ \\t]*(.*)$`, "m").exec(front ?? "")?.[1]?.trim();
  if (!raw) return null;
  const quoted = /^(['"])(.*?)\1/.exec(raw);
  return text(quoted ? quoted[2] : raw.replace(/\s+#.*$/, "")) || null;
}

const MODEL_VALUE = /^[A-Za-z0-9][A-Za-z0-9._:\/\[\]-]*$/;
const unquote = (value) => { const quoted = /^(['"])(.*)\1$/.exec(value); return quoted ? quoted[2].trim() : value; };

/**
 * The `model` field of an agent frontmatter: absent, a value, or unparseable. A value may sit on the key line (plain or quoted), on the
 * indented lines after an empty key (a plain or quoted multi-line scalar) or in a block scalar (`|`, `>`, with modifiers). An empty
 * field, YAML null, a flow collection, an anchor, an alias, a tag, a repeated key or a value that is not one model id is unparseable:
 * never read as inherited.
 * @returns {{present: false} | {present: true, value: string|null}}
 */
export function frontmatterModelField(front) {
  const lines = String(front ?? "").split(/\r?\n/);
  const at = lines.map((line, index) => (/^model[ \t]*:/.test(line) ? index : -1)).filter((index) => index >= 0);
  if (!at.length) return { present: false };
  if (at.length > 1) return { present: true, value: null };
  let inline = lines[at[0]].replace(/^model[ \t]*:/, "").trim();
  const continuation = [];
  for (let index = at[0] + 1; index < lines.length && (/^[ \t]+\S/.test(lines[index]) || lines[index].trim() === ""); index += 1) {
    if (lines[index].trim()) continuation.push(lines[index].trim());
  }
  if (/^["']/.test(inline)) inline = unquote(inline.replace(/\s+#.*$/, ""));
  else if (/^[|>][-+0-9]*(\s+#.*)?$/.test(inline)) inline = continuation.length === 1 ? continuation[0] : "";
  else if (inline === "" || /^#/.test(inline)) inline = continuation.length ? unquote(continuation.join(" ")) : "";
  else inline = inline.replace(/\s+#.*$/, "").trim();
  if (!inline || /^(null|~)$/i.test(inline) || /^[[{&*!|>]/.test(inline) || !MODEL_VALUE.test(inline)) return { present: true, value: null };
  return { present: true, value: inline };
}

/** The agent definition the host would load: project before user, by file name, else by frontmatter name. */
function findAgentDefinition({ agent, projectRoot, userHome, readText, listDir }) {
  const dirs = [projectRoot ? join(projectRoot, ".claude", "agents") : null, userHome ? join(userHome, ".claude", "agents") : null].filter(Boolean);
  for (const dir of dirs) {
    const read = readOptional(join(dir, `${agent}.md`), readText);
    if (read.text !== null && read.text !== undefined) return read.text;
  }
  for (const dir of dirs) {
    let files = [];
    try { files = listDir(dir).filter((file) => file.endsWith(".md")); } catch { continue; }
    for (const file of files) {
      const read = readOptional(join(dir, file), readText);
      if (typeof read.text === "string" && scalar(frontmatter(read.text), "name") === agent) return read.text;
    }
  }
  return null;
}

// ---- Inherited model: the exact parent message of the Agent call in the session transcript (Slice 1 continuation, L11) ------------

/**
 * Every billing reason that says the parent conversation model of an inherited launch could not be identified (M2 S4). The parent message of an Agent call is not yet in the
 * transcript when the hook asks (Claude Code writes the row after PreToolUse starts: the real file holds it a moment later), so a launch whose model the SEAT decides must not
 * depend on it. check-agent reads these reasons to tell "the parent is unknown" apart from "the model is blocked".
 */
export const PARENT_UNIDENTIFIED_REASONS = Object.freeze(new Set(["inherited_parent_unspecified", "parent_transcript_unreadable", "parent_transcript_outside_projects",
  "parent_transcript_format_unknown", "parent_transcript_partial", "parent_message_absent", "parent_session_mismatch", "parent_transcript_contradictory"]));

/** Default tail window of a transcript read: the parent message of a launch being decided is among the last lines written. */
export const MAX_TRANSCRIPT_TAIL_BYTES = 8 * 1024 * 1024;

/**
 * The tail of a session transcript, only when it is a regular file inside the Claude projects directory (CLAUDE_CONFIG_DIR, else
 * <home>/.claude, then `projects`), compared after resolving links. At most `maxBytes` from the end are read; a cut first line is
 * dropped. A FIFO or a directory is never opened.
 * @returns {{text: string, bytes: number, mtimeMs: number, tailTruncated: boolean} | {reason: string, bytes?: number, mtimeMs?: number}} the file size
 *   and mtime (and whether the window cut the head) are the diagnostic facts of the one read; a failed open still reports the stat it had.
 */
function readTranscriptTail(path, { env, userHome, maxBytes }) {
  const raw = text(path);
  if (!raw || !isAbsolute(raw)) return { reason: "parent_transcript_outside_projects" };
  const configDir = text(env?.CLAUDE_CONFIG_DIR) || join(userHome || homeOf(env), ".claude");
  let real, projects;
  try { real = realpathSync(raw); } catch { return { reason: "parent_transcript_unreadable" }; }
  try { projects = realpathSync(join(configDir, "projects")); } catch { return { reason: "parent_transcript_outside_projects" }; }
  if (!real.startsWith(projects + sep)) return { reason: "parent_transcript_outside_projects" };
  let info;
  try { info = statSync(real); } catch { return { reason: "parent_transcript_unreadable" }; }
  if (!info.isFile()) return { reason: "parent_transcript_outside_projects" };
  let fd;
  try {
    fd = openSync(real, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
    if (!fstatSync(fd).isFile()) return { reason: "parent_transcript_outside_projects" };
    const opened = fstatSync(fd);
    const size = opened.size;
    const start = Math.max(0, size - maxBytes);
    const buffer = Buffer.alloc(size - start);
    let read = 0;
    while (read < buffer.length) {
      const n = readSync(fd, buffer, read, buffer.length - read, start + read);
      if (n === 0) break;
      read += n;
    }
    let body = buffer.subarray(0, read).toString("utf8");
    if (start > 0) body = body.slice(body.indexOf("\n") + 1);
    return { text: body, bytes: size, mtimeMs: opened.mtimeMs, tailTruncated: start > 0 };
  } catch { return { reason: "parent_transcript_unreadable", bytes: info.size, mtimeMs: info.mtimeMs }; }
  finally { if (fd !== undefined) try { closeSync(fd); } catch { /* already closed */ } }
}

/**
 * Metadata-only facts of one failed parent lookup, so a write-timing race can be told apart from a wrong path or session: sizes, counts,
 * flags, the last row's own timestamp, a session-id comparison and a short digest of the tool_use id. Never content, a path or an id. A fact
 * the read never observed (an unreadable file) is null.
 */
function parentDiagnostic(toolUseId, read, found) {
  const seen = (value) => (found ? value : null);
  return Object.freeze({ bytes: read.bytes ?? null, mtimeMs: read.mtimeMs ?? null, tailTruncated: seen(read.tailTruncated), parsed: seen(found?.rows), shaped: seen(found?.shaped),
    assistant: seen(found?.assistant), torn: seen(found?.torn), lastLineTorn: seen(found?.lastLineTorn), lastRowAt: seen(found?.lastRowAt), sessionIdInRows: seen(found?.sessionIdInRows),
    toolUseIdRef: createHash("sha256").update(toolUseId).digest("hex").slice(0, 8), idMentionedElsewhere: seen(read.text?.includes(toolUseId) ?? false), checkedAt: new Date().toISOString() });
}

/**
 * The parent message of an Agent call: the assistant record whose content holds a tool_use block with exactly `toolUseId`, in the
 * transcript of session `sessionId`. Never the last message.model: the exact parent decides. Any doubt is a reason, never a guess.
 * @param {{sessionId?: string, transcriptPath?: string, toolUseId?: string}|null} parent
 * @returns {{served: string|null, requestedModel: string|null, messageId: string, sessionId: string, version: string|null} | {reason: string, diagnostic?: object}}
 *   `diagnostic` (parentDiagnostic) accompanies parent_message_absent, parent_transcript_partial, parent_transcript_format_unknown and parent_transcript_unreadable.
 */
export function resolveParentMessage(parent, { env = process.env, userHome = null, maxBytes = MAX_TRANSCRIPT_TAIL_BYTES } = {}) {
  const sessionId = text(parent?.sessionId), toolUseId = text(parent?.toolUseId), transcriptPath = text(parent?.transcriptPath);
  if (!sessionId || !toolUseId || !transcriptPath) return { reason: "inherited_parent_unspecified" };
  const read = readTranscriptTail(transcriptPath, { env, userHome, maxBytes });
  if (read.reason) return read.reason === "parent_transcript_unreadable" ? { reason: read.reason, diagnostic: parentDiagnostic(toolUseId, read, null) } : { reason: read.reason };
  const found = findClaudeToolUseParent(read.text, toolUseId, sessionId);
  if (!found.matches.length) {
    const diagnostic = parentDiagnostic(toolUseId, read, found);
    if (found.lastLineTorn) return { reason: "parent_transcript_partial", diagnostic };
    if (found.foreignMentions > 0 || (found.rows > 0 && found.shaped === 0)) return { reason: "parent_transcript_format_unknown", diagnostic };
    return { reason: "parent_message_absent", diagnostic };
  }
  const distinct = new Set(found.matches.map((match) => JSON.stringify([match.sessionId, match.messageId, match.model, match.requestedModel])));
  if (distinct.size > 1) return { reason: "parent_transcript_contradictory" };
  if (found.matches.some((match) => match.siblingConflict)) return { reason: "parent_transcript_contradictory" };
  const [match] = found.matches;
  // A present requestedModel that is not a string blocks like a non-string message.model; an absent one leaves the served model alone.
  if (!text(match.sessionId) || !text(match.messageId) || !text(match.model) || match.requestedModelMalformed) return { reason: "parent_transcript_format_unknown" };
  if (match.sessionId !== sessionId) return { reason: "parent_session_mismatch" };
  return { served: text(match.model), requestedModel: text(match.requestedModel) || null, messageId: match.messageId, sessionId: match.sessionId, version: text(match.version) || null };
}

/**
 * The model a native subagent runs, by Claude Code's own precedence (verified in the Claude Code 2.1.332 subagent model resolver, which
 * labels the sources tool, frontmatter, env and inherit): the invocation model, else the definition model, else CLAUDE_CODE_SUBAGENT_MODEL,
 * else the parent conversation model. `inherit` in the invocation or the definition means the parent model. With
 * CLAUDE_CODE_SUBAGENT_MODEL_FORCE set, the invocation model is ignored (unless it is `inherit`) and the definition model is kept only
 * when CLAUDE_CODE_SUBAGENT_MODEL is not set.
 * @returns {{source: "explicit"|"agent_definition"|"subagent_model_env"|"inherited", value: string|null}}
 */
function subagentModelSource({ explicit, own, envModels, forced }) {
  const isInherit = (value) => typeof value === "string" && value.toLowerCase() === "inherit";
  let tool = explicit, definition = own;
  if (forced) { tool = isInherit(tool) ? tool : null; definition = envModels.length ? null : definition; }
  if (tool) return isInherit(tool) ? { source: "inherited", value: null } : { source: "explicit", value: tool };
  if (definition) return isInherit(definition) ? { source: "inherited", value: null } : { source: "agent_definition", value: definition };
  if (envModels.length) return { source: "subagent_model_env", value: envModels[0].value };
  return { source: "inherited", value: null };
}

/**
 * Billing of a native Agent launch: the Claude model the subagent process runs, resolved with Claude Code's precedence (see
 * subagentModelSource), and, for a codex-backed definition, the Codex model of its `codex exec` line. An explicit model is always
 * evaluated, even when the force variable would ignore it (an explicit selection is no billing authorization, L8). An inherited launch
 * reads the exact parent message of the Agent call (`parent`: the session id, its transcript path and the tool_use id); the served model
 * and, when it differs (a temporary fallback), the requested model of that message are both evaluated. Settings and ANTHROPIC_MODEL never
 * stand in for the parent message: a personal /model switch changes the parent message, not those files.
 * @param {{agent: string, model?: string|null, projectRoot?: string|null, userHome?: string|null, env?: object, readText?: Function,
 *   listDir?: Function, parent?: {sessionId?: string, transcriptPath?: string, toolUseId?: string}|null, maxTranscriptBytes?: number}} input
 * @returns {{gate: object|null, model: {requested: string|null, resolved: string|null, served: string|null, effective: string|null,
 *   source: string, parent?: object}|null}}
 */
export function agentLaunchBilling({ agent, model = null, projectRoot = null, userHome = null, env = process.env, readText = defaultReadText, listDir, managedSettingsPath,
  parent = null, maxTranscriptBytes = MAX_TRANSCRIPT_TAIL_BYTES } = {}) {
  // An empty name is the host's default general-purpose agent: no definition, the explicit model or the inherited session model.
  const name = text(agent);
  const definition = name ? findAgentDefinition({ agent: name, projectRoot, userHome, readText, listDir: listDir ?? ((dir) => readdirSync(dir)) }) : null;
  const field = frontmatterModelField(frontmatter(definition ?? ""));
  const explicit = text(model) || null;
  if (!explicit && field.present && field.value === null) {
    return { gate: unknownBillingGate(null, "agent_model_unparseable"), model: { requested: null, resolved: null, served: null, effective: null, source: "agent_definition" } };
  }
  const own = field.present ? field.value : null;
  const isInherit = (value) => typeof value === "string" && value.toLowerCase() === "inherit";
  // A Claude Code helper agent with no explicit or definition model runs its own built-in model; it never inherits the session model.
  if (!explicit && !own && HOST_HELPER_AGENTS.has(name)) return { gate: null, model: null };
  const claudeEnv = userHome ? { ...env, HOME: userHome } : env;
  const settings = claudeSettings({ env: claudeEnv, cwd: projectRoot, readText, managedSettingsPath });
  if (settings.unreadable) {
    const gate = unknownBillingGate(explicit, "claude_settings_unreadable");
    return { gate: Object.freeze({ ...gate, message: `${gate.message} (${settings.unreadable})` }), model: { requested: explicit ?? own, resolved: null, served: null, effective: null, source: "settings" } };
  }
  const envModels = valuesOf("CLAUDE_CODE_SUBAGENT_MODEL", claudeEnv, settings.files).filter((entry) => !isInherit(entry.value));
  const forced = valuesOf("CLAUDE_CODE_SUBAGENT_MODEL_FORCE", claudeEnv, settings.files).length > 0;
  const resolution = subagentModelSource({ explicit, own, envModels, forced });
  const requested = explicit ?? (own && !isInherit(own) ? own : null);
  const claudeGate = (value) => claudeLaunchBillingGate({ model: value, env: claudeEnv, cwd: projectRoot, managedSettingsPath });
  const report = (gate, extra) => ({ gate, model: { requested, resolved: resolution.value, served: null, effective: gate?.effectiveModel ?? resolution.value, source: resolution.source, ...extra } });
  // The explicit model is always evaluated; then the model the precedence settles on.
  if (explicit && !isInherit(explicit) && explicit !== resolution.value) {
    const gate = claudeGate(explicit);
    if (gate) return report(gate);
  }
  if (resolution.source !== "inherited") {
    const gate = claudeGate(resolution.value);
    if (gate) return report(gate);
  } else {
    const found = resolveParentMessage(parent, { env: claudeEnv, userHome, maxBytes: maxTranscriptBytes });
    if (found.reason) {
      const gate = unknownBillingGate(null, found.reason);
      return report(found.diagnostic ? Object.freeze({ ...gate, diagnostic: found.diagnostic }) : gate, { resolved: null });
    }
    const audit = { parent: { messageId: found.messageId, sessionId: found.sessionId, version: found.version, servedModel: found.served, requestedModel: found.requestedModel } };
    const resolved = found.requestedModel ?? found.served;
    // Served first: it is what the parent message really ran on. A differing requested model (a temporary fallback) is evaluated too.
    for (const value of [found.served, ...(found.requestedModel && found.requestedModel !== found.served ? [found.requestedModel] : [])]) {
      const gate = claudeGate(value);
      if (gate) return report(gate, { resolved, served: found.served, effective: gate.effectiveModel ?? value, ...audit });
    }
  }
  // A hand-built codex-backed agent runs `codex exec` itself: that Codex launch is governed as well.
  const joined = String(definition ?? "").replace(/\\\r?\n[ \t]*/g, " ");
  if (/\bcodex\s+exec\b/.test(joined)) {
    const codexModel = /codex\s+exec\b[^\n]*?(?:^|\s)(?:-m|--model)[ \t=]+["'`]?([^\s"'`]+)/m.exec(joined)?.[1] ?? null;
    const codex = codexLaunchBilling({ model: codexModel, env: claudeEnv, cwd: projectRoot });
    if (codex.gate) return { gate: codex.gate, model: { requested: codexModel, resolved: codex.model, served: null, effective: codex.model, source: "agent_definition_codex_exec" } };
  }
  return { gate: null, model: null };
}

