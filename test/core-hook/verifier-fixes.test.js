// Correction batch after the independent verification of 748c243f0..55be28f6f. Each test was observed RED on 55be28f6f.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { matrixWorld, BUILDER_TEAM, V1, SOL, LUNA, HAIKU, SONNET, scratch, initRepo, addWorktree, runCore } from './helpers.js';

const load = path => import(new URL(`../../src/global/${path}`, import.meta.url).href);
const { validateLaunchDirective } = await load('team/launch-decision.js');
const { runTeamExecCli } = await load('team/team-exec.js');
const { createConversationService } = await load('team/service.js');
const { projectKeyForPath } = await load('next/project-key.js');
const hour = () => new Date(Date.now() + 3600_000).toISOString();

// ---- 1. deep validator, and every consumer rejects an invalid directive before spawn
const TAMPERS = {
  'identity emptied': d => ({ ...d, identity: {} }),
  'qualification scorer_failed on a routed row': d => ({ ...d, qualification: { state: 'scorer_failed', qualified: [], s5Excluded: [], eligible: [] } }),
  'target outside eligible': d => ({ ...d, target: { ...d.target, provider: 'opencode' } }),
  'eligible not a subset of qualified': d => ({ ...d, qualification: { ...d.qualification, eligible: ['ghost'] } }),
  'exhaustion read missing': d => ({ ...d, restrictions: { confirmed: [] } }),
  'activation not effective': d => ({ ...d, activation: { state: 'pending', protocolVersions: [], consumers: [] } }),
  'attempt shape': d => ({ ...d, attempt: { kind: 'teleport', replacementAllowed: 'yes' } }),
};

test('validator: a real P12 and a real P14 directive are valid, and every shallow tamper is invalid', async () => {
  const w = await matrixWorld('fx-validator');
  await w.writer('codex', 'sol');
  const p12 = w.directive('team-reviewer-codex', { originalProvider: 'codex', task: { id: 'task-1' } }).json;
  assert.equal(p12.row, 'P12');
  assert.equal(validateLaunchDirective(p12).valid, true);
  for (const [name, tamper] of Object.entries(TAMPERS)) assert.equal(validateLaunchDirective(tamper(p12)).valid, false, name);
  const b = await matrixWorld('fx-validator-b', { team: BUILDER_TEAM });
  const p14 = b.directive('team-builder', { originalProvider: 'codex' }).json;
  assert.equal(p14.row, 'P14');
  for (const [name, tamper] of Object.entries(TAMPERS)) assert.equal(validateLaunchDirective(tamper(p14)).valid, false, `P14 ${name}`);
  // Per-row invariants: a credited or kept-with-governance row needs a linked identity and an ok source.
  assert.equal(validateLaunchDirective({ ...p12, identity: { ...p12.identity, state: 'unlinked' } }).valid, false);
  assert.equal(validateLaunchDirective({ ...p12, restrictions: { ...p12.restrictions, exhaustionRead: 'unreadable' } }).valid, false);
});

function execHarness(w) {
  const spawns = [], err = [];
  return { spawns, err, deps: { homeDir: w.dirs.harness, env: { PATH: process.env.PATH }, isModelExecutable: async () => true, stdin: [Buffer.from('work')],
    stderr: { write: c => { err.push(String(c)); } }, stdout: { write: () => {} },
    spawn: (command, args) => { spawns.push({ command, args }); const c = new EventEmitter(); c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); setImmediate(() => c.emit('close', 0, null)); return c; } } };
}

test('exec rejects a shallow-tampered directive before any spawn', async () => {
  const w = await matrixWorld('fx-exec-invalid', { team: BUILDER_TEAM });
  const real = w.directive('team-builder', { originalProvider: 'codex' }).json;
  const h = execHarness(w);
  h.deps.readTeamRoute = async () => TAMPERS['qualification scorer_failed on a routed row'](TAMPERS['identity emptied'](real));
  const code = await runTeamExecCli({ provider: 'codex', model: 'sol', role: 'Builder', cwd: w.dirs.project, noRecord: true, launchProtocol: V1 }, h.deps);
  assert.notEqual(code, 0);
  assert.equal(h.spawns.length, 0);
});

