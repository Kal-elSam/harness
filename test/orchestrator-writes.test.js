import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { DIRECT_MODE_DISABLED_REASON, resolveOrchestratorWrites } from '../src/global/team/orchestrator-writes.js';
import { projectKeyForPath } from '../src/global/next/project-key.js';
import { getGlobalProfilePath, getProjectProfilePath, loadGlobalProfile, loadProjectProfile } from '../src/global/profile.js';
import { ADMISSION_CONTRACT_SCHEMA, admissionContractPath, resolveAdmissionState } from '../src/global/team/admission-contract.js';

const root = '/tmp/l2b-policy-project';
function dependencies(globalProfile, projectProfile, admission = { state: 'inactive', reason: 'absent' }) {
  return {
    resolveRoot: async () => root,
    loadGlobalProfile: async () => globalProfile,
    loadProjectProfile: async () => projectProfile,
    resolveAdmissionState: async (_home, _root, options) => {
      assert.equal(options.declared, true);
      return admission;
    },
  };
}
const resolve = deps => resolveOrchestratorWrites({ cwd: root, homeDir: '/tmp/l2b-policy-home' }, deps);

test('missing direct authorization denies by default', async () => {
  assert.equal((await resolve(dependencies(null, null))).mode, 'delegate');
  assert.equal((await resolve(dependencies({}, {}))).mode, 'delegate');
});

// B1: direct mode is disabled until its guarantees are proven. Even an explicit direct profile with a proven absent or disabled
// admission contract answers delegate, with one stable reason, and keeps the field shape and the identity.
test('explicit direct with absent or disabled admission still answers delegate: direct mode is disabled', async () => {
  for (const reason of ['absent', 'disabled']) {
    for (const [global, project] of [[{ orchestratorWrites: 'direct' }, null], [null, { orchestratorWrites: 'direct' }], [{ orchestratorWrites: 'direct' }, { orchestratorWrites: 'direct' }]]) {
      const result = await resolve(dependencies(global, project, { state: 'inactive', reason }));
      assert.deepEqual(result, { mode: 'delegate', reason: DIRECT_MODE_DISABLED_REASON, projectRoot: root, projectKey: projectKeyForPath(root) });
    }
  }
  assert.equal(DIRECT_MODE_DISABLED_REASON, 'direct mode is disabled until its guarantees are proven');
});

// B1 with real files: a profile file on disk that says direct (global, project, or both), with the admission contract absent or
// written as disabled, never yields direct from the real loaders and the real admission reader.
async function realScene(t) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'orchestrator-writes-real-')));
  t.diagnostic(`scratch: ${home} (removed after test)`);
  t.after(() => rm(home, { recursive: true, force: true }));
  const cwd = join(home, 'project');
  await mkdir(cwd);
  execFileSync('git', ['init', '-q', cwd]);
  return { home, cwd };
}
const writeJson = async (path, value) => { await mkdir(dirname(path), { recursive: true }); await writeFile(path, JSON.stringify(value)); };

for (const admission of ['absent', 'disabled']) for (const where of ['global', 'project', 'both']) {
  test(`real profile files: ${where} orchestratorWrites direct with admission ${admission} answers delegate`, async t => {
    const { home, cwd } = await realScene(t);
    if (where !== 'project') await writeJson(getGlobalProfilePath(home), { orchestratorWrites: 'direct' });
    if (where !== 'global') await writeJson(getProjectProfilePath(cwd), { orchestratorWrites: 'direct' });
    if (admission === 'disabled') await writeJson(admissionContractPath(home, cwd), { schema: ADMISSION_CONTRACT_SCHEMA, contract: 1, enabled: false });
    assert.deepEqual(await resolveAdmissionState(home, cwd, { declared: true }), { state: 'inactive', reason: admission });
    assert.equal((await loadGlobalProfile(home))?.orchestratorWrites, where === 'project' ? undefined : 'direct');
    assert.equal((await loadProjectProfile(cwd))?.orchestratorWrites, where === 'global' ? undefined : 'direct');
    const result = await resolveOrchestratorWrites({ cwd, homeDir: home });
    assert.deepEqual(result, { mode: 'delegate', reason: DIRECT_MODE_DISABLED_REASON, projectRoot: cwd, projectKey: projectKeyForPath(cwd) });
  });
}

