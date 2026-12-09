// Owned role-aptitude evidence store (E1 + E4 provenance). Separate from
// AA/benchmark CapabilityRegistry. lastAttempt and validatedVerdict are
// distinct heads per (adapterId, modelId, accountKey, role, probeId, probeVersion).
// The in-memory API stays synchronous; persistent callers await flush at their
// async boundary before reporting completion.
import { createHash } from "node:crypto";
import { readFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { harnessHomePaths, resolveHomeDir } from "../paths.js";
import { writeAtomicJson } from "../runtime/write-atomic-json.js";
import { sessionLinkProblem } from "../runtime/provider-session.js";
import { currentRegistry, implicitRoleRisks } from "./role-registry.js";

/**
 * @typedef {"pending"|"pass"|"fail"|"error"} RoleAptitudeVerdict
 * @typedef {"synthetic"|"operational"|"unknown"} RoleAptitudeOrigin
 * @typedef {{
 *   adapterId: string,
 *   modelId: string,
 *   accountKey?: string|null,
 *   role: string,
 *   probeId: string,
 *   probeVersion: string,
 *   verdict: RoleAptitudeVerdict,
 *   origin?: RoleAptitudeOrigin,
 *   executionKind?: string|null,
 *   modelContext?: string|null,
 *   startedAt?: string|null,
 *   finishedAt?: string|null,
 *   durationMs?: number|null,
 *   tokens?: number|null,
 *   cost?: number|null,
 *   error?: string|null,
 *   failedChecks?: string[],
 *   artifactRefs?: string[],
 *   validatorId?: string|null,
 *   validatorVersion?: string|null,
 *   identity?: RoleAptitudeIdentity
 * }} RoleAptitudeAttempt
 */

/**
 * Additive identity of a NEW attempt. Rows stored before this field existed simply have no `identity`; reading never
 * synthesizes one and nothing infers equivalence between model ids from it.
 *   requestedModelId    the model id Kairo asked the CLI to run;
 *   servedModelId       the model the provider itself reported, or null (never copied from requestedModelId);
 *   identitySource      "provider_output" | "bridge_receipt" | "claude_stream_multi_source" when servedModelId is confirmed (the
 *                       multi-source label is also kept on a mismatch), otherwise "none";
 *   identityConfidence  "confirmed" (reliable provider confirmation) | "unconfirmed" | "mismatch" (the provider reported a model
 *                       other than the requested one, or several models);
 *   provider, adapterVersion (null when the adapter declares none), probeId, probeVersion;
 *   identityReason (optional, additive): bounded code of why a multi-source read was confirmed, a mismatch or unconfirmed
 *   (IDENTITY_REASONS); absent on legacy rows. identityReasonText() renders it.
 *   observedModels (optional, additive): the raw model ids the provider process reported, `[{ id, source, tokens? }]`, at most
 *   MAX_OBSERVED_MODELS entries, ids restricted to a model-id charset (never free text).
 *   CLIENT-REPORTED, NOT ATTESTED: for "claude_stream_multi_source" every observed value is stated by the Claude Code process
 *   itself (init event, assistant message.model, result modelUsage); there is no independent server attestation. "confirmed"
 *   therefore means consistent client-reported evidence, never "proven served".
 *   identityCondition (optional, additive): the identity capability declared for the adapter ({ source|null, version }) and
 *   the digest of the probe contract in force when the attempt ran. Planners compare it with the current condition to tell
 *   whether another probe could bring new identity information; a row without it is never reinterpreted.
 *   sessionRef (optional, additive, private): traceability link to the provider session of the attempt, { adapterId, runId, threadId|null,
 *   threadIdState: captured|conflict|invalid, providerCliVersion|null, providerCliVersionSource: "probe"|null }. It is never evidence of the
 *   served model and never feeds identityConfidence, identityPermitsApproval, state or planner output; rows without it are never reinterpreted.
 * @typedef {{
 *   requestedModelId: string, servedModelId: string|null, identitySource: "provider_output"|"bridge_receipt"|"claude_stream_multi_source"|"none",
 *   identityConfidence: "confirmed"|"unconfirmed"|"mismatch", provider: string, adapterVersion: string|null, probeId: string, probeVersion: string
 * }} RoleAptitudeIdentity
 */
/** Sources whose confirmation is derived from `observedModels` (several client-reported values combined strictly). */
const MULTI_SOURCES = new Set(["claude_stream_multi_source"]);
const CONFIRMING_SOURCES = new Set(["provider_output", "bridge_receipt", ...MULTI_SOURCES]);
const nonEmpty = value => typeof value === "string" && value.trim() !== "";

export const MAX_OBSERVED_MODELS = 16;
export const OBSERVED_ID_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._:/[\]-]{0,127}$/;
const OBSERVED_SOURCES = new Set(["init", "message", "modelUsage", "canonicalModel"]);
const OBSERVED_KEYS = new Set(["id", "source", "tokens"]);
/** Reasons a multi-source read ended as it did; the unconfirmed ones name what is missing or why the request cannot be judged. */
const UNCONFIRMED_REASONS = Object.freeze(["alias_requested", "no_result_event", "multiple_result_events", "result_error", "no_model_usage", "no_message_model", "no_init_model", "invalid_observed_model", "claim_unsupported"]);
export const IDENTITY_REASONS = Object.freeze(["client_reported_consistent", "model_mismatch", ...UNCONFIRMED_REASONS]);
const REASON_TEXT = Object.freeze({
  client_reported_consistent: "init, assistant message and result modelUsage all report the requested model; these values are client-reported by the provider process, with no independent server attestation",
  model_mismatch: "the provider process reported a model other than the requested one, or several models (client-reported values)",
  alias_requested: "an alias, context-window marker or plan alias was requested, not a full model id, so the served model cannot be judged",
  no_result_event: "the run has no result event, so the reported models are incomplete",
  multiple_result_events: "the run has more than one result event, so the reported models cannot be attributed to a single result",
  result_error: "a result event of the run is an error",
  no_model_usage: "the result event reports no modelUsage",
  no_message_model: "no assistant message reported a model",
  no_init_model: "the init event reported no model",
  invalid_observed_model: "a reported model id has unexpected characters and was not recorded",
  claim_unsupported: "the adapter claimed a confirmation that its observed models do not support"
});
/** Human text of an identity reason code, or null. Every text states that the values are client-reported. */
export function identityReasonText(code) { return Object.hasOwn(REASON_TEXT, code) ? REASON_TEXT[code] : null; }

