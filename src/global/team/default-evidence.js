// Evidence policy of the official default team (`kairo team default`): when may a seat be `recommended`.
//
// The selector (buildAiTeam) keeps ranking exactly as before; this module only decides, for the seat it picked, whether the
// registry evidence behind that model is strong enough to call the seat recommended or whether it stays provisional.
// Pure: no I/O. The only reader here (`readOpenRouterCacheOnly`) goes through the cache-only branch of the OpenRouter reader.
//
// Approved policy (source -> can it produce `recommended`?):
//   independent, role-relevant, traceable benchmark ............ yes (one group per required capability)
//   OpenRouter as the ONLY source of a capability ............... only with two independent benchmark groups for that capability
//                                                                 (declared confidence at most medium); one metric never suffices
//   official snapshot (vendor-reported, verified:false) alone ... no, provisional
//   Design Arena as the only coding evidence .................... no, provisional
//   price-only ranking / standard list .......................... no, provisional (never reaches this module as evidence)
//   Kairo's own evidence ........................................ only with confirmed identity, traceability, reproducibility and
//                                                                 adequate coverage (then high); by name alone it counts for nothing
// Sources that replicate one benchmark are counted once: every row maps to an `independentGroup` (the underlying benchmark
// family from capability-scoring's BENCHMARK_IDENTITIES, never the transport), so Terminal-Bench from the vendor table, the
// independent leaderboard and AA, or AA's coding index relayed by OpenRouter, are one evidence each.
//
// Assumptions about row fields (registry rows, model-capability-registry.js): `source` names the measuring origin, `verified`
// is the source's own independence flag, `vendorReported`/`provenance` mark vendor numbers, `metric` + `benchmarkVersion`
// identify the benchmark. The registry keeps no accreditation field (addEvidence drops unknown keys), so own evidence read from
// the registry is never accredited here; the classifier honours an `accreditation` object on a row when a caller supplies one.
import { BENCHMARK_IDENTITIES, COMPOSITE_FALLBACKS, aliasAcceptsVersion, computeCapabilityGapValue } from '../intelligence/capability-scoring.js';
import { roleDemandFloor } from '../intelligence/role-demand.js';
import { evidenceProvenance } from '../intelligence/benchmark-provenance.js';
import { createCapabilityRegistry } from '../intelligence/model-capability-registry.js';
import { ingestArtificialAnalysisEvidence, ingestOpenRouterBenchmarksEvidence } from '../intelligence/model-capability-registry-sources.js';
import { INDEPENDENT_BENCHMARK_SNAPSHOTS, ingestIndependentBenchmarkEvidence } from '../intelligence/independent-benchmark-snapshots.js';
import { OFFICIAL_BENCHMARK_SNAPSHOTS, ingestOfficialSnapshotEvidence } from '../intelligence/official-benchmark-snapshots.js';
import { readOpenRouterBenchmarks } from '../observability/openrouter-benchmarks.js';

export const EVIDENCE_TIER = Object.freeze({ RECOMMENDED: 'recommended', PROVISIONAL: 'provisional' });
export const EVIDENCE_CONFIDENCE = Object.freeze({ HIGH: 'high', MEDIUM: 'medium', LOW: 'low' });
/** The withheld code a seat gets when the selector seated it but the evidence policy keeps it provisional. */
export const INSUFFICIENT_EVIDENCE = 'insufficient_evidence';

const DESIGN_ARENA_GROUP = 'design-arena-code';
const OPENROUTER_PREFIX = 'openrouter-benchmarks:';
const CONFIDENCE_RANK = { low: 0, medium: 1, high: 2 };
/** An OpenRouter-only capability needs this many distinct independent benchmark groups; any other independent source needs one. */
const OPENROUTER_ONLY_MIN_GROUPS = 2;

// The composite fallbacks of capability-scoring (reasoning -> intelligenceIndex, coding -> codingIndex) read the other way round.
const compositeCapability = (metric) => Object.entries(COMPOSITE_FALLBACKS).find(([, composite]) => composite === metric)?.[0] ?? null;
// An OpenRouter relay names the AA metric it copies `openrouter<Metric>` (openrouterCodingIndex): a copy of a composite collapses into that composite's group.
const relayedComposite = (metric) => {
  const named = /^openrouter([A-Z].*)$/.exec(metric);
  const base = named ? named[1][0].toLowerCase() + named[1].slice(1) : null;
  return base && compositeCapability(base) ? base : null;
};

