// Approval policy stability (odd/tasks/approval-policy-stability.md S1-S5): a catalog addition never invalidates an authorized official-team
// approval. The stored approval's policy filters the candidates BEFORE the shared selector seats them; a candidate outside it is an unapplied
// proposal; a role with no in-policy candidate blocks only itself; conditional evidence is admitted by role risk. Offline: scratch homes, fixtures.
import test from 'node:test';
import assert from 'node:assert/strict';
import { world as mixedWorld } from './helpers/official-approval-fixture.js';
import { NOW, aa, scratch, seedWorld, serviceFor, terminalBenchFor } from './helpers/official-team-world.js';
import { runTeamCli } from '../src/global/team/team-cli.js';
import { buildAiTeam } from '../src/global/intelligence/model-intelligence.js';
import { currentRegistry } from '../src/global/intelligence/role-registry.js';
import { buildDefaultTeamBootstrap } from '../src/global/team/default-team-bootstrap.js';
import { policyStanding, roleAdmitsTier } from '../src/global/team/approval-authority.js';
import { approvalFingerprintOf, approvalScopeOf, evaluateOfficialApproval, officialApprovalAdmission, readOfficialTeamApproval, readOfficialTeamState } from '../src/global/team/official-team-approval.js';

const ASTRA = 'gpt-6.3-astra';
const CODEX_ROWS = ['gpt-c1', 'gpt-c2', 'gpt-c3'];
// A codex-only account: the team is tight enough that a new model reaches seats through the selector's coverage fallback.
const baseWorld = () => ({
  claude: [],
  codex: [{ id: 'gpt-c1', supportedReasoningEfforts: ['low', 'medium', 'high'], defaultReasoningEffort: 'medium', contextWindow: 400000 }, 'gpt-c2', 'gpt-c3'],
  aaModels: [aa('gpt-c1', 60), aa('gpt-c2', 58), aa('gpt-c3', 56)]
});
const withAstra = (world, extra = {}) => ({ ...world,
  codex: [...world.codex, { id: ASTRA, supportedReasoningEfforts: ['low', 'medium', 'high'], defaultReasoningEffort: 'medium', contextWindow: 400000 }],
  aaModels: [...world.aaModels, aa(ASTRA, 95, extra)] });
const evidenceOf = (world) => world.evidence ?? ({ officialSnapshots: [], independentSnapshots: terminalBenchFor({ ...world, aaModels: world.aaModels.filter(row => CODEX_ROWS.includes(row.slug)) }) });

async function cli(home, world, options) {
  const lines = [];
  await runTeamCli({ json: true, cwd: home, ...options }, { homeDir: home, log: line => lines.push(line), getService: async () => serviceFor(home, world.claude), now: () => NOW, env: {}, userHome: home,
    defaultPresetEvidence: evidenceOf(world) });
  return JSON.parse(lines.join('\n'));
}
/** A scratch home whose codex-only official team is approved (preview, then `--yes --fingerprint`). */
async function approvedHome(t, world = baseWorld()) {
  const home = await scratch(t, 'kairo-policy-stability-');
  await seedWorld(home, world);
  const shown = await cli(home, world, { teamAction: 'default', defaultAction: 'approve' });
  const confirmed = await cli(home, world, { teamAction: 'default', defaultAction: 'approve', yes: true, fingerprint: shown.approvalFingerprint });
  assert.equal(confirmed.ok, true, JSON.stringify(confirmed));
  return { home, world };
}
const stateOf = (home, world) => readOfficialTeamState({ homeDir: home, env: {}, now: NOW }, { officialTeam: { getService: async () => serviceFor(home, world.claude), env: {}, userHome: home, evidence: evidenceOf(world) } });
const seatOf = (preset, role) => preset.seats.find(seat => seat.role === role);

