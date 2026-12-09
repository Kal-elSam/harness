import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import {
  isCodexSandboxSupported, getCodexIsolationStatus, buildCodexSandboxProfile, runCodexSandboxedBootstrap,
  resolveCodexHome
} from "../src/global/team/codex-sandbox.js";

// Hermetic launcher calls (finding 10): every launcher test gets a fresh EXISTING snapshot directory, and a Codex home that is
// either given explicitly (an arg or sourceEnv.CODEX_HOME) or, when the test omits both, the default home under a temporary HOME
// with CODEX_HOME unset for the duration of the call (restored afterwards). The user's real Codex home is never read.
async function bootstrap(options) {
  const snapshotRoot = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), "kairo-sandbox-snap-")));
  const tempHome = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), "kairo-sandbox-home-")));
  const explicit = options.codexHome != null || Boolean(options.sourceEnv?.CODEX_HOME);
  const previous = { HOME: process.env.HOME, CODEX_HOME: process.env.CODEX_HOME };
  if (!explicit) { process.env.HOME = tempHome; delete process.env.CODEX_HOME; }
  try {
    return await runCodexSandboxedBootstrap({ ...options, snapshotRoot });
  } finally {
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    rmSync(snapshotRoot, { recursive: true, force: true });
    rmSync(tempHome, { recursive: true, force: true });
  }
}

test("isCodexSandboxSupported is false outright on a non-macOS platform, never probed further", async () => {
  const supported = await isCodexSandboxSupported({ platform: "linux", access: async () => { throw new Error("must not be called"); } });
  assert.equal(supported, false);
});

test("isCodexSandboxSupported is true only when sandbox-exec is actually executable on darwin", async () => {
  const supportedTrue = await isCodexSandboxSupported({ platform: "darwin", access: async () => {} });
  assert.equal(supportedTrue, true);

  const supportedFalse = await isCodexSandboxSupported({ platform: "darwin", access: async () => { throw new Error("ENOENT"); } });
  assert.equal(supportedFalse, false);
});

test("getCodexIsolationStatus reports a real, checkable reason on an unsupported platform — never a bare false", async () => {
  const status = await getCodexIsolationStatus({ platform: "linux" });
  assert.equal(status.available, false);
  assert.equal(status.boundaryVerified, false);
  assert.match(status.reason, /macOS/);
});

test("getCodexIsolationStatus reports boundaryVerified true on a supported macOS host", async () => {
  const status = await getCodexIsolationStatus({ platform: "darwin", access: async () => {} });
  assert.equal(status.available, true);
  assert.equal(status.boundaryVerified, true);
  assert.equal(status.reason, null);
});

test("buildCodexSandboxProfile denies by default and scopes reads/writes to the snapshot root and codexHome", async () => {
  const profile = await buildCodexSandboxProfile(
    { snapshotRoot: "/tmp/kairo-snap-1", codexHome: "/Users/kal-el/.codex" },
    { realpath: async (p) => p } // no symlink resolution needed for this assertion
  );
  assert.match(profile, /\(deny default\)/);
  assert.match(profile, /\(subpath "\/tmp\/kairo-snap-1"\)/);
  assert.match(profile, /\(subpath "\/Users\/kal-el\/\.codex"\)/);
  assert.match(profile, /\(allow network\*\)/);

  const [readBlock, writeBlock] = profile.split("(allow file-write*");
  assert.match(readBlock, /\(subpath "\/Users\/kal-el\/\.codex"\)/, "CODEX_HOME must be readable");
  assert.match(writeBlock, /\(subpath "\/Users\/kal-el\/\.codex"\)/, "CODEX_HOME must ALSO be writable — Codex's own app-server client fails to initialize (Operation not permitted) without write access to it too, verified empirically against the real CLI, not just read");
});

test("buildCodexSandboxProfile also allows the real (symlink-resolved) form of a path, not just the literal one given", async () => {
  const profile = await buildCodexSandboxProfile(
    { snapshotRoot: "/tmp/kairo-snap-2" },
    { realpath: async (p) => (p === "/tmp/kairo-snap-2" ? "/private/tmp/kairo-snap-2" : p) }
  );
  assert.match(profile, /\(subpath "\/tmp\/kairo-snap-2"\)/);
  assert.match(profile, /\(subpath "\/private\/tmp\/kairo-snap-2"\)/);
});

