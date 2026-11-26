// Official Team Readiness, C7 (Evidencia, confianza, limitaciones): per-candidate and per-seat provenance and confidence.
//
// Each candidate and each seat of `kairo team default --json` shows, per evidence source: what the source measures, when it was
// fetched (or, for a shipped vendor snapshot that records no retrieval, the vendor publication date with fetchedAt null), which
// capabilities it covers and its confidence. The confidence is the existing evidence policy (classifyRoleEvidence) read on that
// source's rows alone; a source the policy gives no confidence is labelled `unrated`. Every configuration signal carries the same
// provenance fields, so the exact configuration a measurement came from stays visible (L8).
// Offline: scratch HOME fixtures only (test/helpers/official-team-world.js); no process, no network, no inference.
import test from 'node:test';
import assert from 'node:assert/strict';
import { aa, scratch, seedWorld, serviceFor, terminalBenchFor, NOW } from './helpers/official-team-world.js';
import { runTeamCli } from '../src/global/team/team-cli.js';

const AA_FETCHED_AT = new Date(NOW - 3_600_000).toISOString();
const CONFIDENCE = new Set(['high', 'medium', 'low']);
const ISO = /^\d{4}-\d{2}-\d{2}/;

// The free tier: no coding index (the T16 live shape).
const world = () => ({
  claude: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'],
  codex: [{ id: 'gpt-c1', supportedReasoningEfforts: ['low', 'medium', 'high'], defaultReasoningEffort: 'medium' }, 'gpt-c2'],
  aaModels: [aa('claude-opus-5-5', 80), aa('claude-sonnet-5-5', 74), aa('claude-haiku-5-5', 60), aa('gpt-c1', 79), aa('gpt-c2', 58)]
    .map((row) => ({ ...row, codingIndex: null }))
});

// One vendor-reported snapshot: shipped data with a publication date and no retrieval date.
const VENDOR = [{ source: 'anthropic-official', url: 'https://www.anthropic.com/fixture', published: '2026-10-07', benchmark: 'terminal-bench',
  benchmarkVersion: '4.0', caveat: 'fixture vendor caveat', scores: [{ adapterId: 'claude', modelId: 'claude-opus-5-5', value: 61 }] }];

async function runPreset(t, seed = world()) {
  const home = await scratch(t, 'kairo-provenance-');
  await seedWorld(home, seed);
  const lines = [];
  const previous = process.exitCode;
  await runTeamCli({ teamAction: 'default', json: true, cwd: home }, {
    homeDir: home, log: (line) => lines.push(line), getService: async () => serviceFor(home, seed.claude), now: () => NOW, env: {}, userHome: home,
    defaultPresetEvidence: { officialSnapshots: VENDOR, independentSnapshots: terminalBenchFor(seed) }
  });
  process.exitCode = previous;
  return JSON.parse(lines.join('\n'));
}

function assertSourceEntry(entry, where) {
  assert.equal(typeof entry.source, 'string', `${where}: source`);
  assert.ok(entry.measures && typeof entry.measures === 'object' && Object.keys(entry.measures).length, `${where}: measures`);
  for (const [metric, text] of Object.entries(entry.measures)) assert.ok(typeof text === 'string' && text.length > 10, `${where}: ${metric} measures text`);
  assert.ok(['fetched', 'retrieved', 'vendor_published', 'unknown'].includes(entry.dateBasis), `${where}: dateBasis ${entry.dateBasis}`);
  if (entry.dateBasis === 'fetched' || entry.dateBasis === 'retrieved') assert.match(entry.fetchedAt, ISO, `${where}: fetchedAt`);
  if (entry.dateBasis === 'vendor_published') {
    assert.equal(entry.fetchedAt, null, `${where}: a shipped vendor snapshot records no retrieval`);
    assert.match(entry.asOf, ISO, `${where}: the vendor publication date`);
  }
  assert.ok(Array.isArray(entry.configurations) && entry.configurations.length, `${where}: configurations`);
  assert.ok(entry.confidence && ['rated', 'unrated'].includes(entry.confidence.status), `${where}: confidence status`);
  if (entry.confidence.status === 'rated') {
    assert.ok(Object.keys(entry.confidence.byCapability).length, `${where}: rated per capability`);
    for (const level of Object.values(entry.confidence.byCapability)) assert.ok(CONFIDENCE.has(level), `${where}: ${level}`);
  } else {
    assert.deepEqual(entry.confidence.byCapability, {}, `${where}: unrated names no level`);
    assert.equal(typeof entry.confidence.reason, 'string', `${where}: unrated reason`);
  }
}

