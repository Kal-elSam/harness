import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, symlink, lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import * as claude from '../src/global/hosts/claude-code.js';
import { getHost, planRoleFiles, applyRoleFiles, retireRoleFiles, runTeamRolesCli } from '../src/global/hosts/index.js';

async function fixture(t, commands = []) {
  const root = await mkdtemp(join(tmpdir(), 'hosts-wrappers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  const projectRoot = join(root, 'project');
  const homeDir = join(root, 'home');
  for (const dir of [bin, projectRoot, homeDir]) await mkdir(dir);
  for (const command of commands) await writeFile(join(bin, command), '#!/bin/sh\nexit 99\n', { mode: 0o755 });
  return { projectRoot, homeDir, env: { PATH: bin }, catalog: { registry: {} }, host: 'claude-code' };
}

test('Claude wrappers render fixed provider execution with managed ownership', () => {
  assert.equal(typeof claude.renderWrapperAgent, 'function');
  for (const provider of ['codex', 'opencode', 'opencode-go', 'opencode-zen', 'cursor', 'gemini']) {
    const rendered = claude.renderWrapperAgent(provider);
    assert.equal(rendered.path, `.claude/agents/kairo-${provider}.md`);
    assert.match(rendered.content, new RegExp(`^---\\nname: kairo-${provider}\\ndescription: .*${provider} models through Kairo.*\\nmodel: haiku\\ntools: Bash\\n---\\n`));
    assert.match(rendered.content, new RegExp(`kairo-role: v1 host=claude-code role=kairo-${provider}`));
    assert.match(rendered.content, /kairo-model:/);
    assert.ok(rendered.content.includes(`kairo team exec --provider ${provider} --model "$model"`));
    assert.match(rendered.content, /stdin/);
    assert.match(rendered.content, /remaining task bytes unchanged/);
    assert.match(rendered.content, /kairo team route/);
    assert.match(rendered.content, /same provider/);
    assert.match(rendered.content, /return its output unchanged/i);
    assert.equal(getHost('claude-code').renderWrapperAgent(provider).content, rendered.content);
  }
  // L1: kairo-claude (the contained Claude transport) renders through the same function and runs `kairo team exec --provider claude`; since L2 U4 a sync
  // installs it too, but only when a Claude CLI is on PATH (see redirect-wrapper-exec.test.js and l2-u4-claude-transport.test.js).
  const contained = claude.renderWrapperAgent('claude');
  assert.equal(contained.path, '.claude/agents/kairo-claude.md');
  assert.match(contained.content, /^name: kairo-claude$/m);
  assert.ok(contained.content.includes('kairo team exec --provider claude --model "$model"'));
  assert.equal(getHost('claude-code').renderWrapperAgent('claude').content, contained.content);
  assert.throws(() => claude.renderWrapperAgent('codex; touch bad'), /Unsupported wrapper provider/);
});

test('sync previews only installed executable wrappers and points foreign picks at them', async t => {
  const f = await fixture(t, ['codex', 'cursor-agent', 'gemini']);
  await writeFile(join(f.env.PATH, 'opencode'), 'not executable\n', { mode: 0o644 });
  const catalog = { registry: { review: { description: 'Review a change.' } } };
  const picks = { review: { adapterId: 'codex', model: 'gpt-routed', source: 'route' } };
  const plan = await planRoleFiles({ ...f, catalog, picks });
  assert.deepEqual(plan.roles.filter(r => r.source === 'wrapper').map(r => r.role), ['kairo-codex', 'kairo-cursor', 'kairo-gemini']);
  const foreign = plan.roles.find(r => r.role === 'review');
  assert.equal(foreign.action, 'needs-wrapper');
  assert.equal(foreign.wrapperAgent, 'kairo-codex');
  assert.equal(foreign.path, join(f.projectRoot, '.claude/agents/kairo-codex.md'));
  assert.equal(foreign.model, 'gpt-routed');
  assert.deepEqual(await readdir(f.projectRoot), []);
  assert.equal((await applyRoleFiles({ ...f, catalog, picks })).applied, false);
  assert.deepEqual(await readdir(f.projectRoot), []);
  assert.equal((await planRoleFiles({ ...f, env: {} })).roles.length, 0);
  assert.equal((await planRoleFiles({ ...f, host: 'codex' })).roles.length, 0);
});

test('wrapper updates back up owned files while foreign files and symlinks stay untouched', async t => {
  const f = await fixture(t, ['codex', 'opencode', 'gemini']);
  const dir = join(f.projectRoot, '.claude/agents');
  await mkdir(dir, { recursive: true });
  const codexPath = join(dir, 'kairo-codex.md');
  const old = '<!-- kairo-role: v1 host=claude-code role=kairo-codex -->\nold wrapper\n';
  await writeFile(codexPath, old);
  await writeFile(join(dir, 'kairo-opencode.md'), 'user agent\n');
  const target = join(f.projectRoot, 'target.md');
  await writeFile(target, 'target\n');
  await symlink(target, join(dir, 'kairo-gemini.md'));
  const done = await applyRoleFiles({ ...f, yes: true, now: () => 42 });
  const codex = done.roles.find(r => r.role === 'kairo-codex');
  assert.equal(codex.action, 'update');
  assert.equal(await readFile(codex.backupPath, 'utf8'), old);
  assert.equal(await readFile(codexPath, 'utf8'), claude.renderWrapperAgent('codex').content);
  assert.deepEqual(done.roles.filter(r => ['kairo-opencode', 'kairo-gemini'].includes(r.role)).map(r => r.action), ['skip-foreign', 'skip-foreign']);
  assert.equal(await readFile(join(dir, 'kairo-opencode.md'), 'utf8'), 'user agent\n');
  assert.equal((await lstat(join(dir, 'kairo-gemini.md'))).isSymbolicLink(), true);
  assert.equal(await readFile(target, 'utf8'), 'target\n');
  assert.equal((await applyRoleFiles({ ...f, yes: true })).applied, false);
  assert.equal((await retireRoleFiles({ ...f })).applied, false);
  await retireRoleFiles({ ...f, yes: true });
  assert.equal(await readFile(join(dir, 'kairo-opencode.md'), 'utf8'), 'user agent\n');
  assert.equal((await lstat(join(dir, 'kairo-gemini.md'))).isSymbolicLink(), true);
});

test('roles sync passes injected PATH to wrapper discovery without launching provider CLIs', async t => {
  const f = await fixture(t, ['codex']);
  const deps = { homeDir: f.homeDir, env: f.env, resolveRoot: async () => f.projectRoot,
    readRoute: async () => ({ decision: 'ROUTED', provider: 'claude', model: { modelId: 'sonnet' } }), log: () => {} };
  const preview = await runTeamRolesCli({ rolesAction: 'sync', roleHost: 'claude-code' }, deps);
  assert.equal(preview.hosts[0].roles.find(r => r.role === 'kairo-codex')?.action, 'create');
  assert.deepEqual(await readdir(f.projectRoot), []);
  const applied = await runTeamRolesCli({ rolesAction: 'sync', roleHost: 'claude-code', yes: true }, deps);
  assert.equal(applied.hosts[0].roles.find(r => r.role === 'kairo-codex')?.action, 'create');
  assert.equal(await readFile(join(f.projectRoot, '.claude/agents/kairo-codex.md'), 'utf8'), claude.renderWrapperAgent('codex').content);
});


test('Cursor wrapper discovery rejects unrelated agent executable', async t => {
  const f = await fixture(t, ['agent']);
  assert.deepEqual((await planRoleFiles(f)).roles, []);
});

test('OpenCode subscription routes have wrappers preserving routing identity', async t => {
  const f = await fixture(t, ['opencode']);
  const picks = { review: { adapterId: 'opencode-go', model: 'opencode-go/model', source: 'route' } };
  const plan = await planRoleFiles({ ...f, picks, catalog: { registry: { review: {} } } });
  const target = plan.roles.find(r => r.role === 'review');
  assert.equal(target.wrapperAgent, 'kairo-opencode-go');
  const wrapper = plan.roles.find(r => r.role === target.wrapperAgent);
  assert.equal(wrapper.action, 'create');
  assert.match(wrapper.content, /kairo team exec --provider opencode-go --model "\$model"/);
});

test('wrapper launch uses fixed provider with routed model and optional effort without delegated defaults', () => {
  const content = claude.renderWrapperAgent('codex').content;
  assert.match(content, /route\.provider/);
  assert.match(content, /route\.effort/);
  assert.match(content, /kairo-effort:/);
  assert.match(content, /--provider codex --model "\$model"/);
  assert.match(content, /\$\{effort:\+--effort "\$effort"\}/);
  assert.doesNotMatch(content, /model_reasoning_effort\s*=|--effort (?:low|medium|high)|--model gpt-/);
  assert.match(content, /model: haiku/); // This is the transport runner, not the delegated model.
});


test('generated wrapper shell preserves stdin, exact route arguments and omitted-effort behavior', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kairo-u6-wrapper-'));
  console.log(`U6 scratch: ${root}`);
  const bin = join(root, 'bin');
  await mkdir(bin);
  const argfile = join(root, 'args');
  const taskFile = join(root, 'task');
  const task = 'Keep $HOME, `code`, <tag>, and trailing spaces.  \n';
  await writeFile(taskFile, task);
  await writeFile(join(bin, 'kairo'), `#!/bin/sh\nprintf '%s\\n' "$@" > "$ARGFILE"\ncat\n`, { mode: 0o755 });
  const [launchBlock, pollBlock] = [...claude.renderWrapperAgent('codex').content.matchAll(/```sh\n([\s\S]*?)```/g)].map(match => match[1]);
  const digest = 'b'.repeat(64);
  for (const effort of ['', 'high']) {
    await rm(argfile, { force: true });
    const launched = spawnSync('sh', ['-c', launchBlock], { encoding: 'utf8', env: {
      ...process.env, PATH: `${bin}:/usr/bin:/bin`, ARGFILE: argfile, task_file: taskFile, sha: digest,
      provider: 'codex', model: 'routed-model', effort, role: 'Builder',
    } });
    assert.equal(launched.status, 0, launched.stderr);
    const out = /^kairo-running: out=(.+)$/m.exec(launched.stdout)?.[1];
    assert.ok(out, launched.stdout);
    // The poll block alone returns the answer and never runs team exec again: its PATH has no `kairo` at all.
    const result = spawnSync('sh', ['-c', pollBlock], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', out } });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, task);
    assert.deepEqual((await readFile(argfile, 'utf8')).trim().split('\n'),
      ['team', 'exec', '--provider', 'codex', '--model', 'routed-model', '--no-record', ...(effort ? ['--effort', effort] : []), '--role', 'Builder', '--task-sha256', digest]);
  }
});

test('a prompt with no hand-over is refused with the activation command and runs nothing; exactly one hand-over value is an error', () => {
  const content = claude.renderWrapperAgent('codex').content;
  assert.match(content, /If exactly one of them is present, stop with an error\./);
  assert.match(content, /If neither is present, run nothing and reply with exactly this one line: `Refused: the governed bridge needs the admission contract; run kairo team admission activate --hook-protocol kairo\.launch-directive\/v1`/);
  const [launchBlock] = [...content.matchAll(/```sh\n([\s\S]*?)```/g)].map(match => match[1]);
  assert.match(launchBlock, /: "\$\{task_file:\?Missing hand-over path\}" "\$\{sha:\?Missing hand-over digest\}"/);
  assert.doesNotMatch(content, /\$\{sha:\+|mktemp\)`|here-document/);
});
