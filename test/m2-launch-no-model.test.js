// M2 recovery (S4): two real launch errors of the managed runtime 4f289d26f.
//   E1: `kairo-explorer` launched with no `model` was denied by billing: "The assistant message that issued this Agent call is not in the parent
//       session transcript" (parent_message_absent). The hook asks check-agent while Claude Code has not written the parent assistant row yet, so the
//       parent model cannot be identified. A governed role whose route names its seat does not run on the parent model: the seat decides, so the
//       launch is judged on the route's model. Without a route, billing keeps its deny.
//   E2: `kairo-codex` launched with a `Kairo-Role: Explorer` line and a linked task was denied with P17 (unknown agent). The transport resolves to
//       the role the line names; an unmarked launch, a delivering role and an unknown role keep the P17 they had.
// Offline: scratch homes and projects, the route injected (check-agent) or the official composition injected (launch directive).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { billingWorld } from './helpers/billing-world.js';
import { assistantMessage, writeTranscript } from './helpers/claude-transcript.js';
import { runTeamCheckAgentCli } from '../src/global/team/claude-hooks.js';
import { readTeamRoute } from '../src/global/team/routing-input-cache.js';
import { writeTeamSelection } from '../src/global/team/team-selection.js';
import { admissionContractPath } from '../src/global/team/admission-contract.js';
import { validateLaunchDirective } from '../src/global/team/launch-decision.js';

const V1 = 'kairo.launch-directive/v1';
const hook = await import(pathToFileURL(new URL('../integrations/claude-code/kairo-router/hooks/launch-protocol.ts', import.meta.url).pathname).href);
const SESSION = '2a8cd06f-ade7-439e-938e-ed8f99cd769c';
const TOOL_USE = 'toolu_017qE4cC5iMaV42vvaKaCVw1';

// ---------- E1: billing of a model-less governed role launch ----------

/** A world with the installed `kairo-explorer` role agent: a definition with no model of its own, as the managed one is (it inherits unless the seat decides). */
const worldFor = t => {
  const w = billingWorld({}); t.after(w.cleanup);
  mkdirSync(join(w.project, '.claude', 'agents'), { recursive: true });
  writeFileSync(join(w.project, '.claude', 'agents', 'kairo-explorer.md'), '---\nname: kairo-explorer\ndescription: Explorer\n---\nKairo role.\n');
  return w;
};
const routed = (provider, targetModel, extra = {}) => async () => ({ decision: 'ROUTED', provider, targetModel, role: 'Explorer', targetAgent: provider === 'codex' ? 'kairo-codex' : 'kairo-explorer', ...extra });

/** check-agent as the hook calls it for `Agent(subagent_type, no model)`: the parent identified by session, transcript path and tool_use id. */
async function check(w, { agent = 'kairo-explorer', model, transcriptPath, readRoute, parent = true } = {}) {
  const output = [];
  const verdict = await runTeamCheckAgentCli({ agent, cwd: w.project, json: true, ...(model ? { model } : {}),
    ...(parent ? { sessionId: SESSION, transcriptPath, toolUseId: TOOL_USE } : {}) },
  { log: line => output.push(line), userHome: w.home, env: w.env, managedSettingsPath: null, resolveRoot: async () => w.project, ...(readRoute ? { readTeamRoute: readRoute } : {}) });
  assert.equal(output.pop(), JSON.stringify(verdict), 'the JSON output is the verdict');
  return verdict;
}

/** The transcript Claude Code has when PreToolUse fires: the thinking row of the message is written, the tool_use row of this call is not yet (E1). */
function transcriptWithoutParent(w) {
  const rows = assistantMessage({ sessionId: SESSION, model: 'claude-opus-5-5', toolUseIds: [] });
  return writeTranscript(w.home, SESSION, rows);
}
/** The same transcript once the row is flushed (what the final session file holds). */
function transcriptWithParent(w, model = 'claude-opus-5-5') {
  return writeTranscript(w.home, SESSION, assistantMessage({ sessionId: SESSION, model, toolUseIds: [TOOL_USE] }));
}

