// MA24: preview of changes and protection of existing configuration.
// Every test uses a temporary home, stubbed executables or an injected runner, and no real credential.
// Tests that apply something compare the predicted list with the real difference of a full tree hash.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync } from 'node:fs';
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile, lstat, readlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createFakeRunner } from './helpers/fake-connection-runner.js';
import { createProviderConnections } from '../src/global/provider-connections/service.js';
import { runGlobalSetup } from '../src/global/global-cli.js';
import { runSetupBootstrap } from '../src/global/team/setup-bootstrap.js';
import { buildSetupChangePreview, changeSummary, formatChangePreview, matchesPredicted } from '../src/global/team/setup-change-preview.js';
import { writeProjectStrategy } from '../src/global/team/project-strategy-store.js';
import { resolveProjectRoot } from '../src/global/architect/architect-store.js';
import { applyClaudeKit } from '../src/global/hosts/claude-kit.js';
import { listHosts } from '../src/global/hosts/registry.js';
import { HOST_ADAPTER } from '../src/global/team/setup-detect.js';
import { aaKeyPaths } from '../src/global/observability/artificial-analysis-key.js';

const repo = resolve(import.meta.dirname, '..');
const bin = join(repo, 'bin/kairo.js');
const manifest = JSON.parse(await readFile(join(repo, 'package.json'), 'utf8'));
const KEY = 'aa_test_0123456789abcdef';
const POSIX = process.platform !== 'win32';
const skipWindows = POSIX ? false : 'symbolic links and mode bits are not portable on Windows';
const scratch = [];
const base = await realpath(await mkdtemp(join(tmpdir(), 'kairo-preview-')));
scratch.push(base);

// No ambient binaries, credentials or network for any test in this file.
const stubBin = join(base, 'bin');
await mkdir(stubBin, { recursive: true });
const git = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim();
await writeFile(join(stubBin, 'git'), `#!/bin/sh\nexec '${git}' "$@"\n`);
await chmod(join(stubBin, 'git'), 0o755);
process.env.PATH = stubBin;
for (const name of ['ARTIFICIAL_ANALYSIS_API_KEY', 'OPENROUTER_API_KEY', 'OPENCODE_API_KEY', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'CURSOR_API_KEY']) delete process.env[name];
globalThis.fetch = async () => { throw new Error('network blocked'); };
test.after(() => Promise.all(scratch.map(dir => rm(dir, { recursive: true, force: true }))));

// ------------------------------------------------------------------ helpers

/** Signature of every path under the roots, links not followed: nothing is excluded. */
async function tree(roots) {
  const out = new Map();
  const walk = async dir => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const info = await lstat(path);
      const mode = POSIX ? `:${(info.mode & 0o777).toString(8)}` : '';
      if (info.isSymbolicLink()) out.set(path, `l:${await readlink(path)}`);
      else if (info.isDirectory()) { out.set(path, `d${mode}`); await walk(path); }
      else out.set(path, `f:${createHash('sha256').update(await readFile(path)).digest('hex')}${mode}`);
    }
  };
  for (const root of roots) { out.set(root, `d${POSIX ? `:${((await lstat(root)).mode & 0o777).toString(8)}` : ''}`); await walk(root); }
  return out;
}
const treeHash = async roots => createHash('sha256').update(JSON.stringify([...(await tree(roots))].sort())).digest('hex');

async function world({ claude = false, codex = false, opencode = false, git: repoDir = true, alias = null } = {}) {
  // alias 'link': the home is reached through a directory that is a link to its real parent.
  // alias 'tmp': the world lives under the platform temp path exactly as the system spells it (a link on some systems).
  let dir;
  if (alias === 'tmp') { dir = await mkdtemp(join(tmpdir(), 'kairo-alias-')); scratch.push(dir); } else dir = await realpath(await mkdtemp(join(base, 'w-')));
  let home = join(dir, 'home');
  if (alias === 'link') { const via = join(dir, '..', `alias-${Date.now()}-${Math.random().toString(36).slice(2)}`); await symlink(dir, via); scratch.push(via); home = join(via, 'home'); }
  const project = join(dir, 'project');
  const extra = join(dir, 'dotfiles');
  for (const path of [home, project, extra]) await mkdir(path, { recursive: true });
  if (claude) await mkdir(join(home, '.claude'), { recursive: true });
  if (codex) await mkdir(join(home, '.codex'), { recursive: true });
  if (opencode) await mkdir(join(home, '.config/opencode'), { recursive: true });
  if (repoDir) assert.equal(spawnSync('git', ['init', '-q', project]).status, 0);
  process.env.HARNESS_HOME = home;
  process.env.HOME = home;
  return { dir, home, project, extra, roots: [home, project, extra] };
}
const put = async (path, text) => { await mkdir(dirname(path), { recursive: true }); await writeFile(path, text); };

const ALL_FOUND = {
  'claude --version': { stdout: '2.1.0 (Claude Code)' },
  'claude auth status --json': { stdout: JSON.stringify({ loggedIn: true, email: 'dev@example.test' }) },
  'codex --version': { stdout: 'codex-cli 0.5.0' },
  'codex login status': { stdout: 'Logged in using ChatGPT' }
};
function detectDeps() {
  const runner = createFakeRunner(ALL_FOUND);
  return { findExecutable: name => (['claude', 'codex'].includes(name) ? `/stub/bin/${name}` : null),
    createConnections: options => createProviderConnections({ ...options, runner, statusTimeoutMs: 50 }) };
}
function captureConsole() {
  const lines = [], errors = [];
  const log = console.log, error = console.error;
  console.log = (...args) => lines.push(args.join(' '));
  console.error = (...args) => errors.push(args.join(' '));
  return { lines, errors, restore: () => { console.log = log; console.error = error; } };
}
const baseOptions = (w, extra = {}) => ({
  cwd: w.project, adapters: null, components: null, noDefaultComponents: false, dryRun: false, yes: false, confirm: false,
  preflight: true, preflightExplicit: false, yesExplicit: false, confirmExplicit: false, json: false, interactive: true,
  simple: false, analyst: null, ...extra
});

/**
 * Drives the guided flow in-process. `script` entries answer the prompts in order; a function entry
 * throws or returns. After the script the key question gets 'n' and the confirmation `confirmAnswer`.
 */
async function guided(w, { answers = [], kit = false, kitFails = false, options = {}, confirmAnswer = 'y', readKey, inject } = {}) {
  const asked = [];
  const askedAt = [];
  const queue = [...answers];
  const createPrompt = () => {
    const prompt = async question => {
      asked.push(question);
      askedAt.push(capture.lines.length);
      if (queue.length) {
        const next = queue.shift();
        if (typeof next === 'function') return next(question);
        return next;
      }
      return /Apply these changes/.test(question) ? confirmAnswer : 'n';
    };
    prompt.close = async () => {};
    return prompt;
  };
  const shouldRunClaudeSetup = opts => !(Array.isArray(opts.adapters) && !opts.adapters.includes('claude')) && existsSync(join(w.home, '.claude'));
  const capture = captureConsole();
  process.exitCode = 0;
  try {
    await runSetupBootstrap(baseOptions(w, options), {
      setupHarness: opts => runGlobalSetup(opts, manifest, repo),
      shouldRunClaudeSetup,
      setupClaudeKit: kit ? async opts => { if (shouldRunClaudeSetup(opts)) { await applyClaudeKit({ homeDir: w.home, yes: true }); await inject?.(); if (kitFails) throw new Error('simulated kit failure'); } } : async () => {},
      packageRoot: repo, manifest, createPrompt,
      readKey: readKey ?? (async () => { throw new Error('must not read a key'); }),
      fetchImpl: async () => { throw new Error('network must not be called'); },
      env: { PATH: stubBin }, detect: detectDeps()
    });
  } finally { capture.restore(); }
  const exitCode = process.exitCode ?? 0;
  process.exitCode = 0;
  return { text: capture.lines.join('\n'), lines: capture.lines, errors: capture.errors.join('\n'), asked, askedAt, exitCode };
}

const hostIdsFor = (w, agents) => {
  const env = { PATH: stubBin };
  return listHosts().filter(host => host.detect({ homeDir: w.home, projectRoot: w.project, env }).installed)
    .filter(host => agents.includes(HOST_ADAPTER[host.id])).map(host => host.id);
};

/** The preview the guided flow builds for a selection, from the same inputs the flow uses. */
async function previewFor(w, agents, { kit = false, approved = false, analyst = null, keyPending = false, filterHosts = true } = {}) {
  const projectRoot = await resolveProjectRoot(w.project).catch(() => null);
  const hostIds = hostIdsFor(w, agents);
  return buildSetupChangePreview({
    homeDir: w.home, projectRoot, packageRoot: repo, packageName: manifest.name, agents, workspaceRoot: projectRoot ?? w.project,
    claudeEligible: kit && agents.includes('claude') && existsSync(join(w.home, '.claude')), hostIds,
    hostAdapters: filterHosts ? hostIds.map(id => HOST_ADAPTER[id]) : null, approved, analyst, keyPending, env: { PATH: stubBin }
  });
}

