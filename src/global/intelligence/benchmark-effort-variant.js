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

/**
 * The class named by a slug suffix ("claude-sonnet-5-5-medium") or a plain label ("high"), with the label as the text wrote it
 * ("medium"); null for a bare slug.
 */
function slugMatch(text) {
  if (typeof text !== "string" || !text) return null;
  const trimmed = text.trim();
  const value = trimmed.toLowerCase();
  // The label is cut from the text as written. Every pattern is anchored at the end of the text and its match is ASCII, so the label
  // is the last characters of the trimmed text, counted from the end: a lowercase form of another length (rare Unicode) cannot shift it.
  const labelOf = match => {
    const start = match.index + (value[match.index] === "-" ? 1 : 0);
    return trimmed.slice(trimmed.length - (value.length - start));
  };
  const nonReasoningEffort = SLUG_NON_REASONING_EFFORT.exec(value);
  if (nonReasoningEffort) return { variantClass: compose("non-reasoning", nonReasoningEffort[1]), label: labelOf(nonReasoningEffort) };
  const nonReasoning = /(?:^|-)non-reasoning$/.exec(value);
  if (nonReasoning) return { variantClass: "non-reasoning", label: labelOf(nonReasoning) };
  const effort = SLUG_EFFORT.exec(value);
  if (effort) return { variantClass: effort[1], label: labelOf(effort) };
  const reasoning = /(?:^|-)(?:reasoning|thinking)$/.exec(value);
  if (reasoning) return { variantClass: "reasoning", label: labelOf(reasoning) };
  const adaptive = /(?:^|-)adaptive$/.exec(value);
  if (adaptive) return { variantClass: "adaptive", label: labelOf(adaptive) };
  return null;
}
const fromSlug = text => slugMatch(text)?.variantClass ?? null;

/**
 * The class named by the last parenthetical of an AA display name, with the label as the name wrote it: the exact published text
 * from the first to the last comma-separated segment that states the regime or the effort, original case, spacing and separators
 * included ("Non-reasoning,  High"), never a rebuilt string. Only whole segments count, so "(Max, Default Fallback)" is max
 * (label "Max") while "(Based on GLM-5.2)" or "(Dec '24)" carry no effort information.
 */
function nameMatch(name) {
  if (typeof name !== "string") return null;
  const group = /\(([^)]*)\)\s*$/.exec(name);
  if (!group) return null;
  let regime = null;
  let effort = null;
  let first = -1;
  let last = -1;
  let position = 0;
  for (const raw of group[1].split(",")) {
    const segment = raw.trim().toLowerCase();
    const start = position + raw.length - raw.trimStart().length;
    position += raw.length + 1;
    let stated = true;
    if (segment === "non-reasoning") regime = "non-reasoning";
    else if (segment === "reasoning" || segment === "thinking") regime ??= "reasoning";
    else if (EFFORT_SEGMENT.has(segment)) effort = segment;
    else stated = false;
    if (!stated) continue;
    if (first < 0) first = start;
    last = start + raw.trim().length;
  }
  const variantClass = compose(regime, effort);
  return variantClass == null ? null : { variantClass, label: group[1].slice(first, last) };
}
const fromName = name => nameMatch(name)?.variantClass ?? null;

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

/**
 * The effort-variant class of one benchmark row together with the label the source published for it: `{ variantClass, label }`, or
 * null when the row states no effort. The class is exactly what classifyEffortVariant returns for the same row (the lookup order is
 * not changed: a plain variant label or slug, then the display name, then the slug). Only the label is resolved on its own: when the
 * row's display name states the same class, the display label is the published label of that measurement and wins over a slug
 * ("Low" over "gpt-6-astra-low"); otherwise it is the label of the source that decided the class. `label` is the text as written
 * ("Low", "Non-reasoning,  High", "medium"), or null when the class came from a Kairo `effort-variant:` tag and no display name
 * states it, because a tag is not a published label.
 * @param {{variant?: string|null, name?: string|null, slug?: string|null}} row
 * @returns {{variantClass: string, label: string|null}|null}
 */
export function describeEffortVariant({ variant = null, name = null, slug = null } = {}) {
  let decided;
  if (typeof variant === "string" && variant.startsWith(TAG_PREFIX)) {
    const variantClass = variant.slice(TAG_PREFIX.length);
    decided = variantClass ? { variantClass, label: null } : null;
  } else decided = slugMatch(variant) ?? nameMatch(name) ?? slugMatch(slug);
  if (!decided) return null;
  const display = nameMatch(name);
  return display && display.variantClass === decided.variantClass ? { variantClass: decided.variantClass, label: display.label } : decided;
}