test('E1 evidence: the parent row of the Agent call is found once flushed, absent before it (a write-timing gap, not a wrong path or session)', async t => {
  const w = worldFor(t);
  const before = await check(w, { transcriptPath: transcriptWithoutParent(w) });
  assert.equal(before.code, 'billing_blocked');
  assert.equal(before.billing.reason, 'parent_message_absent');
  assert.equal(before.billing.diagnostic.sessionIdInRows, 'match', 'the session and the file are the right ones');
  assert.equal(before.billing.diagnostic.idMentionedElsewhere, false);
  const after = await check(w, { transcriptPath: transcriptWithParent(w) });
  assert.deepEqual(after, { allowed: true }, 'the same file with the row flushed identifies the parent');
});

test('E1: a model-less governed role launch whose parent row is not yet written is admitted on the route model of its Claude seat', async t => {
  const w = worldFor(t);
  const seen = [];
  const verdict = await check(w, { transcriptPath: transcriptWithoutParent(w), readRoute: async (input, deps) => { seen.push(input); return routed('claude', 'claude-sonnet-5-5')(input, deps); } });
  assert.deepEqual(verdict, { allowed: true, seatBilled: { provider: 'claude', model: 'claude-sonnet-5-5' } });
  assert.equal(seen.length, 1, 'one route read');
  assert.equal(seen[0].agent, 'kairo-explorer');
});

test('E1: a model-less governed role launch on a Codex seat is admitted: no Claude parent model runs it', async t => {
  const w = worldFor(t);
  assert.deepEqual(await check(w, { transcriptPath: transcriptWithoutParent(w), readRoute: routed('codex', 'gpt-6.1-terra') }), { allowed: true, seatBilled: { provider: 'codex', model: 'gpt-6.1-terra' } });
});

for (const [name, spec] of [['no parent flags at all', { parent: false }], ['a transcript that does not exist', { transcriptPath: '/nonexistent/x.jsonl' }]]) {
  test(`E1: the seat decides whatever the parent failure is (${name})`, async t => {
    const w = worldFor(t);
    assert.deepEqual(await check(w, { readRoute: routed('claude', 'claude-sonnet-5-5'), ...spec }), { allowed: true, seatBilled: { provider: 'claude', model: 'claude-sonnet-5-5' } });
  });
}

test('E1: the route model is still billed: a Claude seat on a blocked model keeps the billing deny, naming that model', async t => {
  const w = worldFor(t);
  const verdict = await check(w, { transcriptPath: transcriptWithoutParent(w), readRoute: routed('claude', 'claude-fable-5-2') });
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.code, 'billing_blocked');
  assert.match(verdict.reason, /fable/i);
});

for (const [name, readRoute] of [
  ['no route (decision is not ROUTED)', async () => ({ decision: 'NO_ROUTE', why: 'no approved team' })],
  ['a route read that throws', async () => { throw new Error('boom'); }],
  ['a route with no model', async () => ({ decision: 'ROUTED', provider: 'claude', targetModel: '' })],
]) {
  test(`E1: billing keeps its deny when there is no route to decide the model (${name})`, async t => {
    const w = worldFor(t);
    const verdict = await check(w, { transcriptPath: transcriptWithoutParent(w), readRoute });
    assert.equal(verdict.allowed, false);
    assert.equal(verdict.code, 'billing_blocked');
    assert.equal(verdict.billing.reason, 'parent_message_absent');
  });
}

