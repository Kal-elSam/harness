// Read-only qualification state for a (candidate, role, probe contract) triple.
//
// Vocabulary (one meaning each, never mixed):
//   QUALIFIED            current, validated, operational real-bridge pass that meets the role contract.
//   NOT_QUALIFIED        current, validated, operational fail for the CURRENT probe and validator version.
//   PENDING_QUALIFICATION everything else: missing, insufficient, stale, wrong-account, non-operational,
//                         technical error, timeout, unreadable store. The precise cause stays in `reason`.
// Absence of evidence is never an aptitude failure and a timeout or error is never a verdict.
// Only QUALIFIED may later enable production eligibility; this module adds no consumer in the router or
// strategy layers. PENDING may take part in probe planning only. It never writes, migrates or merges records.
//
// Age: there is no age limit by default (a validated pass stays reusable). Callers may pass an explicit
// `maxAgeMs` to the evidence reader; older validated rows then become PENDING `stale_age`.
//
// Role identity: evidence is keyed by the probe's role name. Role names were renamed after evidence was
// stored (see ROLE_ALIAS_TABLE). Aliases DEFAULT to no equivalence; only an entry with `equivalent: true`
// and an explicit list of probe versions makes alias-keyed evidence count, and nothing is rewritten.

import { createHash } from "node:crypto";
import { readFile as nodeReadFile } from "node:fs/promises";
import { harnessHomePaths, resolveHomeDir } from "../paths.js";
import { createRoleAptitudeEvidenceStore, normalizeAccountKey } from "./role-aptitude-evidence.js";

export const APTITUDE_STATES = Object.freeze({
  QUALIFIED: "QUALIFIED",
  NOT_QUALIFIED: "NOT_QUALIFIED",
  PENDING: "PENDING_QUALIFICATION"
});

export const PENDING_REASONS = Object.freeze([
  "no_evidence", "insufficient_evidence", "stale_probe_version", "stale_validator_version", "account_mismatch",
  "non_operational_origin", "technical_error", "timeout", "evidence_unreadable", "stale_age"
]);

/**
 * Versioned role-identity aliases. Default stance: NOT equivalent. An entry becomes effective only when
 * `equivalent` is true and the evidence's probe version is listed in `probeVersions`.
 * Observed discrepancy (stored rows keyed by the pre-split role names, current probes keyed by the new ones):
 *   "Debugger" -> "Debugger (fix)" (probe debugger.root-cause, same probe id/version/validator, role label renamed);
 *   "Tester"   -> "Test Runner"    (probe tester.edge-coverage, same renaming commit).
 */
export const ROLE_ALIAS_TABLE = Object.freeze({
  version: "1",
  entries: Object.freeze([
    Object.freeze({
      alias: "Debugger", canonical: "Debugger (fix)", equivalent: false, probeVersions: Object.freeze([]),
      reason: "semantics changed (diagnosis vs fix) unverified"
    }),
    Object.freeze({
      alias: "Tester", canonical: "Test Runner", equivalent: false, probeVersions: Object.freeze([]),
      reason: "semantics changed (tester split into execution and quality seats) unverified"
    })
  ])
});

const declared = (entry, probeVersion) => entry.equivalent === true
  && (entry.probeVersions ?? []).map(String).includes(String(probeVersion));

/** Canonical role id for evidence recorded under `roleName`; unchanged unless an alias is declared equivalent. */
export function canonicalRoleId(roleName, probeVersion, table = ROLE_ALIAS_TABLE) {
  const entry = (table?.entries ?? []).find(item => item.alias === roleName && declared(item, probeVersion));
  return entry ? entry.canonical : roleName;
}

/** Role names whose stored evidence counts for `role` at `probeVersion` (the role itself first). */
export function evidenceRoleNames(role, probeVersion, table = ROLE_ALIAS_TABLE) {
  return [role, ...(table?.entries ?? []).filter(item => item.canonical === role && declared(item, probeVersion)).map(item => item.alias)];
}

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

