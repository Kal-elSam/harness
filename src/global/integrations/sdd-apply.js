import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { hashBuffer } from "../../hash.js";
import { assertExplicitApplyConsent, promptApplyConfirmation, shouldPromptApplyConfirmation } from "../apply-confirmation.js";
import { SDD_FILE_OUTCOMES, SDD_PLAN_ACTIONS } from "./sdd-evidence.js";
import { resolveCanonicalSddSkillFile, resolveSddSkillRoot } from "./sdd-destinations.js";
import {
  assertSafePathChain, parentRealpath, replaceRegularFile, snapshotRegularFile
} from "./sdd-fs-guard.js";
import { finalizePersonaTransition } from "./sdd-persona.js";
import { planSddConfigure } from "./sdd-plan.js";
import { saveSddReceipt } from "./sdd-receipts.js";
import { backupSddDestination } from "./sdd-rollback.js";

const APPLYING_ACTIONS = new Set([SDD_PLAN_ACTIONS.CREATE, SDD_PLAN_ACTIONS.UPDATE]);

export async function applySddConfigure({
  requestedAgentIds = null, detectedAgentIds = [], homeDir, packageRoot, persona = "off",
  personaAgentIds = [], trackedFiles = {}, adoptedFiles = {}, overwriteConflicts = false,
  preservePersona = false, dryRun = false, yes = false,
  json = false, interactive = null, receiptId = null, plan = planSddConfigure,
  confirm = promptApplyConfirmation, saveReceipt = saveSddReceipt,
  now = () => new Date().toISOString()
} = {}) {
  assertExplicitApplyConsent({
    applying: !dryRun, dryRun, json, yes, interactive, command: "components configure sdd-core"
  });

  const planned = await plan({
    requestedAgentIds, detectedAgentIds, homeDir, packageRoot, persona, personaAgentIds,
    trackedFiles, adoptedFiles, overwriteConflicts, preservePersona, dryRun: true
  });
  if (dryRun) return { ...planned, applied: false, cancelled: false, receipt: null };

  if (shouldPromptApplyConfirmation({ applying: true, dryRun, json, confirm: yes, interactive })) {
    const accepted = await confirm({
      command: "components configure sdd-core",
      question: overwriteConflicts
        ? "Overwrite conflicting SDD skills with canonical Kairo copies (backups first)? [Y/n]: "
        : "Materialize SDD skills for the planned agents? [Y/n]: "
    });
    if (!accepted) return { ...planned, applied: false, cancelled: true, receipt: null };
  }

  const startedAt = now();
  const resolvedReceiptId = receiptId ?? `sdd-${startedAt.replace(/[:.]/g, "-")}`;
  const files = [];
  const backups = [];
  let failed = null;
  let abortRemaining = false;

  for (const action of planned.actions) {
    const record = buildFileRecord(action);
    if (!APPLYING_ACTIONS.has(action.action)) {
      const outcome = action.action === SDD_PLAN_ACTIONS.CONFLICT
        ? SDD_FILE_OUTCOMES.CONFLICT
        : SDD_FILE_OUTCOMES.NOOP;
      files.push({ ...record, applied: false, skipped: true, outcome, afterHash: action.diskHash });
      continue;
    }
    if (abortRemaining) {
      files.push({
        ...record, applied: false, skipped: true, outcome: SDD_FILE_OUTCOMES.SKIPPED,
        error: "Skipped after prior file failure; partial evidence retained."
      });
      continue;
    }
    try {
      const managedRoot = resolveSddSkillRoot(action.agentIds[0], homeDir);
      const outcome = await materializeOne(action, {
        homeDir, packageRoot, managedRoot, receiptId: resolvedReceiptId,
        overwriteConflicts: Boolean(action.overwrote || overwriteConflicts)
      });
      if (outcome.conflict) {
        files.push({
          ...record, action: SDD_PLAN_ACTIONS.CONFLICT, reason: outcome.conflict,
          applied: false, skipped: true, outcome: SDD_FILE_OUTCOMES.CONFLICT
        });
        continue;
      }
      if (outcome.backup) backups.push(outcome.backup);
      files.push({
        ...record, applied: true, skipped: false, outcome: SDD_FILE_OUTCOMES.APPLIED,
        afterHash: outcome.afterHash, parentRealpath: outcome.parentRealpath,
        overwrote: Boolean(action.overwrote)
      });
    } catch (error) {
      failed = { skillId: action.skillId, destinationPath: action.destinationPath, error: error.message };
      files.push({
        ...record, applied: false, skipped: false, outcome: SDD_FILE_OUTCOMES.FAILED, error: error.message
      });
      abortRemaining = true;
    }
  }

  const appliedCount = files.filter((entry) => entry.applied).length;
  const personaTransition = finalizePersonaTransition(
    planned.personaTransition ?? {
      before: [], after: [], admitted: [], rejected: [], persona: "off", personaChanged: false
    },
    files, planned.requestedPersona ?? persona, { preservePersona }
  );
  const { before, after, admitted, rejected, personaChanged } = personaTransition;
  const receipt = {
    id: resolvedReceiptId,
    provider: "sdd-core", componentId: "sdd-core", startedAt, finishedAt: now(),
    persona: personaTransition.persona, personaActive: after.length > 0,
    personaTransition: { before, after, admitted, rejected, personaChanged },
    agentIds: planned.agentIds, files, backups, summary: planned.summary,
    conflicts: files
      .filter((entry) => entry.action === SDD_PLAN_ACTIONS.CONFLICT)
      .map((entry) => ({ destinationPath: entry.destinationPath, reason: entry.reason })),
    ok: failed == null, partial: failed != null && appliedCount > 0, failed,
    sessionRefreshRequired: appliedCount > 0 || personaChanged, persisted: false
  };

  let saved;
  try {
    saved = await saveReceipt(receipt, { homeDir });
  } catch (error) {
    if (typeof error?.code !== "string" || !/^E[A-Z0-9]+$/.test(error.code)) throw error;
    // The receipt could not be written: the step fails with the same shape as a failed materialization, so the
    // report names the files already applied and the recovery lines, instead of a raw error.
    const unsaved = {
      ...receipt, ok: false, partial: appliedCount > 0, persisted: false,
      failed: receipt.failed ?? { skillId: null, destinationPath: error.path ?? null, error: `SDD receipt could not be written: ${error.message}` }
    };
    return {
      ...planned, persona: personaTransition.persona, personaActive: receipt.personaActive,
      personaTransition, dryRun: false, executes: true, writes: appliedCount > 0,
      applied: false, cancelled: false,
      sessionRefreshRequired: receipt.sessionRefreshRequired,
      receipt: unsaved, receiptPath: null
    };
  }
  return {
    ...planned, persona: personaTransition.persona, personaActive: receipt.personaActive,
    personaTransition, dryRun: false, executes: true, writes: appliedCount > 0,
    applied: failed == null, cancelled: false,
    sessionRefreshRequired: receipt.sessionRefreshRequired,
    receipt: saved.receipt, receiptPath: saved.path
  };
}

