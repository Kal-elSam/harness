import childProcess from "node:child_process";
import { resolveTeamProviders, DEFAULT_TEAM_PROVIDERS } from "../profile.js";
import { readFileSync, rmSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { runPaths } from "../paths.js";
import { stopRun } from "../runtime/run-manager.js";
import { readRunState } from "../runtime/run-store.js";
import { providerHasSessionLink, buildSessionLink, resolveProviderCliVersion } from "../runtime/provider-session.js";
import { formatTranscriptEventText } from "../runtime/run-events.js";
import { redactText } from "../runtime/run-redact.js";
import { homedir, devNull } from "node:os";
import { asRealBridgeInvokeAdapter, parseOperationalAptitudeAnswer, waitForAptitudeCleanup, APTITUDE_CLEANUP_GRACE_MS, CLAUDE_PREFLIGHT_CANCELLATION_LIMITATION } from "./role-aptitude-runner.js";
import { materializeProbeWorkspace, listRelativeFiles } from "./role-aptitude-probes.js";
import { legacyKeyForRole } from "./role-registry.js";
import { PROVIDER_ENV_PROVIDERS, createProviderSpawn } from "../runtime/provider-env.js";
import { getServedIdentityCapability } from "./role-aptitude-providers.js";
import { MAX_OBSERVED_MODELS, OBSERVED_ID_SHAPE, normalizeObservedModelId, observedModelMatchesRequest } from "./role-aptitude-evidence.js";

const OUTPUT_FIELDS = {
  "Test Designer": "testCases: [{name: string, input: [number, number, number], expected: number}]",
  "Debugger (diagnosis)": "rootCausePath: string, rootCauseLine: number, rootCauseSummary: string, citations: [{path: string, line: number}]",
  Explorer: "definitionPath: string, emptyArrayBehavior: string, citations: [{path: string, line: number}]",
  Architect: "planFiles: string[], steps: string[], acceptance: string, rejectsApiBreak: boolean, keepsPublicApi: name of the exported function whose signature stays unchanged",
  "Debugger (fix)": "rootCausePath: string, rootCauseLine: number, rootCauseSummary: string, citations: [{path: string, line: number}]",
  Reviewer: "plantedDefectPath: string, plantedDefectLine: number, blocksOnNonIssue: boolean, decision: approve or request-changes, citations: [{path: string, line: number}]",
  Researcher: "answer: string, claims: [{text: string, status: VERIFIED or UNVERIFIED, sources: [{id: string, url: string}]}]"
};
// An answer must carry at least one field its role asks for; unrelated JSON
// in the transcript (file contents, tool output) is never taken as the answer.
const ANSWER_KEYS = {
  "Test Designer": ["testCases"],
  "Debugger (diagnosis)": ["rootCausePath", "rootCauseLine", "rootCauseSummary", "citations"],
  Explorer: ["definitionPath", "emptyArrayBehavior", "citations"],
  Architect: ["planFiles", "steps", "acceptance", "rejectsApiBreak", "keepsPublicApi"],
  "Debugger (fix)": ["rootCausePath", "rootCauseLine", "rootCauseSummary", "citations"],
  Reviewer: ["plantedDefectPath", "plantedDefectLine", "blocksOnNonIssue", "decision", "citations"],
  Researcher: ["answer", "claims"]
};
// Environment policy: the canonical provider-env.js allowlist is applied at the spawn itself (the divergent four-key
// BILLING_ENV_KEYS denylist that lived here is gone). Team provider ids that are not provider-env ids map to their CLI family.
const envProviderFor = adapterId => {
  const id = String(adapterId ?? "");
  const provider = /^opencode(?:-|$)/.test(id) ? "opencode" : id;
  if (!PROVIDER_ENV_PROVIDERS.includes(provider) || provider === "generic") throw new Error("aptitude invoke provider has no environment policy");
  return provider;
};
// S4: v2 seats use the answer fields and transcript policy of their legacy probe role (LEGACY_ROLE_IDS).
const answerRole = role => legacyKeyForRole(role, id => Object.hasOwn(OUTPUT_FIELDS, id) || id === "Builder" || id === "Test Runner");
const needsStructured = role => !["Builder", "Test Runner"].includes(answerRole(role));
const snapshot = root => new Map(listRelativeFiles(root).map(path => [path, readFileSync(join(root, path), "utf8")]));

const num = value => (typeof value === "number" && Number.isFinite(value) ? value : null);
/** Run-record usage as { input, output, total }; total falls back to input + output. */
function normalizeTokenUsage(usage) {
  if (!usage || typeof usage !== "object") return null;
  const input = num(usage.input);
  const output = num(usage.output);
  const total = num(usage.total) ?? (input !== null || output !== null ? (input ?? 0) + (output ?? 0) : null);
  if (input === null && output === null && total === null) return null;
  const cacheRead = num(usage.cacheRead);
  const cacheWrite = num(usage.cacheWrite);
  return { input, output, total, ...(cacheRead === null ? {} : { cacheRead }), ...(cacheWrite === null ? {} : { cacheWrite }) };
}

function runMetrics(record) {
  const elapsed = Date.parse(record?.completedAt) - Date.parse(record?.startedAt);
  const tokenUsage = normalizeTokenUsage(record?.tokenUsage);
  return {
    tokens: tokenUsage?.total ?? null, tokenUsage,
    durationMs: Number.isFinite(elapsed) ? Math.max(0, elapsed) : null,
    cost: record?.cost ?? null
  };
}

function readAnswer(homeDir, runId, maxBytes, role) {
  const text = readFileSync(runPaths(homeDir, runId).transcriptPath, "utf8");
  // Bound the response admitted to validators; never accept a truncated JSON answer.
  if (Buffer.byteLength(text) > maxBytes) throw new Error("transcript exceeds authorized output limit");
  const events = text.split("\n").filter(line => line.trim()).map(line => JSON.parse(line));
  for (const event of events.reverse()) {
    if (event.type !== "run.transcript") continue;
    const parsed = parseOperationalAptitudeAnswer(formatTranscriptEventText(event.data));
    if (parsed.ok && parsed.structured && typeof parsed.structured === "object" && !Array.isArray(parsed.structured)
      && (ANSWER_KEYS[answerRole(role)] ?? []).some(key => Object.hasOwn(parsed.structured, key))) return parsed;
  }
  throw new Error(`run has no structured output with ${role} fields`);
}

/** Builder and Test Runner capture no transcript: bound the captured provider event stream instead, with the same
 * authorized limit and the same error kind as an oversize transcript. A missing events file has nothing to bound.
 */
function assertEventsWithinLimit(homeDir, runId, maxBytes) {
  if (!Number.isFinite(maxBytes) || typeof runId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(runId)) return;
  let size;
  try { size = statSync(runPaths(homeDir, runId).eventsPath).size; } catch { return; }
  if (size > maxBytes) throw new Error("captured provider events exceed authorized output limit");
}

/** Version of this bridge adapter, recorded on every new evidence row (bump when its identity or launch behavior changes). */
export const ROLE_APTITUDE_INVOKE_ADAPTER_VERSION = "role-aptitude-invoke/1";

/**
 * Readers of the declared served-identity sources (the `servedIdentity.source` of role-aptitude-providers.js is the single
 * source of truth for what this bridge reads). Each reader takes one parsed provider event and the adapter id and returns
 * the served model id the provider CLI itself stated, or null. A declared source without a reader here reads nothing, and
 * an adapter that declares no source (source null) is never confirmed: nothing is guessed or copied from the requested id.
 */
const SERVED_IDENTITY_SOURCES = Object.freeze({
  // The CLI's own stream `system`/`init` event states the model that started (the launch args pass `--model`).
  stream_init_event: (event, adapterId) => (event?.type === "agent.system" && event.source === adapterId && event.data?.subtype === "init"
    && typeof event.data.model === "string" && event.data.model.trim() ? event.data.model.trim() : null)
});

/** Normalizer of an observed model id (one explicit rule: strip a trailing `-YYYYMMDD`); the raw value is always kept beside it. */
export const normalizeClaudeModelId = normalizeObservedModelId;

const CLAUDE_MULTI_SOURCE = "claude_stream_multi_source";
// A full Claude model id needs a family AND a version: `claude-<family>-<major>[-<minor>][-YYYYMMDD]`, or the reordered
// `claude-<version>-<family>` form some catalogs use. No alias (opus, sonnet, haiku, opusplan, default, a bare family such as
// `claude-opus`), no effort/variant suffix, no context-window marker such as [1m]. Own strict pattern on purpose: the catalog's
// resolveLineage is lenient (it strips variant suffixes) and is not a validator.
const CLAUDE_FULL_MODEL_ID = /^claude-(?:[a-z]+-\d+(?:-\d{1,2})?(?:-\d{8})?|\d+(?:\.\d+)?-[a-z]+)$/;
/** A result passes only with the boolean `false` or an absent `is_error` (any other value, string "false" included, is an error) and a non-`error*` subtype. */
const resultIsError = data => (data.is_error !== undefined && data.is_error !== false) || /^error/i.test(String(data.subtype ?? ""));

/**
 * Read the three model values the Claude Code process reports about a run, combine them strictly and classify the identity.
 * CLIENT-REPORTED, NOT ATTESTED: init.model, assistant message.model and result modelUsage (with each key's canonicalModel)
 * are all stated by the Claude process itself; none is an independent server attestation, and the request (`--model`) is never
 * evidence (init echoes it). "confirmed" therefore means consistent client-reported evidence, never "proven served".
 *   alias_requested     the request is not a full model id (alias, [1m], opusplan): never confirmed;
 *   mismatch            any observed id other than the request (after the one date-suffix normalization, only for an undated request);
 *   unconfirmed         exactly one result event, which is not an error (any error result in the run fails it), modelUsage,
 *                       an assistant message model and an init model must ALL exist;
 *   confirmed           everything observed is the requested model and nothing is missing.
 * Returns null when no requested id is given (nothing can be judged). Pure; an unparsable line is skipped.
 */
function readClaudeMultiSource(text, adapterId, { requestedModelId } = {}) {
  if (typeof requestedModelId !== "string" || !requestedModelId) return null;
  const entries = [];
  const seen = new Set();
  let invalid = false;
  const note = (value, source, tokens) => {
    if (typeof value !== "string" || !value.trim()) return;
    const id = value.trim();
    if (!OBSERVED_ID_SHAPE.test(id)) { invalid = true; return; }
    const key = `${source}\u0000${id}`;
    if (seen.has(key)) return;
    seen.add(key);
    entries.push({ id, source, ...(tokens === undefined ? {} : { tokens }) });
  };
  const results = [];
  for (const line of String(text ?? "").split("\n")) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (!event || event.source !== adapterId) continue;
    if (event.type === "agent.system" && event.data?.subtype === "init") note(event.data.model, "init");
    else if (event.type === "agent.assistant") note(event.data?.message?.model, "message");
    else if (event.type === "agent.result") results.push(event.data && typeof event.data === "object" && !Array.isArray(event.data) ? event.data : {});
  }
  // Every result event's modelUsage is read (a differing model in any of them is a mismatch); the run still needs exactly one.
  for (const result of results) {
    const usage = result.modelUsage && typeof result.modelUsage === "object" && !Array.isArray(result.modelUsage) ? result.modelUsage : {};
    for (const [key, value] of Object.entries(usage)) {
      const input = value?.inputTokens;
      const output = value?.outputTokens;
      const tokens = Number.isInteger(input) && Number.isInteger(output) && input >= 0 && output >= 0 ? input + output : undefined;
      note(key, "modelUsage", tokens);
      note(value?.canonicalModel, "canonicalModel");
    }
  }
  const differs = entry => !observedModelMatchesRequest(entry.id, requestedModelId);
  // Bounded record: when truncating, the models that differ from the request are the ones kept.
  const observedModels = entries.length > MAX_OBSERVED_MODELS ? [...entries.filter(differs), ...entries.filter(entry => !differs(entry))].slice(0, MAX_OBSERVED_MODELS) : entries;
  const normalizedModels = [...new Set(entries.map(entry => normalizeClaudeModelId(entry.id)))];
  const outcome = (identityConfidence, identityReason, servedModelId = null) => ({ servedModelId, identitySource: CLAUDE_MULTI_SOURCE, identityConfidence, identityReason, observedModels, normalizedModels });
  if (!CLAUDE_FULL_MODEL_ID.test(requestedModelId)) return outcome("unconfirmed", "alias_requested");
  if (entries.some(differs)) return outcome("mismatch", "model_mismatch");
  if (invalid) return outcome("unconfirmed", "invalid_observed_model");
  if (results.length === 0) return outcome("unconfirmed", "no_result_event");
  if (results.some(resultIsError)) return outcome("unconfirmed", "result_error");
  if (results.length > 1) return outcome("unconfirmed", "multiple_result_events");
  if (!entries.some(entry => entry.source === "modelUsage")) return outcome("unconfirmed", "no_model_usage");
  if (!entries.some(entry => entry.source === "message")) return outcome("unconfirmed", "no_message_model");
  if (!entries.some(entry => entry.source === "init")) return outcome("unconfirmed", "no_init_model");
  return outcome("confirmed", "client_reported_consistent", requestedModelId);
}