test("runCodexSandboxedBootstrap fails closed with isolation_unavailable on an unsupported platform — never a silent fallback", async () => {
  const result = await bootstrap({
    question: "q", snapshotRoot: "/tmp/x", deps: { platform: "linux" }
  });
  assert.equal(result.status, "error");
  assert.equal(result.error, "isolation_unavailable");
  assert.equal(result.isolation.available, false);
});

test("runCodexSandboxedBootstrap wraps codex in sandbox-exec with its own sandbox disabled, and returns the real answer", async () => {
  const seenArgs = [];
  const spawn = (cmd, args) => {
    seenArgs.push([cmd, args]);
    const outFileIndex = args.indexOf("-o") + 1;
    const outFile = args[outFileIndex];
    const child = new EventEmitter();
    child.stdin = { end() {} };
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setTimeout(async () => {
      await writeFile(outFile, "Real answer.\n", "utf8");
      child.emit("close", 0);
    }, 0);
    return child;
  };
  const result = await bootstrap({
    question: "Investigate this project.", model: "gpt-6", snapshotRoot: "/tmp/kairo-snap-3",
    spawn, deps: { platform: "darwin", access: async () => {}, realpath: async (p) => p }
  });
  assert.equal(result.status, "answered");
  assert.equal(result.answer, "Real answer.");
  assert.equal(result.isolation.available, true);

  const [cmd, args] = seenArgs[0];
  assert.equal(cmd, "sandbox-exec");
  assert.ok(args.includes("codex"));
  assert.ok(args.includes("exec"));
  assert.ok(args.includes("--dangerously-bypass-approvals-and-sandbox"), "Codex's own internal sandbox must be off so it never conflicts with the external sandbox-exec wrapper");
  assert.equal(args.includes("--sandbox"), false, "Codex's own (non-confining) --sandbox read-only must never be combined with the external wrapper");
  assert.ok(args.includes("--skip-git-repo-check"));
  assert.ok(args.includes("--ephemeral"));
  assert.equal(args.includes("--ignore-user-config"), false, "user config under CODEX_HOME must load inside the sandbox");
  assert.ok(args.includes("Investigate this project."));
});

test("runCodexSandboxedBootstrap fails closed to error when the output file is never written", async () => {
  const spawn = () => {
    const child = new EventEmitter();
    child.stdin = { end() {} };
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setTimeout(() => child.emit("close", 0), 0);
    return child;
  };
  const result = await bootstrap({
    question: "q", snapshotRoot: "/tmp/kairo-snap-4",
    spawn, deps: { platform: "darwin", access: async () => {} }
  });
  assert.equal(result.status, "error");
});

test("runCodexSandboxedBootstrap reports real captured stderr — never a raw ENOENT — when the output file is missing", async () => {
  const spawn = () => {
    const child = new EventEmitter();
    child.stdin = { end() {} };
    child.stderr = new EventEmitter();
    child.kill = () => {};
    child.stderr = new EventEmitter();
    setTimeout(() => {
      child.stderr.emit("data", Buffer.from("codex: rate limit exceeded\n"));
      child.emit("close", 1);
    }, 0);
    return child;
  };
  const result = await bootstrap({
    question: "q", snapshotRoot: "/tmp/kairo-snap-4b",
    spawn, deps: { platform: "darwin", access: async () => {} }
  });
  assert.equal(result.status, "error");
  assert.match(result.error, /rate limit exceeded/, "must surface the real stderr, not a bare ENOENT");
  assert.doesNotMatch(result.error, /ENOENT/);
});