function buildFileRecord(action) {
  return {
    skillId: action.skillId,
    relativePath: action.relativePath ?? "SKILL.md",
    destinationPath: action.destinationPath,
    agentIds: [...action.agentIds],
    action: action.action,
    reason: action.reason,
    canonicalHash: action.canonicalHash,
    skillHash: action.skillHash ?? null,
    beforeHash: action.diskHash,
    trackedHash: action.trackedHash
  };
}

async function readCanonicalBytes(action, packageRoot) {
  return readFile(resolveCanonicalSddSkillFile(
    action.skillId, action.relativePath ?? "SKILL.md", packageRoot
  ));
}

async function materializeOne(action, {
  homeDir, packageRoot, managedRoot, receiptId, overwriteConflicts = false
}) {
  const chain = await assertSafePathChain(action.destinationPath, managedRoot, homeDir);
  if (!chain.ok) return { conflict: chain.reason };

  if (action.action === SDD_PLAN_ACTIONS.CREATE) {
    if (existsSync(action.destinationPath)) {
      return { conflict: "Destination appeared after planning; preserving byte-for-byte." };
    }
    const bytes = await readCanonicalBytes(action, packageRoot);
    await mkdir(dirname(action.destinationPath), { recursive: true });
    const after = await assertSafePathChain(action.destinationPath, managedRoot, homeDir);
    if (!after.ok) throw new Error(after.reason);
    const parent = await parentRealpath(action.destinationPath);
    try {
      await replaceRegularFile(action.destinationPath, bytes, {
        createExclusive: true, managedRoot, expectedParentRealpath: parent, trustedAnchor: homeDir
      });
    } catch (error) {
      if (/appeared before create|EEXIST/i.test(error.message)) return { conflict: error.message };
      throw error;
    }
    return { afterHash: hashBuffer(bytes), parentRealpath: parent, backup: null };
  }

  if (!existsSync(action.destinationPath)) {
    return { conflict: "Managed destination disappeared after planning; preserving byte-for-byte." };
  }
  const snap = await snapshotRegularFile(action.destinationPath);
  const expectedHash = overwriteConflicts || action.overwrote
    ? snap.hash
    : action.trackedHash;
  if (snap.hash !== expectedHash) {
    return { conflict: "Managed file changed after planning; preserving byte-for-byte." };
  }
  const parent = await parentRealpath(action.destinationPath);
  let backup;
  try {
    backup = await backupSddDestination(action.destinationPath, {
      homeDir, receiptId, managedRoot, snapshot: snap, parentRealpath: parent
    });
  } catch (error) {
    if (/Backup already exists/i.test(error.message)) return { conflict: error.message };
    throw error;
  }
  const bytes = await readCanonicalBytes(action, packageRoot);
  await replaceRegularFile(action.destinationPath, bytes, {
    expectedIno: snap.ino, expectedHash: snap.hash, managedRoot, expectedParentRealpath: parent, trustedAnchor: homeDir
  });
  return { afterHash: hashBuffer(bytes), parentRealpath: parent, backup };
}
