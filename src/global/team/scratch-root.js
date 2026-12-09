// Per-execution private scratch root for scratch-only roles (owner decision CI-3D-2).
//
// Design note
//
// Identity. The identity of one execution is its executionId, the same id the launch ledger rows, the launch grant and the routing trace of
// `kairo team exec` already carry (runTeamExecCli: firstExecutionId, or a fresh randomUUID for a capacity handover attempt; validated by
// validExecutionId). No new identity is invented. It is globally unique, so the store is keyed by it alone: the guard of a Codex or OpenCode
// host does not forward a verified working directory, and a project key derived from the guard's cwd could differ from the project root the
// launch used (a subdirectory, a linked worktree), which would add a failure mode and no security.
//
// Store. `<home>/.harness/scratch/<executionId>`, a Kairo-owned directory outside every project tree and outside the shared OS temp
// directory. Both the parent and the root are created with mode 0700 and must belong to the current user; neither may be a symlink.
//
// Lifecycle (all in `kairo team exec`, only when the role's permission is scratch-only, see runTeamExecCli):
//   create : after the launch row and the launch grant are in place and immediately before the provider process is spawned. A refusal here
//            is a launch error: nothing is spawned and the recorded launch is closed as failed.
//   use    : the supervisor hands the identity to the child through extraEnv (EXECUTION_ID_ENV, added after the provider environment policy).
//            The guard resolves the root from that identity and this store on every scratch-only call (resolveScratchRoot).
//   remove : in the `finally` that follows superviseChild, once the child (and its process group after a timeout or cancellation) is gone.
//            Best effort and never following a symlink. A crash that skips it leaves a private directory nobody is authorized to use.
//
// Trust. The guard never takes the root, or the identity, from the tool call: not from the tool input, not from the command text. It reads the
// identity from its own process environment (cli.js `team guard`), which is the environment the supervisor gave the provider process (Codex or
// OpenCode) that spawns the hook. That is a convention, not a guarantee: the environment is not an unforgeable channel. A process of the same
// uid, a child hook or any process that controls the hook's environment can set or change the identity, and so can another agent of Kairo that
// runs under the same uid. The environment variable carries the identity only; the root is always derived from it and the store, and every use
// re-verifies the directory. A host that does not hand the identity to its hook (or a role launched outside `kairo team exec`) has no identity,
// and the guard then denies every scratch-only write except /dev/null.
//
// OS containment (Claude, L1). For a scratch-only Claude execution the guard below is no longer alone: `kairo team exec` runs the whole
// Claude process under srt with deny-by-default writes (runtime/claude-write-containment.js, "contained launches") whose ONLY writable
// directories are this execution's root and its private auxiliary directory. Another execution's root (a sibling under the scratch
// parent), the scratch parent, the project, the home and every host configuration are denied by the OS profile, and the canary proves it
// on disposable files before the launch. Residual limits, stated plainly: that containment covers WRITES of the Claude process tree on
// macOS only; READS are not isolated (a contained run can read any file its uid can); it is not protection of information; and a process
// of the same uid that runs outside the sandbox (another Kairo agent, a hook outside the srt tree) can still write what the sandbox
// denies. Codex and OpenCode scratch-only executions still have only the guard below.
//
// Limit. This is defense in depth, a pre-check, not a containment boundary or a sandbox. It cannot stop a later swap of a path component between
// the check and the write, and it does not contain concurrent processes of the same uid (Kairo's own agents included) or hooks that run as
// children of the provider. The private 0700 directory only narrows the window for other users. Real containment of a scratch-only role is the
// pending OS sandbox and containment work; nothing here replaces it.
//
// Cleanup is also best effort and never recursive. Right after creating the root, this process opens it (O_RDONLY | O_DIRECTORY | O_NOFOLLOW, so
// a symlink is never followed) and keeps that file descriptor, with the device and inode it reports, until the cleanup. While the descriptor is
// open the inode cannot be freed, so the operating system cannot hand the same device and inode to a different directory later (a bare recorded
// number could be reused on Linux). Removal compares fstat of the held descriptor with lstat of the path and, only when the path is still a real
// directory (not a link) of that identity, makes one rmdir call; anything else, or a root that still holds entries, is left in place and
// reported. The descriptor is closed exactly once on every path (success, mismatch, missing root, a failing rmdir, a failed creation). A failed
// creation removes the root only when the descriptor proves its identity; a root whose identity is unproven (the open failed, or the path no
// longer matches) is left in place.
// Residual races remain and are not hidden: the lstat and the rmdir are separate calls, an ancestor link that redirects pathname operations is
// not detected, and a process of the same uid (a child hook, another agent of Kairo) can still swap or remove entries, or ignore this guard
// altogether. The held descriptor narrows identity confusion for the cleanup; it is defense in depth, not isolation. Real containment is
// deferred to the OS sandbox work.
import fs from 'node:fs';
import { join } from 'node:path';
import { harnessHomePaths } from '../paths.js';
import { validExecutionId } from './task-identity.js';

