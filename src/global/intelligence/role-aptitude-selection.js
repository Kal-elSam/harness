// E4 — owned-evidence competition helpers. Synthetic evidence never enables
// production selection unless explicitly allowed (tests only).

import { identityAdmitsOperationalProof, identityPermitsApproval, isProductionEnablingEvidence, normalizeAccountKey } from "./role-aptitude-evidence.js";
import { probeForRole } from "./role-aptitude-probes.js";

/**
 * @param {string} role
 * @returns {import("./role-aptitude-probes.js").RoleAptitudeProbe|null}
 */
export function currentProbeForRole(role) {
  return probeForRole(role);
}

/**
 * @param {{
 *   models: object[],
 *   eligibility: Record<string, {ok?: boolean}>,
 *   store: object,
 *   role: string,
 *   accountKey?: string|null,
 *   allowSynthetic?: boolean
 * }} args
 * @returns {{ path: "owned"|"public", probe: object|null, competitors: Array<{model: object, evidence: object}>, failed: Set<string> }}
 *   `failed` holds "adapterId::modelId" keys whose latest validated verdict for
 *   this role's probe is an operational fail; the public path must skip them.
 */
export function collectOwnedEvidenceCompetitors({
  models,
  eligibility,
  store,
  role,
  accountKey = "default",
  allowSynthetic = false
}) {
  const probe = currentProbeForRole(role);
  if (!store?.getValidatedVerdict || !probe) {
    return { path: "public", probe: probe ?? null, competitors: [], failed: new Set() };
  }
  const account = normalizeAccountKey(accountKey);
  const competitors = [];
  const failed = new Set();
  for (const model of models) {
    if (eligibility[model.adapterId]?.ok !== true) continue;
    const key = {
      adapterId: model.adapterId,
      modelId: model.modelId,
      accountKey: account,
      role: probe.role, // evidence stays keyed by the probe's legacy role so stored attempts keep matching (S4)
      probeId: probe.probeId,
      probeVersion: probe.probeVersion
    };
    const validated = store.getValidatedVerdict(key);
    const matchesValidator = validated
      && (validated.validatorId == null || validated.validatorId === probe.validatorId)
      && (validated.validatorVersion == null || validated.validatorVersion === probe.validatorVersion);
    if (matchesValidator && validated.verdict === "fail"
      && (validated.origin === "operational" || (allowSynthetic && validated.origin === "synthetic"))) {
      failed.add(`${model.adapterId}::${model.modelId}`);
      continue;
    }
    if (!isProductionEnablingEvidence(validated, { allowSynthetic })) continue;
    // Same identity rule as the generation policy: a pass whose served model is not confirmed as the requested one never competes, and a
    // historical row without identity is conserved but pending (never a new proof, never a failure).
    if (!identityAdmitsOperationalProof(validated.identity)) continue;
    if (
      validated.validatorId != null
      && validated.validatorId !== probe.validatorId
    ) continue;
    if (
      validated.validatorVersion != null
      && validated.validatorVersion !== probe.validatorVersion
    ) continue;
    competitors.push({ model, evidence: validated });
  }
  if (!competitors.length) return { path: "public", probe, competitors: [], failed };
  return { path: "owned", probe, competitors, failed };
}

/** QUALITY: binary pass is equivalent — stable adapter/model order. */
export function rankOwnedEvidenceQuality(competitors) {
  return [...competitors]
    .sort((a, b) => {
      const left = `${a.model.adapterId}::${a.model.modelId}`;
      const right = `${b.model.adapterId}::${b.model.modelId}`;
      return left < right ? -1 : left > right ? 1 : 0;
    })
    .map(({ model, evidence }) => ({
      model,
      value: 1,
      gapValue: null,
      ownedEvidence: evidence
    }));
}

/**
 * EFFICIENT: compare observed cost then duration when both sides have values.
 * Unknown never sorts as zero.
 */
