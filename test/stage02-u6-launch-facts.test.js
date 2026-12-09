// Stage 02 Unit 5 carry-over (T5 gap, L7): the launch facts team exec hands over (host, transport and the authorized, dispatched and
// client-reported model) are persisted by the ledger writer and the routing trace, additively; rows written before keep reading as before.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { matrixWorld, BUILDER_TEAM, ACTIVE } from './core-hook/helpers.js';
import { appendOutcomeRecord, launchLedgerPath } from '../src/global/team/launch-ledger.js';
import { buildRoutingTrace, routingTracePath } from '../src/global/team/routing-trace.js';
import { buildEffectiveLaunch } from '../src/global/team/effective-launch.js';
import { runTeamExecCli } from '../src/global/team/team-exec.js';

const FACTS = { host: 'codex', transport: { kind: 'external_adapter', mechanism: 'kairo team exec (governed external adapter)', authority: 'enforced' },
  authorizedModel: 'sol', dispatchedModel: 'sol', reportedModels: ['sol'] };
const rows = async path => (await readFile(path, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
const outcomeRow = async (w, exec) => {
  await appendOutcomeRecord(w.dirs.harness, w.dirs.project, { role: 'Builder', agent: 'kairo-codex', adapterId: 'codex', modelId: 'sol', status: 'completed',
    exec: { state: 'completed', provider: 'codex', requestedModel: 'sol', confirmedModel: null, exitCode: 0, signal: null, forced: false, durationMs: 5, ...exec } });
  return (await rows(w.ledgerPath)).filter(row => row.source === 'outcome').at(-1).exec;
};

test('U6 carry-over rule 1: the ledger writer persists host, transport and the authorized, dispatched and reported model of an exec outcome', async () => {
  const w = await matrixWorld('u6-facts-ledger', { team: BUILDER_TEAM });
  const exec = await outcomeRow(w, FACTS);
  assert.equal(exec.host, 'codex');
  assert.deepEqual(exec.transport, FACTS.transport);
  assert.equal(exec.authorizedModel, 'sol');
  assert.equal(exec.dispatchedModel, 'sol');
  assert.deepEqual(exec.reportedModels, ['sol']);
  // The persisted row is what the effective-launch reader reads back.
  const record = buildEffectiveLaunch({ ledgerRows: await rows(w.ledgerPath) });
  assert.equal(record.host, 'codex');
  assert.equal(record.transport.kind, 'external_adapter');
  assert.equal(record.authorized.modelId, 'sol');
  assert.equal(record.dispatched.modelId, 'sol');
});

test('U6 carry-over rule 2: malformed launch facts are dropped, never repaired, and never cost the outcome row', async () => {
  const w = await matrixWorld('u6-facts-malformed', { team: BUILDER_TEAM });
  const exec = await outcomeRow(w, { host: 'bad host!', transport: { kind: 'teleport', authority: 'enforced' }, authorizedModel: 7, dispatchedModel: '', reportedModels: [1, null] });
  for (const key of ['host', 'transport', 'authorizedModel', 'dispatchedModel', 'reportedModels']) assert.equal(key in exec, false, key);
  assert.equal(exec.state, 'completed');
});

test('U6 carry-over previous behavior: an exec outcome without launch facts keeps exactly its previous column', async () => {
  const w = await matrixWorld('u6-facts-previous', { team: BUILDER_TEAM });
  const exec = await outcomeRow(w, {});
  assert.deepEqual(exec, { state: 'completed', provider: 'codex', requestedModel: 'sol', confirmedModel: null, exitCode: 0, signal: null, forced: false, durationMs: 5 });
});

test('U6 carry-over rule 3: a trace row keeps the launch facts in effectiveLaunch, and its launch record names them apart', () => {
  const row = buildRoutingTrace({ source: 'exec', role: 'Builder', agent: 'kairo-codex', selectedProvider: 'codex', selectedModel: 'sol', routingDecision: { kind: 'caller_selected' },
    effectiveLaunch: { agent: 'kairo-codex', provider: 'codex', model: 'sol', evidence: 'dispatched', ...FACTS } });
  assert.equal(row.effectiveLaunch.host, 'codex');
  assert.deepEqual(row.effectiveLaunch.transport, FACTS.transport);
  assert.equal(row.effectiveLaunch.authorizedModel, 'sol');
  assert.equal(row.effectiveLaunch.dispatchedModel, 'sol');
  assert.deepEqual(row.effectiveLaunch.reportedModels, ['sol']);
  assert.equal(row.launchRecord.host, 'codex');
  assert.equal(row.launchRecord.transport.kind, 'external_adapter');
  assert.equal(row.launchRecord.authorized.modelId, 'sol');
  assert.equal(row.launchRecord.dispatched.modelId, 'sol');
  // Read back later from the persisted trace row alone.
  const later = buildEffectiveLaunch({ traceRows: [JSON.parse(JSON.stringify(row))] });
  assert.equal(later.host, 'codex');
  assert.equal(later.dispatched.modelId, 'sol');
});

test('U6 carry-over previous behavior: a trace row without launch facts keeps its fixed effectiveLaunch shape and launch record keys', () => {
  const row = buildRoutingTrace({ source: 'exec', role: 'Builder', agent: 'kairo-codex', selectedProvider: 'codex', selectedModel: 'sol', routingDecision: { kind: 'caller_selected' },
    effectiveLaunch: { agent: 'kairo-codex', provider: 'codex', model: 'sol', evidence: 'dispatched' } });
  assert.deepEqual(row.effectiveLaunch, { agent: 'kairo-codex', provider: 'codex', model: 'sol', evidence: 'dispatched' });
  for (const key of ['host', 'transport', 'authorized', 'dispatched']) assert.equal(key in row.launchRecord, false, key);
});

test('U6 carry-over rule 4: a team exec launch from Codex CLI persists its launch facts in the ledger outcome and the trace row', async () => {
  const w = await matrixWorld('u6-facts-exec', { team: BUILDER_TEAM });
  await w.setContract({ ...ACTIVE, enabled: false });
  const spawns = [], err = [];
  const code = await runTeamExecCli({ provider: 'codex', model: 'sol', role: 'Builder', cwd: w.dirs.project }, {
    homeDir: w.dirs.harness, env: { PATH: process.env.PATH, CODEX_HOME: w.dirs.tmp, CODEX_THREAD_ID: 'u6-thread' }, isModelExecutable: async () => true,
    requireSubscriptionSession: false, stdin: [Buffer.from('do the work\n')], stderr: { write: chunk => err.push(String(chunk)) }, stdout: { write: () => {} },
    spawn: (command, args) => {
      spawns.push({ command, args });
      const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
      setImmediate(() => { child.stdout.emit('data', Buffer.from('ok')); child.emit('close', 0, null); });
      return child;
    },
  });
  assert.equal(code, 0, err.join(''));
  assert.equal(spawns.length, 1);
  const exec = (await rows(launchLedgerPath(w.dirs.harness, w.dirs.project))).filter(row => row.source === 'outcome').at(-1).exec;
  assert.equal(exec.host, 'codex');
  assert.equal(exec.transport.kind, 'external_adapter');
  assert.equal(exec.authorizedModel, 'sol');
  assert.equal(exec.dispatchedModel, 'sol');
  const trace = (await rows(routingTracePath(w.dirs.harness, w.dirs.project))).filter(row => row.source === 'exec').at(-1);
  assert.equal(trace.effectiveLaunch.host, 'codex');
  assert.equal(trace.effectiveLaunch.transport.kind, 'external_adapter');
  assert.equal(trace.effectiveLaunch.dispatchedModel, 'sol');
  assert.equal(trace.launchRecord.authorized.modelId, 'sol');
});
