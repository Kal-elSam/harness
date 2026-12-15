// Managed runtime identity (Runtime Convergence S2, S7). A managed installation binds every managed component (Codex hooks,
// the Claude router plugin, owned Claude wrappers) to ONE extracted, verified distribution recorded in the managed state
// file. Resolution reads that state only: there is no fallback to a `kairo` found on PATH and none to a working tree.
//
// States, always told apart:
//   valid        the state parses, matches this compatibility and its runtime files exist
//   absent       no state and no managed evidence at all
//   corrupt      the state is unreadable or malformed, its runtime files are missing, or managed evidence exists
//                without a state file (a missing state never degrades to "legacy")
//   incompatible the state names another managed-runtime compatibility
import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { link as hardLink, lstat, mkdir, open, readFile, readdir, readlink, realpath, rename, rm, rmdir, symlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { extractArchive } from "../component-distribution.js";
import { writeAtomicText } from "./write-atomic-json.js";
import { buildAdapterContext } from "../adapter-context.js";
import { harnessHomePaths } from "../paths.js";
import { canonicalizeProjectPath, projectKeyForPath } from "../next/project-key.js";

import { MANAGED_COMPATIBILITY, MANAGED_IDENTITY_FILE, MANAGED_STATE_SCHEMA, ManagedRuntimeError, inspectManagedRuntime, managedPaths } from "./managed-state.js";
import { LAUNCHER_MARKER_PATTERN, LAUNCHER_MODE, classifyPathKairo, globalCli, isKairoInstallPath, launcherText } from "./managed-launcher.js";
export * from "./managed-state.js";

const nonEmpty = (value) => typeof value === "string" && value.trim() !== "";
const listDir = (dir) => { try { return readdirSync(dir); } catch { return []; } };


/**
 * What is installed: "managed" (valid managed state), "legacy" (no managed evidence and a legacy harness state file),
 * "none", or "inconsistent" (corrupt or incompatible managed state). Absent managed state alone is never "legacy".
 */
export function classifyInstallation({ homeDir }) {
  const managed = inspectManagedRuntime({ homeDir });
  if (managed.state === "valid") return { kind: "managed", managed };
  if (managed.state !== "absent") return { kind: "inconsistent", managed };
  const legacyState = harnessHomePaths(homeDir).statePath;
  let legacy = false;
  try { legacy = statSync(legacyState).isFile(); } catch { legacy = false; }
  return { kind: legacy ? "legacy" : "none", managed, ...(legacy ? { legacyEvidence: [legacyState] } : {}) };
}

/** The adapter context that plans host registrations (Codex hooks) against the bound runtime instead of this checkout. */
export function managedAdapterContext({ homeDir, runtime, timestamp = null, dryRun = false }) {
  // `runtime` is the explicit binding: host planners use it over runtime.json, so an update plans against its new runtime.
  return { ...buildAdapterContext({ homeDir, packageName: runtime.packageName, packageRoot: runtime.runtimeRoot, components: [], dryRun, timestamp }), runtime };
}

// ---------------------------------------------------------------------------------------------------------------------
// Install, update, repeat and rollback (Runtime Convergence S8-S10). One transaction, journaled before its first write:
// the journal keeps the exact pre-image of every file it changes and the undo of every native step it runs, so a failed
// step rolls back ALL hosts (state, Codex hooks, owned wrappers, Claude plugin registration) and an interrupted run is
// recovered by the next one. A second install of the same artifact changes nothing and writes no journal.
// ---------------------------------------------------------------------------------------------------------------------

export const MANAGED_RECEIPT_SCHEMA = "kairo.managed-receipt/v1";
export const MANAGED_JOURNAL_SCHEMA = "kairo.managed-journal/v1";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const readOrNull = async (path) => { try { return await readFile(path, "utf8"); } catch (error) { if (error?.code === "ENOENT") return null; throw error; } };

// A legacy wrapper to retire (L2 U3): `null` when nothing is at the path, else `{ preImage, link }`. A symlink's pre-image is the content of its target
// (`link` names the link target and its resolved path); a plain file has `link: null`. Anything else (a directory, a dangling or chained link) throws.
async function inspectRetiree(path) {
  const stat = await lstat(path).catch((error) => { if (error?.code === "ENOENT") return null; throw error; });
  if (stat === null) return null;
  if (!stat.isSymbolicLink()) {
    if (!stat.isFile()) throw new Error(`${path} is not a regular file or a link to one.`);
    return { preImage: await readFile(path, "utf8"), link: null };
  }
  const target = await readlink(path);
  const targetPath = resolve(dirname(path), target);
  const targetStat = await lstat(targetPath).catch(() => null);
  if (!targetStat?.isFile()) throw new Error(`${path} links to ${targetPath}, which is not a regular file.`);
  return { preImage: await readFile(targetPath, "utf8"), link: { target, targetPath } };
}
// Removes `path` only if what is there is still what was planned, with no window between the comparison and the removal (L2 batch B, F1): the
// path is renamed to a quarantine name in its own directory (atomic), the QUARANTINED file is compared with `verify`, and only then deleted.
// A mismatch puts it back without overwriting anything that appeared at the path meanwhile (link or symlink fail with EEXIST) and throws.
async function removeIfUnchanged(path, quarantine, verify) {
  try { await rename(path, quarantine); } catch (error) { if (error?.code === "ENOENT") throw new Error(`${path} changed after planning; retry.`); throw error; }
  let same = false;
  try { same = await verify(quarantine); } catch { same = false; }
  if (same) { await rm(quarantine, { force: true }); return; }
  try {
    const stat = await lstat(quarantine);
    if (stat.isSymbolicLink()) await symlink(await readlink(quarantine), path); else await hardLink(quarantine, path);
    await rm(quarantine, { force: true });
  } catch (error) {
    if (error?.code === "EEXIST") throw new Error(`${path} changed after planning; the file that was there is kept at ${quarantine} because something new appeared at ${path}; retry.`);
    throw error;
  }
  throw new Error(`${path} changed after planning; retry.`);
}
const retiredRecord = ({ path, name, link }) => ({ path, name, linkTarget: link?.target ?? null, targetPath: link?.targetPath ?? null });

async function listFiles(root, base = root) {
  const out = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) out.push(...await listFiles(path, base));
    else out.push({ path: relative(base, path).split("\\").join("/"), regular: entry.isFile() });
  }
  return out;
}

/** Checks an extracted runtime directory against its receipt: exactly the listed files, regular, with matching digests. */
export async function verifyRuntimeFiles(runtimeRoot, receipt) {
  const listed = new Map(receipt.files.map((file) => [file.path, file]));
  const present = await listFiles(runtimeRoot);
  const extra = present.filter((file) => !listed.has(file.path) || !file.regular).map((file) => file.path);
  if (extra.length) throw new Error(`The runtime holds files outside its receipt: ${extra.slice(0, 3).join(", ")}`);
  for (const file of receipt.files) {
    const path = join(runtimeRoot, file.path);
    if (!existsSync(path) || lstatSync(path).isSymbolicLink()) throw new Error(`The runtime lacks ${file.path}`);
    const bytes = await readFile(path);
    if (bytes.length !== file.bytes || sha256(bytes) !== file.sha256) throw new Error(`The runtime file ${file.path} does not match its receipt`);
  }
}

/** Reads and checks a detached receipt against its archive before anything is extracted. */
export async function verifyManagedDistribution({ archivePath, receiptPath, compatibility = MANAGED_COMPATIBILITY }) {
  const receiptText = await readFile(receiptPath, "utf8");
  let receipt;
  try { receipt = JSON.parse(receiptText); } catch { throw new Error("The receipt is not valid JSON."); }
  if (receipt?.schema !== MANAGED_RECEIPT_SCHEMA) throw new Error(`The receipt schema is not ${MANAGED_RECEIPT_SCHEMA}.`);
  if (receipt.compatibility !== compatibility) throw new ManagedRuntimeError("incompatible", `the distribution is ${receipt.compatibility}, this installer needs ${compatibility}`);
  if (!Array.isArray(receipt.files) || !receipt.files.length || typeof receipt.root !== "string" || !/^[a-z0-9-]+$/.test(receipt.root)) throw new Error("The receipt lists no files.");
  const archive = await readFile(archivePath);
  if (archive.length !== receipt.archive?.bytes || sha256(archive) !== receipt.archive?.sha256) throw new Error("The archive does not match its receipt digest.");
  return { receipt, receiptSha256: sha256(receiptText) };
}

async function withLock(paths, run) {
  await mkdir(paths.root, { recursive: true });
  let handle;
  try { handle = await open(paths.lockPath, "wx"); } catch (error) {
    if (error?.code !== "EEXIST") throw error;
    const pid = Number((await readOrNull(paths.lockPath))?.trim());
    let alive = false;
    try { alive = Number.isInteger(pid) && pid > 0 && process.kill(pid, 0); } catch { alive = false; }
    if (alive) throw new Error("Another managed runtime install or rollback is running.");
    await rm(paths.lockPath, { force: true });
    handle = await open(paths.lockPath, "wx");
  }
  try { await handle.writeFile(String(process.pid)); await handle.close(); return await run(); }
  finally { await rm(paths.lockPath, { force: true }); }
}

// The journal path is its directory entry, never a field of the JSON (L2 batch B2, S11): a journal cannot redirect its own writes.
async function readJournals(paths) {
  const journals = [];
  for (const name of listDir(paths.journalDir).filter((entry) => entry.endsWith(".json")).sort()) {
    let parsed;
    try { parsed = JSON.parse(readFileSync(join(paths.journalDir, name), "utf8")); } catch { continue; /* an unreadable journal is reported by status */ }
    journals.push({ ...(parsed && typeof parsed === "object" ? parsed : {}), path: join(paths.journalDir, name) });
  }
  return journals;
}

