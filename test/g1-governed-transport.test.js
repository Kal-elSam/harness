// Stage 03 G unit 1 (governed transport): the identity of a delegated launch (provider, model, effort, role, execution id) travels as
// metadata the route chose and `team exec` binds again to the route's effective authority, never to the prompt text alone.
//   Analyst direction, 2026-12-03: "Vincular estos parámetros con la autoridad efectiva de la ruta, sin confiar únicamente en el texto del
//   prompt. Validar los esfuerzos declarados por cada modelo. Conservar las restricciones de permisos y aislamiento."
// Offline: injected spawn and route, scratch home with a stored Codex model list, no provider CLI, no network, no inference.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { harnessHomePaths } from '../src/global/paths.js';
import { runTeamExecCli } from '../src/global/team/team-exec.js';
import { renderWrapperAgent } from '../src/global/hosts/claude-code.js';

const HOOK = new URL('../integrations/claude-code/kairo-router/hooks/launch-protocol.ts', import.meta.url);

test('X7 distinguishes timeout, process failure and invalid replies without authorizing a native launch', async () => {
  const { classifyReply, newSessionState, stage1, stage2, LAUNCH_DIRECTIVE_V1 } = await import(HOOK.href);
  const session = newSessionState('session');
  const binding = { sessionId: 'session', attemptId: 'attempt', now: 0 };
  for (const [reply, expected] of [
    [{ timedOut: true }, { state: 'transport_error', detail: 'route timed out' }],
    [undefined, { state: 'transport_error', detail: 'route could not be started' }],
    [{ exitCode: null }, { state: 'transport_error', detail: 'route process did not report an exit code' }],
    [{ exitCode: 2 }, { state: 'transport_error', detail: 'route exited 2' }],
    [{ exitCode: 0, stdout: '' }, { state: 'malformed', detail: 'route printed nothing' }],
    [{ exitCode: 0, stdout: '{' }, { state: 'malformed', detail: 'route output is not JSON' }]
  ]) {
    const replyState = classifyReply(reply, session, binding, [LAUNCH_DIRECTIVE_V1]);
    assert.deepEqual(replyState, expected);
    const action = stage2(stage1(replyState.state, 'absent', false), false, false, true);
    assert.deepEqual([action.row, action.action, action.code], ['X7', 'deny', 'CONTAINMENT_UNVERIFIED']);
  }
});
const CODEX_ROWS = [
  { id: 'gpt-6.1-sol', displayName: 'GPT-6.1 Sol', isDefault: true, hidden: false, supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'], defaultReasoningEffort: 'medium', contextWindow: 400000 },
  { id: 'gpt-6.1-luna', displayName: 'GPT-6.1 Luna', isDefault: false, hidden: false, supportedReasoningEfforts: ['low', 'medium'], defaultReasoningEffort: 'low', contextWindow: 200000 },
  { id: 'gpt-plain', displayName: 'Plain', isDefault: false, hidden: false }
];
const CAPACITY = 'ERROR: Selected model is at capacity. Please try a different model.';
const routeTo = (modelId, over = {}) => ({ decision: 'ROUTED', role: 'Builder', provider: 'codex', model: { adapterId: 'codex', modelId }, ...over });

async function world(t, { failFirst = false } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'kairo-g1-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const path = harnessHomePaths(home).codexModelsLastGoodPath;
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify({ savedAt: Date.now(), models: CODEX_ROWS }));
  const calls = [], errors = [];
  // The hook writes this marker into every task it delegates through a transport wrapper; a direct `team exec` has none.
  const MARK = 'Kairo-Execution-Id: 3f1f2d9e-7c1a-4f2b-9a3e-5d6b7c8d9e0f\n';
  // `marked` is true (the hook's marker), false (none) or the exact text to put before the task (altered, duplicated or forged markers).
  const deps = (route, marked, extra) => ({
    homeDir: home, resolveRoot: async () => home, env: { ...process.env, CODEX_HOME: join(home, 'codex-home-trust') },
    stdout: { write: () => {} }, stderr: { write: x => errors.push(String(x)) }, isModelExecutable: async () => true, readCatalogs: async () => [], requireSubscriptionSession: false,
    verifyClaudeReadOnlySandbox: async () => ({ verified: true }), verifyCodexReadOnlySandbox: async () => ({ verified: true }),
    readTeamRoute: async () => route, stdin: Readable.from([`${typeof marked === 'string' ? marked : marked ? MARK : ''}task\n`]),
    spawn: (command, args, options) => {
      calls.push({ command, args, options });
      const child = new EventEmitter();
      child.stdout = new PassThrough(); child.stderr = new PassThrough();
      const failing = failFirst && calls.length === 1;
      queueMicrotask(() => { child.stdout.end(failing ? '' : 'answer\n'); child.stderr.end(failing ? `${CAPACITY}\n` : ''); child.emit('close', failing ? 17 : 0, null); });
      return child;
    },
    ...extra
  });
  const run = (options, route, { marked = true, ...extra } = {}) => runTeamExecCli({ noRecord: true, role: 'Builder', ...options }, deps(route, marked, extra));
  const efforts = () => calls.map(call => call.args.filter((arg, i) => call.args[i - 1] === '-c' && arg.startsWith('model_reasoning_effort=')));
  return { home, calls, run, efforts, message: () => errors.join('') };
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

// The marker is a label that links ledger rows, not an authorization: whatever the task text carries, the authority is the decision of the route.
const MARKERS = {
  absent: false,
  'malformed id': 'Kairo-Execution-Id: not a valid id!\n',
  'two different ids': 'Kairo-Execution-Id: 3f1f2d9e-7c1a-4f2b-9a3e-5d6b7c8d9e0f\nKairo-Execution-Id: 11111111-2222-4333-8444-555555555555\n',
  'forged valid id': 'Kairo-Execution-Id: aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee\n',
  'not at the start of a line': 'see Kairo-Execution-Id: 3f1f2d9e-7c1a-4f2b-9a3e-5d6b7c8d9e0f\n'
};
for (const [name, marked] of Object.entries(MARKERS)) {
  test(`G1: with the marker ${name}, a role launch is bound to the effort of its route exactly as with the hook marker (no downgrade to a direct operation)`, async t => {
    const f = await world(t);
    const route = routeTo('gpt-6.1-sol', { effort: 'high' });
    assert.equal(await f.run({ provider: 'codex', model: 'gpt-6.1-sol' }, route, { marked }), 0);
    assert.equal(await f.run({ provider: 'codex', model: 'gpt-6.1-sol', effort: 'low' }, route, { marked }), 1);
    assert.match(f.message(), /effort_not_routed.*high.*low/s);
    assert.deepEqual(f.efforts(), [['model_reasoning_effort="high"']]);
    assert.equal(f.calls.length, 1, 'the refused launch spawned nothing');
  });
}

test('G1: a legitimate direct operation (no role, no directive) keeps its explicit effort and gets none supplied; the model still needs its declared efforts', async t => {
  const f = await world(t);
  const direct = { marked: false };
  assert.equal(await f.run({ role: undefined, provider: 'codex', model: 'gpt-6.1-sol', effort: 'low' }, routeTo('gpt-6.1-sol', { effort: 'high' }), direct), 0, f.message());
  assert.equal(await f.run({ role: undefined, provider: 'codex', model: 'gpt-6.1-sol' }, routeTo('gpt-6.1-sol', { effort: 'high' }), direct), 0, f.message());
  assert.deepEqual(f.efforts(), [['model_reasoning_effort="low"'], []]);
  assert.equal(await f.run({ role: undefined, provider: 'codex', model: 'gpt-plain', effort: 'xhigh' }, routeTo('gpt-plain'), direct), 1);
  assert.match(f.message(), /effort_unsupported/);
  assert.equal(f.calls.length, 2);
});

test('G1: each attempt runs at the effort of its own decision: a replacement without an effort of its own never inherits the failed attempt effort', async t => {
  const f = await world(t, { failFirst: true });
  const next = { provider: 'codex', model: { modelId: 'gpt-plain' } };
  assert.equal(await f.run({ provider: 'codex', model: 'gpt-6.1-sol' }, routeTo('gpt-6.1-sol', { effort: 'high' }), { nextExecRoute: async () => next }), 0);
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.efforts(), [['model_reasoning_effort="high"'], []]);
});

