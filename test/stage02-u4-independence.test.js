// Stage 02 Unit 4 (odd/tasks/runtime-stage-02.md S4): independence is a policy with three levels. Preferred: another provider, another model,
// independent context. Alternative: same provider, different model, only where the approved policy and the task risk allow it. Insufficient: a
// model reviewing its own work, never accepted. A review that requires another provider (security, authorization, concurrency) stays pending
// without a valid alternative. Vetoes V1 to V6 stay; admission is not activated. Synthetic worlds, isolated homes, no model call.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { writeProjectStrategy } from '../src/global/team/project-strategy-store.js';
import { readTeamRoute, routingInputCachePath, ROUTING_INPUT_CACHE_SCHEMA } from '../src/global/team/routing-input-cache.js';
import { EVIDENCE } from './helpers/synthetic-evidence.js';
import { CROSS_PROVIDER_REVIEW_RISKS, INDEPENDENCE_LEVELS, reviewIndependenceDecision, reviewIndependenceLevel } from '../src/global/team/route-substitution.js';

const HOUR = 3_600_000;
const approvedAt = '2026-11-30T10:00:00Z';
// The rows carry the benchmark values the real scorer needs to qualify them (03B: an approved seat is not a qualified model); the indices below keep their values.
const row = (adapterId, modelId, extra = {}) => ({ candidateKey: `${adapterId}::${modelId}`, adapterId, modelId, displayName: modelId, accessMode: 'automatic',
  entitlement: adapterId === 'claude' ? 'allowed' : 'not_applicable', evidenceStatus: 'scored', priceInputPerMTok: 2, priceOutputPerMTok: 10, utility: 1, ...EVIDENCE.qualified, intelligenceIndex: 40, ...extra });
const codexS = row('codex', 'codex-s'), codexS2 = row('codex', 'codex-s2', { utility: 0.9 });
const codexD = row('codex', 'codex-d', { priceInputPerMTok: 100, priceOutputPerMTok: 500, intelligenceIndex: 60 });
const codexL = row('codex', 'codex-l', { priceInputPerMTok: 0.1, priceOutputPerMTok: 0.5, intelligenceIndex: 20 });
const sonnet = row('claude', 'claude-sonnet-5-5');
const opus = row('claude', 'claude-opus-5-5', { priceInputPerMTok: 100, priceOutputPerMTok: 500, intelligenceIndex: 60 });
const haiku = row('claude', 'claude-haiku-5-5', { priceInputPerMTok: 0.1, priceOutputPerMTok: 0.5, intelligenceIndex: 20 });
const MODELS = [codexS, codexS2, codexD, codexL, sonnet, opus, haiku];
const windows = (at, percent) => ({ quotaRemainingPercent: percent, quotaWindows: [
  { kind: '5h', remainingPercent: percent, resetsAtIso: new Date(at + 2 * HOUR).toISOString() },
  { kind: 'weekly', remainingPercent: Math.max(percent, 50), resetsAtIso: new Date(at + 100 * HOUR).toISOString() }] });

async function world(t, { team, roles, providers, capacity, models = MODELS }) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'kairo-u4-independence-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'project'), home = join(base, 'home');
  await mkdir(root); await mkdir(home);
  execFileSync('git', ['init', '-q', root]);
  await writeProjectStrategy(home, root, { status: 'active', approvedAt, profileFingerprint: 'fp', projectTeam: team });
  const at = Date.now();
  const path = routingInputCachePath(home, root);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify({ schema: ROUTING_INPUT_CACHE_SCHEMA, generatedAt: at, approvedAt, models: models.filter(model => providers.includes(model.adapterId)), roles,
    eligibility: Object.fromEntries(providers.map(id => [id, { ok: true }])),
    modelEntitlement: { claude: Object.fromEntries([sonnet, opus, haiku].map(model => [model.modelId, { status: 'allowed', reason: null }])) },
    providerCapacity: capacity ?? Object.fromEntries(providers.map(id => [id, windows(at, 90)])) }));
  return (role, args = {}) => readTeamRoute({ role, cwd: root, homeDir: home, ...args }, { teamProviders: providers, now: () => Date.now(), listRunRecords: async () => [] });
}

