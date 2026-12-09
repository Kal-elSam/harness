import test from "node:test";
import assert from "node:assert/strict";
import {
  BILLING_STATE, billingStateOf, isBillingExecutable, billingGateFor, catalogRowBillingGate, launchBillingGate
} from "../src/global/intelligence/billing-policy.js";

// Billing contract (slice 1): one pure decision, four states, only subscription_included executes.

test("Claude haiku, sonnet and opus lines (ids, dated ids, aliases) are subscription_included and executable", () => {
  for (const modelId of ["claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-4-5-20251001", "claude-4.6-sonnet", "sonnet", "opus", "haiku"]) {
    const decision = billingStateOf({ adapterId: "claude", modelId });
    assert.equal(decision.state, BILLING_STATE.SUBSCRIPTION_INCLUDED, modelId);
    assert.equal(isBillingExecutable(decision), true, modelId);
    assert.equal(typeof decision.reason, "string");
    assert.equal(typeof decision.source, "string");
  }
});

test("Fable is conditional_subscription and never executable while no billing evidence source exists", () => {
  for (const modelId of ["claude-fable-5-1", "claude-fable-5-2", "claude-fable-5", "claude-fable-latest", "fable"]) {
    const decision = billingStateOf({ adapterId: "claude", modelId, plan: "max" });
    assert.equal(decision.state, BILLING_STATE.CONDITIONAL_SUBSCRIPTION, modelId);
    assert.equal(isBillingExecutable(decision), false, modelId);
  }
});

test("an entitlement of allowed never changes the billing state of Fable", () => {
  const decision = billingStateOf({ adapterId: "claude", modelId: "claude-fable-5-1", plan: "max", entitlement: { status: "allowed", reason: null } });
  assert.equal(decision.state, BILLING_STATE.CONDITIONAL_SUBSCRIPTION);
  assert.equal(isBillingExecutable(decision), false);
});

test("credit evidence or a credit plan makes a credit family additional_credits", () => {
  assert.equal(billingStateOf({ adapterId: "claude", modelId: "claude-fable-5-2", plan: "pro" }).state, BILLING_STATE.ADDITIONAL_CREDITS);
  assert.equal(billingStateOf({ adapterId: "claude", modelId: "claude-fable-5-2", entitlement: { status: "denied", reason: "This model requires usage credits" } }).state,
    BILLING_STATE.ADDITIONAL_CREDITS);
});

test("an unrecognized or unparsable Claude line is unknown and blocked", () => {
  for (const modelId of ["claude-mythos-1", "claude-a", "claude-model", "claude-sonnet-55", "mythos"]) {
    const decision = billingStateOf({ adapterId: "claude", modelId });
    assert.equal(decision.state, BILLING_STATE.UNKNOWN, modelId);
    assert.equal(isBillingExecutable(decision), false, modelId);
  }
});

test("a Codex model is subscription_included only when the account catalog lists it as visible", () => {
  assert.equal(billingStateOf({ adapterId: "codex", modelId: "gpt-6.2-sol", listed: true }).state, BILLING_STATE.SUBSCRIPTION_INCLUDED);
  assert.equal(billingStateOf({ adapterId: "codex", modelId: "gpt-reserve", listed: true, hidden: true }).state, BILLING_STATE.UNKNOWN);
  assert.equal(billingStateOf({ adapterId: "codex", modelId: "gpt-6.2-sol" }).state, BILLING_STATE.UNKNOWN);
});

test("a governed launch without an explicit model (host default) is unknown and blocked", () => {
  for (const modelId of [undefined, null, "", "   "]) {
    const decision = billingStateOf({ adapterId: "claude", modelId });
    assert.equal(decision.state, BILLING_STATE.UNKNOWN);
    assert.equal(decision.reason, "model_unspecified");
  }
  const gate = launchBillingGate({ provider: "claude", model: null });
  assert.equal(gate.code, "billing_blocked");
  assert.match(gate.message, /explicit model/);
});

