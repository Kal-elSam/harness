import { blockedBeforeWrite, collectInstallFailures, findHarnessLinkConflicts, updateGlobalHarness } from "./global-installer.js";
import { getInstalledComponentIds } from "./state-migration.js";
import {
  assertExplicitApplyConsent,
  createReadlinePrompt,
  promptApplyConfirmation,
  shouldPromptApplyConfirmation
} from "./apply-confirmation.js";
import { buildDiffReport } from "./diff.js";
import { fetchPublishedVersion } from "./npm-registry.js";
import { harnessHomePaths } from "./paths.js";
import { printManagedPreflight, shouldShowPreflight, summarizeDiffPreflight } from "./preflight.js";
import { loadConsentAudit } from "./policy.js";
import { readGlobalState } from "./state.js";
import { formatCliCommand } from "./brand/cli.js";
import { runHarnessSetup } from "./setup.js";
import { compareSemver, parseSemver } from "./self-update.js";

// The printed setup command must not resolve to an older package than the one running. A known registry latest that
// is older than the running version pins the running version; an unknown latest pins only a prerelease.
function shouldPinRunningVersion(cliVersion, latestVersion) {
  const order = latestVersion ? compareSemver(cliVersion, latestVersion) : null;
  if (order !== null) return order > 0;
  const running = parseSemver(cliVersion);
  return Boolean(running && running.pre.length > 0);
}

export async function runHarnessUpgrade({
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
  createPrompt = createReadlinePrompt,
  fetchVersion = fetchPublishedVersion
}) {
  if (yes && dryRun) {
    throw new Error("Use either --dry-run or --yes, not both.");
  }

  const preview = !yes;

  const latestVersion = await fetchVersion(packageName);
  const paths = harnessHomePaths(homeDir);
  const state = await readGlobalState(paths.statePath);
  const pinned = shouldPinRunningVersion(cliVersion, latestVersion);
  const target = pinned ? cliVersion : "latest";
  const latestCommand = `npx ${packageName}@${target} setup --yes`;
  const previewCommand = `npx ${packageName}@${target} setup --dry-run`;

  let result = null;
  const applying = yes && !dryRun;

  assertExplicitApplyConsent({
    applying,
    dryRun,
    json,
    yes,
    confirm,
    noPreflight: !preflight,
    interactive,
    command: "upgrade"
  });

  if (yes && shouldShowPreflight({ preflight, dryRun: false, json, applying: true }) && state) {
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
      applying: true,
      dryRun: false,
      json
    });
    printManagedPreflight({
      command: "upgrade",
      ...summarizeDiffPreflight(diffReport),
      consentSource: consent.consentSource,
      policyProfile: consent.policyProfile
    });
  }

  // A component link conflict is found before a confirmation is asked: nothing will be written, so there is
  // nothing to confirm. The update below stops on it with a failed result.
  const linkConflicts = yes && applying && state
    ? await findHarnessLinkConflicts({ packageRoot, workspaceRoot, homeDir, components: getInstalledComponentIds(state) })
    : [];

  const wouldAsk = yes && shouldPromptApplyConfirmation({ applying, dryRun, json, confirm, interactive });
  if (linkConflicts.length > 0 && wouldAsk) {
    // No confirmation can be asked and a skipped question is never consent: the apply is not called. The failure is
    // reported from the read-only plan, which names the same conflicts.
    const plan = await updateGlobalHarness({ packageRoot, packageName, cliVersion, homeDir, workspaceRoot, dryRun: true });
    const failures = collectInstallFailures(plan).filter((failure) => failure.key === "components" || failure.thrown);
    return {
      ...(failures.length > 0 ? {} : { cancelled: true }),
      dryRun: failures.length === 0,
      wrote: false,
      installedVersion: cliVersion,
      latestVersion,
      latestCommand,
      previewCommand,
      result: failures.length > 0 ? plan : null,
      statePresent: Boolean(state),
      ...(failures.length > 0 ? { failures } : {})
    };
  }

  if (wouldAsk) {
    const approved = await promptApplyConfirmation({ command: "upgrade", createPrompt });
    if (!approved) {
      return {
        cancelled: true,
        dryRun: true,
        wrote: false,
        installedVersion: cliVersion,
        latestVersion,
        latestCommand,
        previewCommand,
        result: null,
        statePresent: Boolean(state)
      };
    }
  }

  if (state) {
    result = await updateGlobalHarness({
      packageRoot,
      packageName,
      cliVersion,
      homeDir,
      workspaceRoot,
      dryRun: preview
    });
  } else if (preview) {
    const outcome = await runHarnessSetup({
      packageRoot,
      packageName,
      cliVersion,
      homeDir,
      workspaceRoot,
      dryRun: true,
      yes: false,
      interactive: false
    });

    if (outcome.cancelled) {
      throw new Error("Upgrade preview cancelled.");
    }

    result = outcome.result;
  } else {
    throw new Error(`No managed state found. Run "${formatCliCommand("setup --yes")}" before upgrading.`);
  }

  // A step that reported failure through the returned result (a linked component) makes the upgrade failed: the
  // caller reports it, records it as failed and exits non-zero. A preview never fails this way.
  const failures = preview ? [] : collectInstallFailures(result).filter((failure) => failure.key === "components" || failure.thrown);

  return {
    dryRun: preview,
    wrote: !preview && !(failures.length > 0 && blockedBeforeWrite(result)),
    installedVersion: cliVersion,
    latestVersion,
    latestCommand,
    previewCommand,
    result,
    statePresent: Boolean(state),
    ...(failures.length > 0 ? { failures } : {})
  };
}