export function rankOwnedEvidenceEfficient(competitors) {
  const ordered = [...competitors].sort((a, b) => {
    const costA = a.evidence.cost;
    const costB = b.evidence.cost;
    if (costA != null && costB != null && costA !== costB) return costA - costB;
    if (costA != null && costB == null) return -1;
    if (costA == null && costB != null) return 1;
    const durA = a.evidence.durationMs;
    const durB = b.evidence.durationMs;
    if (durA != null && durB != null && durA !== durB) return durA - durB;
    if (durA != null && durB == null) return -1;
    if (durA == null && durB != null) return 1;
    const left = `${a.model.adapterId}::${a.model.modelId}`;
    const right = `${b.model.adapterId}::${b.model.modelId}`;
    return left < right ? -1 : left > right ? 1 : 0;
  });
  return ordered.map(({ model, evidence }, index) => ({
    model,
    value: ordered.length - index,
    gapValue: null,
    ownedEvidence: evidence
  }));
}

export function formatOwnedEvidenceReason(evidence, mode = "quality") {
  const base = `Evidencia propia operativa: apto (${evidence.probeId} v${evidence.probeVersion})`;
  if (mode !== "efficient") return base;
  const cost = evidence.cost == null ? "desconocido" : String(evidence.cost);
  const duration = evidence.durationMs == null ? "desconocida" : `${evidence.durationMs}ms`;
  return `${base}; costo=${cost}, duración=${duration}`;
}

/**
 * Human-readable exclusion lines for Restricted/details (never “incapable”).
 */
export function buildOwnedEvidenceExclusionLines({
  models,
  eligibility,
  store,
  role,
  accountKey = "default",
  allowSynthetic = false
}) {
  const probe = currentProbeForRole(role);
  if (!store?.getValidatedVerdict || !probe) return [];
  const account = normalizeAccountKey(accountKey);
  const lines = [];
  for (const model of models) {
    const label = `${model.adapterId} · ${model.modelId}`;
    if (eligibility[model.adapterId]?.ok !== true) {
      lines.push(`${label} — proveedor bloqueado`);
      continue;
    }
    const key = {
      adapterId: model.adapterId,
      modelId: model.modelId,
      accountKey: account,
      role: probe.role, // evidence stays keyed by the probe's legacy role so stored attempts keep matching (S4)
      probeId: probe.probeId,
      probeVersion: probe.probeVersion
    };
    const validated = store.getValidatedVerdict(key);
    const lastAttempt = store.getLastAttempt?.(key) ?? null;
    if (isProductionEnablingEvidence(validated, { allowSynthetic }) && identityAdmitsOperationalProof(validated.identity)) continue;
    if (isProductionEnablingEvidence(validated, { allowSynthetic })) {
      lines.push(`${label} — identidad del modelo servido ${validated.identity ? "no confirmada" : "ausente (evidencia histórica)"} para ${probe.probeId}: no habilita producción`);
      continue;
    }
    if (validated?.verdict === "fail") {
      lines.push(`${label} — no superó ${probe.probeId} v${probe.probeVersion}`);
      continue;
    }
    if (validated?.origin === "synthetic" || lastAttempt?.origin === "synthetic") {
      lines.push(`${label} — evidencia sintética no habilita producción`);
      continue;
    }
    lines.push(`${label} — pendiente de evidencia propia operativa (${probe.probeId})`);
  }
  return lines;
}

/** AA-unmatched assignments require a validated current, identity-bound local pass.
 * Public capability qualification remains separate; no benchmark is invented. */
export function isRoleCapabilityVerified(model, role, options = {}) {
  if (model?.evidenceStatus !== "unscored") return true;
  return hasLocalRoleProof(model, role, options);
}

/**
 * S3: seat-aware form of isRoleCapabilityVerified. A seat carrying a relative `evidenceGap` marker lacks public
 * evidence in a primary capability another candidate has, so being a scored model is not enough: only a validated
 * local proof verifies it. An `unmeasured` marker (no candidate has evidence in it) is shown but behaves like no marker. A seat-specific acknowledgement (isCapabilityAcknowledged) is a separate acceptance and never
 * makes this return true, so an acknowledgement is not recorded as benchmark verification.
 */
