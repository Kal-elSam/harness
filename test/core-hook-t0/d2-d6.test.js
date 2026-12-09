// T0 items 1-3: the harness invokes the real core without models, captures stdout, stderr and exit codes, and exercises
// the D2 and D6 scenarios through the real current entry points. Expected answers are recorded as OBSERVED; where they
// differ from the V2.2 target rows the difference is asserted explicitly so the report can quote it. No directive exists
// in the core yet (decideLaunch and kairo.launch-directive/v1 are not implemented), so none is expected or simulated here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { world, runCore, scratch, initRepo, CODEX, CLAUDE, CONTRACT, scratchPaths, WORKTREE } from './harness.js';
import { guardActiveCheckouts } from './guard.js';

guardActiveCheckouts();

const hasDirectiveShape = json => ['directive', 'protocolVersion', 'reasonCode', 'schema', 'stamps'].filter(key => json && key in json);

test('item 1-2: the real core runs from this worktree, in scratch, and its outputs and errors are captured', async () => {
  const dirs = await scratch('capture');
  await initRepo(dirs.project);
  const version = runCore(dirs, ['--help']);
  assert.equal(version.status, 0);
  assert.match(version.stdout, /kairo/i);
  // A usage error: exit code and stderr or stdout are captured, nothing is thrown.
  const bad = runCore(dirs, ['team', 'route', '--cwd', dirs.project, '--json']);
  assert.equal(bad.status, 1);
  assert.equal(bad.json.decision, 'ERROR');
  assert.equal(bad.json.code, 'missing_role');
  const unknown = runCore(dirs, ['team', 'route', '--role', 'Reviewer', '--cwd', dirs.project, '--json']);
  assert.equal(typeof unknown.status, 'number');
  assert.equal(unknown.signal, null);
  // A non-repository cwd is an error the harness captures as well.
  const nonRepo = runCore(dirs, ['team', 'admission', 'status', '--json', '--cwd', dirs.tmp], { cwd: dirs.tmp });
  assert.notEqual(nonRepo.status, 0);
  assert.match(nonRepo.stderr + nonRepo.stdout, /Git repository/);
  // The child ran under scratch: the home paths the core derives live inside the scratch root, never the real HOME.
  const status = runCore(dirs, ['team', 'admission', 'status', '--json', '--cwd', dirs.project]);
  assert.ok(status.json.path.startsWith(dirs.harness), status.json.path);
  assert.ok(!status.json.path.startsWith(WORKTREE));
  assert.ok(scratchPaths.includes(dirs.root));
});

test('D2 (target: keep the original, continuity): unlinked Reviewer, no qualified alternative, original provider not restricted', async () => {
  // Only the original Reviewer provider is in the pool, so nothing else qualifies.
  const w = await world('d2', { pools: { Reviewer: [CLAUDE], Builder: [CODEX] } });
  const observed = {};
  for (const [name, contract] of [['absent', null], ['active', CONTRACT]]) {
    if (contract) await w.setContract(contract);
    observed[name] = { role: w.roleRoute('Reviewer'), agentNoTask: w.hookRoute('team-reviewer-codex') };
    for (const run of Object.values(observed[name])) assert.equal(run.stderr, '', JSON.stringify(run));
  }
  for (const state of Object.values(observed)) {
    assert.equal(state.role.status, 0);
    assert.equal(state.role.json.decision, 'ROUTED');
    assert.equal(state.role.json.provider, 'claude', 'the approved Reviewer provider is kept');
    // Without a task the hook declares nothing to link: the core adds no exclusion list and no contract stamp.
    assert.equal('excludedProviders' in state.role.json, false);
    assert.equal('admissionContract' in state.role.json, false);
    assert.deepEqual(hasDirectiveShape(state.role.json), [], 'the current core emits no launch directive');
  }
  assert.deepEqual(observed.absent.role.json, observed.active.role.json, 'an active file does not change an unlinked route');
  // The hook argv with a task marker whose task does not exist in the project (absent identity) behaves the same way.
  await w.setContract(CONTRACT);
  const absentIdentity = w.roleRoute('Reviewer', { task: false });
  const ghost = (await import('./harness.js')).runCore(w.dirs, ['team', 'route', '--role', 'Reviewer', '--cwd', w.dirs.project, '--json', '--host', 'claude-code', '--task-id=no-such-task', '--admission-contract', '1']);
  assert.equal(ghost.status, 0);
  assert.equal(ghost.json.decision, 'ROUTED');
  assert.equal(ghost.json.provider, absentIdentity.json.provider);
  // Observed difference from the target rows: the core answers a route, not a directive with reasonCode and stamps.
  assert.equal('reasonCode' in ghost.json, false);
});

test('D6 (target: deny WAIT_FOR_INDEPENDENT_REVIEW): linked Reviewer, no candidate qualifies or all are excluded', async () => {
  const w = await world('d6');
  await w.setContract(CONTRACT);
  await w.recordWriter('codex', 'gpt-a', 1);
  await w.recordWriter('claude', 'son-a', 2);
  const route = w.roleRoute('Reviewer', { task: true });
  assert.equal(route.status, 0);
  assert.equal(route.json.decision, 'WAIT_FOR_INDEPENDENT_REVIEW');
  assert.deepEqual(route.json.excludedProviders, ['claude', 'codex']);
  assert.equal(route.json.provider, null);
  assert.equal(route.json.taskId, w.taskId);
  assert.equal(route.json.admissionContract, 'active');
  assert.deepEqual(hasDirectiveShape(route.json), [], 'the current core emits no launch directive (observed difference from the target rows)');
});

test('D6 variant: only the original provider qualifies and it wrote for the task', async () => {
  const w = await world('d6-one', { team: [['Builder', CODEX], ['Reviewer', CODEX]], pools: { Reviewer: [CODEX], Builder: [CODEX] } });
  // S121: the Reviewer on the Builder provider is only lifted from the legacy veto by an effective activation.
  await w.setContract({ ...CONTRACT, activation: { protocolVersions: ['kairo.launch-directive/v1'], consumers: ['hook', 'team-exec', 'service-route'], activatedAt: '2026-11-06T00:00:00.000Z' } });
  await w.recordWriter('codex', 'gpt-a', 1);
  const route = w.roleRoute('Reviewer', { task: true });
  assert.equal(route.json.decision, 'WAIT_FOR_INDEPENDENT_REVIEW');
  assert.deepEqual(route.json.excludedProviders, ['codex']);
});

test('D6 contrast: a qualified independent provider exists, so the linked Reviewer is routed away from the writer', async () => {
  const w = await world('d6-contrast');
  await w.setContract(CONTRACT);
  await w.recordWriter('codex', 'gpt-a', 1);
  const route = w.roleRoute('Reviewer', { task: true });
  assert.equal(route.json.decision, 'ROUTED');
  assert.equal(route.json.provider, 'claude');
  assert.deepEqual(route.json.excludedProviders, ['codex']);
});

test('D6 with the contract inactive: the same linked inputs earn no exclusion (route unchanged)', async () => {
  const w = await world('d6-inactive');
  await w.recordWriter('codex', 'gpt-a', 1);
  await w.recordWriter('claude', 'son-a', 2);
  const route = w.roleRoute('Reviewer', { task: true });
  assert.equal(route.json.decision, 'ROUTED');
  assert.equal('excludedProviders' in route.json, false);
});
