// L2 T9 (odd/tasks/l2-global-install.md, S5): initial context occupancy of a legacy home against the same home after the L2 migration.
// Measures what Claude Code loads at session start from Kairo-owned files in an isolated home: the agent list (name and description),
// the CLAUDE.md Kairo blocks, slash command descriptions, the enabled plugin manifest and hooks.json, MCP entries, settings hooks and
// skills. The BEFORE figures are a recorded one-off measurement of the L2 base commit (test/fixtures/context-budget.json, occupancy.before):
// a committed test never reads git history. The AFTER figures are measured here, in a mktemp home, with a real packed archive of HEAD and a
// fake claude CLI; the real HOME, ~/.claude and ~/.harness are never touched. Bytes are measured; tokens are only estimated (ceil(bytes / 4)).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { packManagedDistribution } from '../scripts/pack-managed-distribution.mjs';
import { CLAUDE_MD_END, CLAUDE_MD_START, KIT_AGENTS, applyClaudeKit, renderClaudeMdSection } from '../src/global/hosts/claude-kit.js';
import { WRAPPER_COMMANDS, cliWords } from '../src/global/hosts/claude-code.js';
import { resolveKairoCli } from '../src/global/runtime/managed-runtime.js';
import { markerText } from '../src/global/hosts/render.js';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const fixture = JSON.parse(readFileSync(new URL('./fixtures/context-budget.json', import.meta.url), 'utf8'));
const budget = fixture.occupancy;
const budgetCommand = cliWords(fixture.components['claude-md-block'].command);
const scratch = await mkdtemp(join(tmpdir(), 'kairo-l2-t9-'));
console.log(`l2 t9 scratch: ${scratch}`);
test.after(() => rm(scratch, { recursive: true, force: true }));

const bytes = text => Buffer.byteLength(text, 'utf8');
const estimateTokens = count => Math.ceil(count / 4);
const readText = path => existsSync(path) ? readFileSync(path, 'utf8') : null;
const readJson = path => { const text = readText(path); return text === null ? null : JSON.parse(text); };
const put = (path, text) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };
const frontmatter = (content, key) => content.split('\n').find(line => line.startsWith(`${key}: `))?.slice(key.length + 2);
const unquote = value => value?.startsWith('"') ? JSON.parse(value) : value;
const OWN_ROLE = /<!-- kairo-role: v1 host=claude-code role=([\w-]+) -->/;
const MANAGED_BLOCK = ['<!-- harness:managed:start -->', '<!-- harness:managed:end -->'];

