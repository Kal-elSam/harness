import { existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { lstat, mkdir, mkdtemp, open, readFile, rename, rmdir, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { hashBuffer } from "../hash.js";
import { resolveComponentTemplateDir } from "./component-paths.js";

export const LINK_RESOLUTION = "remove or replace the link with a regular file or directory, then run kairo setup again";

/**
 * The first symbolic link on the way to a component file, looked at without following any link: every entry from
 * the components directory down to the file itself. A link that points to nothing counts. Returns its path, or
 * null when no entry on the way is a link (an entry that does not exist yet ends the walk).
 */
export async function findComponentLink(rootDir, relativePath) {
  let current = rootDir;
  for (const part of relativePath.split("/")) {
    current = join(current, part);
    let info;
    try {
      info = await lstat(current);
    } catch {
      return null;
    }
    if (info.isSymbolicLink()) return current;
  }
  return null;
}

let writeHooks = {};
/**
 * Test seam for the races of the write path. Pass null to clear. `afterCheck`, `afterDirectories` (receives `{ dir }`),
 * `afterStageCreated` (receives `{ stage }`, right after mkdtemp and before the staging directory is checked),
 * `beforeFinalCheck`, `beforeRename` and `afterValidation` (these three receive `{ stage, temp }`: the private staging
 * directory and the temporary file inside it).
 */
export function setComponentWriteHooksForTests(hooks) { writeHooks = hooks ?? {}; }

class ComponentLinkConflict extends Error {
  constructor(path) { super(`${path} is a symbolic link`); this.path = path; }
}

const sameEntry = (a, b) => a.dev === b.dev && a.ino === b.ino;

/** The path of an entry this process creates, with the device and inode it had at creation (null when not verified). */
const identityOf = (path, info) => ({ path, dev: info?.dev ?? null, ino: info?.ino ?? null });

/**
 * The state of an entry this write created, read with lstat (no link followed): `same` when the device and inode are the
 * recorded ones, `gone` when nothing is at the path, and `other` for anything else, including an entry whose identity
 * was never recorded (a null identity never matches).
 */
async function stateOfOwnedEntry(identity) {
  let now;
  try {
    now = await lstat(identity.path);
  } catch (error) {
    return error?.code === "ENOENT" ? "gone" : "other";
  }
  return sameEntry(now, identity) ? "same" : "other";
}

/**
 * Best-effort removal of what one write created: the temporary file, then the staging directory, each only while a
 * lstat check still shows the device and inode recorded at creation. Each step is one unlink or rmdir, so nothing is
 * removed recursively; an entry that does not match, or cannot be checked, is left where it is. The identity check and
 * the unlink or rmdir are two separate calls: an entry can be substituted in the window between them, and an ancestor
 * link that redirects pathname operations is not detected here. Returns the paths left in place (empty when everything
 * this write created is gone). Never throws: it runs while another error may be in flight.
 */
async function removeOwnedStaging({ stage, temp }) {
  const leftovers = [];
  if (temp && await stateOfOwnedEntry(temp) === "same") await unlink(temp.path).catch(() => {});
  if (temp && await stateOfOwnedEntry(temp) !== "gone") leftovers.push(temp.path);
  if (stage && await stateOfOwnedEntry(stage) === "same") await rmdir(stage.path).catch(() => {});
  if (stage && await stateOfOwnedEntry(stage) !== "gone") leftovers.push(stage.path);
  return leftovers;
}

/** Attaches the leftover paths to the error that is the primary outcome, without replacing it. */
function withLeftovers(error, leftovers) {
  if (leftovers.length > 0 && error instanceof Object) error.leftovers = leftovers;
  return error;
}

/**
 * Proves that the temporary file, at its path now, is the file this process created and wrote, and that it still holds
 * exactly `content`. Nothing is opened by path: the proof goes through the exclusive read-write handle the installer has
 * held since it created the file, so the test never needs read permission on the path (a umask that removes owner-read
 * does not cause a false conflict), never follows a link and never blocks on a FIFO.
 *   - the entry at `temp` (lstat, no link followed) is a regular file with the device and inode of the open handle;
 *   - the handle reports exactly the length of `content`;
 *   - positional reads through the handle, looped until every byte is read, equal `content`.
 * Any difference is the link conflict outcome for `dir`.
 */
async function assertTempHoldsContent(handle, temp, content, dir) {
  const bytes = Buffer.alloc(content.length);
  try {
    const [opened, named] = [await handle.stat(), await lstat(temp)];
    if (!named.isFile() || !sameEntry(named, opened) || opened.size !== content.length) throw new ComponentLinkConflict(dir);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) throw new ComponentLinkConflict(dir);
      offset += bytesRead;
    }
  } catch {
    throw new ComponentLinkConflict(dir);
  }
  if (!bytes.equals(content)) throw new ComponentLinkConflict(dir);
}

