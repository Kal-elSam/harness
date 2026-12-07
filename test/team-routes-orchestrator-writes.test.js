import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

// At this base no profile can say direct, so the real resolver always answers delegate.
test('routes JSON answers delegate with the real resolver when no profile says direct', async t => {
  const f = await fixture(t);
  const { plan } = await routes(f);
  assert.equal(plan.orchestratorWrites.mode, 'delegate');
  assert.equal(plan.orchestratorWrites.reason, 'no explicit direct authorization');
  assert.equal(process.exitCode ?? 0, 0);
});

test('routes JSON reports what the resolver answers, a direct answer included', async t => {
  const f = await fixture(t);
  const { plan } = await routes(f, true, directDeps(f.cwd));
  assert.deepEqual(plan.orchestratorWrites, {
    mode: 'direct', reason: 'explicit direct authorization (admission contract absent)', projectRoot: f.cwd, projectKey: projectKeyForPath(f.cwd),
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