/** The environment variable through which the supervisor hands the execution identity to the provider process and its hooks. */
export const EXECUTION_ID_ENV = 'KAIRO_EXECUTION_ID';
/** Informational only: the root of this execution, for the agent to read. The guard never trusts it; it derives the root from the identity. */
export const SCRATCH_DIR_ENV = 'KAIRO_SCRATCH_DIR';

const PRIVATE_MODE = 0o700;
/**
 * Each root this process created, by root path: a held descriptor of the directory (opened without following a symlink) and the device and
 * inode it reports. The cleanup must see the same identity on the path again before it removes anything; the open descriptor keeps the inode
 * from being freed and reused meanwhile.
 */
const createdRoots = new Map();
const OPEN_DIRECTORY_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) | (fs.constants.O_NOFOLLOW ?? 0);
/** Close the descriptor held for a root exactly once and forget the root. Never throws. */
function releaseHeldRoot(root) {
  const held = createdRoots.get(root);
  if (!held) return;
  createdRoots.delete(root);
  try { fs.closeSync(held.fd); } catch { /* the descriptor is gone either way */ }
}
/** Test-only observation of the held state: the descriptor held for a root path, or undefined. */
export function heldScratchRootFd(root) { return createdRoots.get(root)?.fd; }
/** Test-only observation of the held state: how many roots this process still holds a descriptor for. */
export function heldScratchRootCount() { return createdRoots.size; }
const currentUid = () => typeof process.getuid === 'function' ? process.getuid() : undefined;
const usableHome = homeDir => typeof homeDir === 'string' && homeDir.length > 0;

/** `<home>/.harness/scratch`, or null without a usable home. */
export function scratchParentPath(homeDir) {
  return usableHome(homeDir) ? join(harnessHomePaths(homeDir).root, 'scratch') : null;
}

/** `<home>/.harness/scratch/<executionId>`, or null for an unusable home or an execution id that is not a valid one. */
export function scratchRootPath(homeDir, executionId) {
  const id = validExecutionId(executionId);
  return usableHome(homeDir) && id ? join(scratchParentPath(homeDir), id) : null;
}

/**
 * Verify the scratch root of one execution and return `{ root }` (the canonical path) or `{ reason }` (why none is usable). Fails closed: a
 * missing identity, home, parent or root, a symlink, a foreign owner or any mode other than 0700 yields no root. Nothing is created.
 * `uid` is an injection seam for tests; production uses the current user.
 */
export function resolveScratchRoot({ homeDir, executionId, uid = currentUid() } = {}) {
  if (!usableHome(homeDir)) return { reason: 'the Kairo home is unavailable' };
  const id = validExecutionId(executionId);
  if (!id) return { reason: 'there is no valid execution identity' };
  if (!Number.isInteger(uid)) return { reason: 'file ownership cannot be verified on this platform' };
  const parent = scratchParentPath(homeDir);
  const root = join(parent, id);
  let stat;
  try { stat = fs.lstatSync(parent); } catch (error) {
    return { reason: error?.code === 'ENOENT' ? 'the scratch root of this execution is missing' : 'the scratch parent directory cannot be inspected' };
  }
  const parentFault = privateDirectoryFault(stat, uid, 'scratch parent directory');
  if (parentFault) return { reason: parentFault };
  try { stat = fs.lstatSync(root); } catch (error) {
    return { reason: error?.code === 'ENOENT' ? 'the scratch root of this execution is missing' : 'the scratch root of this execution cannot be inspected' };
  }
  const rootFault = privateDirectoryFault(stat, uid, 'scratch root');
  if (rootFault) return { reason: rootFault };
  try { return { root: fs.realpathSync(root) }; } catch { return { reason: 'the scratch root of this execution cannot be resolved' }; }
}

function privateDirectoryFault(stat, uid, label) {
  if (stat.isSymbolicLink()) return `the ${label} is a symlink`;
  if (!stat.isDirectory()) return `the ${label} is not a directory`;
  if (stat.uid !== uid) return `the ${label} is not owned by the current user`;
  const mode = stat.mode & 0o777;
  if (mode !== PRIVATE_MODE) return `the ${label} is not private (mode ${mode.toString(8).padStart(4, '0')}, expected 0700)`;
  return null;
}

