// Effort-variant classes for benchmark rows. Artificial Analysis publishes one row per effort variant of a model
// ("Max", "Xhigh", "High", "Medium", "Low", "Minimal", "Reasoning", "Non-reasoning", "Non-reasoning, High", ...), and
// a signal such as end-to-end latency only means the same thing across rows of the SAME variant: a Non-reasoning row
// answers in seconds, the Max row of the same model thinks for minutes. Comparing the two as if they were one
// measurement ranks models by the variant AA happened to publish, not by the model.
//
// This module only classifies a row and chooses the one class a pool compares on; it never reads evidence itself.

/**
 * Fixed tie-break order of the classes (the first class wins a tie of equal representation). It is a property of
 * the class, never of a model: "max" is the headline row AA publishes under the bare slug of most current models.
 */
export const VARIANT_CLASS_ORDER = Object.freeze([
  "max", "xhigh", "high", "medium", "low", "minimal", "reasoning", "adaptive",
  "non-reasoning+high", "non-reasoning+low", "non-reasoning"
]);

const EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"];
const EFFORT_SEGMENT = new Set(EFFORTS);
const EFFORT_PATTERN = EFFORTS.join("|");
const SLUG_NON_REASONING_EFFORT = new RegExp(`(?:^|-)non-reasoning-(${EFFORT_PATTERN})(?:-effort)?$`);
const SLUG_EFFORT = new RegExp(`(?:^|-)(${EFFORT_PATTERN})$`);

function compose(regime, effort) {
  if (regime === "non-reasoning") return effort ? `non-reasoning+${effort}` : "non-reasoning";
  if (effort) return effort;
  return regime === "reasoning" ? "reasoning" : null;
}

/** The class named by a slug suffix ("claude-sonnet-5-5-medium") or a plain label ("high"); null for a bare slug. */
function fromSlug(text) {
  if (typeof text !== "string" || !text) return null;
  const value = text.trim().toLowerCase();
  const nonReasoningEffort = SLUG_NON_REASONING_EFFORT.exec(value);
  if (nonReasoningEffort) return compose("non-reasoning", nonReasoningEffort[1]);
  if (/(?:^|-)non-reasoning$/.test(value)) return "non-reasoning";
  const effort = SLUG_EFFORT.exec(value);
  if (effort) return effort[1];
  if (/(?:^|-)(?:reasoning|thinking)$/.test(value)) return "reasoning";
  if (/(?:^|-)adaptive$/.test(value)) return "adaptive";
  return null;
}

/**
 * The class named by the last parenthetical of an AA display name. Only whole comma-separated segments count, so
 * "(Max, Default Fallback)" is max while "(Based on GLM-5.2)" or "(Dec '24)" carry no effort information.
 */
function fromName(name) {
  if (typeof name !== "string") return null;
  const group = /\(([^)]*)\)\s*$/.exec(name);
  if (!group) return null;
  let regime = null;
  let effort = null;
  for (const raw of group[1].split(",")) {
    const segment = raw.trim().toLowerCase();
    if (segment === "non-reasoning") regime = "non-reasoning";
    else if (segment === "reasoning" || segment === "thinking") regime ??= "reasoning";
    else if (EFFORT_SEGMENT.has(segment)) effort = segment;
  }
  return compose(regime, effort);
}

const TAG_PREFIX = "effort-variant:";
/** The `modelConfig` tag an ingestion source writes on an evidence row measured on one effort-variant class. */
export const effortVariantTag = variantClass => `${TAG_PREFIX}${variantClass}`;

const SLUG_VARIANT_SUFFIX = new RegExp(`-(?:non-reasoning-(?:${EFFORT_PATTERN})-effort|non-reasoning|reasoning|thinking|adaptive|${EFFORT_PATTERN})$`);
/** The slug of an AA row without its trailing effort-variant suffix: every effort row of one model shares it. */
export function variantBaseSlug(slug) {
  return typeof slug === "string" ? slug.trim().toLowerCase().replace(SLUG_VARIANT_SUFFIX, "") : "";
}

/**
 * The effort-variant class of one benchmark row, or null when the row carries no effort information at all.
 * `variant` names the row exactly (a slug such as costPerTaskVariant, or a plain label) and wins; a bare slug falls
 * back to the row's display `name`, then to a suffix of `slug`.
 * @param {{variant?: string|null, name?: string|null, slug?: string|null}} row
 * @returns {string|null}
 */
export function classifyEffortVariant({ variant = null, name = null, slug = null } = {}) {
  if (typeof variant === "string" && variant.startsWith(TAG_PREFIX)) return variant.slice(TAG_PREFIX.length) || null;
  return fromSlug(variant) ?? fromName(name) ?? fromSlug(slug);
}

/**
 * The one class a pool compares a variant-sensitive signal on, the same rule for every model: the labeled class
 * most represented among the pool's rows, ties by VARIANT_CLASS_ORDER (a class outside it sorts after it, then
 * alphabetically). Unlabeled rows (null) never win against a labeled class; a pool with no labeled row at all
 * compares everything as one class (null), which keeps the pre-variant behaviour exactly.
 * @param {Array<string|null>} classes - one entry per model row that carries the signal
 * @returns {string|null}
 */
export function chooseComparisonVariant(classes) {
  const counts = new Map();
  for (const value of classes) if (value != null) counts.set(value, (counts.get(value) ?? 0) + 1);
  if (!counts.size) return null;
  const rank = value => { const index = VARIANT_CLASS_ORDER.indexOf(value); return index === -1 ? VARIANT_CLASS_ORDER.length : index; };
  return [...counts].sort((a, b) => b[1] - a[1] || rank(a[0]) - rank(b[0]) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))[0][0];
}