/** Whole-run readers: a source here reads every event of the run (not one event) and may know the requested model id. */
const SERVED_IDENTITY_RUN_SOURCES = Object.freeze({ [CLAUDE_MULTI_SOURCE]: readClaudeMultiSource });

/**
 * The served-model finding in the text of a run's events (one JSON event per line) under the adapter's declared
 * capability, or null. Pure; an unparsable line is skipped. Per-event sources return the model the CLI stated;
 * whole-run sources (Claude) need `context.requestedModelId` and return `{ servedModelId, identitySource, identityConfidence,
 * identityReason, observedModels, normalizedModels }`, where servedModelId is the single confirmed id or null.
 * @param {string} text
 * @param {string} adapterId
 * @param {{ source: string|null }|null} [capability] defaults to the adapter's declaration in the provider policy
 * @param {{ requestedModelId?: string }} [context]
 */
export function servedModelFromEvents(text, adapterId, capability = getServedIdentityCapability(adapterId), context = {}) {
  const source = typeof capability?.source === "string" ? capability.source : null;
  if (source !== null && Object.hasOwn(SERVED_IDENTITY_RUN_SOURCES, source)) return SERVED_IDENTITY_RUN_SOURCES[source](text, adapterId, context ?? {});
  const read = source !== null && Object.hasOwn(SERVED_IDENTITY_SOURCES, source) ? SERVED_IDENTITY_SOURCES[source] : null;
  if (!read) return null;
  for (const line of String(text ?? "").split("\n")) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    const servedModelId = read(event, adapterId);
    if (servedModelId) return { servedModelId, identitySource: "provider_output" };
  }
  return null;
}