/** Strip one trailing `-YYYYMMDD` (the dated API id of a model); anything else is left alone. Non-strings give null. */
export function normalizeObservedModelId(value) {
  return typeof value === "string" ? value.trim().replace(/-\d{8}$/, "") : null;
}
const DATED_SUFFIX = /-\d{8}$/;
/** Whether an observed id is the requested model: equal, or (only for an undated request) equal after the date suffix. */
export function observedModelMatchesRequest(observedId, requestedModelId) {
  if (typeof observedId !== "string" || typeof requestedModelId !== "string") return false;
  const observed = observedId.trim();
  return observed === requestedModelId || (!DATED_SUFFIX.test(requestedModelId) && normalizeObservedModelId(observed) === requestedModelId);
}

/** Why `list` is not a valid observedModels value, or null. Strict: bounded, exact keys, charset-limited ids. */
function observedModelsProblem(list) {
  if (!Array.isArray(list) || list.length === 0 || list.length > MAX_OBSERVED_MODELS) return "observedModels size";
  for (const item of list) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return "observedModels entry";
    if (Object.keys(item).some(key => !OBSERVED_KEYS.has(key))) return "observedModels key";
    if (typeof item.id !== "string" || !OBSERVED_ID_SHAPE.test(item.id)) return "observedModels id";
    if (!OBSERVED_SOURCES.has(item.source)) return "observedModels source";
    if (item.tokens !== undefined && !(Number.isInteger(item.tokens) && item.tokens >= 0)) return "observedModels tokens";
  }
  return null;
}
const canonicalObserved = list => list.map(item => ({ id: item.id, source: item.source, ...(item.tokens === undefined ? {} : { tokens: item.tokens }) }));
const allMatchRequest = (list, requested) => list.every(item => observedModelMatchesRequest(item.id, requested));
/** The client-reported sources a multi-source confirmation must each cover (the reader's exact labels). */
const REQUIRED_SOURCES = Object.freeze(["init", "message", "modelUsage"]);
const coversRequiredSources = list => REQUIRED_SOURCES.every(source => list.some(item => item.source === source));
/** Whether a multi-source observed list proves a confirmation: init, message and modelUsage are all present and every entry equals the request. */
const multiSourceProves = (list, requested) => coversRequiredSources(list) && allMatchRequest(list, requested);

/**
 * Build the identity of one attempt. `served` is `{ servedModelId, identitySource }` as reported by the adapter; it counts
 * only with a recognised confirming source and a non-empty string id. Anything else leaves servedModelId null.
 * A multi-source claim (`identityConfidence`, `identityReason`, `observedModels`) must carry its own proof: a confirmation
 * needs observed models that all match the request, a mismatch needs a differing observed model; otherwise it is downgraded.
 */