/**
 * Creates the private staging directory for one write: a fresh, randomly named directory made by mkdtemp inside `dir`
 * (so the final rename stays on the destination filesystem). Its device and inode are recorded in `owned` right after
 * creation, so the cleanup can prove later which directory this write made. The directory is only accepted as it is:
 * read with lstat (no link followed), it must be a directory owned by the current user with mode exactly 0700 (the full
 * mode, special bits included: setgid or sticky is refused). The mode is never repaired by path. mkdtemp applies the process umask, so a umask that removes owner bits gives a directory
 * that is refused (0277 gives 0500, 0477 gives 0300): the write reports the conflict outcome and changes nothing.
 * Windows has no such POSIX mode, so there only the directory check applies. Returns the directory path; the caller
 * removes it through `owned` on every path.
 */
async function createStagingDirectory(dir, name, owned) {
  const stage = await mkdtemp(join(dir, `.${name}.kairo-stage-`));
  owned.stage = identityOf(stage, null);
  await writeHooks.afterStageCreated?.({ stage });
  const made = await lstat(stage).catch(() => null);
  if (!made) throw new ComponentLinkConflict(dir);
  owned.stage = identityOf(stage, made);
  const private0700 = process.platform === "win32" || (made.uid === process.getuid() && (made.mode & 0o7777) === 0o700);
  if (!made.isDirectory() || !private0700) throw new ComponentLinkConflict(dir);
  return stage;
}

/**
 * Create (or accept) the directories from the Kairo home down to `dir`, one level at a time and without following
 * links: each level is looked at with lstat, a missing one is created with a non-recursive mkdir and looked at again.
 * A link or a non-directory is a conflict. Returns each level with its device and inode, for the last check.
 */
async function ensureDirectoryChain(rootDir, dir) {
  await mkdir(rootDir, { recursive: true });
  const parts = dir.slice(rootDir.length).split(/[\\/]/).filter(Boolean);
  const chain = [];
  let current = rootDir;
  for (const part of parts) {
    current = join(current, part);
    let info = await lstat(current).catch(() => null);
    if (!info) {
      try { await mkdir(current); } catch (error) { if (error.code !== "EEXIST") throw error; }
      info = await lstat(current);
    }
    if (info.isSymbolicLink() || !info.isDirectory()) throw new ComponentLinkConflict(current);
    chain.push({ path: current, dev: info.dev, ino: info.ino });
  }
  return chain;
}

/**
 * Write one component file, with checks that detect a link at the destination or on its directory chain. This is defense
 * in depth, not containment: it detects tampering completed before validation and substitutions visible at the checked
 * points. Concurrent processes of the same user, including Kairo's own agents, are NOT contained here; that guarantee
 * belongs to the pending OS sandbox and containment work. The content goes into a temporary file inside a
 * private staging directory (a fresh mkdtemp directory, mode 0700, inside the destination directory so the rename stays
 * on one filesystem), created exclusively and read-write; the installer keeps that one handle open until it has proved
 * the file, applies the final mode through it (fchmod, never by path), and then moves the file over the destination with
 * rename, which never follows a link at the final path. On every path, success or failure, the write makes a best-effort
 * removal of what it created, by identity (removeOwnedStaging): the temporary file and the staging directory, each only
 * while a lstat check shows the device and inode recorded at creation, one unlink or rmdir at a time, never recursively.
 * The check and the removal are separate calls, so a substitution in that window is not prevented. An entry that does
 * not match is left in place and its path is reported as a leftover on the outcome (`leftovers`). A staging directory that is
 * not mode 0700 and owned by the current user is refused before any write (see createStagingDirectory).
 *
 * Immediately before the rename the installer looks again, with lstat, at the destination (not a link), at every
 * directory of the chain (not a link, same device and inode as when it was created or verified) and at the temporary
 * file, and then proves it through the open handle (see assertTempHoldsContent): the entry at the path is a regular
 * file with the handle's device and inode, and its length and bytes equal what was written. No path is opened again, so
 * neither O_NOFOLLOW nor O_NONBLOCK is needed or used and nothing here depends on their availability. Any difference,
 * and any failure of the rename itself, is the conflict outcome. After the rename the destination is looked at once
 * more: if it is not the file that was proved, the conflict outcome is reported (the substituted file is not undone).
 *
 * What remains (a residual race, not contained): between mkdtemp and the rename, the staging directory or an ancestor of
 * the destination can be redirected by a process of the same user (Kairo's own agents included) or a privileged one, or
 * by a writer of an ancestor that the installer does not own. An ancestor link that redirects pathname operations can
 * send any of the operations here (mkdtemp, open, rename, and the cleanup unlink or rmdir) to another directory. The
 * lstat checks run at fixed points and do not close that window, and between the read-back and the rename such a
 * process can replace the temporary file; the rename then installs what it finds there.
 * After the rename, a visible change of the destination is reported as the conflict outcome, but cannot undo the
 * publication. Closing these windows needs directory-descriptor-anchored operations (openat, renameat) that Node does
 * not provide, so they are not emulated, and no containment is claimed beyond the checks above; the same-user case is
 * deferred to the pending OS sandbox work, not excluded from the threat model. A link at the final path is replaced by the rename, which never writes to the
 * target of a link. On Windows the POSIX modes and links this relies on do not apply, and no equivalent protection is
 * claimed there.
 */