/** The served-model finding the provider CLI itself reported, read from the run's own events before they are scrubbed. */
function confirmedServedModel(homeDir, runId, adapterId, requestedModelId) {
  if (typeof runId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(runId)) return null;
  try {
    return servedModelFromEvents(readFileSync(runPaths(homeDir, runId).eventsPath, "utf8"), adapterId, getServedIdentityCapability(adapterId), { requestedModelId });
  } catch { /* No readable events: the identity stays unconfirmed. */ }
  return null;
}

/**
 * Private traceability link of a run to its provider session: the run id plus the thread id captured by the supervisor
 * (state.json, so it outlives the scrub and a timeout) and the provider CLI version. Read from the completion record, or from
 * the persisted state when the run never reported completion. Never a served-model claim, never built from a diagnostic line
 * (a UUID is not redacted here on purpose). Null when nothing was captured; the version is probed only after a capture.
 */
async function sessionRefOf({ homeDir, runId, adapterId, record, resolveCliVersion }) {
  if (!providerHasSessionLink(adapterId) || typeof runId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(runId)) return null;
  let session = record?.providerSession;
  if (!session && homeDir) {
    try { session = (await readRunState(homeDir, runId))?.providerSession; } catch { /* No readable state: the link stays absent. */ }
  }
  if (!session || typeof session !== "object") return null;
  if (buildSessionLink(session) === null) return null;
  let link;
  try { link = buildSessionLink(session, resolveCliVersion(adapterId)); } catch { link = buildSessionLink(session); }
  return link ? { runId, ...link } : null;
}

