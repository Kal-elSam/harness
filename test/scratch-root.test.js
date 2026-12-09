import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import { checkToolCall, guardDecision } from '../src/global/team/write-guard.js';
import { runCodexGuardHook } from '../src/global/hosts/codex-guard-hook.js';
import { launchLedgerPath } from '../src/global/team/launch-ledger.js';
import { readTeamRoute } from '../src/global/team/routing-input-cache.js';
import {
  EXECUTION_ID_ENV, SCRATCH_DIR_ENV, createScratchRoot, heldScratchRootCount, heldScratchRootFd, removeScratchRoot, resolveScratchRoot, scratchParentPath, scratchRootPath,
} from '../src/global/team/scratch-root.js';

// Lifecycle of the per-execution private scratch root: created at launch, verified before every scratch-only decision, removed at the end.
// Every test uses its own fake home; the real ~/.harness is never touched.
const fakeHome = t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'scratch-root-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
};
const modeOf = target => fs.lstatSync(target).mode & 0o777;
const idA = '11111111-1111-4111-8111-111111111111';
const idB = '22222222-2222-4222-8222-222222222222';

test('the root lives under the Kairo home, keyed by the execution id only', t => {
  const home = fakeHome(t);
  assert.equal(EXECUTION_ID_ENV, 'KAIRO_EXECUTION_ID');
  assert.equal(scratchRootPath(home, idA), path.join(home, '.harness', 'scratch', idA));
  assert.equal(scratchParentPath(home), path.join(home, '.harness', 'scratch'));
  for (const bad of [undefined, null, '', 'short', '../escape-1234', 'a/b-12345678', 'has space 1234', 'x'.repeat(65), 42]) {
    assert.equal(scratchRootPath(home, bad), null, String(bad));
  }
});

test('createScratchRoot makes a private 0700 directory owned by the current user, also under a permissive umask', t => {
  const home = fakeHome(t);
  const previous = process.umask(0);
  let root;
  try { root = createScratchRoot({ homeDir: home, executionId: idA }); } finally { process.umask(previous); }
  assert.equal(root, fs.realpathSync(scratchRootPath(home, idA)));
  const stat = fs.lstatSync(root);
  assert.ok(stat.isDirectory() && !stat.isSymbolicLink());
  assert.equal(stat.mode & 0o777, 0o700);
  assert.equal(stat.uid, process.getuid());
  assert.equal(modeOf(scratchParentPath(home)), 0o700);
  assert.deepEqual(fs.readdirSync(root), []);
});

test('createScratchRoot refuses an existing root, a symlinked parent and an invalid execution id; nothing is left behind', t => {
  const home = fakeHome(t);
  createScratchRoot({ homeDir: home, executionId: idA });
  assert.throws(() => createScratchRoot({ homeDir: home, executionId: idA }), /already exists/);
  assert.throws(() => createScratchRoot({ homeDir: home, executionId: '../x' }), /execution id/);
  assert.throws(() => createScratchRoot({ homeDir: undefined, executionId: idB }), /home/);
  const other = fakeHome(t);
  const elsewhere = fs.mkdtempSync(path.join(other, 'elsewhere-'));
  fs.mkdirSync(path.join(other, '.harness'));
  fs.symlinkSync(elsewhere, path.join(other, '.harness', 'scratch'));
  assert.throws(() => createScratchRoot({ homeDir: other, executionId: idB }), /scratch directory/);
  assert.deepEqual(fs.readdirSync(elsewhere), []);
});

test('resolveScratchRoot accepts only a private 0700 directory the current user owns', t => {
  const home = fakeHome(t);
  const root = createScratchRoot({ homeDir: home, executionId: idA });
  assert.deepEqual(resolveScratchRoot({ homeDir: home, executionId: idA }), { root });
  // Another execution has no root of its own: nothing is borrowed from a sibling.
  assert.match(resolveScratchRoot({ homeDir: home, executionId: idB }).reason, /missing/);
});

test('resolveScratchRoot rejects a root with mode 0755, a symlink, a missing root and a foreign owner', t => {
  const home = fakeHome(t);
  const root = createScratchRoot({ homeDir: home, executionId: idA });
  fs.chmodSync(root, 0o755);
  assert.match(resolveScratchRoot({ homeDir: home, executionId: idA }).reason, /0700/);
  fs.chmodSync(root, 0o770);
  assert.match(resolveScratchRoot({ homeDir: home, executionId: idA }).reason, /0700/);
  fs.chmodSync(root, 0o700);
  assert.deepEqual(resolveScratchRoot({ homeDir: home, executionId: idA }), { root });
  // Owned by someone else (the test cannot chown, so the current uid is injected as a different one).
  assert.match(resolveScratchRoot({ homeDir: home, executionId: idA, uid: process.getuid() + 1 }).reason, /owned/);
  // A symlink in place of the root, even one that points at a perfectly private directory.
  const target = fs.mkdtempSync(path.join(home, 'private-'));
  fs.chmodSync(target, 0o700);
  fs.rmSync(root, { recursive: true });
  fs.symlinkSync(target, root);
  assert.match(resolveScratchRoot({ homeDir: home, executionId: idA }).reason, /symlink/);
  fs.unlinkSync(root);
  assert.match(resolveScratchRoot({ homeDir: home, executionId: idA }).reason, /missing/);
  // A regular file where the root should be.
  fs.writeFileSync(root, 'x');
  assert.match(resolveScratchRoot({ homeDir: home, executionId: idA }).reason, /not a directory/);
});

test('resolveScratchRoot rejects a parent that is a symlink or is not private, and an unusable home or id', t => {
  const home = fakeHome(t);
  const root = createScratchRoot({ homeDir: home, executionId: idA });
  fs.chmodSync(scratchParentPath(home), 0o755);
  assert.match(resolveScratchRoot({ homeDir: home, executionId: idA }).reason, /parent/);
  fs.chmodSync(scratchParentPath(home), 0o700);
  assert.deepEqual(resolveScratchRoot({ homeDir: home, executionId: idA }), { root });
  assert.match(resolveScratchRoot({ homeDir: null, executionId: idA }).reason, /home/);
  assert.match(resolveScratchRoot({ homeDir: home, executionId: undefined }).reason, /execution identity/);
  assert.match(resolveScratchRoot({ homeDir: home, executionId: '../x' }).reason, /execution identity/);
  const moved = `${scratchParentPath(home)}-real`;
  fs.renameSync(scratchParentPath(home), moved);
  fs.symlinkSync(moved, scratchParentPath(home));
  assert.match(resolveScratchRoot({ homeDir: home, executionId: idA }).reason, /parent/);
});

test('removeScratchRoot removes the empty root this process created, is silent when nothing is there, and reports nothing left', t => {
  const home = fakeHome(t);
  const root = createScratchRoot({ homeDir: home, executionId: idA });
  assert.deepEqual(removeScratchRoot({ homeDir: home, executionId: idA }), { removed: true, leftovers: [] });
  assert.equal(fs.existsSync(root), false);
  assert.deepEqual(removeScratchRoot({ homeDir: home, executionId: idA }), { removed: true, leftovers: [] });
  assert.doesNotThrow(() => removeScratchRoot({ homeDir: home, executionId: '../x' }));
  assert.doesNotThrow(() => removeScratchRoot({ homeDir: null, executionId: idA }));
});