/** Reader over an array of stored attempts (file order = chronological order). */
export function evidenceReaderFromAttempts(rows, { accountKey = "default", maxAgeMs = null, now = () => Date.now() } = {}) {
  const attempts = Array.isArray(rows) ? rows : [];
  return {
    readable: true,
    accountKey: normalizeAccountKey(accountKey),
    maxAgeMs: Number.isFinite(maxAgeMs) && maxAgeMs > 0 ? maxAgeMs : null,
    now,
    attemptsFor: (adapterId, modelId) => attempts.filter(item => item?.adapterId === adapterId && item?.modelId === modelId)
  };
}

/** A reader that always reports an unreadable store: every state is PENDING `evidence_unreadable`. */
export function unreadableEvidenceReader(cause) {
  return {
    readable: false, accountKey: "default", maxAgeMs: null, now: () => Date.now(), attemptsFor: () => [],
    errorCode: typeof cause?.code === "string" ? cause.code : "read_failed"
  };
}

/**
 * Read the persistent evidence file WITHOUT writing and WITHOUT ever treating a failure as empty evidence.
 * ENOENT means "never written" (readable, no rows); any other failure, bad JSON, wrong schema or an invalid
 * row yields an unreadable reader. Row validation reuses the owned in-memory store.
 */
export async function readEvidenceReader({ homeDir = resolveHomeDir(), readFile = nodeReadFile, ...options } = {}) {
  const path = harnessHomePaths(homeDir).roleAptitudeEvidencePath;
  let text;
  try { text = await readFile(path, "utf8"); }
  catch (error) {
    return error?.code === "ENOENT" ? evidenceReaderFromAttempts([], options) : unreadableEvidenceReader(error);
  }
  try {
    const data = JSON.parse(text);
    if (data?.schemaVersion !== 1 || !Array.isArray(data.attempts)) throw new Error("unsupported evidence schema");
    const validator = createRoleAptitudeEvidenceStore();
    for (const attempt of data.attempts) validator.recordAttempt(attempt);
    return evidenceReaderFromAttempts(data.attempts, options);
  } catch (error) {
    return unreadableEvidenceReader(error);
  }
}

/** Only QUALIFIED can ever enable production eligibility. Exported for later use; nothing consumes it yet. */
export function isProductionEligibleState(value) {
  return (typeof value === "string" ? value : value?.state) === APTITUDE_STATES.QUALIFIED;
}

const pending = (reason, detail = {}) => ({ state: APTITUDE_STATES.PENDING, reason, detail });
const TIMEOUT = /timed?[\s-]*out|timeout/i;

function summarize(attempt) {
  return attempt ? {
    verdict: attempt.verdict, origin: attempt.origin ?? "unknown", executionKind: attempt.executionKind ?? null,
    probeVersion: attempt.probeVersion, validatorId: attempt.validatorId ?? null, validatorVersion: attempt.validatorVersion ?? null,
    accountKey: normalizeAccountKey(attempt.accountKey), role: attempt.role,
    finishedAt: attempt.finishedAt ?? null, durationMs: attempt.durationMs ?? null
  } : null;
}

const digestOf = (candidate, probe, attempt) => stableDigest({ adapterId: candidate.adapterId, modelId: candidate.modelId, probeId: probe.probeId, attempt: summarize(attempt) });

function classifyError(attempt) {
  if (attempt.errorKind === "timeout") return "timeout";
  // Persisted rows drop the free-form error, so a stored timeout can only be recognised by its text when kept.
  const text = [attempt.error, ...(Array.isArray(attempt.failedChecks) ? attempt.failedChecks : [])].filter(Boolean).join(" ");
  return TIMEOUT.test(text) ? "timeout" : "technical_error";
}

/**
 * @param {{ candidate: {adapterId: string, modelId: string}, role: string, probe: object, evidence: object,
 *   contract?: object, table?: object }} input
 * @returns {{ state: string, reason: string, detail: object }}
 */
