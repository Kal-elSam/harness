// Read-only qualification state for a (candidate, role, probe contract) triple.
//
// Vocabulary (one meaning each, never mixed):
//   QUALIFIED            current, validated, operational real-bridge pass that meets the role contract.
//   NOT_QUALIFIED        current, validated, operational fail for the CURRENT probe and validator version.
//   PENDING_QUALIFICATION everything else: missing, insufficient, stale, wrong-account, non-operational,
//                         technical error, timeout, unreadable store. The precise cause stays in `reason`.
// Absence of evidence is never an aptitude failure and a timeout or error is never a verdict.
// Identity: a row written with an `identity` object (requested/served model, source, confidence) is QUALIFIED only when the
// provider confirmed the served model and it equals the requested one; otherwise PENDING `identity_unconfirmed` or
// `identity_mismatch` (a confirmed-but-different or a `mismatch` identity). "Confirmed" can be client-reported evidence only. A row without `identity` is historical: it is never reinterpreted and no identity is inferred for it.
// Only QUALIFIED may later enable production eligibility; this module adds no consumer in the router or
// strategy layers. PENDING may take part in probe planning only. It never writes, migrates or merges records.
//
// Age: there is no age limit by default (a validated pass stays reusable). Callers may pass an explicit
// `maxAgeMs` to the evidence reader; older validated rows then become PENDING `stale_age`.
//
// Role identity: evidence is keyed by the probe's role name. Role names were renamed after evidence was
// stored (see ROLE_ALIAS_TABLE). Equivalence is never asserted: an entry counts only when it is `equivalent: true`,
// names the probe id and versions, and carries the `contractDigest` of the evaluation contract, AND that digest
// equals the digest recomputed from the CURRENT probe definition at evaluation time. A changed prompt, editable
// path set, fixture, validator version or validator code therefore turns the alias off by itself (fail closed).
// Alias-keyed rows are never rewritten or migrated and keep their provenance (`viaAlias`).
//
// Evaluation contract (what is graded; the role LABEL is deliberately not part of it): probe id, probe version,
// validator id and version, prompt digest, editable paths, fixture id, expected file and artifact, extra workspace
// dir, a content digest of the whole fixture directory (workspace, extras and expected answers) and a digest of the
// validator function source. Limit: helper functions the validator calls are not in the source digest; the
// validator version is the declared bump rule for them.
//
// Store reads go through the one read contract of role-aptitude-evidence.js (readEvidenceFile); this module has no
// parser of its own. A missing file means "no evidence yet"; every other failure is PENDING `evidence_unreadable`.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile as nodeReadFile } from "node:fs/promises";
import { join } from "node:path";
import { harnessHomePaths, resolveHomeDir } from "../paths.js";
import { identityPermitsApproval, normalizeAccountKey, readEvidenceFile, stableDigest } from "./role-aptitude-evidence.js";

export { stableDigest };
import { ROLE_APTITUDE_FIXTURES_ROOT, listRelativeFiles } from "./role-aptitude-probes.js";
import {
  validateArchitect, validateBuilder, validateDebugger, validateExplorer, validateResearcher, validateReviewer, validateTester
} from "./role-aptitude-validators.js";

export const APTITUDE_STATES = Object.freeze({
  QUALIFIED: "QUALIFIED",
  NOT_QUALIFIED: "NOT_QUALIFIED",
  PENDING: "PENDING_QUALIFICATION"
});

export const PENDING_REASONS = Object.freeze([
  "no_evidence", "insufficient_evidence", "stale_probe_version", "stale_validator_version", "account_mismatch",
  "non_operational_origin", "technical_error", "timeout", "evidence_unreadable", "stale_age",
  "identity_unconfirmed", "identity_mismatch"
]);

// Demonstration of equivalence (T42): the evaluation contract was recomputed from the tree BEFORE the rename commit
// (2ffeb01b6^, git archive into a scratch directory) and from the current tree with the same function. Every part
// below was byte-identical; only the role label changed (and run metadata `role` passed to the launcher, which is
// not model-visible). The stored rows (2026-10-20) post-date the last change of the probe, fixture and validator
// source (3c9073138 and 357f3a7e4), so they were produced under exactly this contract.
const PROOF = (probeId, contractDigest) => Object.freeze({
  before: Object.freeze({ commit: "2ffeb01b6^", probeId, contractDigest }),
  after: Object.freeze({ commit: "2ffeb01b6", probeId, contractDigest }),
  identical: Object.freeze(["probeId", "probeVersion", "validatorId", "validatorVersion", "prompt", "editablePaths", "fixture", "expectedFile", "expectedArtifact", "validatorSource"]),
  diffSummary: "role label only: Debugger to Debugger (fix) and Tester to Test Runner in probe definitions, validator dispatch and answer-field tables; prompt, editable paths, fixture bytes, probe id/version, validator id/version and validator function source unchanged"
});