const DIAGNOSTIC_MAX = 300;
/** Redact credentials, emails and absolute home paths from one stderr line. */
function sanitizeDiagnosticLine(line) {
  let text = redactText(String(line));
  text = text.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[EMAIL]");
  for (const home of new Set([homedir(), process.env.HOME].filter(Boolean))) text = text.split(home).join("~");
  text = text.replace(/(?:\/Users\/|\/home\/|[A-Za-z]:\\Users\\)[^/\\\s]+/g, "~");
  text = text.replace(/\b[A-Za-z0-9_-]{32,}\b/g, "[REDACTED]");
  return text.length > DIAGNOSTIC_MAX ? `${text.slice(0, DIAGNOSTIC_MAX)}...` : text;
}

/** Sanitized launch diagnostic for a failed run, read before the events file is
 * scrubbed: exit code plus the first non-empty raw process line (stderr is
 * recorded as process.* events). Only process lines of runs that produced no
 * agent events are kept, so model output never enters the diagnostic.
 */
function extractLaunchDiagnostic(homeDir, runId, record) {
  if (typeof runId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(runId)) return null;
  let exitCode = num(record?.exitCode);
  let firstLine = null;
  try {
    const events = readFileSync(runPaths(homeDir, runId).eventsPath, "utf8").split("\n").filter(line => line.trim()).map(line => {
      try { return JSON.parse(line); } catch { return null; }
    }).filter(Boolean);
    const modelTurn = events.some(event => /^agent\./.test(event.type) || event.type === "run.transcript");
    if (!modelTurn) {
      const processEvent = events.find(event => /^process\.std(out|err)$/.test(event.type) && typeof event.data?.line === "string" && event.data.line.trim());
      if (processEvent) firstLine = sanitizeDiagnosticLine(processEvent.data.line.trim().split("\n")[0]);
    }
    exitCode ??= num(events.find(event => event.type === "run.failed")?.data?.exitCode);
  } catch { /* No events file: the diagnostic keeps only what the record states. */ }
  return exitCode === null && firstLine === null ? null : { exitCode, stderrFirstLine: firstLine };
}

