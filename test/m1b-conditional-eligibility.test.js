import test from 'node:test';
import assert from 'node:assert/strict';
import { createCapabilityRegistry } from '../src/global/intelligence/model-capability-registry.js';
import { createEvidencePolicy } from '../src/global/team/default-evidence.js';

const model = { adapterId: 'codex', modelId: 'fixture-model' };
function verdict(role, value, verified = true) {
  const registry = createCapabilityRegistry();
  const id = registry.registerIdentity(model.adapterId, model.modelId);
  registry.addEvidence(id, { metric: 'terminal-bench', benchmarkVersion: '4.1', value, scale: 'hundred', source: verified ? 'tbench-leaderboard' : 'vendor-official', verified, provenance: verified ? 'measured' : 'vendor_reported', vendorReported: !verified });
  return createEvidencePolicy({ registry })({ role, capabilities: { required: ['terminalExecution', 'coding'] }, ...model, candidates: [model] });
}
test('partial verified evidence is conditional rather than provisional', () => {
  const result = verdict('Builder', 75);
  assert.equal(result.tier, 'conditional');
  assert.equal(result.capabilities.terminalExecution.state, 'favorable');
  assert.equal(result.capabilities.coding.state, 'unknown');
});
test('measured below floor is adverse, not conditional', () => {
  const result = verdict('Builder', 20);
  assert.equal(result.capabilities.terminalExecution.state, 'adverse');
  assert.notEqual(result.tier, 'conditional');
});
test('vendor-only evidence never promotes conditional', () => {
  const result = verdict('Builder', 75, false);
  assert.equal(result.capabilities.terminalExecution.state, 'unknown');
  assert.notEqual(result.tier, 'conditional');
});
test('security reviewer never receives conditional tier', () => {
  assert.notEqual(verdict('Security Reviewer', 75).tier, 'conditional');
});