export function buildAttemptIdentity({ requestedModelId, provider, adapterVersion = null, probeId, probeVersion, served = null, sessionRef = null }) {
  const claim = served && typeof served === "object" ? served : null;
  const multi = Boolean(claim) && MULTI_SOURCES.has(claim.identitySource);
  const observed = claim && observedModelsProblem(claim.observedModels) === null ? canonicalObserved(claim.observedModels) : null;
  const reason = typeof claim?.identityReason === "string" && IDENTITY_REASONS.includes(claim.identityReason) ? claim.identityReason : null;
  const claimsServed = Boolean(claim) && nonEmpty(claim.servedModelId) && CONFIRMING_SOURCES.has(claim.identitySource);
  let confidence = "unconfirmed";
  let extraReason = reason !== null && UNCONFIRMED_REASONS.includes(reason) && reason !== "claim_unsupported" ? reason : null;
  // A single-source (legacy) claim confirms only when it states no confidence or states "confirmed": a claim that says
  // mismatch (or anything else) is never promoted, and no multi-source reason is recorded on a legacy confirmation.
  const legacyConfirms = claimsServed && !multi && (claim.identityConfidence === undefined || claim.identityConfidence === "confirmed");
  if (legacyConfirms) confidence = "confirmed";
  else if (claimsServed && !multi) extraReason = "claim_unsupported";
  else if (claimsServed && multi) {
    if (claim.identityConfidence === "confirmed" && observed && reason === "client_reported_consistent" && claim.servedModelId === requestedModelId && multiSourceProves(observed, requestedModelId)) confidence = "confirmed";
    else extraReason = "claim_unsupported";
  } else if (multi && claim.identityConfidence === "mismatch" && observed && reason === "model_mismatch" && !allMatchRequest(observed, requestedModelId)) confidence = "mismatch";
  else if (multi && claim.identityConfidence === "mismatch") extraReason = "claim_unsupported";
  const confirmed = confidence === "confirmed";
  const mismatch = confidence === "mismatch";
  // An adapter-reported link joins the row only when it is canonical; anything else is dropped so a bad value never loses the attempt.
  const link = sessionRef && typeof sessionRef === "object" && !Array.isArray(sessionRef) ? { ...sessionRef, adapterId: provider } : null;
  const recordedReason = confirmed && !multi ? null : confirmed || mismatch ? reason : extraReason;
  return {
    requestedModelId,
    servedModelId: confirmed ? claim.servedModelId : null,
    identitySource: confirmed || mismatch ? claim.identitySource : "none",
    identityConfidence: confidence,
    provider,
    adapterVersion: nonEmpty(adapterVersion) ? adapterVersion : null,
    probeId,
    probeVersion: String(probeVersion),
    ...(recordedReason === null ? {} : { identityReason: recordedReason }),
    ...(observed && multi ? { observedModels: observed } : {}),
    ...(link && sessionRefProblem(link) === null ? { sessionRef: canonicalSessionRef(link) } : {})
  };
}

const RUN_ID_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SESSION_REF_KEYS = ["adapterId", "runId", "threadId", "threadIdState", "providerCliVersion", "providerCliVersionSource"];
const canonicalSessionRef = ref => Object.fromEntries(SESSION_REF_KEYS.map(key => [key, ref[key]]));

/** Why `ref` is not a canonical sessionRef, or null. Strict: exactly the known keys, a bounded run id, the shared link rules. */
function sessionRefProblem(ref) {
  if (!ref || typeof ref !== "object" || Array.isArray(ref)) return "not an object";
  if (Object.keys(ref).some(key => !SESSION_REF_KEYS.includes(key))) return "unknown key";
  if (!nonEmpty(ref.adapterId) || ref.adapterId.length > 64) return "adapterId";
  if (typeof ref.runId !== "string" || !RUN_ID_SHAPE.test(ref.runId)) return "runId";
  const { adapterId, runId, ...link } = ref;
  return sessionLinkProblem(link);
}

/**
 * Whether a row's identity allows its pass to count as approval: always for a historical row (no `identity`, never
 * reinterpreted), otherwise only a provider-confirmed served model equal to the requested one. A mismatch or unconfirmed
 * identity never permits. A multi-source confirmation must also still hold its own evidence: init, message and modelUsage
 * are all observed and every observed model matches the request, so a stored row whose observed models contradict or do
 * not cover its "confirmed" is denied.
 * @param {RoleAptitudeIdentity|undefined|null} identity
 */
