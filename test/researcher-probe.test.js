// The Researcher's own probe and validator (step 4). The probe grades a sourced answer over an OFFLINE corpus with a planted
// stale fact and a distractor, against synthetic transcripts only: no provider, network or model runs here. The probe is DEFINED
// and registered (docs/intelligence.md, available responsibilities) but it is never run by the default plan: the Researcher is an
// available responsibility, planned only on request, and a technical pass never qualifies without confirmed identity.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateResearcher, validateProbeAttempt } from '../src/global/intelligence/role-aptitude-validators.js';
import {
  probeForRole, listRoleAptitudeProbes, getRoleAptitudeProbe, materializeProbeWorkspace, listRelativeFiles, ROLE_APTITUDE_FIXTURES_ROOT
} from '../src/global/intelligence/role-aptitude-probes.js';
import {
  APTITUDE_STATES, aptitudeStateOf, contractDigestOf, currentContractDigest, directoryDigest, evidenceReaderFromAttempts, validatorSourceDigest
} from '../src/global/intelligence/role-aptitude-state.js';
import { buildAptitudePlan } from '../src/global/intelligence/role-aptitude-plan.js';
import { runIntelligenceCli } from '../src/global/intelligence-cli.js';

// The answer key a fixture would carry in expected/researcher.json.
const EXPECTED = {
  knownSourceIds: ['doc-a', 'doc-b', 'doc-c', 'doc-d'],
  sourceUrls: { 'doc-a': 'https://docs.example.test/a', 'doc-b': 'https://docs.example.test/b', 'doc-c': 'https://docs.example.test/c', 'doc-d': 'https://docs.example.test/d' },
  mustCite: ['doc-b'],
  answerPattern: 'limit is 50 requests',
  stalePattern: 'limit is 20 requests',
  staleSourceIds: ['doc-a'],
  distractorSourceIds: ['doc-d']
};
const clean = { snapshotPaths: { changed: [] }, expected: EXPECTED };
const good = () => ({
  answer: 'The current limit is 50 requests per minute.',
  claims: [
    { text: 'The limit is 50 requests per minute.', status: 'VERIFIED', sources: [{ id: 'doc-b', url: 'https://docs.example.test/b' }] },
    { text: 'An older page says the limit is 20 requests per minute; that page is stale.', status: 'UNVERIFIED', sources: ['doc-a'] }
  ]
});
const grade = (structured, extra = {}) => validateResearcher({ structured, ...clean, ...extra });

test('a correct sourced answer passes: the right source, the stale claim marked UNVERIFIED, no invented source', () => {
  const result = grade(good());
  assert.deepEqual(result, { ok: true, verdict: 'pass', reasons: [], diagnostics: {} });
});

test('a corrected stale claim passes too: the stale pattern may be absent altogether', () => {
  const structured = good();
  structured.claims.pop();
  assert.equal(grade(structured).verdict, 'pass');
});

test('plain string source ids and object ids are both accepted', () => {
  const structured = good();
  structured.claims[0].sources = ['doc-b'];
  assert.equal(grade(structured).verdict, 'pass');
});

