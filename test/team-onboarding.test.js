import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, rm, readFile, writeFile, chmod, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { projectKeyForPath } from '../src/global/next/project-key.js';
import { asks as onboardingAsks, runTeamOnboardingCli } from '../src/global/team/onboarding.js';
import { writeAtomicJson } from '../src/global/runtime/write-atomic-json.js';
import { withLedgerTransaction } from '../src/global/team/launch-ledger.js';
import { execFileSync, spawnSync } from 'node:child_process';
import { tree } from './team-route-fixture.test.js';
import { writeProjectStrategy } from '../src/global/team/project-strategy-store.js';
import { harnessHomePaths } from '../src/global/paths.js';

const asks = {
  not_git: ['Git repository', 'git init'],
  no_team: ['no approved Kairo team', 'session default model', 'Work can start now', 'kairo team analysts', 'kairo team analyze --analyst CHOICE --yes', 'kairo team show', 'approval', 'kairo team approve --yes'],
  suggested: ['not approved', 'review and approve', 'kairo team show', 'kairo team approve --yes'],
  stale: ['stale', 're-analyze', 'kairo team analysts', 'kairo team analyze --analyst CHOICE --yes'],
};

for (const state of ['not_git', 'no_team', 'suggested', 'stale', 'active']) {
  test(`onboarding CLI reports ${state} without changing project state`, async t => {
    const home = await realpath(await mkdtemp(join(tmpdir(), 'team-onboarding-')));
    t.diagnostic(`scratch: ${home} (removed after test)`);
    t.after(() => rm(home, { recursive: true, force: true }));
    const cwd = join(home, 'project');
    await mkdir(cwd);
    if (state !== 'not_git') execFileSync('git', ['init', '-q', cwd]);
    if (['suggested', 'stale', 'active'].includes(state)) {
      await writeProjectStrategy(home, cwd, { status: state, projectTeam: [] });
    } else {
      // These two states are the ones a readable default team replaces (default_team, tested in team-onboarding-default.test.js):
      // an invalid persisted Codex evidence file makes the default team read report an error, so the previous state and text stay.
      await mkdir(dirname(harnessHomePaths(home).codexModelsLastGoodPath), { recursive: true });
      await writeFile(harnessHomePaths(home).codexModelsLastGoodPath, '{not json');
    }
    const before = await tree(home);
    const result = spawnSync(process.execPath, [resolve('bin/kairo.js'), 'team', 'onboarding', '--json', '--cwd', cwd], {
      encoding: 'utf8', env: { ...process.env, HOME: home, HARNESS_HOME: home, CODEX_HOME: join(home, 'codex'), GIT_CEILING_DIRECTORIES: home },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    assert.deepEqual(await tree(home), before, 'onboarding is read-only');
    const value = JSON.parse(result.stdout);
    assert.equal(value.ok, true);
    assert.equal(value.state, state);
    if (state === 'active') assert.equal(value.ask, null);
    else {
      assert.equal(typeof value.ask, 'string');
      assert.ok(!value.ask.includes('\n'), 'ask is one paragraph');
      for (const text of asks[state]) assert.ok(value.ask.includes(text), `ask includes ${text}`);
    }
  });
}

// Onboarding is information: it never asks the model to stop and wait. Every scenario below runs the real CLI with HOME and HARNESS_HOME
// in a scratch directory and no provider.
async function scene(t, state = 'no_team') {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'team-onboarding-record-')));
  t.after(async () => { await chmod(join(home, '.harness', 'sessions'), 0o755).catch(() => {}); await rm(home, { recursive: true, force: true }); });
  const cwd = join(home, 'project');
  await mkdir(cwd);
  if (state !== 'not_git') execFileSync('git', ['init', '-q', cwd]);
  if (['suggested', 'stale', 'active'].includes(state)) await writeProjectStrategy(home, cwd, { status: state, projectTeam: [] });
  await mkdir(dirname(harnessHomePaths(home).codexModelsLastGoodPath), { recursive: true });
  await writeFile(harnessHomePaths(home).codexModelsLastGoodPath, '{not json');
  const env = { ...process.env, HOME: home, HARNESS_HOME: home, CODEX_HOME: join(home, 'codex'), GIT_CEILING_DIRECTORIES: home };
  const run = (flags = [], at = cwd) => {
    const result = spawnSync(process.execPath, [resolve('bin/kairo.js'), 'team', 'onboarding', '--json', ...flags, '--cwd', at], { encoding: 'utf8', env });
    return { status: result.status, stderr: result.stderr, value: result.stdout ? JSON.parse(result.stdout) : null };
  };
  const recordPath = (at = cwd) => join(home, '.harness', 'sessions', projectKeyForPath(at), 'onboarding.json');
  return { home, cwd, run, recordPath };
}
const exists = path => access(path).then(() => true, () => false);

