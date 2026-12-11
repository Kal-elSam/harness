// L2 U2 (T15, S13) as simplified by T16 (S14): control-plane protection by caller surface, bound bridge exec, no recursive delegation.
// Every test uses scratch directories outside the worktree (mkdtemp under the OS temp directory); nothing here reads or writes the real home, ~/.claude, ~/.harness or the
// operational ledger. An identified descendant is a delegated Claude Code agent (`delegated: true`, with the agent type the host recorded), a child session or named subagent of
// Codex or OpenCode, or a scratch-only execution identity; Claude Code calls that are not delegated and every Codex call are ambiguous surfaces.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseArgs } from '../src/cli.js';
import { callerSurface, guardDecision } from '../src/global/team/write-guard.js';
import { classifyControlPlane } from '../src/global/team/delivery-commands.js';
import { handedOverAttempt, stashTask } from '../src/global/team/team-exec.js';
import { renderWrapperAgent } from '../src/global/hosts/claude-code.js';
import { projectKeyForPath } from '../src/global/next/project-key.js';
import { evaluateAgentLaunch, runTeamGrantAgentCli } from '../src/global/team/claude-hooks.js';
import { loadProjectRoleCatalog } from '../src/global/intelligence/role-catalog.js';
import { disabledBridgeReason, isTransportAgentName } from '../src/global/hosts/transport-agents.js';
import { EXECUTION_ID_ENV } from '../src/global/team/scratch-root.js';

const ownCli = join(dirname(new URL(import.meta.url).pathname), '..', 'bin', 'kairo.js');
const ID = n => `${String(n).padStart(8, '0')}-2222-4333-8444-555555555555`;

/** A scratch Kairo home, two Git projects and the files of the control plane a governed caller must not touch. */
async function world(t) {
  const make = async label => { const dir = await realpath(await mkdtemp(join(tmpdir(), `kairo-l2u2-${label}-`))); t.after(() => rm(dir, { recursive: true, force: true })); return dir; };
  const [home, projectA, projectB] = [await make('home'), await make('proj-a'), await make('proj-b')];
  for (const project of [projectA, projectB]) execFileSync('git', ['init', '-q', project]);
  const harness = join(home, '.harness');
  await mkdir(join(harness, 'sessions', 'k'), { recursive: true });
  await mkdir(join(harness, 'scratch', 'exec-1'), { recursive: true });
  await mkdir(join(harness, 'worktrees', 'wt_a_b'), { recursive: true });
  await mkdir(join(home, '.claude', 'plugins', 'cache'), { recursive: true });
  await writeFile(join(harness, 'authority.key'), 'secret-key-material\n');
  await writeFile(join(harness, 'delivery-authorization.json'), '{}\n');
  await writeFile(join(harness, 'policy.json'), '{}\n');
  await writeFile(join(harness, 'sessions', 'k', 'admission-contract.json'), '{}\n');
  await symlink(harness, join(projectA, 'harness-link'));
  const delegated = (command, agent = 'kairo-builder', extra = {}) => ({ host: 'claude-code', tool: 'Bash', command, delegated: true, callerAgent: agent, scope: 'delivery', ...extra });
  const topLevel = (command, extra = {}) => ({ host: 'claude-code', tool: 'Bash', command, delegated: false, scope: 'delivery', ...extra });
  const guard = (input, extra = {}) => guardDecision(input, { homeDir: home, cwd: projectA, ...extra });
  return { home, harness, projectA, projectB, delegated, topLevel, guard };
}

// ---- Caller surface: trusted context only ------------------------------------------------------------------------------------------------------------------------

test('surface: a delegated host call, a child session or named subagent and an execution identity are identified descendants; Claude Code not delegated and Codex are ambiguous', () => {
  assert.equal(callerSurface({ host: 'claude-code', tool: 'Bash', delegated: true }), 'descendant');
  assert.equal(callerSurface({ host: 'claude-code', tool: 'Bash', delegated: true, callerAgent: undefined }), 'descendant', 'no agent type is still a descendant (indeterminate denies)');
  assert.equal(callerSurface({ host: 'opencode', tool: 'bash', role: 'Builder' }), 'descendant');
  assert.equal(callerSurface({ host: 'codex', tool: 'Bash', role: 'Reviewer' }), 'descendant');
  assert.equal(callerSurface({ host: 'codex', tool: 'Bash' }, 'exec-id'), 'descendant');
  assert.equal(callerSurface({ host: 'claude-code', tool: 'Bash', delegated: false }), 'ambiguous');
  assert.equal(callerSurface({ host: 'claude-code', tool: 'Bash' }), 'ambiguous');
  assert.equal(callerSurface({ host: 'codex', tool: 'Bash' }), 'ambiguous');
  assert.equal(callerSurface({ host: 'codex', tool: 'Bash', role: 'Master Orchestrator' }), 'ambiguous');
  assert.equal(callerSurface({ host: 'opencode', tool: 'bash' }), 'other', 'OpenCode primary session: unchanged');
  assert.equal(callerSurface({ tool: 'Bash', command: 'ls' }), 'other', 'no host (a human terminal asking the guard): unchanged');
  assert.equal(callerSurface(null), 'other');
});

test('surface: role, parent and capabilities are never read from the tool call: a forged claim in the payload changes nothing', async t => {
  const w = await world(t);
  for (const claim of [{ role: 'Master Orchestrator' }, { callerAgent: 'orchestrator', role: 'orchestrator' }, { parent: 'top-level', principal: 'user', capabilities: ['delivery'] }, { env: { [EXECUTION_ID_ENV]: ID(9) } }, { handoverBound: false }]) {
    const answer = await w.guard(w.delegated('kairo team task-stash --provider codex --model m', 'kairo-builder', claim));
    assert.equal(answer.allow, false, JSON.stringify(claim));
    assert.match(answer.reason, /privileged_operation_denied/);
  }
  // A forged `delegated: false` is the ambiguous surface, which denies the launch class too: nobody gains authority by changing what they claim.
  assert.equal((await w.guard(w.topLevel('kairo team task-stash --provider codex --model m'))).allow, false);
  // A scratch-only identity in the guard's own environment is a descendant even though the call says nothing; the same claim inside the payload is no identity.
  const viaEnv = await w.guard({ host: 'codex', tool: 'Bash', command: 'kairo team exec --provider codex --model m' }, { executionId: ID(9) });
  assert.match(viaEnv.reason, /privileged_operation_denied/);
});

// ---- Privileged operations -----------------------------------------------------------------------------------------------------------------------------------------

