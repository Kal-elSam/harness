import { buildAiTeam } from "../../src/global/intelligence/model-intelligence.js";

// Minimal world for the S25 Builder quality spec: AA-style rows, open eligibility,
// and per-provider quota capacity, all fed through the public buildAiTeam interface.
export const eligibility = { claude: { ok: true }, codex: { ok: true } };
export const capacity = (remaining, pace = 1) => ({ quotaRemainingPercent: remaining, quotaPaceFactor: pace });
export const row = (adapterId, modelId, score, input, output) => ({
  adapterId, modelId, intelligenceIndex: score, codingIndex: score, gpqa: score / 100, hle: score / 100,
  priceInputPerMTok: input, priceOutputPerMTok: output, accessMode: "automatic"
});
export const HEALTHY = Object.freeze({ claude: capacity(80), codex: capacity(80) });
export const NEARLY_EXHAUSTED_CLAUDE = Object.freeze({ claude: capacity(3, .05), codex: capacity(80) });

export const builderWorld = () => [row("claude", "strong", 80, 4, 20), row("claude", "mid", 64, 2, 10), row("codex", "other", 70, 3, 15)];

export function builderEntry(rows, providerCapacity) {
  return buildAiTeam(rows, eligibility, null, { Builder: { required: ["reasoning"] } }, { providerCapacity })[0];
}
export const evaluatedOf = (entry, modelId) => entry.selection.evaluated.find(item => item.modelId === modelId);