/**
 * Versioned role-identity aliases. An entry is effective only when `equivalent` is true, `probeId` matches, the
 * evidence's probe version is listed in `probeVersions` and `contractDigest` equals the digest recomputed from the
 * current probe. `proof` records how equivalence was demonstrated; it is documentation, never consulted.
 * Observed discrepancy: stored rows keyed by the pre-split role names, current probes keyed by the new ones.
 */
export const ROLE_ALIAS_TABLE = Object.freeze({
  version: "2",
  entries: Object.freeze([
    Object.freeze({
      alias: "Debugger", canonical: "Debugger (fix)", equivalent: true, probeId: "debugger.root-cause-v1", probeVersions: Object.freeze(["2"]),
      contractDigest: "44f41ee35bcc44c9f308dfd5d630324a45fad8f4acd74f0ac1afe919851ca20f",
      reason: "the role rename changed only the label; the graded contract is identical before and after",
      proof: PROOF("debugger.root-cause-v1", "44f41ee35bcc44c9f308dfd5d630324a45fad8f4acd74f0ac1afe919851ca20f")
    }),
    Object.freeze({
      alias: "Tester", canonical: "Test Runner", equivalent: true, probeId: "tester.edge-coverage-v1", probeVersions: Object.freeze(["1"]),
      contractDigest: "7c88695305e863b986cb5e27e85747db0342098500677c6b560d6dba0aec96e2",
      reason: "the role rename changed only the label; the graded contract is identical before and after",
      proof: PROOF("tester.edge-coverage-v1", "7c88695305e863b986cb5e27e85747db0342098500677c6b560d6dba0aec96e2")
    })
  ])
});

const declared = (entry, probeVersion, ref) => entry.equivalent === true
  && typeof entry.contractDigest === "string" && entry.contractDigest.length > 0
  && ref != null && entry.probeId === ref.probeId && entry.contractDigest === ref.digest
  && (entry.probeVersions ?? []).map(String).includes(String(probeVersion));

/** Canonical role id for evidence recorded under `roleName`; unchanged unless an alias is demonstrated for `ref`. */
export function canonicalRoleId(roleName, probeVersion, table = ROLE_ALIAS_TABLE, ref) {
  const entry = (table?.entries ?? []).find(item => item.alias === roleName && declared(item, probeVersion, ref));
  return entry ? entry.canonical : roleName;
}

/** Role names whose stored evidence counts for `role` at `probeVersion` (the role itself first). */
export function evidenceRoleNames(role, probeVersion, table = ROLE_ALIAS_TABLE, ref) {
  return [role, ...(table?.entries ?? []).filter(item => item.canonical === role && declared(item, probeVersion, ref)).map(item => item.alias)];
}

const sha256 = value => createHash("sha256").update(value).digest("hex");

/** The fields of a probe that define what is graded. The role label is not one of them. */
export function contractPartsOf(probe, { fixtureDigest = null, validatorDigest = null } = {}) {
  return {
    probeId: probe?.probeId ?? null,
    probeVersion: probe?.probeVersion == null ? null : String(probe.probeVersion),
    validatorId: probe?.validatorId ?? null,
    validatorVersion: probe?.validatorVersion == null ? null : String(probe.validatorVersion),
    fixtureId: probe?.fixtureId ?? null,
    expectedFile: probe?.expectedFile ?? null,
    expectedArtifact: probe?.expectedArtifact ?? null,
    workspaceExtraDir: probe?.workspaceExtraDir ?? null,
    editablePaths: [...(probe?.editablePaths ?? [])].sort(),
    promptDigest: typeof probe?.prompt === "string" ? sha256(probe.prompt) : null,
    fixtureDigest, validatorDigest
  };
}

export const contractDigestOf = (probe, parts) => stableDigest(contractPartsOf(probe, parts));

