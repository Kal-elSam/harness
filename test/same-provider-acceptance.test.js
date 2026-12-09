// Owner policy (ODD L117, L119, L121, ratified L124): the acceptance gate (task admission, the exec gate and the task state) judges a Reviewer or Quality Lead
// of the author's provider by the independence ladder, never by the provider's name. A different PHYSICAL model of the same provider is accepted at the
// `alternative` level and labelled so; the author's own model (aliases and effort variants included), an explicit security-critical requirement on the
// Security Reviewer and incomplete authorship keep the refusal, and only the affected acceptance stays pending. Public interfaces only:
// evaluateReviewAdmission, computeTaskState and runTeamExecCli.
import test from 'node:test';
import { containmentFake } from './helpers/containment-fake.mjs';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { admissionContractPath } from '../src/global/team/admission-contract.js';
import { appendLaunchRecord, appendOutcomeRecord, launchLedgerPath, runVerdictCli } from '../src/global/team/launch-ledger.js';
import { evaluateReviewAdmission, computeTaskState, runTaskStateCli, ADMISSION_DECISIONS } from '../src/global/team/task-governance.js';
import { runTeamExecCli } from '../src/global/team/team-exec.js';
import { readTeamRoute } from '../src/global/team/routing-input-cache.js';
import { harnessHomePaths } from '../src/global/paths.js';
import { projectKeyForPath } from '../src/global/next/project-key.js';
import { readFile } from 'node:fs/promises';

const CONTRACT = { schema: 'kairo.admission-contract/v1', contract: 1, enabled: true, activatedAt: '2026-11-06T00:00:00.000Z', coreCommit: 'abc', pluginVersion: '0.8.0' };
const ALTERNATIVE = { level: 'alternative', basis: 'same_provider_different_model' };
const CODEX_MODELS = ['gpt-a', 'gpt-a-high', 'gpt-b'];
const CLAUDE_MODELS = ['claude-haiku-4-5', 'claude-haiku-4-5-20251001', 'claude-sonnet-5-5'];
const providerCatalogs = [{ adapterId: 'codex', models: CODEX_MODELS.map(id => ({ id })) }, { adapterId: 'claude', models: CLAUDE_MODELS.map(id => ({ id })) }];
const models = providerCatalogs.flatMap(({ adapterId, models: list }) => list.map(({ id }) => ({ adapterId, modelId: id })));
const critical = { readProjectStrategy: async () => ({ demandAssessment: { levels: { actionsAndSecurity: 5 } } }) };
const modest = { readProjectStrategy: async () => ({ demandAssessment: { levels: { actionsAndSecurity: 3 } } }) };

async function world(t, { writer = { adapterId: 'codex', modelId: 'gpt-a' } } = {}) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'kairo-same-provider-acceptance-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'project'), home = join(base, 'home');
  await mkdir(root, { recursive: true }); await mkdir(home, { recursive: true });
  execFileSync('git', ['init', '-q', root]);
  const addTask = async id => {
    const dir = join(root, '.ai', 'tasks', id);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'task.md'), '# Task\n');
    await writeFile(join(dir, 'status.json'), JSON.stringify({ schema: 'kairo.architect-task/v1', taskId: id, projectRoot: root, baseHead: 'a'.repeat(40), state: 'draft',
      createdAt: new Date(Date.now() - 7200000).toISOString(), artifacts: { task: `.ai/tasks/${id}/task.md`, plan: `.ai/tasks/${id}/plan.md` } }));
  };
  await addTask('task-1');
  const path = admissionContractPath(home, root);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(CONTRACT));
  let n = 0;
  const at = Date.now() - 3600000;
  const write = async (id, by, exec = `exec-0000-${String(++n).padStart(4, '0')}`) => {
    const record = { role: 'Builder', agent: 'Builder', adapterId: by.adapterId, modelId: by.modelId, taskId: id, executionId: exec };
    await appendLaunchRecord(home, root, record, { now: () => at + n });
    await appendOutcomeRecord(home, root, { ...record, status: 'completed' }, { now: () => at + n + 500 });
  };
  await write('task-1', writer);
  const gate = (role, provider, model, { models: list = models, ...deps } = {}, id = 'task-1') =>
    evaluateReviewAdmission({ homeDir: home, projectRoot: root, taskId: id, role, provider, model, models: list, declared: true }, deps);
  const exec = async (options = {}, deps = {}) => {
    const errors = [];
    const launch = { provider: 'codex', model: 'gpt-b', cwd: root, role: 'Reviewer', taskId: 'task-1', ...options };
    const code = await runTeamExecCli(launch,
      { homeDir: home, resolveRoot: async () => root, stdin: Readable.from(['review it\n']), stdout: { write() {} }, stderr: { write: x => errors.push(String(x)) },
        isModelExecutable: async () => true, readCatalogs: async () => providerCatalogs,
        containmentDeps: containmentFake(), verifyClaudeReadOnlySandbox: async () => ({ verified: true }), verifyCodexReadOnlySandbox: async () => ({ verified: true }),
        readTeamRoute: async (args, routeDeps) => args.launchProtocol !== undefined ? readTeamRoute(args, routeDeps)
          : { decision: 'ROUTED', role: args.role, provider: launch.provider, model: { modelId: launch.model } },
        spawn: () => { const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
          queueMicrotask(() => { child.stdout.end('ok\n'); child.stderr.end(''); child.emit('close', 0, null); }); return child; }, ...deps });
    return { code, errors: errors.join('') };
  };
  const ledger = async () => (await readFile(launchLedgerPath(home, root), 'utf8').catch(() => '')).split('\n').filter(Boolean).map(JSON.parse);
  return { root, home, addTask, write, gate, exec, ledger, state: (id = 'task-1', deps = {}) => computeTaskState(home, root, id, { models, ...deps }) };
}