/** The capability and underlying-benchmark group one evidence row measures, or null when it measures none that a role uses. */
export function describeEvidenceRow(row) {
  for (const identity of BENCHMARK_IDENTITIES) {
    if (identity.prior) continue;
    if (identity.metricAliases.some((alias) => alias.metric === row.metric && aliasAcceptsVersion(alias, row.benchmarkVersion ?? null))) {
      const copied = relayedComposite(row.metric);
      return { capability: identity.capability, group: copied ? `composite:${copied}` : identity.family ?? identity.benchmarkId };
    }
  }
  const capability = compositeCapability(row.metric);
  return capability ? { capability, group: `composite:${row.metric}` } : null;
}

/** Who measured the row: `own` (Kairo), `vendor` (the model's maker), `design-arena`, `openrouter` (OpenRouter-native), `independent` or `unknown`. */
export function evidenceOrigin(row) {
  const source = String(row.source ?? '');
  if (source.startsWith('kairo')) return 'own';
  if (row.vendorReported === true || evidenceProvenance(row) === 'vendor_reported') return 'vendor';
  if (source === `${OPENROUTER_PREFIX}design-arena`) return 'design-arena';
  if (source === `${OPENROUTER_PREFIX}openrouter`) return 'openrouter';
  if (evidenceProvenance(row) === 'unknown') return 'unknown';
  return 'independent';
}

/** Own evidence is trusted only with all four confirmed: identity, traceability, reproducibility and adequate coverage. A name never is. */
export function ownEvidenceAccredited(row) {
  const accreditation = row?.accreditation;
  return accreditation?.identityConfirmed === true && accreditation?.traceable === true && accreditation?.reproducible === true && accreditation?.adequateCoverage === true;
}

const capabilitySets = (capabilities) => {
  const required = Array.isArray(capabilities) ? capabilities : capabilities?.required ?? [];
  const optional = Array.isArray(capabilities) ? [] : capabilities?.optional ?? [];
  return { required, optional };
};

const slotQualifies = (slot) => slot.groups.size >= (slot.direct ? 1 : OPENROUTER_ONLY_MIN_GROUPS);

/**
 * Per-capability coverage of one candidate's evidence rows for a role, plus the traceable source list. A capability is covered when its
 * qualifying rows span one independent benchmark group, or two when every one of them was relayed by OpenRouter (OpenRouter as the only
 * source). Copies of one benchmark are one group, so they never make two.
 * @returns {{ coverage: Map<string, {groups: Set<string>, verified: boolean, own: boolean, direct: boolean}>, sources: object[], independentGroups: Set<string>, openRouterOnlyShort: string[] }}
 */
export function collectRoleEvidence(rows, capabilities) {
  const { required, optional } = capabilitySets(capabilities);
  const relevant = new Set([...required, ...optional]);
  const described = [];
  for (const row of rows ?? []) {
    const info = describeEvidenceRow(row);
    if (!info) continue;
    const origin = evidenceOrigin(row);
    const trusted = origin === 'independent' || origin === 'openrouter' || (origin === 'own' && ownEvidenceAccredited(row));
    described.push({ row, ...info, origin, relevant: relevant.has(info.capability), viaOpenRouter: String(row.source).startsWith(OPENROUTER_PREFIX),
      counts: trusted && info.group !== DESIGN_ARENA_GROUP });
  }
  const slots = new Map();
  for (const entry of described) {
    if (!entry.relevant || !entry.counts) continue;
    const slot = slots.get(entry.capability) ?? { groups: new Set(), verified: false, own: false, direct: false };
    slot.groups.add(entry.group);
    slot.verified ||= entry.row.verified === true;
    slot.own ||= entry.origin === 'own';
    slot.direct ||= !entry.viaOpenRouter;
    slots.set(entry.capability, slot);
  }
  const covered = (capability) => slots.has(capability) && slotQualifies(slots.get(capability));
  const sources = new Map();
  const independentGroups = new Set();
  for (const entry of described) {
    const counted = entry.counts && entry.relevant && covered(entry.capability);
    const key = `${entry.row.source}|${entry.group}`;
    const known = sources.get(key);
    sources.set(key, {
      source: entry.row.source, verified: (known?.verified ?? false) || entry.row.verified === true, relevantToRole: entry.relevant,
      independentGroup: entry.group, capability: entry.capability, origin: entry.origin, counted: (known?.counted ?? false) || counted
    });
    if (counted) independentGroups.add(entry.group);
  }
  const coverage = new Map([...slots].filter(([capability, slot]) => required.includes(capability) && slotQualifies(slot)));
  const openRouterOnlyShort = required.filter((capability) => slots.has(capability) && !slotQualifies(slots.get(capability)));
  const countedRows = described.filter(entry => entry.counts && entry.relevant && covered(entry.capability)).map(entry => entry.row);
  return { coverage, sources: [...sources.values()], independentGroups, openRouterOnlyShort, countedRows };
}

