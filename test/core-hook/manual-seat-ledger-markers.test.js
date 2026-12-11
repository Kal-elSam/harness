// MA30-A (L57): every execution through a seat the user assigned by hand and acknowledged as capability unverified is recorded with
// `override: true` and `capabilityUsed: "unverified"` in the trace AND the ledger, with or without an admission contract. Provenance only: no credit
// changes. Real hook, real core, real exec code, scratch state; no model runs.
import { containmentFake } from '../helpers/containment-fake.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { matrixWorld, SONNET, ACTIVE, runCore } from './helpers.js';
import { guardActiveCheckouts } from '../core-hook-t0/guard.js';
import { drive, agentEvent, directivesOf, ran } from './live/support.js';
import { readProjectStrategy, writeProjectStrategy } from '../../src/global/team/project-strategy-store.js';
import { routingTracePath } from '../../src/global/team/routing-trace.js';

guardActiveCheckouts();
const { runTeamExecCli } = await import(new URL('../../src/global/team/team-exec.js', import.meta.url).href);

const HAIKU = { adapterId: 'claude', modelId: 'claude-haiku-5-5', displayName: 'claude-haiku-5-5', accessMode: 'automatic', evidenceStatus: 'unscored', utility: 1 };
const rows = async path => (await readFile(path, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line));
const markers = row => ({ override: row.override ?? null, capabilityUsed: row.capabilityUsed ?? null });
const MARKED = { override: true, capabilityUsed: 'unverified' };

/** An approved team whose only seat is Explorer on `model`, with `seat` fields over it; the generated agent `kairo-explorer` registered by the real `roles sync`. */
async function explorerWorld(label, { model = HAIKU, seat = {}, contract = false } = {}) {
  const w = await matrixWorld(label, { team: [['Explorer', model]], pools: { Explorer: [model] } });
  const strategy = await readProjectStrategy(w.dirs.harness, w.dirs.project);
  await writeProjectStrategy(w.dirs.harness, w.dirs.project, { ...strategy, projectTeam: strategy.projectTeam.map(entry => ({ ...entry, ...seat })) });
  await w.writeCache({ models: [model], roles: { Explorer: { pool: [model] } } });
  if (!contract) await w.setContract({ ...ACTIVE, enabled: false });
  const synced = runCore(w.dirs, ['team', 'roles', 'sync', '--host', 'claude-code', '--yes', '--cwd', w.dirs.project]);
  assert.equal(synced.status, 0, synced.stdout + synced.stderr);
  return w;
}
const acknowledged = (model = HAIKU) => ({ assignmentSource: 'override', overrideEvidence: { capabilityAcknowledged: true, acknowledgedModel: { role: 'Explorer', adapterId: model.adapterId, modelId: model.modelId } } });
const ledgerOf = async w => (await rows(w.ledgerPath)).filter(row => row.source === 'launch' || row.source === 'outcome');
const hookTraces = async w => (await rows(routingTracePath(w.dirs.harness, w.dirs.project))).filter(row => row.source === 'hook' || row.source === 'outcome');

/** One real `team exec` of the Explorer on the acknowledged seat (stubbed spawn): the launch route that still exists with no contract. Returns the exit code and the spawn count. */
async function execExplorer(w) {
  const spawns = [];
  const deps = { homeDir: w.dirs.harness, env: { PATH: process.env.PATH }, isModelExecutable: async () => true, containmentDeps: containmentFake(), stdin: [Buffer.from('Map the code.')], stderr: { write() {} }, stdout: { write() {} },
    spawn: (command, args) => { spawns.push(command); const c = new EventEmitter(); c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); setImmediate(() => c.emit('close', 0, null)); return c; } };
  const code = await runTeamExecCli({ provider: 'claude', model: 'claude-haiku-5-5', role: 'Explorer', cwd: w.dirs.project }, deps);
  return { code, spawns: spawns.length };
}

test('R3 pilot: no contract, agent kairo-explorer through the plugin on an acknowledged unverified seat: the bridge wrapper is denied before dispatch and nothing is launched or recorded as a launch', async () => {
  // L47: with no contract the legacy route is the kairo-claude wrapper, which is denied before dispatch (handover_unavailable) instead of launching; no ledger row exists, and the denial row is
  // not an execution through the seat (its markers stay off). The markers of a launch on this seat stay covered by the team exec tests below and by the linked P12u review through the plugin
  // (manual-seat-real-flow). Under an active contract this unlinked Explorer has no P12u row: the core answers directive_invalid, as at the old tip.
  const w = await explorerWorld('msl-pilot', { seat: acknowledged() });
  const out = drive(w, { events: [agentEvent('kairo-explorer', { prompt: 'Map the code.' })] });
  const [outcome] = out.outcomes.filter(o => !o.op);
  assert.equal(outcome.launchedOnHost, 0);
  assert.match(outcome.denied, /^Launch denied \(handover_unavailable\): kairo-claude runs only a task hand-over/);
  assert.match(outcome.denied, /kairo team admission activate --hook-protocol kairo\.launch-directive\/v1/);
  assert.equal(directivesOf(out).filter(d => d?.schema === 'kairo.launch-directive/v1').length, 0, 'contract inactive: the legacy route path, no directive');
  assert.equal(ran(out, 'record-launch').length, 0, 'nothing was launched, so no launch was recorded');
  for (const row of await hookTraces(w)) { assert.equal(row.governance, 'denied'); assert.deepEqual(markers(row), { override: false, capabilityUsed: 'unknown' }, `trace ${row.source}`); }
  assert.deepEqual(await ledgerOf(w), []);
});