// ---- (a) same provider, different physical model, no critical requirement: accepted and labelled alternative --------------------------------------
test('(a) the Reviewer of the author provider on a different model is admitted at the alternative level, labelled honestly', async t => {
  const w = await world(t);
  for (const role of ['Reviewer', 'Quality Lead', 'Security Reviewer']) {
    const gate = await w.gate(role, 'codex', 'gpt-b', modest);
    assert.equal(gate.decision, ADMISSION_DECISIONS.ADMITTED, `${role}: ${gate.reason}`);
    assert.deepEqual(gate.independence, ALTERNATIVE, role);
    assert.deepEqual(gate.excludedProviders, ['codex']);
  }
});

test('(a) exec launches the same-provider review on a different model and records it', async t => {
  const w = await world(t);
  const ran = await w.exec();
  assert.equal(ran.code, 0, ran.errors);
  assert.equal((await w.ledger()).filter(row => row.source === 'launch' && row.adapterId === 'codex' && row.role === 'Reviewer' && row.modelId === 'gpt-b').length, 1);
});

// ---- (b) the author's own model by physical identity: aliases and effort variants are the same model ---------------------------------------------
test('(b) the author model, its effort variant and its dated alias stay pending (acceptance of that task only)', async t => {
  const codex = await world(t);
  for (const model of ['gpt-a', 'gpt-a-high']) {
    const gate = await codex.gate('Reviewer', 'codex', model, modest);
    assert.equal(gate.decision, ADMISSION_DECISIONS.WAIT, model);
    assert.equal(gate.independence, undefined, model);
  }
  const claude = await world(t, { writer: { adapterId: 'claude', modelId: 'claude-haiku-4-5' } });
  const alias = await claude.gate('Quality Lead', 'claude', 'claude-haiku-4-5-20251001', modest);
  assert.equal(alias.decision, ADMISSION_DECISIONS.WAIT);
  const ran = await codex.exec({ model: 'gpt-a-high' });
  assert.notEqual(ran.code, 0);
  assert.match(ran.errors, /WAIT_FOR_INDEPENDENT_REVIEW/);
  assert.equal((await codex.ledger()).filter(row => row.source === 'launch' && row.role === 'Reviewer').length, 0, 'nothing was launched');
});

test('(b) without a model list or without the reviewer model the provider-level refusal stands (fail closed)', async t => {
  const w = await world(t);
  assert.equal((await w.gate('Reviewer', 'codex', 'gpt-b', { ...modest, models: [] })).decision, ADMISSION_DECISIONS.WAIT);
  assert.equal((await w.gate('Reviewer', 'codex', undefined, modest)).decision, ADMISSION_DECISIONS.WAIT);
  assert.equal((await w.gate('Reviewer', 'codex', 'gpt-b', { ...modest, readProjectStrategy: undefined, models: [] })).decision, ADMISSION_DECISIONS.WAIT);
});

test('(b) an author whose model is not recorded makes no same-provider independence claim', async t => {
  const w = await world(t, { writer: { adapterId: 'codex', modelId: undefined } });
  const gate = await w.gate('Reviewer', 'codex', 'gpt-b', modest);
  assert.equal(gate.decision, ADMISSION_DECISIONS.WAIT);
});