test('removeScratchRoot never deletes recursively: a root that holds entries is left in place and reported', t => {
  const home = fakeHome(t);
  const outside = fs.mkdtempSync(path.join(home, 'outside-'));
  fs.writeFileSync(path.join(outside, 'keep.txt'), 'keep');
  const root = createScratchRoot({ homeDir: home, executionId: idA });
  fs.mkdirSync(path.join(root, 'a', 'b'), { recursive: true });
  fs.writeFileSync(path.join(root, 'a', 'b', 'f.txt'), 'x');
  fs.symlinkSync(outside, path.join(root, 'link-out'));
  const result = removeScratchRoot({ homeDir: home, executionId: idA });
  assert.deepEqual(result, { removed: false, leftovers: [root] });
  assert.equal(fs.readFileSync(path.join(root, 'a', 'b', 'f.txt'), 'utf8'), 'x', 'nothing under the root was deleted');
  assert.deepEqual(fs.readdirSync(outside), ['keep.txt']);
});

test('removeScratchRoot leaves a root that was replaced by a directory holding a sentinel: the identity no longer matches', t => {
  const home = fakeHome(t);
  const root = createScratchRoot({ homeDir: home, executionId: idA });
  fs.rmSync(root, { recursive: true });
  fs.mkdirSync(root, { mode: 0o700 });
  fs.writeFileSync(path.join(root, 'sentinel.txt'), 'must survive');
  const result = removeScratchRoot({ homeDir: home, executionId: idA });
  assert.deepEqual(result, { removed: false, leftovers: [root] });
  assert.equal(fs.readFileSync(path.join(root, 'sentinel.txt'), 'utf8'), 'must survive');
});

test('removeScratchRoot leaves a root swapped for a symlink or an empty directory of another identity, and a sibling execution alone', t => {
  const home = fakeHome(t);
  const outside = fs.mkdtempSync(path.join(home, 'outside-'));
  fs.writeFileSync(path.join(outside, 'keep.txt'), 'keep');
  const rootA = createScratchRoot({ homeDir: home, executionId: idA });
  const rootB = createScratchRoot({ homeDir: home, executionId: idB });
  fs.writeFileSync(path.join(rootB, 'mine.txt'), 'b');
  fs.rmSync(rootA, { recursive: true });
  fs.symlinkSync(outside, rootA);
  assert.deepEqual(removeScratchRoot({ homeDir: home, executionId: idA }), { removed: false, leftovers: [rootA] });
  assert.equal(fs.lstatSync(rootA).isSymbolicLink(), true, 'the substituted entry is reported, not removed');
  assert.deepEqual(fs.readdirSync(outside), ['keep.txt']);
  assert.deepEqual(fs.readdirSync(rootB), ['mine.txt']);
  fs.unlinkSync(rootA);
  fs.mkdirSync(rootA, { mode: 0o700 }); // an empty directory that this process did not create
  assert.deepEqual(removeScratchRoot({ homeDir: home, executionId: idA }), { removed: false, leftovers: [rootA] });
  assert.equal(fs.existsSync(rootA), true);
});

// ---- Held descriptor: the root is held open from its creation until its cleanup, and closed exactly once on every path. ----
const isOpenFd = fd => { try { fs.fstatSync(fd); return true; } catch (error) { if (error?.code === 'EBADF') return false; throw error; } };
const heldNow = (home, id) => { const root = scratchRootPath(home, id); const fd = heldScratchRootFd(root); return { root, fd }; };

test('createScratchRoot holds a descriptor of the root, with the identity of the directory on disk, until the cleanup', t => {
  const home = fakeHome(t);
  const before = heldScratchRootCount();
  const root = createScratchRoot({ homeDir: home, executionId: idA });
  const { fd } = heldNow(home, idA);
  assert.ok(Number.isInteger(fd) && isOpenFd(fd), 'a descriptor is held');
  assert.equal(heldScratchRootCount(), before + 1);
  const onDisk = fs.lstatSync(root), held = fs.fstatSync(fd);
  assert.deepEqual([held.dev, held.ino], [onDisk.dev, onDisk.ino]);
  removeScratchRoot({ homeDir: home, executionId: idA });
  assert.equal(isOpenFd(fd), false, 'closed after the cleanup');
  assert.equal(heldScratchRootCount(), before);
});

test('the held descriptor is closed when removal succeeds, and a repeated removal neither throws nor closes again', t => {
  const home = fakeHome(t);
  const root = createScratchRoot({ homeDir: home, executionId: idA });
  const { fd } = heldNow(home, idA);
  const close = mock.method(fs, 'closeSync');
  t.after(() => close.mock.restore());
  assert.deepEqual(removeScratchRoot({ homeDir: home, executionId: idA }), { removed: true, leftovers: [] });
  assert.equal(fs.existsSync(root), false);
  assert.equal(isOpenFd(fd), false);
  assert.deepEqual(removeScratchRoot({ homeDir: home, executionId: idA }), { removed: true, leftovers: [] });
  assert.doesNotThrow(() => removeScratchRoot({ homeDir: home, executionId: idA }));
  assert.equal(close.mock.calls.filter(call => call.arguments[0] === fd).length, 1, 'closed exactly once');
});

test('the held descriptor is closed when the root is missing, swapped for a symlink, replaced by another directory, or not empty', t => {
  const home = fakeHome(t);
  const outside = fs.mkdtempSync(path.join(home, 'outside-'));
  const ids = ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'];
  const roots = ids.map(id => createScratchRoot({ homeDir: home, executionId: id }));
  const fds = ids.map(id => heldNow(home, id).fd);
  assert.ok(fds.every(isOpenFd));
  fs.rmdirSync(roots[0]); // missing
  fs.rmSync(roots[1], { recursive: true }); fs.symlinkSync(outside, roots[1]); // symlink
  fs.rmSync(roots[2], { recursive: true }); fs.mkdirSync(roots[2], { mode: 0o700 }); // another directory
  fs.writeFileSync(path.join(roots[3], 'held.txt'), 'x'); // non-empty: rmdir fails
  const results = ids.map(id => removeScratchRoot({ homeDir: home, executionId: id }));
  assert.deepEqual(results[0], { removed: true, leftovers: [] });
  for (const i of [1, 2, 3]) assert.deepEqual(results[i], { removed: false, leftovers: [roots[i]] }, ids[i]);
  assert.equal(fs.lstatSync(roots[1]).isSymbolicLink(), true);
  assert.deepEqual(fs.readdirSync(outside), []);
  assert.equal(fs.readFileSync(path.join(roots[3], 'held.txt'), 'utf8'), 'x');
  assert.ok(fds.every(fd => !isOpenFd(fd)), 'every descriptor is closed');
  for (const id of ids) assert.equal(heldScratchRootFd(scratchRootPath(home, id)), undefined);
  assert.doesNotThrow(() => ids.forEach(id => removeScratchRoot({ homeDir: home, executionId: id })));
});

