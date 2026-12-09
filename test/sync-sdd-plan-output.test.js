import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

// Finding 2: `sync --dry-run` must show the SDD operations that `sync --yes` will perform (text and JSON), and no
// effect of `sync --yes` may stay hidden from its dry-run, from the same initial state. Everything runs through the
// real CLI against scratch homes under the OS temp dir.

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const harnessBin = join(packageRoot, "bin/harness.js");
const scratch = [];

test.after(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

function kairo(args, homeDir) {
  const run = spawnSync(process.execPath, [harnessBin, ...args], {
    cwd: packageRoot, encoding: "utf8", env: { ...process.env, HOME: homeDir, HARNESS_HOME: homeDir }
  });
  return { stdout: run.stdout, stderr: run.stderr, exitCode: run.status };
}

function newInstalledHome() {
  const homeDir = mkdtempSync(join(tmpdir(), "kairo-sync-plan-"));
  scratch.push(homeDir);
  mkdirSync(join(homeDir, ".cursor"), { recursive: true });
  mkdirSync(join(homeDir, ".codex"), { recursive: true });
  const run = kairo(["install", "--yes", "--components", "orchestrator,sdd-core", "--agents", "cursor,codex"], homeDir);
  assert.equal(run.exitCode, 0, run.stderr);
  return homeDir;
}

const skillsRoot = (homeDir) => join(homeDir, ".agents", "skills");
const firstSkillFile = (homeDir) => join(skillsRoot(homeDir), "sdd-init", "SKILL.md");

/**
 * Hash include-list: the files Kairo manages in the scratch home, and nothing else. `setup` and `sync` run host
 * tools that probe the scratch home and can create unrelated files there, so the whole home is not hashed.
 *   - `.harness/**`: state, history, component assets, SDD receipts, backups, snapshots.
 *   - `.agents/skills/**`: the shared SDD skill folders.
 *   - `.cursor/AGENTS.md`, `.codex/AGENTS.md`, `.codex/hooks.json`: the managed host configuration files.
 */
function managedFiles(homeDir) {
  const files = new Map();
  const walk = (dir) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else files.set(relative(homeDir, path).split("\\").join("/"), createHash("sha256").update(readFileSync(path)).digest("hex"));
    }
  };
  walk(join(homeDir, ".harness"));
  walk(skillsRoot(homeDir));
  for (const rel of [".cursor/AGENTS.md", ".codex/AGENTS.md", ".codex/hooks.json"]) {
    const path = join(homeDir, rel);
    if (existsSync(path)) files.set(rel, createHash("sha256").update(readFileSync(path)).digest("hex"));
  }
  return files;
}

function changedPaths(before, after) {
  const changed = [];
  for (const [path, hash] of after) if (before.get(path) !== hash) changed.push(path);
  for (const path of before.keys()) if (!after.has(path)) changed.push(path);
  return changed.sort();
}

const STATES = {
  "clean install": () => {},
  "SDD skill folders moved away": (homeDir) => {
    const away = join(homeDir, "moved-skills");
    mkdirSync(away, { recursive: true });
    for (const name of readdirSync(skillsRoot(homeDir))) if (name.startsWith("sdd-")) renameSync(join(skillsRoot(homeDir), name), join(away, name));
  },
  "one SDD skill file deleted": (homeDir) => rmSync(firstSkillFile(homeDir)),
  "one SDD skill file edited by the user": (homeDir) => writeFileSync(firstSkillFile(homeDir), `${readFileSync(firstSkillFile(homeDir), "utf8")}\nmy own notes\n`),
  "a managed block edited": (homeDir) => {
    const path = join(homeDir, ".codex", "AGENTS.md");
    writeFileSync(path, readFileSync(path, "utf8").replace("<!-- harness:managed:end -->", "tampered line\n<!-- harness:managed:end -->"));
  },
  "a component asset deleted": (homeDir) => rmSync(join(homeDir, ".harness", "components", "sdd-core", "workflow.md"))
};