test('C7: every candidate shows per-source provenance (measures, fetchedAt, coverage, confidence) and its own confidence', async (t) => {
  const out = await runPreset(t);
  assert.ok(out.candidates.length >= 5);
  for (const candidate of out.candidates) {
    assert.ok(Array.isArray(candidate.provenance), `${candidate.physicalKey}: provenance`);
    assert.ok(candidate.confidence && ['rated', 'unrated'].includes(candidate.confidence.status), `${candidate.physicalKey}: confidence`);
    for (const entry of candidate.provenance) {
      assertSourceEntry(entry, `${candidate.physicalKey} ${entry.source}`);
      assert.ok(Array.isArray(entry.coverage?.capabilities), `${candidate.physicalKey} ${entry.source}: coverage`);
    }
  }
  const opus = out.candidates.find((row) => row.physicalKey === 'claude::claude-opus-5-5');
  const aaEntry = opus.provenance.find((entry) => entry.source === 'artificial-analysis-free');
  assert.equal(aaEntry.fetchedAt, AA_FETCHED_AT, 'the Artificial Analysis snapshot date');
  assert.equal(aaEntry.dateBasis, 'fetched');
  assert.ok(aaEntry.coverage.capabilities.includes('reasoning'));
  assert.equal(aaEntry.coverage.capabilities.includes('coding'), false, 'the free tier coding index is not provided, so AA covers no coding');
  assert.ok(CONFIDENCE.has(aaEntry.confidence.byCapability.reasoning));
  assert.match(aaEntry.measures.intelligenceIndex, /Intelligence Index/);
  const tbench = opus.provenance.find((entry) => entry.source === 'tbench-leaderboard');
  assert.equal(tbench.dateBasis, 'retrieved');
  assert.equal(tbench.fetchedAt, '2026-11-16', 'the snapshot retrieval date');
  assert.deepEqual(tbench.coverage.capabilities, ['terminalExecution']);
  const vendor = opus.provenance.find((entry) => entry.source === 'anthropic-official');
  assert.equal(vendor.dateBasis, 'vendor_published');
  assert.equal(vendor.asOf, '2026-10-07');
  assert.equal(vendor.confidence.status, 'unrated', 'a vendor-reported snapshot is never sole evidence: the policy gives it no confidence');
  assert.equal(opus.confidence.status, 'rated');
  assert.ok(CONFIDENCE.has(opus.confidence.byCapability.reasoning));
  for (const candidate of out.candidates) {
    const signalSources = new Set([...candidate.configurations.flatMap((row) => row.signals), ...candidate.signalsOutsideListedEfforts].map((signal) => signal.source));
    assert.deepEqual(candidate.provenance.map((entry) => entry.source).sort(), [...signalSources].sort(), `${candidate.physicalKey}: one provenance entry per signal source, none invented or dropped`);
  }
});

test('C7: every configuration signal carries its own provenance (measures, fetchedAt or vendor date, coverage)', async (t) => {
  const out = await runPreset(t);
  let signals = 0;
  for (const candidate of out.candidates) {
    for (const configuration of candidate.configurations) {
      for (const signal of configuration.signals) {
        signals += 1;
        const where = `${configuration.configurationKey} ${signal.source} ${signal.metric}`;
        assert.ok(typeof signal.measures === 'string' && signal.measures.length > 10, `${where}: measures`);
        assert.ok(Array.isArray(signal.coverage), `${where}: coverage`);
        assert.deepEqual(signal.coverage, signal.capability ? [signal.capability] : [], `${where}: coverage is the capability the signal measures`);
        if (signal.dateBasis === 'vendor_published') { assert.equal(signal.fetchedAt, null, where); assert.match(signal.asOf, ISO, where); }
        else assert.match(signal.fetchedAt, ISO, where);
      }
    }
  }
  assert.ok(signals > 10);
});

test('C7: every seat shows per-source provenance with coverage of the role\'s required capabilities and per-source confidence', async (t) => {
  const out = await runPreset(t);
  const seats = out.seats.filter((seat) => seat.available);
  assert.ok(seats.length >= 5);
  for (const seat of seats) {
    assert.ok(Array.isArray(seat.provenance) && seat.provenance.length, `${seat.role}: provenance`);
    for (const entry of seat.provenance) {
      const where = `${seat.role} ${entry.source}`;
      assertSourceEntry(entry, where);
      assert.deepEqual(entry.coverage.required, seat.roleEvidence.required, `${where}: required capabilities of the role`);
      assert.deepEqual([...entry.coverage.covered, ...entry.coverage.missing].sort(), [...seat.roleEvidence.required].sort(), `${where}: covered and missing partition the required set`);
      for (const capability of Object.keys(entry.confidence.byCapability)) assert.ok(entry.coverage.covered.includes(capability), `${where}: confidence only for covered ${capability}`);
    }
    assert.ok('confidence' in seat, `${seat.role}: the seat confidence stays`);
  }
});
