import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync } from "node:fs";
import { readFile, stat, writeFile, mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { installGlobalHarness } from "../src/global/global-installer.js";
import { harnessHomePaths } from "../src/global/paths.js";
import { runHarnessUpgrade } from "../src/global/upgrade.js";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const harnessBin = join(packageRoot, "bin/harness.js");

const baseOptions = {
  packageRoot,
  packageName: "@kal-elsam/kairo-runtime",
  cliVersion: "0.14.0"
};

async function createFakeHome({ withCursorConfig = false } = {}) {
  const homeDir = await mkdtemp(join(tmpdir(), "harness-upgrade-home-"));
  await mkdir(join(homeDir, ".cursor"), { recursive: true });
  await mkdir(join(homeDir, ".codex"), { recursive: true });

  if (withCursorConfig) {
    await writeFile(join(homeDir, ".cursor", "AGENTS.md"), "# user\n");
  }

  return homeDir;
}

async function mtime(path) {
  return (await stat(path)).mtimeMs;
}

test("upgrade --dry-run does not write managed state or configs", async () => {
  const homeDir = await createFakeHome({ withCursorConfig: true });
  const paths = harnessHomePaths(homeDir);

  await installGlobalHarness({
    ...baseOptions,
    homeDir
  });

  const stateBefore = await readFile(paths.statePath, "utf8");
  const cursorBefore = await readFile(join(homeDir, ".cursor", "AGENTS.md"), "utf8");
  const stateMtimeBefore = await mtime(paths.statePath);
  const cursorMtimeBefore = await mtime(join(homeDir, ".cursor", "AGENTS.md"));

  const outcome = await runHarnessUpgrade({
    ...baseOptions,
    homeDir,
    dryRun: true,
    fetchVersion: async () => "9.9.9"
  });

  assert.equal(outcome.dryRun, true);
  assert.equal(outcome.wrote, false);
  assert.equal(outcome.latestVersion, "9.9.9");
  assert.equal(await readFile(paths.statePath, "utf8"), stateBefore);
  assert.equal(await readFile(join(homeDir, ".cursor", "AGENTS.md"), "utf8"), cursorBefore);
  assert.equal(await mtime(paths.statePath), stateMtimeBefore);
  assert.equal(await mtime(join(homeDir, ".cursor", "AGENTS.md")), cursorMtimeBefore);
});

test("upgrade without --yes defaults to dry-run preview", async () => {
  const homeDir = await createFakeHome({ withCursorConfig: true });

  await installGlobalHarness({
    ...baseOptions,
    homeDir
  });

  const outcome = await runHarnessUpgrade({
    ...baseOptions,
    homeDir,
    fetchVersion: async () => "9.9.9"
  });

  assert.equal(outcome.dryRun, true);
  assert.equal(outcome.wrote, false);
});

test("upgrade --yes applies only with explicit flag", async () => {
  const homeDir = await createFakeHome({ withCursorConfig: true });
  const paths = harnessHomePaths(homeDir);

  await installGlobalHarness({
    ...baseOptions,
    homeDir
  });

  assert.ok(existsSync(paths.root));

  const outcome = await runHarnessUpgrade({
    ...baseOptions,
    homeDir,
    yes: true,
    fetchVersion: async () => "9.9.9"
  });

  assert.equal(outcome.dryRun, false);
  assert.equal(outcome.wrote, true);
  assert.ok(existsSync(paths.root));
});

test("upgrade rejects --dry-run and --yes together", async () => {
  const homeDir = await createFakeHome({ withCursorConfig: true });

  await installGlobalHarness({
    ...baseOptions,
    homeDir
  });

  await assert.rejects(
    () => runHarnessUpgrade({
      ...baseOptions,
      homeDir,
      dryRun: true,
      yes: true,
      fetchVersion: async () => "9.9.9"
    }),
    /either --dry-run or --yes/
  );
});

test("kairo upgrade --dry-run CLI prints latest command and writes nothing", () => {
  const homeDir = mkdtempSync(join(tmpdir(), "harness-upgrade-cli-"));
  mkdirSync(join(homeDir, ".cursor"), { recursive: true });
  mkdirSync(join(homeDir, ".codex"), { recursive: true });

  const result = spawnSync(process.execPath, [harnessBin, "upgrade", "--dry-run"], {
    encoding: "utf8",
    env: {
      ...process.env,
      HARNESS_HOME: homeDir,
      HARNESS_TEST_LATEST_VERSION: "9.9.9"
    }
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Published latest: 9\.9\.9/);
  assert.match(result.stdout, /npx @kal-elsam\/kairo-runtime@latest setup --dry-run/);
  assert.match(result.stdout, /Dry run: nothing was written/);
  assert.equal(existsSync(join(homeDir, ".harness")), false);
});

const KIT_LINE = "Setup also installs the Claude Code kit (agents and command), which upgrade and sync do not install.";

async function previewCommands({ cliVersion, latest }) {
  const homeDir = await createFakeHome();
  const outcome = await runHarnessUpgrade({
    ...baseOptions,
    cliVersion,
    homeDir,
    dryRun: true,
    fetchVersion: async () => latest
  });
  return outcome;
}

test("upgrade pins the running prerelease when the registry latest is older", async () => {
  const outcome = await previewCommands({ cliVersion: "0.37.0-beta.1", latest: "0.36.0" });
  assert.equal(outcome.latestCommand, "npx @kal-elsam/kairo-runtime@0.37.0-beta.1 setup --yes");
  assert.equal(outcome.previewCommand, "npx @kal-elsam/kairo-runtime@0.37.0-beta.1 setup --dry-run");
  assert.doesNotMatch(`${outcome.latestCommand} ${outcome.previewCommand}`, /@latest/);
});

test("upgrade pins the running prerelease when the registry latest is unknown", async () => {
  const outcome = await previewCommands({ cliVersion: "0.37.0-beta.1", latest: null });
  assert.equal(outcome.latestCommand, "npx @kal-elsam/kairo-runtime@0.37.0-beta.1 setup --yes");
  assert.equal(outcome.previewCommand, "npx @kal-elsam/kairo-runtime@0.37.0-beta.1 setup --dry-run");
});

test("kairo upgrade --dry-run CLI prints this-version labels and the kit line when pinned", () => {
  const homeDir = mkdtempSync(join(tmpdir(), "harness-upgrade-cli-pinned-"));
  mkdirSync(join(homeDir, ".cursor"), { recursive: true });
  mkdirSync(join(homeDir, ".codex"), { recursive: true });
  const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));

  const result = spawnSync(process.execPath, [harnessBin, "upgrade", "--dry-run"], {
    encoding: "utf8",
    env: { ...process.env, HARNESS_HOME: homeDir, HARNESS_TEST_LATEST_VERSION: "0.0.1" }
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`Run this version's setup preview: npx @kal-elsam/kairo-runtime@${manifest.version.replace(/\./g, "\\.")} setup --dry-run`));
  assert.match(result.stdout, /Apply with this version:/);
  assert.doesNotMatch(result.stdout, /latest package|@latest/);
  assert.equal(result.stdout.split(KIT_LINE).length - 1, 1);
});