test('a directory that replaces the root cannot reuse its identity while the descriptor is held', t => {
  const home = fakeHome(t);
  const root = createScratchRoot({ homeDir: home, executionId: idA });
  const { fd } = heldNow(home, idA);
  const original = fs.fstatSync(fd);
  fs.rmdirSync(root);
  fs.mkdirSync(root, { mode: 0o700 });
  const replacement = fs.lstatSync(root);
  assert.notDeepEqual([replacement.dev, replacement.ino], [original.dev, original.ino], 'the held inode is not freed, so it cannot be handed out again');
  assert.deepEqual(removeScratchRoot({ homeDir: home, executionId: idA }), { removed: false, leftovers: [root] });
  assert.equal(fs.existsSync(root), true);
  assert.equal(isOpenFd(fd), false);
});

test('createScratchRoot closes the descriptor and leaves nothing behind when it fails after the open', t => {
  const home = fakeHome(t);
  const before = heldScratchRootCount();
  const open = mock.method(fs, 'openSync');
  const fchmod = mock.method(fs, 'fchmodSync', () => { throw new Error('fchmod exploded'); });
  t.after(() => { open.mock.restore(); fchmod.mock.restore(); });
  assert.throws(() => createScratchRoot({ homeDir: home, executionId: idA }), /fchmod exploded/);
  const opened = open.mock.calls.map(call => call.result).filter(Number.isInteger);
  assert.equal(opened.length, 1);
  assert.equal(isOpenFd(opened[0]), false, 'the descriptor is closed');
  assert.equal(heldScratchRootCount(), before);
  assert.equal(fs.existsSync(scratchRootPath(home, idA)), false, 'the root is removed');
});

test('createScratchRoot holds no descriptor and leaves the root in place, unverified, when the open itself fails', t => {
  const home = fakeHome(t);
  const before = heldScratchRootCount();
  const open = mock.method(fs, 'openSync', () => { throw Object.assign(new Error('open refused'), { code: 'EACCES' }); });
  t.after(() => open.mock.restore());
  assert.throws(() => createScratchRoot({ homeDir: home, executionId: idA }), /open refused/);
  assert.equal(heldScratchRootCount(), before);
  const root = scratchRootPath(home, idA);
  assert.ok(fs.lstatSync(root).isDirectory() && !fs.lstatSync(root).isSymbolicLink(), 'no identity proof, so the root is not removed');
  assert.deepEqual(fs.readdirSync(root), []);
});

test('createScratchRoot closes the descriptor and leaves the root in place when the identity check fails after the open', t => {
  const home = fakeHome(t);
  const before = heldScratchRootCount();
  const open = mock.method(fs, 'openSync');
  // The descriptor reports an identity that is not the one of the path: the identity is unproven for the whole failed creation.
  const realFstat = fs.fstatSync;
  const fstat = mock.method(fs, 'fstatSync', (target, ...rest) => {
    const stat = realFstat(target, ...rest);
    return open.mock.calls.some(call => call.result === target) ? Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { ino: stat.ino + 1 }) : stat;
  });
  t.after(() => { open.mock.restore(); fstat.mock.restore(); });
  assert.throws(() => createScratchRoot({ homeDir: home, executionId: idA }), /replaced while it was being opened/);
  const opened = open.mock.calls.map(call => call.result).filter(Number.isInteger);
  assert.equal(opened.length, 1);
  fstat.mock.restore();
  assert.equal(isOpenFd(opened[0]), false, 'the descriptor is closed');
  assert.equal(heldScratchRootCount(), before);
  const root = scratchRootPath(home, idA);
  assert.ok(fs.lstatSync(root).isDirectory() && !fs.lstatSync(root).isSymbolicLink(), 'the root is left in place');
});

test('team exec holds no scratch descriptor once the launch ends, after a success and after a failing child', async t => {
  const before = heldScratchRootCount();
  for (const code of [0, 3]) {
    const w = execWorld(t, { code });
    await seatedExec(execOptions(w.home, 'Test Repro Runner'), w.deps);
    assert.equal(heldScratchRootCount(), before, `code ${code}`);
  }
});