test('bootstrap seats a conditional Builder without granting approval', async () => {
  const { buildDefaultTeamBootstrap } = await import('../src/global/team/default-team-bootstrap.js');
  const row = (adapterId, modelId, score) => ({ adapterId, modelId, displayName: modelId, accessMode: 'automatic', intelligenceIndex: score, codingIndex: score + 30, gpqa: score / 62.5, hle: score / 62.5, priceInputPerMTok: 1, priceOutputPerMTok: 1 });
  const models = [row('codex', 'alpha-1', 50), row('codex', 'alpha-2', 50), row('claude', 'claude-haiku-5-1', 49), row('claude', 'claude-opus-5-2', 49)];
  const result = buildDefaultTeamBootstrap({ models, eligibility: { codex: { ok: true }, claude: { ok: true } }, teamProviders: ['codex', 'claude'], evidencePolicy: () => ({ tier: 'conditional' }) });
  const builder = result.team.find(seat => seat.role === 'Builder');
  assert.equal(builder?.evidence.tier, 'conditional');
  assert.equal(builder?.executable, true);
  assert.equal(result.blocked, null);
});
test('previously recommended evidence remains recommended even when annotated adverse', () => {
  const registry = createCapabilityRegistry(); const id = registry.registerIdentity('codex', 'fixture-model');
  registry.addEvidence(id, { metric: 'gpqa', value: 0.1, source: 'independent', verified: true, provenance: 'measured' });
  const result = createEvidencePolicy({ registry })({ role: 'Explorer', capabilities: { required: ['reasoning'] }, ...model });
  assert.equal(result.tier, 'recommended'); assert.equal(result.capabilities.reasoning.state, 'adverse');
});
test('counted independent reasoning supports Reviewer conditional but not Security Reviewer', () => {
  const registry = createCapabilityRegistry(); const id = registry.registerIdentity('codex', 'fixture-model');
  registry.addEvidence(id, { metric: 'gpqa', value: 0.85, source: 'artificial-analysis-free', verified: false, provenance: 'measured' });
  const policy = createEvidencePolicy({ registry });
  const input = { capabilities: { required: ['reasoning', 'coding'] }, ...model };
  const reviewer = policy({ ...input, role: 'Reviewer' });
  const security = policy({ ...input, role: 'Security Reviewer' });
  assert.equal(reviewer.tier, 'conditional'); assert.equal(reviewer.capabilities.reasoning.state, 'favorable');
  assert.equal(reviewer.capabilities.coding.state, 'unknown'); assert.equal(security.tier, 'provisional');
});
test('official route handles conditional exactly like provisional, requiring approval', async () => {
  const { officialTeamRoute } = await import('../src/global/team/project-router.js');
  const run = (tier, state) => officialTeamRoute({ role: 'Builder', selection: { team: 'default' }, approval: { state }, linked: true, admissionActive: true, teamProviders: ['codex'], seat: { available: true, tier, provider: 'codex', modelId: 'fixture-model', nativeAgent: { agent: 'builder' } } });
  for (const state of ['none', 'valid']) {
    const a = run('conditional', state); const b = run('provisional', state);
    assert.deepEqual([a.decision, a.reasonCode, a.provider, a.provisional], [b.decision, b.reasonCode, b.provider, b.provisional]);
    assert.equal(a.decision === 'ROUTED', state === 'valid');
  }
});
test('bootstrap lifts only conditional Reviewer fallback; adverse and Security Reviewer stay withheld', async () => {
  const { buildDefaultTeamBootstrap } = await import('../src/global/team/default-team-bootstrap.js');
  const { currentRegistry } = await import('../src/global/intelligence/role-registry.js');
  const registry = Object.fromEntries(Object.entries(currentRegistry()).map(([role, entry]) => [role, { ...entry, catalog: ['Reviewer', 'Security Reviewer'].includes(role) ? 'default' : 'disabled' }]));
  const models = ['a', 'b', 'c'].map(name => ({ adapterId: 'codex', modelId: `alpha-${name}`, displayName: name, accessMode: 'automatic', intelligenceIndex: 30, codingIndex: 60, gpqa: 0.48, hle: 0.48, priceInputPerMTok: 1, priceOutputPerMTok: 1 }));
  function run(value) {
    const evidence = createCapabilityRegistry();
    for (const model of models) evidence.addEvidence(evidence.registerIdentity(model.adapterId, model.modelId), { metric: 'gpqa', value, source: 'artificial-analysis-free', provenance: 'measured' });
    return buildDefaultTeamBootstrap({ models, eligibility: { codex: { ok: true } }, teamProviders: ['codex'], roleCatalog: { registry }, evidencePolicy: createEvidencePolicy({ registry: evidence }) });
  }
  const favorable = run(0.85);
  assert.equal(favorable.team.find(seat => seat.role === 'Reviewer')?.evidence.tier, 'conditional');
  assert.equal(favorable.withheld.find(seat => seat.role === 'Security Reviewer')?.reason, 'below_role_floor');
  const adverse = run(0.2);
  assert.equal(adverse.withheld.find(seat => seat.role === 'Reviewer')?.reason, 'below_role_floor');
  assert.equal(adverse.withheld.find(seat => seat.role === 'Reviewer')?.evidence.capabilities.reasoning.state, 'adverse');
});
test('counted supplementary evidence participates in coding magnitude and eligibility', async () => {
  const { computeCapabilityGapValue } = await import('../src/global/intelligence/capability-scoring.js');
  function run(codingIndex, liveCodeBench) {
    const registry = createCapabilityRegistry(); const id = registry.registerIdentity(model.adapterId, model.modelId);
    registry.addEvidence(id, { metric: 'openrouterCodingIndex', value: codingIndex, scale: 'hundred', source: 'openrouter-benchmarks:artificial-analysis', provenance: 'measured' });
    registry.addEvidence(id, { metric: 'liveCodeBench', value: liveCodeBench, scale: 'unit', source: 'artificial-analysis-free', provenance: 'measured' });
    const result = createEvidencePolicy({ registry })({ role: 'Reviewer', capabilities: { required: ['coding', 'reasoning'] }, ...model });
    return { result, magnitude: computeCapabilityGapValue(registry, [model], 'coding').get('codex::fixture-model') };
  }
  const low = run(0, 0.8);
  assert.equal(low.magnitude, 0.4); assert.equal(low.result.capabilities.coding.state, 'adverse');
  assert.equal(low.result.capabilities.reasoning.state, 'unknown'); assert.equal(low.result.tier, 'provisional');
  const high = run(80, 0.8);
  assert.equal(high.magnitude, 0.8); assert.equal(high.result.capabilities.coding.state, 'favorable'); assert.equal(high.result.tier, 'conditional');
});

