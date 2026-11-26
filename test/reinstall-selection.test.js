import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { installGlobalHarness } from "../src/global/global-installer.js";
import { DEFAULT_COMPONENT_IDS } from "../src/global/component-registry.js";
import { harnessHomePaths } from "../src/global/paths.js";
import { readGlobalState } from "../src/global/state.js";
import { runHarnessSetup } from "../src/global/setup.js";
import { runSetupWizard } from "../src/global/clack/setup-wizard.js";
import { SDD_SKILL_IDS, resolveSddSkillPath } from "../src/global/integrations/sdd-destinations.js";
import { fakeRegistryEnv } from "./helpers/fake-registry.js";

// Finding 8: install and setup run without a component selection must keep the selection saved by an existing
// install; the catalog defaults apply only when there is no saved state. Everything runs through the real CLI against
// scratch homes under the OS temp dir.

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const harnessBin = join(packageRoot, "bin/harness.js");
const base = { packageRoot, packageName: "@kal-elsam/kairo-runtime", cliVersion: "0.5.0" };
const AGENTS = ["--agents", "cursor,codex"];
const scratch = [];

test.after(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

function newHome() {
  const homeDir = mkdtempSync(join(tmpdir(), "kairo-reinstall-"));
  scratch.push(homeDir);
  mkdirSync(join(homeDir, ".cursor"), { recursive: true });
  mkdirSync(join(homeDir, ".codex"), { recursive: true });
  return homeDir;
}

// The latest-version query of `upgrade` is answered by the fake registry (test/helpers/fake-registry.js), never the network.
function kairo(args, homeDir) {
  const run = spawnSync(process.execPath, [harnessBin, ...args], {
    cwd: packageRoot, encoding: "utf8", env: { ...process.env, HOME: homeDir, HARNESS_HOME: homeDir, ...fakeRegistryEnv() }
  });
  return { stdout: run.stdout, stderr: run.stderr, exitCode: run.status };
}

const install = (homeDir, ...flags) => kairo(["install", "--yes", ...flags], homeDir);
const setup = (homeDir, ...flags) => kairo(["setup", "--yes", "--no-preflight", ...AGENTS, ...flags], homeDir);
const stateOf = (homeDir) => readGlobalState(harnessHomePaths(homeDir).statePath);
const skillPath = (homeDir, id) => resolveSddSkillPath(id, "codex", homeDir);
const componentsLine = (out) => out.split("\n").find((line) => line.startsWith("Components: "));

/**
 * Hash of every file Kairo manages in the scratch home: component assets, backups, adapter configuration files and
 * skill folders. Excluded on purpose: state.json and history.jsonl (they carry timestamps and are compared by their
 * fields), and the files that the host tools probed by setup create in the scratch home on their own.
 */
function managedHash(homeDir) {
  const hash = createHash("sha256");
  const included = (rel) => rel.startsWith(".harness/components") || rel.startsWith(".harness/backups")
    || rel.endsWith("AGENTS.md") || (/(^|\/)skills\//.test(rel) && !/^(\.claude|\.pi|Library|\.local)\//.test(rel));
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(dir, entry.name);
      const rel = relative(homeDir, path).split("\\").join("/");
      if (entry.isDirectory()) {
        if (/^(Library|\.local|\.claude|\.pi)$/.test(rel)) continue;
        walk(path);
      } else if (included(rel)) {
        hash.update(`${rel}\n`);
        hash.update(readFileSync(path));
      }
    }
  };
  walk(homeDir);
  return hash.digest("hex");
}

async function fingerprint(homeDir) {
  const state = await stateOf(homeDir);
  return {
    hash: managedHash(homeDir),
    components: state.components.map((entry) => entry.id),
    coreFiles: Object.keys(state.coreFiles ?? {}).sort(),
    sddFiles: (state.sdd?.files ?? []).map((file) => file.path).sort(),
    sddSection: readFileSync(join(homeDir, ".codex", "AGENTS.md"), "utf8").includes("### SDD Core"),
    sddAssets: existsSync(join(homeDir, ".harness", "components", "sdd-core", "workflow.md")),
    skills: SDD_SKILL_IDS.map((id) => existsSync(skillPath(homeDir, id)))
  };
}

