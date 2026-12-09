// U1 (T2): every scratch directory the shared harness creates is removed again, including when a test case fails.
// The probe runs a generated test file in a child `node --test` whose TMPDIR is a private directory, so the assertion is
// about exactly what that child created and nothing else on the machine.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { WORKTREE } from '../core-hook-t0/harness.js';

const HARNESS = pathToFileURL(join(WORKTREE, 'test', 'core-hook-t0', 'harness.js')).href;
const GUARD = pathToFileURL(join(WORKTREE, 'test', 'core-hook-t0', 'guard.js')).href;

function probe(body, { guarded = false } = {}) {
  const outer = mkdtempSync(join(tmpdir(), 'cleanup-probe-'));
  try {
    const childTmp = join(outer, 'tmp');
    mkdirSync(childTmp);
    const file = join(outer, 'probe.test.js');
    writeFileSync(file, `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { scratch, world } from ${JSON.stringify(HARNESS)};\n${guarded ? `import { guardActiveCheckouts } from ${JSON.stringify(GUARD)};\nguardActiveCheckouts();\n` : ''}${body}\n`);
    const ran = spawnSync(process.execPath, ['--test', file], { env: { PATH: process.env.PATH, TMPDIR: childTmp, T0_ACTIVE_CHECKOUTS: '' }, encoding: 'utf8', timeout: 120000 });
    return { status: ran.status, left: readdirSync(childTmp).filter(name => name.startsWith('core-hook-t0-')), out: ran.stdout };
  } finally { rmSync(outer, { recursive: true, force: true }); }
}

test('a failing case leaves no scratch behind', () => {
  const ran = probe(`test('fails after creating scratch', async () => { await scratch('a'); await world('b'); assert.fail('boom'); });`);
  assert.notEqual(ran.status, 0, 'the probe case really failed');
  assert.deepEqual(ran.left, []);
});

test('a passing case leaves no scratch behind', () => {
  const ran = probe(`test('passes', async () => { await scratch('a'); await world('b'); });`);
  assert.equal(ran.status, 0, ran.out);
  assert.deepEqual(ran.left, []);
});

test('the guard hook removes scratch before the file ends, even when the case failed', () => {
  const ran = probe(`test('fails', async () => { await scratch('a'); assert.fail('boom'); });`, { guarded: true });
  assert.notEqual(ran.status, 0);
  assert.deepEqual(ran.left, []);
});
