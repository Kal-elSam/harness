import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { WORK_ROLE_ALIASES } from '../src/global/intelligence/role-catalog.js';
import { ROLE_REGISTRY } from '../src/global/intelligence/role-registry.js';
import { OFFICIAL_SEAT_ROLES } from '../src/global/team/native-agent-map.js';
import { buildOrchestratorManagedSection } from '../src/global/components/orchestrator.js';
import { nativeLaunchVerdict } from '../src/global/team/launch-gate.js';
import { kitAgentForRole } from '../src/global/hosts/claude-kit.js';
import { detectExhaustion } from '../src/global/team/exhaustion.js';

// The proposed global agent files live in integrations/global-wrappers. STATIC_PIN_DIR points the same checks at another tree with the
// same layout (claude-agents/*.md, codex-agents/*.toml); it exists to prove the checks fail on the old static-pin files.
const root = process.env.STATIC_PIN_DIR ?? join(dirname(fileURLToPath(import.meta.url)), '..', 'integrations', 'global-wrappers');
const read = (dir, name) => readFileSync(join(root, dir, name), 'utf8');
const claudeFiles = readdirSync(join(root, 'claude-agents')).filter(f => f.endsWith('.md')).sort();
const codexFiles = readdirSync(join(root, 'codex-agents')).filter(f => f.endsWith('.toml')).sort();
const proposed = !process.env.STATIC_PIN_DIR;

// Gentle AI owns the judge and critic launch contract: team-jd-judge-codex and team-plan-critic-codex are not part of this set.
const ROLE_OF = Object.freeze({
  'team-builder-codex.md': { role: 'Builder', sandbox: 'workspace-write' },
  'team-reviewer-codex.md': { role: 'Reviewer', sandbox: 'read-only' },
  'team-researcher-codex.md': { role: 'Explorer', sandbox: 'read-only' }
});

const FRONTMATTER = /^---\n([\s\S]*?)\n---\n/;
const frontmatter = text => FRONTMATTER.exec(text)?.[1] ?? '';
const body = text => text.replace(FRONTMATTER, '');
const codeBlocks = text => [...text.matchAll(/```bash\n([\s\S]*?)```/g)].map(m => m[1]);
// The wrapper's own Claude runner may be named in the frontmatter (it only runs the shell transport, like the generated kairo-codex bridge).
const withoutRunnerModel = text => text.replace(/^model: haiku$/m, '');

test('the set of proposed files covers the pinned wrappers Kairo may replace and every pinned Codex agent, and leaves the Gentle AI judge and critic out', () => {
  assert.deepEqual(claudeFiles, Object.keys(ROLE_OF).sort());
  assert.ok(!claudeFiles.includes('team-jd-judge-codex.md') && !claudeFiles.includes('team-plan-critic-codex.md'));
  assert.deepEqual(codexFiles, ['architect.toml', 'explorer.toml', 'test_runner.toml', 'verifier.toml', 'worker.toml']);
});

test('no fixed model, effort or direct provider CLI literal in any generated content', () => {
  for (const file of claudeFiles) {
    const text = withoutRunnerModel(read('claude-agents', file));
    assert.doesNotMatch(text, /\bgpt-[\w.-]+/i, `${file}: a fixed GPT model name`);
    assert.doesNotMatch(text, /\b(?:astra|sol|terra|luna|fable|opus|sonnet|haiku)\b/i, `${file}: a fixed model alias`);
    assert.doesNotMatch(text, /\bclaude-(?!code\b)[\w.-]+/i, `${file}: a fixed Claude model id`);
    assert.doesNotMatch(text, /model_reasoning_effort/, `${file}: a fixed effort key`);
    assert.doesNotMatch(text, /\bcodex\s+(?:--search\s+)?exec\b/, `${file}: runs codex exec directly, around kairo team exec`);
    assert.doesNotMatch(text, /(?:^|\s)-m\s/, `${file}: a -m model flag`);
    for (const flag of text.matchAll(/--model\s+(\S+)/g)) assert.equal(flag[1], '"$model"', `${file}: --model must take the decided value only`);
    for (const flag of text.matchAll(/--effort\s+(\S+)/g)) assert.equal(flag[1].replace(/\}$/, ''), '"$effort"', `${file}: --effort must take the decided value only`);
  }
  for (const file of codexFiles) {
    const text = read('codex-agents', file);
    assert.doesNotMatch(text, /^\s*model\s*=/m, `${file}: a fixed model key`);
    assert.doesNotMatch(text, /^\s*model_reasoning_effort\s*=/m, `${file}: a fixed effort key`);
    assert.doesNotMatch(text, /\bgpt-[\w.-]+/i, `${file}: a fixed model name`);
  }
});

