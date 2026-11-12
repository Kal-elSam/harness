import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, lstatSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { installGlobalHarness, syncGlobalHarness, updateGlobalHarness } from "../src/global/global-installer.js";
import { runHarnessSync } from "../src/global/sync.js";
import { harnessHomePaths } from "../src/global/paths.js";
import { readGlobalState, writeGlobalState } from "../src/global/state.js";
import { readHistoryEvents } from "../src/global/history.js";
import { recordSddAdoptions } from "../src/global/integrations/sdd-state.js";
import { SDD_SKILL_IDS, resolveSddSkillPath } from "../src/global/integrations/sdd-destinations.js";
import { SECTION_END, SECTION_START } from "../src/global/managed-section.js";
import { retireComponent, runComponentsRetire } from "../src/global/component-retire.js";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const harnessBin = join(packageRoot, "bin/harness.js");
const base = { packageRoot, packageName: "@kal-elsam/kairo-runtime", cliVersion: "0.5.0" };
const scratch = [];

test.after(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

function newHome(prefix = "kairo-retire-") {
  const homeDir = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(homeDir);
  mkdirSync(join(homeDir, ".cursor"), { recursive: true });
  mkdirSync(join(homeDir, ".codex"), { recursive: true });
  return homeDir;
}

/** Install with orchestrator + sdd-core, with user text around the managed block of each config file. */
async function installedHome() {
  const homeDir = newHome();
  writeFileSync(join(homeDir, ".codex", "AGENTS.md"), "# my codex notes\n");
  await installGlobalHarness({ components: ["orchestrator", "sdd-core"], ...base, homeDir });
  const state = await readGlobalState(harnessHomePaths(homeDir).statePath);
  for (const adapter of state.adapters) {
    const path = join(homeDir, adapter.configFile);
    if (existsSync(path)) writeFileSync(path, `${readFileSync(path, "utf8")}\nuser tail for ${adapter.id}\n`);
  }
  return homeDir;
}

function homeHash(homeDir, { skip = [] } = {}) {
  const hash = createHash("sha256");
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(dir, entry.name);
      const rel = relative(homeDir, path);
      if (skip.includes(rel)) continue;
      hash.update(`${entry.isDirectory() ? "d" : "f"}:${rel}\n`);
      if (entry.isDirectory()) walk(path);
      else hash.update(readFileSync(path));
    }
  };
  walk(homeDir);
  return hash.digest("hex");
}

function blockOf(text) {
  const start = text.indexOf(SECTION_START);
  const end = text.indexOf(SECTION_END) + SECTION_END.length;
  return { before: text.slice(0, start), block: text.slice(start, end), after: text.slice(end) };
}

const skillPath = (homeDir, id) => resolveSddSkillPath(id, "codex", homeDir);
const stateOf = (homeDir) => readGlobalState(harnessHomePaths(homeDir).statePath);

async function cli(options, { homeDir }) {
  const previousHome = process.env.HARNESS_HOME;
  const previousExit = process.exitCode;
  const lines = [];
  const log = console.log;
  process.env.HARNESS_HOME = homeDir;
  process.exitCode = undefined;
  console.log = (...args) => lines.push(args.join(" "));
  try {
    await runComponentsRetire({ componentId: "sdd-core", interactive: false, packageRoot, cliVersion: "0.5.0", ...options });
    return { out: lines.join("\n"), exitCode: process.exitCode ?? 0 };
  } finally {
    console.log = log;
    process.exitCode = previousExit;
    if (previousHome === undefined) delete process.env.HARNESS_HOME;
    else process.env.HARNESS_HOME = previousHome;
  }
}