// A tight two-model world with a tier per model: the 2-roles-per-model cap leaves Test Repro Runner to the weaker (provisional) model.
async function selectionWorld(roles, rows, tiers, { admission = null, standardTeam = null } = {}) {
  const registry = Object.fromEntries(Object.entries(currentRegistry()).map(([role, entry]) => [role, { ...entry, catalog: roles.includes(role) ? 'default' : 'disabled' }]));
  const models = rows.map(([adapterId, modelId, score]) => ({ adapterId, modelId, displayName: modelId, accessMode: 'automatic', intelligenceIndex: score, codingIndex: score + 30, gpqa: score / 62.5, hle: score / 62.5,
    priceInputPerMTok: 1, priceOutputPerMTok: 1 }));
  return buildDefaultTeamBootstrap({ models, eligibility: { codex: { ok: true }, claude: { ok: true } }, teamProviders: ['codex', 'claude'], roleCatalog: { registry }, alternatives: true,
    evidencePolicy: ({ modelId }) => ({ tier: tiers[modelId] ?? 'recommended' }), ...(admission ? { candidateAdmission: admission } : {}), ...(standardTeam ? { standardTeam } : {}) });
}
const approvedRecord = (alternatives) => ({ scope: { providers: ['codex'], alternatives } });
const CAP_ROWS = [['codex', 'alpha-1', 60], ['codex', 'alpha-2', 50]];
const CAP_TIERS = { 'alpha-1': 'provisional', 'alpha-2': 'conditional' };
const CAP_ROLES = ['Builder', 'Explorer', 'Test Repro Runner'];

test('S1: the approved policy filters candidates before seating; an out-of-policy candidate is never seated and is listed as an unapplied proposal', async () => {
  // Without a policy the weaker provisional model takes the Test Repro Runner seat (the selector's coverage fallback), exactly as before.
  const open = await selectionWorld(CAP_ROLES, CAP_ROWS, CAP_TIERS);
  assert.deepEqual(open.withheld.map(seat => [seat.role, seat.modelId, seat.reason]), [['Test Repro Runner', 'alpha-1', 'insufficient_evidence']]);
  assert.equal(open.proposals, undefined, 'no policy, no proposal field');
  // With the approval's policy the provisional model is outside it: never seated (not even withheld), reported once with its gap.
  const admission = officialApprovalAdmission(approvedRecord({ Builder: ['codex::alpha-2'], Explorer: ['codex::alpha-2'], 'Test Repro Runner': ['codex::alpha-2'] }), { teamProviders: ['codex', 'claude'] });
  const filtered = await selectionWorld(CAP_ROLES, CAP_ROWS, CAP_TIERS, { admission });
  assert.deepEqual(filtered.withheld, []);
  assert.equal(filtered.team.length, 2, 'the cap of two roles per model leaves the third role unseated, not given to the out-of-policy model');
  assert.deepEqual([...new Set(filtered.team.map(seat => seat.modelId))], ['alpha-2']);
  assert.equal(filtered.blocked, null);
  assert.equal(filtered.proposals.length, 1);
  const [proposal] = filtered.proposals;
  assert.deepEqual([proposal.physicalKey, proposal.applied, proposal.reapprovalRequired, proposal.substitutionRule, proposal.policyGap],
    ['codex::alpha-1', false, true, 'reapproval_proposal', 'evidence_insufficient']);
  assert.ok(proposal.roles.includes('Test Repro Runner'));
});

test('S2: a candidate that was not seated is a proposal, never a model_outside_authorized_set event; a seated out-of-policy model still is', () => {
  const scope = { policy: { version: 'v' }, providers: ['codex'], models: ['codex::old'], roles: [], alternatives: { Builder: ['codex::old'] }, efforts: {}, declared: {}, constraints: null };
  const preset = (extra, seat = {}) => ({ teamProviders: ['codex'], seats: [{ role: 'Builder', available: true, provider: 'codex', modelId: 'old', tier: 'recommended', configuration: { effort: 'medium' }, ...seat }],
    candidates: [{ provider: 'codex', modelId: 'old', efforts: { listed: ['low', 'medium', 'high'] } }], ...extra });
  const stored = { state: 'present', record: { version: 1, scope, approvalFingerprint: 'sha256:x' } };
  const proposals = [{ provider: 'codex', modelId: 'new', physicalKey: 'codex::new', roles: ['Builder'], applied: false, reapprovalRequired: true, substitutionRule: 'reapproval_proposal', policyGap: 'evidence_insufficient' }];
  const kept = evaluateOfficialApproval(stored, preset({ proposals }));
  assert.equal(kept.staleEvents.some(event => event.event === 'model_outside_authorized_set'), false);
  assert.deepEqual(kept.proposals, proposals);
  // Previous behavior: a provisional seat outside the authorized set is still outside the policy.
  const seated = evaluateOfficialApproval(stored, preset({}, { modelId: 'new', tier: 'provisional' }));
  assert.equal(seated.state, 'stale');
  assert.ok(seated.staleEvents.some(event => event.event === 'model_outside_authorized_set' && event.policyGap === 'evidence_insufficient'));
});

