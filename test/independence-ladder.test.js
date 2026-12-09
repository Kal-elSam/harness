import test from 'node:test';
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { buildAiTeam, buildEfficientTeam } from '../src/global/intelligence/model-intelligence.js';
import { projectDemand } from '../src/global/intelligence/role-demand.js';
import { harness } from './helpers/setup-harness.js';
import { readProjectStrategy, writeProjectStrategy } from '../src/global/team/project-strategy-store.js';

const eligibility = { claude: { ok: true }, codex: { ok: true } };
const row = (adapterId, score, price) => ({ adapterId, modelId: `${adapterId}-${score}`, intelligenceIndex: score / 2, codingIndex: score, gpqa: score / 100, hle: score / 100, priceInputPerMTok: price, priceOutputPerMTok: price, accessMode: 'automatic' });
const roles = { Builder: { required: ['reasoning', 'coding'] }, Reviewer: { required: ['reasoning', 'coding'] } };
const builders = {
  quality: rows => buildAiTeam(rows, eligibility, null, roles),
  efficient: rows => buildEfficientTeam(rows, eligibility, null, { roleCapabilities: roles })
};

// Owner decision 2026-12-07: another provider first; when no other provider has a qualifying model, a DIFFERENT model of the Builder's
// provider reviews (never the Builder's own model), labelled `alternative` independence; with no such model the seat stays empty and the
// mandatory review stays pending. An explicit security-critical requirement keeps the cross-provider hard gate for the Security Reviewer only.
const assessed = categories => projectDemand({ demandAssessment: { categories } });
const securityCritical = assessed({ actionsAndSecurity: { level: 5 } });
const builderWith = {
  quality: (rows, extra = {}) => buildAiTeam(rows, eligibility, null, roles, extra),
  efficient: (rows, extra = {}) => buildEfficientTeam(rows, eligibility, null, { roleCapabilities: roles, ...extra })
};
for (const [name, build] of Object.entries(builders)) {
  const withDemand = (rows, projectDemand) => builderWith[name](rows, { projectDemand });
  // CHANGED (was "other provider below the floor blocks review instead of degrading to the Builder provider"): the old assertions pinned the
  // hard gate for the case where no other provider qualifies. Now a different qualifying model of the Builder's provider reviews instead.
  test(`${name}: other provider below the floor seats a different model of the Builder's provider as alternative independence`, () => {
    const team = build([row('codex', 80, .1), row('codex', 75, .2), row('claude', 40, 2)]);
    const builder = team.find(e => e.role === 'Builder');
    const reviewer = team.find(e => e.role === 'Reviewer');
    assert.equal(builder.primary.adapterId, 'codex');
    assert.equal(reviewer.primary.adapterId, 'codex', 'the other provider misses the floor, so the Builder provider supplies the reviewer');
    assert.notEqual(reviewer.primary.modelId, builder.primary.modelId, 'never the Builder\'s own model');
    assert.deepEqual(reviewer.independence, { level: 'alternative', basis: 'same_provider_different_model' });
    assert.match(reviewer.reason, /alternative \(same provider, different model\); not provider-level independence/);
    assert.equal(builder.independence, undefined);
  });
  test(`${name}: with only one qualifying model the review seat stays empty, reviewer_independence, acceptance pending`, () => {
    const reviewer = build([row('codex', 80, .1), row('claude', 40, 2)]).find(e => e.role === 'Reviewer');
    assert.equal(reviewer.primary, null);
    assert.equal(reviewer.assignmentState, 'blocked');
    assert.equal(reviewer.failureCode, 'reviewer_independence');
    assert.equal(reviewer.selection.reasonKind, 'reviewer_independence');
    assert.equal(reviewer.independence, undefined);
  });
  test(`${name}: an independent near-equivalent Reviewer is untouched by the ladder`, () => {
    const reviewer = build([row('codex', 80, .1), row('claude', 79, 2)]).find(e => e.role === 'Reviewer');
    assert.equal(reviewer.primary.adapterId, 'claude');
    assert.equal(reviewer.assignmentState, undefined);
    assert.equal(reviewer.independence, undefined, 'another provider is the preferred level and carries no alternative label');
  });
  test(`${name}: a floor-qualified model of another provider is chosen over a same-provider sibling`, () => {
    const reviewer = build([row('codex', 80, .1), row('codex', 78, .1), row('claude', 66, 2)]).find(e => e.role === 'Reviewer');
    assert.equal(reviewer.primary.adapterId, 'claude');
    assert.equal(reviewer.independence, undefined);
  });
  // CHANGED (was "keeps the cross-provider hard gate" for the Reviewer): owner policy 2026-12-07, the explicit security-critical requirement
  // keeps the cross-provider gate only for the Security Reviewer. The Reviewer keeps the same-provider alternative; the Security Reviewer's
  // pending state is pinned in same-provider-review-identity.test.js.
  test(`${name}: an explicit security-critical requirement (assessment level 5) does not remove the Reviewer's same-provider alternative`, () => {
    const reviewer = withDemand([row('codex', 80, .1), row('codex', 75, .2), row('claude', 40, 2)], securityCritical).find(e => e.role === 'Reviewer');
    assert.equal(reviewer.primary.adapterId, 'codex');
    assert.deepEqual(reviewer.independence, { level: 'alternative', basis: 'same_provider_different_model' });
  });
  test(`${name}: a security assessment below the critical level does not keep the hard gate`, () => {
    const demand = assessed({ actionsAndSecurity: { level: 4 }, domainComplexity: { level: 5 } });
    const reviewer = withDemand([row('codex', 80, .1), row('codex', 75, .2), row('claude', 40, 2)], demand).find(e => e.role === 'Reviewer');
    assert.equal(reviewer.primary.adapterId, 'codex');
    assert.equal(reviewer.independence.level, 'alternative');
  });
  test(`${name}: a provider that is out of quota keeps the cross-provider wait instead of degrading`, () => {
    const exhausted = { claude: { quotaRemainingPercent: 0, quotaWindows: [{ kind: 'week', remainingPercent: 0 }] }, codex: { quotaRemainingPercent: 90 } };
    const reviewer = builderWith[name]([row('codex', 80, .1), row('codex', 75, .2), row('claude', 70, 2)], { providerCapacity: exhausted }).find(e => e.role === 'Reviewer');
    assert.equal(reviewer.primary, null, 'a qualifying provider that returns is waited for; no same-provider review is simulated');
  });
}