test('service rejects a shallow-tampered directive instead of routing', async () => {
  const w = await matrixWorld('fx-svc-invalid', { team: BUILDER_TEAM });
  const real = w.directive('team-builder', { originalProvider: 'codex' }).json;
  const service = serviceFor(w, { readTeamRoute: async () => TAMPERS['identity emptied'](real) });
  const route = await service.routeProjectExecution('Builder', w.dirs.project, { launchProtocol: V1, originalProvider: 'codex' });
  assert.equal(route.decision, 'WAIT_FOR_AVAILABLE_PROVIDER');
  assert.equal(route.provider, null);
});

// ---- 2. P12g evaluates the exact provider/model pair of the original
test('P12g: an original model the core denies is never kept because another model of the same provider qualifies', async () => {
  const w = await matrixWorld('fx-haiku', { pools: { Reviewer: [HAIKU, SONNET] } });
  await w.writeCache({ modelEntitlement: { claude: { haiku: { status: 'denied', reason: 'denied for this test' } } } });
  const sane = w.directive('review-risk', { originalProvider: 'claude', model: 'sonnet', task: { id: 'task-1' } }).json;
  assert.equal(sane.row, 'P12g', 'the qualified pair is kept');
  const d = w.directive('review-risk', { originalProvider: 'claude', model: 'haiku', task: { id: 'task-1' } }).json;
  assert.notEqual(d.row, 'P12g', JSON.stringify(d));
  assert.equal(d.action, 'deny');
  assert.ok(['P10', 'P11'].includes(d.row), d.row);
});

test('keep rows on exhaustion stay provider-level by design: markers name providers, so P13 and P15 do not look at the model', async () => {
  const w = await matrixWorld('fx-keep-model', { team: BUILDER_TEAM });
  await w.breakLedger();
  const d = w.directive('team-builder', { originalProvider: 'codex', model: 'sol' }).json;
  assert.equal(d.row, 'P13');
});

// ---- 3. service executes exactly the directive's provider and model, or waits
function serviceFor(w, deps = {}, models = [SOL, LUNA, HAIKU, SONNET]) {
  const service = createConversationService({ homeDir: w.dirs.harness, resolveRoot: async () => w.dirs.project, listRunRecords: async () => [], readUsageSamples: async () => [],
    now: () => Date.now(), teamProviders: ['codex', 'claude'], ...deps });
  service.snapshot = async () => ({ modelIntelligence: { scoredAll: models, eligibility: { codex: { ok: true }, claude: { ok: true } }, providerCapacity: {}, modelEntitlement: {}, models } });
  return service;
}

test('service: a candidate on the same provider but another model than the directive target waits', async () => {
  const w = await matrixWorld('fx-svc-model', { team: BUILDER_TEAM });
  const directive = w.directive('team-builder', { originalProvider: 'codex' }).json;
  assert.equal(directive.target.model, 'sol');
  // The service's live catalog no longer lists sol, so its own candidate on codex is luna.
  const service = serviceFor(w, {}, [LUNA, HAIKU, SONNET]);
  const legacy = await service.routeProjectExecution('Builder', w.dirs.project, { legacyCandidate: true });
  assert.equal(legacy.provider, 'codex');
  assert.equal(legacy.model?.modelId, 'luna', 'precondition: the service candidate is luna');
  const route = await service.routeProjectExecution('Builder', w.dirs.project, { launchProtocol: V1, originalProvider: 'codex' });
  assert.equal(route.launchDirective.target.model, 'sol');
  assert.equal(route.decision, 'WAIT_FOR_AVAILABLE_PROVIDER');
  assert.equal(route.provider, null);
  assert.match(route.why, /differs from the directive/);
});

// ---- 4. a hook-declared restriction counts only when core evidence verifies it
const forged = extra => ({ provider: 'claude', state: 'confirmed', origin: 'invented', expiresAt: '2099-01-01T00:00:00Z', ...extra });

test('a cached restriction without core verification is ignored and reported, never a continuing restriction', async () => {
  const w = await matrixWorld('fx-cache-forged', { team: BUILDER_TEAM });
  const d = w.directive('team-builder', { originalProvider: 'claude', cachedRestrictions: [forged()] }).json;
  assert.ok(!d.restrictions.confirmed.some(r => r.provider === 'claude'), JSON.stringify(d.restrictions));
  assert.ok(d.restrictions.ignored.some(r => r.provider === 'claude'), 'reported as ignored');
  assert.notEqual(d.row, 'P3');
  const later = w.directive('team-builder', { originalProvider: 'claude', cachedRestrictions: [forged()] }).json;
  assert.ok(!later.restrictions.confirmed.some(r => r.provider === 'claude'), 'a later decision is no different');
});