async function writeComponentFile(rootDir, destinationPath, content) {
  const chain = await ensureDirectoryChain(rootDir, dirname(destinationPath));
  const dir = dirname(destinationPath);
  await writeHooks.afterDirectories?.({ dir });
  const owned = { stage: null, temp: null };
  let handle = null;
  try {
    const stage = await createStagingDirectory(dir, basename(destinationPath), owned);
    const temp = join(stage, basename(destinationPath));
    const where = { stage, temp };
    handle = await open(temp, "wx+", 0o666);
    owned.temp = identityOf(temp, await handle.stat());
    await handle.writeFile(content);
    await writeHooks.beforeFinalCheck?.(where);
    const existing = await lstat(destinationPath).catch(() => null);
    if (existing?.isSymbolicLink()) throw new ComponentLinkConflict(destinationPath);
    for (const level of chain) {
      const now = await lstat(level.path).catch(() => null);
      if (!now || now.isSymbolicLink() || !now.isDirectory() || !sameEntry(now, level)) throw new ComponentLinkConflict(level.path);
    }
    const tempNow = await lstat(temp).catch(() => null);
    const created = await handle.stat();
    if (!tempNow || !tempNow.isFile() || !sameEntry(tempNow, created)) throw new ComponentLinkConflict(dir);
    if (existing?.isFile()) await handle.chmod(existing.mode & 0o777);
    await writeHooks.beforeRename?.(where);
    await assertTempHoldsContent(handle, temp, content, dir);
    await writeHooks.afterValidation?.(where);
    await handle.close();
    handle = null;
    try {
      await rename(temp, destinationPath);
    } catch {
      throw new ComponentLinkConflict(dir);
    }
    const installed = await lstat(destinationPath).catch(() => null);
    if (!installed || !installed.isFile() || !sameEntry(installed, created)) throw new ComponentLinkConflict(destinationPath);
  } catch (error) {
    await handle?.close().catch(() => {});
    throw withLeftovers(error, await removeOwnedStaging(owned));
  }
  // The file is installed; a staging directory that holds something this write did not create is still a conflict,
  // reported with the leftover path (the same outcome as a changed destination after the rename).
  const leftovers = await removeOwnedStaging(owned);
  if (leftovers.length > 0) throw withLeftovers(new ComponentLinkConflict(dir), leftovers);
}

/**
 * `conflicts` is an optional output list: one `{ component, path }` entry per symbolic link found on the way to a
 * component file. A component with a link is not written at all; the other components are installed as before. An
 * entry of a failed write may also carry `leftovers`: the staging paths that write left in place, never removed.
 * `written` is an optional output list of the component files written so far (it survives a write that throws).
 */
export async function installComponentAssets({
  packageRoot, workspaceRoot = null, paths, components, dryRun = false, conflicts = [], written = []
}) {
  const coreFiles = {};
  assertTemplateDirsExist(components, { packageRoot, workspaceRoot });

  for (const component of components) {
    const installed = await installComponentFiles({
      packageRoot,
      workspaceRoot,
      paths,
      component,
      dryRun,
      conflicts,
      written,
      shouldRepair: () => true
    });
    Object.assign(coreFiles, installed);
  }

  return coreFiles;
}

