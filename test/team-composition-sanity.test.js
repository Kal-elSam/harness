import test from "node:test";
import assert from "node:assert/strict";
import { buildAiTeam, buildEfficientTeam } from "../src/global/intelligence/model-intelligence.js";

const eligibility = { claude: { ok: true }, codex: { ok: true } };
const row = (adapterId, modelId, score, price, extra = {}) => ({ adapterId, modelId,
  intelligenceIndex: score, codingIndex: score, agenticIndex: score,
  priceInputPerMTok: price / 2, priceOutputPerMTok: price / 2, accessMode: "automatic", ...extra });
const pool = () => [
  row("claude", "claude-haiku-5-5", 60, 2),
  row("claude", "claude-sonnet-5-5", 70, 12),
  row("claude", "claude-opus-5-5", 90, 30)
];
const healthy = { claude: { quotaRemainingPercent: 90, quotaPaceFactor: 1 } };
const capabilities = {
  Builder: { required: ["coding", "agenticExecution"] },
  "Test Repro Runner": { required: ["coding", "agenticExecution"] }
};
const seat = (team, role) => team.find(entry => entry.role === role);
const builders = {
  quality: (models, roles = capabilities, options = {}) => buildAiTeam(models, eligibility, null, roles,
    { strictModelCap: true, providerCapacity: healthy, ...options }),
  efficient: (models, roles = capabilities, options = {}) => buildEfficientTeam(models, eligibility, null,
    { strictModelCap: true, providerCapacity: healthy, roleCapabilities: roles, ...options })
};
for (const [mode, build] of Object.entries(builders)) {
  test(`${mode}: S13 seats Builder and light work in their role price bands`, () => {
    const team = build(pool());
    assert.equal(seat(team, "Builder").primary.modelId, "claude-sonnet-5-5");
    assert.equal(seat(team, "Test Repro Runner").primary.modelId, "claude-haiku-5-5");
  });

  test(`${mode}: S13 exchanges an inverted light seat when both role floors remain satisfied`, () => {
    const models = pool().map(model => model.modelId.includes("haiku")
      ? { ...model, codingIndex: 80, agenticIndex: 80 } : model);
    const team = build(models);
    assert.equal(seat(team, "Builder").primary.modelId, "claude-haiku-5-5");
    // R3 / S13: share the cheapest qualified resource before moving up.
    assert.equal(seat(team, "Test Repro Runner").primary.modelId, "claude-haiku-5-5");
    assert.equal(team.every(entry => !entry.evidenceGap && entry.primary.available), true);
  });

  test(`${mode}: S13 the provider maximum never displaces a qualified standard Builder`, () => {
    const team = build(pool(), { Builder: capabilities.Builder });
    assert.equal(team[0].primary.modelId, "claude-sonnet-5-5");
    assert.notEqual(team[0].primary.modelId, "claude-opus-5-5");
  });

  test(`${mode}: S14 a measured resource takes a second role before a relative coding gap`, () => {
    const models = [...pool(), row("codex", "x-light", 40, 1),
      row("codex", "x-measured", 80, 12), row("codex", "x-gap", 95, 14, { codingIndex: null }),
      row("codex", "x-frontier", 95, 60, { codingIndex: null })];
    const roles = { ...capabilities, Reviewer: { required: ["reasoning", "coding"] },
      "Quality Lead": { required: ["reasoning", "coding"] } };
    const team = build(models, roles);
    const quality = seat(team, "Quality Lead");
    assert.equal(seat(team, "Builder").primary.adapterId, "claude");
    assert.equal(quality.primary.modelId, "x-measured");
    assert.equal(seat(team, "Reviewer").primary.modelId, "x-measured");
    assert.equal(Object.hasOwn(quality, "evidenceGap"), false);
    assert.equal(team.filter(entry => entry.primary?.modelId === "x-measured").length, 2);
  });

  test(`${mode}: S14 keeps the gap marker when independence prevents measured reuse`, () => {
    const models = [...pool(), row("codex", "x-gap", 85, 12, { codingIndex: null }),
      row("codex", "x-top", 90, 60, { codingIndex: null })];
    const team = build(models, { Builder: capabilities.Builder, "Quality Lead": { required: ["reasoning", "coding"] } });
    const quality = seat(team, "Quality Lead");
    assert.equal(quality.primary.adapterId, "codex");
    assert.equal(quality.evidenceGap.capability, "coding");
    assert.equal(quality.evidenceGap.kind, "relative");
  });

  test(`${mode}: S13 quota reserve downshifts Builder to a cheaper qualified alternative`, () => {
    const models = pool();
    const normal = build(models, { Builder: capabilities.Builder });
    const pressured = build(models, { Builder: capabilities.Builder }, { providerCapacity: {
      claude: { quotaRemainingPercent: 5, quotaPaceFactor: .1 }
    } });
    assert.equal(normal[0].primary.modelId, "claude-sonnet-5-5");
    assert.equal(pressured[0].primary.modelId, "claude-haiku-5-5");
    assert.match(pressured[0].reason, /reserve|pressure/i);
  });
}

