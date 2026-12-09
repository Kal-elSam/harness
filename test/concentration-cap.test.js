import test from 'node:test';
import assert from 'node:assert/strict';
import { buildProjectStrategy } from '../src/global/team/project-strategy.js';
import { ROLE_REGISTRY } from '../src/global/intelligence/role-registry.js';

// Synthetic project roles need explicit classes just like real catalog roles.
const roleCatalog = { registry: { ...ROLE_REGISTRY,
  'Test Author': { ...ROLE_REGISTRY['Test Designer'] },
  'Docs Writer': { ...ROLE_REGISTRY.Documenter },
  Analyst: { ...ROLE_REGISTRY.Architect }
} };

const row = (modelId, score, adapterId = 'codex', intelligenceIndex = Math.min(score, 54.4)) => ({ adapterId, modelId,
  intelligenceIndex, codingIndex: score, gpqa: score / 100, hle: score / 100, priceInputPerMTok: 1,
  priceOutputPerMTok: 1, accessMode: 'automatic' });
const roles = ['Explorer', 'Architect', 'Debugger (fix)', 'Test Author', 'Docs Writer', 'Refactorer'];
function build(models, names = roles, profile = {}) {
  return buildProjectStrategy({ fingerprint: 'cap', roleRequirements: names.map(role => ({ role, capabilities: ['reasoning', 'coding'] })), ...profile },
    { roleCatalog, scoredAll: models, teamProviders: [...new Set(models.map(model => model.adapterId))], eligibility: { codex: { ok: true }, claude: { ok: true } }, orchestrator: { source: 'host', model: models[0] } },
    { model: models[0] });
}
function counts(team) {
  return Object.values(team.reduce((out, entry) => {
    if (entry.model) out[entry.model.modelId] = (out[entry.model.modelId] ?? 0) + 1;
    return out;
  }, {}));
}
test('project teams strictly cap six assignable roles across three qualified models at two', () => {
  const strategy = build([row('best', 90, 'codex', 54.2), row('second', 80, 'codex', 54.3), row('third', 75, 'codex', 54.4)]);
  for (const team of [strategy.projectTeam, strategy.qualityTeam, strategy.efficientTeam]) {
    assert.equal(team.length, 6);
    assert.ok(team.every(entry => entry.model));
    assert.ok(counts(team).every(count => count <= 2), JSON.stringify(team));
    assert.ok(team.some(entry => /cap.*mov|mov.*cap/i.test(entry.reason)));
  }
});
test('only-qualified model never exceeds the cap: the roles beyond it are incomplete with the restriction and candidates', () => {
  const strategy = build([row('only', 90, 'codex', 54.4), row('weak', 30)]);
  // weak is eligible, but never qualified: the sole qualified model holds at most the hard cap of two (L126), the rest is incomplete.
  assert.equal(counts(strategy.projectTeam)[0], 2);
  assert.equal(strategy.projectTeam.filter(entry => !entry.model).length, 4);
  const mixed = buildProjectStrategy({ fingerprint: 'sole', roleRequirements: [
    ...roles.map(role => ({ role, capabilities: ['coding'] })),
    { role: 'Analyst', capabilities: ['reasoning'] }
  ] }, { roleCatalog, teamProviders: ['codex'], scoredAll: [row('only', 90), { ...row('reasoner', 90), codingIndex: 20 }],
    eligibility: { codex: { ok: true } } }, { model: row('only', 90) });
  const sole = mixed.projectTeam.filter(entry => entry.model?.modelId === 'only');
  // Hard cap (L126): the sole qualified coding model holds at most two roles; the other coding roles stay incomplete.
  // T38: the two seats it holds are the most critical of the contested set (Architect: demanding tier, high risk, two roles of
  // the team depend on it; Refactorer: writes the project and depends on that plan), chosen by the composition search and not by
  // the greedy order; Explorer (light, low risk, nothing depends on it) is the first seat left incomplete.
  assert.equal(sole.length, 2);
  assert.deepEqual(sole.map(entry => entry.role).sort(), ['Architect', 'Refactorer']);
  const incomplete = mixed.projectTeam.filter(entry => !entry.model);
  assert.deepEqual(incomplete.map(entry => entry.role), ['Explorer', 'Debugger (fix)', 'Test Author', 'Docs Writer']);
  for (const entry of incomplete) {
    assert.match(entry.reason, /Strict model cap \(2\)/);
    assert.doesNotMatch(entry.reason, /only qualified|exceeded|exception/i);
  }
  for (const entry of mixed.qualityTeam.filter(peer => !peer.model)) {
    assert.equal(entry.selection.evaluated.find(row => row.modelId === 'only').blockedBy, 'model_cap');
  }
  assert.ok(mixed.projectTeam.every(entry => !entry.model || entry.model.modelId !== 'reasoner' || entry.role === 'Analyst'));
});
test('host orchestrator is neither assigned nor counted in the project cap', () => {
  const strategy = build([row('best', 90), row('second', 80), row('third', 75)], [...roles, 'Orchestrator']);
  assert.equal(strategy.orchestrator.source, 'host');
  assert.equal(strategy.projectTeam.some(entry => entry.role === 'Orchestrator'), false);
  assert.ok(counts(strategy.projectTeam).every(count => count <= 2));
});
// CHANGED 2026-12-08 (owner decision: one effective independence policy). Old pin: formation threw reviewer_independence whenever the other provider was below the
// floor, because approval refused the same-provider Reviewer the selector had already seated (the inconsistency a422bfb8d removed). New contract, same intent: the
// provider below the floor never seats as Reviewer, the Reviewer is a different model of the Builder's provider labelled alternative (never provider-level independence),
// the Builder's own model never reviews, and an explicit security-critical requirement (level 5) still leaves the Security Reviewer pending.
test('project cap never seats the below-floor provider as Reviewer: the Reviewer is a different model of the Builder provider labelled alternative', () => {
  const rows = [row('builder', 80), row('reviewer', 75), row('weak', 40, 'claude')];
  const team = build(rows, ['Builder', 'Reviewer']).projectTeam;
  const builder = team.find(entry => entry.role === 'Builder'), reviewer = team.find(entry => entry.role === 'Reviewer');
  assert.equal(reviewer.model.modelId, 'reviewer');
  assert.notEqual(reviewer.model.adapterId, 'claude', 'the provider below the floor is never the Reviewer');
  assert.notEqual(reviewer.model.modelId, builder.model.modelId, 'the Builder\'s own model never reviews');
  assert.equal(reviewer.model.adapterId, builder.model.adapterId);
  assert.equal(reviewer.independence.level, 'alternative');
  assert.equal(builder.independence, undefined);
  assert.throws(() => build(rows, ['Builder', 'Security Reviewer'], { demandAssessment: { categories: { actionsAndSecurity: { level: 5 } } } }),
    error => error.code === 'reviewer_independence' && error.role === 'Security Reviewer');
  assert.throws(() => build([row('builder', 80), row('weak', 40, 'claude')], ['Builder', 'Reviewer']), error => error.code === 'reviewer_independence', 'with no other model of the Builder provider the review stays pending');
});

