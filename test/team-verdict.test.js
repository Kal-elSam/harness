import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { appendOutcomeRecord, launchLedgerPath, readOutcomeRecords, runVerdictCli } from '../src/global/team/launch-ledger.js';
import { buildRoleTelemetry } from '../src/global/intelligence/role-telemetry.js';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'verdict-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cwd = join(dir, 'project'), home = join(dir, 'home');
  await mkdir(join(cwd, '.kairo'), { recursive: true });
  await writeFile(join(cwd, '.kairo', 'roles.json'), JSON.stringify({ roles: [
    { id: 'Builder', agents: [{ name: 'task-builder', adapterId: 'codex' }] }
  ] }));
  assert.equal(spawnSync('git', ['init', '-q', cwd]).status, 0);
  const cli = (...flags) => spawnSync(process.execPath, [resolve('bin/kairo.js'), 'team', ...flags, '--cwd', cwd],
    { encoding: 'utf8', env: { ...process.env, HARNESS_HOME: home } });
  const now = Date.now();
  const outcome = (modelId = 'model-a', extra = {}) => appendOutcomeRecord(home, cwd,
    { role: 'Builder', agent: 'task-builder', adapterId: 'codex', modelId, status: 'completed', ...extra }, { now: () => now });
  const verdict = (...flags) => cli('verdict', '--agent', 'task-builder', ...flags);
  return { cwd, home, cli, outcome, verdict, path: launchLedgerPath(home, cwd), rows: () => readOutcomeRecords(home, cwd) };
}

test('verdict closes latest pending outcome without rewriting history', async t => {
  const f = await fixture(t);
  await f.outcome('older'); await f.outcome('newer');
  const before = await readFile(f.path, 'utf8');
  const ran = f.verdict('--result', 'pass', '--retry', '--json');
  assert.equal(ran.status, 0, ran.stdout + ran.stderr);
  assert.equal(JSON.parse(ran.stdout).result, 'pass');
  assert.ok((await readFile(f.path, 'utf8')).startsWith(before));
  assert.deepEqual((await f.rows()).map(r => [r.modelId, r.result, r.retry]), [['older', undefined, undefined], ['newer', 'pass', true]]);
});

test('second verdict moves to next older pending outcome even for identical old records', async t => {
  const f = await fixture(t);
  await f.outcome(); await f.outcome();
  assert.equal(f.verdict('--result=fail').status, 0);
  assert.equal(f.verdict('--result=pass').status, 0);
  assert.deepEqual((await f.rows()).map(r => r.result), ['pass', 'fail']);
});

for (const [name, flags, message] of [
  ['no pending outcome', ['--agent', 'task-builder', '--result', 'pass'], /no pending outcome/i],
  ['invalid result', ['--agent', 'task-builder', '--result', 'maybe'], /invalid --result/i],
  ['unknown agent', ['--agent', 'missing', '--result', 'pass'], /unknown agent/i],
]) test(`${name} errors without changing ledger`, async t => {
  const f = await fixture(t);
  await f.outcome('resolved', { result: 'pass' });
  const before = await readFile(f.path, 'utf8');
  const ran = f.cli('verdict', ...flags, '--json');
  assert.equal(ran.status, 1);
  assert.match(JSON.parse(ran.stdout).message, message);
  assert.equal(await readFile(f.path, 'utf8'), before);
});

test('telemetry counts verdict results exactly once', async t => {
  const f = await fixture(t);
  for (let i = 0; i < 5; i++) { await f.outcome(); assert.equal(f.verdict('--result', i ? 'pass' : 'fail').status, 0); }
  const data = buildRoleTelemetry(await f.rows(), [{ adapterId: 'codex', modelId: 'model-a' }]).roles.Builder.get('codex::model-a');
  assert.equal(data.resultRuns, 5); assert.equal(data.successRate, 0.8);
});

test('--pending lists only unresolved outcomes with agent, model and finished time', async t => {
  const f = await fixture(t);
  await f.outcome('older'); await f.outcome('newer'); await f.outcome('already', { result: 'pass' });
  assert.equal(f.verdict('--result', 'fail').status, 0);
  const before = await readFile(f.path, 'utf8');
  const ran = f.cli('verdict', '--pending', '--json');
  assert.equal(ran.status, 0, ran.stdout);
  const rows = JSON.parse(ran.stdout);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].agent, 'task-builder'); assert.equal(rows[0].modelId, 'older'); assert.ok(Date.parse(rows[0].at));
  const table = f.cli('verdict', '--pending');
  assert.equal(table.status, 0); assert.match(table.stdout, /task-builder.*older/);
  assert.equal(await readFile(f.path, 'utf8'), before);
});

