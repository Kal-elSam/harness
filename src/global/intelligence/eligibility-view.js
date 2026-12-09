// F5: three separate, verifiable answers where the router used to say "qualified" for all of them.
//
//   capabilityEligible  Is the model's capability for this role established? Role-class gate (modelRoleCompatibility)
//                       plus the evidence coverage of the role's required signals. A required signal that nobody
//                       measured for this model makes the state `unknown`: unknown capability can justify an
//                       evaluation, never productive eligibility by omission.
//   aptitudeQualified   Did a validated role probe qualify the model? Read from the evidence record the caller passes in
//                       (this module never reads the persistent aptitude store). `none` means no record was supplied;
//                       it is not NOT_QUALIFIED.
//   executionEligible   Can Kairo launch it now? Only operational gates: access, identity, containment, provider
//                       contract, band, quota, billing (slice 1: a model billing does not admit) and generation (slice 10:
//                       superseded and not justified_legacy). billing and generation were added by Official Team Readiness
//                       T10, additive to kairo.eligibility/v1. A gate the caller does not evaluate is reported as unevaluated
//                       (ok: null), never as passed; `eligible` is true only when every gate was evaluated and passed, false
//                       when an evaluated gate failed and null (status "incomplete") otherwise.
//
// The module is pure and additive: it never changes the state fields it is derived from. The reason codes are stable
// identifiers; the legacy human strings ("unqualified", "outside band", ...) keep their place next to them.

export const ELIGIBILITY_SCHEMA = "kairo.eligibility/v1";

export const ELIGIBILITY_REASON = Object.freeze({
  OUTSIDE_BAND: "outside_band",
  CAPABILITY_INELIGIBLE: "capability_ineligible",
  CAPABILITY_UNKNOWN: "capability_unknown",
  NO_APTITUDE_EVIDENCE: "no_aptitude_evidence",
  PROVIDER_UNITY_VETO: "provider_unity_veto",
  NOT_ENTITLED: "not_entitled",
  ENTITLEMENT_UNVERIFIED: "entitlement_unverified",
  ENTITLEMENT_TEMPORARY: "entitlement_temporary",
  QUOTA_EXHAUSTED: "quota_exhausted"
});

export const EXECUTION_GATES = Object.freeze(["access", "identity", "containment", "providerContract", "band", "quota", "billing", "generation"]);

/** The four computed dimensions of one candidate (slice 8 minimum, C7), in this order. */
export const CANDIDATE_DIMENSIONS = Object.freeze(["published", "discovered", "entitled", "eligible"]);

// modelRoleCompatibility reasons that mean "this class of model does not belong in this role's band".
const BAND_REASONS = new Set(["frontier_labor", "authority_requires_frontier", "frontier_non_authority"]);

/**
 * The per-signal coverage the approved seat recorded (decisionEvidence.coverage: capability -> {have, active, comparable}).
 * `thin` lists signals that exist but fall below the comparability floor; they are evidence, not a missing signal.
 * @returns {{present: string[], missing: string[], thin: string[]}|null}
 */
export function coverageFromDecisionEvidence(decisionEvidence) {
  const coverage = decisionEvidence?.coverage;
  if (!coverage || typeof coverage !== "object") return null;
  const entries = Object.entries(coverage);
  if (!entries.length) return null;
  return {
    present: entries.filter(([, row]) => (row?.have ?? 0) > 0).map(([capability]) => capability),
    missing: entries.filter(([, row]) => !((row?.have ?? 0) > 0)).map(([capability]) => capability),
    thin: entries.filter(([, row]) => (row?.have ?? 0) > 0 && row?.comparable === false).map(([capability]) => capability)
  };
}

/**
 * @param {{compatibility?: {compatible: boolean, reason: string|null}|null, coverage?: {present?: string[], missing?: string[], thin?: string[]}|null, evidenceStatus?: string|null}} input
 * @returns {{state: "eligible"|"ineligible"|"unknown", reasons: Array<{code: string, detail: string|null}>, evidence: object[]}}
 */