export function identityPermitsApproval(identity) {
  if (!identity) return true;
  if (identity.identityConfidence !== "confirmed" || identity.servedModelId !== identity.requestedModelId) return false;
  if (MULTI_SOURCES.has(identity.identitySource)) {
    return observedModelsProblem(identity.observedModels) === null && multiSourceProves(identity.observedModels, identity.requestedModelId);
  }
  return !Array.isArray(identity.observedModels) || allMatchRequest(identity.observedModels, identity.requestedModelId);
}

/**
 * Whether a row may count as an operational proof for a NEW admission (competition for a seat, approval of a team, an automatic launch):
 * its identity must exist and be permitted. A historical row without `identity` is conserved and still readable (identityPermitsApproval
 * is unchanged), but it never certifies a new admission: it stays pending, not failed. Never reinterprets or infers an identity.
 * @param {RoleAptitudeIdentity|undefined|null} identity
 */
export function identityAdmitsOperationalProof(identity) {
  return Boolean(identity) && identityPermitsApproval(identity);
}

/** The conditions of the exceptional policy for the independent review of candidate code. The caller states them; the policy can only deny. */
export const REVIEW_EXCEPTION_CONDITIONS = Object.freeze(["verifiedProvider", "knownAuthorship", "independentContext", "readOnlyPermissions", "exactCommit", "reproducibleFindings"]);
const POLICY_RISKS = ["low", "medium", "high"];
const POLICY_EFFECTS = ["read_only", "writes"];

/**
 * 03A L3. What a pass is worth, by responsibility, risk and effects. A confirmed served identity is admitted as aptitude evidence for any
 * responsibility. A pass whose identity is not confirmed (Codex: requested_echo at most) never qualifies a model and is admitted only as
 * read-only evidence of an independent code review of the candidate, with a linked provenance, a risk below high and every condition of
 * REVIEW_EXCEPTION_CONDITIONS. Operational accreditation, effects beyond read-only, high risk (including the implicit risk of a role, which
 * the caller cannot lower) and any unknown responsibility, risk or effect need the confirmed identity. Pure; it only denies.
 * @returns {{ admitted: boolean, use: "aptitude"|"review_evidence"|"none", qualifiesModel: boolean, requiredIdentity: string, reasons: string[] }}
 */
export function evidencePolicy({ role, responsibility, risk, effects, identity, provenance, conditions } = {}) {
  if (identityAdmitsOperationalProof(identity) && identity.identityConfidence === "confirmed") {
    return { admitted: true, use: "aptitude", qualifiesModel: true, requiredIdentity: "confirmed", reasons: [] };
  }
  const reasons = [];
  if (responsibility === "operational_accreditation") reasons.push("confirmed_identity_required");
  else if (responsibility !== "independent_code_review") reasons.push("responsibility_not_covered");
  if (!POLICY_RISKS.includes(risk)) reasons.push("risk_unknown");
  else if (risk === "high" || implicitRoleRisks(role).length > 0) reasons.push("risk_requires_confirmed_identity");
  if (effects !== "read_only") reasons.push(POLICY_EFFECTS.includes(effects) ? "effects_not_read_only" : "effects_unknown");
  if (provenance !== "rollout_linked") reasons.push("provenance_not_linked");
  for (const name of REVIEW_EXCEPTION_CONDITIONS) if (conditions?.[name] !== true) reasons.push(`condition_not_met:${name}`);
  if (reasons.length) return { admitted: false, use: "none", qualifiesModel: false, requiredIdentity: "confirmed", reasons };
  return { admitted: true, use: "review_evidence", qualifiesModel: false, requiredIdentity: "unconfirmed_allowed_for_review", reasons: [] };
}

const WRITING_PERMISSIONS = new Set(["scoped-write", "docs-only", "authorized-delivery", "scratch-only"]);
const HIGH_RISK_PERMISSIONS = new Set(["scoped-write", "docs-only", "authorized-delivery"]);

/**
 * 03A L4. The facts evidencePolicy needs for one role, read from the role registry and nothing else (the caller never supplies or lowers them):
 * effects are `writes` for a role that writes, delivers or runs scratch commands; the responsibility is `independent_code_review` for a read-only
 * role that reviews independently and `operational_accreditation` for every other role; the risk is `high` for the implicit risk of the role and for a
 * role that writes or delivers, `medium` for a role that decides whether work passes (independent review, verification, authority) and `low` otherwise.
 * An unknown role has no facts (null): every field of the policy then reads as unknown and nothing is admitted.
 * @returns {{ responsibility: string, risk: string, effects: string }|null}
 */
