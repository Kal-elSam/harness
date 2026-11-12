import { lstat, rmdir } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { harnessHomePaths } from "../paths.js";
import { isPathInside } from "../component-paths.js";
import { classifySddSkillFile, SDD_PLAN_ACTIONS } from "./sdd-evidence.js";
import {
  assertSafePathChain, deleteRegularFileIfHash, hashRegularFile, parentRealpath, resolveExpectedSddDestination
} from "./sdd-fs-guard.js";
import { adoptedHashesFromState, normalizeSddState } from "./sdd-state.js";

export const SDD_ASSET_PREFIX = "components/sdd-core/";

/** What retire does with one recorded resource. Only `delete` ever touches the disk. */
export const SDD_RETIRE_ACTIONS = Object.freeze({
  DELETE: "delete",
  KEPT_MODIFIED: "kept-modified",
  ALREADY_ABSENT: "already-absent",
  KEPT_NOT_OWNED: "kept-not-owned"
});

export function homeRelativePath(homeDir, path) {
  return relative(homeDir, path).split(sep).join("/");
}

async function lexists(path) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return false;
    throw error;
  }
}

/**
 * Kairo owns a file only when its hash on disk equals the hash recorded in state. The classification is the one
 * `components configure` uses for the same files: an adopted file, a file with no recorded hash and a file edited
 * after it was written are all preserved.
 */
async function classifyOwnership(path, { trackedHash, adoptedHash = null }) {
  if (!(await lexists(path))) {
    return { action: SDD_RETIRE_ACTIONS.ALREADY_ABSENT, reason: "Already absent; not recreated." };
  }
  let diskHash;
  try {
    diskHash = await hashRegularFile(path);
  } catch (error) {
    return { action: SDD_RETIRE_ACTIONS.KEPT_NOT_OWNED, reason: `Ownership not demonstrated: ${error.message}` };
  }
  if (adoptedHash != null && adoptedHash === diskHash) {
    return { action: SDD_RETIRE_ACTIONS.KEPT_NOT_OWNED, reason: "Adopted by the user; never deleted." };
  }
  const verdict = classifySddSkillFile({
    exists: true, canonicalHash: diskHash, diskHash, trackedHash: trackedHash ?? null
  });
  if (verdict.action === SDD_PLAN_ACTIONS.CONFLICT) {
    return trackedHash == null
      ? { action: SDD_RETIRE_ACTIONS.KEPT_NOT_OWNED, reason: "No recorded hash; ownership not demonstrated." }
      : { action: SDD_RETIRE_ACTIONS.KEPT_MODIFIED, reason: "Edited after Kairo wrote it; kept as is.", diskHash };
  }
  return { action: SDD_RETIRE_ACTIONS.DELETE, reason: "Matches the hash Kairo recorded.", diskHash };
}

async function planResource({ kind, path, managedRoot, removeRoot, homeDir, trackedHash, adoptedHash, stateKey }) {
  const entry = {
    kind, path, managedRoot, removeRoot, stateKey, trackedHash: trackedHash ?? null,
    relPath: homeRelativePath(homeDir, path)
  };
  const chain = await assertSafePathChain(path, managedRoot, homeDir);
  if (!chain.ok) {
    return { ...entry, action: SDD_RETIRE_ACTIONS.KEPT_NOT_OWNED, reason: `Unsafe path: ${chain.reason}` };
  }
  const verdict = await classifyOwnership(path, { trackedHash, adoptedHash });
  const planned = { ...entry, ...verdict };
  if (planned.action === SDD_RETIRE_ACTIONS.DELETE) planned.expectedParentRealpath = await parentRealpath(path);
  return planned;
}

/** Plans the host skill files (state.sdd.files, state.sdd.adopted) and the component assets (state.coreFiles). */
export async function planSddOwnedResources(state, { homeDir }) {
  const sdd = normalizeSddState(state?.sdd);
  const adopted = adoptedHashesFromState(sdd);
  const files = [];
  const seen = new Set();

  for (const file of sdd.files) {
    seen.add(file.destinationPath);
    const expected = resolveExpectedSddDestination(file, homeDir);
    if (!expected.ok) {
      files.push({
        kind: "skill", path: resolve(String(file.destinationPath ?? "")), stateKey: file.destinationPath,
        relPath: homeRelativePath(homeDir, resolve(String(file.destinationPath ?? ""))),
        action: SDD_RETIRE_ACTIONS.KEPT_NOT_OWNED, reason: `Ownership not demonstrated: ${expected.reason}`
      });
      continue;
    }
    files.push(await planResource({
      kind: "skill", path: expected.path, managedRoot: expected.managedRoot, removeRoot: false, homeDir,
      trackedHash: file.hash, adoptedHash: adopted[file.destinationPath] ?? null, stateKey: file.destinationPath
    }));
  }
  for (const destinationPath of Object.keys(adopted).sort()) {
    if (seen.has(destinationPath)) continue;
    files.push({
      kind: "skill", path: resolve(destinationPath), stateKey: null,
      relPath: homeRelativePath(homeDir, resolve(destinationPath)),
      action: SDD_RETIRE_ACTIONS.KEPT_NOT_OWNED, reason: "Adopted by the user; never deleted."
    });
  }

  const root = harnessHomePaths(homeDir).root;
  const managedRoot = join(root, "components", "sdd-core");
  const assets = [];
  for (const key of Object.keys(state?.coreFiles ?? {}).filter((entry) => entry.startsWith(SDD_ASSET_PREFIX)).sort()) {
    const path = resolve(join(root, key));
    if (!isPathInside(managedRoot, path)) {
      assets.push({
        kind: "asset", path, stateKey: key, relPath: homeRelativePath(homeDir, path),
        action: SDD_RETIRE_ACTIONS.KEPT_NOT_OWNED, reason: "Ownership not demonstrated: path escapes components/sdd-core."
      });
      continue;
    }
    assets.push(await planResource({
      kind: "asset", path, managedRoot, removeRoot: true, homeDir, trackedHash: state.coreFiles[key], stateKey: key
    }));
  }
  return { files, assets };
}

/** Removes the directories the delete emptied, from the file's folder up to the managed root, never beyond it. */
async function pruneEmptiedDirs(entry) {
  for (let dir = dirname(entry.path); isPathInside(entry.managedRoot, dir); dir = dirname(dir)) {
    if (dir === entry.managedRoot && !entry.removeRoot) return;
    try {
      await rmdir(dir);
    } catch {
      return;
    }
    if (dir === entry.managedRoot) return;
  }
}

/** Deletes one owned resource through the same hash-gated delete the SDD rollback uses. Never throws. */
export async function deleteOwnedResource(entry, { homeDir, deleteFile = deleteRegularFileIfHash }) {
  try {
    const result = await deleteFile(entry.path, entry.diskHash, {
      managedRoot: entry.managedRoot, expectedParentRealpath: entry.expectedParentRealpath, trustedAnchor: homeDir
    });
    if (result?.skipped) return { outcome: SDD_RETIRE_ACTIONS.KEPT_MODIFIED, reason: result.reason };
    if (!result?.ok) return { outcome: "failed", error: result?.reason ?? "Delete refused." };
  } catch (error) {
    return { outcome: "failed", error: error.message };
  }
  await pruneEmptiedDirs(entry);
  return { outcome: "deleted" };
}
