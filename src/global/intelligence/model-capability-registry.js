// The "Model Intelligence Foundation": a raw evidence store, never a
// computed score. Every fact Kairo knows about a model — regardless of
// which source it came from — gets recorded here with its provenance
// (source, benchmark version, model config/harness, date, whether the
// source itself independently verified it) instead of being collapsed
// into a single number immediately. Routing (AI TEAM, the old FIT) can
// later be rebuilt on top of this without re-deriving evidence collection
// each time a new source is added.
//
// Deliberately out of scope here: role scores, confidence-weighted
// averages across sources, or automatic cross-source consensus. Averaging
// two benchmark runs from different harnesses/versions isn't honest —
// they're not measuring the same thing. This module only stores evidence
// and, at most, picks the single most trustworthy entry for a metric
// (bestEvidence) — it never blends.
//
// No cross-provider identity unification is attempted either: claiming
// "this Codex model IS this OpenCode model" needs real evidence Kairo
// doesn't have. Each (adapterId, modelId) pair is its own identity.

import { normalizeEvaluation } from "./benchmark-provenance.js";

function identityKey(adapterId, modelId) {
  return `${adapterId}:${modelId}`;
}

const REQUIRED_EVIDENCE_FIELDS = ["metric", "value", "source"];
// Where a value comes from: a measurement, a number the model's own vendor published, or no defined measurement.
const PROVENANCE_VALUES = new Set(["measured", "vendor_reported", "unknown"]);

/**
 * @returns {{
 *   registerIdentity: (adapterId: string, modelId: string, displayName?: string|null) => string,
 *   addEvidence: (id: string, entry: object) => object,
 *   getEvidence: (id: string, metric?: string) => object[],
 *   getIdentity: (id: string) => object|null,
 *   listIdentities: () => object[]
 * }}
 */
export function createCapabilityRegistry() {
  const identities = new Map();
  const evidence = new Map();

  return {
    /** Idempotent: re-registering the same (adapterId, modelId) returns the same id without overwriting displayName. */
    registerIdentity(adapterId, modelId, displayName = null) {
      const id = identityKey(adapterId, modelId);
      if (!identities.has(id)) identities.set(id, { id, adapterId, modelId, displayName });
      return id;
    },

    /**
     * Appends one piece of raw evidence — never overwrites or merges with
     * existing entries, since a model can genuinely have multiple real
     * measurements for the same metric (different sources, versions,
     * configs) that must stay distinguishable.
     * @param {string} id - from registerIdentity()
     * An optional `evaluation` object (see benchmark-provenance.js) records who made, ran and published the evaluation, how and
     * when. It is stored as a validated, frozen copy in one canonical shape and read by nothing that scores, admits or routes.
     * @param {{metric: string, value: number, source: string, benchmarkVersion?: string|null, modelConfig?: string|null, date?: string|null, verified?: boolean, vendorReported?: boolean, provenance?: "measured"|"vendor_reported"|"unknown", evaluation?: object|null}} entry
     */
    addEvidence(id, entry) {
      if (!identities.has(id)) throw new Error(`capability-registry: unknown model identity "${id}" — call registerIdentity() first`);
      for (const key of REQUIRED_EVIDENCE_FIELDS) {
        if (entry[key] == null) throw new Error(`capability-registry: evidence for "${id}" is missing required field "${key}"`);
      }
      if (entry.scale != null && entry.scale !== "unit" && entry.scale !== "hundred") {
        throw new Error(`capability-registry: evidence for "${id}" has invalid scale "${entry.scale}" — must be "unit", "hundred", or omitted`);
      }
      if (entry.provenance !== undefined && !PROVENANCE_VALUES.has(entry.provenance)) {
        throw new Error(`capability-registry: evidence for "${id}" has invalid provenance "${entry.provenance}" — must be measured, vendor_reported, unknown, or omitted`);
      }
      let evaluation = null;
      if (entry.evaluation != null) {
        try { evaluation = normalizeEvaluation(entry.evaluation); }
        catch (error) { throw new Error(`capability-registry: evidence for "${id}" has an invalid evaluation: ${error.message}`); }
      }
      const record = {
        metric: entry.metric,
        value: entry.value,
        source: entry.source,
        benchmarkVersion: entry.benchmarkVersion ?? null,
        modelConfig: entry.modelConfig ?? null,
        date: entry.date ?? null,
        verified: entry.verified === true,
        // S15: the model's own vendor published this value; scoring weighs it half.
        vendorReported: entry.vendorReported === true,
        // The REAL scale this exact value was reported on ("unit": 0-1
        // fraction, "hundred": 0-100 percentage-like score) — set by the
        // ingestion source that actually knows it, e.g.
        // ingestHuggingFaceLeaderboardEvidence's own real, live-verified
        // knowledge that HLE via Hugging Face reports 0-100 (63.9), never
        // a 0-1 fraction. Optional (null when omitted) so capability-
        // scoring.js's own BENCHMARK_IDENTITIES metric-name-based scale
        // stays a valid fallback for older evidence that never declared
        // one — see capability-scoring.js's bestAcrossAliases for the
        // real bug this fixes: two sources sharing one metric NAME
        // ("hle") but reporting in genuinely different real scales must
        // never both defer to a single scale guessed from the name alone.
        scale: entry.scale ?? null,
        // Additive: present only when the ingestion source declared it, so every older record keeps its exact shape.
        ...(entry.provenance !== undefined ? { provenance: entry.provenance } : {})
      };
      // Additive: present only when declared. The evaluation never changes how a row is scored, admitted or routed. It is stored
      // frozen and its property cannot be reassigned or deleted, so no record handed out by addEvidence or getEvidence can change it
      // after validation; the rest of the record keeps the mutability it always had. It stays enumerable for every serializer.
      if (evaluation) Object.defineProperty(record, "evaluation", { value: evaluation, enumerable: true, writable: false, configurable: false });
      if (!evidence.has(id)) evidence.set(id, []);
      evidence.get(id).push(record);
      return record;
    },

    /** All evidence for a model, optionally filtered to one metric. Empty array, never null, when there's none. */
    getEvidence(id, metric = null) {
      const all = evidence.get(id) ?? [];
      return metric ? all.filter((e) => e.metric === metric) : [...all];
    },

    getIdentity(id) {
      return identities.get(id) ?? null;
    },

    listIdentities() {
      return [...identities.values()];
    }
  };
}

/**
 * The single most trustworthy piece of evidence for a metric — never an
 * average or blend, since incompatible benchmark versions/harnesses can't
 * be honestly combined into one number. Preference: independently
 * verified first, then most recent. Returns null (never a guess) when no
 * evidence exists for that model/metric.
 * @param {ReturnType<createCapabilityRegistry>} registry
 * @param {string} id
 * @param {string} metric
 */
export function bestEvidence(registry, id, metric) {
  const entries = registry.getEvidence(id, metric);
  if (!entries.length) return null;
  return [...entries].sort((a, b) => {
    if (a.verified !== b.verified) return a.verified ? -1 : 1;
    const dateValue = (entry) => (entry.date ? Date.parse(entry.date) : Number.NEGATIVE_INFINITY);
    return dateValue(b) - dateValue(a);
  })[0];
}
