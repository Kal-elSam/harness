// Independent, third-party benchmark snapshots — hand-curated, never a live
// API. Unlike official-benchmark-snapshots.js (vendor-reported, always
// verified:false, half weight), rows here were run by an independent
// leaderboard operator, so they enter the registry as verified evidence.
// Keep the two files separate: the vendor-only rule in the official file
// must stay provable. Refresh by hand when the leaderboard changes.
//
// Each row keeps the agent harness and reasoning effort it was measured
// with, because the same model scores differently under another agent.

import { evaluationDateOrNull, evaluationMarginOrNull, evaluationTextOrNull, evaluationUrlOrNull } from "./benchmark-provenance.js";

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export const INDEPENDENT_BENCHMARK_SNAPSHOTS = [
  {
    source: "tbench-leaderboard",
    url: "https://www.tbench.ai/",
    retrieved: "2026-11-16",
    benchmark: "terminal-bench", benchmarkVersion: "4.1",
    caveat: "Independent Terminal-Bench 4.1 leaderboard; each score is the leaderboard's mean with its stated margin, run with the listed agent and reasoning effort.",
    scores: [
      { adapterId: "claude", modelId: "claude-opus-5-5", value: 65.8, margin: 3.1, agent: "Claude Code", effort: "max", date: "2026-09-22" },
      { adapterId: "claude", modelId: "claude-sonnet-5-5", value: 63.9, margin: 3.0, agent: "Claude Code", effort: "max", date: "2026-09-28" },
      { adapterId: "claude", modelId: "claude-haiku-5-5", value: 40.0, margin: 3.6, agent: "Claude Code", effort: "max", date: "2026-10-07" },
      { adapterId: "codex", modelId: "gpt-6.1-sol", value: 60.9, margin: 3.0, agent: "Codex", effort: "max", date: "2026-09-29" },
      { adapterId: "codex", modelId: "gpt-6.1-terra", value: 53.3, margin: 3.1, agent: "Codex", effort: "max", date: "2026-10-26" },
      { adapterId: "codex", modelId: "gpt-6-luna", value: 15.2, margin: 2.7, agent: "Codex", effort: "max", date: "2026-09-22" },
      { adapterId: "codex", modelId: "gpt-6-astra", value: 60.3, margin: 2.8, agent: "Codex", effort: "max", date: "2026-09-03" },
      { adapterId: "claude", modelId: "claude-fable-5-1", value: 57.6, margin: 3.3, agent: "Claude Code", effort: "xhigh", date: "2026-09-01" }
    ]
  }
];

/** Fail loud on a malformed hand-curated entry; never ingest it silently. */
export function validateIndependentSnapshots(snapshots) {
  const seen = new Set();
  snapshots.forEach((snapshot, index) => {
    const where = `independent snapshot[${index}] (${snapshot.source ?? "?"}/${snapshot.benchmark ?? "?"})`;
    if (!snapshot.source) throw new Error(`${where}: missing source`);
    if (!/^https:\/\//.test(snapshot.url ?? "")) throw new Error(`${where}: url must be a real https link, got ${snapshot.url}`);
    if (!DATE_PATTERN.test(snapshot.retrieved ?? "")) throw new Error(`${where}: retrieved must be an ISO date (YYYY-MM-DD), got ${snapshot.retrieved}`);
    if (!snapshot.benchmark) throw new Error(`${where}: missing benchmark`);
    if (!snapshot.benchmarkVersion) throw new Error(`${where}: missing benchmarkVersion`);
    if (!Array.isArray(snapshot.scores) || !snapshot.scores.length) throw new Error(`${where}: scores must be a non-empty array`);
    for (const score of snapshot.scores) {
      if (!score.adapterId || !score.modelId) throw new Error(`${where}: every score needs adapterId and modelId`);
      if (!score.agent) throw new Error(`${where}: ${score.modelId} is missing agent`);
      if (!score.effort) throw new Error(`${where}: ${score.modelId} is missing effort`);
      if (!Number.isFinite(score.value)) throw new Error(`${where}: ${score.modelId} value must be a finite number`);
      if (score.date != null && !DATE_PATTERN.test(score.date)) throw new Error(`${where}: ${score.modelId} date must be an ISO date`);
      const key = `${snapshot.source}|${snapshot.benchmark}|${snapshot.benchmarkVersion}|${score.adapterId}|${score.modelId}`;
      if (seen.has(key)) throw new Error(`${where}: duplicate row for ${score.adapterId}/${score.modelId}`);
      seen.add(key);
    }
  });
}

/**
 * Records each row as verified, non-vendor evidence; agent and effort ride in modelConfig. Each row also declares the evaluation
 * facts the snapshot states: its source as the publisher, the benchmark and version, the agent as the harness, the effort label as
 * written (its class is derived by the registry), the stated margin, the citation URL and methodology note, and the retrieved
 * date. The file never documents what a score row `date` is (submission, run or listing), so no evaluated date is claimed: the
 * date stays in the row's own `date` field. The evaluator is not stated either and stays null.
 */
export function ingestIndependentBenchmarkEvidence(registry, snapshots = INDEPENDENT_BENCHMARK_SNAPSHOTS) {
  validateIndependentSnapshots(snapshots);
  for (const snapshot of snapshots) {
    for (const { adapterId, modelId, value, agent, effort, date, margin } of snapshot.scores) {
      const id = registry.registerIdentity(adapterId, modelId);
      registry.addEvidence(id, {
        metric: snapshot.benchmark, value, source: snapshot.source, scale: "hundred",
        benchmarkVersion: snapshot.benchmarkVersion, modelConfig: `${agent}, effort ${effort}. ${snapshot.caveat}`,
        date: date ?? snapshot.retrieved, verified: true, vendorReported: false, provenance: "measured",
        evaluation: {
          publisher: evaluationTextOrNull(snapshot.source),
          benchmark: { id: evaluationTextOrNull(snapshot.benchmark), version: evaluationTextOrNull(snapshot.benchmarkVersion) },
          configuration: { effortOriginal: evaluationTextOrNull(effort), harness: evaluationTextOrNull(agent) },
          methodology: { url: evaluationUrlOrNull(snapshot.url), note: evaluationTextOrNull(snapshot.caveat), margin: evaluationMarginOrNull(margin) },
          dates: { retrieved: evaluationDateOrNull(snapshot.retrieved) }
        }
      });
    }
  }
  return registry;
}