test('a wrapper asks the route once, before one launch, with the same role in both', () => {
  for (const file of claudeFiles) {
    const { role, sandbox } = ROLE_OF[file];
    const text = body(read('claude-agents', file));
    const blocks = codeBlocks(text);
    assert.equal(blocks.length, 1, `${file}: one script`);
    const [script] = blocks;
    const routeAt = script.indexOf('kairo team route --role');
    const execAt = script.indexOf('kairo team exec --provider');
    assert.ok(routeAt > 0 && execAt > routeAt, `${file}: route before exec`);
    assert.equal((script.match(/kairo team route --role/g) ?? []).length, 1, `${file}: exactly one route call`);
    assert.equal((script.match(/kairo team exec --provider/g) ?? []).length, 1, `${file}: exactly one launch call`);
    assert.match(script, /kairo team route --role "\$role" --host claude-code /, `${file}: route host`);
    assert.match(script, /--json/, `${file}: machine readable route`);
    assert.match(script, new RegExp(`^role="${role}"$`, 'm'), `${file}: one fixed role`);
    assert.match(script, /kairo team exec --provider codex --model "\$model" \$\{effort:\+--effort "\$effort"\} --role "\$role" /, `${file}: launch with the decided values and the same role`);
    assert.match(script, new RegExp(`--sandbox ${sandbox}\\b`), `${file}: sandbox ${sandbox}`);
  }
});

test('the task id reaches both the route and the launch, so the admission rules apply', () => {
  for (const file of claudeFiles) {
    const script = codeBlocks(body(read('claude-agents', file)))[0];
    assert.match(script, /--role "\$role" --host claude-code \$\{task_id:\+--task-id "\$task_id" --admission-contract 1\}/, `${file}: route carries the task id and the admission contract`);
    assert.match(script, /--role "\$role" \$\{task_id:\+--task-id "\$task_id"\}/, `${file}: launch carries role and task id`);
  }
});

test('the script stops on any route that is not a ROUTED Codex decision and has no other path', () => {
  for (const file of claudeFiles) {
    const text = read('claude-agents', file);
    const script = codeBlocks(body(text))[0];
    assert.match(script, /stop\(\) \{ printf 'status: blocked\\n%s\\n' "\$1"; cat "\$route" "\$route\.err"; exit 1; \}/, `${file}: stop prints the blocked status and the exact route output`);
    assert.match(script, /"\$decision" != "ROUTED"/, `${file}: requires ROUTED`);
    assert.match(script, /case "\$provider" in codex\) ;; \*\) stop /, `${file}: requires the Codex provider`);
    assert.match(text, /WAIT_FOR_INDEPENDENT_REVIEW/, `${file}: names the independent review wait`);
    assert.match(text, /It never picks another model, provider or role/, `${file}: no substitution`);
    assert.doesNotMatch(text, /^\s*fallback\s*:/im, `${file}: emits a fallback line`);
    assert.doesNotMatch(text, /\bfrontier\b/i, `${file}: names a frontier path`);
    assert.doesNotMatch(script, /\|\|/, `${file}: a shell branch that could pick another path`);
    assert.match(text, /Never retry and never run [a-z ]+ with a different model, provider or effort\./, `${file}: no retry with another model`);
  }
});