export function capabilityEligibility({ compatibility = null, coverage = null, evidenceStatus = null } = {}) {
  const evidence = [];
  if (compatibility) evidence.push({ kind: "role_class_gate", compatible: compatibility.compatible === true, reason: compatibility.reason ?? null });
  if (coverage) evidence.push({ kind: "signal_coverage", present: [...(coverage.present ?? [])], missing: [...(coverage.missing ?? [])], thin: [...(coverage.thin ?? [])] });
  if (evidenceStatus) evidence.push({ kind: "evidence_status", status: evidenceStatus });
  if (compatibility && compatibility.compatible !== true) {
    const code = BAND_REASONS.has(compatibility.reason) ? ELIGIBILITY_REASON.OUTSIDE_BAND : ELIGIBILITY_REASON.CAPABILITY_INELIGIBLE;
    return { state: "ineligible", reasons: [{ code, detail: compatibility.reason ?? null }], evidence };
  }
  if (coverage?.missing?.length) {
    return { state: "unknown", reasons: [{ code: ELIGIBILITY_REASON.CAPABILITY_UNKNOWN, detail: `no measurement for: ${coverage.missing.join(", ")}` }], evidence };
  }
  // Without a per-signal coverage the catalog evidence status is the only statement: anything but fully scored is unknown.
  if (!coverage && (evidenceStatus === "partial" || evidenceStatus === "unscored")) {
    return { state: "unknown", reasons: [{ code: ELIGIBILITY_REASON.CAPABILITY_UNKNOWN, detail: `catalog evidence is ${evidenceStatus}` }], evidence };
  }
  if (!coverage && !evidenceStatus) {
    return { state: "unknown", reasons: [{ code: ELIGIBILITY_REASON.CAPABILITY_UNKNOWN, detail: "no evidence coverage was supplied" }], evidence };
  }
  return { state: "eligible", reasons: [], evidence };
}

const APTITUDE_ALIASES = Object.freeze({ QUALIFIED: "QUALIFIED", NOT_QUALIFIED: "NOT_QUALIFIED", PENDING: "PENDING", PENDING_QUALIFICATION: "PENDING" });

/**
 * @param {{state?: string, verdict?: string, reason?: string, probeId?: string, probeVersion?: string|number, validatorVersion?: string|number, accountKey?: string}|null} record
 * @returns {{state: "QUALIFIED"|"NOT_QUALIFIED"|"PENDING"|"none", evidenceRef: object|null, reason: string|null}}
 */
export function aptitudeQualification(record = null) {
  if (!record || typeof record !== "object") return { state: "none", evidenceRef: null, reason: ELIGIBILITY_REASON.NO_APTITUDE_EVIDENCE };
  const state = APTITUDE_ALIASES[record.state] ?? (record.verdict === "pass" ? "QUALIFIED" : record.verdict === "fail" ? "NOT_QUALIFIED" : null);
  if (!state) return { state: "none", evidenceRef: null, reason: ELIGIBILITY_REASON.NO_APTITUDE_EVIDENCE };
  const evidenceRef = Object.fromEntries(["probeId", "probeVersion", "validatorId", "validatorVersion", "accountKey", "origin"]
    .filter(key => record[key] != null).map(key => [key, record[key]]));
  return { state, evidenceRef: Object.keys(evidenceRef).length ? evidenceRef : null, reason: state === "PENDING" ? record.reason ?? null : null };
}

/**
 * `eligible` is three-valued so a consumer reading only that field never sees a pass the route did not prove:
 *   false  an evaluated gate failed (status "ineligible");
 *   null   no evaluated gate failed but some gate was not evaluated (status "incomplete");
 *   true   every gate was evaluated and passed (status "eligible").
 * `complete` says whether every gate was evaluated, whatever the verdict.
 * @param {Partial<Record<"access"|"identity"|"containment"|"providerContract"|"band"|"quota"|"billing"|"generation", {ok: boolean|null, code?: string, detail?: string}>>} gates
 * @returns {{eligible: boolean|null, status: "eligible"|"ineligible"|"incomplete", complete: boolean, reasons: Array<{code: string, detail: string|null}>, gates: object, unevaluated: string[]}}
 */
export function executionEligibility(gates = {}) {
  const normalized = {};
  const reasons = [];
  const unevaluated = [];
  for (const name of EXECUTION_GATES) {
    const gate = gates[name];
    const ok = gate?.ok === true ? true : gate?.ok === false ? false : null;
    normalized[name] = { ok, ...(gate?.code ? { code: gate.code } : {}), ...(gate?.detail ? { detail: gate.detail } : {}) };
    if (ok === false) reasons.push({ code: gate.code ?? name, detail: gate.detail ?? null });
    if (ok === null) unevaluated.push(name);
  }
  const status = reasons.length ? "ineligible" : unevaluated.length ? "incomplete" : "eligible";
  return { eligible: status === "eligible" ? true : status === "ineligible" ? false : null, status, complete: unevaluated.length === 0, reasons, gates: normalized, unevaluated };
}