// ---- Guard behavior: a scratch-only role may write only inside the private root of its own execution. ----
const role = 'Test Repro Runner';
const idC = '33333333-3333-4333-8333-333333333333';
const shellQuote = value => `'${value.replace(/'/g, `'\\''`)}'`;
const world = t => {
  const home = fakeHome(t);
  const rootA = createScratchRoot({ homeDir: home, executionId: idA });
  const rootB = createScratchRoot({ homeDir: home, executionId: idB });
  const decide = (input, context) => checkToolCall({ host: 'codex', role, ...input }, context);
  return { home, rootA, rootB, own: { homeDir: home, executionId: idA }, decide };
};
// The same four forms for every case: the Write tool and the Bash redirect, tee and cp forms.
const forms = (target, source) => [
  ['Write', { tool: 'Write', paths: [target] }],
  ['redirect', { tool: 'Bash', command: `echo x > ${shellQuote(target)}` }],
  ['tee', { tool: 'Bash', command: `echo x | tee ${shellQuote(target)}` }],
  ['cp', { tool: 'Bash', command: `cp ${shellQuote(source)} ${shellQuote(target)}` }],
];
const expectAll = (w, context, target, allowed, source = path.join(w.rootA, 'in.txt')) => {
  for (const [form, input] of forms(target, source)) assert.equal(w.decide(input, context).allow, allowed, `${form}: ${target}`);
};

test('guard: a scratch-only write inside the root of its own execution is allowed, including a not-yet-existing nested path', t => {
  const w = world(t);
  expectAll(w, w.own, path.join(w.rootA, 'out.txt'), true);
  expectAll(w, w.own, path.join(w.rootA, 'new', 'nested', 'out.txt'), true);
  expectAll(w, w.own, w.rootA, false); // the root itself is never a target
  expectAll(w, w.own, `${w.rootA}/`, false);
});

test('guard: execution A cannot write into the root of execution B, directly or through a symlink', t => {
  const w = world(t);
  expectAll(w, w.own, path.join(w.rootB, 'out.txt'), false);
  expectAll(w, w.own, `${w.rootA}-evil/out.txt`, false);
  fs.symlinkSync(w.rootB, path.join(w.rootA, 'to-b'));
  expectAll(w, w.own, path.join(w.rootA, 'to-b', 'out.txt'), false);
  // Execution B sees the mirror image: its own root works, A's does not.
  const asB = { homeDir: w.home, executionId: idB };
  expectAll(w, asB, path.join(w.rootB, 'out.txt'), true, path.join(w.rootB, 'in.txt'));
  expectAll(w, asB, path.join(w.rootA, 'out.txt'), false, path.join(w.rootB, 'in.txt'));
  assert.equal(w.decide({ tool: 'Bash', command: `rm -rf ${shellQuote(w.rootB)}` }, w.own).allow, false);
  assert.equal(w.decide({ tool: 'Bash', command: `rm -rf ${shellQuote(path.join(w.rootB, 'x'))}` }, w.own).allow, false);
});

test('guard: the shared OS temp directory is no longer an authorization root, and neither is /tmp', t => {
  const w = world(t);
  const shared = [os.tmpdir(), fs.realpathSync(os.tmpdir()), '/tmp', '/private/tmp'];
  for (const dir of shared) expectAll(w, w.own, path.join(dir, 'kairo-shared-probe.txt'), false);
  // The fake home lives under the OS temp directory: that proximity grants nothing outside the execution root.
  expectAll(w, w.own, path.join(w.home, 'sibling.txt'), false);
  expectAll(w, w.own, path.join(path.dirname(w.rootA), 'sibling.txt'), false);
});

test('guard: without an execution identity every scratch-only write is denied, with a reason that says so', t => {
  const w = world(t);
  for (const context of [undefined, {}, { homeDir: w.home }, { homeDir: w.home, executionId: undefined }, { homeDir: w.home, executionId: '' },
    { homeDir: w.home, executionId: '../x' }, { executionId: idA }, { homeDir: null, executionId: idA }]) {
    expectAll(w, context, path.join(w.rootA, 'out.txt'), false);
    expectAll(w, context, path.join(fs.realpathSync(os.tmpdir()), 'out.txt'), false);
  }
  const reason = w.decide({ tool: 'Write', paths: [path.join(w.rootA, 'out.txt')] }, { homeDir: w.home }).reason;
  assert.match(reason, /no valid execution identity/);
  const bash = w.decide({ tool: 'Bash', command: `echo x > ${shellQuote(path.join(w.rootA, 'out.txt'))}` }, { homeDir: w.home }).reason;
  assert.match(bash, /no valid execution identity/);
});

test('guard: a missing, non-private, foreign or symlinked root denies every scratch-only write', t => {
  const w = world(t);
  const target = path.join(w.rootA, 'out.txt');
  // Missing: an identity Kairo never created a root for.
  expectAll(w, { homeDir: w.home, executionId: idC }, path.join(scratchRootPath(w.home, idC), 'out.txt'), false);
  assert.match(w.decide({ tool: 'Write', paths: [target] }, { homeDir: w.home, executionId: idC }).reason, /missing/);
  // Mode 0755.
  fs.chmodSync(w.rootA, 0o755);
  expectAll(w, w.own, target, false);
  assert.match(w.decide({ tool: 'Write', paths: [target] }, w.own).reason, /0700/);
  fs.chmodSync(w.rootA, 0o700);
  expectAll(w, w.own, target, true);
  // The root removed after it was verified once: the next call finds it missing.
  fs.rmSync(w.rootA, { recursive: true });
  expectAll(w, w.own, target, false);
  // A symlink to a private directory in place of the root.
  const real = fs.mkdtempSync(path.join(w.home, 'real-'));
  fs.chmodSync(real, 0o700);
  fs.symlinkSync(real, w.rootA);
  expectAll(w, w.own, path.join(real, 'out.txt'), false);
  expectAll(w, w.own, target, false);
  assert.match(w.decide({ tool: 'Write', paths: [target] }, w.own).reason, /symlink/);
  // A symlinked parent directory.
  const moved = `${scratchParentPath(w.home)}-moved`;
  fs.unlinkSync(w.rootA);
  fs.renameSync(scratchParentPath(w.home), moved);
  fs.symlinkSync(moved, scratchParentPath(w.home));
  expectAll(w, { homeDir: w.home, executionId: idB }, path.join(moved, idB, 'out.txt'), false);
  expectAll(w, { homeDir: w.home, executionId: idB }, path.join(scratchParentPath(w.home), idB, 'out.txt'), false);
});

test('guard: /dev/null is the only target that needs no root', t => {
  const w = world(t);
  fs.chmodSync(w.rootA, 0o755);
  for (const context of [undefined, {}, { homeDir: w.home, executionId: idC }, w.own, { homeDir: w.home, executionId: '../x' }]) {
    expectAll(w, context, '/dev/null', true, '/dev/null'); // cp reads its source under the same rule, so the source is /dev/null too
    assert.equal(w.decide({ tool: 'Bash', command: 'echo x > /dev/null 2>&1' }, context).allow, true);
  }
  assert.equal(w.decide({ tool: 'Bash', command: 'rm -f /dev/null' }, w.own).allow, false);
});

test('guard: the identity and the root come only from the trusted context, never from the tool call', t => {
  const w = world(t);
  const target = path.join(w.rootA, 'out.txt');
  // A claim carried by the payload is ignored, whatever its name.
  for (const claim of [{ executionId: idA }, { scratchRoot: w.rootA }, { env: { [EXECUTION_ID_ENV]: idA } }, { cwd: w.rootA }]) {
    assert.equal(w.decide({ tool: 'Write', paths: [target], ...claim }, { homeDir: w.home }).allow, false, JSON.stringify(claim));
    assert.equal(w.decide({ tool: 'Write', paths: [path.join(w.rootB, 'x')], ...claim }, w.own).allow, false, JSON.stringify(claim));
  }
  // An environment assignment inside the agent's own command neither redirects the root nor is accepted.
  for (const command of [`${EXECUTION_ID_ENV}=${idB} echo x > ${shellQuote(path.join(w.rootB, 'x'))}`, `env ${EXECUTION_ID_ENV}=${idB} tee ${shellQuote(path.join(w.rootB, 'x'))}`,
    `KAIRO_SCRATCH_DIR=${w.rootB} echo x > ${shellQuote(path.join(w.rootB, 'x'))}`]) {
    assert.equal(w.decide({ tool: 'Bash', command }, w.own).allow, false, command);
  }
});

test('guard: a denial inside a live root names the root, so the agent can find where it may write', t => {
  const w = world(t);
  const reason = w.decide({ tool: 'Write', paths: ['/etc/kairo-x'] }, w.own).reason;
  assert.ok(reason.includes(w.rootA), reason);
  const bash = w.decide({ tool: 'Bash', command: 'echo x > /etc/kairo-x' }, w.own).reason;
  assert.ok(bash.includes(w.rootA), bash);
});

test('guard: every other role keeps its previous decisions, with or without an execution identity', t => {
  const w = world(t);
  const calls = [
    ['Builder', { tool: 'Write', paths: ['src/a.js'] }], ['Builder', { tool: 'Bash', command: 'echo x > /etc/y' }],
    ['Documenter', { tool: 'Write', paths: ['docs/a.md'] }], ['Documenter', { tool: 'Write', paths: [path.join(w.rootA, 'x')] }],
    ['Documenter', { tool: 'Bash', command: 'echo x > /tmp/ok' }], ['Documenter', { tool: 'Bash', command: 'echo x > src/a.js' }],
    ['Reviewer', { tool: 'Write', paths: [path.join(w.rootA, 'x')] }], ['Reviewer', { tool: 'Bash', command: 'echo x > /tmp/ok' }],
    ['Reviewer', { tool: 'Bash', command: `cp a ${path.join(w.rootA, 'dst')}` }], ['Reviewer', { tool: 'Bash', command: 'git status' }],
    ['Master Orchestrator', { tool: 'Bash', command: 'echo x > /private/tmp/scratchpad/out' }], [undefined, { tool: 'Write', paths: ['/tmp/x'] }],
  ];
  for (const [r, input] of calls) {
    const bare = checkToolCall({ host: 'codex', role: r, ...input });
    for (const context of [undefined, {}, w.own, { homeDir: w.home, executionId: idC }]) {
      assert.deepEqual(checkToolCall({ host: 'codex', role: r, ...input }, context), bare, `${r} ${JSON.stringify(input)}`);
    }
  }
});

test('guardDecision passes the trusted context to the guard and never reads an identity from the payload', async t => {
  const w = world(t);
  const input = { host: 'codex', role, tool: 'Write', paths: [path.join(w.rootA, 'out.txt')], executionId: idA };
  assert.equal((await guardDecision(input, { homeDir: w.home, cwd: w.home, executionId: idA })).allow, true);
  assert.equal((await guardDecision(input, { homeDir: w.home, cwd: w.home })).allow, false);
  assert.equal((await guardDecision(input, { homeDir: w.home, cwd: w.home, executionId: idB })).allow, false);
});

// ---- Public entry points: the CLI reads the identity from its own environment; the Codex hook inherits it from its host. ----
const cli = (w, env, payload) => spawnSync(process.execPath, ['bin/kairo.js', 'team', 'guard', '--json'], {
  input: JSON.stringify(payload), encoding: 'utf8', env: { ...process.env, HARNESS_HOME: w.home, ...env },
});
test('kairo team guard resolves the root from KAIRO_EXECUTION_ID in its own environment, and fails closed without it', t => {
  const w = world(t);
  const write = target => ({ host: 'codex', role, tool: 'Write', paths: [target] });
  const own = cli(w, { [EXECUTION_ID_ENV]: idA }, write(path.join(w.rootA, 'out.txt')));
  assert.equal(own.status, 0, own.stderr);
  assert.equal(JSON.parse(own.stdout).allow, true);
  const other = cli(w, { [EXECUTION_ID_ENV]: idA }, write(path.join(w.rootB, 'out.txt')));
  assert.equal(other.status, 1);
  assert.equal(JSON.parse(other.stdout).allow, false);
  const bare = { ...process.env, HARNESS_HOME: w.home };
  delete bare[EXECUTION_ID_ENV];
  const none = spawnSync(process.execPath, ['bin/kairo.js', 'team', 'guard', '--json'], { input: JSON.stringify(write(path.join(w.rootA, 'out.txt'))), encoding: 'utf8', env: bare });
  assert.equal(none.status, 1);
  assert.match(JSON.parse(none.stdout).reason, /no valid execution identity/);
  const shared = cli(w, { [EXECUTION_ID_ENV]: idA }, write(path.join(os.tmpdir(), 'kairo-shared-probe.txt')));
  assert.equal(shared.status, 1);
  const claimed = cli(w, {}, { ...write(path.join(w.rootA, 'out.txt')), executionId: idA });
  assert.equal(claimed.status, 1);
});

test('the Codex guard hook inherits the identity its host gave it and the scratch-only decision follows it', t => {
  const w = world(t);
  const previous = { id: process.env[EXECUTION_ID_ENV], home: process.env.HARNESS_HOME };
  const hook = (agent, target) => runCodexGuardHook({ hook_event_name: 'PreToolUse', agent_type: agent, tool_name: 'Write', tool_input: { file_path: target } });
  try {
    process.env.HARNESS_HOME = w.home;
    process.env[EXECUTION_ID_ENV] = idA;
    assert.deepEqual(hook(role, path.join(w.rootA, 'out.txt')), {});
    assert.equal(hook(role, path.join(w.rootB, 'out.txt')).hookSpecificOutput?.permissionDecision, 'deny');
    delete process.env[EXECUTION_ID_ENV];
    assert.equal(hook(role, path.join(w.rootA, 'out.txt')).hookSpecificOutput?.permissionDecision, 'deny');
    // A role that is not scratch-only is decided as before.
    assert.equal(hook('Builder', '/etc/kairo-probe').hookSpecificOutput, undefined);
  } finally {
    for (const [key, value] of [[EXECUTION_ID_ENV, previous.id], ['HARNESS_HOME', previous.home]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

// ---- Contained Claude launches (L1): the fake srt world every team exec test of a Claude read-only or scratch-only role runs in. ----
// Fake srt, claude and node executables in a disposable directory, plus the same allow/deny rule the real srt profile expresses, applied to
// real temporary files. No model, no real srt, no real home. `probes` records every write the fake sandbox let through or refused.
const containmentWorld = t => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'scratch-contain-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const bin = path.join(base, 'bin'), claudeHome = path.join(base, 'claude-home'), claudeTemp = path.join(base, 'claude-tmp'), otherTemp = path.join(base, 'other-tmp');
  for (const dir of [bin, path.join(claudeHome, '.claude'), claudeTemp, otherTemp]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(claudeHome, '.claude.json'), '{}');
  const [srtPath, claudePath, nodePath] = ['srt', 'claude', 'node'].map(name => {
    const file = path.join(bin, name);
    fs.writeFileSync(file, `#!/bin/sh\n# fake ${name} ${base}\nexit 0\n`);
    fs.chmodSync(file, 0o755);
    return file;
  });
  const probes = [], state = { leak: false };
  const allowed = (target, settings) => {
    if (state.leak) return true; // a sandbox that fails to deny: the canary must refuse
    const inside = parent => target === parent || target.startsWith(`${parent}/`);
    const glob = pattern => (pattern.includes('*') ? new RegExp(`^${pattern.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*/g, '[^/]*')}$`).test(target) : inside(pattern));
    return settings.filesystem.allowWrite.some(inside) && !settings.filesystem.denyWrite.some(glob);
  };
  const run = async (command, args) => {
    const viaNode = command === fs.realpathSync(nodePath) && args.length > 1;
    const cmd = viaNode ? args[0] : command, rest = viaNode ? args.slice(1) : args;
    if (command === fs.realpathSync(nodePath) && args.length === 1) return { status: 0, stdout: `${process.version}\n` };
    if (cmd.endsWith('/claude')) return { status: 0, stdout: '2.1.328 (Claude Code)\n' };
    if (rest[0] === '--version') return { status: 0, stdout: '0.0.83\n' };
    const settings = JSON.parse(fs.readFileSync(rest[1], 'utf8'));
    const [inner, ...tail] = rest.slice(3);
    if (inner === '/bin/echo') return { status: 0, stdout: 'kairo-control-ok\n' };
    const out = {};
    for (const [name, target] of Object.entries(JSON.parse(tail.at(-1)))) {
      if (allowed(target, settings)) { fs.writeFileSync(target, 'canary', { flag: 'wx' }); out[name] = 'ok'; } else out[name] = 'denied:EPERM';
      probes.push([name, target, out[name]]);
    }
    return { status: 0, stdout: `kairo-write-probe:${JSON.stringify(out)}\n` };
  };
  // The trusted-path walk checks every ancestor up to `/`: real lstat inside the disposable base, a root-owned 0755 directory above it.
  const pathTrust = {
    lstatSync: target => {
      const real = fs.lstatSync(target);
      const inside = target === base || target.startsWith(`${base}/`);
      return Object.assign(Object.create(Object.getPrototypeOf(real)), real, inside ? {} : { uid: 0, gid: 0, mode: (real.mode & ~0o7777) | 0o755 });
    },
    readlinkSync: fs.readlinkSync, accessSync: fs.accessSync, uid: process.getuid()
  };
  const containmentDeps = { platform: 'darwin', homeDir: claudeHome, claudeTempDir: claudeTemp, tempDir: otherTemp, srtPath, claudePath, nodePath, env: { PATH: bin }, run, pathTrust };
  return { base, containmentDeps, probes, state, claudeTemp };
};

