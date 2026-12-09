import { stdin as input, stdout as output } from "node:process";
import { BRAND, ONBOARDING_COPY } from "./brand/index.js";
import {
  collectInstallFailures,
  findHarnessLinkConflicts,
  installGlobalHarness,
  readSavedComponentIds,
  resolvePlannedComponentIds
} from "./global-installer.js";
import {
  assertExplicitApplyConsent,
  createReadlinePrompt,
  isAffirmativeAnswer,
  openConfirmationPrompt,
  PromptInputClosedError,
  promptApplyConfirmation,
  shouldPromptApplyConfirmation
} from "./apply-confirmation.js";
import { summarizeInstallPreflight } from "./diff.js";
import {
  COMPONENT_IDS,
  DEFAULT_COMPONENT_IDS,
  validateComponentIds
} from "./component-registry.js";
import {
  GLOBAL_AGENT_IDS,
  detectInstalledAdapters,
  isAllAgentsSelection,
  resolveAgentIds,
  validateAdapterIds
} from "./registry.js";
import { printManagedPreflight, shouldShowPreflight } from "./preflight.js";
import { loadConsentAudit } from "./policy.js";
import {
  renderSetupWizardResult,
  runSetupWizard as defaultRunSetupWizard,
  SetupWizardCancelledError,
  shouldUseSetupWizard as evaluateClackWizard
} from "./clack/setup-wizard.js";
import { shouldUseSetupInk as evaluateSetupInk } from "./ink/setup-routing.js";
import {
  AA_KEY_ENV,
  AaKeyError,
  checkKey,
  describeKeyStatus,
  formatSetupKeyLine,
  isWellFormedKey,
  readKeyFromInput,
  storeKey
} from "./observability/artificial-analysis-key.js";
import { formatCliCommand } from "./brand/cli.js";

export { shouldUseSetupInk } from "./ink/setup-routing.js";
export { shouldUseSetupWizard } from "./clack/setup-wizard.js";
/** @deprecated Use shouldUseSetupWizard */
export { shouldUseSetupTui } from "./clack/setup-wizard.js";