const writeJournal = (journal) => writeAtomicText(journal.path, `${JSON.stringify({ ...journal, path: undefined }, null, 2)}\n`);

// A retired legacy wrapper that was a symlink (L2 U3) is restored as the link only, and only while its target is exactly what it was (L2 U3 R9):
// the target is NEVER created, written or modified by a rollback. A target that vanished or changed since the migration leaves the link
// unrecreated and is reported by the caller (`decideRestores`); a link path that is no longer empty is never touched.
async function restoreLink({ path, preImage, link }) {
  const target = await lstat(link.targetPath).catch(() => null);
  if (!target?.isFile() || await readOrNull(link.targetPath) !== preImage) {
    const state = target === null ? "vanished" : target.isFile() ? "was modified" : "is no longer a regular file";
    return { path, reason: `exact restoration is unavailable: the link target ${state} after the migration; the target was not touched and the link was not recreated` };
  }
  await mkdir(dirname(path), { recursive: true });
  try { await symlink(link.target, path); } catch (error) {
    if (error?.code !== "EEXIST") throw error;
    return { path, reason: "a file was created here while the rollback ran; kept as is", lateChange: true };
  }
  return null;
}

// A file the migration removed (or a legacy wrapper it retired) comes back only into an EMPTY path (L2 batch B, F1): it is created exclusively
// (link, EEXIST when something appeared since the comparison), never renamed over whatever is there. What appeared is kept and reported.
// The state of a path right now, without following a link. Post-images and pre-images are compared in these terms (L2 batch B2, S11).
async function describePath(path) {
  const stat = await lstat(path).catch((error) => { if (error?.code === "ENOENT") return null; throw error; });
  if (stat === null) return { kind: "absent" };
  if (stat.isSymbolicLink()) return { kind: "symlink", target: await readlink(path) };
  if (stat.isFile()) return { kind: "file", sha256: sha256(await readFile(path)) };
  return { kind: "other" };
}
const sameState = (a, b) => JSON.stringify(a) === JSON.stringify(b);
// The state a journaled path must hold to be its pre-image: the link for a retired link, nothing for a file that did not exist, else the file.
// A PATH `kairo` that was a symlink (`file.symlink`, the link text exactly as readlink gave it) has that link as its pre-image.
const preState = (file) => (file.link ? { kind: "symlink", target: file.link.target } : file.symlink !== undefined ? { kind: "symlink", target: file.symlink }
  : file.preImage === null ? { kind: "absent" } : { kind: "file", sha256: sha256(file.preImage) });
const stepOf = (journal, step) => journal.files.find((file) => file.step === step)?.path ?? null;

