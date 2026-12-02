// 03A launch 4, unit 1 (S29, S31, S33): the effective authorship of a change (provider, requested, reported and served model, effort,
// execution and provenance) reaches the project router through its public path (resolveProjectRoute and readTeamRoute), instead of only the
// provider. Fixture tests in isolated homes with injected readers: they do not prove the operational guarantees of MA59 and MA60 (the fail-open
// of authorization checks on timeout and the surviving processes after bounded()), and no guarantee here that depends on the branches those
// findings affect (the hook paths of integrations/claude-code/kairo-router/hooks/register.ts) is declared accredited.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { writeProjectStrategy } from '../src/global/team/project-strategy-store.js';
import { readTeamRoute, routingInputCachePath, ROUTING_INPUT_CACHE_SCHEMA } from '../src/global/team/routing-input-cache.js';
import { resolveProjectRoute } from '../src/global/team/project-router.js';
import { readEffectiveTaskAuthors } from '../src/global/team/default-team-bootstrap.js';

const mk = (adapterId, modelId, extra = {}) => ({ candidateKey: `${adapterId}::${modelId}`, adapterId, modelId, displayName: modelId, accessMode: 'automatic',
  intelligenceIndex: 50, codingIndex: 90, gpqa: 0.8, hle: 0.7, priceInputPerMTok: 1, priceOutputPerMTok: 1, ...extra });
const sonnet = mk('claude', 'claude-sonnet-5-5'), codexS = mk('codex', 'codex-s');
const references = Array.from({ length: 4 }, (_, index) => mk('claude', `claude-haiku-1-${index}`, { intelligenceIndex: 10 + index, codingIndex: 10 + index }));
const ROLES = ['Builder', 'Reviewer', 'Security Reviewer'];
const team = [{ role: 'Builder', model: codexS, assignmentSource: 'recommended' }, { role: 'Reviewer', model: sonnet, assignmentSource: 'recommended' },
  { role: 'Security Reviewer', model: sonnet, assignmentSource: 'recommended' }];
const base = () => ({ models: [sonnet, codexS, ...references], eligibility: { claude: { ok: true }, codex: { ok: true } },
  providerCapacity: { claude: {}, codex: { quotaRemainingPercent: 80, quotaPaceFactor: 1 } },
  modelEntitlement: { claude: Object.fromEntries(['claude-sonnet-5-5', ...references.map(row => row.modelId)].map(id => [id, { status: 'allowed', reason: null }])) },
  strategy: { status: 'active', profileFingerprint: 'fp', projectTeam: team }, roleCapabilities: Object.fromEntries(ROLES.map(role => [role, { required: ['reasoning'] }])) });
const author = (extra = {}) => ({ provider: 'codex', requestedModelId: 'codex-s', effort: 'high', reportedModelId: null, servedModelId: null, executionId: 'exec-1',
  provenance: { source: ['ledger'], servedIdentity: 'unconfirmed' }, ...extra });

test('the effective authorship of the change rides on the route record with provider, model, effort, execution and provenance', () => {
  const effectiveAuthors = { authors: [author()], complete: true, gaps: [] };
  const route = resolveProjectRoute({ ...base(), role: 'Reviewer', reviewRisks: ['security'], effectiveAuthors });
  assert.equal(route.decision, 'ROUTED', route.why);
  assert.equal(route.model.modelId, 'claude-sonnet-5-5');
  assert.deepEqual(route.authorship, { complete: true, gaps: [], authors: [author()] });
});

test('a reviewer that is the model the effective authorship says ran is refused as a self review, with no provider exclusion at all', () => {
  const effectiveAuthors = { authors: [author({ provider: 'claude', requestedModelId: 'claude-opus-5-5', reportedModelId: 'claude-sonnet-5-5' })], complete: true, gaps: [] };
  const route = resolveProjectRoute({ ...base(), role: 'Reviewer', effectiveAuthors });
  assert.notEqual(route.model?.modelId, 'claude-sonnet-5-5', 'the approved reviewer seat is the model that ran the work');
  const refused = route.rejections.find(entry => entry.model === 'claude-sonnet-5-5');
  assert.equal(refused.reasonCode, 'self_review');
  assert.match(refused.detail, /a model never reviews its own work/);
});

test('the requested model alone never counts as the served one: the author keeps the identities apart and invents no served model', async () => {
  const authorship = { taskIdStatus: 'linked', coverage: 'window', unknownProviderWriters: 0, relatedAnomalies: [], excludedProviders: ['codex'],
    writers: [{ provider: 'codex', executionId: 'exec-1', source: ['trace'], requestedModelId: 'codex-s', effort: 'high', reportedModelId: null, servedModelId: null, servedIdentity: 'unconfirmed' }] };
  const read = await readEffectiveTaskAuthors({ homeDir: '/nonexistent', projectRoot: '/nonexistent', taskId: 'task-1', role: 'Reviewer' }, { readTaskAuthorship: async () => authorship });
  assert.equal(read.complete, true);
  assert.deepEqual(read.authors, [{ provider: 'codex', requestedModelId: 'codex-s', effort: 'high', reportedModelId: null, servedModelId: null, executionId: 'exec-1',
    provenance: { source: ['trace'], servedIdentity: 'unconfirmed' } }]);
});