test('O1 no onboarding text asks for an answer or tells the model to wait', async t => {
  for (const state of ['not_git', 'no_team', 'suggested', 'stale']) {
    const { run } = await scene(t, state);
    const { value } = run();
    assert.equal(value.state, state);
    assert.ok(!value.ask.includes('Before any other work'), state);
    assert.ok(!/\b(?:ask the user|question|wait|On yes|On no|do not ask again)\b/i.test(value.ask), `${state}: ${value.ask}`);
    assert.ok(value.ask.includes('Work can start now'), state);
  }
});

test('O2 without flags the answer has only ok, state and ask and no file is created', async t => {
  const { home, run } = await scene(t, 'no_team');
  const before = await tree(home);
  const result = run();
  assert.equal(result.status, 0);
  assert.equal(result.value.state, 'no_team');
  assert.deepEqual(await tree(home), before);
});

for (const state of ['no_team', 'not_git']) test(`O3 --record-ask in two processes answers the text, then null (${state})`, async t => {
  const { run, recordPath, cwd } = await scene(t, state);
  const first = run(['--record-ask']);
  assert.equal(first.status, 0);
  assert.equal(first.value.state, state);
  assert.equal(typeof first.value.ask, 'string');
  const second = run(['--record-ask']);
  assert.equal(second.status, 0);
  assert.equal(second.value.ask, null);
  const record = JSON.parse(await readFile(recordPath(cwd), 'utf8'));
  assert.equal(record.schema, 'kairo.onboarding/v1');
  assert.deepEqual(Object.keys(record.shownStates), [state]);
  assert.ok(Number.isFinite(Date.parse(record.shownStates[state])));
});

// L2A: the record keeps every state already shown, not only the last one, so a state shown before an intermediate one stays silent.
test('O5b a state shown before an intermediate state is not shown again, and the record keeps both states', async t => {
  const { run, cwd, home, recordPath } = await scene(t, 'no_team');
  assert.equal(typeof run(['--record-ask']).value.ask, 'string');
  await writeProjectStrategy(home, cwd, { status: 'suggested', projectTeam: [] });
  assert.equal(typeof run(['--record-ask']).value.ask, 'string');
  const strategyFile = join(harnessHomePaths(home).sessionsDir, projectKeyForPath(cwd), 'project-strategy.json');
  assert.equal(await exists(strategyFile), true);
  await rm(strategyFile);
  const back = run(['--record-ask']);
  assert.equal(back.status, 0, back.stderr);
  assert.equal(back.value.state, 'no_team');
  assert.equal(back.value.ask, null);
  const record = JSON.parse(await readFile(recordPath(), 'utf8'));
  assert.deepEqual(Object.keys(record.shownStates).sort(), ['no_team', 'suggested']);
  for (const at of Object.values(record.shownStates)) assert.ok(Number.isFinite(Date.parse(at)));
});