/** Compares the predicted list with the real tree difference. Returns the list of disagreements (empty when they agree). */
function agreement(preview, before, after) {
  const problems = [];
  const changed = [];
  for (const path of new Set([...before.keys(), ...after.keys()])) {
    if (before.get(path) !== after.get(path)) changed.push({ path, created: !before.has(path), removed: !after.has(path) });
  }
  const writes = preview.entries.filter(entry => entry.action !== 'keep');
  const covers = (entry, path) => matchesPredicted(entry.path, path) || (entry.linkTarget && matchesPredicted(entry.linkTarget, path));
  for (const change of changed) {
    if (change.removed) { problems.push(`removed: ${change.path}`); continue; }
    const owner = writes.find(entry => covers(entry, change.path));
    if (!owner) { problems.push(`unannounced change: ${change.path}`); continue; }
    if (change.created && owner.action !== 'create') problems.push(`created but announced as ${owner.action}: ${change.path}`);
    if (!change.created && owner.action === 'create' && !isPattern(owner.path)) problems.push(`existed but announced as create: ${change.path}`);
  }
  for (const entry of writes) {
    if (!changed.some(change => covers(entry, change.path))) problems.push(`announced ${entry.action} but unchanged: ${entry.path}`);
  }
  for (const entry of preview.entries.filter(item => item.action === 'keep')) {
    if (changed.some(change => change.path === entry.path)) problems.push(`announced keep but changed: ${entry.path}`);
  }
  return problems;
}
const isPattern = path => path.includes('<timestamp>');
const find = (preview, path) => preview.entries.find(entry => entry.path === path);
const actionsOf = (preview, action) => preview.entries.filter(entry => entry.kind === 'file' && entry.action === action);
const section = (text, from, to) => text.slice(text.indexOf(from), to ? text.indexOf(to) : undefined);

/** Backup files that really exist for an announced entry (harness snapshot, or the copy next to the file). */
async function realBackups(w, preview, entry) {
  const found = [];
  for (const backup of preview.entries.filter(item => item.kind === 'backup' && item.for === entry.path)) {
    const dir = dirname(backup.path);
    const scan = isPattern(dir) ? dirname(dir) : dir;
    if (!existsSync(scan)) continue;
    for (const name of await readdir(scan, { recursive: true })) {
      const candidate = join(scan, name);
      if (matchesPredicted(backup.path, candidate) && lstatSync(candidate).isFile()) found.push(candidate);
    }
  }
  return found;
}

const FOREIGN_HOOKS = JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'echo other-tool-hook', timeout: 5 }] }] } }, null, 2) + '\n';

// ------------------------------------------------------------------ rule 1: the list

test('C1 the list covers home and project with an action, an owner and a backup per file, and never shows a key value', async () => {
  const w = await world({ claude: true, codex: true });
  await put(join(w.home, '.codex/AGENTS.md'), '# my own rules\n');
  const preview = await previewFor(w, ['claude', 'codex'], { kit: true, keyPending: true });
  const agents = find(preview, join(w.home, '.codex/AGENTS.md'));
  assert.equal(agents.action, 'modify');
  assert.equal(agents.owner, 'user');
  assert.equal(agents.backup.where, 'harness-backups');
  assert.equal(find(preview, join(w.home, '.claude/CLAUDE.md')).action, 'create');
  assert.equal(find(preview, join(w.home, '.claude/agents/kairo-builder.md')).action, 'create');
  assert.equal(find(preview, join(w.home, '.harness/state.json')).action, 'create');
  assert.equal(find(preview, aaKeyPaths(w.home).file).action, 'create');
  assert.ok(preview.entries.some(entry => entry.step === 'SDD skills' && entry.action === 'create'));
  assert.ok(preview.entries.some(entry => entry.path === join(w.home, '.codex/hooks.json') && entry.action === 'create'));
  for (const entry of preview.entries) {
    assert.ok(['create', 'modify', 'replace', 'keep'].includes(entry.action), entry.path);
    assert.ok(['kairo', 'user', 'foreign'].includes(entry.owner), entry.path);
  }
  const text = formatChangePreview(preview, { full: true }).join('\n');
  assert.ok(!text.includes(KEY));
  assert.match(text, /secrets\/[^\n]*\(Kairo managed; private file \(mode 600\); only its path is shown, never the key\)/);
  // A project step that needs the analysis cannot be listed in advance and is labeled, not guessed.
  const team = await previewFor(w, ['codex'], { analyst: 'some-model' });
  assert.ok(team.unknown.some(item => /roles\.json/.test(item.text)));
  assert.match(formatChangePreview(team).join('\n'), /Will be written by this step, details not available in advance:/);
});

test('C2 an edited Kairo component copy is announced as replaced without a backup, and a drifted SDD skill as replaced with its receipt backup', async () => {
  const w = await world({ codex: true });
  const first = await guided(w, { answers: ['codex'] });
  assert.equal(first.exitCode, 0, first.errors + first.text);
  const asset = join(w.home, '.harness/components/orchestrator/orchestrator.md');
  await writeFile(asset, 'my edits to the Kairo copy\n');
  // An older Kairo skill: the tracked hash in the state is the hash of what is on disk, so the file counts as Kairo's.
  const skill = join(w.home, '.agents/skills/sdd-init/SKILL.md');
  await writeFile(skill, 'older Kairo skill\n');
  const statePath = join(w.home, '.harness/state.json');
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  const tracked = state.sdd.files.find(file => file.destinationPath === skill);
  tracked.hash = createHash('sha256').update('older Kairo skill\n').digest('hex');
  await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`);
  const preview = await previewFor(w, ['codex']);
  assert.equal(find(preview, asset).action, 'replace');
  assert.match(find(preview, asset).note, /no backup is taken/);
  assert.equal(find(preview, asset).backup, null);
  assert.equal(find(preview, skill).action, 'replace');
  assert.equal(find(preview, skill).backup.where, 'sdd-receipt');
  const before = await tree(w.roots);
  const run = await guided(w, { answers: ['codex'] });
  assert.equal(run.exitCode, 0, run.errors + run.text);
  assert.deepEqual(agreement(preview, before, await tree(w.roots)), []);
  assert.doesNotMatch(await readFile(asset, 'utf8'), /my edits/);
  assert.match(await readFile(skill, 'utf8'), /sdd-init/);
  const saved = await realBackups(w, preview, find(preview, skill));
  assert.equal(saved.length, 1);
  assert.equal(await readFile(saved[0], 'utf8'), 'older Kairo skill\n');
  assert.match(run.asked.at(-1), /^Apply these changes/);
});

// ------------------------------------------------------------------ rule 2: the Review

test('R1 the Review shows will create, will modify, will replace and kept with counts and short paths before the confirmation', async () => {
  const w = await world({ claude: true, codex: true });
  await put(join(w.home, '.codex/AGENTS.md'), '# my own rules\n');
  const run = await guided(w, { answers: ['claude,codex'], kit: true, confirmAnswer: 'n' });
  assert.equal(run.exitCode, 0, run.errors + run.text);
  const review = section(run.text, 'Step 3 of 4', 'Setup cancelled');
  for (const pattern of [/Will create: \d+ file\(s\), \d+ directories/, /Will modify \(Kairo changes only its own managed part[^\n]*\): 1 file\(s\)/, /Will replace[^\n]*: none/, /Kept as it is: none/]) assert.match(review, pattern);
  assert.match(review, /~\/\.codex\/AGENTS\.md {2}\(yours, with a Kairo managed part;/);
  assert.match(review, /backup at: ~\/\.harness\/backups\/<timestamp>\/\.codex__AGENTS\.md/);
  assert.ok(review.indexOf('Will create') < review.indexOf('Will modify') && review.indexOf('Will modify') < review.indexOf('Will replace') && review.indexOf('Will replace') < review.indexOf('Kept as it is'));
  const printedBeforeAsking = run.lines.slice(0, run.askedAt.at(-1)).join('\n');
  assert.match(printedBeforeAsking, /Will create:[\s\S]*Will modify[\s\S]*Will replace[\s\S]*Kept as it is/, 'the whole list was printed before the confirmation was asked');
  assert.doesNotMatch(review, new RegExp(w.home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'paths are shortened');
  assert.match(run.asked.at(-1), /^Apply these changes\? \[y\/N\]/);
});

test('R2 anything under will replace is named in the confirmation text, which still needs an explicit yes', async () => {
  const w = await world({ claude: true });
  const first = await guided(w, { answers: ['claude'], kit: true });
  assert.equal(first.exitCode, 0, first.errors + first.text);
  // An older Kairo-owned agent file: it carries the Kairo marker but differs from the shipped copy.
  const stale = join(w.home, '.claude/agents/kairo-builder.md');
  await writeFile(stale, (await readFile(stale, 'utf8')).replace('Implement exactly', 'Implement roughly'));
  const preview = await previewFor(w, ['claude'], { kit: true });
  assert.equal(find(preview, stale).action, 'replace');
  assert.equal(find(preview, stale).backup.where, 'beside');
  const before = await treeHash(w.roots);
  const declined = await guided(w, { answers: ['claude'], kit: true, confirmAnswer: '' });
  assert.match(declined.asked.at(-1), /^Apply these changes, including replacing 1 existing file\(s\) listed under "Will replace"\? \[y\/N\]/);
  assert.match(section(declined.text, 'Will replace', 'Backups'), /~\/\.claude\/agents\/kairo-builder\.md[^\n]*backup next to it: ~\/\.claude\/agents\/kairo-builder\.md\.kairo-backup\.<timestamp>/);
  assert.equal(await treeHash(w.roots), before, 'Enter applies nothing');
  const treeBefore = await tree(w.roots);
  const accepted = await guided(w, { answers: ['claude'], kit: true });
  assert.equal(accepted.exitCode, 0, accepted.errors + accepted.text);
  assert.deepEqual(agreement(preview, treeBefore, await tree(w.roots)), [], 'the predicted list and the real tree difference agree');
  assert.match(await readFile(stale, 'utf8'), /Implement exactly/);
  assert.equal((await realBackups(w, preview, find(preview, stale))).length, 1);
});

test('R3 long lists are summarized per directory and the full list is one flag away', async () => {
  const w = await world({ claude: true, codex: true });
  const run = await guided(w, { answers: ['claude,codex'], kit: true, confirmAnswer: 'n' });
  const short = section(run.text, 'Step 3 of 4', 'Setup cancelled');
  assert.match(short, /Will create: \d+ file\(s\)[^\n]*\n {4}~\/\.claude\/ {2}\d+ item\(s\)/);
  assert.match(short, /Long lists are summarized per directory \(the full list: kairo setup --dry-run --verbose\)/);
  assert.doesNotMatch(short, /sdd-apply\/SKILL\.md/);
  const full = await guided(w, { answers: ['claude,codex'], kit: true, confirmAnswer: 'n', options: { verbose: true } });
  const long = section(full.text, 'Step 3 of 4', 'Setup cancelled');
  assert.match(long, /~\/\.claude\/skills\/sdd-apply\/SKILL\.md/);
  assert.doesNotMatch(long, /Long lists are summarized/);
  assert.ok(long.split('\n').length > short.split('\n').length);
});

// ------------------------------------------------------------------ rule 3: foreign configuration

async function applyAndCompare(w, agents, opts = {}) {
  const preview = await previewFor(w, agents, opts);
  const before = await tree(w.roots);
  const run = await guided(w, { answers: [agents.join(',')], ...opts });
  const after = await tree(w.roots);
  assert.equal(run.exitCode, 0, run.errors + run.text);
  assert.deepEqual(agreement(preview, before, after), [], 'the predicted list and the real tree difference agree');
  return { preview, run, before, after };
}

test('F1 a host instruction file with your content and no Kairo block is modified in its managed part, your bytes are kept and the backup is the announced one', async () => {
  const w = await world({ codex: true });
  const original = '# my own rules\n\nAlways answer in Spanish.\n';
  const path = join(w.home, '.codex/AGENTS.md');
  await put(path, original);
  const { preview } = await applyAndCompare(w, ['codex']);
  assert.equal(find(preview, path).action, 'modify');
  assert.equal(find(preview, path).owner, 'user');
  const now = await readFile(path, 'utf8');
  assert.ok(now.startsWith(original.trimEnd()), 'your content is first and unchanged');
  assert.match(now, /<!-- harness:managed:start -->/);
  const backups = await realBackups(w, preview, find(preview, path));
  assert.equal(backups.length, 1);
  assert.equal(await readFile(backups[0], 'utf8'), original);
});

test('F2 your content around an existing Kairo block from a previous install is kept while the stale block is replaced', async () => {
  const w = await world({ codex: true });
  const first = await guided(w, { answers: ['codex'] });
  assert.equal(first.exitCode, 0, first.errors + first.text);
  const path = join(w.home, '.codex/AGENTS.md');
  const installed = await readFile(path, 'utf8');
  const stale = `# above the block\n\n${installed.replace(/(<!-- harness:managed:start -->\n)/, '$1OLD KAIRO TEXT\n')}\n# below the block\nkeep me\n`;
  await writeFile(path, stale);
  const { preview } = await applyAndCompare(w, ['codex']);
  assert.equal(find(preview, path).action, 'modify');
  const now = await readFile(path, 'utf8');
  assert.ok(now.startsWith('# above the block\n\n'));
  assert.ok(now.endsWith('\n# below the block\nkeep me\n'));
  assert.doesNotMatch(now, /OLD KAIRO TEXT/);
  const backups = await realBackups(w, preview, find(preview, path));
  assert.equal(await readFile(backups[0], 'utf8'), stale);
});

