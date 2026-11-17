import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createConversationService } from '../src/global/team/service.js';
import { admissionContractPath } from '../src/global/team/admission-contract.js';
import { appendLaunchRecord, appendOutcomeRecord } from '../src/global/team/launch-ledger.js';
import { writeProjectStrategy } from '../src/global/team/project-strategy-store.js';
import { routingInputCachePath, ROUTING_INPUT_CACHE_SCHEMA } from '../src/global/team/routing-input-cache.js';
import { seedClaudeAccess } from './helpers/claude-access.js';

// F1: the conversation service (plan preview and execution) is a core-owned route. For a linked Architect task it must
// apply the same per-task exclusion as team route and team exec, in the preview and again before launch.
const CONTRACT = { schema: 'kairo.admission-contract/v1', contract: 1, enabled: true, activatedAt: '2026-11-06T00:00:00.000Z', coreCommit: 'abc', pluginVersion: '0.8.0', activation: { protocolVersions: ['kairo.launch-directive/v1'], consumers: ['hook', 'team-exec', 'service-route'], activatedAt: '2026-11-06T00:00:00.000Z' } };
const model = (adapterId, modelId, price) => ({ adapterId, modelId, displayName: modelId, accessMode: 'automatic', intelligenceIndex: 40, codingIndex: 90, agenticIndex: 90, priceInputPerMTok: price, priceOutputPerMTok: price, utility: 1 });
const sol = model('codex', 'sol', 3), sonnet = model('claude', 'sonnet', 3), haiku = model('claude', 'haiku', 1);
const TASK = 'task-1';

async function world(t, { contract = CONTRACT, writer = 'claude', codexOk = false, routeDeps } = {}) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'kairo-d-svc-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'project'), home = join(base, 'home');
  await mkdir(root); await mkdir(home); execFileSync('git', ['init', '-q', root]);
  const dir = join(root, '.ai', 'tasks', TASK);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'task.md'), '# Task\n\nTask\n');
  await writeFile(join(dir, 'status.json'), JSON.stringify({ schema: 'kairo.architect-task/v1', taskId: TASK, projectRoot: root, baseHead: 'a'.repeat(40), state: 'draft',
    createdAt: new Date(Date.now() - 3600000).toISOString(), artifacts: { task: `.ai/tasks/${TASK}/task.md`, plan: `.ai/tasks/${TASK}/plan.md` } }));
  if (contract) { const path = admissionContractPath(home, root); await mkdir(dirname(path), { recursive: true }); await writeFile(path, JSON.stringify(contract)); }
  const at = Date.now() - 1800000;
  const rec = { role: 'Builder', agent: 'Builder', adapterId: writer, modelId: 'm', taskId: TASK, executionId: 'exec-0000-0001' };
  await appendLaunchRecord(home, root, rec, { now: () => at });
  await appendOutcomeRecord(home, root, { ...rec, status: 'completed' }, { now: () => at + 500 });
  const strategy = { status: 'active', approvedAt: '2026-10-22T10:00:00Z', profileFingerprint: 'fp', projectTeam: [
    { role: 'Builder', model: sonnet, assignmentSource: 'recommended' }, { role: 'Reviewer', model: sol, assignmentSource: 'recommended' }] };
  // S121: this contract carries an effective activation, so the service negotiates V1 and the core needs the same stored team and routing inputs the route reads.
  // The shared scorer derives Reviewer independence from the stored team, so the core's copy seats the Reviewer only (as the T1 world does).
  await writeProjectStrategy(home, root, { ...strategy, projectTeam: [{ role: 'Reviewer', model: sol, assignmentSource: 'recommended' }] });
  // Access policy: an absent Claude entry is no evidence, so the sandbox carries allowed entries written by the store's own writer.
  const access = await seedClaudeAccess(home, [haiku.modelId, sonnet.modelId]);
  const cachePath = routingInputCachePath(home, root);
  await mkdir(dirname(cachePath), { recursive: true });
  await writeFile(cachePath, JSON.stringify({ schema: ROUTING_INPUT_CACHE_SCHEMA, generatedAt: Date.now(), approvedAt: strategy.approvedAt, models: [sol, haiku, sonnet],
    roles: { Reviewer: { pool: [sol, sonnet] } }, eligibility: { codex: { ok: codexOk }, claude: { ok: true } }, modelEntitlement: access, providerCapacity: {} }));
  const launches = [];
  const service = createConversationService({ homeDir: home, resolveRoot: async () => root, readProjectStrategy: async () => strategy, listRunRecords: async () => [],
    readUsageSamples: async () => [], now: () => Date.now(), teamProviders: ['codex', 'claude'],
    ...(routeDeps ? { routeDeps } : {}), readPlan: async () => ({ taskId: TASK, state: 'approved', planMarkdown: '# plan' }), verifyExecution: async () => ({ taskId: TASK, state: 'approved', planMarkdown: '# plan' }),
    launchRun: async args => { launches.push(args); return { runId: args.runId }; },
    // The service launches through deps.startRun: this is the counter that proves zero invocations.
    startRun: async args => { launches.push(args); return { runId: args.runId, metadata: {}, completion: null }; } });
  service.snapshot = async () => ({ modelIntelligence: { scoredAll: [sol, haiku, sonnet], eligibility: { codex: { ok: codexOk, reason: 'temporarily unavailable' }, claude: { ok: true } }, providerCapacity: {}, modelEntitlement: access } });
  return { service, root, launches };
}

