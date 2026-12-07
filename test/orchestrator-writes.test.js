import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveOrchestratorWrites } from '../src/global/team/orchestrator-writes.js';
import { projectKeyForPath } from '../src/global/next/project-key.js';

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

test('explicit direct is permitted only for proven inactive absent or disabled admission', async () => {
  for (const reason of ['absent', 'disabled']) {
    for (const [global, project] of [[{ orchestratorWrites: 'direct' }, null], [null, { orchestratorWrites: 'direct' }]]) {
      const result = await resolve(dependencies(global, project, { state: 'inactive', reason }));
      assert.equal(result.mode, 'direct');
      assert.equal(result.projectRoot, root);
      assert.equal(result.projectKey, projectKeyForPath(root));
    }
  }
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
