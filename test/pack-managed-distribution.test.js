// CI-2: the packer vendors the lockfile graph from where pnpm really installed it. The fixtures below are pnpm-shaped and
// NOT hoisted (only direct dependencies are linked at the top level); no network, no install, no host node_modules.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { packManagedDistribution, vendorProductionDependencies, PLUGIN_DIR } from '../scripts/pack-managed-distribution.mjs';

const scratch = mkdtempSync(join(tmpdir(), 'kairo-pack-fixture-'));
after(() => rmSync(scratch, { recursive: true, force: true }));
let counter = 0;
const fresh = label => join(scratch, `${label}-${counter++}`);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const write = (path, text) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };

const LOCKFILE = `lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      alpha:
        specifier: 1.0.0
        version: 1.0.0(peerdep@1.0.0)

packages:

  alpha@1.0.0:
    resolution: {integrity: sha512-x}

snapshots:

  alpha@1.0.0(peerdep@1.0.0):
    dependencies:
      beta: 2.0.0

  beta@2.0.0:
    dependencies:
      gamma: 3.0.0

  gamma@3.0.0: {}
`;

/** Lays out pnpm's virtual store: .pnpm/<name>@<version>[_peers]/node_modules/<name>, siblings symlinked, direct deps on top. */
function pnpmStore(root, { omit = [], decoys = true } = {}) {
  const store = (dir, name, version) => {
    const pkg = join(root, '.pnpm', dir, 'node_modules', name);
    write(join(pkg, 'package.json'), JSON.stringify({ name, version, license: 'MIT' }));
    write(join(pkg, 'index.js'), `module.exports = ${JSON.stringify(`${name}@${version}`)};\n`);
  };
  const link = (target, path) => { mkdirSync(dirname(path), { recursive: true }); symlinkSync(target, path); };
  if (!omit.includes('alpha')) store('alpha@1.0.0_peerdep@1.0.0', 'alpha', '1.0.0');
  if (!omit.includes('beta')) store('beta@2.0.0', 'beta', '2.0.0');
  if (!omit.includes('gamma')) store('gamma@3.0.0', 'gamma', '3.0.0');
  link('.pnpm/alpha@1.0.0_peerdep@1.0.0/node_modules/alpha', join(root, 'alpha'));
  link('../../beta@2.0.0/node_modules/beta', join(root, '.pnpm', 'alpha@1.0.0_peerdep@1.0.0', 'node_modules', 'beta'));
  link('../../gamma@3.0.0/node_modules/gamma', join(root, '.pnpm', 'beta@2.0.0', 'node_modules', 'gamma'));
  if (decoys) {
    // Wrong versions where an accidental lookup could find them: the top level and pnpm's own hoist directory.
    for (const base of [root, join(root, '.pnpm', 'node_modules')]) {
      for (const [name, version] of [['beta', '9.9.9'], ['gamma', '9.9.9']]) {
        write(join(base, name, 'package.json'), JSON.stringify({ name, version }));
      }
    }
  }
}

test('transitive dependencies resolve from the pnpm virtual store, not from a hoisted top level', () => {
  const root = fresh('store');
  pnpmStore(root);
  const { dependencies, entries } = vendorProductionDependencies({ lockfileText: LOCKFILE, nodeModulesDir: root });
  assert.deepEqual(dependencies, [
    { name: 'alpha', version: '1.0.0', license: 'MIT' },
    { name: 'beta', version: '2.0.0', license: 'MIT' },
    { name: 'gamma', version: '3.0.0', license: 'MIT' }
  ]);
  assert.deepEqual(entries.map(entry => entry.path), [
    'node_modules/alpha/index.js', 'node_modules/alpha/package.json',
    'node_modules/beta/index.js', 'node_modules/beta/package.json',
    'node_modules/gamma/index.js', 'node_modules/gamma/package.json'
  ]);
  assert.match(entries.find(entry => entry.path === 'node_modules/gamma/index.js').content.toString(), /gamma@3\.0\.0/);
});

test('a transitive dependency that pnpm did not install fails closed and names the lockfile version', () => {
  const root = fresh('missing');
  pnpmStore(root, { omit: ['gamma'], decoys: false });
  assert.throws(() => vendorProductionDependencies({ lockfileText: LOCKFILE, nodeModulesDir: root }), /gamma@3\.0\.0 from the lockfile is not installed/);
});

test('an installed version that differs from the lockfile fails closed', () => {
  const root = fresh('wrong');
  pnpmStore(root, { decoys: false });
  write(join(root, '.pnpm', 'beta@2.0.0', 'node_modules', 'beta', 'package.json'), JSON.stringify({ name: 'beta', version: '2.0.1' }));
  assert.throws(() => vendorProductionDependencies({ lockfileText: LOCKFILE, nodeModulesDir: root }), /beta@2\.0\.1 differs from the lockfile version 2\.0\.0/);
});

/** A tiny git repository holding one packable commit: package.json, pnpm-lock.yaml, a shipped file and the plugin manifest. */
function repoWith(lockfileText, dependencies) {
  const repo = fresh('repo');
  const run = (...args) => {
    const result = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  mkdirSync(repo, { recursive: true });
  run('init', '-q');
  write(join(repo, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.2.3', files: ['bin'], dependencies }, null, 2));
  write(join(repo, 'pnpm-lock.yaml'), lockfileText);
  write(join(repo, 'bin/kairo.js'), '#!/usr/bin/env node\n');
  write(join(repo, PLUGIN_DIR, '.claude-plugin/plugin.json'), JSON.stringify({ name: 'kairo-router', version: '0.0.1' }));
  run('add', '-A');
  run('commit', '-q', '-m', 'fixture');
  return { repo, head: run('rev-parse', 'HEAD') };
}

test('two packs from a non-hoisted pnpm store are byte-identical and carry the lockfile graph', async () => {
  const root = fresh('pack-store');
  pnpmStore(root);
  const { repo } = repoWith(LOCKFILE, { alpha: '1.0.0' });
  const a = await packManagedDistribution({ repoRoot: repo, outDir: fresh('out-a'), nodeModulesDir: root });
  const b = await packManagedDistribution({ repoRoot: repo, outDir: fresh('out-b'), nodeModulesDir: root });
  assert.equal(sha256(await readFile(a.archivePath)), sha256(await readFile(b.archivePath)));
  assert.deepEqual(a.receipt.dependencies.map(entry => `${entry.name}@${entry.version}`), ['alpha@1.0.0', 'beta@2.0.0', 'gamma@3.0.0']);
});

test('packing a commit whose lockfile the installed node_modules was not built from names the commit and the mismatch', async () => {
  const root = fresh('pack-stale');
  pnpmStore(root);
  const newer = LOCKFILE.replaceAll('gamma@3.0.0', 'gamma@3.1.0').replace('gamma: 3.0.0', 'gamma: 3.1.0');
  const { repo, head } = repoWith(newer, { alpha: '1.0.0' });
  await assert.rejects(
    packManagedDistribution({ repoRoot: repo, outDir: fresh('out-stale'), nodeModulesDir: root }),
    error => /gamma@3\.0\.0.*lockfile version 3\.1\.0/.test(error.message) && error.message.includes(head.slice(0, 12)) && /node_modules.*not.*(built|installed) from.*lockfile/i.test(error.message)
  );
});