test("migration: retire removes only the sdd-core section, owned skills and assets, with backups and one history event", async () => {
  const homeDir = await installedHome();
  const oracleHome = newHome("kairo-retire-oracle-");
  await installGlobalHarness({ components: ["orchestrator"], ...base, homeDir: oracleHome });
  const before = await stateOf(homeDir);
  assert.deepEqual(before.components.map((c) => c.id), ["orchestrator", "sdd-core"]);
  const configs = before.adapters.map((a) => a.configFile).filter((file) => existsSync(join(homeDir, file)));
  assert.ok(configs.length >= 2);
  const beforeText = Object.fromEntries(configs.map((file) => [file, readFileSync(join(homeDir, file), "utf8")]));
  assert.ok(Object.values(beforeText).every((text) => text.includes("### SDD Core")));
  const assetRel = ".harness/components/sdd-core/workflow.md";
  const originals = {
    ...Object.fromEntries(configs.map((file) => [file, readFileSync(join(homeDir, file))])),
    [relative(homeDir, skillPath(homeDir, "sdd-init"))]: readFileSync(skillPath(homeDir, "sdd-init")),
    [assetRel]: readFileSync(join(homeDir, assetRel))
  };

  const result = await retireComponent({ componentId: "sdd-core", homeDir, yes: true, ...base, interactive: false });

  assert.equal(result.ok, true);
  assert.equal(result.status, "applied");
  assert.equal(result.component, "sdd-core");
  assert.deepEqual(result.failures, []);
  const state = await stateOf(homeDir);
  assert.deepEqual(state.components.map((c) => c.id), ["orchestrator"]);
  assert.equal(state.sdd.files.length, 0);
  assert.equal(Object.keys(state.coreFiles).some((key) => key.startsWith("components/sdd-core/")), false);
  assert.ok(Object.keys(state.coreFiles).some((key) => key.startsWith("components/orchestrator/")));
  for (const file of configs) {
    const oracle = blockOf(readFileSync(join(oracleHome, file), "utf8")).block.replaceAll(oracleHome, homeDir);
    const was = blockOf(beforeText[file]);
    const now = blockOf(readFileSync(join(homeDir, file), "utf8"));
    assert.equal(now.before, was.before);
    assert.equal(now.after, was.after);
    assert.equal(now.block, oracle);
    assert.equal(now.block.includes("### SDD Core"), false);
    assert.ok(now.block.includes("### Orchestrator"));
  }
  assert.ok(readFileSync(join(homeDir, ".codex", "AGENTS.md"), "utf8").startsWith("# my codex notes\n"));
  for (const id of SDD_SKILL_IDS) {
    assert.equal(existsSync(skillPath(homeDir, id)), false);
    assert.equal(existsSync(dirname(skillPath(homeDir, id))), false);
  }
  assert.equal(existsSync(join(homeDir, ".harness", "components", "sdd-core")), false);
  assert.ok(existsSync(join(homeDir, ".harness", "components", "orchestrator")));
  assert.ok(result.backups.length >= configs.length + SDD_SKILL_IDS.length * 2);
  for (const backup of result.backups) assert.ok(existsSync(backup), backup);
  for (const [rel, bytes] of Object.entries(originals)) {
    const backup = result.backups.find((entry) => entry.endsWith(`/${rel.split("/").join("__")}`));
    assert.ok(backup, `no backup for ${rel}`);
    assert.deepEqual(readFileSync(backup), bytes, `backup of ${rel} differs from the original`);
  }
  const events = (await readHistoryEvents(homeDir, { command: "components retire" })).events;
  assert.equal(events.length, 1);
  assert.equal(events[0].action, "applied");
  assert.equal(events[0].wrote, true);
  assert.deepEqual(events[0].backupsCreated, result.backups);
});

test("dry-run: the plan names the component, blocks and files and the home is byte-identical", async () => {
  const homeDir = await installedHome();
  const hashBefore = homeHash(homeDir);

  const result = await retireComponent({ componentId: "sdd-core", homeDir, dryRun: true, ...base, interactive: false });
  assert.equal(result.status, "planned");
  assert.equal(result.ok, true);
  assert.equal(result.plan.component.id, "sdd-core");
  assert.equal(result.plan.component.action, "remove");
  assert.ok(result.plan.blocks.length >= 2);
  assert.ok(result.plan.blocks.every((entry) => entry.action === "rewrite" && entry.path && entry.reason));
  assert.equal(result.plan.files.length, SDD_SKILL_IDS.length * 2);
  assert.ok(result.plan.files.every((entry) => entry.action === "delete" && !entry.path.startsWith("/")));
  assert.ok(result.plan.assets.length > 0);
  assert.ok(result.plan.assets.every((entry) => entry.action === "delete" && entry.path.startsWith(".harness/components/sdd-core/")));
  assert.deepEqual(result.backups, []);
  assert.equal(homeHash(homeDir), hashBefore);

  const text = await cli({ dryRun: true }, { homeDir });
  assert.equal(text.exitCode, 0);
  assert.match(text.out, /components retire sdd-core/);
  assert.match(text.out, /Dry-run only/);
  assert.match(text.out, /delete\s+\.agents\/skills\/sdd-init\/SKILL\.md/);
  assert.equal(homeHash(homeDir), hashBefore);

  const json = await cli({ dryRun: true, json: true }, { homeDir });
  const parsed = JSON.parse(json.out);
  assert.deepEqual(Object.keys(parsed).sort(), ["backups", "component", "failures", "ok", "plan", "status"]);
  assert.equal(parsed.status, "planned");
  assert.deepEqual(Object.keys(parsed.plan).sort(), ["assets", "blocks", "component", "files"]);
  assert.equal(homeHash(homeDir), hashBefore);
});

