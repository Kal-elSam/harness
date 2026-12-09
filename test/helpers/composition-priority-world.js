// T38 (S23 composition): deterministic worlds for the composition repair. The frontier world is the captured live-shaped pool
// of test/model-intelligence.test.js (c13LivePool + frontierAnalysisPool, rebuilt here because that file exports nothing),
// with Codex at 50% and Claude at 19%: five roles are qualified only on two Codex models, so one seat is unavoidably incomplete.
import { annotateWithRegistryEvidence, buildAiTeam, buildEfficientTeam, scoreAvailableModels } from "../../src/global/intelligence/model-intelligence.js";
import { createCapabilityRegistry } from "../../src/global/intelligence/model-capability-registry.js";
import { ingestArtificialAnalysisEvidence } from "../../src/global/intelligence/model-capability-registry-sources.js";
import { LEGACY_DEFAULT_ROLE_CAPABILITIES } from "./legacy-default-team.js";

export function livePool() {
  const aa = [
    { slug: "claude-opus-5-5", intelligenceIndex: 57.6, hle: .614, sciCode: .669, terminalBenchV4: .596, lcr: .847, priceInputPerMTok: 4, priceOutputPerMTok: 20 },
    { slug: "claude-sonnet-5-5", intelligenceIndex: 56, hle: .55, sciCode: .61, terminalBenchV4: .636, priceInputPerMTok: 2, priceOutputPerMTok: 10, costPerTask: .48 },
    { slug: "claude-4-5-haiku", intelligenceIndex: 15.4, gpqa: .646, hle: .042, mmluPro: .80, liveCodeBench: .511, ifBench: .42, terminalBenchHard: .273, tau2: .325, priceInputPerMTok: 1, priceOutputPerMTok: 5 },
    { slug: "gpt-6-astra", intelligenceIndex: 52.7, codingIndex: 76.9, gpqa: .961, hle: .547, sciCode: .565, terminalBenchV2: .884, terminalBenchV4: .591, priceInputPerMTok: 10, priceOutputPerMTok: 50 },
    { slug: "gpt-5.6-terra", intelligenceIndex: 42.1, codingIndex: 76.7, gpqa: .925, hle: .429, sciCode: .55, ifBench: .712, terminalBenchHard: .576, terminalBenchV2: .880, tau2: .863, priceInputPerMTok: 2, priceOutputPerMTok: 12 },
    { slug: "gpt-6.1-sol", intelligenceIndex: 51.8, hle: .529, sciCode: .542, priceInputPerMTok: 2, priceOutputPerMTok: 10, costPerTask: .39 }
  ].map(row => ({ codingIndex: null, mathIndex: null, name: row.slug, ...row }));
  const catalogs = [
    { adapterId: "claude", models: ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-4-5"].map(id => ({ id })) },
    { adapterId: "codex", models: ["gpt-6-astra", "gpt-5.6-terra", "gpt-6.1-sol"].map(id => ({ id })) }
  ];
  const registry = createCapabilityRegistry();
  ingestArtificialAnalysisEvidence(registry, catalogs, aa);
  return { models: annotateWithRegistryEvidence(scoreAvailableModels(catalogs, aa), registry), registry };
}

// Same pool with the two top-price Claude resources marked frontier by price (S9 repin).
export function frontierPool() {
  const pool = livePool();
  return { ...pool, models: pool.models.map(model => model.adapterId === "claude"
    && ["claude-opus-5-5", "claude-sonnet-5-5"].includes(model.modelId)
    ? { ...model, priceInputPerMTok: 100, priceOutputPerMTok: 100 } : model) };
}

// Codex 5h `codex5h`%, Claude session 31% and week 19% (the live shape of the S23 reserve tests).
export const capacity = (codex5h = 50) => ({
  codex: { adapterId: "codex", quotaRemainingPercent: codex5h, quotaPaceFactor: codex5h / 66, quotaWindows: [
    { kind: "5h", remainingPercent: codex5h, resetsInMs: 11863322, timeLeftFraction: .659, paceFactor: codex5h / 66 },
    { kind: "weekly", remainingPercent: 51, resetsInMs: 493145322, timeLeftFraction: .815, paceFactor: .625 }] },
  claude: { adapterId: "claude", quotaRemainingPercent: 19, quotaPaceFactor: .575, quotaWindows: [
    { kind: "Current session", remainingPercent: 31, resetsInMs: 9706322, timeLeftFraction: .539, paceFactor: .575 },
    { kind: "Current week (all models)", remainingPercent: 19, resetsInMs: 142906322, timeLeftFraction: .236, paceFactor: .804 }] }
});

export const ELIGIBILITY = { claude: { ok: true }, codex: { ok: true } };

// roleCapabilities: an object of role name to capabilities (default: the eight legacy default roles).
export function buildFrontierTeam(build = buildAiTeam, { providerCapacity = capacity(50), roleCapabilities = LEGACY_DEFAULT_ROLE_CAPABILITIES, pool = frontierPool(), options = {} } = {}) {
  const { models, registry } = pool;
  const teamProviders = [...new Set(models.map(model => model.adapterId))];
  return build === buildAiTeam
    ? build(models, ELIGIBILITY, registry, roleCapabilities, { providerCapacity, teamProviders, ...options })
    : build(models, ELIGIBILITY, registry, { providerCapacity, teamProviders, roleCapabilities, ...options });
}
export { buildAiTeam, buildEfficientTeam };

export const seatsOf = team => Object.fromEntries(team.map(entry => [entry.role, entry.primary ? `${entry.primary.adapterId}/${entry.primary.modelId}` : null]));
export const incompleteOf = team => team.filter(entry => !entry.primary).map(entry => entry.role);
export function usageOf(team) {
  const usage = {};
  for (const entry of team) if (entry.primary) usage[entry.primary.modelId] = (usage[entry.primary.modelId] ?? 0) + 1;
  return usage;
}

// Synthetic single-provider world: every model qualifies for every role (reasoning + coding evidence at 90), so the hard cap of two
// roles per model, not aptitude, decides how many seats exist. The roles are real registry roles (their tier, risk, dependencies
// and permission give the contextual criticality); only their capability requirement is simplified to what the rows carry.
export const syntheticRow = (modelId, score = 90, price = 4) => ({ adapterId: "codex", modelId, intelligenceIndex: Math.min(score, 54.4), codingIndex: score,
  gpqa: score / 100, hle: score / 100, priceInputPerMTok: price, priceOutputPerMTok: price, accessMode: "automatic" });
export const syntheticModels = count => Array.from({ length: count }, (_, index) => syntheticRow(`synthetic-${index + 1}`, 90 - index, 4 + index * .1));
export const reasoningAndCoding = roles => Object.fromEntries(roles.map(role => [role, { required: ["reasoning", "coding"] }]));
export function buildSynthetic(roles, { modelCount = 2, build = buildAiTeam, options = {} } = {}) {
  const models = syntheticModels(modelCount);
  const capabilities = reasoningAndCoding(roles);
  const eligibility = { codex: { ok: true } };
  return build === buildAiTeam
    ? build(models, eligibility, null, capabilities, { teamProviders: ["codex"], ...options })
    : build(models, eligibility, null, { teamProviders: ["codex"], roleCapabilities: capabilities, ...options });
}