export async function runHarnessSetup({
  packageRoot,
  packageName,
  cliVersion,
  homeDir,
  workspaceRoot = null,
  agents = null,
  components = null,
  noDefaultComponents = false,
  dryRun = false,
  yes = false,
  confirm = false,
  preflight = true,
  preflightExplicit = false,
  yesExplicit = false,
  confirmExplicit = false,
  json = false,
  simple = false,
  onboarding = false,
  interactive = Boolean(input.isTTY && output.isTTY),
  createPrompt = createReadlinePrompt,
  runSetupWizardImpl = defaultRunSetupWizard,
  // Optional Artificial Analysis key step: injectable for tests; never prompts when non-interactive.
  env = process.env,
  fetchImpl = globalThis.fetch,
  readKey = readKeyFromInput,
  // U7: Ink setup UI retired — Clack / non-interactive paths remain.
  inkCapable = false,
  fullscreenSession = null
}) {
  const routing = { interactive, simple, inkCapable, dryRun, yes, confirm, json, agents, components, noDefaultComponents };
  // Keep evaluateSetupInk reachable for tests/exports; product path never uses Ink.
  void evaluateSetupInk;
  const useWizard = evaluateClackWizard({ ...routing, inkCapable });

  let selectedAgents = agents;
  let selectedComponents = components;
  let selectedNoDefaults = noDefaultComponents;
  let usedWizard = false;
  const keyLine = formatSetupKeyLine(await describeKeyStatus({ homeDir, env }));
  // A key typed during this run is kept in memory and stored only after the apply succeeded.
  let pendingKey = null;

  if (!useWizard) {
    printSetupIntro({ homeDir, onboarding, savedComponentIds: await readSavedComponentIds(homeDir).catch(() => null) });
  }

  const setupUiArgs = {
    homeDir,
    workspaceRoot,
    packageRoot,
    packageName,
    cliVersion,
    dryRun,
    onboarding,
    preflight,
    yes,
    confirm,
    preflightExplicit,
    yesExplicit,
    confirmExplicit,
    interactive,
    fullscreenSession
  };

  if (useWizard) {
    try {
      const wizardOutcome = await runSetupWizardImpl(setupUiArgs);

      if (wizardOutcome.cancelled) {
        return { cancelled: true, usedWizard: true };
      }

      selectedAgents = wizardOutcome.agents;
      selectedComponents = wizardOutcome.components;
      selectedNoDefaults = wizardOutcome.noDefaultComponents;
      usedWizard = true;

      // The wizard found a component link conflict before it asked for a confirmation: report it and fail.
      if (wizardOutcome.blocked) {
        const blocked = await previewComponentConflict({
          installArgs: { packageRoot, packageName, cliVersion, homeDir, workspaceRoot, agents: selectedAgents, components: selectedComponents, noDefaultComponents: selectedNoDefaults },
          dryRun
        });
        if (blocked) return { cancelled: false, result: blocked, usedWizard, usedInk: false };
        // The link is gone again and no confirmation was asked: nothing is applied without one.
        console.log("The component link conflict is gone. Nothing was written; run setup again to confirm the plan.");
        return { cancelled: true, usedWizard: true };
      }
    } catch (error) {
      if (error instanceof SetupWizardCancelledError) {
        return { cancelled: true, usedWizard: true };
      }
      throw error;
    }
  } else if (
    interactive && !dryRun && !yes && !confirm
    && agents == null
    && components == null
    && !noDefaultComponents
  ) {
    const prompt = openConfirmationPrompt(createPrompt);
    const detected = detectInstalledAdapters({ homeDir });
    const defaultAgentsLabel = detected.length > 0 ? detected.join(",") : GLOBAL_AGENT_IDS.join(",");

    try {
      const agentsAnswer = (await prompt(`Agents to configure [${defaultAgentsLabel}]: `)).trim();
      if (agentsAnswer.length > 0) {
        selectedAgents = parseList(agentsAnswer);
        if (!isAllAgentsSelection(selectedAgents)) {
          validateAdapterIds(selectedAgents);
        }
      }

      const componentsAnswer = (await prompt(
        `Components to install [${(await resolvePlannedComponentIds({ homeDir, workspaceRoot })).join(",")}] (or "none"): `
      )).trim();

      if (componentsAnswer.toLowerCase() === "none") {
        selectedNoDefaults = true;
        selectedComponents = null;
      } else if (componentsAnswer.length > 0) {
        selectedComponents = parseList(componentsAnswer);
        validateComponentIds(selectedComponents, { workspaceRoot });
      }

      // A component link conflict is stated before the plan is shown and confirmed: nothing would be written.
      const earlyBlocked = await previewComponentConflict({
        installArgs: { packageRoot, packageName, cliVersion, homeDir, workspaceRoot, agents: selectedAgents, components: selectedComponents, noDefaultComponents: selectedNoDefaults },
        dryRun
      });
      if (earlyBlocked) return { cancelled: false, result: earlyBlocked, usedWizard, usedInk: false };

      console.log("");
      printSetupPlanPreview({
        agents: resolveAgentIds(selectedAgents, { homeDir }),
        components: await resolvePlannedComponentIds({
          homeDir, components: selectedComponents, noDefaultComponents: selectedNoDefaults, workspaceRoot
        }),
        keyLine
      });

      // Only y, yes or an empty line (the prompt shows yes as its default) applies the plan; n, no, any other text and
      // the end of input cancel and nothing is written.
      if (!isAffirmativeAnswer(await prompt("Apply this plan? [Y/n]: "), { defaultYes: true })) {
        console.log("Setup cancelled. Nothing was applied.");
        return { cancelled: true };
      }
    } catch (error) {
      if (error instanceof PromptInputClosedError) {
        console.log("Setup cancelled. Nothing was applied.");
        return { cancelled: true };
      }
      throw error;
    } finally {
      await prompt.close?.();
    }
    // Optional and skippable; only reached on an interactive, approved plan. Nothing is stored yet.
    try {
      pendingKey = (await collectArtificialAnalysisKey({
        homeDir, env, fetchImpl, createPrompt: () => openConfirmationPrompt(createPrompt), readKey
      })).key;
    } catch (error) {
      // The input ended during the optional key question: nothing was written yet and nothing is applied.
      if (error instanceof PromptInputClosedError) {
        console.log("Setup cancelled. Nothing was applied.");
        return { cancelled: true };
      }
      throw error;
    }
  } else if (!useWizard) {
    printSetupPlanPreview({
      agents: resolveAgentIds(selectedAgents, { homeDir }),
      components: await resolvePlannedComponentIds({
        homeDir, components: selectedComponents, noDefaultComponents: selectedNoDefaults, workspaceRoot
      }),
      keyLine
    });
  }

  const installArgs = {
    packageRoot,
    packageName,
    cliVersion,
    homeDir,
    workspaceRoot,
    agents: selectedAgents,
    components: selectedComponents,
    noDefaultComponents: selectedNoDefaults
  };

  const applying = !dryRun;

  assertExplicitApplyConsent({
    applying,
    dryRun,
    json,
    yes,
    confirm,
    noPreflight: !preflight,
    interactive,
    command: "setup"
  });

  // A component link conflict is stated before any preview or confirmation: nothing will be written, so there is
  // nothing to confirm. The preflight of the installer stops the run on it, with a failed result for the caller.
  if (!usedWizard) {
    const blocked = await previewComponentConflict({ installArgs, dryRun });
    if (blocked) return { cancelled: false, result: blocked, usedWizard, usedInk: false };
  }

  if (!usedWizard && shouldShowPreflight({ preflight, dryRun, json, applying })) {
    const preview = await installGlobalHarness({ ...installArgs, dryRun: true });
    const summary = await summarizeInstallPreflight(homeDir, preview);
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
      command: "setup",
      ...summary,
      consentSource: consent.consentSource,
      policyProfile: consent.policyProfile
    });
  }

  if (!usedWizard && shouldPromptApplyConfirmation({ applying, dryRun, json, confirm, interactive })) {
    const approved = await promptApplyConfirmation({ command: "setup", createPrompt });
    if (!approved) {
      console.log("Setup cancelled. Nothing was applied.");
      return { cancelled: true };
    }
  }

  const result = await installGlobalHarness({ ...installArgs, dryRun });

  // A step that reported failure through the returned result makes the run failed: no key is stored and no
  // success summary is shown; the caller reports the failure.
  const failed = !dryRun && collectInstallFailures(result).length > 0;

  if (pendingKey && !dryRun && !failed) await storePendingKey({ homeDir, key: pendingKey });

  if (usedWizard && !failed) {
    renderSetupWizardResult(result, { dryRun });
  }

  return { cancelled: false, result, usedWizard, usedInk: false };
}