test('F1 preview and execution never route a Reviewer to a provider that wrote the linked task', async t => {
  const w = await world(t);
  const preview = await w.service.planExecution({ cwd: w.root, taskId: TASK, role: 'Reviewer' });
  assert.equal(preview.decision, 'WAIT_FOR_INDEPENDENT_REVIEW');
  assert.equal(preview.provider, null);
  assert.equal(preview.confirmationTarget, null);
  await assert.rejects(w.service.executePlan({ cwd: w.root, taskId: TASK, role: 'Reviewer',
    confirmationTarget: { role: 'Reviewer', selection: 'assigned', strategyFingerprint: 'fp', candidateKey: null } }));
  assert.equal(w.launches.length, 0, 'nothing launched');
});

test('F1 a valid non-conflicting candidate is still routed for the linked task, and the recheck matches the preview', async t => {
  const w = await world(t, { writer: 'codex' });
  const preview = await w.service.planExecution({ cwd: w.root, taskId: TASK, role: 'Reviewer' });
  assert.equal(preview.decision, 'ROUTED');
  assert.equal(preview.provider, 'claude');
});

test('F1 inactive: the preview is identical for a linked and an unlinked task id', async t => {
  const w = await world(t, { contract: null });
  const linked = await w.service.planExecution({ cwd: w.root, taskId: TASK, role: 'Reviewer' });
  const other = await w.service.routeProjectExecution('Reviewer', w.root);
  assert.equal(linked.decision, other.decision);
  assert.equal(linked.provider, other.provider);
  assert.equal(linked.why, other.why);
  assert.notEqual(linked.decision, 'ROUTED', 'legacy: the Reviewer stays bound to the unavailable provider');
  assert.equal(linked.decision, 'WAIT_FOR_PROJECT_TEAM');
});

test('S122 an EIO reading the task authorship never reaches startRun for a linked Reviewer', async t => {
  const eio = async () => { throw Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO', errno: -5, syscall: 'read' }); };
  const w = await world(t, { writer: 'codex', routeDeps: { launchReaders: { readAuthorship: eio } } });
  const preview = await w.service.planExecution({ cwd: w.root, taskId: TASK, role: 'Reviewer' });
  assert.equal(preview.provider, null, 'the preview selects nothing');
  assert.equal(preview.confirmationTarget, null);
  await assert.rejects(w.service.executePlan({ cwd: w.root, taskId: TASK, role: 'Reviewer',
    confirmationTarget: { role: 'Reviewer', selection: 'assigned', strategyFingerprint: 'fp', candidateKey: null } }));
  assert.equal(w.launches.length, 0, 'zero startRun invocations');
});