const tristate = value => (value === true ? true : value === false ? false : null);

/**
 * The four computed dimensions of one candidate model (slice 8 minimum). Each of published, discovered and entitled is
 * three-valued (true, false, or null when no source states it, with the reason); eligible is executionEligibility over the
 * gates the caller evaluated, so an unevaluated gate keeps it from ever reading as a pass.
 * @param {{published?: {state: boolean|null, reason?: string|null, sources?: string[]}, discovered?: {state: boolean|null, reason?: string|null, sources?: string[]},
 *   entitled?: {state: boolean|null, reason?: string|null, status?: string|null}, gates?: object}} input
 */
export function candidateDimensions({ published = null, discovered = null, entitled = null, gates = {} } = {}) {
  const dimension = (input, missing) => ({ ...(input ?? {}), state: tristate(input?.state), reason: input?.reason ?? (tristate(input?.state) === null ? missing : null) });
  return {
    published: dimension(published, "no published source states this model"),
    discovered: dimension(discovered, "no discovery source lists this model"),
    entitled: dimension(entitled, "no access evidence for this model"),
    eligible: { schema: ELIGIBILITY_SCHEMA, ...executionEligibility(gates) }
  };
}

/**
 * The context window as a role minimum (slice 11 minimum). Applies only where the role declares a minimum: without one the
 * gate is `null` (not declared, never a pass). With one, a known window below it fails, and an unknown window fails as
 * unmeasured: a requirement is never assumed met without a measurement.
 * @param {{minimum?: number|null, contextWindow?: number|null}} input
 * @returns {{ok: boolean, code: string|null, minimum: number, contextWindow: number|null}|null}
 */
export function contextWindowGate({ minimum = null, contextWindow = null } = {}) {
  if (!(Number.isFinite(minimum) && minimum > 0)) return null;
  const window = Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : null;
  if (window === null) return { ok: false, code: "context_window_unmeasured", minimum, contextWindow: null };
  return window >= minimum ? { ok: true, code: null, minimum, contextWindow: window } : { ok: false, code: "context_window_below_minimum", minimum, contextWindow: window };
}

/**
 * The three views for one (role, model) pair, as the route result carries them.
 * @param {{role: string, model: {adapterId: string, modelId: string}, capability?: object, aptitude?: object|null, gates?: object}} input
 */
export function buildEligibilityView({ role, model, capability = {}, aptitude = null, gates = {} }) {
  return {
    schema: ELIGIBILITY_SCHEMA,
    role,
    model: { provider: model.adapterId, modelId: model.modelId },
    capabilityEligible: capabilityEligibility(capability),
    aptitudeQualified: aptitudeQualification(aptitude),
    executionEligible: executionEligibility(gates)
  };
}

// Stage 02 (odd/tasks/runtime-stage-02.md L10 point B, L12): the kind of evidence behind a role qualification, beside the unchanged rule.
// `confirmed`: a validated pass of the role's own probe with a confirmed served-model identity (the owned-evidence path).
// `indirect`: public benchmark scores against the role's demand floor (the public intelligence index): never confirmed aptitude.
// `insufficient`: anything else (no measurement, an unconfirmed probe identity, a caller-supplied pool the scorer did not qualify).
export const EVIDENCE_KIND = Object.freeze({ CONFIRMED: "confirmed", INDIRECT: "indirect", INSUFFICIENT: "insufficient" });

/**
 * Pure mapping from one roleQualificationReasons entry ({qualified, code, detail}) to the evidence kind a route reports.
 * @returns {{evidenceKind: "confirmed"|"indirect"|"insufficient", basis: "role_probe"|"public_intelligence_index"|null, reasonCode: string, detail: string|null}}
 */
export function qualificationEvidence(reason = null) {
  if (reason?.qualified === true && reason.code === "owned_evidence_pass") {
    return { evidenceKind: EVIDENCE_KIND.CONFIRMED, basis: "role_probe", reasonCode: reason.code,
      detail: "a validated pass of the role's own probe with a confirmed served-model identity" };
  }
  if (reason?.qualified === true && reason.code === "public_evidence") {
    return { evidenceKind: EVIDENCE_KIND.INDIRECT, basis: "public_intelligence_index", reasonCode: reason.code,
      detail: "qualified by public benchmark scores (the public intelligence index) against the role's demand floor; this is not confirmed aptitude for the role" };
  }
  return { evidenceKind: EVIDENCE_KIND.INSUFFICIENT, basis: null, reasonCode: reason?.code ?? "unevaluated", detail: reason?.detail ?? null };
}