// The second half of this rule (a sync of an install that keeps sdd-core and is not retired keeps it) is already
// proven by "identical sync noops and preserves sdd persona; teaching not expanded" in
// test/sdd-lifecycle-consent.test.js.
test("opt-in: without --dry-run or --yes the command refuses and changes nothing", async () => {
  const homeDir = await installedHome();
  const hashBefore = homeHash(homeDir);

  await assert.rejects(
    retireComponent({ componentId: "sdd-core", homeDir, ...base, interactive: false }),
    /requires --yes/
  );
  await assert.rejects(
    retireComponent({ componentId: "sdd-core", homeDir, json: true, ...base, interactive: false }),
    /requires --yes/
  );
  await assert.rejects(cli({}, { homeDir }), /requires --yes/);
  assert.equal(homeHash(homeDir), hashBefore);

  const run = spawnSync(process.execPath, [harnessBin, "components", "retire", "sdd-core"], {
    cwd: packageRoot, encoding: "utf8", env: { ...process.env, HARNESS_HOME: homeDir }
  });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /requires --yes/);
  assert.equal(homeHash(homeDir), hashBefore);
});

test("ownership: modified, adopted, untracked and missing files are never deleted or recreated", async () => {
  const homeDir = await installedHome();
  const modified = skillPath(homeDir, "sdd-spec");
  writeFileSync(modified, "edited by the user\n");
  const untracked = join(dirname(skillPath(homeDir, "sdd-init")), "user-notes.md");
  writeFileSync(untracked, "my notes\n");
  const missing = skillPath(homeDir, "sdd-design");
  rmSync(missing);
  rmSync(join(dirname(missing), "references", "contract.md"));
  const adoptedPath = skillPath(homeDir, "sdd-tasks");
  writeFileSync(adoptedPath, "adopted bytes\n");
  const paths = harnessHomePaths(homeDir);
  let state = await readGlobalState(paths.statePath);
  const modifiedHash = state.sdd.files.find((file) => file.destinationPath === modified).hash;
  state = { ...state, sdd: { ...state.sdd, files: state.sdd.files.filter((file) => file.destinationPath !== adoptedPath) } };
  state = recordSddAdoptions(state, {
    adoptions: [{ destinationPath: adoptedPath, hash: createHash("sha256").update("adopted bytes\n").digest("hex"), skillId: "sdd-tasks", agentIds: ["codex", "cursor"] }]
  });
  await writeGlobalState(paths.statePath, state);

  const result = await retireComponent({ componentId: "sdd-core", homeDir, yes: true, ...base, interactive: false });

  assert.equal(result.status, "applied");
  const actionOf = (id) => result.plan.files.find((entry) => entry.path.endsWith(`/${id}/SKILL.md`));
  assert.equal(actionOf("sdd-spec").action, "kept-modified");
  assert.equal(actionOf("sdd-design").action, "already-absent");
  assert.equal(actionOf("sdd-tasks").action, "kept-not-owned");
  assert.equal(actionOf("sdd-init").action, "delete");
  assert.equal(readFileSync(modified, "utf8"), "edited by the user\n");
  assert.equal(readFileSync(adoptedPath, "utf8"), "adopted bytes\n");
  assert.equal(readFileSync(untracked, "utf8"), "my notes\n");
  assert.equal(existsSync(skillPath(homeDir, "sdd-init")), false);
  assert.equal(existsSync(missing), false);
  assert.ok(existsSync(dirname(missing)), "a directory the command did not empty is left alone");
  assert.equal(existsSync(skillPath(homeDir, "sdd-explore")), false);
  const after = await readGlobalState(paths.statePath);
  assert.deepEqual(after.sdd.files.map((file) => file.destinationPath), [modified]);
  assert.equal(after.sdd.files[0].hash, modifiedHash);
  assert.deepEqual(after.sdd.adopted, []);
});

