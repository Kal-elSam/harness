import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { getGlobalProfilePath, getProjectProfilePath } from '../src/global/profile.js';
import { runTeamCli } from '../src/global/team/team-cli.js';
import { projectKeyForPath } from '../src/global/next/project-key.js';
import { fixture } from './team-route-fixture.test.js';

async function routes(f, json = true, deps = {}) {
  const lines = [];
  const plan = await runTeamCli({ teamAction: 'routes', cwd: f.cwd, json }, { homeDir: f.home, log: line => lines.push(line), ...deps });
  return { plan, text: lines.join('\n') };
}

const directDeps = root => ({
  resolveRoot: async () => root,
  loadGlobalProfile: async () => ({ orchestratorWrites: 'direct' }),
  loadProjectProfile: async () => null,
  resolveAdmissionState: async () => ({ state: 'inactive', reason: 'absent' }),
});

// Rule 1: the JSON answer of the routes command carries the write policy of the orchestrating session.
test('routes JSON carries orchestratorWrites with mode, reason, projectRoot and projectKey', async t => {
  const f = await fixture(t);
  const { plan, text } = await routes(f);
  assert.deepEqual(JSON.parse(text), plan);
  assert.deepEqual(Object.keys(plan.orchestratorWrites).sort(), ['mode', 'projectKey', 'projectRoot', 'reason']);
  assert.equal(plan.orchestratorWrites.projectRoot, f.cwd);
  assert.equal(plan.orchestratorWrites.projectKey, projectKeyForPath(f.cwd));
  assert.equal(typeof plan.orchestratorWrites.reason, 'string');
});

test('routes JSON answers delegate with the real resolver when no profile says direct', async t => {
  const f = await fixture(t);
  const { plan } = await routes(f);
  assert.equal(plan.orchestratorWrites.mode, 'delegate');
  assert.equal(plan.orchestratorWrites.reason, 'no explicit direct authorization');
  assert.equal(process.exitCode ?? 0, 0);
});

// B1: direct mode is disabled until its guarantees are proven. A resolver input that meets every direct condition still reports delegate.
test('routes JSON reports delegate with the disabled reason when every direct condition holds', async t => {
  const f = await fixture(t);
  const { plan } = await routes(f, true, directDeps(f.cwd));
  assert.deepEqual(plan.orchestratorWrites, {
    mode: 'delegate', reason: 'direct mode is disabled until its guarantees are proven', projectRoot: f.cwd, projectKey: projectKeyForPath(f.cwd),
  });
});

// B1 through the real command and real files: profile files on disk that say direct, with no admission contract, answer delegate.
test('kairo team routes --json with real direct profile files answers delegate with the disabled reason and exit 0', async t => {
  const f = await fixture(t);
  await f.cache();
  for (const path of [getGlobalProfilePath(f.home), getProjectProfilePath(f.cwd)]) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify({ orchestratorWrites: 'direct' }));
  }
  const env = { ...process.env, HOME: f.home, HARNESS_HOME: f.home, CODEX_HOME: join(f.home, 'codex'), GIT_CEILING_DIRECTORIES: f.home };
  const result = spawnSync(process.execPath, [resolve('bin/kairo.js'), 'team', 'routes', '--json', '--cwd', f.cwd], { encoding: 'utf8', env });
  assert.equal(result.status, 0, result.stderr);
  const answer = JSON.parse(result.stdout);
  assert.equal('ok' in answer, false);
  assert.deepEqual(answer.orchestratorWrites, {
    mode: 'delegate', reason: 'direct mode is disabled until its guarantees are proven', projectRoot: f.cwd, projectKey: projectKeyForPath(f.cwd),
  });
});

test('routes JSON outside a Git repository answers delegate with a null root and key', async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'team-routes-nogit-')));
  t.after(() => rm(home, { recursive: true, force: true }));
  const previous = process.exitCode;
  t.after(() => { process.exitCode = previous; });
  const { plan } = await routes({ home, cwd: home });
  assert.equal(plan.orchestratorWrites.mode, 'delegate');
  assert.equal(plan.orchestratorWrites.projectRoot, null);
  assert.equal(plan.orchestratorWrites.projectKey, null);
});

// The error path keeps printing the field as a diagnostic, next to ok false.
test('the routes error answer carries orchestratorWrites next to ok false', async t => {
  const f = await fixture(t);
  const previous = process.exitCode;
  t.after(() => { process.exitCode = previous; });
  const lines = [];
  const error = await runTeamCli({ teamAction: 'routes', cwd: join(f.home, 'missing-dir'), json: true }, { homeDir: f.home, log: line => lines.push(line) });
  assert.equal(error.ok, false);
  assert.equal(error.action, 'routes');
  assert.equal(error.orchestratorWrites.mode, 'delegate');
  assert.deepEqual(JSON.parse(lines.at(-1)), error);
  assert.equal(process.exitCode, 1);
});

// Previous behavior: the text view and every pre-existing field are unchanged.
test('routes text output does not print the write policy and the existing fields keep their shape', async t => {
  const f = await fixture(t);
  await f.cache();
  const { text } = await routes(f, false);
  assert.match(text, /^Master Orchestrator \(session model\)/);
  assert.doesNotMatch(text, /orchestratorWrites|delegate|direct/);
  const { plan } = await routes(f);
  assert.deepEqual(Object.keys(plan), ['status', 'rows', 'fingerprint', 'orchestrator', 'escalation', 'orchestratorWrites']);
});
