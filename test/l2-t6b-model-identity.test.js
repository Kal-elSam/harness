// L2 T6b (L17): the four identities of a launch (default, selected, dispatched, reported) are recorded apart, each from its own source.
// default = the model of the agent file (read by the core when the launch is recorded), selected = the route's model (modelId / requestedModelId),
// dispatched = the alias sent, reported = what was observed (never copied from selected). A launch that does not track identity keeps its row shape.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import { runRecordLaunchCli, runRecordOutcomeCli, launchLedgerPath } from '../src/global/team/launch-ledger.js';
import { runTeamExecCli } from '../src/global/team/team-exec.js';
import { parseArgs } from '../src/cli.js';
import { sanitizeLaunchFacts } from '../src/global/team/effective-launch.js';
import { identityFields } from '../src/global/team/model-identity.js';

const EXEC = '22222222-2222-4222-8222-222222222222';
const AGENT = 'kairo-builder';

async function world(t, { projectModel, userModel, raw } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'kairo-t6b-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'home'), project = join(root, 'project'), userHome = join(root, 'user');
  for (const [dir, model] of [[project, projectModel], [userHome, userModel]]) {
    await mkdir(join(dir, '.claude', 'agents'), { recursive: true });
    if (model !== undefined) await writeFile(join(dir, '.claude', 'agents', `${AGENT}.md`), raw ?? `---\nname: ${AGENT}\nmodel: ${model}\n---\nBuild.\n`);
  }
  const deps = { homeDir: home, userHome, resolveRoot: async () => project, log: () => {} };
  const rows = async () => (await readFile(launchLedgerPath(home, project), 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line));
  return { deps, rows };
}
const launch = (extra = {}) => ({ agent: AGENT, adapter: 'claude', model: 'claude-foo-1', executionId: EXEC, trackIdentity: true, ...extra });

test('T6b C3: a tracked launch records the file model as default, apart from the selected model, with nothing reported', async t => {
  const w = await world(t, { projectModel: 'opus' });
  await runRecordLaunchCli(launch(), w.deps);
  const [row] = await w.rows();
  assert.equal(row.defaultModelId, 'opus');
  assert.equal(row.modelId, 'claude-foo-1');
  assert.equal(row.requestedModelId, 'claude-foo-1');
  assert.equal(row.identityStatus, 'unverified');
  assert.equal('observedModelId' in row, false);
});

test('T6b C3: the dispatched alias is recorded apart from the default and the selected model', async t => {
  const w = await world(t, { projectModel: 'opus' });
  await runRecordLaunchCli(launch({ model: 'claude-sonnet-5-5', dispatchedAlias: 'sonnet' }), w.deps);
  const [row] = await w.rows();
  assert.deepEqual([row.defaultModelId, row.requestedModelId, row.dispatchedModelAlias, row.identityStatus], ['opus', 'claude-sonnet-5-5', 'sonnet', 'unverified']);
  assert.equal('observedModelId' in row, false);
});

test('T6b C3: the project agent file wins over the user one, and the user one is read when the project has none', async t => {
  const both = await world(t, { projectModel: 'haiku', userModel: 'opus' });
  await runRecordLaunchCli(launch(), both.deps);
  assert.equal((await both.rows())[0].defaultModelId, 'haiku');
  const user = await world(t, { userModel: 'opus' });
  await runRecordLaunchCli(launch(), user.deps);
  assert.equal((await user.rows())[0].defaultModelId, 'opus');
});

test('T6b C3: a file model that names no model (absent file, inherit, unparseable) records no default, never a guess', async t => {
  for (const world_ of [await world(t), await world(t, { projectModel: 'inherit' }), await world(t, { projectModel: '[a, b]' })]) {
    await runRecordLaunchCli(launch(), world_.deps);
    const [row] = await world_.rows();
    assert.equal('defaultModelId' in row, false);
    assert.equal(row.requestedModelId, 'claude-foo-1');
  }
});