// --- The policy itself ------------------------------------------------------------------------------------------------------------------

test('RED the three independence levels are classified from the reviewer against the authors of the work', () => {
  assert.deepEqual([...INDEPENDENCE_LEVELS], ['preferred', 'alternative', 'insufficient']);
  assert.deepEqual([...CROSS_PROVIDER_REVIEW_RISKS], ['security', 'authorization', 'concurrency']);
  const authors = [{ provider: 'codex', modelId: 'codex-s' }];
  assert.equal(reviewIndependenceLevel({ reviewer: { provider: 'claude', modelId: 'claude-sonnet-5-5' }, authors }), 'preferred');
  assert.equal(reviewIndependenceLevel({ reviewer: { provider: 'codex', modelId: 'codex-s2' }, authors }), 'alternative');
  assert.equal(reviewIndependenceLevel({ reviewer: { provider: 'codex', modelId: 'codex-s' }, authors }), 'insufficient');
  assert.equal(reviewIndependenceLevel({ reviewer: { provider: 'codex', modelId: 'codex-s' }, authors: [] }), null, 'no recorded author: no level is claimed');
});

test('RED insufficient is never accepted; alternative only where the approved policy and the task risk allow it; each refusal states its reason', () => {
  const authors = [{ provider: 'codex', modelId: 'codex-s' }];
  const self = reviewIndependenceDecision({ reviewer: { provider: 'codex', modelId: 'codex-s' }, authors, alternativeAllowed: true });
  assert.deepEqual([self.level, self.accepted, self.reasonCode], ['insufficient', false, 'self_review']);
  assert.match(self.reason, /codex\/codex-s wrote this work; a model never reviews its own work \(independence insufficient\)\./);
  const same = { provider: 'codex', modelId: 'codex-s2' };
  assert.deepEqual(['level', 'accepted', 'reasonCode'].map(key => reviewIndependenceDecision({ reviewer: same, authors, alternativeAllowed: true })[key]), ['alternative', true, 'alternative_level']);
  const unapproved = reviewIndependenceDecision({ reviewer: same, authors, alternativeAllowed: false });
  assert.deepEqual([unapproved.accepted, unapproved.reasonCode], [false, 'alternative_not_approved']);
  assert.match(unapproved.reason, /approved policy does not allow the alternative level \(same provider, different model\)/);
  for (const risk of CROSS_PROVIDER_REVIEW_RISKS) {
    const risky = reviewIndependenceDecision({ reviewer: same, authors, risks: [risk], alternativeAllowed: true });
    assert.deepEqual([risky.accepted, risky.reasonCode], [false, 'independence_required'], risk);
    assert.match(risky.reason, new RegExp(`a ${risk} review requires a provider outside every author provider \\(codex\\); the alternative level \\(same provider, different model\\) is not allowed for this task\\.`));
  }
  const preferred = reviewIndependenceDecision({ reviewer: { provider: 'claude', modelId: 'claude-sonnet-5-5' }, authors, risks: ['security'], alternativeAllowed: false, authorsComplete: true });
  assert.deepEqual([preferred.level, preferred.accepted, preferred.reasonCode], ['preferred', true, 'preferred_level']);
});

// --- Through readTeamRoute ----------------------------------------------------------------------------------------------------------------

const singleProviderTeam = reviewerModel => [{ role: 'Builder', model: codexS, assignmentSource: 'recommended' }, { role: 'Reviewer', model: reviewerModel, assignmentSource: 'recommended' }];