test("runCodexSandboxedBootstrap falls back to an honest exit-code message when the output file is missing and stderr is empty", async () => {
  const spawn = () => {
    const child = new EventEmitter();
    child.stdin = { end() {} };
    child.stderr = new EventEmitter();
    child.kill = () => {};
    child.stderr = new EventEmitter();
    setTimeout(() => child.emit("close", 7), 0);
    return child;
  };
  const result = await bootstrap({
    question: "q", snapshotRoot: "/tmp/kairo-snap-4c",
    spawn, deps: { platform: "darwin", access: async () => {} }
  });
  assert.equal(result.status, "error");
  assert.match(result.error, /exited 7 without writing its output file/);
  assert.doesNotMatch(result.error, /ENOENT/);
});

test("runCodexSandboxedBootstrap scrubs the child's env — a real secret in Kairo's own process env must never reach it", async () => {
  let seenEnv;
  const spawn = (cmd, args, options) => {
    seenEnv = options.env;
    const outFileIndex = args.indexOf("-o") + 1;
    const outFile = args[outFileIndex];
    const child = new EventEmitter();
    child.stdin = { end() {} };
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setTimeout(async () => { await writeFile(outFile, "ok\n", "utf8"); child.emit("close", 0); }, 0);
    return child;
  };
  await bootstrap({
    question: "q", snapshotRoot: "/tmp/kairo-snap-5",
    sourceEnv: { PATH: "/usr/bin", REAL_SECRET_TOKEN: "sk-should-never-leak" },
    spawn, deps: { platform: "darwin", access: async () => {} }
  });
  assert.equal(seenEnv.PATH, "/usr/bin");
  assert.equal(seenEnv.REAL_SECRET_TOKEN, undefined);
});

test("runCodexSandboxedBootstrap cleans up its temp profile/output directory on both success and failure", async () => {
  const capturedDirs = [];
  const capturingMkdtemp = async (...args) => {
    const { mkdtemp } = await import("node:fs/promises");
    const dir = await mkdtemp(...args);
    capturedDirs.push(dir);
    return dir;
  };
  const spawnFail = () => { throw new Error("spawn failed"); };
  await bootstrap({
    question: "q", snapshotRoot: "/tmp/kairo-snap-6",
    spawn: spawnFail, deps: { platform: "darwin", access: async () => {}, mkdtemp: capturingMkdtemp }
  });
  assert.equal(capturedDirs.length, 1);
  const { existsSync } = await import("node:fs");
  assert.equal(existsSync(capturedDirs[0]), false, "the temp working dir must be removed even after a spawn failure");
});

test("resolveCodexHome: explicit non-empty arg wins over sourceEnv.CODEX_HOME and the default", () => {
  const resolved = resolveCodexHome({
    codexHome: "/explicit/codex-home",
    sourceEnv: { CODEX_HOME: "/env/codex-home" }
  });
  assert.equal(resolved, "/explicit/codex-home");
});

test("resolveCodexHome: falls back to a non-empty sourceEnv.CODEX_HOME when no explicit arg is given", () => {
  const resolved = resolveCodexHome({ sourceEnv: { CODEX_HOME: "/env/codex-home" } });
  assert.equal(resolved, "/env/codex-home");
});

test("resolveCodexHome: falls back to ~/.codex when neither an explicit arg nor a non-empty env var is set", () => {
  const resolved = resolveCodexHome({ sourceEnv: {} });
  assert.equal(resolved, join(homedir(), ".codex"));

  const resolvedEmptyEnv = resolveCodexHome({ sourceEnv: { CODEX_HOME: "" } });
  assert.equal(resolvedEmptyEnv, join(homedir(), ".codex"));
});