test('T6b C3: the reported model is only what an outcome observed; the launch row never carries it and the outcome never carries a default', async t => {
  const w = await world(t, { projectModel: 'opus' });
  await runRecordLaunchCli(launch(), w.deps);
  await runRecordOutcomeCli({ agent: AGENT, adapter: 'claude', model: 'claude-foo-1', status: 'completed', executionId: EXEC, trackIdentity: true }, w.deps);
  await runRecordOutcomeCli({ agent: AGENT, adapter: 'claude', model: 'claude-foo-1', status: 'completed', executionId: EXEC, trackIdentity: true, observedModel: 'claude-foo-1-20260101' }, w.deps);
  const [, unobserved, observed] = await w.rows();
  assert.equal('observedModelId' in unobserved, false);
  assert.equal(unobserved.identityStatus, 'unverified');
  assert.equal(observed.observedModelId, 'claude-foo-1-20260101');
  assert.equal('defaultModelId' in unobserved || 'defaultModelId' in observed, false);
});

test('T6b C4: a launch that does not track identity keeps the exact row it had, whatever the agent file says', async t => {
  const w = await world(t, { projectModel: 'opus' });
  await runRecordLaunchCli({ agent: AGENT, adapter: 'claude', model: 'sonnet', executionId: EXEC }, w.deps);
  const [row] = await w.rows();
  assert.deepEqual(Object.keys(row), ['at', 'role', 'agent', 'adapterId', 'modelId', 'source', 'taskId', 'taskIdStatus', 'executionId']);
});

test('T6b C3: identityFields carries a default only when one is given', () => {
  assert.equal('defaultModelId' in identityFields({ adapterId: 'claude', modelId: 'sonnet' }), false);
  assert.equal(identityFields({ adapterId: 'claude', modelId: 'sonnet', defaultModelId: ' opus ' }).defaultModelId, 'opus');
  assert.equal('defaultModelId' in identityFields({ adapterId: 'claude', modelId: 'sonnet', defaultModelId: '  ' }), false);
});

// L2 T6b follow-up (L26): the native Agent tool carries no effort. A native launch records the effort the route asked for and that it was NOT applied;
// only `team exec` (the transport) binds an effort, so only its rows say applied. The distinction preferred/mandatory is the selector's (L6), not here.
test('L26: a native launch records the requested effort and that it was not applied, never an effort field', async t => {
  const w = await world(t, { projectModel: 'opus' });
  await runRecordLaunchCli(launch({ model: 'claude-sonnet-5-5', dispatchedAlias: 'sonnet', requestedEffort: 'high', effortApplied: false }), w.deps);
  const [row] = await w.rows();
  assert.equal(row.requestedEffort, 'high');
  assert.equal(row.effortApplied, false);
  assert.equal('effort' in row, false);
  assert.equal(row.dispatchedModelAlias, 'sonnet');
});

test('L26: record-launch can never claim an applied effort, and a bad effort token is dropped', async t => {
  const w = await world(t);
  // L31 (B4): the refusal is the function's own (exit 1, no row), not only the CLI parser's.
  const saved = process.exitCode; process.exitCode = undefined;
  try {
    assert.equal(await runRecordLaunchCli(launch({ requestedEffort: 'high', effortApplied: true }), w.deps), null);
    assert.equal(process.exitCode, 1);
  } finally { process.exitCode = saved; }
  await runRecordLaunchCli(launch({ requestedEffort: 'Not A Token!', effortApplied: false, executionId: '33333333-3333-4333-8333-333333333333' }), w.deps);
  assert.equal((await w.rows()).length, 1);
  for (const row of await w.rows()) assert.notEqual(row.effortApplied, true);
  assert.equal((await w.rows())[0].requestedEffort, undefined);
  assert.equal('effortApplied' in (await w.rows())[0], false);
});

test('L26: a launch without the effort flags keeps its previous row shape', async t => {
  const w = await world(t, { projectModel: 'opus' });
  await runRecordLaunchCli(launch({ model: 'claude-sonnet-5-5', dispatchedAlias: 'sonnet' }), w.deps);
  const [row] = await w.rows();
  for (const key of ['requestedEffort', 'effortApplied', 'effort']) assert.equal(key in row, false, key);
});

