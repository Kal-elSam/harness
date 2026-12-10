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
import { lstat, mkdir, open, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { extractArchive } from "../component-distribution.js";
import { writeAtomicText } from "./write-atomic-json.js";
import { buildAdapterContext } from "../adapter-context.js";
import { harnessHomePaths } from "../paths.js";

import { MANAGED_COMPATIBILITY, MANAGED_IDENTITY_FILE, MANAGED_STATE_SCHEMA, ManagedRuntimeError, inspectManagedRuntime, managedPaths } from "./managed-state.js";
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

async function readJournals(paths) {
  const journals = [];
  for (const name of listDir(paths.journalDir).filter((entry) => entry.endsWith(".json")).sort()) {
    try { journals.push({ path: join(paths.journalDir, name), ...JSON.parse(readFileSync(join(paths.journalDir, name), "utf8")) }); } catch { /* an unreadable journal is reported by status */ }
  }
  return journals;
}

const writeJournal = (journal) => writeAtomicText(journal.path, `${JSON.stringify({ ...journal, path: undefined }, null, 2)}\n`);

async function restoreFiles(files) {
  for (const file of [...files].reverse()) {
    if (file.preImage === null) await rm(file.path, { force: true });
    else { await mkdir(dirname(file.path), { recursive: true }); await writeAtomicText(file.path, file.preImage); }
  }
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

/** A recovery whose native undo did not complete: the journal stays `undo-incomplete`, the next run retries the missing undo, nothing new is planned. */
export class ManagedUndoIncompleteError extends Error {
  constructor(undoErrors, recovered, journalPath) {
    super(`The undo of an interrupted transaction is incomplete (${undoErrors.join("; ")}). The journal ${journalPath} stays undo-incomplete; fix the cause and run again to retry only the missing undo. Nothing new was planned.`);
    this.name = "ManagedUndoIncompleteError";
    this.undoErrors = [...undoErrors];
    this.recovered = [...recovered];
    this.journalPath = journalPath;
  }
}

// A journal is a file the user's account can write, so what a restore touches is checked against the set this module itself journals: the
// managed state, the Codex hooks file, the project's local settings and owned wrappers, the legacy kit agents of a migration and the runtime
// directory it created. Anything else, any path that crosses a symlink and any native undo that is not a `claude plugin` command refuses the
// WHOLE restore before the first write, removal or command.
async function symlinkViolation(base, target) {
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

async function journalViolations(journal, { homeDir, paths }) {
  const violations = [];
  const { INSTALLED_WRAPPER_COMMANDS } = await import("../hosts/claude-code.js");
  const { KIT_AGENTS } = await import("../hosts/claude-kit.js");
  const { LEGACY_KIT_ALIASES } = await import("./legacy-migration.js");
  const kitNames = new Set([...KIT_AGENTS.map((agent) => agent.name), ...LEGACY_KIT_ALIASES]);
  const allowed = new Map([[paths.statePath, null], [join(homeDir, ".codex", "hooks.json"), homeDir]]);
  const projectDir = nonEmpty(journal.projectDir) && isAbsolute(journal.projectDir) ? journal.projectDir : null;
  if (projectDir) {
    allowed.set(join(projectDir, ".claude", "settings.local.json"), projectDir);
    for (const provider of Object.keys(INSTALLED_WRAPPER_COMMANDS)) allowed.set(join(projectDir, ".claude", "agents", `kairo-${provider}.md`), projectDir);
  }
  for (const entry of journal.migration?.removed ?? []) {
    const expected = typeof entry?.name === "string" && kitNames.has(entry.name) ? join(homeDir, ".claude", "agents", `${entry.name}.md`) : null;
    if (expected && entry.path === expected) allowed.set(expected, homeDir);
    else violations.push(`${entry?.path} is outside the managed set`);
  }
  for (const file of Array.isArray(journal.files) ? journal.files : []) {
    if (typeof file?.path !== "string" || !allowed.has(file.path)) { violations.push(`${file?.path} is outside the managed set`); continue; }
    if (file.preImage !== null && typeof file.preImage !== "string") { violations.push(`${file.path} has a malformed pre-image`); continue; }
    const base = allowed.get(file.path);
    const problem = base ? await symlinkViolation(base, file.path) : null;
    if (problem) violations.push(problem);
  }
  const created = journal.createdRuntime;
  if (created !== null && created !== undefined) {
    const name = typeof created === "string" ? basename(created) : "";
    if (!name || name === "." || name === ".." || created !== join(paths.runtimesDir, name)) violations.push(`${created} is outside the managed set`);
    else { const stat = await lstat(created).catch(() => null); if (stat?.isSymbolicLink()) violations.push(`${created} is a symbolic link`); }
  }
  for (const step of journal.native?.done ?? []) {
    for (const argv of step?.undo ?? []) {
      if (!Array.isArray(argv) || argv.length === 0 || argv[0] !== "plugin" || !argv.every((word) => typeof word === "string")) violations.push(`the native undo ${Array.isArray(argv) ? argv.join(" ") : String(argv)} is not a plugin command`);
    }
  }
  if (journal.native?.done?.length && !projectDir) violations.push("the journal names native steps without an absolute project directory");
  return [...new Set(violations)];
}

// A native step is journaled with its undo BEFORE its call (phase "intent") and marked "done" after it; a step whose call failed is marked
// "failed" and is not undone. A crash leaves the intent entry, so the recovery replays the undo of a call that may have run (its undo may then
// fail harmlessly: that is a warning, never an error). Every undo that succeeded is recorded, so a retry runs only the ones still missing.
async function undoNative(journal, run) {
  const errors = [];
  journal.native ??= { done: [] };
  journal.native.undone ??= [];
  const steps = journal.native.done ?? [];
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    const step = steps[index];
    if (step.phase === "failed") continue;
    for (const [position, argv] of (step.undo ?? []).entries()) {
      const key = `${index}:${position}`;
      if (journal.native.undone.includes(key)) continue;
      try {
        await run(argv, { cwd: journal.projectDir });
        journal.native.undone.push(key);
        await writeJournal(journal);
      } catch (error) {
        if (step.phase === "intent") { journal.native.undone.push(key); (journal.undoWarnings ??= []).push(`${argv.join(" ")}: ${error.message}`); await writeJournal(journal); }
        else errors.push(`${argv.join(" ")}: ${error.message}`);
      }
    }
  }
  return errors;
}

/** The removed legacy paths that now hold a file Kairo does not own (a user file created or swapped in since): never overwritten. */
async function preservedRemovals(journal) {
  const preserved = [];
  if (!journal.migration?.removed?.length) return preserved;
  const { isOurs } = await import("../hosts/plan.js");
  for (const { path, name } of journal.migration.removed) {
    const current = await readOrNull(path);
    if (current !== null && !isOurs(current, "claude-code", name)) preserved.push({ path, name, reason: "a file Kairo does not own was created here after the migration; kept as is" });
  }
  return preserved;
}

/**
 * Undoes one journaled transaction: validate the journal, native steps in reverse, then every file back to its pre-image, then a runtime it
 * created. A file a user created or swapped in at a path the transaction had removed is kept (reported, the pre-image stays as history).
 * When a native undo fails the journal ends `undo-incomplete` (never a terminal status) and keeps the terminal status it will take once
 * the missing undo succeeds in `pendingStatus`; the files are restored once, never again on a retry. Returns `{ errors, preserved }`.
 */
async function undoTransaction(journal, run, status, ctx) {
  const violations = await journalViolations(journal, ctx);
  if (violations.length) throw new ManagedJournalViolationError(journal.path, violations);
  const errors = await undoNative(journal, run);
  let preserved = journal.preserved ?? [];
  if (!journal.filesRestored) {
    preserved = await preservedRemovals(journal);
    const again = await journalViolations(journal, ctx);
    if (again.length) throw new ManagedJournalViolationError(journal.path, again);
    const kept = new Set(preserved.map((entry) => entry.path));
    await restoreFiles(journal.files.filter((file) => !kept.has(file.path)));
    if (journal.createdRuntime) {
      await rm(journal.createdRuntime, { recursive: true, force: true });
      await rm(`${journal.createdRuntime}.receipt.json`, { force: true });
    }
    journal.filesRestored = true;
    if (preserved.length) journal.preserved = preserved;
  }
  if (errors.length) {
    journal.pendingStatus ??= status;
    journal.status = "undo-incomplete";
    journal.undoErrors = errors;
  } else {
    if (journal.undoErrors) { journal.earlierUndoErrors = journal.undoErrors; delete journal.undoErrors; }
    journal.status = journal.pendingStatus ?? status;
    delete journal.pendingStatus;
  }
  await writeJournal(journal);
  return { errors, preserved };
}

/**
 * Recovers interrupted transactions (status pending) and finishes the undo of an `undo-incomplete` one: every file back to its pre-image,
 * native steps undone. When an undo still fails it throws ManagedUndoIncompleteError: nothing newer is recovered or planned until it succeeds.
 */
export async function recoverManagedRuntime({ homeDir, native }) {
  const paths = managedPaths(homeDir);
  const recovered = [];
  for (const journal of (await readJournals(paths)).filter((entry) => entry.status === "pending" || entry.status === "undo-incomplete")) {
    const { errors } = await undoTransaction(journal, native, "recovered", { homeDir, paths });
    if (errors.length) throw new ManagedUndoIncompleteError(errors, recovered, journal.path);
    recovered.push(journal.path);
  }
  return recovered;
}

function claudeState(state) {
  return state?.claude && typeof state.claude === "object" ? state.claude : null;
}

const runtimeIdentity = (paths, receipt) => { const id = `${receipt.packageVersion}-${receipt.archive.sha256.slice(0, 12)}`; return { id, runtimeRoot: join(paths.runtimesDir, id) }; };

/**
 * Plans every change of an install or update of `receipt` for `projectDir` without writing anything: the managed state, the Codex hook,
 * the owned wrappers and the native plugin steps. One planner for the install (which applies it) and for the migration preview (which
 * lists it), so the preview is exactly what the install does. The runtime need not be extracted: only its paths are used.
 */
async function planManagedChanges({ homeDir, paths, receipt, receiptSha256, projectDir, nodePath, previous }) {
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
  const codexPlan = existsSync(join(homeDir, ".codex")) ? planCodexGuard(context) : null;
  const wrapperPlans = planOwnedWrappers({ projectDir, runtime });
  const previousClaude = previous ? claudeState(JSON.parse(readFileSync(paths.statePath, "utf8"))) : null;
  const steps = planNativePluginSteps({ homeDir, projectDir, runtimeRoot, previous: previousClaude });
  const settingsPath = join(projectDir, ".claude", "settings.local.json");
  const stateBefore = await readOrNull(paths.statePath);
  const changed = stateBefore !== nextText || codexPlan?.changed || wrapperPlans.some((plan) => plan.changed) || steps.length > 0;
  return { id, runtimeRoot, nextText, context, codexPlan, wrapperPlans, steps, settingsPath, stateBefore, changed };
}

/**
 * Every file change an install of `receipt` would make, as `{ path, change: add|rewrite }`, plus the native plugin steps; writes nothing.
 * Refuses (throws ManagedRuntimeError) when the managed state is corrupt or incompatible, exactly like the install.
 */
export async function previewManagedInstall({ homeDir, receipt, receiptSha256, projectDir, nodePath = process.execPath }) {
  const paths = managedPaths(homeDir);
  const before = inspectManagedRuntime({ homeDir });
  if (before.state === "corrupt" || before.state === "incompatible") throw new ManagedRuntimeError(before.state, before.reason);
  const plan = await planManagedChanges({ homeDir, paths, receipt, receiptSha256, projectDir, nodePath, previous: before.state === "valid" ? before.runtime : null });
  const kind = (path) => (existsSync(path) ? "rewrite" : "add");
  const changes = [];
  if (!existsSync(plan.runtimeRoot)) changes.push({ path: plan.runtimeRoot, change: "add", kind: "runtime" });
  const receiptPath = join(paths.runtimesDir, `${plan.id}.receipt.json`);
  if (await readOrNull(receiptPath) !== `${JSON.stringify(receipt, null, 2)}\n`) changes.push({ path: receiptPath, change: kind(receiptPath), kind: "receipt" });
  if (plan.stateBefore !== plan.nextText) changes.push({ path: paths.statePath, change: kind(paths.statePath), kind: "state" });
  if (plan.codexPlan?.changed) changes.push({ path: plan.codexPlan.path, change: kind(plan.codexPlan.path), kind: "codex-hook" });
  for (const wrapper of plan.wrapperPlans.filter((entry) => entry.changed)) changes.push({ path: wrapper.path, change: "rewrite", kind: "wrapper" });
  if (plan.steps.length) changes.push({ path: plan.settingsPath, change: kind(plan.settingsPath), kind: "claude-settings" });
  return { runtimeRoot: plan.runtimeRoot, changes, nativeSteps: plan.steps.map((step) => step.argv.join(" ")), changed: plan.changed };
}

// Runs the native steps of a transaction: each is journaled (with its undo) before its call and marked after it (see undoNative).
// `faultInjection.crashDuringNative: N` stops, as a dead process would, right after the N-th call ran and before it is marked done.
async function runNativeSteps({ journal, steps, native, projectDir, faultInjection = {} }) {
  let ran = 0;
  for (const entry of steps) {
    const record = { ...entry, phase: "intent" };
    journal.native.done.push(record);
    await writeJournal(journal);
    try { await native(entry.argv, { cwd: projectDir }); } catch (error) {
      if (error.crash) throw error;
      record.phase = "failed";
      await writeJournal(journal);
      throw error;
    }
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
 * { beforeLegacyRemoval } runs right before the legacy removals (a test swaps a file there). Steps, in order: runtime, state, codex, wrappers,
 * native, then for a migration validate, legacy (the removals) and revalidate: the legacy agents are retired only after the migration validated.
 */
export async function installManagedRuntime({ homeDir, archivePath, receiptPath, projectDir, native, nodePath = process.execPath, faultInjection = {}, migration = null }) {
  if (!projectDir || !isAbsolute(projectDir)) throw new Error("installManagedRuntime needs an absolute projectDir.");
  if (typeof native !== "function") throw new Error("installManagedRuntime needs a native claude runner.");
  const paths = managedPaths(homeDir);
  const { receipt, receiptSha256 } = await verifyManagedDistribution({ archivePath, receiptPath });
  return withLock(paths, async () => {
    const recovered = await recoverManagedRuntime({ homeDir, native });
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

    const step = async (name, run) => {
      if (faultInjection.crashAt === name) { const crash = new Error(`simulated crash at ${name}`); crash.crash = true; throw crash; }
      if (faultInjection.failAt === name) throw new Error(`simulated failure at ${name}`);
      await run();
    };
    const receiptFile = join(paths.runtimesDir, `${id}.receipt.json`);
    const receiptText = `${JSON.stringify(receipt, null, 2)}\n`;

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
      if (present) await writeFile(receiptFile, receiptText);
      const createdRuntime = !present || adopted ? runtimeRoot : null;

      const { applyCodexPacing } = await import("../hosts/codex-pacing-config.js");
      const { applyOwnedWrappers } = await import("../hosts/claude-managed-router.js");
      const { nextText, context, codexPlan, wrapperPlans, steps, settingsPath, stateBefore, changed: planned } = await planManagedChanges({ homeDir, paths, receipt, receiptSha256, projectDir, nodePath, previous });
      const changed = planned || removals.length > 0 || createdRuntime !== null;
      if (!changed) return { action: "unchanged", runtimeRoot, previousRuntimeRoot: previous?.runtimeRoot ?? null, recovered, journal: null };

      const files = [{ path: paths.statePath, preImage: stateBefore }];
      if (codexPlan?.changed) files.push({ path: codexPlan.path, preImage: existsSync(codexPlan.path) ? codexPlan.current : null });
      for (const plan of wrapperPlans.filter((entry) => entry.changed)) files.push({ path: plan.path, preImage: plan.current });
      if (steps.length) files.push({ path: settingsPath, preImage: await readOrNull(settingsPath) });
      for (const removal of removals) files.push({ path: removal.path, preImage: removal.preImage });
      await mkdir(paths.journalDir, { recursive: true });
      const journal = {
        path: join(paths.journalDir, `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomBytes(4).toString("hex")}.json`),
        schema: MANAGED_JOURNAL_SCHEMA, status: "pending", action: migration ? "migrate" : previous ? "update" : "install", projectDir,
        previousRuntimeRoot: previous?.runtimeRoot ?? null, runtimeRoot, createdRuntime, stateAfterSha256: sha256(nextText), files, native: { done: [] },
        ...(migration ? { migration: { removed: removals.map(({ path, name }) => ({ path, name })) } } : {})
      };
      await writeJournal(journal);

      if (!present) {
        try { await rename(join(staging, receipt.root), runtimeRoot); } catch (error) { await rm(journal.path, { force: true }); throw error; }
      }
      try {
        await step("runtime", async () => { if (!present) await writeFile(receiptFile, receiptText); });
        await step("state", async () => { await mkdir(paths.root, { recursive: true }); await writeAtomicText(paths.statePath, nextText); });
        await step("codex", async () => { if (codexPlan?.changed) await applyCodexPacing(context, codexPlan); });
        await step("wrappers", () => applyOwnedWrappers(wrapperPlans));
        await step("native", () => runNativeSteps({ journal, steps, native, projectDir, faultInjection }));
        // A migration is committed only when the home now resolves to the managed runtime (L5: no PATH fallback after it). The legacy agents are
        // retired AFTER that validation, each one only while it still holds the bytes that were planned, and the home is validated again.
        if (migration) {
          await step("validate", async () => {
            const inspected = inspectManagedRuntime({ homeDir });
            if (inspected.state !== "valid" || inspected.runtime.runtimeRoot !== runtimeRoot) throw new Error("The migration did not leave a valid managed runtime.");
          });
          await step("legacy", async () => {
            await faultInjection.beforeLegacyRemoval?.();
            const unchanged = async (removal) => (await readOrNull(removal.path)) === removal.preImage;
            for (const removal of removals) if (!await unchanged(removal)) throw new Error(`${removal.path} changed after planning; retry.`);
            for (const removal of removals) {
              if (!await unchanged(removal)) throw new Error(`${removal.path} changed after planning; retry.`);
              await rm(removal.path, { force: true });
            }
          });
          await step("revalidate", async () => {
            const inspected = inspectManagedRuntime({ homeDir });
            if (inspected.state !== "valid" || inspected.runtime.runtimeRoot !== runtimeRoot) throw new Error("The migration did not leave a valid managed runtime.");
            for (const removal of removals) if (existsSync(removal.path)) throw new Error(`The migration did not remove ${removal.path}.`);
          });
        }
      } catch (error) {
        if (error.crash) throw error;
        const { errors } = await undoTransaction(journal, native, "rolled-back", { homeDir, paths });
        error.rolledBack = errors.length === 0;
        if (errors.length) { error.rollbackIncomplete = true; error.undoErrors = errors; }
        throw error;
      }
      journal.status = "committed";
      await writeJournal(journal);
      return { action: journal.action, runtimeRoot, previousRuntimeRoot: journal.previousRuntimeRoot, recovered, journal: journal.path,
        ...(migration ? { removed: removals.map(({ name, path }) => ({ name, path })) } : {}) };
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
    const recovered = await recoverManagedRuntime({ homeDir, native });
    const { runtime, deactivation } = plan();
    if (!deactivation.steps.length) return { action: "unchanged", projectDir, runtimeRoot: runtime.runtimeRoot, recovered, journal: null };
    const stateText = await readOrNull(paths.statePath);
    await mkdir(paths.journalDir, { recursive: true });
    const journal = {
      path: join(paths.journalDir, `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomBytes(4).toString("hex")}.json`),
      schema: MANAGED_JOURNAL_SCHEMA, status: "pending", action: "deactivate", projectDir, previousRuntimeRoot: runtime.runtimeRoot, runtimeRoot: runtime.runtimeRoot,
      createdRuntime: null, stateAfterSha256: sha256(stateText), files: [{ path: deactivation.settingsPath, preImage: await readOrNull(deactivation.settingsPath) }], native: { done: [] }
    };
    await writeJournal(journal);
    try {
      await runNativeSteps({ journal, steps: deactivation.steps, native, projectDir, faultInjection });
    } catch (error) {
      if (error.crash) throw error;
      const { errors } = await undoTransaction(journal, native, "rolled-back", { homeDir, paths });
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
export async function rollbackManagedRuntime({ homeDir, native }) {
  const paths = managedPaths(homeDir);
  return withLock(paths, async () => {
    // A rollback request whose native undo did not complete is finished by the recovery below (it retries only the missing undo); it never
    // continues with the transaction before it.
    const resumed = (await readJournals(paths)).filter((entry) => entry.status === "undo-incomplete" && entry.pendingStatus === "rolled-back-by-request").at(-1) ?? null;
    const recovered = await recoverManagedRuntime({ homeDir, native });
    if (resumed) return { action: "rolled-back", restoredRuntimeRoot: resumed.previousRuntimeRoot, journal: resumed.path, recovered, undoErrors: [], ...(resumed.preserved?.length ? { preserved: resumed.preserved } : {}) };
    const journal = (await readJournals(paths)).filter((entry) => entry.status === "committed").at(-1);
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
    const { errors, preserved } = await undoTransaction(journal, native, "rolled-back-by-request", { homeDir, paths });
    return { action: errors.length ? "undo-incomplete" : "rolled-back", restoredRuntimeRoot: journal.previousRuntimeRoot, journal: journal.path, recovered, undoErrors: errors, ...(preserved.length ? { preserved } : {}) };
  });
}
