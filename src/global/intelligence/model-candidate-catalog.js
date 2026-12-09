// The Complete Candidate Catalog: every real model Kairo's four provider
// catalogs (Codex, Claude, Cursor, OpenCode Go) actually report, mapped
// into one uniform ModelCandidateIdentity shape — INCLUDING models with
// zero real Artificial Analysis evidence (UNSCORED). This module also
// builds the two real consumer pools joined against it (see
// buildRecommendationPool/buildAutomaticExecutionPool's own docs near
// the bottom of this file) — deliberately SEPARATE from buildAiTeam/
// buildEfficientTeam's own capability-gated role ranking
// (model-intelligence.js), which this module never reimplements: a
// model with no real benchmark can still be offered for MANUAL selection
// here, but it must never receive an invented score — see
// role-profiles.js's RoleProfile.capabilities for what "scored" actually
// requires per role; this module never computes that, only whether AA
// matched the candidate at all.
//
// Per the real catalog audit this session ran against crm's live
// providers (codex 5, claude 9 documented, opencode-go 27, cursor 223):
// none of the four sources report an explicit usage multiplier anywhere
// — `usageMultiplier` is deliberately NOT a field here yet; adding it
// would mean inventing a number no provider actually gives us. Re-audit
// before adding it, never assume it stays true forever.
//
// lineageKey/generation are populated only for the recognized, conservative
// families in LINEAGE_PARSERS (see its own doc) — every other candidate
// gets null/null, never a guess. lifecycle is computed from THAT: a
// candidate is "superseded" when a real, strictly newer generation under
// the exact same lineageKey is ALSO present on the SAME adapterId, or when
// a Cursor Claude re-export lags a newer generation on the canonical
// `claude` adapter. Cursor listing a newer Claude generation must never
// retire Claude's own still-current catalog. Unrecognized lineages stay
// "unknown" and are never excluded just because lineage couldn't be
// determined.

import { matchArtificialAnalysisScore } from "./model-intelligence.js";
import { ENTITLEMENT } from "../observability/claude-model-entitlement.js";
import { probePolicyForId } from "../catalog/hint-policy.js";
import { catalogRowBillingGate } from "./billing-policy.js";

/**
 * @typedef {"allowed"|"denied"|"unverified"|"not_applicable"} ModelEntitlementStatus
 *
 * @typedef {object} ModelCandidateIdentity
 * @property {string} candidateKey - `${adapterId}::${modelId}`, this catalog's stable identity key.
 * @property {string} modelId - the exact provider-reported id — what scoring/execution actually use, never the cleaned name.
 * @property {string} modelName - human-readable clean name, with real effort/context/privacy variant tokens stripped (see stripDisplayVariant). Never invented — always derived from the provider's own real displayName.
 * @property {string} rawDisplayName - the provider's own displayName, completely unmodified — the real evidence modelName was derived from. Whatever stripDisplayVariant peeled off (effort/context/privacy tokens) to produce modelName is still visible here, never a separate field: /models --evidence's own "technical detail" is just this string.
 * @property {string} adapterId - "codex" | "claude" | "cursor" | "opencode-go".
 * @property {"automatic"|"manual"} accessMode - whether Kairo can actually launch this candidate itself right now, or whether it's a real, recommendable option the human runs manually (Cursor's own "auto" router model always; OpenCode Zen always, pending its own Go/Zen billing-attribution proof — see this module's own doc). Named Cursor and OpenCode Go models are automatic.
 * @property {ModelEntitlementStatus} entitlement - orthogonal to accessMode. Codex/Cursor/OpenCode Go/Zen are `not_applicable` (their catalog IS access proof). Claude comes from the live entitlement map, or `unverified` when that map has no entry.
 * @property {string|null} entitlementReason - real CLI/reason string when entitlement is denied/unverified with a message; otherwise null.
 * @property {"scored"|"partial"|"unscored"} evidenceStatus - "scored": AA matched this exact model AND reports at least one of intelligenceIndex/codingIndex. "partial": AA matched it but both composite indices are null (real match, thin evidence). "unscored": no confident AA match at all. Never role-specific — see this module's own doc for why.
 * @property {string|null} lineageKey - real, recognized model family/lineage (see LINEAGE_PARSERS) — null when the modelId doesn't match any recognized, conservative pattern. Never guessed.
 * @property {number|null} generation - a real, comparable version number within that lineage — null whenever lineageKey is null.
 * @property {"current"|"superseded"|"unknown"} lifecycle - "superseded" when a real, strictly newer generation under the SAME lineageKey is present on the SAME adapterId, or when a Cursor re-export of a Claude lineage lags a newer generation on the canonical `claude` adapter; "current" otherwise for recognized lineages; "unknown" whenever lineageKey is null. An unknown lineage NEVER excludes a candidate from anything downstream. Cursor exposing Claude Opus 5.5 must never supersede Claude's allowed Opus 5.
 * @property {boolean} newerGenerationKnown - true when a strictly newer generation of the same lineage is present in the catalog (same adapter, or a Cursor re-export of a Claude lineage lagging the `claude` adapter), regardless of entitlement; false otherwise and whenever lineageKey is null. Lineage information only: it never changes lifecycle or any pool.
 * @property {{inputPerMTok: number, outputPerMTok: number}|null} resourceCost - real, provider-reported cost, when the provider actually reports one (OpenCode Go today) — never estimated or carried over from a different model.
 */

const AUTOMATIC_ENTITLEMENTS = new Set([ENTITLEMENT.ALLOWED, ENTITLEMENT.NOT_APPLICABLE]);

// Every other adapter's real, live catalog presence IS its own access
// proof (Codex/OpenCode Go/OpenCode Zen never gate on a per-model
// entitlement map at all, whatever a caller might accidentally pass).
const ENTITLEMENT_TRACKED_ADAPTERS = new Set(["claude", "cursor"]);

