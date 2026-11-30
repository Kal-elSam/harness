// Test isolation preload, git resolution: the preload drops every PATH entry that holds a real engram, claude or codex binary.
// When such an entry also holds the only working git (for example a package-manager bin directory), the next git on PATH may not
// execute at all (an x86_64 binary on an arm64 host fails with errno -86). The preload therefore resolves the first git on the
// original PATH that actually runs, exposes it through a scratch directory of its own, and never re-adds the dropped entry.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";

const WORKTREE = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PRELOAD = "./test/helpers/test-isolation-preload.mjs";
const SYSTEM_PATH = "/usr/bin:/bin";

const scratch = [];
const tmp = (label) => { const dir = realpathSync(mkdtempSync(join(tmpdir(), `kairo-preload-${label}-`))); scratch.push(dir); return dir; };
after(() => { for (const dir of scratch) rmSync(dir, { recursive: true, force: true }); });

const script = (dir, name, body) => {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
};

// The probe runs under the preload and reports what its own PATH resolves.
const PROBE = `
const { spawnSync } = require("node:child_process");
const run = (cmd) => { const r = spawnSync(cmd, ["--version"], { encoding: "utf8" }); return { status: r.status, error: r.error?.code ?? null, stdout: r.stdout ?? "" }; };
require("node:fs").writeFileSync(process.env.PROBE_REPORT, JSON.stringify({
  path: process.env.PATH, git: run("git"), engram: run("engram"), claude: run("claude"), codex: run("codex")
}));
`;

function runPreloaded(path) {
  const dir = tmp("probe");
  const childTmp = join(dir, "child-tmp");
  mkdirSync(childTmp);
  const report = join(dir, "report.json");
  const run = spawnSync(process.execPath, ["--import", PRELOAD, "-e", PROBE], {
    cwd: WORKTREE, encoding: "utf8", timeout: 30000, env: { PATH: path, TMPDIR: childTmp, HOME: dir, PROBE_REPORT: report }
  });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(readFileSync(report, "utf8"));
}

test("the preload exposes the first git on the original PATH that executes, inside a dropped tool directory", () => {
  const dir = tmp("bins");
  const broken = join(dir, "broken");
  const tools = join(dir, "tools");
  script(broken, "git", "exit 126");
  script(tools, "git", "echo 'git version 9.9.9-working'");
  for (const tool of ["engram", "claude", "codex"]) script(tools, tool, `echo 'real ${tool}'`);

  const report = runPreloaded([broken, tools, SYSTEM_PATH].join(delimiter));

  assert.equal(report.git.status, 0);
  assert.match(report.git.stdout, /git version 9\.9\.9-working/);
  for (const tool of ["engram", "claude", "codex"]) {
    assert.equal(report[tool].error, "ENOENT", `${tool} must stay unreachable under the preload`);
  }
  const entries = report.path.split(delimiter);
  assert.equal(entries.includes(tools), false, "the dropped tool directory is never re-added");
  assert.equal(entries.includes(broken), true, "an entry without real tools is kept");
});

test("without any working git the preload adds nothing and the tools stay unreachable", () => {
  const dir = tmp("nogit");
  const broken = join(dir, "broken");
  const tools = join(dir, "tools");
  script(broken, "git", "exit 126");
  for (const tool of ["engram", "claude", "codex"]) script(tools, tool, `echo 'real ${tool}'`);

  const report = runPreloaded([broken, tools].join(delimiter));

  assert.notEqual(report.git.status, 0);
  for (const tool of ["engram", "claude", "codex"]) assert.equal(report[tool].error, "ENOENT");
  assert.equal(report.path.split(delimiter).includes(tools), false);
});

test("git --version exits 0 in this preloaded test process", () => {
  const run = spawnSync("git", ["--version"], { encoding: "utf8" });
  assert.equal(run.error, undefined, String(run.error));
  assert.equal(run.status, 0, run.stderr);
  for (const tool of ["engram", "claude", "codex"]) {
    const probe = spawnSync(tool, ["--version"], { encoding: "utf8" });
    assert.equal(probe.error?.code, "ENOENT", `${tool} must stay unreachable under the preload`);
  }
});
