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

export const MANAGED_COMPATIBILITY = "kairo.managed-runtime/v1";
export const MANAGED_STATE_SCHEMA = "kairo.managed-state/v1";
export const MANAGED_IDENTITY_SCHEMA = "kairo.managed-identity/v1";
export const MANAGED_IDENTITY_FILE = "kairo-managed.json";
export const MANAGED_MARKETPLACE = "kairo-managed";
export const LEGACY_MARKETPLACE = "kairo";
export const ROUTER_PLUGIN = "kairo-router";
export const MANAGED_STATES = Object.freeze(["valid", "absent", "corrupt", "incompatible"]);

export class ManagedRuntimeError extends Error {
  constructor(state, reason) {
    super(`Kairo managed runtime is ${state}: ${reason}. Managed components do not fall back to a kairo on PATH; reinstall or roll back the managed runtime.`);
    this.name = "ManagedRuntimeError";
    this.state = state;
    this.reason = reason;
  }
}

export function managedPaths(homeDir) {
  const root = join(harnessHomePaths(homeDir).root, "managed");
  return {
    root,
    statePath: join(root, "runtime.json"),
    runtimesDir: join(root, "runtimes"),
    journalDir: join(root, "journal"),
    lockPath: join(root, "install.lock")
  };
}

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const nonEmpty = (value) => typeof value === "string" && value.trim() !== "";
const listDir = (dir) => { try { return readdirSync(dir); } catch { return []; } };

/** Managed files that exist even when the state file is gone: their presence means "managed", never "legacy". */
function managedEvidence(paths) {
  return [
    ...listDir(paths.runtimesDir).filter((name) => existsSync(join(paths.runtimesDir, name, MANAGED_IDENTITY_FILE)))
      .map((name) => join(paths.runtimesDir, name, MANAGED_IDENTITY_FILE)),
    // A journal is evidence while it is pending or committed; a rolled-back or recovered one left nothing installed.
    ...listDir(paths.journalDir).filter((name) => {
      try { return !["rolled-back", "rolled-back-by-request", "recovered"].includes(JSON.parse(readFileSync(join(paths.journalDir, name), "utf8")).status); }
      catch { return true; }
    }).map((name) => join(paths.journalDir, name))
  ];
}

const STATE_STRINGS = ["compatibility", "packageName", "packageVersion", "pluginVersion", "sourceCommit", "archiveSha256", "receiptSha256", "runtimeRoot", "nodePath", "cliPath"];

/** Validates a parsed state document; returns the reason it is corrupt, or null. */
export function managedStateProblem(state) {
  if (!isObject(state)) return "the state is not a JSON object";
  if (state.schema !== MANAGED_STATE_SCHEMA) return `the state schema is not ${MANAGED_STATE_SCHEMA}`;
  const missing = STATE_STRINGS.filter((key) => !nonEmpty(state[key]));
  if (missing.length) return `the state lacks ${missing.join(", ")}`;
  if (![state.runtimeRoot, state.nodePath, state.cliPath].every(isAbsolute)) return "the state paths are not absolute";
  if (state.cliPath !== join(state.runtimeRoot, "bin", "kairo.js")) return "the state CLI is outside its runtime";
  return null;
}

/**
 * Inspects the managed state of `homeDir` without changing anything.
 * @returns {{ state: 'valid'|'absent'|'corrupt'|'incompatible', reason?: string, runtime?: object, evidence?: string[], statePath: string }}
 */
export function inspectManagedRuntime({ homeDir, compatibility = MANAGED_COMPATIBILITY }) {
  const paths = managedPaths(homeDir);
  const result = (state, extra = {}) => ({ state, statePath: paths.statePath, ...extra });
  let text;
  try { text = readFileSync(paths.statePath, "utf8"); } catch (error) {
    if (error?.code !== "ENOENT") return result("corrupt", { reason: `the state cannot be read (${error?.code ?? "error"})` });
    const evidence = managedEvidence(paths);
    return evidence.length
      ? result("corrupt", { reason: "the managed state is missing while managed runtime files exist", evidence })
      : result("absent", { reason: "no managed runtime is installed" });
  }
  let state;
  try { state = JSON.parse(text); } catch { return result("corrupt", { reason: "the state is not valid JSON" }); }
  if (isObject(state) && nonEmpty(state.compatibility) && state.compatibility !== compatibility) {
    return result("incompatible", { reason: `the state is ${state.compatibility}, this runtime needs ${compatibility}` });
  }
  const problem = managedStateProblem(state);
  if (problem) return result("corrupt", { reason: problem });
  if (!existsSync(state.cliPath)) return result("corrupt", { reason: "the bound runtime CLI is missing" });
  if (!existsSync(state.nodePath)) return result("corrupt", { reason: "the bound node executable is missing" });
  let identity;
  try { identity = JSON.parse(readFileSync(join(state.runtimeRoot, MANAGED_IDENTITY_FILE), "utf8")); } catch {
    return result("corrupt", { reason: "the bound runtime identity is missing or unreadable" });
  }
  if (identity?.compatibility !== state.compatibility || identity?.sourceCommit !== state.sourceCommit
    || identity?.packageVersion !== state.packageVersion) {
    return result("corrupt", { reason: "the bound runtime identity does not match the state" });
  }
  return result("valid", { runtime: { ...state, command: [state.nodePath, state.cliPath] } });
}

/**
 * The bound runtime of a valid managed installation. Throws ManagedRuntimeError for every other state; it never looks at
 * PATH (the `env` argument is accepted only so callers cannot pass a PATH that would change the answer).
 */
