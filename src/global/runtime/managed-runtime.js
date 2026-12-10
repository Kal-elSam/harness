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
import { mkdir, open, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative } from "node:path";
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

async function undoNative(journal, run) {
  const errors = [];
  for (const step of [...(journal.native?.done ?? [])].reverse()) {
    for (const argv of step.undo ?? []) {
      try { await run(argv, { cwd: journal.projectDir }); } catch (error) { errors.push(`${argv.join(" ")}: ${error.message}`); }
    }
  }
  return errors;
}

/**
 * Undoes one journaled transaction: native steps in reverse, then every file back to its pre-image, then a runtime it created.
 * `preserved` lists files that must stay as they are now (a file the user created at a path the transaction had removed); the journal
 * keeps their pre-images as history and records which ones were kept.
 */
async function undoTransaction(journal, run, status, preserved = []) {
  const errors = await undoNative(journal, run);
  const kept = new Set(preserved.map((entry) => entry.path));
  await restoreFiles(journal.files.filter((file) => !kept.has(file.path)));
  if (journal.createdRuntime) {
    await rm(journal.createdRuntime, { recursive: true, force: true });
    await rm(`${journal.createdRuntime}.receipt.json`, { force: true });
  }
  journal.status = status;
  if (errors.length) journal.undoErrors = errors;
  if (preserved.length) journal.preserved = preserved;
  await writeJournal(journal);
  return errors;
}