/** Content digest of every file under `dir` (relative path and bytes); null when the directory cannot be read. */
export function directoryDigest(dir) {
  try { return stableDigest(listRelativeFiles(dir).map(path => [path, sha256(readFileSync(join(dir, path)))])); }
  catch { return null; }
}

const VALIDATOR_FUNCTIONS = Object.freeze({
  "explorer.find-symbol-v1": validateExplorer, "architect.plan-fix-v1": validateArchitect, "builder.apply-fix-v1": validateBuilder,
  "debugger.root-cause-v1": validateDebugger, "tester.edge-coverage-v1": validateTester, "reviewer.findings-v1": validateReviewer,
  "researcher.sourced-evidence-v1": validateResearcher
});

/** Digest of the validator function source for a validator id; null when no function is registered for it. */
export const validatorSourceDigest = validatorId => (Object.hasOwn(VALIDATOR_FUNCTIONS, validatorId) ? sha256(VALIDATOR_FUNCTIONS[validatorId].toString()) : null);

const fixtureDigests = new Map();
const fixtureDigestOf = fixtureId => {
  if (typeof fixtureId !== "string" || !fixtureId) return null;
  if (!fixtureDigests.has(fixtureId)) fixtureDigests.set(fixtureId, directoryDigest(join(ROLE_APTITUDE_FIXTURES_ROOT, fixtureId)));
  return fixtureDigests.get(fixtureId);
};

/** Evaluation-contract digest of the CURRENT probe definition, recomputed from the repository files. */
export const currentContractDigest = probe => contractDigestOf(probe, {
  fixtureDigest: fixtureDigestOf(probe?.fixtureId), validatorDigest: validatorSourceDigest(probe?.validatorId)
});

const aliasRefFor = (role, probe, table) => ((table?.entries ?? []).some(entry => entry.canonical === role && entry.equivalent === true)
  ? { probeId: probe?.probeId, digest: currentContractDigest(probe) } : undefined);

/** Reader over an array of stored attempts (file order = chronological order). */
export function evidenceReaderFromAttempts(rows, { accountKey = "default", maxAgeMs = null, now = () => Date.now(), storeStatus = "present" } = {}) {
  const attempts = Array.isArray(rows) ? rows : [];
  return {
    readable: true, storeStatus,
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
    storeStatus: "unreadable", errorCode: typeof cause?.code === "string" ? cause.code : "read_failed",
    ...(typeof cause?.detail === "string" ? { errorDetail: cause.detail } : {})
  };
}

/**
 * Read the persistent evidence file WITHOUT writing and WITHOUT ever treating a failure as empty evidence, through
 * the store's own read contract (readEvidenceFile). A missing file means "never written" (readable, no rows,
 * storeStatus "missing"); every other failure yields an unreadable reader that carries the contract's code.
 */
export async function readEvidenceReader({ homeDir = resolveHomeDir(), readFile = nodeReadFile, ...options } = {}) {
  const result = await readEvidenceFile(harnessHomePaths(homeDir).roleAptitudeEvidencePath, { readFile });
  if (result.ok) return evidenceReaderFromAttempts(result.attempts, options);
  if (result.code === "missing") return evidenceReaderFromAttempts([], { ...options, storeStatus: "missing" });
  return unreadableEvidenceReader({ code: result.code, detail: result.detail });
}

/** Only QUALIFIED can ever enable production eligibility. Exported for later use; nothing consumes it yet. */
export function isProductionEligibleState(value) {
  return (typeof value === "string" ? value : value?.state) === APTITUDE_STATES.QUALIFIED;
}

/**
 * Compact identity facts of one stored row, as the planner needs them. `condition` is what the row recorded about the
 * identity capability and probe contract in force when the attempt ran (absent on rows written before it existed).
 */
function identityDetailOf(identity) {
  const recorded = identity?.identityCondition;
  return {
    identityConfidence: identity?.identityConfidence ?? null, identitySource: identity?.identitySource ?? null,
    adapterVersion: identity?.adapterVersion ?? null,
    ...(typeof identity?.identityReason === "string" ? { identityReason: identity.identityReason } : {}),
    ...(Array.isArray(identity?.observedModels) ? { observedModels: identity.observedModels.map(item => ({ ...item })) } : {}),
    ...(recorded && typeof recorded === "object" ? { condition: { source: recorded.source, version: recorded.version, ...(recorded.contractDigest === undefined ? {} : { contractDigest: recorded.contractDigest }) } } : {})
  };
}