test('S3: a role with no in-policy candidate is unavailable; the other roles stay seated and the team stays routable', async () => {
  // Every candidate has conditional evidence only: the Builder admits it, the Security Reviewer (recommended only) admits none of them.
  const none = officialApprovalAdmission(approvedRecord({}), { teamProviders: ['codex', 'claude'] });
  const result = await selectionWorld(['Builder', 'Security Reviewer'], CAP_ROWS, { 'alpha-1': 'conditional', 'alpha-2': 'conditional' }, { admission: none });
  assert.deepEqual(result.team.map(seat => seat.role), ['Builder']);
  assert.equal(result.withheld.some(seat => seat.role === 'Security Reviewer'), false);
  assert.equal(result.blocked, null, 'a Builder is seated: only the affected role is unavailable');
  assert.ok(result.proposals.every(row => row.roles.includes('Security Reviewer')), 'the refused candidates are proposals for the role they were refused for');
  // Without the policy the same candidates seat the Security Reviewer as before.
  const open = await selectionWorld(['Builder', 'Security Reviewer'], CAP_ROWS, { 'alpha-1': 'conditional', 'alpha-2': 'conditional' });
  assert.equal(open.team.some(seat => seat.role === 'Security Reviewer') || open.withheld.some(seat => seat.role === 'Security Reviewer'), true);
});

test('S4: conditional evidence is admitted by responsibility; Security Reviewer and Deliverer require recommended', () => {
  const admitted = ['Explorer', 'Technical Lead', 'Quality Lead', 'Reviewer', 'Test Repro Runner', 'Documenter', 'Builder'];
  for (const role of admitted) {
    assert.equal(roleAdmitsTier(role, 'conditional'), true, role);
    assert.deepEqual(policyStanding({ approvedProviders: ['codex'], teamProviders: ['codex'], provider: 'codex', role, tier: 'conditional' }), { inside: true, gap: null }, role);
  }
  for (const role of ['Security Reviewer', 'Deliverer']) {
    assert.deepEqual(policyStanding({ approvedProviders: ['codex'], teamProviders: ['codex'], provider: 'codex', role, tier: 'conditional' }), { inside: false, gap: 'evidence_insufficient' }, role);
    assert.equal(roleAdmitsTier(role, 'recommended'), true, role);
  }
  assert.equal(roleAdmitsTier('Builder', 'provisional'), false);
  // Provider authority is unchanged: a conditional model of an unapproved provider is outside the policy.
  assert.deepEqual(policyStanding({ approvedProviders: ['codex'], teamProviders: ['codex', 'claude'], provider: 'claude', role: 'Builder', tier: 'conditional' }), { inside: false, gap: 'new_provider' });
  // The official approval reads the same matrix at the seat: a conditional Documenter is a recorded policy substitution, a conditional Deliverer is stale.
  const seat = (role, modelId, tier) => ({ role, available: true, provider: 'codex', modelId, tier, configuration: { effort: 'medium' } });
  const preset = (documenter, deliverer) => ({ teamProviders: ['codex'], seats: [seat('Documenter', documenter[0], documenter[1]), seat('Deliverer', deliverer[0], deliverer[1])],
    candidates: ['old', 'new'].map(modelId => ({ provider: 'codex', modelId, efforts: { listed: ['medium'] } })) });
  const scope = approvalScopeOf(preset(['old', 'recommended'], ['old', 'recommended']));
  const stored = { state: 'present', record: { version: 1, scope, approvalFingerprint: approvalFingerprintOf(scope) } };
  const documenter = evaluateOfficialApproval(stored, preset(['new', 'conditional'], ['old', 'recommended']));
  assert.deepEqual([documenter.state, documenter.policySubstitutions?.map(row => [row.role, row.rule])], ['valid', [['Documenter', 'policy_substitution']]]);
  const deliverer = evaluateOfficialApproval(stored, preset(['old', 'recommended'], ['new', 'conditional']));
  assert.equal(deliverer.state, 'stale');
  assert.ok(deliverer.staleEvents.some(event => event.event === 'model_outside_authorized_set' && event.role === 'Deliverer' && event.policyGap === 'evidence_insufficient'));
});