// ---- Launch lifecycle: `kairo team exec` creates the root for a scratch-only role before the spawn and removes it after the child ends. ----
const execModel = 'claude-sonnet-5-5';
const seatedExec = async (options, deps) => (await import('../src/global/team/team-exec.js')).runTeamExecCli(options, {
  readTeamRoute: async (args, d) => args.launchProtocol !== undefined ? readTeamRoute(args, d)
    : { decision: 'ROUTED', role: args.role, provider: options.provider, model: { modelId: options.model } }, ...deps });
// A hermetic exec world: the child is a fake that records its environment and the state of the scratch root at the instant of the spawn.
const execWorld = (t, { prompt = 'do the work\n', code = 0, spawnError } = {}) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'scratch-exec-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const project = path.join(home, 'project');
  fs.mkdirSync(project);
  const contain = containmentWorld(t);
  const spawned = [], errors = [];
  const deps = {
    homeDir: home, resolveRoot: async () => project, stdin: Readable.from([prompt]), stdout: { write: () => true }, stderr: { write: x => errors.push(String(x)) },
    env: { HOME: home, HARNESS_HOME: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), PATH: '/usr/bin:/bin' },
    isModelExecutable: async () => true, readCatalogs: async () => [], requireSubscriptionSession: false,
    containmentDeps: contain.containmentDeps, verifyCodexReadOnlySandbox: async () => ({ verified: true }),
    spawn: (command, args, options) => {
      const id = options.env[EXECUTION_ID_ENV];
      const root = id ? scratchRootPath(home, id) : null;
      let state = null;
      if (root) { try { const stat = fs.lstatSync(root); state = { mode: stat.mode & 0o777, uid: stat.uid, directory: stat.isDirectory() && !stat.isSymbolicLink() }; } catch { state = 'missing'; } }
      spawned.push({ command, args, options, env: options.env, id, root, state });
      if (spawnError) throw spawnError;
      const child = new EventEmitter();
      child.stdout = new PassThrough(); child.stderr = new PassThrough();
      queueMicrotask(() => { child.stdout.end('answer\n'); child.stderr.end(''); child.emit('close', code, null); });
      return child;
    },
  };
  return { home, project, deps, spawned, errors, contain };
};
const execOptions = (home, role) => ({ provider: 'claude', model: execModel, cwd: path.join(home, 'project'), ...(role ? { role } : {}) });
const ledgerRows = home => fs.readFileSync(launchLedgerPath(home, path.join(home, 'project')), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));