export function resolveBoundRuntime({ homeDir, env: _env } = {}) {
  const inspected = inspectManagedRuntime({ homeDir });
  if (inspected.state !== "valid") throw new ManagedRuntimeError(inspected.state, inspected.reason);
  return inspected.runtime;
}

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
  return buildAdapterContext({ homeDir, packageName: runtime.packageName, packageRoot: runtime.runtimeRoot, components: [], dryRun, timestamp });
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

/** Undoes one journaled transaction: native steps in reverse, then every file back to its pre-image, then a runtime it created. */
async function undoTransaction(journal, run, status) {
  const errors = await undoNative(journal, run);
  await restoreFiles(journal.files);
  if (journal.createdRuntime) {
    await rm(journal.createdRuntime, { recursive: true, force: true });
    await rm(`${journal.createdRuntime}.receipt.json`, { force: true });
  }
  journal.status = status;
  if (errors.length) journal.undoErrors = errors;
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

/**
 * Installs or updates the managed runtime from a packed archive and its detached receipt, for one project.
 * `native(argv, { cwd })` runs one claude CLI command (createClaudeCliRunner by default).
 * `faultInjection` is a test seam: { failAt: STEP } throws a step failure, { crashAt: STEP } stops without rollback
 * (an interrupted process) so recovery can be proven.
 */
export async function installManagedRuntime({ homeDir, archivePath, receiptPath, projectDir, native, nodePath = process.execPath, faultInjection = {} }) {
  if (!projectDir || !isAbsolute(projectDir)) throw new Error("installManagedRuntime needs an absolute projectDir.");
  if (typeof native !== "function") throw new Error("installManagedRuntime needs a native claude runner.");
  const paths = managedPaths(homeDir);
  const { receipt, receiptSha256 } = await verifyManagedDistribution({ archivePath, receiptPath });
  return withLock(paths, async () => {
    const recovered = await recoverManagedRuntime({ homeDir, native });
    const before = inspectManagedRuntime({ homeDir });
    if (before.state === "corrupt" || before.state === "incompatible") throw new ManagedRuntimeError(before.state, before.reason);
    const previous = before.state === "valid" ? before.runtime : null;

    // Verified runtime directory: reuse an identical one, else extract to staging, verify, then move into place.
    const id = `${receipt.packageVersion}-${receipt.archive.sha256.slice(0, 12)}`;
    const runtimeRoot = join(paths.runtimesDir, id);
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
    const { applyCodexPacing } = await import("../hosts/codex-pacing-config.js");
    const { applyOwnedWrappers, planNativePluginSteps, planOwnedWrappers } = await import("../hosts/claude-managed-router.js");
    const context = managedAdapterContext({ homeDir, runtime, timestamp: id });
    const codexPlan = existsSync(join(homeDir, ".codex")) ? planCodexGuard(context) : null;
    const wrapperPlans = planOwnedWrappers({ projectDir, runtime });
    const previousClaude = previous ? claudeState(JSON.parse(readFileSync(paths.statePath, "utf8"))) : null;
    const steps = planNativePluginSteps({ homeDir, projectDir, runtimeRoot, previous: previousClaude });
    const settingsPath = join(projectDir, ".claude", "settings.local.json");
    const stateBefore = await readOrNull(paths.statePath);
    const changed = stateBefore !== nextText || codexPlan?.changed || wrapperPlans.some((plan) => plan.changed) || steps.length > 0;
    if (!changed) return { action: "unchanged", runtimeRoot, previousRuntimeRoot: previous?.runtimeRoot ?? null, recovered, journal: null };

    const files = [{ path: paths.statePath, preImage: stateBefore }];
    if (codexPlan?.changed) files.push({ path: codexPlan.path, preImage: existsSync(codexPlan.path) ? codexPlan.current : null });
    for (const plan of wrapperPlans.filter((entry) => entry.changed)) files.push({ path: plan.path, preImage: plan.current });
    if (steps.length) files.push({ path: settingsPath, preImage: await readOrNull(settingsPath) });
    await mkdir(paths.journalDir, { recursive: true });
    const journal = {
      path: join(paths.journalDir, `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomBytes(4).toString("hex")}.json`),
      schema: MANAGED_JOURNAL_SCHEMA, status: "pending", action: previous ? "update" : "install", projectDir,
      previousRuntimeRoot: previous?.runtimeRoot ?? null, runtimeRoot, createdRuntime, stateAfterSha256: sha256(nextText), files, native: { done: [] }
    };
    await writeJournal(journal);

    const step = async (name, run) => {
      if (faultInjection.crashAt === name) { const crash = new Error(`simulated crash at ${name}`); crash.crash = true; throw crash; }
      if (faultInjection.failAt === name) throw new Error(`simulated failure at ${name}`);
      await run();
    };
    try {
      await step("state", async () => { await mkdir(paths.root, { recursive: true }); await writeAtomicText(paths.statePath, nextText); });
      await step("codex", async () => { if (codexPlan?.changed) await applyCodexPacing(context, codexPlan); });
      await step("wrappers", () => applyOwnedWrappers(wrapperPlans));
      await step("native", async () => {
        for (const entry of steps) {
          await native(entry.argv, { cwd: projectDir });
          journal.native.done.push(entry);
          await writeJournal(journal);
        }
      });
    } catch (error) {
      if (error.crash) throw error;
      const undoErrors = await undoTransaction(journal, native, "rolled-back");
      error.rolledBack = true;
      if (undoErrors.length) error.undoErrors = undoErrors;
      throw error;
    }
    journal.status = "committed";
    await writeJournal(journal);
    return { action: journal.action, runtimeRoot, previousRuntimeRoot: journal.previousRuntimeRoot, recovered, journal: journal.path };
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
    const errors = await undoTransaction(journal, native, "rolled-back-by-request");
    return { action: "rolled-back", restoredRuntimeRoot: journal.previousRuntimeRoot, journal: journal.path, recovered, undoErrors: errors };
  });
}
