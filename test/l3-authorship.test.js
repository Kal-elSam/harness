// 03A launch 3, unit 1: per-change authorship from the ledger (provider, requested model, effort, execution). A requested model is
// never recorded as served; a client-reported model is never a served model; requested_echo never confirms an identity.
// Fixture tests: they do not prove the operational guarantees of MA59 and MA60 (those branches stay open).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendLaunchRecord, appendOutcomeRecord, authorFacts } from '../src/global/team/launch-ledger.js';
import { appendRoutingTrace } from '../src/global/team/routing-trace.js';
import { readTaskAuthorship, effectiveAuthors, authorshipGaps } from '../src/global/team/task-authorship.js';
import { servedIdentityOf, CONFIRMING_SERVED_SOURCES } from '../src/global/team/model-identity.js';

const EXEC = n => `exec-0000-${String(n).padStart(4, '0')}`;

async function fixture({ taskId = 'task-1' } = {}) {
  const base = await mkdtemp(join(tmpdir(), 'kairo-l3-authorship-'));
  const root = join(base, 'project'), home = join(base, 'home');
  await mkdir(root, { recursive: true }); await mkdir(home, { recursive: true });
  const canonical = await realpath(root);
  const dir = join(canonical, '.ai', 'tasks', taskId);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'task.md'), '# Task\n\nTask\n');
  await writeFile(join(dir, 'status.json'), JSON.stringify({ schema: 'kairo.architect-task/v1', taskId, projectRoot: canonical,
    baseHead: 'a'.repeat(40), state: 'draft', createdAt: new Date(Date.now() - 60000).toISOString(),
    artifacts: { task: `.ai/tasks/${taskId}/task.md`, plan: `.ai/tasks/${taskId}/plan.md` } }));
  const launch = (extra = {}) => appendLaunchRecord(home, canonical, { role: 'Builder', agent: 'Builder', adapterId: 'codex', modelId: 'm', taskId, ...extra });
  const outcome = (extra = {}) => appendOutcomeRecord(home, canonical, { role: 'Builder', agent: 'Builder', adapterId: 'codex', modelId: 'm', taskId, status: 'completed', ...extra });
  const trace = (extra = {}) => appendRoutingTrace(home, canonical, { role: 'Builder', agent: 'Builder', source: 'hook', routingDecision: { kind: 'valid' },
    effectiveLaunch: { provider: 'codex', model: 'm' }, taskId, ...extra });
  return { base, launch, outcome, trace, read: () => readTaskAuthorship(home, canonical, taskId), cleanup: () => rm(base, { recursive: true, force: true }) };
}
const withFixture = body => async () => { const f = await fixture(); try { await body(f); } finally { await f.cleanup(); } };

test('a writer carries provider, requested model, effort and execution from the ledger launch row', withFixture(async f => {
  await f.launch({ modelId: 'gpt-x', effort: 'high', executionId: EXEC(1) });
  const [writer] = (await f.read()).writers;
  assert.equal(writer.provider, 'codex');
  assert.equal(writer.requestedModelId, 'gpt-x');
  assert.equal(writer.effort, 'high');
  assert.equal(writer.executionId, EXEC(1));
  assert.deepEqual(writer.source, ['ledger']);
  assert.equal(writer.servedModelId, null, 'a requested model is never recorded as served');
  assert.equal(writer.reportedModelId, null);
  assert.equal(writer.servedIdentity, 'unconfirmed');
}));

test('a client-reported model is recorded as reported and never as served', withFixture(async f => {
  await f.launch({ modelId: 'gpt-x', executionId: EXEC(1), requestedModelId: 'gpt-x', identityStatus: 'matched', observedModelId: 'gpt-x' });
  const [writer] = (await f.read()).writers;
  assert.equal(writer.reportedModelId, 'gpt-x');
  assert.equal(writer.servedModelId, null);
  assert.equal(writer.servedIdentity, 'unconfirmed');
}));

test('requested_echo never equals a confirmed served identity', withFixture(async f => {
  await f.launch({ modelId: 'gpt-x', executionId: EXEC(1), requestedModelId: 'gpt-x', identityStatus: 'matched', observedModelId: 'gpt-x', observedSource: 'requested_echo' });
  const [writer] = (await f.read()).writers;
  assert.equal(writer.servedModelId, null);
  assert.equal(writer.servedIdentity, 'unconfirmed');
  assert.equal(CONFIRMING_SERVED_SOURCES.includes('requested_echo'), false);
}));

test('a served model is recorded only with a confirming source, taken from the outcome of the same execution', withFixture(async f => {
  await f.launch({ modelId: 'gpt-x', executionId: EXEC(1) });
  await f.outcome({ executionId: EXEC(1), requestedModelId: 'gpt-x', identityStatus: 'mismatch', observedModelId: 'gpt-y', observedSource: 'provider_output' });
  const [writer] = (await f.read()).writers;
  assert.equal(writer.requestedModelId, 'gpt-x');
  assert.equal(writer.servedModelId, 'gpt-y');
  assert.equal(writer.servedIdentity, 'confirmed');
}));

