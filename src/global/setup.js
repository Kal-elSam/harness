import { stdin as input, stdout as output } from "node:process";
import { BRAND, ONBOARDING_COPY } from "./brand/index.js";
import { installGlobalHarness } from "./global-installer.js";
import {
  assertExplicitApplyConsent,
  createReadlinePrompt,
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
  checkKey,
  describeKeyStatus,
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
  const keyLine = await artificialAnalysisPreviewLine(homeDir, env);

  if (!useWizard) {
    printSetupIntro({ homeDir, onboarding });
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
    const prompt = createPrompt();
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
        `Components to install [${DEFAULT_COMPONENT_IDS.join(",")}] (or "none"): `
      )).trim();

      if (componentsAnswer.toLowerCase() === "none") {
        selectedNoDefaults = true;
        selectedComponents = null;
      } else if (componentsAnswer.length > 0) {
        selectedComponents = parseList(componentsAnswer);
        validateComponentIds(selectedComponents, { workspaceRoot });
      }

      console.log("");
      printSetupPlanPreview({
        agents: resolveAgentIds(selectedAgents, { homeDir }),
        components: selectedNoDefaults
          ? []
          : (selectedComponents ?? [...DEFAULT_COMPONENT_IDS]),
        keyLine
      });

      const confirmAnswer = (await prompt("Apply this plan? [Y/n]: ")).trim().toLowerCase();
      if (confirmAnswer === "n" || confirmAnswer === "no") {
        console.log("Setup cancelled.");
        return { cancelled: true };
      }
    } finally {
      await prompt.close?.();
    }
    // Optional and skippable; only reached on an interactive, approved plan.
    await offerArtificialAnalysisKeyStep({ homeDir, env, fetchImpl, createPrompt, readKey });
  } else if (!useWizard) {
    printSetupPlanPreview({
      agents: resolveAgentIds(selectedAgents, { homeDir }),
      components: selectedNoDefaults
        ? []
        : (selectedComponents ?? [...DEFAULT_COMPONENT_IDS]),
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
      console.log("Setup cancelled.");
      return { cancelled: true };
    }
  }

  const result = await installGlobalHarness({ ...installArgs, dryRun });

  if (usedWizard) {
    renderSetupWizardResult(result, { dryRun });
  }

  return { cancelled: false, result, usedWizard, usedInk: false };
}

function printSetupIntro({ homeDir, onboarding = false }) {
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
  console.log(`Default components: ${DEFAULT_COMPONENT_IDS.join(", ")}`);
  console.log("");
}

async function artificialAnalysisPreviewLine(homeDir, env) {
  const status = await describeKeyStatus({ homeDir, env });
  // Wording avoids the word "configured": existing setup output checks use it as the end-of-run marker.
  return status.configured
    ? `Artificial Analysis key: set (source: ${status.source})`
    : `Artificial Analysis key: none yet (optional; add your own later with: ${formatCliCommand("aa-key set")})`;
}

/**
 * Optional, skippable key step for interactive setup. Skipped when a key is
 * already configured. The network is used only if the user asks to check.
 */
export async function offerArtificialAnalysisKeyStep({
  homeDir, env = process.env, fetchImpl = globalThis.fetch, createPrompt = createReadlinePrompt,
  readKey = readKeyFromInput, out = line => console.log(line)
}) {
  const status = await describeKeyStatus({ homeDir, env });
  if (status.configured) return { stored: false, checked: false };
  const prompt = createPrompt();
  let wantsKey;
  try {
    wantsKey = (await prompt("Add your own Artificial Analysis key now? (optional) [y/N]: ")).trim().toLowerCase();
  } finally {
    await prompt.close?.();
  }
  if (wantsKey !== "y" && wantsKey !== "yes") {
    out(`Skipped. Add one later with: ${formatCliCommand("aa-key set")}`);
    return { stored: false, checked: false };
  }
  const key = await readKey({});
  await storeKey({ homeDir, key });
  out("Stored the Artificial Analysis key (private file; not encrypted).");
  const checkPrompt = createPrompt();
  let wantsCheck;
  try {
    wantsCheck = (await checkPrompt("Check the key with Artificial Analysis now? [y/N]: ")).trim().toLowerCase();
  } finally {
    await checkPrompt.close?.();
  }
  if (wantsCheck !== "y" && wantsCheck !== "yes") return { stored: true, checked: false };
  const result = await checkKey({ homeDir, env, fetchImpl });
  out(result.message);
  return { stored: true, checked: true, ok: result.ok };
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
