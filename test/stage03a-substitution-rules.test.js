// Stage 03A launch 2 (odd/tasks/runtime-stage-03.md S25): the four substitution rules of stage 02 L15 replace the F5 block; the router decides
// them through the shared approval authority (approval-authority.js) that the official approval also reads. Through the router's public module API (resolveProjectRoute) and the public readTeamRoute against isolated
// homes. Synthetic, deterministic worlds: no provider CLI, no network, no model call, no probe.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { resolveProjectRoute } from './helpers/claude-access.js';
import { writeProjectStrategy } from '../src/global/team/project-strategy-store.js';
import { readTeamRoute, routingInputCachePath, ROUTING_INPUT_CACHE_SCHEMA } from '../src/global/team/routing-input-cache.js';
import { REFRESH_EVIDENCE } from '../src/global/team/approval-authority.js';

const NOW = Date.parse('2026-11-19T12:00:00Z');
const HOUR = 3_600_000;
const model = (adapterId, modelId, utility = 1, extra = {}) => ({
  candidateKey: `${adapterId}::${modelId}`, adapterId, modelId, displayName: modelId, accessMode: 'automatic', utility,
  priceInputPerMTok: 1, priceOutputPerMTok: 1, intelligenceIndex: 50, codingIndex: 80, gpqa: .8, hle: .8, ...extra
});
// Benchmarks far below the Builder demand floor: the router's scorer does not qualify these rows for Builder.
const WEAK = { intelligenceIndex: 5, codingIndex: 5, gpqa: .05, hle: .01 };
const approved = model('claude', 'claude-sonnet-1-5', 1);
const better = model('claude', 'claude-opus-1-6', 3);
const weakPeer = model('claude', 'claude-haiku-1-4', 2, WEAK);
const windows = remaining => [
  { kind: '5h', remainingPercent: remaining, resetsAt: NOW + HOUR },
  { kind: 'weekly', remainingPercent: 80, resetsAt: NOW + 5 * 86400000 }
];
const strategyOf = (seat, extra = {}) => ({ status: 'active', profileFingerprint: 'fp', projectTeam: [{ role: 'Builder', model: seat, assignmentSource: 'recommended' }], ...extra });
const admissionBase = (over = {}) => ({
  role: 'Builder', strategy: strategyOf(approved), pool: [better], models: [approved, better], ledger: [], now: NOW,
  eligibility: { claude: { ok: true }, codex: { ok: true } },
  providerCapacity: { claude: { quotaRemainingPercent: 60, quotaWindows: windows(60) } },
  samples: [{ provider: 'claude', window: '5h', timestamp: NOW - 1000, remainingPercent: 60, resetsAt: NOW + HOUR }],
  ...over
});
const denied = { claude: { 'claude-sonnet-1-5': { status: 'denied', reason: 'plan lacks this model' }, 'claude-opus-1-6': { status: 'allowed' }, 'claude-haiku-1-4': { status: 'allowed' } } };

test('rule 1 (F5 replaced): a lasting loss with an eligible alternative inside the policy is substituted automatically and recorded', () => {
  const route = resolveProjectRoute(admissionBase({ modelEntitlement: denied }));
  assert.equal(route.decision, 'ROUTED', route.why);
  assert.equal(route.model.modelId, 'claude-opus-1-6');
  assert.equal(route.assignmentSource, 'policy-substitution');
  assert.equal(route.substitutionRule, 'policy_substitution');
  assert.equal(route.reapprovalRequired, undefined, 'no reapproval for a substitution inside the approved policy');
  assert.equal(route.decisionClass, 'task_dynamic_selection');
  assert.equal(route.substitution.cause, 'policy_substitution');
  assert.equal(route.substitution.reasonCode, 'not_entitled');
  assert.equal(route.substitution.quality.basis, 'router_scored_qualified');
  assert.deepEqual(route.substitution.scope, { kind: 'this_task', persisted: false });
  const evidence = route.substitution.evidence.find(row => row.kind === 'policy_substitution');
  assert.deepEqual([evidence.rule, evidence.lossCode], ['policy_substitution', 'not_entitled']);
  assert.match(route.why, /approved claude-sonnet-1-5 is no longer admissible \(not_entitled: plan lacks this model\)/);
  assert.match(route.why, /claude-opus-1-6 qualifies for Builder with its own evidence inside the approved policy/);
});

test('rule 2: when the only eligible alternative is outside the policy (no evidence of its own), the route proposes it and requires reapproval', () => {
  const route = resolveProjectRoute(admissionBase({ pool: [weakPeer], models: [approved, weakPeer], modelEntitlement: denied }));
  assert.equal(route.decision, 'WAIT_FOR_PROJECT_TEAM', route.why);
  assert.equal(route.model, null);
  assert.equal(route.reapprovalRequired, true);
  assert.equal(route.substitutionRule, 'reapproval_proposal');
  assert.equal(route.policyGap, 'evidence_insufficient');
  assert.equal(route.blockedReason, 'not_entitled');
  assert.equal(route.recommendation.model.modelId, 'claude-haiku-1-4');
  assert.equal(route.recommendation.applied, false);
  assert.equal(route.suggestedAlternative, null);
  assert.equal(route.decisionClass, 'structural_change_requires_reapproval');
  assert.match(route.why, /outside the approved policy \(evidence_insufficient\)/);
});