test('old record-outcome CLI remains unchanged and has no inferred result', async t => {
  const f = await fixture(t);
  const ran = f.cli('record-outcome', '--agent', 'task-builder', '--adapter', 'codex', '--model', 'model-a', '--status', 'completed');
  assert.equal(ran.status, 0, ran.stdout);
  assert.deepEqual(Object.keys((await f.rows())[0]).sort(), ['adapterId', 'agent', 'at', 'modelId', 'role', 'source', 'status']);
});

test('an exhausted outcome did no work: it never waits for a verdict and is never claimed', async t => {
  const f = await fixture(t);
  await f.outcome('worked'); await f.outcome('quota', { status: 'exhausted' });
  const pending = f.cli('verdict', '--pending', '--json');
  assert.deepEqual(JSON.parse(pending.stdout).map(r => r.modelId), ['worked']);
  assert.equal(f.verdict('--result', 'pass').status, 0);
  assert.deepEqual((await f.rows()).map(r => [r.modelId, r.result]), [['worked', 'pass'], ['quota', undefined]]);
});

test('verdict accepts an agent name that only the ledger knows when it has a pending outcome', async t => {
  const f = await fixture(t);
  await appendOutcomeRecord(f.home, f.cwd, { role: 'Builder', agent: 'kairo-codex', adapterId: 'codex', modelId: 'model-w', status: 'completed' });
  const ran = f.cli('verdict', '--agent', 'kairo-codex', '--result', 'pass', '--json');
  assert.equal(ran.status, 0, ran.stdout + ran.stderr);
  assert.deepEqual((await f.rows()).map(r => [r.agent, r.result]), [['kairo-codex', 'pass']]);
});

const HAIKU_45 = 'claude-haiku-4-5-20251001';
async function claudeFixture(t) {
  const f = await fixture(t);
  await writeFile(join(f.cwd, '.kairo', 'roles.json'), JSON.stringify({ roles: [{ id: 'Explorer', agents: [{ name: 'task-explorer', adapterId: 'claude' }] }] }));
  return { ...f, explore: (extra = {}) => appendOutcomeRecord(f.home, f.cwd, { role: 'Explorer', agent: 'task-explorer', adapterId: 'claude', modelId: HAIKU_45, status: 'completed', requestedModelId: HAIKU_45, dispatchedModelAlias: 'haiku', ...extra }) };
}

test('verdict on a Haiku 4.5 request observed as Haiku 5.5 keeps both identities and credits 5.5, not 4.5', async t => {
  const f = await claudeFixture(t);
  await f.explore({ observedModelId: 'claude-haiku-5-5', identityStatus: 'mismatch' });
  const ran = f.cli('verdict', '--agent', 'task-explorer', '--result', 'pass', '--json');
  assert.equal(ran.status, 0, ran.stdout + ran.stderr);
  const row = JSON.parse(ran.stdout);
  assert.deepEqual([row.modelId, row.requestedModelId, row.dispatchedModelAlias, row.observedModelId, row.identityStatus], [HAIKU_45, HAIKU_45, 'haiku', 'claude-haiku-5-5', 'mismatch']);
  const plain = f.cli('verdict', '--agent', 'task-explorer', '--result', 'pass');
  assert.equal(plain.status, 1); // already closed: nothing pending
  const { creditedOutcomes } = await import('../src/global/team/model-identity.js');
  const credited = creditedOutcomes(await f.rows());
  assert.deepEqual(credited.map(r => r.modelId), ['claude-haiku-5-5']);
});

test('verdict and --pending name the observed or unverified identity', async t => {
  const f = await claudeFixture(t);
  await f.explore({ observedModelId: 'claude-haiku-5-5', identityStatus: 'mismatch' });
  await f.explore({ identityStatus: 'unverified' });
  const table = f.cli('verdict', '--pending');
  assert.match(table.stdout, /Identity/); assert.match(table.stdout, /requested claude-haiku-4-5-20251001, observed claude-haiku-5-5/); assert.match(table.stdout, /identity unverified/);
  const unverified = f.cli('verdict', '--agent', 'task-explorer', '--result', 'pass');
  assert.equal(unverified.status, 0);
  assert.equal(unverified.stdout.trim(), 'Verdict pass: task-explorer (claude-haiku-4-5-20251001, identity unverified).');
  const { creditedOutcomes } = await import('../src/global/team/model-identity.js');
  assert.deepEqual(creditedOutcomes(await f.rows()).map(r => r.modelId), ['claude-haiku-5-5', HAIKU_45]);
});

