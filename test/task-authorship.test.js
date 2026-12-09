import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, realpath, rm, appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendLaunchRecord, appendOutcomeRecord, launchLedgerPath } from '../src/global/team/launch-ledger.js';
import { appendRoutingTrace, routingTracePath } from '../src/global/team/routing-trace.js';
import { readTaskAuthorship, WRITING_ROLES } from '../src/global/team/task-authorship.js';

const DAY = 86400000;
const EXEC = n => `exec-0000-${String(n).padStart(4, '0')}`;

async function fixture({ createdAt = new Date(Date.now() - 60000).toISOString(), taskId = 'task-1' } = {}) {
  const base = await mkdtemp(join(tmpdir(), 'kairo-authorship-'));
  const root = join(base, 'project'), home = join(base, 'home');
  await mkdir(root, { recursive: true }); await mkdir(home, { recursive: true });
  const canonical = await realpath(root);
  const dir = join(canonical, '.ai', 'tasks', taskId);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'task.md'), '# Task\n\nTask\n');
  await writeFile(join(dir, 'status.json'), JSON.stringify({ schema: 'kairo.architect-task/v1', taskId, projectRoot: canonical,
    baseHead: 'a'.repeat(40), state: 'draft', createdAt,
    artifacts: { task: `.ai/tasks/${taskId}/task.md`, plan: `.ai/tasks/${taskId}/plan.md` } }));
  const launch = (extra = {}) => appendLaunchRecord(home, canonical, { role: 'Builder', agent: 'Builder', adapterId: 'codex', modelId: 'm', taskId, ...extra });
  const trace = (extra = {}) => appendRoutingTrace(home, canonical, { role: 'Builder', agent: 'Builder', source: 'hook', routingDecision: { kind: 'valid' },
    effectiveLaunch: { provider: 'codex', model: 'm' }, taskId, ...extra });
  return { base, root: canonical, home, taskId, launch, trace, read: (id = taskId, deps) => readTaskAuthorship(home, canonical, id, deps),
    cleanup: () => rm(base, { recursive: true, force: true }) };
}
const withFixture = (options, body) => async () => { const f = await fixture(options); try { await body(f); } finally { await f.cleanup(); } };

test('exposes the writing-role constant', () => {
  assert.deepEqual([...WRITING_ROLES].sort(), ['DevOps', 'Documenter', 'Test Designer']);
});

test('a linked Codex launch present only in the trace excludes codex', withFixture({}, async f => {
  await f.trace({ executionId: EXEC(1) });
  const result = await f.read();
  assert.equal(result.taskId, 'task-1');
  assert.equal(result.taskIdStatus, 'linked');
  assert.equal(result.writers.length, 1);
  const [writer] = result.writers;
  assert.equal(writer.provider, 'codex'); assert.equal(writer.executionId, EXEC(1));
  assert.deepEqual(writer.source, ['trace']); assert.equal(writer.level, 'DECLARED');
  assert.equal(writer.observedEvidence, false); assert.ok(Number.isFinite(Date.parse(writer.at)));
  assert.deepEqual(result.excludedProviders, ['codex']);
  assert.equal(result.unknownProviderWriters, 0);
  assert.equal(result.coverage, 'window');
  assert.equal(result.anomaliesInInterval, 0); assert.equal(result.unlinkedInInterval, 0);
}));

test('a linked task with no rows gives empty writers and coverage window', withFixture({}, async f => {
  assert.deepEqual(await f.read(), { taskId: 'task-1', taskIdStatus: 'linked', writers: [], unknownProviderWriters: 0,
    excludedProviders: [], coverage: 'window', anomaliesInInterval: 0, unlinkedInInterval: 0, relatedAnomalies: [], unattributedWrites: [] });
}));

test('a task older than 8 days reports truncated', withFixture({ createdAt: new Date(Date.now() - 9 * DAY).toISOString() }, async f => {
  assert.equal((await f.read()).coverage, 'truncated');
}));

