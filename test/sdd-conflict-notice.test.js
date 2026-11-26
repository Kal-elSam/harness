import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { renderSetupWizardResult } from "../src/global/clack/setup-wizard.js";
import { describeSddOperations, formatSddConflictNotice } from "../src/global/global-installer.js";
import { fakeRegistryEnv } from "./helpers/fake-registry.js";

// Finding 5: an existing SDD file that cannot be installed or updated because of a conflict is kept byte for byte (as
// before) and is now reported by install, setup, sync and upgrade: the file, that it was kept unmodified, and the two
// commands that inspect or resolve it. Everything runs through the real CLI against scratch homes.

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const harnessBin = join(packageRoot, "bin/harness.js");
const AGENTS = ["--agents", "cursor,codex"];
const COMPONENTS = ["--components", "orchestrator,sdd-core"];
const SKILL = ".agents/skills/sdd-init/SKILL.md";
const MINE = "# my own sdd-init skill\n";
const scratch = [];

test.after(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

// The latest-version query of `upgrade` is answered by the fake registry (test/helpers/fake-registry.js), never the network.
function kairo(args, homeDir) {
  const run = spawnSync(process.execPath, [harnessBin, ...args], {
    cwd: packageRoot, encoding: "utf8", env: { ...process.env, HOME: homeDir, HARNESS_HOME: homeDir, ...fakeRegistryEnv() }
  });
  return { stdout: run.stdout, stderr: run.stderr, exitCode: run.status };
}

function newHome({ userSkill = false } = {}) {
  const homeDir = mkdtempSync(join(tmpdir(), "kairo-conflict-"));
  scratch.push(homeDir);
  mkdirSync(join(homeDir, ".cursor"), { recursive: true });
  mkdirSync(join(homeDir, ".codex"), { recursive: true });
  if (userSkill) {
    mkdirSync(join(homeDir, ".agents", "skills", "sdd-init"), { recursive: true });
    writeFileSync(join(homeDir, SKILL), MINE);
  }
  return homeDir;
}

const installedHomeWithEditedSkill = () => {
  const homeDir = newHome();
  assert.equal(kairo(["install", "--yes", ...COMPONENTS, ...AGENTS], homeDir).exitCode, 0);
  writeFileSync(join(homeDir, SKILL), `${readFileSync(join(homeDir, SKILL), "utf8")}\nmy own notes\n`);
  return homeDir;
};

function assertNotice(stdout, { would = false } = {}) {
  assert.match(stdout, new RegExp(`Warning: 1 existing SDD file\\(s\\) ${would ? "would be kept" : "kept"} unmodified because of a conflict:`));
  assert.match(stdout, new RegExp(`  - ${SKILL.replaceAll(".", "\\.")}`));
  assert.match(stdout, /kairo components verify sdd-core/);
  assert.match(stdout, /kairo components configure sdd-core --overwrite-conflicts/);
}

test("install over a user file in an SDD skill path keeps it and reports it, exit code unchanged", () => {
  const homeDir = newHome({ userSkill: true });

  const run = kairo(["install", "--yes", ...COMPONENTS, ...AGENTS], homeDir);

  assert.equal(run.exitCode, 0);
  assertNotice(run.stdout);
  assert.equal(readFileSync(join(homeDir, SKILL), "utf8"), MINE);
});

test("install --dry-run says the file would be kept and writes nothing", () => {
  const homeDir = newHome({ userSkill: true });

  const run = kairo(["install", "--dry-run", ...COMPONENTS, ...AGENTS], homeDir);

  assert.equal(run.exitCode, 0);
  assertNotice(run.stdout, { would: true });
  assert.equal(readFileSync(join(homeDir, SKILL), "utf8"), MINE);
  assert.equal(existsSync(join(homeDir, ".harness", "state.json")), false);
});

test("setup over a user file in an SDD skill path keeps it and reports it", () => {
  const homeDir = newHome({ userSkill: true });

  const run = kairo(["setup", "--yes", "--no-preflight", ...AGENTS, ...COMPONENTS], homeDir);

  assert.equal(run.exitCode, 0);
  assertNotice(run.stdout);
  assert.equal(readFileSync(join(homeDir, SKILL), "utf8"), MINE);
});

test("sync --yes over a file the user edited keeps it, reports it in text and lists it in the JSON", () => {
  const homeDir = installedHomeWithEditedSkill();
  const edited = readFileSync(join(homeDir, SKILL), "utf8");
  const jsonHome = installedHomeWithEditedSkill();

  const run = kairo(["sync", "--yes"], homeDir);
  const json = JSON.parse(kairo(["sync", "--yes", "--json"], jsonHome).stdout.replace(/^[^{]*/, ""));

  assert.equal(run.exitCode, 0);
  assertNotice(run.stdout);
  assert.equal(readFileSync(join(homeDir, SKILL), "utf8"), edited);
  assert.equal(json.sdd.conflicts.length, 1);
  assert.equal(json.sdd.conflicts[0].path, SKILL);
  assert.match(json.sdd.conflicts[0].reason, /preserving byte-for-byte/);
});

test("sync --dry-run over a file the user edited says it would be kept", () => {
  const homeDir = installedHomeWithEditedSkill();

  const run = kairo(["sync", "--dry-run"], homeDir);
  const json = JSON.parse(kairo(["sync", "--dry-run", "--json"], homeDir).stdout.replace(/^[^{]*/, ""));

  assert.equal(run.exitCode, 0);
  assertNotice(run.stdout, { would: true });
  assert.match(run.stdout, new RegExp(`\\[CONFLICT\\] ${SKILL.replaceAll(".", "\\.")} \\(kept unmodified\\)`));
  assert.equal(json.sdd.conflicts[0].path, SKILL);
});

test("upgrade --yes over a file the user edited keeps it and reports it", () => {
  const homeDir = installedHomeWithEditedSkill();
  const edited = readFileSync(join(homeDir, SKILL), "utf8");

  const run = kairo(["upgrade", "--yes"], homeDir);

  assert.equal(run.exitCode, 0);
  assertNotice(run.stdout);
  assert.equal(readFileSync(join(homeDir, SKILL), "utf8"), edited);
});

test("the guided wizard result names the kept file", () => {
  const notes = [];
  const prompts = { note: (message, title) => notes.push({ message, title }), outro() {} };
  const homeDir = "/scratch/home";
  const result = {
    homeDir, stateRoot: `${homeDir}/.harness`, agents: [], components: [], coreFiles: [], configsCreated: [], configsUpdated: [],
    configsUnchanged: [], backups: [],
    integrations: { sdd: { status: "applied", dryRun: false, summary: { create: 0, noop: 17, update: 0, conflict: 1 }, actions: [], receipt: { files: [] }, conflicts: [{ destinationPath: `${homeDir}/${SKILL}`, reason: "kept" }] } }
  };

  renderSetupWizardResult(result, { prompts });

  const notice = notes.find((note) => note.title === "SDD files kept");
  assert.ok(notice, JSON.stringify(notes.map((note) => note.title)));
  assertNotice(notice.message);
});

test("no warning when nothing is in conflict", () => {
  const homeDir = newHome();

  const install = kairo(["install", "--yes", ...COMPONENTS, ...AGENTS], homeDir);
  const sync = kairo(["sync", "--yes"], homeDir);
  const upgrade = kairo(["upgrade", "--yes"], homeDir);

  for (const run of [install, sync, upgrade]) {
    assert.equal(run.exitCode, 0);
    assert.doesNotMatch(run.stdout, /existing SDD file\(s\)/);
  }
});

// A file planned as an update and kept by the write-time safety guard: the lifecycle returns no planned conflict, the
// receipt holds the file with action and outcome "conflict" (the record shape of sdd-apply.js).
const keptAtWriteTime = (homeDir, { planned = [] } = {}) => ({
  homeDir,
  integrations: {
    sdd: {
      status: "applied", dryRun: false, partial: false, applied: true,
      summary: { create: 0, noop: 17, update: 1, conflict: 0 },
      conflicts: planned,
      actions: [],
      receipt: {
        id: "sdd-2026-11-12T00-00-00-000Z", persisted: true, summary: { create: 0, noop: 17, update: 1, conflict: 0 },
        files: [{
          skillId: "sdd-init", relativePath: "SKILL.md", destinationPath: `${homeDir}/${SKILL}`, agentIds: ["cursor"],
          action: "conflict", reason: "Managed file changed after planning; preserving byte-for-byte.",
          canonicalHash: "a", skillHash: "b", beforeHash: "c", trackedHash: "d",
          applied: false, skipped: true, outcome: "conflict"
        }],
        conflicts: [{ destinationPath: `${homeDir}/${SKILL}`, reason: "Managed file changed after planning; preserving byte-for-byte." }]
      }
    }
  }
});

test("an applied run lists a file kept at write time, once, with its home-relative path", () => {
  const homeDir = "/scratch/home";

  const operations = describeSddOperations(keptAtWriteTime(homeDir), homeDir);
  assert.deepEqual(operations.conflicts, [{ path: SKILL, reason: "Managed file changed after planning; preserving byte-for-byte." }]);

  const notice = formatSddConflictNotice(keptAtWriteTime(homeDir), homeDir);
  assertNotice(notice);
  assert.equal(notice.split(SKILL).length - 1, 1);
});

test("a file both planned as a conflict and held by the receipt is listed once", () => {
  const homeDir = "/scratch/home";
  const planned = [{ destinationPath: `${homeDir}/${SKILL}`, reason: "planned" }];

  const operations = describeSddOperations(keptAtWriteTime(homeDir, { planned }), homeDir);

  assert.deepEqual(operations.conflicts.map((entry) => entry.path), [SKILL]);
});

test("a dry-run keeps the planned conflict list", () => {
  const homeDir = "/scratch/home";
  const result = {
    integrations: { sdd: { status: "planned", dryRun: true, summary: { create: 0, noop: 18, update: 0, conflict: 0 }, conflicts: [], actions: [], receipt: null } }
  };

  assert.deepEqual(describeSddOperations(result, homeDir).conflicts, []);
});