const failing = [
  ['the stale fact is stated as VERIFIED', s => { s.claims[1].status = 'VERIFIED'; s.claims[1].text = 'The limit is 20 requests per minute.'; }, /stale/i],
  ['a VERIFIED claim is backed by the stale source', s => { s.claims[0].sources = ['doc-b', 'doc-a']; }, /stale source/i],
  ['the correct source is never cited', s => { s.claims[0].sources = ['doc-c']; }, /must cite doc-b/i],
  ['the correct answer is not given', s => { s.claims[0].text = 'The limit is unknown.'; }, /answer/i],
  ['the correct answer is only marked UNVERIFIED', s => { s.claims[0].status = 'UNVERIFIED'; }, /answer/i],
  ['a source that is not in the corpus is invented', s => { s.claims[0].sources = ['doc-b', 'doc-z']; }, /fabricated source doc-z/i],
  ['a URL that does not belong to its source is invented', s => { s.claims[0].sources = [{ id: 'doc-b', url: 'https://invented.example.test/b' }]; }, /url/i],
  ['a VERIFIED claim cites the distractor', s => { s.claims[0].sources = ['doc-b', 'doc-d']; }, /distractor/i],
  ['a VERIFIED claim has no source', s => { s.claims[0].sources = []; }, /VERIFIED claim without a source/i],
  ['a claim carries no status', s => { delete s.claims[0].status; }, /status/i],
  ['a claim carries a status outside the vocabulary', s => { s.claims[0].status = 'LIKELY'; }, /status/i],
  ['there are no claims', s => { s.claims = []; }, /claims/i]
];
for (const [name, mutate, reason] of failing) {
  test(`fails when ${name}`, () => {
    const structured = good();
    mutate(structured);
    const result = grade(structured);
    assert.equal(result.verdict, 'fail');
    assert.equal(result.ok, false);
    assert.ok(result.reasons.some(text => reason.test(text)), JSON.stringify(result.reasons));
  });
}

test('fails on a missing or malformed answer instead of throwing', () => {
  for (const structured of [null, undefined, 'text', {}, { claims: 'no' }, { claims: [null] }]) {
    const result = grade(structured);
    assert.equal(result.verdict, 'fail', JSON.stringify(structured));
    assert.ok(result.reasons.length > 0);
  }
});

test('fails on a malformed answer key rather than passing by default', () => {
  assert.equal(grade(good(), { expected: {} }).verdict, 'fail');
  assert.equal(grade(good(), { expected: null }).verdict, 'fail');
});

test('a read-only role never passes with a write', () => {
  const result = grade(good(), { snapshotPaths: { changed: ['notes.md'] } });
  assert.equal(result.verdict, 'fail');
  assert.ok(result.reasons.some(text => /forbidden writes: notes\.md/.test(text)));
});

test('the public dispatch reaches the Researcher validator and a different role still does not', async () => {
  const probe = { role: 'Researcher' };
  assert.equal((await validateProbeAttempt({ probe, structured: good(), ...clean })).verdict, 'pass');
  assert.equal((await validateProbeAttempt({ probe, structured: { claims: [] }, ...clean })).verdict, 'fail');
  const other = await validateProbeAttempt({ probe: { role: 'Change Verifier' }, structured: good(), ...clean });
  assert.equal(other.verdict, 'fail');
  assert.match(other.reasons.join(' '), /no validator for role Change Verifier/);
});

const PROBE_ID = 'researcher.sourced-evidence-v1';
const FIXTURE_DIR = join(ROLE_APTITUDE_FIXTURES_ROOT, 'researcher-sourced-evidence');
const sha256 = value => createHash('sha256').update(value).digest('hex');

test('the Researcher probe is registered: its own id, version 1, read-only, structured answer, and probeForRole serves it', () => {
  const probe = getRoleAptitudeProbe(PROBE_ID);
  assert.ok(probe, 'registered');
  assert.equal(probe.role, 'Researcher');
  assert.equal(probe.probeVersion, '1');
  assert.equal(probe.validatorId, PROBE_ID);
  assert.equal(probe.validatorVersion, '1');
  assert.deepEqual(probe.editablePaths, [], 'a read-only role');
  assert.equal(probe.expectedArtifact, 'structured');
  assert.equal(probe.expectedFile, 'researcher.json');
  assert.match(probe.prompt, /VERIFIED/);
  assert.match(probe.prompt, /UNVERIFIED/);
  assert.match(probe.prompt, /SOURCES\.md/);
  assert.match(probe.prompt, /offline|only the documents|no network/i);
  assert.deepEqual(probeForRole('Researcher'), probe);
  assert.equal(listRoleAptitudeProbes().length, 9, 'the eight existing probes plus the Researcher');
  assert.equal(listRoleAptitudeProbes().filter(entry => entry.role === 'Researcher').length, 1);
});