// R2.5: the exit code of `sync --dry-run` in each state, pinned from the code before the output changed.
const DRY_RUN_EXIT = {
  "clean install": 0,
  "SDD skill folders moved away": 0,
  "one SDD skill file deleted": 0,
  "one SDD skill file edited by the user": 0,
  "a managed block edited": 1,
  "a component asset deleted": 1
};

for (const [name, mutate] of Object.entries(STATES)) {
  test(`R2.5: sync --dry-run exits ${DRY_RUN_EXIT[name]} and writes nothing (${name})`, () => {
    const homeDir = newInstalledHome();
    mutate(homeDir);
    const before = managedFiles(homeDir);

    const run = kairo(["sync", "--dry-run"], homeDir);
    const json = kairo(["sync", "--dry-run", "--json"], homeDir);

    assert.equal(run.exitCode, DRY_RUN_EXIT[name]);
    assert.equal(json.exitCode, DRY_RUN_EXIT[name]);
    assert.deepEqual(changedPaths(before, managedFiles(homeDir)), []);
  });
}

const parseJson = (stdout) => JSON.parse(stdout.slice(stdout.indexOf("{")));
const SKILL = ".agents/skills/sdd-init/SKILL.md";

test("R2.1: sync --dry-run with one SDD skill file missing lists it in text and JSON and does not say nothing will change", () => {
  const homeDir = newInstalledHome();
  STATES["one SDD skill file deleted"](homeDir);

  const text = kairo(["sync", "--dry-run"], homeDir);
  const json = parseJson(kairo(["sync", "--dry-run", "--json"], homeDir).stdout);

  assert.equal(text.exitCode, 0);
  assert.match(text.stdout, /SDD operations \(sdd-core, planned\): create 1, update 0, conflict kept 0, unchanged 17/);
  assert.match(text.stdout, new RegExp(`\\[CREATE\\] ${SKILL.replaceAll(".", "\\.")}`));
  assert.doesNotMatch(text.stdout, /Drift detected: no/);
  assert.doesNotMatch(text.stdout, /already in sync/);
  assert.match(text.stdout, /Dry run: nothing was written\./);
  assert.deepEqual(json.sdd.summary, { create: 1, noop: 17, update: 0, conflict: 0 });
  assert.deepEqual(json.sdd.files.map(({ path, action }) => ({ path, action })), [{ path: SKILL, action: "create" }]);
  assert.deepEqual(json.sdd.conflicts, []);
  assert.equal(json.sdd.receipt, null);
});

test("R2.1: with the SDD skill folders moved away the dry-run lists every file to create", () => {
  const homeDir = newInstalledHome();
  STATES["SDD skill folders moved away"](homeDir);

  const json = parseJson(kairo(["sync", "--dry-run", "--json"], homeDir).stdout);

  assert.deepEqual(json.sdd.summary, { create: 18, noop: 0, update: 0, conflict: 0 });
  assert.equal(json.sdd.files.length, 18);
  assert.ok(json.sdd.files.every((file) => file.action === "create" && file.path.startsWith(".agents/skills/sdd-")));
});

test("R2.1: a clean install keeps the same dry-run answer and gains no SDD key", () => {
  const homeDir = newInstalledHome();

  const text = kairo(["sync", "--dry-run"], homeDir);
  const json = parseJson(kairo(["sync", "--dry-run", "--json"], homeDir).stdout);

  assert.match(text.stdout, /Ecosystem already in sync\. No changes needed\./);
  assert.equal(json.action, "noop");
  assert.equal("sdd" in json, false);
  assert.equal("records" in json, false);
});