// ---- (c) the Security Reviewer with an explicit security-critical requirement ---------------------------------------------------------------------
test('(c) an explicit security-critical requirement keeps the Security Reviewer cross-provider; the Reviewer and the Quality Lead keep the alternative', async t => {
  const w = await world(t);
  const security = await w.gate('Security Reviewer', 'codex', 'gpt-b', critical);
  assert.equal(security.decision, ADMISSION_DECISIONS.WAIT);
  assert.equal(security.independence, undefined);
  for (const role of ['Reviewer', 'Quality Lead']) {
    const gate = await w.gate(role, 'codex', 'gpt-b', critical);
    assert.equal(gate.decision, ADMISSION_DECISIONS.ADMITTED, role);
    assert.deepEqual(gate.independence, ALTERNATIVE, role);
  }
  const ran = await w.exec({ role: 'Security Reviewer' }, critical);
  assert.notEqual(ran.code, 0);
  assert.match(ran.errors, /WAIT_FOR_INDEPENDENT_REVIEW/);
});

// ---- (d) a different provider is accepted as before ------------------------------------------------------------------------------------------------
test('(d) a reviewer outside the author provider is admitted exactly as before, with or without a model', async t => {
  const w = await world(t);
  for (const [model, extra] of [[undefined, {}], ['claude-sonnet-5-5', modest], ['claude-sonnet-5-5', critical]]) {
    for (const role of ['Reviewer', 'Security Reviewer']) {
      const gate = await w.gate(role, 'claude', model, extra);
      assert.equal(gate.decision, ADMISSION_DECISIONS.ADMITTED, `${role} ${model}`);
      assert.equal(gate.independence, undefined);
      assert.equal(gate.reason, 'admitted');
      assert.deepEqual(gate.excludedProviders, ['codex']);
    }
  }
  const ran = await w.exec({ provider: 'claude', model: 'claude-sonnet-5-5' });
  assert.equal(ran.code, 0, ran.errors);
});

// ---- (e) only the affected acceptance is pending -------------------------------------------------------------------------------------------------
test('(e) a refusal on one task leaves the other tasks of the project admitted', async t => {
  const w = await world(t);
  await w.addTask('task-2');
  await w.write('task-2', { adapterId: 'claude', modelId: 'claude-sonnet-5-5' });
  assert.equal((await w.gate('Reviewer', 'codex', 'gpt-a', modest, 'task-1')).decision, ADMISSION_DECISIONS.WAIT);
  const other = await w.gate('Reviewer', 'codex', 'gpt-a', modest, 'task-2');
  assert.equal(other.decision, ADMISSION_DECISIONS.ADMITTED);
  assert.equal(other.independence, undefined);
  const state1 = await w.state('task-1'), state2 = await w.state('task-2');
  assert.equal(state1.state, 'WAIT_FOR_INDEPENDENT_REVIEW');
  assert.equal(state2.state, 'WAIT_FOR_INDEPENDENT_REVIEW');
  assert.deepEqual([state1.reasons, state2.reasons], [['no_review'], ['no_review']]);
});

// ---- (f) the author never accepts their own work; the task state agrees with the gate --------------------------------------------------------------
test('(f) the task state credits a same-provider review on a different model and never the author model', async t => {
  const verdictFor = async (w, model) => {
    const ran = await w.exec({ model });
    assert.equal(ran.code, 0, ran.errors);
    const launch = (await w.ledger()).findLast(row => row.source === 'launch' && row.role === 'Reviewer');
    await runVerdictCli({ agent: 'kairo-codex', result: 'pass', executionId: launch.executionId, cwd: w.root, json: true },
      { homeDir: w.home, resolveRoot: async () => w.root, log() {},
        evaluateReviewAdmission: args => evaluateReviewAdmission({ ...args, model, models }) });
    return w.state();
  };
  const accepted = await verdictFor(await world(t), 'gpt-b');
  assert.deepEqual([accepted.state, accepted.reasons], ['REVIEWED_PENDING_PROVENANCE', ['provisional_not_acceptance']], JSON.stringify(accepted));
  assert.deepEqual(accepted.review.independence, ALTERNATIVE);
  // Another model of the author provider, then the author's own model recorded by a review row: the state never credits it.
  const own = await world(t);
  await appendLaunchRecord(own.home, own.root, { role: 'Reviewer', agent: 'Reviewer', adapterId: 'codex', modelId: 'gpt-a-high', taskId: 'task-1', executionId: 'exec-0000-0090' });
  await appendOutcomeRecord(own.home, own.root, { role: 'Reviewer', agent: 'Reviewer', adapterId: 'codex', modelId: 'gpt-a-high', status: 'completed', taskId: 'task-1', executionId: 'exec-0000-0090' });
  const refused = await own.state();
  assert.equal(refused.state, 'WAIT_FOR_INDEPENDENT_REVIEW');
  assert.ok(refused.reasons.includes('review_provider_excluded'), refused.reasons.join());
});