export async function repairComponentAssets({
  packageRoot,
  workspaceRoot = null,
  paths,
  components,
  state,
  dryRun = false,
  conflicts = [],
  written = []
}) {
  const coreFiles = { ...state?.coreFiles };
  const repaired = [];
  const unchanged = [];

  for (const component of components) {
    const installed = await installComponentFiles({
      packageRoot,
      workspaceRoot,
      paths,
      component,
      dryRun,
      conflicts,
      written,
      shouldRepair: async (relativePath, destinationPath, templateContent) => {
        const expectedHash = hashBuffer(templateContent);

        if (!existsSync(destinationPath)) {
          repaired.push(relativePath);
          return true;
        }

        const diskContent = await readFile(destinationPath);
        const diskHash = hashBuffer(diskContent);
        const trackedHash = state?.coreFiles?.[relativePath];

        if (diskHash !== expectedHash || trackedHash !== expectedHash) {
          repaired.push(relativePath);
          return true;
        }

        unchanged.push(relativePath);
        return false;
      }
    });

    Object.assign(coreFiles, installed);
  }

  return { coreFiles, repaired, unchanged };
}

/**
 * Install path only (install, setup and the setup preview). Every selected component declares at least one asset file,
 * so its template directory must exist. Checked for all components before the first write: a missing directory fails
 * the run instead of recording a component with no files. The repair path (sync and upgrade of an existing install)
 * stays tolerant as at the base: a component whose template directory cannot be resolved contributes no files and the
 * other components are still repaired.
 */
function assertTemplateDirsExist(components, { packageRoot, workspaceRoot }) {
  for (const component of components) {
    const templateDir = resolveComponentTemplateDir(component, { packageRoot, workspaceRoot });
    if (!existsSync(templateDir)) {
      throw new Error(`Component "${component.id}" template directory is missing: ${templateDir}`);
    }
  }
}

async function installComponentFiles({
  packageRoot,
  workspaceRoot,
  paths,
  component,
  dryRun,
  conflicts,
  written = [],
  shouldRepair
}) {
  const templateDir = resolveComponentTemplateDir(component, { packageRoot, workspaceRoot });
  const coreFiles = {};

  if (!existsSync(templateDir)) return coreFiles;

  // A symbolic link is never written, replaced or followed: the whole component stays as it is.
  const links = await findComponentLinks(paths.root, component);
  if (links.length > 0) {
    for (const path of links) conflicts.push({ component: component.id, path });
    return coreFiles;
  }
  await writeHooks.afterCheck?.();

  for (const assetFile of component.assetFiles) {
    const sourcePath = join(templateDir, assetFile);
    const relativePath = `components/${component.id}/${assetFile}`;
    const destinationPath = join(paths.root, relativePath);
    const content = await readFile(sourcePath);
    const needsRepair = await shouldRepair(relativePath, destinationPath, content);

    if (!needsRepair) {
      coreFiles[relativePath] = hashBuffer(content);
      continue;
    }

    if (!dryRun) {
      try {
        await writeComponentFile(paths.root, destinationPath, content);
        // `written` is an optional output list of the files this run wrote, kept even when a later write throws.
        written.push(relativePath);
      } catch (error) {
        // A link found at the last check: this component stops with the same conflict as the first check. Paths this write
        // left in place (never removed because they did not match what it created) ride on the same entry.
        if (!(error instanceof ComponentLinkConflict)) throw error;
        conflicts.push({ component: component.id, path: error.path, ...(error.leftovers ? { leftovers: error.leftovers } : {}) });
        return coreFiles;
      }
    }

    coreFiles[relativePath] = hashBuffer(content);
  }

  return coreFiles;
}

async function findComponentLinks(rootDir, component) {
  const links = new Set();
  for (const assetFile of component.assetFiles) {
    const link = await findComponentLink(rootDir, `components/${component.id}/${assetFile}`);
    if (link) links.add(link);
  }
  return [...links];
}

/**
 * Preflight: every component link conflict of a run, looked at without writing anything. One `{ component, path }`
 * entry per link, in component order. Used by the installer before its first write.
 */
export async function findComponentLinkConflicts({ packageRoot, workspaceRoot = null, paths, components }) {
  const conflicts = [];
  for (const component of components) {
    if (!existsSync(resolveComponentTemplateDir(component, { packageRoot, workspaceRoot }))) continue;
    for (const path of await findComponentLinks(paths.root, component)) conflicts.push({ component: component.id, path });
  }
  return conflicts;
}