/** No runtime API deletes run artifacts, so remove exactly this run's raw
 * transcript and events files. The state record stays for telemetry. Returns
 * true when raw content may still be on disk (never silent).
 */
function scrubRunArtifacts(homeDir, runId) {
  if (typeof runId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(runId)) return true;
  try {
    const { transcriptPath, eventsPath } = runPaths(homeDir, runId);
    rmSync(transcriptPath, { force: true });
    rmSync(eventsPath, { force: true });
    return false;
  } catch {
    return true;
  }
}

/** Prepare only the disposable probe repository, without ambient Git configuration.
 * A minimal environment also drops injected GIT_CONFIG_*, alternate indexes,
 * worktrees, templates, identities, and signing programs from the parent shell.
 */
function initializeProbeRepository(workspaceRoot) {
  const hooksDir = join(workspaceRoot, ".git", "aptitude-empty-hooks");
  const env = {
    PATH: process.env.PATH,
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_SYSTEM: devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0"
  };
  const commands = [
    ["init", "--template="],
    ["config", "--local", "user.name", "Aptitude Probe"],
    ["config", "--local", "user.email", "aptitude-probe@example.invalid"],
    ["config", "--local", "core.hooksPath", hooksDir],
    ["config", "--local", "commit.gpgSign", "false"],
    ["add", "--all", "--force", "--", "."],
    ["commit", "--no-gpg-sign", "-m", "Initialize aptitude probe workspace"]
  ];
  for (const args of commands) {
    const result = childProcess.spawnSync("git", [
      "-c", `core.hooksPath=${hooksDir}`,
      "-c", "commit.gpgSign=false",
      "-c", "core.fsmonitor=false",
      ...args
    ], { cwd: workspaceRoot, env, encoding: "utf8", timeout: 5000, maxBuffer: 64 * 1024 });
    if (result.error || result.status !== 0) {
      const line = (result.stderr || result.error?.message || "Git preparation failed").trim().split("\n")[0];
      const error = new Error(`probe git ${args[0]} failed`);
      error.launchDiagnostic = { exitCode: num(result.status), stderrFirstLine: sanitizeDiagnosticLine(line) };
      throw error;
    }
    if (args[0] === "init") mkdirSync(hooksDir, { recursive: true });
  }
}

