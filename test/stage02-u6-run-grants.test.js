// Stage 02 Unit 6 open issue 2 (S6): the run-manager launch path (startRun, admitRunLaunch) carries a launch grant from issue to settlement:
// settled when the run exits, when it fails, and by crash recovery (recoverRuns). Real scratch state (the core-hook matrix world), the real
// core decision, a stub child process; no model is ever launched. Admission and the authority are activated only inside each scratch HOME.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { matrixWorld, BUILDER_TEAM, ACTIVE, V1 } from './core-hook/helpers.js';
import { appendObservedWindows } from '../src/global/observability/usage-samples.js';
import { accountLedgerPath, authorityKeyPath, readAuthorityState } from '../src/global/team/launch-authority.js';
import { admitRunLaunch, LAUNCH_AUTHORITY_PROTOCOL, reconcileLaunchAuthority, runExecutionId } from '../src/global/team/launch-gate.js';
import { recoverRuns, startRun } from '../src/global/runtime/run-manager.js';
import { readRunState, writeRunState } from '../src/global/runtime/run-store.js';
import { RUN_STATES } from '../src/global/runtime/run-types.js';
import { resolveExecutionAdapter } from '../src/global/runtime/execution-adapters/index.js';
import { harnessHomePaths, resolveHomeDir } from '../src/global/paths.js';
import { CODEX_CATALOG } from './helpers/billing-world.js';

const MIN = 60000, HOUR = 3600000;
const AUTHORITY = { ...ACTIVE, activation: { ...ACTIVE.activation, protocolVersions: [V1, LAUNCH_AUTHORITY_PROTOCOL] } };
const RUN_MANAGER_URL = pathToFileURL(join(process.cwd(), 'src/global/runtime/run-manager.js')).href;

async function governed(label, { authority = true, quota = true } = {}) {
  const w = await matrixWorld(label, { team: BUILDER_TEAM });
  await w.setContract(authority ? AUTHORITY : ACTIVE);
  // The Codex billing gate validates the launched model against the last good account catalog of the run's home.
  // That home is HARNESS_HOME of the launch environment: the world's home for a worker, this process's scratch home (isolation preload) here.
  const catalog = JSON.stringify({ savedAt: Date.now(), models: [...CODEX_CATALOG, { id: 'sol', displayName: 'Sol', isDefault: false, hidden: false }] });
  for (const home of [w.dirs.harness, resolveHomeDir(process.env)]) {
    const path = harnessHomePaths(home).codexModelsLastGoodPath;
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, catalog);
  }
  if (quota) {
    const now = Date.now();
    await appendObservedWindows(w.dirs.harness, 'codex', [{ window: '5h', remainingPercent: 100, resetsAt: now + 2 * HOUR }, { window: 'weekly', remainingPercent: 100, resetsAt: now + 100 * HOUR }],
      { now: () => now, source: 'codex-app-server' });
  }
  return w;
}

const bytes = async path => { try { return await readFile(path); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } };
const authority = w => ({ account: bytes(accountLedgerPath(w.dirs.harness)), key: bytes(authorityKeyPath(w.dirs.harness)) });
async function snapshot(w) { const a = authority(w); return { account: await a.account, key: await a.key }; }
const state = (w, now) => readAuthorityState({ homeDir: w.dirs.harness, ...(now ? { now } : {}) });
// Availability and preflight are the host machine's (a codex binary, a login); the run mechanics under test are not.
const adapterOf = id => ({ ...resolveExecutionAdapter(id), availability: () => ({ available: true, launchable: true }), preflight: async () => ({ ok: true }) });

function fakeSpawn({ exitCode = 0, onSpawn } = {}) {
  return () => {
    onSpawn?.();
    const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.pid = 4242;
    child.kill = () => child.emit('close', 130);
    setImmediate(() => { child.stdout.emit('data', `${JSON.stringify({ type: 'result', usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } })}\n`); child.emit('close', exitCode); });
    return child;
  };
}

const run = (w, extra = {}) => startRun({ homeDir: w.dirs.harness, agentId: 'codex', model: 'sol', role: 'Builder', task: 'do the work', cwd: w.dirs.project, cliVersion: 'test',
  resolveAdapterImpl: adapterOf, ...extra });