// ---- (g) to (k): the real verdict path (launch-ledger) and the task-state CLI judge by the ladder, not by the provider's name ---------------------------
// No evaluateReviewAdmission wrapper here (test (f) simulates the ledger that way): the ledger calls the gate itself and reads the model list on its own.
const verdictThrough = async (w, { provider = 'codex', model, role = 'Reviewer', extra = {} } = {}) => {
  const ran = await w.exec({ provider, model, role }, extra);
  const launch = (await w.ledger()).findLast(row => row.source === 'launch' && row.role === role);
  return { ran, launch };
};
const recordVerdict = async (w, launch, deps = {}) => {
  const row = await runVerdictCli({ agent: launch.agent, result: 'pass', executionId: launch.executionId, cwd: w.root, json: true },
    { homeDir: w.home, resolveRoot: async () => w.root, log() {}, readCatalogs: async () => providerCatalogs, ...deps });
  return { row, state: await w.state('task-1') };
};

test('(g) a same-provider review on a different physical model, recorded through launch-ledger, is admitted and labelled alternative', async t => {
  const w = await world(t);
  const { ran, launch } = await verdictThrough(w, { model: 'gpt-b' });
  assert.equal(ran.code, 0, ran.errors);
  const { row, state } = await recordVerdict(w, launch, modest);
  assert.equal(row.admission.decision, ADMISSION_DECISIONS.ADMITTED, JSON.stringify(row.admission));
  assert.deepEqual(row.admission.independence, ALTERNATIVE);
  assert.deepEqual([state.state, state.reasons], ['REVIEWED_PENDING_PROVENANCE', ['provisional_not_acceptance']], JSON.stringify(state));
});

test('(h) the alias or effort variant of the author model recorded through launch-ledger stays WAIT', async t => {
  const w = await world(t);
  // The exec gate refuses the author's model, so the launch is recorded as a row a caller outside the gate could have written.
  await appendLaunchRecord(w.home, w.root, { role: 'Reviewer', agent: 'kairo-codex', adapterId: 'codex', modelId: 'gpt-a-high', taskId: 'task-1', executionId: 'exec-0000-0091' });
  await appendOutcomeRecord(w.home, w.root, { role: 'Reviewer', agent: 'kairo-codex', adapterId: 'codex', modelId: 'gpt-a-high', status: 'completed', taskId: 'task-1', executionId: 'exec-0000-0091' });
  const { row, state } = await recordVerdict(w, { agent: 'kairo-codex', executionId: 'exec-0000-0091' }, modest);
  assert.equal(row.admission.decision, ADMISSION_DECISIONS.WAIT);
  assert.equal(row.admission.independence, undefined);
  assert.equal(state.state, 'WAIT_FOR_INDEPENDENT_REVIEW');
});

test('(i) the Security Reviewer with an explicit security-critical requirement stays WAIT through launch-ledger', async t => {
  const w = await world(t);
  await appendLaunchRecord(w.home, w.root, { role: 'Security Reviewer', agent: 'kairo-codex', adapterId: 'codex', modelId: 'gpt-b', taskId: 'task-1', executionId: 'exec-0000-0092' });
  await appendOutcomeRecord(w.home, w.root, { role: 'Security Reviewer', agent: 'kairo-codex', adapterId: 'codex', modelId: 'gpt-b', status: 'completed', taskId: 'task-1', executionId: 'exec-0000-0092' });
  const { row, state } = await recordVerdict(w, { agent: 'kairo-codex', executionId: 'exec-0000-0092' }, critical);
  assert.equal(row.admission.decision, ADMISSION_DECISIONS.WAIT);
  assert.equal(row.admission.independence, undefined);
  assert.equal(state.state, 'WAIT_FOR_INDEPENDENT_REVIEW');
});

