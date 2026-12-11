// `team exec` under a negotiated kairo.launch-directive/v1: the directive is the only decision, over real scratch state
// and the real core decision. The child process is a stub (no model is ever launched); everything else is the product code.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { matrixWorld, BUILDER_TEAM, V1, ACTIVE } from './helpers.js';
import { mkdtempSync as hermeticMkdtemp, rmSync as hermeticRm } from "node:fs";
import { tmpdir as hermeticTmpdir } from "node:os";
import { join as hermeticJoin } from "node:path";
// Hermetic: the Codex adapter reads the project trust state from CODEX_HOME (finding 10), so every launch in this file,
// in process or in a child that inherits the environment, sees an empty temporary Codex home, never the user's.
const hermeticCodexHome = hermeticMkdtemp(hermeticJoin(hermeticTmpdir(), "kairo-test-codex-home-"));
process.env.CODEX_HOME = hermeticCodexHome;
process.on("exit", () => hermeticRm(hermeticCodexHome, { recursive: true, force: true }));

const { runTeamExecCli } = await import(new URL('../../src/global/team/team-exec.js', import.meta.url).href);
const { handedExec } = await import('./handover.js');

function harness(w) {
  const spawns = [], err = [], out = [];
  const deps = {
    homeDir: w.dirs.harness, env: { PATH: process.env.PATH, CODEX_HOME: hermeticCodexHome }, isModelExecutable: async () => true, codexLoginStatus: async () => ({ state: 'chatgpt' }), /* fake status: never run the real codex */ stdin: [Buffer.from('kairo-role: Builder\nKairo-Execution-Id: 11111111-2222-4333-8444-555555555555\ndo the work')],
    stderr: { write: chunk => { err.push(String(chunk)); } }, stdout: { write: chunk => { out.push(String(chunk)); } },
    spawn: (command, args) => {
      spawns.push({ command, args });
      const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
      setImmediate(() => { child.stdout.emit('data', Buffer.from('ok')); child.emit('close', 0, null); });
      return child;
    },
  };
  return { deps, spawns, err };
}
const run = (w, extra, h = harness(w)) => handedExec({ provider: 'codex', model: 'sol', role: 'Builder', cwd: w.dirs.project, noRecord: true, ...extra }, h.deps).then(code => ({ code, ...h }));

test('negotiated exec: a denial stops before any spawn', async () => {
  const w = await matrixWorld('exec-deny', { team: BUILDER_TEAM });
  await w.exhaust('codex', 'sol'); await w.exhaust('claude', 'sonnet');
  const r = await run(w, { launchProtocol: V1 });
  assert.notEqual(r.code, 0);
  assert.equal(r.spawns.length, 0, 'nothing runs on a denied row');
  assert.match(r.err.join(''), /Launch denied \(WAIT_FOR_AVAILABLE_PROVIDER, P16\)/);
});

test('negotiated exec: a redirect launches the directive target and nothing else', async () => {
  const w = await matrixWorld('exec-redirect', { team: BUILDER_TEAM });
  await w.exhaust('codex', 'sol');
  const r = await run(w, { launchProtocol: V1 });
  assert.equal(r.code, 0);
  assert.equal(r.spawns.length, 1);
  assert.match(r.spawns[0].command, /claude/);
  assert.ok(r.spawns[0].args.includes('sonnet'), JSON.stringify(r.spawns[0].args));
});

test('negotiated exec: a keep launches the caller selection unchanged', async () => {
  const w = await matrixWorld('exec-keep', { team: BUILDER_TEAM });
  const r = await run(w, { launchProtocol: V1 });
  assert.equal(r.code, 0);
  assert.equal(r.spawns.length, 1);
  assert.match(r.spawns[0].command, /codex/);
});

test('negotiated exec: an explicit contract_inactive envelope keeps the legacy path', async () => {
  const w = await matrixWorld('exec-inactive', { team: BUILDER_TEAM });
  await w.setContract({ ...ACTIVE, enabled: false });
  await w.exhaust('codex', 'sol');
  const r = await run(w, { launchProtocol: V1 });
  assert.equal(r.code, 0, 'legacy exec launches the caller selection');
  assert.match(r.spawns[0].command, /codex/);
});

// S12 (supersedes MA2 F5): the unmarked launch no longer keeps legacy under a corrupt contract (a degraded X7 continuity): its scope cannot be resolved, so it is refused too.
test('negotiated exec: a corrupt contract refuses a task-marked launch and an unmarked one alike (S12: no degraded continuity)', async () => {
  const w = await matrixWorld('exec-corrupt', { team: BUILDER_TEAM });
  await w.setContract('{not json');
  const marked = await run(w, { launchProtocol: V1, taskId: 'task-1' });
  assert.notEqual(marked.code, 0);
  assert.equal(marked.spawns.length, 0);
  assert.match(marked.err.join(''), /contract_corrupt/);
  const unmarked = await run(w, { launchProtocol: V1 });
  assert.notEqual(unmarked.code, 0);
  assert.equal(unmarked.spawns.length, 0);
  assert.match(unmarked.err.join(''), /ADMISSION_STATE_UNKNOWN, X3/);
});

test('exec without negotiation is the legacy path while the contract is enabled without an activation record (S121: an effective activation makes V1 mandatory)', async () => {
  const w = await matrixWorld('exec-legacy', { team: BUILDER_TEAM });
  await w.setContract({ ...ACTIVE, activation: undefined });
  await w.exhaust('codex', 'sol');
  const calls = [];
  const h = harness(w);
  // Governed first run, step 1: the legacy path now reads the route once for the role launch (it must be the role's ROUTED seat; here the
  // launched codex/sol is). The invariant is narrowed to the negotiated path: exec never asks for a launch directive here.
  h.deps.readTeamRoute = async args => {
    if (args.launchProtocol === undefined) return { decision: 'ROUTED', role: args.role, provider: 'codex', model: { modelId: 'sol' } };
    calls.push(args); throw new Error('must not be called');
  };
  // Not handed over on purpose: with no activation the contract does not govern this launch, so exec's plain legacy path is what is under test.
  const r = { code: await runTeamExecCli({ provider: 'codex', model: 'sol', role: 'Builder', cwd: w.dirs.project, noRecord: true }, h.deps), ...h };
  assert.equal(r.code, 0);
  assert.equal(calls.length, 0);
  assert.match(r.spawns[0].command, /codex/, 'legacy exec launches the caller selection even when its provider is marked exhausted');
});
