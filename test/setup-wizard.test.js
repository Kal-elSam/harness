import test from "node:test";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, readlink, lstat, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { collectInstallFailures, blockedBeforeWrite } from "../src/global/global-installer.js";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { runHarnessSetup, shouldUseSetupWizard } from "../src/global/setup.js";
import { harnessHomePaths } from "../src/global/paths.js";
import {
  renderSetupWizardResult,
  runSetupWizard,
  shouldUseSetupWizard as shouldUseSetupWizardFromModule
} from "../src/global/clack/setup-wizard.js";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const harnessBin = join(packageRoot, "bin/harness.js");
const cliVersion = JSON.parse(
  await readFile(join(packageRoot, "package.json"), "utf8")
).version;
const baseOptions = {
  packageRoot,
  packageName: "@kal-elsam/kairo-runtime",
  cliVersion
};

async function createFakeHome({ withCursorConfig = false } = {}) {
  const homeDir = await mkdtemp(join(tmpdir(), "harness-setup-wizard-home-"));
  await mkdir(join(homeDir, ".cursor"), { recursive: true });
  await mkdir(join(homeDir, ".codex"), { recursive: true });

  if (withCursorConfig) {
    await writeFile(join(homeDir, ".cursor", "AGENTS.md"), "# user-owned content\n");
  }

  return homeDir;
}

function createMockPrompts({
  agentValues = ["cursor", "codex"],
  componentValues = null,
  confirmValue = true,
  cancelAt = null,
  onConfirm = null
} = {}) {
  const calls = {
    intro: [],
    notes: [],
    outro: [],
    confirms: 0,
    cancelled: false
  };

  const defaultComponents = ["orchestrator", "sdd-core"];
  const resolvedComponents = componentValues ?? defaultComponents;

  const CANCEL = "__clack_cancel__";

  const prompts = {
    calls,
    intro(title) {
      calls.intro.push(title);
    },
    log: {
      info(message) {
        calls.info = message;
      },
      error(message) {
        calls.error = message;
      }
    },
    note(message, title) {
      calls.notes.push({ title, message });
    },
    outro(message) {
      calls.outro.push(message);
    },
    cancel(message) {
      calls.cancelled = true;
      calls.cancelMessage = message;
    },
    isCancel(value) {
      return value === CANCEL;
    },
    async multiselect(opts) {
      if (cancelAt === "agents") return CANCEL;
      if (opts.message.includes("manage")) {
        return agentValues;
      }
      if (cancelAt === "components") return CANCEL;
      return resolvedComponents;
    },
    async confirm() {
      calls.confirms += 1;
      await onConfirm?.();
      if (cancelAt === "confirm") return CANCEL;
      return confirmValue;
    }
  };

  return prompts;
}

function runHarness(args, homeDir) {
  return spawnSync(process.execPath, [harnessBin, ...args], {
    cwd: packageRoot,
    encoding: "utf8",
    env: { ...process.env, HARNESS_HOME: homeDir }
  });
}

test("shouldUseSetupWizard routes simple mode and ink fallback", () => {
  assert.equal(shouldUseSetupWizard({ interactive: true, inkCapable: true }), false);
  assert.equal(shouldUseSetupWizard({ interactive: true, simple: true, inkCapable: true }), true);
  assert.equal(shouldUseSetupWizard({ interactive: true, inkCapable: false }), true);
  assert.equal(shouldUseSetupWizardFromModule({ interactive: true, inkCapable: false }), true);
  assert.equal(shouldUseSetupWizard({ interactive: false, inkCapable: true }), false);
  assert.equal(shouldUseSetupWizard({ interactive: true, yes: true, inkCapable: true }), false);
  assert.equal(shouldUseSetupWizard({ interactive: true, confirm: true, inkCapable: true }), false);
  assert.equal(shouldUseSetupWizard({ interactive: true, agents: ["cursor"], inkCapable: true }), false);
  assert.equal(shouldUseSetupWizard({ interactive: true, components: ["orchestrator"], inkCapable: true }), false);
  assert.equal(shouldUseSetupWizard({ interactive: true, noDefaultComponents: true, inkCapable: true }), false);
  assert.equal(shouldUseSetupWizard({ interactive: true, json: true, inkCapable: true }), false);
});