test('verdict message for a mismatched outcome names the observed model', async t => {
  const f = await claudeFixture(t);
  await f.explore({ observedModelId: 'claude-haiku-5-5', identityStatus: 'mismatch' });
  const ran = f.cli('verdict', '--agent', 'task-explorer', '--result', 'fail');
  assert.match(ran.stdout, /Verdict fail: task-explorer \(requested claude-haiku-4-5-20251001, observed claude-haiku-5-5\)\./);
});

test('legacy outcome rows keep the old verdict message, pending table and telemetry crediting', async t => {
  const f = await fixture(t);
  await f.outcome('model-a');
  const table = f.cli('verdict', '--pending');
  assert.match(table.stdout.split('\n')[0], /^Agent\tModel\tFinished\tState\tReason\tExecution$/); // T39 P1-B: the legacy columns keep their place; the last three are added
  const ran = f.verdict('--result', 'pass');
  assert.equal(ran.stdout.trim(), 'Verdict pass: task-builder (model-a).');
  const { creditedOutcomes } = await import('../src/global/team/model-identity.js');
  const rows = await f.rows();
  assert.deepEqual(creditedOutcomes(rows), rows);
});

// S98: --execution-id selects the pending outcome by its raw row executionId and never changes attribution keys.
const idOf = n => `exec-0000-${String(n).padStart(4, '0')}`;
const keyOf = async path => {
  const { createHash } = await import('node:crypto');
  const rows = (await readFile(path, 'utf8')).trim().split('\n').map(JSON.parse).filter(row => row.source === 'outcome');
  return rows.map(({ taskId, taskIdStatus, executionId, claimedTaskId, ...legacy }) => createHash('sha256').update(JSON.stringify(legacy)).digest('hex'));
};

test('verdict --execution-id closes the outcome with that raw executionId, not the latest, and stores binding fields', async t => {
  const f = await fixture(t);
  await f.outcome('older', { executionId: idOf(1) }); await f.outcome('newer', { executionId: idOf(2) });
  const ran = f.verdict('--result', 'pass', '--execution-id', idOf(1), '--json');
  assert.equal(ran.status, 0, ran.stdout + ran.stderr);
  const row = JSON.parse(ran.stdout);
  assert.deepEqual([row.result, row.executionId, row.taskId], ['pass', idOf(1), null]);
  assert.deepEqual([row.admission.state, row.admission.decision], ['inactive', 'NOT_APPLICABLE']);
  const [older, newer] = await keyOf(f.path);
  assert.equal(row.outcomeKey, `${older}:0`);
  assert.deepEqual((await f.rows()).map(r => [r.modelId, r.result]), [['older', 'pass'], ['newer', undefined]]);
  assert.notEqual(older, newer);
});

test('verdict --execution-id with an unknown id is an error and writes nothing', async t => {
  const f = await fixture(t);
  await f.outcome('only', { executionId: idOf(1) });
  const before = await readFile(f.path, 'utf8');
  const ran = f.verdict('--result', 'pass', '--execution-id', idOf(9), '--json');
  assert.notEqual(ran.status, 0);
  assert.match(JSON.parse(ran.stdout).message, /Unknown execution id/);
  assert.equal(await readFile(f.path, 'utf8'), before);
  const malformed = f.verdict('--result', 'pass', '--execution-id', 'bad/id', '--json');
  assert.notEqual(malformed.status, 0); assert.match(JSON.parse(malformed.stdout).message, /Invalid --execution-id/);
  const pending = f.cli('verdict', '--pending', '--execution-id', idOf(1));
  assert.notEqual(pending.status, 0);
});

test('verdict --execution-id never closes a known id twice or another agent outcome', async t => {
  const f = await fixture(t);
  await f.outcome('only', { executionId: idOf(1) });
  assert.equal(f.verdict('--result', 'pass', '--execution-id', idOf(1)).status, 0);
  const again = f.verdict('--result', 'fail', '--execution-id', idOf(1), '--json');
  assert.notEqual(again.status, 0); assert.match(JSON.parse(again.stdout).message, /No pending outcome/);
});

test('verdict without --execution-id behaves as before: no binding fields, no task credit', async t => {
  const f = await fixture(t);
  await f.outcome('only', { executionId: idOf(1) });
  const ran = f.verdict('--result', 'pass', '--json');
  assert.equal(ran.status, 0, ran.stdout + ran.stderr);
  const row = JSON.parse(ran.stdout);
  assert.deepEqual(Object.keys(row).sort(), ['adapterId', 'agent', 'at', 'modelId', 'outcomeKey', 'reason', 'result', 'retry', 'role', 'source', 'status'].filter(key => key in row).sort());
  assert.equal('executionId' in row, false); assert.equal('admission' in row, false); assert.equal('taskId' in row, false);
});