test('previous behavior: with no effective authorship the review route is the one it was (presumed Builder author, preferred level, no authorship record)', () => {
  const route = resolveProjectRoute({ ...base(), role: 'Reviewer', reviewRisks: ['security'] });
  assert.equal(route.decision, 'ROUTED', route.why);
  assert.equal(route.model.modelId, 'claude-sonnet-5-5');
  assert.deepEqual(route.reviewIndependence, { level: 'preferred', authors: [{ provider: 'codex', modelId: 'codex-s' }], risks: ['security'] });
  assert.equal(route.authorship, undefined);
});

// ---- the public path: kairo team route (readTeamRoute) reads the authorship of the linked task and hands it to the router -----------------------

const HOUR = 3_600_000;
const approvedAt = '2026-11-30T10:00:00Z';
const entry = row => ({ candidateKey: row.candidateKey, adapterId: row.adapterId, modelId: row.modelId, displayName: row.modelId, accessMode: 'automatic',
  entitlement: row.adapterId === 'claude' ? 'allowed' : 'not_applicable', evidenceStatus: 'scored', priceInputPerMTok: 2, priceOutputPerMTok: 10, utility: 1, intelligenceIndex: 40 });

export async function cacheWorld(t, { team = team_(), providers = ['codex', 'claude'] } = {}) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'kairo-l4-route-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, 'project'), home = join(dir, 'home');
  await mkdir(root); await mkdir(home);
  execFileSync('git', ['init', '-q', root]);
  await writeProjectStrategy(home, root, { status: 'active', approvedAt, profileFingerprint: 'fp', projectTeam: team });
  const at = Date.now();
  const path = routingInputCachePath(home, root);
  await mkdir(dirname(path), { recursive: true });
  const window = percent => ({ quotaRemainingPercent: percent, quotaWindows: [{ kind: '5h', remainingPercent: percent, resetsAtIso: new Date(at + 2 * HOUR).toISOString() },
    { kind: 'weekly', remainingPercent: Math.max(percent, 50), resetsAtIso: new Date(at + 100 * HOUR).toISOString() }] });
  await writeFile(path, JSON.stringify({ schema: ROUTING_INPUT_CACHE_SCHEMA, generatedAt: at, approvedAt, models: [codexS, sonnet].filter(row => providers.includes(row.adapterId)).map(entry),
    roles: { Builder: { pool: [entry(codexS)] }, Reviewer: { pool: [entry(sonnet)] }, 'Security Reviewer': { pool: [entry(sonnet)] } },
    eligibility: Object.fromEntries(providers.map(id => [id, { ok: true }])),
    modelEntitlement: { claude: { 'claude-sonnet-5-5': { status: 'allowed', reason: null } } },
    providerCapacity: Object.fromEntries(providers.map(id => [id, window(90)])) }));
  return (args, deps = {}) => readTeamRoute({ cwd: root, homeDir: home, ...args }, { teamProviders: providers, now: () => Date.now(), listRunRecords: async () => [], ...deps });
}
function team_() {
  return [{ role: 'Builder', model: entry(codexS), assignmentSource: 'recommended' }, { role: 'Reviewer', model: entry(sonnet), assignmentSource: 'recommended' },
    { role: 'Security Reviewer', model: entry(sonnet), assignmentSource: 'recommended' }];
}
export const linkedAuthorship = (extra = {}) => ({ taskIdStatus: 'linked', coverage: 'window', unknownProviderWriters: 0, relatedAnomalies: [], excludedProviders: ['codex'], unattributedWrites: [],
  writers: [{ provider: 'codex', executionId: 'exec-1', source: ['ledger'], requestedModelId: 'codex-s', effort: 'high', reportedModelId: null, servedModelId: null, servedIdentity: 'unconfirmed' }], ...extra });
export const activeGate = (authorship, extra = {}) => async () => ({ applicable: true, decision: 'ADMITTED', taskId: 'task-1', contract: { state: 'active' },
  excludedProviders: authorship.excludedProviders, unknownProviderWriters: authorship.unknownProviderWriters, ...extra });

test('team route reads the effective authorship of the linked task and the route carries it (ledger provider, requested model, effort, execution, provenance)', async t => {
  const route = await cacheWorld(t);
  const authorship = linkedAuthorship();
  const answer = await route({ role: 'Reviewer', taskId: 'task-1', admissionContract: 1, reviewRisks: ['security'] }, { evaluateReviewAdmission: activeGate(authorship), readTaskAuthorship: async () => authorship });
  assert.equal(answer.decision, 'ROUTED', answer.why);
  assert.equal(answer.model.modelId, 'claude-sonnet-5-5');
  assert.deepEqual(answer.authorship, { complete: true, gaps: [], authors: [{ provider: 'codex', requestedModelId: 'codex-s', effort: 'high', reportedModelId: null, servedModelId: null,
    executionId: 'exec-1', provenance: { source: ['ledger'], servedIdentity: 'unconfirmed' } }] });
});

test('previous behavior: a team route with no task keeps its answer and reads no authorship', async t => {
  const route = await cacheWorld(t);
  let reads = 0;
  const answer = await route({ role: 'Reviewer' }, { readTaskAuthorship: async () => { reads++; return linkedAuthorship(); } });
  assert.equal(answer.decision, 'ROUTED', answer.why);
  assert.equal(answer.authorship, undefined);
  assert.equal(reads, 0);
});