// Adapters whose ONLY access proof is the per-model entitlement map: an absent
// entry is "no evidence", never granted access. Every other adapter proves
// availability another way (Codex account model list, Cursor pool probes, OpenCode
// catalogs) and keeps its own rule. Claude "always needs live proof" (see resolveEntitlement).
const ENTITLEMENT_PROOF_REQUIRED_ADAPTERS = new Set(["claude"]);

/** True when an absent entitlement entry for this adapter means no access evidence. */
export function requiresEntitlementProof(adapterId) {
  return ENTITLEMENT_PROOF_REQUIRED_ADAPTERS.has(adapterId);
}

/**
 * Resolves per-model entitlement orthogonal to accessMode, via one central
 * rule shared by both tracked adapters — never a Claude-only branch.
 * Claude always fails closed to unverified when this modelId has no real
 * entry, even when `modelEntitlement` omits the `claude` key entirely —
 * Claude access always needs live proof. Cursor stays not_applicable when
 * its own `cursor` key is simply absent (no tracking requested for this
 * call), but once that key IS present, an unlisted modelId fails closed to
 * unverified exactly like Claude — real, per-pool Cursor access is never
 * assumed just because the model showed up in Cursor's catalog.
 * @param {string} adapterId
 * @param {string} modelId
 * @param {Record<string, Record<string, {status?: string, reason?: string|null}>>} [modelEntitlement] - adapterId -> modelId -> entitlement
 * @returns {{entitlement: ModelEntitlementStatus, entitlementReason: string|null}}
 */
function resolveEntitlement(adapterId, modelId, modelEntitlement = {}) {
  if (!ENTITLEMENT_TRACKED_ADAPTERS.has(adapterId)) {
    return { entitlement: ENTITLEMENT.NOT_APPLICABLE, entitlementReason: null };
  }
  const adapterMap = modelEntitlement[adapterId];
  if (!adapterMap && adapterId === "cursor") {
    return { entitlement: ENTITLEMENT.NOT_APPLICABLE, entitlementReason: null };
  }
  const entry = adapterMap?.[modelId];
  if (!entry || typeof entry !== "object") {
    return { entitlement: ENTITLEMENT.UNVERIFIED, entitlementReason: null };
  }
  const status = entry.status;
  if (
    status === ENTITLEMENT.ALLOWED
    || status === ENTITLEMENT.DENIED
    || status === ENTITLEMENT.UNVERIFIED
  ) {
    return {
      entitlement: status,
      entitlementReason: entry.reason == null ? null : String(entry.reason)
    };
  }
  return { entitlement: ENTITLEMENT.UNVERIFIED, entitlementReason: null };
}

// Real variant tokens observed across the four live provider catalogs
// this session audited (Cursor's 223-model catalog especially — the only
// source that embeds these directly into displayName text, with no
// separate field). Deliberately separate from model-intelligence.js's
// own CONCENTRATION_SUFFIX_TOKENS (modelId-level, kebab-case) — this
// operates on human display TEXT (space-separated, mixed case, multi-
// word phrases like "Extra High") and per explicit instruction never
// modifies that other table. Longest phrases first so "extra high"
// matches before a lone trailing "high" would. Real product-tier names
// that happen to look like effort words in isolation — Mini, Nano,
// Flash, Pro, Sol, Terra, Luna, Astra, Code — are deliberately absent:
// they're part of a model's real identity (verified against real, very
// differently-priced OpenCode Go siblings, e.g. GLM-5.3 vs GLM-5.3-Flash
// at 1.4/4.4 vs 0.15/0.5 — genuinely different models, never a variant of
// each other), never stripped.
const VARIANT_PHRASES = ["extra high", "minimal", "medium", "thinking", "high", "low", "max", "none", "fast", "1m"];
const PARENTHETICAL_VARIANT = /\s*\(([^()]*)\)\s*$/;

/**
 * Splits a provider's real displayName into a clean modelName and the
 * real variant text stripped from its end — never touches the front of
 * the name (a variant token is only ever a TRAILING modifier in every
 * real example this session's audit found; a word matching the variant
 * vocabulary elsewhere in the name is left alone). Idempotent: a name
 * with no trailing variant tokens returns unchanged with `variant: null`.
 * @param {string} rawDisplayName
 * @returns {{modelName: string, variant: string|null}}
 */
export function stripDisplayVariant(rawDisplayName) {
  const trimmed = String(rawDisplayName ?? "").trim();
  if (!trimmed) return { modelName: trimmed, variant: null };

  let working = trimmed;
  const trailingParts = [];
  const parenMatch = working.match(PARENTHETICAL_VARIANT);
  if (parenMatch) {
    working = working.slice(0, parenMatch.index).trim();
  }

  let tokens = working.split(/\s+/).filter(Boolean);
  const peeled = [];
  let peeling = true;
  while (peeling && tokens.length) {
    peeling = false;
    for (const phrase of VARIANT_PHRASES) {
      const phraseWords = phrase.split(" ");
      if (phraseWords.length > tokens.length) continue;
      const candidate = tokens.slice(tokens.length - phraseWords.length).join(" ").toLowerCase();
      if (candidate === phrase) {
        peeled.unshift(tokens.slice(tokens.length - phraseWords.length).join(" "));
        tokens = tokens.slice(0, tokens.length - phraseWords.length);
        peeling = true;
        break;
      }
    }
  }

  const modelName = tokens.join(" ") || trimmed;
  if (peeled.length) trailingParts.push(peeled.join(" "));
  if (parenMatch) trailingParts.push(`(${parenMatch[1]})`);
  const variant = trailingParts.length ? trailingParts.join(" ") : null;
  return { modelName, variant };
}