test('R1: the outcome row inherits the launch row\'s markers even after the seat is reassigned (the two records of one execution agree)', async () => {
  const w = await explorerWorld('msl-inherit', { seat: acknowledged() });
  // L47: the launch row comes from a real team exec (the hook path of this world is denied before dispatch).
  const exec = await execExplorer(w);
  assert.deepEqual(exec, { code: 0, spawns: 1 });
  const launch = (await ledgerOf(w)).find(row => row.source === 'launch');
  assert.deepEqual(markers(launch), MARKED);
  const strategy = await readProjectStrategy(w.dirs.harness, w.dirs.project);
  await writeProjectStrategy(w.dirs.harness, w.dirs.project, { ...strategy, projectTeam: strategy.projectTeam.map(entry => ({ ...entry, assignmentSource: 'recommended', overrideEvidence: null })) });
  const { appendOutcomeRecord } = await import('../../src/global/team/launch-ledger.js');
  const outcome = await appendOutcomeRecord(w.dirs.harness, w.dirs.project, { role: 'Explorer', agent: launch.agent, adapterId: launch.adapterId, modelId: launch.modelId, executionId: launch.executionId, status: 'completed' });
  assert.deepEqual(markers(outcome), MARKED);
});

test('R1: team exec on the legacy path (no contract) records its launch row and trace row through the acknowledged seat with the markers', async () => {
  const w = await explorerWorld('msl-exec', { seat: acknowledged() });
  const spawns = [];
  const deps = { homeDir: w.dirs.harness, env: { PATH: process.env.PATH }, isModelExecutable: async () => true, containmentDeps: containmentFake(), stdin: [Buffer.from('Map the code.')], stderr: { write() {} }, stdout: { write() {} },
    spawn: (command, args) => { spawns.push(command); const c = new EventEmitter(); c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); setImmediate(() => c.emit('close', 0, null)); return c; } };
  const code = await runTeamExecCli({ provider: 'claude', model: 'claude-haiku-5-5', role: 'Explorer', cwd: w.dirs.project }, deps);
  assert.equal(code, 0);
  assert.equal(spawns.length, 1);
  const launch = (await ledgerOf(w)).filter(row => row.source === 'launch');
  assert.equal(launch.length, 1);
  assert.deepEqual(markers(launch[0]), MARKED);
  const trace = (await rows(routingTracePath(w.dirs.harness, w.dirs.project))).filter(row => row.source === 'exec');
  assert.ok(trace.length >= 1);
  for (const row of trace) assert.deepEqual(markers(row), MARKED);
});

// ---- R2: nothing else gains the markers -------------------------------------------------------------------------------------------------
for (const [name, options] of [
  ['a seat with verified capability (an evaluated model, no acknowledgement)', { model: SONNET }],
  ['an ordinary manual override of an evaluated model', { model: SONNET, seat: { assignmentSource: 'override', overrideEvidence: { selectedBy: 'user' } } }],
  ['a seat whose acknowledgement is for another model', { seat: acknowledged({ adapterId: 'claude', modelId: 'other-model' }) }],
  ['a seat that is not an override', { seat: { ...acknowledged(), assignmentSource: 'recommended' } }],
]) {
  test(`R2: ${name}: neither the trace nor the ledger rows carry the markers`, async () => {
    const w = await explorerWorld('msl-plain', options);
    const out = drive(w, { events: [agentEvent('kairo-explorer', { prompt: 'Map the code.' })] });
    const [outcome] = out.outcomes.filter(o => !o.op);
    // L47: the legacy route of this world is the kairo-claude wrapper, denied before dispatch while the contract is inactive; the rows it leaves (a denial row, no ledger row) are not marked either.
    if (options.model) {
      assert.equal(outcome.launchedOnHost, 0, 'the bridge wrapper is denied before dispatch');
      assert.match(outcome.denied, /^Launch denied \(handover_unavailable\): kairo-claude runs only a task hand-over/);
    }
    if (!outcome.launchedOnHost) { // a seat that cannot route (or whose wrapper is denied) launches nothing here; it must not be marked either, and no ledger row is written
      if (options.model) for (const row of await hookTraces(w)) assert.deepEqual(markers(row), { override: false, capabilityUsed: 'unknown' });
      assert.deepEqual(await ledgerOf(w), []);
      return;
    }
    for (const row of await hookTraces(w)) assert.deepEqual(markers(row), { override: false, capabilityUsed: 'unknown' });
    for (const row of await ledgerOf(w)) assert.deepEqual(markers(row), { override: null, capabilityUsed: null });
  });
}