test('RED a model never reviews its own work: a Reviewer seat on the Builder model moves to another model of an approved alternative level, recorded', async t => {
  const route = await (await world(t, { team: singleProviderTeam(codexS), roles: { Builder: { pool: [codexS] }, Reviewer: { pool: [codexS, codexS2] } }, providers: ['codex'] }))('Reviewer');
  assert.equal(route.decision, 'ROUTED', route.why);
  assert.equal(route.model.modelId, 'codex-s2');
  assert.equal(route.reviewIndependence.level, 'alternative');
  assert.equal(route.substitution.cause, 'independent_review');
  assert.equal(route.substitution.reasonCode, 'self_review');
  const refused = route.rejections.find(entry => entry.model === 'codex-s');
  assert.equal(refused.reasonCode, 'self_review');
  assert.match(refused.detail, /a model never reviews its own work/);
});

test('RED with no other model the self-review stays pending and says why', async t => {
  const route = await (await world(t, { team: singleProviderTeam(codexS), roles: { Builder: { pool: [codexS] }, Reviewer: { pool: [codexS] } }, providers: ['codex'], models: [codexS] }))('Reviewer');
  assert.equal(route.decision, 'WAIT_FOR_PROJECT_TEAM');
  assert.equal(route.model, null);
  assert.equal(route.blockedReason, 'no_independent_reviewer');
  assert.match(route.why, /a model never reviews its own work/);
});

test('RED a security review requires another provider: the alternative level is refused for the task and the review stays pending', async t => {
  const route = await (await world(t, { team: singleProviderTeam(codexS2), roles: { Builder: { pool: [codexS] }, Reviewer: { pool: [codexS2] } }, providers: ['codex'] }))('Reviewer', { reviewRisks: ['security'] });
  assert.equal(route.decision, 'WAIT_FOR_PROJECT_TEAM', route.why);
  assert.equal(route.model, null);
  assert.equal(route.blockedReason, 'no_independent_reviewer');
  assert.match(route.why, /a security review requires a provider outside every author provider \(codex\)/);
  assert.equal(route.rejections.find(entry => entry.model === 'codex-s2').reasonCode, 'independence_required');
});

test('previous behavior: without a cross-provider risk the approved single-provider Reviewer on another model still routes (alternative level)', async t => {
  const route = await (await world(t, { team: singleProviderTeam(codexS2), roles: { Builder: { pool: [codexS] }, Reviewer: { pool: [codexS2] } }, providers: ['codex'] }))('Reviewer');
  assert.equal(route.decision, 'ROUTED', route.why);
  assert.equal(route.model.modelId, 'codex-s2');
  assert.equal(route.decisionClass, 'approved_composition');
  assert.equal(route.reviewIndependence.level, 'alternative');
});

test('preferred level: a Reviewer on another provider routes, also for a security review', async t => {
  const team = [{ role: 'Builder', model: codexS, assignmentSource: 'recommended' }, { role: 'Reviewer', model: sonnet, assignmentSource: 'recommended' }];
  const route = await world(t, { team, roles: { Builder: { pool: [codexS] }, Reviewer: { pool: [sonnet] } }, providers: ['codex', 'claude'] });
  for (const args of [{}, { reviewRisks: ['security'] }]) {
    const answer = await route('Reviewer', args);
    assert.equal(answer.decision, 'ROUTED', answer.why);
    assert.equal(answer.model.modelId, 'claude-sonnet-5-5');
    assert.equal(answer.reviewIndependence.level, 'preferred');
  }
});

test('V6 stays: with the outside provider exhausted the Reviewer waits; it never degrades to the Builder provider', async t => {
  const at = Date.now();
  const team = [{ role: 'Builder', model: codexS, assignmentSource: 'recommended' }, { role: 'Reviewer', model: sonnet, assignmentSource: 'recommended' }];
  const route = await (await world(t, { team, roles: { Builder: { pool: [codexS] }, Reviewer: { pool: [sonnet, codexS2] } }, providers: ['codex', 'claude'],
    capacity: { codex: windows(at, 90), claude: windows(at, 0) } }))('Reviewer');
  assert.equal(route.decision, 'WAIT_FOR_PROJECT_TEAM', route.why);
  assert.equal(route.model, null);
  assert.notEqual(route.provider, 'codex');
  assert.equal(route.blockedReason, 'independent_reviewer_unavailable_now');
});
