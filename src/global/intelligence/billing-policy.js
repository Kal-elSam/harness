// Billing contract (Model Intelligence slice 1): the one pure decision every governed
// probe, analyst, Master suggestion, team formation, automatic alternative and
// effective launch passes before anything can run. Pure: no I/O, no clock, no fetch.
//
// Four states (owner table, S7):
//   subscription_included     may be evaluated for execution
//   conditional_subscription  needs evidence that it is still included (none exists yet: blocked)
//   additional_credits        excluded from automatic execution
//   unknown                   blocked until verified
//
// Only subscription_included is executable. An entitlement of `allowed` proves account
// access, never subscription inclusion, so it never changes the state. Any missing input
// or thrown error fails closed to `unknown`.
//
// Assumptions for Sam (odd/tasks/model-intelligence-design.md, Billing):
//   - Claude haiku, sonnet and opus lines are subscription_included; the credit family
//     (FRONTIER_CREDIT_FAMILIES, today fable) is conditional_subscription; any other or
//     unparsable Claude line is unknown.
//   - A Codex model is subscription_included only when the account catalog lists it as
//     visible; hidden or unlisted Codex models are unknown.
//   - Only the claude and codex adapters are governed by this slice (BILLING_GOVERNED_ADAPTERS);
//     other adapters keep their existing access gates. Adapter ids are compared case-insensitively.
//   - A Claude configuration variant (a suffix such as -fast, -1m, [1m], -thinking-*, -no-zdr, or any other token the shared
//     lineage parser strips) is unknown: no verified evidence shows its billing is included.
// The effective identity a launch would really get (aliases remapped by environment or settings, model-less launches, Codex
// defaults) is resolved in effective-model.js, which calls this decision; there is no second policy.
import { familyOf, isCreditBillingId } from "../catalog/hint-policy.js";
import { stripLineageSuffixes } from "./model-candidate-catalog.js";

export const BILLING_STATE = Object.freeze({
  SUBSCRIPTION_INCLUDED: "subscription_included",
  CONDITIONAL_SUBSCRIPTION: "conditional_subscription",
  ADDITIONAL_CREDITS: "additional_credits",
  UNKNOWN: "unknown"
});

/** Reason code every enforcement point reports for a refused model. */
export const BILLING_BLOCKED = "billing_blocked";

/** Adapters whose billing this slice decides. */
export const BILLING_GOVERNED_ADAPTERS = Object.freeze(new Set(["claude", "codex"]));

// Claude lines positively known to be included in a Claude subscription (assumption A1).
const INCLUDED_CLAUDE_FAMILIES = Object.freeze(new Set(["opus", "sonnet", "haiku"]));
// Claude Code aliases resolve to the newest model of their family: the family decides.
const CLAUDE_FAMILY_ALIASES = Object.freeze(new Set(["opus", "sonnet", "haiku", "fable"]));
// Plans on which a credit family is billed to usage credits from the first token (support article 15424964).
const CREDIT_FAMILY_CREDIT_PLANS = Object.freeze(new Set(["pro"]));
const CREDITS_EVIDENCE = /credits/i;