test("runCodexSandboxedBootstrap: a custom sourceEnv.CODEX_HOME is used for BOTH the SBPL profile and the child env", async () => {
  let seenEnv;
  const spawn = (cmd, args, options) => {
    seenEnv = options.env;
    const outFileIndex = args.indexOf("-o") + 1;
    const outFile = args[outFileIndex];
    const child = new EventEmitter();
    child.stdin = { end() {} };
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setTimeout(async () => { await writeFile(outFile, "ok\n", "utf8"); child.emit("close", 0); }, 0);
    return child;
  };
  let seenProfile;
  const writeFileDep = async (path, contents, encoding) => {
    if (path.endsWith(".sb")) seenProfile = contents;
    return writeFile(path, contents, encoding);
  };
  await bootstrap({
    question: "q", snapshotRoot: "/tmp/kairo-snap-7",
    sourceEnv: { PATH: "/usr/bin", CODEX_HOME: "/env/codex-home" },
    spawn, deps: { platform: "darwin", access: async () => {}, realpath: async (p) => p, writeFile: writeFileDep }
  });
  assert.equal(seenEnv.CODEX_HOME, "/env/codex-home", "child env must use the same CODEX_HOME the profile was built with");
  assert.match(seenProfile, /\(subpath "\/env\/codex-home"\)/, "the SBPL profile must confine to the SAME CODEX_HOME the child env uses");
});

test("runCodexSandboxedBootstrap: an explicit codexHome arg wins over sourceEnv.CODEX_HOME and reaches the child env", async () => {
  let seenEnv;
  let seenProfile;
  const spawn = (cmd, args, options) => {
    seenEnv = options.env;
    const outFileIndex = args.indexOf("-o") + 1;
    const outFile = args[outFileIndex];
    const child = new EventEmitter();
    child.stdin = { end() {} };
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setTimeout(async () => { await writeFile(outFile, "ok\n", "utf8"); child.emit("close", 0); }, 0);
    return child;
  };
  const writeFileDep = async (path, contents, encoding) => {
    if (path.endsWith(".sb")) seenProfile = contents;
    return writeFile(path, contents, encoding);
  };
  await bootstrap({
    question: "q", snapshotRoot: "/tmp/kairo-snap-8", codexHome: "/explicit/codex-home",
    sourceEnv: { PATH: "/usr/bin", CODEX_HOME: "/env/codex-home" },
    spawn, deps: { platform: "darwin", access: async () => {}, realpath: async (p) => p, writeFile: writeFileDep }
  });
  assert.equal(seenEnv.CODEX_HOME, "/explicit/codex-home");
  assert.match(seenProfile, /\(subpath "\/explicit\/codex-home"\)/);
  assert.doesNotMatch(seenProfile, /\/env\/codex-home/);
});

test("runCodexSandboxedBootstrap: defaults CODEX_HOME to ~/.codex in the child env when neither arg nor env var is set", async () => {
  let seenEnv;
  const spawn = (cmd, args, options) => {
    seenEnv = options.env;
    const outFileIndex = args.indexOf("-o") + 1;
    const outFile = args[outFileIndex];
    const child = new EventEmitter();
    child.stdin = { end() {} };
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setTimeout(async () => { await writeFile(outFile, "ok\n", "utf8"); child.emit("close", 0); }, 0);
    return child;
  };
  // The default Codex home follows HOME, so HOME is a temporary directory for this call and restored afterwards.
  const tempHome = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), "kairo-sandbox-home-")));
  const snapshotRoot = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), "kairo-sandbox-snap-")));
  const previousHome = process.env.HOME;
  process.env.HOME = tempHome;
  try {
    await runCodexSandboxedBootstrap({
      question: "q", snapshotRoot,
      sourceEnv: { PATH: "/usr/bin" },
      spawn, deps: { platform: "darwin", access: async () => {}, realpath: async (p) => p }
    });
    assert.equal(seenEnv.CODEX_HOME, join(homedir(), ".codex"));
    assert.equal(seenEnv.CODEX_HOME, join(tempHome, ".codex"));
  } finally {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    rmSync(tempHome, { recursive: true, force: true });
    rmSync(snapshotRoot, { recursive: true, force: true });
  }
});

