// The chain a directive redirect to a transport-wrapped provider runs end to end: the hook rewrites the Agent call, the generated wrapper block
// runs `kairo team exec`, and exec decides the launch again. Real hook, real rendered wrapper block (stub `kairo` that runs the real bin, stub
// provider CLIs), real core, scratch state. No model runs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, writeFile, chmod, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { matrixWorld, BUILDER_TEAM, coreEnv, KAIRO_BIN } from './helpers.js';
import { guardActiveCheckouts } from '../core-hook-t0/guard.js';
import { drive, agentEvent, directivesOf, handedTask } from './live/support.js';
import { renderWrapperAgent } from '../../src/global/hosts/claude-code.js';
import { routingTracePath } from '../../src/global/team/routing-trace.js';
import { assistantMessage } from '../helpers/claude-transcript.js';
import { readProjectStrategy, writeProjectStrategy } from '../../src/global/team/project-strategy-store.js';
import { mkdtempSync as hermeticMkdtemp, rmSync as hermeticRm } from "node:fs";
import { tmpdir as hermeticTmpdir } from "node:os";
import { join as hermeticJoin } from "node:path";
// Hermetic: the Codex adapter reads the project trust state from CODEX_HOME (finding 10), so every launch in this file,
// in process or in a child that inherits the environment, sees an empty temporary Codex home, never the user's.
const hermeticCodexHome = hermeticMkdtemp(hermeticJoin(hermeticTmpdir(), "kairo-test-codex-home-"));
process.env.CODEX_HOME = hermeticCodexHome;
process.on("exit", () => hermeticRm(hermeticCodexHome, { recursive: true, force: true }));

guardActiveCheckouts();
const { runTeamExecCli } = await import(new URL('../../src/global/team/team-exec.js', import.meta.url).href);
const { handedExec } = await import('./handover.js');

const PROMPT = 'Do the work.\nKairo-Task-Id: task-1\n';

// The simulator records dispatch requests, not the definition Claude actually selects.
// Even a byte-for-byte managed wrapper on disk is not pre-dispatch host attestation.
for (const shadow of [false, true]) {
  test(`parent billing boundary: ${shadow ? 'shadowing homonym' : 'managed wrapper on disk'} cannot attest a Claude dispatch`, async () => {
    const w = await matrixWorld('rw-parent-billing-boundary', { team: BUILDER_TEAM });
    const managed = renderWrapperAgent('codex');
    const homeWrapper = join(w.dirs.home, managed.path);
    await mkdir(join(w.dirs.home, '.claude', 'agents'), { recursive: true });
    await writeFile(homeWrapper, managed.content);
    if (shadow) {
      await mkdir(join(w.dirs.project, '.claude', 'agents'), { recursive: true });
      await writeFile(join(w.dirs.project, managed.path), '---\nname: kairo-codex\nmodel: haiku\n---\nNot the managed wrapper.\n');
    }
    const sessionId = '00000000-0000-4000-8000-00000000b111';
    const transcript = [assistantMessage({ sessionId, model: 'claude-sonnet-5-5', toolUseIds: ['toolu_different_parent'] })];
    const out = drive(w, {
      sessionId, transcript,
      events: [agentEvent('team-builder', { prompt: PROMPT, tool_use_id: 'toolu_missing_parent' })],
    });
    assert.equal(directivesOf(out)[0]?.action, 'redirect', JSON.stringify({ response: directivesOf(out)[0], outcome: out.outcomes[0] }));
    assert.match(out.outcomes[0]?.denied ?? '', /iss(u|ue)[^\n]*Agent call is not in the parent session transcript/i);
    assert.deepEqual(out.launches, [], 'no Agent dispatch without transport attestation');
    assert.ok(out.runs.every(argv => !['task-stash', 'grant-agent'].includes(argv[2])), 'no hand-over or grant is created');
  });
}
const QL = { adapterId: 'codex', modelId: 'ql-unscored', displayName: 'ql-unscored', accessMode: 'automatic', evidenceStatus: 'unscored', utility: 1 };
const rows = async path => (await readFile(path, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line));

/**
 * The wrapper agent is an LLM that follows the rendered instructions: it strips the metadata lines it knows (kairo-model, kairo-provider,
 * kairo-effort and kairo-role) and sets `role` from the kairo-role line when there is one and `effort` from the kairo-effort line (the wrapper instructions say so). This runs the rendered shell block with that environment.
 * `forwardRole: false` models a wrapper generated before the kairo-role line existed: it leaves the line in the task and sets no role.
 */