// L2B: a null argument never throws, and a reason never carries raw error text from a profile, the identity or the admission reader.
test('resolveOrchestratorWrites(null) answers delegate and never throws', async () => {
  const result = await resolveOrchestratorWrites(null);
  assert.equal(result.mode, 'delegate');
  assert.equal(typeof result.reason, 'string');
  assert.deepEqual(Object.keys(result).sort(), ['mode', 'projectKey', 'projectRoot', 'reason']);
  assert.equal((await resolveOrchestratorWrites(null, null)).mode, 'delegate');
});

test('a profile read error gives a fixed reason that never forwards the raw error text', async () => {
  const secret = 'Invalid profile file at /home/u/.harness/profile.json: cannot be read (EACCES): token=abc123';
  for (const key of ['loadGlobalProfile', 'loadProjectProfile', 'resolveAdmissionState']) {
    const deps = dependencies({ orchestratorWrites: 'direct' }, null);
    deps[key] = async () => { throw new Error(secret); };
    const result = await resolve(deps);
    assert.deepEqual(result, { mode: 'delegate', reason: 'policy could not be read', projectRoot: root, projectKey: projectKeyForPath(root) });
  }
  const identity = await resolve({ ...dependencies(null, null), resolveRoot: async () => { throw new Error(secret); } });
  assert.deepEqual(identity, { mode: 'delegate', reason: 'project identity unavailable', projectRoot: null, projectKey: null });
});

test('a real unreadable profile file gives the fixed reason, not the loader message', async t => {
  const { home, cwd } = await realScene(t);
  await writeJson(getGlobalProfilePath(home), { orchestratorWrites: 'direct' });
  await mkdir(dirname(getProjectProfilePath(cwd)), { recursive: true });
  await writeFile(getProjectProfilePath(cwd), '{ not json');
  await assert.rejects(loadProjectProfile(cwd), /Invalid profile file at/);
  const result = await resolveOrchestratorWrites({ cwd, homeDir: home });
  assert.deepEqual(result, { mode: 'delegate', reason: 'policy could not be read', projectRoot: cwd, projectKey: projectKeyForPath(cwd) });
});

test('restrictive and invalid profiles prevail over a direct profile', async () => {
  for (const [global, project] of [
    [{ orchestratorWrites: 'delegate' }, { orchestratorWrites: 'direct' }],
    [{ orchestratorWrites: 'direct' }, { orchestratorWrites: 'delegate' }],
    [{ orchestratorWrites: 'invalid' }, { orchestratorWrites: 'direct' }],
    [{ orchestratorWrites: 'direct' }, { orchestratorWrites: null }],
  ]) assert.equal((await resolve(dependencies(global, project))).mode, 'delegate');
});

test('unknown, invalid, active and incomplete admission deny direct', async () => {
  for (const admission of [
    { state: 'invalid', reason: 'corrupt' }, { state: 'active', reason: 'enabled' },
    { state: 'unknown' }, { state: 'inactive', reason: 'capability_not_declared' },
    { state: 'inactive' }, null,
  ]) assert.equal((await resolve(dependencies({ orchestratorWrites: 'direct' }, null, admission))).mode, 'delegate');
});

test('identity, profile and admission errors deny direct', async () => {
  for (const key of ['resolveRoot', 'loadGlobalProfile', 'loadProjectProfile', 'resolveAdmissionState']) {
    const deps = dependencies({ orchestratorWrites: 'direct' }, null);
    deps[key] = async () => { throw new Error('unavailable'); };
    assert.equal((await resolve(deps)).mode, 'delegate');
  }
});