test("R2.3: the dry-run names the records the applied run writes, in text and JSON", () => {
  const homeDir = newInstalledHome();
  STATES["one SDD skill file deleted"](homeDir);

  const text = kairo(["sync", "--dry-run"], homeDir);
  const json = parseJson(kairo(["sync", "--dry-run", "--json"], homeDir).stdout);

  assert.match(text.stdout, /Records the applied run will write: ~\/\.harness\/state\.json, ~\/\.harness\/history\.jsonl, ~\/\.harness\/integrations\/sdd-core\//);
  assert.deepEqual(json.records.slice(0, 3), [".harness/state.json", ".harness/history.jsonl", ".harness/integrations/sdd-core/"]);
});

test("R2.2: sync --yes reports what it did to the SDD files and names the receipt, in text and JSON", () => {
  const homeDir = newInstalledHome();
  STATES["one SDD skill file deleted"](homeDir);
  const textHome = newInstalledHome();
  STATES["one SDD skill file deleted"](textHome);

  const text = kairo(["sync", "--yes"], textHome);
  const json = parseJson(kairo(["sync", "--yes", "--json"], homeDir).stdout);

  assert.equal(text.exitCode, 0);
  assert.match(text.stdout, /SDD operations \(sdd-core\): created 1, updated 0, kept by conflict 0, unchanged 17/);
  assert.match(text.stdout, new RegExp(`\\[CREATED\\] ${SKILL.replaceAll(".", "\\.")}`));
  const receipt = text.stdout.match(/SDD receipt: ~\/(\.harness\/integrations\/sdd-core\/sdd-[\w-]+\.json)/);
  assert.ok(receipt, text.stdout);
  assert.ok(existsSync(join(textHome, receipt[1])));
  assert.doesNotMatch(text.stdout, /Drift detected: no/);
  assert.equal(json.sdd.status, "applied");
  assert.deepEqual(json.sdd.files.map(({ path, action, outcome }) => ({ path, action, outcome })), [{ path: SKILL, action: "create", outcome: "applied" }]);
  assert.ok(existsSync(join(homeDir, json.sdd.receipt)));
  assert.ok(json.records.includes(".harness/state.json"));
});

test("R2.6: diff lists the pending SDD operations as planned changes", () => {
  const homeDir = newInstalledHome();
  STATES["one SDD skill file deleted"](homeDir);

  const text = kairo(["diff"], homeDir);
  const json = parseJson(kairo(["diff", "--json"], homeDir).stdout);

  assert.match(text.stdout, new RegExp(`\\[planned\\] sdd_skill create -> ${SKILL.replaceAll(".", "\\.")}`));
  assert.deepEqual(json.changes.filter((change) => change.kind === "sdd_skill").map(({ target, action }) => ({ target, action })), [{ target: SKILL, action: "create" }]);
  assert.equal(json.hasChanges, true);
});

test("R2.6: diff of a clean install is unchanged", () => {
  const homeDir = newInstalledHome();

  const json = parseJson(kairo(["diff", "--json"], homeDir).stdout);

  assert.equal(json.status, "clean");
  assert.deepEqual(json.changes, []);
});

// R2.4: every file that `sync --yes` creates, modifies or deletes is announced by the dry-run from the same initial
// state: per file for SDD skill files, component assets and managed config files; by the records for state, history,
// receipts and backups.
function announcedBy(dryRunJson) {
  const exact = new Set([
    ...(dryRunJson.sdd?.files ?? []).map((file) => file.path),
    ...(dryRunJson.assetsRepaired ?? []).map((path) => `.harness/${path}`),
    ...(dryRunJson.configsRepaired ?? [])
  ]);
  const records = dryRunJson.records ?? [];
  return (path) => exact.has(path) || records.some((record) => record === path || (record.endsWith("/") && path.startsWith(record)));
}

for (const [name, mutate] of Object.entries(STATES)) {
  test(`R2.4: no file sync --yes writes is hidden from its dry-run (${name})`, () => {
    const homeDir = newInstalledHome();
    mutate(homeDir);
    const dryRun = parseJson(kairo(["sync", "--dry-run", "--json"], homeDir).stdout);
    const before = managedFiles(homeDir);

    const applied = kairo(["sync", "--yes"], homeDir);
    const changed = changedPaths(before, managedFiles(homeDir));

    assert.equal(applied.exitCode, 0);
    const announced = announcedBy(dryRun);
    assert.deepEqual(changed.filter((path) => !announced(path)), [], `not announced by the dry-run: ${JSON.stringify(dryRun.records)}`);
    if (name !== "clean install") assert.ok(changed.length > 0);
  });
}

// C1: when the applied run would refuse before it writes anything (a component asset that is a symbolic link), the
// dry-run says the plan is blocked and names no records. Exit codes are pinned from HEAD before the change: both
// the dry-run and the applied run exit 1 in this state.
function linkBlockedHome() {
  const homeDir = newInstalledHome();
  STATES["SDD skill folders moved away"](homeDir);
  const asset = join(homeDir, ".harness", "components", "orchestrator", "orchestrator.md");
  const outside = join(homeDir, "..", `${dirname(homeDir).split("/").pop()}-mine.md`);
  writeFileSync(outside, "# my own rules\n");
  scratch.push(outside);
  rmSync(asset);
  symlinkSync(outside, asset);
  return homeDir;
}

test("C1: a blocked plan says it is blocked and names only the history line the applied run writes", { skip: process.platform === "win32" }, () => {
  const dryHome = linkBlockedHome();
  const applyHome = linkBlockedHome();
  const before = managedFiles(applyHome);

  const applied = kairo(["sync", "--yes"], applyHome);
  const text = kairo(["sync", "--dry-run"], dryHome);
  const jsonRun = kairo(["sync", "--dry-run", "--json"], dryHome);
  const json = parseJson(jsonRun.stdout);

  assert.equal(applied.exitCode, 1);
  assert.deepEqual(changedPaths(before, managedFiles(applyHome)), [".harness/history.jsonl"], "the applied run writes the history line and nothing else");
  assert.match(applied.stdout, /sync failed: component files/);
  assert.equal(text.exitCode, 1);
  assert.match(text.stdout, /Plan blocked: sync --yes would stop on the component link conflict above before it writes any managed file, state or receipt/);
  assert.match(text.stdout, /Records the applied run will write: ~\/\.harness\/history\.jsonl\n/);
  assert.doesNotMatch(text.stdout, /state\.json|integrations\/sdd-core/);
  assert.match(text.stdout, /Dry run: nothing was written\./);
  assert.deepEqual(json.records, [".harness/history.jsonl"]);
  assert.equal(json.blocked, true);
  assert.equal(jsonRun.exitCode, 1);
});

// C4: a file kept by conflict is listed as kept, never counted as a planned change, and `diff` does not advise running
// sync to apply it. Pending creates and updates still count.
test("C4: diff lists a kept conflict as kept, reports no planned change and no apply advice", () => {
  const homeDir = newInstalledHome();
  STATES["one SDD skill file edited by the user"](homeDir);

  const text = kairo(["diff"], homeDir);
  const json = parseJson(kairo(["diff", "--json"], homeDir).stdout);

  assert.equal(text.exitCode, 0);
  assert.equal(json.hasChanges, false);
  assert.deepEqual(json.changes, []);
  assert.equal(json.kept.length, 1);
  assert.equal(json.kept[0].target, SKILL);
  assert.match(json.kept[0].reason, /User-modified after materialization/);
  assert.doesNotMatch(text.stdout, /managed change\(s\) planned/);
  assert.doesNotMatch(text.stdout, /to apply these managed repairs/);
  assert.doesNotMatch(text.stdout, /Planned managed changes:/);
  assert.match(text.stdout, new RegExp(`Kept unmodified because of a conflict:\\n  - ${SKILL.replaceAll(".", "\\.")} \\(User-modified after materialization; preserving byte-for-byte\\.\\)\\n`));
  assert.doesNotMatch(text.stdout, /\.\./);
  assert.doesNotMatch(json.summary, /managed change\(s\) planned/);
  assert.doesNotMatch(json.nextAction, /sync/);
});

test("C4: with the SDD skill folders moved away the 18 creates still count as planned changes", () => {
  const homeDir = newInstalledHome();
  STATES["SDD skill folders moved away"](homeDir);

  const json = parseJson(kairo(["diff", "--json"], homeDir).stdout);

  assert.equal(json.hasChanges, true);
  assert.equal(json.changes.length, 18);
  assert.equal(json.summary, "18 managed change(s) planned.");
  assert.equal("kept" in json, false);
  assert.match(json.nextAction, /to apply these managed repairs/);
});