for (const [mode, build] of Object.entries(builders)) {
  test(`${mode}: S13 recheck shares haiku after measured Builder improvement`, () => {
    const models = [row("claude", "haiku", 60, 2, { codingIndex: 80, agenticIndex: 80 }),
      row("claude", "sonnet", 70, 12), row("claude", "opus", 90, 30)];
    const team = build(models);
    assert.equal(seat(team, "Builder").primary.modelId, "haiku");
    assert.equal(seat(team, "Test Repro Runner").primary.modelId, "haiku");
    assert.equal(team.filter(entry => entry.primary.modelId === "haiku").length, 2);
    assert.equal(team.every(entry => entry.primary.available && !entry.evidenceGap), true);
  });

  test(`${mode}: S13 below-margin Builder improvement leaves band preference intact`, () => {
    const models = pool().map(model => model.modelId.includes("haiku")
      ? { ...model, codingIndex: 71, agenticIndex: 71 } : model);
    const team = build(models);
    assert.equal(seat(team, "Builder").primary.modelId, "claude-sonnet-5-5");
    assert.equal(seat(team, "Test Repro Runner").primary.modelId, "claude-haiku-5-5");
  });

  test(`${mode}: B2 pressured demanding work spills to standard before light`, () => {
    const models = [...pool(), row("codex", "xl", 58, 1),
      row("codex", "xs", 72, 13), row("codex", "xo", 92, 40)];
    const team = build(models, { ...capabilities, Reviewer: { required: ["reasoning", "coding"] } }, {
      providerCapacity: { claude: { quotaRemainingPercent: 90, quotaPaceFactor: .3 },
        codex: { quotaRemainingPercent: 90, quotaPaceFactor: 1 } }
    });
    assert.equal(seat(team, "Reviewer").primary.modelId, "claude-sonnet-5-5");
    assert.notEqual(seat(team, "Reviewer").primary.adapterId, seat(team, "Builder").primary.adapterId);
  });
}

for (const [mode, build] of Object.entries(builders)) {
  test(`${mode}: B4 S14 measured reuse stops at two roles before a third relative gap`, () => {
    const models = [...pool(), row("codex", "x-light", 40, 1),
      row("codex", "x-measured", 80, 12), row("codex", "x-gap", 95, 14, { codingIndex: null }),
      row("codex", "x-frontier", 95, 60, { codingIndex: null })];
    const roles = { ...capabilities, Reviewer: { required: ["reasoning", "coding"] },
      "Quality Lead": { required: ["reasoning", "coding"] },
      "Security Reviewer": { required: ["reasoning", "coding"] } };
    const team = build(models, roles);
    assert.equal(team.filter(entry => entry.primary?.modelId === "x-measured").length, 2);
    const remaining = seat(team, "Security Reviewer");
    assert.notEqual(remaining.primary.modelId, "x-measured");
    assert.equal(remaining.evidenceGap.kind, "relative");
    assert.equal(remaining.evidenceGap.capability, "coding");
    assert.notEqual(seat(team, "Reviewer").primary.adapterId, seat(team, "Builder").primary.adapterId);
    for (const entry of team.filter(entry => /Evidence\/band reuse/.test(entry.reason))) {
      assert.ok(team.filter(peer => peer.primary?.modelId === entry.primary.modelId).length <= 2);
    }
  });

  test(`${mode}: B4 single-provider pools keep qualified Builder and light bands`, () => {
    const team = build(pool());
    assert.equal(team.every(entry => entry.primary.adapterId === "claude"), true);
    assert.equal(seat(team, "Builder").primary.modelId, "claude-sonnet-5-5");
    assert.equal(seat(team, "Test Repro Runner").primary.modelId, "claude-haiku-5-5");
    assert.equal(team.every(entry => entry.primary.available && !entry.evidenceGap), true);
  });

  test(`${mode}: B4 two providers with standard resources keep review independent`, () => {
    const models = [...pool(), row("codex", "x-light", 45, 1),
      row("codex", "x-standard", 80, 12), row("codex", "x-top", 95, 60)];
    const team = build(models, { Builder: capabilities.Builder, "Quality Lead": { required: ["reasoning", "coding"] } });
    assert.equal(seat(team, "Builder").primary.modelId, "claude-sonnet-5-5");
    assert.equal(seat(team, "Quality Lead").primary.modelId, "x-standard");
    assert.notEqual(seat(team, "Quality Lead").primary.adapterId, seat(team, "Builder").primary.adapterId);
    assert.equal(team.every(entry => entry.primary.available && !entry.evidenceGap), true);
  });
}