test("runCodexSandboxedBootstrap: profile contains both the literal and realpath forms of a symlinked CODEX_HOME", async () => {
  let seenProfile;
  const spawn = (cmd, args) => {
    const outFileIndex = args.indexOf("-o") + 1;
    const outFile = args[outFileIndex];
    const child = new EventEmitter();
    child.stdin = { end() {} };
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setTimeout(async () => { await writeFile(outFile, "ok\n", "utf8"); child.emit("close", 0); }, 0);
    return child;
  };
  const writeFileDep = async (path, contents, encoding) => {
    if (path.endsWith(".sb")) seenProfile = contents;
    return writeFile(path, contents, encoding);
  };
  const realpathDep = async (p) => (p === "/env/codex-home" ? "/private/env/codex-home" : p);
  await bootstrap({
    question: "q", snapshotRoot: "/tmp/kairo-snap-10",
    sourceEnv: { PATH: "/usr/bin", CODEX_HOME: "/env/codex-home" },
    spawn, deps: { platform: "darwin", access: async () => {}, realpath: realpathDep, writeFile: writeFileDep }
  });
  assert.match(seenProfile, /\(subpath "\/env\/codex-home"\)/);
  assert.match(seenProfile, /\(subpath "\/private\/env\/codex-home"\)/);
});

test("runCodexSandboxedBootstrap: spawn is invoked with a piped stdin and the child's stdin is closed", async () => {
  let seenOptions;
  let stdinEnded = false;
  const spawn = (cmd, args, options) => {
    seenOptions = options;
    const outFileIndex = args.indexOf("-o") + 1;
    const outFile = args[outFileIndex];
    const child = new EventEmitter();
    child.stdin = { end() { stdinEnded = true; } };
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setTimeout(async () => { await writeFile(outFile, "ok\n", "utf8"); child.emit("close", 0); }, 0);
    return child;
  };
  await bootstrap({
    question: "q", snapshotRoot: "/tmp/kairo-snap-11",
    spawn, deps: { platform: "darwin", access: async () => {}, realpath: async (p) => p }
  });
  assert.equal(seenOptions.stdio[0], "pipe");
  assert.equal(stdinEnded, true);
});

test("runCodexSandboxedBootstrap: timeout error includes captured stderr, not just the bare timeout message", async () => {
  const spawn = () => {
    const child = new EventEmitter();
    child.stdin = { end() {} };
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setTimeout(() => {
      child.stderr.emit("data", Buffer.from("codex: waiting on approval that will never come\n"));
    }, 0);
    // never emits "close" — simulates a hang
    return child;
  };
  const result = await bootstrap({
    question: "q", snapshotRoot: "/tmp/kairo-snap-12", timeoutMs: 20,
    spawn, deps: { platform: "darwin", access: async () => {} }
  });
  assert.equal(result.status, "error");
  assert.match(result.error, /sandboxed codex exec timed out/);
  assert.match(result.error, /waiting on approval that will never come/, "the timeout error must include captured stderr, not drop it");
});

test("runCodexSandboxedBootstrap: a multiline config error on stderr with no output file surfaces the full stderr, not just the first line", async () => {
  const stderrText = "Error: failed to load configuration\ncaused by: invalid TOML at line 3\ncaused by: unexpected character '#'";
  const spawn = () => {
    const child = new EventEmitter();
    child.stdin = { end() {} };
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setTimeout(() => {
      child.stderr.emit("data", Buffer.from(stderrText));
      child.emit("close", 1);
    }, 0);
    return child;
  };
  const result = await bootstrap({
    question: "q", snapshotRoot: "/tmp/kairo-snap-13",
    spawn, deps: { platform: "darwin", access: async () => {} }
  });
  assert.equal(result.status, "error");
  assert.match(result.error, /invalid TOML at line 3/);
  assert.match(result.error, /unexpected character '#'/);
});

test("buildCodexSandboxProfile allows read-only cfprefs shm for the dynamic uid and the daemon, nothing broader", async () => {
  const profile = await buildCodexSandboxProfile(
    { snapshotRoot: "/tmp/kairo-snap-shm", codexHome: "/Users/x/.codex" },
    { realpath: async (p) => p, getuid: () => 4242 }
  );
  assert.ok(
    profile.includes('(allow ipc-posix-shm-read-data (ipc-posix-name "apple.cfprefs.4242v1") (ipc-posix-name "apple.cfprefs.daemonv1"))'),
    "exact read-only cfprefs rule with the dynamic uid and the daemon name"
  );
  assert.doesNotMatch(profile, /ipc-posix-shm-write/, "no shm write variant");
  assert.doesNotMatch(profile, /ipc-posix-name-(prefix|regex)/, "no prefix/regex shm matcher");
  assert.doesNotMatch(profile, /ipc-posix-shm(?!-read-data)/, "only the read-data shm operation appears");
  assert.equal((profile.match(/ipc-posix-name/g) ?? []).length, 2, "exactly two shm names");
  assert.doesNotMatch(profile, /\*\)?\s*\(ipc-posix-name/, "no wildcard on the shm operation");
});