test('no recursion: the wrapper has the Bash tool only, so it cannot launch an agent or re-enter a hook-routed launch', () => {
  for (const file of claudeFiles) {
    const head = frontmatter(read('claude-agents', file));
    assert.match(head, /^tools: Bash$/m, `${file}: Bash only`);
    assert.doesNotMatch(head, /\b(?:Agent|Task)\b/, `${file}: no agent-launching tool`);
  }
});

test('permissions are kept: writers write inside the workspace, every other wrapper is read-only', () => {
  assert.match(body(read('claude-agents', 'team-builder-codex.md')), /Never commit, push, merge/, 'the builder keeps its four restrictions');
  assert.match(codeBlocks(body(read('claude-agents', 'team-researcher-codex.md')))[0], /--sandbox read-only --search --no-git-check /, 'research keeps web search, read-only');
  for (const file of ['architect.toml', 'explorer.toml', 'verifier.toml']) assert.match(read('codex-agents', file), /^sandbox_mode = "read-only"$/m, `${file}: read-only kept`);
});

test('every wrapper role is an existing role of the catalog, never a new one', () => {
  assert.equal(WORK_ROLE_ALIASES['team-builder-codex'], 'Builder');
  assert.equal(WORK_ROLE_ALIASES['team-reviewer-codex'], 'Reviewer');
  assert.equal(WORK_ROLE_ALIASES['team-explorer'], 'Explorer');
  for (const [file, { role }] of Object.entries(ROLE_OF)) {
    assert.ok(OFFICIAL_SEAT_ROLES.includes(role), `${file}: ${role} is an official seat`);
    assert.ok(ROLE_REGISTRY[role], `${file}: ${role} is in the registry`);
  }
  assert.equal(ROLE_REGISTRY.Explorer.permission, 'read-only', 'the research wrapper role is read-only');
  assert.equal(ROLE_REGISTRY.Researcher.catalog, 'available', 'Researcher is an available responsibility, not a routable seat, so the wrapper does not use it');
});

test('Claude Code and Codex CLI resolve through the same route policy: same command, same role names', () => {
  const block = buildOrchestratorManagedSection({ componentsDir: '/c' }, { id: 'codex', assets: { configFile: '.codex/AGENTS.md' } });
  assert.match(block, /kairo team route --host codex --role ROLE --json/, 'the Codex block resolves through kairo team route');
  assert.match(block, /kairo team exec --provider PROVIDER --model MODEL/, 'and launches through kairo team exec');
  for (const file of codexFiles) assert.match(read('codex-agents', file), /kairo team route --host codex --role ROLE --json/, `${file}: points at the same route command`);
});

// ---- behavior: the real scripts, run against a stub kairo ----

const ROUTE = { codex: { decision: 'ROUTED', role: 'X', provider: 'codex', model: { adapterId: 'codex', modelId: 'm-codex' }, effort: 'high', why: 'w' } };

