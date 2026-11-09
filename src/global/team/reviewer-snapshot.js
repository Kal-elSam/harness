// kairo.reviewer-snapshot/v1 (S114, S115): a minimal, core-written record that lets the launch hook recognize a known
// Reviewer of the approved team on a FIRST launch while the core is unreachable. The core is the only writer. The hook only
// reads it and may only use it to deny (restrict-only): a snapshot never grants selection, independence, credit or acceptance.
//
// One fixed file under the harness home, one entry per projectKey:
//   <HARNESS_HOME || HOME>/.harness/reviewer-snapshots.json  = { schema, entries: { [projectKey]: entry } }
// Location uses resolveHomeDir, the same precedence as every other core path (HARNESS_HOME first, else the home directory).
//
// The entry is built only from the existing approved strategy (project-strategy-store) and the admission contract with its
// activation record (admission-contract). Nothing else: no providers, models, scores or credit.
//
// Lifecycle:
//  - TTL starts when the core generates the evidence (issuedAt), never when the hook reads the file; at most 24 hours.
//  - Written on team approval, on admission enable and disable, and on a successful negotiated route answer, and only when
//    the content differs from the live entry (or the live entry is absent or expired). A read never extends expiresAt.
//  - An explicit valid disablement, or a contract file that disappeared, rewrites an EXISTING entry with admissionEffective
//    false (and no reviewers); a project that never enabled admission never gets an entry.
//  - A corrupt contract file writes nothing and leaves the existing entry to expire on its own clock.
//  - Writers are serialized by an exclusive lock directory (stale-lock recovery) around read-modify-write, so the entries of
//    other projects are never lost; the file itself is published by temp file plus rename.
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { harnessHomePaths } from '../paths.js';
import { projectKeyForPath } from '../next/project-key.js';
import { writeAtomicJson } from '../runtime/write-atomic-json.js';
import { readAdmissionContractWithActivation } from './admission-contract.js';
import { readProjectStrategy } from './project-strategy-store.js';
import { loadProjectRoleCatalog, agentNameToRole, isGentleOwnedActor } from '../intelligence/role-catalog.js';
import { roleIdsOnRead } from '../intelligence/role-registry.js';

export const REVIEWER_SNAPSHOT_SCHEMA = 'kairo.reviewer-snapshot/v1';
/** Longest validity of an entry: Sam's decision S115 ("24 horas como maximo"). The hook enforces the same bound. */
export const REVIEWER_SNAPSHOT_TTL_MS = 24 * 3600_000;
/** The launch protocol and consumer an effective activation record must list (same test as the negotiated admission status). */
const LAUNCH_PROTOCOL = 'kairo.launch-directive/v1';
const LOCK_STALE_MS = 10_000;

export const reviewerSnapshotPath = homeDir => join(harnessHomePaths(homeDir).root, 'reviewer-snapshots.json');

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