test("buildCodexSandboxProfile omits the uid-specific cfprefs name when getuid is unavailable, never hardcoding a uid", async () => {
  const profile = await buildCodexSandboxProfile(
    { snapshotRoot: "/tmp/kairo-snap-nouid", codexHome: "/Users/x/.codex" },
    { realpath: async (p) => p, getuid: undefined }
  );
  assert.ok(profile.includes('(allow ipc-posix-shm-read-data (ipc-posix-name "apple.cfprefs.daemonv1"))'));
  assert.doesNotMatch(profile, /apple\.cfprefs\.\d/);
});

// Finding 10: the bypass launch must never make Codex persist trust for the snapshot directory.
function trustWorld() {
  const root = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), "kairo-sandbox-trust-")));
  const snapshotRoot = join(root, "snap");
  mkdirSync(join(snapshotRoot, ".codex"), { recursive: true });
  const codexHome = join(root, "codex-home");
  mkdirSync(codexHome);
  return { root, snapshotRoot, codexHome };
}
function trustSpawn(seen) {
  return (cmd, args) => {
    seen.push(args);
    const out = args[args.indexOf("-o") + 1];
    const child = new EventEmitter();
    child.stdin = { end() {} };
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setTimeout(async () => { await writeFile(out, "ok\n", "utf8"); child.emit("close", 0); }, 0);
    return child;
  };
}
const trustDeps = { platform: "darwin", access: async () => {} };

test("runCodexSandboxedBootstrap: a snapshot without a trust decision gets the untrusted override before exec and the Codex config is never written", async () => {
  const w = trustWorld();
  try {
    const seen = [];
    const result = await runCodexSandboxedBootstrap({ question: "q", snapshotRoot: w.snapshotRoot, codexHome: w.codexHome, spawn: trustSpawn(seen), deps: trustDeps });
    assert.equal(result.status, "answered");
    const args = seen[0];
    const at = args.indexOf("codex");
    assert.deepEqual(args.slice(at, at + 4), ["codex", "-c", `projects={"${w.snapshotRoot}"={trust_level="untrusted"}}`, "exec"]);
    assert.deepEqual(readdirSync(w.codexHome), [], "Kairo never writes the Codex home");
  } finally { rmSync(w.root, { recursive: true, force: true }); }
});

test("runCodexSandboxedBootstrap: an existing trust decision is respected and nothing is added before exec", async () => {
  const w = trustWorld();
  try {
    const config = `[projects."${w.snapshotRoot}"]\ntrust_level = "trusted"\n`;
    writeFileSync(join(w.codexHome, "config.toml"), config);
    const seen = [];
    const result = await runCodexSandboxedBootstrap({ question: "q", snapshotRoot: w.snapshotRoot, codexHome: w.codexHome, spawn: trustSpawn(seen), deps: trustDeps });
    assert.equal(result.status, "answered");
    const args = seen[0];
    assert.equal(args[args.indexOf("codex") + 1], "exec");
    assert.equal(readFileSync(join(w.codexHome, "config.toml"), "utf8"), config);
  } finally { rmSync(w.root, { recursive: true, force: true }); }
});

test("runCodexSandboxedBootstrap: an unreadable trust state refuses the launch and spawns nothing", async () => {
  const w = trustWorld();
  try {
    writeFileSync(join(w.codexHome, "config.toml"), "[projects\n");
    const seen = [];
    const result = await runCodexSandboxedBootstrap({ question: "q", snapshotRoot: w.snapshotRoot, codexHome: w.codexHome, spawn: trustSpawn(seen), deps: trustDeps });
    assert.equal(result.status, "error");
    assert.match(result.error, /did not assume trust/i);
    assert.equal(seen.length, 0);
  } finally { rmSync(w.root, { recursive: true, force: true }); }
});