const DETAIL = Object.freeze({
  included_family: "Claude haiku, sonnet and opus lines are included in the Claude subscription.",
  credit_family_without_billing_evidence: "This model family is included only up to a share of the plan limits and then bills usage credits; no verifiable evidence that it stays included exists.",
  credit_family_on_credit_plan: "This model family bills usage credits on this plan.",
  credits_required_evidence: "The account reported that this model requires usage credits.",
  unrecognized_claude_model: "This Claude model line is not recognized, so its billing cannot be verified.",
  model_unspecified: "No explicit model was given: the launch would inherit the host default model, whose billing is unknown.",
  codex_account_catalog: "The Codex account catalog lists this model as visible for the subscription.",
  codex_hidden_model: "The Codex account catalog marks this model as hidden.",
  codex_unlisted_model: "The Codex account catalog does not list this model.",
  adapter_billing_not_modeled: "This adapter's billing is not modeled by the billing policy.",
  missing_adapter: "No adapter was given, so billing cannot be decided.",
  missing_row: "No model row was given, so billing cannot be decided.",
  unverified_variant: "This is a configuration variant of a model line (for example fast, 1m, thinking or no-zdr); no verified evidence shows its billing is included.",
  claude_settings_unreadable: "A Claude settings file exists but cannot be read, so the model the launch would get cannot be resolved.",
  agent_model_unparseable: "The agent definition has a model field whose value cannot be read as one model id, so the model the launch would get cannot be resolved.",
  codex_model_unresolved: "No explicit Codex model was given and none could be resolved from the Codex config or the account catalog default.",
  codex_catalog_unavailable: "The Codex account catalog (last good model/list) cannot be read, so the model's listing cannot be verified.",
  // Inherited model of a native Agent launch (Slice 1 continuation, L11): the parent conversation model is read from the exact parent
  // message of the Agent call in the session transcript; every way that identification can fail blocks.
  inherited_parent_unspecified: "The launch inherits the parent conversation model, and the session, its transcript or the Agent tool call id was not given, so the inherited model cannot be identified.",
  parent_transcript_unreadable: "The parent session transcript is missing or cannot be read, so the inherited model cannot be identified.",
  parent_transcript_outside_projects: "The parent transcript path is not a regular file inside the Claude projects directory, so it is not trusted as the session transcript.",
  parent_transcript_format_unknown: "The parent session transcript does not have the expected record format (for example after a Claude Code update), so the inherited model cannot be identified.",
  parent_transcript_partial: "The parent session transcript ends in a partially written line and the parent message of this Agent call is not in it.",
  parent_message_absent: "The assistant message that issued this Agent call is not in the parent session transcript.",
  parent_session_mismatch: "The parent message of this Agent call belongs to another session than the one launching it.",
  parent_transcript_contradictory: "The parent session transcript holds contradictory records for this Agent call.",
  billing_policy_error: "The billing policy could not evaluate this model."
});

function decision(state, reason, source) {
  return Object.freeze({ state, reason, detail: DETAIL[reason] ?? null, source });
}

const text = (value) => (typeof value === "string" ? value.trim() : "");
/** Adapter ids are compared case-insensitively: `Claude` is the claude adapter. */
const adapterOf = (value) => text(value).toLowerCase();

/** True for a Claude configuration variant: a bracket suffix ([1m]) or any trailing token the shared lineage parser strips. */
function isConfigurationVariant(modelId) {
  return modelId.includes("[") || stripLineageSuffixes(modelId) !== modelId;
}

function claudeState({ modelId: rawModelId, family, plan, entitlement }) {
  const denied = entitlement?.status === "denied" && CREDITS_EVIDENCE.test(String(entitlement?.reason ?? ""));
  if (denied) return decision(BILLING_STATE.ADDITIONAL_CREDITS, "credits_required_evidence", "entitlement_probe");
  // Case never changes the decision: `FABLE` is fable and `Claude-Sonnet-5-5` is the sonnet line.
  const modelId = rawModelId.toLowerCase();
  const resolved = CLAUDE_FAMILY_ALIASES.has(modelId) ? modelId : familyOf(modelId);
  if (isCreditBillingId(modelId, family) || isCreditBillingId(resolved ?? "")) {
    return CREDIT_FAMILY_CREDIT_PLANS.has(text(plan).toLowerCase())
      ? decision(BILLING_STATE.ADDITIONAL_CREDITS, "credit_family_on_credit_plan", "plan")
      : decision(BILLING_STATE.CONDITIONAL_SUBSCRIPTION, "credit_family_without_billing_evidence", "credit_family_policy");
  }
  if (isConfigurationVariant(modelId)) return decision(BILLING_STATE.UNKNOWN, "unverified_variant", "claude_family_policy");
  if (resolved && INCLUDED_CLAUDE_FAMILIES.has(resolved)) return decision(BILLING_STATE.SUBSCRIPTION_INCLUDED, "included_family", "claude_family_policy");
  return decision(BILLING_STATE.UNKNOWN, "unrecognized_claude_model", "claude_family_policy");
}

function codexState({ listed, hidden }) {
  if (hidden === true) return decision(BILLING_STATE.UNKNOWN, "codex_hidden_model", "codex_account_catalog");
  if (listed === true) return decision(BILLING_STATE.SUBSCRIPTION_INCLUDED, "codex_account_catalog", "codex_account_catalog");
  return decision(BILLING_STATE.UNKNOWN, "codex_unlisted_model", "codex_account_catalog");
}