test('a task with a missing createdAt reports truncated', withFixture({ createdAt: 'nope' }, async f => {
  assert.equal((await f.read()).coverage, 'truncated');
}));

test('an UNLINKED write is never attributed and raises unlinkedInInterval', withFixture({}, async f => {
  await f.launch({ taskId: undefined, executionId: EXEC(2) });
  await f.trace({ taskId: undefined, executionId: EXEC(2) });
  const result = await f.read();
  assert.deepEqual(result.writers, []); assert.deepEqual(result.excludedProviders, []);
  assert.equal(result.unlinkedInInterval, 1); assert.equal(result.anomaliesInInterval, 0);
}));

test('invalid markers raise anomaliesInInterval without attribution', withFixture({}, async f => {
  await f.launch({ taskId: 'bad id', executionId: EXEC(3) });
  await f.launch({ taskId: 'task-missing', executionId: EXEC(4) });
  const result = await f.read();
  assert.equal(result.anomaliesInInterval, 2); assert.deepEqual(result.writers, []);
}));

test('both providers yield both in excludedProviders', withFixture({}, async f => {
  await f.launch({ adapterId: 'codex', executionId: EXEC(5) });
  await f.launch({ adapterId: 'claude', executionId: EXEC(6) });
  const result = await f.read();
  assert.deepEqual(result.excludedProviders, ['claude', 'codex']); assert.equal(result.writers.length, 2);
}));

test('a denied trace row creates no writer', withFixture({}, async f => {
  await f.trace({ executionId: EXEC(7), routingDecision: { kind: 'denied' } });
  const result = await f.read();
  assert.deepEqual(result.writers, []); assert.deepEqual(result.excludedProviders, []);
}));

test('an Explorer row creates no writer and an unresolved agent does', withFixture({}, async f => {
  await f.launch({ role: 'Explorer', agent: 'Explorer', executionId: EXEC(8) });
  assert.deepEqual((await f.read()).writers, []);
  await f.launch({ role: 'task', agent: 'mystery-agent', adapterId: 'claude', executionId: EXEC(9) });
  const result = await f.read();
  assert.equal(result.writers.length, 1); assert.equal(result.writers[0].provider, 'claude');
}));

test('a Reviewer row creates no writer and a Documenter row does', withFixture({}, async f => {
  await f.launch({ role: 'Reviewer', agent: 'Reviewer', executionId: EXEC(10) });
  assert.deepEqual((await f.read()).writers, []);
  await f.launch({ role: 'Documenter', agent: 'Documenter', executionId: EXEC(11) });
  assert.equal((await f.read()).writers.length, 1);
}));

test('ledger and trace with the same executionId give one writer entry with both sources', withFixture({}, async f => {
  await f.launch({ executionId: EXEC(12) });
  await f.trace({ executionId: EXEC(12) });
  const result = await f.read();
  assert.equal(result.writers.length, 1); assert.deepEqual(result.writers[0].source, ['ledger', 'trace']);
  assert.equal(result.unlinkedInInterval, 0);
}));

test('a linked launch with no readable provider counts as unknownProviderWriters', withFixture({}, async f => {
  await f.trace({ executionId: EXEC(13), effectiveLaunch: { provider: null, model: null } });
  const result = await f.read();
  assert.equal(result.unknownProviderWriters, 1); assert.deepEqual(result.writers, []); assert.deepEqual(result.excludedProviders, []);
}));

test('an observation row sets observedEvidence and creates no writer', withFixture({}, async f => {
  await f.trace({ source: 'observation', executionId: EXEC(14) });
  assert.deepEqual((await f.read()).writers, []);
  await f.launch({ executionId: EXEC(14) });
  const [writer] = (await f.read()).writers;
  assert.equal(writer.observedEvidence, true); assert.equal(writer.level, 'DECLARED');
}));

test('providerEvidence is ignored', withFixture({}, async f => {
  await f.trace({ executionId: EXEC(15) });
  const before = await f.read();
  const path = routingTracePath(f.home, f.root);
  const row = JSON.parse((await readFile(path, 'utf8')).trim());
  row.providerEvidence = { provider: 'claude', status: 'verified', providerVerified: true };
  await writeFile(path, JSON.stringify(row) + '\n');
  assert.deepEqual(await f.read(), before);
}));

