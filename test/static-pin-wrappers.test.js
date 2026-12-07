import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WORK_ROLE_ALIASES } from '../src/global/intelligence/role-catalog.js';
import { buildOrchestratorManagedSection } from '../src/global/components/orchestrator.js';

// The proposed global agent files live in integrations/global-wrappers. STATIC_PIN_DIR points the same checks at another tree with the
// same layout (claude-agents/*.md, codex-agents/*.toml); it exists to prove the checks fail on the old static-pin files.
const root = process.env.STATIC_PIN_DIR ?? join(dirname(fileURLToPath(import.meta.url)), '..', 'integrations', 'global-wrappers');
const read = (dir, name) => readFileSync(join(root, dir, name), 'utf8');
const claudeFiles = readdirSync(join(root, 'claude-agents')).filter(f => f.endsWith('.md')).sort();
const codexFiles = readdirSync(join(root, 'codex-agents')).filter(f => f.endsWith('.toml')).sort();

const ROLE_OF = Object.freeze({
  'team-builder-codex.md': { role: 'Builder', sandbox: 'workspace-write' },
  'team-reviewer-codex.md': { role: 'Reviewer', sandbox: 'read-only' },
  'team-researcher-codex.md': { role: 'Researcher', sandbox: 'read-only' },
  'team-plan-critic-codex.md': { role: 'Technical Lead', sandbox: 'read-only' },
  'team-jd-judge-codex.md': { role: 'Reviewer', sandbox: 'read-only' }
});

const FRONTMATTER = /^---\n([\s\S]*?)\n---\n/;
const frontmatter = text => FRONTMATTER.exec(text)?.[1] ?? '';
const body = text => text.replace(FRONTMATTER, '');
const codeBlocks = text => [...text.matchAll(/```bash\n([\s\S]*?)```/g)].map(m => m[1]);
// The wrapper's own Claude runner may be named in the frontmatter (it only runs the shell transport, like the generated kairo-codex bridge).
const withoutRunnerModel = text => text.replace(/^model: haiku$/m, '');

test('the set of proposed files covers every pinned wrapper and every pinned Codex agent', () => {
  assert.deepEqual(claudeFiles, Object.keys(ROLE_OF).sort());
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
    for (const flag of text.matchAll(/--model\s+(\S+)/g)) assert.equal(flag[1], '"$model"', `${file}: --model must take the routed value only`);
    for (const flag of text.matchAll(/--effort\s+(\S+)/g)) assert.equal(flag[1].replace(/\}$/, ''), '"$effort"', `${file}: --effort must take the routed value only`);
  }
  for (const file of codexFiles) {
    const text = read('codex-agents', file);
    assert.doesNotMatch(text, /^\s*model\s*=/m, `${file}: a fixed model key`);
    assert.doesNotMatch(text, /^\s*model_reasoning_effort\s*=/m, `${file}: a fixed effort key`);
    assert.doesNotMatch(text, /\bgpt-[\w.-]+/i, `${file}: a fixed model name`);
  }
});

test('a wrapper runs the route first and then the launch with the routed values, once each, with the same role', () => {
  for (const file of claudeFiles) {
    const { role } = ROLE_OF[file];
    const text = body(read('claude-agents', file));
    const blocks = codeBlocks(text);
    const routeAt = text.indexOf('kairo team route --role');
    const execAt = text.indexOf('kairo team exec --provider');
    assert.ok(routeAt > 0 && execAt > routeAt, `${file}: route must come before exec`);
    assert.equal((text.match(/kairo team route --role/g) ?? []).length, 1, `${file}: exactly one route call`);
    assert.equal((text.match(/kairo team exec --provider/g) ?? []).length, 1, `${file}: exactly one launch call`);
    const quoted = /\s/.test(role) ? `"${role}"` : role;
    assert.match(text, new RegExp(`kairo team route --role ${quoted} --host claude-code `), `${file}: route role and host`);
    assert.match(text, new RegExp(`kairo team exec --provider codex --model "\\$model" \\$\\{effort:\\+--effort "\\$effort"\\} --role ${quoted} `), `${file}: launch with the routed model, effort and the same role`);
    assert.match(text, /--json/, `${file}: machine readable route`);
    assert.equal(blocks.length, 2, `${file}: one route block and one launch block`);
  }
});

test('the task id reaches both the route and the launch, so the admission rules apply', () => {
  for (const file of claudeFiles) {
    const text = body(read('claude-agents', file));
    assert.match(text, /\$\{task_id:\+--task-id "\$task_id" --admission-contract 1\}/, `${file}: route carries the task id and the admission contract`);
    assert.match(text, /--role [^\n]*\$\{task_id:\+--task-id "\$task_id"\}/, `${file}: launch carries role and task id`);
  }
});

