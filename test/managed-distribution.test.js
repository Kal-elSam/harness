// Runtime Convergence S1 and S6: one reproducible, identifiable managed distribution with a detached integrity receipt.
// Every pack writes into a mktemp directory; the repository is only read (git objects of the packed commit).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, basename, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { packManagedDistribution, parsePnpmLockfile, MANAGED_COMPATIBILITY } from '../scripts/pack-managed-distribution.mjs';
import { extractArchive, listArchiveMembers } from '../src/global/component-distribution.js';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const git = args => spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8' }).stdout.trim();
const scratch = await mkdtemp(join(tmpdir(), 'kairo-managed-pack-'));
console.log(`managed distribution scratch: ${scratch}`);

const packs = [];
async function pack(name) {
  const outDir = join(scratch, name);
  await mkdir(outDir, { recursive: true });
  const result = await packManagedDistribution({ repoRoot, ref: 'HEAD', outDir });
  packs.push(result);
  return result;
}

test('two packs of the same commit are byte-identical, archive and receipt alike', async () => {
  const first = await pack('a');
  const second = await pack('b');
  assert.notEqual(first.archivePath, second.archivePath);
  assert.equal(basename(first.archivePath), basename(second.archivePath));
  assert.deepEqual(await readFile(first.archivePath), await readFile(second.archivePath));
  assert.deepEqual(await readFile(first.receiptPath), await readFile(second.receiptPath));
  console.log(`pack a archive sha256 ${sha256(await readFile(first.archivePath))}`);
  console.log(`pack b archive sha256 ${sha256(await readFile(second.archivePath))}`);
  console.log(`receipt sha256 ${sha256(await readFile(first.receiptPath))}`);
});

test('the receipt is detached, identifies the build and holds a digest for every packed file', async () => {
  const { archivePath, receiptPath } = packs[0] ?? await pack('c');
  assert.equal(dirname(receiptPath), dirname(archivePath), 'receipt is written next to the archive');
  const receipt = JSON.parse(await readFile(receiptPath, 'utf8'));
  const packageJson = JSON.parse(await readFile(join(repoRoot, 'package.json'), 'utf8'));
  const plugin = JSON.parse(await readFile(join(repoRoot, 'integrations/claude-code/kairo-router/.claude-plugin/plugin.json'), 'utf8'));
  assert.equal(receipt.schema, 'kairo.managed-receipt/v1');
  assert.equal(receipt.compatibility, MANAGED_COMPATIBILITY);
  assert.equal(MANAGED_COMPATIBILITY, 'kairo.managed-runtime/v1');
  assert.equal(receipt.sourceCommit, git(['rev-parse', 'HEAD']));
  assert.equal(receipt.packageName, packageJson.name);
  assert.equal(receipt.packageVersion, packageJson.version);
  assert.equal(receipt.plugin.name, 'kairo-router');
  assert.equal(receipt.plugin.version, plugin.version, 'the plugin keeps its own version');
  assert.equal(receipt.cli.entry, 'bin/kairo.js');
  assert.ok(receipt.hooks.codex.includes('src/global/hosts/codex-pacing-hook.js'));
  assert.ok(receipt.hooks.codex.includes('src/global/hosts/codex-guard-hook.js'));
  assert.ok(receipt.adapters.includes('src/global/adapters/codex.js'));
  assert.ok(receipt.profiles.includes('global-template'));
  const archive = await readFile(archivePath);
  assert.equal(receipt.archive.file, basename(archivePath));
  assert.equal(receipt.archive.sha256, sha256(archive));
  assert.equal(receipt.archive.bytes, archive.length);

  const members = listArchiveMembers(archivePath);
  assert.ok(!members.some(member => member.endsWith('.receipt.json') || basename(member) === basename(receiptPath)), 'the receipt never travels inside the archive');
  assert.deepEqual(members, [...members].sort(), 'entries are sorted');
  const extracted = join(scratch, 'extract');
  await mkdir(extracted);
  await extractArchive(archivePath, extracted);
  const root = join(extracted, receipt.root);
  for (const required of ['bin/kairo.js', 'package.json', 'src/global/hosts/codex-pacing-hook.js', 'src/global/adapters/codex.js',
    'integrations/claude-code/kairo-router/hooks/register.ts', 'integrations/claude-code/kairo-router/.claude-plugin/plugin.json',
    'integrations/claude-code/kairo-router/kairo-managed.json', 'kairo-managed.json', '.claude-plugin/marketplace.json']) {
    assert.ok(receipt.files.some(file => file.path === required), `receipt lists ${required}`);
  }
  // Kairo's own tests are not shipped; vendored packages keep their published files verbatim (zod publishes its tests).
  assert.ok(!receipt.files.some(file => !file.path.startsWith('node_modules/') && (file.path.endsWith('.test.ts') || file.path.startsWith('test/'))), 'tests are not shipped');
  assert.equal(receipt.files.length, members.length);
  for (const file of receipt.files) {
    const bytes = await readFile(join(root, file.path));
    assert.equal(sha256(bytes), file.sha256, file.path);
    assert.equal(bytes.length, file.bytes, file.path);
  }
  // The identity inside the archive names the build but never the archive digest (no circular dependency).
  for (const path of ['kairo-managed.json', 'integrations/claude-code/kairo-router/kairo-managed.json']) {
    const identity = JSON.parse(await readFile(join(root, path), 'utf8'));
    assert.equal(identity.compatibility, MANAGED_COMPATIBILITY);
    assert.equal(identity.sourceCommit, receipt.sourceCommit);
    assert.equal(identity.packageVersion, receipt.packageVersion);
    assert.equal(identity.pluginVersion, receipt.plugin.version);
    assert.doesNotMatch(JSON.stringify(identity), new RegExp(receipt.archive.sha256));
  }
  // The runtime root is the separate kairo-managed marketplace, never the legacy kairo one.
  const marketplace = JSON.parse(await readFile(join(root, '.claude-plugin/marketplace.json'), 'utf8'));
  assert.equal(marketplace.name, 'kairo-managed');
  assert.deepEqual(marketplace.plugins.map(entry => [entry.name, entry.source]), [['kairo-router', './integrations/claude-code/kairo-router']]);
  // Shipped bytes equal the committed bytes, whatever the working tree holds.
  const committed = spawnSync('git', ['show', `${receipt.sourceCommit}:bin/kairo.js`], { cwd: repoRoot }).stdout;
  assert.deepEqual(await readFile(join(root, 'bin/kairo.js')), committed);
});