function runWrapper(t, file, { route, routeRc = 0, task = 'Do the thing.\n' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'static-pin-run-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'bin'));
  const log = join(dir, 'calls.log');
  writeFileSync(join(dir, 'route.json'), route === undefined ? '' : typeof route === 'string' ? route : JSON.stringify(route));
  writeFileSync(join(dir, 'bin', 'kairo'), [
    '#!/bin/sh',
    `printf '%s\\n' "$*" >> ${JSON.stringify(log)}`,
    `if [ "$2" = route ]; then cat ${JSON.stringify(join(dir, 'route.json'))}; echo route-stderr >&2; exit ${routeRc}; fi`,
    `if [ "$2" = exec ]; then cat > ${JSON.stringify(join(dir, 'stdin.txt'))}; echo EXEC-OUT; exit 0; fi`,
    'exit 9', ''
  ].join('\n'));
  chmodSync(join(dir, 'bin', 'kairo'), 0o755);
  const taskFile = join(dir, 'task.md');
  writeFileSync(taskFile, task);
  const script = codeBlocks(body(read('claude-agents', file)))[0];
  const run = spawnSync('bash', ['-c', script], { encoding: 'utf8', env: { PATH: `${join(dir, 'bin')}:${process.env.PATH}`, TMPDIR: dir, task_file: taskFile, work_dir: dir } });
  const calls = (() => { try { return readFileSync(log, 'utf8').trim().split('\n'); } catch { return []; } })();
  const stdin = (() => { try { return readFileSync(join(dir, 'stdin.txt'), 'utf8'); } catch { return null; } })();
  return { run, calls, stdin, dir };
}

test('two wrappers given the same route JSON launch with the identical provider, model and effort, and never re-select', t => {
  for (const file of ['team-builder-codex.md', 'team-reviewer-codex.md']) {
    const { run, calls, dir } = runWrapper(t, file, { route: ROUTE.codex, task: 'Kairo-Task-Id: T-7\nWork.\n' });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout.trim(), 'EXEC-OUT');
    assert.equal(calls.filter(c => c.startsWith('team route')).length, 1, `${file}: one route call`);
    assert.equal(calls.length, 2);
    assert.equal(calls[0], `team route --role ${ROLE_OF[file].role} --host claude-code --task-id T-7 --admission-contract 1 --json`);
    assert.equal(calls[1], `team exec --provider codex --model m-codex --effort high --role ${ROLE_OF[file].role} --task-id T-7 --sandbox ${ROLE_OF[file].sandbox} ${file.includes('builder') ? '--no-git-check ' : ''}--cwd ${dir}`);
  }
});

test('a route that names another provider, waits, or fails makes the wrapper stop with the exact route output and no launch', t => {
  const cases = [
    ['a Claude route', { ...ROUTE.codex, provider: 'claude', model: { modelId: 'c-1' } }, 0],
    ['WAIT_FOR_INDEPENDENT_REVIEW', { decision: 'WAIT_FOR_INDEPENDENT_REVIEW', provider: null, model: null, why: 'wait' }, 0],
    ['MANUAL_HANDOFF', { decision: 'MANUAL_HANDOFF', provider: null, model: null }, 0],
    ['no model', { decision: 'ROUTED', provider: 'codex', model: null }, 0],
    ['a route error exit', { decision: 'ERROR', code: 'unknown_role' }, 2],
    ['unreadable output', 'not json', 0]
  ];
  for (const file of Object.keys(ROLE_OF)) for (const [label, route, routeRc] of cases) {
    const raw = typeof route === 'string' ? route : JSON.stringify(route);
    const { run, calls } = runWrapper(t, file, { route, routeRc });
    assert.notEqual(run.status, 0, `${file} ${label}`);
    assert.match(run.stdout, /^status: blocked\n/, `${file} ${label}`);
    assert.ok(run.stdout.includes(raw), `${file} ${label}: the exact route output is reported`);
    assert.ok(run.stdout.includes('route-stderr'), `${file} ${label}: and its stderr`);
    assert.equal(calls.some(c => c.startsWith('team exec')), false, `${file} ${label}: nothing was launched`);
    assert.equal(calls.length, 1, `${file} ${label}: one route call, no second selection`);
  }
});

test('a decision carried in the task is used verbatim: the route is never asked again', t => {
  const task = 'kairo-model: m-up\nkairo-provider: codex\nkairo-effort: low\nkairo-role: Builder\nKairo-Execution-Id: e-1\nKairo-Task-Id: T-9\nBody line.\n';
  const { run, calls, stdin } = runWrapper(t, 'team-builder-codex.md', { route: { ...ROUTE.codex, model: { modelId: 'other' } }, task });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(calls.length, 1, 'only the launch');
  assert.match(calls[0], /^team exec --provider codex --model m-up --effort low --role Builder --task-id T-9 --sandbox workspace-write /);
  assert.equal(stdin, 'Kairo-Execution-Id: e-1\nKairo-Task-Id: T-9\nBody line.\n', 'only the metadata lines are removed from the task');
});