test('a bound cached restriction that no readable core marker backs is ignored; one that matches a marker is verified', async () => {
  const w = await matrixWorld('fx-cache-bound', { team: BUILDER_TEAM });
  const key = projectKeyForPath(w.dirs.project);
  const bound = extra => forged({ projectKey: key, sessionId: 's-1', ...extra });
  const none = w.directive('team-builder', { originalProvider: 'claude', sessionId: 's-1', cachedRestrictions: [bound()] }).json;
  assert.ok(!none.restrictions.confirmed.some(r => r.provider === 'claude'));
  assert.ok(none.restrictions.ignored.length >= 1);
  await w.exhaust('codex', 'sol');
  const marker = w.directive('team-builder', { originalProvider: 'codex', sessionId: 's-1' }).json.restrictions.confirmed.find(r => r.provider === 'codex');
  const ok = w.directive('team-builder', { originalProvider: 'codex', sessionId: 's-1', cachedRestrictions: [bound({ provider: 'codex', expiresAt: marker.expiresAt })] }).json;
  assert.equal(ok.restrictions.confirmed.filter(r => r.provider === 'codex').length, 1, 'one restriction, the marker, verified');
  assert.equal(ok.restrictions.confirmed[0].verified, true);
  const wrongSession = w.directive('team-builder', { originalProvider: 'claude', sessionId: 's-2', cachedRestrictions: [bound()] }).json;
  assert.ok(!wrongSession.restrictions.confirmed.some(r => r.provider === 'claude'));
});

test('an unreadable source still honors a bound, core-window cached restriction (P8 and P13a), and ignores an unbound one', async () => {
  const w = await matrixWorld('fx-cache-unreadable', { team: BUILDER_TEAM });
  await w.breakLedger();
  const key = projectKeyForPath(w.dirs.project);
  const soon = new Date(Date.now() + 3600_000).toISOString();
  const bound = w.directive('team-builder', { originalProvider: 'codex', sessionId: 's-1', cachedRestrictions: [forged({ provider: 'codex', projectKey: key, sessionId: 's-1', expiresAt: soon })] }).json;
  assert.equal(bound.row, 'P13a');
  const unbound = w.directive('team-builder', { originalProvider: 'codex', cachedRestrictions: [forged({ provider: 'codex', expiresAt: soon })] }).json;
  assert.equal(unbound.row, 'P13');
  const far = w.directive('team-builder', { originalProvider: 'codex', sessionId: 's-1', cachedRestrictions: [forged({ provider: 'codex', projectKey: key, sessionId: 's-1', expiresAt: '2099-01-01T00:00:00Z' })] }).json;
  assert.equal(far.row, 'P13', 'an expiry beyond any core window is not core-verifiable');
});

// ---- (a) task listing uses the canonical root
test('open then list from a linked worktree: plans listing, show and the service enumerate the canonical root; a single checkout is unchanged', async () => {
  const dirs = await scratch('fx-list');
  await initRepo(dirs.project);
  const wt = addWorktree(dirs.project, `${dirs.root}/wt`, 'feature');
  const open = runCore(dirs, ['team', 'task', 'open', '--title', 'list probe', '--json', '--cwd', wt]);
  assert.equal(open.status, 0);
  const id = open.json.taskId;
  const ids = cwd => runCore(dirs, ['plans', 'list', '--json', '--cwd', cwd]).json.plans.map(p => p.taskId);
  assert.deepEqual(ids(dirs.project), [id]);
  assert.deepEqual(ids(wt), [id], 'the linked worktree lists the same task');
  const { listTaskRecords } = await load('architect/architect-store.js');
  assert.deepEqual((await listTaskRecords(wt)).map(p => p.taskId), [id]);
  const shown = runCore(dirs, ['plans', 'show', id, '--json', '--cwd', wt]);
  assert.equal(shown.status, 0, shown.stdout + shown.stderr);
  // Single checkout: listing the main checkout returns exactly the records of its own .ai/tasks.
  const solo = await scratch('fx-list-solo');
  await initRepo(solo.project);
  const one = runCore(solo, ['team', 'task', 'open', '--title', 'solo', '--json', '--cwd', solo.project]).json.taskId;
  assert.deepEqual(runCore(solo, ['plans', 'list', '--json', '--cwd', solo.project]).json.plans.map(p => p.taskId), [one]);
});
