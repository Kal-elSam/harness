// Change log and pending-reevaluation notice. A catalog change never edits an
// approved team: it only leaves (1) an append-only log of what changed and
// (2) one notice file saying a re-evaluation is pending. Nothing here reads or
// writes team, strategy or approval files, and nothing clears the notice except
// an explicit clearPendingReevaluation() call from whoever re-evaluated.
import { mkdir, readFile, rm } from "node:fs/promises";
import { writeAtomicJson, writeAtomicText } from "../runtime/write-atomic-json.js";
import { safeIso } from "./contract.js";
import { hasChanges } from "./diff.js";
import { catalogProviderPaths, withCatalogLock } from "./store.js";

export const CATALOG_CHANGE_SCHEMA = "kairo.catalog-change/v1";
export const CATALOG_PENDING_SCHEMA = "kairo.catalog-pending/v1";
export const MAX_CHANGE_LINES = 500;
const MAX_PENDING_CHANGES = 20;
const MAX_IDS = 50;
const PENDING_NOTE = "The model catalog changed. Approved teams are not modified; re-evaluate explicitly to adopt any change.";

const cap = (list) => list.slice(0, MAX_IDS);

/** Compact, secret-free summary of a diff: ids, counts and enums only. */
export function summarizeDiff(diff) {
  return {
    added: cap(diff.added), addedCount: diff.added.length,
    removed: cap(diff.removed), removedCount: diff.removed.length,
    accessChanged: cap(diff.accessChanged), aliasChanged: cap(diff.aliasChanged),
    newerGenerationDetected: cap(diff.newerGenerationDetected),
    coverageChanged: diff.coverageChanged
  };
}

async function readJsonLines(path) {
  let raw;
  try { raw = await readFile(path, "utf8"); } catch { return []; }
  const out = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      if (entry?.schema === CATALOG_CHANGE_SCHEMA && typeof entry.toDigest === "string") out.push(entry);
    } catch { /* skip a corrupt line */ }
  }
  return out;
}

export async function readPendingReevaluation(homeDir, provider) {
  try {
    const doc = JSON.parse(await readFile(catalogProviderPaths(homeDir, provider).pendingPath, "utf8"));
    if (doc?.schema !== CATALOG_PENDING_SCHEMA || !Array.isArray(doc.changes)) return null;
    return doc;
  } catch {
    return null;
  }
}

export async function clearPendingReevaluation(homeDir, provider) {
  await rm(catalogProviderPaths(homeDir, provider).pendingPath, { force: true });
}

/** Entries recorded after the one whose toDigest is `sinceDigest`; every entry when it is absent or unknown. */
export async function readCatalogChanges(homeDir, provider, sinceDigest) {
  const entries = await readJsonLines(catalogProviderPaths(homeDir, provider).changesPath);
  if (!sinceDigest) return entries;
  const index = entries.map((entry) => entry.toDigest).lastIndexOf(sinceDigest);
  return index === -1 ? entries : entries.slice(index + 1);
}

/**
 * Logs a diff and raises/updates the pending notice. A baseline or empty diff
 * records nothing. Statuses: recorded true | false (reason) | busy.
 */
export async function recordCatalogChange(homeDir, provider, { diff, at = new Date().toISOString() }, { assumeLocked = false, ...lockOptions } = {}) {
  if (!hasChanges(diff)) return { recorded: false, reason: diff?.initial ? "baseline" : "no_change" };
  const when = safeIso(at) ?? new Date().toISOString();
  const paths = catalogProviderPaths(homeDir, provider);
  const work = async () => {
    await mkdir(paths.dir, { recursive: true });
    const entry = { schema: CATALOG_CHANGE_SCHEMA, at: when, provider, fromDigest: diff.fromDigest, toDigest: diff.toDigest, summary: summarizeDiff(diff) };
    const lines = [...await readJsonLines(paths.changesPath), entry].slice(-MAX_CHANGE_LINES);
    await writeAtomicText(paths.changesPath, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
    const pending = await readPendingReevaluation(homeDir, provider);
    await writeAtomicJson(paths.pendingPath, {
      schema: CATALOG_PENDING_SCHEMA,
      provider,
      firstDetectedAt: pending?.firstDetectedAt ?? when,
      updatedAt: when,
      fromDigest: pending?.fromDigest ?? diff.fromDigest,
      toDigest: diff.toDigest,
      changeCount: (pending?.changeCount ?? 0) + 1,
      note: PENDING_NOTE,
      changes: [...(pending?.changes ?? []), { at: when, fromDigest: diff.fromDigest, toDigest: diff.toDigest, summary: entry.summary }].slice(-MAX_PENDING_CHANGES)
    });
    return { recorded: true };
  };
  if (assumeLocked) return work();
  const outcome = await withCatalogLock(homeDir, provider, work, lockOptions);
  return outcome.locked ? outcome.value : { recorded: false, reason: "busy" };
}