test('E1 previous behavior: an agent that is not a governed role keeps the billing deny when the parent is absent (the route is never read)', async t => {
  const w = worldFor(t);
  mkdirSync(join(w.project, '.claude', 'agents'), { recursive: true });
  writeFileSync(join(w.project, '.claude', 'agents', 'plain.md'), '---\nname: plain\n---\nDo the work.\n');
  let reads = 0;
  const verdict = await check(w, { agent: 'plain', transcriptPath: transcriptWithoutParent(w), readRoute: async () => { reads += 1; return routed('claude', 'claude-sonnet-5-5')(); } });
  assert.equal(verdict.code, 'billing_blocked');
  assert.equal(verdict.billing.reason, 'parent_message_absent');
  assert.equal(reads, 0);
});

test('E1 previous behavior: an explicit model is evaluated as before and never replaced by the route model', async t => {
  const w = worldFor(t);
  const blocked = await check(w, { model: 'fable', transcriptPath: transcriptWithoutParent(w), readRoute: routed('claude', 'claude-sonnet-5-5') });
  assert.equal(blocked.code, 'billing_blocked');
  assert.match(blocked.reason, /fable/i);
  assert.deepEqual(await check(w, { model: 'sonnet', transcriptPath: transcriptWithoutParent(w), readRoute: routed('claude', 'claude-fable-5-2') }), { allowed: true });
});

test('E1 previous behavior: a resolvable parent model still decides a governed role launch (a blocked parent model is not replaced by the route)', async t => {
  const w = worldFor(t);
  const verdict = await check(w, { transcriptPath: transcriptWithParent(w, 'claude-fable-5-2'), readRoute: routed('claude', 'claude-sonnet-5-5') });
  assert.equal(verdict.code, 'billing_blocked', JSON.stringify(verdict));
  assert.equal(verdict.model.served, 'claude-fable-5-2');
});

// ---------- E2: the transport agent with a Kairo-Role line ----------

const SEATS = [
  { role: 'Explorer', available: true, tier: 'recommended', provider: 'codex', modelId: 'gpt-6.1-terra', physicalKey: 'codex::gpt-6.1-terra',
    configurationKey: 'codex::gpt-6.1-terra::medium', configuration: { effort: 'medium' }, nativeAgent: { agent: 'kairo-codex' } },
  { role: 'Builder', available: true, tier: 'recommended', provider: 'claude', modelId: 'claude-sonnet-5-5', physicalKey: 'claude::claude-sonnet-5-5',
    configurationKey: 'claude::claude-sonnet-5-5::medium', configuration: { effort: 'medium' }, nativeAgent: { agent: 'kairo-builder' } },
  { role: 'Deliverer', available: true, tier: 'recommended', provider: 'claude', modelId: 'claude-sonnet-5-5', physicalKey: 'claude::claude-sonnet-5-5',
    configurationKey: 'claude::claude-sonnet-5-5::medium', configuration: { effort: 'medium' }, nativeAgent: { agent: null } },
];
const officialState = { approval: { state: 'valid', approvalFingerprint: 'approved-fixture' }, preset: { seats: SEATS } };

async function world(t) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'kairo-m2-nomodel-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const home = join(base, 'home'), root = join(base, 'project');
  await mkdir(home); await mkdir(root);
  execFileSync('git', ['init', '-q', root], { env: { HOME: home, PATH: '/usr/bin:/bin' } });
  const taskDir = join(root, '.ai', 'tasks', 'task-1');
  await mkdir(taskDir, { recursive: true });
  await writeFile(join(taskDir, 'task.md'), '# Task\n\nFixture.\n');
  await writeFile(join(taskDir, 'status.json'), JSON.stringify({ schema: 'kairo.architect-task/v1', taskId: 'task-1', projectRoot: root,
    baseHead: 'a'.repeat(40), state: 'draft', createdAt: new Date().toISOString(), artifacts: { task: '.ai/tasks/task-1/task.md', plan: '.ai/tasks/task-1/plan.md' } }));
  const path = admissionContractPath(home, root);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify({ schema: 'kairo.admission-contract/v1', contract: 1, enabled: true,
    activation: { protocolVersions: [V1], consumers: ['hook', 'team-exec', 'service-route'], activatedAt: '2026-11-06T00:00:00.000Z' } }));
  await writeTeamSelection({ homeDir: home, projectRoot: root, scope: 'project', team: 'default' });
  return { home, root };
}
// The facts the hook declares for `Agent(subagent_type: agent, prompt carrying the markers)`: the transport is a Codex original, the role comes from the marker line.
const launchOf = (w, agent, { role, task = { id: 'task-1' }, originalProvider = agent === 'kairo-codex' ? 'codex' : 'claude' } = {}) => readTeamRoute({ agent, cwd: w.root, homeDir: w.home, launchProtocol: V1,
  launchFacts: JSON.stringify({ originalProvider, ...(role ? { role } : {}), rows: ['P12u'], sessionId: 's1', attemptId: 'a1', ...(task ? { task } : {}) }) },
{ officialTeamState: officialState, env: { HOME: w.home } });
const shape = d => [d.row, d.action, d.reasonCode];