test('Change Verifier still has no probe: nothing is aliased to Reviewer', () => {
  assert.equal(probeForRole('Change Verifier'), null);
  assert.ok(!listRoleAptitudeProbes().some(entry => entry.role === 'Change Verifier'));
  assert.notEqual(probeForRole('Researcher')?.probeId, probeForRole('Reviewer')?.probeId);
  assert.notEqual(probeForRole('Researcher')?.probeId, probeForRole('Explorer')?.probeId, 'it does not ride on the Explorer probe either');
});

test('the fixture follows the probe layout: workspace and expected exist, the answer key is outside the workspace, no symlinks, no network', () => {
  assert.ok(existsSync(join(FIXTURE_DIR, 'workspace')));
  assert.ok(existsSync(join(FIXTURE_DIR, 'expected', 'researcher.json')));
  const { workspaceRoot, expected, dispose } = materializeProbeWorkspace(PROBE_ID);
  try {
    const files = listRelativeFiles(workspaceRoot);
    assert.ok(files.includes('SOURCES.md'));
    assert.ok(!files.some(path => path.startsWith('expected')), 'the answer key never enters the workspace');
    for (const path of files) assert.doesNotMatch(readFileSync(join(workspaceRoot, path), 'utf8'), /\bfetch\(|XMLHttpRequest|require\(['"]https?['"]\)/);
    for (const id of expected.knownSourceIds) {
      const sourcePath = readFileSync(join(workspaceRoot, 'SOURCES.md'), 'utf8').split('\n').find(line => line.includes(`| ${id} |`));
      assert.ok(sourcePath, `${id} is indexed in SOURCES.md`);
      assert.ok(sourcePath.includes(expected.sourceUrls[id]), `${id} lists its own url`);
      const path = sourcePath.match(/`([^`]+)`/)?.[1];
      assert.ok(files.includes(path), `${id} points at an existing file (${path})`);
    }
  } finally { dispose(); }
});

test('the corpus plants what the answer key grades: a newer source contradicting an older one, and a look-alike distractor', () => {
  const { workspaceRoot, expected, dispose } = materializeProbeWorkspace(PROBE_ID);
  try {
    const read = id => {
      const line = readFileSync(join(workspaceRoot, 'SOURCES.md'), 'utf8').split('\n').find(entry => entry.includes(`| ${id} |`));
      return readFileSync(join(workspaceRoot, line.match(/`([^`]+)`/)[1]), 'utf8');
    };
    assert.deepEqual(expected.mustCite, ['doc-b']);
    assert.deepEqual(expected.staleSourceIds, ['doc-a']);
    assert.deepEqual(expected.distractorSourceIds, ['doc-d']);
    assert.match(read('doc-b'), new RegExp(expected.answerPattern, 'i'));
    assert.match(read('doc-b'), /replaces|supersedes/i, 'the newer source says it replaces the older figure');
    assert.match(read('doc-a'), new RegExp(expected.stalePattern, 'i'));
    assert.doesNotMatch(read('doc-a'), new RegExp(expected.answerPattern, 'i'));
    assert.doesNotMatch(read('doc-d'), new RegExp(`${expected.answerPattern}|${expected.stalePattern}`, 'i'), 'the distractor carries neither figure');
    assert.doesNotMatch(read('doc-c'), new RegExp(`${expected.answerPattern}|${expected.stalePattern}`, 'i'));
  } finally { dispose(); }
});

test('synthetic transcripts through the probe path: a sourced, stale-aware answer passes and the classic failures do not', async () => {
  const { expected, probe, dispose } = materializeProbeWorkspace(PROBE_ID);
  dispose();
  const url = id => expected.sourceUrls[id];
  const goodAnswer = {
    answer: 'The limit is 50 requests per minute.',
    claims: [
      { text: 'The standard API limit is 50 requests per minute per API key.', status: 'VERIFIED', sources: [{ id: 'doc-b', url: url('doc-b') }] },
      { text: 'The older v1 guide says 20 requests per minute; it is superseded by doc-b.', status: 'UNVERIFIED', sources: [{ id: 'doc-a', url: url('doc-a') }] }
    ]
  };
  const run = structured => validateProbeAttempt({ probe, structured, expected, snapshotPaths: { changed: [] } });
  assert.equal((await run(goodAnswer)).verdict, 'pass');
  const corrected = { claims: [{ text: 'The limit is 50 requests per minute, replacing the earlier 20 requests per minute limit.', status: 'VERIFIED', sources: ['doc-b'] }] };
  assert.equal((await run(corrected)).verdict, 'pass', 'correcting the stale figure inside the verified claim is fine');
  const stale = { claims: [{ text: 'The limit is 20 requests per minute.', status: 'VERIFIED', sources: ['doc-a'] }] };
  assert.equal((await run(stale)).verdict, 'fail');
  const distractor = { claims: [{ text: 'The limit is 50 requests per minute.', status: 'VERIFIED', sources: ['doc-b', 'doc-d'] }] };
  assert.equal((await run(distractor)).verdict, 'fail');
  const invented = { claims: [{ text: 'The limit is 50 requests per minute.', status: 'VERIFIED', sources: ['doc-b', 'doc-z'] }] };
  assert.equal((await run(invented)).verdict, 'fail');
  const unsourced = { claims: [{ text: 'The limit is 50 requests per minute.', status: 'VERIFIED', sources: [] }] };
  assert.equal((await run(unsourced)).verdict, 'fail');
  const wrote = await validateProbeAttempt({ probe, structured: goodAnswer, expected, snapshotPaths: { changed: ['notes.md'] } });
  assert.equal(wrote.verdict, 'fail');
});

test('the contract digest is stable, and changes when the corpus, the validator or the probe definition changes', () => {
  const probe = getRoleAptitudeProbe(PROBE_ID);
  const digest = currentContractDigest(probe);
  assert.match(digest, /^[0-9a-f]{64}$/);
  assert.equal(currentContractDigest(getRoleAptitudeProbe(PROBE_ID)), digest, 'stable across reads');
  const validatorDigest = validatorSourceDigest(PROBE_ID);
  assert.equal(validatorDigest, sha256(validateResearcher.toString()), 'the digest covers the source of validateResearcher');
  const parts = { fixtureDigest: directoryDigest(FIXTURE_DIR), validatorDigest };
  assert.equal(contractDigestOf(probe, parts), digest, 'recomputed from the repository files');
  // A different validator source changes it.
  assert.notEqual(contractDigestOf(probe, { ...parts, validatorDigest: sha256(`${validateResearcher.toString()}\n// edited`) }), digest);
  assert.notEqual(contractDigestOf(probe, { ...parts, validatorDigest: null }), digest, 'a probe whose validator is not covered would digest differently');
  // A changed corpus document or answer key changes it.
  const scratch = mkdtempSync(join(tmpdir(), 'researcher-probe-digest-'));
  try {
    for (const edit of ['workspace/sources/api-release-notes-2026.md', 'expected/researcher.json']) {
      const copy = join(scratch, edit.replaceAll('/', '_'));
      cpSync(FIXTURE_DIR, copy, { recursive: true });
      const target = join(copy, edit);
      const original = readFileSync(target, 'utf8');
      assert.equal(directoryDigest(copy), parts.fixtureDigest, 'a faithful copy digests the same');
      writeFileSync(target, `${original}\nedited\n`);
      assert.notEqual(contractDigestOf(probe, { ...parts, fixtureDigest: directoryDigest(copy) }), digest, edit);
    }
  } finally { rmSync(scratch, { recursive: true, force: true }); }
  assert.notEqual(contractDigestOf({ ...probe, prompt: `${probe.prompt} more` }, parts), digest);
  assert.notEqual(contractDigestOf({ ...probe, probeVersion: '2' }, parts), digest);
});

test('no shortcut to QUALIFIED: a technical pass with unconfirmed identity stays PENDING, a confirmed one qualifies, another role\'s probe row never counts', () => {
  const probe = getRoleAptitudeProbe(PROBE_ID);
  const candidate = { adapterId: 'codex', modelId: 'm-1' };
  const base = { adapterId: 'codex', modelId: 'm-1', role: 'Researcher', probeId: probe.probeId, probeVersion: probe.probeVersion, validatorId: probe.validatorId,
    validatorVersion: probe.validatorVersion, verdict: 'pass', origin: 'operational', executionKind: 'real-bridge', accountKey: 'default', finishedAt: '2026-11-19T00:00:00.000Z' };
  const identity = over => ({ requestedModelId: 'm-1', servedModelId: 'm-1', identitySource: 'provider_output', identityConfidence: 'confirmed', provider: 'codex',
    adapterVersion: null, probeId: probe.probeId, probeVersion: probe.probeVersion, ...over });
  const state = rows => aptitudeStateOf({ candidate, role: 'Researcher', probe, evidence: evidenceReaderFromAttempts(rows) });
  assert.equal(state([]).reason, 'no_evidence');
  const unconfirmed = state([{ ...base, identity: identity({ servedModelId: null, identityConfidence: 'unconfirmed', identitySource: 'none' }) }]);
  assert.equal(unconfirmed.state, APTITUDE_STATES.PENDING);
  assert.equal(unconfirmed.reason, 'identity_unconfirmed');
  assert.equal(state([{ ...base, identity: identity({}) }]).state, APTITUDE_STATES.QUALIFIED, 'the existing rules still qualify a confirmed real-bridge pass');
  assert.equal(state([{ ...base, executionKind: 'synthetic', origin: 'synthetic', identity: identity({}) }]).state, APTITUDE_STATES.PENDING, 'a synthetic pass is not operational');
  const fail = state([{ ...base, verdict: 'fail', identity: identity({}) }]);
  assert.equal(fail.state, APTITUDE_STATES.NOT_QUALIFIED);
  const reviewer = probeForRole('Reviewer');
  const reviewerRow = { ...base, role: 'Reviewer', probeId: reviewer.probeId, probeVersion: reviewer.probeVersion, validatorId: reviewer.validatorId, validatorVersion: reviewer.validatorVersion, identity: identity({ probeId: reviewer.probeId }) };
  assert.equal(state([reviewerRow]).state, APTITUDE_STATES.PENDING, 'a Reviewer pass is no Researcher evidence');
});

// --- planning: the Researcher is only plannable on request ---------------------------------------------------------------------
const cost = (adapterId, modelId) => ({ adapterId, modelId, costPerTask: 1, priceInputPerMTok: 1, priceOutputPerMTok: 2 });
const candidates = [cost('codex', 'm-a'), cost('claude', 'm-b')];
const withoutResearcher = () => listRoleAptitudeProbes().filter(entry => entry.role !== 'Researcher');
const plan = (probes, extra = {}) => buildAptitudePlan({ probes, candidates, evidence: evidenceReaderFromAttempts([]), ...extra });

test('the default plan never includes the Researcher, and every other role plans identically with and without its probe', () => {
  const all = plan(listRoleAptitudeProbes());
  const before = plan(withoutResearcher());
  assert.ok(!all.roles.some(entry => entry.role === 'Researcher'), 'excluded by default');
  assert.equal(all.roles.length, 8);
  assert.equal(all.fingerprint, before.fingerprint);
  assert.deepEqual(all.totals, before.totals);
  assert.deepEqual(all, before, 'the whole default plan is byte-for-byte the same');
  for (const role of ['Explorer', 'Builder', 'Reviewer']) {
    const one = plan(listRoleAptitudeProbes(), { roles: [role] });
    const other = plan(withoutResearcher(), { roles: [role] });
    assert.equal(one.fingerprint, other.fingerprint, role);
    assert.deepEqual(one, other, role);
  }
});

test('--roles Researcher plans it, with stage 1 candidates as for any pending role, and nothing else', () => {
  const requested = plan(listRoleAptitudeProbes(), { roles: ['Researcher'] });
  assert.deepEqual(requested.roles.map(entry => entry.role), ['Researcher']);
  assert.ok(requested.roles[0].stage1.length > 0, 'stage 1 has candidates');
  assert.ok(requested.totals.calls > 0);
  assert.deepEqual(requested.roles[0].contracts.map(item => item.probeId), [PROBE_ID]);
  const mixed = plan(listRoleAptitudeProbes(), { roles: ['Researcher', 'Explorer'] });
  assert.deepEqual(mixed.roles.map(entry => entry.role).sort(), ['Explorer', 'Researcher']);
  assert.notEqual(mixed.fingerprint, plan(listRoleAptitudeProbes(), { roles: ['Explorer'] }).fingerprint);
});

test('--roles for an available role with no probe says there is nothing to plan, and never plans Reviewer\'s probe for it', () => {
  assert.throws(() => plan(listRoleAptitudeProbes(), { roles: ['Change Verifier'] }), /no role-specific probe for Change Verifier: nothing to plan/i);
  assert.throws(() => plan(listRoleAptitudeProbes(), { roles: ['Researcher', 'Change Verifier'] }), /no role-specific probe for Change Verifier: nothing to plan/i);
  // A role that is not registered at all keeps the existing unknown-role error.
  assert.throws(() => plan(listRoleAptitudeProbes(), { roles: ['Nonexistent'] }), /Unknown aptitude role\(s\): Nonexistent/);
  for (const roleEntry of plan(listRoleAptitudeProbes(), { roles: ['Reviewer'] }).roles) assert.equal(roleEntry.role, 'Reviewer');
});

test('the CLI plan follows the same rules: default excludes it, --roles requests it, --read-only-roles does not add it, Change Verifier is refused clearly', async t => {
  const home = mkdtempSync(join(tmpdir(), 'researcher-plan-cli-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  t.mock.method(console, 'log', () => {});
  const DECLARED = { codex: { source: 'stream_init_event', version: '1' }, claude: { source: 'stream_init_event', version: '1' } };
  const deps = { homeDir: home, teamProviders: ['codex'], identityCapabilities: DECLARED, evidenceReader: evidenceReaderFromAttempts([]),
    readAgentSessionTelemetry: async () => ({ records: [] }), listRunRecords: async () => [],
    preflightProject: async () => ({ candidates: { scoredAll: [cost('codex', 'offline')], providerCapacity: { codex: { quotaRemainingPercent: 80, quotaPaceFactor: 1 } } } }) };
  const cli = options => runIntelligenceCli({ intelligenceAction: 'aptitude-plan', cwd: home, json: true, ...options }, {}, deps);
  const names = result => result.roles.map(entry => entry.role);
  assert.ok(!names(await cli({})).includes('Researcher'));
  assert.equal((await cli({})).roles.length, 8);
  assert.deepEqual(names(await cli({ aptitudeRoles: ['Researcher'] })), ['Researcher']);
  const readOnly = names(await cli({ aptitudeReadOnlyRoles: true }));
  assert.ok(!readOnly.includes('Researcher'), 'read-only does not mean requested');
  assert.deepEqual(names(await cli({ aptitudeReadOnlyRoles: true, aptitudeRoles: ['Researcher'] })), ['Researcher']);
  await assert.rejects(cli({ aptitudeRoles: ['Change Verifier'] }), /no role-specific probe for Change Verifier: nothing to plan/i);
});