async function runWrapper(w, launched, { forwardRole = true, ignoreHandover = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'kairo-redirect-'));
  const provider = launched.subagent_type.slice('kairo-'.length);
  const model = /^kairo-model: (\S+)/m.exec(launched.prompt)[1];
  const roleLine = /^kairo-role: ([^\r\n]+)\r?$/m.exec(launched.prompt)?.[1];
  const effortLine = /^kairo-effort: (\S+)/m.exec(launched.prompt)?.[1];
  const strip = forwardRole ? /^(kairo-model|kairo-provider|kairo-effort|kairo-role):[^\n]*\n/gm : /^(kairo-model|kairo-provider|kairo-effort):[^\n]*\n/gm;
  // The current wrapper follows the data hand-over: it uses the file the hook handed over (kairo-task-file) with its digest and never re-types the task. `forwardRole: false` is a wrapper
  // generated before the kairo-role line (exec reads the role from the hand-over bytes); `ignoreHandover` is a wrapper that knows nothing of the hand-over lines and writes the prompt it was given.
  const handed = ignoreHandover ? null : /^kairo-task-file: (\/[^\n]+)\nkairo-task-sha256: ([0-9a-f]{64})\n/m.exec(launched.prompt);
  if (!handed) await writeFile(join(dir, 'task.txt'), launched.prompt.replace(strip, ''));
  await writeFile(join(dir, 'kairo'), `#!/bin/sh\nexec ${process.execPath} ${KAIRO_BIN} "$@"\n`);
  await chmod(join(dir, 'kairo'), 0o755);
  // The stub codex answers `codex sandbox -P :read-only -C <root> -- <cmd>` like the real one for the read-only canary: a `touch` under the -C root fails
  // without creating the file, any other command runs. Every other invocation (the exec itself) just exits 0, as before.
  const codexStub = '#!/bin/sh\nif [ "$1" = sandbox ]; then\n  shift\n  while [ $# -gt 0 ] && [ "$1" != "--" ]; do\n    case "$1" in -C) root="$2"; shift 2;; *) shift;; esac\n  done\n  shift\n'
    + '  if [ "$1" = /usr/bin/touch ]; then case "$2" in "$root"/*) exit 1;; esac; fi\n  exec "$@"\nfi\nexit 0\n';
  await writeFile(join(dir, 'codex'), codexStub); await chmod(join(dir, 'codex'), 0o755);
  await writeFile(join(dir, 'claude'), '#!/bin/sh\nexit 0\n'); await chmod(join(dir, 'claude'), 0o755);
  // The wrapper has two shell blocks (L2 T6, S7): launch (detaches the attempt, prints `kairo-running: out=PATH`) and poll (run with that path, waits for the status file).
  const [block, pollBlock] = [...renderWrapperAgent(provider).content.matchAll(/```sh\n([\s\S]*?)\n```/g)].map(match => match[1]);
  const env = { ...coreEnv(w.dirs), PATH: `${dir}:${process.env.PATH}`, provider, model, task_file: handed ? handed[1] : join(dir, 'task.txt'), out: join(dir, 'out'), ...(handed ? { sha: handed[2] } : {}), ...(effortLine ? { effort: effortLine } : {}), ...(forwardRole && roleLine ? { role: roleLine } : {}) };
  const launch = spawnSync('sh', ['-c', block], { env, cwd: w.dirs.project, encoding: 'utf8', timeout: 90000 });
  const answerPath = /^kairo-running: out=(.+)$/m.exec(launch.stdout ?? '')?.[1];
  if (!answerPath) return { launch, code: 'none', err: launch.stderr ?? '', pollRan: false };
  // Polling never re-runs team exec (S7): the poll block gets only the path, and a `kairo` that records any call.
  await mkdir(join(dir, 'poll-bin'));
  await writeFile(join(dir, 'poll-bin', 'kairo'), '#!/bin/sh\ntouch "$0.ran"\nexit 97\n'); await chmod(join(dir, 'poll-bin', 'kairo'), 0o755);
  const poll = spawnSync('sh', ['-c', pollBlock], { env: { PATH: `${join(dir, 'poll-bin')}:${process.env.PATH}`, out: answerPath }, cwd: w.dirs.project, encoding: 'utf8', timeout: 90000 });
  return { launch, poll, code: String(poll.status), err: poll.stderr ?? '', pollRan: await stat(join(dir, 'poll-bin', 'kairo.ran')).then(() => true, () => false) };
}

// S10 (R3): a wrapper that ignores the hand-over lines (an older wrapper, or one that discards them) writes the prompt it was given, which carries no task. The current wrapper block
// refuses before launching anything (no digest, so no `kairo team exec`); and the core's record of the hand-over for that execution id keeps the digest mandatory, so exec refuses a
// launch with a wrong digest (task_digest_mismatch) and nothing runs: neither the omission nor a made-up digest is a way around the check.
test('R3: a wrapper that ignores the hand-over lines is refused by the block, and exec refuses a wrong digest with task_digest_mismatch; nothing runs', async () => {
  const w = await matrixWorld('rw-ignore-handover', { team: BUILDER_TEAM });
  const out = drive(w, { events: [agentEvent('team-builder', { prompt: PROMPT })] });
  const ran = await runWrapper(w, out.launches[0], { ignoreHandover: true });
  assert.notEqual(ran.launch.status, 0);
  assert.notEqual(ran.code, '0');
  assert.match(ran.launch.stderr, /Missing hand-over digest/);
  assert.doesNotMatch(ran.launch.stdout, /kairo-running/, 'nothing was launched');
  // The core side: the same hand-over task with a digest that names no attempt.
  const handed = /^kairo-task-file: (\/[^\n]+)\nkairo-task-sha256: ([0-9a-f]{64})\n/m.exec(out.launches[0].prompt);
  const spawns = [], err = [];
  const deps = { homeDir: w.dirs.harness, env: { PATH: process.env.PATH, CODEX_HOME: hermeticCodexHome }, isModelExecutable: async () => true, codexLoginStatus: async () => ({ state: 'chatgpt' }), stdin: [await readFile(handed[1])],
    stderr: { write: c => { err.push(String(c)); } }, stdout: { write() {} }, spawn: (command, args) => { spawns.push({ command, args }); throw new Error('nothing may run'); } };
  const wrong = handed[2].replace(/^./, c => (c === '0' ? '1' : '0'));
  const code = await runTeamExecCli({ provider: 'codex', model: 'sol', cwd: w.dirs.project, noRecord: true, role: 'Builder', taskSha256: wrong }, deps);
  assert.notEqual(code, 0);
  assert.match(err.join(''), /task_digest_mismatch/);
  assert.deepEqual(spawns, []);
  const exec = (await rows(routingTracePath(w.dirs.harness, w.dirs.project))).filter(r => r.source === 'exec');
  assert.deepEqual(exec, [], 'exec refused before any decision: no exec trace row');
});

async function acknowledgedSeatWorld(label) {
  const w = await matrixWorld(label, { team: [['Quality Lead', QL]], pools: { 'Quality Lead': [QL] } });
  const strategy = await readProjectStrategy(w.dirs.harness, w.dirs.project);
  await writeProjectStrategy(w.dirs.harness, w.dirs.project, { ...strategy, projectTeam: strategy.projectTeam.map(entry => ({ ...entry, assignmentSource: 'override',
    overrideEvidence: { capabilityAcknowledged: true, acknowledgedModel: { role: 'Quality Lead', adapterId: 'codex', modelId: 'ql-unscored' } } })) });
  await w.writeCache({ models: [QL], roles: { 'Quality Lead': { pool: [QL] } } });
  await w.writer('claude', 'sonnet');
  return w;
}
const CASES = [
  ['P14', 'Builder', async () => [await matrixWorld('rw-p14', { team: BUILDER_TEAM }), 'team-builder']],
  ['P12', 'Reviewer', async () => { const w = await matrixWorld('rw-p12'); await w.writer('claude', 'sonnet'); return [w, 'team-reviewer-codex']; }],
  ['P12u', 'Quality Lead', async () => { const w = await acknowledgedSeatWorld('rw-p12u'); await w.registerAgents('kairo-quality-lead'); return [w, 'kairo-quality-lead']; }],
];

