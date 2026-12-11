// L2 U3 (odd/tasks/l2-global-install.md T12, S9): legacy fixed-model Claude wrappers (skillshare symlinks or plain files) in `runtime detect`,
// `runtime migrate` (retired only with explicit per-item approval) and `runtime rollback` (exact restore, never over a later modification).
// Isolated temp homes only (fake .config/skillshare targets and .claude/agents symlinks built here), a real packed archive and a fake claude CLI.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { packManagedDistribution } from '../scripts/pack-managed-distribution.mjs';
import { managedPaths } from '../src/global/runtime/managed-runtime.js';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const fixture = name => readFileSync(join(repoRoot, 'test/fixtures/legacy-wrappers', name), 'utf8');
const scratch = await mkdtemp(join(tmpdir(), 'kairo-l2-u3-'));
console.log(`l2 u3 scratch: ${scratch}`);
if (process.env.KAIRO_TEST_ISOLATION_KEEP !== "1") test.after(() => rm(scratch, { recursive: true, force: true }));
const dist = await packManagedDistribution({ repoRoot, ref: 'HEAD', outDir: join(scratch, 'dist') });
const put = (path, text) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };

const FAKE_CLAUDE = `#!/usr/bin/env node
const { existsSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { dirname, join } = require('node:path');
const home = process.env.HOME;
const read = p => existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : null;
const write = (p, v) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, JSON.stringify(v, null, 2) + '\\n'); };
const argv = process.argv.slice(2);
const known = join(home, '.claude/plugins/known_marketplaces.json'), installed = join(home, '.claude/plugins/installed_plugins.json');
const k = read(known) ?? {}, i = read(installed) ?? { version: 2, plugins: {} };
const settingsPath = join(process.cwd(), '.claude/settings.local.json');
const settings = read(settingsPath) ?? {};
const [, verb, a, b] = argv;
const fail = m => { process.stderr.write(m + '\\n'); process.exit(1); };
if (verb === 'marketplace' && a === 'add') { const name = read(join(b, '.claude-plugin/marketplace.json')).name; if (k[name]) fail('exists'); k[name] = { source: { source: 'directory', path: b } }; write(known, k); }
else if (verb === 'marketplace' && a === 'remove') { if (!k[b]) fail('none'); delete k[b]; for (const id of Object.keys(i.plugins)) if (id.endsWith('@' + b)) delete i.plugins[id]; write(known, k); write(installed, i); }
else if (verb === 'install') { const rows = i.plugins[a] ?? []; i.plugins[a] = [...rows, { scope: 'local', projectPath: process.cwd() }]; write(installed, i); write(settingsPath, { ...settings, enabledPlugins: { ...settings.enabledPlugins, [a]: true } }); }
else if (verb === 'uninstall') { i.plugins[a] = (i.plugins[a] ?? []).filter(r => r.projectPath !== process.cwd()); if (!i.plugins[a].length) delete i.plugins[a]; write(installed, i); const { [a]: _d, ...rest } = settings.enabledPlugins ?? {}; write(settingsPath, { ...settings, enabledPlugins: rest }); }
else if (verb === 'enable' || verb === 'disable') { write(settingsPath, { ...settings, enabledPlugins: { ...settings.enabledPlugins, [a]: verb === 'enable' } }); }
else fail('unsupported ' + argv.join(' '));
`;

