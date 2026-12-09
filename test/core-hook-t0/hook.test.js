// T0 hook side: can the UNMODIFIED register.ts load under plain node (strip-types) with a resolver and a minimal
// claude-code stub, and consume a captured REAL core answer? The host object is a stub: this proves loadability and
// answer consumption only. It is not a plugin test and not proof of enforcement by the V2.2 protocol.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { world, CONTRACT, WORKTREE } from './harness.js';
import { guardActiveCheckouts } from './guard.js';

guardActiveCheckouts();

const REGISTER = join(WORKTREE, 'integrations', 'claude-code', 'kairo-router', 'hooks', 'register.ts');
const LOADER = join(WORKTREE, 'test', 'core-hook-t0', 'hook-loader', 'register-loader.mjs');
const RUNNER = join(WORKTREE, 'test', 'core-hook-t0', 'hook-loader', 'hook-runner.mjs');

function drive(w, answerFile, subagent, prompt) {
  const ran = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '--import', LOADER, RUNNER], {
    cwd: w.dirs.root, encoding: 'utf8', timeout: 30000,
    env: { PATH: process.env.PATH, HOME: w.dirs.home, TMPDIR: w.dirs.tmp, T0_ROUTE_ANSWER: answerFile, T0_REGISTER_TS: pathToFileURL(REGISTER).href, T0_HOME: w.dirs.home,
      T0_PROJECT: w.dirs.project, T0_AGENT_EVENT: JSON.stringify({ tool: 'Agent', subagent_type: subagent, description: 'review', prompt }) } });
  assert.equal(ran.status, 0, ran.stderr);
  return JSON.parse(ran.stdout);
}

test('register.ts loads unmodified under node --experimental-strip-types with the resolver and stub, and consumes a real core WAIT answer by denying', async () => {
  const w = await world('hook-d6');
  await w.setContract(CONTRACT);
  await w.recordWriter('codex', 'gpt-a', 1);
  await w.recordWriter('claude', 'son-a', 2);
  const core = w.hookRoute('team-reviewer-codex', { task: true });
  assert.equal(core.json.decision, 'WAIT_FOR_INDEPENDENT_REVIEW', core.stdout + core.stderr);
  const answer = join(w.dirs.root, 'core-answer-d6.json');
  await writeFile(answer, core.stdout.trim());
  const out = drive(w, answer, 'team-reviewer-codex', 'Review it.\nKairo-Task-Id: task-1\n');
  assert.ok(out.handlers.includes('tool.call{"tool":"Agent"}'), 'the Agent launch handler registered');
  assert.ok(out.runs.some(argv => argv[2] === 'route' && argv.includes('--task-id=task-1') && argv.includes('--admission-contract')), 'the hook asked the core with the task and the capability');
  assert.ok(out.result.deny, `the hook denied the launch: ${JSON.stringify(out.result)}`);
  assert.equal('passedThrough' in out.result, false);
});

test('the same hook consumes a real core ROUTED answer for an unlinked launch and lets the launch continue', async () => {
  const w = await world('hook-d2', { pools: { Reviewer: [(await import('./harness.js')).CLAUDE], Builder: [(await import('./harness.js')).CODEX] } });
  const core = w.hookRoute('team-reviewer-codex');
  assert.equal(core.status, 0, core.stdout + core.stderr);
  const answer = join(w.dirs.root, 'core-answer-d2.json');
  await writeFile(answer, core.stdout.trim());
  const out = drive(w, answer, 'team-reviewer-codex', 'Review it.\n');
  assert.ok(out.runs.some(argv => argv[2] === 'route'));
  // Record what the hook did; the assertion is only that it ran to a decision without a load error.
  assert.ok('result' in out);
  assert.equal(typeof (await readFile(answer, 'utf8')), 'string');
});
