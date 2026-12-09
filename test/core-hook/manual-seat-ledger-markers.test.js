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

test('R3 pilot: no contract, agent kairo-explorer through the plugin on an acknowledged unverified seat: trace and ledger rows agree on the markers', async () => {
  const w = await explorerWorld('msl-pilot', { seat: acknowledged() });
  const out = drive(w, { events: [agentEvent('kairo-explorer', { prompt: 'Map the code.' })] });
  assert.equal(out.outcomes.filter(o => !o.op)[0].launchedOnHost, 1);
  assert.equal(directivesOf(out).filter(d => d?.schema === 'kairo.launch-directive/v1').length, 0, 'contract inactive: the legacy route path, no directive');
  assert.ok(ran(out, 'record-launch').length >= 1);
  const traces = await hookTraces(w);
  assert.ok(traces.length >= 1);
  for (const row of traces) { assert.deepEqual(markers(row), MARKED, `trace ${row.source}`); assert.equal(row.governance, 'governed'); }
  const ledger = await ledgerOf(w);
  assert.ok(ledger.some(row => row.source === 'launch') && ledger.some(row => row.source === 'outcome'), JSON.stringify(ledger.map(r => r.source)));
  for (const row of ledger) assert.deepEqual(markers(row), MARKED, `ledger ${row.source}`);
  assert.deepEqual(new Set(ledger.map(r => r.executionId)).size, 1);
});

test('R1: the outcome row inherits the launch row\'s markers even after the seat is reassigned (the two records of one execution agree)', async () => {
  const w = await explorerWorld('msl-inherit', { seat: acknowledged() });
  const out = drive(w, { events: [agentEvent('kairo-explorer', { prompt: 'Map the code.' })] });
  assert.equal(out.outcomes.filter(o => !o.op)[0].launchedOnHost, 1);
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
    const launched = out.outcomes.filter(o => !o.op)[0].launchedOnHost;
    if (options.model) assert.equal(launched, 1, 'the launch went ahead on the legacy path');
    if (!launched) return; // a seat that cannot route launches nothing here; it must not be marked either, and nothing is written
    for (const row of await hookTraces(w)) assert.deepEqual(markers(row), { override: false, capabilityUsed: 'unknown' });
    for (const row of await ledgerOf(w)) assert.deepEqual(markers(row), { override: null, capabilityUsed: null });
  });
}