for (const [row, role, make] of CASES) {
  for (const forwardRole of [true, false]) {
    test(`${row}: the hook's redirect to the wrapper runs through team exec for a linked task (${forwardRole ? 'wrapper forwards the role' : 'wrapper generated before the role line: exec reads it'})`, async () => {
      const [w, agent] = await make();
      const out = drive(w, { events: [agentEvent(agent, { prompt: PROMPT })] });
      assert.equal(directivesOf(out)[0].row, row);
      const launched = out.launches[0];
      assert.equal(launched.subagent_type, 'kairo-codex');
      assert.match(launched.prompt, new RegExp(`^kairo-role: ${role}\\r?$`, 'm'), 'the core-resolved role travels with the launch');
      const ran = await runWrapper(w, launched, { forwardRole });
      assert.equal(ran.code, '0', ran.err);
      assert.equal(ran.pollRan, false, 'the poll block never runs team exec again');
      const exec = (await rows(routingTracePath(w.dirs.harness, w.dirs.project))).filter(r => r.source === 'exec');
      assert.ok(exec.length >= 1, 'exec wrote its trace row');
      if (row === 'P12u') for (const r of exec) { assert.equal(r.routingClass, 'operational'); assert.equal(r.override, true); }
    });
  }
}

test('G1: a delegation without a task id runs through team exec bound to its role: the exec trace names the Builder role', async () => {
  const w = await matrixWorld('rw-notask-exec', { team: BUILDER_TEAM });
  const out = drive(w, { events: [agentEvent('team-builder')] });
  const ran = await runWrapper(w, out.launches[0]);
  assert.equal(ran.code, '0', ran.err);
  assert.equal(ran.pollRan, false, 'the poll block never runs team exec again');
  const exec = (await rows(routingTracePath(w.dirs.harness, w.dirs.project))).filter(r => r.source === 'exec');
  assert.ok(exec.length >= 1 && exec.every(r => r.role === 'Builder'), JSON.stringify(exec));
});

// G1: a delegation without a task id keeps the role the route resolved, so exec binds provider, model and effort to the route authority instead of running unbound.
test('a launch with no task marker still carries the role the route resolved', async () => {
  const w = await matrixWorld('rw-nomark', { team: BUILDER_TEAM });
  const out = drive(w, { events: [agentEvent('team-builder')] });
  assert.match(out.launches[0].prompt, /^kairo-model: sol\nkairo-provider: codex\nkairo-effort: medium\n(?:kairo-task-file: [^\n]+\nkairo-task-sha256: [0-9a-f]{64}\n)kairo-role: Builder\nKairo-Execution-Id: [0-9a-f-]+\n$/);
});

// ---- the gate keeps its rule: a role the team does not have is still denied, and a prompt cannot name a route the role lacks ----------------------
function execIn(w, { options = {}, task }) {
  const spawns = [], err = [];
  const deps = { homeDir: w.dirs.harness, env: { PATH: process.env.PATH, CODEX_HOME: hermeticCodexHome }, isModelExecutable: async () => true, codexLoginStatus: async () => ({ state: 'chatgpt' }), /* fake status: never run the real codex */ stdin: [Buffer.from(task)], stderr: { write: c => { err.push(String(c)); } }, stdout: { write() {} },
    spawn: (command, args) => { spawns.push({ command, args }); const c = new EventEmitter(); c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); setImmediate(() => c.emit('close', 0, null)); return c; } };
  return handedExec({ provider: 'codex', model: 'sol', cwd: w.dirs.project, noRecord: true, ...options }, deps).then(code => ({ code, spawns, err: err.join('') }));
}

test('a linked team exec with no role and no role line is still denied by P17', async () => {
  const w = await matrixWorld('rw-norole', { team: BUILDER_TEAM });
  const r = await execIn(w, { task: PROMPT });
  assert.notEqual(r.code, 0);
  assert.equal(r.spawns.length, 0);
  assert.match(r.err, /NO_AUTHORIZED_ROUTE, P17/);
});

test('a role line naming a role the team does not have is denied (P9 for a review role, P17 otherwise): the prompt cannot give a role a route', async () => {
  const w = await matrixWorld('rw-forged', { team: BUILDER_TEAM });
  for (const [role, expected] of [['Reviewer', /ELIGIBILITY_FAILURE, P9/], ['Explorer', /NO_AUTHORIZED_ROUTE, P17/]]) {
    const r = await execIn(w, { task: `kairo-role: ${role}\n${PROMPT}` });
    assert.notEqual(r.code, 0, role);
    assert.equal(r.spawns.length, 0, role);
    assert.match(r.err, expected, role);
  }
});

test('a role line that differs from --role, or two different role lines, refuses the launch before any decision or spawn', async () => {
  const w = await matrixWorld('rw-mismatch', { team: BUILDER_TEAM });
  for (const [options, task] of [[{ role: 'Builder' }, `kairo-role: Reviewer\n${PROMPT}`], [{}, `kairo-role: Builder\nkairo-role: Reviewer\n${PROMPT}`]]) {
    const r = await execIn(w, { options, task });
    assert.notEqual(r.code, 0);
    assert.equal(r.spawns.length, 0);
    assert.match(r.err, /role/i);
  }
});

test('an explicit --role equal to the role line runs as before', async () => {
  const w = await matrixWorld('rw-same', { team: BUILDER_TEAM });
  const r = await execIn(w, { options: { role: 'Builder' }, task: `kairo-role: Builder\n${PROMPT}` });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.spawns.length, 1);
});