test('S5: a new no-evidence model entering the catalog after approval leaves the approval valid, the Builder seat unchanged and the model listed as a proposal', async (t) => {
  const { home, world } = await approvedHome(t);
  const before = await stateOf(home, world);
  assert.equal(before.approval.state, 'valid', JSON.stringify(before.approval.staleEvents));
  const builder = seatOf(before.preset, 'Builder');
  // The catalog grows: a codex model shaped like gpt-6.3-astra, with no capability evidence at all.
  const grown = withAstra(world, { intelligenceIndex: null, codingIndex: null, agenticIndex: null, mathIndex: null, gpqa: null, hle: null });
  await seedWorld(home, grown);
  const after = await stateOf(home, grown);
  assert.equal(after.approval.state, 'valid', JSON.stringify(after.approval.staleEvents));
  assert.equal(after.approval.staleEvents.some(event => event.event === 'model_outside_authorized_set'), false);
  const seated = seatOf(after.preset, 'Builder');
  assert.deepEqual([seated.provider, seated.modelId], [builder.provider, builder.modelId], 'the existing Builder seat is kept');
  assert.equal(after.preset.seats.some(seat => seat.available && seat.modelId === ASTRA), false, 'the new model is never seated');
  const proposal = after.preset.proposals.find(row => row.modelId === ASTRA);
  assert.deepEqual([proposal.applied, proposal.reapprovalRequired, proposal.substitutionRule], [false, true, 'reapproval_proposal']);
  assert.deepEqual(after.approval.proposals.map(row => row.modelId), [ASTRA]);
  // The approve preview stays unfiltered: it still sees the new model as a candidate.
  const preview = await cli(home, grown, { teamAction: 'default', defaultAction: 'approve' });
  assert.equal(preview.ok, true);
  assert.equal(preview.currentApproval.proposals, undefined, 'the approve preview is composed without the stored policy filter');
});

test('S1 stickiness: a new model that outranks an eligible approved incumbent never displaces it; it is listed as a proposal', async (t) => {
  // Claude and codex account; terminal evidence only for two models, so the new model (strong public scores, none of its own terminal evidence) ranks above
  // the incumbents of the roles it is admitted for (the S4 matrix admits conditional evidence for most of them).
  const mixed = { ...mixedWorld(), evidence: { officialSnapshots: [], independentSnapshots: terminalBenchFor(mixedWorld()).map(source => ({ ...source, scores: source.scores.filter(row => ['claude-haiku-8-1', 'gpt-c1'].includes(row.modelId)) })) } };
  const { home, world } = await approvedHome(t, mixed);
  const before = await stateOf(home, world);
  const incumbents = Object.fromEntries(before.preset.seats.filter(seat => seat.available).map(seat => [seat.role, `${seat.provider}::${seat.modelId}`]));
  assert.ok(Object.keys(incumbents).length >= 6, 'the approved team seats most roles');
  const grown = withAstra(world);
  await seedWorld(home, grown);
  const { preset, approval } = await stateOf(home, grown);
  assert.equal(approval.state, 'valid', JSON.stringify(approval.staleEvents));
  for (const [role, key] of Object.entries(incumbents)) {
    const seat = seatOf(preset, role);
    assert.equal(seat.available && `${seat.provider}::${seat.modelId}`, key, `${role} keeps its approved incumbent`);
  }
  assert.deepEqual((approval.policySubstitutions ?? []).filter(row => row.role in incumbents), [], 'no policy substitution displaces an incumbent');
  assert.equal(preset.seats.some(seat => seat.available && seat.modelId === ASTRA), false);
  const proposal = preset.proposals.find(row => row.modelId === ASTRA);
  assert.deepEqual([proposal.applied, proposal.reapprovalRequired], [false, true]);
  assert.ok(proposal.roles.length > 0);
});

