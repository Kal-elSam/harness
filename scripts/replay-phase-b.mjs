#!/usr/bin/env node
// Offline replay only. Never imports service wiring, reads ambient state, or writes files.
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { quotaPressure } from "../src/global/intelligence/quota-pacing.js";
import { rolesWhere, roleView, isModelCompatibleWithRole } from "../src/global/intelligence/role-registry.js";

const HELP = `Usage: node scripts/replay-phase-b.mjs --proposal PATH [--routing-cache PATH]
  --max-compositions N  Maximum eligible compositions (default 100000)
  --light-scenario no-band  Remove the band gate for registry light-tier roles
  --light-floor F        Also replace all light floors with F in [0,1]
  --json                Print structured JSON instead of text
  --help                Print this help
Offline, read-only: no proposal approval or production selection changes.
Exact search; refuses oversized eligible spaces without sampling.
Weight grid: nonnegative Q/R/S weights in quarter steps summing to one.
Sensitivity normalizes each axis by its maximum known composition value.
All tied winners are reported; weights are scenarios, not measured preferences.
R = sum((1 - gapValue) * volumeWeight); gapValue includes each candidate's
incomplete-evidence penalty. Stored seat coverage/confidence are context only.
Missing or invalid gapValue/volumeWeight makes R unknown.
Text summarizes tied winners by role and lists at most 12 frontier compositions
with counted overflow; JSON retains all composition and sensitivity details.
Unknown terms never enter rankings; T is always unknown.
Light scenarios are what-if inputs, not qualifications; owned verified outcomes
are the proof. Role-local admission still faces the whole-team constraints.
The light table shows floorToAdmit<=gapValue: lower the floor to that threshold
or below (zero is the mathematical minimum); other gates may still exclude it.
Capability diagnostics inspect explicit per-row capabilityValues (unit values),
not aggregate gapValue, before any later capability-weight replay.
`;
const SOURCES = {
  Q: "proxy: sum(selection.evaluated.costPerTask * selection.evaluated.volumeWeight); costSource/costScale retained; not measured subscription quota",
  R: "proxy: sum((1 - selection.evaluated.gapValue) * selection.evaluated.volumeWeight); gapValue already includes each candidate's incomplete-evidence penalty; stored seat coverage/confidence are context only",
  S: "proxy: sum(quotaPressure(providerCapacity[adapterId]).pressure * selection.evaluated.volumeWeight); stored quotaWindows/ quotaRemainingPercent/ quotaPaceFactor; fixed replay clock",
  T: "unknown: no measured completion-and-acceptance duration; excluded from ranking"
};
// Source: model-intelligence.js:922-927, 970-975. The provider technical
// ceiling is private (:676). S17(c) does not make that soft production
// preference a replay hard constraint (assignOneRole overrides it at :912).
// evidence_gap depends on feasibility, but the snapshot lacks alternative-specific
// evidence to rerun that guard safely: preserve the exclusion and disclose it.
const CLASSIFICATION = {
  model_cap: { kind: "composition-dependent", replay: "recompute", source: "model-intelligence.js:924" },
  provider_cap: { kind: "composition-dependent", replay: "recompute", source: "model-intelligence.js:925; soft override :912", note: "not a hard constraint in S17(c)" },
  reviewer_independence: { kind: "composition-dependent", replay: "recompute", source: "model-intelligence.js:926" },
  outside_band: { kind: "order-independent", replay: "exclude", source: "model-intelligence.js:973" },
  evidence_gap: { kind: "composition-dependent", replay: "conservative-exclusion", source: "model-intelligence.js:970; feasibility not reconstructible" }
};
const builders = new Set(rolesWhere("builder"));
const reviewers = new Set(rolesWhere("independentReview"));
const key = model => model?.candidateKey ?? (model?.adapterId && model?.modelId ? `${model.adapterId}::${model.modelId}` : null);
const finite = value => typeof value === "number" && Number.isFinite(value);
const nonnegative = value => finite(value) && value >= 0;
const unit = value => finite(value) && value >= 0 && value <= 1;
const term = (value, source, details = {}) => ({ value, status: value === null ? "unknown" : "proxy", source, ...details });
const axes = ["Q", "R", "S"];
function seatTerms(row, capacity) {
  const volume = nonnegative(row.volumeWeight) ? row.volumeWeight : null;
  const risk = unit(row.gapValue) ? 1 - row.gapValue : null;
  const windows = capacity?.quotaWindows ?? [];
  const knownQuota = (finite(capacity?.quotaRemainingPercent) && capacity.quotaRemainingPercent >= 0 && capacity.quotaRemainingPercent <= 100)
    || (finite(capacity?.quotaPaceFactor) && capacity.quotaPaceFactor >= 0 && capacity.quotaPaceFactor <= 4)
    || windows.some(w => finite(w.paceFactor) && w.paceFactor >= 0 && w.paceFactor <= 4);
  return {
    Q: term(volume !== null && nonnegative(row.costPerTask) ? row.costPerTask * volume : null, SOURCES.Q, { costSource: row.costSource ?? "unknown", costScale: row.costScale ?? "unknown" }),
    R: term(volume !== null && risk !== null ? risk * volume : null, SOURCES.R),
    S: term(volume !== null && knownQuota ? quotaPressure(capacity, { now: 0 }).pressure * volume : null, SOURCES.S),
    T: term(null, SOURCES.T)
  };
}
function totals(perSeat) {
  return Object.fromEntries([...axes, "T"].map(axis => {
    const terms = Object.values(perSeat).map(t => t[axis]);
    const scales = new Set(terms.map(t => t.costScale));
    const known = terms.every(t => t.value !== null) && (axis !== "Q" || (scales.size === 1 && !scales.has("unknown")));
    return [axis, term(known ? terms.reduce((sum, t) => sum + t.value, 0) : null, SOURCES[axis])];
  }));
}
const comparable = composition => axes.every(k => composition.terms[k].value !== null);
const dominates = (a, b) => comparable(a) && comparable(b)
  && axes.every(k => a.terms[k].value <= b.terms[k].value)
  && axes.some(k => a.terms[k].value < b.terms[k].value);