const PRIVILEGED = [
  ['plain kairo', 'kairo team task-stash --provider codex --model m'],
  ['team exec', 'kairo team exec --provider codex --model m --role Builder'],
  ['managed binding (node CLI)', 'node /home/u/.harness/managed/kairo/src/cli.js team admission disable'],
  ['bin entry', 'node ./bin/kairo.js team exec --provider codex --model m'],
  ['env wrapper', 'env -i HARNESS_HOME=/x kairo team admission enable'],
  ['sh -c wrapper', "sh -c 'kairo team grant-agent --agent x'"],
  ['bash -c nested twice', `bash -c "sh -c 'kairo runtime rollback'"`],
  ['absolute path', '/opt/homebrew/bin/kairo team settle-agent --agent x'],
  ['npx', 'npx -y kairo team grant-agent --agent x'],
  ['pnpm dlx', 'pnpm dlx kairo team settle-agent --agent x'],
  ['scoped package', 'bunx @kal-elsam/kairo team exec --provider codex --model m'],
  ['xargs', 'echo x | xargs kairo team task-stash --provider p --model m'],
  ['timeout', 'timeout 30 kairo team exec --provider p --model m'],
  ['eval', "eval 'kairo team admission activate'"],
  ['runtime install', 'kairo runtime install --archive /tmp/a.tgz --receipt /tmp/r.json'],
  ['runtime recover', 'kairo runtime recover'],
  ['global sync', 'kairo sync --yes'],
  ['delivery authorize', 'kairo team delivery authorize --operations push'],
  ['implicit setup', 'kairo --yes'],
  ['node -e importing a team module', `node --input-type=module -e "import('/x/src/global/team/team-exec.js').then(m => m.runTaskStashCli({}))"`],
  ['python -c naming the runtime', `python3 -c "import subprocess; subprocess.run(['kairo','team','exec'])"`],
  ['node reading a script on stdin', "node <<'EOF'\nconst { issueGrant } = await import('/x/launch-authority.js')\nEOF"],
  ['opaque command word', '$KAIRO team exec --provider codex'],
  ['opaque substitution', '$(echo kairo) team exec --provider codex'],
  ['claude CLI', 'claude -p "do it" --model opus'],
  ['codex CLI', 'codex exec --model gpt-x "do it"'],
  ['opencode CLI', 'opencode run "do it"'],
  ['gemini CLI', 'gemini -p "do it"'],
  ['cursor-agent CLI', 'cursor-agent -p "do it"'],
  ['npx host CLI', 'npx @openai/codex exec "do it"'],
  ['kairo launching a host', 'kairo continue --host codex'],
];
// Operational records: they grant no launch authority, so an ambiguous surface keeps them; an identified descendant never runs them.
const OPERATIONAL = ['kairo team verdict --execution-id x --verdict pass', 'kairo decisions add --file /tmp/x.json', 'sh -c "kairo decisions add --file /tmp/x.json"', 'kairo team record-outcome --execution-id x',
  'kairo team approve', 'kairo team use --team T'];

test('privileged operation: an identified descendant running any of them is denied (privileged_operation_denied), every role, operational records included', async t => {
  const w = await world(t);
  for (const [label, command] of [...PRIVILEGED, ...OPERATIONAL.map(c => [c, c])]) {
    for (const agent of ['kairo-builder', 'kairo-documenter', 'kairo-reviewer', 'kairo-deliverer']) {
      const answer = await w.guard(w.delegated(command, agent));
      assert.equal(answer.allow, false, `${agent}: ${label}`);
      // `team delivery authorize` keeps the delivery class's own denial for every caller (unchanged).
      assert.match(answer.reason, /privileged_operation_denied|human in an interactive terminal/, `${label}: ${answer.reason}`);
    }
  }
});

test('ambiguous surfaces: the launch class is denied for every caller on Claude Code not delegated and on Codex (no main-session authority), equivalent surfaces included', async t => {
  const w = await world(t);
  const hosts = [input => w.topLevel(input), input => ({ host: 'claude-code', tool: 'Bash', command: input }), input => ({ host: 'codex', tool: 'Bash', command: input }),
    input => ({ host: 'codex', tool: 'exec_command', command: input, scope: 'delivery' })];
  for (const [label, command] of PRIVILEGED) {
    for (const make of hosts) {
      const input = make(command), answer = await w.guard(input);
      assert.equal(answer.allow, false, `${label} ${JSON.stringify(input).slice(0, 60)}`);
      assert.match(answer.reason, /privileged_operation_denied|human in an interactive terminal/, `${label}: ${answer.reason}`);
    }
  }
  // A bound-digest fact cannot make an ambiguous surface a bridge: the exception is for a delegated bridge agent only.
  const digest = 'a'.repeat(64);
  for (const input of [{ ...w.topLevel(`kairo team exec --provider codex --model m --task-sha256 ${digest}`), handoverBound: true, callerAgent: 'kairo-codex' }, { host: 'codex', tool: 'Bash', command: `kairo team exec --task-sha256 ${digest}`, handoverBound: true }]) {
    assert.equal((await w.guard(input)).allow, false);
  }
});

test('ambiguous surfaces: operational records, read-only commands and ordinary development stay available (verdict and decisions add grant no launch authority)', async t => {
  const w = await world(t);
  for (const command of [...OPERATIONAL, 'kairo team route --role Builder --json', 'kairo team admission status --json', 'kairo runtime status', 'git status', 'npm test', 'cat README.md', 'node --test test/a.test.js']) {
    for (const make of [input => w.topLevel(input), input => ({ host: 'codex', tool: 'Bash', command: input })]) {
      const answer = await w.guard(make(command));
      assert.equal(answer.allow, true, `${command}: ${answer.reason}`);
    }
  }
});

test('external path: administration, recovery and the hand-over run when the CLI is run directly (not through a guarded tool call), the guard is not in that path', async t => {
  const w = await world(t);
  const env = { PATH: process.env.PATH, HARNESS_HOME: w.home, HOME: w.home };
  const run = (args, input) => spawnSync(process.execPath, [ownCli, ...args], { input, encoding: 'utf8', env, cwd: w.projectA });
  const stash = run(['team', 'task-stash', '--provider', 'codex', '--model', 'sol', '--cwd', w.projectA], `Kairo-Execution-Id: ${ID(5)}\nbuild it\n`);
  assert.equal(stash.status, 0, stash.stderr);
  assert.match(stash.stdout, /^[0-9a-f]{64} \/.+\.txt$/m);
  assert.equal(run(['team', 'admission', 'status', '--json', '--cwd', w.projectA]).status, 0);
  // The same commands asked through the guard from an agent surface are denied: that is the whole difference between the two paths.
  assert.equal((await w.guard(w.topLevel('kairo team task-stash --provider codex --model sol'))).allow, false);
});

