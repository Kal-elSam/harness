// The access verification sweep and plan keep the access probe of a pending successor inside the probe cap (generation policy,
// planning only: no provider is called, the probe function is a test double).
import test from "node:test";
import assert from "node:assert/strict";
import { buildAccessVerificationPlan, createConversationService } from "../src/global/team/service.js";
import { ENTITLEMENT } from "../src/global/observability/claude-model-entitlement.js";

const nowMs = Date.parse("2026-09-19T12:00:00.000Z");
const freshAt = new Date(nowMs - 60_000).toISOString();

async function sweep(models, allowed, { refresh = false, explicitModel = null } = {}) {
  const probed = [];
  const service = createConversationService({
    resolveRoot: async () => "/repo", homeDir: "/home/kal-el", now: () => nowMs,
    readClaudeModels: () => ({ status: "documented", models: models.map(id => ({ id })) }),
    verifyClaudeSubscriptionAuth: async () => ({ mode: "subscription", subscriptionType: "pro" }),
    readClaudeEntitlementCache: async () => ({ subscriptionType: "pro", fetchedAt: freshAt,
      models: Object.fromEntries(allowed.map(id => [id, { status: ENTITLEMENT.ALLOWED, reason: null, probedAt: freshAt }])) }),
    probeClaudeModelEntitlements: async ({ modelIds }) => {
      probed.push(...modelIds);
      return modelIds.map(modelId => ({ modelId, status: ENTITLEMENT.ALLOWED, reason: null, probedAt: new Date(nowMs).toISOString() }));
    },
    writeClaudeEntitlementCache: async () => {}
  });
  if (explicitModel) await service.verifyAnalystAccess({ cwd: "/repo", model: { adapterId: "claude", modelId: explicitModel } });
  else await service.verifyClaudeEntitlements({ cwd: "/repo", refresh });
  return probed;
}
// Unrelated included lines (billing slice 1 never probes an unrecognized Claude line): older generations, so none is a pending successor.
const unrelated = Array.from({ length: 12 }, (_, index) => `claude-${index < 6 ? "haiku" : "sonnet"}-0-${index % 6}`);

test("the verify sweep probes the pending successor of a verified lineage inside the same 12-probe cap", async () => {
  const probed = await sweep(["claude-opus-4-6", ...unrelated, "claude-opus-5-5"], ["claude-opus-4-6"]);
  assert.equal(probed.length, 12, "the cap is unchanged: never more probes");
  assert.ok(probed.includes("claude-opus-5-5"), `the successor probe was cut by the cap: ${probed}`);
  assert.equal(probed[0], "claude-opus-5-5", "it leads the sweep");
});

test("without a pending successor the sweep keeps the catalog order and the cap", async () => {
  const probed = await sweep(["claude-opus-4-6", ...unrelated, "claude-opus-4-7-experimental"], ["claude-opus-4-6"]);
  assert.deepEqual(probed, [...unrelated]);
});

test("an owner-consent family is never reserved a probe by the policy", async () => {
  const probed = await sweep(["claude-fable-5-1", ...unrelated, "claude-fable-5-2", "claude-fable-latest"], ["claude-fable-5-1"]);
  assert.ok(!probed.includes("claude-fable-5-2") && !probed.includes("claude-fable-latest"), `an owner-consent successor was probed ahead of the cap: ${probed}`);
  assert.deepEqual(probed, unrelated);
});

test("a refresh still probes the non-consent catalog in capped batches (the policy only orders the implicit sweep)", async () => {
  const probed = await sweep(["claude-opus-4-6", ...unrelated, "claude-opus-5-5"], ["claude-opus-4-6"], { refresh: true });
  assert.deepEqual([...probed].sort(), ["claude-opus-4-6", ...unrelated, "claude-opus-5-5"].sort());
});

test("the sweep reserves at most half of the cap for pending upgrades: an unrelated unverified model is never starved", async () => {
  const pairs = Array.from({ length: 13 }, (_, index) => ({ lower: `claude-${["opus", "sonnet", "haiku"][index % 3]}-1-${Math.floor(index / 3)}`,
    upper: `claude-${["opus", "sonnet", "haiku"][index % 3]}-2-${Math.floor(index / 3)}` }));
  const probed = await sweep([...pairs.map(item => item.lower), "claude-haiku-0-9", ...pairs.map(item => item.upper)], pairs.map(item => item.lower));
  assert.equal(probed.length, 12, "the cap is unchanged");
  assert.ok(probed.includes("claude-haiku-0-9"), `the unrelated model was starved: ${probed}`);
  assert.equal(probed.filter(id => id.includes("-2-")).length, 11, "6 reserved upgrades, the unrelated model, then the leftover upgrades up to the cap");
  assert.ok(probed.slice(0, 6).every(id => id.includes("-2-")));
});


const consentIds = ["claude-fable-5-1", "claude-fable-5-2", "claude-fable", "claude-fable-preview",
  "claude-fable-latest", "claude-fable-5.2", "CLAUDE-FABLE-5-2"];
for (const id of consentIds) {
  test(`automatic access plan excludes ${id} with a short catalog`, () => {
    for (const models of [[id], [id, "claude-haiku-0-9"]]) {
      const plan = buildAccessVerificationPlan({ eligibility: { claude: { ok: true } },
        claudeModels: models.map(id => ({ id })), claudeEntitlement: {}, teamProviders: ["claude"] });
      assert.deepEqual(plan.subscriptions.flatMap(sub => sub.checks).map(check => check.modelId),
        models.filter(modelId => modelId !== id));
      assert.equal(plan.pendingCount, models.length - 1);
    }
  });
  for (const refresh of [false, true]) {
    test(`automatic access sweep excludes ${id}, refresh=${refresh}, including verified allowed rows`, async () => {
      for (const allowed of [[], [id]]) {
        assert.deepEqual(await sweep([id, "claude-haiku-0-9"], allowed, { refresh }), ["claude-haiku-0-9"]);
      }
    });
  }
}


// Slice 1 (owner, L4): analysts pass the billing policy too, so an explicit human selection of the credit family is no longer probed.
test("explicit human-selected analyst verification never probes the named owner-consent model (blocked by billing)", async () => {
  assert.deepEqual(await sweep(["claude-fable-5-2"], [], { explicitModel: "claude-fable-5-2" }), []);
});
