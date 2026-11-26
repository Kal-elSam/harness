// Reasoning effort per delegation (S16): the cheapest level that still meets the role's need.
// Role class (catalog tier) sets the base, high-risk demand raises it, tight quota lowers it
// before any model downgrade. Only levels the chosen provider can execute are ever returned.
//
// Slice 7: the model's own effort list from discovery (Codex `supportedReasoningEfforts`,
// the Anthropic published pages) is the source of allowed levels; the static provider list
// below is the fallback when no model list is known. An effort the source does not list is
// refused with a reason, never sent (Claude would silently serve a lower level).

/** Levels each executable provider accepts, cheapest first. The fallback when a model lists no efforts. Providers absent here get no effort. */
export const PROVIDER_EFFORT_LEVELS = Object.freeze({
  codex: Object.freeze(['low', 'medium', 'high']),
  claude: Object.freeze(['low', 'medium', 'high'])
});

const BASE_BY_TIER = Object.freeze({ light: 'low', standard: 'medium', demanding: 'high' });
/** Remaining-quota percent at or below which effort drops one level. */
export const TIGHT_QUOTA_PERCENT = 25;

// Order of the effort words a source may list, cheapest first. It orders one model's own
// list only; it never claims two providers' levels of the same name are equivalent.
const EFFORT_RANK = Object.freeze(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);

/**
 * Allowed levels for one model, cheapest first.
 * @param {{provider?: string, supportedEfforts?: string[]|null}} input supportedEfforts: the model's own list from discovery
 * @returns {{levels: string[], source: "model"|"provider_fallback"|"none"}}
 */
export function allowedEfforts({ provider, supportedEfforts } = {}) {
  const listed = Array.isArray(supportedEfforts)
    ? EFFORT_RANK.filter((level) => supportedEfforts.includes(level))
    : [];
  if (listed.length) return { levels: listed, source: 'model' };
  const fallback = PROVIDER_EFFORT_LEVELS[provider];
  return fallback ? { levels: [...fallback], source: 'provider_fallback' } : { levels: [], source: 'none' };
}

/**
 * Refuses an effort the model (or, without a model list, the provider fallback) does not list.
 * @param {{provider?: string, modelId?: string, effort: string, supportedEfforts?: string[]|null}} input
 * @returns {{allowed: true, effort: string, source: string} | {allowed: false, effort: string, reason: "effort_unsupported", detail: string, source: string}}
 */
export function checkEffort({ provider, modelId, effort, supportedEfforts } = {}) {
  const { levels, source } = allowedEfforts({ provider, supportedEfforts });
  if (levels.includes(effort)) return { allowed: true, effort, source };
  const supported = levels.length ? levels.join(', ') : 'none';
  return {
    allowed: false, effort, reason: 'effort_unsupported', source,
    detail: `${effort} is not a supported effort of ${modelId ?? provider ?? 'this model'} (supported: ${supported}; source: ${source})`
  };
}

/**
 * @param {{role: string, tier?: string, provider?: string, quotaRemainingPercent?: number, risk?: string, supportedEfforts?: string[]|null}} input
 * @returns {{effort: string, reason: string}|null} null when the provider or role class is unknown.
 */
export function chooseEffort({ role, tier, provider, quotaRemainingPercent, risk, supportedEfforts } = {}) {
  const { levels } = allowedEfforts({ provider, supportedEfforts });
  const base = BASE_BY_TIER[tier];
  if (!levels.length || !base) return null;
  // A model list without the base level: the nearest listed level at or above it, else the highest.
  let index = levels.indexOf(base);
  if (index < 0) {
    index = levels.findIndex((level) => EFFORT_RANK.indexOf(level) >= EFFORT_RANK.indexOf(base));
    if (index < 0) index = levels.length - 1;
  }
  const notes = [`${tier} role`];
  if (risk === 'high') { index += 1; notes.push('high-risk demand raises it'); }
  if (Number.isFinite(quotaRemainingPercent) && quotaRemainingPercent <= TIGHT_QUOTA_PERCENT) {
    index -= 1; notes.push(`${provider} quota ${quotaRemainingPercent}% left lowers it`);
  }
  const effort = levels[Math.max(0, Math.min(levels.length - 1, index))];
  return { effort, reason: `${role} effort ${effort}: ${notes.join(', ')}.` };
}