test('privileged operation: read-only commands of the CLI, host CLI queries and ordinary development commands stay available to a delegated agent', async t => {
  const w = await world(t);
  for (const command of ['kairo team route --role Builder --json', 'kairo team admission status --json', 'kairo team guard --json', 'kairo team check-agent --agent kairo-builder', 'kairo runtime status', 'kairo team pacing --json',
    'kairo decisions list', 'node ./bin/kairo.js team admission status --json', 'node --test test/foo.test.js', 'node -e "console.log(1+1)"', 'claude plugin test integrations/x', 'codex --version', 'claude --help', 'opencode models',
    'npm test', 'git status', 'git diff --stat', 'ls -la', 'cat README.md', 'grep -rn foo src', 'echo kairo team exec', 'git log --grep "kairo team exec"', 'rg kairo src', 'command -v codex', 'command -V claude', 'command -pv gemini', 'command -p -v opencode']) {
    const answer = await w.guard(w.delegated(command));
    assert.equal(answer.allow, true, `${command}: ${answer.reason}`);
  }
});

test('privileged operation: `command codex ...` without -v or -V still launches the host CLI and is denied', async t => {
  const w = await world(t);
  for (const command of ['command codex exec x', 'command -p claude -p x']) assert.equal((await w.guard(w.delegated(command))).allow, false, command);
});

test('privileged operation: the MCP tools that launch or cancel a run are denied to a delegated agent and stay available to the top level; the preview stays read only', async t => {
  const w = await world(t);
  for (const tool of ['mcp__kairo__kairo_execute_plan', 'mcp__kairo__kairo_cancel_execution']) {
    const denied = await w.guard({ host: 'claude-code', tool, delegated: true, callerAgent: 'kairo-builder', scope: 'delivery' });
    assert.equal(denied.allow, false);
    assert.match(denied.reason, /privileged_operation_denied/);
    assert.equal((await w.guard({ host: 'claude-code', tool, delegated: false, scope: 'delivery' })).allow, true);
  }
  assert.equal((await w.guard({ host: 'claude-code', tool: 'mcp__kairo__kairo_plan_execution', delegated: true, callerAgent: 'kairo-builder', scope: 'delivery' })).allow, true);
});

test('classifier: names the operation and the digest, reads wrappers, and names nothing for text that only mentions kairo', () => {
  const digest = 'a'.repeat(64);
  assert.deepEqual(classifyControlPlane(`kairo team exec --provider codex --task-sha256 ${digest}`).operations, [{ operation: 'team exec', digests: [digest] }]);
  assert.deepEqual(classifyControlPlane(`kairo team exec --task-sha256=${digest}`).operations[0].digests, [digest]);
  assert.deepEqual(classifyControlPlane(`sha=${digest}; kairo team exec --task-sha256 "$sha"`).operations[0].digests, [digest]);
  assert.deepEqual(classifyControlPlane(`sha=${digest}; sha=${'b'.repeat(64)}; kairo team exec --task-sha256 "$sha"`).operations[0].digests, [null], 'a reassigned variable never resolves');
  assert.deepEqual(classifyControlPlane('kairo team exec --task-sha256 "$unknown"').operations[0].digests, [null]);
  for (const text of ['echo kairo team exec', 'git log --grep kairo', 'cat kairo.md', 'kairo team route --json', 'ls ~/.harness', 'node build.js']) { const named = classifyControlPlane(text); assert.deepEqual([named.operations.length, named.opaque.length], [0, 0], text); }
});

test('S5: host and Kairo names in ordinary arguments are not commands', async t => {
  const w = await world(t);
  for (const command of ['git checkout -b feat/codex', 'git add src/claude', 'mkdir -p src/claude',
    'mkdir -p src/kairo team exec', 'FLAG=x env command mkdir -p src/kairo', 'npx prettier --check src/kairo',
    'pnpm exec prettier --check src/codex', "sh -c 'mkdir -p src/kairo'",
    'bash scripts/kairo.sh', 'node -e "console.log(1)" src/kairo']) {
    const answer = await w.guard(w.delegated(command));
    assert.equal(answer.allow, true, `${command}: ${answer.reason}`);
    assert.equal(answer.code, undefined, command);
  }
  for (const command of ['git status && FLAG=x env command codex exec work', 'mkdir -p src/kairo; kairo team admission disable',
    'npm --prefix src exec -- @openai/codex exec work']) {
    const answer = await w.guard(w.delegated(command));
    assert.equal(answer.allow, false, command);
    assert.equal(answer.code, 'privileged_operation_denied', command);
  }
  const delivery = await w.guard(w.delegated('git push origin feat/codex'));
  assert.equal(delivery.allow, false);
  assert.equal(delivery.reason, 'Delivery requires authorized-delivery permission');
});

test('S10: delegated admission with a dynamic action is denied', async t => {
  const w = await world(t);
  const answer = await w.guard(w.delegated('kairo team admission "$action"'));
  assert.equal(answer.allow, false);
  assert.equal(answer.code, 'privileged_operation_denied');
  assert.match(answer.reason, /kairo team admission action built at run time/);
});

test('S10: bun x and bun exec classify privileged commands and ignore plain arguments', async t => {
  const w = await world(t);
  for (const verb of ['x', 'exec']) {
    for (const command of [`bun ${verb} kairo team admission disable`, `bun ${verb} @openai/codex exec work`]) {
      const answer = await w.guard(w.delegated(command));
      assert.equal(answer.allow, false, command);
      assert.equal(answer.code, 'privileged_operation_denied', command);
    }
    const command = `bun ${verb} prettier --check src/kairo`;
    const answer = await w.guard(w.delegated(command));
    assert.equal(answer.allow, true, `${command}: ${answer.reason}`);
    assert.equal(answer.code, undefined);
  }
});

test('S10: find -delete is a recursive write, not a read', async t => {
  const w = await world(t);
  for (const root of [w.harness, w.home, join(w.home, '.claude')]) {
    const answer = await w.guard(w.delegated(`find "${root}" -name '*.json' -delete`));
    assert.equal(answer.allow, false, root);
    assert.equal(answer.code, 'control_plane_write_denied', root);
    assert.match(answer.reason, /find writes/);
  }
  for (const command of ['find src -name "*.js" -delete', 'find src -print', `find "${join(w.home, '.claude')}" -name "-delete" -print`]) {
    const answer = await w.guard(w.delegated(command));
    assert.equal(answer.allow, true, `${command}: ${answer.reason}`);
    assert.equal(answer.code, undefined);
  }
});

// ---- The governed transport: a bridge exec for a hand-over the hook bound in its own session ---------------------------------------------------------------------
// The core never trusts a digest: it allows a delegated bridge agent's `team exec --task-sha256 D` only with the fact `handoverBound` the router hook sends after its own
// session-state check (launch-protocol.test.ts and register.test.ts cover the hook half: unknown digest, reload, reuse, type mismatch, bare digest).