// What a session loads from Kairo-owned files for this home and project. Only files that carry a Kairo marker, or an enabled kairo plugin, count.
export function measureHome({ homeDir, projectDir }) {
  const out = { agents: [], commands: [], blocks: [], plugins: [], mcp: [], hooks: [], skills: [] };
  for (const [scope, root] of [['user', join(homeDir, '.claude')], ['project', join(projectDir, '.claude')]]) {
    const agents = join(root, 'agents');
    // Only *.md files are agent definitions; the .kairo-backup.* copies setup leaves next to a rewritten file are not.
    for (const file of (existsSync(agents) ? readdirSync(agents) : []).filter(name => name.endsWith('.md')).sort()) {
      const content = readText(join(agents, file));
      if (!OWN_ROLE.test(content)) continue;
      const name = frontmatter(content, 'name'), description = unquote(frontmatter(content, 'description'));
      out.agents.push({ scope, name, listBytes: bytes(`${name}: ${description}`), descriptionBytes: bytes(description), fileBytes: bytes(content) });
    }
    const commands = join(root, 'commands');
    for (const file of (existsSync(commands) ? readdirSync(commands) : []).filter(name => /^kairo-.*\.md$/.test(name)).sort()) {
      const content = readText(join(commands, file));
      out.commands.push({ scope, name: file, descriptionBytes: bytes(unquote(frontmatter(content, 'description')) ?? ''), fileBytes: bytes(content) });
    }
    const skills = join(root, 'skills');
    for (const name of (existsSync(skills) ? readdirSync(skills) : []).filter(entry => entry.startsWith('kairo'))) out.skills.push({ scope, name });
  }
  for (const path of [join(homeDir, '.claude', 'CLAUDE.md'), join(projectDir, 'CLAUDE.md'), join(projectDir, '.claude', 'CLAUDE.md')]) {
    const text = readText(path);
    if (text === null) continue;
    for (const [start, end] of [MANAGED_BLOCK, [CLAUDE_MD_START, CLAUDE_MD_END]]) {
      const from = text.indexOf(start), to = text.indexOf(end);
      if (from >= 0 && to > from) out.blocks.push({ path, marker: start, text: text.slice(from, to + end.length) });
    }
  }
  // The project's local settings say which plugins are enabled; the plugin directory comes from the install record or a directory marketplace.
  const enabled = readJson(join(projectDir, '.claude', 'settings.local.json'))?.enabledPlugins ?? {};
  const installed = readJson(join(homeDir, '.claude', 'plugins', 'installed_plugins.json'))?.plugins ?? {};
  const known = readJson(join(homeDir, '.claude', 'plugins', 'known_marketplaces.json')) ?? {};
  for (const [id, on] of Object.entries(enabled)) {
    if (!id.startsWith('kairo-')) continue;
    const [pluginName, marketplace] = id.split('@');
    let dir = installed[id]?.find(row => row.scope === 'user')?.installPath ?? null;
    const source = known[marketplace]?.source;
    if (!dir && source?.source === 'directory') {
      const plugin = readJson(join(source.path, '.claude-plugin', 'marketplace.json'))?.plugins?.find(entry => entry.name === pluginName);
      if (plugin) dir = join(source.path, plugin.source);
    }
    const files = dir ? [['plugin.json', join(dir, '.claude-plugin', 'plugin.json')], ['hooks/hooks.json', join(dir, 'hooks', 'hooks.json')]] : [];
    out.plugins.push({ id, enabled: on === true, dir, files: files.filter(([, path]) => existsSync(path)).map(([file, path]) => ({ file, bytes: bytes(readText(path)) })),
      extraLoaded: dir ? ['agents', 'skills', 'commands', '.mcp.json'].filter(rel => existsSync(join(dir, rel))) : [] });
  }
  for (const path of [join(homeDir, '.claude.json'), join(projectDir, '.mcp.json'), join(homeDir, '.claude', 'settings.json'), join(projectDir, '.claude', 'settings.json'), join(projectDir, '.claude', 'settings.local.json')]) {
    const json = readJson(path);
    if (!json) continue;
    for (const [name, entry] of Object.entries(json.mcpServers ?? {})) if (/kairo/i.test(`${name} ${JSON.stringify(entry)}`)) out.mcp.push({ path, name });
    if (/kairo/i.test(JSON.stringify(json.hooks ?? {}))) out.hooks.push({ path });
  }
  return out;
}

const FAKE_CLAUDE = `#!/usr/bin/env node
const { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } = require('node:fs');
const { dirname, join } = require('node:path');
const home = process.env.HOME;
const read = p => existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : null;
const write = (p, v) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, JSON.stringify(v, null, 2) + '\\n'); };
const argv = process.argv.slice(2);
if (argv[0] === 'plugin') appendFileSync(join(home, 'claude-calls.log'), argv.join(' ') + '\\n');
const known = join(home, '.claude/plugins/known_marketplaces.json'), installed = join(home, '.claude/plugins/installed_plugins.json');
const k = read(known) ?? {}, i = read(installed) ?? { version: 2, plugins: {} };
const settingsPath = join(process.cwd(), '.claude/settings.local.json');
const settings = read(settingsPath) ?? {};
const [, verb, a, b] = argv;
const fail = m => { process.stderr.write(m + '\\n'); process.exit(1); };
if (verb === 'marketplace' && a === 'add') { const github = b === 'Kal-elSam/harness'; const name = github ? 'kairo' : read(join(b, '.claude-plugin/marketplace.json')).name; if (k[name]) fail('exists'); k[name] = { source: github ? { source: 'github', repo: b } : { source: 'directory', path: b } }; write(known, k); }
else if (verb === 'marketplace' && a === 'remove') { if (!k[b]) fail('none'); delete k[b]; for (const id of Object.keys(i.plugins)) if (id.endsWith('@' + b)) delete i.plugins[id]; write(known, k); write(installed, i); }
else if (verb === 'install') { const rows = i.plugins[a] ?? []; i.plugins[a] = [...rows, { scope: 'local', projectPath: process.cwd() }]; write(installed, i); write(settingsPath, { ...settings, enabledPlugins: { ...settings.enabledPlugins, [a]: true } }); }
else if (verb === 'uninstall') { i.plugins[a] = (i.plugins[a] ?? []).filter(r => r.projectPath !== process.cwd()); if (!i.plugins[a].length) delete i.plugins[a]; write(installed, i); const { [a]: _d, ...rest } = settings.enabledPlugins ?? {}; write(settingsPath, { ...settings, enabledPlugins: rest }); }
else if (verb === 'enable' || verb === 'disable') { write(settingsPath, { ...settings, enabledPlugins: { ...settings.enabledPlugins, [a]: verb === 'enable' } }); }
else fail('unsupported ' + argv.join(' '));
`;