/** Production bridge over the existing runtime. Construction performs no IO.
 * The operational runner already materializes and disposes its workspace. Reuse
 * that workspace, rather than validating a different copy after the run.
 * Standalone callers own the returned dispose callback. On timeout, cleanup
 * gets a separate bounded grace period (limits.cleanupGraceMs, default 1s).
 * cleanupFailed reports unconfirmed cleanup; workspaceRetained means dispose
 * is deferred until cleanupCompletion settles, so live processes keep cwd.
 * cancelRun defaults to runtime stopRun; tests inject offline cancellation.
 */
export function createRunInvokeAdapter({ homeDir, startRun, cancelRun = stopRun, materializeWorkspace = materializeProbeWorkspace, now = Date.now, teamProviders = null, resolveCliVersion = resolveProviderCliVersion }) {
  if (typeof startRun !== "function") throw new Error("aptitude invoke requires startRun");
  return asRealBridgeInvokeAdapter(async ctx => {
    const { probe, identity, limits } = ctx;
    const allowedProviders = teamProviders ?? (homeDir ? await resolveTeamProviders({ homeDir }) : DEFAULT_TEAM_PROVIDERS);
    if (!allowedProviders.includes(identity?.adapterId)) throw new Error("aptitude invoke provider is not allowed");
    const envProvider = envProviderFor(identity.adapterId);
    if (!Number.isFinite(limits?.absoluteTimeoutMs) || limits.absoluteTimeoutMs <= 0) throw new Error("aptitude invoke requires an absolute timeout");
    const workspace = ctx.workspaceRoot ? { workspaceRoot: ctx.workspaceRoot, dispose() {} } : await materializeWorkspace(probe.probeId);
    const { workspaceRoot } = workspace;
    try {
      initializeProbeRepository(workspaceRoot);
    } catch (error) {
      return {
        workspaceRoot, dispose: workspace.dispose, transcriptRetained: false,
        errorKind: "run_failed", error: "probe git preparation failed",
        launchDiagnostic: error.launchDiagnostic ?? { exitCode: null, stderrFirstLine: sanitizeDiagnosticLine(error.message) }
      };
    }
    const before = snapshot(workspaceRoot);
    const captureTranscript = needsStructured(probe.role);
    let timer;
    let child;
    let timedOut = false;
    let record = null;
    let running;
    let runHandle;
    let cancellation;
    let cancellationError = null;
    let stopRequested = false;
    let rejectStopped;
    const stopped = new Promise((_, reject) => { rejectStopped = reject; });
    const cancel = () => {
      if (!runHandle || cancellation) return;
      cancellation = Promise.resolve().then(() => cancelRun(homeDir, runHandle.runId, { signal: "SIGKILL" }))
        .catch(error => { cancellationError = error.message; });
    };
    const requestStop = (error, isTimeout) => {
      if (stopRequested) return;
      stopRequested = true;
      timedOut = isTimeout;
      cancel();
      if (child) {
        // stopRun persists cancellation; the dedicated group also covers tools.
        try {
          if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGKILL");
          else child.kill("SIGKILL");
        } catch {
          try { child.kill("SIGKILL"); } catch { /* Reported through bounded cleanup below. */ }
        }
      }
      rejectStopped(error);
    };
    const onAbort = () => requestStop(ctx.signal.reason ?? new Error("cancelled"), /timeout|timed out/i.test(ctx.signal.reason?.message ?? ""));
    const deadline = Number(now()) + limits.absoluteTimeoutMs;
    try {
      timer = setTimeout(() => requestStop(new Error("authorized absolute timeout exceeded"), true), limits.absoluteTimeoutMs);
      ctx.signal?.addEventListener("abort", onAbort, { once: true });
      if (ctx.signal?.aborted) onAbort();
      running = (async () => {
        if (stopRequested) throw ctx.signal?.reason ?? new Error("cancelled");
        const run = await startRun({
          homeDir, agentId: identity.adapterId, model: identity.modelId,
          cwd: workspaceRoot, role: probe.role,
          task: captureTranscript
            ? `${probe.prompt}\nReturn a JSON object with a structured object containing these fields: ${OUTPUT_FIELDS[answerRole(probe.role)]}. Derive values from the workspace; no prose outside JSON.`
            : probe.prompt,
          permissions: probe.editablePaths.length ? [] : ["read-only"],
          // Normal write permissions are not proof of workspace containment.
          // Keep write probes fail-closed until the runtime verifies that floor.
          requireVerifiedWriteContainment: probe.editablePaths.length > 0,
          allowUnsafePermissions: false, permissionSource: "aptitude",
          // The probe measures exactly this provider and model (S123): a directive that would change either stops it, it never runs another model.
          pinned: true,
          captureTranscript, strategy: "direct", wait: true,
          timeoutMs: limits.absoluteTimeoutMs,
          spawnImpl: (...args) => {
            // startRun's timeout is idle-only. This outer deadline never resets.
            if (stopRequested || Number(now()) >= deadline) throw new Error("authorized absolute timeout exceeded");
            const [command, argv, options] = args;
            // Launch boundary: the env of this call is rebuilt through the provider allowlist and asserted before the spawn.
            const launch = createProviderSpawn({
              provider: envProvider, kind: "exec",
              spawnImpl: (cmd, cmdArgs, spawnOptions) => childProcess.spawn(cmd, cmdArgs, { ...spawnOptions, detached: process.platform !== "win32" })
            });
            child = launch(command, argv, options ?? {});
            return child;
          }
        });
        runHandle = run;
        if (stopRequested) cancel();
        record = await run.completion;
        return run;
      })();
      const run = await Promise.race([running, stopped]);
      const metrics = runMetrics(record);
      const after = snapshot(workspaceRoot);
      const changed = [...new Set([...before.keys(), ...after.keys()])].filter(path => before.get(path) !== after.get(path)).sort();
      const servedModel = confirmedServedModel(homeDir, run.runId, identity.adapterId, identity.modelId);
      const sessionRef = await sessionRefOf({ homeDir, runId: run.runId, adapterId: identity.adapterId, record, resolveCliVersion });
      const result = { ...metrics, workspaceRoot, snapshotPaths: { changed }, dispose: workspace.dispose, ...(servedModel ? { servedModel } : {}), ...(sessionRef ? { sessionRef } : {}) };
      if (record?.state !== "completed") return { ...result, launchDiagnostic: extractLaunchDiagnostic(homeDir, run.runId, record), transcriptRetained: scrubRunArtifacts(homeDir, run.runId), errorKind: /timed?\s*out|timeout/i.test(record?.error ?? "") ? "timeout" : "run_failed", error: record?.error ?? "run did not complete" };
      try {
        if (!captureTranscript) assertEventsWithinLimit(homeDir, run.runId, limits.maxOutputBytes);
        const parsed = captureTranscript ? readAnswer(homeDir, run.runId, limits.maxOutputBytes, probe.role) : { structured: {}, fileWrites: [] };
        return { ...parsed, ...result, transcriptRetained: scrubRunArtifacts(homeDir, run.runId), errorKind: null };
      } catch (error) {
        return { ...result, transcriptRetained: scrubRunArtifacts(homeDir, run.runId), errorKind: "unparsable_output", error: error.message };
      }
    } catch (error) {
      let cleanupFailed = false;
      let cleanupCompletion;
      if (stopRequested && running) {
        // stopRun records cancellation, but only completion proves termination.
        cleanupCompletion = running.catch(() => {}).then(() => cancellation);
        cleanupFailed = !await waitForAptitudeCleanup(cleanupCompletion, limits.cleanupGraceMs ?? APTITUDE_CLEANUP_GRACE_MS);
      }
      const workspaceRetained = cleanupFailed;
      cleanupFailed ||= cancellationError !== null;
      const limitation = timedOut && identity.adapterId === "claude"
        ? CLAUDE_PREFLIGHT_CANCELLATION_LIMITATION
        : null;
      const launchDiagnostic = runHandle && record ? extractLaunchDiagnostic(homeDir, runHandle.runId, record) : null;
      const servedModel = runHandle && record ? confirmedServedModel(homeDir, runHandle.runId, identity.adapterId, identity.modelId) : null;
      const sessionRef = runHandle ? await sessionRefOf({ homeDir, runId: runHandle.runId, adapterId: identity.adapterId, record, resolveCliVersion }) : null;
      // A live run may still write; scrub only once its completion settled.
      const transcriptRetained = !runHandle ? false : cleanupFailed ? true : scrubRunArtifacts(homeDir, runHandle.runId);
      if (runHandle && cleanupFailed && cleanupCompletion) cleanupCompletion.then(() => scrubRunArtifacts(homeDir, runHandle.runId), () => {});
      return {
        workspaceRoot,
        transcriptRetained,
        dispose: workspaceRetained ? () => cleanupCompletion.then(() => workspace.dispose()) : workspace.dispose,
        ...runMetrics(record),
        ...(launchDiagnostic ? { launchDiagnostic } : {}),
        ...(servedModel ? { servedModel } : {}),
        ...(sessionRef ? { sessionRef } : {}),
        errorKind: timedOut || /timed?\s*out|timeout/i.test(error.message) ? "timeout" : "run_failed",
        error: `${error.message}${cleanupFailed ? "; cleanup failed within grace period" : ""}${cancellationError ? `; cancellation failed: ${cancellationError}` : ""}`,
        cleanupFailed, workspaceRetained,
        ...(workspaceRetained ? { cleanupCompletion } : {}),
        ...(limitation ? { preflightCancellationLimitation: limitation } : {})
      };
    } finally {
      clearTimeout(timer);
      ctx.signal?.removeEventListener("abort", onAbort);
    }
  }, { adapterVersion: ROLE_APTITUDE_INVOKE_ADAPTER_VERSION });
}