// ---- the directive carries the role in its target and both validators read it the same way ---------------------------------------------------------
import { pathToFileURL } from 'node:url';
import { WORKTREE } from './helpers.js';
const core = await import(new URL('../../src/global/team/launch-decision.js', import.meta.url).href);
const hook = await import(pathToFileURL(join(WORKTREE, 'integrations', 'claude-code', 'kairo-router', 'hooks', 'launch-protocol.ts')).href);
test('the redirect target names the role the core resolved, and core and hook validate that field identically', async () => {
  const w = await matrixWorld('rw-validators', { team: BUILDER_TEAM });
  const d = w.directive('team-builder', { originalProvider: 'claude', sessionId: 's', attemptId: 'a' }).json;
  assert.equal(d.row, 'P14');
  assert.equal(d.target.role, 'Builder');
  for (const role of [undefined, 'Builder', '', 5, 'x'.repeat(81), 'a\u0000b']) {
    const candidate = structuredClone(d);
    if (role === undefined) delete candidate.target.role; else candidate.target.role = role;
    assert.equal(hook.validateDirective(candidate).valid, core.validateLaunchDirective(candidate).valid, JSON.stringify(role));
  }
  assert.equal(core.validateLaunchDirective({ ...d, target: { ...d.target, role: '' } }).valid, false);
});

// ---- L1: a native Claude launch of a read-only or scratch-only role is redirected, deterministically, to kairo-claude (team exec under srt) ----------
import { SONNET } from './helpers.js';
const containedWorld = (label, role) => matrixWorld(label, { team: [[role, SONNET]], pools: { [role]: [SONNET] } });
const FACTS = { originalProvider: 'claude', sessionId: 's', attemptId: 'a', rows: ['P12u'] };

for (const [agent, role, mode] of [['team-explorer', 'Explorer', 'read-only'], ['team-test-runner', 'Test Repro Runner', 'scratch-only']]) {
  test(`containment: ${agent} (${role}, ${mode}) is decided as a P12u redirect to claude that names the containment, with no credit`, async () => {
    const w = await containedWorld(`rw-contain-${mode}`, role);
    const d = w.directive(agent, FACTS).json;
    assert.equal(d.row, 'P12u');
    assert.equal(d.action, 'redirect');
    assert.equal(d.reasonCode, 'ROUTED_UNVERIFIED_OVERRIDE');
    assert.deepEqual([d.target.provider, d.target.role, d.target.containment], ['claude', role, mode]);
    assert.deepEqual(d.credit, { selection: 'none', independence: 'none' });
    assert.equal(d.identity.admissionBound, false, 'it needs no admission binding');
    assert.equal(core.validateLaunchDirective(d).valid, true);
    assert.equal(hook.validateDirective(d).valid, true);
    // Deterministic: the same facts decide the same row and target again.
    const again = w.directive(agent, FACTS).json;
    assert.deepEqual([again.row, again.target], [d.row, d.target]);
  });

  test(`containment: the hook launches ${agent} through kairo-claude carrying its role, model and execution id (the wrapper runs team exec)`, async () => {
    const w = await containedWorld(`rw-contain-hook-${mode}`, role);
    const out = drive(w, { events: [agentEvent(agent)] });
    assert.equal(directivesOf(out)[0].row, 'P12u');
    const launched = out.launches[0];
    assert.equal(out.outcomes[0].denied, null);
    assert.equal(launched.subagent_type, 'kairo-claude');
    assert.match(launched.prompt, new RegExp(`^kairo-model: sonnet\\nkairo-provider: claude\\n`));
    assert.match(launched.prompt, new RegExp(`^kairo-role: ${role}$`, 'm'));
    assert.match(launched.prompt, /^Kairo-Execution-Id: [0-9a-f-]{36}$/m);
    assert.equal('model' in launched, false, 'the wrapper gets no model alias of the work');
    assert.equal(launched.prompt.includes('Do the work.'), false, 'the wrapper prompt carries no task text (R1)');
    assert.match(handedTask(launched), /Do the work\.$/, 'the task is the hand-over bytes');
  });
}

test('containment: a caller that did not declare P12u is not redirected (the previous decision is kept), and a scoped-write role (Builder) never is', async () => {
  const w = await containedWorld('rw-contain-norows', 'Explorer');
  const noRows = w.directive('team-explorer', { originalProvider: 'claude', sessionId: 's', attemptId: 'a' }).json;
  assert.notEqual(noRows.row, 'P12u', 'a caller that cannot apply P12u never gets the contained P12u row');
  const b = await containedWorld('rw-contain-builder', 'Builder');
  const builder = b.directive('team-builder', FACTS).json;
  assert.equal(builder.row, 'P14');
  assert.equal(builder.target.containment, undefined);
  const out = drive(b, { events: [agentEvent('team-builder')] });
  assert.equal(out.launches[0].subagent_type, 'team-builder', 'the Builder is launched as before, not through kairo-claude');
});

test('containment: the admission-bound P12u (acknowledged seat) keeps its shape: no containment in its target', async () => {
  const w = await acknowledgedSeatWorld('rw-contain-seat');
  const d = w.directive('kairo-quality-lead', { originalProvider: 'claude', sessionId: 's', attemptId: 'a', rows: ['P12u'], task: { id: 'task-1' } }).json;
  assert.equal(d.row, 'P12u');
  assert.equal(d.identity.admissionBound, true);
  assert.equal(d.target.containment, undefined);
});

test('containment: core and hook validate the containment field identically, and a contained P12u is valid only for a Claude target with a legal mode', async () => {
  const w = await containedWorld('rw-contain-validators', 'Explorer');
  const d = w.directive('team-explorer', FACTS).json;
  assert.equal(d.target.containment, 'read-only');
  const variants = [['read-only', 'claude'], ['scratch-only', 'claude'], ['write', 'claude'], ['', 'claude'], [5, 'claude'], [undefined, 'claude'], ['read-only', 'codex']];
  for (const [containment, provider] of variants) {
    const candidate = structuredClone(d);
    candidate.target.provider = provider;
    if (provider !== 'claude') candidate.qualification.candidates = candidate.qualification.candidates.map(c => ({ ...c, provider }));
    if (containment === undefined) delete candidate.target.containment; else candidate.target.containment = containment;
    const coreValid = core.validateLaunchDirective(candidate).valid, hookValid = hook.validateDirective(candidate).valid;
    assert.equal(hookValid, coreValid, JSON.stringify([containment, provider]));
  }
  for (const bad of ['write', '', 5]) {
    const candidate = structuredClone(d); candidate.target.containment = bad;
    assert.equal(core.validateLaunchDirective(candidate).valid, false, JSON.stringify(bad));
    assert.equal(hook.validateDirective(candidate).valid, false, JSON.stringify(bad));
  }
  const toCodex = structuredClone(d); toCodex.target.provider = 'codex';
  assert.equal(core.validateLaunchDirective(toCodex).valid, false, 'a contained redirect never leaves Claude');
});

