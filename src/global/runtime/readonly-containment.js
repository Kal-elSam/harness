// Effective containment for `read-only` delegated runs. A prompt or a plan
// mode alone is never containment: every read-only launch must pass a real,
// no-model write canary first, and fails closed with `isolation_unavailable`
// otherwise.
//
// Claude under `kairo team exec` (read-only AND scratch-only roles): the whole process runs under srt with deny-by-default writes
// (claude-write-containment.js, "contained launches"); verifyClaudeContainment below is the no-model preflight of that profile. The
// project, the home and every host configuration are never granted. Residual limits: writes only (reads are not isolated), macOS only,
// a same-uid process outside the sandbox is not stopped.
// Claude, direct `kairo run` read-only path: the allow-default sandbox-exec profile (write-denied under the project root only, so the home and every
// other path stayed writable) is RETIRED. A read-only Claude launch either runs the contained srt profile above or is refused; the adapter refuses a
// read-only launch that carries no contained profile and tells the caller to use `kairo team exec`.
// Codex: `exec --sandbox read-only` (adapter) + a `codex sandbox -P :read-only`
// canary (this module); we do not wrap Codex in our own sandbox-exec.

import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { access, mkdtemp, realpath, rm } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { CONTAINED_MODES, verifyClaudeContainedSandbox } from "./claude-write-containment.js";

const CANARY_TIMEOUT_MS = 15_000;

export class ReadOnlyIsolationError extends Error {
  constructor(message, { details = null } = {}) {
    super(message);
    this.name = "ReadOnlyIsolationError";
    this.code = "isolation_unavailable";
    this.details = details;
  }
}

export function isReadOnlyPermissions(permissions = []) {
  return Array.isArray(permissions)
    && permissions.some((entry) => String(entry ?? "").trim().toLowerCase() === "read-only");
}

export function resolveReadOnlyRoot(cwd, { realpathSync: rp = realpathSync } = {}) {
  try {
    return rp(cwd);
  } catch (cause) {
    throw new ReadOnlyIsolationError(`Cannot resolve the project root for read-only containment: ${cause?.message ?? cause}`, {
      details: { reason: "root_unresolvable" }
    });
  }
}

function defaultRun(command, args, options = {}) {
  const result = spawnSync(command, args, {
    stdio: "ignore", timeout: CANARY_TIMEOUT_MS, env: options.env ?? process.env, cwd: options.cwd
  });
  return { status: result.status, error: result.error ?? null, signal: result.signal ?? null };
}

function refuse(message, reason) {
  throw new ReadOnlyIsolationError(message, { details: { reason } });
}

async function exists(path) {
  try { await access(path); return true; } catch { return false; }
}

async function cleanupLeak(path, deps) {
  if (await (deps.exists ?? exists)(path)) {
    await (deps.rm ?? rm)(path, { force: true });
    return true;
  }
  return false;
}

/**
 * No-model preflight of the CONTAINED Claude profile (`kairo team exec`: read-only and scratch-only roles). It runs the srt canary of the
 * exact profile against throwaway auxiliary (and, for scratch-only, scratch) directories that it creates and removes itself, so it is
 * usable before the launch has an execution id. Non-darwin, missing srt or claude, or any canary failure refuses with
 * `isolation_unavailable`; the absence of the Bash tool is never accepted as containment.
 */
export async function verifyClaudeContainment({ cwd, mode, ...deps } = {}) {
  if (!CONTAINED_MODES.includes(mode)) refuse(`Unknown Claude containment mode ${JSON.stringify(mode ?? null)}.`, "unknown_mode");
  const base = await realpath(deps.tempDir ?? tmpdir());
  const made = [];
  try {
    const auxDir = await (deps.mkdtemp ?? mkdtemp)(join(base, "kairo-aux-probe-"));
    made.push(auxDir);
    let scratchRoot;
    if (mode === "scratch-only") {
      scratchRoot = await (deps.mkdtemp ?? mkdtemp)(join(base, "kairo-scratch-probe-"));
      made.push(scratchRoot);
    }
    const receipt = await (deps.verifyContained ?? verifyClaudeContainedSandbox)({ cwd, mode, auxDir, ...(scratchRoot ? { scratchRoot } : {}), ...(deps.containedDeps ?? {}) });
    return { verified: true, mechanism: receipt?.mechanism ?? "srt-whole-process", mode, root: receipt?.root ?? null };
  } catch (error) {
    if (error instanceof ReadOnlyIsolationError) throw error;
    throw new ReadOnlyIsolationError(String(error?.message ?? error), { details: { reason: error?.code ?? "contained_canary_failed" } });
  } finally {
    for (const dir of made) await (deps.rm ?? rm)(dir, { recursive: true, force: true });
  }
}

/**
 * Read-only Claude preflight under its historical name: it is the CONTAINED read-only canary (verifyClaudeContainment), never a sandbox-exec canary.
 * `deps.platform` is the seam older callers and tests use to prove that a platform without verified write containment refuses.
 */
export async function verifyClaudeReadOnlySandbox({ cwd, ...deps } = {}) {
  const { platform, ...rest } = deps;
  // The historical wording of the platform refusal is kept for the callers and tests that read it.
  if ((platform ?? process.platform) !== "darwin") refuse("Read-only Claude runs need the contained srt profile on macOS; this platform has no verified write containment.", "unsupported_platform");
  return verifyClaudeContainment({ cwd, mode: "read-only", ...rest, ...(platform ? { containedDeps: { ...(rest.containedDeps ?? {}), platform } } : {}) });
}

/**
 * No-model preflight for Codex read-only: `codex sandbox -P :read-only` must
 * deny a write in the root (without creating it) and still run a harmless command.
 */
export async function verifyCodexReadOnlySandbox({ cwd, ...deps } = {}) {
  const run = deps.run ?? defaultRun;
  const root = resolveReadOnlyRoot(cwd, { realpathSync: deps.realpathSync });
  const canary = join(root, `.kairo-readonly-canary-${randomBytes(6).toString("hex")}`);
  const base = ["sandbox", "-P", ":read-only", "-C", root, "--"];
  const denied = await run("codex", [...base, "/usr/bin/touch", canary], { cwd: root });
  const leaked = await cleanupLeak(canary, deps);
  if (denied?.error) refuse("The Codex read-only canary could not run (`codex sandbox` unavailable).", "canary_error");
  if (leaked || denied?.status === 0) refuse("The Codex read-only canary was able to write inside the project root.", "canary_wrote_inside");
  const control = await run("codex", [...base, "/bin/echo", "ok"], { cwd: root });
  if (control?.error || control?.status !== 0) {
    refuse("The Codex read-only profile did not run a harmless command, so the denial is not proven.", "canary_blocks_everything");
  }
  return { verified: true, mechanism: "codex-sandbox-read-only", root };
}