test('the archive carries no host paths, owners or clock times', async () => {
  const { archivePath } = packs[0] ?? await pack('d');
  const tar = gunzipSync(await readFile(archivePath));
  const text = tar.toString('latin1');
  for (const hostPath of [repoRoot.replace(/\/$/, ''), tmpdir(), process.env.HOME].filter(Boolean)) {
    assert.ok(!text.includes(hostPath), `archive leaks ${hostPath}`);
  }
  const gzipHeader = (await readFile(archivePath)).subarray(0, 10);
  assert.equal(gzipHeader.readUInt32LE(4), 0, 'gzip mtime is zero');
  for (let offset = 0; offset + 512 <= tar.length; offset += 512) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) break;
    const field = (start, length) => header.subarray(start, start + length).toString('latin1').replace(/\0.*$/s, '').trim();
    assert.equal(field(108, 8), '0000000', 'uid 0');
    assert.equal(field(116, 8), '0000000', 'gid 0');
    assert.equal(field(265, 32), '', 'no user name');
    assert.equal(field(297, 32), '', 'no group name');
    assert.equal(parseInt(field(136, 12), 8), 315532800, 'fixed mtime');
    const size = parseInt(field(124, 12), 8);
    offset += Math.ceil(size / 512) * 512;
  }
  assert.deepEqual((await readdir(dirname(archivePath))).sort(), [basename(archivePath), basename(archivePath).replace(/\.tar\.gz$/, '.receipt.json')].sort());
});

