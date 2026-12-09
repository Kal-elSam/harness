// MA3 (F7): the project classifier must treat only a verified non-repository (git exits 128 with "not a git repository") as NO_PROJECT.
// Every other git outcome (exit 1 with that text, a signal, git that cannot run, a different 128 diagnostic, a resolver EIO) is
// PROJECT_RESOLUTION_FAILED and launches nothing. Public paths: real startRun gate plus supervisor and real runTeamExecCli, stub spawn,
// and a fake `git` first on PATH (the gate spawns git itself; PATH is the only seam). Scratch only; no model runs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, symlinkSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { matrixWorld } from './helpers.js';
import { guardActiveCheckouts } from '../core-hook-t0/guard.js';

guardActiveCheckouts();

const { startRun } = await import(new URL('../../src/global/runtime/run-manager.js', import.meta.url).href);
const { resolveExecutionAdapter } = await import(new URL('../../src/global/runtime/execution-adapters/index.js', import.meta.url).href);
const { runTeamExecCli } = await import(new URL('../../src/global/team/team-exec.js', import.meta.url).href);

const ENABLED = { schema: 'kairo.admission-contract/v1', contract: 1, enabled: true, activatedAt: '2026-11-06T00:00:00.000Z', coreCommit: 'fixture', pluginVersion: 'fixture' };
const NOT_REPO = 'fatal: not a git repository (or any of the parent directories): .git';
const SCRATCH = mkdtempSync(join(tmpdir(), 'kairo-ma3-'));
process.on('exit', () => rmSync(SCRATCH, { recursive: true, force: true }));
const WHICH = execFileSync('which', ['which'], { encoding: 'utf8' }).trim();
const STUBS = join(SCRATCH, 'stubs');
execFileSync('mkdir', [STUBS]);
for (const name of ['claude', 'codex']) { writeFileSync(join(STUBS, name), '#!/bin/sh\nexit 0\n'); chmodSync(join(STUBS, name), 0o755); }

/** A PATH directory whose `git` is the given script body, with mode 0755 (or 0644 when it must not be executable). */
let n = 0;
function fakeGit(body, mode = 0o755) {
  const dir = join(SCRATCH, `git-${n++}`);
  execFileSync('mkdir', [dir]);
  symlinkSync(WHICH, join(dir, 'which'));
  writeFileSync(join(dir, 'git'), `#!/bin/sh\n${body}\n`);
  chmodSync(join(dir, 'git'), mode);
  return dir;
}
const withPath = async (gitDir, fn) => { const saved = process.env.PATH; process.env.PATH = `${STUBS}:${gitDir}`; try { return await fn(); } finally { process.env.PATH = saved; } };

const CASES = [
  { name: 'a. exit 1 with "not a git repository"', git: fakeGit(`echo '${NOT_REPO}' >&2; exit 1`), legacy: false },
  { name: 'b. exit 128 with "not a git repository"', git: fakeGit(`echo '${NOT_REPO}' >&2; exit 128`), legacy: true },
  { name: 'c1. git killed by a signal', git: fakeGit('kill -9 $$'), legacy: false },
  { name: 'c2. git not executable', git: fakeGit('exit 0', 0o644), legacy: false },
  { name: 'c3. git exit 1 with no diagnostic', git: fakeGit('exit 1'), legacy: false },
  { name: 'd. exit 128 with a different diagnostic', git: fakeGit("echo 'fatal: detected dubious ownership in repository' >&2; exit 128"), legacy: false },
];

async function world(label) { const w = await matrixWorld(label); await w.setContract(ENABLED); return w; }
function stub() {
  const spawns = [];
  return { spawns, spawnImpl: (command, args) => { spawns.push({ command, args }); const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.stdin = { end() {}, write() {} };
    setImmediate(() => child.emit('close', 0)); return child; } };
}
async function viaStartRun(w, gitDir, extra = {}) {
  const s = stub();
  const out = await withPath(gitDir, async () => {
    try {
      const r = await startRun({ homeDir: w.dirs.harness, agentId: 'claude', model: 'sonnet', cwd: w.dirs.project, task: 'x', wait: true,
        resolveAdapterImpl: id => ({ ...resolveExecutionAdapter(id), preflight: async () => ({ ok: true }) }), spawnImpl: s.spawnImpl, ...extra });
      await r.completion?.catch(() => {});
      return { ok: true };
    } catch (error) { return { ok: false, error }; }
  });
  return { ...out, spawns: s.spawns };
}
function viaExec(w, gitDir) {
  const spawns = [], err = [];
  const deps = { homeDir: w.dirs.harness, env: { PATH: `${STUBS}:${gitDir}` }, isModelExecutable: async () => true, stdin: [Buffer.from('work')],
    stderr: { write: c => { err.push(String(c)); } }, stdout: { write: () => {} },
    spawn: (command, args) => { spawns.push({ command, args }); const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
      setImmediate(() => { child.stdout.emit('data', Buffer.from('ok')); child.emit('close', 0, null); }); return child; } };
  const saved = process.exitCode;
  return withPath(gitDir, () => runTeamExecCli({ cwd: w.dirs.project, provider: 'claude', model: 'sonnet' }, deps)
    .then(code => { const exitCode = typeof code === 'number' ? code : (process.exitCode ?? 0); process.exitCode = saved; return { code: exitCode, spawns, err: err.join('') }; }));
}

for (const c of CASES) {
  test(`startRun: ${c.name}`, async () => {
    const w = await world(`ma3-run-${c.name.split('.')[0]}`);
    const r = await viaStartRun(w, c.git);
    if (c.legacy) { assert.equal(r.ok, true, r.error?.message); assert.equal(r.spawns.length, 1, 'verified non-repository continues legacy'); return; }
    assert.equal(r.ok, false, 'must be refused');
    assert.equal(r.error.code, 'LAUNCH_REFUSED');
    assert.equal(r.error.reason, 'PROJECT_RESOLUTION_FAILED');
    assert.equal(r.spawns.length, 0, 'zero spawns');
  });
  // team exec resolves the project with resolveProjectRoot (a Git repository is mandatory for it) and never reaches the startRun classifier:
  // whatever git answers, a non-repository result refuses before any spawn. Pinned so the exec route cannot become a legacy path.
  test(`team exec: ${c.name}`, async () => {
    const w = await world(`ma3-exec-${c.name.split('.')[0]}`);
    const r = await viaExec(w, c.git);
    assert.notEqual(r.code, 0);
    assert.equal(r.spawns.length, 0, 'zero spawns');
  });
}

test('startRun: an EIO of the root resolver is PROJECT_RESOLUTION_FAILED', async () => {
  const w = await world('ma3-eio');
  const eio = async () => { throw Object.assign(new Error('EIO: i/o error, lstat'), { code: 'EIO' }); };
  const r = await viaStartRun(w, CASES[1].git, { admissionDeps: { resolveRoot: eio } });
  assert.equal(r.ok, false);
  assert.equal(r.error.reason, 'PROJECT_RESOLUTION_FAILED');
  assert.equal(r.spawns.length, 0);
});