/**
 * Read-only look for component link conflicts of the selection. When there is one, prints what will happen (the link
 * path, that nothing is written, the manual resolution) and returns the failed dry-run result the installer's
 * preflight produces; otherwise prints nothing and returns null. A selection that cannot be resolved here is left to
 * the normal flow to report.
 */
async function previewComponentConflict({ installArgs, dryRun }) {
  const conflicts = await findHarnessLinkConflicts({
    packageRoot: installArgs.packageRoot,
    workspaceRoot: installArgs.workspaceRoot,
    homeDir: installArgs.homeDir,
    components: installArgs.components,
    noDefaultComponents: installArgs.noDefaultComponents
  });
  if (conflicts.length === 0) return null;
  const result = await installGlobalHarness({ ...installArgs, dryRun: true });
  console.log(`Component link conflict: ${result.integrations.components.reason}`);
  console.log(dryRun
    ? "Nothing would be written: an apply would fail on this conflict, with no confirmation asked."
    : "Nothing will be written and no confirmation is asked: setup fails on this conflict.");
  console.log("");
  return result;
}

function printSetupIntro({ homeDir, onboarding = false, savedComponentIds = null }) {
  const detected = detectInstalledAdapters({ homeDir });

  if (onboarding) {
    console.log(ONBOARDING_COPY.welcomeTitle);
    console.log(ONBOARDING_COPY.purpose);
    console.log(ONBOARDING_COPY.safety);
  } else {
    console.log(`${BRAND.displayName} setup — local AI ecosystem configurator`);
    console.log("Configures and coordinates local agents. Does not install the AI apps themselves.");
  }
  console.log("");
  console.log(`Detected agents: ${detected.join(", ") || "none"}`);
  console.log(`Supported agents: ${GLOBAL_AGENT_IDS.join(", ")}`);
  if (savedComponentIds == null) console.log(`Default components: ${DEFAULT_COMPONENT_IDS.join(", ")}`);
  else console.log(`Saved components: ${savedComponentIds.join(", ") || "none (core plumbing only)"} (kept unless a selection is passed)`);
  console.log("");
}

