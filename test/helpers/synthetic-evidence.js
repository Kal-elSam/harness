// Synthetic benchmark evidence for fixtures (stage 03B, rules 5 to 7). A fixture declares what a model row is worth by giving it plain benchmark
// values; the REAL scorer (roleQualificationReasons) then answers qualified, not_qualified or unknown. Nothing here stubs, spies on or skips the scorer,
// and no helper returns a verdict: `scorerVerdict` asks the scorer itself, so a test can state the evidence it relies on and prove it.
import { roleQualificationReasons } from '../../src/global/intelligence/model-intelligence.js';

/** The benchmark values of each kind of evidence. They are the row shape the router tests already build (intelligence, coding, gpqa, hle). */
export const EVIDENCE = Object.freeze({
  /** Clears the demand floor of every role: the scorer answers qualified (public_evidence). */
  qualified: Object.freeze({ intelligenceIndex: 50, codingIndex: 90, gpqa: 0.8, hle: 0.7 }),
  /** Qualified and measured in every capability the role definitions ask for (terminal, software, instruction following, agentic, latency): the scorer answers qualified for every role. */
  measured: Object.freeze({ intelligenceIndex: 50, codingIndex: 90, gpqa: 0.8, hle: 0.7, terminalBenchV2: 0.8, cursorbench: 80, ifBench: 0.8, agenticIndex: 80, endToEndSeconds: 5 }),
  /** Measured and below the demand floor: the scorer answers not_qualified (below_role_floor). */
  negative: Object.freeze({ intelligenceIndex: 5, codingIndex: 5, gpqa: 0.05, hle: 0.01 }),
  /** No measurement for any required capability: the scorer answers capability_unmeasured, which the authority reads as unknown. */
  unknown: Object.freeze({})
});

/** A copy of the row carrying the benchmark values of the named kind. The identity fields (adapterId, modelId, price, access mode) stay as they were. */
export const withEvidence = (row, kind = 'qualified') => ({ ...row, ...EVIDENCE[kind] });

/** Rows with the named kind of evidence, in order. */
export const scoredModels = (rows, kind = 'qualified') => rows.filter(Boolean).map(row => withEvidence(row, kind));

/** The model of every seat of a project team (and its persisted fallback), as scored rows: what a router call passes as `models`. */
export function scoredSeats(strategy, kind = 'qualified') {
  const rows = (strategy?.projectTeam ?? []).flatMap(seat => [seat?.model, seat?.fallback]).filter(row => row?.modelId);
  const unique = new Map(rows.map(row => [`${row.adapterId}::${row.modelId}`, row]));
  return scoredModels([...unique.values()], kind);
}

/** The scorer's own verdict for one model among `models` for one role: { qualified, code, detail } or null when the scorer does not list it. */
export function scorerVerdict(models, model, role, { roleCapabilities = { [role]: { required: ['reasoning'] } } } = {}) {
  const verdicts = roleQualificationReasons(models, null, { role, roleCapabilities });
  return verdicts.get(`${model.adapterId}::${model.modelId}`) ?? null;
}