test('team exec gives a scratch-only role a private root keyed by the execution id its ledger rows carry, and removes it when the child ends', async t => {
  const w = execWorld(t);
  assert.equal(await seatedExec(execOptions(w.home, 'Test Repro Runner'), w.deps), 0, w.errors.join(''));
  assert.equal(w.spawned.length, 1);
  const [call] = w.spawned;
  assert.match(call.id, /^[A-Za-z0-9-]{8,64}$/);
  assert.equal(call.env[SCRATCH_DIR_ENV], path.join(fs.realpathSync(scratchParentPath(w.home)), call.id)); // the canonical root, informational for the agent
  assert.deepEqual(call.state, { mode: 0o700, uid: process.getuid(), directory: true });
  // The identity is the one of the launch ledger: the same id on the launch row and on the outcome row.
  const rows = ledgerRows(w.home);
  assert.ok(rows.length >= 2 && rows.every(row => row.executionId === call.id), JSON.stringify(rows.map(row => row.executionId)));
  assert.equal(fs.existsSync(call.root), false, 'the root is removed once the child ended');
  assert.equal(fs.existsSync(scratchParentPath(w.home)), true);
  assert.deepEqual(fs.readdirSync(scratchParentPath(w.home)), []);
});

test('team exec: the identity the supervisor hands the child is what the guard of that child resolves, end to end', async t => {
  const w = execWorld(t);
  let verdicts;
  const spawn = w.deps.spawn;
  w.deps.spawn = (command, args, options) => {
    const own = path.join(scratchRootPath(w.home, options.env[EXECUTION_ID_ENV]), 'out.txt');
    const other = path.join(scratchRootPath(w.home, idB), 'out.txt');
    const ask = target => JSON.parse(spawnSync(process.execPath, ['bin/kairo.js', 'team', 'guard', '--json'], {
      input: JSON.stringify({ host: 'codex', role, tool: 'Write', paths: [target] }), encoding: 'utf8', env: options.env }).stdout).allow;
    createScratchRoot({ homeDir: w.home, executionId: idB });
    verdicts = { own: ask(own), other: ask(other), shared: ask(path.join(os.tmpdir(), 'kairo-shared-probe.txt')) };
    return spawn(command, args, options);
  };
  assert.equal(await seatedExec(execOptions(w.home, 'Test Repro Runner'), w.deps), 0, w.errors.join(''));
  assert.deepEqual(verdicts, { own: true, other: false, shared: false });
});

test('team exec: two executions never share a root', async t => {
  const w = execWorld(t);
  for (let run = 0; run < 2; run++) {
    w.deps.stdin = Readable.from(['do the work\n']);
    assert.equal(await seatedExec(execOptions(w.home, 'Test Repro Runner'), w.deps), 0, w.errors.join(''));
  }
  assert.equal(w.spawned.length, 2);
  assert.notEqual(w.spawned[0].id, w.spawned[1].id);
  assert.notEqual(w.spawned[0].root, w.spawned[1].root);
});

test('team exec removes the root after a failing child and after a spawn error', async t => {
  const failing = execWorld(t, { code: 3 });
  assert.equal(await seatedExec(execOptions(failing.home, 'Test Repro Runner'), failing.deps), 3, failing.errors.join(''));
  assert.ok(failing.spawned[0].root && failing.spawned[0].state?.directory, 'the root existed while the child ran');
  assert.equal(fs.existsSync(failing.spawned[0].root), false);
  const broken = execWorld(t, { spawnError: new Error('spawn exploded') });
  assert.notEqual(await seatedExec(execOptions(broken.home, 'Test Repro Runner'), broken.deps), 0);
  assert.equal(broken.spawned.length, 1);
  assert.ok(broken.spawned[0].root && broken.spawned[0].state?.directory, 'the root existed at the spawn');
  assert.equal(fs.existsSync(broken.spawned[0].root), false);
});