const withSdd = async () => {
  const homeDir = newHome();
  const first = install(homeDir, "--components", "orchestrator,sdd-core", ...AGENTS);
  assert.equal(first.exitCode, 0);
  return homeDir;
};

test("a: install with no selection over an install that selected orchestrator and sdd-core keeps both, files, state and blocks", async () => {
  const homeDir = await withSdd();
  const before = await fingerprint(homeDir);
  assert.deepEqual(before.components, ["orchestrator", "sdd-core"]);
  assert.equal(before.sddSection, true);
  assert.equal(before.sddAssets, true);
  assert.ok(before.coreFiles.some((path) => path.startsWith("components/sdd-core/")));
  assert.ok(before.sddFiles.length >= SDD_SKILL_IDS.length);
  assert.ok(before.skills.every(Boolean));

  const run = install(homeDir);

  assert.equal(run.exitCode, 0);
  assert.equal(componentsLine(run.stdout), "Components: orchestrator, sdd-core");
  assert.deepEqual(await fingerprint(homeDir), before);
});

test("a: the programmatic install with components undefined or null keeps the saved selection too", async () => {
  const homeDir = await withSdd();
  const before = await fingerprint(homeDir);

  for (const components of [undefined, null]) {
    const result = await installGlobalHarness({ ...base, homeDir, components });
    assert.deepEqual(result.components, ["orchestrator", "sdd-core"]);
    assert.deepEqual(await fingerprint(homeDir), before);
  }
});

test("b: the plain setup flow keeps both components, names them in the plan and the result, and leaves the install unchanged", async () => {
  const homeDir = await withSdd();
  const before = await fingerprint(homeDir);

  const run = setup(homeDir);

  assert.equal(run.exitCode, 0);
  assert.match(run.stdout, /^ {2}Components: orchestrator, sdd-core$/m);
  assert.equal(componentsLine(run.stdout), "Components: orchestrator, sdd-core");
  assert.doesNotMatch(run.stdout, /Default components: orchestrator$/m);
  assert.deepEqual(await fingerprint(homeDir), before);
});

test("b: the bootstrap setup (no --agents, no --components) keeps both components and their files", async () => {
  const homeDir = await withSdd();
  const { hash: _hashBefore, ...before } = await fingerprint(homeDir);

  const run = kairo(["setup", "--yes", "--no-preflight"], homeDir);

  assert.equal(run.exitCode, 0);
  assert.match(run.stdout, /^ {2}Components: orchestrator, sdd-core$/m);
  assert.equal(componentsLine(run.stdout), "Components: orchestrator, sdd-core");
  // The agent set of the bootstrap flow is detected again and is not part of this rule, so the whole-home hash is
  // not compared here; every component effect is.
  const { hash: _hashAfter, ...after } = await fingerprint(homeDir);
  assert.deepEqual(after, before);
});

test("b: the setup dry-run previews the saved selection and writes nothing", async () => {
  const homeDir = await withSdd();
  const before = await fingerprint(homeDir);
  const statePath = harnessHomePaths(homeDir).statePath;
  const historyPath = join(harnessHomePaths(homeDir).root, "history.jsonl");
  const stateText = readFileSync(statePath, "utf8");
  const historyText = existsSync(historyPath) ? readFileSync(historyPath, "utf8") : null;

  const run = kairo(["setup", "--dry-run", ...AGENTS], homeDir);

  assert.equal(run.exitCode, 0);
  assert.match(run.stdout, /^ {2}Components: orchestrator, sdd-core$/m);
  assert.equal(componentsLine(run.stdout), "Components: orchestrator, sdd-core");
  assert.match(run.stdout, /Dry run: nothing was written\./);
  assert.deepEqual(await fingerprint(homeDir), before);
  assert.equal(readFileSync(statePath, "utf8"), stateText);
  assert.equal(existsSync(historyPath) ? readFileSync(historyPath, "utf8") : null, historyText);
});

test("b: the install dry-run previews the saved selection and writes nothing", async () => {
  const homeDir = await withSdd();
  const before = await fingerprint(homeDir);
  const stateText = readFileSync(harnessHomePaths(homeDir).statePath, "utf8");

  const run = kairo(["install", "--dry-run"], homeDir);

  assert.equal(run.exitCode, 0);
  assert.equal(componentsLine(run.stdout), "Components: orchestrator, sdd-core");
  assert.deepEqual(await fingerprint(homeDir), before);
  assert.equal(readFileSync(harnessHomePaths(homeDir).statePath, "utf8"), stateText);
});

