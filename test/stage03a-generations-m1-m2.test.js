// Stage 03A launch 2 (odd/tasks/runtime-stage-03.md S27, S28): generations follow the owner decision of 2026-11-30 with no model or family written
// in the code, and the two route-matrix findings M1 and M2 (odd/tasks/runtime-stage-02-matrix.md).
//   2026-11-30: "Mantén los modelos superseded fuera de la selección ordinaria. Conserva exclusivamente las excepciones previstas en la política
//   aprobada. Registra motivos concretos de inelegibilidad para cada candidato."
//   M1. Superseded rows appear as admission candidates (justified_legacy rows, kept by the approved exception, carried no generation status).
//   M2. Contradictory admission label: `admitted: false` with the reason "Admitted by availability ...".
// Synthetic, deterministic worlds: no provider CLI, no network, no model call, no probe.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolveLineage } from '../src/global/intelligence/model-candidate-catalog.js';
import { resolveProjectRoute } from './helpers/claude-access.js';
import { EVIDENCE } from './helpers/synthetic-evidence.js';

const NOW = Date.parse('2026-11-19T12:00:00Z');
const HOUR = 3_600_000;

// --- S27: no family written in the lineage code -----------------------------------------------------------------------------------------

test('S27: a family nobody wrote in the code resolves its lineage and generation from the id alone, so a successor retires its predecessor', () => {
  assert.deepEqual(resolveLineage('claude-nova-6'), { lineageKey: 'claude-nova', generation: 6 });
  assert.deepEqual(resolveLineage('claude-nova-6-2'), { lineageKey: 'claude-nova', generation: 6.2 });
  assert.deepEqual(resolveLineage('claude-nova-6-2-20270105'), { lineageKey: 'claude-nova', generation: 6.2 });
  assert.deepEqual(resolveLineage('claude-6.2-nova'), { lineageKey: 'claude-nova', generation: 6.2 });
  assert.equal(resolveLineage('claude-nova-7').generation > resolveLineage('claude-nova-6-2').generation, true);
});

test('S27: previous behavior holds for the known families, the legacy two-digit token and the effort words', () => {
  assert.deepEqual(resolveLineage('claude-opus-5-5'), { lineageKey: 'claude-opus', generation: 5.5 });
  assert.deepEqual(resolveLineage('claude-sonnet-4-6-20260101'), { lineageKey: 'claude-sonnet', generation: 4.6 });
  assert.deepEqual(resolveLineage('claude-4-sonnet'), { lineageKey: 'claude-sonnet', generation: 4 });
  assert.deepEqual(resolveLineage('gpt-6-luna'), { lineageKey: 'gpt-luna', generation: 6 });
  assert.equal(resolveLineage('claude-sonnet-35'), null, 'a bare two-digit token is not a version');
  assert.equal(resolveLineage('claude-max-5'), null, 'an effort word is never a family');
  assert.deepEqual(resolveLineage('gpt-5.4-low'), { lineageKey: 'gpt', generation: 5.4 }, 'a trailing effort word is a variant, never part of the lineage');
});

test('S27: the lineage and generation code names no model family', async () => {
  for (const file of ['src/global/intelligence/generation-competitiveness.js', 'src/global/intelligence/model-candidate-catalog.js']) {
    const code = (await readFile(file, 'utf8')).split('\n').filter(line => !/^\s*(\/\/|\*|\/\*)/.test(line)).join('\n');
    assert.doesNotMatch(code, /\b(?:opus|sonnet|haiku|fable)\b/i, `${file} lists no Claude family`);
  }
});

// --- M1 and M2 through the router ------------------------------------------------------------------------------------------------------

const row = (adapterId, modelId, extra = {}) => ({ candidateKey: `${adapterId}::${modelId}`, adapterId, modelId, displayName: modelId, accessMode: 'automatic',
  entitlement: 'not_applicable', evidenceStatus: 'scored', ...EVIDENCE.measured, priceInputPerMTok: 2, priceOutputPerMTok: 10, utility: 1, ...extra });
const older = row('codex', 'fam-1', { lineageKey: 'fam', generation: 1, lifecycle: 'superseded' });
const newer = row('codex', 'fam-2', { lineageKey: 'fam', generation: 2, lifecycle: 'current' });
// The newer generation costs four times the list price: the older one has a material advantage over every successor (justified_legacy).
const costly = { ...newer, priceInputPerMTok: 8, priceOutputPerMTok: 40 };
const windows = percent => [
  { kind: '5h', remainingPercent: percent, resetsAt: NOW + HOUR },
  { kind: 'weekly', remainingPercent: 80, resetsAt: NOW + 5 * 86400000 }];
const strategyOf = seat => ({ status: 'active', profileFingerprint: 'fp', projectTeam: [{ role: 'Builder', model: seat, assignmentSource: 'recommended' }] });
const base = (over = {}) => ({ role: 'Builder', strategy: strategyOf(older), models: [older, costly], pool: [older, costly], ledger: [], now: NOW,
  eligibility: { codex: { ok: true } }, providerCapacity: { codex: { quotaRemainingPercent: 60, quotaWindows: windows(60) } },
  samples: [{ provider: 'codex', window: '5h', timestamp: NOW - 1000, remainingPercent: 60, resetsAt: NOW + HOUR }], ...over });