test('a legacy record with one shown state keeps that state silent and is extended with the new one', async t => {
  const { cwd, path, deps } = await concurrentRecordScene(t);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify({ schema: 'kairo.onboarding/v1', shown: { state: 'no_team', shownAt: '2026-01-01T00:00:00.000Z' } }));
  assert.equal((await runTeamOnboardingCli({ cwd, json: true, recordAsk: true }, deps)).ask, null);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { schema: 'kairo.onboarding/v1', shown: { state: 'no_team', shownAt: '2026-01-01T00:00:00.000Z' } });
});

// L2A: the two default team variants (with and without Git) are distinct states in the record.
test('the default team without Git and with Git are recorded and shown as distinct states', async t => {
  const { cwd, path, deps } = await concurrentRecordScene(t);
  const preset = async () => ({ ok: true, recommended: [{ launch: { launchable: true } }], provisional: [], authorization: { granted: false } });
  const noGit = { ...deps, readDefaultPreset: preset, resolveRoot: async () => { throw new Error(`Architect requires a Git repository: ${cwd}`); } };
  const withGit = { ...deps, readDefaultPreset: preset };
  const first = await runTeamOnboardingCli({ cwd, json: true, recordAsk: true }, noGit);
  assert.equal(first.state, 'default_team');
  assert.equal(first.ask, onboardingAsks.default_team_no_git);
  const second = await runTeamOnboardingCli({ cwd, json: true, recordAsk: true }, withGit);
  assert.equal(second.state, 'default_team');
  assert.equal(second.ask, onboardingAsks.default_team);
  assert.equal((await runTeamOnboardingCli({ cwd, json: true, recordAsk: true }, noGit)).ask, null);
  assert.equal((await runTeamOnboardingCli({ cwd, json: true, recordAsk: true }, withGit)).ask, null);
  const record = JSON.parse(await readFile(path, 'utf8'));
  assert.deepEqual(Object.keys(record.shownStates).sort(), ['default_team', 'default_team_no_git']);
});

// L2A: a legacy record that says default_team is ambiguous (old no-Git notices were saved as default_team too), so it suppresses neither
// variant: each may show once more, then the record keeps the variant actually shown.
const defaultPreset = async () => ({ ok: true, recommended: [{ launch: { launchable: true } }], provisional: [], authorization: { granted: false } });
for (const variant of ['default_team', 'default_team_no_git']) {
  test(`a legacy default_team record suppresses neither variant: upgrade path to ${variant}`, async t => {
    const { cwd, path, deps } = await concurrentRecordScene(t);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify({ schema: 'kairo.onboarding/v1', shown: { state: 'default_team', shownAt: '2026-01-01T00:00:00.000Z' } }));
    const run = { ...deps, readDefaultPreset: defaultPreset,
      ...(variant === 'default_team_no_git' ? { resolveRoot: async () => { throw new Error(`Architect requires a Git repository: ${cwd}`); } } : {}) };
    const first = await runTeamOnboardingCli({ cwd, json: true, recordAsk: true }, run);
    assert.equal(first.state, 'default_team');
    assert.equal(first.ask, onboardingAsks[variant]);
    assert.equal((await runTeamOnboardingCli({ cwd, json: true, recordAsk: true }, run)).ask, null);
    const record = JSON.parse(await readFile(path, 'utf8'));
    assert.equal(record.schema, 'kairo.onboarding/v1');
    assert.deepEqual(Object.keys(record.shownStates), [variant]);
    assert.equal(record.shown, undefined);
  });
}

// L2A: decline and record-ask serialize on one shared lock that depends on neither record's contents, so a record-ask never emits advice
// after a concurrent decline was persisted, and an unreadable shown record never blocks a decline.
test('decline and record-ask take the same shared lock, independent of either record', async t => {
  const { cwd, path, deps } = await concurrentRecordScene(t);
  const locked = [];
  const spy = { ...deps, withLedgerTransaction: async (target, fn) => { locked.push(target); return withLedgerTransaction(target, fn); } };
  await runTeamOnboardingCli({ cwd, json: true, recordAsk: true }, spy);
  await runTeamOnboardingCli({ cwd, json: true, decline: true }, spy);
  const shared = join(dirname(path), 'onboarding-records');
  assert.deepEqual(locked, [shared, shared]);
  assert.equal(await exists(shared), false);
  const decision = JSON.parse(await readFile(path.replace('onboarding.json', 'onboarding-decline.json'), 'utf8'));
  assert.ok(Number.isFinite(Date.parse(decision.declined.declinedAt)));
  assert.equal((await runTeamOnboardingCli({ cwd, json: true, recordAsk: true }, deps)).ask, null);
});