function capabilityConfidence(slot) {
  // OpenRouter as the only source never exceeds medium, whatever it relays.
  if (!slot.direct) return EVIDENCE_CONFIDENCE.MEDIUM;
  if (slot.own || slot.groups.size >= 2) return EVIDENCE_CONFIDENCE.HIGH;
  if (slot.verified) return EVIDENCE_CONFIDENCE.MEDIUM;
  return EVIDENCE_CONFIDENCE.LOW;
}

const EXCLUSION_NOTE = Object.freeze({
  vendor: 'official snapshot (vendor-reported, verified:false) is never sole evidence',
  'design-arena': 'Design Arena is never sole coding evidence',
  own: 'own evidence without accredited identity, traceability, reproducibility and coverage is not counted',
  unknown: 'a value without a defined measurement is not evidence'
});
const OPENROUTER_ONLY_NOTE = 'OpenRouter as the only source needs two independent measurements per capability';

/**
 * Classifies the evidence of one candidate for one role. Pure. A seat is recommended only when EVERY required capability of the role has
 * qualifying evidence: a role that needs coding is not backed by a benchmark that measures something else, and a capability nobody
 * has evidence for keeps the whole role provisional until evidence exists. Insufficient corroboration never promotes a seat.
 * @returns {{tier: 'recommended'|'provisional', confidence: 'high'|'medium'|'low'|null, sources: object[], capabilities: object,
 *   independentGroups: number, missing: string[], reason: string}}
 */
export function classifyRoleEvidence({ capabilities, rows }) {
  const { required } = capabilitySets(capabilities);
  const { coverage, sources, independentGroups, openRouterOnlyShort } = collectRoleEvidence(rows, capabilities);
  const missing = required.filter((capability) => !coverage.has(capability));
  const recommended = coverage.size > 0 && missing.length === 0;
  const perCapability = Object.fromEntries(required.map((capability) => {
    const slot = coverage.get(capability);
    return [capability, slot ? { covered: true, groups: [...slot.groups].sort(), confidence: capabilityConfidence(slot) } : { covered: false, groups: [], confidence: null }];
  }));
  const confidence = recommended
    ? [...coverage.values()].map(capabilityConfidence).reduce((low, next) => (CONFIDENCE_RANK[next] < CONFIDENCE_RANK[low] ? next : low))
    : null;
  const notes = [...new Set(sources.filter((source) => source.relevantToRole && !source.counted).map((source) => EXCLUSION_NOTE[source.origin]).filter(Boolean))];
  if (openRouterOnlyShort.length) notes.unshift(OPENROUTER_ONLY_NOTE);
  const reason = recommended
    ? `independent role-relevant evidence for ${[...coverage.keys()].join(', ')} (${independentGroups.size} independent benchmark group${independentGroups.size === 1 ? '' : 's'}; confidence ${confidence})`
    : `no qualifying evidence for ${missing.join(', ') || 'any required capability'}${notes.length ? `; ${notes.join('; ')}` : ''}`;
  return { tier: recommended ? EVIDENCE_TIER.RECOMMENDED : EVIDENCE_TIER.PROVISIONAL, confidence, sources, capabilities: perCapability,
    independentGroups: independentGroups.size, missing, reason };
}

/**
 * The policy the bootstrap formation calls for each seat the selector filled with evidence. `registry` is the capability
 * registry the formation ranked on; the verdict reads the rows of that exact model identity.
 * @returns {(context: {role: string, capabilities: object, adapterId: string, modelId: string}) => object}
 */