// ---- L1: kairo-claude is renderable, routed through team exec, and not part of what a sync installs ----------------------------------------------
import host, { WRAPPER_COMMANDS, WRAPPER_PROVIDERS, CONTAINED_WRAPPER_COMMANDS, INSTALLED_WRAPPER_COMMANDS } from '../../src/global/hosts/claude-code.js';
test('renderWrapperAgent("claude") renders kairo-claude through `kairo team exec --provider claude`; the provider wrapper table is unchanged and a sync installs it only when a Claude CLI is on PATH (L2 U4)', () => {
  const { path, content } = renderWrapperAgent('claude');
  assert.equal(path, '.claude/agents/kairo-claude.md');
  assert.match(content, /^name: kairo-claude$/m);
  assert.match(content, /kairo team exec --provider claude --model "\$model" --no-record \$\{effort:\+--effort "\$effort"\} \$\{role:\+--role "\$role"\}/);
  assert.match(content, /<!-- kairo-role: v1 host=claude-code role=kairo-claude -->/);
  assert.equal(renderWrapperAgent('codex').content.replaceAll('codex', 'claude'), content, 'same structure as every other transport wrapper: only the provider differs');
  assert.deepEqual(Object.keys(CONTAINED_WRAPPER_COMMANDS), ['claude']);
  assert.equal(Object.hasOwn(WRAPPER_COMMANDS, 'claude'), false, 'the provider wrapper table is unchanged: the contained wrapper joins the installed set through INSTALLED_WRAPPER_COMMANDS');
  assert.deepEqual(Object.keys(INSTALLED_WRAPPER_COMMANDS), [...Object.keys(WRAPPER_COMMANDS), 'claude']);
  assert.deepEqual(WRAPPER_PROVIDERS, [...Object.keys(WRAPPER_COMMANDS), 'claude']);
  assert.equal(host.renderWrapperAgents({ env: {} }).some(entry => entry.path.endsWith('kairo-claude.md')), false, 'no Claude CLI on PATH: a sync installs no kairo-claude');
  assert.throws(() => renderWrapperAgent('nope'), /Unsupported wrapper provider/);
});

// ---- L1: a linked (admission-bound) Reviewer that lands on Claude is contained too; admission, independence and task identity are decided as before ----
const REVIEW_PROMPT = 'Review it.\nKairo-Task-Id: task-1\n';
const reviewerWorld = async (label, pools) => {
  const w = await matrixWorld(label, pools ? { pools: { Reviewer: pools } } : {});
  await w.registerAgents('kairo-reviewer');
  return w;
};

test('containment: a linked Reviewer routed to Claude (another provider wrote for the task) is a P12 redirect that names the containment and runs through kairo-claude with the task marker kept', async () => {
  const w = await reviewerWorld('rw-contain-linked');
  await w.writer('codex', 'sol');
  const d = w.directive('kairo-reviewer', { ...FACTS, task: { id: 'task-1' } }).json;
  assert.equal(d.row, 'P12');
  assert.equal(d.identity.admissionBound, true);
  assert.deepEqual([d.target.provider, d.target.containment, d.target.role], ['claude', 'read-only', 'Reviewer']);
  assert.deepEqual(d.credit, { selection: 'provisional', independence: 'provisional' }, 'the governed credit of P12 is unchanged');
  assert.equal(core.validateLaunchDirective(d).valid, true);
  assert.equal(hook.validateDirective(d).valid, true);
  const out = drive(w, { events: [agentEvent('kairo-reviewer', { prompt: REVIEW_PROMPT })] });
  assert.equal(directivesOf(out)[0].row, 'P12');
  assert.equal(out.outcomes[0].denied, null);
  assert.equal(out.launches[0].subagent_type, 'kairo-claude');
  assert.match(out.launches[0].prompt, /^kairo-role: Reviewer$/m);
  assert.match(handedTask(out.launches[0]), /^Kairo-Task-Id: task-1$/m, 'the task identity travels with the launch, in the hand-over bytes and never in the wrapper prompt');
});

test('containment: independence is unchanged: when Claude wrote for the task and is the only reviewer provider, the Reviewer is still refused (P10) and nothing is launched', async () => {
  const w = await reviewerWorld('rw-contain-independence', [SONNET]);
  await w.writer('claude', 'sonnet');
  const out = drive(w, { events: [agentEvent('kairo-reviewer', { prompt: REVIEW_PROMPT })] });
  assert.equal(out.launches.length, 0);
  assert.match(out.outcomes[0].denied ?? '', /WAIT_FOR_INDEPENDENT_REVIEW, P10/);
});

test('containment: the Codex reviewer path is unchanged: a Reviewer that lands on Codex carries no containment and still launches kairo-codex', async () => {
  const w = await reviewerWorld('rw-contain-codex');
  await w.writer('claude', 'sonnet');
  const d = w.directive('team-reviewer-codex', { ...FACTS, task: { id: 'task-1' } }).json;
  assert.equal(d.row, 'P12');
  assert.equal(d.target.provider, 'codex');
  assert.equal(d.target.containment, undefined);
  const out = drive(w, { events: [agentEvent('team-reviewer-codex', { prompt: REVIEW_PROMPT })] });
  assert.equal(out.launches[0].subagent_type, 'kairo-codex');
});