test('an unparseable line gives unreadable and does not throw', withFixture({}, async f => {
  await f.launch({ executionId: EXEC(16) });
  await appendFile(launchLedgerPath(f.home, f.root), '{not json\n');
  const result = await f.read();
  assert.equal(result.coverage, 'unreadable'); assert.equal(result.taskIdStatus, 'linked');
  assert.equal(result.writers.length, 1);
}));

test('a source failing with a non-ENOENT error is unreadable', withFixture({}, async f => {
  await mkdir(routingTracePath(f.home, f.root), { recursive: true });
  assert.equal((await f.read()).coverage, 'unreadable');
}));

test('a not_found task gives empty writers and unreadable', withFixture({}, async f => {
  await f.launch({ executionId: EXEC(17) });
  assert.deepEqual(await f.read('task-nope'), { taskId: 'task-nope', taskIdStatus: 'not_found', writers: [], unknownProviderWriters: 0,
    excludedProviders: [], coverage: 'unreadable', anomaliesInInterval: 0, unlinkedInInterval: 0, relatedAnomalies: [], unattributedWrites: [] });
}));

test('invalid and unreadable task lookups never throw', withFixture({}, async f => {
  assert.equal((await f.read('../bad')).taskIdStatus, 'invalid');
  const result = await f.read('task-1', { readTaskRecord: async () => { throw new Error('boom'); } });
  assert.equal(result.taskIdStatus, 'unreadable'); assert.equal(result.coverage, 'unreadable'); assert.deepEqual(result.writers, []);
}));

test('reading leaves ledger and trace bytes unchanged and creates no lock directory', withFixture({}, async f => {
  await f.launch({ executionId: EXEC(18) });
  await f.trace({ executionId: EXEC(18) });
  const paths = [launchLedgerPath(f.home, f.root), routingTracePath(f.home, f.root)];
  const before = await Promise.all(paths.map(path => readFile(path)));
  const dirs = await readdir(join(paths[0], '..'));
  await f.read();
  assert.deepEqual(await Promise.all(paths.map(path => readFile(path))), before);
  assert.deepEqual(await readdir(join(paths[0], '..')), dirs);
  assert.ok(!dirs.some(name => name.endsWith('.lock')));
}));

const execRow = (f, extra = {}) => f.trace({ source: 'exec', role: undefined, agent: 'kairo-codex', ...extra });

test('a Reviewer hook row and a role-less exec row with the same executionId give no writer', withFixture({}, async f => {
  await f.trace({ role: 'Reviewer', agent: 'Reviewer', executionId: EXEC(20) });
  await execRow(f, { executionId: EXEC(20) });
  const result = await f.read();
  assert.deepEqual(result.writers, []); assert.deepEqual(result.excludedProviders, []);
}));

test('a Builder hook row and a role-less exec row with the same executionId give one writer', withFixture({}, async f => {
  await f.trace({ role: 'Builder', agent: 'Builder', executionId: EXEC(21) });
  await execRow(f, { executionId: EXEC(21) });
  const result = await f.read();
  assert.equal(result.writers.length, 1); assert.equal(result.writers[0].provider, 'codex');
  assert.deepEqual(result.writers[0].source, ['trace']); assert.deepEqual(result.excludedProviders, ['codex']);
}));

test('an exec retry row inherits the role of its parent execution', withFixture({}, async f => {
  await f.trace({ role: 'Reviewer', agent: 'Reviewer', executionId: EXEC(22) });
  await execRow(f, { executionId: EXEC(23), parentExecutionId: EXEC(22) });
  const result = await f.read();
  assert.deepEqual(result.writers, []); assert.deepEqual(result.excludedProviders, []);
}));

test('a role-less exec row with no correlated row still counts as writing', withFixture({}, async f => {
  await execRow(f, { executionId: EXEC(24) });
  assert.deepEqual((await f.read()).excludedProviders, ['codex']);
}));

