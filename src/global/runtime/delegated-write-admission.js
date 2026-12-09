/**
 * Strict verified-write containment floor for delegated runs.
 *
 * Applied ONLY when callers opt in (`requireVerifiedWriteContainment: true`).
 * Ordinary startRun / prepareRun paths do not call this — no incidental block.
 *
 * Under the strict floor:
 * - Only `verified_effective` may launch (source_declared ≠ verified).
 * - force/yolo (and aliases) are rejected even with unsafe consent.
 * - Failure is throw / no run — never a fabricated WorkResult.
 *
 * Separate from Bootstrap Analysis isolation (sandbox-exec).
 */
import { consumeCodexWriteEvidence } from "./codex-write-containment.js";
import { consumeClaudeWriteEvidence } from "./claude-write-containment.js";
import { normalizePermissions } from "./run-permissions.js";

export const WRITE_CONTAINMENT_STATUS = Object.freeze({
  /** Empirically proven effective workspace write floor — sole launch status under the strict floor. */
  VERIFIED_EFFECTIVE: "verified_effective",
  /** Adapter source maps normal launch to a write sandbox — evidence only, NOT admission under the strict floor. */
  SOURCE_DECLARED: "source_declared",
  /** No declared workspace write floor. */
  UNVERIFIED: "unverified",
  /** Adapter only supports read-only / review. */
  READ_ONLY_ONLY: "read_only_only"
});

const UNSAFE_BYPASS = new Set(["force", "yolo"]);

/**
 * @typedef {object} DelegatedWriteAdmissionEntry
 * @property {string} adapterId
 * @property {string} status
 * @property {boolean} verifiedEffective
 * @property {string[]} conditions
 * @property {string} evidence
 * @property {string|null} blockedReason
 */

/** @type {Readonly<Record<string, DelegatedWriteAdmissionEntry>>} */
export const DELEGATED_WRITE_ADMISSION = Object.freeze({
  codex: Object.freeze({
    adapterId: "codex",
    status: WRITE_CONTAINMENT_STATUS.SOURCE_DECLARED,
    verifiedEffective: false,
    conditions: Object.freeze([
      "fresh launch-time canary: in-cwd write succeeds; home-outside, TMPDIR and /tmp writes denied",
      "auto-approval / native config behavior accounted for in that canary",
      "under the strict floor: no force/yolo bypass even with consent",
      "source_declared --approve-for-me (provider workspace-write) mapping is not sufficient alone"
    ]),
    evidence:
      "Ordinary --approve-for-me remains source_declared. Strict Codex uses a canonical cwd-only "
      + "named profile (no extends; :root read, cwd write), approval_policy=never, --ignore-user-config. "
      + "A fresh no-model codex sandbox canary must pass in-cwd, home-outside, TMPDIR, /tmp and echo "
      + "controls at launch; evidence is single-use, cwd-bound and never persisted.",
    blockedReason:
      "Codex strict writes require fresh cwd-bound canary evidence; source_declared alone cannot launch"
  }),
  claude: Object.freeze({
    adapterId: "claude",
    status: WRITE_CONTAINMENT_STATUS.UNVERIFIED,
    verifiedEffective: false,
    conditions: Object.freeze([
      "fresh launch-time srt canary (macOS only, srt installed outside every granted path): in-cwd write succeeds; home, TMPDIR, parent-directory and ~/.claude settings writes denied; echo control",
      "the receipt is single-use, cwd-bound and bound to the launch argv (everything except the task text)",
      "under the strict floor: no force/yolo bypass, never --bare, never --permission-mode auto",
      "floor weaker than Codex: ~/.claude, ~/.claude.json and /private/tmp stay writable (Claude needs them); only listed config and hook files are denied"
    ]),
    evidence:
      "Static row stays unverified. Strict Claude runs the whole process under `srt --settings <0600 file>` with deny-default "
      + "writes (workspace root, ~/.claude, ~/.claude.json, Claude's runtime directory) and a three-domain network allowlist. "
      + "A no-model srt canary must pass at launch; the claudeWriteContainment record (schema 2, srt-whole-process, with the node identity nodePath, nodeVersion and nodeSha256) rides a "
      + "single-use in-memory receipt that is never persisted. A live-model canary is a separate authorized step.",
    blockedReason:
      "Claude strict writes require a fresh srt whole-process canary receipt (srt installed, macOS); without one the run is refused (isolation_unavailable)"
  }),
  cursor: Object.freeze({
    adapterId: "cursor",
    status: WRITE_CONTAINMENT_STATUS.UNVERIFIED,
    verifiedEffective: false,
    conditions: Object.freeze([]),
    evidence: "no declared workspace-write sandbox mapping on cursor-agent launch",
    blockedReason:
      "Cursor has no verified_effective workspace write containment for the strict floor"
  }),
  opencode: Object.freeze({
    adapterId: "opencode",
    status: WRITE_CONTAINMENT_STATUS.UNVERIFIED,
    verifiedEffective: false,
    conditions: Object.freeze([]),
    evidence: "no declared workspace-write sandbox mapping on opencode run",
    blockedReason:
      "OpenCode has no verified_effective workspace write containment for the strict floor"
  }),
  pi: Object.freeze({
    adapterId: "pi",
    status: WRITE_CONTAINMENT_STATUS.READ_ONLY_ONLY,
    verifiedEffective: false,
    conditions: Object.freeze([
      "ordinary read-only runs use permissions [\"read-only\"] outside this strict write floor"
    ]),
    evidence: "ADAPTER_PERMISSION_MODES.pi = [read-only]",
    blockedReason:
      "Pi is read_only_only — not eligible for the strict authorized-write floor"
  })
});

