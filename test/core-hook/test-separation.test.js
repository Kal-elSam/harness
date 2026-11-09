import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

function globsOf(script) {
  return [...script.matchAll(/'([^']+)'/g)].map((m) => m[1]);
}

function resolve(script) {
  const files = new Set();
  for (const pattern of globsOf(script)) {
    for (const f of fs.globSync(pattern, { cwd: root })) files.add(f);
  }
  return [...files];
}

test('product test scripts never resolve the experimental T0 harness', () => {
  for (const name of ['test', 'test:cool']) {
    const files = resolve(pkg.scripts[name]);
    assert.ok(files.length > 100, `${name} resolves product tests`);
    assert.deepEqual(files.filter((f) => f.startsWith('test/core-hook-t0/')), [], `${name} excludes test/core-hook-t0`);
  }
});

test('product test scripts still resolve the core-hook product tests and top-level tests', () => {
  const files = resolve(pkg.scripts.test);
  assert.ok(files.includes('test/core-hook/test-separation.test.js'));
  assert.ok(files.includes('test/architect-store.test.js'));
});

test('the T0 harness has its own explicit script', () => {
  assert.match(pkg.scripts['test:core-hook'] ?? '', /test\/core-hook-t0/);
});