test("runSetupWizard intro snapshot shows Harness branding and detection", async () => {
  const homeDir = await createFakeHome({ withCursorConfig: true });
  const prompts = createMockPrompts({ cancelAt: "agents" });

  const outcome = await runSetupWizard({
    ...baseOptions,
    homeDir,
    prompts
  });

  assert.equal(outcome.cancelled, true);
  assert.deepEqual(prompts.calls.intro, ["Kairo Runtime — Local Agent Operating System"]);
  assert.equal(prompts.calls.notes.length, 2);
  assert.equal(prompts.calls.notes[0].title, "Welcome");
  assert.match(prompts.calls.notes[0].message, /Coordinates local AI agents/);
  assert.equal(prompts.calls.notes[1].title, "Your agents");
  assert.match(prompts.calls.notes[1].message, /Cursor/);
  assert.match(prompts.calls.notes[1].message, /ready/);
});

test("runSetupWizard preview step shows structured plan sections", async () => {
  const homeDir = await createFakeHome({ withCursorConfig: true });
  const prompts = createMockPrompts({ confirmValue: false });

  const outcome = await runSetupWizard({
    ...baseOptions,
    homeDir,
    prompts
  });

  assert.equal(outcome.cancelled, true);
  const previewNote = prompts.calls.notes.find((entry) => entry.title === "Plan preview");
  assert.ok(previewNote);
  assert.match(previewNote.message, /Managed writes/);
  assert.match(previewNote.message, /Preserved content/);
  assert.match(previewNote.message, /\.cursor\/AGENTS\.md/);
  assert.doesNotMatch(previewNote.message, /harness:managed:start/);
});

test("runSetupWizard cancellation snapshot", async () => {
  const homeDir = await createFakeHome({ withCursorConfig: true });
  const paths = harnessHomePaths(homeDir);
  const prompts = createMockPrompts({ cancelAt: "components" });

  const outcome = await runSetupWizard({
    ...baseOptions,
    homeDir,
    prompts
  });

  assert.equal(outcome.cancelled, true);
  assert.equal(prompts.calls.cancelled, true);
  assert.match(prompts.calls.cancelMessage, /cancelled/i);
  assert.equal(existsSync(paths.statePath), false);
});

test("runHarnessSetup with mocked wizard applies same result as setup --confirm", async () => {
  const homeDir = await createFakeHome({ withCursorConfig: true });
  const paths = harnessHomePaths(homeDir);
  const prompts = createMockPrompts();

  const wizardOutcome = await runHarnessSetup({
    ...baseOptions,
    homeDir,
    interactive: true,
    inkCapable: false,
    runSetupWizardImpl: async (args) => runSetupWizard({ ...args, prompts })
  });

  assert.equal(wizardOutcome.usedWizard, true);
  assert.equal(wizardOutcome.cancelled, false);
  assert.ok(existsSync(paths.statePath));

  const confirmHome = await createFakeHome({ withCursorConfig: true });
  const confirmPaths = harnessHomePaths(confirmHome);
  const confirmOutcome = await runHarnessSetup({
    ...baseOptions,
    homeDir: confirmHome,
    interactive: false,
    confirm: true,
    agents: wizardOutcome.result.agents,
    components: wizardOutcome.result.components
  });

  assert.equal(confirmOutcome.cancelled, false);
  assert.deepEqual(confirmOutcome.result.agents, wizardOutcome.result.agents);
  assert.deepEqual(confirmOutcome.result.components, wizardOutcome.result.components);
  assert.ok(existsSync(confirmPaths.statePath));
});