test('a decision carried in the task that names another provider or another role stops, and nothing runs', t => {
  const claude = runWrapper(t, 'team-builder-codex.md', { route: ROUTE.codex, task: 'kairo-model: c-1\nkairo-provider: claude\nWork.\n' });
  assert.notEqual(claude.run.status, 0);
  assert.match(claude.run.stdout, /^status: blocked\nthe delegated task names provider claude, this wrapper runs codex only/);
  assert.deepEqual(claude.calls, [], 'no route call and no launch');
  const role = runWrapper(t, 'team-reviewer-codex.md', { route: ROUTE.codex, task: 'kairo-model: m\nkairo-provider: codex\nkairo-role: Builder\nWork.\n' });
  assert.notEqual(role.run.status, 0);
  assert.match(role.run.stdout, /this wrapper runs Reviewer only/);
  assert.deepEqual(role.calls, []);
  const noProvider = runWrapper(t, 'team-builder-codex.md', { route: ROUTE.codex, task: 'kairo-model: m\nWork.\n' });
  assert.notEqual(noProvider.run.status, 0);
  assert.deepEqual(noProvider.calls, []);
});

test('a route without effort launches without an effort flag', t => {
  const { run, calls } = runWrapper(t, 'team-reviewer-codex.md', { route: { ...ROUTE.codex, effort: null } });
  assert.equal(run.status, 0, run.stderr);
  assert.doesNotMatch(calls[1], /--effort/);
});

// ---- handover: the blocked output of a wrapper meets the existing exhaustion detector (kairo team detect-exhaustion) ----