test("runCodexSandboxedBootstrap: the child receives the Codex home the trust lookup read", async () => {
  const w = trustWorld();
  try {
    writeFileSync(join(w.codexHome, "config.toml"), `[projects."${w.snapshotRoot}"]\ntrust_level = "trusted"\n`);
    let seenEnv;
    const seen = [];
    const spawnCapturingEnv = (cmd, args, options) => { seenEnv = options.env; return trustSpawn(seen)(cmd, args, options); };
    // the process environment points at a decoy home with no decision: it must not be what is read
    const decoy = join(w.root, "decoy");
    mkdirSync(decoy);
    const result = await runCodexSandboxedBootstrap({ question: "q", snapshotRoot: w.snapshotRoot, codexHome: w.codexHome, sourceEnv: { PATH: "/usr/bin", CODEX_HOME: decoy }, spawn: spawnCapturingEnv, deps: trustDeps });
    assert.equal(result.status, "answered");
    assert.equal(seenEnv.CODEX_HOME, w.codexHome);
    assert.equal(seen[0][seen[0].indexOf("codex") + 1], "exec", "the decision in the home the child receives was respected");
  } finally { rmSync(w.root, { recursive: true, force: true }); }
});

test("runCodexSandboxedBootstrap: the trust lookup runs after the awaited preparation, right before the spawn", async () => {
  const w = trustWorld();
  try {
    const seen = [];
    // another process records a decision while the launcher is still preparing (the profile write is an awaited step)
    const writeFileDep = async (path, contents, encoding) => {
      await writeFile(path, contents, encoding);
      if (path.endsWith(".sb")) writeFileSync(join(w.codexHome, "config.toml"), `[projects."${w.snapshotRoot}"]\ntrust_level = "untrusted"\n`);
    };
    const result = await runCodexSandboxedBootstrap({ question: "q", snapshotRoot: w.snapshotRoot, codexHome: w.codexHome, spawn: trustSpawn(seen), deps: { ...trustDeps, writeFile: writeFileDep } });
    assert.equal(result.status, "answered");
    assert.equal(seen[0][seen[0].indexOf("codex") + 1], "exec", "the state read at launch time decided, not a stale earlier read");
  } finally { rmSync(w.root, { recursive: true, force: true }); }
});

// ---- second correction batch: directory and environment binding in the sandbox launcher

test("runCodexSandboxedBootstrap: a snapshot path with a link and a dot-dot is looked up and spawned as the directory a chdir reaches", async () => {
  const w = trustWorld();
  try {
    const { symlinkSync } = await import("node:fs");
    mkdirSync(join(w.root, "B", "sub"), { recursive: true });
    mkdirSync(join(w.root, "A"));
    symlinkSync(join(w.root, "B", "sub"), join(w.root, "A", "link"));
    writeFileSync(join(w.codexHome, "config.toml"), `[projects."${join(w.root, "A")}"]\ntrust_level = "trusted"\n`);
    let seenOptions;
    const seen = [];
    const spawnCapturing = (cmd, args, options) => { seenOptions = options; return trustSpawn(seen)(cmd, args, options); };
    const result = await runCodexSandboxedBootstrap({ question: "q", snapshotRoot: `${join(w.root, "A", "link")}/..`, codexHome: w.codexHome, spawn: spawnCapturing, deps: trustDeps });
    assert.equal(result.status, "answered");
    const args = seen[0];
    const at = args.indexOf("codex");
    assert.deepEqual(args.slice(at, at + 4), ["codex", "-c", `projects={"${join(w.root, "B")}"={trust_level="untrusted"}}`, "exec"]);
    assert.equal(seenOptions.cwd, join(w.root, "B"));
  } finally { rmSync(w.root, { recursive: true, force: true }); }
});