// Replaces whatever is at `path` with a symlink to `target` in one rename: a temporary link is created next to it and renamed over it, so the
// path is never missing and a reader sees the old entry or the new link. The temporary link is removed when the rename fails.
async function replaceWithSymlink(path, target) {
  const temporary = join(dirname(path), `.${basename(path)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  await symlink(target, temporary);
  try { await rename(temporary, path); } catch (error) { await rm(temporary, { force: true }); throw error; }
}

// `postImage` is passed when the post-image is not a file the transaction writes (the PATH `kairo` becomes a symlink to the launcher).
function fileIntent(file, next, postImage) {
  return { ...file, intent: {
    preImage: preState(file),
    ...(postImage !== undefined ? { postImage } : next === undefined ? {} : { postImage: next === null ? { kind: "absent" } : { kind: "file", sha256: sha256(next) } }),
    ...(file.step === "legacy" ? { quarantine: `${file.path}.kairo-quarantine-${randomBytes(6).toString("hex")}` } : {}),
    started: false
  } };
}

async function startIntents(journal, files) {
  for (const file of files) file.intent.started = true;
  if (files.length) await writeJournal(journal);
}

// The native CLI does not expose its output bytes in advance. Record its output only after it returns.
async function settleNative(journal) {
  const entry = journal.files.find(file => file.step === "native");
  if (!entry) return;
  entry.postImage = await describePath(entry.path);
  await writeJournal(journal);
}

// Restores what the transaction owns: a path still in its pre-image needs nothing; a path that holds the post-image is restored; anything else
// was changed by someone else after the transaction and is kept (decided by decideRestores, before any native call).
async function restoreOwned(owned, exclusive = new Set()) {
  const kept = [];
  for (const { file, now, quarantine } of [...owned].reverse()) {
    const current = await describePath(file.path);
    if (file.step !== "native" && !sameState(current, now) && !sameState(current, preState(file))) {
      kept.push({ path: file.path, reason: "changed while the rollback ran; kept as is", lateChange: true, ...(quarantine ? { quarantine } : {}) });
      continue;
    }
    if (!sameState(current, preState(file))) {
      if (file.link) {
        const late = await restoreLink(file);
        if (late) { kept.push({ ...late, ...(quarantine ? { quarantine } : {}) }); continue; }
      } else if (file.symlink !== undefined) await replaceWithSymlink(file.path, file.symlink);
      else if (file.preImage === null) {
        await rm(file.path, { force: true });
        // The launcher's directory is Kairo's own; it goes with its only file when nothing else is in it (rmdir refuses a non-empty one).
        if (file.step === "launcher") await rmdir(dirname(file.path)).catch(() => {});
      } else if (exclusive.has(file.path)) {
        await mkdir(dirname(file.path), { recursive: true });
        try { await writeAtomicText(file.path, file.preImage, { createExclusive: true }); } catch (error) {
          if (error?.code !== "EEXIST") throw error;
          kept.push({ path: file.path, reason: "a file was created here while the rollback ran; kept as is", lateChange: true, ...(quarantine ? { quarantine } : {}) });
          continue;
        }
      } else { await mkdir(dirname(file.path), { recursive: true }); await writeAtomicText(file.path, file.preImage, file.mode === undefined ? undefined : { mode: file.mode }); }
    }
    if (quarantine) {
      const held = await describePath(quarantine);
      if (sameState(held, preState(file)) && sameState(await describePath(file.path), preState(file))) await rm(quarantine, { force: true });
      else if (held.kind !== "absent") kept.push({ path: file.path, reason: "the quarantine could not be cleared safely", quarantine });
    }
  }
  return kept;
}

/** A journal that was refused before anything was restored, removed or run: it names something outside the managed set or through a symlink. */
export class ManagedJournalViolationError extends Error {
  constructor(journalPath, violations) {
    super(`The managed journal ${journalPath} was refused: ${violations.join("; ")}. Nothing was restored, removed or run and the journal stays as it is; manual recovery is required.`);
    this.name = "ManagedJournalViolationError";
    this.journalPath = journalPath;
    this.violations = [...violations];
    this.manualRecovery = true;
  }
}

/**
 * A recovery whose native undo has an unknown effect: the journal is `needs-reconcile` and no undo is repeated automatically (L2 batch B2, S11).
 * Nothing new is planned until the journal is reconciled by hand.
 */
export const reconcileInstructions = (journalPath) => `The journal ${journalPath} needs-reconcile. No undo is repeated automatically. Before retrying, inspect the journal and check the listed files and Claude plugin registrations against their recorded pre-images and undo steps. Manually resolve any remaining effects without overwriting later edits, and verify that any registration still points to an existing runtime. Then back up and archive the journal outside the journal directory so it is no longer active.`;

// A rollback whose native undo failed (journal `undo-incomplete`) is retried by the same command: only the missing undo runs again.
export const retryInstructions = (journalPath) => `The journal ${journalPath} is undo-incomplete: the files are already restored and only the listed native undo is missing. Fix its cause, then run the same command again to retry the missing undo; nothing else is repeated.`;

export class ManagedUndoIncompleteError extends Error {
  constructor(undoErrors, recovered, journalPath, preserved = [], retryable = false) {
    super(`The managed undo is incomplete: ${undoErrors.join("; ")}. ${retryable ? retryInstructions(journalPath) : reconcileInstructions(journalPath)} Nothing new was planned.`);
    this.retryable = retryable;
    this.name = "ManagedUndoIncompleteError";
    this.undoErrors = [...undoErrors];
    this.recovered = [...recovered];
    this.journalPath = journalPath;
    this.preserved = preserved;
  }
}

// A journal is a file the user's account can write, so what a restore touches is checked against the set this module itself journals: the
// managed state, the Codex hooks file, the project's local settings and owned wrappers, the legacy kit agents of a migration and the runtime
// directory it created. Anything else, any path that crosses a symlink (the managed state, the journal and runtime directories and every
// ancestor of them included, component by component from the home) and any native step or undo that is not a `claude plugin` command refuses
// the WHOLE restore before the first write, removal or command. The project the journal names must be bound to something the journal does not
// say itself: the project recorded in the managed state, a project whose local settings carry the managed plugin, or the project the caller runs in.
export async function symlinkViolation(base, target) {
  const rel = relative(base, target);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return `${target} is outside ${base}`;
  let current = await realpath(base).catch(() => base);
  const parts = rel.split(sep);
  for (let index = 0; index < parts.length; index += 1) {
    current = join(current, parts[index]);
    let stat;
    try { stat = await lstat(current); } catch (error) { return error?.code === "ENOENT" ? null : `${current} cannot be inspected (${error?.code ?? "error"})`; }
    if (stat.isSymbolicLink()) return `${current} is a symbolic link`;
    if (index < parts.length - 1 && !stat.isDirectory()) return `${current} is not a directory`;
  }
  return null;
}

// Binding (L2 batch B2, S11). A transaction records its project and scope when it writes (`projectKey` from projectKeyForPath, `scope`). A
// recovery or rollback acts on a project-scoped transaction only when the key recomputed from the recorded projectDir equals the recorded key AND
// the caller runs in that same project. Nothing else is an anchor: not the managed state, not the managed plugin key of another project, not a
// `filesRestored` flag. A journal without this evidence (written before batch B2) is refused and needs reconciliation by hand.
async function bindingViolation(journal, caller) {
  if (journal.evidence !== 2 || !nonEmpty(journal.projectKey) || journal.scope !== "project") {
    return `the journal ${journal.path} was written before its project binding and post-image evidence existed; it is needs-reconcile and refused, reconcile it by hand`;
  }
  const projectDir = journal.projectDir;
  if (!nonEmpty(projectDir) || !isAbsolute(projectDir)) return `the project directory ${projectDir} is not an absolute path`;
  if (projectKeyForPath(projectDir) !== journal.projectKey) return `the project ${projectDir} named by the journal is not bound to the project key its transaction recorded`;
  if (!nonEmpty(caller) || !isAbsolute(caller) || projectKeyForPath(caller) !== journal.projectKey || canonicalizeProjectPath(caller) !== canonicalizeProjectPath(projectDir)) {
    return `the project ${projectDir} named by the journal is not bound to the project this command runs in`;
  }
  return null;
}

function isManagedRuntimePath(paths, path) {
  const name = typeof path === "string" ? basename(path) : "";
  return Boolean(name && name !== "." && name !== ".." && path === join(paths.runtimesDir, name));
}

// What a rollback may restore at the PATH `kairo` (path-launcher): a file named kairo inside the home with no symlink above it, whose recorded
// pre-image is a link into a Kairo runtime install or a Kairo launcher file, and whose post-image is exactly a link to this home's launcher.
async function pathKairoJournalProblem(file, { homeDir, paths }) {
  const path = file?.path;
  if (typeof path !== "string" || !isAbsolute(path) || basename(path) !== "kairo" || path === paths.launcherPath) return `${path} is not a PATH kairo`;
  const rel = relative(homeDir, path);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return `${path} is outside the managed set`;
  const problem = await symlinkViolation(homeDir, dirname(path));
  if (problem) return problem;
  if (file.mode !== undefined && !(Number.isInteger(file.mode) && file.mode >= 0 && file.mode <= 0o777)) return `${path} has a malformed file mode`;
  if (file.symlink !== undefined) {
    if (typeof file.symlink !== "string" || file.symlink === "" || file.preImage !== null) return `${path} has a malformed link pre-image`;
    if (!isKairoInstallPath(resolve(dirname(path), file.symlink), paths.runtimesDir)) return `${path} names a link that is not into a Kairo runtime install`;
  } else if (typeof file.preImage !== "string" || !LAUNCHER_MARKER_PATTERN.test(file.preImage)) return `${path} does not hold a Kairo launcher`;
  return null;
}

async function journalViolations(journal, { homeDir, paths, projectDir: caller = null }) {
  const violations = [];
  for (const dir of [paths.statePath, paths.journalDir]) { const problem = await symlinkViolation(homeDir, dir); if (problem) violations.push(problem); }
  const { INSTALLED_WRAPPER_COMMANDS } = await import("../hosts/claude-code.js");
  const { KIT_AGENTS } = await import("../hosts/claude-kit.js");
  const { LEGACY_KIT_ALIASES } = await import("./legacy-migration.js");
  const kitNames = new Set([...KIT_AGENTS.map((agent) => agent.name), ...LEGACY_KIT_ALIASES]);
  const allowed = new Map([[paths.statePath, homeDir], [paths.launcherPath, homeDir], [join(homeDir, ".codex", "hooks.json"), homeDir]]);
  // The PATH `kairo` a rebind replaced: the only managed path outside the harness home's own files, so it is checked on its own terms below.
  const pathEntries = (Array.isArray(journal.files) ? journal.files : []).filter((file) => file?.step === "pathkairo");
  if (pathEntries.length > 1) violations.push("the journal names more than one PATH kairo rebind");
  for (const file of pathEntries.slice(0, 1)) {
    const problem = await pathKairoJournalProblem(file, { homeDir, paths });
    if (problem) violations.push(problem); else allowed.set(file.path, homeDir);
  }
  // A path that carries a pathkairo or launcher rule appears under exactly one step: an extra entry for it (another step, another pre-image)
  // would otherwise inherit the allowance of the validated one and restore attacker-chosen bytes over whatever matches its post-image.
  const ruled = new Map([[paths.launcherPath, "launcher"], ...pathEntries.map((file) => [file?.path, "pathkairo"])]);
  const seen = new Set();
  for (const file of Array.isArray(journal.files) ? journal.files : []) {
    const step = ruled.get(file?.path);
    if (step === undefined) continue;
    if (file.step !== step) violations.push(`${file.path} is named by a ${file.step} entry but is governed by the ${step} rules`);
    if (seen.has(file.path)) violations.push(`${file.path} is named by more than one journal entry`);
    seen.add(file.path);
  }
  if (isManagedRuntimePath(paths, journal.runtimeRoot)) allowed.set(`${journal.runtimeRoot}.receipt.json`, homeDir);
  const unbound = await bindingViolation(journal, caller);
  if (unbound) violations.push(unbound);
  const projectDir = nonEmpty(journal.projectDir) && isAbsolute(journal.projectDir) ? journal.projectDir : null;
  if (projectDir) {
    allowed.set(join(projectDir, ".claude", "settings.local.json"), projectDir);
    if (canonicalizeProjectPath(projectDir) !== canonicalizeProjectPath(homeDir)) {
      for (const provider of Object.keys(INSTALLED_WRAPPER_COMMANDS)) allowed.set(join(projectDir, ".claude", "agents", `kairo-${provider}.md`), projectDir);
    }
  }
  const userWrappers = new Map();
  if (journal.rebindUserWrappers === true && projectDir) {
    for (const provider of Object.keys(INSTALLED_WRAPPER_COMMANDS)) {
      const name = `kairo-${provider}`;
      const path = join(homeDir, ".claude", "agents", `${name}.md`);
      userWrappers.set(path, name);
      allowed.set(path, homeDir);
    }
  }
  const { markerText } = await import("../hosts/render.js");
  for (const entry of journal.migration?.removed ?? []) {
    const expected = typeof entry?.name === "string" && kitNames.has(entry.name) ? join(homeDir, ".claude", "agents", `${entry.name}.md`) : null;
    if (expected && entry.path === expected) allowed.set(expected, homeDir);
    else violations.push(`${entry?.path} is outside the managed set`);
  }
  // Retired legacy wrappers (L2 U3): `~/.claude/agents/<name>.md` exactly. The retired file may be a symlink (a skillshare link), no directory
  // component of its path may be. A link's target must be a .md file inside the home; a rollback never writes it (R9), it only reads it.
  const { classifyLegacyWrapper } = await import("./legacy-migration.js");
  const retiredSpecs = new Map();
  for (const entry of Array.isArray(journal.migration?.retired) ? journal.migration.retired : []) {
    const name = entry?.name;
    const expected = typeof name === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) && !name.startsWith("kairo-") ? join(homeDir, ".claude", "agents", `${name}.md`) : null;
    if (!expected || entry.path !== expected) { violations.push(`${entry?.path} is outside the managed set`); continue; }
    allowed.set(expected, homeDir);
    if (entry.linkTarget === null || entry.linkTarget === undefined) { retiredSpecs.set(expected, null); continue; }
    const rel = typeof entry.targetPath === "string" ? relative(homeDir, entry.targetPath) : "..";
    if (typeof entry.linkTarget !== "string" || entry.targetPath !== resolve(dirname(expected), entry.linkTarget) || !rel || rel.startsWith("..") || isAbsolute(rel) || !entry.targetPath.endsWith(".md")) {
      violations.push(`${entry.targetPath} is outside the managed set`); continue;
    }
    retiredSpecs.set(expected, { target: entry.linkTarget, targetPath: entry.targetPath });
  }
  for (const file of Array.isArray(journal.files) ? journal.files : []) {
    if (typeof file?.path !== "string" || !allowed.has(file.path)) { violations.push(`${file?.path} is outside the managed set`); continue; }
    if (file.preImage !== null && typeof file.preImage !== "string") { violations.push(`${file.path} has a malformed pre-image`); continue; }
    if (userWrappers.has(file.path) && (file.step !== "wrappers" || !file.intent
      || !file.preImage?.includes(markerText("claude-code", userWrappers.get(file.path))))) {
      violations.push(`${file.path} is not an owned user wrapper rewrite`);
    }
    const base = allowed.get(file.path);
    if (file.intent !== undefined) {
      const { preImage, postImage, quarantine, started } = file.intent ?? {};
      if (!sameState(preImage, preState(file)) || typeof started !== "boolean" ||
          (file.step === "native" ? postImage !== undefined :
            file.step === "legacy" ? !sameState(postImage, { kind: "absent" }) :
              file.step === "pathkairo" ? !sameState(postImage, { kind: "symlink", target: paths.launcherPath }) :
                postImage?.kind !== "file" || !/^[a-f0-9]{64}$/.test(postImage.sha256))) {
        violations.push(`${file.path} has a malformed file intent`);
      }
      const prefix = `${file.path}.kairo-quarantine-`;
      if (file.step === "legacy" ? typeof quarantine !== "string" || !quarantine.startsWith(prefix) || !/^[a-f0-9]{12}$/.test(quarantine.slice(prefix.length)) : quarantine !== undefined) {
        violations.push(`${file.path} has an invalid quarantine intent`);
      }
    }
    if (retiredSpecs.has(file.path)) {
      if (typeof file.preImage !== "string" || classifyLegacyWrapper(file.preImage, { historicalJournal: file.intent === undefined }) === null) violations.push(`${file.path} does not hold a legacy-unmanaged wrapper`);
      if (JSON.stringify(file.link ?? null) !== JSON.stringify(retiredSpecs.get(file.path))) violations.push(`${file.path} names a link that does not match its retirement`);
      const problem = await symlinkViolation(base, dirname(file.path));
      if (problem) violations.push(problem);
      continue;
    }
    if (file.link !== undefined) { violations.push(`${file.path} names a link outside a retirement`); continue; }
    if (file.step === "pathkairo") { if (file.intent === undefined) violations.push(`${file.path} has no file intent`); continue; }
    if (file.symlink !== undefined) { violations.push(`${file.path} names a link pre-image outside a PATH kairo rebind`); continue; }
    if (file.step === "launcher" && file.path !== paths.launcherPath) { violations.push(`${file.path} is not the managed launcher`); continue; }
    if (file.mode !== undefined && !(file.step === "launcher" && Number.isInteger(file.mode) && file.mode >= 0 && file.mode <= 0o777)) { violations.push(`${file.path} has a malformed file mode`); continue; }
    const problem = base ? await symlinkViolation(base, file.path) : null;
    if (problem) violations.push(problem);
  }
  const created = journal.createdRuntime;
  if (created !== null && created !== undefined) {
    if (!isManagedRuntimePath(paths, created)) violations.push(`${created} is outside the managed set`);
    else { const problem = await symlinkViolation(homeDir, created); if (problem) violations.push(problem); }
  }
  for (const step of journal.native?.done ?? []) {
    // The forward call is history only (it is never replayed, L2 batch B2); its undos are held to the same rule as the journal's other commands.
    if (!Array.isArray(step?.argv) || step.argv[0] !== "plugin" || !step.argv.every((word) => typeof word === "string")) violations.push(`the native step ${Array.isArray(step?.argv) ? step.argv.join(" ") : String(step?.argv)} is not a plugin command`);
    for (const argv of step?.undo ?? []) {
      if (!Array.isArray(argv) || argv.length === 0 || argv[0] !== "plugin" || !argv.every((word) => typeof word === "string")) violations.push(`the native undo ${Array.isArray(argv) ? argv.join(" ") : String(argv)} is not a plugin command`);
    }
  }
  if (journal.native?.done?.length && !projectDir) violations.push("the journal names native steps without an absolute project directory");
  return [...new Set(violations)];
}

// A native step is journaled with its undo BEFORE its call (phase "intent") and marked "done" after it; a step whose call failed is marked
// "failed" and is not undone. A crash leaves the intent entry, so the recovery undoes a call that may or may not have run.
// L2 batch B2 (S11, F6): an undo runs ONCE. It is journaled as `undoing` before its call and marked `undone` after it. When it fails, or when a
// crash left it in `undoing`, its effect is UNKNOWN: it is recorded in `native.unresolved`, never repeated, and the forward call is never
// replayed to make it succeed (claude plugin commands are not assumed idempotent). The journal then needs reconciliation by hand.
// Ordinary operational errors (a failing claude CLI) end here as needs-reconcile; a crash (`error.crash`) propagates and leaves `undoing` set.
const unresolvedText = (entry) => `${entry.argv ? `${entry.argv.join(" ")}: ` : ""}${entry.reason}`;
async function undoNative(journal, run, { skip = false } = {}) {
  journal.native ??= { done: [] };
  journal.native.undone ??= [];
  journal.native.unresolved ??= [];
  if (journal.native.undoing) {
    journal.native.unresolved.push({ key: journal.native.undoing.key, argv: journal.native.undoing.argv, reason: "the process stopped inside this undo; its effect is unknown" });
    journal.native.undoing = null;
    await writeJournal(journal);
  }
  if (skip) return;
  // A failed undo of a requested rollback is retried (`retryable`); one whose effect is unknown (a crash inside it) never is.
  journal.native.unresolved = journal.native.unresolved.filter((entry) => !entry.retryable);
  const steps = journal.native.done ?? [];
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    const step = steps[index];
    if (step.phase === "failed") continue;
    for (const [position, argv] of (step.undo ?? []).entries()) {
      const key = `${index}:${position}`;
      if (journal.native.undone.includes(key) || journal.native.unresolved.some((entry) => entry.key === key)) continue;
      journal.native.undoing = { key, argv };
      await writeJournal(journal);
      try { await run(argv, { cwd: journal.projectDir }); } catch (error) {
        if (error?.crash) throw error;
        journal.native.unresolved.push({ key, argv, reason: error?.message ?? String(error), ...(journal.undoStatus === "rolled-back-by-request" ? { retryable: true } : {}) });
        journal.native.undoing = null;
        await writeJournal(journal);
        continue;
      }
      journal.native.undone.push(key);
      journal.native.undoing = null;
      await writeJournal(journal);
    }
  }
}

/**
 * Decides, BEFORE any native call (a claude command rewrites the project settings), what each journaled path holds. A path that holds its
 * pre-image or its post-image is Kairo's and is restored (`owned`); anything else was changed by someone else after the transaction and is kept
 * and reported, never overwritten (L2 batch B2, S11). A link target that a retired link needs is reported when it was modified.
 */
async function decideRestores(journal, { recovering }) {
  const { isOurs } = await import("../hosts/plan.js");
  const names = new Map([...(journal.migration?.removed ?? []), ...(journal.migration?.retired ?? [])].map((entry) => [entry.path, entry.name]));
  const owned = [];
  const preserved = [];
  const errors = [];
  for (const file of journal.files) {
    const now = await describePath(file.path);
    const expected = preState(file);
    const intended = file.intent?.started ? file.intent.postImage : undefined;
    const quarantine = file.intent?.started ? file.intent.quarantine : undefined;
    const held = quarantine ? await describePath(quarantine) : { kind: "absent" };
    const observed = file.intent?.postImage === undefined ? file.postImage : undefined;
    const matches = sameState(now, expected) || sameState(now, intended) || sameState(now, observed);
    if (held.kind !== "absent" && (!sameState(held, expected) || !matches)) {
      const reason = `the file in quarantine at ${quarantine} could not be restored safely; both locations were left as is`;
      preserved.push({ path: file.path, name: names.get(file.path) ?? null, reason });
      preserved.push({ path: quarantine, reason: "quarantine kept for reconciliation" });
      errors.push(`${file.path}: ${reason}`);
    } else if (matches) owned.push({ file, now, quarantine: held.kind === "absent" ? undefined : quarantine });
    else {
      const text = now.kind === "file" ? await readOrNull(file.path) : null;
      const indeterminate = recovering && file.intent !== undefined;
      const reason = indeterminate
        ? "does not match the recorded file states; provenance is indeterminate and the path was left as is"
        : file.step === "legacy"
          ? (text !== null && isOurs(text, "claude-code", names.get(file.path))
            ? "a changed file carrying a Kairo marker was found here after the migration; kept as is"
            : "a file or link Kairo does not own was created here after the migration; kept as is")
          : file.step === "native"
            ? "the project settings were changed after the transaction; kept as is, and the native undo is not run so that the later edit is not rewritten"
            : "changed after the transaction (a later user edit or another file); kept as is";
      preserved.push({ path: file.path, name: names.get(file.path) ?? null, reason });
      if (indeterminate) errors.push(`${file.path}: ${reason}`);
    }
    if (file.link) {
      const targetText = await readOrNull(file.link.targetPath).catch(() => undefined);
      if (typeof targetText === "string" && targetText !== file.preImage) preserved.push({ path: file.link.targetPath, name: names.get(file.path) ?? null, reason: "the link target was modified after the migration; kept as is" });
    }
  }
  return { owned, preserved, errors };
}

// Validate before recording the undo. A later settings edit on a completed transaction is an intentional preservation:
// leave its registration and runtime binding intact rather than rewriting the edit or orphaning a live registration.
async function undoTransaction(journal, run, status, ctx, { recovering = false } = {}) {
  const violations = await journalViolations(journal, ctx);
  if (violations.length) throw new ManagedJournalViolationError(journal.path, violations);
  const decision = journal.filesRestored ? null : await decideRestores(journal, { recovering });
  const settingsFile = stepOf(journal, "native");
  const settingsKept = Boolean(settingsFile && (decision?.preserved ?? journal.preserved ?? []).some((entry) => entry.path === settingsFile));
  if (!["rolled-back", "rolled-back-by-request", "recovered"].includes(journal.undoStatus)) journal.undoStatus = status;
  journal.status = "pending";
  await writeJournal(journal);
  await undoNative(journal, run, { skip: settingsKept });
  const errors = [...(decision?.errors ?? []), ...(journal.native?.unresolved ?? []).map(unresolvedText)];
  const nativeStepsRemain = (journal.native?.done ?? []).some((step, index) => step.phase !== "failed" && step.undo?.some((_, position) => !journal.native.undone.includes(`${index}:${position}`)));
  if (settingsKept && nativeStepsRemain && journal.undoStatus === "recovered" && !errors.length) {
    errors.push(`${settingsFile}: native effects from the interrupted transaction could not be undone without rewriting the preserved settings`);
  }
  let preserved = journal.preserved ?? [];
  if (decision) {
    const exclusive = new Set([...(journal.migration?.removed ?? []), ...(journal.migration?.retired ?? [])].map((entry) => entry.path));
    const keepBinding = settingsKept && nativeStepsRemain && errors.length === 0;
    if (keepBinding && decision.owned.some(({ file }) => file.step === "state")) journal.retainedBinding = true;
    const toRestore = decision.owned.filter(({ file, now }) => {
      if (!keepBinding || !["state", "launcher", "pathkairo", "codex", "wrappers", "runtime"].includes(file.step)) return true;
      if (!sameState(now, preState(file))) decision.preserved.push({ path: file.path, reason: "kept with the Claude registration to preserve the edited project settings" });
      return false;
    });
    const late = await restoreOwned(toRestore, exclusive);
    for (const { path, reason, quarantine, lateChange } of late) {
      if (quarantine || (recovering && lateChange)) errors.push(`${path}: ${reason}${quarantine ? ` (${quarantine})` : ""}`);
      if (quarantine) decision.preserved.push({ path: quarantine, reason: "quarantine kept for reconciliation" });
    }
    preserved = [...decision.preserved, ...late.map(({ path, reason }) => ({ path, reason }))];
    journal.filesRestored = true;
  }
  if (preserved.length) journal.preserved = preserved; else delete journal.preserved;
  if (errors.length) journal.undoErrors = errors; else delete journal.undoErrors;
  // Unknown or deliberately preserved native effects may still reference the runtime and receipt.
  if (journal.createdRuntime && !errors.length && !settingsKept) {
    await writeJournal(journal);
    await rm(journal.createdRuntime, { recursive: true, force: true });
    await rm(`${journal.createdRuntime}.receipt.json`, { force: true });
  }
  // Only failed native undos of a requested rollback are retryable: the files are restored, nothing else is unresolved.
  const retryable = errors.length > 0 && journal.undoStatus === "rolled-back-by-request" && errors.length === (journal.native?.unresolved ?? []).length && journal.native.unresolved.every((entry) => entry.retryable);
  journal.status = retryable ? "undo-incomplete" : errors.length ? "needs-reconcile" : journal.undoStatus;
  if (!retryable) delete journal.undoStatus;
  await writeJournal(journal);
  return { errors, preserved, retryable };
}

/**
 * Recovers interrupted transactions. Refuses incomplete historical undos rather than guessing which effects can be replayed.
 * A preserved path is reported once to the initiating command; a terminal journal does not block a later command.
 */
export async function recoverManagedRuntime({ homeDir, native, projectDir = null }) {
  const paths = managedPaths(homeDir);
  const recovered = [];
  const preserved = [];
  const interrupted = (await readJournals(paths)).filter((entry) => ["pending", "undo-incomplete", "needs-reconcile"].includes(entry.status));
  for (const journal of interrupted) {
    const retry = journal.status === "undo-incomplete" && journal.undoStatus === "rolled-back-by-request" && (journal.native?.unresolved ?? []).length > 0 && journal.native.unresolved.every((entry) => entry.retryable);
    if (journal.status !== "pending" && !retry) {
      const errors = journal.undoErrors?.length ? journal.undoErrors : (journal.native?.unresolved ?? []).map(unresolvedText);
      throw new ManagedUndoIncompleteError(errors.length ? errors : ["the journal does not establish which effects were undone"], recovered, journal.path, [...preserved, ...(journal.preserved ?? [])]);
    }
    let undo;
    try { undo = await undoTransaction(journal, native, "recovered", { homeDir, paths, projectDir }, { recovering: true }); }
    catch (error) {
      if (preserved.length) { error.preserved = preserved; error.recovered = recovered; }
      throw error;
    }
    preserved.push(...undo.preserved);
    if (undo.errors.length) throw new ManagedUndoIncompleteError(undo.errors, recovered, journal.path, preserved, undo.retryable);
    recovered.push(journal.path);
  }
  if (preserved.length) {
    const error = new Error("Recovery finished with preserved paths. No new transaction was started; you may retry the command.");
    Object.assign(error, { preserved, recovered });
    throw error;
  }
  return recovered;
}

function claudeState(state) {
  return state?.claude && typeof state.claude === "object" ? state.claude : null;
}

const runtimeIdentity = (paths, receipt) => { const id = `${receipt.packageVersion}-${receipt.archive.sha256.slice(0, 12)}`; return { id, runtimeRoot: join(paths.runtimesDir, id) }; };

// Plans the launcher file and the rebind of the PATH `kairo` to it (path-launcher), read-only. The launcher is written when it is missing or
// differs. The PATH `kairo` (the same lookup `runtime detect` reports) is replaced only when it is not already the launcher AND it is Kairo's
// own: a symlink into an @kal-elsam/kairo-runtime install or a file with the launcher marker, inside the home with no symlink above it. Anything
// else is `keep` with its reason (never overwritten); no `kairo` on PATH is nothing to rebind.
async function planLauncherChanges({ homeDir, paths, env, nodePath }) {
  const text = launcherText(homeDir, nodePath);
  const problem = await symlinkViolation(homeDir, paths.launcherPath);
  if (problem) throw new Error(`The managed launcher cannot be written: ${problem}.`);
  const stat = await lstat(paths.launcherPath).catch((error) => { if (error?.code === "ENOENT") return null; throw error; });
  if (stat && !stat.isFile()) throw new Error(`The managed launcher cannot be written: ${paths.launcherPath} is not a regular file.`);
  const current = stat ? await readFile(paths.launcherPath, "utf8") : null;
  const mode = stat ? stat.mode & 0o777 : undefined;
  const launcher = { path: paths.launcherPath, text, current, ...(mode === undefined ? {} : { mode }),
    change: current === null ? "add" : current !== text || mode !== LAUNCHER_MODE ? "rewrite" : "none" };

  const found = globalCli(env);
  let pathKairo = { action: "none", path: found.onPath };
  if (found.onPath) {
    const entry = classifyPathKairo({ homeDir, path: found.onPath });
    if (!entry.managed) {
      const keep = (reason) => ({ action: "keep", path: found.onPath, reason });
      let located = found.onPath;
      let reason = null;
      if (!isAbsolute(located)) reason = "the PATH entry is not an absolute path; kept as is";
      else {
        let rel = relative(homeDir, located);
        if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
          // The PATH may name the home through another route (a symlinked prefix): compare real locations, then work on the home-relative path.
          const realHome = await realpath(homeDir).catch(() => homeDir);
          const realDir = await realpath(dirname(located)).catch(() => null);
          rel = realDir === null ? ".." : join(relative(realHome, realDir), "kairo");
          if (!rel || rel.startsWith("..") || isAbsolute(rel)) reason = `outside the harness home ${homeDir}; kept as is`;
          else located = join(homeDir, rel);
        }
        if (!reason) reason = await symlinkViolation(homeDir, dirname(located));
      }
      if (reason) pathKairo = keep(reason);
      else if (!entry.replaceable) pathKairo = keep(entry.reason ?? "not a Kairo launcher or install; kept as is");
      else pathKairo = { action: "rewrite", path: located, to: paths.launcherPath,
        current: entry.kind === "symlink" ? { symlink: entry.link } : { text: entry.text, mode: entry.mode } };
    }
  }
  return { launcher, pathKairo, changed: launcher.change !== "none" || pathKairo.action === "rewrite" };
}

/**
 * Plans every change of an install or update of `receipt` for `projectDir` without writing anything: the managed state, the Codex hook,
 * the owned wrappers and the native plugin steps. One planner for the install (which applies it) and for the migration preview (which
 * lists it), so the preview is exactly what the install does. The runtime need not be extracted: only its paths are used.
 */
async function planManagedChanges({ homeDir, paths, receipt, receiptSha256, projectDir, nodePath, previous, rebindUserWrappers, activateCodexGuard, env }) {
  const { id, runtimeRoot } = runtimeIdentity(paths, receipt);
  const next = {
    schema: MANAGED_STATE_SCHEMA, compatibility: receipt.compatibility, packageName: receipt.packageName, packageVersion: receipt.packageVersion,
    pluginVersion: receipt.plugin.version, sourceCommit: receipt.sourceCommit, archiveSha256: receipt.archive.sha256, receiptSha256,
    runtimeRoot, nodePath, cliPath: join(runtimeRoot, "bin", "kairo.js"),
    claude: { projectDir, marketplaceSource: runtimeRoot }
  };
  const nextText = `${JSON.stringify(next, null, 2)}\n`;
  const runtime = { ...next, command: [next.nodePath, next.cliPath] };

  // Plan every change before the first write.
  const { planCodexGuard } = await import("../hosts/codex-guard-hook.js");
  const { planNativePluginSteps, planOwnedWrappers } = await import("../hosts/claude-managed-router.js");
  const context = managedAdapterContext({ homeDir, runtime, timestamp: id });
  const codexDir = join(homeDir, ".codex");
  if (activateCodexGuard === true && !existsSync(codexDir)) throw new Error("Codex guard activation requires an existing .codex directory.");
  const codexPlan = existsSync(codexDir) ? planCodexGuard(context, false, { activate: activateCodexGuard === true }) : null;
  const projectIsHome = canonicalizeProjectPath(projectDir) === canonicalizeProjectPath(homeDir);
  const wrapperPlans = projectIsHome ? [] : planOwnedWrappers({ projectDir, runtime });
  if (rebindUserWrappers === true) {
    const problem = await symlinkViolation(homeDir, join(homeDir, ".claude", "agents"));
    if (problem) throw new Error(problem);
    wrapperPlans.push(...planOwnedWrappers({ projectDir: homeDir, runtime }));
  }
  for (const plan of wrapperPlans.filter(entry => entry.changed)) {
    const problem = await symlinkViolation(plan.base, plan.path);
    if (problem) throw new Error(problem);
  }
  if (codexPlan?.changed) {
    const problem = await symlinkViolation(homeDir, codexPlan.path);
    if (problem) throw new Error(problem);
  }
  const previousClaude = previous ? claudeState(JSON.parse(readFileSync(paths.statePath, "utf8"))) : null;
  const steps = planNativePluginSteps({ homeDir, projectDir, runtimeRoot, previous: previousClaude });
  const settingsPath = join(projectDir, ".claude", "settings.local.json");
  const stateBefore = await readOrNull(paths.statePath);
  const launcherPlan = await planLauncherChanges({ homeDir, paths, env, nodePath });
  const changed = stateBefore !== nextText || codexPlan?.changed || wrapperPlans.some((plan) => plan.changed) || steps.length > 0 || launcherPlan.changed;
  return { id, runtimeRoot, nextText, context, codexPlan, wrapperPlans, steps, settingsPath, stateBefore, launcherPlan, changed };
}

/**
 * Every file change an install of `receipt` would make, as `{ path, change: add|rewrite }`, plus the native plugin steps; writes nothing.
 * Refuses (throws ManagedRuntimeError) when the managed state is corrupt or incompatible, exactly like the install.
 */
export async function previewManagedInstall({ homeDir, receipt, receiptSha256, projectDir, nodePath = process.execPath, rebindUserWrappers, activateCodexGuard, env = process.env }) {
  const paths = managedPaths(homeDir);
  const before = inspectManagedRuntime({ homeDir });
  if (before.state === "corrupt" || before.state === "incompatible") throw new ManagedRuntimeError(before.state, before.reason);
  const plan = await planManagedChanges({ homeDir, paths, receipt, receiptSha256, projectDir, nodePath, previous: before.state === "valid" ? before.runtime : null,
    rebindUserWrappers, activateCodexGuard, env });
  const kind = (path) => (existsSync(path) ? "rewrite" : "add");
  const changes = [];
  if (!existsSync(plan.runtimeRoot)) changes.push({ path: plan.runtimeRoot, change: "add", kind: "runtime" });
  const receiptPath = join(paths.runtimesDir, `${plan.id}.receipt.json`);
  if (await readOrNull(receiptPath) !== `${JSON.stringify(receipt, null, 2)}\n`) changes.push({ path: receiptPath, change: kind(receiptPath), kind: "receipt" });
  if (plan.stateBefore !== plan.nextText) changes.push({ path: paths.statePath, change: kind(paths.statePath), kind: "state" });
  const { launcher, pathKairo } = plan.launcherPlan;
  if (launcher.change !== "none") changes.push({ path: launcher.path, change: launcher.change, kind: "launcher" });
  if (plan.codexPlan?.changed) changes.push({ path: plan.codexPlan.path, change: kind(plan.codexPlan.path), kind: "codex-hook" });
  for (const wrapper of plan.wrapperPlans.filter((entry) => entry.changed)) changes.push({ path: wrapper.path, change: "rewrite", kind: "wrapper" });
  if (plan.steps.length) changes.push({ path: plan.settingsPath, change: kind(plan.settingsPath), kind: "claude-settings" });
  if (pathKairo.action === "rewrite") changes.push({ path: pathKairo.path, change: "rewrite", kind: "path-kairo", to: pathKairo.to });
  return { runtimeRoot: plan.runtimeRoot, changes, nativeSteps: plan.steps.map((step) => step.argv.join(" ")), changed: plan.changed,
    ...(pathKairo.action === "keep" ? { kept: [{ path: pathKairo.path, reason: pathKairo.reason, kind: "path-kairo" }] } : {}) };
}

// Runs the native steps of a transaction: each is journaled (with its undo) before its call and marked after it (see undoNative).
// `faultInjection.crashDuringNative: N` stops, as a dead process would, right after the N-th call ran and before it is marked done.
async function runNativeSteps({ journal, steps, native, projectDir, faultInjection = {} }) {
  let ran = 0;
  for (const entry of steps) {
    const file = journal.files.find(file => file.step === "native");
    if (file) file.intent.started = true;
    const record = { ...entry, phase: "intent" };
    journal.native.done.push(record);
    await writeJournal(journal);
    try { await native(entry.argv, { cwd: projectDir }); } catch (error) {
      if (error.crash) throw error;
      await settleNative(journal);
      record.phase = "failed";
      await writeJournal(journal);
      throw error;
    }
    // The settings file the call left is recorded before the crash seam below, so a process that dies after the call is undone exactly.
    await settleNative(journal);
    ran += 1;
    if (faultInjection.crashDuringNative === ran) { const crash = new Error(`simulated crash after native call ${ran}`); crash.crash = true; throw crash; }
    record.phase = "done";
    await writeJournal(journal);
  }
}

// A runtime directory with no managed state and no journal (the window of a process that died before it was journaled) is Kairo's own, and
// is adopted, only when it is the very runtime being installed: the only managed evidence is that directory (and its receipt file) and it
// matches the receipt file for file. Anything else stays corrupt and is refused.
async function isOwnOrphanRuntime({ before, runtimeRoot, receipt }) {
  const allowed = new Set([runtimeRoot, `${runtimeRoot}.receipt.json`]);
  if (!Array.isArray(before.evidence) || !before.evidence.length || !before.evidence.every((path) => allowed.has(path)) || !before.evidence.includes(runtimeRoot)) return false;
  try {
    const stat = await lstat(runtimeRoot);
    if (!stat.isDirectory()) return false;
    await verifyRuntimeFiles(runtimeRoot, receipt);
    return true;
  } catch { return false; }
}

/**
 * Installs or updates the managed runtime from a packed archive and its detached receipt, for one project.
 * `native(argv, { cwd })` runs one claude CLI command (createClaudeCliRunner by default).
 * `faultInjection` is a test seam: { failAt: STEP } throws a step failure, { crashAt: STEP } stops without rollback
 * (an interrupted process) so recovery can be proven, { crashDuringNative: N } stops after the N-th native call ran, and
 * { beforeLegacyRemoval } runs right before the legacy removals and { afterLegacyCompare(path) } right after the last comparison of each path and before its removal (a test swaps a file there). Steps, in order: runtime, state, codex, wrappers,
 * native, then for a migration validate, legacy (the removals) and revalidate: the legacy agents are retired only after the migration validated.
 */
export async function installManagedRuntime({ homeDir, archivePath, receiptPath, projectDir, native, nodePath = process.execPath, faultInjection = {}, migration = null, rebindUserWrappers, activateCodexGuard, env = process.env }) {
  if (!projectDir || !isAbsolute(projectDir)) throw new Error("installManagedRuntime needs an absolute projectDir.");
  if (typeof native !== "function") throw new Error("installManagedRuntime needs a native claude runner.");
  const paths = managedPaths(homeDir);
  const { receipt, receiptSha256 } = await verifyManagedDistribution({ archivePath, receiptPath });
  return withLock(paths, async () => {
    const recovered = await recoverManagedRuntime({ homeDir, native, projectDir });
    const { id, runtimeRoot } = runtimeIdentity(paths, receipt);
    let before = inspectManagedRuntime({ homeDir });
    let adopted = false;
    if (before.state === "corrupt" && before.cause === "lost" && await isOwnOrphanRuntime({ before, runtimeRoot, receipt })) { adopted = true; before = { state: "absent" }; }
    if (before.state === "corrupt" || before.state === "incompatible") throw new ManagedRuntimeError(before.state, before.reason);
    const previous = before.state === "valid" ? before.runtime : null;

    // Legacy migration (L2 U7): the removals ride in the same journaled transaction, so one rollback restores every one of them. They are
    // re-read inside the lock and checked before anything is extracted, so a refusal leaves no half-installed runtime behind. `removals` may be a
    // function: it then runs here, after the recovery above, so a retry after an interrupted migration plans against the recovered files (L2 U8).
    const removals = [];
    const plannedRemovals = typeof migration?.removals === "function" ? await migration.removals() : migration?.removals ?? [];
    for (const entry of plannedRemovals) {
      const current = await readOrNull(entry.path);
      if (current === null) continue;
      if (!(migration.owned?.(entry.name, current) ?? true)) throw new Error(`${entry.path} changed after planning; retry.`);
      removals.push({ path: entry.path, name: entry.name, preImage: current });
    }

    // Legacy fixed-model wrappers (L2 U3) are retired only when the caller names them (explicit per-item approval), as journaled links: the link
    // goes, its target is never touched. The journal rules for them are checked here too, so a retirement that could not be restored is refused now.
    const retirements = [];
    const plannedRetirements = typeof migration?.retirements === "function" ? await migration.retirements() : migration?.retirements ?? [];
    for (const entry of plannedRetirements) {
      const current = await inspectRetiree(entry.path);
      if (current === null) continue;
      if (!(migration.ownsWrapper?.(entry.name, current.preImage) ?? true)) throw new Error(`${entry.path} changed after planning; retry.`);
      retirements.push({ path: entry.path, name: entry.name, ...current });
    }
    if (retirements.length) {
      const violations = await journalViolations({ path: "(retirement pre-check)", evidence: 2, scope: "project", projectKey: projectKeyForPath(projectDir), projectDir,
        files: retirements.map(({ path, preImage, link }) => ({ path, preImage, ...(link ? { link } : {}) })),
        migration: { retired: retirements.map(retiredRecord) } }, { homeDir, paths, projectDir });
      if (violations.length) throw new Error(`The legacy wrapper retirement was refused: ${violations.join("; ")}.`);
    }

    let activeJournal = null;
    const step = async (name, run) => {
      if (faultInjection.crashAt === name) { const crash = new Error(`simulated crash at ${name}`); crash.crash = true; throw crash; }
      if (faultInjection.failAt === name) throw new Error(`simulated failure at ${name}`);
      if (!["legacy", "native"].includes(name)) await startIntents(activeJournal, activeJournal.files.filter(file => file.step === name));
      await run();
    };
    const receiptFile = join(paths.runtimesDir, `${id}.receipt.json`);
    const receiptText = `${JSON.stringify(receipt, null, 2)}\n`;
    const receiptViolation = await symlinkViolation(homeDir, receiptFile);
    if (receiptViolation) throw new Error(receiptViolation);

    // Verified runtime directory: reuse an identical one, else extract to staging and verify. The staged runtime is moved into place only after
    // the pending journal that names it is on disk, so a process that dies at any point leaves a journal the recovery can act on.
    const present = existsSync(runtimeRoot);
    let staging = null;
    if (present) await verifyRuntimeFiles(runtimeRoot, receipt);
    else {
      staging = join(paths.root, `staging-${randomBytes(6).toString("hex")}`);
      await mkdir(staging, { recursive: true });
      try {
        await extractArchive(archivePath, staging);
        const top = listDir(staging);
        if (top.length !== 1 || top[0] !== receipt.root) throw new Error("The archive root does not match its receipt.");
        await verifyRuntimeFiles(join(staging, receipt.root), receipt);
        await mkdir(paths.runtimesDir, { recursive: true });
      } catch (error) { await rm(staging, { recursive: true, force: true }); throw error; }
    }
    try {
      const createdRuntime = !present || adopted ? runtimeRoot : null;
      const receiptBefore = createdRuntime === null ? await readOrNull(receiptFile) : null;
      const repairReceipt = createdRuntime === null && receiptBefore !== receiptText;

      const { applyCodexPacing } = await import("../hosts/codex-pacing-config.js");
      const { applyOwnedWrappers } = await import("../hosts/claude-managed-router.js");
      const { nextText, context, codexPlan, wrapperPlans, steps, settingsPath, stateBefore, launcherPlan, changed: planned } = await planManagedChanges({
        homeDir, paths, receipt, receiptSha256, projectDir, nodePath, previous, rebindUserWrappers, activateCodexGuard, env });
      const { launcher, pathKairo } = launcherPlan;
      const changed = planned || removals.length > 0 || retirements.length > 0 || createdRuntime !== null || repairReceipt;
      const pathKairoResult = pathKairo.action !== "none" ? { path: pathKairo.path, action: pathKairo.action, ...(pathKairo.reason ? { reason: pathKairo.reason } : {}) } : null;
      if (!changed) return { action: "unchanged", runtimeRoot, previousRuntimeRoot: previous?.runtimeRoot ?? null, recovered, journal: null, ...(pathKairoResult ? { pathKairo: pathKairoResult } : {}) };

      const files = [fileIntent({ path: paths.statePath, preImage: stateBefore, step: "state" }, nextText)];
      if (repairReceipt) files.push(fileIntent({ path: receiptFile, preImage: receiptBefore, step: "runtime" }, receiptText));
      if (launcher.change !== "none") files.push(fileIntent({ path: launcher.path, preImage: launcher.current, ...(launcher.mode === undefined ? {} : { mode: launcher.mode }), step: "launcher" }, launcher.text));
      if (codexPlan?.changed) files.push(fileIntent({ path: codexPlan.path, preImage: existsSync(codexPlan.path) ? codexPlan.current : null, step: "codex" }, codexPlan.next));
      for (const plan of wrapperPlans.filter((entry) => entry.changed)) files.push(fileIntent({ path: plan.path, preImage: plan.current, step: "wrappers" }, plan.next));
      if (steps.length) files.push(fileIntent({ path: settingsPath, preImage: await readOrNull(settingsPath), step: "native" }));
      if (pathKairo.action === "rewrite") {
        const { current } = pathKairo;
        files.push(fileIntent({ path: pathKairo.path, preImage: current.symlink === undefined ? current.text : null,
          ...(current.symlink === undefined ? { mode: current.mode } : { symlink: current.symlink }), step: "pathkairo" }, undefined, { kind: "symlink", target: pathKairo.to }));
      }
      for (const removal of removals) files.push(fileIntent({ path: removal.path, preImage: removal.preImage, step: "legacy" }, null));
      for (const { path, preImage, link } of retirements) files.push(fileIntent({ path, preImage, ...(link ? { link } : {}), step: "legacy" }, null));
      await mkdir(paths.journalDir, { recursive: true });
      const journal = {
        path: join(paths.journalDir, `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomBytes(4).toString("hex")}.json`),
        evidence: 2, scope: "project", projectKey: projectKeyForPath(projectDir),
        schema: MANAGED_JOURNAL_SCHEMA, status: "pending", action: migration ? "migrate" : previous ? "update" : "install", projectDir,
        previousRuntimeRoot: previous?.runtimeRoot ?? null, runtimeRoot, createdRuntime, stateAfterSha256: sha256(nextText), files, native: { done: [] },
        ...(rebindUserWrappers === true ? { rebindUserWrappers: true } : {}),
        ...(migration ? { migration: { removed: removals.map(({ path, name }) => ({ path, name })), ...(retirements.length ? { retired: retirements.map(retiredRecord) } : {}) } } : {})
      };
      await writeJournal(journal);
      activeJournal = journal;

      if (!present) {
        try { await rename(join(staging, receipt.root), runtimeRoot); } catch (error) { await rm(journal.path, { force: true }); throw error; }
      }
      try {
        await step("runtime", async () => {
          if (createdRuntime !== null || repairReceipt) await writeAtomicText(receiptFile, receiptText);
        });
        await step("state", async () => {
          await mkdir(paths.root, { recursive: true });
          await writeAtomicText(paths.statePath, nextText);
          const inspected = inspectManagedRuntime({ homeDir });
          if (inspected.state !== "valid" || inspected.runtime.runtimeRoot !== runtimeRoot) throw new Error("The install did not leave a valid managed runtime.");
        });
        // The launcher goes in right after the state it reads; the PATH `kairo` is rebound to it only after every host step succeeded, so a
        // failed install never leaves PATH pointing at a launcher whose runtime was rolled back (and a rollback undoes the link first).
        await step("launcher", async () => {
          if (launcher.change === "none") return;
          await mkdir(paths.binDir, { recursive: true });
          const problem = await symlinkViolation(homeDir, paths.launcherPath);
          if (problem) throw new Error(problem);
          await writeAtomicText(paths.launcherPath, launcher.text, { mode: LAUNCHER_MODE });
        });
        await step("codex", async () => { if (codexPlan?.changed) await applyCodexPacing(context, codexPlan); });
        await step("wrappers", () => applyOwnedWrappers(wrapperPlans));
        await step("native", () => runNativeSteps({ journal, steps, native, projectDir, faultInjection }));
        await step("pathkairo", async () => {
          if (pathKairo.action !== "rewrite") return;
          const entry = journal.files.find((file) => file.step === "pathkairo");
          if (!sameState(await describePath(pathKairo.path), preState(entry))) throw new Error(`${pathKairo.path} changed after planning; retry.`);
          if (!sameState(await describePath(paths.launcherPath), { kind: "file", sha256: sha256(launcher.text) })) throw new Error("The managed launcher is not in place; the PATH kairo was not rebound.");
          await replaceWithSymlink(pathKairo.path, pathKairo.to);
          if (!sameState(await describePath(pathKairo.path), { kind: "symlink", target: pathKairo.to })) throw new Error(`${pathKairo.path} was not rebound to the managed launcher.`);
        });
        // A migration is committed only when the home now resolves to the managed runtime (L5: no PATH fallback after it). The legacy agents are
        // retired AFTER that validation, each one only while it still holds the bytes that were planned, and the home is validated again.
        if (migration) {
          await step("validate", async () => {
            const inspected = inspectManagedRuntime({ homeDir });
            if (inspected.state !== "valid" || inspected.runtime.runtimeRoot !== runtimeRoot) throw new Error("The migration did not leave a valid managed runtime.");
          });
          await step("legacy", async () => {
            await faultInjection.beforeLegacyRemoval?.();
            const startRemoval = async (path) => {
              const file = files.find(entry => entry.path === path);
              await startIntents(journal, [file]);
              await faultInjection.afterLegacyCompare?.(path);
              return file.intent.quarantine;
            };
            const unchanged = async (removal) => (await readOrNull(removal.path)) === removal.preImage;
            for (const removal of removals) if (!await unchanged(removal)) throw new Error(`${removal.path} changed after planning; retry.`);
            for (const removal of removals) {
              if (!await unchanged(removal)) throw new Error(`${removal.path} changed after planning; retry.`);
              const quarantine = await startRemoval(removal.path);
              await removeIfUnchanged(removal.path, quarantine, async (held) => (await lstat(held)).isFile() && await readFile(held, "utf8") === removal.preImage);
            }
            const retireeUnchanged = async (retiree) => { const now = await inspectRetiree(retiree.path).catch(() => undefined); return Boolean(now) && now.preImage === retiree.preImage && JSON.stringify(now.link) === JSON.stringify(retiree.link); };
            for (const retiree of retirements) if (!await retireeUnchanged(retiree)) throw new Error(`${retiree.path} changed after planning; retry.`);
            const heldRetiree = async (held, retiree) => {
              const stat = await lstat(held);
              if (!retiree.link) return stat.isFile() && await readFile(held, "utf8") === retiree.preImage;
              return stat.isSymbolicLink() && await readlink(held) === retiree.link.target && await readOrNull(retiree.link.targetPath) === retiree.preImage;
            };
            for (const retiree of retirements) {
              if (!await retireeUnchanged(retiree)) throw new Error(`${retiree.path} changed after planning; retry.`);
              const quarantine = await startRemoval(retiree.path);
              await removeIfUnchanged(retiree.path, quarantine, (held) => heldRetiree(held, retiree));
            }
          });
          await step("revalidate", async () => {
            const inspected = inspectManagedRuntime({ homeDir });
            if (inspected.state !== "valid" || inspected.runtime.runtimeRoot !== runtimeRoot) throw new Error("The migration did not leave a valid managed runtime.");
            for (const removal of removals) if (existsSync(removal.path)) throw new Error(`The migration did not remove ${removal.path}.`);
            for (const retiree of retirements) {
              if (await lstat(retiree.path).catch(() => null) !== null) throw new Error(`The migration did not retire ${retiree.path}.`);
              if (retiree.link && await readOrNull(retiree.link.targetPath) !== retiree.preImage) throw new Error(`The migration changed the link target ${retiree.link.targetPath}.`);
            }
          });
        }
      } catch (error) {
        if (error.crash) throw error;
        const { errors, preserved } = await undoTransaction(journal, native, "rolled-back", { homeDir, paths, projectDir });
        if (preserved.length) error.preserved = preserved;
        if (errors.length) error.journalPath = journal.path;
        error.rolledBack = errors.length === 0;
        if (errors.length) { error.rollbackIncomplete = true; error.undoErrors = errors; }
        throw error;
      }
      journal.status = "committed";
      await writeJournal(journal);
      return { action: journal.action, runtimeRoot, previousRuntimeRoot: journal.previousRuntimeRoot, recovered, journal: journal.path,
        ...(pathKairoResult ? { pathKairo: pathKairoResult } : {}),
        ...(migration ? { removed: removals.map(({ name, path }) => ({ name, path })) } : {}), ...(retirements.length ? { retired: retirements.map(({ name, path }) => ({ name, path })) } : {}) };
    } finally { if (staging) await rm(staging, { recursive: true, force: true }); }
  });
}

/**
 * Deactivates Kairo in ONE project with the native per-project mechanism (claude plugin disable --scope local), as one journaled transaction
 * (action "deactivate"): `rollbackManagedRuntime` re-enables it and a failed step undoes itself. The managed state, the other projects and the
 * hosts are not touched. Needs a valid managed runtime and a project where Kairo is active; a project already deactivated answers "unchanged".
 * With `preview` it only reports the plan: no lock, no journal, no command. `faultInjection` is the same test seam as the install's.
 */
export async function deactivateManagedProject({ homeDir, projectDir, native, preview = false, faultInjection = {} }) {
  if (!projectDir || !isAbsolute(projectDir)) throw new Error("deactivateManagedProject needs an absolute projectDir.");
  if (!preview && typeof native !== "function") throw new Error("deactivateManagedProject needs a native claude runner.");
  const paths = managedPaths(homeDir);
  const { MANAGED_PLUGIN_ID, planProjectDeactivation } = await import("../hosts/claude-managed-router.js");
  const plan = () => {
    const inspected = inspectManagedRuntime({ homeDir });
    if (inspected.state !== "valid") throw new ManagedRuntimeError(inspected.state, inspected.reason);
    const deactivation = planProjectDeactivation({ projectDir });
    if (deactivation.status === "not-activated") throw new Error(`Kairo is not active in ${projectDir}: its local settings do not enable ${MANAGED_PLUGIN_ID}.`);
    return { runtime: inspected.runtime, deactivation };
  };
  if (preview) {
    const { runtime, deactivation } = plan();
    return { action: "preview", projectDir, runtimeRoot: runtime.runtimeRoot, status: deactivation.status, settingsPath: deactivation.settingsPath, nativeSteps: deactivation.steps.map((step) => step.argv.join(" ")) };
  }
  return withLock(paths, async () => {
    const recovered = await recoverManagedRuntime({ homeDir, native, projectDir });
    const { runtime, deactivation } = plan();
    if (!deactivation.steps.length) return { action: "unchanged", projectDir, runtimeRoot: runtime.runtimeRoot, recovered, journal: null };
    const stateText = await readOrNull(paths.statePath);
    await mkdir(paths.journalDir, { recursive: true });
    const journal = {
      path: join(paths.journalDir, `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomBytes(4).toString("hex")}.json`),
      evidence: 2, scope: "project", projectKey: projectKeyForPath(projectDir),
      schema: MANAGED_JOURNAL_SCHEMA, status: "pending", action: "deactivate", projectDir, previousRuntimeRoot: runtime.runtimeRoot, runtimeRoot: runtime.runtimeRoot,
      createdRuntime: null, stateAfterSha256: sha256(stateText), files: [fileIntent({ path: deactivation.settingsPath, preImage: await readOrNull(deactivation.settingsPath), step: "native" })], native: { done: [] }
    };
    await writeJournal(journal);
    try {
      await runNativeSteps({ journal, steps: deactivation.steps, native, projectDir, faultInjection });
    } catch (error) {
      if (error.crash) throw error;
      const { errors, preserved } = await undoTransaction(journal, native, "rolled-back", { homeDir, paths, projectDir });
      if (preserved.length) error.preserved = preserved;
      if (errors.length) error.journalPath = journal.path;
      error.rolledBack = errors.length === 0;
      if (errors.length) { error.rollbackIncomplete = true; error.undoErrors = errors; }
      throw error;
    }
    journal.status = "committed";
    await writeJournal(journal);
    return { action: "deactivate", projectDir, runtimeRoot: runtime.runtimeRoot, recovered, journal: journal.path };
  });
}

/**
 * A rollback refused because the managed state is missing, corrupt or incompatible, or no longer bound to the last
 * committed install. `recovered` lists the interrupted (pending) journals recovered before the refusal: the message says
 * nothing was changed only when that list is empty; otherwise it reports that the recovery restored files and that only
 * the rollback itself was refused.
 */
export class ManagedRollbackRefusedError extends Error {
  constructor(state, reason, recovered = []) {
    const count = recovered.length;
    const outcome = count
      ? `${count} interrupted transaction${count === 1 ? " was" : "s were"} recovered first (${count === 1 ? "its" : "their"} files are back to their pre-images); the rollback itself was refused`
      : "Rollback refused and nothing was changed";
    super(`Kairo managed runtime is ${state}: ${reason}. ${outcome}; manual recovery is required.`);
    this.name = "ManagedRollbackRefusedError";
    this.state = state;
    this.reason = reason;
    this.recovered = [...recovered];
    this.manualRecovery = true;
  }
}

/**
 * Rolls back the last committed transaction exactly: its native steps are undone and every file it changed returns to its
 * pre-image. Fail-closed: the rollback is refused unless the current state is valid and bound to that transaction's
 * runtime, or is byte for byte the state that transaction committed. A missing, corrupt (even when it still parses) or
 * incompatible state is reported with its state and needs manual recovery. Interrupted (pending) transactions are
 * recovered first, exactly as install does; a refusal changes nothing beyond that recovery and reports it.
 */
export async function rollbackManagedRuntime({ homeDir, native, projectDir = null }) {
  const paths = managedPaths(homeDir);
  return withLock(paths, async () => {
    // A journal whose native undo has an unknown effect (needs-reconcile) is refused by the recovery below: nothing older is rolled back over it.
    const recovered = await recoverManagedRuntime({ homeDir, native, projectDir });
    const journals = await readJournals(paths);
    // The retry of an undo-incomplete rollback (selected by the recovery above) completed it: that is this command's rollback, nothing older is rolled back.
    const completed = journals.filter((entry) => recovered.includes(entry.path) && entry.status === "rolled-back-by-request").at(-1);
    if (completed) return { action: "rolled-back", restoredRuntimeRoot: completed.previousRuntimeRoot, journal: completed.path, recovered, undoErrors: [] };
    // A preserved installation is the new baseline; rolling back older registrations across it would break the retained runtime.
    const baseline = journals.findLastIndex(entry => entry.retainedBinding === true && entry.status === "rolled-back-by-request");
    const journal = journals.slice(baseline + 1).filter((entry) => entry.status === "committed").at(-1);
    if (!journal) return { action: "nothing-to-roll-back", recovered };
    const stateText = await readOrNull(paths.statePath);
    const recorded = nonEmpty(journal.stateAfterSha256) && stateText !== null && sha256(stateText) === journal.stateAfterSha256;
    if (!recorded) {
      const inspected = inspectManagedRuntime({ homeDir });
      if (inspected.state !== "valid") throw new ManagedRollbackRefusedError(inspected.state, inspected.reason, recovered);
      if (inspected.runtime.runtimeRoot !== journal.runtimeRoot) {
        throw new ManagedRollbackRefusedError("valid", "the managed state changed after the last install", recovered);
      }
    }
    // A file the user created after a migration at a path the migration had removed is not Kairo's: it stays (reported), never overwritten.
    // A Kairo-marked file there (for example the same kit agent written again by `kairo setup`) is restored to its pre-migration bytes.
    const { errors, preserved, retryable } = await undoTransaction(journal, native, "rolled-back-by-request", { homeDir, paths, projectDir });
    return { action: errors.length ? "undo-incomplete" : "rolled-back", restoredRuntimeRoot: journal.previousRuntimeRoot, journal: journal.path, recovered, undoErrors: errors, ...(retryable ? { retryable } : {}), ...(preserved.length ? { preserved } : {}) };
  });
}