test("idempotence: a second run is a noop, exits 0 and writes nothing", async () => {
  const homeDir = await installedHome();
  const first = await retireComponent({ componentId: "sdd-core", homeDir, yes: true, ...base, interactive: false });
  assert.equal(first.status, "applied");
  const hashAfterFirst = homeHash(homeDir);

  const second = await retireComponent({ componentId: "sdd-core", homeDir, yes: true, ...base, interactive: false });
  assert.equal(second.status, "noop");
  assert.equal(second.ok, true);
  assert.deepEqual(second.backups, []);
  assert.equal(homeHash(homeDir), hashAfterFirst);

  const viaCli = await cli({ yes: true }, { homeDir });
  assert.equal(viaCli.exitCode, 0);
  assert.match(viaCli.out, /Nothing to retire/);
  assert.equal(homeHash(homeDir), hashAfterFirst);
  const events = (await readHistoryEvents(homeDir, { command: "components retire" })).events;
  assert.equal(events.length, 1);
});

test("partial failure: the other resources are removed, the failure is listed and a rerun finishes", async () => {
  const homeDir = await installedHome();
  const stuck = skillPath(homeDir, "sdd-apply");
  const failing = async (path, hash, options) => {
    if (path === stuck) throw new Error("injected delete failure");
    const { deleteRegularFileIfHash } = await import("../src/global/integrations/sdd-fs-guard.js");
    return deleteRegularFileIfHash(path, hash, options);
  };

  const run = await cli({ yes: true, deleteFile: failing }, { homeDir });
  assert.equal(run.exitCode, 1);
  assert.match(run.out, /partial/i);
  assert.match(run.out, /\.agents\/skills\/sdd-apply\/SKILL\.md.*injected delete failure/);
  assert.ok(existsSync(stuck));
  for (const id of SDD_SKILL_IDS.filter((entry) => entry !== "sdd-apply")) assert.equal(existsSync(skillPath(homeDir, id)), false);
  assert.equal(existsSync(join(homeDir, ".harness", "components", "sdd-core", "workflow.md")), false);
  let state = await stateOf(homeDir);
  assert.deepEqual(state.components.map((c) => c.id), ["orchestrator"]);
  assert.deepEqual(state.sdd.files.map((file) => file.destinationPath), [stuck]);
  assert.equal(readFileSync(join(homeDir, ".codex", "AGENTS.md"), "utf8").includes("### SDD Core"), false);

  const json = await retireComponent({ componentId: "sdd-core", homeDir, yes: true, ...base, interactive: false, deleteFile: failing });
  assert.equal(json.status, "partial");
  assert.equal(json.ok, false);
  assert.equal(json.failures.length, 1);
  assert.equal(json.failures[0].path, ".agents/skills/sdd-apply/SKILL.md");
  assert.match(json.failures[0].error, /injected delete failure/);

  const finished = await cli({ yes: true }, { homeDir });
  assert.equal(finished.exitCode, 0);
  assert.equal(existsSync(stuck), false);
  state = await stateOf(homeDir);
  assert.deepEqual(state.sdd.files, []);
  const statuses = (await readHistoryEvents(homeDir, { command: "components retire" })).events.map((event) => event.action);
  assert.deepEqual(statuses, ["partial", "partial", "applied"]);
});

test("sync compatibility: after retire a sync with no selection changes nothing and creates no skill", async () => {
  const homeDir = await installedHome();
  await retireComponent({ componentId: "sdd-core", homeDir, yes: true, ...base, interactive: false });
  const hashAfterRetire = homeHash(homeDir);
  const withoutState = () => homeHash(homeDir, { skip: [".harness/state.json"] });
  const hashWithoutState = withoutState();

  const sync = await runHarnessSync({ ...base, homeDir, yes: true });
  assert.equal(sync.action, "noop");
  assert.equal(homeHash(homeDir), hashAfterRetire);

  // updateGlobalHarness rewrites state.json (timestamps) at the base too, so only that file is excluded here.
  const update = await updateGlobalHarness({ ...base, homeDir });
  assert.deepEqual(update.components, ["orchestrator"]);
  assert.equal(update.integrations.sdd.status, "skipped");
  assert.equal(withoutState(), hashWithoutState);
  for (const id of SDD_SKILL_IDS) assert.equal(existsSync(skillPath(homeDir, id)), false);
  assert.equal(existsSync(join(homeDir, ".harness", "components", "sdd-core")), false);
  assert.equal(readFileSync(join(homeDir, ".codex", "AGENTS.md"), "utf8").includes("### SDD Core"), false);
  const state = await stateOf(homeDir);
  assert.deepEqual(state.components.map((c) => c.id), ["orchestrator"]);
  assert.deepEqual(state.sdd.files, []);
});