test("runCodexSandboxedBootstrap: the default Codex home comes from the HOME of the source environment, and the child gets the home that was read", async () => {
  const w = trustWorld();
  try {
    const childHome = join(w.root, "child-home");
    mkdirSync(join(childHome, ".codex"), { recursive: true });
    writeFileSync(join(childHome, ".codex", "config.toml"), `[projects."${w.snapshotRoot}"]\ntrust_level = "trusted"\n`);
    let seenEnv;
    const seen = [];
    const spawnCapturing = (cmd, args, options) => { seenEnv = options.env; return trustSpawn(seen)(cmd, args, options); };
    const result = await runCodexSandboxedBootstrap({ question: "q", snapshotRoot: w.snapshotRoot, sourceEnv: { PATH: "/usr/bin", HOME: childHome }, spawn: spawnCapturing, deps: trustDeps });
    assert.equal(result.status, "answered");
    assert.equal(seenEnv.CODEX_HOME, join(childHome, ".codex"));
    assert.equal(seenEnv.HOME, childHome);
    assert.equal(seen[0][seen[0].indexOf("codex") + 1], "exec", "the decision in that home was respected");
  } finally { rmSync(w.root, { recursive: true, force: true }); }
});

// ---- third correction batch, point 2: the Codex home is resolved once, as the kernel resolves it

test("resolveCodexHome never normalizes dot-dot lexically: the HOME of the environment is concatenated as given", () => {
  const home = "/some/where/link/..";
  assert.equal(resolveCodexHome({ sourceEnv: { HOME: home } }), `${home}/.codex`);
  assert.equal(resolveCodexHome({ sourceEnv: { CODEX_HOME: "/x/link/../h" } }), "/x/link/../h", "a set CODEX_HOME is used as given");
  assert.equal(resolveCodexHome({ codexHome: "/explicit/home", sourceEnv: { HOME: home } }), "/explicit/home");
});

test("runCodexSandboxedBootstrap: a HOME with a link and a dot-dot reads and passes on the Codex home a chdir would reach", async () => {
  const w = trustWorld();
  try {
    mkdirSync(join(w.root, "B", "sub"), { recursive: true });
    mkdirSync(join(w.root, "B", ".codex"));
    mkdirSync(join(w.root, "A", ".codex"), { recursive: true });
    symlinkSync(join(w.root, "B", "sub"), join(w.root, "A", "link"));
    // lexically (A) the project is trusted; for the kernel (B) it has no decision
    writeFileSync(join(w.root, "A", ".codex", "config.toml"), `[projects."${w.snapshotRoot}"]\ntrust_level = "trusted"\n`);
    const supplied = `${join(w.root, "A", "link")}/..`;
    let seenEnv;
    const seen = [];
    const spawnCapturing = (cmd, args, options) => { seenEnv = options.env; return trustSpawn(seen)(cmd, args, options); };
    const result = await runCodexSandboxedBootstrap({ question: "q", snapshotRoot: w.snapshotRoot, sourceEnv: { PATH: "/usr/bin", HOME: supplied }, spawn: spawnCapturing, deps: trustDeps });
    assert.equal(result.status, "answered");
    assert.equal(seenEnv.CODEX_HOME, `${supplied}/.codex`, "the child gets the home string that was read, unnormalized");
    const args = seen[0];
    const at = args.indexOf("codex");
    assert.deepEqual(args.slice(at, at + 4), ["codex", "-c", `projects={"${w.snapshotRoot}"={trust_level="untrusted"}}`, "exec"], "the decision of the real home (none) was used");
  } finally { rmSync(w.root, { recursive: true, force: true }); }
});

test("runCodexSandboxedBootstrap: an explicit relative Codex home is refused, never resolved a second time into a different home", async () => {
  const w = trustWorld();
  try {
    const seen = [];
    const result = await runCodexSandboxedBootstrap({ question: "q", snapshotRoot: w.snapshotRoot, codexHome: "relative-home", spawn: trustSpawn(seen), deps: trustDeps });
    assert.equal(result.status, "error");
    assert.equal(seen.length, 0);
  } finally { rmSync(w.root, { recursive: true, force: true }); }
});
