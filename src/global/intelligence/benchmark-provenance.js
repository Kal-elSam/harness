// Provenance of a benchmark value: where it comes from and whether it exists at all.
//   measured        - a numeric result from a measurement source (an independent leaderboard run, or AA's own run)
//   vendor_reported - a numeric value the model's own vendor published in its launch table
//   unknown         - no value with a defined measurement: a blank, missing or non-numeric cell, or a vendor zero
//                     nobody attested as a numeric measurement
// A value of unknown is never turned into 0: a zero is data (a worst-case rank), unknown is the absence of data.
//
// The same module also holds the optional `evaluation` object of an evidence row (who made the model, who evaluated it, how and
// when) and the one pure function that derives its evaluationKey. Both are storage only: nothing reads them to score, group,
// admit, qualify, route or deduplicate.

import { classifyEffortVariant, VARIANT_CLASS_ORDER } from "./benchmark-effort-variant.js";

const BLANK_CELLS = new Set(["", "n/a", "na", "-", "—", "–", "unknown", "tbd", "null"]);

/** Whether a hand-curated snapshot cell is blank in one of the ways a table scrape produces. */
export function isBlankCell(value) {
  return value == null || (typeof value === "string" && BLANK_CELLS.has(value.trim().toLowerCase()));
}

/**
 * The numeric value a snapshot score row really measured, or null when it is unknown. A finite non-zero number is a
 * value. A finite zero counts only when the row attests it (`measured: true`): a bare 0 in a hand-transcribed table
 * is indistinguishable from a missing cell parsed as 0. Anything non-numeric that is not a blank cell is malformed
 * and the caller's validation rejects it before this runs.
 * @param {{value?: unknown, measured?: boolean}} score
 * @returns {number|null}
 */
export function snapshotScoreValue(score) {
  const value = score?.value;
  if (isBlankCell(value) || typeof value !== "number" || !Number.isFinite(value)) return null;
  if (value === 0 && score.measured !== true) return null;
  return value;
}

/** @returns {"vendor_reported"|"unknown"} the provenance of one vendor snapshot score row. */
export function snapshotScoreProvenance(score) {
  return snapshotScoreValue(score) == null ? "unknown" : "vendor_reported";
}

/**
 * The provenance of one stored evidence entry: the one its source declared (record field `provenance`, kept only
 * when declared), else derived from the fields every older record carries. A record of an older cache has no
 * declaration and keeps its exact shape.
 * @param {{provenance?: string, vendorReported?: boolean}} entry
 * @returns {"measured"|"vendor_reported"|"unknown"}
 */
export function evidenceProvenance(entry) {
  if (entry?.provenance === "measured" || entry?.provenance === "vendor_reported" || entry?.provenance === "unknown") return entry.provenance;
  return entry?.vendorReported === true ? "vendor_reported" : "measured";
}

// ---------------------------------------------------------------------------------------------------------------------
// The optional `evaluation` object of an evidence row. Every field is optional and null means unknown: a part a source
// does not state is never defaulted, guessed from free text or derived from age.
//
//   modelMaker, accessProvider, benchmarkCreator, evaluator, publisher   five distinct actors, each a non-blank string
//   benchmark      { id, version, subset }
//   configuration  { effortOriginal, effort, harness }  effortOriginal is the label as the source wrote it; effort is its
//                  class in the closed set of benchmark-effort-variant.js, or null when the label does not classify
//   methodology    { url, note, margin }
//   relationship   a declared link between evaluator and maker; a fact, never an independence verdict (an admission decision)
//   dates          { evaluated, published, retrieved }  age of the evaluation, publication date, freshness of the source read
//   status         current | historical | withdrawn, only when the source itself declares it; never derived from age
//   evaluationKey  derived by evaluationKeyOf, never accepted from a caller
// ---------------------------------------------------------------------------------------------------------------------

export const EVALUATION_STATUSES = Object.freeze(["current", "historical", "withdrawn"]);
export const EVALUATION_EFFORT_CLASSES = VARIANT_CLASS_ORDER;

const ACTORS = ["modelMaker", "accessProvider", "benchmarkCreator", "evaluator", "publisher"];
const TEXT_GROUPS = Object.freeze({
  benchmark: ["id", "version", "subset"],
  configuration: ["effortOriginal", "effort", "harness"],
  methodology: ["url", "note", "margin"],
  dates: ["evaluated", "published", "retrieved"]
});
const TOP_LEVEL_KEYS = new Set([...ACTORS, ...Object.keys(TEXT_GROUPS), "relationship", "status", "evaluationKey"]);

const DATE_SHAPE = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2}))?$/;
/** Whether a value is an ISO calendar date (YYYY-MM-DD) or an ISO date-time with a zone (YYYY-MM-DDTHH:MM[:SS[.fff]]Z|+HH:MM), and a real one. */
export function isEvaluationDate(value) {
  const match = typeof value === "string" ? DATE_SHAPE.exec(value) : null;
  if (!match) return false;
  const [year, month, day, hour = "0", minute = "0", second = "0"] = match.slice(1, 7).map(part => (part === undefined ? undefined : Number(part)));
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return false;
  return day >= 1 && day <= new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** Whether a value is an absolute http(s) URL. */
export function isEvaluationUrl(value) {
  if (typeof value !== "string") return false;
  try { return ["http:", "https:"].includes(new URL(value).protocol); } catch { return false; }
}

const isPlainObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const isText = value => typeof value === "string" && value.trim() !== "";

/** `value` when it is a non-blank string, else null: for an ingestion path, which never throws for a quirk of its source. */
export const evaluationTextOrNull = value => (isText(value) ? value : null);
/** `value` when it is a real ISO date or date-time, else null. */
export const evaluationDateOrNull = value => (isEvaluationDate(value) ? value : null);
/** `value` when it is an absolute http(s) URL, else null. */
export const evaluationUrlOrNull = value => (isEvaluationUrl(value) ? value : null);
/** `value` when it is a finite non-negative number, else null. */
export const evaluationMarginOrNull = value => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null);