/** Recovers interrupted transactions (status pending): every file back to its pre-image, native steps undone. */
export async function recoverManagedRuntime({ homeDir, native }) {
  const paths = managedPaths(homeDir);
  const recovered = [];
  for (const journal of (await readJournals(paths)).filter((entry) => entry.status === "pending")) {
    await undoTransaction(journal, native, "recovered");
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

/**
 * Installs or updates the managed runtime from a packed archive and its detached receipt, for one project.
 * `native(argv, { cwd })` runs one claude CLI command (createClaudeCliRunner by default).
 * `faultInjection` is a test seam: { failAt: STEP } throws a step failure, { crashAt: STEP } stops without rollback
 * (an interrupted process) so recovery can be proven.
 */
export async function installManagedRuntime({ homeDir, archivePath, receiptPath, projectDir, native, nodePath = process.execPath, faultInjection = {}, migration = null }) {
  if (!projectDir || !isAbsolute(projectDir)) throw new Error("installManagedRuntime needs an absolute projectDir.");
  if (typeof native !== "function") throw new Error("installManagedRuntime needs a native claude runner.");
  const paths = managedPaths(homeDir);
  const { receipt, receiptSha256 } = await verifyManagedDistribution({ archivePath, receiptPath });
  return withLock(paths, async () => {
    const recovered = await recoverManagedRuntime({ homeDir, native });
    const before = inspectManagedRuntime({ homeDir });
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

    // Verified runtime directory: reuse an identical one, else extract to staging, verify, then move into place.
    const { id, runtimeRoot } = runtimeIdentity(paths, receipt);
    let createdRuntime = null;
    if (existsSync(runtimeRoot)) await verifyRuntimeFiles(runtimeRoot, receipt);
    else {
      const staging = join(paths.root, `staging-${randomBytes(6).toString("hex")}`);
      await mkdir(staging, { recursive: true });
      try {
        await extractArchive(archivePath, staging);
        const top = listDir(staging);
        if (top.length !== 1 || top[0] !== receipt.root) throw new Error("The archive root does not match its receipt.");
        await verifyRuntimeFiles(join(staging, receipt.root), receipt);
        await mkdir(paths.runtimesDir, { recursive: true });
        await rename(join(staging, receipt.root), runtimeRoot);
        createdRuntime = runtimeRoot;
      } finally { await rm(staging, { recursive: true, force: true }); }
    }
    await writeFile(join(paths.runtimesDir, `${id}.receipt.json`), `${JSON.stringify(receipt, null, 2)}\n`);

    const { applyCodexPacing } = await import("../hosts/codex-pacing-config.js");
    const { applyOwnedWrappers } = await import("../hosts/claude-managed-router.js");
    const { nextText, context, codexPlan, wrapperPlans, steps, settingsPath, stateBefore, changed: planned } = await planManagedChanges({ homeDir, paths, receipt, receiptSha256, projectDir, nodePath, previous });
    const changed = planned || removals.length > 0;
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

    const step = async (name, run) => {
      if (faultInjection.crashAt === name) { const crash = new Error(`simulated crash at ${name}`); crash.crash = true; throw crash; }
      if (faultInjection.failAt === name) throw new Error(`simulated failure at ${name}`);
      await run();
    };
    try {
      await step("state", async () => { await mkdir(paths.root, { recursive: true }); await writeAtomicText(paths.statePath, nextText); });
      await step("legacy", async () => { for (const removal of removals) await rm(removal.path, { force: true }); });
      await step("codex", async () => { if (codexPlan?.changed) await applyCodexPacing(context, codexPlan); });
      await step("wrappers", () => applyOwnedWrappers(wrapperPlans));
      await step("native", async () => {
        for (const entry of steps) {
          await native(entry.argv, { cwd: projectDir });
          journal.native.done.push(entry);
          await writeJournal(journal);
        }
      });
      // A migration is committed only when the home now resolves to the managed runtime and every legacy file is gone (L5: no PATH fallback after it).
      if (migration) {
        await step("validate", async () => {
          const inspected = inspectManagedRuntime({ homeDir });
          if (inspected.state !== "valid" || inspected.runtime.runtimeRoot !== runtimeRoot) throw new Error("The migration did not leave a valid managed runtime.");
          for (const removal of removals) if (existsSync(removal.path)) throw new Error(`The migration did not remove ${removal.path}.`);
        });
      }
    } catch (error) {
      if (error.crash) throw error;
      const undoErrors = await undoTransaction(journal, native, "rolled-back");
      error.rolledBack = true;
      if (undoErrors.length) error.undoErrors = undoErrors;
      throw error;
    }
    journal.status = "committed";
    await writeJournal(journal);
    return { action: journal.action, runtimeRoot, previousRuntimeRoot: journal.previousRuntimeRoot, recovered, journal: journal.path,
      ...(migration ? { removed: removals.map(({ name, path }) => ({ name, path })) } : {}) };
  });
}

/**
 * Deactivates Kairo in ONE project with the native per-project mechanism (claude plugin disable --scope local), as one journaled transaction
 * (action "deactivate"): `rollbackManagedRuntime` re-enables it and a failed step undoes itself. The managed state, the other projects and the
 * hosts are not touched. Needs a valid managed runtime and a project where Kairo is active; a project already deactivated answers "unchanged".
 * With `preview` it only reports the plan: no lock, no journal, no command.
 */
export async function deactivateManagedProject({ homeDir, projectDir, native, preview = false }) {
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
      for (const entry of deactivation.steps) {
        await native(entry.argv, { cwd: projectDir });
        journal.native.done.push(entry);
        await writeJournal(journal);
      }
    } catch (error) {
      const undoErrors = await undoTransaction(journal, native, "rolled-back");
      error.rolledBack = true;
      if (undoErrors.length) error.undoErrors = undoErrors;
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
    const recovered = await recoverManagedRuntime({ homeDir, native });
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
    const preserved = [];
    if (journal.migration?.removed?.length) {
      const { isOurs } = await import("../hosts/plan.js");
      for (const { path, name } of journal.migration.removed) {
        const current = await readOrNull(path);
        if (current !== null && !isOurs(current, "claude-code", name)) preserved.push({ path, name, reason: "a file Kairo does not own was created here after the migration; kept as is" });
      }
    }
    const errors = await undoTransaction(journal, native, "rolled-back-by-request", preserved);
    return { action: "rolled-back", restoredRuntimeRoot: journal.previousRuntimeRoot, journal: journal.path, recovered, undoErrors: errors, ...(preserved.length ? { preserved } : {}) };
  });
}