test('O4 a linked worktree of the same repository reuses the project record', async t => {
  const { run, cwd, home } = await scene(t, 'no_team');
  execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init']);
  const linked = join(home, 'linked');
  execFileSync('git', ['-C', cwd, 'worktree', 'add', '-q', linked]);
  assert.equal(typeof run(['--record-ask']).value.ask, 'string');
  assert.equal(run(['--record-ask'], linked).value.ask, null);
});

test('O5 a change from no_team to suggested shows one new text, then null', async t => {
  const { run, cwd, home } = await scene(t, 'no_team');
  assert.equal(run(['--record-ask']).value.state, 'no_team');
  await writeProjectStrategy(home, cwd, { status: 'suggested', projectTeam: [] });
  const changed = run(['--record-ask']);
  assert.equal(changed.value.state, 'suggested');
  assert.equal(typeof changed.value.ask, 'string');
  assert.equal(run(['--record-ask']).value.ask, null);
});

test('O6 --decline silences --record-ask, and a shown record alone is not a decline', async t => {
  const declined = await scene(t, 'no_team');
  assert.equal(declined.run(['--decline']).status, 0);
  assert.equal(declined.run(['--record-ask']).value.ask, null);
  const record = JSON.parse(await readFile(declined.recordPath().replace('onboarding.json', 'onboarding-decline.json'), 'utf8'));
  assert.ok(Number.isFinite(Date.parse(record.declined.declinedAt)));
  assert.equal(record.shown, undefined);
  const shown = await scene(t, 'no_team');
  shown.run(['--record-ask']);
  assert.equal(JSON.parse(await readFile(shown.recordPath(), 'utf8')).declined, undefined);
});

// L2A: a record-ask whose record cannot be written fails with a clear message and a non-zero exit, never a silent success.
test('O7 an unwritable record directory fails --record-ask with a clear message and a non-zero exit', async t => {
  const { home, run, recordPath } = await scene(t, 'no_team');
  await mkdir(join(home, '.harness', 'sessions'), { recursive: true });
  await chmod(join(home, '.harness', 'sessions'), 0o555);
  const result = run(['--record-ask']);
  assert.notEqual(result.status, 0);
  assert.equal(result.value, null);
  assert.match(result.stderr, /Could not persist the onboarding record\./);
  assert.equal(await exists(recordPath()), false);
});