/**
 * Create the scratch root of one execution (mode 0700, owned by the current user, not a symlink) and return its canonical path. Throws, and
 * leaves nothing behind, for an invalid identity or home, a root that already exists (an execution id is never reused) or a parent that is
 * a symlink, a foreign directory or not a directory.
 */
export function createScratchRoot({ homeDir, executionId, uid = currentUid() } = {}) {
  const parent = scratchParentPath(homeDir);
  if (!parent) throw new Error('Cannot create the scratch root: the Kairo home is unavailable.');
  const root = scratchRootPath(homeDir, executionId);
  if (!root) throw new Error('Cannot create the scratch root: there is no valid execution id.');
  if (!Number.isInteger(uid)) throw new Error('Cannot create the scratch root: file ownership cannot be verified on this platform.');
  fs.mkdirSync(parent, { recursive: true, mode: PRIVATE_MODE });
  const stat = fs.lstatSync(parent);
  if (stat.isSymbolicLink() || !stat.isDirectory() || stat.uid !== uid) throw new Error('Cannot create the scratch root: the scratch directory is a symlink, not a directory, or not owned by the current user.');
  // A parent an earlier version created under a permissive umask is tightened; it belongs to this user and holds only execution roots.
  if ((stat.mode & 0o777) !== PRIVATE_MODE) fs.chmodSync(parent, PRIVATE_MODE);
  try { fs.mkdirSync(root, { mode: PRIVATE_MODE }); } catch (error) {
    if (error?.code === 'EEXIST') throw new Error(`Cannot create the scratch root: it already exists for execution ${validExecutionId(executionId)}.`);
    throw error;
  }
  let fd;
  try {
    fd = fs.openSync(root, OPEN_DIRECTORY_FLAGS);
    const held = fs.fstatSync(fd);
    const made = fs.lstatSync(root);
    if (!made.isDirectory() || made.isSymbolicLink() || made.dev !== held.dev || made.ino !== held.ino) throw new Error('Cannot create the scratch root: the new root was replaced while it was being opened.');
    createdRoots.set(root, { dev: held.dev, ino: held.ino, fd });
    // mkdir's mode is filtered by the umask; the explicit chmod makes the final mode independent of it.
    fs.fchmodSync(fd, PRIVATE_MODE);
    const verified = resolveScratchRoot({ homeDir, executionId, uid });
    if (!verified.root) throw new Error(`Cannot create the scratch root: ${verified.reason}.`);
    return verified.root;
  } catch (error) {
    if (createdRoots.has(root)) removeScratchRoot({ homeDir, executionId });
    else if (fd !== undefined) {
      // The root was made by the mkdir above but never recorded. It is removed only when the held descriptor proves the identity (the path is a
      // real directory, not a link, with the device and inode of the descriptor); the descriptor is then closed exactly once. Without that proof
      // the root is left in place. Nothing here replaces the original error.
      try {
        const identity = fs.fstatSync(fd);
        const now = fs.lstatSync(root);
        if (now.isDirectory() && !now.isSymbolicLink() && now.dev === identity.dev && now.ino === identity.ino) fs.rmdirSync(root);
      } catch { /* best effort */ }
      finally { try { fs.closeSync(fd); } catch { /* already closed */ } }
    }
    // When the open itself failed there is no identity proof at all: the root is left in place, never removed blind.
    throw error;
  }
}

/**
 * Best-effort removal of the scratch root of one execution. It never throws, never follows a symlink and never deletes recursively. The root is
 * removed with a single rmdir, and only while the path is still a real directory (not a link) whose device and inode equal fstat of the
 * descriptor held since this process created it; anything else (a root that was replaced or swapped for a link, a root this process did not
 * create, or a root that still holds entries, so rmdir fails) is left in place and reported. The held descriptor is closed exactly once here,
 * whatever the outcome, so a second call finds nothing recorded and leaves a root that remains in place. The check and the rmdir are separate
 * calls. Returns `{ removed, leftovers }`: `removed` is true when nothing of the root remains, `leftovers` lists the paths left in place.
 */
export function removeScratchRoot({ homeDir, executionId } = {}) {
  const root = scratchRootPath(homeDir, executionId);
  if (!root) return { removed: false, leftovers: [] };
  const held = createdRoots.get(root);
  try {
    if (held) {
      const stat = fs.lstatSync(root);
      const identity = fs.fstatSync(held.fd);
      if (stat.isDirectory() && !stat.isSymbolicLink() && stat.dev === identity.dev && stat.ino === identity.ino) fs.rmdirSync(root);
    }
  } catch { /* Best effort: a root that is already gone, or cannot be removed, is not an error. */ }
  finally { releaseHeldRoot(root); }
  try { fs.lstatSync(root); } catch { return { removed: true, leftovers: [] }; }
  return { removed: false, leftovers: [root] };
}