test("runHarnessSetup mocked wizard decline cancels without writing", async () => {
  const homeDir = await createFakeHome({ withCursorConfig: true });
  const paths = harnessHomePaths(homeDir);
  const prompts = createMockPrompts({ confirmValue: false });

  const outcome = await runHarnessSetup({
    ...baseOptions,
    homeDir,
    interactive: true,
    inkCapable: false,
    runSetupWizardImpl: async (args) => runSetupWizard({ ...args, prompts })
  });

  assert.equal(outcome.cancelled, true);
  assert.equal(existsSync(paths.statePath), false);
});

test("runHarnessSetup mocked wizard dry-run writes nothing", async () => {
  const homeDir = await createFakeHome({ withCursorConfig: true });
  const paths = harnessHomePaths(homeDir);
  const prompts = createMockPrompts();

  const outcome = await runHarnessSetup({
    ...baseOptions,
    homeDir,
    dryRun: true,
    interactive: true,
    inkCapable: false,
    runSetupWizardImpl: async (args) => runSetupWizard({ ...args, prompts })
  });

  assert.equal(outcome.cancelled, false);
  assert.equal(outcome.usedWizard, true);
  assert.equal(existsSync(paths.statePath), false);
});

test("renderSetupWizardResult success snapshot includes next actions", () => {
  const prompts = createMockPrompts();
  renderSetupWizardResult({
    stateRoot: "/tmp/.harness",
    agents: ["cursor"],
    components: ["orchestrator"],
    configsCreated: [".cursor/AGENTS.md"],
    configsUpdated: [],
    backups: []
  }, { dryRun: false, prompts });

  const resultNote = prompts.calls.notes.find((entry) => entry.title === "Setup complete");
  assert.ok(resultNote);
  assert.match(resultNote.message, /kairo status/);
  assert.match(resultNote.message, /State/);
  assert.deepEqual(prompts.calls.outro, ["Your local agent OS is ready."]);
});

test("renderSetupWizardResult dry-run snapshot recommends confirm command", () => {
  const prompts = createMockPrompts();
  renderSetupWizardResult({
    stateRoot: "/tmp/.harness",
    agents: ["cursor"],
    components: ["orchestrator"],
    configsCreated: [".cursor/AGENTS.md"],
    configsUpdated: [],
    backups: []
  }, { dryRun: true, prompts });

  const resultNote = prompts.calls.notes.find((entry) => entry.title === "Dry run complete");
  assert.ok(resultNote);
  assert.match(resultNote.message, /kairo setup --confirm/);
  assert.deepEqual(prompts.calls.outro, ["Nothing was written."]);
});

test("non-TTY setup keeps textual fallback without premium wizard branding", async () => {
  const homeDir = await createFakeHome({ withCursorConfig: true });
  const paths = harnessHomePaths(homeDir);

  const cli = runHarness(["setup", "--agents", "cursor"], homeDir);
  assert.notEqual(cli.status, 0, cli.stderr);
  assert.match(cli.stderr, /Non-interactive setup requires/);
  assert.doesNotMatch(cli.stdout, /Local Agent Operating System/);
  assert.equal(existsSync(paths.statePath), false);
});

test("setup --confirm --agents cursor bypasses wizard and applies", async () => {
  const homeDir = await createFakeHome({ withCursorConfig: true });
  const paths = harnessHomePaths(homeDir);

  const cli = runHarness(["setup", "--confirm", "--agents", "cursor"], homeDir);
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /Kairo Runtime preflight — setup/);
  assert.equal(existsSync(paths.statePath), true);
});

test("setup --dry-run --agents cursor writes nothing without wizard blocking", async () => {
  const homeDir = await createFakeHome({ withCursorConfig: true });
  const paths = harnessHomePaths(homeDir);

  const cli = runHarness(["setup", "--dry-run", "--agents", "cursor"], homeDir);
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /Dry run: nothing was written/);
  assert.equal(existsSync(paths.statePath), false);
});

