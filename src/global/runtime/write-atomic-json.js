import {
  open as fsOpen, rename as fsRename, unlink as fsUnlink, link as fsLink
} from "node:fs/promises";
import {
  constants, closeSync, fchmodSync, fsyncSync, openSync, renameSync, unlinkSync, writeFileSync
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { randomBytes } from "node:crypto";

function defaultTempPath(targetPath) {
  return join(
    dirname(targetPath),
    `.${basename(targetPath)}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`
  );
}

async function bestEffort(fn) {
  try { await fn(); } catch { /* ignore */ }
}

/**
 * Atomic utf8 file publish. Default rename-replace; createExclusive uses link (EEXIST).
 * link/rename are commit points; post-commit temp cleanup is best-effort.
 */
export async function writeAtomicFile(targetPath, payload, deps = {}) {
  const open = deps.open ?? fsOpen;
  const rename = deps.rename ?? fsRename;
  const unlink = deps.unlink ?? fsUnlink;
  const link = deps.link ?? fsLink;
  const createTempPath = deps.createTempPath ?? defaultTempPath;
  const createExclusive = deps.createExclusive === true;
  const tempPath = createTempPath(targetPath);
  let handle;
  let committed = false;
  let created = false;

  try {
    handle = await open(tempPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, deps.mode ?? 0o644);
    created = true;
    if (deps.mode !== undefined) await handle.chmod(deps.mode);
    await handle.writeFile(payload, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    if (createExclusive) {
      await link(tempPath, targetPath);
      committed = true;
      await bestEffort(() => unlink(tempPath));
    } else {
      await rename(tempPath, targetPath);
      committed = true;
    }
  } catch (error) {
    if (committed) return;
    if (handle) await bestEffort(() => handle.close());
    // Only a temp file this invocation created is removed: a failed O_EXCL open (EEXIST) names a file that is not ours.
    if (created) await bestEffort(() => unlink(tempPath));
    throw error;
  }
}

/**
 * Synchronous twin of writeAtomicFile for callers that cannot await (the isolated-home writers): temp file created O_EXCL with `mode`
 * (set on the descriptor, never on a path), fsync, then rename-replace. The temp file is removed on failure.
 */
export function writeAtomicFileSync(targetPath, payload, { mode = 0o644, createTempPath = defaultTempPath } = {}) {
  const tempPath = createTempPath(targetPath);
  let fd;
  let created = false;
  try {
    fd = openSync(tempPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, mode);
    created = true;
    fchmodSync(fd, mode);
    writeFileSync(fd, payload, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tempPath, targetPath);
  } catch (error) {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* ignore */ } }
    // Only a temp file this invocation created is removed: a failed O_EXCL open (EEXIST) names a file that is not ours.
    if (created) { try { unlinkSync(tempPath); } catch { /* ignore */ } }
    throw error;
  }
}

export async function writeAtomicJson(targetPath, value, deps = {}) {
  return writeAtomicFile(targetPath, `${JSON.stringify(value, null, 2)}\n`, deps);
}

export async function writeAtomicText(targetPath, text, deps = {}) {
  return writeAtomicFile(targetPath, String(text), deps);
}