test("c: install and setup with no selection over an install where components retire sdd-core ran keep SDD retired everywhere", async () => {
  for (const reinstall of [(homeDir) => install(homeDir), (homeDir) => setup(homeDir)]) {
    const homeDir = await withSdd();
    const retire = kairo(["components", "retire", "sdd-core", "--yes"], homeDir);
    assert.equal(retire.exitCode, 0);
    const retired = await fingerprint(homeDir);
    assert.deepEqual(retired.components, ["orchestrator"]);
    assert.equal(retired.sddSection, false);

    const run = reinstall(homeDir);

    assert.equal(run.exitCode, 0);
    assert.equal(componentsLine(run.stdout), "Components: orchestrator");
    const after = await fingerprint(homeDir);
    assert.deepEqual(after, retired);
    assert.equal(after.sddAssets, false);
    assert.ok(after.skills.every((present) => present === false));
    assert.ok(!after.coreFiles.some((path) => path.startsWith("components/sdd-core/")));
  }
});

test("d: install and setup with no selection over a default install (orchestrator only) change nothing and add no SDD", async () => {
  const homeDir = newHome();
  assert.equal(install(homeDir, ...AGENTS).exitCode, 0);
  const before = await fingerprint(homeDir);
  assert.deepEqual(before.components, ["orchestrator"]);

  for (const run of [install(homeDir), setup(homeDir)]) {
    assert.equal(run.exitCode, 0);
    assert.equal(componentsLine(run.stdout), "Components: orchestrator");
    assert.deepEqual(await fingerprint(homeDir), before);
  }
});

test("e: install and setup with no selection over an install that selected graphify-context keep that component and add no SDD", async () => {
  const homeDir = newHome();
  assert.equal(install(homeDir, "--components", "orchestrator,graphify-context", ...AGENTS).exitCode, 0);
  const before = await fingerprint(homeDir);
  assert.deepEqual(before.components, ["orchestrator", "graphify-context"]);
  assert.ok(before.coreFiles.includes("components/graphify-context/context-graph.md"));

  for (const run of [install(homeDir), setup(homeDir)]) {
    assert.equal(run.exitCode, 0);
    assert.equal(componentsLine(run.stdout), "Components: orchestrator, graphify-context");
    assert.deepEqual(await fingerprint(homeDir), before);
  }
  assert.equal(before.sddSection, false);
});

test("f: an explicit --components orchestrator over an install with sdd-core is honored: the saved selection drops to orchestrator and the SDD Core section is removed", async () => {
  const homeDir = await withSdd();

  const run = install(homeDir, "--components", "orchestrator");

  assert.equal(run.exitCode, 0);
  assert.equal(componentsLine(run.stdout), "Components: orchestrator");
  const after = await fingerprint(homeDir);
  assert.deepEqual(after.components, ["orchestrator"]);
  assert.equal(after.sddSection, false);
  assert.ok(!after.coreFiles.some((path) => path.startsWith("components/sdd-core/")));
});

test("f: an explicit --components list over an install with another saved selection replaces it exactly, through setup as well", async () => {
  const homeDir = newHome();
  assert.equal(install(homeDir, "--components", "orchestrator,graphify-context", ...AGENTS).exitCode, 0);

  const run = setup(homeDir, "--components", "orchestrator,sdd-core");

  assert.equal(run.exitCode, 0);
  assert.deepEqual((await fingerprint(homeDir)).components, ["orchestrator", "sdd-core"]);
});

// g: an explicit selection of sdd-core over a retired install brings it back. Already proven, through
// syncGlobalHarness and installGlobalHarness, by "reversal: an explicit selection of sdd-core after retire brings the
// section and skills back" in test/components-retire.test.js; not duplicated here.