// A child process running startRun (no preload: explicit scratch homes only). `crash` kills it at a run boundary.
const WORKER = `
import { EventEmitter } from 'node:events';
const [url, raw] = process.argv.slice(2);
const a = JSON.parse(raw);
const { startRun } = await import(url);
const { resolveExecutionAdapter } = await import(a.adaptersUrl);
let spawns = 0;
const adapterOf = id => {
  if (a.crash === 'prepare') process.kill(process.pid, 'SIGKILL');
  return { ...resolveExecutionAdapter(id), availability: () => ({ available: true, launchable: true }), preflight: async () => ({ ok: true }) };
};
const spawnImpl = () => {
  spawns++;
  if (a.crash === 'spawn') process.kill(process.pid, 'SIGKILL');
  const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.pid = process.pid; child.kill = () => child.emit('close', 130);
  setTimeout(() => child.emit('close', 0), a.holdMs ?? 0);
  return child;
};
let out;
try {
  const started = await startRun({ homeDir: a.home, agentId: 'codex', model: 'sol', role: 'Builder', task: 'do the work', cwd: a.project, cliVersion: 'test', resolveAdapterImpl: adapterOf, spawnImpl });
  const final = await started.completion;
  out = { ok: true, runId: started.runId, state: final.state, spawns };
} catch (error) { out = { ok: false, message: String(error.message), spawns }; }
console.log(JSON.stringify(out));
`;
async function worker(w, args) {
  const path = join(w.dirs.tmp, 'u6-run-worker.mjs');
  await writeFile(path, WORKER);
  const adaptersUrl = pathToFileURL(join(process.cwd(), 'src/global/runtime/execution-adapters/index.js')).href;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path, RUN_MANAGER_URL, JSON.stringify({ home: w.dirs.harness, project: w.dirs.project, adaptersUrl, ...args })],
      { stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: process.env.PATH, HOME: w.dirs.home, HARNESS_HOME: w.dirs.harness, TMPDIR: w.dirs.tmp, CODEX_HOME: w.dirs.tmp, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } });
    let out = '', err = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { err += chunk; });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      try { resolve({ ...JSON.parse(out.trim().split('\n').at(-1)), signal }); } catch { resolve({ code, signal, crashed: true, stderr: err.slice(0, 400) }); }
    });
  });
}

test('U6 run rule 1: a governed startRun issues and consumes its grant before the spawn and settles it when the run exits', async () => {
  const w = await governed('u6-run-settle');
  let during;
  const started = await run(w, { spawnImpl: fakeSpawn({ onSpawn: () => { during = state(w); } }) });
  const final = await started.completion;
  assert.equal(final.state, RUN_STATES.COMPLETED);
  const [atSpawn] = (await during).grants;
  assert.equal(atSpawn.state, 'consumed', 'the grant is consumed when the child is spawned');
  const { grants } = await state(w);
  assert.equal(grants.length, 1);
  const [grant] = grants;
  assert.equal(grant.state, 'settled', 'settled once completion resolves');
  assert.equal(grant.settle.outcome.status, 'completed');
  assert.equal(grant.executionId, runExecutionId(started.runId), 'the grant carries the run id as its execution id');
  assert.deepEqual([grant.role, grant.agent, grant.provider, grant.model, grant.scope, grant.workspace], ['Builder', 'codex', 'codex', 'sol', 'launch', w.dirs.project]);
});

test('U6 run rule 2: a failed run settles its grant as failed with its exit code', async () => {
  const w = await governed('u6-run-failed');
  const started = await run(w, { spawnImpl: fakeSpawn({ exitCode: 3 }) });
  const final = await started.completion;
  assert.equal(final.state, RUN_STATES.FAILED);
  const [grant] = (await state(w)).grants;
  assert.equal(grant.state, 'settled');
  assert.equal(grant.settle.outcome.status, 'failed');
  assert.equal(grant.settle.outcome.exitCode, 3);
});