/** The exact toplevel paths the core observed for this canonical project: the resolved root plus every linked worktree it can list. */
export function observedRoots(projectRoot, projectKey, deps = {}) {
  const exec = deps.execFileSync ?? execFileSync;
  const roots = new Set();
  const add = path => {
    try {
      const real = realpathSync(path);
      // Only paths of this same canonical project can name this entry, and only normalized absolute paths are ever listed.
      if (isAbsolute(real) && real !== '/' && projectKeyForPath(real) === projectKey) roots.add(real);
    } catch { /* a listed worktree that no longer exists is not a root */ }
  };
  add(projectRoot);
  try {
    const listed = String(exec('git', ['worktree', 'list', '--porcelain'], { cwd: projectRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
    for (const line of listed.split('\n')) if (line.startsWith('worktree ')) add(line.slice('worktree '.length).trim());
  } catch { /* the core resolved root alone */ }
  return [...roots].sort();
}

/** Agent names whose approved role is a Reviewer or independentReview role. Gentle-owned actors are handled by the hook's own rows. */
export function reviewerAgentNames(strategy, projectRoot) {
  const catalog = loadProjectRoleCatalog({ projectRoot });
  const registry = catalog.registry ?? {};
  const seated = new Set((strategy?.projectTeam ?? []).filter(row => row?.model && typeof row.role === 'string')
    .flatMap(row => roleIdsOnRead(row.role)).filter(id => registry[id]?.independentReview === true && !isGentleOwnedActor(id)));
  const names = [...agentNameToRole(catalog).byAgent].filter(([name, role]) => seated.has(role) && !isGentleOwnedActor(name)).map(([name]) => name);
  return [...new Set(names)].sort();
}

const effectiveActivation = activation => Boolean(activation?.protocolVersions?.includes(LAUNCH_PROTOCOL) && activation.consumers?.includes('hook'));

const ENTRY_KEYS = ['schema', 'projectKey', 'roots', 'approvalRef', 'reviewers', 'admissionEffective'];
const sameContent = (a, b) => ENTRY_KEYS.every(key => JSON.stringify(a?.[key]) === JSON.stringify(b?.[key]));
const live = (entry, at) => isObject(entry) && Date.parse(entry.expiresAt) > at && Date.parse(entry.issuedAt) <= at;

/**
 * The entry for a project at `now`. `contract` and `activation` come from ONE contract read. Without an enabled contract or
 * without an approved team it is an invalidating entry: admissionEffective false and no reviewers, so it can deny nothing.
 */
export async function buildReviewerSnapshotEntry({ homeDir, projectRoot, contract, activation, now }, deps = {}) {
  const projectKey = projectKeyForPath(projectRoot);
  const strategy = await (deps.readProjectStrategy ?? readProjectStrategy)(homeDir, projectRoot, deps);
  const issuedAt = new Date(now).toISOString();
  const base = { schema: REVIEWER_SNAPSHOT_SCHEMA, projectKey, roots: observedRoots(projectRoot, projectKey, deps) };
  const expiresAt = new Date(now + REVIEWER_SNAPSHOT_TTL_MS).toISOString();
  if (contract.state !== 'active' || strategy?.status !== 'active' || !Array.isArray(strategy.projectTeam)) {
    return { ...base, approvalRef: null, reviewers: [], admissionEffective: false, issuedAt, expiresAt };
  }
  const approvalRef = { approvedAt: typeof strategy.approvedAt === 'string' ? strategy.approvedAt : null,
    ...(typeof (strategy.id ?? strategy.proposalId) === 'string' ? { id: strategy.id ?? strategy.proposalId } : {}) };
  return { ...base, approvalRef, reviewers: reviewerAgentNames(strategy, projectRoot), admissionEffective: effectiveActivation(activation), issuedAt, expiresAt };
}

async function readSnapshotFile(path) {
  try {
    const doc = JSON.parse(await readFile(path, 'utf8'));
    if (isObject(doc) && doc.schema === REVIEWER_SNAPSHOT_SCHEMA && isObject(doc.entries)) return doc;
  } catch { /* absent, unreadable or corrupt: nothing to preserve */ }
  return { schema: REVIEWER_SNAPSHOT_SCHEMA, entries: {} };
}

/** Parsed snapshot file for diagnostics and tests. Never throws; an unusable file reads as no entries. */
export const readReviewerSnapshots = async homeDir => readSnapshotFile(reviewerSnapshotPath(homeDir));

/**
 * Exclusive lock directory with an owner token. A lock older than LOCK_STALE_MS can only belong to a crashed writer (one
 * critical section takes milliseconds) and is moved aside atomically before the retry; release removes the lock only while
 * it still holds this owner's token, so a recovered lock is never deleted by its previous owner.
 */
async function withLock(path, waitMs, work, { now = Date.now } = {}) {
  const lock = `${path}.lock`;
  const token = randomBytes(8).toString('hex');
  const deadline = now() + waitMs;
  for (;;) {
    try { await mkdir(lock); break; }
    catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      const age = await stat(lock).then(s => now() - s.mtimeMs, () => 0);
      if (age > LOCK_STALE_MS) {
        const aside = `${lock}.stale-${token}`;
        if (await rename(lock, aside).then(() => true, () => false)) {
          // Only one waiter wins the rename. If what it moved turns out to be a fresh lock (another waiter recovered first), put it back.
          const movedAge = await stat(aside).then(s => now() - s.mtimeMs, () => Infinity);
          if (movedAge <= LOCK_STALE_MS) await rename(aside, lock).catch(() => rm(aside, { recursive: true, force: true }));
          else await rm(aside, { recursive: true, force: true }).catch(() => {});
        }
        continue;
      }
      if (now() >= deadline) return { locked: false };
      await delay(15);
    }
  }
  try {
    await writeFile(join(lock, 'owner'), token);
    return { locked: true, value: await work() };
  } finally {
    const owner = await readFile(join(lock, 'owner'), 'utf8').catch(() => null);
    if (owner === token) await rm(lock, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Bring this project's entry in line with the approved team and the admission contract. Never throws: a failure here must
 * never change an approval, a route answer or a launch. Returns { action, ... } with action one of
 * written, unchanged, skipped, busy, failed.
 * @param {string} homeDir
 * @param {string} projectRoot
 * @param {{ trigger?: string, now?: () => number, lockWaitMs?: number }} options
 */
export async function refreshReviewerSnapshot(homeDir, projectRoot, { trigger = 'unspecified', now = Date.now, lockWaitMs = 2000 } = {}, deps = {}) {
  try {
    const { contract, activation } = await readAdmissionContractWithActivation(homeDir, projectRoot);
    // An unparseable contract proves neither enablement nor disablement: write nothing, let any entry expire on its own clock.
    if (contract.state === 'invalid') return { action: 'skipped', reason: 'contract_invalid', trigger };
    const path = reviewerSnapshotPath(homeDir);
    const projectKey = projectKeyForPath(projectRoot);
    // Nothing to invalidate and nothing to write: do not even create the harness directory for a project that never enabled admission.
    if (contract.state !== 'active' && !await stat(path).then(() => true, () => false)) return { action: 'skipped', reason: 'never_enabled', trigger };
    await mkdir(harnessHomePaths(homeDir).root, { recursive: true });
    const outcome = await withLock(path, lockWaitMs, async () => {
      const at = now();
      const file = await readSnapshotFile(path);
      const existing = file.entries[projectKey];
      // Never written for a project that never enabled admission.
      if (contract.state !== 'active' && !isObject(existing)) return { action: 'skipped', reason: 'never_enabled', trigger };
      const entry = await buildReviewerSnapshotEntry({ homeDir, projectRoot, contract, activation, now: at }, deps);
      // A live, identical entry is left alone: reading, or answering a route, never renews the validity.
      if (live(existing, at) && sameContent(existing, entry)) return { action: 'unchanged', trigger, entry: existing };
      const entries = Object.fromEntries(Object.entries(file.entries).filter(([key, value]) => key !== projectKey && live(value, at)));
      entries[projectKey] = entry;
      await writeAtomicJson(path, { schema: REVIEWER_SNAPSHOT_SCHEMA, entries });
      return { action: 'written', trigger, entry };
    }, { now });
    return outcome.locked ? outcome.value : { action: 'busy', trigger };
  } catch (error) {
    return { action: 'failed', trigger, error: error?.message ?? String(error) };
  }
}