function replay(document, cache, inputs, maximum, scenario = null) {
  const proposal = document.proposal;
  if (document.schema !== "kairo.pending-team-proposal/v1" || !proposal || !Array.isArray(proposal.projectTeam) || !proposal.projectTeam.length) throw Error("Invalid pending proposal input");
  if (proposal.status === "approved" || proposal.approvedAt) throw Error("Input is not a pending proposal");
  if (cache && cache.schema !== "kairo.routing-input-cache/v2") throw Error("Invalid routing cache input schema");
  const capacity = proposal.providerCapacity ?? cache?.providerCapacity ?? {};
  const evaluations = new Map((proposal.efficientTeam ?? []).map(r => [r.role, r.selection?.evaluated ?? []]));
  const unclassified = [...evaluations].flatMap(([role, rows]) => rows
    .filter(row => row.blockedBy && !CLASSIFICATION[row.blockedBy])
    .map(row => ({ role, candidate: key(row), blockedBy: row.blockedBy })));
  const tiers = roleView("tier");
  const lightRoles = [];
  const roles = proposal.projectTeam.map(seat => {
    if (!key(seat.model) || !Array.isArray(seat.pool)) throw Error("Invalid stored seat or pool");
    const evaluated = evaluations.get(seat.role) ?? [];
    const stored = evaluated.find(r => key(r) === key(seat.model));
    const utility = seat.pool.find(r => key(r) === key(seat.model))?.utility;
    const constraints = [];
    const candidates = [];
    const light = scenario && tiers[seat.role] === "light";
    const requiredFloor = light && scenario.floor !== null ? scenario.floor : seat.decisionEvidence?.requiredFloor;
    // Stored pools can omit band-excluded rows. Reconsider the evaluated cohort
    // only for scenario light roles, through the same gates and exact search.
    for (const pooled of light ? evaluated : seat.pool) {
      const row = evaluated.find(r => key(r) === key(pooled));
      const reasons = [];
      if (!row) reasons.push("missing_evaluation");
      else {
        if (row.blockedBy && !CLASSIFICATION[row.blockedBy]) {
          reasons.push("unclassified");
        } else if (row.blockedBy && CLASSIFICATION[row.blockedBy].replay !== "recompute" && !(light && row.blockedBy === "outside_band")) reasons.push(row.blockedBy);
        // The stored cohort has already passed production access/class filtering.
        // A false inBand caused by an order-dependent gate is not permanent:
        // independence filtering changes the pool before evidence is built (:1524).
        if (!light && row.inBand !== true && CLASSIFICATION[row.blockedBy]?.replay !== "recompute") reasons.push("stored_not_in_band");
        if (!unit(row.gapValue) || !unit(requiredFloor)) reasons.push("unknown_capability_floor");
        else if (row.gapValue < requiredFloor) reasons.push("capability_floor");
        if (cache?.eligibility?.[row.adapterId]?.ok === false) reasons.push("access");
        if (cache?.models?.length && !isModelCompatibleWithRole(row, seat.role, cache.models)) reasons.push("class_compatibility");
        const cap = capacity[row.adapterId];
        if (cap?.quotaRemainingPercent === 0 || cap?.quotaWindows?.some(w => w.remainingPercent === 0)) reasons.push("exhausted_quota");
      }
      constraints.push({ candidate: key(pooled), storedBlock: row?.blockedBy ?? null, reasons });
      if (!reasons.length) candidates.push({ ...row, key: key(pooled), terms: seatTerms(row, capacity[row.adapterId]) });
    }
    if (light) {
      const table = evaluated.map(row => {
        const reasons = constraints.find(c => c.candidate === key(row))?.reasons ?? ["missing_evaluation"];
        return {
          candidate: key(row), gapValue: unit(row.gapValue) ? row.gapValue : null,
          costPerTask: nonnegative(row.costPerTask) ? row.costPerTask : null,
          storedBlock: row.blockedBy ?? null,
          meetsStoredFloor: unit(row.gapValue) && unit(seat.decisionEvidence?.requiredFloor)
            ? row.gapValue >= seat.decisionEvidence.requiredFloor : null,
          floorToAdmit: unit(row.gapValue) ? row.gapValue : null,
          admitted: reasons.length === 0, reasons
        };
      });
      // A role-local minimum, not a promise that a complete composition can seat it.
      // Unknown-cost candidates are not comparable, not a veto on known costs.
      const admitted = table.filter(c => c.admitted && c.costPerTask !== null);
      const cheapest = [...admitted].sort((a, b) => a.costPerTask - b.costPerTask
        || (a.candidate < b.candidate ? -1 : a.candidate > b.candidate ? 1 : 0))[0]?.candidate ?? null;
      lightRoles.push({ role: seat.role, storedFloor: seat.decisionEvidence?.requiredFloor ?? null,
        requiredFloor: requiredFloor ?? null, candidates: table, cheapestAdmitted: cheapest });
    }
    candidates.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    if (new Set(candidates.map(c => c.key)).size !== candidates.length) throw Error("Duplicate candidate in role pool");
    return {
      role: seat.role, greedy: key(seat.model),
      evidenceContext: { scope: "stored greedy seat context", coverage: seat.decisionEvidence?.coverage ?? null, confidence: seat.decisionEvidence?.confidence ?? null },
      flatValuation: seat.pool.length > 0 && seat.pool.every(c => finite(c.utility) && c.utility === seat.pool[0].utility),
      higherCandidates: seat.pool.filter(c => finite(utility) && finite(c.utility) && c.utility > utility).map(c => ({
        candidate: key(c), utility: c.utility, blockedBy: evaluated.find(r => key(r) === key(c))?.blockedBy ?? null
      })),
      constraints, candidates, greedyTerms: seatTerms(stored ?? {}, capacity[seat.model.adapterId])
    };
  });
  if (new Set(roles.map(r => r.role)).size !== roles.length) throw Error("Duplicate role");
  // Memoized exact counting precedes materialization. No bounded result is emitted
  // until the entire eligible space is known to fit the requested maximum.
  const memo = new Map();
  const usage = new Map(), buildProviders = new Map(), reviewProviders = new Map();
  const change = (map, id, delta) => { const n = (map.get(id) ?? 0) + delta; if (n) map.set(id, n); else map.delete(id); };
  function allowed(role, c) {
    return (usage.get(c.key) ?? 0) < 2
      && (!builders.has(role) || !reviewProviders.has(c.adapterId))
      && (!reviewers.has(role) || !buildProviders.has(c.adapterId));
  }
  function apply(role, c, delta) {
    change(usage, c.key, delta);
    if (builders.has(role)) change(buildProviders, c.adapterId, delta);
    if (reviewers.has(role)) change(reviewProviders, c.adapterId, delta);
  }
  const state = map => [...map].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  function count(index) {
    if (index === roles.length) return 1n;
    const signature = JSON.stringify([index, ...[usage, buildProviders, reviewProviders].map(state)]);
    if (memo.has(signature)) return memo.get(signature);
    let total = 0n;
    for (const c of roles[index].candidates) if (allowed(roles[index].role, c)) {
      apply(roles[index].role, c, 1); total += count(index + 1); apply(roles[index].role, c, -1);
    }
    memo.set(signature, total);
    return total;
  }
  const eligibleCount = count(0);
  let lightScenario;
  if (scenario) {
    const capabilities = roleView("capabilities");
    const components = [...evaluations].flatMap(([role, rows]) => rows.map(row => {
      const required = capabilities[role]?.required;
      const absent = required?.filter(name => !unit(row.capabilityValues?.[name])) ?? ["unknown role capability definition"];
      return { role, candidate: key(row), capabilities: absent };
    }));
    const missing = components.filter(row => row.capabilities.length);
    lightScenario = {
      name: scenario.floor === null ? "no-band" : `no-band; light-floor=${scenario.floor}`,
      tierSource: "role-registry.roleView(tier)",
      warning: "what-if, not a qualification: a candidate admitted by a lowered floor or a removed band has no proof of ability; owned verified outcomes are the proof.",
      admission: "Role-local admission only; Reviewer independence and the two-role model cap still apply to every composition. Cheapest compares admitted candidates with known costs; unknown costs are not comparable.",
      floorMeaning: "floorToAdmit<=gapValue is the threshold to lower to, not a minimum required ability; any lower floor also clears it, but other gates may still exclude it.",
      roles: lightRoles,
      capabilityInputs: { complete: missing.length === 0, missing, candidates: components,
        source: "selection.evaluated[].capabilityValues for each role's required capabilities",
        explanation: "missing input: per-candidate per-capability capabilityValues; aggregate gapValue cannot reweight capabilities. Explicit component values are needed for a later replay of different capability weights." }
    };
  }
  const header = {
    ...(lightScenario ? { lightScenario } : {}),
    schema: "kairo.phase-b-replay/v1", inputs, sources: SOURCES, direction: "lower is better for Q, R and S",
    blockClassification: CLASSIFICATION, unclassified, eligibleCount: String(eligibleCount),
    bindingConstraints: ["stored class/access/floor cohort; inBand unless composition-blocked", "conservative evidence_gap exclusion", "Reviewer providers differ from every Builder provider", "at most two roles per model"],
    limitations: ["No measured quota consumption, failure/rework or acceptance time is present in these evaluation fields.",
      "R uses per-candidate gapValue including its stored incomplete-evidence penalty. Greedy-seat coverage/confidence are labels only, never multipliers.",
      "Class/access are inherited from stored evaluated cohort; optional cache can add exclusions, never restore a candidate.",
      "Evidence-gap feasibility cannot be reconstructed from the snapshot; those blocks remain conservative exclusions.",
      "provider_cap is an order-dependent soft production preference, not an additional hard constraint in S17(c)."]
  };
  if (eligibleCount > BigInt(maximum)) return { ...header, error: `Eligible count ${eligibleCount} exceeds --max-compositions ${maximum}` };
  const compositions = [], selected = [];
  function enumerate(index) {
    if (index === roles.length) {
      const seats = Object.fromEntries(roles.map((r, i) => [r.role, selected[i].key]));
      const perSeat = Object.fromEntries(roles.map((r, i) => [r.role, selected[i].terms]));
      compositions.push({ id: `C${compositions.length + 1}`, seats, seatTerms: perSeat, terms: totals(perSeat) });
      return;
    }
    for (const c of roles[index].candidates) if (allowed(roles[index].role, c)) {
      apply(roles[index].role, c, 1); selected.push(c); enumerate(index + 1); selected.pop(); apply(roles[index].role, c, -1);
    }
  }
  enumerate(0);
  const greedySeats = Object.fromEntries(roles.map(r => [r.role, r.greedy]));
  const greedy = { seats: greedySeats, terms: totals(Object.fromEntries(roles.map(r => [r.role, r.greedyTerms]))) };
  const match = compositions.find(c => roles.every(r => c.seats[r.role] === r.greedy));
  greedy.eligible = !!match;
  const known = compositions.filter(comparable);
  // Unknown cost scales cannot be compared against known scales or each other.
  const scalesPresent = new Set(known.flatMap(c => Object.values(c.seatTerms).map(t => t.Q.costScale)));
  const rankable = scalesPresent.size <= 1 ? known : [];
  const greedyScales = new Set(roles.map(r => r.greedyTerms.Q.costScale));
  const sameGreedyScale = greedyScales.size === 1 && [...greedyScales][0] === [...scalesPresent][0];
  greedy.dominatedBy = sameGreedyScale ? rankable.filter(c => dominates(c, greedy)).map(c => c.id) : [];
  let frontier = [];
  for (const candidate of rankable) {
    if (frontier.some(other => dominates(other, candidate))) continue;
    frontier = frontier.filter(other => !dominates(candidate, other));
    frontier.push(candidate);
  }
  greedy.onFrontier = match ? frontier.some(c => c.id === match.id) : false;
  const scales = Object.fromEntries(axes.map(k => [k, rankable.reduce((max, c) => Math.max(max, c.terms[k].value), 0) || 1]));
  const rows = [];
  for (let q = 0; q <= 4 && rankable.length; q++) for (let r = 0; r <= 4 - q; r++) {
    const weights = { Q: q / 4, R: r / 4, S: (4 - q - r) / 4 };
    const score = c => axes.reduce((sum, k) => sum + weights[k] * c.terms[k].value / scales[k], 0);
    const minimum = rankable.reduce((min, c) => Math.min(min, score(c)), Infinity);
    rows.push({ weights, winners: rankable.filter(c => Math.abs(score(c) - minimum) <= 1e-12).map(c => c.id) });
  }
  return { ...header, compositions, frontier: frontier.map(c => c.id), greedy,
    ranking: !compositions.length ? "No eligible composition; frontier and sensitivity are empty" : rankable.length === compositions.length ? "Complete proxy Pareto frontier" : "Partial or unavailable: unknown terms or incomparable cost scales excluded, not proven inferior",
    unknownCompositions: compositions.filter(c => !rankable.includes(c)).map(c => c.id),
    sensitivity: { normalization: "divide each term by maximum known composition value; zero axis uses 1", scales, rows,
      seatChanges: Object.fromEntries(roles.map(role => [role.role, {
        vectorsWithChange: rows.filter(row => row.winners.some(id => compositions.find(c => c.id === id).seats[role.role] !== role.greedy)).length,
        vectors: rows.length, ties: "any tied winner changing the greedy seat counts once"
      }])) },
    roles: roles.map(({ candidates, greedyTerms, ...role }) => ({ ...role,
      unrankableCandidates: candidates.filter(c => axes.some(k => c.terms[k].value === null)).map(c => ({
        candidate: c.key,
        reasons: [
          ...(!nonnegative(c.volumeWeight) ? ["missing or invalid volumeWeight"] : []),
          ...(!nonnegative(c.costPerTask) ? ["missing costPerTask or invalid costPerTask"] : []),
          ...(!c.costScale || c.costScale === "unknown" ? ["missing costScale"] : []),
          ...(!unit(c.gapValue) ? ["missing or invalid gapValue"] : []),
          ...(c.terms.S.value === null && nonnegative(c.volumeWeight) ? ["missing or invalid quota capacity"] : [])
        ]
      })),
      phaseBSeats: [...new Set(frontier.map(c => c.seats[role.role]))].sort()
    }))
  };
}
function textReport(report) {
  const lines = ["Phase B whole-team replay (offline, read-only; no proposal approval)", report.direction];
  for (const [axis, source] of Object.entries(report.sources)) lines.push(`${axis}: ${source}`);
  for (const input of report.inputs) lines.push(`Input ${input.path} sha256=${input.sha256}`);
  if (report.lightScenario) {
    const scenario = report.lightScenario;
    lines.push(`Scenario: ${scenario.name}; tier source: ${scenario.tierSource}`,
      scenario.warning, scenario.admission, scenario.floorMeaning, "Light-role table:");
    for (const role of scenario.roles) {
      lines.push(`Light role ${role.role}: storedFloor=${role.storedFloor ?? "unknown"}; scenarioFloor=${role.requiredFloor ?? "unknown"}`);
      for (const c of role.candidates) lines.push(
        `${role.role} ${c.candidate}: gapValue=${c.gapValue ?? "unknown"}; costPerTask=${c.costPerTask ?? "unknown"}; storedBlock=${c.storedBlock ?? "none"}; meetsStoredFloor=${c.meetsStoredFloor ?? "unknown"}; floorToAdmit<=${c.floorToAdmit ?? "unknown"}; admitted=${c.admitted}; reasons=${c.reasons.join("+") || "none"}`);
      const cheapest = role.candidates.find(c => c.candidate === role.cheapestAdmitted);
      const unknown = role.candidates.filter(c => c.admitted && c.costPerTask === null).map(c => c.candidate).sort();
      lines.push(`Cheapest admitted ${role.role}: ${role.cheapestAdmitted ?? "none"}; costPerTask=${cheapest?.costPerTask ?? "unknown"}; not comparable (unknown cost)=${unknown.join(",") || "none"} (role-local, before composition constraints)`);
    }
    lines.push(`Per-capability values: ${scenario.capabilityInputs.complete ? "complete" : "incomplete"}; source: ${scenario.capabilityInputs.source}`);
    if (!scenario.capabilityInputs.complete) lines.push(scenario.capabilityInputs.explanation);
    for (const role of new Set(scenario.capabilityInputs.candidates.map(c => c.role))) {
      const missing = scenario.capabilityInputs.missing.filter(c => c.role === role);
      const capabilities = [...new Set(missing.flatMap(c => c.capabilities))].sort();
      lines.push(`Capability input ${role}: missing candidates=${missing.length}; capabilities=${capabilities.join(",") || "none"}`);
    }
  }
  if (report.error) return [...lines, `Eligible compositions: ${report.eligibleCount}`, report.error].join("\n");
  const byId = new Map(report.compositions.map(c => [c.id, c]));
  const unknown = new Set(report.unknownCompositions);
  const rankable = report.compositions.filter(c => !unknown.has(c.id));
  const frontier = report.frontier.map(id => byId.get(id));
  const formatTotals = c => axes.map(k => `${k}=${c.terms[k].value ?? "unknown"}`).join(" ");
  const formatComposition = c => `${c.id}: ${formatTotals(c)}; ${Object.entries(c.seats).map(([r, seat]) => `${r}=${seat}`).join("; ")}`;
  lines.push(`Counts: eligible=${report.eligibleCount}; rankable=${rankable.length}; unrankable=${unknown.size}; frontier=${frontier.length}`,
    ...Array.from({ length: Math.ceil(report.limitations.length / 2) }, (_, i) => `Limitation: ${report.limitations.slice(i * 2, i * 2 + 2).join(" ")}`), report.ranking,
    `Greedy: ${formatTotals(report.greedy)}; eligible=${report.greedy.eligible}; on frontier=${report.greedy.onFrontier}; dominated by count=${report.greedy.dominatedBy.length}`);
  for (const axis of axes) {
    // Composition enumeration is deterministic id order; retain the first tie.
    const minimum = rankable.reduce((best, c) => !best || c.terms[axis].value < best.terms[axis].value ? c : best, null);
    lines.push(`Minimum ${axis}: ${minimum ? formatComposition(minimum) : "unknown (no rankable compositions)"}`);
  }
  lines.push("Frontier seats by role (count = frontier compositions using seat; evidence labels describe stored greedy seat only):");
  for (const role of report.roles) {
    const counts = role.phaseBSeats.map(seat => `${seat} (${frontier.filter(c => c.seats[role.role] === seat).length})`);
    const coverage = role.evidenceContext.coverage === null ? "unknown" : Object.entries(role.evidenceContext.coverage).map(([name, c]) => `${name}:${c.have ?? "unknown"}/${c.active ?? "unknown"}`).join(",");
    lines.push(`${role.role}: greedy=${role.greedy}; Phase B=${counts.join(", ") || "none"}; confidence=${role.evidenceContext.confidence ?? "unknown"}; coverage=${coverage}`);
    lines.push(`  Flat valuation=${role.flatValuation}; Higher=${role.higherCandidates.map(c => `${c.candidate} utility=${c.utility} blockedBy=${c.blockedBy ?? "none"}`).join(", ") || "none"}; Constraints: ${role.constraints.map(c => `${c.candidate}=${c.reasons.join("+") || "eligible"}`).join("; ")}`);
    for (const c of role.unrankableCandidates) lines.push(`Unrankable ${role.role}: ${c.candidate}: ${c.reasons.join("; ")}`);
  }
  if (unknown.size && !report.roles.some(r => r.unrankableCandidates.length)) lines.push("Unrankable compositions: incompatible cost scales across seats or compositions.");
  lines.push(`Binding constraints: ${report.bindingConstraints.join("; ")}`);
  for (const u of report.unclassified) lines.push(`Unclassified: ${u.role} ${u.candidate} ${u.blockedBy}`);
  for (const c of frontier.slice(0, 12)) lines.push(formatComposition(c));
  if (frontier.length > 12) lines.push(`${frontier.length - 12} more frontier compositions (full details in JSON).`);
  lines.push(`Sensitivity (quarter-step simplex; normalized axes): ${JSON.stringify(report.sensitivity.scales)}`);
  for (const row of report.sensitivity.rows) {
    const winners = row.winners.map(id => byId.get(id));
    const seats = report.roles.map(role => `${role.role}={${[...new Set(winners.map(c => c.seats[role.role]))].sort().join(", ")}}`);
    lines.push(`  ${JSON.stringify(row.weights)} tied winners=${winners.length}; ${seats.join("; ")}`);
  }
  lines.push(`Seat changes: ${JSON.stringify(report.sensitivity.seatChanges)}`);
  return lines.join("\n");
}
const inputs = [];
let jsonOutput = false;
try {
  const argv = process.argv.slice(2), options = {};
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === "--help") { process.stdout.write(HELP); process.exit(0); }
    if (flag === "--json") { options.json = true; jsonOutput = true; continue; }
    if (!["--proposal", "--routing-cache", "--max-compositions", "--light-scenario", "--light-floor"].includes(flag) || !argv[i + 1] || argv[i + 1].startsWith("--")) throw Error(`Invalid argument: ${flag}; see --help`);
    if (options[flag]) throw Error(`Duplicate argument: ${flag}`);
    options[flag] = argv[++i];
  }
  if (options["--light-scenario"] && options["--light-scenario"] !== "no-band") throw Error("--light-scenario must be no-band");
  const floor = options["--light-floor"];
  if (floor !== undefined && (!floor.trim() || !unit(Number(floor)))) throw Error("--light-floor must be a number between 0 and 1");
  const scenario = options["--light-scenario"] || floor !== undefined ? { floor: floor === undefined ? null : Number(floor) } : null;
  const bound = options["--max-compositions"] ?? "100000";
  if (!/^[1-9]\d*$/.test(bound) || !Number.isSafeInteger(Number(bound))) throw Error("--max-compositions must be a positive safe integer");
  if (!options["--proposal"]) throw Error("--proposal PATH is required; see --help");
  const read = path => {
    const bytes = readFileSync(path);
    inputs.push({ path, sha256: createHash("sha256").update(bytes).digest("hex") });
    try { return JSON.parse(bytes); } catch { throw Error("Invalid JSON input; see hashed input paths"); }
  };
  const proposal = read(options["--proposal"]);
  const cache = options["--routing-cache"] ? read(options["--routing-cache"]) : null;
  const report = replay(proposal, cache, inputs, Number(bound), scenario);
  process.stdout.write((options.json ? JSON.stringify(report, null, 2) : textReport(report)) + "\n");
  if (report.error) process.exitCode = 1;
} catch (error) {
  if (inputs.length) process.stdout.write((jsonOutput ? JSON.stringify({ inputs, error: "Invalid input" })
    : inputs.map(input => `Input ${input.path} sha256=${input.sha256}`).join("\n")) + "\n");
  process.stderr.write(`Replay input error: ${error.code ?? error.message}\n`);
  process.exitCode = 1;
}