// B1: the runtime ships its production dependency closure as real files, exactly as the lockfile resolves it.
test('the pack vendors the production dependency closure the lockfile resolves, as real files with their licenses', async () => {
  const { archivePath, receiptPath } = packs[0] ?? await pack('e');
  const receipt = JSON.parse(await readFile(receiptPath, 'utf8'));
  const lockfile = spawnSync('git', ['show', `${receipt.sourceCommit}:pnpm-lock.yaml`], { cwd: repoRoot, encoding: 'utf8' }).stdout;
  const packageJson = JSON.parse(await readFile(join(repoRoot, 'package.json'), 'utf8'));
  assert.ok(Array.isArray(receipt.dependencies) && receipt.dependencies.length > 0, 'the receipt lists the vendored packages');
  const names = receipt.dependencies.map(entry => entry.name);
  assert.deepEqual(names, [...names].sort(), 'vendored packages are sorted by name');
  assert.equal(new Set(names).size, names.length, 'one version per package');
  for (const direct of Object.keys(packageJson.dependencies)) assert.ok(names.includes(direct), `${direct} is vendored`);
  for (const transitive of ['@clack/core', '@modelcontextprotocol/core', 'sisteransi']) assert.ok(names.includes(transitive), `${transitive} (transitive) is vendored`);
  const extracted = join(scratch, 'extract-deps');
  await mkdir(extracted);
  await extractArchive(archivePath, extracted);
  const root = join(extracted, receipt.root);
  for (const dependency of receipt.dependencies) {
    assert.match(lockfile, new RegExp(`^  '?${dependency.name.replace(/[/.]/g, '\\$&')}@${dependency.version.replace(/\./g, '\\.')}'?:`, 'm'), `${dependency.name}@${dependency.version} is the lockfile version`);
    const manifest = JSON.parse(await readFile(join(root, 'node_modules', dependency.name, 'package.json'), 'utf8'));
    assert.equal(manifest.name, dependency.name);
    assert.equal(manifest.version, dependency.version);
    assert.equal(dependency.license, manifest.license ?? null, `${dependency.name} license`);
    assert.ok(receipt.files.some(file => file.path === `node_modules/${dependency.name}/package.json`));
  }
  const vendored = receipt.files.filter(file => file.path.startsWith('node_modules/'));
  assert.ok(vendored.length > receipt.dependencies.length);
  for (const file of vendored) {
    const rest = file.path.replace(/^node_modules\/(@[^/]+\/)?[^/]+\//, '');
    assert.ok(!rest.split('/').includes('node_modules'), `${file.path} is not a nested node_modules entry`);
    assert.ok(!file.path.includes('/.bin/'), `${file.path} is not a .bin link`);
  }
  assert.ok(!names.some(name => name.startsWith('@types/')), 'no development dependency is shipped');
});

test('the pack fails when an installed dependency differs from the lockfile version', async () => {
  const fake = join(scratch, 'fake-node-modules');
  for (const [name, version] of [['@clack/prompts', '1.6.0'], ['@modelcontextprotocol/server', '2.0.0'], ['zod', '4.4.3']]) {
    await mkdir(join(fake, name), { recursive: true });
    await writeFile(join(fake, name, 'package.json'), JSON.stringify({ name, version, license: 'MIT' }));
  }
  const outDir = join(scratch, 'mismatch');
  await assert.rejects(packManagedDistribution({ repoRoot, ref: 'HEAD', outDir, nodeModulesDir: fake }), /@clack\/prompts.*1\.6\.0.*1\.7\.0/);
  assert.ok(!existsSync(outDir) || (await readdir(outDir)).length === 0, 'nothing is written when the pack fails');
});

test('the lockfile reader keeps production dependencies only and strips peer suffixes', () => {
  const lockfile = [
    "lockfileVersion: '9.0'", '', 'importers:', '', '  .:', '    dependencies:', '      a:', '        specifier: ^1.0.0', '        version: 1.0.1',
    '    optionalDependencies:', "      '@s/b':", '        specifier: 2.0.0', '        version: 2.0.0(peer@3.0.0)',
    '    devDependencies:', '      dev-only:', '        specifier: 9.0.0', '        version: 9.0.0', '', 'snapshots:', '',
    '  a@1.0.1:', '    dependencies:', '      c: 0.1.0', '', "  '@s/b@2.0.0(peer@3.0.0)':", '    dependencies:', "      '@s/d': 4.0.0", '',
    '  c@0.1.0: {}', '', '  dev-only@9.0.0: {}', ''
  ].join('\n');
  const { direct, snapshots } = parsePnpmLockfile(lockfile);
  assert.deepEqual([...direct], [['a', '1.0.1'], ['@s/b', '2.0.0']]);
  assert.deepEqual([...snapshots.get('a@1.0.1')], [['c', '0.1.0']]);
  assert.deepEqual([...snapshots.get('@s/b@2.0.0')], [['@s/d', '4.0.0']]);
  assert.throws(() => parsePnpmLockfile("lockfileVersion: '6.0'\n"), /lockfileVersion 9/);
});
