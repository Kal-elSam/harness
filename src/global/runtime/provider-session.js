// Common capture of the provider session link (Codex `thread.started` thread id) and of the provider CLI version.
// One component serves every path that observes a Codex child: the run supervisor (aptitude probes and runs through
// applyEventToMetadata) and `kairo team exec` (the child's raw JSONL), so there is a single validator and a single reducer.
//
// The link is traceability only. It is never evidence of the served model (servedModelId), never feeds identityConfidence,
// identityPermitsApproval, the planner or any routing decision, and the raw value of an invalid id is never stored.
import { probeCommand, parseVersionFromOutput } from "../cli-probe.js";

/** A thread id is an opaque UUID-shaped local identifier. */
const THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isProviderThreadId = value => typeof value === "string" && THREAD_ID.test(value);

/** `captured` carries the id; `conflict` (two differing or mixed ids) and `invalid` (not a UUID) carry none. Absent is a missing field. */
export const PROVIDER_SESSION_STATES = Object.freeze(["captured", "conflict", "invalid"]);

/** Providers whose launch events carry a session link, and the executable that states their CLI version. */
const SESSION_LINK_PROVIDERS = Object.freeze({ codex: "codex" });

/** Whether launches of this adapter emit a session link that can be captured. */
export const providerHasSessionLink = adapterId => Object.hasOwn(SESSION_LINK_PROVIDERS, adapterId);

/**
 * Fold one raw `thread.started` id into the session captured so far. Pure.
 * The first valid id is captured; the same id again changes nothing; any other id, valid or not, after a capture is a conflict;
 * a conflict is final; an invalid id (including a missing one) stores no raw value.
 * @param {{ threadId: string|null, state: string }|undefined} current
 * @param {unknown} rawThreadId
 * @returns {{ threadId: string|null, state: "captured"|"conflict"|"invalid" }}
 */
export function captureProviderSession(current, rawThreadId) {
  const valid = isProviderThreadId(rawThreadId);
  if (!current) return valid ? { threadId: rawThreadId, state: "captured" } : { threadId: null, state: "invalid" };
  if (current.state === "captured") return valid && rawThreadId === current.threadId ? { threadId: current.threadId, state: "captured" } : { threadId: null, state: "conflict" };
  if (current.state === "invalid") return valid ? { threadId: null, state: "conflict" } : { threadId: null, state: "invalid" };
  return { threadId: null, state: "conflict" };
}

/** The session after one normalized run event: only a codex `thread.started` system event changes it. */
export function providerSessionFromEvent(current, event) {
  if (event?.type !== "agent.system" || event.source !== "codex" || event.data?.rawType !== "thread.started") return current;
  return captureProviderSession(current, event.data.payload?.thread_id);
}

/** The session captured from raw Codex JSONL stdout (one JSON event per line), or null when no `thread.started` was seen. */
export function providerSessionFromJsonl(text) {
  let session;
  for (const line of String(text ?? "").split("\n")) {
    if (!line.includes("thread.started")) continue;
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (event && typeof event === "object" && event.type === "thread.started") session = captureProviderSession(session, event.thread_id);
  }
  return session ?? null;
}

const VERSION_CAP = 64;
const VERSION_SHAPE = /^[0-9A-Za-z][0-9A-Za-z.+_-]*$/;
/** A plain version token of at most 64 characters, or null. */
export function cappedProviderCliVersion(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return text.length > 0 && text.length <= VERSION_CAP && VERSION_SHAPE.test(text) ? text : null;
}

export const createProviderCliVersionCache = () => new Map();
const defaultVersionCache = createProviderCliVersionCache();

/**
 * The provider CLI version, read once per process through the existing probe helper (a version query, never a model call).
 * Not the Kairo package version: `source` is always "probe" and a failed or unparsable probe yields { value: null, source: null }.
 * Never throws. Providers without a session link are not probed. `env` is the environment the launch itself used, when known.
 * @returns {{ value: string|null, source: "probe"|null }}
 */
export function resolveProviderCliVersion(adapterId, { probe = probeCommand, cache = defaultVersionCache, env } = {}) {
  const command = providerHasSessionLink(adapterId) ? SESSION_LINK_PROVIDERS[adapterId] : null;
  if (!command) return { value: null, source: null };
  if (cache.has(adapterId)) return cache.get(adapterId);
  let result = { value: null, source: null };
  try {
    const probed = probe(command, ["--version"], { provider: adapterId, kind: "version", ...(env ? { env } : {}) });
    const value = probed?.ok ? cappedProviderCliVersion(parseVersionFromOutput(probed.stdout)) : null;
    if (value) result = { value, source: "probe" };
  } catch { /* A failed version probe is an unknown version, never an error. */ }
  cache.set(adapterId, result);
  return result;
}

const LINK_KEYS = ["threadId", "threadIdState", "providerCliVersion", "providerCliVersionSource"];

/**
 * Why `link` is not a canonical session link, or null when it is. Strict: exactly the four keys, a UUID only with state
 * `captured` (and null otherwise), a capped version only with source "probe".
 */
export function sessionLinkProblem(link) {
  if (!link || typeof link !== "object" || Array.isArray(link)) return "not an object";
  if (Object.keys(link).length !== LINK_KEYS.length || LINK_KEYS.some(key => !Object.hasOwn(link, key))) return "keys";
  if (!PROVIDER_SESSION_STATES.includes(link.threadIdState)) return "threadIdState";
  if (link.threadIdState === "captured" ? !isProviderThreadId(link.threadId) : link.threadId !== null) return "threadId";
  if (link.providerCliVersion !== null && cappedProviderCliVersion(link.providerCliVersion) !== link.providerCliVersion) return "providerCliVersion";
  if (link.providerCliVersionSource !== (link.providerCliVersion === null ? null : "probe")) return "providerCliVersionSource";
  return null;
}

/**
 * Canonical link of a captured session and a resolved CLI version, or null when nothing was captured or the capture is not
 * consistent (dropped, never repaired).
 */
export function buildSessionLink(providerSession, cliVersion = null) {
  if (!providerSession || typeof providerSession !== "object") return null;
  const version = cappedProviderCliVersion(cliVersion?.value);
  const link = {
    threadId: providerSession.threadId ?? null,
    threadIdState: providerSession.state,
    providerCliVersion: version,
    providerCliVersionSource: version === null ? null : "probe"
  };
  return sessionLinkProblem(link) === null ? link : null;
}
