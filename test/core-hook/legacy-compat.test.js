// Legacy compatibility pins (S112 criterion 6). Without an explicit negotiation the existing commands answer exactly as
// before: the activation record and the new protocol change none of their bytes. (The byte comparison against the base
// commit is a differential run outside the repository, reported in odd/t1/core-hook-t1-report.md; committed tests never read git history.)
import test from 'node:test';
import assert from 'node:assert/strict';
import { matrixWorld, BUILDER_TEAM, ACTIVE, runCore } from './helpers.js';

const noActivation = (({ activation, ...rest }) => rest)(ACTIVE);
const route = (w, ...extra) => runCore(w.dirs, ['team', 'route', '--cwd', w.dirs.project, '--json', '--host', 'claude-code', ...extra]);

test('team route: an activation record in the contract file changes no legacy output byte, stdout, stderr or exit code', async () => {
  const w = await matrixWorld('legacy-route', { team: BUILDER_TEAM });
  const argvs = [['--role', 'Builder'], ['--agent', 'team-builder'], ['--role', 'Builder', '--task-id', 'task-1', '--admission-contract', '1'], ['--role', 'Builder', '--provider', 'codex']];
  await w.setContract(noActivation);
  const before = argvs.map(a => { const r = route(w, ...a); return { status: r.status, stdout: r.stdout, stderr: r.stderr }; });
  await w.setContract(ACTIVE);
  const after = argvs.map(a => { const r = route(w, ...a); return { status: r.status, stdout: r.stdout, stderr: r.stderr }; });
  assert.deepEqual(after, before);
  for (const r of after) { assert.equal(r.status, 0); assert.equal(JSON.parse(r.stdout).schema, undefined, 'no directive in a legacy answer'); }
});

test('team route without negotiation never answers with a directive or an envelope, whatever the contract state', async () => {
  const w = await matrixWorld('legacy-states', { team: BUILDER_TEAM });
  for (const contract of [ACTIVE, { ...ACTIVE, enabled: false }, '{not json']) {
    await w.setContract(contract);
    const r = route(w, '--role', 'Builder', '--admission-contract', '1');
    const json = JSON.parse(r.stdout);
    assert.equal(json.schema, undefined);
    assert.equal(json.state, undefined);
    assert.equal(json.decision, 'ROUTED');
  }
});

test('team admission status: the activation record is never surfaced, so its output keeps the v1 fields', async () => {
  const w = await matrixWorld('legacy-status');
  const status = runCore(w.dirs, ['team', 'admission', 'status', '--json', '--cwd', w.dirs.project]);
  assert.equal(status.status, 0);
  assert.deepEqual(Object.keys(status.json).sort(), ['action', 'activatedAt', 'coreCommit', 'path', 'pluginVersion', 'reason', 'state']);
});

test('team task-state keeps its shape for a linked task', async () => {
  const w = await matrixWorld('legacy-task-state');
  const r = runCore(w.dirs, ['team', 'task-state', '--task-id', 'task-1', '--json', '--cwd', w.dirs.project]);
  assert.equal(r.status, 0);
  assert.deepEqual(Object.keys(r.json), ['taskId', 'state', 'reasons', 'admissionContract', 'authorship', 'review', 'overlappingUnattributed']);
  assert.equal(r.json.authorship.taskIdStatus, 'linked');
});