test('team exec: a failing relay flush still removes the scratch root, and the original error stays primary', async t => {
  const codexOptions = home => ({ provider: 'codex', model: 'gpt-6.1-sol', cwd: home, role: 'Test Repro Runner' });
  // The child writes unterminated stderr text, so the relay holds it until the final flush; only that flush writes the marker and fails.
  const world = (finish) => {
    const w = execWorld(t);
    w.deps.spawn = (command, args, options) => {
      w.spawned.push({ root: scratchRootPath(w.home, options.env[EXECUTION_ID_ENV]) });
      const child = new EventEmitter();
      child.stdout = new PassThrough(); child.stderr = new PassThrough();
      queueMicrotask(() => { child.stderr.write('flush-marker without newline'); finish(child); });
      return child;
    };
    w.deps.stderr = { write: x => { if (String(x).includes('flush-marker')) throw new Error('relay flush failed'); w.errors.push(String(x)); } };
    return w;
  };
  const ok = world(child => { child.stdout.end('answer\n'); child.emit('close', 0, null); });
  await seatedExec(codexOptions(ok.home), ok.deps).catch(() => {});
  assert.equal(ok.spawned.length, 1);
  assert.equal(fs.existsSync(ok.spawned[0].root), false, 'cleanup ran although the flush failed');
  const failed = world(child => child.emit('error', new Error('child boom')));
  await seatedExec(codexOptions(failed.home), failed.deps).catch(() => {});
  assert.equal(failed.spawned.length, 1);
  assert.equal(fs.existsSync(failed.spawned[0].root), false, 'cleanup ran after the failure');
  assert.match(failed.errors.join(''), /child boom/, 'the original error is the one reported');
  assert.doesNotMatch(failed.errors.join(''), /relay flush failed/, 'a flush failure never replaces the original error');
});

test('team exec refuses the launch, spawning nothing, when the root of that execution already exists', async t => {
  // Codex (no OS containment): the root is created after the launch row, so the recorded launch is closed as failed.
  const w = execWorld(t, { prompt: `Kairo-Execution-Id: ${idC}\ndo the work\n` });
  const existing = createScratchRoot({ homeDir: w.home, executionId: idC });
  fs.writeFileSync(path.join(existing, 'left-over.txt'), 'x');
  const codex = { provider: 'codex', model: 'gpt-6.1-sol', cwd: w.project, role: 'Test Repro Runner' };
  assert.notEqual(await seatedExec(codex, w.deps), 0);
  assert.equal(w.spawned.length, 0);
  assert.match(w.errors.join(''), /already exists/);
  assert.deepEqual(fs.readdirSync(existing), ['left-over.txt']); // the refused launch removes nothing it did not create
  const row = ledgerRows(w.home).at(-1);
  assert.equal(row.executionId, idC);
  assert.equal(row.status, 'failed'); // the recorded launch is closed, never left pending
});