// MA25b: a component link conflict is found before any confirmation is asked, and again right before the apply.

async function walkSignature(root) {
  const out = [];
  const walk = async (dir) => {
    for (const entry of (await readdir(dir)).sort()) {
      const path = join(dir, entry);
      const info = await lstat(path);
      if (info.isSymbolicLink()) out.push(`${path} -> ${await readlink(path)}`);
      else if (info.isDirectory()) { out.push(`${path}/`); await walk(path); } else out.push(`${path} ${createHash("sha256").update(await readFile(path)).digest("hex")}`);
    }
  };
  await walk(root);
  return out;
}

async function linkedHome() {
  const homeDir = await createFakeHome();
  const outside = await mkdtemp(join(tmpdir(), "harness-setup-wizard-outside-"));
  const mine = join(outside, "mine.md");
  await writeFile(mine, "mine\n");
  const link = join(homeDir, ".harness", "components", "orchestrator", "orchestrator.md");
  await mkdir(dirname(link), { recursive: true });
  await symlink(mine, link);
  return { homeDir, outside, mine, link };
}

function captureConsole() {
  const lines = [];
  const original = console.log;
  console.log = (...args) => lines.push(args.join(" "));
  return { lines, restore: () => { console.log = original; } };
}

test("wizard with a component link conflict asks no confirmation, writes nothing and ends in the failed conflict result", async () => {
  const { homeDir, outside, mine, link } = await linkedHome();
  const before = [...await walkSignature(homeDir), ...await walkSignature(outside)];
  const prompts = createMockPrompts();
  const captured = captureConsole();
  let outcome;
  try {
    outcome = await runHarnessSetup({
      ...baseOptions,
      homeDir,
      interactive: true,
      inkCapable: false,
      runSetupWizardImpl: async (args) => runSetupWizard({ ...args, prompts })
    });
  } finally { captured.restore(); }

  assert.equal(prompts.calls.confirms, 0, "the confirmation was never asked");
  assert.equal(outcome.cancelled, false);
  assert.equal(outcome.usedWizard, true);
  const failures = collectInstallFailures(outcome.result);
  assert.deepEqual(failures.map((failure) => failure.label), ["component files"]);
  assert.equal(blockedBeforeWrite(outcome.result), true);
  const text = captured.lines.join("\n");
  assert.ok(text.includes(`Component link conflict: component orchestrator: ${link} is a symbolic link`));
  assert.match(text, /remove or replace the link with a regular file or directory, then run kairo setup again/);
  assert.match(text, /Nothing will be written and no confirmation is asked: setup fails on this conflict\./);
  assert.equal(existsSync(harnessHomePaths(homeDir).statePath), false);
  assert.equal(await readFile(mine, "utf8"), "mine\n");
  assert.deepEqual([...await walkSignature(homeDir), ...await walkSignature(outside)], before);
});

test("wizard: a link created after the confirmation and before the apply gives the conflict outcome with nothing written", async () => {
  const homeDir = await createFakeHome();
  const outside = await mkdtemp(join(tmpdir(), "harness-setup-wizard-outside-"));
  const mine = join(outside, "mine.md");
  await writeFile(mine, "mine\n");
  const link = join(homeDir, ".harness", "components", "orchestrator", "orchestrator.md");
  const prompts = createMockPrompts({
    onConfirm: async () => {
      await mkdir(dirname(link), { recursive: true });
      await symlink(mine, link);
    }
  });
  const captured = captureConsole();
  let outcome;
  try {
    outcome = await runHarnessSetup({
      ...baseOptions,
      homeDir,
      interactive: true,
      inkCapable: false,
      runSetupWizardImpl: async (args) => runSetupWizard({ ...args, prompts })
    });
  } finally { captured.restore(); }

  assert.equal(prompts.calls.confirms, 1, "the confirmation was asked once, before the link existed");
  assert.deepEqual(collectInstallFailures(outcome.result).map((failure) => failure.label), ["component files"]);
  assert.equal(blockedBeforeWrite(outcome.result), true);
  assert.equal(outcome.result.integrations.components.conflicts[0].path, link);
  assert.equal(existsSync(harnessHomePaths(homeDir).statePath), false);
  assert.equal(await readFile(mine, "utf8"), "mine\n");
  assert.deepEqual(await walkSignature(homeDir), [
    join(homeDir, ".codex") + "/", join(homeDir, ".cursor") + "/", join(homeDir, ".harness") + "/",
    join(homeDir, ".harness", "components") + "/", join(homeDir, ".harness", "components", "orchestrator") + "/", `${link} -> ${mine}`
  ].sort());
});