test('a verdict is never refused by admission and the result never changes', async t => {
  const f = await fixture(t);
  await f.outcome('only', { executionId: idOf(1), taskId: 'task-ghost' });
  const ran = f.verdict('--result', 'fail', '--execution-id', idOf(1), '--json');
  assert.equal(ran.status, 0, ran.stdout + ran.stderr);
  assert.equal(JSON.parse(ran.stdout).result, 'fail');
});

// Correction batch: a verdict is never refused by governance trouble, and an invalid configuration is explicit.
async function inProcess(t, deps) {
  const f = await fixture(t);
  await f.outcome('only', { executionId: idOf(1) });
  const logs = [];
  const before = process.exitCode;
  const row = await runVerdictCli({ agent: 'task-builder', result: 'pass', executionId: idOf(1), cwd: f.cwd, json: true },
    { homeDir: f.home, resolveRoot: async () => f.cwd, log: line => logs.push(line), ...deps });
  const exit = process.exitCode; process.exitCode = before;
  return { f, row, logs, exit };
}

test('a governance import failure still records the verdict unchanged with fixed no-credit admission metadata', async t => {
  const { row, logs, exit } = await inProcess(t, { loadGovernance: async () => { throw new Error('boom'); } });
  assert.notEqual(exit, 1);
  assert.equal(row.result, 'pass'); assert.equal(row.executionId, idOf(1));
  assert.deepEqual([row.admission.state, row.admission.decision, row.admission.reason], ['unavailable', 'ADMISSION_UNAVAILABLE', 'admission_unavailable']);
  assert.equal(JSON.parse(logs.at(-1)).result, 'pass');
});

test('a governance evaluation failure still records the verdict unchanged with fixed no-credit admission metadata', async t => {
  const { row, exit } = await inProcess(t, { evaluateReviewAdmission: async () => { throw new Error('boom'); } });
  assert.notEqual(exit, 1);
  assert.equal(row.result, 'pass');
  assert.deepEqual([row.admission.state, row.admission.decision, row.admission.reason], ['unavailable', 'ADMISSION_UNAVAILABLE', 'admission_unavailable']);
});

test('an invalid admission configuration is reported on stderr for plain and json output without changing the verdict', async t => {
  const f = await fixture(t);
  const { admissionContractPath } = await import('../src/global/team/admission-contract.js');
  await mkdir(join(admissionContractPath(f.home, f.cwd), '..'), { recursive: true });
  await writeFile(admissionContractPath(f.home, f.cwd), '{broken');
  await f.outcome('one', { executionId: idOf(1) }); await f.outcome('two', { executionId: idOf(2) });
  const plain = f.verdict('--result', 'pass', '--execution-id', idOf(1));
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /^Verdict pass: task-builder/);
  assert.match(plain.stderr, /Admission contract configuration is invalid \(corrupt\)/);
  const json = f.verdict('--result', 'fail', '--execution-id', idOf(2), '--json');
  assert.equal(json.status, 0, json.stderr);
  const row = JSON.parse(json.stdout);
  assert.deepEqual([row.result, row.admission.state], ['fail', 'invalid']);
  assert.match(json.stderr, /invalid/);
  const unbound = (await f.rows()).length; assert.equal(unbound, 2);
});