test('G1: a replacement that names its own effort runs at that effort, not at the previous one', async t => {
  const f = await world(t, { failFirst: true });
  const next = { provider: 'codex', model: { modelId: 'gpt-6.1-luna' }, effort: 'low' };
  assert.equal(await f.run({ provider: 'codex', model: 'gpt-6.1-sol' }, routeTo('gpt-6.1-sol', { effort: 'xhigh' }), { nextExecRoute: async () => next }), 0);
  assert.deepEqual(f.efforts(), [['model_reasoning_effort="xhigh"'], ['model_reasoning_effort="low"']]);
});

test('G1: a replacement whose effort its model does not support is refused with the explicit cause and is never launched', async t => {
  const f = await world(t, { failFirst: true });
  const next = { provider: 'codex', model: { modelId: 'gpt-plain' }, effort: 'xhigh' };
  // The exit code stays the first attempt's own (17: the capacity failure that started the replacement); the refusal of the replacement is explicit on stderr.
  assert.equal(await f.run({ provider: 'codex', model: 'gpt-6.1-sol' }, routeTo('gpt-6.1-sol', { effort: 'xhigh' }), { nextExecRoute: async () => next }), 17);
  assert.match(f.message(), /effort_unsupported.*xhigh is not a supported effort of gpt-plain.*Nothing was launched/s);
  assert.equal(f.calls.length, 1, 'only the first attempt was spawned');
});

