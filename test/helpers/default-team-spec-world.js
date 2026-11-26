import { mkdtemp, mkdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { runTeamCli } from "../../src/global/team/team-cli.js";
import { readProjectStrategy } from "../../src/global/team/project-strategy-store.js";
import { fairRows, fairRow, quota, team, open } from "./provider-fairness-spec-world.js";

// S26 reuses T29's in-memory selection world (and T28's capacity helper transitively).
// This is the existing selector, NOT an invented no-project formation interface.
export { fairRows, fairRow, quota, team, open };
export const baseline = () => team(fairRows(), quota(80, 80));
export const frontierWorld = () => [
  fairRow("codex", "routine", 50, 1),
  fairRow("codex", "authority", 90, 100),
  fairRow("claude", "independent", 49, 1)
];

export async function noProjectWorld(t) {
  const base = await mkdtemp(join(tmpdir(), "kairo-default-spec-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const home = join(base, "home"), root = join(base, "outside-git");
  await mkdir(home);
  await mkdir(root);
  // A fixed PATH: a stub directory holding only node, then the system tools. The directory of process.execPath is never put on
  // PATH, because on some machines it also holds real engram, claude or codex binaries.
  const stubBin = join(base, "stub-bin");
  await mkdir(stubBin);
  await symlink(process.execPath, join(stubBin, "node"));
  const moduleUrl = new URL("../../src/global/team/setup-bootstrap.js", import.meta.url).href;
  const setup = () => {
    // Only installation edges are faked. The real public setup flow decides whether
    // to form a team. The child cannot see the owner's home, credentials or tools.
    const code = `import { runSetupBootstrap } from ${JSON.stringify(moduleUrl)};
      const calls = [];
      await runSetupBootstrap({ cwd: process.cwd(), yes: true, json: true }, {
        env: { PATH: "" },
        setupHarness: async () => { calls.push("harness"); },
        setupClaudeKit: async () => { calls.push("kit"); },
        shouldRunClaudeSetup: () => false,
        runTeam: async () => { throw new Error("unexpected team operation"); }
      });
      console.log(JSON.stringify({ calls }));`;
    const child = spawnSync(process.execPath, ["--input-type=module", "--eval", code], {
      cwd: root, encoding: "utf8", timeout: 15000,
      env: { HOME: home, HARNESS_HOME: home, PATH: `${stubBin}:/usr/bin:/bin`, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }
    });
    const lines = child.stdout.trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
    return { status: child.status, stderr: child.stderr, report: lines[0], calls: lines[1]?.calls };
  };
  const cli = async action => {
    const saved = process.exitCode;
    process.exitCode = 0;
    const output = [];
    try {
      const result = await runTeamCli({ teamAction: action, cwd: root, yes: true, json: true },
        { homeDir: home, env: {}, log: line => output.push(line) });
      return { result, exitCode: process.exitCode, output };
    } finally { process.exitCode = saved; }
  };
  return { home, root, setup, cli, strategy: () => readProjectStrategy(home, root) };
}