// T39 P1-B: the pending list shows state, reason and execution reference, and still reads every historical record.
const LEGACY_LEDGER = [
  // Legacy-format rows copied from real ledgers: no executionId, no exec column, no state field.
  '{"at":"2026-10-01T10:00:00.000Z","role":"Builder","agent":"task-builder","adapterId":"codex","modelId":"legacy-ok","source":"launch","taskId":null,"taskIdStatus":"unlinked"}',
  '{"at":"2026-10-01T10:05:00.000Z","role":"Builder","agent":"task-builder","adapterId":"codex","modelId":"legacy-ok","source":"outcome","status":"completed"}',
  '{"at":"2026-10-01T11:05:00.000Z","role":"Builder","agent":"task-builder","adapterId":"codex","modelId":"legacy-failed","source":"outcome","status":"failed","reason":"boom"}',
  '{"at":"2026-10-01T12:05:00.000Z","role":"Builder","agent":"task-builder","adapterId":"codex","modelId":"legacy-nostatus","source":"outcome"}',
  '{"at":"2026-10-01T13:05:00.000Z","role":"Builder","agent":"task-builder","adapterId":"codex","modelId":"legacy-weird","source":"outcome","status":"stopped"}',
  '{"at":"2026-10-01T14:05:00.000Z","role":"Builder","agent":"task-builder","adapterId":"codex","modelId":"legacy-exhausted","source":"outcome","status":"exhausted","reason":"limit","expiresAt":"2026-10-01T15:00:00.000Z"}',
  '{"at":"2026-10-01T15:05:00.000Z","role":"Builder","agent":"task-builder","adapterId":"codex","modelId":"legacy-resolved","source":"outcome","status":"completed","result":"pass"}',
  '{"at":"2026-10-01T16:05:00.000Z","role":"Builder","agent":"task-builder","adapterId":"codex","modelId":"torn","source":"outcome","stat',
].join('\n') + '\n';
const pendingRows = async f => {
  const out = []; await runVerdictCli({ pending: true, json: true, cwd: f.cwd }, { homeDir: f.home, resolveRoot: async () => f.cwd, log: x => out.push(x) });
  return JSON.parse(out[0]);
};

test('historical records list with their old fields, an explicit unknown state, and are never altered or promoted to success', async t => {
  const f = await fixture(t);
  await mkdir(join(f.path, '..'), { recursive: true });
  await writeFile(f.path, LEGACY_LEDGER);
  const rows = await pendingRows(f);
  assert.deepEqual(rows.map(r => [r.modelId, r.state]), [['legacy-ok', 'completed'], ['legacy-failed', 'failed'], ['legacy-nostatus', 'unknown'], ['legacy-weird', 'unknown']]);
  assert.ok(rows.every(r => r.verdict === 'pending' && r.executionId === null && r.result === undefined));
  assert.equal(rows[1].reason, 'boom');
  for (const [i, legacy] of [1, 2, 3, 4].map((n, i) => [i, JSON.parse(LEGACY_LEDGER.split('\n')[n])])) {
    for (const [key, value] of Object.entries(legacy)) assert.deepEqual(rows[i][key], value, `${legacy.modelId}.${key}`);
  }
  assert.equal(await readFile(f.path, 'utf8'), LEGACY_LEDGER, 'listing never rewrites the ledger');
});

test('the table keeps the legacy columns in place and appends State, Reason and Execution', async t => {
  const f = await fixture(t);
  await mkdir(join(f.path, '..'), { recursive: true });
  await writeFile(f.path, LEGACY_LEDGER);
  const ran = f.cli('verdict', '--pending');
  assert.equal(ran.status, 0, ran.stderr);
  const lines = ran.stdout.trim().split('\n');
  assert.equal(lines[0], 'Agent\tModel\tFinished\tState\tReason\tExecution');
  assert.equal(lines[1], 'task-builder\tlegacy-ok\t2026-10-01T10:05:00.000Z\tcompleted\t-\t-');
  assert.equal(lines[2], 'task-builder\tlegacy-failed\t2026-10-01T11:05:00.000Z\tfailed\tboom\t-');
  assert.equal(lines[3], 'task-builder\tlegacy-nostatus\t2026-10-01T12:05:00.000Z\tunknown\t-\t-');
  assert.equal(lines.length, 5);
});

test('new lifecycle rows show their state, reason and execution reference', async t => {
  const f = await fixture(t);
  const exec = { state: 'timed_out', reasonCode: 'timeout', provider: 'codex', requestedModel: 'model-t', confirmedModel: null, exitCode: 143, signal: null, forced: false, durationMs: 5 };
  await f.outcome('model-t', { status: 'failed', reason: 'Execution timed out after 300 ms', executionId: 'abcdef12-0000-4000-8000-000000000001', exec });
  const [row] = await pendingRows(f);
  assert.deepEqual([row.state, row.executionId, row.reason, row.verdict, row.exec.reasonCode], ['timed_out', 'abcdef12-0000-4000-8000-000000000001', 'Execution timed out after 300 ms', 'pending', 'timeout']);
  const text = f.cli('verdict', '--pending').stdout.trim().split('\n');
  assert.match(text[1], /\ttimed_out\tExecution timed out after 300 ms\tabcdef12-0000-4000-8000-000000000001$/);
});

test('an empty or fully resolved ledger still prints the legacy message', async t => {
  const f = await fixture(t);
  assert.equal(f.cli('verdict', '--pending').stdout.trim(), 'No pending verdicts.');
});