export function isSeatCapabilityVerified(seat, model, role, options = {}) {
  if (isStandardSeat(seat)) return false;
  if (seat?.evidenceGap && seat.evidenceGap.kind !== "unmeasured") return hasLocalRoleProof(model, role, options);
  return isRoleCapabilityVerified(model, role, options);
}

/** S6: a seat held by the standard team carries `standard: { version, generatedAt }`. */
export function isStandardSeat(seat) {
  return seat?.standard != null && typeof seat.standard === "object" && typeof seat.standard.version === "string";
}

/**
 * S6: the one rule for "this seat needs a seat-specific acknowledgement or a local proof before it is accepted". A
 * standard seat is provisional by design: it is never reported as verified (isSeatCapabilityVerified) and the normal
 * team approval is enough, exactly like an unmeasured evidence gap, so it never needs one. Every gate asks this, never
 * its own copy of the rule. Any other seat, including a non-standard unscored one, behaves as before.
 */
export function seatNeedsCapabilityAcknowledgement(seat, model, role, options = {}) {
  if (isStandardSeat(seat)) return false;
  return !isSeatCapabilityVerified(seat, model, role, options);
}

function hasLocalRoleProof(model, role, { store = null, accountKey = "default", evidence = null } = {}) {
  if (collectOwnedEvidenceCompetitors({ models: [model], eligibility: { [model.adapterId]: { ok: true } },
    store, role, accountKey }).competitors.length) return true;
  const probe = currentProbeForRole(role);
  if (!probe || !evidence) return false;
  const sameProbe = evidence.probeId === probe.probeId && evidence.probeVersion === probe.probeVersion
    && evidence.validatorId === probe.validatorId && evidence.validatorVersion === probe.validatorVersion
    && evidence.accountKey === normalizeAccountKey(accountKey);
  // The shape persisted before executionKind existed (no adapterId, modelId or executionKind) proves neither the real bridge nor the
  // served identity: it is conserved on the seat but never certifies it. The approval-time copy below carries no identity by design
  // (decisionEvidence keeps a fixed field list), so only a declared identity is checked here.
  const legacy = evidence.adapterId === undefined && evidence.modelId === undefined && evidence.executionKind === undefined;
  if (legacy) return false;
  return Boolean(isProductionEnablingEvidence(evidence) && identityPermitsApproval(evidence.identity)
    && evidence.adapterId === model.adapterId && evidence.modelId === model.modelId && sameProbe);
}

/**
 * A seat the user filled by hand, knowing that no capability evaluation exists for that model in that role.
 * The record lives in the seat's own `overrideEvidence`, written only by an explicit assignment, and it names the
 * canonical role and the model it was given for: it counts only while the seat's role, provider and model all equal it.
 * A record without a role (written before roles were recorded) is not accepted; running the assignment again writes a valid one.
 * Gate sites use this for the seat's own model only, never for a fallback, a pool member or a replacement.
 */
export function isCapabilityAcknowledged(entry) {
  const evidence = entry?.overrideEvidence;
  const given = evidence?.acknowledgedModel;
  return entry?.assignmentSource === "override" && evidence?.capabilityAcknowledged === true
    && Boolean(entry.model) && typeof given?.role === "string" && given.role === entry.role
    && given.adapterId === entry.model.adapterId && given.modelId === entry.model.modelId;
}

/**
 * For a seat that carries an acknowledgement flag the gates no longer accept: the tail of the refusal, naming why and the command that
 * repairs it. Short on purpose, because approval reasons are length-limited. Empty when the seat carries no stale flag.
 */
export function staleAcknowledgementNote(entry) {
  if (entry?.overrideEvidence?.capabilityAcknowledged !== true || !entry.model || isCapabilityAcknowledged(entry)) return "";
  const given = entry.overrideEvidence.acknowledgedModel;
  const why = typeof given?.role === "string" ? "is for another role or model" : "was recorded without its role";
  return ` its acknowledgement ${why}. Run: kairo team assign --role ${JSON.stringify(entry.role)} --model ${entry.model.modelId} --yes`;
}