test('G1: a provider change gets the effort of the new decision (and none when it names none), never the previous model effort', async t => {
  for (const [effort, expected] of [['high', true], [undefined, false]]) {
    const f = await world(t, { failFirst: true });
    const next = { provider: 'claude', model: { modelId: 'claude-sonnet-5-5' }, ...(effort ? { effort } : {}) };
    assert.equal(await f.run({ provider: 'codex', model: 'gpt-6.1-sol' }, routeTo('gpt-6.1-sol', { effort: 'medium' }), { nextExecRoute: async () => next }), 0, f.message());
    assert.equal(f.calls.length, 2);
    assert.deepEqual(f.efforts()[0], ['model_reasoning_effort="medium"']);
    assert.equal(f.calls[1].command === 'claude' || f.calls[1].args.includes('--model'), true);
    assert.equal(f.calls[1].args.includes('--effort'), expected, `claude effort ${effort}`);
    if (expected) assert.equal(f.calls[1].args[f.calls[1].args.indexOf('--effort') + 1], 'high');
    assert.ok(!f.calls[1].args.includes('medium'), 'the codex effort is never carried to claude');
  }
});

// Requested, routed, dispatched and observed are four different facts. The spawn argv proves what was dispatched, never what the provider served.
test('G1: a completed launch records the dispatched model and effort and leaves the served identity unconfirmed: the argv is not evidence of what was served', async t => {
  const f = await world(t);
  assert.equal(await f.run({ provider: 'codex', model: 'gpt-6.1-sol', noRecord: false }, routeTo('gpt-6.1-sol', { effort: 'high' })), 0, f.message());
  assert.deepEqual(f.efforts(), [['model_reasoning_effort="high"']], 'dispatched: what was put on the command line');
  const { launchLedgerPath } = await import('../src/global/team/launch-ledger.js');
  const rows = (await readFile(launchLedgerPath(f.home, f.home), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.ok(rows.length >= 1);
  for (const row of rows) {
    assert.equal(row.requestedModelId ?? 'gpt-6.1-sol', 'gpt-6.1-sol');
    assert.equal(row.observedModelId, undefined, 'nothing observed the served model');
    assert.notEqual(row.identityStatus, 'matched', 'a launch nobody observed is never matched');
  }
  const { servedIdentityOf } = await import('../src/global/team/model-identity.js');
  for (const row of rows) assert.deepEqual(servedIdentityOf(row), { servedModelId: null, servedIdentity: 'unconfirmed' });
});

test('G1: identity states stay apart: an echo of the requested configuration never confirms the served model, an unknown stays unknown and a different observed model is a mismatch', async () => {
  const { assessModelIdentity, servedIdentityOf, launchIdentities } = await import('../src/global/team/model-identity.js');
  const { describeCodexPass } = await import('../src/global/team/codex-provider-evidence.js');
  // Unknown: nothing observed.
  assert.deepEqual(assessModelIdentity({ requestedProvider: 'codex', requestedModel: 'gpt-6.1-sol' }).identityStatus, 'unverified');
  // Discrepant: an observed model that is not the requested one.
  const mismatch = assessModelIdentity({ requestedProvider: 'codex', requestedModel: 'gpt-6.1-sol', observedProvider: 'codex', observedModels: ['gpt-6.1-luna'] });
  assert.equal(mismatch.identityStatus, 'mismatch');
  assert.equal(mismatch.observedModelId, 'gpt-6.1-luna');
  // The requested configuration echoed back is the only thing Codex exposes: it never confirms what was served.
  assert.deepEqual(servedIdentityOf({ observedModelId: 'gpt-6.1-sol', observedSource: 'requested_echo' }), { servedModelId: null, servedIdentity: 'unconfirmed' });
  const identities = launchIdentities({ requested: 'gpt-6.1-sol', authorized: 'gpt-6.1-sol', dispatched: 'gpt-6.1-sol', served: { modelId: 'gpt-6.1-sol', source: 'requested_echo' } });
  assert.deepEqual(identities.served, { modelId: null, state: 'unconfirmed', source: null });
  assert.equal(identities.dispatched.modelId, 'gpt-6.1-sol', 'equal ids in two states prove nothing about a third');
  // A linked rollout is provenance, not identity: the pass is described as an echo, with no served model and nothing confirmed.
  const pass = describeCodexPass({ status: 'none-detected', rolloutLinked: true, requestedModelId: 'gpt-6.1-sol' });
  assert.deepEqual(pass.identity, { basis: 'requested_echo', servedModelId: null, confirmed: false });
  // Limitation pinned on purpose: no existing mechanism attests the SERVED effort (the rollout echoes the configured effort at most), so this record has
  // no effort identity. Adding one must say what attests it; until then an effort is routed and dispatched, never observed.
  assert.deepEqual(Object.keys(pass.identity).sort(), ['basis', 'confirmed', 'servedModelId']);
});

test('G1: the Reviewer keeps its permission restrictions on the governed transport: read-only sandbox, never the writable one, and no transport without read-only', async t => {
  const f = await world(t);
  const reviewer = (over = {}) => routeTo('gpt-6.1-sol', { role: 'Reviewer', effort: 'high', ...over });
  assert.equal(await f.run({ role: 'Reviewer', provider: 'codex', model: 'gpt-6.1-sol' }, reviewer(), { marked: 'Kairo-Execution-Id: 3f1f2d9e-7c1a-4f2b-9a3e-5d6b7c8d9e0f\n' }), 0, f.message());
  const [call] = f.calls;
  assert.ok(call.args.some((arg, i) => arg === '--sandbox' && call.args[i + 1] === 'read-only'), JSON.stringify(call.args));
  assert.ok(!call.args.includes('--approve-for-me'));
  assert.deepEqual(f.efforts(), [['model_reasoning_effort="high"']]);
  // Dropping the marker does not relax the role's restriction, and an explicit write permission is not honored for a Reviewer.
  assert.equal(await f.run({ role: 'Reviewer', provider: 'codex', model: 'gpt-6.1-sol' }, reviewer(), { marked: false }), 0, f.message());
  assert.ok(f.calls[1].args.some((arg, i) => arg === '--sandbox' && f.calls[1].args[i + 1] === 'read-only'));
  // A provider whose transport cannot carry read-only is refused before anything is spawned.
  assert.equal(await f.run({ role: 'Reviewer', provider: 'opencode', model: 'vendor/test' }, { decision: 'ROUTED', role: 'Reviewer', provider: 'opencode', model: { adapterId: 'opencode', modelId: 'vendor/test' } }), 1);
  assert.match(f.message(), /the role runs only on/);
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