test("upgrade keeps @latest when the registry latest is newer than the running version", async () => {
  const outcome = await previewCommands({ cliVersion: "0.36.0", latest: "0.37.0" });
  assert.equal(outcome.latestCommand, "npx @kal-elsam/kairo-runtime@latest setup --yes");
  assert.equal(outcome.previewCommand, "npx @kal-elsam/kairo-runtime@latest setup --dry-run");
});

test("upgrade keeps @latest for a stable running version when the registry latest is unknown", async () => {
  const outcome = await previewCommands({ cliVersion: "0.36.0", latest: null });
  assert.equal(outcome.latestCommand, "npx @kal-elsam/kairo-runtime@latest setup --yes");
  assert.equal(outcome.previewCommand, "npx @kal-elsam/kairo-runtime@latest setup --dry-run");
});

test("upgrade keeps @latest when a stable release is newer than the running prerelease", async () => {
  const outcome = await previewCommands({ cliVersion: "0.37.0-beta.1", latest: "0.37.0" });
  assert.equal(outcome.latestCommand, "npx @kal-elsam/kairo-runtime@latest setup --yes");
  assert.equal(outcome.previewCommand, "npx @kal-elsam/kairo-runtime@latest setup --dry-run");
});

test("kairo upgrade --dry-run CLI keeps the latest labels and adds the kit line when unpinned", () => {
  const homeDir = mkdtempSync(join(tmpdir(), "harness-upgrade-cli-unpinned-"));
  mkdirSync(join(homeDir, ".cursor"), { recursive: true });
  mkdirSync(join(homeDir, ".codex"), { recursive: true });

  const result = spawnSync(process.execPath, [harnessBin, "upgrade", "--dry-run"], {
    encoding: "utf8",
    env: { ...process.env, HARNESS_HOME: homeDir, HARNESS_TEST_LATEST_VERSION: "9.9.9" }
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Run latest package preview: npx @kal-elsam\/kairo-runtime@latest setup --dry-run/);
  assert.match(result.stdout, /Apply with latest package:  npx @kal-elsam\/kairo-runtime@latest setup --yes/);
  assert.equal(result.stdout.split(KIT_LINE).length - 1, 1);
});

test("upgrade pins a stable running version that is ahead of the registry latest", async () => {
  const outcome = await previewCommands({ cliVersion: "0.38.0", latest: "0.37.0" });
  assert.equal(outcome.latestCommand, "npx @kal-elsam/kairo-runtime@0.38.0 setup --yes");
  assert.equal(outcome.previewCommand, "npx @kal-elsam/kairo-runtime@0.38.0 setup --dry-run");
});

async function applyUpgradeCli(latest) {
  const homeDir = await createFakeHome();
  const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
  await installGlobalHarness({ ...baseOptions, cliVersion: manifest.version, homeDir });
  const result = spawnSync(process.execPath, [harnessBin, "upgrade", "--yes"], {
    encoding: "utf8",
    env: { ...process.env, HARNESS_HOME: homeDir, HARNESS_TEST_LATEST_VERSION: latest }
  });
  assert.equal(result.status, 0, result.stderr);
  return { stdout: result.stdout, version: manifest.version };
}

test("kairo upgrade --yes prints the this-version label and the pinned command when the registry latest is older", async () => {
  const { stdout, version } = await applyUpgradeCli("0.0.1");
  assert.match(stdout, new RegExp(`To converge with this version, run: npx @kal-elsam/kairo-runtime@${version.replace(/\./g, "\\.")} setup --yes`));
  assert.doesNotMatch(stdout, /npm latest|@latest/);
  assert.equal(stdout.split(KIT_LINE).length - 1, 1);
});

test("kairo upgrade --yes keeps the npm latest label when the registry latest is newer", async () => {
  const { stdout } = await applyUpgradeCli("9.9.9");
  assert.match(stdout, /To converge with npm latest, run: npx @kal-elsam\/kairo-runtime@latest setup --yes/);
  assert.equal(stdout.split(KIT_LINE).length - 1, 1);
});