export function roleEvidenceFacts(role) {
  const entry = currentRegistry()[role];
  if (!entry) return null;
  const effects = WRITING_PERMISSIONS.has(entry.permission) ? "writes" : "read_only";
  const responsibility = entry.independentReview === true && effects === "read_only" ? "independent_code_review" : "operational_accreditation";
  const risk = implicitRoleRisks(role).length > 0 || HIGH_RISK_PERMISSIONS.has(entry.permission) ? "high"
    : entry.independentReview === true || entry.class === "verification" || entry.class === "authority" ? "medium" : "low";
  return { responsibility, risk, effects };
}

/**
 * 03A L4. What the evidence of one role could be worth, as the one evidencePolicy answers it on the facts of the role registry: the verdict for a
 * pass whose identity is confirmed, and the ceiling for a pass whose identity is not (the provenance linked and every review condition declared
 * true, which is the most the policy can ever admit; the real conditions and provenance are the caller's declarations at the time of use). A
 * statement never qualifies a model, never changes a tier and is not an admission of anything.
 */
export function aptitudeEvidenceStatement(role) {
  const facts = roleEvidenceFacts(role);
  const conditions = Object.fromEntries(REVIEW_EXCEPTION_CONDITIONS.map(name => [name, true]));
  const asked = { role, ...(facts ?? {}), provenance: "rollout_linked", conditions };
  return {
    facts,
    confirmedPass: evidencePolicy({ ...asked, identity: { identityConfidence: "confirmed", servedModelId: "m", requestedModelId: "m", identitySource: "provider_output" } }),
    unconfirmedPass: evidencePolicy({ ...asked, identity: null })
  };
}

/**
 * 03A L4. The existing seat policy (createEvidencePolicy, which default-team-bootstrap.js and default-preset.js call for every seat) with the
 * statement of the role added to its verdict. One authority: nothing is re-decided here, so the tier, confidence and sources are the seat policy's own.
 * @param {(context: object) => object} policy
 */
export function withAptitudeEvidence(policy) {
  return context => ({ ...policy(context), aptitude: aptitudeEvidenceStatement(context?.role) });
}

/** Throws unless `identity` is a complete, self-consistent identity object (no coercion, no repair). */
function assertIdentity(identity) {
  const fail = why => { throw new Error(`role-aptitude-evidence: invalid identity (${why})`); };
  if (!identity || typeof identity !== "object" || Array.isArray(identity)) fail("not an object");
  for (const key of ["requestedModelId", "provider", "probeId", "probeVersion"]) if (!nonEmpty(identity[key])) fail(key);
  if (identity.adapterVersion !== null && !nonEmpty(identity.adapterVersion)) fail("adapterVersion");
  if (identity.identityCondition !== undefined) {
    const condition = identity.identityCondition;
    if (!condition || typeof condition !== "object" || Array.isArray(condition)) fail("identityCondition");
    if (condition.source !== null && !nonEmpty(condition.source)) fail("identityCondition.source");
    if (!nonEmpty(condition.version)) fail("identityCondition.version");
    if (condition.contractDigest !== undefined && !nonEmpty(condition.contractDigest)) fail("identityCondition.contractDigest");
  }
  if (identity.sessionRef !== undefined) {
    const problem = sessionRefProblem(identity.sessionRef);
    if (problem) fail(`sessionRef ${problem}`);
  }
  if (identity.identityReason !== undefined && !IDENTITY_REASONS.includes(identity.identityReason)) fail("identityReason");
  if (identity.observedModels !== undefined) {
    const problem = observedModelsProblem(identity.observedModels);
    if (problem) fail(problem);
  }
  const multi = MULTI_SOURCES.has(identity.identitySource);
  if (identity.identityConfidence === "confirmed") {
    if (!nonEmpty(identity.servedModelId) || !CONFIRMING_SOURCES.has(identity.identitySource)) fail("confirmed without a served model and source");
    if (multi) {
      if (identity.servedModelId !== identity.requestedModelId) fail("confirmed served model differs from the requested one");
      if (identity.identityReason !== "client_reported_consistent") fail("confirmed without its reason");
      if (identity.observedModels === undefined) fail("confirmed without observedModels");
      if (!allMatchRequest(identity.observedModels, identity.requestedModelId)) fail("confirmed with a differing observed model");
      if (!coversRequiredSources(identity.observedModels)) fail("confirmed without init, message and modelUsage observed models");
    }
  } else if (identity.identityConfidence === "mismatch") {
    if (identity.servedModelId !== null || !multi) fail("mismatch with a served model or without a multi-source label");
    if (identity.identityReason !== "model_mismatch") fail("mismatch without its reason");
    if (identity.observedModels === undefined) fail("mismatch without observedModels");
    if (allMatchRequest(identity.observedModels, identity.requestedModelId)) fail("mismatch without a differing observed model");
  } else if (identity.identityConfidence === "unconfirmed") {
    if (identity.servedModelId !== null || identity.identitySource !== "none") fail("unconfirmed with a served model or source");
    if (identity.identityReason !== undefined && !UNCONFIRMED_REASONS.includes(identity.identityReason)) fail("unconfirmed with a confirming reason");
  } else fail("identityConfidence");
  return identity;
}