test('F3 settings and MCP configuration of other tools is not touched and the shared hook file keeps every foreign hook', async () => {
  const w = await world({ claude: true, codex: true, opencode: true });
  const foreign = {
    '.codex/config.toml': '[mcp_servers.memory-like]\ncommand = "memory-server"\n',
    '.claude/settings.json': JSON.stringify({ mcpServers: { 'index-like': { command: 'index-server' } } }, null, 2),
    '.config/opencode/opencode.json': JSON.stringify({ plugin: ['some-other-plugin'] }, null, 2),
    '.claude/.mcp.json': JSON.stringify({ mcpServers: { 'plugin-like': { command: 'plugin-server' } } }, null, 2)
  };
  for (const [name, text] of Object.entries(foreign)) await put(join(w.home, name), text);
  await put(join(w.home, '.codex/hooks.json'), FOREIGN_HOOKS);
  const { preview } = await applyAndCompare(w, ['claude', 'codex', 'opencode'], { kit: true });
  for (const [name, text] of Object.entries(foreign)) {
    assert.equal(await readFile(join(w.home, name), 'utf8'), text, `${name} stays byte for byte`);
    assert.equal(find(preview, join(w.home, name)), undefined, `${name} is not on the list`);
  }
  const hooks = join(w.home, '.codex/hooks.json');
  assert.equal(find(preview, hooks).action, 'modify');
  assert.equal(find(preview, hooks).owner, 'user');
  const doc = JSON.parse(await readFile(hooks, 'utf8'));
  assert.ok(doc.hooks.UserPromptSubmit.some(group => group.hooks[0].command === 'echo other-tool-hook'), 'the foreign hook is still registered');
  assert.ok(doc.hooks.UserPromptSubmit.length >= 2, 'the Kairo hook was added next to it');
  const backups = await realBackups(w, preview, find(preview, hooks));
  assert.equal(await readFile(backups[0], 'utf8'), FOREIGN_HOOKS);
});

test('F4 agent and skill directories with files of another tool keep every one of them and say how many are kept', async () => {
  const w = await world({ claude: true, codex: true });
  const theirs = {
    '.claude/agents/other-tool-agent.md': '---\nname: other\n---\nTheir agent.\n',
    '.claude/commands/their-command.md': 'Their command.\n',
    '.claude/skills/their-skill/SKILL.md': 'Their skill.\n',
    '.agents/skills/another-skill/SKILL.md': 'Another skill.\n'
  };
  for (const [name, text] of Object.entries(theirs)) await put(join(w.home, name), text);
  const { preview } = await applyAndCompare(w, ['claude', 'codex'], { kit: true });
  for (const [name, text] of Object.entries(theirs)) {
    assert.equal(await readFile(join(w.home, name), 'utf8'), text);
    assert.equal(find(preview, join(w.home, name)), undefined);
  }
  for (const dir of ['.claude/agents', '.claude/commands', '.claude/skills', '.agents/skills']) {
    const entry = find(preview, join(w.home, dir));
    assert.equal(entry?.action, 'keep', dir);
    assert.equal(entry.owner, 'foreign');
    assert.match(entry.note, /^\d+ other item\(s\) of yours or of other tools stay untouched$/);
  }
  assert.match(formatChangePreview(preview).join('\n'), /Not touched: other items in \d+ directories that Kairo also writes to\n(?: {4}~\/[^\n]*\/ {2}\(\d+ other item\(s\) of yours or of other tools stay untouched\)\n?)+/);
});

test('F5 a file Kairo would create that already holds foreign content is kept byte for byte and never listed as replaced', async () => {
  const w = await world({ claude: true, codex: true, opencode: true });
  const foreign = {
    '.claude/agents/kairo-builder.md': '---\nname: kairo-builder\n---\nMy own agent that happens to share the name.\n',
    '.claude/commands/kairo-continue.md': 'My own command.\n',
    '.agents/skills/sdd-init/SKILL.md': 'A skill of another tool at a Kairo path.\n',
    '.config/opencode/plugins/kairo-pacing.js': '// my own plugin\nexport default {};\n'
  };
  for (const [name, text] of Object.entries(foreign)) await put(join(w.home, name), text);
  const { preview } = await applyAndCompare(w, ['claude', 'codex', 'opencode'], { kit: true });
  for (const [name, text] of Object.entries(foreign)) {
    const entry = find(preview, join(w.home, name));
    assert.equal(entry.action, 'keep', name);
    assert.equal(entry.owner, 'foreign', name);
    assert.equal(await readFile(join(w.home, name), 'utf8'), text, `${name} stays byte for byte`);
  }
  assert.deepEqual(actionsOf(preview, 'replace').filter(entry => entry.owner === 'foreign'), []);
  assert.equal(preview.entries.filter(entry => entry.kind === 'backup').some(entry => Object.keys(foreign).some(name => entry.for === join(w.home, name))), false, 'nothing foreign needed a backup because nothing foreign changed');
});