test('a writing role on any correlated row wins over a non-writing one', withFixture({}, async f => {
  await f.trace({ role: 'Reviewer', agent: 'Reviewer', executionId: EXEC(25) });
  await f.launch({ role: 'Builder', agent: 'Builder', executionId: EXEC(25) });
  await execRow(f, { executionId: EXEC(25) });
  assert.deepEqual((await f.read()).excludedProviders, ['codex']);
}));

// Slice B: related anomalies (R1 execution link, R2 claimed task), provider exclusion that can only deny, and unattributed writes.
async function secondTask(f, id) {
  const dir = join(f.root, '.ai', 'tasks', id);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'task.md'), '# Task\n\nTask\n');
  await writeFile(join(dir, 'status.json'), JSON.stringify({ schema: 'kairo.architect-task/v1', taskId: id, projectRoot: f.root,
    baseHead: 'a'.repeat(40), state: 'draft', createdAt: new Date(Date.now() - 60000).toISOString(),
    artifacts: { task: `.ai/tasks/${id}/task.md`, plan: `.ai/tasks/${id}/plan.md` } }));
}

test('R1: an anomalous row sharing an execution with a linked launch is related and its writing provider is excluded', withFixture({}, async f => {
  await f.launch({ executionId: EXEC(30) });
  await f.trace({ executionId: EXEC(30), taskId: 'ghost-task', effectiveLaunch: { provider: 'claude', model: 'm' } });
  const result = await f.read();
  assert.equal(result.relatedAnomalies.length, 1);
  assert.deepEqual([result.relatedAnomalies[0].relation, result.relatedAnomalies[0].executionId, result.relatedAnomalies[0].taskIdStatus, result.relatedAnomalies[0].provider, result.relatedAnomalies[0].writing],
    ['R1', EXEC(30), 'not_found', 'claude', true]);
  assert.deepEqual(result.excludedProviders, ['claude', 'codex']);
  assert.equal(result.writers.length, 1);
}));

test('R1: an unlinked retry whose parent execution is linked to the task is related', withFixture({}, async f => {
  await f.launch({ executionId: EXEC(31) });
  await execRow(f, { executionId: EXEC(32), parentExecutionId: EXEC(31), taskId: undefined, role: 'Builder', effectiveLaunch: { provider: 'claude', model: 'm' } });
  const result = await f.read();
  assert.deepEqual(result.relatedAnomalies.map(row => [row.relation, row.executionId, row.taskIdStatus]), [['R1', EXEC(32), 'absent']]);
  assert.deepEqual(result.excludedProviders, ['claude', 'codex']);
}));

test('R2: a row that claimed this task before it existed is related', withFixture({}, async f => {
  await f.launch({ taskId: 'task-2', executionId: EXEC(33), adapterId: 'claude' });
  await secondTask(f, 'task-2');
  const result = await f.read('task-2');
  assert.deepEqual(result.relatedAnomalies.map(row => [row.relation, row.executionId, row.taskIdStatus, row.provider]), [['R2', EXEC(33), 'not_found', 'claude']]);
  assert.deepEqual(result.excludedProviders, ['claude']);
}));

test('a related anomaly from a non-writing role is reported but excludes no provider', withFixture({}, async f => {
  await f.launch({ executionId: EXEC(34) });
  await f.launch({ role: 'Reviewer', agent: 'Reviewer', adapterId: 'claude', taskId: 'ghost-task', executionId: EXEC(34) });
  const result = await f.read();
  assert.equal(result.relatedAnomalies.length, 1); assert.equal(result.relatedAnomalies[0].writing, false);
  assert.deepEqual(result.excludedProviders, ['codex']);
}));

test('an unrelated anomaly is counted in the interval only and never related to another task', withFixture({}, async f => {
  await f.launch({ executionId: EXEC(35) });
  await f.launch({ taskId: 'ghost-task', executionId: EXEC(36), adapterId: 'claude' });
  await f.launch({ taskId: 'bad id', executionId: EXEC(37), adapterId: 'claude' });
  const result = await f.read();
  assert.equal(result.anomaliesInInterval, 2);
  assert.deepEqual(result.relatedAnomalies, []);
  assert.deepEqual(result.excludedProviders, ['codex']);
}));