test('containment: core and hook reject a containment on a non-Claude target the same way', async () => {
  const w = await reviewerWorld('rw-contain-codex-shape');
  await w.writer('claude', 'sonnet');
  const d = w.directive('team-reviewer-codex', { ...FACTS, task: { id: 'task-1' } }).json;
  assert.equal(d.target.provider, 'codex');
  const forged = structuredClone(d); forged.target.containment = 'read-only';
  assert.equal(core.validateLaunchDirective(forged).valid, false);
  assert.equal(hook.validateDirective(forged).valid, false);
});

// ---- L7 F1: no final decision for a native Claude launch of a containment-requiring role is a keep -------------------------------------------------
// One invariant over the picked row (decideLaunch), tested over synthetic evidence so every row that can keep is reached: P7, P13, P15 (continuity),
// a failed or unavailable qualification, and the rows that already deny or redirect. A containment-requiring role is denied (P17, no model substitution)
// or redirected to the contained Claude transport; a role without containment and a provider other than Claude keep the decision they always had.
const CLAUDE_Q = { provider: 'claude', modelId: 'sonnet', agent: null, targetModel: 'sonnet', effort: null, unverifiedSeat: false, seatLabel: false };
const CODEX_Q = { provider: 'codex', modelId: 'sol', agent: 'team-builder-codex', targetModel: 'sol', effort: 'medium', unverifiedSeat: false, seatLabel: false };
const okQualification = (qualified, extra = {}) => ({ state: 'ok', role: 'Explorer', qualified, poolModels: qualified.map(q => q.modelId), reviewRole: false, officialTeam: false, catalog: [], ...extra });
const failedQualification = { state: 'failed', reason: 'scorer_error', qualified: [], poolModels: [] };
const evidenceOf = ({ containment = 'read-only', containmentUnknown = false, qualification = okQualification([CLAUDE_Q]), exhaustion = { state: 'ok', markers: {} }, identity = { state: 'unlinked', taskId: null, excludedProviders: [] },
  restrictions = [], top = qualification.qualified?.[0] ?? null } = {}) => ({ at: Date.now(), projectKey: 'k'.repeat(16),
  contract: { state: 'active', activation: { protocolVersions: ['kairo.launch-directive/v1'], consumers: ['hook'] } },
  exhaustion, identity, catalog: null, roleFacts: { role: 'Explorer', independentReview: false, reviewerRole: null, implicitRisks: [], containment, containmentUnknown },
  qualification, restrictions, ignoredRestrictions: [], top, sets: null });
const factsOf = (extra = {}) => ({ role: null, agent: 'team-explorer', originalProvider: 'claude', model: null, sessionId: 's', attemptId: 'a', task: null, attemptKind: 'initial',
  handover: null, rows: ['P12u'], cachedRestrictions: [], ...extra });
const exhaustedCodex = [{ provider: 'codex', source: 'marker', verified: true, expiresAt: '2099-01-01T00:00:00.000Z' }];
const exhaustedClaude = [{ provider: 'claude', source: 'marker', verified: true, expiresAt: '2099-01-01T00:00:00.000Z' }];
const UNREADABLE = { state: 'unreadable', markers: {} };
const linked = { state: 'linked', taskId: 'task-1', excludedProviders: [], authors: [] };

const I1_CASES = [
  // [name, facts, evidence, expected]; expected 'deny' = the launch is refused, 'contained' = redirected to Claude naming the containment, 'other' = redirected to another provider
  ['P7: an unrepresentable model (project team)', { model: 'gpt-zz' }, {}, 'deny'],
  ['P7: an unrepresentable model with the contained redirect otherwise possible and a task marker', { model: 'gpt-zz', task: { id: 'task-1' } }, { identity: linked }, 'deny'],
  ['P17: a linked unrepresentable model in the official team', { model: 'gpt-zz', task: { id: 'task-1' } }, { identity: linked, qualification: okQualification([CLAUDE_Q], { officialTeam: true }) }, 'deny'],
  ['normal route: eligible Claude and the caller declared P12u', {}, {}, 'contained'],
  ['normal route with an unreadable exhaustion read: the restriction is not dropped', {}, { exhaustion: UNREADABLE }, 'contained'],
  ['normal route: a caller that did not declare P12u still gets the containment', { rows: [] }, {}, 'contained'],
  ['P13: exhaustion unreadable and the route is not Claude', {}, { exhaustion: UNREADABLE, qualification: okQualification([CODEX_Q]) }, 'deny'],
  ['P13: exhaustion unreadable and a caller without P12u on a Claude route', { rows: [] }, { exhaustion: UNREADABLE }, 'deny'],
  ['P13a: exhaustion unreadable and the original provider exhausted', {}, { exhaustion: UNREADABLE, restrictions: exhaustedClaude }, 'deny'],
  ['P14: eligible provider other than Claude keeps the Codex path', {}, { qualification: okQualification([CODEX_Q]) }, 'other'],
  ['P15 (continuity): no eligible provider and the original not exhausted', {}, { qualification: okQualification([CODEX_Q]), restrictions: exhaustedCodex }, 'deny'],
  ['P16: the original provider is exhausted', {}, { restrictions: exhaustedClaude }, 'deny'],
  ['qualification failed (not qualified)', {}, { qualification: failedQualification, top: null }, 'deny'],
  ['qualification failed and the exhaustion read unavailable', {}, { qualification: failedQualification, top: null, exhaustion: UNREADABLE }, 'deny'],
  ['qualification failed for a linked, non-review task', { task: { id: 'task-1' } }, { qualification: failedQualification, top: null, identity: linked }, 'deny'],
  ['an unrepresentable model after a handover attempt (continuity)', { model: 'gpt-zz', attemptKind: 'handover' }, {}, 'deny'],
];