test('rule 4: unknown access refreshes the evidence through the existing re-probe with bounded retries; no reapproval, nothing substituted', () => {
  const route = resolveProjectRoute(admissionBase({ modelEntitlement: { claude: { 'claude-sonnet-1-5': { status: 'unverified', reason: 'probe stale' }, 'claude-opus-1-6': { status: 'allowed' } } } }));
  assert.equal(route.decision, 'WAIT_FOR_PROJECT_TEAM');
  assert.equal(route.substitutionRule, 'refresh_evidence');
  assert.equal(route.reapprovalRequired, undefined);
  assert.equal(route.blockedReason, 'entitlement_unverified');
  assert.deepEqual(route.refreshEvidence, { command: 'kairo team verify-access --refresh', maxAttempts: REFRESH_EVIDENCE.maxAttempts });
  assert.ok(route.why.endsWith('Run kairo team verify-access --refresh to re-probe.'), route.why);
});

test('previous behavior: an admissible approved seat is kept and a temporary quota shortfall keeps the designed admission reroute', () => {
  const kept = resolveProjectRoute(admissionBase({ providerCapacity: {} }));
  assert.equal(kept.decision, 'ROUTED');
  assert.equal(kept.model.modelId, 'claude-sonnet-1-5');
  assert.equal(kept.substitutionRule, undefined);
  assert.equal(kept.decisionClass, 'approved_composition');
});

// --- Rule 3 on the supersession path, through the public readTeamRoute -----------------------------------------------------------------------

const row = (adapterId, modelId, extra = {}) => ({ candidateKey: `${adapterId}::${modelId}`, adapterId, modelId, displayName: modelId, accessMode: 'automatic',
  entitlement: adapterId === 'claude' ? 'allowed' : 'not_applicable', evidenceStatus: 'scored', priceInputPerMTok: 2, priceOutputPerMTok: 10, utility: 1, ...extra });
const older = row('codex', 'fam-1', { lineageKey: 'fam', generation: 1, lifecycle: 'superseded' });
const newer = row('codex', 'fam-2', { lineageKey: 'fam', generation: 2, lifecycle: 'current' });

async function world(t, { seat, pool, models, capacity }) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'kairo-03a-route-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'project'), home = join(base, 'home');
  await mkdir(root); await mkdir(home);
  execFileSync('git', ['init', '-q', root]);
  await writeProjectStrategy(home, root, { status: 'active', approvedAt: '2026-11-30T10:00:00Z', profileFingerprint: 'fp', projectTeam: [{ role: 'Builder', model: seat, assignmentSource: 'recommended' }] });
  const at = Date.now();
  const path = routingInputCachePath(home, root);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify({ schema: ROUTING_INPUT_CACHE_SCHEMA, generatedAt: at, approvedAt: '2026-11-30T10:00:00Z', models, roles: { Builder: { pool } },
    eligibility: { codex: { ok: true } }, modelEntitlement: {}, providerCapacity: { codex: capacity(at) } }));
  const before = await readFile(path, 'utf8');
  return { route: () => readTeamRoute({ role: 'Builder', cwd: root, homeDir: home }, { teamProviders: ['codex'], now: () => Date.now() }), path, before };
}

test('rule 3: a superseded seat with no eligible current-generation candidate blocks the responsibility, explains why and asks no reapproval', async t => {
  const exhausted = at => ({ quotaRemainingPercent: 0, quotaWindows: [
    { kind: '5h', remainingPercent: 0, resetsAtIso: new Date(at + 2 * HOUR).toISOString() },
    { kind: 'weekly', remainingPercent: 50, resetsAtIso: new Date(at + 100 * HOUR).toISOString() }] });
  const w = await world(t, { seat: older, pool: [older, newer], models: [older, newer], capacity: exhausted });
  const route = await w.route();
  assert.equal(route.decision, 'WAIT_FOR_PROJECT_TEAM', route.why);
  assert.equal(route.blockedReason, 'generation_superseded');
  assert.equal(route.substitutionRule, 'responsibility_blocked');
  assert.equal(route.reapprovalRequired, false);
  assert.equal(route.recommendation, undefined);
  assert.match(route.why, /No current-generation candidate is eligible for Builder now/);
  assert.doesNotMatch(route.why, /Reapproval is required/);
  assert.equal(await readFile(w.path, 'utf8'), w.before, 'the routing inputs on disk are unchanged');
});