const VALIDATED_VERDICTS = new Set(["pass", "fail"]);
const ORIGINS = new Set(["synthetic", "operational", "unknown"]);

function normalizeAccountKey(accountKey) {
  if (accountKey == null || accountKey === "") return "default";
  return String(accountKey);
}

function evidenceKey({ adapterId, modelId, accountKey, role, probeId, probeVersion }) {
  return `${adapterId}::${modelId}::${normalizeAccountKey(accountKey)}::${role}::${probeId}::${probeVersion}`;
}

/** @param {RoleAptitudeAttempt} attempt */
function cloneAttempt(attempt) {
  return {
    adapterId: attempt.adapterId,
    modelId: attempt.modelId,
    accountKey: normalizeAccountKey(attempt.accountKey),
    role: attempt.role,
    probeId: attempt.probeId,
    probeVersion: attempt.probeVersion,
    verdict: attempt.verdict,
    origin: ORIGINS.has(attempt.origin) ? attempt.origin : "unknown",
    executionKind: attempt.executionKind ?? null,
    modelContext: attempt.modelContext ?? null,
    startedAt: attempt.startedAt ?? null,
    finishedAt: attempt.finishedAt ?? null,
    durationMs: attempt.durationMs ?? null,
    tokens: Number.isFinite(attempt.tokens) && attempt.tokens >= 0 ? attempt.tokens : null,
    cost: attempt.cost ?? null,
    error: attempt.error ?? null,
    failedChecks: Array.isArray(attempt.failedChecks) ? attempt.failedChecks.map(failedCheckName).filter(Boolean).slice(0, 10) : [],
    artifactRefs: Array.isArray(attempt.artifactRefs) ? [...attempt.artifactRefs] : [],
    validatorId: attempt.validatorId ?? null,
    validatorVersion: attempt.validatorVersion ?? null,
    ...(attempt.identity == null ? {} : { identity: { ...attempt.identity, ...(attempt.identity.sessionRef ? { sessionRef: { ...attempt.identity.sessionRef } } : {}), ...(Array.isArray(attempt.identity.observedModels) ? { observedModels: attempt.identity.observedModels.map(item => ({ ...item })) } : {}) } })
  };
}

/** @param {RoleAptitudeAttempt} validated */
function labelForValidated(validated) {
  const source = validated.origin === "operational"
    ? "operativa"
    : validated.origin === "synthetic"
      ? "sintética (no habilita producción)"
      : "origen desconocido";
  if (validated.verdict === "pass") {
    return `Evidencia propia: apto (${validated.probeId} v${validated.probeVersion}, ${source})`;
  }
  return `No superó la prueba ${validated.probeId} (${source})`;
}

/**
 * Whether a validated verdict may admit a real model into owned-evidence
 * competition. Labeling origin operational is not enough — only a
 * real-bridge executionKind enables production. Synthetic/unknown/test-double
 * never enable (unless allowSynthetic for offline harnesses).
 * @param {RoleAptitudeAttempt|null|undefined} attempt
 * @param {{ allowSynthetic?: boolean }} [options]
 */
export function isProductionEnablingEvidence(attempt, options = {}) {
  if (!attempt || attempt.verdict !== "pass") return false;
  if (attempt.origin === "operational" && attempt.executionKind === "real-bridge") return true;
  if (options.allowSynthetic === true && attempt.origin === "synthetic") return true;
  return false;
}

/**
 * In-memory owned-evidence store.
 */
