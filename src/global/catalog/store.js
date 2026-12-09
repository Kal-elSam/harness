// Persistence for catalog snapshots.
//
//   <catalogDir>/<provider>/current.json                      latest snapshot
//   <catalogDir>/<provider>/history/<fetchedAt>-<digest8>.json  last 20 snapshots
//   <catalogDir>/<provider>/changes.jsonl                     change log (notice.js)
//   <catalogDir>/<provider>/pending-reevaluation.json         pending notice (notice.js)
//
// `<fetchedAt>` is the ISO timestamp with ":" and "." replaced by "-" so the name
// is portable and still sorts chronologically. Reads never throw: a missing,
// oversized, corrupt, foreign or digest-mismatched file reads as null. Writers
// share one exclusive lock directory per provider (stale-lock recovery) and
// publish through writeAtomicJson. Secrets and emails never reach the disk:
// every field already passed contract.js's normalizer.
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { harnessHomePaths } from "../paths.js";
import { writeAtomicJson } from "../runtime/write-atomic-json.js";
import { MAX_SNAPSHOT_BYTES, normalizeSnapshot, safeName } from "./contract.js";

export const CATALOG_HISTORY_LIMIT = 20;
const LOCK_WAIT_MS = 2000;
const LOCK_STALE_MS = 30_000;
const HISTORY_FILE = /^\d{4}-\d{2}-\d{2}T[0-9-]+Z-[0-9a-f]{8}\.json$/;

export function catalogProviderPaths(homeDir, provider) {
  if (!safeName(provider)) throw new Error(`Invalid catalog provider "${provider ?? ""}".`);
  const dir = join(harnessHomePaths(homeDir).catalogDir, provider);
  return {
    dir,
    currentPath: join(dir, "current.json"),
    historyDir: join(dir, "history"),
    changesPath: join(dir, "changes.jsonl"),
    pendingPath: join(dir, "pending-reevaluation.json"),
    lockPath: join(dir, ".lock")
  };
}

async function readSnapshotFile(path) {
  try {
    const raw = await readFile(path, "utf8");
    if (Buffer.byteLength(raw) > MAX_SNAPSHOT_BYTES) return null;
    return normalizeSnapshot(JSON.parse(raw));
  } catch {
    return null;
  }
}

export const readCurrentSnapshot = (homeDir, provider) => readSnapshotFile(catalogProviderPaths(homeDir, provider).currentPath);

/** Prior snapshots, newest first; unreadable files are skipped. */
export async function listSnapshotHistory(homeDir, provider) {
  const { historyDir } = catalogProviderPaths(homeDir, provider);
  let names;
  try { names = (await readdir(historyDir)).filter((name) => HISTORY_FILE.test(name)); } catch { return []; }
  names.sort().reverse();
  const out = [];
  for (const name of names) {
    const snapshot = await readSnapshotFile(join(historyDir, name));
    if (snapshot) out.push(snapshot);
  }
  return out;
}

/**
 * Exclusive lock directory with an owner token. A lock older than lockStaleMs can
 * only belong to a crashed writer and is moved aside atomically before the retry;
 * release removes the lock only while it still holds this owner's token.
 * Returns { locked: false } when the wait ran out.
 */
export async function withCatalogLock(homeDir, provider, work, { lockWaitMs = LOCK_WAIT_MS, lockStaleMs = LOCK_STALE_MS, now = Date.now } = {}) {
  const { dir, lockPath } = catalogProviderPaths(homeDir, provider);
  await mkdir(dir, { recursive: true });
  const token = randomBytes(8).toString("hex");
  const deadline = now() + lockWaitMs;
  for (;;) {
    try { await mkdir(lockPath); break; } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      const age = await stat(lockPath).then((s) => now() - s.mtimeMs, () => 0);
      if (age > lockStaleMs) {
        const aside = `${lockPath}.stale-${token}`;
        if (await rename(lockPath, aside).then(() => true, () => false)) await rm(aside, { recursive: true, force: true }).catch(() => {});
        continue;
      }
      if (now() >= deadline) return { locked: false };
      await delay(15);
    }
  }
  try {
    await writeFile(join(lockPath, "owner"), token);
    return { locked: true, value: await work() };
  } finally {
    const owner = await readFile(join(lockPath, "owner"), "utf8").catch(() => null);
    if (owner === token) await rm(lockPath, { recursive: true, force: true }).catch(() => {});
  }
}

export const historyFileName = (snapshot) => `${snapshot.fetchedAt.replace(/[:.]/g, "-")}-${snapshot.digest.slice(0, 8)}.json`;

async function pruneHistory(historyDir) {
  const names = (await readdir(historyDir).catch(() => [])).filter((name) => HISTORY_FILE.test(name)).sort().reverse();
  for (const name of names.slice(CATALOG_HISTORY_LIMIT)) await rm(join(historyDir, name), { force: true }).catch(() => {});
}

/**
 * Publishes the snapshot as history entry and current.json, then prunes history.
 * Statuses: written | too_large | invalid | busy. Pass assumeLocked when the caller
 * already holds the provider lock (the lock is not reentrant).
 */
export async function writeCatalogSnapshot(homeDir, provider, snapshot, { assumeLocked = false, ...lockOptions } = {}) {
  const valid = normalizeSnapshot(snapshot);
  if (!valid || valid.provider !== provider) return { status: "invalid" };
  if (Buffer.byteLength(JSON.stringify(valid, null, 2)) > MAX_SNAPSHOT_BYTES) return { status: "too_large" };
  const paths = catalogProviderPaths(homeDir, provider);
  const work = async () => {
    await mkdir(paths.historyDir, { recursive: true });
    await writeAtomicJson(join(paths.historyDir, historyFileName(valid)), valid);
    await writeAtomicJson(paths.currentPath, valid);
    await pruneHistory(paths.historyDir);
    return { status: "written", digest: valid.digest };
  };
  if (assumeLocked) return work();
  const outcome = await withCatalogLock(homeDir, provider, work, lockOptions);
  return outcome.locked ? outcome.value : { status: "busy" };
}