test("wizard without a conflict asks its confirmation once and applies as before", async () => {
  const homeDir = await createFakeHome({ withCursorConfig: true });
  const prompts = createMockPrompts();
  const outcome = await runHarnessSetup({
    ...baseOptions,
    homeDir,
    interactive: true,
    inkCapable: false,
    runSetupWizardImpl: async (args) => runSetupWizard({ ...args, prompts })
  });
  assert.equal(prompts.calls.confirms, 1);
  assert.equal(outcome.cancelled, false);
  assert.deepEqual(collectInstallFailures(outcome.result), []);
  assert.ok(existsSync(harnessHomePaths(homeDir).statePath));
});

test("the readline plan prompt of runHarnessSetup is not asked when a component is linked", async () => {
  const { homeDir, mine } = await linkedHome();
  const questions = [];
  const createPrompt = () => {
    const prompt = async (question) => { questions.push(question); return ""; };
    prompt.close = async () => {};
    return prompt;
  };
  const captured = captureConsole();
  let outcome;
  try {
    outcome = await runHarnessSetup({ ...baseOptions, homeDir, interactive: true, inkCapable: true, createPrompt });
  } finally { captured.restore(); }
  assert.equal(questions.some((question) => /Apply this plan|Apply managed changes/.test(question)), false, questions.join("|"));
  assert.deepEqual(collectInstallFailures(outcome.result).map((failure) => failure.label), ["component files"]);
  assert.match(captured.lines.join("\n"), /Nothing will be written and no confirmation is asked/);
  assert.equal(existsSync(harnessHomePaths(homeDir).statePath), false);
  assert.equal(await readFile(mine, "utf8"), "mine\n");
});

// MA25b second correction: a skipped question is never consent. A detected conflict never reaches the apply.

test("wizard: a conflict detected and then removed before the setup reacts ends cancelled, with no confirmation and nothing written", async () => {
  const { homeDir, outside, mine, link } = await linkedHome();
  const prompts = createMockPrompts();
  const captured = captureConsole();
  let outcome;
  try {
    outcome = await runHarnessSetup({
      ...baseOptions,
      homeDir,
      interactive: true,
      inkCapable: false,
      runSetupWizardImpl: async (args) => {
        const wizard = await runSetupWizard({ ...args, prompts });
        await rm(link, { force: true }); // another process removes the link after the wizard saw it
        return wizard;
      }
    });
  } finally { captured.restore(); }
  assert.equal(prompts.calls.confirms, 0, "no confirmation was asked");
  assert.equal(outcome.cancelled, true, "a skipped question is never consent: nothing is applied");
  assert.equal(existsSync(harnessHomePaths(homeDir).statePath), false);
  assert.equal(await readFile(mine, "utf8"), "mine\n");
  assert.equal(existsSync(join(homeDir, ".harness", "components", "sdd-core")), false, "no component was written");
  assert.deepEqual(await walkSignature(outside), [`${join(outside, "mine.md")} ${createHash("sha256").update("mine\n").digest("hex")}`]);
});
