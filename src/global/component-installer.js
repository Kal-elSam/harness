import { existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";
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
/** Test seam for the races of the write path: `afterCheck`, `afterDirectories`, `beforeFinalCheck` and `beforeRename`. Pass null to clear. */
export function setComponentWriteHooksForTests(hooks) { writeHooks = hooks ?? {}; }

class ComponentLinkConflict extends Error {
  constructor(path) { super(`${path} is a symbolic link`); this.path = path; }
}

const sameEntry = (a, b) => a.dev === b.dev && a.ino === b.ino;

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
 * Write one component file without ever writing through a link: a temporary file is created exclusively in the
 * destination directory, then moved over the destination with rename, which never follows a link at the final
 * path. Immediately before the rename the installer looks again, with lstat, at the destination (not a link), at
 * every directory of the chain (not a link, same device and inode as when it was created or verified) and at the
 * temporary file (still there, same device and inode as the file the installer created). Any difference, and any
 * failure of the rename itself after those checks passed, is the conflict outcome and the temporary file is
 * removed by the path it was created under.
 *
 * What remains: a process with write access to the Kairo home that acts between the last check and the rename can
 * still redirect one write. Such a process can already modify the user's files directly, and an existing link is
 * never written through. Closing this window needs directory-descriptor-anchored operations that Node does not
 * provide, so it is not emulated. A link placed at the final path in that window is replaced by the rename, which
 * never writes to the target of a link.
 */
async function writeComponentFile(rootDir, destinationPath, content) {
  const chain = await ensureDirectoryChain(rootDir, dirname(destinationPath));
  await writeHooks.afterDirectories?.();
  const dir = dirname(destinationPath);
  const temp = join(dir, `.${basename(destinationPath)}.kairo-tmp-${randomBytes(6).toString("hex")}`);
  let handle;
  try {
    handle = await open(temp, "wx", 0o666);
    const created = await handle.stat();
    await handle.writeFile(content);
    await handle.close();
    handle = null;
    await writeHooks.beforeFinalCheck?.();
    const existing = await lstat(destinationPath).catch(() => null);
    if (existing?.isSymbolicLink()) throw new ComponentLinkConflict(destinationPath);
    for (const level of chain) {
      const now = await lstat(level.path).catch(() => null);
      if (!now || now.isSymbolicLink() || !now.isDirectory() || !sameEntry(now, level)) throw new ComponentLinkConflict(level.path);
    }
    const tempNow = await lstat(temp).catch(() => null);
    if (!tempNow || !tempNow.isFile() || !sameEntry(tempNow, created)) throw new ComponentLinkConflict(dir);
    await writeHooks.beforeRename?.();
    try {
      if (existing?.isFile()) await chmod(temp, existing.mode & 0o777);
      await rename(temp, destinationPath);
    } catch {
      throw new ComponentLinkConflict(dir);
    }
  } catch (error) {
    await handle?.close().catch(() => {});
    await rm(temp, { force: true });
    throw error;
  }
}

/**
 * `conflicts` is an optional output list: one `{ component, path }` entry per symbolic link found on the way to a
 * component file. A component with a link is not written at all; the other components are installed as before.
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
        // A link found at the last check: this component stops with the same conflict as the first check.
        if (!(error instanceof ComponentLinkConflict)) throw error;
        conflicts.push({ component: component.id, path: error.path });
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