test('F6 a symbolic link in place of a managed file is shown with its target; a kit file that is a link is left alone', { skip: skipWindows }, async () => {
  const w = await world({ claude: true, codex: true });
  const original = '# dotfiles repo copy\nMy rules.\n';
  const target = join(w.extra, 'codex-agents.md');
  await put(target, original);
  await symlink(target, join(w.home, '.codex/AGENTS.md'));
  const hooksTarget = join(w.extra, 'hooks-real.json');
  await put(hooksTarget, FOREIGN_HOOKS);
  await symlink(hooksTarget, join(w.home, '.codex/hooks.json'));
  const kitTarget = join(w.extra, 'their-explorer.md');
  await put(kitTarget, 'Their explorer.\n');
  await mkdir(join(w.home, '.claude/agents'), { recursive: true });
  await symlink(kitTarget, join(w.home, '.claude/agents/kairo-explorer.md'));
  const { preview } = await applyAndCompare(w, ['claude', 'codex'], { kit: true });
  const link = find(preview, join(w.home, '.codex/AGENTS.md'));
  assert.equal(link.action, 'modify');
  assert.equal(link.linkTarget, target);
  assert.match(link.note, /symbolic link to [^;]*codex-agents\.md: the target is written through the link/);
  assert.ok((await lstat(join(w.home, '.codex/AGENTS.md'))).isSymbolicLink(), 'the link itself stays a link');
  assert.ok((await readFile(target, 'utf8')).startsWith(original.trimEnd()));
  assert.match(await readFile(target, 'utf8'), /harness:managed:start/);
  assert.equal(await readFile(kitTarget, 'utf8'), 'Their explorer.\n');
  assert.ok((await lstat(join(w.home, '.claude/agents/kairo-explorer.md'))).isSymbolicLink());
  const kept = find(preview, join(w.home, '.claude/agents/kairo-explorer.md'));
  assert.equal(kept.action, 'keep');
  assert.equal(kept.owner, 'foreign');
  assert.match(kept.note, /symbolic link, left untouched/);
  const backups = await realBackups(w, preview, link);
  assert.equal(await readFile(backups[0], 'utf8'), original);
  // The hook file is different: Kairo replaces the link itself by a regular file (merged content, backup taken); the target is not updated.
  const hooks = find(preview, join(w.home, '.codex/hooks.json'));
  assert.equal(hooks.action, 'replace');
  assert.match(hooks.note, /symbolic link to [^;]*hooks-real\.json: the link itself is replaced by a regular file/);
  assert.ok(!(await lstat(join(w.home, '.codex/hooks.json'))).isSymbolicLink());
  assert.equal(await readFile(hooksTarget, 'utf8'), FOREIGN_HOOKS, 'the file the link pointed to is untouched');
  assert.ok(JSON.parse(await readFile(join(w.home, '.codex/hooks.json'), 'utf8')).hooks.UserPromptSubmit.some(group => group.hooks[0].command === 'echo other-tool-hook'));
  assert.equal(await readFile((await realBackups(w, preview, hooks))[0], 'utf8'), FOREIGN_HOOKS);
});

test('F7 a first install on an empty home predicts every file, directory and backup the apply creates', async () => {
  const w = await world({ claude: true, codex: true });
  const { preview } = await applyAndCompare(w, ['claude', 'codex'], { kit: true });
  assert.equal(preview.counts.modify, 0, 'nothing exists yet, so nothing is modified');
  assert.deepEqual(actionsOf(preview, 'replace'), []);
});

// ------------------------------------------------------------------ symbolic links: where a write really lands