const BASELINE_ROLES = ['Builder', 'Explorer', 'Reviewer', 'Technical Lead', 'Test Repro Runner', 'Deliverer'];
const baselineNames = KIT_AGENTS.filter(agent => BASELINE_ROLES.includes(agent.role)).map(agent => agent.name);
const legacyKit = ['kairo-architect', 'kairo-test-runner', ...KIT_AGENTS.filter(agent => !BASELINE_ROLES.includes(agent.role)).map(agent => agent.name)];
const markedLegacy = name => `---\nname: ${name}\ndescription: legacy kit agent\n---\n\nbody of ${name}\n\n<!-- ${markerText('claude-code', name)} -->\n`;

// One migrated home: the user's CLAUDE.md, the legacy blanket kit, then runtime migrate --yes and kairo setup --yes.
const dist = await packManagedDistribution({ repoRoot, ref: 'HEAD', outDir: join(scratch, 'dist') });
const home = join(scratch, 'managed home'), project = join(scratch, 'project'), bin = join(scratch, 'bin');
for (const dir of [home, project, bin]) mkdirSync(dir, { recursive: true });
put(join(bin, 'claude'), FAKE_CLAUDE); chmodSync(join(bin, 'claude'), 0o755);
// A wrapper agent is installed only for a provider CLI found on PATH; stubs make the wrapper set the same on every machine.
for (const command of new Set(Object.values(WRAPPER_COMMANDS).flat())) { put(join(bin, command), '#!/bin/sh\nexit 0\n'); chmodSync(join(bin, command), 0o755); }
put(join(home, '.claude', 'CLAUDE.md'), '# My rules\n\nUser content, never touched by Kairo.\n');
for (const name of legacyKit) put(join(home, '.claude', 'agents', `${name}.md`), markedLegacy(name));
// The legacy plugin as the old kairo setup left it: installed at user scope and enabled in the project.
put(join(home, '.claude', 'plugins', 'installed_plugins.json'), `${JSON.stringify({ version: 2, plugins: { 'kairo-router@kairo': [{ scope: 'user', installPath: join(home, '.claude/plugins/cache/kairo/kairo-router/0.10.0'), version: '0.10.0' }] } }, null, 2)}\n`);
put(join(project, '.claude', 'settings.local.json'), `${JSON.stringify({ enabledPlugins: { 'kairo-router@kairo': true } }, null, 2)}\n`);
const env = { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}` };
for (const key of ['HARNESS_HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'KAIRO_HOST', 'CLAUDECODE', 'CODEX_THREAD_ID']) delete env[key];
const kairo = (...args) => spawnSync(process.execPath, [resolve(repoRoot, 'bin/kairo.js'), ...args], { cwd: project, env, encoding: 'utf8' });
const migrated = kairo('runtime', 'migrate', '--archive', dist.archivePath, '--receipt', dist.receiptPath, '--yes');
const setup = kairo('setup', '--yes');
const after = measureHome({ homeDir: home, projectDir: project });
const sum = (rows, key) => rows.reduce((total, row) => total + row[key], 0);

test('the migrated isolated home was built by the real migration and setup', () => {
  assert.equal(migrated.status, 0, migrated.stderr + migrated.stdout);
  assert.equal(setup.status, 0, setup.stderr + setup.stdout);
  assert.equal(resolveKairoCli({ homeDir: home }).state, 'valid', 'the home resolves to the managed runtime');
  assert.equal(readText(join(home, '.claude', 'CLAUDE.md')).startsWith('# My rules\n\nUser content, never touched by Kairo.\n'), true, 'the user CLAUDE.md content is preserved');
});

test('AFTER agent list: the baseline kit plus the wrappers, every legacy role agent gone, within the recorded budget', () => {
  const names = after.agents.map(agent => agent.name);
  for (const name of legacyKit) assert.equal(existsSync(join(home, '.claude', 'agents', `${name}.md`)), false, `${name} stays removed`);
  assert.deepEqual(names.filter(name => baselineNames.includes(name)).sort(), [...baselineNames].sort(), 'the six baseline agents stay');
  assert.equal(names.length, budget.after.agentListEntries.count, `agent list: ${names.join(', ')}`);
  assert.equal(new Set(names).size, names.length, 'no agent is listed twice (user and project scope)');
  const listBytes = sum(after.agents, 'listBytes'), descriptionBytes = sum(after.agents, 'descriptionBytes');
  assert.ok(listBytes <= budget.after.agentListEntries.budgetBytes, `agent list entries ${listBytes} bytes (~${estimateTokens(listBytes)} tokens) exceed ${budget.after.agentListEntries.budgetBytes}; record the growth in the fixture occupancy section and docs/context-budget.md`);
  assert.ok(descriptionBytes <= budget.after.agentListEntries.budgetDescriptionBytes, `agent descriptions ${descriptionBytes} bytes exceed ${budget.after.agentListEntries.budgetDescriptionBytes}`);
  console.log(`l2 t9 agent list: ${after.agents.length} entries, ${listBytes} bytes (~${estimateTokens(listBytes)} tokens), descriptions ${descriptionBytes} bytes, files ${sum(after.agents, 'fileBytes')} bytes`);
  assert.ok(listBytes < budget.before.agentListEntries.bytes, 'the migrated list is smaller than the legacy one');
  // Progressive disclosure: the list carries one short description per agent; the long definition loads only when the agent runs.
  for (const agent of after.agents) {
    assert.ok(agent.descriptionBytes <= 165, `${agent.name}: description ${agent.descriptionBytes} bytes is not short`);
    assert.ok(agent.fileBytes > agent.descriptionBytes * 5, `${agent.name}: detail stays in the on-demand file`);
  }
});

test('AFTER CLAUDE.md: setup persists one quoted managed command in the kit block', () => {
  assert.equal(setup.status, 0, setup.stderr + setup.stdout);
  assert.match(setup.stdout, /Claude Code kit/);
  assert.deepEqual(after.blocks.map(block => block.marker), [MANAGED_BLOCK[0], CLAUDE_MD_START], 'one managed block and one kit block, none duplicated');
  const { command } = resolveKairoCli({ homeDir: home });
  assert.match(command[1], /managed home/, 'the managed CLI path includes a space');
  const pinned = cliWords(command);
  const kit = after.blocks[1].text;
  assert.equal(kit.split(pinned).length - 1, 1, 'pinned runtime commands in the always-loaded kit block');
  assert.ok(kit.includes(`Kairo CLI: \`${pinned}\``), 'the exact quoted command is named on one line');
  assert.doesNotMatch(kit, /`kairo team /, 'managed setup does not leave bare PATH commands');
  const managed = after.blocks[0].text.replaceAll(realpathSync(home), '/home/budget').replaceAll(home, '/home/budget');
  const normalized = bytes(managed) + bytes(kit.replace(pinned, budgetCommand));
  console.log(`l2 t9 normalized CLAUDE.md Kairo blocks: ${normalized} bytes (~${estimateTokens(normalized)} tokens); actual: ${bytes(after.blocks[0].text) + bytes(kit)} bytes`);
  assert.ok(normalized <= budget.after.claudeMdBlocks.budgetNormalizedBytes, `normalized CLAUDE.md Kairo blocks ${normalized} bytes exceed ${budget.after.claudeMdBlocks.budgetNormalizedBytes}`);
});

test('AFTER slash command, plugin, MCP, hooks and skills: one short command, one enabled plugin, nothing else Kairo-owned', () => {
  assert.equal(after.commands.length, budget.after.slashCommands.count);
  assert.ok(sum(after.commands, 'descriptionBytes') <= budget.after.slashCommands.budgetDescriptionBytes, 'slash command description within budget');
  const enabled = after.plugins.filter(plugin => plugin.enabled);
  assert.deepEqual(enabled.map(plugin => plugin.id), ['kairo-router@kairo-managed'], 'exactly one Kairo plugin is enabled in the project: the managed one');
  assert.ok(sum(enabled[0].files, 'bytes') <= budget.after.enabledPlugin.budgetBytes, 'plugin manifest plus hooks.json within budget');
  assert.deepEqual(enabled[0].extraLoaded, [], 'the plugin ships no agents, skills, commands or MCP file of its own');
  assert.deepEqual(after.mcp, [], 'no Kairo MCP entry is registered in Claude settings');
  assert.deepEqual(after.hooks, [], 'no Kairo hook is written into Claude settings (the plugin carries the hooks)');
  assert.deepEqual(after.skills, [], 'no Kairo skills');
});

test('the occupancy record is complete: the BEFORE measurement names its commit and method, the estimate is bytes / 4', () => {
  assert.match(budget.before.measuredAtCommit, /^[0-9a-f]{40}$/);
  assert.ok(budget.before.input.includes('kairo setup --yes') && budget.unit.includes('ceil(bytes / 4)'));
  for (const key of ['agentListEntries', 'claudeMdBlocks', 'slashCommands', 'enabledPlugin']) assert.ok(budget.before[key] && budget.after[key], `${key} is recorded before and after`);
  assert.equal(estimateTokens(budget.before.agentListEntries.bytes), 1028);
  assert.equal(estimateTokens(budget.after.agentListEntries.budgetBytes), 353);
});

function setupFixture(name) {
  const homeDir = join(scratch, `${name}-home`), projectDir = join(scratch, `${name}-project`);
  mkdirSync(projectDir, { recursive: true });
  put(join(homeDir, '.claude', 'CLAUDE.md'), '# My rules\n');
  const run = (...args) => spawnSync(process.execPath, [resolve(repoRoot, 'bin/kairo.js'), ...args], {
    cwd: projectDir, env: { ...env, HOME: homeDir }, encoding: 'utf8'
  });
  return { homeDir, run, log: join(homeDir, 'claude-calls.log'),
    installed: join(homeDir, '.claude', 'plugins', 'installed_plugins.json'),
    settings: join(projectDir, '.claude', 'settings.local.json') };
}

test('setup on a home with the managed runtime does not install a second, legacy Kairo plugin', () => {
  const { run, log, installed, settings } = setupFixture('managed-only');
  const install = run('runtime', 'install', '--archive', dist.archivePath, '--receipt', dist.receiptPath, '--yes');
  assert.equal(install.status, 0, install.stderr + install.stdout);
  const before = [log, installed, settings].map(readText);
  assert.deepEqual(Object.keys(readJson(installed).plugins), ['kairo-router@kairo-managed']);

  const preview = run('setup', '--dry-run');
  assert.equal(preview.status, 0, preview.stderr + preview.stdout);
  assert.deepEqual([log, installed, settings].map(readText), before, 'preview writes nothing to plugin state');
  const apply = run('setup', '--yes');
  assert.equal(apply.status, 0, apply.stderr + apply.stdout);
  assert.deepEqual({
    preview: /Not run: kairo-router: already installed; nothing changes/.test(preview.stdout),
    announcesLegacy: /plugin install kairo-router@kairo\b/.test(preview.stdout),
    apply: /kairo-router: already installed/.test(apply.stdout),
    pluginState: [log, installed, settings].map(readText)
  }, { preview: true, announcesLegacy: false, apply: true, pluginState: before });
});

test('setup on a legacy-only home keeps the installed GitHub router', () => {
  const { run, log, installed } = setupFixture('legacy-only');
  const state = JSON.stringify({ version: 2, plugins: { 'kairo-router@kairo': [{ scope: 'user' }] } });
  put(installed, state);
  const preview = run('setup', '--dry-run');
  assert.equal(preview.status, 0, preview.stderr + preview.stdout);
  assert.match(preview.stdout, /Not run: kairo-router: already installed; nothing changes/);
  const apply = run('setup', '--yes');
  assert.equal(apply.status, 0, apply.stderr + apply.stdout);
  assert.match(apply.stdout, /kairo-router: already installed/);
  assert.equal(readText(log), null);
  assert.equal(readText(installed), state);
});

test('setup on a fresh home previews and installs the GitHub router', () => {
  const { run, log, installed, settings } = setupFixture('fresh');
  const preview = run('setup', '--dry-run');
  assert.equal(preview.status, 0, preview.stderr + preview.stdout);
  assert.match(preview.stdout, /plugin install kairo-router@kairo/);
  assert.deepEqual([log, installed, settings].map(readText), [null, null, null]);
  const apply = run('setup', '--yes');
  assert.equal(apply.status, 0, apply.stderr + apply.stdout);
  assert.match(apply.stdout, /kairo-router: installed/);
  assert.equal(readText(log), 'plugin marketplace add Kal-elSam/harness\nplugin install kairo-router@kairo\n');
  assert.deepEqual(Object.keys(readJson(installed).plugins), ['kairo-router@kairo']);
  assert.deepEqual(readJson(settings).enabledPlugins, { 'kairo-router@kairo': true });
});

test('the kit still persists PATH command guidance on a home without a managed runtime', async () => {
  const { homeDir } = setupFixture('legacy-kit');
  const report = await applyClaudeKit({ homeDir, env, yes: true });
  assert.equal(report.ok, true);
  const text = readText(join(homeDir, '.claude', 'CLAUDE.md'));
  assert.equal(text, `# My rules\n\n${renderClaudeMdSection()}`);
  for (const args of ['team show', 'team route --role ROLE', 'team pacing', 'team verdict --agent NAME --result pass|fail']) {
    assert.ok(text.includes(`\`kairo ${args}\``), args);
  }
  assert.doesNotMatch(text, /Kairo CLI:/);
});