export function createRoleAptitudeEvidenceStore() {
  /** @type {Map<string, {history: RoleAptitudeAttempt[], lastAttempt: RoleAptitudeAttempt|null, validatedVerdict: RoleAptitudeAttempt|null}>} */
  const entries = new Map();

  function entryFor(keyParts) {
    const key = evidenceKey(keyParts);
    let entry = entries.get(key);
    if (!entry) {
      entry = { history: [], lastAttempt: null, validatedVerdict: null };
      entries.set(key, entry);
    }
    return entry;
  }

  function keyPartsFrom(identity, role, probeId, probeVersion, accountKey) {
    return {
      adapterId: identity.adapterId,
      modelId: identity.modelId,
      accountKey: accountKey ?? identity.accountKey,
      role,
      probeId,
      probeVersion
    };
  }

  return {
    /** @param {RoleAptitudeAttempt} attempt */
    recordAttempt(attempt) {
      if (!attempt?.adapterId || !attempt?.modelId || !attempt?.role || !attempt?.probeId || !attempt?.probeVersion) {
        throw new Error("role-aptitude-evidence: attempt missing identity or probe fields");
      }
      if (!["pending", "pass", "fail", "error"].includes(attempt.verdict)) {
        throw new Error(`role-aptitude-evidence: invalid verdict "${attempt.verdict}"`);
      }
      if (attempt.identity != null) assertIdentity(attempt.identity);
      const stored = cloneAttempt(attempt);
      const entry = entryFor(stored);
      entry.history.push(stored);
      entry.lastAttempt = stored;
      if (VALIDATED_VERDICTS.has(stored.verdict)) {
        entry.validatedVerdict = stored;
      }
      return cloneAttempt(stored);
    },

    getLastAttempt(keyParts) {
      const entry = entries.get(evidenceKey(keyParts));
      return entry?.lastAttempt ? cloneAttempt(entry.lastAttempt) : null;
    },

    getValidatedVerdict(keyParts) {
      const entry = entries.get(evidenceKey(keyParts));
      return entry?.validatedVerdict ? cloneAttempt(entry.validatedVerdict) : null;
    },

    /**
     * Validated pass that may enable production competition for this exact
     * account/probe version. Synthetic/unknown never qualify unless explicitly allowed.
     */
    getProductionEnablingPass(keyParts, options = {}) {
      const validated = this.getValidatedVerdict(keyParts);
      return isProductionEnablingEvidence(validated, options) ? validated : null;
    },

    listHistory(keyParts) {
      const entry = entries.get(evidenceKey(keyParts));
      if (!entry) return [];
      return entry.history.map(cloneAttempt);
    },

    projectRoleEvidence(identity, role, probeId, probeVersion, accountKey = null) {
      const keyParts = keyPartsFrom(identity, role, probeId, probeVersion, accountKey);
      const entry = entries.get(evidenceKey(keyParts));
      const validated = entry?.validatedVerdict ? cloneAttempt(entry.validatedVerdict) : null;
      const lastAttempt = entry?.lastAttempt ? cloneAttempt(entry.lastAttempt) : null;

      if (validated) {
        return {
          status: validated.verdict,
          labelEs: labelForValidated(validated),
          validated,
          lastAttempt,
          productionEnabling: isProductionEnablingEvidence(validated)
        };
      }

      if (lastAttempt?.verdict === "error") {
        return {
          status: "error",
          labelEs: "Evaluación interrumpida — sigue pendiente",
          validated: null,
          lastAttempt,
          productionEnabling: false
        };
      }

      return {
        status: "pending",
        labelEs: "Sin evidencia propia aún",
        validated: null,
        lastAttempt,
        productionEnabling: false
      };
    }
  };
}

export { evidenceKey, normalizeAccountKey };

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).filter(key => value[key] !== undefined).sort()
      .map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/** sha256 over key-sorted JSON, so equal data hashes equal regardless of property order. */
