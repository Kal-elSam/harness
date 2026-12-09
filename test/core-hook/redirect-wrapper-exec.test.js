// The chain a directive redirect to a transport-wrapped provider runs end to end: the hook rewrites the Agent call, the generated wrapper block
// runs `kairo team exec`, and exec decides the launch again. Real hook, real rendered wrapper block (stub `kairo` that runs the real bin, stub
// provider CLIs), real core, scratch state. No model runs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, writeFile, chmod, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { matrixWorld, BUILDER_TEAM, coreEnv, KAIRO_BIN } from './helpers.js';
import { guardActiveCheckouts } from '../core-hook-t0/guard.js';
import { drive, agentEvent, directivesOf } from './live/support.js';
import { renderWrapperAgent } from '../../src/global/hosts/claude-code.js';
import { routingTracePath } from '../../src/global/team/routing-trace.js';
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

const PROMPT = 'Do the work.\nKairo-Task-Id: task-1\n';
const QL = { adapterId: 'codex', modelId: 'ql-unscored', displayName: 'ql-unscored', accessMode: 'automatic', evidenceStatus: 'unscored', utility: 1 };
const rows = async path => (await readFile(path, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line));

/**
 * The wrapper agent is an LLM that follows the rendered instructions: it strips the metadata lines it knows (kairo-model, kairo-provider,
 * kairo-effort and kairo-role) and sets `role` from the kairo-role line when there is one. This runs the rendered shell block with that environment.
 * `forwardRole: false` models a wrapper generated before the kairo-role line existed: it leaves the line in the task and sets no role.
 */
async function runWrapper(w, launched, { forwardRole = true } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'kairo-redirect-'));
  const provider = launched.subagent_type.slice('kairo-'.length);
  const model = /^kairo-model: (\S+)/m.exec(launched.prompt)[1];
  const roleLine = /^kairo-role: ([^\r\n]+)\r?$/m.exec(launched.prompt)?.[1];
  const strip = forwardRole ? /^(kairo-model|kairo-provider|kairo-effort|kairo-role):[^\n]*\n/gm : /^(kairo-model|kairo-provider|kairo-effort):[^\n]*\n/gm;
  await writeFile(join(dir, 'task.txt'), launched.prompt.replace(strip, ''));
  await writeFile(join(dir, 'kairo'), `#!/bin/sh\nexec ${process.execPath} ${KAIRO_BIN} "$@"\n`);
  await chmod(join(dir, 'kairo'), 0o755);
  // The stub codex answers `codex sandbox -P :read-only -C <root> -- <cmd>` like the real one for the read-only canary: a `touch` under the -C root fails
  // without creating the file, any other command runs. Every other invocation (the exec itself) just exits 0, as before.
  const codexStub = '#!/bin/sh\nif [ "$1" = sandbox ]; then\n  shift\n  while [ $# -gt 0 ] && [ "$1" != "--" ]; do\n    case "$1" in -C) root="$2"; shift 2;; *) shift;; esac\n  done\n  shift\n'
    + '  if [ "$1" = /usr/bin/touch ]; then case "$2" in "$root"/*) exit 1;; esac; fi\n  exec "$@"\nfi\nexit 0\n';
  await writeFile(join(dir, 'codex'), codexStub); await chmod(join(dir, 'codex'), 0o755);
  await writeFile(join(dir, 'claude'), '#!/bin/sh\nexit 0\n'); await chmod(join(dir, 'claude'), 0o755);
  const block = /```sh\n([\s\S]*?)\n```/.exec(renderWrapperAgent(provider).content)[1];
  const env = { ...coreEnv(w.dirs), PATH: `${dir}:${process.env.PATH}`, provider, model, task_file: join(dir, 'task.txt'), out: join(dir, 'out'), ...(forwardRole && roleLine ? { role: roleLine } : {}) };
  spawnSync('sh', ['-c', block], { env, cwd: w.dirs.project, encoding: 'utf8', timeout: 90000 });
  return { code: (await readFile(join(dir, 'out.code'), 'utf8').catch(() => 'none')).trim(), err: await readFile(join(dir, 'out.err'), 'utf8').catch(() => '') };
}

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
  const exec = (await rows(routingTracePath(w.dirs.harness, w.dirs.project))).filter(r => r.source === 'exec');
  assert.ok(exec.length >= 1 && exec.every(r => r.role === 'Builder'), JSON.stringify(exec));
});

// G1: a delegation without a task id keeps the role the route resolved, so exec binds provider, model and effort to the route authority instead of running unbound.
test('a launch with no task marker still carries the role the route resolved', async () => {
  const w = await matrixWorld('rw-nomark', { team: BUILDER_TEAM });
  const out = drive(w, { events: [agentEvent('team-builder')] });
  assert.match(out.launches[0].prompt, /^kairo-model: sol\nkairo-provider: codex\nkairo-effort: medium\nkairo-role: Builder\nKairo-Execution-Id: [0-9a-f-]+\nDo the work\.$/);
});

// ---- the gate keeps its rule: a role the team does not have is still denied, and a prompt cannot name a route the role lacks ----------------------
function execIn(w, { options = {}, task }) {
  const spawns = [], err = [];
  const deps = { homeDir: w.dirs.harness, env: { PATH: process.env.PATH, CODEX_HOME: hermeticCodexHome }, isModelExecutable: async () => true, codexLoginStatus: async () => ({ state: 'chatgpt' }), /* fake status: never run the real codex */ stdin: [Buffer.from(task)], stderr: { write: c => { err.push(String(c)); } }, stdout: { write() {} },
    spawn: (command, args) => { spawns.push({ command, args }); const c = new EventEmitter(); c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); setImmediate(() => c.emit('close', 0, null)); return c; } };
  return runTeamExecCli({ provider: 'codex', model: 'sol', cwd: w.dirs.project, noRecord: true, ...options }, deps).then(code => ({ code, spawns, err: err.join('') }));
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
    assert.match(launched.prompt, /Do the work\.$/);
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
import host, { WRAPPER_COMMANDS, WRAPPER_PROVIDERS, CONTAINED_WRAPPER_COMMANDS } from '../../src/global/hosts/claude-code.js';
test('renderWrapperAgent("claude") renders kairo-claude through `kairo team exec --provider claude`; it is rendering only, never part of the installed wrapper set', () => {
  const { path, content } = renderWrapperAgent('claude');
  assert.equal(path, '.claude/agents/kairo-claude.md');
  assert.match(content, /^name: kairo-claude$/m);
  assert.match(content, /kairo team exec --provider claude --model "\$model" --no-record \$\{effort:\+--effort "\$effort"\} \$\{role:\+--role "\$role"\}/);
  assert.match(content, /<!-- kairo-role: v1 host=claude-code role=kairo-claude -->/);
  assert.equal(renderWrapperAgent('codex').content.replaceAll('codex', 'claude'), content, 'same structure as every other transport wrapper: only the provider differs');
  assert.deepEqual(Object.keys(CONTAINED_WRAPPER_COMMANDS), ['claude']);
  assert.equal(Object.hasOwn(WRAPPER_COMMANDS, 'claude'), false, 'the installed set is unchanged: activating the contained wrapper is a separate, explicit step');
  assert.deepEqual(WRAPPER_PROVIDERS, [...Object.keys(WRAPPER_COMMANDS), 'claude']);
  assert.equal(host.renderWrapperAgents({ env: {} }).some(entry => entry.path.endsWith('kairo-claude.md')), false, 'a sync does not install kairo-claude');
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
  assert.match(out.launches[0].prompt, /^Kairo-Task-Id: task-1$/m, 'the task identity travels with the launch');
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