// h: a new install with no saved state installs orchestrator only. Already pinned for the programmatic entry point by
// test/component-registry.test.js (resolveTargetComponents defaults); the CLI entry point is pinned below.
test("h: a new install and a new setup with no saved state install orchestrator only", async () => {
  for (const run of [(homeDir) => install(homeDir, ...AGENTS), (homeDir) => setup(homeDir)]) {
    const homeDir = newHome();
    const result = run(homeDir);
    assert.equal(result.exitCode, 0);
    assert.equal(componentsLine(result.stdout), "Components: orchestrator");
    const after = await fingerprint(homeDir);
    assert.deepEqual(after.components, ["orchestrator"]);
    assert.equal(after.sddSection, false);
    assert.equal(after.sddAssets, false);
  }
});

test("--no-default-components on a new install still installs no component, and a plain reinstall then keeps that empty selection", async () => {
  const homeDir = newHome();
  const first = install(homeDir, "--no-default-components", ...AGENTS);
  assert.equal(first.exitCode, 0);
  assert.deepEqual((await fingerprint(homeDir)).components, []);
  const before = await fingerprint(homeDir);

  const run = install(homeDir);

  assert.equal(run.exitCode, 0);
  assert.deepEqual(await fingerprint(homeDir), before);
});

test("an unreadable state file counts as no saved state: the defaults apply", async () => {
  const homeDir = newHome();
  mkdirSync(harnessHomePaths(homeDir).root, { recursive: true });
  writeFileSync(harnessHomePaths(homeDir).statePath, "{ not json");

  const run = install(homeDir, ...AGENTS);

  assert.equal(run.exitCode, 0);
  assert.equal(componentsLine(run.stdout), "Components: orchestrator");
});

test("a policy file that declares no components does not turn the defaults into an explicit selection for setup", async () => {
  const homeDir = await withSdd();
  writeFileSync(join(harnessHomePaths(homeDir).root, "policy.json"), `${JSON.stringify({ applyMode: "confirm" })}\n`);
  const before = await fingerprint(homeDir);

  const run = setup(homeDir);

  assert.equal(run.exitCode, 0);
  assert.equal(componentsLine(run.stdout), "Components: orchestrator, sdd-core");
  assert.deepEqual(await fingerprint(homeDir), before);
});

test("a policy file that declares components is an explicit selection for setup", async () => {
  const homeDir = await withSdd();
  writeFileSync(join(harnessHomePaths(homeDir).root, "policy.json"), `${JSON.stringify({ components: ["orchestrator"] })}\n`);

  const run = setup(homeDir);

  assert.equal(run.exitCode, 0);
  assert.equal(componentsLine(run.stdout), "Components: orchestrator");
});

test("previous behavior: sync and upgrade of an existing install keep its selection", async () => {
  const homeDir = await withSdd();
  const before = await fingerprint(homeDir);

  const sync = kairo(["sync", "--yes"], homeDir);
  assert.equal(sync.exitCode, 0);
  assert.deepEqual((await fingerprint(homeDir)).components, before.components);
  assert.deepEqual(await fingerprint(homeDir), before);

  const upgrade = kairo(["upgrade", "--yes"], homeDir);
  assert.equal(upgrade.exitCode, 0);
  assert.deepEqual(await fingerprint(homeDir), before);
});

// R1.4, guided wizard: its checklist starts from the saved selection of an existing install and from the catalog
// defaults on a new one. The prompt stub confirms every checklist as shown (or applies `edit` to the component one).
function wizardPrompts({ edit = (values) => values } = {}) {
  const seen = { componentInitialValues: null };
  const CANCEL = "__cancel__";
  return {
    seen,
    intro() {}, outro() {}, cancel() {},
    log: { info() {}, error() {} },
    note() {},
    isCancel: (value) => value === CANCEL,
    async multiselect(opts) {
      if (opts.message.includes("manage")) return opts.initialValues;
      seen.componentInitialValues = [...opts.initialValues];
      return edit([...opts.initialValues]);
    },
    async confirm() { return true; }
  };
}

const runWizard = (homeDir, prompts) => runHarnessSetup({
  ...base, homeDir, interactive: true, inkCapable: false,
  runSetupWizardImpl: (args) => runSetupWizard({ ...args, prompts })
});

