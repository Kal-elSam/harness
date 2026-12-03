// Stage 03 G unit 1 (governed transport): the identity of a delegated launch (provider, model, effort, role, execution id) travels as
// metadata the route chose and `team exec` binds again to the route's effective authority, never to the prompt text alone.
//   Analyst direction, 2026-12-03: "Vincular estos parámetros con la autoridad efectiva de la ruta, sin confiar únicamente en el texto del
//   prompt. Validar los esfuerzos declarados por cada modelo. Conservar las restricciones de permisos y aislamiento."
// Offline: injected spawn and route, scratch home with a stored Codex model list, no provider CLI, no network, no inference.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { harnessHomePaths } from '../src/global/paths.js';
import { runTeamExecCli } from '../src/global/team/team-exec.js';
import { renderWrapperAgent } from '../src/global/hosts/claude-code.js';

const HOOK = new URL('../integrations/claude-code/kairo-router/hooks/launch-protocol.ts', import.meta.url);
const CODEX_ROWS = [
  { id: 'gpt-6.1-sol', displayName: 'GPT-6.1 Sol', isDefault: true, hidden: false, supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'], defaultReasoningEffort: 'medium', contextWindow: 400000 },
  { id: 'gpt-plain', displayName: 'Plain', isDefault: false, hidden: false }
];
const routeTo = (modelId, over = {}) => ({ decision: 'ROUTED', role: 'Builder', provider: 'codex', model: { adapterId: 'codex', modelId }, ...over });

async function world(t) {
  const home = await mkdtemp(join(tmpdir(), 'kairo-g1-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const path = harnessHomePaths(home).codexModelsLastGoodPath;
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify({ savedAt: Date.now(), models: CODEX_ROWS }));
  const calls = [], errors = [];
  // The hook writes this marker into every task it delegates through a transport wrapper; a direct `team exec` has none.
  const MARK = 'Kairo-Execution-Id: 3f1f2d9e-7c1a-4f2b-9a3e-5d6b7c8d9e0f\n';
  const deps = (route, marked) => ({
    homeDir: home, resolveRoot: async () => home, env: { ...process.env, CODEX_HOME: join(home, 'codex-home-trust') },
    stdout: { write: () => {} }, stderr: { write: x => errors.push(String(x)) }, isModelExecutable: async () => true, readCatalogs: async () => [], requireSubscriptionSession: false,
    verifyClaudeReadOnlySandbox: async () => ({ verified: true }), verifyCodexReadOnlySandbox: async () => ({ verified: true }),
    readTeamRoute: async () => route, stdin: Readable.from([`${marked ? MARK : ''}task\n`]),
    spawn: (command, args, options) => {
      calls.push({ command, args, options });
      const child = new EventEmitter();
      child.stdout = new PassThrough(); child.stderr = new PassThrough();
      queueMicrotask(() => { child.stdout.end('answer\n'); child.stderr.end(''); child.emit('close', 0, null); });
      return child;
    }
  });
  const run = (options, route, { marked = true } = {}) => runTeamExecCli({ noRecord: true, role: 'Builder', ...options }, deps(route, marked));
  const efforts = () => calls.map(call => call.args.filter((arg, i) => call.args[i - 1] === '-c' && arg.startsWith('model_reasoning_effort=')));
  return { calls, run, efforts, message: () => errors.join('') };
}

test('G1: the route chose the effort and the launch named none: the route supplies it, validated against the model before the spawn', async t => {
  const f = await world(t);
  assert.equal(await f.run({ provider: 'codex', model: 'gpt-6.1-sol' }, routeTo('gpt-6.1-sol', { effort: 'xhigh' })), 0);
  assert.deepEqual(f.efforts(), [['model_reasoning_effort="xhigh"']]);
});

test('G1: an effort the launch names that equals the route is forwarded once', async t => {
  const f = await world(t);
  assert.equal(await f.run({ provider: 'codex', model: 'gpt-6.1-sol', effort: 'high' }, routeTo('gpt-6.1-sol', { effort: 'high' })), 0);
  assert.deepEqual(f.efforts(), [['model_reasoning_effort="high"']]);
});

test('G1: an effort the prompt names that is not the route effort is refused with both values, and nothing is spawned', async t => {
  const f = await world(t);
  assert.equal(await f.run({ provider: 'codex', model: 'gpt-6.1-sol', effort: 'low' }, routeTo('gpt-6.1-sol', { effort: 'high' })), 1);
  assert.match(f.message(), /effort_not_routed.*"Builder".*codex\/gpt-6\.1-sol.*high.*low.*Nothing was launched/s);
  assert.equal(f.calls.length, 0);
});

test('G1: a route effort the model does not declare is refused after it is supplied, and nothing is spawned', async t => {
  const f = await world(t);
  assert.equal(await f.run({ provider: 'codex', model: 'gpt-plain' }, routeTo('gpt-plain', { effort: 'xhigh' })), 1);
  assert.match(f.message(), /effort_unsupported.*xhigh is not a supported effort of gpt-plain/s);
  assert.equal(f.calls.length, 0);
});

test('G1: previous behavior holds when the route names no effort: an explicit effort is still checked only against the model, and none adds none', async t => {
  const f = await world(t);
  assert.equal(await f.run({ provider: 'codex', model: 'gpt-6.1-sol', effort: 'low' }, routeTo('gpt-6.1-sol')), 0);
  assert.equal(await f.run({ provider: 'codex', model: 'gpt-6.1-sol' }, routeTo('gpt-6.1-sol')), 0);
  assert.deepEqual(f.efforts(), [['model_reasoning_effort="low"'], []]);
});

test('G1: a direct team exec without the hook marker keeps its explicit effort and gets none supplied (operator compatibility, previous behavior)', async t => {
  const f = await world(t);
  const unmarked = { marked: false };
  assert.equal(await f.run({ provider: 'codex', model: 'gpt-6.1-sol', effort: 'low' }, routeTo('gpt-6.1-sol', { effort: 'high' }), unmarked), 0);
  assert.equal(await f.run({ provider: 'codex', model: 'gpt-6.1-sol' }, routeTo('gpt-6.1-sol', { effort: 'high' }), unmarked), 0);
  assert.deepEqual(f.efforts(), [['model_reasoning_effort="low"'], []]);
  // It still needs the model's declared efforts and the routed seat.
  assert.equal(await f.run({ provider: 'codex', model: 'gpt-plain', effort: 'xhigh' }, routeTo('gpt-plain'), unmarked), 1);
  assert.equal(await f.run({ provider: 'codex', model: 'gpt-plain' }, routeTo('gpt-6.1-sol'), unmarked), 1);
  assert.equal(f.calls.length, 2);
});

test('G1: a launch of another model than the route is still refused before any effort is considered (the seat binding is unchanged)', async t => {
  const f = await world(t);
  assert.equal(await f.run({ provider: 'codex', model: 'gpt-plain', effort: 'low' }, routeTo('gpt-6.1-sol', { effort: 'high' })), 1);
  assert.match(f.message(), /is routed to codex\/gpt-6\.1-sol/);
  assert.equal(f.calls.length, 0);
});

test('G1: the hook writes the governed identity as metadata lines: model, provider, the route effort, the role and the execution id', async () => {
  const { bridgeMetadata } = await import(HOOK.href);
  assert.equal(bridgeMetadata({ model: 'gpt-6.1-sol', provider: 'codex', effort: 'high', role: 'Builder', executionId: 'e1' }),
    'kairo-model: gpt-6.1-sol\nkairo-provider: codex\nkairo-effort: high\nkairo-role: Builder\nKairo-Execution-Id: e1\n');
  assert.equal(bridgeMetadata({ model: 'm', provider: 'codex', executionId: 'e2' }), 'kairo-model: m\nkairo-provider: codex\nKairo-Execution-Id: e2\n', 'no effort or role is invented');
  for (const effort of ['high; rm -rf /', 'HIGH', '', null, ' high', '$(x)']) {
    assert.doesNotMatch(bridgeMetadata({ model: 'm', provider: 'codex', effort, executionId: 'e3' }), /kairo-effort/, `an invalid effort ${JSON.stringify(effort)} is never carried`);
  }
});

test('G1: the transport wrapper reads the metadata the route chose and names no model, provider default or effort of its own', () => {
  for (const provider of ['codex', 'opencode', 'cursor']) {
    const { content } = renderWrapperAgent(provider);
    assert.match(content, /kairo-provider: PROVIDER/);
    assert.match(content, /kairo-effort: EFFORT/);
    assert.match(content, /--provider \$\{?provider\}?|--provider /);
    assert.doesNotMatch(content, /--model "?(?:gpt|claude|sol|luna)[\w.-]*/i, 'no static model in the wrapper');
    assert.doesNotMatch(content, /--effort "?(?:low|medium|high|xhigh|max)\b/, 'no static effort in the wrapper');
  }
});
