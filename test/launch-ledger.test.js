// MA30-A: the ledger rows of a launch through the acknowledged manual seat carry two additive markers written by the core. Every other row
// keeps the exact shape it had, and an old ledger file stays readable.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendLaunchRecord, appendOutcomeRecord, readOutcomeRecords, launchLedgerPath, isOperationalLedgerRow } from '../src/global/team/launch-ledger.js';

const EXEC = '11111111-1111-4111-8111-111111111111';
const NOW = Date.parse('2026-11-11T12:00:00.000Z');
async function world(t) {
  const root = await mkdtemp(join(tmpdir(), 'kairo-ledger-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'home'), project = join(root, 'project');
  await mkdir(project, { recursive: true });
  return { home, project };
}
const rows = async (w) => (await readFile(launchLedgerPath(w.home, w.project), 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line));
const base = { role: 'Reviewer', agent: 'team-reviewer-codex', adapterId: 'codex', modelId: 'sol', executionId: EXEC };

test('a launch and its outcome without markers keep exactly the row shape they always had, for every launch class', async t => {
  for (const launchClass of [undefined, 'evidence', 'operational', 'continuity']) {
    const w = await world(t);
    await appendLaunchRecord(w.home, w.project, { ...base, ...(launchClass ? { launchClass } : {}) }, { now: () => NOW });
    await appendOutcomeRecord(w.home, w.project, { ...base, status: 'completed' }, { now: () => NOW });
    const [launch, outcome] = await rows(w);
    assert.deepEqual(Object.keys(launch), ['at', 'role', 'agent', 'adapterId', 'modelId', 'source', 'taskId', 'taskIdStatus', 'executionId', ...(launchClass ? ['launchClass'] : [])], String(launchClass));
    assert.deepEqual(Object.keys(outcome), ['at', 'role', 'agent', 'adapterId', 'modelId', 'source', 'taskId', 'taskIdStatus', 'executionId', 'status'], String(launchClass));
    assert.equal('override' in launch || 'capabilityUsed' in launch, false, String(launchClass));
    assert.equal('override' in outcome || 'capabilityUsed' in outcome, false, String(launchClass));
  }
});

test('the markers are written only for override true together with capabilityUsed unverified, on the launch row and inherited by its outcome rows', async t => {
  const w = await world(t);
  await appendLaunchRecord(w.home, w.project, { ...base, launchClass: 'operational', override: true, capabilityUsed: 'unverified' }, { now: () => NOW });
  await appendOutcomeRecord(w.home, w.project, { ...base, status: 'completed' }, { now: () => NOW });
  const [launch, outcome] = await rows(w);
  assert.deepEqual([launch.override, launch.capabilityUsed, outcome.override, outcome.capabilityUsed], [true, 'unverified', true, 'unverified']);
  assert.equal(isOperationalLedgerRow(launch), true);
  for (const forged of [{ override: true }, { capabilityUsed: 'unverified' }, { override: 'true', capabilityUsed: 'unverified' }, { override: true, capabilityUsed: 'verified' }]) {
    const other = await world(t);
    await appendLaunchRecord(other.home, other.project, { ...base, ...forged }, { now: () => NOW });
    const [row] = await rows(other);
    assert.equal('override' in row || 'capabilityUsed' in row, false, JSON.stringify(forged));
  }
});

test('an outcome never takes markers from a launch of another execution, and an old ledger file stays readable next to new rows', async t => {
  const w = await world(t);
  const old = { at: new Date(NOW - 1000).toISOString(), role: 'Reviewer', agent: 'team-reviewer-codex', adapterId: 'codex', modelId: 'sol', source: 'launch', taskIdStatus: 'absent', taskId: null, executionId: EXEC };
  await mkdir(join(launchLedgerPath(w.home, w.project), '..'), { recursive: true });
  await writeFile(launchLedgerPath(w.home, w.project), JSON.stringify(old) + '\n');
  const other = '22222222-2222-4222-8222-222222222222';
  await appendLaunchRecord(w.home, w.project, { ...base, executionId: other, launchClass: 'operational', override: true, capabilityUsed: 'unverified' }, { now: () => NOW });
  await appendOutcomeRecord(w.home, w.project, { ...base, status: 'completed' }, { now: () => NOW });
  const all = await rows(w);
  assert.equal(all.length, 3);
  assert.deepEqual(all[0], old);
  assert.equal('override' in all[2], false, 'the outcome of the old, unmarked launch stays unmarked');
});

test('S23: an outcome keeps its consumption next to status and reason, and nothing else about the row changes', async t => {
  const w = await world(t);
  await appendLaunchRecord(w.home, w.project, base, { now: () => NOW });
  await appendOutcomeRecord(w.home, w.project, { ...base, status: 'failed', reason: 'timeout', consumption: { tokens: 123 } }, { now: () => NOW });
  const [, outcome] = await rows(w);
  assert.deepEqual(Object.keys(outcome), ['at', 'role', 'agent', 'adapterId', 'modelId', 'source', 'taskId', 'taskIdStatus', 'executionId', 'status', 'reason', 'consumption']);
  assert.deepEqual(outcome.consumption, { tokens: 123 });
  assert.deepEqual((await readOutcomeRecords(w.home, w.project))[0].consumption, { tokens: 123 });
});

test('S23: a missing or malformed consumption adds nothing, and an old record without it reads the same', async t => {
  const w = await world(t);
  await appendLaunchRecord(w.home, w.project, base, { now: () => NOW });
  for (const consumption of [undefined, null, 7, 'x', [1]]) {
    await appendOutcomeRecord(w.home, w.project, { ...base, status: 'completed', consumption }, { now: () => NOW });
  }
  assert.equal((await rows(w)).slice(1).some(row => 'consumption' in row), false);
  const before = await readOutcomeRecords(w.home, w.project);
  assert.ok(before.length >= 1 && before.every(row => !('consumption' in row)));
});

// T39 P1-B: durable, tear-tolerant appends, identity-checked lock breaking and the explicit exec lifecycle column.
import { spawn } from 'node:child_process';
import { utimes, stat as fsStat } from 'node:fs/promises';
import { rmSync, mkdirSync, writeFileSync } from 'node:fs';

test('a torn tail is closed by the next append: the new row stays readable and the torn line is ignored', async t => {
  const w = await world(t);
  await appendLaunchRecord(w.home, w.project, base, { now: () => NOW });
  const path = launchLedgerPath(w.home, w.project);
  await writeFile(path, (await readFile(path, 'utf8')) + '{"at":"2026-11-11T12:00:00.000Z","role":"Reviewer","agent":"team-rev');
  await appendOutcomeRecord(w.home, w.project, { ...base, status: 'completed' }, { now: () => NOW });
  const lines = (await readFile(path, 'utf8')).split('\n').filter(Boolean);
  assert.equal(lines.length, 3);
  assert.equal(JSON.parse(lines[2]).status, 'completed');
  const outcomes = await readOutcomeRecords(w.home, w.project);
  assert.deepEqual(outcomes.map(o => o.status), ['completed']);
});

test('a torn line alone never reads as an outcome or a success', async t => {
  const w = await world(t);
  const path = launchLedgerPath(w.home, w.project);
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, '{"at":"2026-11-11T12:00:00.000Z","source":"outcome","status":"comp');
  assert.deepEqual(await readOutcomeRecords(w.home, w.project), []);
});

test('the exec lifecycle column keeps only known facts, an explicit null confirmed model, and agrees with the status', async t => {
  const w = await world(t);
  const exec = { state: 'timed_out', reasonCode: 'timeout', provider: 'codex', requestedModel: 'sol', confirmedModel: undefined, exitCode: 143, signal: null, forced: true, durationMs: 12, secret: 'sk-x' };
  await appendOutcomeRecord(w.home, w.project, { ...base, status: 'failed', reason: 'late', exec }, { now: () => NOW });
  const [row] = await rows(w);
  assert.deepEqual(row.exec, { state: 'timed_out', reasonCode: 'timeout', provider: 'codex', requestedModel: 'sol', confirmedModel: null, exitCode: 143, signal: null, forced: true, durationMs: 12 });
  await assert.rejects(appendOutcomeRecord(w.home, w.project, { ...base, status: 'completed', exec }, { now: () => NOW }), /does not agree/);
  await assert.rejects(appendOutcomeRecord(w.home, w.project, { ...base, status: 'failed', exec: { state: 'completed' } }, { now: () => NOW }), /does not agree/);
  await assert.rejects(appendOutcomeRecord(w.home, w.project, { ...base, status: 'failed', exec: { state: 'bogus' } }, { now: () => NOW }), /Invalid exec state/);
  assert.equal((await rows(w)).length, 1, 'a rejected record writes nothing');
});

test('breaking a stale lock never destroys a fresh lock another process took in between', async t => {
  const w = await world(t);
  const path = launchLedgerPath(w.home, w.project), lock = path + '.lock';
  await mkdir(lock, { recursive: true });
  const old = new Date(Date.now() - 60000);
  await utimes(lock, old, old);
  const onStaleLock = async () => { // another process breaks the stale lock and takes a fresh one, then our break runs
    await rm(lock, { recursive: true, force: true }); await mkdir(lock); await writeFile(join(lock, 'owner'), 'foreign-owner');
  };
  await assert.rejects(appendLaunchRecord(w.home, w.project, base, { onStaleLock }), /busy/);
  assert.equal(await readFile(join(lock, 'owner'), 'utf8'), 'foreign-owner', 'the live lock survived');
});

test('release leaves a lock another process owns now', async t => {
  const w = await world(t);
  const lock = launchLedgerPath(w.home, w.project) + '.lock';
  await appendLaunchRecord(w.home, w.project, () => { // while this writer holds the lock, a foreign owner replaces it
    rmSync(lock, { recursive: true, force: true }); mkdirSync(lock); writeFileSync(join(lock, 'owner'), 'foreign-owner');
    return base;
  }, { now: () => NOW });
  assert.equal(await readFile(join(lock, 'owner'), 'utf8'), 'foreign-owner');
});

test('concurrent processes appending behind a stale lock lose nothing and duplicate nothing', async t => {
  const w = await world(t);
  const path = launchLedgerPath(w.home, w.project), lock = path + '.lock';
  await mkdir(lock, { recursive: true });
  const old = new Date(Date.now() - 60000);
  await utimes(lock, old, old);
  const worker = index => new Promise((resolve, reject) => {
    const code = `import { appendOutcomeRecord } from ${JSON.stringify(new URL('../src/global/team/launch-ledger.js', import.meta.url).href)};
for (let i = 0; i < 8; i++) await appendOutcomeRecord(${JSON.stringify(w.home)}, ${JSON.stringify(w.project)}, { role: 'Reviewer', agent: 'a', adapterId: 'codex', modelId: 'm', status: 'completed', executionId: 'w${index}-' + String(i).padStart(4, '0') + '-xxxxxxxx' });`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    child.stderr.on('data', c => { err += c; });
    child.once('exit', status => status === 0 ? resolve() : reject(new Error(err)));
  });
  await Promise.all([0, 1, 2, 3].map(worker));
  const lines = (await readFile(path, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line));
  assert.equal(lines.length, 32);
  assert.equal(new Set(lines.map(row => row.executionId)).size, 32);
  await assert.rejects(fsStat(lock), /ENOENT/);
});

test('exec session persists only from the closed set verified|unverified; an unknown value is dropped and legacy exec facts read the same', async t => {
  const w = await world(t);
  const exec = { state: 'completed', provider: 'codex', requestedModel: 'sol', exitCode: 0 };
  for (const session of ['verified', 'unverified', 'chatgpt', '', 7, null, undefined]) {
    await appendOutcomeRecord(w.home, w.project, { ...base, status: 'completed', exec: { ...exec, session } }, { now: () => NOW });
  }
  const sessions = (await rows(w)).map(row => row.exec.session);
  assert.deepEqual(sessions, ['verified', 'unverified', undefined, undefined, undefined, undefined, undefined]);
  const [legacyShape] = (await rows(w)).slice(2);
  assert.deepEqual(Object.keys(legacyShape.exec), ['state', 'provider', 'requestedModel', 'confirmedModel', 'exitCode', 'signal', 'forced', 'durationMs'], 'no session key unless proven');
});

test('effective-launch columns are written on a launch row only when declared with a fixed value, and an outcome never takes them', async t => {
  const w = await world(t);
  await appendLaunchRecord(w.home, w.project, { ...base, selectionMode: 'host_bootstrap_alias', recommendedModelId: 'claude-opus-4-7', reassignmentCode: 'pacing_downgrade' }, { now: () => NOW });
  await appendOutcomeRecord(w.home, w.project, { ...base, status: 'completed', selectionMode: 'explicit', reassignmentCode: 'pacing_downgrade' }, { now: () => NOW });
  const [launch, outcome] = await rows(w);
  assert.equal(launch.selectionMode, 'host_bootstrap_alias');
  assert.equal(launch.recommendedModelId, 'claude-opus-4-7');
  assert.equal(launch.reassignmentCode, 'pacing_downgrade');
  assert.equal('selectionMode' in outcome || 'reassignmentCode' in outcome || 'recommendedModelId' in outcome, false);
  assert.equal(launch.modelId, 'sol');
  const bad = await world(t);
  await appendLaunchRecord(bad.home, bad.project, { ...base, selectionMode: 'made_up', recommendedModelId: 'x'.repeat(300), reassignmentCode: 'made_up' }, { now: () => NOW });
  const [row] = await rows(bad);
  assert.equal('selectionMode' in row || 'reassignmentCode' in row, false);
  assert.ok(row.recommendedModelId.length <= 120);
});

test('record-launch accepts the declared effective-launch options and a launch without them keeps the exact old row shape', async t => {
  const { runRecordLaunchCli } = await import('../src/global/team/launch-ledger.js');
  const { parseArgs } = await import('../src/cli.js');
  const { options } = parseArgs(['team', 'record-launch', '--agent', 'a', '--adapter', 'claude', '--model', 'sonnet', '--selection-mode', 'host_bootstrap_alias', '--recommended-model', 'claude-opus-4-7', '--reassignment-code', 'pacing_downgrade']);
  assert.equal(options.selectionMode, 'host_bootstrap_alias');
  assert.equal(options.recommendedModel, 'claude-opus-4-7');
  assert.equal(options.reassignmentCode, 'pacing_downgrade');
  assert.throws(() => parseArgs(['team', 'record-launch', '--agent', 'a', '--selection-mode']), /Missing value/);
  assert.throws(() => parseArgs(['team', 'record-outcome', '--selection-mode', 'explicit']), /Unknown option/);
  const w = await world(t);
  const deps = { homeDir: w.home, resolveRoot: async () => w.project, log: () => {} };
  const roleAgent = 'Builder';
  await runRecordLaunchCli({ agent: roleAgent, adapter: 'claude', model: 'sonnet', executionId: EXEC, selectionMode: 'host_bootstrap_alias', recommendedModel: 'claude-opus-4-7', reassignmentCode: 'pacing_downgrade' }, deps);
  const [declared] = await rows(w);
  assert.equal(declared.selectionMode, 'host_bootstrap_alias');
  assert.equal(declared.recommendedModelId, 'claude-opus-4-7');
  assert.equal(declared.reassignmentCode, 'pacing_downgrade');
  assert.equal(declared.modelId, 'sonnet');
  const plain = await world(t);
  await runRecordLaunchCli({ agent: roleAgent, adapter: 'claude', model: 'sonnet', executionId: EXEC }, { ...deps, homeDir: plain.home, resolveRoot: async () => plain.project });
  const [row] = await rows(plain);
  assert.equal(row.agent, roleAgent);
  assert.equal('selectionMode' in row || 'recommendedModelId' in row || 'reassignmentCode' in row, false);
});

// G5: the record-launch CLI reports a per-task model cap refusal as a refused launch with the remedy: exit code 1, the message, and no
// persistence-failure marker (nothing was lost; the launch was refused).
test('record-launch refuses a third role of the task on one model without a persistence-failure marker', async t => {
  const { runRecordLaunchCli } = await import('../src/global/team/launch-ledger.js');
  const { execFileSync } = await import('node:child_process');
  const { realpath } = await import('node:fs/promises');
  const w = await world(t);
  const project = await realpath(w.project);
  execFileSync('git', ['init', '-q', project]);
  const dir = join(project, '.ai', 'tasks', 'task-1');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'task.md'), '# Task\n\nTask\n');
  await writeFile(join(dir, 'status.json'), JSON.stringify({ schema: 'kairo.architect-task/v1', taskId: 'task-1', projectRoot: project, baseHead: 'a'.repeat(40), state: 'draft',
    createdAt: new Date(Date.now() - 3600000).toISOString(), artifacts: { task: '.ai/tasks/task-1/task.md', plan: '.ai/tasks/task-1/plan.md' } }));
  const out = [], err = [];
  const deps = { homeDir: w.home, resolveRoot: async () => project, log: line => out.push(line), error: line => err.push(line) };
  const launch = (agent, n) => runRecordLaunchCli({ agent, adapter: 'codex', model: 'gpt-test', taskId: 'task-1', executionId: `00000000-0000-4000-8000-00000000000${n}`, cwd: project }, deps);
  const savedExit = process.exitCode;
  try {
    assert.ok(await launch('Builder', 1));
    assert.ok(await launch('Documenter', 2));
    assert.equal(process.exitCode ?? 0, 0);
    assert.equal(await launch('Deliverer', 3), null);
    assert.equal(process.exitCode, 1);
    assert.match(out.join('\n'), /Launch refused: gpt-test already holds 2 roles \(Builder, Documenter\) in this task/);
    assert.match(out.join('\n'), /finish or release a role/);
    assert.deepEqual(err, [], 'no persistence-failure marker');
  } finally { process.exitCode = savedExit; }
});