// Real, conservative lineage parsers — one per recognized, unambiguous
// naming scheme. Each entry's `match` is deliberately STRICT (anchored
// start and end, no wildcard trailing segments): a modelId that doesn't
// match EXACTLY falls through to the next parser, and if none match, the
// candidate gets lineageKey/generation null — "unknown", never a guess.
// This strictness is itself the safety boundary: Cursor's own re-exposed
// ids append effort-variant suffixes this session's catalog audit found
// (e.g. "gpt-5.6-sol-high-fast", "claude-opus-5-thinking-high") — those
// intentionally DON'T match here and stay unknown, rather than trying to
// also parse Cursor's much larger, effort-suffixed id space in this same
// pass (a separate, later increment, not this one).
//
// claude-{opus|sonnet|fable|haiku}-{version}: Claude's own catalog
// (claude-models.js, "documented" — hand-maintained, regular naming).
// Version "4-8" parses as generation 4.8, "5" as 5.0 — real, verified
// against this session's live audit: opus-4-6 < opus-4-7 < opus-4-8 <
// opus-5; sonnet-4-6 < sonnet-5; fable-5 < fable-5-1. An optional trailing
// date segment of exactly eight digits (claude-haiku-4-5-20251001) is the
// same family and generation as its undated form; any other suffix stays
// unrecognized.
//
// glm-{version}[-tier]: OpenCode Go's GLM models. A tier suffix (e.g.
// "-flash") produces a DIFFERENT lineageKey ("glm-flash") from the bare
// line ("glm") — verified against real, very differently-priced siblings
// (glm-5.3 at 1.4/4.4 vs glm-5.3-flash at 0.15/0.5 real cost): genuinely
// different products, never comparable generations of each other.
//
// gpt-{version}[-name]: Codex's own catalog. Same tier-suffix-changes-
// lineage rule as GLM — "gpt-6-astra" (lineage "gpt-astra") is never
// compared against "gpt-5.6-sol" (lineage "gpt-sol") or bare "gpt-5.5"
// (lineage "gpt") — verified against this session's audit finding no
// real evidence any of Codex's five current models share a persona name
// at two different generations yet.
//
// A real bug this same session's live-catalog verification caught before
// shipping: GLM/GPT's own trailing-tier group also matched Cursor's
// EFFORT suffixes (e.g. "gpt-5.4-low", "glm-5.2-high") — treating
// "-low"/"-high" as if they were real product names invented fake
// lineages ("gpt-low", "glm-high") that then wrongly compared DIFFERENT
// base generations sharing the same effort word (gpt-5.1-low vs
// gpt-5.2-low vs gpt-5.4-low) as if they were the same real product line,
// marking real, unrelated older generations "superseded" for the wrong
// reason. EFFORT_SUFFIX_WORDS excludes every real effort/mode token this
// session's audit found (mirrors model-intelligence.js's own
// CONCENTRATION_SUFFIX_TOKENS vocabulary, kept separate per that file's
// own "never modify" instruction) — a trailing word matching this set is
// treated as NOT a real tier name, falling through to unrecognized
// (null) rather than inventing a lineage split.
const EFFORT_SUFFIX_WORDS = new Set(["low", "medium", "high", "xhigh", "max", "none", "fast", "thinking"]);
const LINEAGE_PARSERS = [
  // Stage 03A S27: the family is any lowercase word of the id, never a list written here: a family nobody has named yet resolves its lineage
  // and generation from its own id, so its newer generation retires its older one like any other (owner decision of 2026-11-30, no models in code).
  { pattern: /^claude-([a-z][a-z0-9]*)-(\d+(?:-\d{1,2})?)(?:-\d{8})?$/, resolve: (m) => resolveClaudeLineage(m[1], m[2]) },
  // A real, separate id ordering this session's own live integration
  // verification caught: Claude's documented catalog uses
  // "claude-{tier}-{version}" (claude-sonnet-5), but Cursor's own
  // real re-exposure of the SAME Sonnet 4/4.5/4.6 generations uses
  // "claude-{version}-{tier}" instead (claude-4-sonnet,
  // claude-4.6-sonnet — verified against Cursor's real catalog: no
  // "claude-sonnet-4" id exists there at all for this specific
  // generation, only this reordered form). Resolves to the exact same
  // lineageKey ("claude-sonnet") as the other pattern, so a real
  // "claude-4-sonnet" and a real "claude-sonnet-5" correctly compare
  // as the same lineage's generations 4 and 5 — this is what actually
  // closes the original reported bug (an old Sonnet 4 still appearing
  // as an option once Sonnet 5 is real and accessible).
  { pattern: /^claude-(\d+(?:\.\d+)?)-([a-z][a-z0-9]*)$/, resolve: (m) => resolveClaudeLineage(m[2], m[1]) },
  { pattern: /^glm-(\d+(?:\.\d+)?)(-[a-z0-9]+)?$/, resolve: (m) => resolveTieredVersion("glm", m[1], m[2]) },
  { pattern: /^gpt-(\d+(?:\.\d+)?)(-[a-z]+)?$/, resolve: (m) => resolveTieredVersion("gpt", m[1], m[2]) }
];

/** Shared by the glm/gpt parsers: a real tier suffix changes lineageKey; an effort-word suffix (Cursor's own re-exposed variants) is NOT a real tier — returns null (unrecognized) instead of inventing a fake lineage split. */
function resolveTieredVersion(base, versionToken, suffix) {
  const tier = suffix ? suffix.slice(1).toLowerCase() : null;
  if (tier && EFFORT_SUFFIX_WORDS.has(tier)) return null;
  return { lineageKey: tier ? `${base}-${tier}` : base, generation: parseFloat(versionToken) };
}

/** An unseparated multi-digit token can mean either a major or a fused major/minor. */
function resolveClaudeLineage(family, versionToken) {
  if (/^\d{2,}$/.test(versionToken)) return null;
  // An effort or mode word is a variant of a model, never the name of a family.
  if (EFFORT_SUFFIX_WORDS.has(family)) return null;
  return { lineageKey: `claude-${family}`, generation: parseFloat(versionToken.replace("-", ".")) };
}