/**
 * The billing state of one model. Pure and fail closed: missing data or an error is `unknown`.
 * @param {{adapterId?: string, modelId?: string|null, family?: string|null, plan?: string|null,
 *   entitlement?: {status?: string, reason?: string|null}|string|null, listed?: boolean, hidden?: boolean}} [input]
 *   `listed`/`hidden`: the Codex account catalog (model/list) facts for this model.
 * @returns {{state: string, reason: string, detail: string|null, source: string}}
 */
export function billingStateOf(input) {
  try {
    const adapterId = adapterOf(input?.adapterId);
    if (!adapterId) return decision(BILLING_STATE.UNKNOWN, "missing_adapter", "billing_policy");
    const modelId = text(input?.modelId);
    if (!modelId) return decision(BILLING_STATE.UNKNOWN, "model_unspecified", "billing_policy");
    const entitlement = typeof input.entitlement === "string" ? { status: input.entitlement } : input.entitlement;
    if (adapterId === "claude") return claudeState({ modelId, family: input.family ?? null, plan: input.plan ?? null, entitlement });
    if (adapterId === "codex") return codexState({ listed: input.listed, hidden: input.hidden });
    return decision(BILLING_STATE.UNKNOWN, "adapter_billing_not_modeled", "billing_policy");
  } catch {
    return decision(BILLING_STATE.UNKNOWN, "billing_policy_error", "billing_policy");
  }
}

/** Only subscription_included may run. */
export function isBillingExecutable(billing) {
  return billing?.state === BILLING_STATE.SUBSCRIPTION_INCLUDED;
}

/** One-line refusal text shared by every enforcement point. */
export function billingBlockMessage(modelId, billing) {
  const name = text(modelId) || "a launch without an explicit model";
  return `${name} is blocked by billing (${billing.state}): ${billing.detail ?? billing.reason}`;
}

function gateOf(modelId, billing) {
  if (isBillingExecutable(billing)) return null;
  return Object.freeze({ code: BILLING_BLOCKED, state: billing.state, reason: billing.reason, detail: billing.detail, source: billing.source,
    message: billingBlockMessage(modelId, billing) });
}

/**
 * The refusal for a launch whose billing is unknown for a reason the identity resolution found (effective-model.js), never a guess.
 * `reason` is one of the DETAIL keys above.
 */
export function unknownBillingGate(modelId, reason, source = "effective_model") {
  return gateOf(modelId, decision(BILLING_STATE.UNKNOWN, reason, source));
}

/**
 * The refusal for a governed model, or null when billing admits it (or the adapter is not governed by this slice).
 * @returns {{code: string, state: string, reason: string, detail: string|null, source: string, message: string}|null}
 */
export function billingGateFor(input) {
  let adapterId;
  try { adapterId = adapterOf(input?.adapterId); } catch { adapterId = ""; }
  if (adapterId && !BILLING_GOVERNED_ADAPTERS.has(adapterId)) return null;
  const billing = billingStateOf(input);
  let modelId;
  try { modelId = input?.modelId; } catch { modelId = null; }
  return gateOf(modelId, billing);
}

/**
 * Gate for a row that came from an account catalog (candidate pools, routing cache rows, team selections): its presence there is the
 * Codex listing fact; a `hidden` flag carried by the row is kept.
 */
export function catalogRowBillingGate(row) {
  // Fail closed: no row is no evidence, never an admission.
  if (!row || typeof row !== "object") return unknownBillingGate(null, "missing_row", "billing_policy");
  return billingGateFor({ adapterId: row.adapterId ?? row.provider, modelId: row.modelId, family: row.family ?? null, entitlement: row.entitlement ?? null,
    listed: true, hidden: row.hidden === true });
}

/**
 * Gate for an effective launch (`provider`, `model`) whose identity is already explicit. Claude is decided by the billing policy, a
 * model-less launch included. For Codex only an explicit model is required here: this form is used by team exec, whose executability
 * check has already verified the model against the account catalog (routing cache rows or the live model/list). Every other launch
 * site resolves and validates the effective identity through effective-model.js (environment remaps, Claude settings, Codex config
 * and the account catalog listing), which calls the same decision.
 */
export function launchBillingGate({ provider, model } = {}) {
  const adapterId = adapterOf(provider);
  if (adapterId === "codex") return text(model) ? null : gateOf(model, billingStateOf({ adapterId, modelId: model }));
  return billingGateFor({ adapterId, modelId: model });
}
