// Runtime Convergence S1 and S6: one reproducible, identifiable managed distribution with a detached integrity receipt.
// Every pack writes into a mktemp directory; the repository is only read (git objects of the packed commit).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, basename, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { packManagedDistribution, MANAGED_COMPATIBILITY } from '../scripts/pack-managed-distribution.mjs';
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
  assert.ok(!receipt.files.some(file => file.path.endsWith('.test.ts') || file.path.startsWith('test/')), 'tests are not shipped');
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