// A real gap this session's own live-catalog verification found AFTER
// EFFORT_SUFFIX_WORDS shipped: rejecting an effort suffix at the TOP
// level (e.g. "claude-opus-5-thinking-high" simply failing to match the
// claude pattern's anchored end) avoided the false lineage, but produced
// a false UNKNOWN instead — a real, genuinely-superseded Cursor variant
// of an old Claude generation (e.g. "claude-sonnet-4-6-thinking-high")
// silently escaped supersession entirely, which would let it keep
// competing as if lineage-unknown. A variant token never changes what
// generation a model actually is — thinking/high/low/medium/xhigh/max/
// none/fast/1m and the "no-zdr" (from "(NO ZDR)") privacy marker are
// real, comprobados (verified against this session's own live catalog)
// suffixes that get stripped to compute a lineageSubjectId BEFORE
// matching against LINEAGE_PARSERS — modelId itself is never touched
// (scoring/execution/candidateKey all still use the real, exact,
// unmodified modelId; lineageSubjectId exists ONLY inside lineage
// resolution). Deliberately the SAME real vocabulary as
// EFFORT_SUFFIX_WORDS (kebab-case tokens here, not display-text words) —
// resolveTieredVersion's own EFFORT_SUFFIX_WORDS check stays as a second,
// defensive layer in case a future suffix token isn't in this set yet.
const LINEAGE_SUFFIX_TOKENS = new Set(["thinking", "high", "low", "medium", "xhigh", "max", "none", "fast", "1m"]);

/**
 * Strips real, verified trailing variant tokens (see LINEAGE_SUFFIX_TOKENS's
 * own doc) from a modelId to compute the id lineage resolution should
 * actually match against — never the modelId used for scoring/execution
 * itself. "no-zdr" (two kebab tokens) is peeled as one unit, matching
 * displayName's own "(NO ZDR)" marker. Idempotent: an id with no
 * recognized trailing tokens returns unchanged.
 * @param {string} modelId
 * @returns {string}
 */
export function stripLineageSuffixes(modelId) {
  let tokens = String(modelId ?? "").split("-").filter(Boolean);
  let peeling = true;
  while (peeling && tokens.length) {
    peeling = false;
    if (tokens.length >= 2 && tokens[tokens.length - 2] === "no" && tokens[tokens.length - 1] === "zdr") {
      tokens = tokens.slice(0, -2);
      peeling = true;
      continue;
    }
    if (LINEAGE_SUFFIX_TOKENS.has(tokens[tokens.length - 1])) {
      tokens = tokens.slice(0, -1);
      peeling = true;
    }
  }
  return tokens.join("-");
}

/**
 * Resolves a real modelId against the recognized, conservative lineage
 * parsers above — null (never a guess) when nothing matches, even after
 * stripping real, verified variant suffixes via stripLineageSuffixes.
 * @param {string} modelId
 * @returns {{lineageKey: string, generation: number}|null}
 */
export function resolveLineage(modelId) {
  const subjectId = stripLineageSuffixes(modelId);
  for (const { pattern, resolve } of LINEAGE_PARSERS) {
    const match = subjectId.match(pattern);
    if (match) return resolve(match);
  }
  return null;
}

/**
 * Computes each candidate's real "current"/"superseded"/"unknown"
 * lifecycle from lineageKey/generation already resolved onto it.
 *
 * Same-adapter rule: "superseded" when a strictly newer generation under
 * the SAME lineageKey exists on the SAME adapterId AND that newer peer
 * has access proof that can retire a sibling (`allowed` or
 * `not_applicable`). An unverified or denied newer ID (e.g. Claude Opus
 * 5.5 freshly cataloged with no entitlement probe yet) must NOT retire an
 * older allowed generation — inventory still lists the new ID as
 * unverified; the allowed older one stays recommendable.
 *
 * Cross-adapter Claude re-exports: Cursor (and only Cursor) also yields to
 * a newer generation present on the canonical `claude` adapter when that
 * Claude peer itself has access proof — so an obsolete `claude-4-sonnet`
 * re-exposure retires once Claude Sonnet 5 is allowed on Claude. The
 * reverse must never happen: Cursor listing Claude Opus 5.5 must not mark
 * Claude's allowed Opus 5 superseded.
 *
 * Returns a NEW array (candidates are copied, never mutated in place).
 * @param {Array<ModelCandidateIdentity>} catalog
 * @returns {Array<ModelCandidateIdentity>}
 */
function applyLifecycle(catalog) {
  const maxProvenGenerationByAdapterLineage = new Map();
  for (const candidate of catalog) {
    if (candidate.lineageKey == null) continue;
    // Unverified/denied peers are inventory only — they do not prove a
    // newer generation is actually accessible enough to retire another.
    if (!AUTOMATIC_ENTITLEMENTS.has(candidate.entitlement)) continue;
    const key = `${candidate.adapterId}::${candidate.lineageKey}`;
    const current = maxProvenGenerationByAdapterLineage.get(key);
    if (current == null || candidate.generation > current) {
      maxProvenGenerationByAdapterLineage.set(key, candidate.generation);
    }
  }
  // Entitlement-blind maximum: lineage presence, not access proof.
  const maxKnownGenerationByAdapterLineage = new Map();
  for (const candidate of catalog) {
    if (candidate.lineageKey == null) continue;
    const key = `${candidate.adapterId}::${candidate.lineageKey}`;
    const current = maxKnownGenerationByAdapterLineage.get(key);
    if (current == null || candidate.generation > current) {
      maxKnownGenerationByAdapterLineage.set(key, candidate.generation);
    }
  }
  const newerGenerationKnownFor = (candidate) => {
    if (candidate.lineageKey == null) return false;
    const sameMax = maxKnownGenerationByAdapterLineage.get(`${candidate.adapterId}::${candidate.lineageKey}`);
    if (sameMax != null && candidate.generation < sameMax) return true;
    if (candidate.adapterId === "cursor" && candidate.lineageKey.startsWith("claude-")) {
      const claudeMax = maxKnownGenerationByAdapterLineage.get(`claude::${candidate.lineageKey}`);
      if (claudeMax != null && candidate.generation < claudeMax) return true;
    }
    return false;
  };
  return catalog.map((identity) => {
    const candidate = { ...identity, newerGenerationKnown: newerGenerationKnownFor(identity) };
    if (candidate.lineageKey == null) return { ...candidate, lifecycle: "unknown" };
    const sameAdapterMax = maxProvenGenerationByAdapterLineage.get(
      `${candidate.adapterId}::${candidate.lineageKey}`
    );
    if (sameAdapterMax != null && candidate.generation < sameAdapterMax) {
      return { ...candidate, lifecycle: "superseded" };
    }
    // Cursor re-exposes Claude model ids; retire those that lag Claude's
    // own proven catalog. Never let Cursor's inventory retire Claude's.
    if (candidate.adapterId === "cursor" && candidate.lineageKey.startsWith("claude-")) {
      const claudeMax = maxProvenGenerationByAdapterLineage.get(`claude::${candidate.lineageKey}`);
      if (claudeMax != null && candidate.generation < claudeMax) {
        return { ...candidate, lifecycle: "superseded" };
      }
    }
    return { ...candidate, lifecycle: "current" };
  });
}

