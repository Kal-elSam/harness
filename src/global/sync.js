import { blockedBeforeWrite, collectInstallFailures, findHarnessLinkConflicts, updateGlobalHarness } from "./global-installer.js";
import { getInstalledComponentIds } from "./state-migration.js";
import { hasLinkProblem } from "./drift.js";
import {
  assertExplicitApplyConsent,
  createReadlinePrompt,
  promptApplyConfirmation,
  shouldPromptApplyConfirmation
} from "./apply-confirmation.js";
import { buildDiffReport } from "./diff.js";
import { needsManagedRepair } from "./governance-repair.js";
import { harnessHomePaths } from "./paths.js";
import { printManagedPreflight, shouldShowPreflight, summarizeDiffPreflight } from "./preflight.js";
import { loadConsentAudit } from "./policy.js";
import { readGlobalState } from "./state.js";
import { buildStatusReport } from "./status.js";

export async function runHarnessSync({
  packageRoot,
  packageName,
  cliVersion,
  homeDir,
  workspaceRoot = null,
  dryRun = false,
  yes = false,
  confirm = false,
  preflight = true,
  preflightExplicit = false,
  yesExplicit = false,
  confirmExplicit = false,
  json = false,
  interactive = null,
  createPrompt = createReadlinePrompt
}) {
  const paths = harnessHomePaths(homeDir);
  const state = await readGlobalState(paths.statePath);

  if (!state) {
    return {
      action: "setup-required",
      wrote: false,
      result: null,
      report: await buildStatusReport(homeDir, { packageRoot, workspaceRoot })
    };
  }

  const preReport = await buildStatusReport(homeDir, { packageRoot, workspaceRoot });
  // A linked component is never "in sync": the run goes on to the preflight and reports the conflict.
  if (!needsManagedRepair(preReport) && !hasLinkProblem(preReport.checks)) {
    return {
      action: "noop",
      wrote: false,
      result: null,
      report: preReport
    };
  }

  const applying = !dryRun;

  assertExplicitApplyConsent({
    applying,
    dryRun,
    json,
    yes,
    confirm,
    noPreflight: !preflight,
    interactive,
    command: "sync"
  });

  if (shouldShowPreflight({ preflight, dryRun, json, applying })) {
    const diffReport = await buildDiffReport(homeDir, {
      packageRoot,
      packageName,
      cliVersion,
      workspaceRoot
    });
    const consent = await loadConsentAudit(homeDir, {
      yes,
      confirm,
      yesExplicit,
      confirmExplicit,
      preflight,
      preflightExplicit,
      interactive,
      applying,
      dryRun,
      json
    });
    printManagedPreflight({
      command: "sync",
      ...summarizeDiffPreflight(diffReport),
      consentSource: consent.consentSource,
      policyProfile: consent.policyProfile
    });
  }

  // A component link conflict is found before a confirmation is asked: nothing will be written, so there is
  // nothing to confirm. The update below stops on it with a failed result.
  const linkConflicts = applying
    ? await findHarnessLinkConflicts({ packageRoot, workspaceRoot, homeDir, components: getInstalledComponentIds(state) })
    : [];

  const wouldAsk = shouldPromptApplyConfirmation({ applying, dryRun, json, confirm, interactive });
  if (linkConflicts.length > 0 && wouldAsk) {
    // No confirmation can be asked and a skipped question is never consent: the apply is not called. The failure is
    // reported from the read-only plan, which names the same conflicts.
    const plan = await updateGlobalHarness({ packageRoot, packageName, cliVersion, homeDir, workspaceRoot, dryRun: true });
    const failures = collectInstallFailures(plan).filter((failure) => failure.key === "components" || failure.thrown);
    if (failures.length > 0) return { action: "failed", wrote: false, result: plan, report: preReport, failures };
    return { action: "cancelled", wrote: false, result: null, report: preReport };
  }

  if (wouldAsk) {
    const approved = await promptApplyConfirmation({ command: "sync", createPrompt });
    if (!approved) {
      return {
        action: "cancelled",
        wrote: false,
        result: null,
        report: preReport
      };
    }
  }

  const result = await updateGlobalHarness({
    packageRoot,
    packageName,
    cliVersion,
    homeDir,
    workspaceRoot,
    dryRun
  });

  const report = dryRun
    ? preReport
    : await buildStatusReport(homeDir, { packageRoot, workspaceRoot });

  // A linked component makes the sync failed: never "repaired", with the operation named for the caller.
  const failures = dryRun ? [] : collectInstallFailures(result).filter((failure) => failure.key === "components" || failure.thrown);
  if (failures.length > 0) {
    return { action: "failed", wrote: !blockedBeforeWrite(result), result, report, failures };
  }

  return {
    action: dryRun ? "plan" : "repaired",
    wrote: !dryRun,
    result,
    report
  };
}