export function aptitudeStateOf({ candidate, role, probe, evidence, contract, table = ROLE_ALIAS_TABLE } = {}) {
  const required = { probeId: probe?.probeId, probeVersion: probe?.probeVersion, validatorId: probe?.validatorId,
    validatorVersion: probe?.validatorVersion, ...(contract ?? {}) };
  let all;
  try {
    if (!evidence || evidence.readable !== true || typeof evidence.attemptsFor !== "function") {
      return pending("evidence_unreadable", { consulted: Boolean(evidence), attempts: 0, evidenceRef: stableDigest({ unreadable: true, candidate, probeId: required.probeId }) });
    }
    all = evidence.attemptsFor(candidate.adapterId, candidate.modelId);
    if (!Array.isArray(all)) throw new Error("attempts are not a list");
  } catch {
    return pending("evidence_unreadable", { consulted: true, attempts: 0, evidenceRef: stableDigest({ unreadable: true, candidate, probeId: required.probeId }) });
  }
  const account = normalizeAccountKey(evidence.accountKey);
  const names = evidenceRoleNames(role, required.probeVersion, table);
  const forProbe = all.filter(item => item.probeId === required.probeId);
  const ofRole = forProbe.filter(item => names.includes(item.role));
  const sameAccount = ofRole.filter(item => normalizeAccountKey(item.accountKey) === account);
  const current = sameAccount.filter(item => String(item.probeVersion) === String(required.probeVersion));
  const validatorOk = item => (item.validatorId == null || item.validatorId === required.validatorId)
    && (item.validatorVersion == null || String(item.validatorVersion) === String(required.validatorVersion));
  const base = { attempts: current.length, latestVerdict: current.at(-1)?.verdict ?? null };
  // Rows stored under a role name that is NOT declared equivalent stay visible but never count.
  const historical = [...new Set(forProbe.filter(item => !names.includes(item.role)
    && (table?.entries ?? []).some(entry => entry.alias === item.role && entry.canonical === role)).map(item => item.role))]
    .map(name => { const rows = forProbe.filter(item => item.role === name); return { role: name, equivalent: false, attempts: rows.length, latestVerdict: rows.at(-1).verdict }; });
  const withHistory = detail => (historical.length ? { ...detail, historicalUnderAlias: historical } : detail);

  const validated = current.filter(item => item.verdict === "pass" || item.verdict === "fail");
  const matching = validated.filter(validatorOk);
  const head = matching.at(-1);
  if (head) {
    const detail = withHistory({ ...base, evidenceRef: digestOf(candidate, required, head), finishedAt: head.finishedAt ?? null });
    const aged = evidence.maxAgeMs != null && Number.isFinite(Date.parse(head.finishedAt))
      && Number(evidence.now()) - Date.parse(head.finishedAt) > evidence.maxAgeMs;
    if (aged) return pending("stale_age", detail);
    if (head.origin !== "operational") return pending("non_operational_origin", detail);
    if (head.verdict === "fail") return { state: APTITUDE_STATES.NOT_QUALIFIED, reason: "validated_fail_current_version", detail };
    if (head.executionKind !== "real-bridge") return pending("non_operational_origin", detail);
    return { state: APTITUDE_STATES.QUALIFIED, reason: "validated_pass_current_contract", detail };
  }
  if (validated.length) return pending("stale_validator_version", withHistory({ ...base, evidenceRef: digestOf(candidate, required, validated.at(-1)) }));
  const last = current.at(-1);
  if (last) {
    const reason = last.verdict === "error" ? classifyError(last) : "insufficient_evidence";
    return pending(reason, withHistory({ ...base, evidenceRef: digestOf(candidate, required, last) }));
  }
  const otherAccount = ofRole.filter(item => String(item.probeVersion) === String(required.probeVersion));
  if (otherAccount.length) return pending("account_mismatch", withHistory({ attempts: 0, latestVerdict: null, evidenceRef: digestOf(candidate, required, otherAccount.at(-1)) }));
  if (sameAccount.length) return pending("stale_probe_version", withHistory({ attempts: 0, latestVerdict: null, evidenceRef: digestOf(candidate, required, sameAccount.at(-1)) }));
  return pending("no_evidence", withHistory({ attempts: 0, latestVerdict: null, evidenceRef: stableDigest({ none: true, candidate, probeId: required.probeId, probeVersion: required.probeVersion }) }));
}