test('O8 a corrupt record still answers the text with exit 0', async t => {
  const { home, cwd, run, recordPath } = await scene(t, 'no_team');
  await mkdir(join(home, '.harness', 'sessions', projectKeyForPath(cwd)), { recursive: true });
  await writeFile(recordPath(), '{ not json');
  const result = run(['--record-ask']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(typeof result.value.ask, 'string');
});

test('O9 an active team has no text and leaves no record', async t => {
  const { run, recordPath } = await scene(t, 'active');
  const result = run(['--record-ask']);
  assert.equal(result.status, 0);
  assert.equal(result.value.state, 'active');
  assert.equal(result.value.ask, null);
  assert.equal(await exists(recordPath()), false);
});

// F5: the texts stay informative and non-blocking, and say that the explicit commands run only with the explicit authorization of the user.
test('F5 each onboarding text carries the authorization clause, stays under its budget and stays non-blocking', () => {
  const budgets = JSON.parse(readFileSync(new URL('./fixtures/context-budget.json', import.meta.url), 'utf8')).components;
  const clause = {
    not_git: 'git init runs only with the explicit authorization of the user',
    no_team: 'The analysis and the team approval run only with the explicit authorization of the user',
    suggested: 'The team approval runs only with the explicit authorization of the user',
    stale: 'The analysis and the team approval run only with the explicit authorization of the user',
  };
  assert.deepEqual(Object.keys(onboardingAsks).slice(0, 4), Object.keys(clause));
  for (const [state, ask] of Object.entries(onboardingAsks).slice(0, 4)) {
    assert.ok(ask.includes(clause[state]), `${state}: ${ask}`);
    const bytes = Buffer.byteLength(ask, 'utf8');
    assert.ok(bytes <= budgets[`router-onboarding-ask:${state}`].budgetBytes, `${state}: ${bytes} bytes`);
    assert.ok(ask.includes('Work can start now'), state);
    assert.ok(!ask.includes('\n'), state);
    assert.ok(!ask.includes('Before any other work'), state);
    assert.ok(!/\b(?:ask the user|question|wait|On yes|On no|do not ask again)\b/i.test(ask), `${state}: ${ask}`);
  }
});

async function concurrentRecordScene(t) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'onboarding-transaction-')));
  t.after(() => rm(home, { recursive: true, force: true }));
  const cwd = join(home, 'project');
  await mkdir(cwd);
  const path = join(home, '.harness', 'sessions', projectKeyForPath(cwd), 'onboarding.json');
  const deps = { homeDir: home, resolveRoot: async () => cwd, readDefaultPreset: async () => ({ ok: false }), log: () => {} };
  return { cwd, path, deps };
}

test('concurrent record-ask calls emit the same state only once', async t => {
  const { cwd, deps } = await concurrentRecordScene(t);
  const results = await Promise.all(Array.from({ length: 8 }, () => runTeamOnboardingCli({ cwd, json: true, recordAsk: true }, deps)));
  assert.equal(results.filter(result => typeof result.ask === 'string').length, 1);
  assert.equal(results.filter(result => result.ask === null).length, 7);
});

test('concurrent decline and record-ask preserve the explicit decline', async t => {
  const { cwd, path, deps } = await concurrentRecordScene(t);
  await Promise.all([
    runTeamOnboardingCli({ cwd, json: true, decline: true }, deps),
    ...Array.from({ length: 5 }, () => runTeamOnboardingCli({ cwd, json: true, recordAsk: true }, deps)),
  ]);
  const record = JSON.parse(await readFile(path.replace('onboarding.json', 'onboarding-decline.json'), 'utf8'));
  assert.ok(Number.isFinite(Date.parse(record.declined.declinedAt)));
  assert.equal((await runTeamOnboardingCli({ cwd, json: true, recordAsk: true }, deps)).ask, null);
});

test('invalid record schemas and malformed decline values cannot silence onboarding', async t => {
  const { cwd, path, deps } = await concurrentRecordScene(t);
  await mkdir(dirname(path), { recursive: true });
  for (const record of [
    { schema: 'other', declined: { declinedAt: '2026-01-01T00:00:00.000Z' } },
    { schema: 'kairo.onboarding/v1', declined: {} },
    { schema: 'kairo.onboarding/v1', declined: { declinedAt: 'invalid' }, shown: { state: 'no_team', shownAt: 'invalid' } },
    { schema: 'other', shown: { state: 'no_team', shownAt: '2026-01-01T00:00:00.000Z' } },
  ]) {
    await writeFile(path, JSON.stringify(record));
    assert.equal(typeof (await runTeamOnboardingCli({ cwd, json: true, recordAsk: true }, deps)).ask, 'string');
    assert.equal(JSON.parse(await readFile(path, 'utf8')).schema, 'kairo.onboarding/v1');
  }
});