test('S4+S5: a conditional model of an approved provider in a conditional-admitting role substitutes only when no approved alternative of the role remains', async (t) => {
  const { home, world } = await approvedHome(t);
  // The approved models leave the catalog: the new model (strong public scores, no terminal evidence: conditional for the Builder) is the only candidate left.
  const grown = withAstra({ ...world, codex: [], aaModels: [] });
  await seedWorld(home, grown);
  const { preset, approval } = await stateOf(home, grown);
  assert.equal(approval.state, 'valid', JSON.stringify(approval.staleEvents));
  const conditionalSeats = preset.seats.filter(seat => seat.available && seat.modelId === ASTRA && seat.tier === 'conditional');
  assert.ok(conditionalSeats.length > 0, 'the fixture seats the new model on conditional evidence');
  const recorded = approval.policySubstitutions.filter(row => row.physicalKey === `codex::${ASTRA}`);
  const seatedRoles = preset.seats.filter(seat => seat.available && seat.modelId === ASTRA).map(seat => seat.role).sort();
  assert.deepEqual(recorded.map(row => row.role).sort(), seatedRoles);
  for (const seat of conditionalSeats) assert.ok(recorded.some(row => row.role === seat.role), `${seat.role} is recorded as a policy substitution`);
  assert.ok(recorded.every(row => row.rule === 'policy_substitution'));
});

test('the status of the stored approval is read through the filtered composition; the stored record is unchanged', async (t) => {
  const { home, world } = await approvedHome(t);
  const stored = await readOfficialTeamApproval(home);
  const grown = withAstra(world, { intelligenceIndex: null, codingIndex: null, agenticIndex: null, mathIndex: null, gpqa: null, hle: null });
  await seedWorld(home, grown);
  const status = await cli(home, grown, { teamAction: 'default' });
  assert.equal(status.approval.state, 'valid', JSON.stringify(status.approval.staleEvents));
  assert.ok(status.proposals.some(row => row.modelId === ASTRA && row.applied === false));
  assert.deepEqual((await readOfficialTeamApproval(home)).record.approvalFingerprint, stored.record.approvalFingerprint);
});

test('buildAiTeam without candidateAdmission is unchanged; an admit-all gate forms the same team; a non-function is ignored', () => {
  const rows = [['codex', 'alpha-1', 60], ['codex', 'alpha-2', 50], ['claude', 'claude-opus-5-2', 58]];
  const models = rows.map(([adapterId, modelId, score]) => ({ adapterId, modelId, displayName: modelId, accessMode: 'automatic', intelligenceIndex: score, codingIndex: score + 30, gpqa: score / 62.5, hle: score / 62.5,
    priceInputPerMTok: 1, priceOutputPerMTok: 1 }));
  const eligibility = { codex: { ok: true }, claude: { ok: true } };
  const run = options => JSON.stringify(buildAiTeam(models, eligibility, null, undefined, { teamProviders: ['codex', 'claude'], ...options }));
  const plain = run({});
  assert.equal(run({ candidateAdmission: () => true }), plain);
  assert.equal(run({ candidateAdmission: 'not a function' }), plain);
  assert.notEqual(run({ candidateAdmission: (role, model) => model.modelId !== 'alpha-1' }), plain, 'a gate that refuses a candidate changes the team');
});