test('L26: record-launch parses --requested-effort and only --effort-applied false', () => {
  const base = ['team', 'record-launch', '--agent', AGENT, '--adapter', 'claude', '--model', 'claude-sonnet-5-5'];
  const { options } = parseArgs([...base, '--requested-effort', 'high', '--effort-applied', 'false']);
  assert.equal(options.requestedEffort, 'high');
  assert.equal(options.effortApplied, false);
  assert.throws(() => parseArgs([...base, '--effort-applied', 'true']), /effort-applied/);
  assert.throws(() => parseArgs([...base, '--requested-effort']), /Missing value for --requested-effort/);
  assert.equal('requestedEffort' in parseArgs(base).options, false);
  assert.throws(() => parseArgs(['team', 'record-outcome', '--agent', AGENT, '--adapter', 'claude', '--model', 'm', '--status', 'completed', '--requested-effort', 'high']), /Unknown option/);
});

test('L26: the trace launch facts keep requestedEffort and effortApplied only when valid', () => {
  assert.deepEqual(sanitizeLaunchFacts({ requestedEffort: 'high', effortApplied: false }), { requestedEffort: 'high', effortApplied: false });
  assert.deepEqual(sanitizeLaunchFacts({ effortApplied: true }), { effortApplied: true });
  assert.deepEqual(sanitizeLaunchFacts({ requestedEffort: 'Bad Token', effortApplied: 'yes' }), {});
  assert.deepEqual(sanitizeLaunchFacts({}), {});
});

async function execWorld(t) {
  const home = await mkdtemp(join(tmpdir(), 'kairo-l26-exec-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const launches = [], traces = [];
  const deps = {
    homeDir: home, resolveRoot: async () => home, env: { ...process.env }, stdout: { write: () => {} }, stderr: { write: () => {} },
    isModelExecutable: async () => true, readCatalogs: async () => [], requireSubscriptionSession: false, readDeclaredEfforts: async () => null,
    verifyClaudeReadOnlySandbox: async () => ({ verified: true }), verifyCodexReadOnlySandbox: async () => ({ verified: true }),
    appendLaunchRecord: async (_home, _root, record) => { launches.push(record); }, appendOutcomeRecord: async () => {},
    spawn: () => {
      const child = new EventEmitter();
      child.stdout = new PassThrough(); child.stderr = new PassThrough();
      queueMicrotask(() => { child.stdout.end('answer\n'); child.stderr.end(''); child.emit('close', 0, null); });
      return child;
    },
  };
  return { launches, run: options => runTeamExecCli({ cwd: home, ...options }, { ...deps, stdin: Readable.from(['task\n']) }) };
}

test('L26: team exec records an effort as applied only where it binds it to the launch', async t => {
  const w = await execWorld(t);
  assert.equal(await w.run({ provider: 'codex', model: 'gpt-a', effort: 'high' }), 0);
  assert.equal(w.launches[0].effort, 'high');
  assert.equal(w.launches[0].effortApplied, true);
});

test('L26: team exec without an effort records no effort and no applied claim (previous behavior)', async t => {
  const w = await execWorld(t);
  assert.equal(await w.run({ provider: 'codex', model: 'gpt-a' }), 0);
  assert.equal('effort' in w.launches[0], false);
  assert.equal('effortApplied' in w.launches[0], false);
});

test('L26: a ledger launch row written by team exec carries the applied effort', async t => {
  const w = await world(t);
  const { appendLaunchRecord } = await import('../src/global/team/launch-ledger.js');
  await appendLaunchRecord(w.deps.homeDir, await w.deps.resolveRoot(), { role: 'Builder', agent: 'kairo-codex', adapterId: 'codex', modelId: 'gpt-a', executionId: EXEC, effort: 'high', effortApplied: true });
  await appendLaunchRecord(w.deps.homeDir, await w.deps.resolveRoot(), { role: 'Builder', agent: 'kairo-codex', adapterId: 'codex', modelId: 'gpt-a', executionId: '44444444-4444-4444-8444-444444444444', effortApplied: true });
  const rows = await w.rows();
  assert.deepEqual([rows[0].effort, rows[0].effortApplied], ['high', true]);
  assert.equal('effortApplied' in rows[1], false);
});