test("reversal: an explicit selection of sdd-core after retire brings the section and skills back", async () => {
  const homeDir = await installedHome();
  await retireComponent({ componentId: "sdd-core", homeDir, yes: true, ...base, interactive: false });
  assert.equal(existsSync(skillPath(homeDir, "sdd-init")), false);

  const sync = await syncGlobalHarness({ ...base, homeDir, agents: ["cursor", "codex"], components: ["orchestrator", "sdd-core"] });

  assert.equal(sync.integrations.sdd.status, "applied");
  const state = await stateOf(homeDir);
  assert.deepEqual(state.components.map((c) => c.id), ["orchestrator", "sdd-core"]);
  assert.ok(readFileSync(join(homeDir, ".codex", "AGENTS.md"), "utf8").includes("### SDD Core"));
  for (const id of SDD_SKILL_IDS) assert.ok(lstatSync(skillPath(homeDir, id)).isFile());
  assert.ok(existsSync(join(homeDir, ".harness", "components", "sdd-core", "workflow.md")));
  assert.ok(state.sdd.files.length >= SDD_SKILL_IDS.length);

  // The same through the install entry point behind `kairo install --components`.
  await retireComponent({ componentId: "sdd-core", homeDir, yes: true, ...base, interactive: false });
  assert.equal(existsSync(skillPath(homeDir, "sdd-init")), false);
  const install = await installGlobalHarness({ ...base, homeDir, components: ["orchestrator", "sdd-core"] });
  assert.equal(install.integrations.sdd.status, "applied");
  assert.deepEqual((await stateOf(homeDir)).components.map((c) => c.id), ["orchestrator", "sdd-core"]);
  for (const id of SDD_SKILL_IDS) assert.ok(lstatSync(skillPath(homeDir, id)).isFile());
});

test("other ids: retire accepts only sdd-core and changes nothing otherwise", async () => {
  const homeDir = await installedHome();
  const hashBefore = homeHash(homeDir);
  await assert.rejects(
    retireComponent({ componentId: "orchestrator", homeDir, yes: true, ...base, interactive: false }),
    /supports only sdd-core.*"orchestrator"/s
  );
  await assert.rejects(
    retireComponent({ componentId: "nope", homeDir, yes: true, ...base, interactive: false }),
    /supports only sdd-core/
  );
  assert.equal(homeHash(homeDir), hashBefore);
});