// The cap of two roles per model leaves the Deliverer without its approved model; the shipped standard list then names another model for it.
test('S1/S3 cap displacement: a seat the standard list fills outside the approval is never left; the gate and the evaluator answer alike', async () => {
  const roles = ['Reviewer', 'Security Reviewer', 'Deliverer'];
  const standardTeam = { schemaVersion: 1, version: 't1', generatedAt: '2026-12-01T00:00:00Z', source: 'test', roles: { Deliverer: [{ adapterId: 'codex', modelId: 'luna' }] } };
  const listed = { Reviewer: ['codex::terra'], 'Security Reviewer': ['codex::terra'], Deliverer: ['codex::terra'] };
  const gate = officialApprovalAdmission(approvedRecord(listed), { teamProviders: ['codex', 'claude'] });
  const rows = [['codex', 'terra', 60], ['codex', 'luna', 30]];
  // Without a gate the standard list seats luna (withheld) for the Deliverer: the seat an approval would call outside its authorized set.
  const open = await selectionWorld(roles, rows, {}, { standardTeam });
  assert.deepEqual(open.withheld.map(seat => [seat.role, seat.modelId, seat.reason]), [['Deliverer', 'luna', 'standard_list_without_aptitude']]);
  const gated = await selectionWorld(roles, rows, {}, { admission: gate, standardTeam });
  assert.deepEqual(gated.withheld, [], 'the inadmissible seat is not left');
  assert.deepEqual(gated.team.map(seat => [seat.role, seat.modelId]).sort(), [['Reviewer', 'terra'], ['Security Reviewer', 'terra']], 'only the Deliverer stays unseated (S3)');
  const proposal = gated.proposals.find(row => row.physicalKey === 'codex::luna');
  assert.deepEqual([proposal.applied, proposal.roles.includes('Deliverer')], [false, true]);
  // The evaluator reads the same listing and tier: whatever the composition left raises no model_outside_authorized_set.
  const seatRows = [...gated.team.map(seat => ({ ...seat, tier: seat.evidence.tier })), ...gated.withheld.map(seat => ({ ...seat, tier: 'provisional' }))]
    .map(seat => ({ role: seat.role, available: true, provider: seat.provider, modelId: seat.modelId, tier: seat.tier, evidence: seat.evidence, configuration: { effort: 'medium' } }));
  const approvedSeats = roles.map(role => ({ role, available: true, provider: 'codex', modelId: 'terra', tier: 'recommended', configuration: { effort: 'medium' } }));
  const candidates = ['terra', 'luna'].map(modelId => ({ provider: 'codex', modelId, efforts: { listed: ['low', 'medium', 'high'] } }));
  const scope = approvalScopeOf({ teamProviders: ['codex'], seats: approvedSeats, candidates });
  const stored = { state: 'present', record: { version: 1, scope, approvalFingerprint: approvalFingerprintOf(scope) } };
  const evaluated = evaluateOfficialApproval(stored, { teamProviders: ['codex'], seats: seatRows, candidates, proposals: gated.proposals });
  assert.equal(evaluated.staleEvents.some(event => event.event === 'model_outside_authorized_set'), false, JSON.stringify(evaluated.staleEvents));
  // The evaluator still refuses the withheld standard seat the gate no longer leaves (previous behavior).
  const refused = evaluateOfficialApproval(stored, { teamProviders: ['codex'], candidates, seats: [{ role: 'Deliverer', available: true, provider: 'codex', modelId: 'luna', tier: 'provisional', configuration: { effort: 'medium' } }] });
  assert.ok(refused.staleEvents.some(event => event.event === 'model_outside_authorized_set' && event.role === 'Deliverer'));
});

test('S1 incumbents: the cap-aware selector keeps every approved incumbent seated on an approved alternative, whichever role holds which', async () => {
  const roles = ['Explorer', 'Builder', 'Test Repro Runner'];
  const rows = [['codex', 'alpha-1', 60], ['codex', 'alpha-2', 50]];
  const listed = { Explorer: ['codex::alpha-1', 'codex::alpha-2'], Builder: ['codex::alpha-1'], 'Test Repro Runner': ['codex::alpha-1'] };
  const gate = officialApprovalAdmission(approvedRecord(listed), { teamProviders: ['codex', 'claude'] });
  const result = await selectionWorld(roles, rows, {}, { admission: gate });
  assert.deepEqual(Object.fromEntries(result.team.map(seat => [seat.role, seat.modelId])), { Explorer: 'alpha-2', Builder: 'alpha-1', 'Test Repro Runner': 'alpha-1' });
  assert.deepEqual(result.withheld, []);
});