test("fail closed: missing input or a throwing input is unknown", () => {
  assert.equal(billingStateOf().state, BILLING_STATE.UNKNOWN);
  assert.equal(billingStateOf(null).state, BILLING_STATE.UNKNOWN);
  assert.equal(billingStateOf({ modelId: "claude-sonnet-5-5" }).state, BILLING_STATE.UNKNOWN);
  const hostile = { adapterId: "claude", get modelId() { throw new Error("boom"); } };
  const decision = billingStateOf(hostile);
  assert.equal(decision.state, BILLING_STATE.UNKNOWN);
  assert.equal(decision.reason, "billing_policy_error");
});

test("gates: a blocked catalog row reports billing_blocked with its state and reason; an included row passes", () => {
  const blocked = catalogRowBillingGate({ adapterId: "claude", modelId: "claude-fable-5-1", entitlement: "allowed" });
  assert.equal(blocked.code, "billing_blocked");
  assert.equal(blocked.state, BILLING_STATE.CONDITIONAL_SUBSCRIPTION);
  assert.match(blocked.message, /claude-fable-5-1 is blocked by billing \(conditional_subscription\)/);
  assert.equal(catalogRowBillingGate({ adapterId: "claude", modelId: "claude-sonnet-5-5" }), null);
  assert.equal(catalogRowBillingGate({ adapterId: "codex", modelId: "gpt-6.2-sol" }), null);
  assert.equal(catalogRowBillingGate({ adapterId: "codex", modelId: "gpt-reserve", hidden: true }).state, BILLING_STATE.UNKNOWN);
  assert.equal(billingGateFor({ adapterId: "claude", modelId: "claude-opus-5-5" }), null);
});

// Correction batch (L8): "Variantes fast, thinking, 1m: Comprobar las condiciones de facturación de la configuración concreta".
test("a Claude configuration variant is unknown: no verified evidence shows its billing is included", () => {
  for (const modelId of ["claude-sonnet-5-5-fast", "claude-opus-5-5-1m", "claude-opus-5-5[1m]", "sonnet[1m]", "claude-opus-5-5-thinking-high",
    "claude-sonnet-5-5-thinking", "claude-sonnet-5-5-no-zdr", "claude-haiku-5-5-max"]) {
    const decision = billingStateOf({ adapterId: "claude", modelId });
    assert.equal(decision.state, BILLING_STATE.UNKNOWN, modelId);
    assert.equal(decision.reason, "unverified_variant", modelId);
  }
  // The canonical line and a dated id stay included.
  assert.equal(billingStateOf({ adapterId: "claude", modelId: "claude-sonnet-5-5" }).state, BILLING_STATE.SUBSCRIPTION_INCLUDED);
  assert.equal(billingStateOf({ adapterId: "claude", modelId: "claude-haiku-4-5-20251001" }).state, BILLING_STATE.SUBSCRIPTION_INCLUDED);
});

test("adapter ids and model ids are compared case-insensitively: Claude with a capital C is governed", () => {
  for (const adapterId of ["Claude", "CLAUDE", " claude "]) {
    assert.equal(billingGateFor({ adapterId, modelId: "claude-fable-5-1" })?.code, "billing_blocked", adapterId);
    assert.equal(catalogRowBillingGate({ adapterId, modelId: "claude-fable-5-1" })?.code, "billing_blocked", adapterId);
    assert.equal(launchBillingGate({ provider: adapterId, model: "fable" })?.code, "billing_blocked", adapterId);
  }
  assert.equal(billingGateFor({ adapterId: "Codex", modelId: "gpt-6.2-sol" })?.code, "billing_blocked", "an unlisted Codex model under Codex is governed");
  for (const modelId of ["FABLE", "Claude-Fable-5-2"]) assert.equal(billingStateOf({ adapterId: "claude", modelId }).state, BILLING_STATE.CONDITIONAL_SUBSCRIPTION, modelId);
  assert.equal(billingStateOf({ adapterId: "claude", modelId: "Claude-Sonnet-5-5" }).state, BILLING_STATE.SUBSCRIPTION_INCLUDED);
});

test("catalogRowBillingGate fails closed on a missing row", () => {
  for (const row of [null, undefined, "claude-sonnet-5-5", 7]) {
    const gate = catalogRowBillingGate(row);
    assert.equal(gate?.code, "billing_blocked", String(row));
    assert.equal(gate.state, BILLING_STATE.UNKNOWN);
  }
});