// Whether Kairo can actually launch a candidate itself right now, per
// adapter — real, current state (execution-adapters/index.js's own
// `launchable` flags, intelligence/execution-router.js's checkCandidate),
// not a guess. Cursor is "automatic": its own execution adapter
// (execution-adapters/cursor.js) already builds a real, auditable
// non-interactive launch (`cursor-agent -p --output-format stream-json`)
// and parses its structured event stream, the exact same shape as
// Codex/Claude — Cursor's own docs explicitly support this (headless/CI
// use is an intended, documented capability, not a hack).
//
// OpenCode Go is "automatic" too now, but with a real, confirmed caveat:
// a live reproduction (2026-09-18, against a real account) found the
// `opencode` CLI genuinely hangs with zero output for some real Go
// models — not a stale finding. What makes this safe to flip anyway is
// the real idle timeout the execution adapter itself now declares
// (execution-adapters/opencode.js's OPENCODE_IDLE_TIMEOUT_MS,
// run-supervisor.js resets it on every real chunk) — a genuine hang gets
// converted into a real FAILED run within a bounded, known time instead
// of hanging forever, which is exactly what the human's own explicit
// decision requires: try Go, and if it's not OK, automatically move to
// the next real available model. OpenCode Zen stays "manual" — the
// real, confirmed Go/Zen billing-attribution gap (see this module's own
// doc above) is unrelated to this and still unresolved.
const ACCESS_MODE_BY_ADAPTER = { codex: "automatic", claude: "automatic", cursor: "automatic", "opencode-go": "automatic" };

function resolveAccessMode(adapterId, modelId) {
  // Cursor's own "auto" router picks whichever underlying model it wants
  // per request — an opaque, non-deterministic identity Kairo can't
  // attribute to a real scored model, so THIS one candidate stays manual
  // even though named Cursor models are now real automatic candidates.
  if (adapterId === "cursor" && modelId === "auto") return "manual";
  return ACCESS_MODE_BY_ADAPTER[adapterId] ?? "manual";
}

function resolveEvidenceStatus(matched) {
  if (!matched) return "unscored";
  return matched.intelligenceIndex == null && matched.codingIndex == null ? "partial" : "scored";
}

function resolveResourceCost(rawModel) {
  const input = rawModel?.costInputPerMTok;
  const output = rawModel?.costOutputPerMTok;
  return typeof input === "number" && typeof output === "number" ? { inputPerMTok: input, outputPerMTok: output } : null;
}

// Configuration identity (slice 7, official-team-readiness T7). A configuration is
// model plus effort: `adapterId::modelId::effort`. A key without an effort (the
// `adapterId::modelId` form every existing store already uses) means effort
// unspecified. Effort never creates another physical model: the physical key, which
// the max-two-roles cap counts, stays `adapterId::modelId` (the candidateKey).
const KEY_PART = /^[^\s:]+$/;
const EFFORT_PART = /^[a-z][a-z0-9_-]{0,31}$/;

/** `adapterId::modelId::effort`, or `adapterId::modelId` when the effort is unspecified (null). */
export function configurationKey({ adapterId, modelId, effort = null } = {}) {
  if (!KEY_PART.test(adapterId ?? "") || !KEY_PART.test(modelId ?? "")) throw new Error("configurationKey needs an adapterId and a modelId");
  if (effort == null) return `${adapterId}::${modelId}`;
  if (!EFFORT_PART.test(effort)) throw new Error(`configurationKey: invalid effort "${effort}"`);
  return `${adapterId}::${modelId}::${effort}`;
}

/** {adapterId, modelId, effort} from a configuration key (effort null for an old two-part key), or null when malformed. */
export function parseConfigurationKey(key) {
  if (typeof key !== "string") return null;
  const parts = key.split("::");
  if (parts.length < 2 || parts.length > 3 || !parts.slice(0, 2).every((part) => KEY_PART.test(part))) return null;
  if (parts.length === 3 && !EFFORT_PART.test(parts[2])) return null;
  return { adapterId: parts[0], modelId: parts[1], effort: parts[2] ?? null };
}

/** The physical model identity `adapterId::modelId` of a configuration key or {adapterId, modelId}; null when malformed. */
export function physicalModelKey(keyOrParts) {
  const parts = typeof keyOrParts === "string" ? parseConfigurationKey(keyOrParts) : keyOrParts;
  return parts && KEY_PART.test(parts.adapterId ?? "") && KEY_PART.test(parts.modelId ?? "") ? `${parts.adapterId}::${parts.modelId}` : null;
}

/**
 * One configuration per effort the model lists, none unlisted. Without a list the
 * model has the single effort-unspecified configuration.
 * @param {{adapterId: string, modelId: string, supportedEfforts?: string[]|null}} model
 * @returns {Array<{configurationKey: string, physicalKey: string, adapterId: string, modelId: string, effort: string|null}>}
 */
export function modelConfigurations({ adapterId, modelId, supportedEfforts } = {}) {
  const efforts = Array.isArray(supportedEfforts) ? [...new Set(supportedEfforts.filter((effort) => EFFORT_PART.test(effort ?? "")))] : [];
  const physicalKey = physicalModelKey({ adapterId, modelId });
  return (efforts.length ? efforts : [null]).map((effort) => ({
    configurationKey: configurationKey({ adapterId, modelId, effort }), physicalKey, adapterId, modelId, effort
  }));
}