test('(j) the task-state CLI credits a same-provider different-model review and stays denied without a model list', async t => {
  const w = await world(t);
  const { ran, launch } = await verdictThrough(w, { model: 'gpt-b' });
  assert.equal(ran.code, 0, ran.errors);
  await recordVerdict(w, launch, modest);
  const cli = async deps => {
    const out = [];
    const result = await runTaskStateCli({ taskId: 'task-1', cwd: w.root, json: true }, { homeDir: w.home, resolveRoot: async () => w.root, log: x => out.push(x), error() {}, ...deps });
    return { result, out };
  };
  const accepted = await cli({ readCatalogs: async () => providerCatalogs, ...modest });
  assert.equal(accepted.result.state, 'REVIEWED_PENDING_PROVENANCE', JSON.stringify(accepted.result));
  assert.deepEqual(accepted.result.review.independence, ALTERNATIVE);
  const denied = await cli({ readCatalogs: async () => [], ...modest });
  assert.equal(denied.result.state, 'WAIT_FOR_INDEPENDENT_REVIEW');
  assert.ok(denied.result.reasons.includes('review_provider_excluded'), denied.result.reasons.join());
  const unreadable = await cli({ readCatalogs: async () => { throw new Error('no catalog'); }, ...modest });
  assert.equal(unreadable.result.state, 'WAIT_FOR_INDEPENDENT_REVIEW');
});

test('(k) a cross-provider verdict is recorded exactly as before and never reads a model list', async t => {
  const w = await world(t);
  const { ran, launch } = await verdictThrough(w, { provider: 'claude', model: 'claude-sonnet-5-5' });
  assert.equal(ran.code, 0, ran.errors);
  const { row, state } = await recordVerdict(w, launch, { readCatalogs: async () => { throw new Error('model list read for a cross-provider review'); } });
  assert.deepEqual(row.admission, { state: 'active', decision: ADMISSION_DECISIONS.ADMITTED, reason: 'admitted', excludedProviders: ['codex'] });
  const out = [];
  const cli = await runTaskStateCli({ taskId: 'task-1', cwd: w.root, json: true }, { homeDir: w.home, resolveRoot: async () => w.root, log: x => out.push(x), error() {},
    readCatalogs: async () => { throw new Error('model list read for a cross-provider review'); } });
  assert.deepEqual([cli.state, state.state], ['REVIEWED_PENDING_PROVENANCE', 'REVIEWED_PENDING_PROVENANCE']);
  assert.equal(cli.review.independence, undefined);
});

// ---- (l) to (o): independent review findings F1 to F3 (SHA fa82e0058): the gate fails closed ------------------------------------------------------
// A reviewer or author model the model list does not hold is no "different physical model": nothing proves it is another model, so the refusal stands.
const strategyFilePath = (w) => join(harnessHomePaths(w.home).sessionsDir, projectKeyForPath(w.root), 'project-strategy.json');

test('(l) a reviewer model that is unknown or an alias the model list does not hold stays WAIT; a listed different model stays ADMITTED', async t => {
  const w = await world(t, { writer: { adapterId: 'claude', modelId: 'claude-sonnet-5-5' } });
  for (const model of ['unknown-xyz', 'sonnet', 'claude-sonnet-5-5[1m]']) {
    const gate = await w.gate('Reviewer', 'claude', model, modest);
    assert.equal(gate.decision, ADMISSION_DECISIONS.WAIT, `${model}: ${gate.reason}`);
    assert.equal(gate.independence, undefined, model);
  }
  const listed = await w.gate('Reviewer', 'claude', 'claude-haiku-4-5', modest);
  assert.equal(listed.decision, ADMISSION_DECISIONS.ADMITTED, listed.reason);
  assert.deepEqual(listed.independence, ALTERNATIVE);
  const dated = await w.gate('Reviewer', 'claude', 'claude-haiku-4-5-20251001', modest);
  assert.equal(dated.decision, ADMISSION_DECISIONS.ADMITTED, dated.reason);
  // An author model the list does not hold cannot be proven different from the reviewer either.
  const unlistedAuthor = await world(t, { writer: { adapterId: 'codex', modelId: 'gpt-zzz' } });
  assert.equal((await unlistedAuthor.gate('Reviewer', 'codex', 'gpt-b', modest)).decision, ADMISSION_DECISIONS.WAIT);
});