test("state paths: a config file path outside the registry value is skipped and never written", async () => {
  const homeDir = await installedHome();
  const outsideDir = mkdtempSync(join(tmpdir(), "kairo-retire-escape-"));
  scratch.push(outsideDir);
  const outside = join(outsideDir, "AGENTS.md");
  const realConfig = join(homeDir, ".codex", "AGENTS.md");
  writeFileSync(outside, `outside notes\n${blockOf(readFileSync(realConfig, "utf8")).block}\ntail\n`);
  assert.ok(readFileSync(outside, "utf8").includes("### SDD Core"));
  const outsideBytes = readFileSync(outside);
  const escaping = relative(homeDir, outside);
  assert.ok(escaping.startsWith(".."));
  const paths = harnessHomePaths(homeDir);
  const state = await readGlobalState(paths.statePath);
  const codex = state.adapters.find((adapter) => adapter.id === "codex");
  await writeGlobalState(paths.statePath, {
    ...state,
    adapters: [...state.adapters, { ...codex, configFile: escaping }, { ...codex, id: "not-in-registry", configFile: ".codex/AGENTS.md" }]
  });

  const result = await retireComponent({ componentId: "sdd-core", homeDir, yes: true, ...base, interactive: false });

  assert.equal(result.status, "applied");
  assert.equal(result.ok, true);
  assert.deepEqual(readFileSync(outside), outsideBytes);
  const kept = result.plan.blocks.filter((entry) => entry.action === "kept");
  assert.equal(kept.length, 2);
  assert.ok(kept.every((entry) => entry.reason.length > 0));
  assert.ok(kept.some((entry) => entry.path === escaping));
  const rewritten = result.plan.blocks.filter((entry) => entry.action === "rewrite").map((entry) => entry.path).sort();
  assert.ok(rewritten.includes(".codex/AGENTS.md"));
  assert.equal(new Set(rewritten).size, rewritten.length);
  assert.equal(readFileSync(realConfig, "utf8").includes("### SDD Core"), false);
  assert.ok(readFileSync(realConfig, "utf8").startsWith("# my codex notes\n"));
  assert.deepEqual((await stateOf(homeDir)).components.map((c) => c.id), ["orchestrator"]);
  const text = await cli({ dryRun: true }, { homeDir });
  assert.match(text.out, /kept\s+\.\.\//);
});

test("adopted paths: a path in state.sdd.adopted is kept even when its content matches a recorded files hash", async () => {
  const homeDir = await installedHome();
  const target = skillPath(homeDir, "sdd-tasks");
  const paths = harnessHomePaths(homeDir);
  let state = await readGlobalState(paths.statePath);
  const recorded = state.sdd.files.find((file) => file.destinationPath === target);
  assert.equal(recorded.hash, createHash("sha256").update(readFileSync(target)).digest("hex"));
  state = recordSddAdoptions(state, {
    adoptions: [{ destinationPath: target, hash: "0".repeat(64), skillId: "sdd-tasks", agentIds: ["codex"] }]
  });
  await writeGlobalState(paths.statePath, state);
  const bytes = readFileSync(target);

  const result = await retireComponent({ componentId: "sdd-core", homeDir, yes: true, ...base, interactive: false });

  const entry = result.plan.files.find((item) => item.path.endsWith("/sdd-tasks/SKILL.md"));
  assert.equal(entry.action, "kept-not-owned");
  assert.deepEqual(readFileSync(target), bytes);
  assert.equal(existsSync(skillPath(homeDir, "sdd-init")), false);
  assert.deepEqual((await stateOf(homeDir)).sdd.adopted, []);
});

test("consent: an interactive run without --dry-run or --yes refuses and changes nothing", async () => {
  const homeDir = await installedHome();
  const hashBefore = homeHash(homeDir);

  await assert.rejects(
    retireComponent({ componentId: "sdd-core", homeDir, ...base, interactive: true }),
    /requires --yes/
  );
  await assert.rejects(
    retireComponent({ componentId: "sdd-core", homeDir, json: true, ...base, interactive: true }),
    /requires --yes/
  );
  await assert.rejects(cli({ interactive: true }, { homeDir }), /requires --yes/);
  await assert.rejects(cli({ interactive: true, json: true }, { homeDir }), /requires --yes/);
  assert.equal(homeHash(homeDir), hashBefore);
  const events = (await readHistoryEvents(homeDir, { command: "components retire" })).events;
  assert.equal(events.length, 0);
});

test("consent: --yes with --dry-run is a dry run and writes nothing", async () => {
  const homeDir = await installedHome();
  const hashBefore = homeHash(homeDir);

  const result = await retireComponent({ componentId: "sdd-core", homeDir, yes: true, dryRun: true, ...base, interactive: false });

  assert.equal(result.status, "planned");
  assert.equal(result.ok, true);
  assert.deepEqual(result.backups, []);
  assert.equal(homeHash(homeDir), hashBefore);
  const viaCli = await cli({ yes: true, dryRun: true }, { homeDir });
  assert.equal(viaCli.exitCode, 0);
  assert.match(viaCli.out, /Dry-run only/);
  assert.equal(homeHash(homeDir), hashBefore);
});

function runCli(args, homeDir) {
  return spawnSync(process.execPath, [harnessBin, "components", "retire", "sdd-core", ...args], {
    cwd: packageRoot, encoding: "utf8", env: { ...process.env, HARNESS_HOME: homeDir }
  });
}

test("options: retire rejects every option other than --dry-run, --yes and --json, naming it, and changes nothing", async () => {
  const homeDir = await installedHome();
  const hashBefore = homeHash(homeDir);
  const cases = [
    ["--agents", "codex"], ["--adapters", "codex"], ["--components", "orchestrator"], ["--receipt", "abc"],
    ["--persona", "teaching"], ["--overwrite-conflicts"], ["--agents=codex"]
  ];
  for (const flags of cases) {
    for (const mode of [["--dry-run"], ["--yes"]]) {
      const run = runCli([...mode, ...flags], homeDir);
      const name = flags[0].split("=")[0];
      assert.notEqual(run.status, 0, `${mode} ${flags}`);
      assert.ok(run.stderr.includes(`"${name}"`), `${mode} ${flags}: ${run.stderr}`);
      assert.match(run.stderr, /components retire accepts only --dry-run, --yes and --json/);
      assert.equal(run.stdout.includes("Dry-run only"), false);
      assert.equal(homeHash(homeDir), hashBefore, `${mode} ${flags}`);
    }
  }
  const ok = runCli(["--dry-run", "--json"], homeDir);
  assert.equal(ok.status, 0);
  assert.equal(JSON.parse(ok.stdout).status, "planned");
  assert.equal(homeHash(homeDir), hashBefore);
});

test("adopted paths: a path in both adopted and files stays on disk and untracked, and the second run is a noop", async () => {
  const homeDir = await installedHome();
  const target = skillPath(homeDir, "sdd-tasks");
  const paths = harnessHomePaths(homeDir);
  let state = await readGlobalState(paths.statePath);
  const hash = state.sdd.files.find((file) => file.destinationPath === target).hash;
  state = recordSddAdoptions(state, { adoptions: [{ destinationPath: target, hash, skillId: "sdd-tasks", agentIds: ["codex"] }] });
  await writeGlobalState(paths.statePath, state);
  const bytes = readFileSync(target);

  const first = await retireComponent({ componentId: "sdd-core", homeDir, yes: true, ...base, interactive: false });
  assert.equal(first.status, "applied");
  assert.equal(first.plan.files.find((item) => item.path.endsWith("/sdd-tasks/SKILL.md")).action, "kept-not-owned");
  assert.deepEqual(readFileSync(target), bytes);
  const after = await stateOf(homeDir);
  assert.equal(after.sdd.files.some((file) => file.destinationPath === target), false);
  assert.deepEqual(after.sdd.adopted, []);

  const hashAfterFirst = homeHash(homeDir);
  const second = await retireComponent({ componentId: "sdd-core", homeDir, yes: true, ...base, interactive: false });
  assert.equal(second.status, "noop");
  assert.deepEqual(readFileSync(target), bytes);
  assert.equal(homeHash(homeDir), hashAfterFirst);
});

test("edited heading: a managed block whose SDD Core heading was edited is kept and listed, the other block is rewritten", async () => {
  const homeDir = await installedHome();
  const edited = join(homeDir, ".codex", "AGENTS.md");
  writeFileSync(edited, readFileSync(edited, "utf8").replace("### SDD Core", "### SDD Kernel"));
  const editedBytes = readFileSync(edited);

  const planned = await retireComponent({ componentId: "sdd-core", homeDir, dryRun: true, ...base, interactive: false });
  const kept = planned.plan.blocks.filter((entry) => entry.action === "kept");
  assert.equal(kept.length, 1);
  assert.equal(kept[0].path, ".codex/AGENTS.md");
  assert.match(kept[0].reason, /heading was not found/);
  assert.match(kept[0].reason, /sync/);

  const result = await retireComponent({ componentId: "sdd-core", homeDir, yes: true, ...base, interactive: false });
  assert.equal(result.status, "applied");
  assert.deepEqual(readFileSync(edited), editedBytes);
  const rewritten = result.plan.blocks.filter((entry) => entry.action === "rewrite");
  assert.ok(rewritten.length >= 1);
  for (const entry of rewritten) assert.equal(readFileSync(join(homeDir, entry.path), "utf8").includes("### SDD Core"), false);
});

test("idempotence: a plan that holds only kept entries is a noop, writes nothing and still lists them", async () => {
  const homeDir = await installedHome();
  const edited = join(homeDir, ".codex", "AGENTS.md");
  writeFileSync(edited, readFileSync(edited, "utf8").replace("### SDD Core", "### SDD Kernel"));
  const first = await retireComponent({ componentId: "sdd-core", homeDir, yes: true, ...base, interactive: false });
  assert.equal(first.status, "applied");
  const hashAfterFirst = homeHash(homeDir);
  const eventsAfterFirst = (await readHistoryEvents(homeDir, { command: "components retire" })).events.length;

  const second = await retireComponent({ componentId: "sdd-core", homeDir, yes: true, ...base, interactive: false });
  assert.equal(second.status, "noop");
  assert.equal(second.ok, true);
  assert.deepEqual(second.backups, []);
  const kept = second.plan.blocks.filter((entry) => entry.action === "kept");
  assert.equal(kept.length, 1);
  assert.equal(kept[0].path, ".codex/AGENTS.md");
  assert.match(kept[0].reason, /heading was not found/);

  const viaCli = await cli({ yes: true }, { homeDir });
  assert.equal(viaCli.exitCode, 0);
  assert.match(viaCli.out, /kept\s+\.codex\/AGENTS\.md/);
  assert.match(viaCli.out, /Nothing to retire/);
  assert.equal(homeHash(homeDir), hashAfterFirst);
  assert.equal((await readHistoryEvents(homeDir, { command: "components retire" })).events.length, eventsAfterFirst);
});

test("idempotence: a state config path outside the registry is listed as kept and the second run is a noop", async () => {
  const homeDir = await installedHome();
  const paths = harnessHomePaths(homeDir);
  const state = await readGlobalState(paths.statePath);
  const codex = state.adapters.find((adapter) => adapter.id === "codex");
  await writeGlobalState(paths.statePath, {
    ...state,
    adapters: [...state.adapters, { ...codex, id: "not-in-registry", configFile: ".codex/AGENTS.md" }]
  });
  const first = await retireComponent({ componentId: "sdd-core", homeDir, yes: true, ...base, interactive: false });
  assert.equal(first.status, "applied");
  const hashAfterFirst = homeHash(homeDir);
  const eventsAfterFirst = (await readHistoryEvents(homeDir, { command: "components retire" })).events.length;

  const second = await retireComponent({ componentId: "sdd-core", homeDir, yes: true, ...base, interactive: false });
  assert.equal(second.status, "noop");
  assert.equal(second.ok, true);
  assert.equal(second.plan.blocks.filter((entry) => entry.action === "kept").length, 1);
  const viaCli = await cli({ yes: true }, { homeDir });
  assert.equal(viaCli.exitCode, 0);
  assert.equal(homeHash(homeDir), hashAfterFirst);
  assert.equal((await readHistoryEvents(homeDir, { command: "components retire" })).events.length, eventsAfterFirst);
});

test("partial failure: a file that changed after the plan was computed is reported, kept and tracked, and the run is partial", async () => {
  const homeDir = await installedHome();
  const changed = skillPath(homeDir, "sdd-apply");
  const skipping = async (path, hash, options) => {
    if (path === changed) return { ok: true, skipped: true, reason: "Created file edited after apply; refusing delete." };
    const { deleteRegularFileIfHash } = await import("../src/global/integrations/sdd-fs-guard.js");
    return deleteRegularFileIfHash(path, hash, options);
  };

  const run = await cli({ yes: true, deleteFile: skipping }, { homeDir });
  assert.equal(run.exitCode, 1);
  assert.match(run.out, /partial/i);
  assert.match(run.out, /\.agents\/skills\/sdd-apply\/SKILL\.md.*changed after the plan/);
  assert.ok(existsSync(changed));
  for (const id of SDD_SKILL_IDS.filter((entry) => entry !== "sdd-apply")) assert.equal(existsSync(skillPath(homeDir, id)), false);
  assert.equal(existsSync(join(homeDir, ".harness", "components", "sdd-core", "workflow.md")), false);
  const state = await stateOf(homeDir);
  assert.deepEqual(state.sdd.files.map((file) => file.destinationPath), [changed]);

  const json = await retireComponent({ componentId: "sdd-core", homeDir, yes: true, ...base, interactive: false, deleteFile: skipping });
  assert.equal(json.status, "partial");
  assert.equal(json.ok, false);
  assert.equal(json.failures.length, 1);
  assert.equal(json.failures[0].path, ".agents/skills/sdd-apply/SKILL.md");
  assert.match(json.failures[0].error, /changed after the plan was computed/);
});