/**
 * The one predicate for "this permission set can never satisfy the strict floor": any bypass (force/yolo and every alias, such as
 * `all` or `dangerously-*`) or `read-only` (a strict floor is a write floor). Callers use it to refuse BEFORE any preflight, so no
 * canary, auth status or read-only canary runs for a request the admission assert would reject anyway. Unknown tokens throw as
 * everywhere else.
 */
export function strictFloorRejectsPermissions(permissions = []) {
  return normalizePermissions(permissions).some((token) => UNSAFE_BYPASS.has(token) || token === "read-only");
}

export class DelegatedWriteAdmissionError extends Error {
  constructor(message, { code = "delegated_write_admission_denied", details = null } = {}) {
    super(message);
    this.name = "DelegatedWriteAdmissionError";
    this.code = code;
    this.details = details;
  }
}

function baseAdapterId(agentId) {
  const id = String(agentId ?? "");
  if (id === "opencode" || id.startsWith("opencode-")) return "opencode";
  return id;
}

export function getDelegatedWriteAdmission(agentId) {
  const id = baseAdapterId(agentId);
  const entry = DELEGATED_WRITE_ADMISSION[id];
  if (!entry) {
    throw new DelegatedWriteAdmissionError(
      `No delegated write admission entry for adapter "${agentId}".`,
      { code: "delegated_write_admission_unknown", details: { agentId } }
    );
  }
  return entry;
}

export function listDelegatedWriteAdmissionMatrix() {
  return Object.values(DELEGATED_WRITE_ADMISSION).map((entry) => ({ ...entry }));
}

/**
 * Strict floor assert — call only when requireVerifiedWriteContainment is true.
 * source_declared alone is never treated as verified_effective.
 */
export function assertDelegatedWriteAdmission(agentId, {
  cwd = null,
  permissions = [],
  writeContainment = null,
  // The launch the receipt must be bound to: only Claude's receipt carries an argv binding (role tool set, model).
  launch = null
} = {}) {
  const entry = getDelegatedWriteAdmission(agentId);
  const normalized = normalizePermissions(permissions);

  if (normalized.some((token) => UNSAFE_BYPASS.has(token))) {
    throw new DelegatedWriteAdmissionError(
      `Strict verified-write floor forbids force/yolo bypass on "${entry.adapterId}" `
      + "(even with --allow-unsafe-permissions / cockpit unsafe confirm).",
      {
        code: "delegated_write_bypass_forbidden",
        details: {
          adapterId: entry.adapterId,
          status: entry.status,
          verifiedEffective: entry.verifiedEffective,
          permissions: normalized
        }
      }
    );
  }

  if (typeof cwd !== "string" || cwd.trim() === "") {
    throw new DelegatedWriteAdmissionError(
      `Strict verified-write floor for "${entry.adapterId}" requires a non-empty cwd.`,
      {
        code: "delegated_write_admission_cwd_required",
        details: { adapterId: entry.adapterId, status: entry.status }
      }
    );
  }

  const codexVerified = entry.adapterId === "codex"
    && !normalized.includes("read-only") && consumeCodexWriteEvidence(writeContainment, cwd);
  const claudeRecord = entry.adapterId === "claude" && !normalized.includes("read-only")
    ? consumeClaudeWriteEvidence(writeContainment, cwd, { role: launch?.role ?? null, model: launch?.model ?? null })
    : null;
  const isVerified = codexVerified || claudeRecord !== null || entry.status === WRITE_CONTAINMENT_STATUS.VERIFIED_EFFECTIVE
    && entry.verifiedEffective === true;

  if (!isVerified) {
    throw new DelegatedWriteAdmissionError(
      entry.blockedReason
        ?? `Strict verified-write floor denied "${entry.adapterId}" `
        + `(status=${entry.status}; source_declared is not verified_effective).`,
      {
        // Claude: no receipt means isolation could not be verified, the same code every canary refusal carries.
        code: entry.adapterId === "claude" ? "isolation_unavailable" : "delegated_write_admission_denied",
        details: {
          adapterId: entry.adapterId,
          status: entry.status,
          verifiedEffective: entry.verifiedEffective === true,
          requireVerifiedWriteContainment: true
        }
      }
    );
  }

  return {
    ...entry,
    ...(codexVerified ? { root: writeContainment.root } : {}),
    ...(claudeRecord ? { root: claudeRecord.root, claudeWriteContainment: claudeRecord } : {}),
    status: WRITE_CONTAINMENT_STATUS.VERIFIED_EFFECTIVE,
    launchKind: "authorized_write_verified",
    verifiedEffective: true
  };
}