test('an outcome of another execution never changes the authorship of this one', withFixture(async f => {
  await f.launch({ modelId: 'gpt-x', executionId: EXEC(1) });
  await f.outcome({ executionId: EXEC(2), requestedModelId: 'gpt-x', identityStatus: 'matched', observedModelId: 'gpt-x', observedSource: 'provider_output' });
  const [writer] = (await f.read()).writers;
  assert.equal(writer.servedModelId, null);
}));

test('a trace-only writer carries the requested model and no served model', withFixture(async f => {
  await f.trace({ executionId: EXEC(1), effectiveLaunch: { provider: 'codex', model: 'gpt-t' } });
  const [writer] = (await f.read()).writers;
  assert.equal(writer.requestedModelId, 'gpt-t');
  assert.equal(writer.servedModelId, null);
  assert.deepEqual(writer.source, ['trace']);
}));

test('servedIdentityOf and authorFacts read only confirming sources', () => {
  assert.deepEqual(servedIdentityOf({ observedModelId: 'x' }), { servedModelId: null, servedIdentity: 'unconfirmed' });
  assert.deepEqual(servedIdentityOf({ observedModelId: 'x', observedSource: 'bridge_receipt' }), { servedModelId: 'x', servedIdentity: 'confirmed' });
  assert.deepEqual(servedIdentityOf({ observedModelId: 'x', observedSource: 'requested_echo' }), { servedModelId: null, servedIdentity: 'unconfirmed' });
  assert.deepEqual(servedIdentityOf(null), { servedModelId: null, servedIdentity: 'unconfirmed' });
  const facts = authorFacts({ source: 'launch', executionId: 'e', adapterId: 'codex', modelId: 'm', requestedModelId: 'm', effort: 'low' }, []);
  assert.deepEqual(facts, { provider: 'codex', requestedModelId: 'm', effort: 'low', reportedModelId: null, servedModelId: null, servedIdentity: 'unconfirmed' });
});

test('effectiveAuthors lists every writer with its identities and reports no gap for a complete record', withFixture(async f => {
  await f.launch({ modelId: 'gpt-x', effort: 'high', executionId: EXEC(1) });
  await f.launch({ adapterId: 'claude', modelId: 'claude-sonnet-5-5', executionId: EXEC(2) });
  const result = effectiveAuthors(await f.read());
  assert.equal(result.complete, true);
  assert.deepEqual(result.gaps, []);
  assert.deepEqual(result.authors.map(a => [a.provider, a.requestedModelId, a.executionId]).sort(), [['claude', 'claude-sonnet-5-5', EXEC(2)], ['codex', 'gpt-x', EXEC(1)]]);
}));

test('effectiveAuthors and authorshipGaps report every reason the authorship is incomplete', () => {
  const base = { taskIdStatus: 'linked', writers: [], unknownProviderWriters: 0, excludedProviders: [], coverage: 'window', relatedAnomalies: [] };
  assert.deepEqual(authorshipGaps(base), ['no_writers']);
  assert.deepEqual(authorshipGaps({ ...base, writers: [{ provider: 'codex' }], unknownProviderWriters: 1, coverage: 'persistence_loss', relatedAnomalies: [{}] }),
    ['unknown_provider_writer', 'coverage_persistence_loss', 'related_anomaly']);
  assert.deepEqual(authorshipGaps({ ...base, taskIdStatus: 'not_found' }), ['task_not_linked']);
  const incomplete = effectiveAuthors({ ...base, writers: [{ provider: 'codex', requestedModelId: 'm' }], unknownProviderWriters: 2 });
  assert.equal(incomplete.complete, false);
  assert.deepEqual(incomplete.gaps, ['unknown_provider_writer']);
  assert.equal(effectiveAuthors(null).complete, false);
});

test('a related writing anomaly joins the effective authors by provider only', () => {
  const result = effectiveAuthors({ taskIdStatus: 'linked', writers: [{ provider: 'codex', requestedModelId: 'm', executionId: 'e1' }], unknownProviderWriters: 0, coverage: 'window',
    relatedAnomalies: [{ writing: true, providers: ['claude'], executionId: 'e2' }, { writing: false, providers: ['gemini'], executionId: 'e3' }] });
  assert.deepEqual(result.authors.map(a => a.provider).sort(), ['claude', 'codex']);
  assert.equal(result.authors.find(a => a.provider === 'claude').requestedModelId, null);
  assert.deepEqual(result.gaps, ['related_anomaly']);
});

test('previous behavior holds: legacy writer fields, exclusions and coverage are unchanged', withFixture(async f => {
  await f.launch({ executionId: EXEC(1) });
  const result = await f.read();
  const [writer] = result.writers;
  assert.equal(writer.level, 'DECLARED');
  assert.equal(writer.observedEvidence, false);
  assert.ok(Number.isFinite(Date.parse(writer.at)));
  assert.deepEqual(result.excludedProviders, ['codex']);
  assert.equal(result.coverage, 'window');
  assert.equal(result.unknownProviderWriters, 0);
}));