/**
 * Efforts, default effort and context window a provider row declares (Codex
 * `supportedReasoningEfforts`/`defaultReasoningEffort`/`contextWindow`, Anthropic
 * published `efforts`/`defaultEffort`/`contextWindow`). Only the fields present are
 * returned, so a row without them keeps the previous identity shape.
 */
function declaredConfiguration(rawModel) {
  const out = {};
  const listed = rawModel?.supportedReasoningEfforts ?? rawModel?.efforts;
  const efforts = Array.isArray(listed) ? [...new Set(listed.filter((effort) => typeof effort === "string" && EFFORT_PART.test(effort)))] : [];
  if (efforts.length) out.supportedEfforts = efforts;
  const defaultEffort = rawModel?.defaultReasoningEffort ?? rawModel?.defaultEffort;
  if (typeof defaultEffort === "string" && EFFORT_PART.test(defaultEffort)) out.defaultEffort = defaultEffort;
  const contextWindow = Number(rawModel?.contextWindow);
  if (Number.isSafeInteger(contextWindow) && contextWindow > 0) out.contextWindow = contextWindow;
  return out;
}

/**
 * Builds one ModelCandidateIdentity for a single real provider model —
 * the Cursor "auto" router gets an honest, deliberately opaque identity
 * (never an assumed inner model): modelName "Cursor Auto", no variant,
 * always unscored/manual/unknown-lifecycle.
 * @param {string} adapterId
 * @param {{id: string, displayName?: string}} rawModel
 * @param {Array<object>} aaModels
 * @param {(modelId: string, aaModels: Array<object>) => object|null} matcher
 * @param {Record<string, {status?: string, reason?: string|null}>} [modelEntitlement]
 * @returns {ModelCandidateIdentity}
 */
function buildCandidateIdentity(adapterId, rawModel, aaModels, matcher, modelEntitlement = {}) {
  const modelId = rawModel.id;
  const rawDisplayName = rawModel.displayName ?? modelId;
  const { entitlement, entitlementReason } = resolveEntitlement(adapterId, modelId, modelEntitlement);

  if (adapterId === "cursor" && modelId === "auto") {
    return {
      candidateKey: `${adapterId}::${modelId}`, modelId, modelName: "Cursor Auto", rawDisplayName,
      adapterId, accessMode: "manual", entitlement, entitlementReason, evidenceStatus: "unscored", warnings: ["capability_unverified"],
      lineageKey: null, generation: null, lifecycle: "unknown", resourceCost: null
    };
  }

  const { modelName } = stripDisplayVariant(rawDisplayName);
  const matched = matcher(modelId, aaModels);
  const lineage = resolveLineage(modelId);
  return {
    ...declaredConfiguration(rawModel),
    candidateKey: `${adapterId}::${modelId}`, modelId, modelName, rawDisplayName,
    adapterId, accessMode: resolveAccessMode(adapterId, modelId), entitlement, entitlementReason,
    evidenceStatus: resolveEvidenceStatus(matched),
    ...(!matched ? { warnings: ["capability_unverified"] } : {}),
    // lifecycle is resolved in a second pass (applyLifecycle, called from
    // buildCompleteCandidateCatalog) once the WHOLE catalog is known —
    // "superseded" is a statement about this candidate relative to its
    // real siblings, not something a single candidate can determine
    // alone. "unknown" here is only a placeholder for lineage == null;
    // applyLifecycle overwrites it for every recognized lineage.
    lineageKey: lineage?.lineageKey ?? null, generation: lineage?.generation ?? null, lifecycle: "unknown",
    resourceCost: resolveResourceCost(rawModel)
  };
}

/**
 * The Complete Candidate Catalog: every real model across every real
 * provider catalog given, mapped to ModelCandidateIdentity — unfiltered,
 * UNSCORED candidates included. Never the ranking surface (see this
 * module's own doc) — just the real, complete inventory.
 * @param {Array<{adapterId: string, models: Array<{id: string, displayName?: string}>}>} providerCatalogs -
 *   same shape model-intelligence.js's scoreAvailableModels takes, e.g.
 *   `[{ adapterId: "codex", models: readCodexModels().models }, ...]`.
 * @param {Array<object>} aaModels - readArtificialAnalysisModels().models
 * @param {{
 *   matchArtificialAnalysisScore?: (modelId: string, aaModels: Array<object>) => object|null,
 *   modelEntitlement?: Record<string, Record<string, {status?: string, reason?: string|null}>>
 * }} [deps] -
 *   injectable for tests; defaults to model-intelligence.js's real export.
 *   `modelEntitlement` is adapterId -> modelId -> live entitlement
 *   (allowed/denied/unverified), applied via the same rule to every adapter
 *   present — an adapter absent from the map entirely stays not_applicable;
 *   a present adapter missing this modelId fails closed to unverified.
 * @returns {Array<ModelCandidateIdentity>}
 */
export function buildCompleteCandidateCatalog(providerCatalogs, aaModels, deps = {}) {
  const matcher = deps.matchArtificialAnalysisScore ?? matchArtificialAnalysisScore;
  const modelEntitlement = deps.modelEntitlement ?? {};
  const catalog = [];
  for (const { adapterId, models } of providerCatalogs) {
    for (const rawModel of models ?? []) {
      catalog.push(buildCandidateIdentity(adapterId, rawModel, aaModels, matcher, modelEntitlement));
    }
  }
  return applyLifecycle(catalog);
}

/**
 * @typedef {object} RecommendationPoolCandidate
 * One real scoreAvailableModels() entry (adapterId, modelId,
 * intelligenceIndex, codingIndex, priceInputPerMTok, etc. — completely
 * untouched, never recomputed), spread together with: candidateKey,
 * modelName, accessMode, evidenceStatus, lineageKey, generation,
 * lifecycle, resourceCost from the joined ModelCandidateIdentity.
 * `resourceCost` and `priceInputPerMTok` are DELIBERATELY separate
 * fields — OpenCode Go's own real per-model cost is never blended into
 * or mistaken for AA's price figure, even when both exist for the same
 * candidate.
 */