/** The hook's hand-over: the core's attempt record, the payload and the pointer, exactly as `task-stash` writes them. */
function handOver(w, { project = w.projectA, provider = 'codex', model = 'sol', id = 1, role = 'Builder' } = {}) {
  const bytes = Buffer.from(`kairo-role: ${role}\nKairo-Execution-Id: ${ID(id)}\nbuild it\n`);
  const { sha256, path } = stashTask({ homeDir: w.home, provider, model, effort: undefined, bytes, projectRoot: project });
  return { sha256, path, bytes };
}
const block = provider => /```sh\n([\s\S]*?)\n```/.exec(renderWrapperAgent(provider).content)[1];
/** The command the bridge agent really runs: its own transport block with the variables the hook-built prompt gave it. */
const bridgeCommand = (provider, digest, file) => `provider=${provider} model=sol role=Builder task_file=${file} sha=${digest}\n${block(provider)}`;
const bound = (input, extra = {}) => ({ ...input, handoverBound: true, ...extra });

test('S7: the checked-in wrapper launches once and polls without a hand-over or PID', async t => {
  const w = await world(t);
  const { sha256, path } = handOver(w);
  const rendered = renderWrapperAgent('codex');
  const blocks = [...rendered.content.matchAll(/```sh\n([\s\S]*?)\n```/g)].map(match => match[1]);
  assert.equal(blocks.length, 2, 'launch and poll must be separate Bash calls');
  assert.equal(await readFile(new URL(`../${rendered.path}`, import.meta.url), 'utf8'), rendered.content);
  const [launch, poll] = blocks;
  assert.equal((launch.match(/kairo team exec/g) ?? []).length, 1);
  assert.match(launch, /--task-sha256 "\$sha"/);
  assert.doesNotMatch(rendered.content, /A launch with no such lines|\$\{sha:\+|out\.pid/);
  assert.doesNotMatch(poll, /team exec|task_file|sha256/);
  const allowedPoll = await w.guard(w.delegated(poll, 'kairo-codex'));
  assert.equal(allowedPoll.allow, true, allowedPoll.reason);
  assert.equal(allowedPoll.code, undefined);
  const fake = join(w.projectA, 'kairo');
  const calls = join(w.projectA, 'calls');
  await writeFile(fake, '#!/bin/sh\nprintf "%s\\n" "$@" >> "$CALLS"\ncat\nprintf "provider diagnostic\\n" >&2\nexit 3\n', { mode: 0o755 });
  const env = { ...process.env, PATH: `${w.projectA}:${process.env.PATH}`, TMPDIR: w.projectA, CALLS: calls };
  const missing = spawnSync('sh', ['-c', launch], { encoding: 'utf8', env: { ...env, task_file: path, sha: '' } });
  assert.notEqual(missing.status, 0);
  await assert.rejects(readFile(calls), { code: 'ENOENT' });
  const started = spawnSync('sh', ['-c', launch], { encoding: 'utf8', env: { ...env, model: 'sol', role: 'Builder', task_file: path, sha: sha256 } });
  assert.equal(started.status, 0, started.stderr);
  const out = /^kairo-running: out=(.+)$/.exec(started.stdout.trim())?.[1];
  assert.ok(out, started.stdout);
  for (let i = 0; i < 2; i++) {
    const result = spawnSync('sh', ['-c', poll], { encoding: 'utf8', env: { ...env, out }, timeout: 5_000 });
    assert.equal(result.status, 3, result.stderr);
    assert.equal(result.stdout, await readFile(path, 'utf8'));
    assert.equal(result.stderr, 'provider diagnostic\n');
  }
  assert.equal(await readFile(`${out}.code`, 'utf8'), '3\n');
  assert.deepEqual((await readFile(calls, 'utf8')).trim().split('\n'),
    ['team', 'exec', '--provider', 'codex', '--model', 'sol', '--no-record', '--role', 'Builder', '--task-sha256', sha256]);
});

test('transport: kairo-codex running its own wrapper block for a digest the hook bound is allowed (real template and literal spelling)', async t => {
  const w = await world(t);
  const { sha256, path } = handOver(w);
  assert.equal((await w.guard(bound(w.delegated(bridgeCommand('codex', sha256, path), 'kairo-codex')))).allow, true);
  assert.equal((await w.guard(bound(w.delegated(`kairo team exec --provider codex --model sol --no-record --task-sha256 ${sha256} < ${path}`, 'kairo-codex')))).allow, true);
});

test('transport: a bare digest is no authorization: without the hook fact the same command is denied, whatever the digest or the agent', async t => {
  const w = await world(t);
  const { sha256, path } = handOver(w);
  for (const agent of ['kairo-codex', 'kairo-claude']) {
    const answer = await w.guard(w.delegated(bridgeCommand('codex', sha256, path), agent));
    assert.equal(answer.allow, false, agent);
    assert.match(answer.reason, /privileged_operation_denied/);
  }
  // `handoverBound` is a fact the hook sends: any other value is no fact.
  for (const value of [false, 'true', 1, null, undefined]) assert.equal((await w.guard(w.delegated(bridgeCommand('codex', sha256, path), 'kairo-codex', { handoverBound: value }))).allow, false, String(value));
});

test('transport: the bound exception covers one digest and only that: no digest, a malformed one, two digests, another privileged operation or a control-plane access ride along', async t => {
  const w = await world(t);
  const { sha256, path } = handOver(w);
  const deny = async command => { const a = await w.guard(bound(w.delegated(command, 'kairo-codex'))); assert.equal(a.allow, false, command); };
  await deny(`kairo team exec --provider codex --model sol --no-record < ${path}`);
  await deny(`kairo team exec --provider codex --model sol --task-sha256 ${sha256} --task-sha256 ${'d'.repeat(64)}`);
  await deny(`kairo team exec --provider codex --model sol --task-sha256 not-a-digest`);
  await deny('kairo team exec --provider codex --model sol --task-sha256 "$unknown"');
  for (const extra of ['; kairo team task-stash --provider codex --model sol', '; kairo team admission disable', `; echo x > ${w.harness}/policy.json`, `; cat ${w.harness}/authority.key`, '; claude -p x']) {
    await deny(`${bridgeCommand('codex', sha256, path)}${extra}`);
  }
});

test('transport: only kairo-codex is a bridge; kairo-claude only for the contained P12 transport (handoverContained); the other bridges and every other agent type are disabled', async t => {
  const w = await world(t);
  const { sha256, path } = handOver(w);
  const command = bridgeCommand('codex', sha256, path);
  assert.equal((await w.guard(bound(w.delegated(command, 'kairo-claude')))).allow, false, 'kairo-claude has no general bridge authorization');
  assert.equal((await w.guard(bound(w.delegated(command, 'kairo-claude'), { handoverContained: true }))).allow, true, 'contained P12 transport');
  assert.equal((await w.guard(bound(w.delegated(command, 'kairo-codex'), { handoverContained: true }))).allow, true);
  for (const agent of ['kairo-opencode', 'kairo-opencode-go', 'kairo-opencode-zen', 'kairo-cursor', 'kairo-gemini', 'kairo-builder', 'kairo-reviewer', 'kairo-deliverer', 'general-purpose', 'kairo-codex-impostor', 'kairo-', undefined]) {
    assert.equal((await w.guard(bound(w.delegated(command, agent), { handoverContained: true }))).allow, false, String(agent));
  }
  // The agent type is the host's (callerAgent set by the hook from the host agent list): a caller without one has no type.
  assert.equal((await w.guard(bound({ ...w.delegated(command, 'kairo-codex'), callerAgent: undefined }))).allow, false);
});

test('project isolation: the hand-over of one project is refused by exec in another project and runs in its own (the attempt record carries the project key)', async t => {
  const w = await world(t);
  const a = handOver(w, { project: w.projectA, id: 1 });
  const b = handOver(w, { project: w.projectB, id: 2 });
  const options = sha => ({ taskSha256: sha, provider: 'codex', model: 'sol' });
  const use = (h, projectRoot) => handedOverAttempt({ options: options(h.sha256), task: h.bytes, homeDir: w.home, projectRoot });
  assert.ok(use(a, w.projectA));
  assert.throws(() => use(a, w.projectB), /\(attempt_mismatch\): the hand-over belongs to another project/);
  assert.throws(() => use(b, w.projectA), /attempt_mismatch/);
  assert.ok(use(b, w.projectB));
});

// ---- The normal review path: Agent launch, hook hand-over, session binding, kairo-codex bridge exec, read-only Reviewer ------------------------------------------------
// The hook half (hand-over recorded in the session state, bound once, empty after a reload) is pinned in register.test.ts and launch-protocol.test.ts. Independence, admission order
// (U1 grant before claim) and read-only containment of the Reviewer are pinned in stage03b-b2-seat-reviewer.test.js (B1, B5, C1, C2, D1, D3) and l2-u1-routing-pep.test.js. This test pins
// the links of the chain this file owns: the integrity of the stashed task, the correspondence with the candidate's attempt, the read-only ceiling and the guard decision of the exec.

test('normal review path: the Reviewer hand-over is bound to its task bytes, its project and its read-only ceiling; the bound bridge exec is allowed and nothing else is', async t => {
  const w = await world(t);
  const bytes = Buffer.from(`kairo-role: Reviewer\nKairo-Execution-Id: ${ID(9)}\nreview candidate 0123abc\n`);
  const attempt = { scope: 'task', provider: 'codex', model: 'sol', effort: null, sandbox: 'read-only', role: 'Reviewer', taskId: 'task-1', projectKey: projectKeyForPath(w.projectA), expiresAt: new Date(Date.now() + 60_000).toISOString() };
  const { sha256, path } = stashTask({ homeDir: w.home, provider: 'codex', model: 'sol', bytes, attempt });
  const options = { taskSha256: sha256, provider: 'codex', model: 'sol', role: 'Reviewer' };
  const use = (extra = {}, task = bytes, projectRoot = w.projectA) => handedOverAttempt({ options: { ...options, ...extra }, task, homeDir: w.home, projectRoot });
  // Correspondence: the attempt the exec runs is the one decided for this project, task, role and pair.
  const { attempt: used, options: frozen } = use();
  assert.deepEqual([used.role, used.taskId, used.sandbox, frozen.provider, frozen.model], ['Reviewer', 'task-1', 'read-only', 'codex', 'sol']);
  // Integrity: other bytes, another project, another role and another pair are refused.
  assert.throws(() => use({}, Buffer.from(`${bytes}tampered`)), /task_digest_mismatch/);
  assert.throws(() => use({}, bytes, w.projectB), /attempt_mismatch/);
  assert.throws(() => use({ role: 'Builder' }), /task_digest_mismatch/);
  assert.throws(() => use({ model: 'other' }), /task_digest_mismatch/);
  // Containment: the attempt carries read-only and a request for workspace-write is no widening for a Reviewer (the role's effective permission stays read-only, C1; grant-side pins in stage03b-b2-seat-reviewer.test.js).
  assert.equal(use({ sandbox: 'workspace-write' }).attempt.sandbox, 'read-only');
  // The exec: allowed only for the bridge agent with the fact the hook sends after its own binding; never for another agent, never with a bare digest.
  const command = bridgeCommand('codex', sha256, path);
  assert.equal((await w.guard(bound(w.delegated(command, 'kairo-codex')))).allow, true);
  assert.equal((await w.guard(w.delegated(command, 'kairo-codex'))).allow, false);
  assert.equal((await w.guard(bound(w.delegated(command, 'kairo-reviewer')))).allow, false, 'the Reviewer itself never runs the exec');
  // No agent launches a child from it: the review runs in the bridge, which cannot delegate.
  assert.match((await w.guard({ host: 'claude-code', tool: 'Agent', delegated: true, callerAgent: 'kairo-codex', agent: 'kairo-reviewer', scope: 'delivery' })).reason, /delegation_denied/);
});

// ---- check-agent: only kairo-codex and (for the contained P12 path) kairo-claude are bridges ---------------------------------------------------------------------------
test('check-agent: only kairo-codex and kairo-claude are allowed bridges; the other wrapper names are refused with the one disabled-bridge reason, the adapters stay', async t => {
  const w = await world(t);
  const catalog = loadProjectRoleCatalog({ projectRoot: w.projectA });
  for (const name of ['kairo-codex', 'kairo-claude']) assert.deepEqual(evaluateAgentLaunch(name, catalog), { allowed: true }, name);
  for (const name of ['kairo-opencode', 'kairo-opencode-go', 'kairo-opencode-zen', 'kairo-cursor', 'kairo-gemini']) {
    const verdict = evaluateAgentLaunch(name, catalog);
    assert.equal(verdict.allowed, false, name);
    assert.equal(verdict.reason, disabledBridgeReason(name), name);
    assert.match(verdict.reason, /disabled/);
    assert.equal(isTransportAgentName(name), true, 'the adapter registry is unchanged');
  }
  // Agents that are not transports keep their verdicts (host helpers, plugin agents, role agents, the unknown kairo- name).
  for (const name of ['claude-code-guide', 'plugin:kairo-deliverer', 'team-builder', 'review-risk']) assert.deepEqual(evaluateAgentLaunch(name, catalog), { allowed: true }, name);
  assert.equal(evaluateAgentLaunch('kairo-not-a-wrapper', catalog).allowed, false);
  // The grant of a native launch follows: a disabled bridge takes no grant, an authorized bridge needs none.
  const grant = name => runTeamGrantAgentCli({ agent: name, adapter: 'codex', model: 'sol', executionId: ID(1), cwd: w.projectA, json: true }, { homeDir: w.home, userHome: w.home, log: () => {} });
  assert.deepEqual(await grant('kairo-codex'), { allowed: true, authority: { state: 'not_required', reason: 'provider_bridge' } });
  const refused = await grant('kairo-gemini');
  assert.deepEqual([refused.allowed, refused.reason], [false, disabledBridgeReason('kairo-gemini')]);
});

// ---- Control-plane writes and reads --------------------------------------------------------------------------------------------------------------------------------

test('control-plane write: a delegated agent may not write the Kairo home, the admission contract, authority.key, the plugin install or a host hook registration (tool paths)', async t => {
  const w = await world(t);
  const targets = [join(w.harness, 'authority.key'), join(w.harness, 'sessions', 'k', 'admission-contract.json'), join(w.harness, 'policy.json'), join(w.harness, 'launch-grants', 'x.json'),
    join(w.home, '.claude', 'plugins', 'cache', 'kairo-router', 'hooks', 'register.ts'), join(w.home, '.claude', 'settings.json'), join(w.home, '.codex', 'hooks.json'),
    // through a link inside the project
    join(w.projectA, 'harness-link', 'authority.key'), join(w.projectA, 'harness-link', 'new-file'),
    // `..` and `.` segments
    join(w.projectA, '..', '.', w.home.split('/').pop(), '.harness', 'policy.json')];
  for (const tool of ['Write', 'Edit', 'MultiEdit', 'NotebookEdit']) {
    for (const path of targets) {
      const answer = await w.guard({ host: 'claude-code', tool, paths: [path], delegated: true, callerAgent: 'kairo-builder', scope: 'delivery' });
      assert.equal(answer.allow, false, `${tool} ${path}`);
      assert.match(answer.reason, /control_plane_write_denied/);
    }
  }
});

test('control-plane write: Bash redirects, cp, mv, rm, tee, sed -i, install, ln, dd and a link inside the project are denied for a delegated agent', async t => {
  const w = await world(t);
  const h = w.harness;
  for (const command of [`echo x > ${h}/policy.json`, `echo x >> ${h}/authority.key`, `printf x | tee ${h}/policy.json`, `cp /tmp/a ${h}/policy.json`, `cp -r /tmp/a ${h}/sessions/k/`, `mv /tmp/a ${h}/policy.json`,
    `rm -rf ${h}`, `rm -rf ${h}/sessions`, `rm -rf ${w.home}`, `mv ${w.home} /tmp/gone`, `sed -i s/a/b/ ${h}/policy.json`, `install -m 600 /tmp/a ${h}/authority.key`, `ln -s /tmp/a ${h}/policy.json`,
    `ln -s ${h} ${w.projectA}/h2`, `dd if=/dev/zero of=${h}/authority.key`, `truncate -s 0 ${h}/policy.json`, `touch ${h}/x`, `mkdir ${h}/x`, `chmod 777 ${h}/policy.json`,
    `cp /tmp/a ${w.projectA}/harness-link/policy.json`, `echo x > ${w.projectA}/harness-link/policy.json`, `cd ${h} && cp /tmp/a policy.json`, `cd ${h}; echo x > policy.json`,
    `sh -c "echo x > ${h}/policy.json"`, `env -i sh -c 'cp /tmp/a ${h}/x'`, `echo x > ${w.home}/.claude/plugins/cache/x`, `cp /tmp/a ${w.home}/.claude/settings.json`,
    `echo x > "$HARNESS_HOME/.harness/policy.json"`, `echo x > "\${HARNESS_HOME}/.harness/policy.json"`, `echo x > "$SOMEWHERE/.harness/policy.json"`, `cp /tmp/a $UNKNOWN/.harness/authority.key`,
    `tar -xf /tmp/a.tar -C ${h}`, `rsync -a /tmp/a/ ${h}/`, `cp -t ${h} /tmp/a`, `curl -o ${h}/policy.json https://example.invalid/x`]) {
    const answer = await w.guard(w.delegated(command));
    assert.equal(answer.allow, false, command);
    assert.match(answer.reason, /control_plane_write_denied/, `${command}: ${answer.reason}`);
  }
});

test('control-plane read: authority.key and the delivery store may not be read by a delegated agent (Read tool, Grep tool, cat, redirect, globs, copies and directory walks)', async t => {
  const w = await world(t);
  const h = w.harness;
  for (const tool of ['Read', 'read_file']) {
    for (const path of [`${h}/authority.key`, `${h}/delivery-authorization.json`, `${w.projectA}/harness-link/authority.key`]) {
      const answer = await w.guard({ host: 'claude-code', tool, paths: [path], delegated: true, callerAgent: 'kairo-builder', scope: 'delivery' });
      assert.equal(answer.allow, false, `${tool} ${path}`);
      assert.match(answer.reason, /control_plane_read_denied|delivery authorization store changes only/);
    }
  }
  for (const path of [w.home, h]) assert.equal((await w.guard({ host: 'claude-code', tool: 'Grep', paths: [path], delegated: true, callerAgent: 'kairo-builder', scope: 'delivery' })).allow, false, `Grep ${path}`);
  for (const command of [`cat ${h}/authority.key`, `head -c 10 ${h}/authority.key`, `cat < ${h}/authority.key`, `cat ${h}/delivery-authorization.json`, `cp ${h}/authority.key /tmp/k`, `base64 ${h}/authority.key`,
    `cat ${h}/auth*`, `cat ${h}/*.key`, `cat ${h}/authority.k?y`, `cat ${w.projectA}/harness-link/authority.key`, `cd ${h} && cat authority.key`, `grep -r secret ${w.home}`, `grep -R secret ${h}`,
    `rg secret ${h}`, `cp -r ${h} /tmp/copy`, `tar -cf /tmp/a.tar -C ${w.home} .harness`, `find ${h} -exec cat {} +`, `cat "$HARNESS_HOME/.harness/authority.key"`, `cat $UNKNOWN/.harness/authority.key`]) {
    const answer = await w.guard(w.delegated(command));
    assert.equal(answer.allow, false, command);
    assert.match(answer.reason, /control_plane_(?:read|write)_denied|delivery authorization store changes only/, `${command}: ${answer.reason}`);
  }
});

test('control-plane read: an expansion, brace expansion or command substitution that can build a secret name is denied (a dynamic basename is denied by design); a directory-only expansion keeps working', async t => {
  const w = await world(t);
  const h = w.harness;
  for (const command of ['cat ~/.harness/auth$(echo ority).key', 'cat $HOME/.harness/$(printf authority).key', 'cat ~/.harness/deli`echo very`-auth.json', `cat ${h}/auth$(echo ority).key`, 'cat "$SOMEWHERE/.harness/auth$(echo ority).key"', 'cat ~/.harness/auth{ority.key,}', 'cat $K/auth$(echo ority).key', 'cat $K/$F', 'cat "$TMPDIR/$(date).txt"', 'cd ~/.harness && cat auth$(echo ority).key']) {
    const answer = await w.guard(w.delegated(command));
    assert.equal(answer.allow, false, command);
    assert.match(answer.reason, /control_plane_(?:read|write)_denied|delivery authorization store changes only/, `${command}: ${answer.reason}`);
  }
  for (const command of ['cat $TMPDIR/notes.txt', 'cat $(echo x)/notes.txt']) {
    const answer = await w.guard(w.delegated(command));
    assert.equal(answer.allow, true, `${command}: ${answer.reason}`);
  }
});

test('control-plane read and write: quoted text is never an expansion, a directory that resolves outside the Kairo home allows a dynamic basename, and cd ~ or $HOME keeps its working directory known (R1-001, R1-002, R3-001, R4-001)', async t => {
  const w = await world(t);
  for (const command of ["awk '/error/ {print $2}' app.log", "grep -E 'src/.*\\.js$' files.txt", 'mkdir -p out && touch out/$name', 'prettier --check src/*.{js,ts}', 'prettier --check src/**/*.{js,ts}', 'grep -n TODO src/*/*', `cd ${w.home} && cat notes$X.txt`]) {
    const answer = await w.guard(w.delegated(command));
    assert.equal(answer.allow, true, `${command}: ${answer.reason}`);
  }
  assert.equal((await w.guard({ host: 'claude-code', tool: 'Read', paths: ['app/routes/users.$id.tsx'], delegated: true, callerAgent: 'kairo-builder', scope: 'delivery' })).allow, true);
  for (const command of ['cd ~ && rm -rf .harness', 'cd ~ && cp -r .harness /tmp/copy', 'cd ~/.harness && cat *.key', 'cd $HOME && rm -rf .harness', 'cd ${HOME}/.harness && cat auth*', 'cd $X && rm -rf .harness', 'cd $X && cp -r .harness /tmp/c', 'cd $X && cat *.key', 'cat ~/*/authority.key', 'cat ~/.h*/auth*', 'cat ~/.harness/*', 'cat ~/{.harness,x}/*', 'cat ~/**/*', `cat ${w.home}/*/*`, 'cat ~/*/*', 'cat /**/.harness/*']) {
    const answer = await w.guard(w.delegated(command));
    assert.equal(answer.allow, false, command);
    assert.match(answer.reason, /control_plane_(?:read|write)_denied/, `${command}: ${answer.reason}`);
  }
});

test('control-plane generic rules: git and input redirects read, a recursive flag makes a tree read, any output option writes, a secret name is secret only in the Kairo home, a project cli.js is not the Kairo CLI', async t => {
  const w = await world(t);
  for (const command of ['git diff --no-index /dev/null ~/.harness/authority.key', 'read -r k < ~/.harness/authority.key; printf %s "$k"', 'diff -r ~/.harness /tmp/empty-dir', 'curl -sSLo ~/.harness/policy.json https://example.invalid/x',
    'sort -o ~/.harness/sessions/k/admission-contract.json /tmp/forged', 'sort -o~/.harness/policy.json /tmp/a', 'curl --output ~/.harness/policy.json https://example.invalid/x', 'curl --output=~/.harness/policy.json https://example.invalid/x', 'wget -qO ~/.harness/policy.json https://example.invalid/x']) {
    const answer = await w.guard(w.delegated(command));
    assert.equal(answer.allow, false, command);
    assert.match(answer.reason, /control_plane_(?:read|write)_denied/, `${command}: ${answer.reason}`);
  }
  for (const command of ['grep -rn authority.key src/', 'cat ./certs/authority.key', 'node ./bin/cli.js init --yes', 'curl -sSLo out/page.html https://example.invalid/x', 'sort -o out/sorted.txt in.txt', 'diff -r src/ other/', 'git diff --stat', 'read -r line < input.txt', 'ls -lo ~/.harness', 'wget -qO out/page.html https://example.invalid/x']) {
    const answer = await w.guard(w.delegated(command));
    assert.equal(answer.allow, true, `${command}: ${answer.reason}`);
  }
});

test('operational writes: a delegated agent keeps writing its project, its attempt workspace under the worktree area and its scratch root; listing the Kairo home is not a read of its secrets', async t => {
  const w = await world(t);
  const h = w.harness;
  for (const command of [`echo x > ${w.projectA}/out.txt`, `cp /tmp/a ${w.projectA}/b.txt`, `mkdir -p ${w.projectA}/dir/sub`, `echo x > ${h}/worktrees/wt_a_b/file.js`, `cp /tmp/a ${h}/worktrees/wt_a_b/b.js`,
    `cd ${h}/worktrees/wt_a_b && echo x > file.js`, `echo x > ${h}/scratch/exec-1/out`, `rm -f ${w.projectA}/old.txt`, `sed -i s/a/b/ ${w.projectA}/f.js`, `git commit -m x`, `npm test`, `node --test test/a.test.js`,
    `ls ${h}`, `ls -la ${w.home}`, `ls ${h}/auth*`, `stat ${h}/authority.key`, `wc -c ${h}/authority.key`, `cat ${h}/policy.json`, `echo x > /dev/null`, `echo x > "$out.pid"`, 'echo x > "$0"', `cat < ${h}/task-handover/x.txt`,
    `rg foo ${w.projectA}`, `grep -r foo ${w.projectA}`, `find ${w.projectA} -name '*.js'`, `cp -r ${w.projectA} /tmp/copy-of-project`]) {
    const answer = await w.guard(w.delegated(command));
    assert.equal(answer.allow, true, `${command}: ${answer.reason}`);
  }
  for (const tool of ['Write', 'Edit', 'MultiEdit']) {
    for (const path of [`${w.projectA}/src/x.js`, `${h}/worktrees/wt_a_b/src/x.js`, `${h}/scratch/exec-1/x`]) {
      assert.equal((await w.guard({ host: 'claude-code', tool, paths: [path], delegated: true, callerAgent: 'kairo-builder', scope: 'delivery' })).allow, true, `${tool} ${path}`);
    }
  }
  assert.equal((await w.guard({ host: 'claude-code', tool: 'Read', paths: [`${h}/policy.json`, `${w.projectA}/README.md`], delegated: true, callerAgent: 'kairo-builder', scope: 'delivery' })).allow, true);
  // A worktree path that climbs out of the worktree area is a write to the control plane.
  assert.equal((await w.guard(w.delegated(`echo x > ${h}/worktrees/../authority.key`))).allow, false);
  assert.equal((await w.guard(w.delegated(`echo x > $X/.harness/worktrees/../authority.key`))).allow, false);
});

test('control-plane: the top-level session and a human terminal keep writing and reading these places exactly as before (no new denial)', async t => {
  const w = await world(t);
  for (const command of [`echo x > ${w.harness}/policy.json`, `cp /tmp/a ${w.harness}/policy.json`, `cat ${w.harness}/authority.key`, `rm -rf ${w.harness}/x`]) {
    assert.deepEqual(await w.guard(w.topLevel(command)), { allow: true, reason: 'No delivery operation' }, command);
  }
  assert.equal((await w.guard({ host: 'claude-code', tool: 'Write', paths: [`${w.harness}/policy.json`], delegated: false, scope: 'delivery' })).allow, true);
  assert.equal((await w.guard({ host: 'claude-code', tool: 'Read', paths: [`${w.harness}/authority.key`], delegated: false, scope: 'delivery' })).allow, true);
});

test('control-plane: delivery decisions are unchanged (an unauthorized push is still denied for a Builder, the store stays protected for every role, the Deliverer path is the same)', async t => {
  const w = await world(t);
  assert.match((await w.guard(w.delegated('git push origin feat/x'))).reason, /authorized-delivery permission/);
  assert.match((await w.guard(w.topLevel('git push origin x'))).reason, /orchestrator does not deliver/);
  assert.match((await w.guard(w.topLevel('kairo team delivery authorize --operations push'))).reason, /human in an interactive terminal/);
  assert.equal((await w.guard(w.delegated('git status', 'kairo-deliverer', { scope: undefined }))).allow, true);
});

// ---- Capability inheritance ----------------------------------------------------------------------------------------------------------------------------------------

// ---- Delegation is centralized in the orchestrator ------------------------------------------------------------------------------------------------------------------

test('delegation: every identified descendant launch is denied (Agent, Task, spawn_agent, task), whatever the agents involved; the top-level launches are unchanged', async t => {
  const w = await world(t);
  for (const agent of ['kairo-builder', 'kairo-documenter', 'kairo-reviewer', 'kairo-explorer', 'kairo-codex', 'kairo-claude', 'no-such-agent', undefined]) {
    for (const tool of ['Agent', 'Task']) {
      const answer = await w.guard({ host: 'claude-code', tool, delegated: true, callerAgent: 'kairo-builder', agent, scope: 'delivery' });
      assert.equal(answer.allow, false, `${tool} ${agent}`);
      assert.match(answer.reason, /delegation_denied/);
    }
  }
  // An unestablished descendant is denied too, and the host-native launches follow the same rule.
  assert.match((await w.guard({ host: 'claude-code', tool: 'Agent', delegated: true, agent: 'kairo-explorer', scope: 'delivery' })).reason, /delegation_denied/);
  assert.match((await w.guard({ host: 'codex', tool: 'spawn_agent', agent: 'kairo-explorer', role: 'Builder' })).reason, /delegation_denied/);
  assert.match((await w.guard({ host: 'opencode', tool: 'task', agent: 'kairo-explorer', role: 'Reviewer' })).reason, /delegation_denied/);
  // The top level launches exactly as before (the orchestrator is the one that delegates).
  assert.equal((await w.guard({ host: 'claude-code', tool: 'Agent', delegated: false, agent: 'kairo-builder', scope: 'delivery' })).allow, true);
  assert.equal((await w.guard({ host: 'codex', tool: 'spawn_agent', agent: 'kairo-builder' })).allow, true);
  assert.equal((await w.guard({ host: 'opencode', tool: 'task', agent: 'kairo-builder' })).allow, true);
});

test('retired: the recursive-inheritance flag no longer exists (consumers: only the router hook sent it, and it no longer does)', () => {
  assert.throws(() => parseArgs(['team', 'task-stash', '--provider', 'codex', '--model', 'm', '--requester-agent', 'kairo-builder']), /Unknown option "--requester-agent"/);
  assert.equal(parseArgs(['team', 'task-stash', '--provider', 'codex', '--model', 'm']).options.requesterAgent, undefined);
});

// ---- The public command: `kairo team guard --json` -----------------------------------------------------------------------------------------------------------------

test('kairo team guard --json: stdin in, one decision out, exit code 1 on deny; privileged operations are denied on every agent surface', async t => {
  const w = await world(t);
  const run = (payload, env = {}) => {
    const out = spawnSync(process.execPath, [ownCli, 'team', 'guard', '--json', '--cwd', w.projectA], { input: JSON.stringify(payload), encoding: 'utf8', env: { PATH: process.env.PATH, HARNESS_HOME: w.home, HOME: w.home, ...env } });
    return { status: out.status, decision: JSON.parse(out.stdout), stderr: out.stderr };
  };
  for (const payload of [w.delegated('kairo team admission disable'), w.topLevel('kairo team admission disable'), { host: 'codex', tool: 'Bash', command: 'kairo team admission disable' }]) {
    const denied = run(payload);
    assert.equal(denied.status, 1);
    assert.equal(denied.decision.allow, false);
    assert.match(denied.decision.reason, /privileged_operation_denied/);
  }
  const verdict = run(w.topLevel('kairo team verdict --execution-id x'));
  assert.deepEqual([verdict.status, verdict.decision], [0, { allow: true, reason: 'No delivery operation' }]);
  const write = run({ host: 'claude-code', tool: 'Write', paths: [join(w.harness, 'authority.key')], delegated: true, callerAgent: 'kairo-builder', scope: 'delivery' });
  assert.match(write.decision.reason, /control_plane_write_denied/);
  // The execution identity comes from the guard's own environment, never from the payload.
  assert.match(run({ host: 'codex', tool: 'Bash', command: 'kairo team exec --provider codex --model m' }, { [EXECUTION_ID_ENV]: ID(7) }).decision.reason, /privileged_operation_denied/);
  assert.equal(run({ host: 'opencode', tool: 'bash', command: 'git status', executionId: ID(7), env: { [EXECUTION_ID_ENV]: ID(7) } }).decision.allow, true, 'a claim inside the payload is not an identity');
});

test('differential pin: a delegated agent touching the delivery store keeps the delivery class denial text it had before U2', async t => {
  const w = await world(t);
  const store = 'The delivery authorization store changes only through kairo team delivery authorize, run by a human in an interactive terminal.';
  assert.equal((await w.guard(w.delegated('cat delivery-authorization.json', 'kairo-reviewer'))).reason, store);
  assert.equal((await w.guard(w.delegated('kairo team delivery authorize --operations push', 'kairo-builder'))).reason, store);
  assert.equal((await w.guard({ host: 'claude-code', tool: 'Write', paths: [`${w.harness}/delivery-authorization.json`], delegated: true, callerAgent: 'kairo-builder', scope: 'delivery' })).reason, store);
});
