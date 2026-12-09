// A fake srt/claude/node world for tests that exec a Claude read-only or scratch-only role (L1). `kairo team exec` runs such a role CONTAINED (srt with
// deny-by-default writes), and the real canary needs macOS plus the Kairo-pinned srt. This is the `containmentDeps` seam production never passes: the srt,
// claude and node binaries and the Seatbelt canary are fakes inside a disposable directory, so a test asserts the same behavior on every platform, Linux
// CI included, and never touches the real home, srt or claude. The fake canary evaluates the real srt settings: a write outside allowWrite (or inside
// denyWrite) is denied, so a wrong profile still fails the verification.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * @param {{ platform?: string }} [options] `platform` stays "darwin" by default (the fake stands in for the macOS Seatbelt backend).
 * @returns the `containmentDeps` object.
 */
export function containmentFake({ platform = "darwin" } = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "kairo-containment-fake-")));
  process.on("exit", () => fs.rmSync(base, { recursive: true, force: true }));
  const bin = path.join(base, "bin"), claudeHome = path.join(base, "claude-home"), claudeTemp = path.join(base, "claude-tmp"), otherTemp = path.join(base, "other-tmp");
  for (const dir of [bin, path.join(claudeHome, ".claude"), claudeTemp, otherTemp]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(claudeHome, ".claude.json"), "{}");
  const [srtPath, claudePath, nodePath] = ["srt", "claude", "node"].map((name) => {
    const file = path.join(bin, name);
    fs.writeFileSync(file, `#!/bin/sh\n# fake ${name} ${base}\nexit 0\n`);
    fs.chmodSync(file, 0o755);
    return file;
  });
  const allowed = (target, settings) => {
    const inside = (parent) => target === parent || target.startsWith(`${parent}/`);
    const glob = (pattern) => (pattern.includes("*") ? new RegExp(`^${pattern.replace(/[.+^${}()|\\]/g, "\\$&").replace(/\*/g, "[^/]*")}$`).test(target) : inside(pattern));
    return settings.filesystem.allowWrite.some(inside) && !settings.filesystem.denyWrite.some(glob);
  };
  const run = async (command, args) => {
    const viaNode = command === fs.realpathSync(nodePath) && args.length > 1;
    const cmd = viaNode ? args[0] : command, rest = viaNode ? args.slice(1) : args;
    if (command === fs.realpathSync(nodePath) && args.length === 1) return { status: 0, stdout: `${process.version}\n` };
    if (cmd.endsWith("/claude")) return { status: 0, stdout: "2.1.328 (Claude Code)\n" };
    if (rest[0] === "--version") return { status: 0, stdout: "0.0.83\n" };
    const settings = JSON.parse(fs.readFileSync(rest[1], "utf8"));
    const [inner, ...tail] = rest.slice(3);
    if (inner === "/bin/echo") return { status: 0, stdout: "kairo-control-ok\n" };
    const out = {};
    for (const [name, target] of Object.entries(JSON.parse(tail.at(-1)))) {
      if (allowed(target, settings)) { fs.writeFileSync(target, "canary", { flag: "wx" }); out[name] = "ok"; } else out[name] = "denied:EPERM";
    }
    return { status: 0, stdout: `kairo-write-probe:${JSON.stringify(out)}\n` };
  };
  // The trusted-path walk checks every ancestor up to `/`: real lstat inside the disposable base, a root-owned 0755 directory above it.
  const pathTrust = {
    lstatSync: (target) => {
      const real = fs.lstatSync(target);
      const inside = target === base || target.startsWith(`${base}/`);
      return Object.assign(Object.create(Object.getPrototypeOf(real)), real, inside ? {} : { uid: 0, gid: 0, mode: (real.mode & ~0o7777) | 0o755 });
    },
    readlinkSync: fs.readlinkSync, accessSync: fs.accessSync, uid: process.getuid()
  };
  return { platform, homeDir: claudeHome, claudeTempDir: claudeTemp, tempDir: otherTemp, srtPath, claudePath, nodePath, env: { PATH: bin }, run, pathTrust };
}

/**
 * The claude argv of a CONTAINED spawn (node runs the pinned srt, which runs the pinned claude after `--`), or null when the spawn is not a contained
 * Claude launch. A contained launch is never the bare `claude` command and never `sandbox-exec`.
 */
export function containedClaudeArgv({ args } = {}) {
  return Array.isArray(args) && args[3] === "--" && String(args[4] ?? "").endsWith("/claude") ? args.slice(5) : null;
}