test("wizard: confirming the checklist as shown over an install that selected sdd-core keeps sdd-core, section, assets and skills", async () => {
  const homeDir = await withSdd();
  const before = await fingerprint(homeDir);
  const prompts = wizardPrompts();

  const outcome = await runWizard(homeDir, prompts);

  assert.equal(outcome.cancelled, false);
  assert.deepEqual(prompts.seen.componentInitialValues.slice().sort(), ["orchestrator", "sdd-core"]);
  assert.deepEqual(await fingerprint(homeDir), before);
});

test("wizard: confirming the checklist as shown over an install where sdd-core was retired keeps it absent", async () => {
  const homeDir = await withSdd();
  assert.equal(kairo(["components", "retire", "sdd-core", "--yes"], homeDir).exitCode, 0);
  const before = await fingerprint(homeDir);
  assert.equal(before.sddSection, false);
  const prompts = wizardPrompts();

  const outcome = await runWizard(homeDir, prompts);

  assert.equal(outcome.cancelled, false);
  assert.deepEqual(prompts.seen.componentInitialValues, ["orchestrator"]);
  assert.deepEqual(await fingerprint(homeDir), before);
});

test("wizard: on a new home the checklist starts from the catalog defaults", async () => {
  const homeDir = newHome();
  const prompts = wizardPrompts();

  const outcome = await runWizard(homeDir, prompts);

  assert.equal(outcome.cancelled, false);
  assert.deepEqual(prompts.seen.componentInitialValues, [...DEFAULT_COMPONENT_IDS]);
  assert.deepEqual((await stateOf(homeDir)).components.map((entry) => entry.id), DEFAULT_COMPONENT_IDS);
});

test("wizard: unticking a component over an existing install is an explicit selection and is honored", async () => {
  const homeDir = await withSdd();
  const prompts = wizardPrompts({ edit: (values) => values.filter((id) => id !== "sdd-core") });

  const outcome = await runWizard(homeDir, prompts);

  assert.equal(outcome.cancelled, false);
  const after = await fingerprint(homeDir);
  assert.deepEqual(after.components, ["orchestrator"]);
  assert.equal(after.sddSection, false);
});

// The saved selection is read only when a run has no explicit selection. A state whose `components` value is not a
// list of entries is no saved selection: the catalog defaults apply, as they did before the saved selection existed.
const setComponents = (homeDir, value) => {
  const path = harnessHomePaths(homeDir).statePath;
  const state = JSON.parse(readFileSync(path, "utf8"));
  state.components = value;
  writeFileSync(path, JSON.stringify(state, null, 2));
  return path;
};

test("an explicit selection over a state whose components are not entries installs the requested selection", async () => {
  const homeDir = newHome();
  assert.equal(install(homeDir, "--components", "orchestrator,sdd-core", ...AGENTS).exitCode, 0);
  setComponents(homeDir, [{ name: "orchestrator" }]);

  const run = install(homeDir, "--components", "orchestrator", ...AGENTS);

  assert.equal(run.exitCode, 0, run.stderr);
  assert.equal(componentsLine(run.stdout), "Components: orchestrator");
  assert.deepEqual((await stateOf(homeDir)).components.map((entry) => entry.id), ["orchestrator"]);
});

test("a plain install over a state whose components are not entries applies the defaults, as before the saved selection", async () => {
  const homeDir = newHome();
  assert.equal(install(homeDir, "--components", "orchestrator,sdd-core", ...AGENTS).exitCode, 0);
  setComponents(homeDir, ["orchestrator"]);

  const run = install(homeDir, ...AGENTS);

  assert.equal(run.exitCode, 0, run.stderr);
  assert.equal(componentsLine(run.stdout), "Components: orchestrator");
  assert.deepEqual((await stateOf(homeDir)).components.map((entry) => entry.id), ["orchestrator"]);
});

test("a state whose components are an object fails the same way with or without a selection and is left untouched", () => {
  for (const flags of [["--components", "orchestrator"], []]) {
    const homeDir = newHome();
    assert.equal(install(homeDir, "--components", "orchestrator,sdd-core", ...AGENTS).exitCode, 0);
    const path = setComponents(homeDir, { orchestrator: true });
    const before = readFileSync(path, "utf8");

    const run = install(homeDir, ...flags, ...AGENTS);

    assert.notEqual(run.exitCode, 0, JSON.stringify(flags));
    assert.equal(readFileSync(path, "utf8"), before, JSON.stringify(flags));
  }
});