/**
 * Shared hydration for every real, scored selection candidate (from
 * scoreAvailableModels — the same real AA-matched pool buildAiTeam/
 * buildEfficientTeam already consume), enriched
 * with its real ModelCandidateIdentity fields via a candidateKey join.
 * Deliberately does NOT recompute capability/role fit itself — that
 * stays model-intelligence.js's own job; a caller feeds this pool's
 * output straight into buildAiTeam/buildEfficientTeam/
 * bestModelPerRoleGlobal/etc. as their own `models` argument, in place
 * of raw scoreAvailableModels() output.
 *
 * Every lifecycle value ("current", "superseded", "unknown") is kept: a
 * newer generation never retires an older one by itself — "superseded" is
 * lineage information, and the older generation stays eligible while it is
 * accessible. Manual-
 * only real candidates (Cursor, OpenCode Go today) are kept too.
 *
 * This is an internal, unfiltered-on-unverified building block — not a
 * UI-facing selection surface itself. `manualSelectionPool` (below) still
 * retains an unverified candidate for lower-level audit/evidence use
 * (e.g. snapshot.modelIntelligence, `/models --evidence`'s AI TEAM/
 * EFFICIENT TEAM detail lines, which read `aiTeam`/`efficientTeam`, not
 * this pool). Every real human-facing SELECTION catalog built on top of
 * it (computeBootstrapAnalystCatalog, computeProjectTeamEditCatalog) does
 * its own additional entitlement filtering that also excludes unverified
 * — a human can no longer explicitly pick an unverified model anywhere.
 * @param {Array<object>} scoredAll - scoreAvailableModels() output, every candidate provider regardless of eligibility.
 * @param {Array<ModelCandidateIdentity>} completeCatalog - buildCompleteCandidateCatalog() output, same provider catalogs.
 * @returns {Array<RecommendationPoolCandidate>}
 */
function hydrateScoredCandidatePool(scoredAll, completeCatalog) {
  const identityByKey = new Map(completeCatalog.map((identity) => [identity.candidateKey, identity]));
  const pool = [];
  const denied = [];
  for (const scored of scoredAll) {
    const candidateKey = `${scored.adapterId}::${scored.modelId}`;
    const identity = identityByKey.get(candidateKey);
    // No real catalog identity for this exact scored candidate is only
    // possible if the caller passed mismatched provider catalogs to
    // scoreAvailableModels vs buildCompleteCandidateCatalog — defensive,
    // never excludes: an un-joined candidate is treated as lineage-
    // unknown, exactly like any other real unrecognized lineage.
    const fallbackEntitlement = scored.adapterId === "claude"
      ? ENTITLEMENT.UNVERIFIED
      : ENTITLEMENT.NOT_APPLICABLE;
    const hydrated = {
      ...scored,
      candidateKey,
      modelName: identity?.modelName ?? scored.displayName ?? scored.modelId,
      accessMode: identity?.accessMode ?? "manual",
      entitlement: identity?.entitlement ?? fallbackEntitlement,
      entitlementReason: identity?.entitlementReason ?? null,
      evidenceStatus: identity?.evidenceStatus ?? scored.evidenceStatus ?? "scored",
      lineageKey: identity?.lineageKey ?? null,
      generation: identity?.generation ?? null,
      lifecycle: identity?.lifecycle ?? "unknown",
      resourceCost: identity?.resourceCost ?? null
    };
    // Denied entitlement excludes a candidate from SELECTION: it is
    // not a selectable candidate anywhere. It is still returned apart
    // (`denied`) so a caller can keep its benchmark evidence in a comparison
    // and report the exclusion cause; it is never part of a selection pool.
    // Unverified access IS still retained in this internal pool (see this
    // function's own doc above) — recommendation-safe filtering happens in
    // buildScoredCandidatePools, and every real UI selection catalog filters
    // unverified out too.
    if (identity?.entitlement === ENTITLEMENT.DENIED) {
      denied.push(hydrated);
      continue;
    }
    pool.push(hydrated);
  }
  return { pool, denied };
}