const isYes = answer => answer === "y" || answer === "yes";

/**
 * Optional, skippable key question for interactive setup. Nothing is stored:
 * the key is returned in memory so the caller stores it only after the apply
 * succeeded, and discards it on cancel. Skipped when a key is already
 * configured or the key location is refused (the explanation is printed). The
 * network is used only if the user asks to check; a key the service rejects is
 * discarded. A cancelled or closed key prompt is rethrown so the caller can
 * cancel the whole setup.
 */
export async function collectArtificialAnalysisKey({
  homeDir, env = process.env, fetchImpl = globalThis.fetch, createPrompt = createReadlinePrompt,
  readKey = readKeyFromInput, out = line => console.log(line)
}) {
  const status = await describeKeyStatus({ homeDir, env });
  if (status.configured) return { key: null, checked: false };
  if (status.problem) {
    out(formatSetupKeyLine(status));
    out("The key step is skipped until that is fixed; setup continues without a key.");
    return { key: null, checked: false };
  }
  const ask = async question => {
    const prompt = createPrompt();
    try { return (await prompt(question)).trim().toLowerCase(); } finally { await prompt.close?.(); }
  };
  if (!isYes(await ask("Add your own Artificial Analysis key now? (optional) [y/N]: "))) {
    out(`Skipped. Add one later with: ${formatCliCommand("aa-key set")}`);
    return { key: null, checked: false };
  }
  let key;
  try {
    key = (await readKey({})).trim();
  } catch (error) {
    if (error instanceof AaKeyError && !["cancelled", "input_closed"].includes(error.code)) {
      out(`${error.message}`);
      return { key: null, checked: false };
    }
    throw error;
  }
  if (!isWellFormedKey(key)) {
    out("The key is not well-formed (expected 8 to 256 printable characters without spaces). Nothing was stored.");
    return { key: null, checked: false };
  }
  if (!isYes(await ask("Check the key with Artificial Analysis now? [y/N]: "))) return { key, checked: false };
  // The key is checked from memory through the environment override; it is not stored yet.
  const result = await checkKey({ homeDir, env: { ...env, [AA_KEY_ENV]: key }, fetchImpl });
  out(result.message.replace("(source: environment)", "(not stored yet)"));
  if (result.kind === "rejected") {
    out("Nothing was stored.");
    return { key: null, checked: true, ok: false };
  }
  return { key, checked: true, ok: result.ok };
}

/** Store a collected key; a refused location or failed write is reported, never fatal to setup. */
export async function storePendingKey({ homeDir, key, out = line => console.log(line) }) {
  try {
    await storeKey({ homeDir, key });
    out("Stored the Artificial Analysis key (private file; not encrypted).");
    return { stored: true };
  } catch (error) {
    if (!(error instanceof AaKeyError)) throw error;
    out(`The key was not stored: ${error.message}`);
    return { stored: false, error: error.message };
  }
}

/**
 * Optional, skippable key step. Collects the key (see collectArtificialAnalysisKey)
 * and stores it right away; setup flows that have a later confirmation call the
 * collect and store functions separately.
 */
export async function offerArtificialAnalysisKeyStep(deps) {
  const collected = await collectArtificialAnalysisKey(deps);
  if (!collected.key) return { stored: false, checked: collected.checked, ...(collected.checked ? { ok: collected.ok } : {}) };
  const { stored } = await storePendingKey({ homeDir: deps.homeDir, key: collected.key, out: deps.out });
  return { stored, checked: collected.checked, ...(collected.checked ? { ok: collected.ok } : {}) };
}

function printSetupPlanPreview({ agents, components, keyLine = null }) {
  console.log("Plan:");
  console.log(`  Agents: ${agents.join(", ")}`);
  console.log(`  Components: ${components.join(", ") || "none (core plumbing only)"}`);
  console.log(`  Available components: ${COMPONENT_IDS.join(", ")}`);
  if (keyLine) console.log(`  ${keyLine}`);
  console.log("");
}

function parseList(value) {
  return [...new Set(
    value
      .split(",")
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean)
  )];
}