/**
 * The effort class of a label as a source wrote it ("High", "xhigh", "Thinking"), through the one classifier of
 * benchmark-effort-variant.js; null when the label does not classify. Never a guess.
 * @param {unknown} label
 * @returns {string|null}
 */
export function evaluationEffortClass(label) {
  if (!isText(label)) return null;
  const effort = classifyEffortVariant({ variant: label });
  return EVALUATION_EFFORT_CLASSES.includes(effort) ? effort : null;
}

function checkField(path, value, check, expected) {
  if (value === null || value === undefined) return null;
  if (!check(value)) throw new Error(`evaluation.${path} must be ${expected} or null, got ${JSON.stringify(value)}`);
  return value;
}

/** The evaluation as stored, without its key: validated, every group present, every unknown leaf null. Throws on an invalid value. */
function canonicalEvaluation(evaluation) {
  if (!isPlainObject(evaluation)) throw new Error(`evaluation must be an object or omitted, got ${JSON.stringify(evaluation)}`);
  for (const key of Object.keys(evaluation)) if (!TOP_LEVEL_KEYS.has(key)) throw new Error(`evaluation has an unknown key "${key}"`);
  if (evaluation.evaluationKey !== undefined && evaluation.evaluationKey !== null && typeof evaluation.evaluationKey !== "string") {
    throw new Error(`evaluation.evaluationKey must be a string or null, got ${JSON.stringify(evaluation.evaluationKey)}`);
  }
  const out = {};
  for (const actor of ACTORS) out[actor] = checkField(actor, evaluation[actor], isText, "a non-blank string");
  for (const [group, fields] of Object.entries(TEXT_GROUPS)) {
    const given = evaluation[group] ?? {};
    if (!isPlainObject(given)) throw new Error(`evaluation.${group} must be an object or null, got ${JSON.stringify(given)}`);
    for (const key of Object.keys(given)) if (!fields.includes(key)) throw new Error(`evaluation.${group} has an unknown key "${key}"`);
    out[group] = {};
    for (const field of fields) {
      const path = `${group}.${field}`;
      const value = given[field];
      if (group === "dates") out[group][field] = checkField(path, value, isEvaluationDate, "an ISO date or date-time");
      else if (path === "methodology.url") out[group][field] = checkField(path, value, isEvaluationUrl, "an absolute http(s) URL");
      else if (path === "methodology.margin") out[group][field] = checkField(path, value, v => typeof v === "number" && Number.isFinite(v) && v >= 0, "a finite non-negative number");
      else if (path === "configuration.effort") {
        // Derived from the label only when the source gave none; an explicit null or a documented class is kept as written.
        out[group][field] = value === undefined ? evaluationEffortClass(given.effortOriginal)
          : checkField(path, value, v => EVALUATION_EFFORT_CLASSES.includes(v), `one of ${EVALUATION_EFFORT_CLASSES.join(", ")}`);
      } else out[group][field] = checkField(path, value, isText, "a non-blank string");
    }
  }
  out.relationship = checkField("relationship", evaluation.relationship, isText, "a non-blank string");
  out.status = checkField("status", evaluation.status, v => EVALUATION_STATUSES.includes(v), `one of ${EVALUATION_STATUSES.join(", ")}`);
  return out;
}

const keyText = value => value.trim().toLowerCase();

function deriveEvaluationKey(modelIdentity, canonical) {
  const parts = [canonical.evaluator, canonical.benchmark.id, canonical.benchmark.version, canonical.configuration.effort,
    canonical.configuration.harness, canonical.dates.evaluated];
  // The subset is part of the identity only when stated; every other part must be known, as must the model identity.
  if (!isText(modelIdentity) || parts.some(part => !isText(part))) return null;
  const subset = canonical.benchmark.subset;
  return `evaluation-key/v1:${JSON.stringify([modelIdentity, ...parts, subset].map(part => (part == null ? null : keyText(part))))}`;
}

/**
 * The key of the effective evaluation: the evaluator, the benchmark id, version and (when stated) subset, the model identity,
 * the effort class, the harness and the evaluated date. The publisher is not part of it, so a republication of one evaluation
 * has the same key. It is null when any identifying part is unknown: a model plus a benchmark alone never identifies one.
 * Pure: it reads nothing but its arguments. Text parts compare trimmed and case-insensitively.
 * @param {string|null} modelIdentity - the registry identity id of the evaluated model
 * @param {object|null} evaluation - a declared evaluation (validated here)
 * @returns {string|null}
 */
export function evaluationKeyOf(modelIdentity, evaluation) {
  return deriveEvaluationKey(modelIdentity, canonicalEvaluation(evaluation ?? {}));
}

/**
 * The evaluation of one evidence row as stored: a validated deep copy in one canonical shape (every unknown part null), with its
 * derived evaluationKey. A caller-supplied evaluationKey is type-checked and discarded. Throws on an invalid value.
 * @param {string} modelIdentity - the registry identity id the row belongs to
 * @param {object} evaluation
 */
export function normalizeEvaluation(modelIdentity, evaluation) {
  const canonical = canonicalEvaluation(evaluation);
  return { ...canonical, evaluationKey: deriveEvaluationKey(modelIdentity, canonical) };
}
