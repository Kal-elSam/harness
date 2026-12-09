// 03A launch 4, unit 6 (S29, S33): the identities of an execution stay separate all the way to the route. A requested model is not a served one,
// a client-reported model is not a served one, requested_echo never confirms a served identity and an observedSource that the ledger does not hold
// is never invented. The independence decision still counts every model an execution may have run (requested, reported, served) against the
// reviewer, because a model that is not confirmed as served may still be the author. The authorship is read from a real ledger in an isolated home
// (no injected reader). Fixture tests: they do not prove the operational guarantees of MA59 and MA60 (the fail-open of authorization checks on
// timeout and the surviving processes after bounded()), and no guarantee here that depends on the branches those findings affect (the hook paths of
// integrations/claude-code/kairo-router/hooks/register.ts) is declared accredited.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendLaunchRecord, appendOutcomeRecord } from '../src/global/team/launch-ledger.js';
import { readEffectiveTaskAuthors } from '../src/global/team/default-team-bootstrap.js';
import { resolveProjectRoute } from '../src/global/team/project-router.js';
import { base } from './l4-world.test.js';

const EXEC = n => `exec-0000-${String(n).padStart(4, '0')}`;

async function ledgerWorld(t, taskId = 'task-1') {
  const dir = await mkdtemp(join(tmpdir(), 'kairo-l4-identities-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, 'project'), home = join(dir, 'home');
  await mkdir(root, { recursive: true }); await mkdir(home, { recursive: true });
  const canonical = await realpath(root);
  const task = join(canonical, '.ai', 'tasks', taskId);
  await mkdir(task, { recursive: true });
  await writeFile(join(task, 'task.md'), '# Task\n\nTask\n');
  await writeFile(join(task, 'status.json'), JSON.stringify({ schema: 'kairo.architect-task/v1', taskId, projectRoot: canonical, baseHead: 'a'.repeat(40), state: 'draft',
    createdAt: new Date(Date.now() - 60000).toISOString(), artifacts: { task: `.ai/tasks/${taskId}/task.md`, plan: `.ai/tasks/${taskId}/plan.md` } }));
  return {
    launch: (extra = {}) => appendLaunchRecord(home, canonical, { role: 'Builder', agent: 'Builder', adapterId: 'claude', modelId: 'claude-opus-5-5', taskId, ...extra }),
    outcome: (extra = {}) => appendOutcomeRecord(home, canonical, { role: 'Builder', agent: 'Builder', adapterId: 'claude', modelId: 'claude-opus-5-5', taskId, status: 'completed', ...extra }),
    authors: () => readEffectiveTaskAuthors({ homeDir: home, projectRoot: canonical, taskId, role: 'Reviewer' })
  };
}

test('a requested_echo row and a row with no observedSource give an author with no served model (the ledger source is never invented)', async t => {
  const world = await ledgerWorld(t);
  await world.launch({ executionId: EXEC(1), effort: 'high', requestedModelId: 'claude-opus-5-5', identityStatus: 'matched', observedModelId: 'claude-opus-5-5', observedSource: 'requested_echo' });
  await world.launch({ executionId: EXEC(2), requestedModelId: 'claude-opus-5-5', identityStatus: 'matched', observedModelId: 'claude-opus-5-5' });
  const { authors, complete } = await world.authors();
  assert.equal(complete, true);
  assert.equal(authors.length, 2);
  for (const author of authors) {
    assert.equal(author.servedModelId, null);
    assert.equal(author.provenance.servedIdentity, 'unconfirmed');
    assert.equal(author.requestedModelId, 'claude-opus-5-5');
    assert.equal(author.reportedModelId, 'claude-opus-5-5');
  }
  assert.equal(authors[0].effort ?? authors[1].effort, 'high');
});

test('only a confirming source of the same execution makes a served model, and the requested and reported identities stay beside it', async t => {
  const world = await ledgerWorld(t);
  await world.launch({ executionId: EXEC(1), requestedModelId: 'claude-opus-5-5' });
  await world.outcome({ executionId: EXEC(1), requestedModelId: 'claude-opus-5-5', identityStatus: 'mismatch', observedModelId: 'claude-sonnet-5-5', observedSource: 'provider_output' });
  const { authors } = await world.authors();
  assert.deepEqual([authors[0].requestedModelId, authors[0].reportedModelId, authors[0].servedModelId, authors[0].provenance.servedIdentity], ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-sonnet-5-5', 'confirmed']);
});

test('a reported model that is not confirmed as served still counts as the author against a reviewer: independence is refused, the served identity stays unconfirmed', async t => {
  const world = await ledgerWorld(t);
  await world.launch({ executionId: EXEC(1), requestedModelId: 'claude-opus-5-5', identityStatus: 'mismatch', observedModelId: 'claude-sonnet-5-5' });
  const effectiveAuthors = await world.authors();
  assert.equal(effectiveAuthors.authors[0].servedModelId, null);
  const route = resolveProjectRoute({ ...base(), role: 'Reviewer', effectiveAuthors });
  const refused = route.rejections.find(entry => entry.model === 'claude-sonnet-5-5');
  assert.equal(refused.reasonCode, 'self_review', 'the reviewer seat is the model the process reported');
  assert.notEqual(route.model?.modelId, 'claude-sonnet-5-5');
});

test('previous behavior: a route that is given no authorship names no identity at all', () => {
  const route = resolveProjectRoute({ ...base(), role: 'Reviewer' });
  assert.equal(route.decision, 'ROUTED', route.why);
  assert.equal(route.authorship, undefined);
  assert.deepEqual(route.reviewIndependence.authors, [{ provider: 'codex', modelId: 'codex-s' }]);
});