async function draftWith(t, state) {
  const h = await harness({ git: true, diskStrategy: true, serviceDeps: { recoverRuns: async () => {} } });
  t.after(async () => { await rm(h.root, { recursive: true, force: true }); await rm(h.home, { recursive: true, force: true }); });
  const { runTeamCli } = await import('../src/global/team/team-cli.js');
  const outputs = [];
  const run = async (teamAction, extra = {}) => {
    const before = process.exitCode;
    try {
      process.exitCode = 0;
      const result = await runTeamCli({ teamAction, cwd: h.root, ...extra }, { homeDir: h.home, getService: () => h.service, env: {}, log: x => outputs.push(x) });
      return { result, output: outputs.at(-1), exitCode: process.exitCode };
    } finally { process.exitCode = before; }
  };
  const analyst = (await h.ops.setup()).analyzers.find(a => a.recommended && a.available);
  await run('analyze', { yes: true, analyst: analyst.modelId });
  const draft = await readProjectStrategy(h.home, h.root);
  const projectTeam = draft.projectTeam.map((e, i) => i === 0 ? { ...e, assignmentState: state } : e);
  await writeProjectStrategy(h.home, h.root, { ...draft, projectTeam });
  return { h, run, role: draft.projectTeam[0].role };
}

test('approval accepts a degraded role; show marks it', async t => {
  const { h, run } = await draftWith(t, 'degraded');
  const shown = await run('show', { json: true });
  assert.equal(shown.exitCode, 0, JSON.stringify(shown.result));
  assert.equal(shown.result.team.find(r => r.status === 'draft (degraded)') != null, true);
  const approved = await run('approve', { yes: true, json: true });
  assert.equal(approved.exitCode, 0);
  assert.equal((await readProjectStrategy(h.home, h.root)).status, 'active');
});

test('approval still refuses a blocked role', async t => {
  const { h, run } = await draftWith(t, 'blocked');
  const approved = await run('approve', { yes: true, json: true });
  assert.equal(approved.exitCode, 1);
  assert.equal(approved.result.code, 'approval_blocked');
  assert.equal((await readProjectStrategy(h.home, h.root)).status, 'suggested');
});