for (const containment of ['read-only', 'scratch-only']) for (const [name, facts, evidence, expected] of I1_CASES) {
  test(`I1 (${containment}): ${name}: never a keep for a native Claude launch`, () => {
    const f = factsOf(facts), e = evidenceOf({ ...evidence, containment });
    const decision = core.decideLaunch(f, e);
    assert.notEqual(decision.action, 'keep', `${decision.row} keeps a contained role unsandboxed`);
    const d = core.buildDirective(f, e, decision);
    assert.equal(core.validateLaunchDirective(d).valid, true, JSON.stringify(core.validateLaunchDirective(d).errors));
    assert.equal(hook.validateDirective(d).valid, true, JSON.stringify(hook.validateDirective(d).errors));
    if (expected === 'deny') assert.equal(d.action, 'deny');
    if (expected === 'contained') { assert.equal(d.action, 'redirect'); assert.deepEqual([d.target.provider, d.target.containment], ['claude', containment]); }
    if (expected === 'other') { assert.equal(d.action, 'redirect'); assert.equal(d.target.provider, 'codex'); assert.equal(d.target.containment, undefined); }
  });
}

test('I1: an unrepresentable model is refused, never launched with another model for convenience and never kept (reuses the P17 deny and its code)', () => {
  const f = factsOf({ model: 'gpt-zz' }), e = evidenceOf();
  const decision = core.decideLaunch(f, e);
  assert.deepEqual([decision.row, decision.action, decision.reasonCode], ['P17', 'deny', 'NO_AUTHORIZED_ROUTE']);
  // The deny that converts a keep says so (the hook applies it where the keep would have launched); a P17 that already existed (the official team) does not.
  assert.equal(core.buildDirective(f, e, decision).qualification.reason, 'contained_route_unavailable');
  const official = factsOf({ model: 'gpt-zz', task: { id: 'task-1' } }), officialEvidence = evidenceOf({ identity: linked, qualification: okQualification([CLAUDE_Q], { officialTeam: true }) });
  assert.equal(core.buildDirective(official, officialEvidence, core.decideLaunch(official, officialEvidence)).qualification.reason, undefined);
  for (const reason of ['contained_route_unavailable', 'capability_unverified', 'other']) {
    const candidate = structuredClone(core.buildDirective(f, e, decision)); candidate.qualification.reason = reason;
    assert.equal(hook.validateDirective(candidate).valid, core.validateLaunchDirective(candidate).valid, reason);
  }
});

// L15 (R2): an unusable roles file leaves the containment of a role the registry does not carry UNKNOWN. The guard treats it as containment-requiring for a native Claude launch: no keep, no native
// redirect (no containment word is known), only the existing P17 deny with the marker. A readable file with an unregistered role is unchanged (no containment).
const UNKNOWN_CASES = [
  ['a normal route with the caller declaring P12u', {}, {}],
  ['continuity (handover)', { attemptKind: 'handover' }, {}],
  ['qualification failed (the matrix keeps)', {}, { qualification: failedQualification, top: null }],
  ['no eligible provider and the original not exhausted (the matrix keeps)', {}, { qualification: okQualification([CODEX_Q]), restrictions: exhaustedCodex }],
];
for (const [name, facts, evidence] of UNKNOWN_CASES) test(`L15 R2: an unreadable roles file makes the guard deny a native Claude launch of a custom read-only role: ${name}`, () => {
  const f = factsOf(facts), e = evidenceOf({ ...evidence, containment: null, containmentUnknown: true });
  const decision = core.decideLaunch(f, e);
  assert.equal(decision.action, 'deny');
  assert.equal(decision.row, 'P17');
  const d = core.buildDirective(f, e, decision);
  assert.equal(d.qualification.reason, 'contained_route_unavailable');
  assert.equal(core.validateLaunchDirective(d).valid, true, JSON.stringify(core.validateLaunchDirective(d).errors));
  assert.equal(hook.validateDirective(d).valid, true, JSON.stringify(hook.validateDirective(d).errors));
});

test('L15 R2 pin: a readable roles file with an unregistered role is unchanged (no containment, the decision the matrix always gave), and a Codex original is never touched', () => {
  for (const [facts, evidence] of [[{}, {}], [{}, { qualification: failedQualification, top: null }], [{ model: 'gpt-zz' }, {}]]) {
    const unchanged = core.decideLaunch(factsOf(facts), evidenceOf({ ...evidence, containment: null }));
    const known = core.decideLaunch(factsOf(facts), evidenceOf({ ...evidence, containment: null, containmentUnknown: false }));
    assert.deepEqual([known.row, known.action], [unchanged.row, unchanged.action]);
    assert.notEqual(known.noContainedRoute, true);
  }
  const codex = core.decideLaunch(factsOf({ originalProvider: 'codex', agent: 'team-explorer-codex' }), evidenceOf({ qualification: failedQualification, top: null, containment: null, containmentUnknown: true }));
  assert.notEqual(codex.row === 'P17' && codex.noContainedRoute, true, 'the Codex original path is unchanged');
});

test('L15 R2: the one predicate asks the real catalog: an unusable roles file makes an unregistered role unknown, a built-in role and a readable file never', async () => {
  const { mkdtemp: mk, writeFile: wf, mkdir: md, rm: rmdir } = await import('node:fs/promises');
  const root = await mk(join(tmpdir(), 'kairo-roles-unknown-'));
  try {
    const { loadProjectRoleCatalog } = await import('../../src/global/intelligence/role-catalog.js');
    await md(join(root, '.kairo'), { recursive: true });
    await wf(join(root, '.kairo', 'roles.json'), '{ not json');
    const broken = loadProjectRoleCatalog({ projectRoot: root });
    assert.equal(core.containmentUnknown('Custom Reader', broken), true);
    assert.equal(core.containmentUnknown('Explorer', broken), false, 'a built-in role keeps its known permission');
    assert.equal(core.containmentUnknown('review-risk', broken), false, 'a gentle-ai actor has none');
    await wf(join(root, '.kairo', 'roles.json'), JSON.stringify({ roles: [{ id: 'Custom Reader', extends: 'Explorer', description: 'A reader.', capabilities: ['reasoning'] }] }));
    const readable = loadProjectRoleCatalog({ projectRoot: root });
    assert.equal(core.containmentUnknown('Custom Reader', readable), false);
    assert.equal(core.containmentUnknown('Unregistered Role', readable), false, 'a successful read with an unregistered role needs no containment');
    assert.equal(core.roleContainment('Custom Reader', readable.registry), 'read-only');
  } finally { await rmdir(root, { recursive: true, force: true }); }
});