test('unassignable roles without metric evidence do not inflate the cap', () => {
  const requirements = [
    ...roles.map(role => ({ role, capabilities: ['coding'] })),
    { role: 'Security Reviewer', capabilities: ['terminalExecution'] },
    { role: 'Analyst', capabilities: ['softwareExecution'] },
    { role: 'Researcher', capabilities: ['instructionFollowing'] }
  ];
  const strategy = buildProjectStrategy({ fingerprint: 'no-metric', roleRequirements: requirements },
    { roleCatalog, teamProviders: ['codex'], scoredAll: [row('best', 90, 'codex', 54.2), row('second', 80, 'codex', 54.3), row('third', 75, 'codex', 54.4)], eligibility: { codex: { ok: true } } },
    { model: row('best', 90) });
  assert.equal(strategy.projectTeam.length, 6);
  assert.ok(counts(strategy.projectTeam).every(count => count <= 2));
});

test('when every qualified model is full, no extra role is given: the seats beyond the cap are incomplete and explained', () => {
  const reasoner = id => ({ ...row(id, 90), codingIndex: 20 });
  const strategy = buildProjectStrategy({ fingerprint: 'full', roleRequirements: [
    ...roles.map(role => ({ role, capabilities: ['coding'] })),
    { role: 'Analyst', capabilities: ['reasoning'] }
  ] }, { roleCatalog, teamProviders: ['codex'], scoredAll: [row('a', 90), row('b', 88), reasoner('r'), reasoner('s')], eligibility: { codex: { ok: true } } },
  { model: row('a', 90) });
  const team = strategy.projectTeam;
  assert.equal(team.length, 7);
  // Hard cap 2: a and b hold two coding roles each; the two coding roles left are incomplete, never a third role on a or b.
  assert.ok(counts(team).every(count => count <= 2), JSON.stringify(team));
  const coding = team.filter(entry => entry.role !== 'Analyst' && entry.model).map(entry => entry.model.modelId);
  assert.deepEqual([coding.filter(id => id === 'a').length, coding.filter(id => id === 'b').length].sort(), [2, 2]);
  assert.equal(team.find(entry => entry.role === 'Analyst').model.modelId, 'r');
  const incomplete = team.filter(entry => !entry.model);
  assert.equal(incomplete.length, 2);
  for (const entry of incomplete) assert.match(entry.reason, /Strict model cap \(2\)/);
  assert.equal(team.filter(entry => /every qualified model is full|exceeded|exception/i.test(entry.reason ?? '')).length, 0);
  for (const entry of strategy.qualityTeam.filter(peer => !peer.model)) {
    assert.deepEqual(entry.selection.evaluated.filter(row => row.blockedBy === 'model_cap').map(row => row.modelId).sort(), ['a', 'b']);
  }
});