test('the wrapper stops on any route that is not a ROUTED Codex candidate and never falls back to a model', () => {
  for (const file of claudeFiles) {
    const text = read('claude-agents', file);
    assert.match(text, /decision` is `ROUTED`/, `${file}: requires ROUTED`);
    assert.match(text, /provider` is `codex`/, `${file}: requires the Codex provider`);
    assert.match(text, /WAIT_FOR_INDEPENDENT_REVIEW/, `${file}: names the independent review wait`);
    assert.match(text, /STOP: return `status: blocked`, then the exact contents of `\$route` and `\$route\.err`, unchanged/, `${file}: reports the exact route output`);
    assert.match(text, /do not pick another model, provider or role/, `${file}: no substitution`);
    assert.doesNotMatch(text, /^\s*fallback\s*:/im, `${file}: emits a fallback line`);
    assert.doesNotMatch(text, /\bfrontier\b/i, `${file}: names a frontier path`);
    for (const block of codeBlocks(text)) assert.doesNotMatch(block, /\|\||\bthen\b|\belse\b/, `${file}: a shell branch that could pick another path`);
    assert.match(text, /Never retry and never run (?:the )?[a-z ]+ with a different model, provider or effort\./, `${file}: no retry with another model`);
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
  for (const file of claudeFiles) {
    const text = body(read('claude-agents', file));
    assert.match(text, new RegExp(`--sandbox ${ROLE_OF[file].sandbox}\\b`), `${file}: sandbox ${ROLE_OF[file].sandbox}`);
  }
  assert.match(body(read('claude-agents', 'team-builder-codex.md')), /Never commit, push, merge/, 'the builder keeps its four restrictions');
  assert.match(body(read('claude-agents', 'team-researcher-codex.md')), /--sandbox read-only --search/, 'research keeps web search, read-only');
  for (const file of ['architect.toml', 'explorer.toml', 'verifier.toml']) assert.match(read('codex-agents', file), /^sandbox_mode = "read-only"$/m, `${file}: read-only kept`);
});

test('Claude Code and Codex CLI resolve through the same route policy: same command, same role names', () => {
  const block = buildOrchestratorManagedSection({ componentsDir: '/c' }, { id: 'codex', assets: { configFile: '.codex/AGENTS.md' } });
  assert.match(block, /kairo team route --host codex --role ROLE --json/, 'the Codex block resolves through kairo team route');
  assert.match(block, /kairo team exec --provider PROVIDER --model MODEL/, 'and launches through kairo team exec');
  for (const [file, { role }] of Object.entries(ROLE_OF)) {
    const alias = WORK_ROLE_ALIASES[file.replace(/\.md$/, '')];
    if (alias) assert.equal(role, alias, `${file}: the wrapper role is the catalog role of the agent`);
  }
  for (const file of codexFiles) assert.match(read('codex-agents', file), /kairo team route --host codex --role ROLE --json/, `${file}: points at the same route command`);
});

test('the checks reject a wrapper that gains a fixed model or a fallback path', { skip: process.env.STATIC_PIN_DIR ? 'runs only against the proposed tree' : false }, async t => {
  const { mkdtempSync, mkdirSync, cpSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { spawnSync } = await import('node:child_process');
  const mutations = [
    ['a fixed --model literal', text => text.replace('--model "$model"', '--model fixed-model')],
    ['a -m flag around the selector', text => `${text}\n   codex exec -m fixed-model -s read-only "x"\n`],
    ['a shell fallback after the launch', text => text.replace('< "$task_file"\n', '< "$task_file" || kairo team exec --provider codex --model "$model" --role Builder < "$task_file"\n')],
    ['a fallback line', text => `${text}\nfallback: team-builder\n`]
  ];
  for (const [label, mutate] of mutations) {
    const dir = mkdtempSync(join(tmpdir(), 'static-pin-mutation-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(dir, 'claude-agents'));
    cpSync(join(root, 'codex-agents'), join(dir, 'codex-agents'), { recursive: true });
    for (const file of claudeFiles) writeFileSync(join(dir, 'claude-agents', file), file === 'team-builder-codex.md' ? mutate(read('claude-agents', file)) : read('claude-agents', file));
    const child = spawnSync(process.execPath, ['--test', fileURLToPath(import.meta.url)], { env: { ...process.env, NODE_TEST_CONTEXT: undefined, STATIC_PIN_DIR: dir }, encoding: 'utf8' });
    assert.notEqual(child.status, 0, `${label} must fail the checks: ${child.error ?? ''} ${String(child.stdout).slice(-300)}`);
  }
});