// L11 (N2): the marker only describes the guard's own P17 deny. On any other row it would let a deny be applied out of order, so both validators refuse the combination.
test('L11 N2: the contained_route_unavailable marker is valid only on the converted P17 deny, in the core validator and in the hook validator alike', () => {
  const f = factsOf({ model: 'gpt-zz' }), e = evidenceOf();
  const guard = core.buildDirective(f, e, core.decideLaunch(f, e));
  assert.equal(guard.row, 'P17'); assert.equal(guard.qualification.reason, 'contained_route_unavailable');
  assert.equal(core.validateLaunchDirective(guard).valid, true);
  assert.equal(hook.validateDirective(guard).valid, true);
  // The same marker on a P14 redirect and a P15 keep (contained role off, so the matrix keeps): both validators refuse it, while the unmarked directive is valid in both.
  const plain = evidenceOf({ containment: null }), failedPlain = evidenceOf({ containment: null, qualification: failedQualification, top: null });
  const p15Facts = factsOf({ agent: 'team-builder' });
  const rows = [['P14', factsOf({}), plain], ['P15', p15Facts, failedPlain]];
  for (const [name, facts, evidence] of rows) {
    const directive = core.buildDirective(facts, evidence, core.decideLaunch(facts, evidence));
    assert.equal(directive.row, name);
    assert.equal(core.validateLaunchDirective(directive).valid, true, `${name} without the marker`);
    const marked = structuredClone(directive); marked.qualification.reason = 'contained_route_unavailable';
    assert.equal(core.validateLaunchDirective(marked).valid, false, `core: ${name} with the marker`);
    assert.equal(hook.validateDirective(marked).valid, false, `hook: ${name} with the marker`);
  }
  // A P17 with the marker but a qualified candidate list, or an admission-bound identity, is not the guard's shape either.
  const forged = structuredClone(guard); forged.identity = { state: 'linked', taskId: 'task-1', admissionBound: true };
  assert.equal(core.validateLaunchDirective(forged).valid, false);
  assert.equal(hook.validateDirective(forged).valid, false);
});

test('I1 preservation: a scoped-write role (Builder), a gentle-ai actor and a provider other than Claude keep exactly the decision they always had', () => {
  const builder = evidenceOf({ containment: null });
  assert.equal(core.decideLaunch(factsOf({ agent: 'team-builder', model: 'gpt-zz' }), builder).row, 'P7');
  assert.equal(core.decideLaunch(factsOf({ agent: 'team-builder' }), evidenceOf({ containment: null, qualification: failedQualification, top: null })).row, 'P15');
  assert.equal(core.decideLaunch(factsOf({ agent: 'team-builder', originalProvider: 'codex', model: 'gpt-zz' }), evidenceOf({ containment: 'read-only' })).row, 'P7', 'the Codex original path is unchanged');
  assert.equal(core.decideLaunch(factsOf({ agent: 'team-explorer-codex', originalProvider: 'codex' }), evidenceOf({ containment: 'read-only', qualification: failedQualification, top: null })).row, 'P15');
  assert.equal(core.decideLaunch(factsOf({ agent: 'review-risk' }), evidenceOf({ containment: null })).row, 'P4', 'a gentle-ai actor keeps its pass-through');
});

test('I1 through the real core: an unrepresentable model and a role the team has no route for are refused for a contained Explorer (never a keep); the Builder keeps', async () => {
  const w = await containedWorld('rw-i1-real', 'Explorer');
  const model = w.directive('team-explorer', { ...FACTS, model: 'gpt-zz' }).json;
  assert.deepEqual([model.row, model.action], ['P17', 'deny']);
  assert.equal(core.validateLaunchDirective(model).valid, true);
  assert.equal(hook.validateDirective(model).valid, true);
  const builderOnly = await matrixWorld('rw-i1-noroute', { team: BUILDER_TEAM });
  const noRoute = builderOnly.directive('team-explorer', FACTS).json;
  assert.equal(noRoute.action, 'deny', `${noRoute.row}: a contained role with no qualified route is never launched unsandboxed`);
  const builder = builderOnly.directive('team-builder', { ...FACTS, originalProvider: 'codex', model: 'gpt-zz' }).json;
  assert.equal(builder.row, 'P7', 'the Builder keeps its continuity row');
});

// ---- L7 F3 through the hook: the directive block carries the core's admission fact explicitly (identity is not admission) ----
test('F3: a LINKED non-review contained Explorer is a P12u containment redirect whose hook trace carries admissionBound false and no seat labels', async () => {
  const w = await containedWorld('rw-f3-linked', 'Explorer');
  const out = drive(w, { events: [agentEvent('team-explorer', { prompt: PROMPT })] });
  const directive = directivesOf(out)[0];
  assert.equal(directive.row, 'P12u');
  assert.equal(directive.identity.state, 'linked', 'the task marker links the identity');
  assert.equal(directive.identity.admissionBound, false, 'an Explorer is not a review: a linked identity is not admission');
  assert.equal(out.launches[0].subagent_type, 'kairo-claude');
  const sent = out.traces.find(row => row.source === 'hook' && row.directive);
  assert.equal(sent.directive.identityState, 'linked');
  assert.equal(sent.directive.admissionBound, false, 'the hook transports the admission fact explicitly');
  assert.equal(sent.directive.containment, 'read-only');
  const stored = (await rows(routingTracePath(w.dirs.harness, w.dirs.project))).filter(r => r.source === 'hook');
  assert.ok(stored.length >= 1);
  for (const row of stored) { assert.equal(row.directive.containment, 'read-only'); assert.notEqual(row.override, true); assert.notEqual(row.capabilityUsed, 'unverified'); }
});

test('F3: a linked Reviewer redirected to the contained transport (admission-bound) is traced with admissionBound true', async () => {
  const w = await reviewerWorld('rw-f3-bound');
  await w.writer('codex', 'sol');
  const out = drive(w, { events: [agentEvent('kairo-reviewer', { prompt: REVIEW_PROMPT })] });
  assert.equal(directivesOf(out)[0].identity.admissionBound, true);
  const sent = out.traces.find(row => row.source === 'hook' && row.directive);
  assert.equal(sent.directive.admissionBound, true);
});