const kairoBin = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'kairo.js');
// The hook (register.ts) runs exactly this command on the subagent result, with the provider it routed.
const detectViaCli = (text, adapter = 'codex') => {
  const run = spawnSync(process.execPath, [kairoBin, 'team', 'detect-exhaustion', '--text', text, '--adapter', adapter, '--exit-code', '1'], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
};
const WAIT = { decision: 'WAIT_FOR_AVAILABLE_PROVIDER', role: 'X', provider: null, model: null, why: 'No eligible provider is available for X right now: codex confirmed exhausted by the Router. An exhausted provider is never launched automatically.' };

test('handover: a route that confirms the provider exhausted makes a Builder or Explorer wrapper print the contract line the detector already reads', t => {
  for (const file of ['team-builder-codex.md', 'team-researcher-codex.md']) {
    const { run, calls } = runWrapper(t, file, { route: WAIT });
    assert.notEqual(run.status, 0);
    assert.equal(calls.some(c => c.startsWith('team exec')), false, 'nothing launched');
    assert.match(run.stdout, /^status: blocked\nreason: No eligible provider is available for X right now: codex confirmed exhausted/);
    assert.ok(run.stdout.includes(JSON.stringify(WAIT)), 'the exact route output is still reported');
    const detected = detectViaCli(run.stdout);
    assert.equal(detected?.provider, 'codex', `${file}: the existing detector sees the exhaustion`);
    assert.equal(detected.reason, `fallback: ${kitAgentForRole(ROLE_OF[file].role)}`, 'the same line kairo team exec prints for the role');
    assert.deepEqual(detectExhaustion(run.stdout, { provider: 'codex' }), detected, 'the CLI and the function agree');
  }
});

test('handover: nothing the detector reads is printed for a Reviewer, an independent-review wait, or a route that names another provider', t => {
  const cases = [
    ['Reviewer with the same exhausted route', 'team-reviewer-codex.md', WAIT],
    ['an independent-review wait', 'team-builder-codex.md', { decision: 'WAIT_FOR_INDEPENDENT_REVIEW', provider: null, model: null, why: 'wait for an independent provider; codex confirmed exhausted' }],
    ['a route that names Claude', 'team-builder-codex.md', { ...ROUTE.codex, provider: 'claude', model: { modelId: 'c-1' } }],
    ['a manual handoff', 'team-researcher-codex.md', { decision: 'MANUAL_HANDOFF', provider: null, model: null }]
  ];
  for (const [label, file, route] of cases) {
    const { run } = runWrapper(t, file, { route });
    assert.notEqual(run.status, 0, label);
    assert.match(run.stdout, /^status: blocked\n/, label);
    assert.equal(detectViaCli(run.stdout), null, `${label}: not handover eligible`);
    assert.equal(detectExhaustion(run.stdout, { provider: 'codex' }), null, label);
  }
  const { run } = runWrapper(t, 'team-builder-codex.md', { route: { ...ROUTE.codex, provider: 'claude', model: { modelId: 'c-1' } } });
  assert.match(run.stdout, /wrong tool for this route/, 'the blocked text says the wrapper was the wrong tool, for the orchestrator to re-delegate');
});

test('handover: the only fallback text in a wrapper is the kit agent line of its own role, printed for a confirmed exhaustion', () => {
  for (const file of claudeFiles) {
    const text = read('claude-agents', file);
    const lines = text.split('\n').filter(line => /fallback/i.test(line) && !/^\s*$/.test(line));
    const allowed = ROLE_OF[file].role === 'Reviewer' ? [] : [`fallback: ${kitAgentForRole(ROLE_OF[file].role)}\\n`];
    const printed = lines.filter(line => line.includes("printf 'status: blocked"));
    assert.equal(printed.length, allowed.length, `${file}: ${printed.join('|')}`);
    for (const a of allowed) assert.ok(printed[0].includes(a), `${file}: the line of its own role`);
    assert.doesNotMatch(text, /fallback: (?!kairo-)/, `${file}: never a model or another agent`);
  }
});

// ---- guard: what a native spawn of an unpinned Codex agent file meets ----

test('guard: with the launch authority active a native spawn_agent is declined; inactive it is allowed unchanged (and then runs on the session model)', () => {
  const active = nativeLaunchVerdict({ host: 'codex', provider: 'codex', role: 'Builder', active: true });
  assert.equal(active.allowed, false);
  assert.equal(active.code, 'launch_authority_unavailable');
  assert.match(active.reason, /kairo team exec --role "Builder"/);
  const inactive = nativeLaunchVerdict({ host: 'codex', provider: 'codex', role: 'Builder', active: false });
  assert.deepEqual(inactive, { allowed: true, reason: 'authority_not_activated' });
  const noRole = nativeLaunchVerdict({ host: 'codex', provider: 'codex', role: undefined, active: true });
  assert.equal(noRole.allowed, false);
  assert.match(noRole.reason, /inherits the session model and skips the route/);
});

test('the checks reject a wrapper that gains a fixed model or a fallback path', { skip: proposed ? false : 'runs only against the proposed tree' }, async t => {
  const mutations = [
    ['a fixed --model literal', text => text.replace('--model "$model"', '--model fixed-model')],
    ['a -m flag around the selector', text => `${text}\n   codex exec -m fixed-model -s read-only "x"\n`],
    ['a shell fallback after the launch', text => text.replace('< "$task_file.body"\n', '< "$task_file.body" || kairo team exec --provider codex --model "$model" --role Builder < "$task_file.body"\n')],
    ['a fallback line', text => `${text}\nfallback: team-builder\n`]
  ];
  for (const [label, mutate] of mutations) {
    const dir = mkdtempSync(join(tmpdir(), 'static-pin-mutation-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(dir, 'claude-agents'));
    cpSync(join(root, 'codex-agents'), join(dir, 'codex-agents'), { recursive: true });
    for (const file of claudeFiles) writeFileSync(join(dir, 'claude-agents', file), file === 'team-builder-codex.md' ? mutate(read('claude-agents', file)) : read('claude-agents', file));
    const child = spawnSync(process.execPath, ['--test', fileURLToPath(import.meta.url)], { env: { ...process.env, NODE_TEST_CONTEXT: undefined, STATIC_PIN_DIR: dir }, encoding: 'utf8' });
    assert.notEqual(child.status, 0, `${label} must fail the checks`);
  }
});