test('unrelated writing launches are exposed with their interval for overlap checks and attribute nothing', withFixture({}, async f => {
  await f.launch({ taskId: undefined, executionId: EXEC(38), adapterId: 'claude' });
  await f.launch({ taskId: undefined, role: 'Reviewer', agent: 'Reviewer', executionId: EXEC(39) });
  await appendOutcomeRecord(f.home, f.root, { role: 'Builder', agent: 'Builder', adapterId: 'claude', modelId: 'm', status: 'completed', executionId: EXEC(38) });
  const result = await f.read();
  assert.deepEqual(result.writers, []);
  assert.equal(result.unattributedWrites.length, 1);
  const [write] = result.unattributedWrites;
  assert.deepEqual([write.executionId, write.kind, write.provider], [EXEC(38), 'UNLINKED', 'claude']);
  assert.ok(Number.isFinite(Date.parse(write.at)) && Number.isFinite(Date.parse(write.endedAt)));
}));

test('a writer carries endedAt from its outcome row and null while it has none', withFixture({}, async f => {
  await f.launch({ executionId: EXEC(40) });
  await f.launch({ executionId: EXEC(41), adapterId: 'claude' });
  await appendOutcomeRecord(f.home, f.root, { role: 'Builder', agent: 'Builder', adapterId: 'codex', modelId: 'm', status: 'failed', taskId: f.taskId, executionId: EXEC(40) });
  const byExec = Object.fromEntries((await f.read()).writers.map(writer => [writer.executionId, writer]));
  assert.ok(Number.isFinite(Date.parse(byExec[EXEC(40)].endedAt))); assert.equal(byExec[EXEC(41)].endedAt, null);
}));

// Correction batch: conflicting providers for one related execution are all excluded (deny only).
test('R2: a not_found ledger launch as Codex and a Claude trace row for the same execution exclude both providers', withFixture({}, async f => {
  await f.launch({ taskId: 'task-2', executionId: EXEC(50), adapterId: 'codex' });
  await f.trace({ taskId: 'task-2', executionId: EXEC(50), effectiveLaunch: { provider: 'claude', model: 'm' } });
  await secondTask(f, 'task-2');
  const result = await f.read('task-2');
  assert.equal(result.relatedAnomalies.length, 1);
  assert.deepEqual([...result.relatedAnomalies[0].providers].sort(), ['claude', 'codex']);
  assert.deepEqual(result.excludedProviders, ['claude', 'codex']);
}));

test('R1: conflicting providers across anomalous ledger and trace rows of a linked execution are all excluded', withFixture({}, async f => {
  await f.trace({ executionId: EXEC(51) });
  await f.launch({ taskId: 'ghost-task', executionId: EXEC(51), adapterId: 'codex' });
  await f.trace({ taskId: 'ghost-task', executionId: EXEC(51), effectiveLaunch: { provider: 'claude', model: 'm' } });
  const result = await f.read();
  assert.deepEqual(result.relatedAnomalies.map(row => row.relation), ['R1']);
  assert.deepEqual(result.excludedProviders, ['claude', 'codex']);
}));

// S97: a bypass-eligible (gentle-owned) name never counts as a Reviewer; a linked launch under such a name is a writer.
test('a linked gentle-owned launch counts as a writer by role and by agent', withFixture({}, async f => {
  await f.launch({ role: 'review-resilience', agent: 'review-resilience', adapterId: 'claude', executionId: EXEC(52) });
  await f.launch({ role: 'task', agent: 'review-risk', adapterId: 'codex', executionId: EXEC(53) });
  const result = await f.read();
  assert.deepEqual(result.writers.map(writer => writer.provider).sort(), ['claude', 'codex']);
  assert.deepEqual(result.excludedProviders, ['claude', 'codex']);
}));
