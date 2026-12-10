// L2 T6b (L17): the four identities of a launch (default, selected, dispatched, reported) are recorded apart, each from its own source.
// default = the model of the agent file (read by the core when the launch is recorded), selected = the route's model (modelId / requestedModelId),
// dispatched = the alias sent, reported = what was observed (never copied from selected). A launch that does not track identity keeps its row shape.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runRecordLaunchCli, runRecordOutcomeCli, launchLedgerPath } from '../src/global/team/launch-ledger.js';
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