test('(l) a free-form launch-ledger row on an unlisted model stays WAIT through the verdict path and the task state', async t => {
  for (const [id, model] of [['exec-0000-0093', 'unknown-xyz'], ['exec-0000-0094', 'gpt-a[1m]']]) {
    const w = await world(t);
    await appendLaunchRecord(w.home, w.root, { role: 'Reviewer', agent: 'kairo-codex', adapterId: 'codex', modelId: model, taskId: 'task-1', executionId: id });
    await appendOutcomeRecord(w.home, w.root, { role: 'Reviewer', agent: 'kairo-codex', adapterId: 'codex', modelId: model, status: 'completed', taskId: 'task-1', executionId: id });
    const { row, state } = await recordVerdict(w, { agent: 'kairo-codex', executionId: id }, modest);
    assert.equal(row.admission.decision, ADMISSION_DECISIONS.WAIT, model);
    assert.equal(row.admission.independence, undefined, model);
    assert.equal(state.state, 'WAIT_FOR_INDEPENDENT_REVIEW', model);
    assert.ok(state.reasons.includes('review_provider_excluded'), `${model}: ${state.reasons.join()}`);
  }
});

// ---- (m) F2: an unreadable strategy fails closed for the Security Reviewer only ---------------------------------------------------------------------
test('(m) a strategy file that exists but does not parse refuses the Security Reviewer; an absent strategy is unchanged', async t => {
  const w = await world(t);
  // No strategy file: no requirement is declared, as before.
  assert.equal((await w.gate('Security Reviewer', 'codex', 'gpt-b')).decision, ADMISSION_DECISIONS.ADMITTED);
  for (const content of ['{ not json', JSON.stringify({ schema: 'kairo.project-strategy/v0', status: 'active' })]) {
    await mkdir(dirname(strategyFilePath(w)), { recursive: true });
    await writeFile(strategyFilePath(w), content);
    const security = await w.gate('Security Reviewer', 'codex', 'gpt-b');
    assert.equal(security.decision, ADMISSION_DECISIONS.WAIT, `${content}: ${security.reason}`);
    assert.equal(security.independence, undefined);
    for (const role of ['Reviewer', 'Quality Lead']) {
      const gate = await w.gate(role, 'codex', 'gpt-b');
      assert.equal(gate.decision, ADMISSION_DECISIONS.ADMITTED, `${role}: ${gate.reason}`);
    }
  }
});

test('(m) a real, valid project strategy declaring a low security requirement admits the Security Reviewer on a different model of the author provider', async t => {
  // Written through the store's public writer, read back through the default reader (no injected readProjectStrategy): a valid strategy file exists and
  // parses, so it is never "unreadable", and its requirement (3, below the explicit security-critical level 5) leaves the Security Reviewer on the alternative.
  const w = await world(t);
  const { writeProjectStrategy, readProjectStrategy } = await import('../src/global/team/project-strategy-store.js');
  await writeProjectStrategy(w.home, w.root, { status: 'active', approvedAt: '2026-11-06T00:00:00.000Z', demandAssessment: { levels: { actionsAndSecurity: 3 } } });
  const stored = await readProjectStrategy(w.home, w.root);
  assert.equal(stored?.demandAssessment?.levels?.actionsAndSecurity, 3, 'the written strategy is valid and readable');
  const security = await w.gate('Security Reviewer', 'codex', 'gpt-b');
  assert.equal(security.decision, ADMISSION_DECISIONS.ADMITTED, security.reason);
  assert.deepEqual(security.independence, ALTERNATIVE);
  assert.deepEqual(security.excludedProviders, ['codex']);
});

// ---- (n) F3: the two authorship guards of the same-provider decision --------------------------------------------------------------------------------
test('(n) one of several authors of the provider without a recorded model makes no same-provider independence claim', async t => {
  const w = await world(t);
  await w.write('task-1', { adapterId: 'codex', modelId: undefined });
  const gate = await w.gate('Reviewer', 'codex', 'gpt-b', modest);
  assert.equal(gate.decision, ADMISSION_DECISIONS.WAIT, gate.reason);
  assert.equal(gate.independence, undefined);
});

test('(n) incomplete authorship (a writer with no identified provider) makes no same-provider independence claim', async t => {
  const w = await world(t);
  await w.write('task-1', { modelId: 'gpt-x' });
  const gate = await w.gate('Reviewer', 'codex', 'gpt-b', modest);
  assert.equal(gate.decision, ADMISSION_DECISIONS.WAIT, gate.reason);
  assert.equal(gate.independence, undefined);
  assert.deepEqual(gate.authorshipGaps, ['unknown_provider_writer']);
});