// B3.1a: justified_legacy is a classification, not an authorization. The older row here is justified by economics alone (the successor costs four
// times as much), so ordinary selection does not keep it: it never reaches admission and its rejection names why. The pure policy test in
// generation-inventory-consistency.test.js pins that a technical basis keeps the approved exception.
test('M1: a superseded row justified by economics alone is not kept in ordinary selection, and the route says why', () => {
  const route = resolveProjectRoute(base());
  assert.deepEqual(route.generationKept ?? [], [], 'an economic classification keeps nothing');
  assert.equal(route.admission?.candidates?.some(entry => entry.modelId === 'fam-1') ?? false, false, 'the replaced row never reaches admission');
  assert.notEqual(route.model?.modelId, 'fam-1');
  const rejected = route.rejections.find(entry => entry.model === 'fam-1');
  assert.deepEqual([rejected.reason, rejected.reasonCode], ['superseded', 'generation_superseded']);
  assert.match(rejected.detail, /fam-2/);
});

// B3.1a: an explicit Owner choice is the only authorization of a replaced model: the manual pick, an override seat and an acknowledged locked seat.
// Each keeps its model, and the route says which authorization kept it next to the classification, so nothing kept is unexplained.
const overrideSeat = { role: 'Builder', model: older, assignmentSource: 'override' };
const seatStrategy = seat => ({ status: 'active', profileFingerprint: 'fp', projectTeam: [seat] });
// A locked seat (an acknowledged override whose capability is still unverified) is covered by legacyAuthorizationOf in legacy-authorization.test.js.
for (const [name, input, authorization] of [
  ['an override seat', () => base({ strategy: seatStrategy(overrideSeat) }), 'override_seat'],
  ['a manual pick', () => base({ strategy: strategyOf(newer), manualPick: { adapterId: 'codex', model: 'fam-1' } }), 'manual_pick']
]) {
  test(`B3.1a: ${name} explicitly authorizes the replaced model, and the route names the authorization next to the classification`, () => {
    const route = resolveProjectRoute(input());
    assert.equal(route.decision, 'ROUTED', route.why);
    assert.equal(route.model.modelId, 'fam-1', 'the Owner choice keeps its model');
    assert.deepEqual(route.generationKept.map(entry => [entry.provider, entry.modelId, entry.authorization, entry.status]), [['codex', 'fam-1', authorization, 'justified_legacy']]);
    assert.equal(route.generationKept[0].successor, 'fam-2');
    const legacy = route.admission.candidates.find(entry => entry.modelId === 'fam-1');
    assert.deepEqual([legacy.generation.authorization, legacy.generation.status], [authorization, 'justified_legacy']);
  });
}

test('B3.1a: the recommended seat of the same world never authorizes the replaced model (the previous behavior of a plain successor is unchanged)', () => {
  const route = resolveProjectRoute(base({ strategy: strategyOf(newer) }));
  assert.equal(route.model.modelId, 'fam-2');
  assert.deepEqual(route.generationKept ?? [], []);
});

test('M1: a superseded row that is not justified never reaches admission, distribution or the routed model, and its rejection names why', () => {
  const route = resolveProjectRoute(base({ models: [older, newer], pool: [older, newer], strategy: strategyOf(newer) }));
  assert.equal(route.decision, 'ROUTED', route.why);
  assert.equal(route.model.modelId, 'fam-2');
  assert.deepEqual(route.generationKept ?? [], []);
  assert.equal(route.admission.candidates.some(entry => entry.modelId === 'fam-1'), false);
  assert.equal(Object.keys(route.distribution?.targets ?? {}).some(key => key.endsWith('fam-1')), false);
  const rejected = route.rejections.find(entry => entry.model === 'fam-1');
  assert.deepEqual([rejected.reason, rejected.reasonCode], ['superseded', 'generation_superseded']);
  assert.match(rejected.detail, /fam-2/);
});

test('M2: a candidate the router rejects as exhausted never carries an "Admitted ..." reason next to admitted false', () => {
  // The availability check (5h and weekly windows with room) would admit the candidate; the provider eligibility says the weekly window is limited.
  const weeklyLimited = { codex: { ok: false, cause: 'quota_exhausted', reason: 'Codex weekly window is limited (1% left)', limit: { resetsAt: new Date(NOW + 3 * 86400000).toISOString() } } };
  const route = resolveProjectRoute(base({ strategy: strategyOf(newer), models: [newer], pool: [newer], eligibility: weeklyLimited,
    providerCapacity: { codex: { quotaRemainingPercent: 60, quotaWindows: windows(60) } } }));
  assert.equal(route.decision, 'WAIT_FOR_PROJECT_TEAM', route.why);
  const rows = route.admission.candidates;
  assert.ok(rows.length > 0);
  for (const entry of rows) {
    assert.equal(entry.admitted, false);
    assert.doesNotMatch(entry.reason, /^Admitted/, `the flag and the reason agree: ${entry.reason}`);
    assert.match(entry.reason, /^Rejected: provider is known exhausted \(Codex weekly window is limited \(1% left\)\)/);
  }
  assert.doesNotMatch(route.admission.reason, /Admitted by availability/);
  assert.equal(route.admission.waitUntil, new Date(NOW + 3 * 86400000).getTime());
});

test('M2 previous behavior: an admitted candidate keeps its "Admitted ..." reason and a quota rejection keeps its own text', () => {
  const route = resolveProjectRoute(base({ strategy: strategyOf(newer), models: [newer], pool: [newer] }));
  assert.equal(route.decision, 'ROUTED', route.why);
  const [entry] = route.admission.candidates;
  assert.equal(entry.admitted, true);
  assert.match(entry.reason, /^Admitted/);
  const none = resolveProjectRoute(base({ strategy: strategyOf(newer), models: [newer], pool: [newer],
    providerCapacity: { codex: { quotaRemainingPercent: 0, quotaWindows: windows(0) } } }));
  assert.equal(none.decision, 'WAIT_FOR_PROJECT_TEAM');
  assert.match(none.admission.candidates[0].reason, /^Rejected:/);
});