// Collapse only dated aliases of the same AA model on the same provider.
// Keep every original identity in the manual pool so explicit overrides still
// resolve the exact CLI id. Entitlement filtering precedes canonicalization.
function dedupeDatedAliases(pool) {
  const seen = new Set();
  const canonical = [...pool].sort((a, b) =>
    Number(/-\d{8}$/.test(a.modelId)) - Number(/-\d{8}$/.test(b.modelId))
      || a.modelId.localeCompare(b.modelId) || a.adapterId.localeCompare(b.adapterId)
  ).filter(model => {
    const key = `${model.adapterId}::${model.modelId.replace(/-\d{8}$/, "")}::${model.slug ?? model.modelId}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const keys = new Set(canonical.map(model => model.candidateKey));
  return pool.filter(model => keys.has(model.candidateKey));
}

/**
 * Builds two candidate pools from one identity hydration pass.
 * `recommendationPool` is fail-closed for per-model entitlement (denied
 * AND unverified excluded). `manualSelectionPool` is the internal,
 * unfiltered-on-unverified pool `hydrateScoredCandidatePool` returns —
 * an audit/evidence-only structure, never offered as a real human
 * selection surface itself (see that function's own doc for exactly
 * which UI catalogs filter it further before any human ever sees a
 * candidate from it). Denied candidates enter neither pool; a superseded one is admitted like any other lifecycle value.
 * @param {Array<object>} scoredAll
 * @param {Array<ModelCandidateIdentity>} completeCatalog
 * `deniedPool` (T24) holds the verified-DENIED scored candidates:
 * never selectable, kept only as comparison evidence and exclusion causes.
 * @returns {{recommendationPool: Array<RecommendationPoolCandidate>, manualSelectionPool: Array<RecommendationPoolCandidate>, deniedPool: Array<RecommendationPoolCandidate>}}
 */
export function buildScoredCandidatePools(scoredAll, completeCatalog) {
  const { pool: manualSelectionPool, denied: deniedPool } = hydrateScoredCandidatePool(scoredAll, completeCatalog);
  const recommendationPool = dedupeDatedAliases(manualSelectionPool.filter((candidate) => AUTOMATIC_ENTITLEMENTS.has(candidate.entitlement)));
  return { recommendationPool, manualSelectionPool, deniedPool };
}

/** Backward-compatible projection for callers that only need safe recommendations. */
export function buildRecommendationPool(scoredAll, completeCatalog) {
  return buildScoredCandidatePools(scoredAll, completeCatalog).recommendationPool;
}

/**
 * Keep the delivery recommendation pool unchanged, adding catalog identities
 * only for owned operational evidence competition, never public AA ranking.
 */
export function buildTeamSelectionPool(scoredAll, completeCatalog) {
  const pool = buildRecommendationPool(scoredAll, completeCatalog);
  const seen = new Set(scoredAll.map((model) => `${model.adapterId}::${model.modelId}`));
  // E4: also admit entitlement-ok catalog identities with no AA score so they
  // can compete via owned operational evidence. Analyst recommendation pools
  // must not call this helper.
  for (const identity of completeCatalog) {
    if (seen.has(identity.candidateKey)) continue;
    // Lifecycle is lineage information only: a superseded identity is admitted like
    // any other lifecycle value, on its access and its own evidence.
    if (identity.entitlement === ENTITLEMENT.DENIED) continue;
    if (!AUTOMATIC_ENTITLEMENTS.has(identity.entitlement)) continue;
    pool.push({
      adapterId: identity.adapterId,
      modelId: identity.modelId,
      displayName: identity.modelName ?? identity.modelId,
      candidateKey: identity.candidateKey,
      modelName: identity.modelName ?? identity.modelId,
      accessMode: identity.accessMode ?? "manual",
      entitlement: identity.entitlement,
      entitlementReason: identity.entitlementReason ?? null,
      evidenceStatus: identity.evidenceStatus ?? "unscored",
      warnings: identity.warnings ?? ["capability_unverified"],
      lineageKey: identity.lineageKey ?? null,
      generation: identity.generation ?? null,
      lifecycle: identity.lifecycle ?? "unknown",
      resourceCost: identity.resourceCost ?? null,
      intelligenceIndex: null,
      codingIndex: null,
      mathIndex: null
    });
  }
  return pool;
}

/**
 * The lineage inventory for the generation-competitiveness policy: every NON-DENIED catalog row, a view separate from the
 * executable pools. It holds the scored rows (verified or not, manual or automatic) joined with their identity, plus the catalog
 * identities AA does not score (no signals: their evidence is incomplete, never imputed). A denied model is not part of it, and no
 * row of it ever becomes a selection candidate through this view: it only lets the policy plan the evaluation of a newer generation.
 * @param {Array<object>} scoredAll
 * @param {Array<ModelCandidateIdentity>} completeCatalog
 * @returns {Array<RecommendationPoolCandidate>}
 */
export function buildGenerationInventory(scoredAll, completeCatalog) {
  const { pool } = hydrateScoredCandidatePool(scoredAll, completeCatalog);
  const seen = new Set(pool.map((row) => row.candidateKey));
  // An owner-consent (credit-billing) family is flagged from its id by the catalog layer's own fail-closed rule, never trusted to an annotation.
  const inventory = pool.map((row) => ({ ...row, ...probePolicyForId(row.modelId) }));
  for (const identity of completeCatalog) {
    if (seen.has(identity.candidateKey) || identity.entitlement === ENTITLEMENT.DENIED) continue;
    inventory.push({
      adapterId: identity.adapterId, modelId: identity.modelId, displayName: identity.modelName ?? identity.modelId, candidateKey: identity.candidateKey,
      modelName: identity.modelName ?? identity.modelId, accessMode: identity.accessMode ?? "manual", entitlement: identity.entitlement,
      entitlementReason: identity.entitlementReason ?? null, evidenceStatus: identity.evidenceStatus ?? "unscored", warnings: identity.warnings ?? ["capability_unverified"],
      lineageKey: identity.lineageKey ?? null, generation: identity.generation ?? null, lifecycle: identity.lifecycle ?? "unknown",
      resourceCost: identity.resourceCost ?? null, intelligenceIndex: null, codingIndex: null, mathIndex: null,
      ...probePolicyForId(identity.modelId)
    });
  }
  return inventory;
}

/**
 * The Automatic Execution Pool: the subset of the Recommendation Pool
 * Kairo can actually launch itself, right now — real routing's own
 * candidate source, never QUALITY/EFFICIENT TEAM's. Requires BOTH a real
 * accessMode of "automatic" (OpenCode Zen is currently manual, and
 * Cursor's own "auto" router model stays manual — see
 * ModelCandidateIdentity's own doc) AND real,
 * current eligibility (adapter availability, quota, launchability — the
 * exact same `eligibility` object checkCandidate/execution-router.js
 * already compute, reused here rather than reimplemented) AND entitlement
 * in {allowed, not_applicable} — denied and unverified Claude never
 * auto-launch. Never mutates or filters the Recommendation Pool itself —
 * an access-mode-manual recommendation stays fully visible
 * there; a caller that wants to actually RUN a task must separately
 * produce a real "Continue in Cursor"-style handoff for it, never a
 * silent fallback to a different, automatically-launchable model the
 * human didn't ask for.
 * @param {Array<RecommendationPoolCandidate>} recommendationPool
 * @param {Record<string, {ok: boolean, reason?: string}>} eligibility - checkCandidate() results per adapterId.
 * @returns {Array<RecommendationPoolCandidate>}
 */
export function buildAutomaticExecutionPool(recommendationPool, eligibility) {
  return recommendationPool.filter((candidate) => (
    candidate.accessMode === "automatic"
    && eligibility[candidate.adapterId]?.ok === true
    && AUTOMATIC_ENTITLEMENTS.has(candidate.entitlement)
    // Billing (slice 1): only subscription_included runs automatically; an allowed entitlement never admits a blocked model.
    && !catalogRowBillingGate(candidate)
  ));
}