export function createEvidencePolicy({ registry }) {
  const rowsOf = (model) => registry?.getEvidence(`${model.adapterId}:${model.modelId}`) ?? [];
  return ({ role, capabilities, adapterId, modelId }) => {
    const model = { adapterId, modelId };
    const rows = rowsOf(model);
    const verdict = classifyRoleEvidence({ capabilities, rows });
    const required = capabilitySets(capabilities).required;
    const countedRows = new Set(collectRoleEvidence(rows, capabilities).countedRows);
    const filtered = { ...registry, getEvidence: (id, metric) => registry.getEvidence(id, metric).filter(row =>
      countedRows.has(row)) };
    const states = required.map(capability => {
      const value = computeCapabilityGapValue(filtered, [model], capability).get(`${adapterId}::${modelId}`);
      return [capability, value == null ? 'unknown' : value >= roleDemandFloor(role) ? 'favorable' : 'adverse'];
    });
    const result = Object.fromEntries(states.map(([capability, state]) => [capability, { ...verdict.capabilities[capability], state }]));
    const values = states.map(([, state]) => state);
    const conditional = verdict.tier !== 'recommended' && role !== 'Security Reviewer' && values.includes('favorable') && values.includes('unknown') && !values.includes('adverse');
    return { ...verdict, capabilities: result, ...(conditional ? { tier: 'conditional' } : {}) };
  };
}

/** One cache-only read of the OpenRouter benchmark snapshot: never a request, a lock or a write (readOpenRouterBenchmarks, cacheOnly). */
export async function readOpenRouterCacheOnly({ homeDir, env }) {
  try { return await readOpenRouterBenchmarks({ homeDir, env, cacheOnly: true }); } catch { return { status: 'unknown', rows: [], fetchedAt: null }; }
}

/**
 * The capability registry of the default preset: the same ingesters `team` uses for its own registry (AA, OpenRouter, official
 * and independent snapshots), fed from cache only. Hugging Face and Kairo run telemetry are not read here: the former has no
 * cache-only reader and covers no operational provider, the latter would read the run store.
 */
export function buildDefaultEvidenceRegistry({ catalogs, aaModels = [], aaFetchedAt = null, openRouter = null,
  officialSnapshots = OFFICIAL_BENCHMARK_SNAPSHOTS, independentSnapshots = INDEPENDENT_BENCHMARK_SNAPSHOTS }) {
  const registry = createCapabilityRegistry();
  ingestArtificialAnalysisEvidence(registry, catalogs, aaModels, { fetchedAt: aaFetchedAt ?? new Date(0).toISOString() });
  if (openRouter?.rows?.length) ingestOpenRouterBenchmarksEvidence(registry, catalogs, openRouter.rows, { fetchedAt: openRouter.fetchedAt ?? null });
  ingestOfficialSnapshotEvidence(registry, officialSnapshots);
  ingestIndependentBenchmarkEvidence(registry, independentSnapshots);
  return registry;
}

const finite = (value) => typeof value === 'number' && Number.isFinite(value);

/**
 * The counts of the preset header, kept apart on purpose: a snapshot row is not evidence.
 *  snapshotRows      rows of the Artificial Analysis snapshot (every model it lists)
 *  usableSnapshotRows rows with a numeric value, per capability (intelligence, coding, agentic)
 *  registry          evidence rows and model identities the registry holds after ingesting every cache-only source
 *  roles             per role: candidates, those meeting the evidence threshold, and the capabilities that gated
 */
export function summarizeEvidence({ snapshotModels = [], registry, roles }) {
  const usable = { intelligence: 0, coding: 0, agentic: 0 };
  for (const row of snapshotModels) {
    if (finite(row?.intelligenceIndex)) usable.intelligence += 1;
    if (finite(row?.codingIndex)) usable.coding += 1;
    if (finite(row?.agenticIndex)) usable.agentic += 1;
  }
  const identities = registry?.listIdentities() ?? [];
  const evidenceRows = identities.reduce((sum, identity) => sum + registry.getEvidence(identity.id).length, 0);
  return { snapshotRows: snapshotModels.length, usableSnapshotRows: usable, registry: { identities: identities.length, evidenceRows }, roles };
}

/** Per role, how many of the candidates meet the role's evidence threshold (qualifying evidence for every required capability). */
export function countQualifyingCandidates({ roles, capabilitiesOf, candidates, policy }) {
  return Object.fromEntries(roles.map((role) => {
    const capabilities = capabilitiesOf(role);
    const meeting = candidates.filter((model) => policy({ role, capabilities, adapterId: model.adapterId, modelId: model.modelId }).tier === EVIDENCE_TIER.RECOMMENDED);
    return [role, { candidates: candidates.length, meetingThreshold: meeting.length, required: capabilitySets(capabilities).required }];
  }));
}