// ---- S3: eligibility is applied before the seats are assigned (shared selector, bootstrap, alternatives, official route) ----
async function selectionWorld(roles, rows, tiers) {
  const { buildDefaultTeamBootstrap } = await import('../src/global/team/default-team-bootstrap.js');
  const { currentRegistry } = await import('../src/global/intelligence/role-registry.js');
  const registry = Object.fromEntries(Object.entries(currentRegistry()).map(([role, entry]) => [role, { ...entry, catalog: roles.includes(role) ? 'default' : 'disabled' }]));
  const models = rows.map(([adapterId, modelId, score]) => ({ adapterId, modelId, displayName: modelId, accessMode: 'automatic', intelligenceIndex: score, codingIndex: score + 30, gpqa: score / 62.5, hle: score / 62.5, priceInputPerMTok: 1, priceOutputPerMTok: 1 }));
  return buildDefaultTeamBootstrap({ models, eligibility: { codex: { ok: true }, claude: { ok: true } }, teamProviders: ['codex', 'claude'], roleCatalog: { registry }, alternatives: true,
    evidencePolicy: ({ modelId }) => ({ tier: tiers[modelId] ?? 'recommended' }) });
}
test('an adverse top-ranked candidate never takes the seat while a conditional one exists; alternatives and official route agree', async () => {
  const { officialTeamRoute } = await import('../src/global/team/project-router.js');
  const result = await selectionWorld(['Builder'], [['codex', 'alpha-top', 60], ['codex', 'alpha-low', 50]], { 'alpha-top': 'provisional', 'alpha-low': 'conditional' });
  const seat = result.team.find(entry => entry.role === 'Builder');
  assert.equal(seat?.modelId, 'alpha-low'); assert.equal(seat.evidence.tier, 'conditional'); assert.equal(result.blocked, null);
  assert.deepEqual(result.withheld, []);
  assert.equal(seat.substitutions.seatRank, 1);
  assert.equal([...seat.substitutions.admitted, ...seat.substitutions.blocked].some(row => row.modelId === 'alpha-top'), false);
  const route = officialTeamRoute({ role: 'Builder', selection: { team: 'default' }, approval: { state: 'valid' }, linked: true, admissionActive: true, teamProviders: ['codex'],
    seat: { available: true, tier: seat.evidence.tier, provider: seat.provider, modelId: seat.modelId, nativeAgent: { agent: 'builder' } } });
  assert.deepEqual([route.decision, route.provider, route.model.modelId], ['ROUTED', 'codex', 'alpha-low']);
});
test('reviewer independence still wins over the eligibility preference', async () => {
  const result = await selectionWorld(['Builder', 'Reviewer'], [['codex', 'alpha-1', 60], ['claude', 'claude-opus-5-2', 58], ['codex', 'alpha-2', 57]],
    { 'alpha-2': 'conditional', 'claude-opus-5-2': 'provisional' });
  assert.equal(result.team.find(seat => seat.role === 'Builder')?.modelId, 'alpha-1');
  assert.equal(result.team.some(seat => seat.role === 'Reviewer'), false);
  const held = result.withheld.find(seat => seat.role === 'Reviewer');
  assert.deepEqual([held?.modelId, held?.reason], ['claude-opus-5-2', 'insufficient_evidence']);
});
test('the two-roles-per-model cap still wins over the eligibility preference', async () => {
  const result = await selectionWorld(['Builder', 'Explorer', 'Test Repro Runner'], [['codex', 'alpha-1', 60], ['codex', 'alpha-2', 50]], { 'alpha-1': 'provisional', 'alpha-2': 'conditional' });
  const seats = Object.fromEntries(result.team.map(seat => [seat.role, [seat.modelId, seat.evidence.tier]]));
  assert.deepEqual(seats, { Explorer: ['alpha-2', 'conditional'], Builder: ['alpha-2', 'conditional'] });
  assert.deepEqual(result.withheld.map(seat => [seat.role, seat.modelId, seat.reason]), [['Test Repro Runner', 'alpha-1', 'insufficient_evidence']]);
  assert.equal(result.blocked, null);
});
test('a uniform evidence tier leaves the shared selection unchanged', async () => {
  const same = await selectionWorld(['Builder', 'Explorer', 'Test Repro Runner'], [['codex', 'alpha-1', 60], ['codex', 'alpha-2', 50]], {});
  assert.deepEqual(same.team.map(seat => [seat.role, seat.modelId]), [['Explorer', 'alpha-1'], ['Builder', 'alpha-1'], ['Test Repro Runner', 'alpha-2']]);
});
