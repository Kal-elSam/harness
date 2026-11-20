// Provenance of a benchmark value: where it comes from and whether it exists at all.
//   measured        - a numeric result from a measurement source (an independent leaderboard run, or AA's own run)
//   vendor_reported - a numeric value the model's own vendor published in its launch table
//   unknown         - no value with a defined measurement: a blank, missing or non-numeric cell, or a vendor zero
//                     nobody attested as a numeric measurement
// A value of unknown is never turned into 0: a zero is data (a worst-case rank), unknown is the absence of data.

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
