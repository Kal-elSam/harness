// Rules that keep hint candidates honest. Pure: no I/O, no fetch.
//
// A hint is an id derived from a public listing slug. It never grants access,
// aptitude or launchability. This module owns three things:
//
//   shape      the only id shape a Claude hint may have. Anything else is not a
//              candidate (it stays a record with a reason).
//   class      `current` hints are at or above the newest documented/observed generation
//              of their family; `legacy` hints are older generations (valid, kept
//              as history, never discarded for being old); `uncertain` hints have
//              a malformed id and are records only.
//   consent    families whose probe may bill credits keep `owner_consent`.
import { resolveLineage } from "../intelligence/model-candidate-catalog.js";
import { EXISTENCE, HINT_CLASS, PROBE_POLICY } from "./contract.js";

export { HINT_CLASS };

// Families whose probe may bill credits or is frontier-priced. The catalog never
// probes them; only an explicit owner consent may.
export const FRONTIER_CREDIT_FAMILIES = Object.freeze(new Set(["fable"]));

// Undated `claude-<tier>-<major>[-<minor>]`, one digit each. A hint id is never
// dated: the date cannot be derived from a listing slug.
const WELL_FORMED_HINT_ID = /^claude-(opus|sonnet|haiku|fable)-([1-9])(?:-(\d))?$/;

/** True only for an id of the strict hint shape that the shared lineage parser also recognises. */
export function isWellFormedHintId(id) {
  if (typeof id !== "string") return false;
  const match = id.match(WELL_FORMED_HINT_ID);
  if (!match) return false;
  const lineage = resolveLineage(id);
  const expected = parseFloat(`${match[2]}.${match[3] ?? "0"}`);
  return lineage !== null && lineage.lineageKey === `claude-${match[1]}` && lineage.generation === expected;
}

/** Family ("fable") of a Claude id from the shared lineage parser, or null. */
export function familyOf(id) {
  const lineage = resolveLineage(id);
  return lineage ? lineage.lineageKey.replace(/^claude-/, "") : null;
}

const segmentsOf = (value) => String(value ?? "").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

/**
 * True when the id (or an explicit family name) belongs to a credit-billing family. Fails CLOSED: it does not depend on the lineage parser
 * reading the id, so `claude-fable-latest`, `claude-fable-preview`, `claude-fable-5.2` or `claude-fable-5-5-beta` are Fable too. The match is
 * on a whole segment of the normalized id (split on every non-alphanumeric), derived from FRONTIER_CREDIT_FAMILIES, never from a model list.
 */
export function isCreditBillingId(id, family = null) {
  if (FRONTIER_CREDIT_FAMILIES.has(familyOf(id))) return true;
  return [...segmentsOf(id), ...segmentsOf(family)].some((segment) => FRONTIER_CREDIT_FAMILIES.has(segment));
}

/** `{probePolicy: "owner_consent"}` for a frontier (credit-billing) family id, else an empty object. `family` is the entry's own family name, when it has one. */
export function probePolicyForId(id, family = null) {
  return isCreditBillingId(id, family) ? { probePolicy: PROBE_POLICY.OWNER_CONSENT } : {};
}

// Documented and observed ids both count as known generations: merging lets a
// documented id become `observed` once a real run reports it.
function newestKnownGenerations(models) {
  const newest = new Map();
  for (const model of models) {
    if (model?.existence !== EXISTENCE.DOCUMENTED && model?.existence !== EXISTENCE.OBSERVED) continue;
    const lineage = resolveLineage(model.id);
    if (!lineage) continue;
    if (!newest.has(lineage.lineageKey) || lineage.generation > newest.get(lineage.lineageKey)) newest.set(lineage.lineageKey, lineage.generation);
  }
  return newest;
}

/**
 * Class of every hint entry in `models`, as a Map id -> class. Only hints are
 * classified. The reference is the newest documented (or observed) generation
 * of the same family in the same model set; a family with none has no newer
 * reference, so its well-formed hints are `current`.
 */
export function classifyHints(models) {
  const list = Array.isArray(models) ? models : [];
  const newest = newestKnownGenerations(list);
  const classes = new Map();
  for (const model of list) {
    if (model?.existence !== EXISTENCE.HINT) continue;
    if (!isWellFormedHintId(model.id)) { classes.set(model.id, HINT_CLASS.UNCERTAIN); continue; }
    const lineage = resolveLineage(model.id);
    const reference = newest.get(lineage.lineageKey);
    classes.set(model.id, reference != null && lineage.generation < reference ? HINT_CLASS.LEGACY : HINT_CLASS.CURRENT);
  }
  return classes;
}