test('E2: kairo-codex with Kairo-Role Explorer and a linked task resolves to the role and is admitted with the route model and effort', async t => {
  const w = await world(t);
  const d = await launchOf(w, 'kairo-codex', { role: 'Explorer' });
  assert.deepEqual(shape(d), ['P14', 'redirect', 'ROUTED_OPERATIONAL'], JSON.stringify(d));
  assert.deepEqual({ ...d.target }, { provider: 'codex', model: 'gpt-6.1-terra', agent: 'kairo-codex', effort: 'medium', role: 'Explorer' });
  assert.equal(d.identity.state, 'linked');
  assert.deepEqual(validateLaunchDirective(d), { valid: true, errors: [] });
  assert.equal(hook.validateDirective(d).valid, true, JSON.stringify(hook.validateDirective(d).errors));
});

test('E2: a role whose seat is on another provider is handled exactly as the role\'s own agent would be (redirected to that seat)', async t => {
  const w = await world(t);
  const bridge = await launchOf(w, 'kairo-codex', { role: 'Builder' });
  const own = await launchOf(w, 'kairo-builder', { role: undefined });
  assert.equal(bridge.action, own.action, `${JSON.stringify(shape(bridge))} vs ${JSON.stringify(shape(own))}`);
  assert.equal(bridge.target.provider, own.target.provider);
  assert.equal(bridge.target.model, own.target.model);
  assert.equal(bridge.target.role, own.target.role);
});

test('E2 previous behavior: kairo-codex with a linked task and no Kairo-Role line keeps P17 (unknown agent)', async t => {
  const w = await world(t);
  const d = await launchOf(w, 'kairo-codex', {});
  assert.deepEqual(shape(d), ['P17', 'deny', 'NO_AUTHORIZED_ROUTE'], JSON.stringify(d));
  assert.equal(d.qualification.state, 'scorer_failed');
  assert.deepEqual(d.qualification.qualified, []);
  assert.equal(d.target, undefined);
});

test('E2: a delivering role keeps the transport refusal (P17), and so does a role the registry does not carry', async t => {
  const w = await world(t);
  for (const role of ['Deliverer', 'No Such Role']) {
    const d = await launchOf(w, 'kairo-codex', { role });
    assert.deepEqual(shape(d), ['P17', 'deny', 'NO_AUTHORIZED_ROUTE'], `${role}: ${JSON.stringify(d)}`);
  }
});

test('E2 previous behavior: a role fact never changes a launch of a non-transport agent (the agent decides, as before)', async t => {
  const w = await world(t);
  const plain = await launchOf(w, 'kairo-builder', { role: undefined });
  const withRole = await launchOf(w, 'kairo-builder', { role: 'Explorer' });
  assert.deepEqual(shape(withRole), shape(plain));
  assert.deepEqual({ ...withRole.target }, { ...plain.target });
});

