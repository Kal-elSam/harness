// L2 S15 (T17): a static hand-built agent that the route maps but whose definition does not run the authorized provider, model and effort.
// The core keeps a compatible agent, redirects an incompatible one through the existing kairo-codex transport (the same provider, model, effort, role and task bytes; never a new
// selection), records the redirection, and refuses when no equivalent transport exists. check-agent never recommends an agent that no valid path could admit.
// Every test uses a scratch directory outside the worktree; nothing here reads or writes the real home, ~/.claude, ~/.harness or the operational ledger.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fixture } from './team-route-fixture.test.js';
import { scoredModels } from './helpers/synthetic-evidence.js';
import { writeProjectStrategy } from '../src/global/team/project-strategy-store.js';
import { admissionContractPath } from '../src/global/team/admission-contract.js';
import { renderWrapperAgent } from '../src/global/hosts/claude-code.js';
import { disabledBridgeReason } from '../src/global/hosts/transport-agents.js';
import { loadProjectRoleCatalog } from '../src/global/intelligence/role-catalog.js';
import { evaluateAgentLaunch, runTeamCheckAgentCli, staticAgentRedirect } from '../src/global/team/claude-hooks.js';
import { runTeamExecCli, runTaskStashCli, boundTaskDigest } from '../src/global/team/team-exec.js';
import { readTeamRoute } from '../src/global/team/routing-input-cache.js';
import { assistantMessage, writeTranscript } from './helpers/claude-transcript.js';
import { matrixWorld, BUILDER_TEAM } from './core-hook/helpers.js';
import * as protocol from '../integrations/claude-code/kairo-router/hooks/launch-protocol.ts';

const EXEC_ID = '33333333-4444-4555-8666-777777777777';
const PINNED = name => `---\nname: ${name}\nmodel: haiku\n---\nRun:\ncodex exec \\\n  -m gpt-6.2-sol \\\n  -c model_reasoning_effort=high \\\n  -\n`;
const pinnedTo = (name, model, effort) => `---\nname: ${name}\nmodel: haiku\n---\nRun:\ncodex exec \\\n  -m ${model} \\\n${effort ? `  -c model_reasoning_effort=${effort} \\\n` : ''}  -\n`;

/** A Reviewer team on Codex, the route CLI of the shared fixture, and the agent directory of the user's home (the host loads the project's agents before the user's). */
async function world(t, { transport = true } = {}) {
  const f = await fixture(t);
  const model = { ...f.model };
  const other = f.inputs.models[1];
  await writeProjectStrategy(f.home, f.cwd, { ...f.strategy, projectTeam: [{ role: 'Reviewer', model, assignmentSource: 'recommended' }] });
  await f.cache({ roles: { Reviewer: { pool: scoredModels([model, other]) } }, models: scoredModels([model, other]) });
  await mkdir(join(f.cwd, '.kairo'), { recursive: true });
  await writeFile(join(f.cwd, '.kairo', 'roles.json'), JSON.stringify({ roles: [{ id: 'Reviewer', agents: [{ name: 'team-reviewer', adapterId: 'claude' }, { name: 'team-reviewer-codex', adapterId: 'codex' }] }] }));
  const agents = join(f.home, '.claude', 'agents');
  await mkdir(agents, { recursive: true });
  if (transport) await writeFile(join(agents, 'kairo-codex.md'), renderWrapperAgent('codex').content);
  const define = (name, text) => writeFile(join(agents, `${name}.md`), text);
  const route = (...extra) => { const ran = f.cli('--agent', 'team-reviewer', '--host', 'claude-code', ...extra); assert.equal(ran.status, 0, ran.stderr); return JSON.parse(ran.stdout); };
  return { ...f, agents, define, route };
}

// ---- (a) a compatible static agent is kept exactly as before ----------------------------------------------------------------------------------------------------