const sha = text => createHash('sha256').update(text).digest('hex');
const filesWith = (map, text) => [...map].filter(([, value]) => value.startsWith(`f:${sha(text)}`)).map(([path]) => path);
const cliIn = (w, args) => spawnSync(process.execPath, [bin, ...args], {
  cwd: w.project, env: { HOME: w.home, HARNESS_HOME: w.home, PATH: stubBin, NODE_NO_WARNINGS: '1' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000
});
const shortOf = (w, path) => path.replace(`${w.home}/`, '~/');

test('B1 a component file that is a link to your own file is announced as replaced with its real target and no backup, named in the confirmation and the JSON, and the apply does exactly that', { skip: skipWindows }, async () => {
  const w = await world({ codex: true });
  const first = await guided(w, { answers: ['codex'] });
  assert.equal(first.exitCode, 0, first.errors + first.text);
  const asset = join(w.home, '.harness/components/orchestrator/orchestrator.md');
  const shipped = await readFile(asset, 'utf8');
  const mine = join(w.extra, 'my-own-rules.md');
  const rules = '# my own rules, not a Kairo file\n';
  await put(mine, rules);
  await rm(asset);
  await symlink(mine, asset);
  const preview = await previewFor(w, ['codex']);
  const entry = find(preview, asset);
  assert.equal(entry.action, 'replace');
  assert.equal(entry.owner, 'foreign');
  assert.equal(entry.linkTarget, mine);
  assert.equal(entry.backup, null);
  assert.match(entry.note, new RegExp(`symbolic link[^;]*to ${mine.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.match(entry.note, /the content of [^;]*my-own-rules\.md will be overwritten/);
  assert.match(entry.note, /no backup is taken/);
  assert.equal(preview.counts.replace, 1);
  // The Review names it and the question names it; declining writes nothing.
  const before = await tree(w.roots);
  const declined = await guided(w, { answers: ['codex'], confirmAnswer: 'n' });
  assert.match(declined.text, new RegExp(`Will replace[^\\n]*: 1 file\\(s\\)\\n {4}~/\\.harness/components/orchestrator/orchestrator\\.md {2}\\(not Kairo's;[^\\n]*my-own-rules\\.md will be overwritten[^\\n]*no backup is taken`));
  assert.match(declined.asked.at(-1), /^Apply these changes, including replacing 1 existing file\(s\) listed under "Will replace", 1 of them content of yours or of another tool, or behind a symbolic link \(~\/\.harness\/components\/orchestrator\/orchestrator\.md -> [^)]*my-own-rules\.md\)\? \[y\/N\]/);
  assert.deepEqual(await tree(w.roots), before, 'declining writes nothing');
  // The JSON report carries the entry, the real target and the warning.
  const json = changeSummary(preview).entries.find(item => item.path === '~/.harness/components/orchestrator/orchestrator.md');
  assert.equal(json.action, 'replace');
  assert.equal(json.owner, 'foreign');
  assert.equal(json.linkTarget, mine);
  assert.match(json.warning, /will be overwritten/);
  const cli = cliIn(w, ['setup', '--dry-run', '--json']);
  assert.equal(cli.status, 0, cli.stderr + cli.stdout);
  const printed = JSON.parse(cli.stdout.trim().split('\n').at(-1)).changes.entries.find(item => item.path === '~/.harness/components/orchestrator/orchestrator.md');
  assert.equal(printed.linkTarget, mine);
  assert.match(printed.warning, /no backup is taken/);
  assert.deepEqual(await tree(w.roots), before, 'the previews wrote nothing');
  // Apply with an explicit yes: the target is overwritten through the link, exactly as announced, and no copy of your text exists.
  assert.deepEqual(filesWith(before, rules), [mine]);
  const run = await guided(w, { answers: ['codex'] });
  assert.equal(run.exitCode, 0, run.errors + run.text);
  const after = await tree(w.roots);
  assert.deepEqual(agreement(preview, before, after), []);
  assert.ok((await lstat(asset)).isSymbolicLink(), 'the link stays a link');
  assert.equal(sha(await readFile(mine, 'utf8')), sha(shipped), 'the target now holds the Kairo copy');
  assert.deepEqual(filesWith(after, rules), [], 'as announced, no backup of your text exists');
});

test('B1 a component directory that is a link to your own directory is announced for each file it overwrites, and the apply agrees', { skip: skipWindows }, async () => {
  const w = await world({ codex: true });
  const first = await guided(w, { answers: ['codex'] });
  assert.equal(first.exitCode, 0, first.errors + first.text);
  const dir = join(w.home, '.harness/components/orchestrator');
  const mineDir = join(w.extra, 'my-orchestrator');
  await cp(dir, mineDir, { recursive: true });
  const editedFile = join(mineDir, 'orchestrator.md');
  await writeFile(editedFile, 'my edits inside my own directory\n');
  await rm(dir, { recursive: true });
  await symlink(mineDir, dir);
  const preview = await previewFor(w, ['codex']);
  const entry = find(preview, join(dir, 'orchestrator.md'));
  assert.equal(entry.action, 'replace');
  assert.equal(entry.owner, 'foreign');
  assert.equal(entry.linkTarget, editedFile);
  assert.match(entry.note, /a directory in its path is a symbolic link/);
  assert.match(entry.note, /no backup is taken/);
  const before = await tree(w.roots);
  const run = await guided(w, { answers: ['codex'] });
  assert.equal(run.exitCode, 0, run.errors + run.text);
  assert.deepEqual(agreement(preview, before, await tree(w.roots)), []);
  assert.doesNotMatch(await readFile(editedFile, 'utf8'), /my edits inside/);
});

test('B1 an SDD skill file that is a link is kept by the apply, and the preview says keep', { skip: skipWindows }, async () => {
  const w = await world({ codex: true });
  const first = await guided(w, { answers: ['codex'] });
  assert.equal(first.exitCode, 0, first.errors + first.text);
  const skill = join(w.home, '.agents/skills/sdd-init/SKILL.md');
  const mine = join(w.extra, 'my-skill.md');
  await put(mine, 'My own skill file.\n');
  await rm(skill);
  await symlink(mine, skill);
  const preview = await previewFor(w, ['codex']);
  const entry = find(preview, skill);
  assert.equal(entry.action, 'keep');
  assert.equal(entry.owner, 'foreign');
  const before = await tree(w.roots);
  const run = await guided(w, { answers: ['codex'] });
  assert.equal(run.exitCode, 0, run.errors + run.text);
  assert.deepEqual(agreement(preview, before, await tree(w.roots)), []);
  assert.equal(await readFile(mine, 'utf8'), 'My own skill file.\n', 'the target is untouched, as announced');
  assert.ok((await lstat(skill)).isSymbolicLink());
});

test('B1 a Claude kit file that is a link is kept, and a kit directory that is a link to your own directory is announced as replaced with the real target and a backup beside it', { skip: skipWindows }, async () => {
  const w = await world({ claude: true });
  const first = await guided(w, { answers: ['claude'], kit: true });
  assert.equal(first.exitCode, 0, first.errors + first.text);
  // A file that is a link: kept byte for byte.
  const explorer = join(w.home, '.claude/agents/kairo-explorer.md');
  const theirs = join(w.extra, 'their-explorer.md');
  await put(theirs, 'Their explorer.\n');
  await rm(explorer);
  await symlink(theirs, explorer);
  const filePreview = await previewFor(w, ['claude'], { kit: true });
  assert.equal(find(filePreview, explorer).action, 'keep');
  assert.equal(find(filePreview, explorer).owner, 'foreign');
  const fileBefore = await tree(w.roots);
  assert.equal((await guided(w, { answers: ['claude'], kit: true })).exitCode, 0);
  assert.deepEqual(agreement(filePreview, fileBefore, await tree(w.roots)), []);
  assert.equal(await readFile(theirs, 'utf8'), 'Their explorer.\n');
  await rm(explorer);
  // A directory that is a link: a stale Kairo agent inside it is replaced where the link leads, with the backup beside it there.
  const agents = join(w.home, '.claude/agents');
  const mineDir = join(w.extra, 'my-agents');
  await cp(agents, mineDir, { recursive: true });
  const stale = join(mineDir, 'kairo-builder.md');
  const staleText = (await readFile(stale, 'utf8')).replace('Implement exactly', 'Implement roughly');
  await writeFile(stale, staleText);
  await rm(agents, { recursive: true });
  await symlink(mineDir, agents);
  const preview = await previewFor(w, ['claude'], { kit: true });
  const entry = find(preview, join(agents, 'kairo-builder.md'));
  assert.equal(entry.action, 'replace');
  assert.equal(entry.owner, 'foreign');
  assert.equal(entry.linkTarget, stale);
  assert.match(entry.note, /a directory in its path is a symbolic link/);
  assert.match(entry.note, /the content of [^;]*my-agents\/kairo-builder\.md will be overwritten/);
  assert.match(entry.note, /a backup is taken/);
  const before = await tree(w.roots);
  const run = await guided(w, { answers: ['claude'], kit: true });
  assert.equal(run.exitCode, 0, run.errors + run.text);
  assert.deepEqual(agreement(preview, before, await tree(w.roots)), []);
  assert.match(await readFile(stale, 'utf8'), /Implement exactly/);
  assert.deepEqual(filesWith(await tree(w.roots), staleText).map(path => path.replace(/kairo-backup\.[^/]+$/, 'kairo-backup.STAMP')), [join(mineDir, 'kairo-builder.md.kairo-backup.STAMP')]);
});

test('B1 an OpenCode plugin that is a link is announced as replaced: the link goes, the target stays, a backup is taken', { skip: skipWindows }, async () => {
  const w = await world({ opencode: true });
  const first = await guided(w, { answers: ['opencode'] });
  assert.equal(first.exitCode, 0, first.errors + first.text);
  const plugin = join(w.home, '.config/opencode/plugins/kairo-pacing.js');
  assert.ok(existsSync(plugin), 'the first install created the plugin');
  const mine = join(w.extra, 'plugin-copy.js');
  const text = `${await readFile(plugin, 'utf8')}\n// stale\n`;
  await put(mine, text);
  await rm(plugin);
  await symlink(mine, plugin);
  const preview = await previewFor(w, ['opencode']);
  const entry = find(preview, plugin);
  assert.equal(entry.action, 'replace');
  assert.match(entry.note, /symbolic link to [^;]*plugin-copy\.js: the link itself is replaced by a regular file/);
  assert.match(entry.note, /left unchanged/);
  assert.ok(entry.backup);
  const before = await tree(w.roots);
  const run = await guided(w, { answers: ['opencode'] });
  assert.equal(run.exitCode, 0, run.errors + run.text);
  assert.deepEqual(agreement(preview, before, await tree(w.roots)), []);
  assert.ok(!(await lstat(plugin)).isSymbolicLink());
  assert.equal(await readFile(mine, 'utf8'), text, 'the file the link pointed to is unchanged');
});

test('B1 a Codex hooks file that is a link is a replace entry naming the link, in the confirmation and in the JSON; the apply leaves a regular file and the old target unchanged', { skip: skipWindows }, async () => {
  const w = await world({ codex: true });
  const target = join(w.extra, 'hooks-real.json');
  await put(target, FOREIGN_HOOKS);
  const hooks = join(w.home, '.codex/hooks.json');
  await symlink(target, hooks);
  const preview = await previewFor(w, ['codex']);
  const entry = find(preview, hooks);
  assert.equal(entry.action, 'replace');
  assert.equal(entry.linkTarget, target);
  assert.match(entry.note, /symbolic link to [^;]*hooks-real\.json: the link itself is replaced by a regular file/);
  assert.match(entry.note, /the file it points to is left unchanged/);
  assert.ok(entry.backup, 'a backup of its content is taken');
  assert.match(formatChangePreview(preview).join('\n'), /Will replace[^\n]*: 1 file\(s\)\n {4}~\/\.codex\/hooks\.json {2}\([^\n]*the link itself is replaced/);
  const json = changeSummary(preview).entries.find(item => item.path === '~/.codex/hooks.json');
  assert.equal(json.action, 'replace');
  assert.equal(json.linkTarget, target);
  assert.match(json.warning, /replaced by a regular file/);
  const cli = cliIn(w, ['setup', '--dry-run', '--json']);
  assert.equal(cli.status, 0, cli.stderr + cli.stdout);
  const printed = JSON.parse(cli.stdout.trim().split('\n').at(-1)).changes.entries.find(item => item.path === '~/.codex/hooks.json');
  assert.equal(printed.action, 'replace');
  assert.equal(printed.linkTarget, target);
  assert.ok(printed.warning);
  const before = await tree(w.roots);
  const declined = await guided(w, { answers: ['codex'], confirmAnswer: 'n' });
  assert.match(declined.asked.at(-1), /^Apply these changes, including replacing 1 existing file\(s\) listed under "Will replace", 1 of them [^(]*\(~\/\.codex\/hooks\.json -> [^)]*hooks-real\.json\)\? \[y\/N\]/);
  assert.deepEqual(await tree(w.roots), before);
  const run = await guided(w, { answers: ['codex'] });
  assert.equal(run.exitCode, 0, run.errors + run.text);
  assert.deepEqual(agreement(preview, before, await tree(w.roots)), []);
  assert.ok(!(await lstat(hooks)).isSymbolicLink(), 'the link is now a regular file');
  assert.equal(await readFile(target, 'utf8'), FOREIGN_HOOKS, 'the old target is unchanged, as announced');
  assert.ok(JSON.parse(await readFile(hooks, 'utf8')).hooks.UserPromptSubmit.some(group => group.hooks[0].command === 'echo other-tool-hook'));
  assert.equal(await readFile((await realBackups(w, preview, entry))[0], 'utf8'), FOREIGN_HOOKS);
});

test('B1 the confirmation names each replaced foreign or linked path up to three, then counts the rest', { skip: skipWindows }, async () => {
  const w = await world({ codex: true });
  const first = await guided(w, { answers: ['codex'] });
  assert.equal(first.exitCode, 0, first.errors + first.text);
  const root = join(w.home, '.harness/components');
  const files = [];
  for (const name of await readdir(root, { recursive: true })) if ((await lstat(join(root, name))).isFile()) files.push(join(root, name));
  const names = files.slice(0, 5);
  assert.ok(names.length >= 4, 'the components have enough files for this case');
  for (const [index, file] of names.entries()) {
    const mine = join(w.extra, `mine-${index}.md`);
    await put(mine, `mine ${index}\n`);
    await rm(file);
    await symlink(mine, file);
  }
  const declined = await guided(w, { answers: ['codex'], confirmAnswer: 'n' });
  const question = declined.asked.at(-1);
  assert.match(question, new RegExp(`replacing ${names.length} existing file\\(s\\) listed under "Will replace", ${names.length} of them`));
  assert.equal((question.match(/ -> /g) ?? []).length, 3, 'three paths are named');
  assert.match(question, new RegExp(`and ${names.length - 3} more \\(the full list: kairo setup --dry-run --verbose\\)`));
});

// ------------------------------------------------------------------ a link above the home never hides a link below it

test('B1 a link above the home does not hide a component directory that is a link to your own directory', { skip: skipWindows }, async () => {
  const w = await world({ codex: true, alias: 'link' });
  assert.notEqual(await realpath(w.home), w.home, 'the home is reached through an alias');
  const first = await guided(w, { answers: ['codex'] });
  assert.equal(first.exitCode, 0, first.errors + first.text);
  const dir = join(w.home, '.harness/components/orchestrator');
  const mineDir = join(w.extra, 'my-orchestrator');
  await cp(dir, mineDir, { recursive: true });
  const mine = join(mineDir, 'orchestrator.md');
  const rules = 'my own rules inside my own directory\n';
  await writeFile(mine, rules);
  await rm(dir, { recursive: true });
  await symlink(mineDir, dir);
  const asset = join(dir, 'orchestrator.md');
  const preview = await previewFor(w, ['codex']);
  const entry = find(preview, asset);
  assert.equal(entry.action, 'replace');
  assert.equal(entry.owner, 'foreign');
  assert.equal(entry.linkTarget, mine);
  assert.match(entry.note, /a directory in its path is a symbolic link/);
  assert.match(entry.note, /the content of [^;]*my-orchestrator\/orchestrator\.md will be overwritten/);
  assert.match(entry.note, /no backup is taken/);
  assert.equal(changeSummary(preview).entries.find(item => item.path === '~/.harness/components/orchestrator/orchestrator.md').linkTarget, mine);
  const before = await tree(w.roots);
  const declined = await guided(w, { answers: ['codex'], confirmAnswer: 'n' });
  assert.match(declined.asked.at(-1), /^Apply these changes, including replacing 1 existing file\(s\) listed under "Will replace", 1 of them [^(]*\(~\/\.harness\/components\/orchestrator\/orchestrator\.md -> [^)]*my-orchestrator\/orchestrator\.md\)\? \[y\/N\]/);
  assert.deepEqual(await tree(w.roots), before, 'declining writes nothing');
  assert.deepEqual(filesWith(before, rules), [mine]);
  const run = await guided(w, { answers: ['codex'] });
  assert.equal(run.exitCode, 0, run.errors + run.text);
  const after = await tree(w.roots);
  assert.deepEqual(agreement(preview, before, after), []);
  assert.doesNotMatch(await readFile(mine, 'utf8'), /my own rules/, 'the target was overwritten, as announced');
  assert.deepEqual(filesWith(after, rules), [], 'as announced, no backup of your text exists');
});

test('B1 a home reached through a link, or through the system temp path, with no link below it marks nothing as foreign and adds no warning', { skip: skipWindows }, async () => {
  for (const alias of ['link', 'tmp']) {
    const w = await world({ codex: true, alias });
    const first = await guided(w, { answers: ['codex'] });
    assert.equal(first.exitCode, 0, `${alias}: ${first.errors}${first.text}`);
    await writeFile(join(w.home, '.harness/components/orchestrator/orchestrator.md'), 'my edits to the Kairo copy\n');
    await put(join(w.home, '.codex/AGENTS.md'), '# my own rules\n');
    const preview = await previewFor(w, ['codex']);
    assert.equal(find(preview, join(w.home, '.harness/components/orchestrator/orchestrator.md')).action, 'replace', alias);
    assert.deepEqual(preview.entries.filter(entry => entry.owner === 'foreign' || entry.link || entry.warning || entry.linkTarget), [], `${alias}: no foreign entry, link or warning`);
    assert.deepEqual(changeSummary(preview).entries.filter(entry => entry.warning || entry.linkTarget), [], alias);
    const declined = await guided(w, { answers: ['codex'], confirmAnswer: 'n' });
    assert.match(declined.asked.at(-1), /^Apply these changes, including replacing 1 existing file\(s\) listed under "Will replace"\? \[y\/N\]/, alias);
  }
});

test('B1 a component file that is a link to a path that does not exist yet is announced as created through the link', { skip: skipWindows }, async () => {
  const w = await world({ codex: true, alias: 'link' });
  const first = await guided(w, { answers: ['codex'] });
  assert.equal(first.exitCode, 0, first.errors + first.text);
  const asset = join(w.home, '.harness/components/orchestrator/orchestrator.md');
  const shipped = await readFile(asset, 'utf8');
  const missing = join(w.extra, 'not-there-yet.md');
  await rm(asset);
  await symlink(missing, asset);
  const preview = await previewFor(w, ['codex']);
  const entry = find(preview, asset);
  assert.equal(entry.action, 'create', 'nothing exists at the end of the link, so nothing is overwritten');
  assert.equal(entry.owner, 'foreign');
  assert.equal(entry.linkTarget, missing);
  assert.match(entry.note, /the link points to nothing; [^;]*not-there-yet\.md will be created through it/);
  const before = await tree(w.roots);
  const run = await guided(w, { answers: ['codex'] });
  assert.equal(run.exitCode, 0, run.errors + run.text);
  assert.deepEqual(agreement(preview, before, await tree(w.roots)), []);
  assert.equal(await readFile(missing, 'utf8'), shipped, 'the target was created through the link, as announced');
  assert.ok((await lstat(asset)).isSymbolicLink());
});

test('B2 no sentence in the guides tells you to restore a beside-file, SDD or component backup with the rollback command', async () => {
  for (const file of ['docs/getting-started.md', 'docs/existing-setups.md']) {
    const text = (await readFile(join(repo, file), 'utf8')).replace(/\s+/g, ' ');
    for (const sentence of text.split(/(?<=[.!?])\s+/)) {
      if (!/`kairo rollback/.test(sentence) || !/restor/i.test(sentence)) continue;
      assert.ok(!/(kit|roles|next to|beside|SDD|component cop)/i.test(sentence) || /(only|not|except|by hand|copy)/i.test(sentence), `${file}: "${sentence}"`);
    }
  }
  const guide = await readFile(join(repo, 'docs/getting-started.md'), 'utf8');
  assert.match(guide.replace(/\s+/g, ' '), /`kairo rollback` restores only[^.]*~\/\.harness\/backups/);
  assert.match(guide.replace(/\s+/g, ' '), /next to the file[^.]*by hand|by hand[^.]*next to the file/i);
});

// ------------------------------------------------------------------ the helper itself, invalid configuration, credentials

test('A1 the agreement check reports an unannounced write, a missing write and a wrong action', async () => {
  const w = await world({ codex: true });
  const preview = await previewFor(w, ['codex']);
  const before = await tree(w.roots);
  await guided(w, { answers: ['codex'] });
  const after = await tree(w.roots);
  assert.deepEqual(agreement(preview, before, after), []);
  const sneaky = new Map(after).set(join(w.home, '.codex/unannounced.txt'), 'f:abc');
  assert.deepEqual(agreement(preview, before, sneaky), [`unannounced change: ${join(w.home, '.codex/unannounced.txt')}`]);
  const withMissing = { ...preview, entries: [...preview.entries, { path: join(w.home, '.codex/never.txt'), action: 'create', kind: 'file' }] };
  assert.deepEqual(agreement(withMissing, before, after), [`announced create but unchanged: ${join(w.home, '.codex/never.txt')}`]);
  assert.ok(agreement({ ...preview, entries: preview.entries.map(entry => (entry.path === join(w.home, '.codex/AGENTS.md') ? { ...entry, action: 'modify' } : entry)) }, before, after).some(line => /created but announced as modify/.test(line)));
});

test('A2 the agreement check fails when the apply really writes a file the preview did not list', async () => {
  const w = await world({ claude: true });
  const preview = await previewFor(w, ['claude'], { kit: true });
  const before = await tree(w.roots);
  const unlisted = join(w.home, '.claude/written-by-an-injected-step.md');
  const run = await guided(w, { answers: ['claude'], kit: true, inject: () => writeFile(unlisted, 'not announced\n') });
  assert.equal(run.exitCode, 0, run.errors + run.text);
  assert.ok(existsSync(unlisted), 'the injected step really wrote the file');
  assert.deepEqual(agreement(preview, before, await tree(w.roots)), [`unannounced change: ${unlisted}`]);
  const clean = await world({ claude: true });
  const cleanPreview = await previewFor(clean, ['claude'], { kit: true });
  const cleanBefore = await tree(clean.roots);
  const ok = await guided(clean, { answers: ['claude'], kit: true });
  assert.equal(ok.exitCode, 0, ok.errors + ok.text);
  assert.deepEqual(agreement(cleanPreview, cleanBefore, await tree(clean.roots)), [], 'without the extra write the same check passes');
});

test('U2 a hooks file that is not valid JSON is shown as not plannable in the preview, and the guided run stops before any change', async () => {
  const w = await world({ codex: true });
  const broken = '{ "hooks": ';
  await put(join(w.home, '.codex/hooks.json'), broken);
  await put(join(w.home, '.codex/AGENTS.md'), '# my own rules\n');
  const preview = await previewFor(w, ['codex']);
  assert.ok(preview.unavailable.some(item => /hooks\.json is invalid/.test(item.text)));
  assert.match(formatChangePreview(preview).join('\n'), /Could not be planned: managed harness configuration: Codex: Codex hooks\.json is invalid[^\n]*That step would fail when applied\./);
  const before = await treeHash(w.roots);
  // Off a terminal the read-only preview says so and changes nothing.
  const cli = spawnSync(process.execPath, [bin, 'setup'], {
    cwd: w.project, env: { HOME: w.home, HARNESS_HOME: w.home, PATH: stubBin, NODE_NO_WARNINGS: '1' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000
  });
  assert.equal(cli.status, 0, cli.stderr + cli.stdout);
  assert.match(cli.stdout, /Could not be planned: managed harness configuration: Codex: Codex hooks\.json is invalid/);
  assert.equal(await treeHash(w.roots), before);
  // The guided flow cannot build its plan, so it stops at the Review with the reason and asks nothing it could apply.
  const run = await guided(w, { answers: ['codex'] });
  assert.equal(run.exitCode, 1);
  assert.match(run.errors, /hooks\.json is invalid/);
  assert.ok(!run.asked.some(question => /Apply these changes/.test(question)));
  assert.equal(await treeHash(w.roots), before, 'the invalid file and everything else are byte for byte as they were');
});

test('K1 the key file appears in the list only when a valid key was typed, by path, and an unsafe key location is left alone', { skip: skipWindows }, async () => {
  // Absent: declined, so no key entry and nothing created.
  const absent = await world({ codex: true });
  const none = await previewFor(absent, ['codex']);
  assert.equal(find(none, aaKeyPaths(absent.home).file), undefined);
  // Typed and valid: the path is listed (create), the value never appears and the apply agrees.
  const typed = await world({ codex: true });
  const preview = await previewFor(typed, ['codex'], { keyPending: true });
  const before = await tree(typed.roots);
  const run = await guided(typed, { answers: ['codex', 'y', 'n'], readKey: async () => KEY, options: { verbose: true } });
  assert.equal(run.exitCode, 0, run.errors + run.text);
  assert.deepEqual(agreement(preview, before, await tree(typed.roots)), []);
  assert.ok(!run.text.includes(KEY) && !run.errors.includes(KEY));
  assert.match(run.text, /secrets\/[^\n]*\(Kairo managed; private file \(mode 600\)/);
  assert.equal((lstatSync(aaKeyPaths(typed.home).file).mode & 0o777), 0o600);
  // Typed but not well formed: nothing is stored and nothing is announced.
  const invalid = await world({ codex: true });
  const bad = await guided(invalid, { answers: ['codex', 'y', 'n'], readKey: async () => 'short', options: { verbose: true } });
  assert.match(bad.text, /not well-formed/);
  assert.ok(!existsSync(aaKeyPaths(invalid.home).file));
  assert.doesNotMatch(section(bad.text, 'Step 3 of 4', 'Step 4 of 4'), /secrets\//);
  // Unsafe permissions on the key location: the key step is skipped with its reason, no key entry, no key file.
  const unsafe = await world({ codex: true });
  await mkdir(join(unsafe.home, '.harness/secrets'), { recursive: true, mode: 0o777 });
  await chmod(join(unsafe.home, '.harness/secrets'), 0o777);
  const skipped = await guided(unsafe, { answers: ['codex'], readKey: async () => KEY, options: { verbose: true } });
  assert.match(skipped.text, /The key step is skipped until that is fixed/);
  assert.doesNotMatch(section(skipped.text, 'Step 3 of 4', 'Step 4 of 4'), /\.harness\/secrets\/[^\n]*\(/);
  assert.ok(!existsSync(aaKeyPaths(unsafe.home).file));
});

// ------------------------------------------------------------------ rule 4: cancel

test('N1 cancelling at any prompt, by answer, end of input or interrupt, leaves the home and the project byte-identical', async () => {
  const w = await world({ claude: true, codex: true });
  await put(join(w.home, '.codex/AGENTS.md'), '# my own rules\n');
  await put(join(w.home, '.codex/hooks.json'), FOREIGN_HOOKS);
  await put(join(w.project, 'AGENTS.md'), '# project notes\n');
  const before = await treeHash(w.roots);
  const closed = () => { throw Object.assign(new Error('input closed'), { code: 'input_closed' }); };
  const interrupted = () => { throw Object.assign(new Error('interrupted'), { code: 'cancelled' }); };
  const cases = {
    'Enter at the confirmation': { answers: ['claude,codex'], confirmAnswer: '' },
    'no at the confirmation': { answers: ['claude,codex'], confirmAnswer: 'no' },
    'anything else at the confirmation': { answers: ['claude,codex'], confirmAnswer: 'maybe' },
    'end of input at the confirmation': { answers: ['claude,codex', 'n', closed] },
    'interrupt at the confirmation': { answers: ['claude,codex', 'n', interrupted] },
    'end of input at the key question': { answers: ['claude,codex', closed] },
    'interrupt at the key question': { answers: ['claude,codex', interrupted] },
    'end of input at the integrations question': { answers: [closed] },
    'an invalid list three times': { answers: ['nope', 'nope', 'nope'] },
    'a typed key that is then declined': { answers: ['claude,codex', 'y', 'n', 'n'], readKey: async () => KEY }
  };
  for (const [name, spec] of Object.entries(cases)) {
    const run = await guided(w, { kit: true, ...spec });
    assert.doesNotMatch(run.text, /Step 4 of 4|harness setup: done/, name);
    assert.equal(await treeHash(w.roots), before, `${name}: the tree is byte-identical`);
  }
});

test('N2 a closed terminal input in the real command line leaves the home and the project byte-identical', async () => {
  const w = await world({ claude: true, codex: true });
  await put(join(w.home, '.codex/AGENTS.md'), '# my own rules\n');
  const tty = join(w.dir, 'tty.mjs');
  await writeFile(tty, 'process.stdin.isTTY = true; process.stdout.isTTY = true;');
  const before = await treeHash(w.roots);
  const p = spawnSync(process.execPath, ['--import', tty, bin, 'setup'], {
    cwd: w.project, env: { HOME: w.home, HARNESS_HOME: w.home, PATH: stubBin, NODE_NO_WARNINGS: '1' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000
  });
  assert.equal(p.status, 130, p.stderr + p.stdout);
  assert.match(p.stdout, /Nothing was applied or stored/);
  assert.equal(await treeHash(w.roots), before);
});

// ------------------------------------------------------------------ rule 5: previous install and reinstall

test('U1 after an install the preview keeps what is current and lists only what the installer rewrites on every run, with the reason', async () => {
  const w = await world({ claude: true, codex: true });
  const first = await applyAndCompare(w, ['claude', 'codex'], { kit: true });
  assert.ok(first.preview.counts.create > 50);
  const preview = await previewFor(w, ['claude', 'codex'], { kit: true });
  assert.equal(preview.counts.create, 1, 'only the new SDD record, which every apply writes');
  assert.equal(preview.counts.replace, 0);
  const changing = preview.entries.filter(entry => entry.kind === 'file' && ['create', 'modify', 'replace'].includes(entry.action));
  assert.deepEqual(changing.map(entry => entry.path.replace(w.home, '~')).sort(),
    ['~/.harness/history.jsonl', '~/.harness/integrations/sdd-core/sdd-<timestamp>.json', '~/.harness/state.json']);
  for (const entry of changing) assert.ok(entry.everyRun, `${entry.path} names why it is rewritten on every run`);
  assert.ok(preview.counts.keep > 40, 'what is current is reported as kept');
  assert.equal(preview.entries.filter(entry => entry.kind === 'backup').length, 0, 'no backup is needed when nothing of yours changes');
  const text = formatChangePreview(preview).join('\n');
  assert.match(text, /Will modify[^\n]*: 2 file\(s\)/);
  assert.match(text, /Will create: 1 file\(s\)/);
  assert.match(text, /Rewritten on every run, even when nothing else changes:/);
  assert.match(text, /state\.json[^\n]*rewritten on every run: it records the time of the run/);
  // The second real run changes exactly those entries.
  const before = await tree(w.roots);
  const again = await guided(w, { answers: ['claude,codex'], kit: true });
  assert.equal(again.exitCode, 0, again.errors + again.text);
  assert.deepEqual(agreement(preview, before, await tree(w.roots)), []);
});

// ------------------------------------------------------------------ rule 6: projects

async function approvedWorld() {
  const w = await world({ claude: true, codex: true });
  await writeProjectStrategy(w.home, w.project, { status: 'active', projectTeam: [{ role: 'Builder' }] });
  await put(join(w.project, '.claude/agents/builder.md'), '---\nname: builder\ndescription: Builds\nmodel: sonnet\n---\nBuild things.\n');
  return w;
}

test('P1 a project without Kairo and without a team lists no project file; with an analyst the project steps are labeled as not known in advance', async () => {
  const w = await world({ claude: true });
  await put(join(w.project, 'AGENTS.md'), '# project notes\n');
  await put(join(w.project, '.cursor/rules.mdc'), 'their rules\n');
  const plain = await previewFor(w, ['claude'], { kit: true });
  assert.deepEqual(plain.entries.filter(entry => entry.scope === 'project'), []);
  const withAnalyst = await previewFor(w, ['claude'], { kit: true, analyst: 'some-model' });
  assert.deepEqual(withAnalyst.entries.filter(entry => entry.scope === 'project'), []);
  assert.ok(withAnalyst.unknown.some(item => item.step === 'roles init, roles sync' && item.text.includes('.kairo/roles.json')));
  const before = await tree(w.roots);
  const { preview } = await applyAndCompare(w, ['claude'], { kit: true });
  assert.deepEqual(preview.entries.filter(entry => entry.scope === 'project'), []);
  for (const path of [join(w.project, 'AGENTS.md'), join(w.project, '.cursor/rules.mdc')]) assert.equal((await tree(w.roots)).get(path), before.get(path));
});

test('P2 a project with a previous Kairo team lists the project files the apply creates and modifies, and never a file of another tool', async () => {
  const w = await approvedWorld();
  await put(join(w.project, 'AGENTS.md'), '# project notes\n');
  await put(join(w.project, '.claude/agents/their-agent.md'), '---\nname: their-agent\n---\nTheirs.\n');
  const roles = join(w.project, '.kairo/roles.json');
  const { preview } = await applyAndCompare(w, ['claude', 'codex'], { kit: true, approved: true });
  assert.equal(find(preview, roles).action, 'create');
  assert.equal(find(preview, roles).scope, 'project');
  assert.ok(existsSync(roles));
  for (const path of [join(w.project, 'AGENTS.md'), join(w.project, '.claude/agents/their-agent.md'), join(w.project, '.claude/agents/builder.md')]) {
    assert.equal(find(preview, path)?.action ?? 'absent', 'absent', `${path} is not listed as changed`);
  }
  assert.match(formatChangePreview(preview, { full: true }).join('\n'), /\.\/\.kairo\/roles\.json/);
});

test('P3 an existing roles file with your entries is modified with a backup next to it and your entries stay', async () => {
  const w = await approvedWorld();
  const roles = join(w.project, '.kairo/roles.json');
  const mine = JSON.stringify({ roles: [{ id: 'Explorer', agents: [{ name: 'my-explorer', adapterId: 'codex' }] }] }, null, 2) + '\n';
  await put(roles, mine);
  const { preview } = await applyAndCompare(w, ['claude'], { kit: true, approved: true });
  assert.equal(find(preview, roles).action, 'modify');
  assert.equal(find(preview, roles).backup.where, 'beside');
  const doc = JSON.parse(await readFile(roles, 'utf8'));
  assert.deepEqual(doc.roles.find(role => role.id === 'Explorer').agents, [{ name: 'my-explorer', adapterId: 'codex' }]);
  assert.ok(doc.roles.some(role => role.id === 'Builder'));
  const backups = await realBackups(w, preview, find(preview, roles));
  assert.equal(await readFile(backups[0], 'utf8'), mine);
});

// ------------------------------------------------------------------ rule 7: failure and recovery

test('X1 after a failed apply the announced backups exist, the existing rollback restores them and a second run converges', { skip: skipWindows }, async () => {
  const w = await world({ claude: true, codex: true });
  const rules = '# my own rules\n';
  await put(join(w.home, '.codex/AGENTS.md'), rules);
  await put(join(w.home, '.codex/hooks.json'), FOREIGN_HOOKS);
  const preview = await previewFor(w, ['claude', 'codex'], { kit: true });
  const beforeFailing = await tree(w.roots);
  const failing = await guided(w, { answers: ['claude,codex'], kit: true, kitFails: true });
  assert.equal(failing.exitCode, 1);
  // A failed run stops part way, so some announced writes never happen; nothing that did happen may be unannounced or wrong.
  assert.deepEqual(agreement(preview, beforeFailing, await tree(w.roots)).filter(line => !/^announced .* but unchanged/.test(line)), []);
  assert.match(failing.errors, /harness setup: failed — simulated kit failure/);
  assert.match(failing.text, /Applied: .*managed harness configuration/);
  for (const name of ['.codex/AGENTS.md', '.codex/hooks.json']) {
    const entry = find(preview, join(w.home, name));
    const backups = await realBackups(w, preview, entry);
    assert.equal(backups.length, 1, `${name}: the announced backup exists`);
  }
  const snapshotDir = (await readdir(join(w.home, '.harness/backups')))[0];
  const cli = args => spawnSync(process.execPath, [bin, ...args], {
    cwd: w.project, env: { HOME: w.home, HARNESS_HOME: w.home, PATH: stubBin, NODE_NO_WARNINGS: '1' }, encoding: 'utf8', timeout: 60000
  });
  const shown = cli(['rollback', '--to', snapshotDir]);
  assert.equal(shown.status, 0, shown.stderr + shown.stdout);
  assert.match(shown.stdout, /Files: 2/);
  const restored = cli(['rollback', '--to', snapshotDir, '--apply']);
  assert.equal(restored.status, 0, restored.stderr + restored.stdout);
  assert.equal(await readFile(join(w.home, '.codex/AGENTS.md'), 'utf8'), rules, 'the managed file is back to your bytes');
  assert.equal(await readFile(join(w.home, '.codex/hooks.json'), 'utf8'), FOREIGN_HOOKS);
  // What the rollback does not cover: files the failed run created have no backup and stay (they are Kairo's own).
  assert.ok(existsSync(join(w.home, '.harness/state.json')));
  const secondPreview = await previewFor(w, ['claude', 'codex'], { kit: true });
  const beforeSecond = await tree(w.roots);
  const second = await guided(w, { answers: ['claude,codex'], kit: true });
  assert.equal(second.exitCode, 0, second.errors + second.text);
  assert.deepEqual(agreement(secondPreview, beforeSecond, await tree(w.roots)), [], 'the converging run does exactly what its preview listed');
  assert.match(second.text, /Doctor: ok/);
  const settled = await previewFor(w, ['claude', 'codex'], { kit: true });
  assert.equal(actionsOf(settled, 'replace').length + actionsOf(settled, 'create').filter(entry => !entry.everyRun).length, 0);
});

// ------------------------------------------------------------------ rule 8: previews off a terminal

async function cliWorld() {
  const w = await world({ claude: true, codex: true });
  await put(join(w.home, '.codex/AGENTS.md'), '# my own rules\n');
  await put(join(w.home, '.codex/hooks.json'), FOREIGN_HOOKS);
  const tools = join(w.dir, 'tools');
  await mkdir(tools);
  await writeFile(join(tools, 'git'), `#!/bin/sh\nexec '${git}' "$@"\n`);
  await chmod(join(tools, 'git'), 0o755);
  const run = (args, extra = {}) => spawnSync(process.execPath, [bin, ...args], {
    cwd: w.project, env: { HOME: w.home, HARNESS_HOME: w.home, PATH: tools, NODE_NO_WARNINGS: '1', ...extra }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000
  });
  return { ...w, run };
}

test('D1 the read-only preview and the dry run show the same list, write nothing, and the full list is one flag away', async () => {
  const w = await cliWorld();
  const before = await treeHash(w.roots);
  const plain = w.run(['setup']);
  assert.equal(plain.status, 0, plain.stderr + plain.stdout);
  const dry = w.run(['setup', '--dry-run']);
  assert.equal(dry.status, 0, dry.stderr + dry.stdout);
  const full = w.run(['setup', '--dry-run', '--verbose']);
  assert.equal(full.status, 0, full.stderr + full.stdout);
  for (const output of [plain, dry]) {
    assert.match(output.stdout, /Files and directories \(nothing is written until you confirm\):/);
    assert.match(output.stdout, /Will modify[^\n]*: 2 file\(s\)/);
    assert.match(output.stdout, /~\/\.codex\/hooks\.json {2}\(yours, with a Kairo managed part;/);
    assert.match(output.stdout, /Long lists are summarized per directory \(the full list: kairo setup --dry-run --verbose\)/);
    assert.doesNotMatch(output.stdout, /~\/\.claude\/skills\/sdd-apply\/SKILL\.md/);
  }
  assert.match(full.stdout, /~\/\.claude\/skills\/sdd-apply\/SKILL\.md/);
  assert.doesNotMatch(full.stdout, /Long lists are summarized/);
  assert.equal(await treeHash(w.roots), before, 'neither previews nor the dry run write anything');
  const json = w.run(['setup', '--dry-run', '--json']);
  const report = JSON.parse(json.stdout.trim().split('\n').at(-1));
  assert.equal(report.mode, 'preview');
  assert.ok(report.changes.counts.create > 0);
  assert.ok(report.changes.entries.some(entry => entry.path === '~/.codex/AGENTS.md' && entry.action === 'modify'));
  assert.ok(!JSON.stringify(report.changes).includes(w.home), 'no absolute home path in the report');
  assert.equal(await treeHash(w.roots), before);
});

test('D2 the yes flag keeps its behavior and output: it prints no list and applies; with the dry run flag it prints the list and writes nothing', async () => {
  const w = await cliWorld();
  const before = await treeHash(w.roots);
  const dry = w.run(['setup', '--yes', '--dry-run']);
  assert.equal(dry.status, 0, dry.stderr + dry.stdout);
  assert.match(dry.stdout, /Files and directories \(nothing is written until you confirm\):/);
  assert.equal(await treeHash(w.roots), before);
  const preview = await previewFor(w, ['claude', 'codex'], { kit: true, filterHosts: false });
  const treeBefore = await tree(w.roots);
  const applied = w.run(['setup', '--yes']);
  assert.equal(applied.status, 0, applied.stderr + applied.stdout);
  assert.doesNotMatch(applied.stdout, /Files and directories|Step \d of 4|Apply these changes/);
  assert.match(applied.stdout, /harness setup: done/);
  assert.deepEqual(agreement(preview, treeBefore, await tree(w.roots)), []);
});

// ------------------------------------------------------------------ rule 9: docs and help

test('H1 the new guide, its links, the reference and the help text describe the preview and the flag', async () => {
  const guide = await readFile(join(repo, 'docs/existing-setups.md'), 'utf8');
  for (const heading of [/what kairo touches/i, /never touches/i, /read the preview/i, /cancel/i, /backups/i, /roll back/i, /known limits/i]) assert.match(guide, heading);
  assert.match(guide, /kairo rollback --to/);
  assert.match(guide, /setup --dry-run --verbose/);
  for (const file of ['docs/getting-started.md', 'README.md']) assert.match(await readFile(join(repo, file), 'utf8'), /existing-setups\.md/, file);
  assert.match(await readFile(join(repo, 'docs/cli-reference.md'), 'utf8'), /setup[^\n]*--verbose/);
  const help = spawnSync(process.execPath, [bin, 'help', '--all'], { encoding: 'utf8', env: { PATH: stubBin, HOME: base, HARNESS_HOME: base } }).stdout;
  assert.match(help, /--verbose[^\n]*full list of files/);
  for (const file of ['docs/existing-setups.md', 'docs/getting-started.md', 'docs/cli-reference.md', 'README.md']) {
    assert.doesNotMatch(await readFile(join(repo, file), 'utf8'), /\/Users\/|\/home\/[a-z]|aa_[a-z0-9_]{8,}/, `${file} has no personal path or key`);
  }
});
