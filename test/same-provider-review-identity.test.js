// Owner policy 2026-12-07, fixes of three independence-ladder defects (D1 to D3). Same selector, same ladder: nothing new.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAiTeam, buildEfficientTeam } from '../src/global/intelligence/model-intelligence.js';
import { projectDemand } from '../src/global/intelligence/role-demand.js';

const eligibility = { claude: { ok: true }, codex: { ok: true } };
const mk = (adapterId, modelId, score, price = .1) => ({ adapterId, modelId, intelligenceIndex: score / 2, codingIndex: score, gpqa: score / 100, hle: score / 100, priceInputPerMTok: price, priceOutputPerMTok: price, accessMode: 'automatic' });
const caps = { required: ['reasoning', 'coding'] };
const roles = { Builder: caps, Reviewer: caps, 'Security Reviewer': caps, 'Quality Lead': caps };
const demand = (categories) => projectDemand({ demandAssessment: { categories } });
const builders = {
  quality: (rows, extra = {}) => buildAiTeam(rows, eligibility, null, roles, extra),
  efficient: (rows, extra = {}) => buildEfficientTeam(rows, eligibility, null, { roleCapabilities: roles, ...extra })
};

for (const [name, build] of Object.entries(builders)) {
  // D1: the Builder's physical model is compared by cap identity, not by exact id.
  test(`${name}: a dated alias of the Builder's own model is never seated as an independent reviewer`, () => {
    const team = build([mk('claude', 'claude-haiku-4-5', 80), mk('claude', 'claude-haiku-4-5-20251001', 80)]);
    const builder = team.find(e => e.role === 'Builder');
    const reviewer = team.find(e => e.role === 'Reviewer');
    assert.ok(builder.primary);
    assert.equal(reviewer.primary, null, 'the alias and its snapshot are one physical model');
    assert.equal(reviewer.failureCode, 'reviewer_independence');
    assert.equal(reviewer.independence, undefined);
  });
  test(`${name}: an effort variant of the Builder's own model is never seated as an independent reviewer`, () => {
    const team = build([mk('codex', 'gpt-x1', 80), mk('codex', 'gpt-x1-high', 80)]);
    const reviewer = team.find(e => e.role === 'Reviewer');
    assert.equal(reviewer.primary, null, 'an effort never makes another model');
    assert.equal(reviewer.failureCode, 'reviewer_independence');
  });
  test(`${name}: a genuinely different model of the Builder's provider is still seated as alternative`, () => {
    const team = build([mk('codex', 'gpt-x1', 80), mk('codex', 'gpt-x1-high', 80), mk('codex', 'gpt-y2', 75)]);
    const builder = team.find(e => e.role === 'Builder');
    const reviewer = team.find(e => e.role === 'Reviewer');
    assert.equal(reviewer.primary.modelId, 'gpt-y2');
    assert.deepEqual(reviewer.independence, { level: 'alternative', basis: 'same_provider_different_model' });
    assert.ok(!['gpt-x1', 'gpt-x1-high'].includes(reviewer.primary.modelId) || !['gpt-x1', 'gpt-x1-high'].includes(builder.primary.modelId));
  });

  // D2: the explicit security-critical requirement keeps the cross-provider gate for the Security Reviewer only.
  const critical = demand({ actionsAndSecurity: { level: 5 } });
  const pool = [mk('codex', 'gpt-a1', 80), mk('codex', 'gpt-a2', 78), mk('codex', 'gpt-a3', 76), mk('claude', 'claude-low', 40, 2)];
  test(`${name}: under a level 5 security demand the Security Reviewer stays pending without another provider`, () => {
    const security = build(pool, { projectDemand: critical }).find(e => e.role === 'Security Reviewer');
    assert.ok(security, 'the Security Reviewer is part of the team');
    assert.equal(security.primary, null);
    assert.equal(security.failureCode, 'reviewer_independence');
  });
  for (const role of ['Reviewer', 'Quality Lead']) {
    test(`${name}: under a level 5 security demand the ${role} still seats a different model of the Builder's provider`, () => {
      const team = build(pool, { projectDemand: critical });
      const builder = team.find(e => e.role === 'Builder');
      const seat = team.find(e => e.role === role);
      assert.ok(seat.primary, `${role} is seated`);
      assert.equal(seat.primary.adapterId, builder.primary.adapterId);
      assert.notEqual(seat.primary.modelId, builder.primary.modelId);
      assert.deepEqual(seat.independence, { level: 'alternative', basis: 'same_provider_different_model' });
    });
  }
}

// D3: the same-provider sibling obeys the demanding-class restriction every other seat obeys.
for (const [name, build] of Object.entries(builders)) {
  test(`${name}: a class-barred model is never seated through the same-provider path, even as the best sibling`, () => {
    const withIndex = (row, intelligenceIndex) => ({ ...row, intelligenceIndex });
    const rows = [mk('codex', 'gpt-b1', 90), withIndex(mk('codex', 'gpt-barred', 80), 5), mk('codex', 'gpt-ok', 70), withIndex(mk('claude', 'claude-low', 30, 2), 20)];
    const team = build(rows);
    const reviewer = team.find(e => e.role === 'Reviewer');
    const builder = team.find(e => e.role === 'Builder');
    assert.equal(builder.primary.modelId, 'gpt-b1');
    assert.equal(reviewer.primary?.modelId, 'gpt-ok', 'the barred model scores higher but its class excludes it from this role');
    assert.deepEqual(reviewer.independence, { level: 'alternative', basis: 'same_provider_different_model' });
  });
}