const NAMES = { model: 'team-builder-codex', rule: 'team-researcher-codex', plain: 'team-plain-codex', routed: 'team-builder-routed', user: 'my-own-agent' };
let counter = 0;
function world({ wrappers = true } = {}) {
  const base = join(scratch, `w${counter++}`);
  const home = join(base, 'home'), project = join(base, 'project'), bin = join(base, 'bin');
  for (const dir of [home, project, bin]) mkdirSync(dir, { recursive: true });
  put(join(bin, 'claude'), FAKE_CLAUDE); chmodSync(join(bin, 'claude'), 0o755);
  const env = { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}` };
  for (const key of ['HARNESS_HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'KAIRO_HOST', 'CLAUDECODE', 'CODEX_THREAD_ID']) delete env[key];
  const agents = join(home, '.claude/agents'), skill = join(home, '.config/skillshare/agents');
  const link = name => join(agents, `${name}.md`), target = name => join(skill, `${name}.md`);
  if (wrappers) {
    // Two skillshare symlinks, one plain file, one compatible routed symlink and one ordinary user agent.
    for (const [name, text] of [[NAMES.model, fixture('fixed-model.md')], [NAMES.rule, fixture('fixed-rule.md')], [NAMES.routed, fixture('routed.md')]]) {
      put(target(name), text); mkdirSync(agents, { recursive: true }); symlinkSync(target(name), link(name));
    }
    put(link(NAMES.plain), fixture('fixed-model.md').replace('team-builder-codex', NAMES.plain));
    put(link(NAMES.user), fixture('user-agent.md'));
  }
  const kairo = (...args) => {
    const ran = spawnSync(process.execPath, [resolve(repoRoot, 'bin/kairo.js'), ...args], { cwd: project, env, encoding: 'utf8' });
    let json = null;
    if (args.includes('--json') && ran.stdout.trim()) { try { json = JSON.parse(ran.stdout); } catch { json = null; } }
    return { ...ran, json };
  };
  // Every file the user owns (links are recorded as links); the journals are history, not part of "the home as before".
  const snapshot = () => {
    const out = {};
    const walk = dir => { for (const name of existsSync(dir) ? readdirSync(dir) : []) { const p = join(dir, name); const st = lstatSync(p);
      if (st.isSymbolicLink()) out[p] = `-> ${readlinkSync(p)}`; else if (st.isDirectory()) { if (p !== managedPaths(home).root) walk(p); } else out[p] = readFileSync(p, 'utf8'); } };
    walk(home); walk(project);
    return out;
  };
  const migrate = (...extra) => kairo('runtime', 'migrate', '--archive', dist.archivePath, '--receipt', dist.receiptPath, ...extra);
  const journals = () => (existsSync(managedPaths(home).journalDir) ? readdirSync(managedPaths(home).journalDir).sort().map(n => JSON.parse(readFileSync(join(managedPaths(home).journalDir, n), 'utf8'))) : []);
  return { home, project, env, agents, link, target, kairo, snapshot, migrate, journals };
}
const approve = (...names) => names.flatMap(name => ['--retire-wrapper', name]);

test('U3.1 detect reports fixed-model wrappers as legacy-unmanaged with model, rule and provenance, and nothing else; it writes nothing', () => {
  const w = world();
  const before = w.snapshot();
  const ran = w.kairo('runtime', 'detect', '--json');
  assert.equal(ran.status, 0, ran.stderr);
  const found = Object.fromEntries(ran.json.legacyWrappers.map(item => [item.name, item]));
  assert.deepEqual(Object.keys(found).sort(), [NAMES.model, NAMES.plain, NAMES.rule].sort());
  const model = found[NAMES.model];
  assert.equal(model.status, 'legacy-unmanaged');
  assert.equal(model.path, w.link(NAMES.model));
  assert.deepEqual(model.incompatibility, { kind: 'fixed-model', provider: 'codex', model: 'gpt-6.2-sol' });
  assert.deepEqual(model.provenance, { kind: 'skillshare', link: w.link(NAMES.model), target: w.target(NAMES.model) });
  assert.equal(model.retirable, true);
  assert.equal(model.reappeared, false);
  assert.equal(found[NAMES.rule].incompatibility.kind, 'fixed-model-rule');
  assert.deepEqual(found[NAMES.rule].incompatibility.models, ['gpt-6-astra', 'gpt-6.1-sol']);
  assert.deepEqual(found[NAMES.plain].provenance, { kind: 'file', path: w.link(NAMES.plain) });
  assert.equal(ran.json.legacyInstall, true);
  const text = w.kairo('runtime', 'detect');
  assert.equal(text.status, 0);
  assert.match(text.stdout, /Legacy-unmanaged wrappers \(fixed provider model, not a route\):/);
  assert.match(text.stdout, /team-builder-codex .*gpt-6\.2-sol.*skillshare/);
  assert.doesNotMatch(text.stdout, /team-builder-routed|my-own-agent/);
  assert.deepEqual(w.snapshot(), before, 'detect writes nothing');
});

test('U3.2 migrate previews unapproved wrappers as candidates and retires none without a per-item approval (--yes alone retires nothing)', () => {
  const w = world();
  const before = w.snapshot();
  const preview = w.migrate('--json');
  assert.equal(preview.status, 0, preview.stderr);
  assert.deepEqual(preview.json.candidates.map(item => item.name).sort(), [NAMES.model, NAMES.plain, NAMES.rule].sort());
  assert.ok(preview.json.candidates.every(item => item.approved === false));
  assert.ok(!preview.json.changes.some(change => change.kind === 'legacy-wrapper'));
  assert.deepEqual(w.snapshot(), before, 'the preview writes nothing');
  const approved = w.migrate('--json', ...approve(NAMES.model));
  assert.equal(approved.status, 0, approved.stderr);
  assert.deepEqual(approved.json.changes.filter(change => change.kind === 'legacy-wrapper').map(change => [change.change, change.name]), [['retire', NAMES.model]]);
  assert.deepEqual(approved.json.candidates.map(item => item.name).sort(), [NAMES.plain, NAMES.rule].sort());
  assert.deepEqual(w.snapshot(), before, 'the approved preview writes nothing either');
  const applied = w.migrate('--yes', '--json');
  assert.equal(applied.status, 0, applied.stderr);
  assert.equal(applied.json.applied, true);
  assert.equal(applied.json.retired, undefined);
  assert.equal(applied.json.candidates.length, 3);
  for (const name of [NAMES.model, NAMES.rule]) assert.equal(readlinkSync(w.link(name)), w.target(name), `${name} link kept`);
  assert.ok(existsSync(w.link(NAMES.plain)));
});

test('U3.2 migrate --yes with --retire-wrapper retires exactly the approved items: the link goes, the skillshare target and every other file stay byte for byte; the journal records link, link target and the target content', () => {
  const w = world();
  const before = w.snapshot();
  const ran = w.migrate('--yes', '--json', ...approve(NAMES.model, NAMES.plain));
  assert.equal(ran.status, 0, ran.stderr);
  assert.deepEqual(ran.json.retired.map(item => item.name).sort(), [NAMES.model, NAMES.plain].sort());
  assert.deepEqual(ran.json.candidates.map(item => item.name), [NAMES.rule]);
  assert.equal(existsSync(w.link(NAMES.model)) || lstatSync(w.link(NAMES.model), { throwIfNoEntry: false }) !== undefined, false);
  assert.equal(lstatSync(w.link(NAMES.plain), { throwIfNoEntry: false }), undefined);
  assert.equal(readFileSync(w.target(NAMES.model), 'utf8'), fixture('fixed-model.md'), 'the skillshare target is never edited');
  for (const name of [NAMES.rule, NAMES.routed]) assert.equal(readlinkSync(w.link(name)), w.target(name));
  assert.equal(readFileSync(w.link(NAMES.user), 'utf8'), fixture('user-agent.md'));
  const journal = w.journals().find(entry => entry.action === 'migrate');
  assert.equal(journal.status, 'committed');
  assert.deepEqual(journal.migration.retired.map(item => item.name).sort(), [NAMES.model, NAMES.plain].sort());
  const entry = journal.files.find(file => file.path === w.link(NAMES.model));
  assert.deepEqual(entry.link, { target: w.target(NAMES.model), targetPath: w.target(NAMES.model) });
  assert.equal(entry.preImage, fixture('fixed-model.md'));
  assert.equal(journal.files.find(file => file.path === w.link(NAMES.plain)).link, undefined);
  const again = w.migrate('--yes', '--json', ...approve(NAMES.rule));
  assert.equal(again.status, 0, again.stderr);
  assert.equal(again.json.retired.map(item => item.name)[0], NAMES.rule);
  assert.notDeepEqual(w.snapshot(), before);
});

test('U3.2 an approval that names no legacy-unmanaged wrapper (compatible, user agent, unknown) is refused with exit 1 and nothing is written', () => {
  const w = world();
  const before = w.snapshot();
  for (const name of [NAMES.routed, NAMES.user, 'no-such-agent']) {
    for (const extra of [[], ['--yes']]) {
      const ran = w.migrate(...extra, ...approve(name));
      assert.equal(ran.status, 1, `${name} ${extra}`);
      assert.match(ran.stderr, new RegExp(`${name}.*not a legacy-unmanaged wrapper`));
    }
  }
  assert.deepEqual(w.snapshot(), before);
  assert.equal(existsSync(managedPaths(w.home).statePath), false);
});

test('U3.3 rollback restores the retired link and its target exactly: same link target, same bytes; the plain file comes back byte for byte', () => {
  const w = world();
  const before = w.snapshot();
  assert.equal(w.migrate('--yes', ...approve(NAMES.model, NAMES.plain)).status, 0);
  const ran = w.kairo('runtime', 'rollback', '--yes', '--json');
  assert.equal(ran.status, 0, ran.stderr);
  assert.deepEqual(ran.json.preserved ?? [], []);
  const after = w.snapshot();
  for (const [path, value] of Object.entries(before)) assert.equal(after[path], value, `${path} restored`);
  assert.equal(readlinkSync(w.link(NAMES.model)), w.target(NAMES.model));
  assert.ok(lstatSync(w.link(NAMES.model)).isSymbolicLink());
});

test('U3.3 rollback never writes a skillshare target: a vanished or modified target stays as it is, the link is not recreated toward it and the result reports that exact restoration is unavailable', () => {
  const w = world();
  assert.equal(w.migrate('--yes', ...approve(NAMES.model, NAMES.rule, NAMES.plain)).status, 0);
  rmSync(w.target(NAMES.model));
  put(w.target(NAMES.rule), 'edited by the user after the migration\n');
  put(w.link(NAMES.plain), 'a new user file at the retired path\n');
  const skillshare = dirname(w.target(NAMES.model));
  const listing = readdirSync(skillshare).sort();
  const ran = w.kairo('runtime', 'rollback', '--yes', '--json');
  // Contract change (L2 batch B2, S11): kept paths (a vanished or modified target, a user file at a retired path) exit 1; the R9 writes stay as they were.
  assert.equal(ran.status, 1, ran.stderr);
  assert.equal(existsSync(w.target(NAMES.model)), false, 'a vanished target is not recreated');
  assert.deepEqual(readdirSync(skillshare).sort(), listing, 'nothing was created or removed in the skillshare directory');
  assert.equal(lstatSync(w.link(NAMES.model), { throwIfNoEntry: false }), undefined, 'the link toward a vanished target is not recreated');
  assert.equal(readFileSync(w.target(NAMES.rule), 'utf8'), 'edited by the user after the migration\n', 'a modified target is untouched');
  assert.equal(lstatSync(w.link(NAMES.rule), { throwIfNoEntry: false }), undefined, 'the link toward a modified target is not recreated');
  assert.equal(readFileSync(w.link(NAMES.plain), 'utf8'), 'a new user file at the retired path\n');
  const kept = Object.fromEntries((ran.json.preserved ?? []).map(entry => [entry.path, entry.reason]));
  assert.match(kept[w.link(NAMES.model)], /exact restoration is unavailable/);
  assert.match(kept[w.link(NAMES.model)], /vanished/);
  assert.match(kept[w.link(NAMES.rule)], /exact restoration is unavailable/);
  assert.ok(kept[w.target(NAMES.rule)], 'the modified target is reported');
  assert.ok(kept[w.link(NAMES.plain)], 'the user file at the retired path is reported');
  assert.equal(w.journals().find(entry => entry.action === 'migrate').preserved.length, 4, 'the journal records what was kept');
  assert.equal(w.kairo('runtime', 'status').status, 0);

  const text = world();
  assert.equal(text.migrate('--yes', ...approve(NAMES.model)).status, 0);
  rmSync(text.target(NAMES.model));
  const printed = text.kairo('runtime', 'rollback', '--yes');
  // Contract change (L2 batch B2, S11): a kept path exits 1 and is listed in the text output.
  assert.equal(printed.status, 1, printed.stderr);
  assert.match(printed.stdout, /kept .*team-builder-codex\.md .*exact restoration is unavailable/);
});

test('U3.4 a symlinked ~/.claude/agents directory refuses the restore (fail closed, nothing written); the retired file itself may be a link', () => {
  const w = world();
  assert.equal(w.migrate('--yes', ...approve(NAMES.model)).status, 0);
  const elsewhere = join(dirname(w.home), 'dotfiles-agents');
  mkdirSync(elsewhere, { recursive: true });
  const real = join(w.home, '.claude/agents');
  const moved = readdirSync(real);
  for (const name of moved) writeFileSync(join(elsewhere, name), readFileSync(join(real, name)));
  rmSync(real, { recursive: true });
  symlinkSync(elsewhere, real);
  const ran = w.kairo('runtime', 'rollback', '--yes', '--json');
  assert.equal(ran.status, 1);
  assert.equal(ran.json.refused, true);
  assert.ok(ran.json.violations.some(item => /is a symbolic link/.test(item)));
  assert.equal(existsSync(join(elsewhere, `${NAMES.model}.md`)), false, 'nothing was restored through the symlinked directory');
});

test('U3.4 a tampered journal naming a retired path or link target outside the managed set is refused before any write', () => {
  const w = world();
  assert.equal(w.migrate('--yes', ...approve(NAMES.model)).status, 0);
  const journal = w.journals().find(entry => entry.action === 'migrate');
  const file = join(managedPaths(w.home).journalDir, readdirSync(managedPaths(w.home).journalDir).find(name => JSON.parse(readFileSync(join(managedPaths(w.home).journalDir, name), 'utf8')).action === 'migrate'));
  const outside = join(dirname(w.home), 'victim.md');
  const tamper = mutate => { const copy = structuredClone(journal); mutate(copy); writeFileSync(file, JSON.stringify(copy, null, 2)); };
  for (const mutate of [
    copy => { copy.migration.retired[0].path = outside; copy.files.find(f => f.path === w.link(NAMES.model)).path = outside; },
    copy => { copy.migration.retired[0].targetPath = outside; copy.files.find(f => f.path === w.link(NAMES.model)).link.targetPath = outside; },
    copy => { copy.files.find(f => f.path === w.link(NAMES.model)).preImage = '# not a legacy wrapper\n'; }
  ]) {
    tamper(mutate);
    const ran = w.kairo('runtime', 'rollback', '--yes', '--json');
    assert.equal(ran.status, 1);
    assert.equal(ran.json.refused, true);
    assert.equal(existsSync(outside), false);
    assert.equal(lstatSync(w.link(NAMES.model), { throwIfNoEntry: false }), undefined, 'nothing was restored');
  }
});

test('U3.4 detect marks a wrapper behind a symlinked agents directory as not retirable, and migrate refuses to approve it', () => {
  const w = world();
  const real = join(w.home, '.claude/agents');
  const elsewhere = join(dirname(w.home), 'dotfiles-agents-2');
  mkdirSync(elsewhere, { recursive: true });
  for (const name of readdirSync(real)) { put(join(elsewhere, name), readFileSync(join(real, name), 'utf8')); }
  rmSync(real, { recursive: true });
  symlinkSync(elsewhere, real);
  const detected = w.kairo('runtime', 'detect', '--json').json.legacyWrappers.find(item => item.name === NAMES.plain);
  assert.equal(detected.retirable, false);
  assert.match(detected.retirableReason, /symbolic link/);
  const ran = w.migrate('--yes', ...approve(NAMES.plain));
  assert.equal(ran.status, 1);
  assert.match(ran.stderr, /not retirable/);
  assert.equal(existsSync(join(elsewhere, `${NAMES.plain}.md`)), true);
});

test('U3.5 a retired wrapper that skillshare syncs back is reported again as legacy-unmanaged (reappeared); a rollback clears that', () => {
  const w = world();
  assert.equal(w.migrate('--yes', ...approve(NAMES.model)).status, 0);
  assert.equal(w.kairo('runtime', 'detect', '--json').json.legacyWrappers.some(item => item.name === NAMES.model), false);
  symlinkSync(w.target(NAMES.model), w.link(NAMES.model));
  const back = w.kairo('runtime', 'detect', '--json').json.legacyWrappers.find(item => item.name === NAMES.model);
  assert.equal(back.status, 'legacy-unmanaged');
  assert.equal(back.reappeared, true);
  assert.match(w.kairo('runtime', 'detect').stdout, /reappeared after a skillshare sync/);
  rmSync(w.link(NAMES.model));
  assert.equal(w.kairo('runtime', 'rollback', '--yes').status, 0);
  assert.equal(w.kairo('runtime', 'detect', '--json').json.legacyWrappers.find(item => item.name === NAMES.model).reappeared, false);
});

test('previous behavior: without legacy wrappers detect, migrate preview, migrate --yes and rollback keep their shape; the usage names the new option', () => {
  const w = world({ wrappers: false });
  const detect = w.kairo('runtime', 'detect', '--json');
  assert.equal(detect.status, 0);
  assert.equal('legacyWrappers' in detect.json, false);
  assert.doesNotMatch(w.kairo('runtime', 'detect').stdout, /Legacy-unmanaged wrappers/);
  const preview = w.migrate('--json');
  assert.equal(preview.status, 0);
  assert.equal('candidates' in preview.json, false);
  const applied = w.migrate('--yes', '--json');
  assert.equal(applied.status, 0);
  assert.equal('retired' in applied.json, false);
  assert.equal(applied.json.action, 'migrate');
  assert.equal(statSync(managedPaths(w.home).statePath).isFile(), true);
  assert.equal(w.kairo('runtime', 'rollback', '--yes', '--json').json.action, 'rolled-back');
  assert.equal(w.kairo('runtime', 'status', '--json').json.state, 'absent');
  const bad = w.kairo('runtime', 'install', '--retire-wrapper', 'x');
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /Unsupported option for runtime install: --retire-wrapper/);
  assert.match(w.kairo('runtime', 'nonsense').stderr, /migrate --archive PATH --receipt PATH \[--project PATH\] \[--retire-wrapper NAME\]\.\.\. \[--yes\]/);
});

test('C4 detect credits fixed options on the provider launcher, not prose or another command', () => {
  const w = world({ wrappers: false });
  for (const [name, body] of [
    ['unrelated-flag', 'printf %s unrelated -m not-a-model\ncodex exec --sandbox read-only -'],
    ['same-line-flag', 'codex exec --sandbox read-only -; printf %s -m not-a-model'],
    ['substitution-flag', 'codex exec $(printf %s -m not-a-model)'],
    ['after-end-of-options', 'codex exec -- -m not-a-model'],
    ['quoted-flag', 'codex exec "pass this -m not-a-model to the parser"'],
    ['fixed-short-option', 'codex exec -m local-model -'],
    ['fixed-long-option', 'codex exec --model=local-model -'],
  ]) put(w.link(name), `---\nname: ${name}\n---\n\n\`\`\`bash\n${body}\n\`\`\`\n`);
  const before = w.snapshot();
  const ran = w.kairo('runtime', 'detect', '--json');
  assert.equal(ran.status, 0, ran.stderr);
  assert.deepEqual(ran.json.legacyWrappers.map(entry => [entry.name, entry.incompatibility.model]),
    [['fixed-long-option', 'local-model'], ['fixed-short-option', 'local-model']]);
  assert.deepEqual(w.snapshot(), before);
});