// The hook side: the marker line and the declared fact.
test('E2 hook: roleMarker reads one exact Kairo-Role line, and launchFacts declares it only for a transport agent', () => {
  assert.equal(hook.roleMarker('do it\nKairo-Task-Id: t1\nKairo-Role: Explorer\n'), 'Explorer');
  assert.equal(hook.roleMarker('Kairo-Role: Test Repro Runner'), 'Test Repro Runner');
  assert.equal(hook.roleMarker('Kairo-Role: Explorer\nKairo-Role: Reviewer'), undefined, 'distinct markers are no marker');
  assert.equal(hook.roleMarker('see Kairo-Role: Explorer inline'), undefined);
  assert.equal(hook.roleMarker('Kairo-Role: '), undefined);
  assert.equal(hook.roleMarker(undefined), undefined);
  const base = { originalProvider: 'codex', sessionId: 's', attemptId: 'a', taskId: 't1', attemptKind: 'initial', cached: [] };
  assert.equal(hook.launchFacts({ ...base, agent: 'kairo-codex', prompt: 'x\nKairo-Role: Explorer' }).role, 'Explorer');
  assert.equal('role' in hook.launchFacts({ ...base, agent: 'kairo-codex', prompt: 'x' }), false);
  assert.equal('role' in hook.launchFacts({ ...base, agent: 'kairo-explorer', prompt: 'x\nKairo-Role: Explorer' }), false);
  assert.equal('role' in hook.launchFacts({ ...base, agent: 'kairo-codex', taskId: undefined, prompt: 'x\nKairo-Role: Explorer' }), false, 'a role needs a linked task');
});

// E1 end to end: the real route reader (official team injected), no transcript row, a Codex Explorer seat.
test('E1 end to end: kairo-explorer with no model and no parent row is admitted on the real route of its official seat', async t => {
  const w = await world(t);
  mkdirSync(join(w.root, '.claude', 'agents'), { recursive: true });
  writeFileSync(join(w.root, '.claude', 'agents', 'kairo-explorer.md'), '---\nname: kairo-explorer\ndescription: Explorer\n---\nKairo role.\n');
  const projects = join(w.home, '.claude', 'projects', '-scratch');
  mkdirSync(projects, { recursive: true });
  const transcript = join(projects, `${SESSION}.jsonl`);
  writeFileSync(transcript, `${JSON.stringify(assistantMessage({ sessionId: SESSION, model: 'claude-opus-5-5', toolUseIds: [] })[0])}\n`);
  const output = [];
  const verdict = await runTeamCheckAgentCli({ agent: 'kairo-explorer', cwd: w.root, json: true, sessionId: SESSION, transcriptPath: transcript, toolUseId: TOOL_USE },
    { log: line => output.push(line), userHome: w.home, homeDir: w.home, env: { HOME: w.home, HARNESS_HOME: w.home, PATH: process.env.PATH ?? '' }, managedSettingsPath: null,
      resolveRoot: async () => w.root, routeDeps: { officialTeamState: officialState, env: { HOME: w.home } } });
  assert.deepEqual(verdict, { allowed: true, seatBilled: { provider: 'codex', model: 'gpt-6.1-terra' } }, JSON.stringify(verdict));
});

test('E1: an unlinked official-team answer decides through its approved seat; an unapproved team or an unavailable seat decides nothing', async t => {
  const blocked = (approval, available = true) => async () => ({ decision: 'OFFICIAL_TEAM_BLOCKED', provider: null, model: null,
    officialTeam: { approval: { state: approval }, seat: { role: 'Explorer', available, provider: 'codex', modelId: 'gpt-6.1-terra' } } });
  const w = worldFor(t);
  const transcriptPath = transcriptWithoutParent(w);
  assert.deepEqual(await check(w, { transcriptPath, readRoute: blocked('valid') }), { allowed: true, seatBilled: { provider: 'codex', model: 'gpt-6.1-terra' } });
  for (const readRoute of [blocked('stale'), blocked('valid', false)]) {
    const verdict = await check(w, { transcriptPath, readRoute });
    assert.equal(verdict.billing?.reason, 'parent_message_absent');
  }
});