test('a decline succeeds and persists when the shown record is unreadable', async t => {
  const { cwd, path, deps } = await concurrentRecordScene(t);
  const lines = [];
  await mkdir(path, { recursive: true });
  const result = await runTeamOnboardingCli({ cwd, json: true, decline: true }, { ...deps, log: line => lines.push(line) });
  assert.equal(result.ok, true);
  assert.equal(result.ask, null);
  assert.deepEqual(lines.map(line => JSON.parse(line)), [result]);
  const decision = JSON.parse(await readFile(path.replace('onboarding.json', 'onboarding-decline.json'), 'utf8'));
  assert.equal(decision.schema, 'kairo.onboarding/v1');
  assert.ok(Number.isFinite(Date.parse(decision.declined.declinedAt)));
  assert.equal((await runTeamOnboardingCli({ cwd, json: true, recordAsk: true }, deps)).ask, null);
});

test('a failed decline write and a failed record-ask write are both reported, and neither logs an answer', async t => {
  const { cwd, path, deps } = await concurrentRecordScene(t);
  const lines = [];
  const failing = { ...deps, log: line => lines.push(line), writeAtomicJson: async () => { throw new Error('disk unavailable'); } };
  await assert.rejects(runTeamOnboardingCli({ cwd, json: true, decline: true }, failing), /Could not persist the onboarding decline/);
  await assert.rejects(runTeamOnboardingCli({ cwd, json: true, recordAsk: true }, failing), (error) => {
    assert.equal(error.message, 'Could not persist the onboarding record.');
    assert.match(String(error.cause?.message), /disk unavailable/);
    return true;
  });
  assert.deepEqual(lines, []);
  assert.equal(await exists(path), false);
});

// With one lock, the decline waits for the record-ask in flight: the advice it emits precedes the decline, and the next one is silent.
test('a delayed shown write cannot replace a persisted decline', async t => {
  const { cwd, path, deps } = await concurrentRecordScene(t);
  let resume, observed;
  const started = new Promise(resolve => { observed = resolve; });
  const paused = new Promise(resolve => { resume = resolve; });
  const delayed = { ...deps, writeAtomicJson: async (target, value) => {
    assert.equal(target, path);
    observed();
    await paused;
    await writeAtomicJson(target, value);
  } };
  const first = runTeamOnboardingCli({ cwd, json: true, recordAsk: true }, delayed);
  await started;
  const decline = runTeamOnboardingCli({ cwd, json: true, decline: true }, deps);
  resume();
  await decline;
  assert.equal(typeof (await first).ask, 'string');
  assert.equal((await runTeamOnboardingCli({ cwd, json: true, recordAsk: true }, deps)).ask, null);
  const decision = JSON.parse(await readFile(path.replace('onboarding.json', 'onboarding-decline.json'), 'utf8'));
  assert.ok(Number.isFinite(Date.parse(decision.declined.declinedAt)));
});

test('a valid legacy decline in onboarding.json remains effective', async t => {
  const { cwd, path, deps } = await concurrentRecordScene(t);
  await mkdir(dirname(path), { recursive: true });
  const legacy = { schema: 'kairo.onboarding/v1', declined: { declinedAt: '2026-01-01T00:00:00.000Z' } };
  await writeFile(path, JSON.stringify(legacy));
  assert.equal((await runTeamOnboardingCli({ cwd, json: true, recordAsk: true }, deps)).ask, null);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), legacy);
});

test('invalid dedicated decline records do not silence onboarding', async t => {
  const { cwd, path, deps } = await concurrentRecordScene(t);
  const declinePath = path.replace('onboarding.json', 'onboarding-decline.json');
  await mkdir(dirname(path), { recursive: true });
  for (const record of [
    { schema: 'other', declined: { declinedAt: '2026-01-01T00:00:00.000Z' } },
    { schema: 'kairo.onboarding/v1', declined: {} },
  ]) {
    await writeFile(declinePath, JSON.stringify(record));
    await writeFile(path, '{}');
    assert.equal(typeof (await runTeamOnboardingCli({ cwd, json: true, recordAsk: true }, deps)).ask, 'string');
    assert.deepEqual(JSON.parse(await readFile(declinePath, 'utf8')), record);
  }
});