// The temp area of one test: TMPDIR points at a disposable directory, so every private directory a contained launch makes (the auxiliary
// directory, the per-run srt settings) is observable, and nothing outside it is ever scanned.
const withTempArea = async (w, body) => {
  const area = path.join(w.home, 'temp-area');
  fs.mkdirSync(area);
  const saved = process.env.TMPDIR;
  process.env.TMPDIR = area;
  try { return await body(area); } finally { if (saved === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = saved; }
};

test('team exec (Claude, contained): an existing root of that execution refuses the launch before any ledger row or spawn, and removes nothing it did not create', async t => {
  const w = execWorld(t, { prompt: `Kairo-Execution-Id: ${idC}\ndo the work\n` });
  const existing = createScratchRoot({ homeDir: w.home, executionId: idC });
  fs.writeFileSync(path.join(existing, 'left-over.txt'), 'x');
  await withTempArea(w, async area => {
    assert.notEqual(await seatedExec(execOptions(w.home, 'Test Repro Runner'), w.deps), 0);
    assert.deepEqual(fs.readdirSync(area), [], 'no auxiliary directory is left behind');
  });
  assert.equal(w.spawned.length, 0);
  assert.match(w.errors.join(''), /Nothing was launched/);
  assert.match(w.errors.join(''), /already exists/);
  assert.deepEqual(fs.readdirSync(existing), ['left-over.txt']);
});

test('team exec leaves every other role and a role-less launch exactly as before: no identity variable, no root', async t => {
  for (const role of ['Builder', 'Documenter', 'Reviewer', undefined]) {
    const w = execWorld(t);
    assert.equal(await seatedExec(execOptions(w.home, role), w.deps), 0, `${role}: ${w.errors.join('')}`);
    assert.equal(w.spawned.length, 1, String(role));
    assert.equal(EXECUTION_ID_ENV in w.spawned[0].env, false, String(role));
    assert.equal(SCRATCH_DIR_ENV in w.spawned[0].env, false, String(role));
    assert.equal(fs.existsSync(scratchParentPath(w.home)), false, String(role));
  }
});

// ---- Contained Claude launches under `kairo team exec` (L1): read-only and scratch-only roles run under srt, deny-by-default writes. ----
/** Spawn double that records, AT the instant of the spawn, what the contained profile grants and which private directories exist. */
const containedSpawn = (w, { hang = false, code = 0 } = {}) => {
  const seen = [];
  w.deps.spawn = (command, args, options) => {
    const settingsFile = args[1] === '--settings' ? args[2] : null;
    seen.push({
      command, args, env: options.env, cwd: options.cwd, settingsFile,
      settings: settingsFile && fs.existsSync(settingsFile) ? JSON.parse(fs.readFileSync(settingsFile, 'utf8')) : null,
      auxExists: options.env.TMPDIR ? fs.existsSync(options.env.TMPDIR) : false,
      scratchExists: options.env[SCRATCH_DIR_ENV] ? fs.existsSync(options.env[SCRATCH_DIR_ENV]) : false
    });
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    if (hang) child.kill = signal => { setImmediate(() => { child.stdout.end(''); child.stderr.end(''); child.emit('close', null, signal); }); return true; };
    else queueMicrotask(() => { child.stdout.end('answer\n'); child.stderr.end(''); child.emit('close', code, null); });
    return child;
  };
  return seen;
};

test('team exec (Claude): a read-only role runs under srt with deny-by-default writes: only its private auxiliary directory and /dev/null, never the project, the home or a scratch root', async t => {
  const w = execWorld(t);
  const seen = containedSpawn(w);
  await withTempArea(w, async area => {
    assert.equal(await seatedExec(execOptions(w.home, 'Explorer'), w.deps), 0, w.errors.join(''));
    assert.equal(seen.length, 1);
    const [call] = seen;
    assert.equal(call.command, w.contain.containmentDeps.nodePath ? fs.realpathSync(w.contain.containmentDeps.nodePath) : '', 'the pinned node runs srt');
    assert.notEqual(call.command, '/usr/bin/sandbox-exec', 'never the allow-default sandbox-exec profile');
    assert.equal(call.args[0], fs.realpathSync(w.contain.containmentDeps.srtPath));
    assert.equal(call.args[3], '--');
    assert.equal(call.args[4], fs.realpathSync(w.contain.containmentDeps.claudePath));
    const claudeArgs = call.args.slice(5);
    assert.equal(claudeArgs[claudeArgs.indexOf('--tools') + 1], 'Read,Grep,Glob');
    assert.equal(claudeArgs[claudeArgs.indexOf('--disallowedTools') + 1], 'Edit,Write,NotebookEdit,Bash');
    assert.equal(claudeArgs.at(-1), 'do the work\n');
    const aux = call.env.TMPDIR;
    assert.equal(path.dirname(aux), fs.realpathSync(area), 'the auxiliary directory lives in the temp area');
    assert.deepEqual(call.settings.filesystem.allowWrite, [aux, '/dev/null']);
    for (const never of [w.project, w.home, w.contain.containmentDeps.homeDir, scratchParentPath(w.home)]) assert.equal(call.settings.filesystem.allowWrite.includes(never), false, never);
    assert.equal(call.auxExists, true);
    assert.equal(EXECUTION_ID_ENV in call.env, false, 'a read-only role gets no scratch identity');
    assert.equal(fs.existsSync(aux), false, 'the auxiliary directory is removed when the child ends');
    assert.equal(fs.existsSync(call.settingsFile), false, 'the per-run settings file is removed');
    assert.deepEqual(fs.readdirSync(area), []);
    assert.equal(fs.existsSync(scratchParentPath(w.home)), false, 'no scratch root exists for a read-only role');
  });
  assert.ok(w.contain.probes.some(([name, , outcome]) => name === 'cwdWrite' && outcome === 'denied:EPERM'), 'the canary proved the project write denied');
  assert.deepEqual(fs.readdirSync(w.project), [], 'nothing was written in the project');
});

test('team exec (Claude): a scratch-only role may write only its own scratch root (and the auxiliary directory); another execution\'s root is not granted', async t => {
  const w = execWorld(t);
  const seen = containedSpawn(w);
  const otherRoot = createScratchRoot({ homeDir: w.home, executionId: idB });
  await withTempArea(w, async area => {
    assert.equal(await seatedExec(execOptions(w.home, 'Test Repro Runner'), w.deps), 0, w.errors.join(''));
    const [call] = seen;
    const scratch = call.env[SCRATCH_DIR_ENV];
    assert.equal(scratch, path.join(fs.realpathSync(scratchParentPath(w.home)), call.env[EXECUTION_ID_ENV]));
    assert.deepEqual(call.settings.filesystem.allowWrite, [call.env.TMPDIR, scratch, '/dev/null']);
    assert.equal(call.settings.filesystem.allowWrite.includes(otherRoot), false, 'the sibling execution is not granted');
    assert.equal(call.settings.filesystem.allowWrite.includes(scratchParentPath(w.home)), false, 'the scratch parent is not granted');
    assert.equal(call.settings.filesystem.allowWrite.includes(w.project), false);
    assert.equal(call.args.slice(5).includes('Bash') || call.args.slice(5).join(' ').includes('Read,Grep,Glob,Edit,Write,Bash'), true, 'the shell role keeps its Bash because srt confines it');
    assert.equal(call.scratchExists, true);
    assert.deepEqual(fs.readdirSync(area), []);
  });
  // The canary proved the sibling (another execution's root) denied and the assigned root writable.
  assert.ok(w.contain.probes.some(([name, , outcome]) => name === 'sibling' && outcome === 'denied:EPERM'));
  assert.ok(w.contain.probes.some(([name, target, outcome]) => name === 'scopedWrite' && outcome === 'ok' && path.dirname(target) === fs.realpathSync(path.dirname(otherRoot)) + '/' + path.basename(seen[0].env[SCRATCH_DIR_ENV])));
  assert.deepEqual(fs.readdirSync(otherRoot), [], 'the other execution\'s root is untouched');
  assert.equal(fs.existsSync(seen[0].env[SCRATCH_DIR_ENV]), false, 'the scratch root of this execution is removed');
});

test('team exec (Claude): two contained executions get distinct auxiliary directories and scratch roots, and neither profile grants the other\'s', async t => {
  const w = execWorld(t);
  const seen = containedSpawn(w);
  for (let run = 0; run < 2; run++) {
    w.deps.stdin = Readable.from(['do the work\n']);
    assert.equal(await seatedExec(execOptions(w.home, 'Test Repro Runner'), w.deps), 0, w.errors.join(''));
  }
  const [a, b] = seen;
  assert.notEqual(a.env.TMPDIR, b.env.TMPDIR);
  assert.notEqual(a.env[SCRATCH_DIR_ENV], b.env[SCRATCH_DIR_ENV]);
  assert.notEqual(a.env[EXECUTION_ID_ENV], b.env[EXECUTION_ID_ENV]);
  for (const [mine, other] of [[a, b], [b, a]]) {
    assert.equal(mine.settings.filesystem.allowWrite.includes(other.env[SCRATCH_DIR_ENV]), false);
    assert.equal(mine.settings.filesystem.allowWrite.includes(other.env.TMPDIR), false);
  }
});

test('team exec (Claude): a scoped-write role (Builder) and a role-less launch keep their previous launch: plain claude argv, no srt, no containment canary, no TMPDIR override', async t => {
  for (const role of ['Builder', undefined]) {
    const w = execWorld(t);
    const seen = containedSpawn(w);
    assert.equal(await seatedExec(execOptions(w.home, role), w.deps), 0, `${role}: ${w.errors.join('')}`);
    assert.equal(seen[0].command, 'claude', String(role));
    assert.equal(seen[0].settingsFile, null, String(role));
    assert.equal('TMPDIR' in seen[0].env && seen[0].env.TMPDIR.includes('kairo-aux'), false, String(role));
    assert.equal(w.contain.probes.length, 0, `${role}: no containment canary ran`);
  }
});

test('team exec (Claude): without verified containment nothing is launched (non-macOS, or a sandbox that fails to deny), and every private directory is removed', async t => {
  for (const [name, mutate] of [
    ['non-macOS', world => { world.contain.containmentDeps.platform = 'linux'; }],
    ['sandbox lets the project be written', world => { world.contain.state.leak = true; }]
  ]) {
    for (const role of ['Explorer', 'Reviewer', 'Test Repro Runner']) {
      const w = execWorld(t);
      mutate(w);
      const seen = containedSpawn(w);
      await withTempArea(w, async area => {
        assert.notEqual(await seatedExec(execOptions(w.home, role), w.deps), 0, `${name} ${role}`);
        assert.deepEqual(fs.readdirSync(area), [], `${name} ${role}: no private directory left`);
      });
      assert.equal(seen.length, 0, `${name} ${role}: nothing was spawned`);
      assert.match(w.errors.join(''), /containment cannot be verified|Nothing was launched/, `${name} ${role}`);
      assert.equal(fs.existsSync(scratchParentPath(w.home)) ? fs.readdirSync(scratchParentPath(w.home)).length : 0, 0, `${name} ${role}: no scratch root left`);
    }
  }
});

test('team exec (Claude): a timeout stays contained, is final (no replacement launch) and removes the private directories', async t => {
  const w = execWorld(t);
  const seen = containedSpawn(w, { hang: true });
  await withTempArea(w, async area => {
    const code = await seatedExec({ ...execOptions(w.home, 'Test Repro Runner'), timeoutMs: 25 }, w.deps);
    assert.equal(code, 124, w.errors.join(''));
    assert.deepEqual(fs.readdirSync(area), []);
  });
  assert.equal(seen.length, 1, 'a timeout is never replayed on another launch or provider');
  assert.ok(seen[0].settings, 'the one launch that ran carried the contained profile');
  assert.equal(seen[0].settings.filesystem.allowWrite.includes(w.project), false);
  assert.equal(fs.existsSync(seen[0].env[SCRATCH_DIR_ENV]), false, 'the scratch root is removed after the timeout');
  assert.match(w.errors.join(''), /timed out/);
});