export function stableDigest(value) {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

/**
 * Validator reasons may interpolate model-controlled values (written paths,
 * "got" values, thrown messages). Keep only the fixed rule text before them.
 * @param {unknown} reason
 */
export function failedCheckName(reason) {
  return String(reason ?? "")
    .split(/:\s| got |\s\(|\n/)[0]
    .replace(/^(forbidden edit|edited forbidden path) (?!outside editablePaths$).*$/, "$1")
    .trim()
    .slice(0, 120);
}

// Free-form errors, modelContext (authorization id), and artifact references may
// contain provider output or secrets. Only typed result metadata crosses disk.
function persistentAttempt(attempt) {
  const stored = cloneAttempt(attempt);
  const { modelContext, error, artifactRefs, ...metadata } = stored;
  const identifiers = ["adapterId", "modelId", "accountKey", "role", "probeId", "probeVersion"];
  if (identifiers.some(key => typeof metadata[key] !== "string" || !metadata[key]) ||
      !["pending", "pass", "fail", "error"].includes(metadata.verdict)) {
    throw new Error("role-aptitude-evidence: invalid persisted attempt");
  }
  for (const key of ["executionKind", "startedAt", "finishedAt", "validatorId", "validatorVersion"]) {
    if (metadata[key] !== null && typeof metadata[key] !== "string") {
      throw new Error(`role-aptitude-evidence: invalid ${key}`);
    }
  }
  for (const key of ["durationMs", "cost"]) {
    if (metadata[key] !== null && (!Number.isFinite(metadata[key]) || metadata[key] < 0)) {
      throw new Error(`role-aptitude-evidence: invalid ${key}`);
    }
  }
  if (metadata.identity !== undefined) assertIdentity(metadata.identity);
  return metadata;
}

/**
 * Explicit, read-only contract for the persisted evidence file. Never throws and never turns a failure into rows:
 *   { ok: true, attempts }                       validated, normalized rows (no free-form error text);
 *   { ok: false, code: "missing", detail }       no file yet (legitimate: no evidence recorded);
 *   { ok: false, code: "unreadable", detail }    the file could not be read (permissions, directory, I/O);
 *   { ok: false, code: "corrupt", detail }       bytes are not JSON (includes truncated and empty files);
 *   { ok: false, code: "schema_mismatch", detail } JSON of another schema, or a row that fails validation.
 * `detail` is a fixed code or message, never file content. Callers decide policy: the persistent store refuses
 * writes on any non-missing failure and the planner reader maps it to PENDING evidence_unreadable (fail closed).
 * @param {string} path
 * @param {{ readFile?: (path: string, encoding: string) => Promise<string> }} [deps]
 */
export async function readEvidenceFile(path, { readFile: read = readFile } = {}) {
  let bytes;
  try { bytes = await read(path, "utf8"); }
  catch (error) {
    if (error?.code === "ENOENT") return { ok: false, code: "missing", detail: "no evidence file yet" };
    return { ok: false, code: "unreadable", detail: typeof error?.code === "string" ? error.code : "read_failed" };
  }
  let data;
  try { data = JSON.parse(bytes); }
  catch { return { ok: false, code: "corrupt", detail: "evidence file is not valid JSON" }; }
  if (data?.schemaVersion !== 1 || !Array.isArray(data.attempts)) {
    return { ok: false, code: "schema_mismatch", detail: "unsupported evidence schema" };
  }
  try { return { ok: true, attempts: data.attempts.map(persistentAttempt) }; }
  catch (error) { return { ok: false, code: "schema_mismatch", detail: String(error?.message ?? "invalid evidence row").slice(0, 200) }; }
}

const readFailure = result => Object.assign(new Error(`${result.code}: ${result.detail}`), { code: result.code });

/**
 * Same synchronous evidence interface, plus flush(): await it before exit or
 * opening a separate instance. Flush re-reads disk so sequential writers do not
 * discard evidence loaded since construction. Atomic publish is not a lock;
 * independent simultaneous processes must not write this file concurrently.
 */
export async function createPersistentRoleAptitudeEvidenceStore({
  homeDir = resolveHomeDir(), atomicWriteDeps
} = {}) {
  const path = harnessHomePaths(homeDir).roleAptitudeEvidencePath;
  const store = createRoleAptitudeEvidenceStore();
  let readError = null;
  const loaded = await readEvidenceFile(path);
  if (loaded.ok) for (const row of loaded.attempts) store.recordAttempt(row);
  else if (loaded.code !== "missing") readError = readFailure(loaded);
  const readStatus = () => (readError
    ? { ok: false, code: readError.code, detail: readError.message.slice(readError.code.length + 2) }
    : { ok: true, missing: !loaded.ok });
  const refuse = cause => new Error(
    "role-aptitude-evidence: corrupt or unreadable evidence file; writes refused until fixed or moved",
    { cause }
  );
  let pending = [];
  let writing = Promise.resolve();
  return {
    ...store,
    /** Explicit outcome of the load at construction: { ok: true, missing } or { ok: false, code, detail }. */
    readStatus,
    recordAttempt(attempt) {
      if (readError) throw refuse(readError);
      const row = persistentAttempt(attempt);
      const recorded = store.recordAttempt(attempt);
      pending.push(row);
      return recorded;
    },
    flush() {
      const rows = pending;
      pending = [];
      writing = writing.then(async () => {
        if (!rows.length) return;
        const current = await readEvidenceFile(path);
        if (!current.ok && current.code !== "missing") throw refuse(readFailure(current));
        const existing = current.ok ? current.attempts : [];
        await mkdir(dirname(path), { recursive: true });
        await writeAtomicJson(path, { schemaVersion: 1, attempts: [...existing, ...rows] }, atomicWriteDeps);
      });
      return writing;
    }
  };
}