test('U6 run rule 3: a run the authority refuses leaves the grants unchanged, creates no run and spawns nothing', async () => {
  const w = await governed('u6-run-refused', { quota: false });
  const before = await snapshot(w);
  let spawned = 0;
  await assert.rejects(run(w, { spawnImpl: fakeSpawn({ onSpawn: () => { spawned++; } }) }), error => /Launch refused \(launch authority: quota_unknown\)/.test(error.message));
  assert.equal(spawned, 0);
  // The account ledger is the grants' state (the per-home key is the authority's own setup, as on the team exec path).
  assert.deepEqual((await snapshot(w)).account, before.account, 'no grant or reservation row');
  assert.equal(existsSync(harnessHomePaths(w.dirs.harness).runsDir), false, 'no run record');
});

test('U6 run rule 4: a grant is consumed exactly once; concurrent runs in separate processes share one authority (exactly one runs)', async () => {
  const w = await governed('u6-run-concurrent');
  const results = await Promise.all(Array.from({ length: 4 }, () => worker(w, { holdMs: 400 })));
  const ran = results.filter(r => r.ok);
  assert.equal(ran.length, 1, JSON.stringify(results));
  assert.equal(results.reduce((sum, r) => sum + (r.spawns ?? 0), 0), 1, 'only the granted run spawned');
  assert.ok(results.filter(r => !r.ok).every(r => /launch authority: unknown_amount_open/.test(r.message)), JSON.stringify(results));
  const { grants, invalidRows } = await state(w);
  assert.equal(invalidRows, 0);
  assert.equal(grants.filter(grant => grant.executionId).length, 1, 'one consumed grant');
  assert.equal(grants.find(grant => grant.executionId).state, 'settled');
});

test('U6 run rule 5: recovery after a crash before the run record releases the reservation; a crash after it is settled failed by recoverRuns', async () => {
  const w = await governed('u6-run-crash-prepare');
  const crashed = await worker(w, { crash: 'prepare' });
  assert.equal(crashed.signal, 'SIGKILL');
  const [orphan] = (await state(w)).grants;
  assert.equal(orphan.state, 'consumed');
  const late = orphan.activeUntil + MIN;
  assert.deepEqual((await reconcileLaunchAuthority({ homeDir: w.dirs.harness, now: late })).released, [{ grantId: orphan.grantId, reason: 'no-launch' }]);

  const v = await governed('u6-run-crash-spawn');
  const killed = await worker(v, { crash: 'spawn' });
  assert.equal(killed.signal, 'SIGKILL');
  const [running] = (await state(v)).grants;
  assert.equal(running.state, 'consumed');
  // The run record is the launch row of this path: a late reconcile never releases a run that may still be running.
  assert.deepEqual((await reconcileLaunchAuthority({ homeDir: v.dirs.harness, now: running.activeUntil + MIN })).released, []);
  const interrupted = await recoverRuns(v.dirs.harness);
  assert.equal(interrupted.length, 1);
  const [settled] = (await state(v)).grants;
  assert.equal(settled.state, 'settled', 'crash recovery settles the grant of the interrupted run');
  assert.equal(settled.settle.outcome.status, 'failed');
});

test('U6 run rule 6: a detached run settles its grant at the first recovery after it exits', async () => {
  const w = await governed('u6-run-detached');
  const started = await run(w, { wait: false, forkDetachedSupervisorImpl: () => process.pid });
  assert.equal((await state(w)).grants[0].state, 'consumed');
  const record = await readRunState(w.dirs.harness, started.runId);
  await writeRunState(w.dirs.harness, { ...record, state: RUN_STATES.COMPLETED, completedAt: new Date().toISOString() });
  await recoverRuns(w.dirs.harness);
  const [grant] = (await state(w)).grants;
  assert.equal(grant.state, 'settled');
  assert.equal(grant.settle.outcome.status, 'completed');
});

test('U6 run previous behavior: without the authority protocol startRun runs unchanged and recoverRuns never creates an authority ledger', async () => {
  const w = await governed('u6-run-not-activated', { authority: false });
  const admitted = await admitRunLaunch({ homeDir: w.dirs.harness, cwd: w.dirs.project, agentId: 'codex', model: 'sol', role: 'Builder', task: 'do the work' });
  assert.equal(admitted.decided.kind, 'proceed');
  const started = await run(w, { spawnImpl: fakeSpawn() });
  assert.equal((await started.completion).state, RUN_STATES.COMPLETED);
  await recoverRuns(w.dirs.harness);
  assert.deepEqual(await snapshot(w), { account: null, key: null }, 'no authority ledger and no key');
});