const CONDITION_FIELDS = ["source", "version", "adapterVersion", "contractDigest"];

/**
 * Compare the condition under which an unconfirmed-identity attempt ran with the one in force now: the adapter's
 * declared served-identity source and version, the adapter version and the probe contract digest. Information missing
 * on either side is never a change (a row that recorded nothing is treated as unchanged); `source: null` IS a value
 * ("no source declared"). Pure: no evidence is read or written.
 * @param {{ adapterVersion?: string|null, condition?: object }} recorded identity detail of the attempt
 * @param {{ source?: string|null, version?: string, adapterVersion?: string|null, contractDigest?: string }} current
 * @returns {{ unchanged: boolean, changed: string[], recorded: boolean, atAttempt: object, current: object }}
 */
export function identityConditionChange(recorded, current) {
  const row = recorded?.identityCondition ?? recorded?.condition ?? null;
  const before = { source: row?.source, version: row?.version, adapterVersion: recorded?.adapterVersion ?? undefined, contractDigest: row?.contractDigest };
  const now = Object.fromEntries(CONDITION_FIELDS.map(name => [name, current?.[name]]));
  const changed = CONDITION_FIELDS.filter(name => before[name] !== undefined && now[name] !== undefined && before[name] !== now[name]);
  const shown = values => Object.fromEntries(CONDITION_FIELDS.map(name => [name, values[name] === undefined ? null : values[name]]));
  return { unchanged: changed.length === 0, changed, recorded: row != null, atAttempt: shown(before), current: shown(now) };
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

// Evidence digests identify the model by adapter and model id only: price, quota or catalog drift on the candidate object must never move them.
const identityOf = candidate => ({ adapterId: candidate?.adapterId, modelId: candidate?.modelId });
const digestOf = (candidate, probe, attempt) => stableDigest({ ...identityOf(candidate), probeId: probe.probeId, attempt: summarize(attempt) });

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
      return pending("evidence_unreadable", { consulted: Boolean(evidence), attempts: 0, evidenceRef: stableDigest({ unreadable: true, candidate: identityOf(candidate), probeId: required.probeId }) });
    }
    all = evidence.attemptsFor(candidate.adapterId, candidate.modelId);
    if (!Array.isArray(all)) throw new Error("attempts are not a list");
  } catch {
    return pending("evidence_unreadable", { consulted: true, attempts: 0, evidenceRef: stableDigest({ unreadable: true, candidate: identityOf(candidate), probeId: required.probeId }) });
  }
  const account = normalizeAccountKey(evidence.accountKey);
  const ref = aliasRefFor(role, probe, table);
  const names = evidenceRoleNames(role, required.probeVersion, table, ref);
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
    const viaAlias = head.role !== role ? { alias: head.role, canonical: role, probeId: required.probeId, probeVersion: String(required.probeVersion), contractDigest: ref?.digest ?? null } : null;
    const detail = withHistory({ ...base, evidenceRef: digestOf(candidate, required, head), finishedAt: head.finishedAt ?? null, ...(viaAlias ? { viaAlias } : {}) });
    const aged = evidence.maxAgeMs != null && Number.isFinite(Date.parse(head.finishedAt))
      && Number(evidence.now()) - Date.parse(head.finishedAt) > evidence.maxAgeMs;
    if (aged) return pending("stale_age", detail);
    if (head.origin !== "operational") return pending("non_operational_origin", detail);
    if (head.verdict === "fail") return { state: APTITUDE_STATES.NOT_QUALIFIED, reason: "validated_fail_current_version", detail };
    if (head.executionKind !== "real-bridge") return pending("non_operational_origin", detail);
    // Rows written since identity capture only: a pass counts when the provider confirmed it ran the model that was requested.
    // A row without `identity` is historical and is never reinterpreted (and no identity is inferred for it).
    if (!identityPermitsApproval(head.identity)) {
      // The identity facts of the deciding row travel with the state so a planner can tell what was already acquired.
      return pending(head.identity.identityConfidence === "unconfirmed" ? "identity_unconfirmed" : "identity_mismatch", { ...detail, identity: identityDetailOf(head.identity) });
    }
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
  return pending("no_evidence", withHistory({ attempts: 0, latestVerdict: null, evidenceRef: stableDigest({ none: true, candidate: identityOf(candidate), probeId: required.probeId, probeVersion: required.probeVersion }) }));
}