// M2 S4: check-agent --task-id reads the LINKED route of the launch; without it the answer is what it was (the unlinked read).
test('E1 --task-id: the linked task id reaches the route read; no task id reaches it without one (previous behavior)', async t => {
  const w = worldFor(t);
  const transcriptPath = transcriptWithoutParent(w);
  const seen = [];
  const readRoute = async input => { seen.push(input); return routed('claude', 'claude-sonnet-5-5')(); };
  const output = [];
  const run = taskId => runTeamCheckAgentCli({ agent: 'kairo-explorer', cwd: w.project, json: true, sessionId: SESSION, transcriptPath, toolUseId: TOOL_USE, ...(taskId ? { taskId } : {}) },
    { log: line => output.push(line), userHome: w.home, env: w.env, managedSettingsPath: null, resolveRoot: async () => w.project, readTeamRoute: readRoute });
  assert.deepEqual(await run('task-1'), { allowed: true, seatBilled: { provider: 'claude', model: 'claude-sonnet-5-5' } });
  assert.deepEqual(await run(undefined), { allowed: true, seatBilled: { provider: 'claude', model: 'claude-sonnet-5-5' } });
  assert.equal(seen[0].taskId, 'task-1');
  assert.equal('taskId' in seen[1], false);
});

test('E1 --task-id end to end: a linked official-team launch is billed on the real linked route, not the unlinked seat', async t => {
  const w = await world(t);
  mkdirSync(join(w.root, '.claude', 'agents'), { recursive: true });
  writeFileSync(join(w.root, '.claude', 'agents', 'kairo-explorer.md'), '---\nname: kairo-explorer\ndescription: Explorer\n---\nKairo role.\n');
  const projects = join(w.home, '.claude', 'projects', '-scratch');
  mkdirSync(projects, { recursive: true });
  const transcript = join(projects, `${SESSION}.jsonl`);
  writeFileSync(transcript, `${JSON.stringify(assistantMessage({ sessionId: SESSION, model: 'claude-opus-5-5', toolUseIds: [] })[0])}\n`);
  let linked = null;
  const spy = async (input, deps) => { const route = await readTeamRoute(input, deps); linked = route.decision; return route; };
  const output = [];
  const verdict = await runTeamCheckAgentCli({ agent: 'kairo-explorer', cwd: w.root, json: true, sessionId: SESSION, transcriptPath: transcript, toolUseId: TOOL_USE, taskId: 'task-1' },
    { log: line => output.push(line), userHome: w.home, homeDir: w.home, env: { HOME: w.home, HARNESS_HOME: w.home, PATH: process.env.PATH ?? '' }, managedSettingsPath: null,
      resolveRoot: async () => w.root, readTeamRoute: spy, routeDeps: { officialTeamState: officialState, env: { HOME: w.home } } });
  assert.deepEqual(verdict, { allowed: true, seatBilled: { provider: 'codex', model: 'gpt-6.1-terra' } }, JSON.stringify(verdict));
  assert.equal(linked, 'ROUTED', 'the linked task makes the official route ROUTED');
});

test('E1 --task-id: the CLI accepts --task-id (and --task-id=ID) on check-agent and answers a verdict', async t => {
  const w = worldFor(t);
  for (const flag of [['--task-id', 'task-1'], ['--task-id=task-1']]) {
    const stdout = execFileSync(process.execPath, [new URL('../bin/kairo.js', import.meta.url).pathname, 'team', 'check-agent', '--agent', 'kairo-explorer', '--model', 'haiku', ...flag, '--cwd', w.project, '--json'],
      { env: { HOME: w.home, HARNESS_HOME: w.home, PATH: process.env.PATH }, encoding: 'utf8' });
    assert.equal(JSON.parse(stdout).allowed, true, stdout);
  }
});