test('S15 (a): a mapped static agent whose definition runs the authorized provider, model and effort is kept: no redirect, no field', async t => {
  const w = await world(t);
  const plain = w.route();
  assert.equal(plain.decision, 'ROUTED');
  assert.equal(plain.targetAgent, null, 'no agent definition installed: the host-adapted route names none');
  await w.define('team-reviewer-codex', pinnedTo('team-reviewer-codex', plain.targetModel, plain.effort));
  const kept = w.route();
  assert.equal(kept.targetAgent, 'team-reviewer-codex');
  assert.equal('agentRedirect' in kept, false);
  assert.deepEqual({ ...kept, targetAgent: null }, plain, 'nothing else about the route changes');
});

test('S15 previous behavior: an agent with no definition (unreadable) and the route of a host-neutral caller are exactly as before', async t => {
  const w = await world(t);
  const neutral = JSON.parse(w.cli('--agent', 'team-reviewer').stdout);
  assert.equal(neutral.targetAgent, 'team-reviewer-codex', 'a host-neutral route names the registered agent without reading any definition');
  assert.equal('agentRedirect' in neutral, false);
  const { stdout } = w.cli('--role', 'Reviewer');
  assert.equal('agentRedirect' in JSON.parse(stdout), false);
});

// ---- (b) an incompatible static agent is redirected through kairo-codex with the authorized identity, and the redirect is recorded -------------------------------

test('S15 (b): an incompatible static agent is redirected to kairo-codex with the route provider, model, effort and role unchanged, and the redirect is recorded', async t => {
  const w = await world(t);
  const plain = w.route();
  await w.define('team-reviewer-codex', PINNED('team-reviewer-codex'));
  const answer = w.route();
  assert.equal(answer.targetAgent, 'kairo-codex');
  for (const key of ['decision', 'role', 'provider', 'model', 'targetModel', 'effort', 'containment', 'strategyFingerprint']) assert.deepEqual(answer[key], plain[key], `${key} is never reselected`);
  assert.equal(answer.targetModel, w.model.modelId);
  assert.notEqual(answer.targetModel, 'gpt-6.2-sol');
  assert.deepEqual(answer.agentRedirect, { state: 'redirected', code: 'AGENT_DISPATCH_REDIRECTED', from: 'team-reviewer-codex', transport: 'kairo-codex',
    provider: 'codex', model: w.model.modelId, effort: plain.effort, reason: answer.agentRedirect.reason, note: answer.agentRedirect.note });
  assert.ok(answer.why.endsWith(answer.agentRedirect.note), 'the one sentence of the record is the note');
  assert.match(answer.agentRedirect.reason, /team-reviewer-codex runs codex\/gpt-6\.2-sol at effort high/);
  assert.match(answer.why, /AGENT_DISPATCH_REDIRECTED/);
  assert.match(answer.why, /team-reviewer-codex.*kairo-codex/);
  // The route's own `why` stays at the front: the redirect is appended, never a replacement.
  assert.ok(answer.why.startsWith(plain.why));
});

test('S15 (b): the same model at another effort is also incompatible (the effort is part of the authorized decision)', async t => {
  const w = await world(t);
  const plain = w.route();
  await w.define('team-reviewer-codex', pinnedTo('team-reviewer-codex', plain.targetModel, plain.effort === 'xhigh' ? 'low' : 'xhigh'));
  assert.equal(w.route().agentRedirect?.state, 'redirected');
  await w.define('team-reviewer-codex', pinnedTo('team-reviewer-codex', plain.targetModel, null));
  assert.equal(w.route().agentRedirect?.state, 'redirected', 'a definition that names no effort runs the provider default, not the authorized effort');
});

test('S15 (b): a Claude-native definition of a codex role agent is incompatible too, and is redirected', async t => {
  const w = await world(t);
  await w.define('team-reviewer-codex', '---\nname: team-reviewer-codex\nmodel: sonnet\n---\nReview the diff.\n');
  const answer = w.route();
  assert.equal(answer.targetAgent, 'kairo-codex');
  assert.match(answer.agentRedirect.reason, /Claude-native agent, not a way to run codex/);
});

