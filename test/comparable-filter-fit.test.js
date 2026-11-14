import test from "node:test";
import assert from "node:assert/strict";
import { buildAiTeam, buildEfficientTeam } from "../src/global/intelligence/model-intelligence.js";
import { createCapabilityRegistry } from "../src/global/intelligence/model-capability-registry.js";

// S1: a candidate counts as comparable only when its absolute fit is not null. Offline synthetic registries only.
const eligibility = { claude: { ok: true }, codex: { ok: true } };
const row = (adapterId, modelId, extra = {}) => ({
  adapterId, modelId, intelligenceIndex: 50, priceInputPerMTok: 1, priceOutputPerMTok: 1, accessMode: "automatic", ...extra
});
function registryWith(...evidence) {
  const registry = createCapabilityRegistry();
  for (const [adapterId, modelId, metric, value] of evidence) {
    registry.addEvidence(registry.registerIdentity(adapterId, modelId, null), {
      metric, value, source: "test-source", scale: null, benchmarkVersion: null, date: "2026-01-01", verified: false
    });
  }
  return registry;
}
const builders = {
  quality: (rows, registry, roles) => buildAiTeam(rows, eligibility, registry, roles),
  efficient: (rows, registry, roles) => buildEfficientTeam(rows, eligibility, registry, { roleCapabilities: roles })
};
const seatFor = (team, role) => team.find(entry => entry.role === role);

for (const [name, build] of Object.entries(builders)) {
  test(`${name}: a floor-qualified candidate with a real fit is not dropped in favor of candidates whose fit is null`, () => {
    // Only a-thin has a component benchmark (one gpqa value). The composite-only peers keep a percentile but
    // have no absolute fit, because the fit side never mixes a composite with a real component.
    const rows = [row("claude", "a-thin", { intelligenceIndex: 80 }), row("codex", "b-comp", { intelligenceIndex: 80 }), row("codex", "c-comp", { intelligenceIndex: 78 })];
    const seat = seatFor(build(rows, registryWith(["claude", "a-thin", "gpqa", 0.8]), { Architect: { required: ["reasoning"] } }), "Architect");
    assert.equal(seat.primary.modelId, "a-thin");
    assert.equal(seat.primary.adapterId, "claude");
    assert.equal(seat.primary.available, true);
    assert.equal(seat.evidenceGap, undefined);
    assert.doesNotMatch(seat.reason ?? "", /absolute demand floor/);
  });

  test(`${name}: the stronger-provisional and light-role exceptions keep their behavior`, () => {
    // Architect: two comparable models (two reasoning benchmarks) at .60 and a thin-evidence model decisively stronger at .95.
    const rows = [row("claude", "thin-strong", { intelligenceIndex: 95 }), row("codex", "full-1", { intelligenceIndex: 60 }), row("codex", "full-2", { intelligenceIndex: 60 })];
    const registry = () => registryWith(
      ["claude", "thin-strong", "gpqa", 0.95],
      ["codex", "full-1", "gpqa", 0.6], ["codex", "full-1", "hle", 0.6],
      ["codex", "full-2", "gpqa", 0.6], ["codex", "full-2", "hle", 0.6]);
    const architect = seatFor(build(rows, registry(), { Architect: { required: ["reasoning"] } }), "Architect");
    assert.equal(architect.primary.modelId, "thin-strong");
    // A thin model only marginally ahead does not displace the comparable ones.
    const close = [row("claude", "thin-close", { intelligenceIndex: 61 }), ...rows.slice(1)];
    const closeRegistry = registryWith(
      ["claude", "thin-close", "gpqa", 0.61],
      ["codex", "full-1", "gpqa", 0.6], ["codex", "full-1", "hle", 0.6],
      ["codex", "full-2", "gpqa", 0.6], ["codex", "full-2", "hle", 0.6]);
    assert.equal(seatFor(build(close, closeRegistry, { Architect: { required: ["reasoning"] } }), "Architect").primary.adapterId, "codex");
    // Explorer is a light role: thin-but-real evidence stays in the pool and the cheaper model wins on cost.
    const explorerRows = [row("claude", "thin-cheap", { intelligenceIndex: 50, priceInputPerMTok: 0.1, priceOutputPerMTok: 0.1 }),
      row("codex", "full-1", { intelligenceIndex: 50, priceInputPerMTok: 5, priceOutputPerMTok: 5 }), row("codex", "full-2", { intelligenceIndex: 50, priceInputPerMTok: 5, priceOutputPerMTok: 5 })];
    const explorerRegistry = registryWith(
      ["claude", "thin-cheap", "gpqa", 0.5],
      ["codex", "full-1", "gpqa", 0.5], ["codex", "full-1", "hle", 0.5],
      ["codex", "full-2", "gpqa", 0.5], ["codex", "full-2", "hle", 0.5]);
    assert.equal(seatFor(build(explorerRows, explorerRegistry, { Explorer: { required: ["reasoning"] } }), "Explorer").primary.modelId, "thin-cheap");
  });
}