test('S15: the agent definitions are read as the host loads them: the project\'s agents before the user\'s', async t => {
  const w = await world(t);
  const plain = w.route();
  await w.define('team-reviewer-codex', PINNED('team-reviewer-codex'));
  assert.equal(w.route().agentRedirect?.state, 'redirected');
  const project = join(w.cwd, '.claude', 'agents');
  await mkdir(project, { recursive: true });
  await writeFile(join(project, 'team-reviewer-codex.md'), pinnedTo('team-reviewer-codex', plain.targetModel, plain.effort));
  const kept = w.route();
  assert.equal(kept.targetAgent, 'team-reviewer-codex', 'the project definition runs the authorized pair: it shadows the user\'s incompatible one');
  assert.equal('agentRedirect' in kept, false);
});

// ---- (c) payload integrity through the redirected launch, and (d) the Reviewer stays read-only -----------------------------------------------------------------

/** The hand-over and exec seams of the L2 U1 tests, driven by the REAL redirected route: a git project, a private home and a fake provider process. */
async function launchWorld(t, routeAnswer) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'kairo-l2s15-proj-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = await realpath(await mkdtemp(join(tmpdir(), 'kairo-l2s15-home-')));
  t.after(() => rm(home, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', root]);
  await mkdir(join(home, '.harness'), { recursive: true });
  await writeFile(join(home, '.harness', 'codex-models-last-good.json'), JSON.stringify({ savedAt: Date.now(), models: [{ id: routeAnswer.targetModel, isDefault: true, hidden: false }] }));
  const calls = [], errors = [];
  const spawn = (command, args) => {
    calls.push({ command, args });
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    queueMicrotask(() => { child.stdout.end('{"type":"result","result":"ok"}\n'); child.stderr.end(); child.emit('close', 0, null); });
    return child;
  };
  const routed = { decision: 'ROUTED', provider: routeAnswer.provider, model: routeAnswer.model, effort: routeAnswer.effort, role: routeAnswer.role };
  const env = { PATH: process.env.PATH, HOME: home, CODEX_HOME: join(home, 'codex-home'), TMPDIR: tmpdir(), LANG: 'C' };
  const deps = input => ({ homeDir: home, resolveRoot: async () => root, env, stdin: Readable.from([input]), stdout: { write: () => {} }, stderr: { write: x => errors.push(String(x)) },
    isModelExecutable: async () => true, readCatalogs: async () => [], requireSubscriptionSession: false, verifyCodexReadOnlySandbox: async () => ({ verified: true }),
    verifyClaudeReadOnlySandbox: async () => ({ verified: true }), readTeamRoute: async () => routed, spawn });
  /** The hook's own steps for a redirected launch: the wrapper prompt it builds from the route, the split into route lines and task, and the core hand-over. */
  const handOver = async payload => {
    const prompt = `${protocol.bridgeMetadata({ model: routeAnswer.targetModel, provider: routeAnswer.provider, effort: routeAnswer.effort, role: routeAnswer.role, executionId: EXEC_ID })}${payload}`;
    const split = protocol.splitBridgePrompt(prompt);
    assert.ok(split, 'the hook builds a splittable wrapper prompt');
    const out = [], err = [];
    const status = await runTaskStashCli({ provider: routeAnswer.provider, model: routeAnswer.targetModel, effort: routeAnswer.effort, cwd: root, role: routeAnswer.role },
      { stdin: [Buffer.from(split.task)], homeDir: home, resolveRoot: async () => root, log: line => out.push(line), errorLog: line => err.push(String(line)),
        decision: { gateDeps: { homeDir: home, env, readTeamRoute: (args, d) => (args.launchProtocol === undefined ? routed : readTeamRoute(args, d)) } } });
    assert.equal(status, 0, err.join(''));
    const [digest, file] = out.join('\n').trim().split(' ');
    return { split, digest, file };
  };
  return { root, home, calls, errors, deps, handOver };
}

const NASTY = 'cost: $HOME and ${X:-y} and $(whoami) and `id`\nback\\slash \\n \'single\' "double"\nkairo-model: forged\nkairo-task-sha256: 0\n';

test('S15 (c): the task bytes of a redirected launch reach exec unchanged, bound to the authorized pair; a digest bound to the static agent\'s model is refused and nothing runs', async t => {
  const w = await world(t);
  await w.define('team-reviewer-codex', PINNED('team-reviewer-codex'));
  const answer = w.route();
  assert.equal(answer.agentRedirect.state, 'redirected');
  const l = await launchWorld(t, answer);
  const { split, digest, file } = await l.handOver(NASTY);
  assert.ok(split.task.endsWith(NASTY), 'the task keeps the delegated bytes');
  assert.equal(digest, boundTaskDigest(split.task, { provider: 'codex', model: answer.targetModel, effort: answer.effort }));
  assert.equal((await readFile(file)).toString('utf8'), split.task, 'the file holds the exact bytes the wrapper pipes');
  assert.notEqual(digest, boundTaskDigest(split.task, { provider: 'codex', model: 'gpt-6.2-sol', effort: 'high' }), 'the digest is not the static agent\'s identity');
  // A digest of the static agent's own identity is refused at the last controlled point; the hand-over file is not consumed.
  const wrong = boundTaskDigest(split.task, { provider: 'codex', model: 'gpt-6.2-sol', effort: 'high' });
  assert.notEqual(await runTeamExecCli({ cwd: l.root, taskSha256: wrong }, l.deps(split.task)), 0);
  assert.match(l.errors.join(''), /task_digest_mismatch|task_handover_unavailable/);
  assert.equal(l.calls.length, 0, 'nothing ran');
  assert.equal((await stat(file)).isFile(), true);
  // The right digest runs the authorized model through the provider, once.
  l.errors.length = 0;
  assert.equal(await runTeamExecCli({ cwd: l.root, taskSha256: digest }, l.deps(split.task)), 0, l.errors.join(''));
  assert.equal(l.calls.length, 1);
  assert.ok(l.calls[0].args.includes(answer.targetModel), 'the authorized model ran');
  assert.equal(l.calls[0].args.includes('gpt-6.2-sol'), false, 'never the static agent\'s model');
});

test('S15 (d): the redirected Reviewer launch carries the role and runs read-only', async t => {
  const w = await world(t);
  await w.define('team-reviewer-codex', PINNED('team-reviewer-codex'));
  const answer = w.route();
  assert.equal(answer.role, 'Reviewer');
  assert.equal(answer.agentRedirect.state, 'redirected');
  const l = await launchWorld(t, answer);
  const { split, digest } = await l.handOver('review the diff\n');
  assert.equal(protocol.routeLine(split.route, 'provider'), 'codex');
  assert.equal(protocol.routeLine(split.route, 'model'), answer.targetModel);
  assert.match(split.task, /^kairo-role: Reviewer\n/, 'the role travels with the task');
  assert.equal(await runTeamExecCli({ cwd: l.root, taskSha256: digest }, l.deps(split.task)), 0, l.errors.join(''));
  assert.equal(l.calls.length, 1);
  assert.match(l.calls[0].args.join(' '), /read-only/, 'the Reviewer containment is the exec one, whatever agent was asked');
});

// ---- (e) no equivalent transport: the launch is refused, never given the static agent's model --------------------------------------------------------------------

test('S15 (e): kairo-codex is not installed: the route says refused, keeps the static agent (so the hook denies) and never names the static agent\'s model as the route\'s', async t => {
  const w = await world(t, { transport: false });
  const plain = w.route();
  await w.define('team-reviewer-codex', PINNED('team-reviewer-codex'));
  const answer = w.route();
  assert.equal(answer.agentRedirect.state, 'refused');
  assert.equal(answer.agentRedirect.code, 'AGENT_DISPATCH_REDIRECT_REFUSED');
  assert.equal(answer.agentRedirect.from, 'team-reviewer-codex');
  assert.match(answer.agentRedirect.reason, /kairo-codex is not installed as the managed Kairo transport/);
  assert.equal(answer.targetAgent, 'team-reviewer-codex', 'the agent is not replaced: the launch conformance check denies it');
  assert.equal(answer.targetModel, plain.targetModel);
  assert.equal(answer.effort, plain.effort);
});

test('S15 (e): a copy of the transport that is not the managed wrapper is not an equivalent transport', async t => {
  const w = await world(t);
  await w.define('kairo-codex', '---\nname: kairo-codex\nmodel: haiku\n---\nRun codex exec -m gpt-6.2-sol.\n');
  await w.define('team-reviewer-codex', PINNED('team-reviewer-codex'));
  assert.equal(w.route().agentRedirect.state, 'refused');
});

test('S15 (e): a provider with no authorized bridge is refused with the disabled-bridge reason; a provider with no transport at all is refused too', async t => {
  const w = await world(t);
  await w.define('team-reviewer-codex', PINNED('team-reviewer-codex'));
  const base = { decision: 'ROUTED', role: 'Reviewer', targetAgent: 'team-reviewer-codex', targetModel: 'gpt-x', effort: 'high' };
  const ctx = { projectRoot: w.cwd, userHome: w.home };
  const cursor = staticAgentRedirect({ ...base, provider: 'cursor' }, ctx);
  assert.equal(cursor.agentRedirect.state, 'refused');
  assert.ok(cursor.agentRedirect.reason.includes(disabledBridgeReason('kairo-cursor')));
  const none = staticAgentRedirect({ ...base, provider: 'no-such-provider' }, ctx);
  assert.equal(none.agentRedirect.state, 'refused');
  assert.match(none.agentRedirect.reason, /no governed Kairo transport exists for no-such-provider/);
  for (const answer of [cursor, none]) assert.equal(answer.targetAgent, 'team-reviewer-codex', 'never replaced, never given another model');
});

test('S15: a route that is not ROUTED, names no agent, or names a transport is returned as it came', async t => {
  const w = await world(t);
  const ctx = { projectRoot: w.cwd, userHome: w.home };
  for (const route of [{ decision: 'STALE', provider: 'codex', targetAgent: 'team-reviewer-codex', targetModel: 'm' }, { decision: 'ROUTED', provider: 'codex', targetAgent: null, targetModel: 'm' },
    { decision: 'ROUTED', provider: 'codex', targetAgent: 'kairo-codex', targetModel: 'm' }, { decision: 'ROUTED', provider: 'claude', targetAgent: 'team-reviewer', targetModel: 'sonnet' }]) {
    assert.deepEqual(staticAgentRedirect(route, ctx), route);
  }
});

// ---- L52: the same decision travels in the launch directive (the real core, a child process under a scratch environment) ------------------------------------------

async function directiveWorld(t, { transport = true } = {}) {
  const w = await matrixWorld('s15-directive', { team: BUILDER_TEAM });
  t.after(() => rm(w.dirs.root, { recursive: true, force: true }));
  const agents = join(w.dirs.harness, '.claude', 'agents');
  await mkdir(agents, { recursive: true });
  if (transport) await writeFile(join(agents, 'kairo-codex.md'), renderWrapperAgent('codex').content);
  await mkdir(join(w.dirs.project, '.kairo'), { recursive: true });
  await writeFile(join(w.dirs.project, '.kairo', 'roles.json'), JSON.stringify({ roles: [{ id: 'Builder', agents: [{ name: 'team-builder', adapterId: 'claude' }, { name: 'team-builder-codex', adapterId: 'codex' }] }] }));
  const define = (name, text) => writeFile(join(agents, `${name}.md`), text);
  const ask = () => { const ran = w.directive('team-builder', { originalProvider: 'claude' }); assert.equal(ran.status, 0, ran.stderr); return ran.json; };
  return { ...w, define, ask };
}

test('S15 (L52): a directive whose target agent is an incompatible static agent carries the redirect record; the directive stays valid and the target is the transport', async t => {
  const w = await directiveWorld(t);
  const plain = w.ask();
  assert.equal(plain.action, 'redirect');
  await w.define('team-builder-codex', pinnedTo('team-builder-codex', 'gpt-6.2-sol', 'high'));
  const directive = w.ask();
  assert.equal(directive.target.agent, 'kairo-codex');
  assert.deepEqual(directive.target.agentRedirect, { state: 'redirected', code: 'AGENT_DISPATCH_REDIRECTED', from: 'team-builder-codex', transport: 'kairo-codex', provider: 'codex',
    model: plain.target.model, effort: plain.target.effort ?? null, reason: directive.target.agentRedirect.reason, note: directive.target.agentRedirect.note });
  assert.match(directive.target.agentRedirect.note, /^AGENT_DISPATCH_REDIRECTED: team-builder-codex is not a way to run/);
  for (const key of ['provider', 'model', 'effort', 'role']) assert.deepEqual(directive.target[key], plain.target[key], `${key} is never reselected`);
  assert.equal(directive.row, plain.row);
  assert.deepEqual(protocol.validateDirective(directive), { valid: true, errors: [] });
  assert.equal(protocol.validateDirective({ ...directive, target: { ...directive.target, agentRedirect: { ...directive.target.agentRedirect, note: undefined } } }).valid, false, 'a redirected record with no note is not a valid record');
  assert.equal(protocol.validateDirective({ ...directive, target: { ...directive.target, agentRedirect: { state: 'moved' } } }).valid, false);
});

test('S15 (L52): a directive refusal keeps the static agent as the target with a refused record; a compatible agent and an unreadable one carry none', async t => {
  const w = await directiveWorld(t, { transport: false });
  const plain = w.ask();
  assert.equal('agentRedirect' in plain.target, false, 'no definition: nothing to judge, as before');
  await w.define('team-builder-codex', pinnedTo('team-builder-codex', 'gpt-6.2-sol', 'high'));
  const refused = w.ask();
  assert.equal(refused.target.agent, 'team-builder-codex');
  assert.equal(refused.target.agentRedirect.state, 'refused');
  assert.equal(refused.target.agentRedirect.code, 'AGENT_DISPATCH_REDIRECT_REFUSED');
  assert.deepEqual(protocol.validateDirective(refused), { valid: true, errors: [] });
  await w.define('team-builder-codex', pinnedTo('team-builder-codex', plain.target.model, plain.target.effort));
  const kept = w.ask();
  assert.equal(kept.target.agent, 'team-builder-codex');
  assert.equal('agentRedirect' in kept.target, false);
});

// ---- (f) check-agent advice names only launches that a valid path admits -----------------------------------------------------------------------------------------

async function adviceWorld(t, { transport }) {
  const base = await mkdtemp(join(tmpdir(), 'kairo-l2s15-advice-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const home = join(base, 'home'), repo = join(base, 'repo');
  await mkdir(join(home, '.claude', 'agents'), { recursive: true });
  await mkdir(join(repo, '.kairo'), { recursive: true });
  execFileSync('git', ['init', '-q', repo]);
  await writeFile(join(repo, '.kairo', 'roles.json'), JSON.stringify({ roles: [{ id: 'Reviewer', agents: [{ name: 'my-reviewer', adapterId: 'claude' }, { name: 'my-reviewer-codex', adapterId: 'codex' }] }] }));
  const agents = join(home, '.claude', 'agents');
  await writeFile(join(agents, 'my-reviewer-codex.md'), PINNED('my-reviewer-codex'));
  if (transport) await writeFile(join(agents, 'kairo-codex.md'), renderWrapperAgent('codex').content);
  const root = await realpath(repo);
  // A model-less agent runs the inherited parent model, which check-agent reads from the parent message of the Agent call: this world's parent ran an included model.
  const sessionId = '0f0f0f0f-0000-4000-8000-00000000c1a1', toolUseId = 'toolu_s15_parent';
  const transcriptPath = writeTranscript(home, sessionId, [assistantMessage({ sessionId, model: 'claude-sonnet-5-5', toolUseIds: [toolUseId] })]);
  const ask = async name => { const out = []; const verdict = await runTeamCheckAgentCli({ agent: name, cwd: root, json: true, sessionId, transcriptPath, toolUseId }, { userHome: home, homeDir: join(base, 'harness'), log: line => out.push(line), env: { ...process.env, HARNESS_HOME: join(base, 'harness') } }); return verdict; };
  // L47: a bridge wrapper is allowed only under an effective admission activation (it runs only a hook-bound hand-over). This writes the activation record the way the core reads it.
  const activate = async () => {
    const path = admissionContractPath(join(base, 'harness'), root);
    await mkdir(dirname(path), { recursive: true });
    const activatedAt = '2026-11-06T00:00:00.000Z';
    await writeFile(path, JSON.stringify({ schema: 'kairo.admission-contract/v1', contract: 1, enabled: true, activatedAt, coreCommit: 'fixture', pluginVersion: 'fixture',
      activation: { protocolVersions: ['kairo.launch-directive/v1'], consumers: ['hook', 'team-exec', 'service-route'], activatedAt } }));
  };
  return { home, root, ask, activate };
}

test('S15 (f): with a valid redirect path check-agent may name the codex static agent; without kairo-codex it never does, and it names the agents that would be admitted', async t => {
  const withPath = await adviceWorld(t, { transport: true });
  const open = await withPath.ask('kairo-reviewer');
  assert.equal(open.allowed, false);
  assert.match(open.reason, /Launch my-reviewer or my-reviewer-codex to run Reviewer\./);
  const bare = await adviceWorld(t, { transport: false });
  const closed = await bare.ask('kairo-reviewer');
  assert.equal(closed.allowed, false);
  assert.match(closed.reason, /Launch my-reviewer to run Reviewer\./);
  assert.equal(closed.reason.includes('my-reviewer-codex'), false, 'a launch no path could admit is never recommended');
});

test('S15 (f): when the only candidate is a codex static agent and no transport exists, there is no recommendation (a sync is suggested instead)', async t => {
  const bare = await adviceWorld(t, { transport: false });
  const catalog = loadProjectRoleCatalog({ projectRoot: bare.root });
  const names = new Set(['my-reviewer-codex']);
  const gated = evaluateAgentLaunch('kairo-reviewer', catalog, names, { reachable: () => false });
  assert.equal(gated.allowed, false);
  assert.equal(/Launch /.test(gated.reason), false);
});

test('S15 (f) previous behavior: evaluateAgentLaunch with no filter, allowed names and disabled bridges answer exactly as before', async t => {
  const bare = await adviceWorld(t, { transport: true });
  const catalog = loadProjectRoleCatalog({ projectRoot: bare.root });
  assert.deepEqual(evaluateAgentLaunch('my-reviewer', catalog), { allowed: true });
  assert.deepEqual(evaluateAgentLaunch('kairo-codex', catalog), { allowed: true });
  assert.deepEqual(evaluateAgentLaunch('kairo-cursor', catalog), { allowed: false, reason: disabledBridgeReason('kairo-cursor') });
  const open = evaluateAgentLaunch('kairo-reviewer', catalog, new Set(['my-reviewer-codex']));
  assert.match(open.reason, /Launch my-reviewer or my-reviewer-codex to run Reviewer\./);
  assert.deepEqual(await bare.ask('my-reviewer'), { allowed: true });
  // L47: the inactive contract denies the bridge wrapper before dispatch (the pure name evaluation above still allows it); once the contract is active the answer is the previous one.
  const inactive = await bare.ask('kairo-codex');
  assert.equal(inactive.allowed, false);
  assert.equal(inactive.code, 'handover_unavailable');
  assert.match(inactive.reason, /kairo team admission activate --hook-protocol kairo\.launch-directive\/v1/);
  await bare.activate();
  assert.deepEqual(await bare.ask('kairo-codex'), { allowed: true });
});
