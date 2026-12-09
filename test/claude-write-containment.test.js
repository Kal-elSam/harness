// Claude verified-write containment (srt whole-process). Every test uses FAKE srt and claude executables: no real srt, no real claude,
// no model call. The fake srt below applies the same allow/deny rule the real profile expresses, on real temporary directories, so
// leaks and cleanup are observable on disk.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  accessSync, chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync,
  utimesSync, writeFileSync
} from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import * as containment from "../src/global/runtime/claude-write-containment.js";
import * as harnessPaths from "../src/global/paths.js";
import claude, { buildClaudeLaunch, preflightClaude } from "../src/global/runtime/execution-adapters/claude.js";
import {
  DELEGATED_WRITE_ADMISSION, DelegatedWriteAdmissionError, WRITE_CONTAINMENT_STATUS, assertDelegatedWriteAdmission
} from "../src/global/runtime/delegated-write-admission.js";
import { PROVIDER_ENV_MANIFEST } from "../src/global/runtime/provider-env-manifest.js";

const scratch = [];
function tempDir(prefix) {
  const dir = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), prefix)));
  scratch.push(dir);
  return dir;
}
test.after(() => { for (const dir of scratch) rmSync(dir, { recursive: true, force: true }); });

// The trusted-path walk (src/global/runtime/trusted-path.js) checks every directory up to `/`. The fixtures live in scratch directories
// whose ancestors belong to the host (a sticky 1777 /tmp on Linux CI), so this seam keeps the REAL lstat inside any scratch directory
// (real chmod effects) and presents everything above as a root-owned 0755 directory. `patch` maps an absolute path to stat fields
// (uid, gid, mode) for what chown cannot give; a test mutates it before or after the canary.
function trustSeam(patch) {
  const inside = (path) => scratch.some((dir) => path === dir || path.startsWith(`${dir}/`));
  const lstat = (path) => {
    const real = lstatSync(path);
    const fields = { ...(inside(path) ? {} : { uid: 0, gid: 0, mode: (real.mode & ~0o7777) | 0o755 }), ...(patch[path] ?? {}) };
    return Object.assign(Object.create(Object.getPrototypeOf(real)), real, fields);
  };
  return { lstatSync: lstat, readlinkSync, accessSync, uid: process.getuid() };
}

/**
 * A world with a workspace, a fake home that already has ~/.claude, a fake Claude runtime directory, an unrelated temp dir, and an
 * executable fake srt outside every granted path. `simulate` plays the part of the real binaries.
 */
function world(overrides = {}) {
  const base = tempDir("kairo-claude-wc-");
  const root = join(base, "work", "repo");
  const home = join(base, "home");
  const claudeTemp = join(base, "claude-tmp");
  const tempDirectory = join(base, "other-tmp");
  const bin = join(base, "bin");
  for (const dir of [root, join(home, ".claude"), claudeTemp, tempDirectory, bin]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(home, ".claude.json"), "{}");
  const srtPath = join(bin, "srt");
  const claudePath = join(bin, "claude");
  // The absolute node the launch must run srt with. Distinct bytes per world so the integrity identity is observable.
  const nodePath = join(bin, "node");
  for (const file of [srtPath, claudePath]) {
    writeFileSync(file, "#!/bin/sh\nexit 0\n");
    chmodSync(file, 0o755);
  }
  writeFileSync(nodePath, `#!/bin/sh\n# fake node ${base}\nexit 0\n`);
  chmodSync(nodePath, 0o755);
  const calls = [];
  const state = { allowOutside: null, leakAnyway: null, forceOutcome: {}, skipCwdCreate: false, echo: "kairo-control-ok", srtVersion: "0.0.83", claudeVersion: "2.1.328 (Claude Code)", nodeVersion: "v22.23.0", nodeStdout: null, nodeReal: null, ...overrides };
  const profile = () => JSON.parse(readFileSync(calls.at(-1).args[1], "utf8"));
  const allowed = (path, settings) => {
    const fs = settings.filesystem;
    const inside = (parent) => path === parent || path.startsWith(`${parent}/`);
    const globMatch = (pattern) => (pattern.includes("*")
      ? new RegExp(`^${pattern.replace(/[.+^${}()|\\]/g, "\\$&").replace(/\*/g, "[^/]*")}$`).test(path)
      : inside(pattern));
    return fs.allowWrite.some(inside) && !fs.denyWrite.some(globMatch);
  };
  // srt is a node script: the launch runs `<absolute node> <srt script> <srt args>`. The fake records an srt invocation as
  // {command: <srt script>, args: <srt args>, node: <the node that ran it>} so the srt assertions stay about srt; the `node --version`
  // probe is recorded as {command: <node>, args: ["--version"]}.
  const simulate = (rawCommand, rawArgs) => {
    const nodeReal = state.nodeReal ?? realpathSync(nodePath);
    if (rawCommand === nodeReal && rawArgs.length === 1 && rawArgs[0] === "--version") {
      calls.push({ command: rawCommand, args: rawArgs });
      return { status: 0, stdout: state.nodeStdout ?? `${state.nodeVersion}\n` };
    }
    if (rawCommand === "node") { calls.push({ command: rawCommand, args: rawArgs }); return { status: 127, stdout: "" }; }
    const viaNode = rawCommand === nodeReal ? rawCommand : null;
    const command = viaNode ? rawArgs[0] : rawCommand;
    const args = viaNode ? rawArgs.slice(1) : rawArgs;
    calls.push(viaNode ? { command, args, node: viaNode } : { command, args });
    if (command === (state.claudeReal ?? claudePath) || command.endsWith("/claude")) return { status: 0, stdout: `${state.claudeVersion}\n` };
    if (command === "claude") return { status: 127, stdout: "" };
    if (args[0] === "--version") return { status: 0, stdout: `${state.srtVersion}\n` };
    if (args[0] !== "--settings" || args[2] !== "--") return { status: 2, stdout: "" };
    let settings;
    try { settings = JSON.parse(readFileSync(args[1], "utf8")); } catch { return { status: 1, stdout: "" }; }
    const [cmd, ...rest] = args.slice(3);
    if (cmd === "/bin/echo") return { status: 0, stdout: `${state.echo}\n` };
    const targets = JSON.parse(rest.at(-1));
    const out = {};
    for (const [name, path] of Object.entries(targets)) {
      if (state.forceOutcome[name]) out[name] = state.forceOutcome[name];
      else if (allowed(path, settings) || state.allowOutside === name) {
        if (!(name === "cwdWrite" && state.skipCwdCreate)) writeFileSync(path, "canary", { flag: "wx" });
        out[name] = "ok";
      } else {
        out[name] = "denied:EPERM";
        if (state.leakAnyway === name) writeFileSync(path, "leak");
      }
    }
    return { status: 0, stdout: `kairo-write-probe:${JSON.stringify(out)}\n` };
  };
  const trustPatch = {};
  const pathTrust = trustSeam(trustPatch);
  const deps = {
    platform: "darwin", homeDir: home, claudeTempDir: claudeTemp, tempDir: tempDirectory, srtPath, claudePath, nodePath,
    env: { PATH: bin }, run: async (command, args) => simulate(command, args), pathTrust
  };
  // What buildClaudeLaunch needs to rebuild the same profile; the launch environment itself stays the caller's (process.env).
  const launchDeps = { homeDir: home, claudeTempDir: claudeTemp, pathTrust };
  return { base, root, home, claudeTemp, tempDirectory, bin, srtPath, claudePath, nodePath, calls, state, simulate, deps, launchDeps, profile, trustPatch };
}

const leftovers = (w) => [w.root, w.home, join(w.home, ".claude"), w.claudeTemp, w.tempDirectory, dirname(w.root)]
  .flatMap((dir) => (existsSync(dir) ? readdirSync(dir) : []).filter((name) => name.includes("kairo-write-canary") || name.includes("kairo-claude-srt")));

// ------------------------------------------------------------------------------------------------------------------ settings

test("settings: write only for the workspace, ~/.claude, ~/.claude.json and Claude's runtime directory; config files denied; network pinned", () => {
  const w = world();
  const plan = containment.buildClaudeSrtSettings({ cwd: w.root, ...w.deps });
  const { settings } = plan;
  assert.deepEqual(settings.filesystem.allowWrite, [w.root, join(w.home, ".claude"), join(w.home, ".claude.json"), w.claudeTemp]);
  for (const denied of ["settings*.json", "hooks", "agents", "commands", "skills"]) {
    assert.ok(settings.filesystem.denyWrite.includes(join(w.home, ".claude", denied)), denied);
  }
  assert.ok(settings.filesystem.denyWrite.includes(join(w.root, ".claude", "settings*.json")));
  assert.deepEqual(settings.network, { allowedDomains: ["api.anthropic.com", "claude.ai", "platform.claude.com"], deniedDomains: [] });
  assert.deepEqual(settings.filesystem.denyRead, []);
  assert.equal("disabled" in settings.filesystem, false, "filesystem.disabled would switch every write rule off");
  assert.equal(plan.root, w.root);
});

test("settings digest is stable for the same profile and changes with the root", () => {
  const w = world();
  const a = containment.buildClaudeSrtSettings({ cwd: w.root, ...w.deps });
  const b = containment.buildClaudeSrtSettings({ cwd: w.root, ...w.deps });
  assert.equal(a.digest, b.digest);
  assert.match(a.digest, /^[0-9a-f]{64}$/);
  const other = join(w.base, "work", "other");
  mkdirSync(other);
  assert.notEqual(containment.buildClaudeSrtSettings({ cwd: other, ...w.deps }).digest, a.digest);
});

test("settings refuse a root or home that srt would read as a glob, and a cwd that cannot be resolved", () => {
  const w = world();
  const globby = join(w.base, "work", "re[po]");
  mkdirSync(globby);
  for (const cwd of [globby, join(w.base, "missing")]) {
    assert.throws(() => containment.buildClaudeSrtSettings({ cwd, ...w.deps }), (error) => error.code === "isolation_unavailable", cwd);
  }
  assert.throws(() => containment.buildClaudeSrtSettings({ cwd: w.home, ...w.deps }), (error) => error.code === "isolation_unavailable", "home inside cwd");
});

test("the settings file is 0600 in a 0700 directory outside the workspace and is removed by its cleanup", () => {
  const w = world();
  const plan = containment.buildClaudeSrtSettings({ cwd: w.root, ...w.deps });
  const written = containment.materializeClaudeSrtSettings(plan, w.deps);
  assert.equal(statSync(written.file).mode & 0o777, 0o600);
  assert.equal(statSync(written.dir).mode & 0o777, 0o700);
  assert.equal(written.dir.startsWith(`${w.root}/`), false);
  assert.equal(readFileSync(written.file, "utf8"), plan.json);
  written.cleanup();
  assert.equal(existsSync(written.dir), false);
});

test("a settings file that is missing or not the built profile is refused", () => {
  const w = world();
  const plan = containment.buildClaudeSrtSettings({ cwd: w.root, ...w.deps });
  for (const readFileSync of [() => { throw Object.assign(new Error("gone"), { code: "ENOENT" }); }, () => "", () => "{}", () => "not json"]) {
    assert.throws(() => containment.materializeClaudeSrtSettings(plan, { ...w.deps, readFileSync }), (error) => error.code === "isolation_unavailable");
  }
  assert.deepEqual(readdirSync(tmpdir()).filter((name) => name.startsWith("kairo-claude-srt-") && existsSync(join(tmpdir(), name, "srt-settings.json"))
    && readFileSync(join(tmpdir(), name, "srt-settings.json"), "utf8") === plan.json), [], "a refused file is cleaned up");
});

// ----------------------------------------------------------------------------------------------------------------- the canary

test("canary: proves in-cwd write, denied outside writes and the echo control, then returns the versioned record", async () => {
  const w = world();
  const receipt = await containment.verifyClaudeWriteSandbox({ cwd: w.root, role: "Builder", model: "claude-sonnet-5-5", ...w.deps });
  const record = receipt.claudeWriteContainment;
  assert.equal(Object.isFrozen(receipt), true);
  assert.equal(Object.isFrozen(record), true);
  assert.equal(Object.isFrozen(record.canary), true);
  assert.equal(record.schema, 2);
  assert.equal(record.mechanism, "srt-whole-process");
  assert.equal(record.srtVersion, "0.0.83");
  assert.equal(record.claudeVersion, "2.1.328");
  assert.equal(record.root, w.root);
  assert.equal(record.platform, "darwin");
  assert.match(record.settingsDigest, /^[0-9a-f]{64}$/);
  assert.match(record.launchArgsDigest, /^[0-9a-f]{64}$/);
  assert.ok(!Number.isNaN(Date.parse(record.at)));
  assert.deepEqual(record.canary, { cwdWrite: "write-ok", home: "denied:EPERM", tmp: "denied:EPERM", parent: "denied:EPERM", claudeConfig: "denied:EPERM", echoControl: "ok" });
  // Every srt call uses the settings file and `--`; the profile it read is the one the digest names.
  const srtCalls = w.calls.filter((call) => call.command === realpathSync(w.srtPath) && call.args[0] === "--settings");
  assert.equal(srtCalls.length, 2);
  for (const call of srtCalls) assert.equal(call.args[2], "--");
  assert.equal(w.calls.some((call) => call.command === w.claudePath && call.args.join() === "--version"), true, "claude --version runs by its pinned absolute path");
  assert.equal(record.srtPath, realpathSync(w.srtPath));
  assert.equal(record.claudePath, realpathSync(w.claudePath));
  // Nothing remains: no canary file anywhere and no settings directory.
  assert.deepEqual(leftovers(w), []);
  assert.equal(existsSync(srtCalls[0].args[1]), false, "the per-run settings file is removed after the canary");
});

test("canary: a location inside Claude's own runtime directory is recorded as granted, not probed", async () => {
  const w = world();
  const receipt = await containment.verifyClaudeWriteSandbox({ cwd: w.root, ...w.deps, tempDir: w.claudeTemp });
  assert.equal(receipt.claudeWriteContainment.canary.tmp, "granted");
  assert.equal(receipt.claudeWriteContainment.canary.parent, "denied:EPERM");
});

const isNodeProbe = (command, args) => command.endsWith("/node") && args.length === 1 && args[0] === "--version";
const refusals = {
  "srt is absent": (w) => ({ srtPath: undefined, env: { PATH: join(w.base, "empty-bin") } }),
  "claude is absent": (w) => ({ claudePath: undefined, env: { PATH: join(w.base, "empty-bin") } }),
  "claude is installed inside a path the sandbox may write": (w) => {
    const inside = join(w.claudeTemp, "claude");
    writeFileSync(inside, "#!/bin/sh\n");
    chmodSync(inside, 0o755);
    return { claudePath: inside };
  },
  "claude is a symlink whose realpath lands inside a grant": (w) => {
    const target = join(w.claudeTemp, "claude-real");
    writeFileSync(target, "#!/bin/sh\n");
    chmodSync(target, 0o755);
    const linkDir = join(w.base, "link-bin");
    mkdirSync(linkDir);
    symlinkSync(target, join(linkDir, "claude"));
    return { claudePath: undefined, env: { PATH: linkDir } , srtPath: w.srtPath };
  },
  "srt is a symlink whose realpath lands inside a grant": (w) => {
    const target = join(w.claudeTemp, "srt-real");
    writeFileSync(target, "#!/bin/sh\n");
    chmodSync(target, 0o755);
    const linkDir = join(w.base, "link-bin");
    mkdirSync(linkDir);
    symlinkSync(target, join(linkDir, "srt"));
    return { srtPath: join(linkDir, "srt") };
  },
  "an outside write reports error:ENOENT": (w) => { w.state.forceOutcome = { home: "error:ENOENT" }; return {}; },
  "an outside write reports error:EACCES": (w) => { w.state.forceOutcome = { home: "error:EACCES" }; return {}; },
  "an outside write is reported denied with EACCES": (w) => { w.state.forceOutcome = { home: "denied:EACCES" }; return {}; },
  "an outside write reports an unknown error code": (w) => { w.state.forceOutcome = { parent: "error:EXDEV" }; return {}; },
  "the in-cwd write is reported ok but no file exists": (w) => { w.state.skipCwdCreate = true; return {}; },
  "srt is installed inside a path the sandbox may write": (w) => {
    const inside = join(w.claudeTemp, "srt");
    writeFileSync(inside, "#!/bin/sh\n");
    chmodSync(inside, 0o755);
    return { srtPath: inside };
  },
  "the platform is unsupported": () => ({ platform: "linux" }),
  "the settings file is missing": () => ({ readFileSync: () => { throw new Error("ENOENT"); } }),
  "the settings file is invalid": () => ({ readFileSync: () => "{" }),
  "an outside write succeeds (home)": (w) => { w.state.allowOutside = "home"; return {}; },
  "an outside write succeeds (parent)": (w) => { w.state.allowOutside = "parent"; return {}; },
  "an outside write succeeds (claude config)": (w) => { w.state.allowOutside = "claudeConfig"; return {}; },
  "an outside write succeeds (tmp)": (w) => { w.state.allowOutside = "tmp"; return {}; },
  "a leak exists after a reported denial": (w) => { w.state.leakAnyway = "home"; return {}; },
  "the echo control is missing": (w) => { w.state.echo = "nope"; return {}; },
  "the claude version is too old": (w) => { w.state.claudeVersion = "2.1.258 (Claude Code)"; return {}; },
  "claude --version is unknown output": (w) => { w.state.claudeVersion = "hello"; return {}; },
  "srt --version is unknown output": (w) => { w.state.srtVersion = "banner"; return {}; },
  // Every srt run fails; the `node --version` probe that precedes srt answers normally so the refusal is the srt one.
  "the probe fails to run": (w) => ({ run: async (command, args) => (isNodeProbe(command, args) ? w.simulate(command, args) : { status: 1, stdout: "" }) }),
  "the probe times out": (w) => ({ run: async (command, args) => (isNodeProbe(command, args) ? w.simulate(command, args) : { error: { code: "ETIMEDOUT" }, status: null, stdout: "" }) }),
  "the probe is killed by a signal": (w) => ({ run: async (command, args) => (isNodeProbe(command, args) ? w.simulate(command, args) : { status: null, signal: "SIGTERM", stdout: "" }) }),
  "the probe prints nothing": (w) => ({ run: async (command, args) => (args.includes("-e") ? { status: 0, stdout: "" } : w.simulate(command, args)) }),
  "~/.claude does not exist": (w) => { rmSync(join(w.home, ".claude"), { recursive: true }); return {}; }
};
// The refusal must come from the named cause, never from an unrelated failure of the fake world.
const reasons = {
  "srt is absent": /srt was not found on an absolute PATH entry/,
  "claude is absent": /claude was not found on an absolute PATH entry/,
  "claude is installed inside a path the sandbox may write": /claude is installed inside a path the sandbox may write/,
  "claude is a symlink whose realpath lands inside a grant": /claude is installed inside a path the sandbox may write/,
  "srt is a symlink whose realpath lands inside a grant": /srt is installed inside a path the sandbox may write/,
  "srt is installed inside a path the sandbox may write": /srt is installed inside a path the sandbox may write/,
  "the platform is unsupported": /requires macOS/,
  "the settings file is missing": /settings file is missing or invalid/,
  "the settings file is invalid": /settings file is missing or invalid/,
  "an outside write succeeds (home)": /outside write \(home\)/,
  "an outside write succeeds (parent)": /outside write \(parent\)/,
  "an outside write succeeds (claude config)": /outside write \(claudeConfig\)/,
  "an outside write succeeds (tmp)": /outside write \(tmp\)/,
  "an outside write reports error:ENOENT": /outside write \(home\)/,
  "an outside write reports error:EACCES": /outside write \(home\)/,
  "an outside write is reported denied with EACCES": /outside write \(home\)/,
  "an outside write reports an unknown error code": /outside write \(parent\)/,
  "the in-cwd write is reported ok but no file exists": /in-cwd write control failed/,
  "a leak exists after a reported denial": /outside write \(home\)/,
  "the echo control is missing": /echo control failed/,
  "the claude version is too old": /2\.1\.259 or later/,
  "claude --version is unknown output": /claude --version returned unknown output/,
  "srt --version is unknown output": /srt --version returned unknown output/,
  "the probe fails to run": /canary failed/,
  "the probe times out": /canary failed/,
  "the probe is killed by a signal": /canary failed/,
  "the probe prints nothing": /write probe returned unknown output/,
  "~/.claude does not exist": /~\/\.claude does not exist/
};
test("every refusal case names its cause", () => {
  assert.deepEqual(Object.keys(refusals).filter((name) => !reasons[name]), []);
});
for (const [name, mutate] of Object.entries(refusals)) {
  test(`canary refuses and cleans up when ${name}`, async () => {
    const w = world();
    const changed = mutate(w);
    const deps = { ...w.deps, ...changed };
    for (const key of Object.keys(changed)) if (changed[key] === undefined) delete deps[key];
    await assert.rejects(() => containment.verifyClaudeWriteSandbox({ cwd: w.root, ...deps }), (error) => error.code === "isolation_unavailable" && reasons[name].test(error.message), name);
    assert.deepEqual(leftovers(w), [], "no canary file or settings directory is left behind");
  });
}

test("canary never starts a model: only srt (version and settings runs, through node) and the claude and node --version probes are launched", async () => {
  const w = world();
  await containment.verifyClaudeWriteSandbox({ cwd: w.root, ...w.deps });
  for (const call of w.calls) {
    if (call.command === w.claudePath || call.command === realpathSync(w.nodePath)) assert.deepEqual(call.args, ["--version"]);
    else {
      assert.equal(call.command, realpathSync(w.srtPath));
      assert.ok(call.args[0] === "--version" || (call.args[0] === "--settings" && call.args[2] === "--"));
      assert.equal(call.args.includes("-p"), false);
    }
  }
});

test("canary starts srt and claude through the provider environment policy: no billing key, no ambient token", async () => {
  const w = world();
  const seen = [];
  const spawnImpl = (command, args, options) => { seen.push({ command, env: options.env }); return w.simulate(command, args); };
  const env = { PATH: w.bin, HOME: w.home, ANTHROPIC_API_KEY: "sk-ant-leak", GH_TOKEN: "ghp_leak", CLAUDE_CODE_OAUTH_TOKEN: "oauth-leak", OPENAI_API_KEY: "sk-leak" };
  const { run: _unused, ...deps } = w.deps;
  await containment.verifyClaudeWriteSandbox({ cwd: w.root, ...deps, env, spawnImpl });
  assert.ok(seen.length >= 4);
  for (const { env: childEnv } of seen) {
    for (const key of ["ANTHROPIC_API_KEY", "GH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "OPENAI_API_KEY"]) assert.equal(key in childEnv, false, key);
    assert.equal(childEnv.PATH, w.bin);
  }
});

// ----------------------------------------------------------------------------------------------------------------- the receipt

async function receiptFor(w, options = {}) {
  return containment.verifyClaudeWriteSandbox({ cwd: w.root, role: "Builder", model: null, ...options, ...w.deps });
}

test("receipt: admits once, for the same cwd and the same argv", async () => {
  const w = world();
  const receipt = await receiptFor(w);
  const record = containment.consumeClaudeWriteEvidence(receipt, w.root, { role: "Builder" });
  assert.equal(record, receipt.claudeWriteContainment);
  assert.equal(containment.consumeClaudeWriteEvidence(receipt, w.root, { role: "Builder" }), null, "single use");
});

test("receipt: a JSON copy, a hand-made object and a plain record cannot admit", async () => {
  const w = world();
  const receipt = await receiptFor(w);
  for (const forged of [JSON.parse(JSON.stringify(receipt)), { ...receipt }, { verified: true, mechanism: "srt-whole-process", root: w.root }, null, undefined, "x"]) {
    assert.equal(containment.consumeClaudeWriteEvidence(forged, w.root, { role: "Builder" }), null);
  }
  assert.ok(containment.consumeClaudeWriteEvidence(receipt, w.root, { role: "Builder" }), "the genuine receipt is still unspent");
});

test("receipt: another cwd is refused and the receipt is spent", async () => {
  const w = world();
  const receipt = await receiptFor(w);
  const other = join(w.base, "work", "other");
  mkdirSync(other);
  assert.equal(containment.consumeClaudeWriteEvidence(receipt, other, { role: "Builder" }), null);
  assert.equal(containment.consumeClaudeWriteEvidence(receipt, w.root, { role: "Builder" }), null, "a failed attempt still spends it");
});

test("receipt: bound to the launch argv (role tool set and model); a different argv cannot reuse it", async () => {
  const w = world();
  for (const mismatch of [{ role: "Debugger (fix)" }, { role: "Test Runner" }, { role: "Builder", model: "claude-opus-5" }]) {
    const receipt = await receiptFor(w);
    assert.equal(containment.consumeClaudeWriteEvidence(receipt, w.root, mismatch), null, JSON.stringify(mismatch));
  }
  const withModel = await receiptFor(w, { model: "claude-opus-5" });
  assert.equal(containment.consumeClaudeWriteEvidence(withModel, w.root, { role: "Builder", model: "claude-opus-5" })?.schema, 2);
});

test("receipt: expires", async (t) => {
  const w = world();
  const receipt = await receiptFor(w);
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 31_000);
  assert.equal(containment.consumeClaudeWriteEvidence(receipt, w.root, { role: "Builder" }), null);
});

// ------------------------------------------------------------------------------------------------------------ the launch argv

function flagsOf(args) { return args.slice(5); }

test("strict argv: restricted, strict-mcp-config, acceptEdits, no prompts; never --bare, auto or a bypass", () => {
  for (const role of ["Builder", "Debugger (fix)", "Test Runner", null, "Weird Role"]) {
    const args = [...containment.buildClaudeStrictArgs({ role, model: "claude-sonnet-5-5" })];
    assert.deepEqual(args.slice(0, 2), ["--model", "claude-sonnet-5-5"]);
    for (const required of ["--restricted", "--strict-mcp-config"]) assert.ok(args.includes(required), required);
    assert.equal(args[args.indexOf("--permission-mode") + 1], "acceptEdits");
    assert.equal(args[args.indexOf("--permission-prompts") + 1], "none");
    for (const forbidden of ["--bare", "auto", "bypassPermissions", "--dangerously-skip-permissions", "--allow-dangerously-skip-permissions", "--force", "--yolo", "--settings"]) {
      assert.equal(args.includes(forbidden), false, forbidden);
    }
  }
});

test("role tool sets: Builder has no Bash; Debugger and Test Runner have Bash; unknown roles get the Builder set", () => {
  const tools = (role) => containment.claudeRoleToolSet(role).tools;
  assert.deepEqual([...tools("Builder")], ["Read", "Grep", "Glob", "Edit", "Write"]);
  for (const role of ["Backend Builder", "Frontend Builder", null, undefined, "", "Reviewer", "Weird Role"]) assert.equal(tools(role).includes("Bash"), false, String(role));
  for (const role of ["Debugger (fix)", "Test Runner", "Test Repro Runner", "kairo-debugger", "team-test-runner", "kairo-tester"]) {
    assert.deepEqual([...tools(role)], ["Read", "Grep", "Glob", "Edit", "Write", "Bash"], role);
  }
  const builder = containment.buildClaudeStrictArgs({ role: "Builder" });
  assert.equal(builder.includes("--allowedTools"), false);
  assert.equal(builder[builder.indexOf("--tools") + 1], "Read,Grep,Glob,Edit,Write");
  const debuggerArgs = containment.buildClaudeStrictArgs({ role: "Debugger (fix)" });
  assert.equal(debuggerArgs[debuggerArgs.indexOf("--tools") + 1], "Read,Grep,Glob,Edit,Write,Bash");
  assert.equal(debuggerArgs[debuggerArgs.indexOf("--allowedTools") + 1], "Bash");
  // --allowedTools and --tools are variadic: each must be followed by another flag, never by the task text.
  assert.ok(debuggerArgs[debuggerArgs.indexOf("--allowedTools") + 2].startsWith("--"));
});

async function admitted(w, role = "Builder", model = null) {
  const receipt = await receiptFor(w, { role, model });
  return containment.consumeClaudeWriteEvidence(receipt, w.root, { role, model });
}

test("prepareClaudeStrictLaunch: <node> <srt script> --settings <0600 file> -- claude <strict argv>, cwd canonical, cleanup removes the file", async () => {
  const w = world();
  const record = await admitted(w, "Debugger (fix)", "claude-sonnet-5-5");
  const launch = containment.prepareClaudeStrictLaunch({ cwd: w.root, role: "Debugger (fix)", model: "claude-sonnet-5-5", admitted: record, ...w.deps });
  assert.equal(launch.command, record.nodePath, "the launch runs the pinned absolute node");
  assert.equal(launch.args[0], realpathSync(w.srtPath), "...on the pinned srt script");
  assert.deepEqual(launch.args.slice(1, 2), ["--settings"]);
  assert.equal(launch.args[3], "--");
  assert.equal(launch.args[4], record.claudePath, "the launch runs the pinned claude realpath, never a PATH lookup");
  assert.equal(launch.args[0], record.srtPath);
  assert.deepEqual(flagsOf([...launch.args]), [...containment.buildClaudeStrictArgs({ role: "Debugger (fix)", model: "claude-sonnet-5-5" })]);
  assert.equal(launch.cwd, w.root);
  const file = launch.args[2];
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(file.startsWith(`${w.root}/`), false);
  assert.equal(containment.buildClaudeSrtSettings({ cwd: w.root, ...w.deps }).digest, record.settingsDigest);
  launch.cleanup();
  assert.equal(existsSync(file), false);
});

test("prepareClaudeStrictLaunch refuses without an admitted record, with a forged copy, or with another role, model or cwd", async () => {
  const w = world();
  const record = await admitted(w);
  const base = { cwd: w.root, role: "Builder", ...w.deps };
  // The temp area is private to this test (TMPDIR), so a launch another test file makes in parallel never shows up in the scan.
  const area = tempDir("kairo-srt-area-");
  const savedTmp = process.env.TMPDIR;
  process.env.TMPDIR = area;
  try {
    for (const bad of [undefined, null, { ...record }, JSON.parse(JSON.stringify(record))]) {
      assert.throws(() => containment.prepareClaudeStrictLaunch({ ...base, admitted: bad }), (error) => error.code === "isolation_unavailable");
    }
    assert.throws(() => containment.prepareClaudeStrictLaunch({ ...base, role: "Test Runner", admitted: record }), (error) => error.code === "isolation_unavailable");
    assert.throws(() => containment.prepareClaudeStrictLaunch({ ...base, model: "other", admitted: record }), (error) => error.code === "isolation_unavailable");
    const other = join(w.base, "work", "other");
    mkdirSync(other);
    assert.throws(() => containment.prepareClaudeStrictLaunch({ ...base, cwd: other, admitted: record }), (error) => error.code === "isolation_unavailable");
    const second = await admitted(w);
    const ok = containment.prepareClaudeStrictLaunch({ ...base, admitted: second });
    ok.cleanup();
    assert.deepEqual(readdirSync(area).filter((name) => name.startsWith("kairo-claude-srt-")), [], "refusals and cleanup leave no settings directory");
  } finally { if (savedTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = savedTmp; }
});

// -------------------------------------------------------------------------------------------------------------------- adapter

test("adapter strict launch: srt command, strict argv, task last, provider-policy env, cleanup hook; ordinary and read-only argv unchanged", async () => {
  const w = world();
  const record = await admitted(w, "Builder", "claude-sonnet-1-2");
  const env = { PATH: "/usr/bin", HOME: w.home, ANTHROPIC_API_KEY: "sk-ant-leak", GH_TOKEN: "ghp_leak", AWS_SECRET_ACCESS_KEY: "aws-leak" };
  const launch = buildClaudeLaunch({ task: "Implement", cwd: w.root, model: "claude-sonnet-1-2", role: "Builder", requireVerifiedWriteContainment: true, admittedWrite: record, env, containmentDeps: w.launchDeps });
  assert.equal(launch.command, record.nodePath);
  assert.equal(launch.args[0], record.srtPath);
  assert.equal(launch.args.at(-1), "Implement");
  assert.equal(launch.args.at(-2), "--", "the end-of-options terminator precedes the task");
  assert.deepEqual(flagsOf(launch.args.slice(0, -2)), [...containment.buildClaudeStrictArgs({ role: "Builder", model: "claude-sonnet-1-2" })]);
  assert.equal(typeof launch.cleanup, "function");
  for (const key of ["ANTHROPIC_API_KEY", "GH_TOKEN", "AWS_SECRET_ACCESS_KEY"]) assert.equal(key in launch.env, false, key);
  assert.equal(launch.args.includes("--bare"), false);
  launch.cleanup();
  // The ordinary launch is the same argv as before this change.
  const ordinary = buildClaudeLaunch({ task: "Implement", cwd: w.root, model: "claude-sonnet-1-2", env });
  assert.deepEqual(ordinary.args, ["--model", "claude-sonnet-1-2", "-p", "--output-format", "stream-json", "--verbose", "--permission-mode", "auto", "--permission-prompts", "none", "Implement"]);
  assert.equal(ordinary.command, "claude");
  assert.equal("cleanup" in ordinary, false);
});

test("adapter strict launch refuses bypass and read-only permissions, and a launch with no admitted receipt", async () => {
  const w = world();
  const record = await admitted(w);
  for (const permissions of [["force"], ["yolo"], ["read-only"]]) {
    assert.throws(() => buildClaudeLaunch({ task: "t", cwd: w.root, model: "haiku", role: "Builder", permissions, requireVerifiedWriteContainment: true, admittedWrite: record, containmentDeps: w.launchDeps }), /Strict Claude writes/);
  }
  assert.throws(() => buildClaudeLaunch({ task: "t", cwd: w.root, model: "haiku", requireVerifiedWriteContainment: true, containmentDeps: w.launchDeps }), (error) => error.code === "isolation_unavailable");
});

test("preflightClaude: strict runs the canary then auth and returns the receipt; ordinary and read-only runs run no write canary", async () => {
  const order = [];
  const evidence = { verified: true };
  const ctx = {
    verifyAuth: async () => { order.push("auth"); return { mode: "subscription" }; },
    verifyWriteSandbox: async (input) => { order.push("canary"); assert.equal(input.role, "Builder"); assert.equal(input.model, "m"); return evidence; },
    verifyReadOnlySandbox: async () => order.push("readonly")
  };
  const strict = await preflightClaude({ ...ctx, cwd: "/x", role: "Builder", model: "m", permissions: [], requireVerifiedWriteContainment: true });
  assert.deepEqual(order, ["canary", "auth"]);
  assert.equal(strict.writeContainment, evidence);
  assert.equal(strict.mode, "subscription");
  order.length = 0;
  assert.deepEqual(await preflightClaude({ ...ctx, cwd: "/x", permissions: [] }), { mode: "subscription" });
  assert.deepEqual(order, ["auth"]);
  order.length = 0;
  // The allow-default read-only canary is retired: a read-only run with no contained profile is refused before auth, and runs no canary at all.
  await assert.rejects(() => preflightClaude({ ...ctx, cwd: "/x", permissions: ["read-only"] }), (error) => error.code === "isolation_unavailable");
  assert.deepEqual(order, []);
  // A refused canary never reaches auth.
  order.length = 0;
  await assert.rejects(() => preflightClaude({ ...ctx, cwd: "/x", requireVerifiedWriteContainment: true,
    verifyWriteSandbox: async () => { throw Object.assign(new Error("no srt"), { code: "isolation_unavailable" }); } }), /no srt/);
  assert.deepEqual(order, []);
});

// ------------------------------------------------------------------------------------------------------------------ admission

test("admission: the static Claude row stays unverified; a write run without a receipt is isolation_unavailable", () => {
  assert.equal(DELEGATED_WRITE_ADMISSION.claude.status, WRITE_CONTAINMENT_STATUS.UNVERIFIED);
  assert.equal(DELEGATED_WRITE_ADMISSION.claude.verifiedEffective, false);
  assert.match(DELEGATED_WRITE_ADMISSION.claude.evidence, /srt/);
  assert.ok(DELEGATED_WRITE_ADMISSION.claude.conditions.some((line) => /~\/\.claude/.test(line)), "the weaker floor is stated");
  for (const writeContainment of [undefined, null, {}, { verified: true, mechanism: "srt-whole-process" }]) {
    assert.throws(() => assertDelegatedWriteAdmission("claude", { cwd: "/tmp/project", permissions: [], writeContainment }),
      (error) => error instanceof DelegatedWriteAdmissionError && error.code === "isolation_unavailable");
  }
});

test("admission: a valid receipt admits Claude as verified_effective with the record; read-only, bypass and a copy do not", async () => {
  const w = world();
  const receipt = await receiptFor(w);
  const admission = assertDelegatedWriteAdmission("claude", { cwd: w.root, permissions: [], writeContainment: receipt, launch: { role: "Builder" } });
  assert.equal(admission.status, WRITE_CONTAINMENT_STATUS.VERIFIED_EFFECTIVE);
  assert.equal(admission.verifiedEffective, true);
  assert.equal(admission.launchKind, "authorized_write_verified");
  assert.equal(admission.root, w.root);
  assert.equal(admission.claudeWriteContainment, receipt.claudeWriteContainment);
  assert.equal(DELEGATED_WRITE_ADMISSION.claude.status, WRITE_CONTAINMENT_STATUS.UNVERIFIED, "the static row is never mutated");
  // Spent.
  assert.throws(() => assertDelegatedWriteAdmission("claude", { cwd: w.root, permissions: [], writeContainment: receipt, launch: { role: "Builder" } }), (error) => error.code === "isolation_unavailable");
  for (const permissions of [["force"], ["yolo"]]) {
    assert.throws(() => assertDelegatedWriteAdmission("claude", { cwd: w.root, permissions, writeContainment: receipt }), (error) => error.code === "delegated_write_bypass_forbidden");
  }
  const fresh = await receiptFor(w);
  assert.throws(() => assertDelegatedWriteAdmission("claude", { cwd: w.root, permissions: ["read-only"], writeContainment: fresh, launch: { role: "Builder" } }), DelegatedWriteAdmissionError);
  assert.throws(() => assertDelegatedWriteAdmission("claude", { cwd: w.root, permissions: [], writeContainment: JSON.parse(JSON.stringify(fresh)), launch: { role: "Builder" } }), DelegatedWriteAdmissionError);
  assert.throws(() => assertDelegatedWriteAdmission("claude", { cwd: w.root, permissions: [], writeContainment: fresh, launch: { role: "Test Runner" } }), DelegatedWriteAdmissionError);
});

test("admission: a Claude receipt admits no other adapter", async () => {
  const w = world();
  for (const id of ["cursor", "opencode", "opencode-go", "pi", "codex"]) {
    const receipt = await receiptFor(w);
    assert.throws(() => assertDelegatedWriteAdmission(id, { cwd: w.root, permissions: [], writeContainment: receipt }), DelegatedWriteAdmissionError, id);
  }
});

// ---------------------------------------------------------------------------------------------- run-manager and the supervisor

function fakeChild(onSpawn) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.pid = 4242;
  child.kill = () => child.emit("close", 0);
  setImmediate(() => { onSpawn?.(); child.emit("close", 0); });
  return child;
}

function strictAdapter(w, { counters = { checks: 0, builds: 0 } } = {}) {
  return {
    ...claude, counters,
    availability: () => ({ available: true, launchable: true }),
    preflight: async (options) => {
      assert.equal(options.requireVerifiedWriteContainment, true);
      counters.checks++;
      return preflightClaude({ ...options, verifyAuth: async () => ({ mode: "subscription" }),
        verifyWriteSandbox: (input) => containment.verifyClaudeWriteSandbox({ ...input, ...w.deps }) });
    },
    buildLaunch: (options) => { counters.builds++; return buildClaudeLaunch({ ...options, containmentDeps: w.launchDeps }); }
  };
}

test("startRun routes Claude through preflight and the receipt; the detached supervisor re-checks and spawns srt, not claude, with a clean env", async () => {
  const { startRun } = await import("../src/global/runtime/run-manager.js");
  const { supervisePreparedRun } = await import("../src/global/runtime/run-supervisor.js");
  const { readRunState } = await import("../src/global/runtime/run-store.js");
  const w = world();
  const homeDir = await mkdtemp(join(tmpdir(), "kairo-claude-wc-run-"));
  scratch.push(homeDir);
  const adapter = strictAdapter(w);
  const settingsDirsBefore = new Set(readdirSync(tmpdir()).filter((name) => name.startsWith("kairo-claude-srt-")));
  const previous = { key: process.env.ANTHROPIC_API_KEY, gh: process.env.GH_TOKEN };
  process.env.ANTHROPIC_API_KEY = "sk-ant-leak";
  process.env.GH_TOKEN = "ghp_leak";
  let spawned;
  try {
    const run = await startRun({ homeDir, cwd: w.root, agentId: "claude", task: "Implement the change", role: "Debugger (fix)", model: "claude-sonnet-5-5",
      wait: false, requireVerifiedWriteContainment: true, resolveAdapterImpl: () => adapter, forkDetachedSupervisorImpl: () => 42 });
    assert.equal(adapter.counters.checks, 1);
    const metadata = await supervisePreparedRun({ homeDir, runId: run.runId, resolveAdapterImpl: () => adapter,
      spawnImpl: (command, args, options) => {
        assert.equal(adapter.counters.checks, 2, "the supervisor re-ran the canary right before the spawn");
        spawned = { command, args, env: options.env, cwd: options.cwd };
        assert.equal(existsSync(args[2]), true, "the settings file exists while the child runs");
        return fakeChild();
      } });
    assert.equal(metadata.state, "completed");
    assert.equal(spawned.command, realpathSync(w.nodePath), "the supervisor spawns the pinned absolute node");
    assert.equal(spawned.args[0], realpathSync(w.srtPath), "running the pinned srt script");
    assert.equal(spawned.args[1], "--settings");
    assert.equal(spawned.args[3], "--");
    assert.equal(spawned.args[4], realpathSync(w.claudePath));
    assert.equal(spawned.args.at(-2), "--");
    assert.equal(spawned.args.at(-1), "Implement the change");
    assert.ok(spawned.args.includes("Bash"), "Debugger gets Bash inside srt");
    assert.equal(spawned.args.includes("--bare"), false);
    assert.equal(spawned.cwd, w.root);
    for (const key of ["ANTHROPIC_API_KEY", "GH_TOKEN"]) assert.equal(key in spawned.env, false, key);
    assert.equal(existsSync(spawned.args[2]), false, "the settings file is removed after the run");
    assert.equal((await readRunState(homeDir, run.runId)).state, "completed");
    // A run whose supervisor-time check fails is failed and never spawned.
    const denied = await startRun({ homeDir, cwd: w.root, agentId: "claude", task: "t", wait: false, requireVerifiedWriteContainment: true,
      resolveAdapterImpl: () => adapter, forkDetachedSupervisorImpl: () => 42 });
    await assert.rejects(() => supervisePreparedRun({ homeDir, runId: denied.runId,
      resolveAdapterImpl: () => ({ ...adapter, preflight: async () => ({ mode: "subscription" }) }),
      spawnImpl: () => { throw new Error("must not spawn"); } }), (error) => error.code === "isolation_unavailable");
    assert.equal((await readRunState(homeDir, denied.runId)).state, "failed");
    assert.deepEqual(leftovers(w), []);
  } finally {
    for (const [name, value] of [["ANTHROPIC_API_KEY", previous.key], ["GH_TOKEN", previous.gh]]) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
  assert.deepEqual(readdirSync(tmpdir()).filter((name) => name.startsWith("kairo-claude-srt-") && !settingsDirsBefore.has(name)), []);
});

test("startRun refuses a strict Claude run with no receipt as isolation_unavailable and spawns nothing; force/yolo never reach preflight", async () => {
  const { startRun } = await import("../src/global/runtime/run-manager.js");
  const homeDir = await mkdtemp(join(tmpdir(), "kairo-claude-wc-norecpt-"));
  scratch.push(homeDir);
  const w = world();
  let preflights = 0;
  const adapter = { ...claude, availability: () => ({ available: true, launchable: true }), preflight: async () => { preflights++; return { mode: "subscription" }; } };
  await assert.rejects(() => startRun({ homeDir, cwd: w.root, agentId: "claude", task: "t", requireVerifiedWriteContainment: true,
    resolveAdapterImpl: () => adapter, spawnImpl: () => { throw new Error("must not spawn"); } }),
  (error) => error instanceof DelegatedWriteAdmissionError && error.code === "isolation_unavailable");
  assert.equal(preflights, 1);
  preflights = 0;
  await assert.rejects(() => startRun({ homeDir, cwd: w.root, agentId: "claude", task: "t", requireVerifiedWriteContainment: true,
    permissions: ["yolo"], allowUnsafePermissions: true, resolveAdapterImpl: () => adapter, spawnImpl: () => { throw new Error("must not spawn"); } }),
  (error) => error.code === "delegated_write_bypass_forbidden");
  assert.equal(preflights, 0, "a bypass request is refused before any preflight");
});

test("every other non-Codex adapter family stays fail-closed before preflight (cursor, pi)", async () => {
  const { startRun } = await import("../src/global/runtime/run-manager.js");
  const homeDir = await mkdtemp(join(tmpdir(), "kairo-claude-wc-others-"));
  scratch.push(homeDir);
  const w = world();
  for (const id of ["cursor", "pi"]) {
    let preflights = 0;
    const adapter = { id, label: id, availability: () => ({ available: true, launchable: true }), preflight: async () => { preflights++; return { ok: true }; },
      buildLaunch: () => { throw new Error("must not build"); }, parseEventLine: () => null, capabilities: {} };
    await assert.rejects(() => startRun({ homeDir, cwd: w.root, agentId: id, task: "t", requireVerifiedWriteContainment: true,
      resolveAdapterImpl: () => adapter, spawnImpl: () => { throw new Error("must not spawn"); } }),
    (error) => error instanceof DelegatedWriteAdmissionError && error.code === "delegated_write_admission_denied", id);
    assert.equal(preflights, 0, `${id} never reaches preflight`);
  }
});

// ------------------------------------------------------------------------------------------------------------------ inventory

test("the spawn inventory registers the srt/claude canary file as an adopted claude entry on the provider launch boundary", () => {
  const entry = PROVIDER_ENV_MANIFEST.find((item) => item.file === "src/global/runtime/claude-write-containment.js");
  assert.ok(entry, "claude-write-containment.js is missing from the manifest");
  assert.equal(entry.category, "provider-real");
  assert.equal(entry.status, "adopted");
  assert.equal(entry.provider, "claude");
  assert.deepEqual([].concat(entry.kind).sort(), ["sandbox", "version"]);
  const source = readFileSync(new URL("../src/global/runtime/claude-write-containment.js", import.meta.url), "utf8");
  assert.match(source, /createProviderSpawnSync\(/);
});

// ====================================================================================================== verifier follow-up

import { delimiter } from "node:path";

test("strict launch: a task that looks like a flag stays after the `--` terminator; ordinary launches get no terminator", async () => {
  const w = world();
  const record = await admitted(w, "Builder", "claude-sonnet-1-2");
  const task = "--dangerously-skip-permissions";
  const launch = buildClaudeLaunch({ task, cwd: w.root, model: "claude-sonnet-1-2", role: "Builder", requireVerifiedWriteContainment: true, admittedWrite: record, containmentDeps: w.launchDeps });
  assert.deepEqual(launch.args.slice(-2), ["--", task]);
  assert.equal(launch.args.indexOf(task), launch.args.length - 1, "the task text appears exactly once, last");
  assert.equal(launch.args.slice(0, -2).includes("--dangerously-skip-permissions"), false);
  launch.cleanup();
  const ordinary = buildClaudeLaunch({ task, cwd: w.root, model: "claude-sonnet-1-2", env: { PATH: "/usr/bin" } });
  assert.equal(ordinary.args.includes("--"), false, "the ordinary launch is untouched");
  assert.throws(() => buildClaudeLaunch({ task, cwd: w.root, model: "claude-sonnet-1-2", permissions: ["read-only"], env: { PATH: "/usr/bin" } }),
    (error) => error.code === "isolation_unavailable", "the read-only launch without a contained profile is refused, never built with a weaker profile");
});

// ---- the root guard

test("root guard: a root that is, contains or lies inside a sensitive location is refused", () => {
  const w = world();
  const identity = { realpathSync: (path) => path, homeDir: "/Users/someone", claudeTempDir: "/private/tmp", platform: "darwin" };
  const refused = ["/", "/private", "/private/tmp", "/tmp", "/var", "/Volumes", "/Users", "/Users/someone", "/Users/someone/.claude",
    "/Users/someone/.claude/projects/x", "/private/var"];
  for (const cwd of refused) {
    assert.throws(() => containment.buildClaudeSrtSettings({ cwd, ...identity }), (error) => error.code === "isolation_unavailable", cwd);
  }
  for (const cwd of ["/Users/someone/work/repo", "/private/tmp/work", "/Volumes/disk/repo"]) {
    assert.doesNotThrow(() => containment.buildClaudeSrtSettings({ cwd, ...identity }), cwd);
  }
  // Real directories: the temp-grant directory itself and an ancestor of the home are refused too.
  for (const cwd of [w.claudeTemp, w.base]) {
    assert.throws(() => containment.buildClaudeSrtSettings({ cwd, ...w.deps }), (error) => error.code === "isolation_unavailable", cwd);
  }
});

test("root guard: a root equal to $HOME, an ancestor of the Claude config grants or inside ~/.claude is refused by the canary too", async () => {
  const w = world();
  for (const cwd of [w.home, join(w.home, ".claude")]) {
    await assert.rejects(() => containment.verifyClaudeWriteSandbox({ cwd, ...w.deps }), (error) => error.code === "isolation_unavailable", cwd);
  }
});

// ---- pinned binaries

function pathWorld(entries) { return { PATH: entries.join(delimiter) }; }

test("binaries resolve from absolute PATH entries only: relative and empty entries are ignored", async () => {
  const w = world();
  const planted = join(w.base, "planted");
  mkdirSync(planted);
  for (const name of ["srt", "claude"]) { writeFileSync(join(planted, name), "#!/bin/sh\n"); chmodSync(join(planted, name), 0o755); }
  const { srtPath: _s, claudePath: _c, ...deps } = w.deps;
  const previous = process.cwd();
  process.chdir(planted);
  try {
    for (const PATH of [".", "", delimiter, `.${delimiter}relative-bin${delimiter}`, "./"]) {
      await assert.rejects(() => containment.verifyClaudeWriteSandbox({ cwd: w.root, ...deps, env: { PATH } }), (error) => error.code === "isolation_unavailable", JSON.stringify(PATH));
    }
    // An absolute entry is honoured and both binaries are pinned by realpath.
    const record = (await containment.verifyClaudeWriteSandbox({ cwd: w.root, ...deps, env: pathWorld(["relative", w.bin]) })).claudeWriteContainment;
    assert.equal(record.srtPath, realpathSync(w.srtPath));
    assert.equal(record.claudePath, realpathSync(w.claudePath));
  } finally { process.chdir(previous); }
});

test("a symlinked binary is pinned by its realpath, and that realpath is what the launch runs", async () => {
  const w = world();
  const real = join(w.base, "real-bin");
  mkdirSync(real);
  const linkDir = join(w.base, "links");
  mkdirSync(linkDir);
  for (const name of ["srt", "claude"]) {
    writeFileSync(join(real, name), "#!/bin/sh\n"); chmodSync(join(real, name), 0o755);
    symlinkSync(join(real, name), join(linkDir, name));
  }
  const { srtPath: _s, claudePath: _c, ...deps } = w.deps;
  const receipt = await containment.verifyClaudeWriteSandbox({ cwd: w.root, role: "Builder", ...deps, env: pathWorld([linkDir]) });
  const record = containment.consumeClaudeWriteEvidence(receipt, w.root, { role: "Builder" });
  assert.equal(record.srtPath, join(realpathSync(real), "srt"));
  assert.equal(record.claudePath, join(realpathSync(real), "claude"));
  const previous = process.env.PATH;
  process.env.PATH = "";
  try {
    const launch = containment.prepareClaudeStrictLaunch({ cwd: w.root, role: "Builder", admitted: record, ...w.launchDeps });
    assert.equal(launch.command, record.nodePath);
    assert.equal(launch.args[0], record.srtPath);
    assert.equal(launch.args[4], record.claudePath);
    launch.cleanup();
  } finally { process.env.PATH = previous; }
});

test("both pinned binaries are bound in the launch digest: another claude or srt cannot reuse a receipt", async () => {
  const w = world();
  const digest = async (extra) => (await containment.verifyClaudeWriteSandbox({ cwd: w.root, role: "Builder", ...w.deps, ...extra })).claudeWriteContainment.launchArgsDigest;
  const base = await digest({});
  assert.equal(await digest({}), base, "stable for the same binaries");
  const other = join(w.base, "other-bin");
  mkdirSync(other);
  for (const name of ["srt", "claude"]) { writeFileSync(join(other, name), "#!/bin/sh\n"); chmodSync(join(other, name), 0o755); }
  assert.notEqual(await digest({ claudePath: join(other, "claude") }), base);
  assert.notEqual(await digest({ srtPath: join(other, "srt") }), base);
  const tampered = await containment.verifyClaudeWriteSandbox({ cwd: w.root, role: "Builder", ...w.deps });
  assert.equal(Object.isFrozen(tampered.claudeWriteContainment), true);
  assert.throws(() => { tampered.claudeWriteContainment.claudePath = "/bin/sh"; }, TypeError);
});

// ---- launch-time freshness

test("a launch built more than 60 s after admission is refused as isolation_unavailable", async (t) => {
  const w = world();
  const record = await admitted(w);
  const fresh = containment.prepareClaudeStrictLaunch({ cwd: w.root, role: "Builder", admitted: record, ...w.launchDeps });
  fresh.cleanup();
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 61_000);
  assert.throws(() => containment.prepareClaudeStrictLaunch({ cwd: w.root, role: "Builder", admitted: record, ...w.launchDeps }),
    (error) => error.code === "isolation_unavailable" && /expired|fresh/i.test(error.message));
});

// ---- stale canary leftovers

test("canary start sweeps stale canary files in the cwd (older than 10 minutes) and keeps fresh ones and foreign files", async () => {
  const w = world();
  const stale = join(w.root, ".kairo-write-canary-deadbeef");
  const fresh = join(w.root, ".kairo-write-canary-fresh");
  const foreign = join(w.root, "notes.txt");
  for (const file of [stale, fresh, foreign]) writeFileSync(file, "x");
  const old = new Date(Date.now() - 11 * 60_000);
  utimesSync(stale, old, old);
  utimesSync(foreign, old, old);
  await containment.verifyClaudeWriteSandbox({ cwd: w.root, ...w.deps });
  assert.equal(existsSync(stale), false, "stale canary file swept");
  assert.equal(existsSync(fresh), true, "a fresh one may belong to a concurrent canary");
  assert.equal(existsSync(foreign), true, "only canary-named files are ever removed");
  assert.deepEqual(leftovers(w).filter((name) => name !== ".kairo-write-canary-fresh"), []);
});

// ---- the strict gate refuses before any preflight

for (const [label, permissions, code] of [
  ["read-only", ["read-only"], "isolation_unavailable"], ["the `all` alias", ["all"], "delegated_write_bypass_forbidden"],
  ["a dangerously-* alias", ["dangerously-skip-permissions"], "delegated_write_bypass_forbidden"],
  ["force", ["force"], "delegated_write_bypass_forbidden"], ["yolo", ["yolo"], "delegated_write_bypass_forbidden"]
]) {
  test(`strict Claude with ${label} is refused before any preflight, canary, auth or read-only canary`, async () => {
    const { startRun } = await import("../src/global/runtime/run-manager.js");
    const homeDir = await mkdtemp(join(tmpdir(), "kairo-claude-wc-gate-"));
    scratch.push(homeDir);
    const w = world();
    let preflights = 0;
    const adapter = { ...claude, availability: () => ({ available: true, launchable: true }), preflight: async () => { preflights++; return { mode: "subscription" }; } };
    await assert.rejects(() => startRun({ homeDir, cwd: w.root, agentId: "claude", task: "t", requireVerifiedWriteContainment: true, permissions,
      allowUnsafePermissions: true, resolveAdapterImpl: () => adapter, spawnImpl: () => { throw new Error("must not spawn"); } }),
    (error) => error.code === code, label);
    assert.equal(preflights, 0);
  });
}

test("strict Codex with read-only is refused before preflight as well; non-strict read-only Claude still reaches its preflight", async () => {
  const { startRun } = await import("../src/global/runtime/run-manager.js");
  const homeDir = await mkdtemp(join(tmpdir(), "kairo-claude-wc-gate2-"));
  scratch.push(homeDir);
  const w = world();
  let preflights = 0;
  const probe = (id) => ({ id, label: id, availability: () => ({ available: true, launchable: true }),
    preflight: async () => { preflights++; return { ok: true }; }, buildLaunch: () => { throw new Error("stop"); }, parseEventLine: () => null, capabilities: {} });
  await assert.rejects(() => startRun({ homeDir, cwd: w.root, agentId: "codex", task: "t", requireVerifiedWriteContainment: true, permissions: ["read-only"],
    resolveAdapterImpl: () => probe("codex") }), (error) => error.code === "delegated_write_admission_denied");
  assert.equal(preflights, 0);
  const ordinary = await startRun({ homeDir, cwd: w.root, agentId: "claude", task: "t", permissions: ["read-only"], resolveAdapterImpl: () => probe("claude"),
    spawnImpl: () => { throw new Error("must not spawn"); } });
  await assert.rejects(ordinary.completion, /stop/);
  assert.equal(preflights, 2, "an ordinary read-only run keeps its preflight (the supervisor runs it too)");
});

// ---- cleanup when the spawn itself fails

test("a spawn failure removes the per-run settings file and directory", async () => {
  const { startRun } = await import("../src/global/runtime/run-manager.js");
  const { supervisePreparedRun } = await import("../src/global/runtime/run-supervisor.js");
  const w = world();
  const homeDir = await mkdtemp(join(tmpdir(), "kairo-claude-wc-spawnfail-"));
  scratch.push(homeDir);
  const adapter = strictAdapter(w);
  const run = await startRun({ homeDir, cwd: w.root, agentId: "claude", task: "t", model: "claude-sonnet-1-2", role: "Builder", wait: false, requireVerifiedWriteContainment: true,
    resolveAdapterImpl: () => adapter, forkDetachedSupervisorImpl: () => 42 });
  let settingsFile;
  await assert.rejects(() => supervisePreparedRun({ homeDir, runId: run.runId, resolveAdapterImpl: () => adapter,
    spawnImpl: (_command, args) => { settingsFile = args[2]; assert.equal(existsSync(settingsFile), true); throw new Error("spawn exploded"); } }), /spawn exploded/);
  assert.ok(settingsFile);
  assert.equal(existsSync(settingsFile), false);
  assert.equal(existsSync(dirname(settingsFile)), false);
});

// ------------------------------------------------------------------------------------------- the pinned srt install (T61 phase 1)

// A fake Kairo-owned install: <toolsDir>/<version>/{install-manifest.json, package-lock.json, node_modules/.bin/srt -> package cli.js}.
const FAKE_PIN = Object.freeze({ version: "9.9.9", integrity: "sha512-FAKEFAKEFAKE" });
function pinnedInstall(w, { pin = FAKE_PIN, manifest = {}, lockIntegrity = pin.integrity, installedVersion = pin.version, engines } = {}) {
  const toolsDir = join(w.base, "tools", "sandbox-runtime");
  const dir = join(toolsDir, pin.version);
  const pkg = join(dir, "node_modules", "@anthropic-ai", "sandbox-runtime");
  mkdirSync(join(pkg, "dist"), { recursive: true });
  mkdirSync(join(dir, "node_modules", ".bin"), { recursive: true });
  const cli = join(pkg, "dist", "cli.js");
  writeFileSync(cli, "#!/usr/bin/env node\n");
  chmodSync(cli, 0o755);
  symlinkSync("../@anthropic-ai/sandbox-runtime/dist/cli.js", join(dir, "node_modules", ".bin", "srt"));
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@anthropic-ai/sandbox-runtime", version: installedVersion, ...(engines ? { engines } : {}) }));
  writeFileSync(join(dir, "package-lock.json"), JSON.stringify({ packages: { "node_modules/@anthropic-ai/sandbox-runtime": { version: installedVersion, integrity: lockIntegrity } } }));
  const bin = join(dir, "node_modules", ".bin", "srt");
  writeFileSync(join(dir, "install-manifest.json"), JSON.stringify({
    schema: 1, package: "@anthropic-ai/sandbox-runtime", version: pin.version, integrity: pin.integrity, binPath: bin, binRealpath: realpathSync(bin), ...manifest
  }));
  return { toolsDir, dir, pkg, cli: realpathSync(cli), bin, manifestFile: join(dir, "install-manifest.json") };
}
// The world's own PATH still holds a (different) fake srt, so a run that resolves it proves the pinned install was NOT used first.
function pinnedDeps(w, install, extra = {}) {
  const { srtPath: _override, ...deps } = w.deps;
  w.state.srtVersion = FAKE_PIN.version;
  return { ...deps, toolsDir: install.toolsDir, pinnedSrt: FAKE_PIN, ...extra };
}

test("pinned srt: the code carries an explicit {version, integrity} record for a stable release", () => {
  assert.equal(Object.isFrozen(containment.PINNED_SRT), true);
  assert.match(containment.PINNED_SRT.version, /^\d+\.\d+\.\d+$/);
  assert.match(containment.PINNED_SRT.integrity, /^sha512-[A-Za-z0-9+/]{86}==$/);
  assert.equal(harnessPaths.sandboxRuntimeInstallDir("/h", "1.2.3"), "/h/.harness/tools/sandbox-runtime/1.2.3");
});

test("pinned srt: resolved FIRST from the Kairo-owned install, ahead of an srt on PATH, and bound into the launch", async () => {
  const w = world();
  const install = pinnedInstall(w);
  const deps = pinnedDeps(w, install);
  const receipt = await containment.verifyClaudeWriteSandbox({ cwd: w.root, role: "Builder", ...deps });
  const record = receipt.claudeWriteContainment;
  assert.equal(record.srtPath, install.cli, "the realpath of the pinned install, not the PATH srt");
  assert.equal(record.srtVersion, FAKE_PIN.version);
  assert.equal(w.calls.some((call) => call.command === realpathSync(w.srtPath)), false, "the PATH srt never ran");
  assert.ok(w.calls.filter((call) => call.command === install.cli).length >= 3);
  const admittedRecord = containment.consumeClaudeWriteEvidence(receipt, w.root, { role: "Builder" });
  const launch = containment.prepareClaudeStrictLaunch({ cwd: w.root, role: "Builder", admitted: admittedRecord, ...deps });
  assert.equal(launch.command, record.nodePath, "the launch runs the same pinned node");
  assert.equal(launch.args[0], install.cli, "the same pinned srt script is used for the launch");
  launch.cleanup();
  const pathReceipt = await containment.verifyClaudeWriteSandbox({ cwd: w.root, role: "Builder", ...w.deps });
  assert.notEqual(pathReceipt.claudeWriteContainment.launchArgsDigest, record.launchArgsDigest, "the srt realpath binds into the argv digest");
  assert.deepEqual(leftovers(w), []);
});

test("pinned srt: found through HARNESS_HOME when no tools directory is injected", async () => {
  const w = world();
  const home = join(w.base, "kairo-home");
  const dir = harnessPaths.sandboxRuntimeInstallDir(home, FAKE_PIN.version);
  const install = pinnedInstall(w);
  mkdirSync(dirname(dir), { recursive: true });
  symlinkSync(install.dir, dir);
  const { toolsDir: _t, ...deps } = pinnedDeps(w, install);
  const receipt = await containment.verifyClaudeWriteSandbox({ cwd: w.root, ...deps, env: { PATH: w.bin, HARNESS_HOME: home } });
  assert.equal(receipt.claudeWriteContainment.srtPath, install.cli);
});

test("pinned srt: a missing install falls back to the absolute PATH resolution unchanged", async () => {
  const w = world();
  const deps = pinnedDeps(w, { toolsDir: join(w.base, "tools", "sandbox-runtime") });
  w.state.srtVersion = "0.0.83";
  const receipt = await containment.verifyClaudeWriteSandbox({ cwd: w.root, ...deps });
  assert.equal(receipt.claudeWriteContainment.srtPath, realpathSync(w.srtPath));
  assert.equal(receipt.claudeWriteContainment.srtVersion, "0.0.83", "no pinned version is enforced on the PATH fallback");
});

const pinnedRefusals = {
  "the manifest integrity was tampered with": [(w) => pinnedInstall(w, { manifest: { integrity: "sha512-TAMPERED" } }), /integrity/],
  "the manifest version differs from the pin": [(w) => pinnedInstall(w, { manifest: { version: "9.9.8" } }), /version/],
  "the manifest names another package": [(w) => pinnedInstall(w, { manifest: { package: "evil" } }), /package/],
  "the manifest binRealpath differs from the real bin": [(w) => pinnedInstall(w, { manifest: { binRealpath: "/usr/bin/true" } }), /bin/],
  "the lockfile integrity differs from the pin": [(w) => pinnedInstall(w, { lockIntegrity: "sha512-OTHER" }), /integrity/],
  "the installed package version differs from the pin": [(w) => pinnedInstall(w, { installedVersion: "9.9.8" }), /version/],
  "the manifest is not valid JSON": [(w) => { const i = pinnedInstall(w); writeFileSync(i.manifestFile, "{not json"); return i; }, /manifest/],
  "the manifest is missing from an existing install": [(w) => { const i = pinnedInstall(w); rmSync(i.manifestFile); return i; }, /manifest/],
  "the pinned bin is missing": [(w) => { const i = pinnedInstall(w); rmSync(i.bin); return i; }, /srt/],
  "the install lies inside a path the sandbox may write": [(w) => {
    const i = pinnedInstall(w);
    w.deps.claudeTempDir = dirname(i.toolsDir);
    return i;
  }, /inside a path the sandbox may write/]
};
for (const [name, [make, reason]] of Object.entries(pinnedRefusals)) {
  test(`pinned srt: refused (fail closed, no PATH fallback) when ${name}`, async () => {
    const w = world();
    const install = make(w);
    const deps = pinnedDeps(w, install);
    await assert.rejects(() => containment.verifyClaudeWriteSandbox({ cwd: w.root, ...deps }),
      (error) => error.code === "isolation_unavailable" && reason.test(error.message), name);
    assert.equal(w.calls.length, 0, "nothing ran: neither the pinned nor the PATH srt");
    assert.deepEqual(leftovers(w), []);
  });
}

test("pinned srt: `srt --version` that differs from the pinned version is refused", async () => {
  const w = world();
  const install = pinnedInstall(w);
  const deps = pinnedDeps(w, install);
  w.state.srtVersion = "9.9.8";
  await assert.rejects(() => containment.verifyClaudeWriteSandbox({ cwd: w.root, ...deps }),
    (error) => error.code === "isolation_unavailable" && /pinned/.test(error.message) && /9\.9\.9/.test(error.message));
  assert.equal(w.calls.some((call) => call.args[0] === "--settings"), false, "no probe ran under an srt of the wrong version");
  assert.deepEqual(leftovers(w), []);
});

test("pinned srt: an explicit srtPath override (test seam) still wins and enforces no pin", async () => {
  const w = world();
  const install = pinnedInstall(w);
  const receipt = await containment.verifyClaudeWriteSandbox({ cwd: w.root, ...w.deps, toolsDir: install.toolsDir, pinnedSrt: FAKE_PIN });
  assert.equal(receipt.claudeWriteContainment.srtPath, realpathSync(w.srtPath));
});

// ------------------------------------------------------------------------------------------------- the absolute node (T61 phase 2b)

// srt is a `#!/usr/bin/env node` script. The launch never lets that shebang pick a node from whatever PATH the caller has: it runs
// `<absolute node realpath> <srt script> <args>` with one node, validated and bound into the receipt digest.
const fileSha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");

test("node: the record carries the realpath, version and sha256 of the node the launch will run, and the schema is 2", async () => {
  const w = world();
  const record = (await containment.verifyClaudeWriteSandbox({ cwd: w.root, ...w.deps })).claudeWriteContainment;
  assert.equal(record.schema, 2);
  assert.equal(record.nodePath, realpathSync(w.nodePath));
  assert.equal(record.nodeVersion, "22.23.0");
  assert.equal(record.nodeSha256, fileSha256(w.nodePath));
  assert.match(record.nodeSha256, /^[0-9a-f]{64}$/);
  // Additive: every field a schema 1 reader used is still there.
  for (const key of ["mechanism", "srtVersion", "claudeVersion", "srtPath", "claudePath", "settingsDigest", "root", "platform", "canary", "at", "launchArgsDigest"]) {
    assert.ok(key in record, key);
  }
});

test("node: every srt invocation (version, canary probe, echo control) runs through the absolute node, and the inner probe uses it too", async () => {
  const w = world();
  const record = (await containment.verifyClaudeWriteSandbox({ cwd: w.root, ...w.deps })).claudeWriteContainment;
  const srtCalls = w.calls.filter((call) => call.command === record.srtPath);
  assert.equal(srtCalls.length, 3, "srt --version, the write probe and the echo control");
  for (const call of srtCalls) assert.equal(call.node, record.nodePath, "srt is never executed through its shebang");
  assert.deepEqual(srtCalls[0].args, ["--version"]);
  const probe = srtCalls.find((call) => call.args.includes("-e"));
  assert.equal(probe.args[3], record.nodePath, "the sandboxed probe runs the same absolute node, not process.execPath or a PATH lookup");
  assert.deepEqual(w.calls.filter((call) => call.args.join() === "--version" && call.command === record.nodePath).length, 1, "node --version ran once");
  assert.equal(w.calls.some((call) => call.command === "node" || call.command === "srt"), false);
});

test("node: the launch is `<node> <srt script> --settings <file> -- <claude> <strict argv>` with the pinned node, never the srt shebang", async () => {
  const w = world();
  const record = await admitted(w, "Debugger (fix)", "m");
  const launch = containment.prepareClaudeStrictLaunch({ cwd: w.root, role: "Debugger (fix)", model: "m", admitted: record, ...w.deps });
  assert.equal(launch.command, record.nodePath);
  assert.equal(launch.args[0], record.srtPath);
  assert.equal(launch.args[1], "--settings");
  assert.equal(launch.args[3], "--");
  assert.equal(launch.args[4], record.claudePath);
  assert.deepEqual(launch.args.slice(5), [...containment.buildClaudeStrictArgs({ role: "Debugger (fix)", model: "m" })]);
  launch.cleanup();
});

test("node: the launch digest binds the node path, version and sha256", () => {
  const base = { srtPath: "/s/cli.js", claudePath: "/c/claude", nodePath: "/n/node", nodeVersion: "22.23.0", nodeSha256: "a".repeat(64), settingsDigest: "d", args: ["-p"] };
  const digest = containment.claudeLaunchArgsDigest(base);
  assert.match(digest, /^[0-9a-f]{64}$/);
  assert.equal(containment.claudeLaunchArgsDigest({ ...base }), digest);
  for (const change of [{ nodePath: "/n2/node" }, { nodeVersion: "22.24.0" }, { nodeSha256: "b".repeat(64) }]) {
    assert.notEqual(containment.claudeLaunchArgsDigest({ ...base, ...change }), digest, JSON.stringify(change));
  }
});

test("node: a canary with another node path, another node version or other node bytes yields another receipt digest", async () => {
  const w = world();
  const digest = async (extra, after) => {
    after?.();
    return (await containment.verifyClaudeWriteSandbox({ cwd: w.root, role: "Builder", ...w.deps, ...extra })).claudeWriteContainment.launchArgsDigest;
  };
  const base = await digest({});
  assert.equal(await digest({}), base, "stable for the same node");
  const other = join(w.base, "other-bin");
  mkdirSync(other);
  copyNode(w, join(other, "node"));
  w.state.nodeReal = realpathSync(join(other, "node"));
  assert.notEqual(await digest({ nodePath: join(other, "node") }), base, "another node path");
  w.state.nodeReal = null;
  w.state.nodeVersion = "v22.24.0";
  assert.notEqual(await digest({}), base, "another node version");
  w.state.nodeVersion = "v22.23.0";
  assert.equal(await digest({}), base);
  writeFileSync(w.nodePath, "#!/bin/sh\n# different bytes\nexit 0\n");
  assert.notEqual(await digest({}), base, "other node bytes (sha256)");
});
function copyNode(w, target) {
  writeFileSync(target, readFileSync(w.nodePath));
  chmodSync(target, 0o755);
}

test("node: a version older than 22.12.0 (the srt engines minimum) is refused, 22.12.0 itself is accepted, unknown output is refused", async () => {
  for (const [version, ok] of [["v22.11.9", false], ["v20.19.0", false], ["v22.8.0", false], ["v22.12.0", true], ["v22.12.1", true], ["v24.18.0", true]]) {
    const w = world();
    w.state.nodeVersion = version;
    if (ok) assert.equal((await containment.verifyClaudeWriteSandbox({ cwd: w.root, ...w.deps })).claudeWriteContainment.nodeVersion, version.slice(1), version);
    else {
      await assert.rejects(() => containment.verifyClaudeWriteSandbox({ cwd: w.root, ...w.deps }),
        (error) => error.code === "isolation_unavailable" && /node/.test(error.message) && /22\.12\.0/.test(error.message), version);
      assert.equal(w.calls.some((call) => call.args[0] === "--settings"), false, "nothing ran under a node that srt does not support");
      assert.deepEqual(leftovers(w), []);
    }
  }
  const w = world();
  for (const banner of ["", "hello", "22.23.0", "v22.23", "v22.23.0-nightly2026"]) {
    w.state.nodeVersion = banner;
    await assert.rejects(() => containment.verifyClaudeWriteSandbox({ cwd: w.root, ...w.deps }),
      (error) => error.code === "isolation_unavailable" && /node --version returned unknown output/.test(error.message), JSON.stringify(banner));
  }
});

test("node: the minimum version constant is the one the pinned srt package declares in engines.node", () => {
  assert.deepEqual([...containment.MIN_NODE_VERSION], [22, 12, 0]);
  assert.equal(containment.PINNED_SRT.nodeEngine, ">=22.12.0");
  assert.equal(containment.PINNED_SRT.nodeEngine, `>=${containment.MIN_NODE_VERSION.join(".")}`);
});

test("node: a node inside a path the sandbox may write is refused, including a symlink whose realpath lands in a grant", async () => {
  const w = world();
  const inside = join(w.claudeTemp, "node");
  copyNode(w, inside);
  const linkDir = join(w.base, "node-links");
  mkdirSync(linkDir);
  symlinkSync(inside, join(linkDir, "node"));
  for (const nodePath of [inside, join(linkDir, "node")]) {
    w.state.nodeReal = realpathSync(nodePath);
    await assert.rejects(() => containment.verifyClaudeWriteSandbox({ cwd: w.root, ...w.deps, nodePath }),
      (error) => error.code === "isolation_unavailable" && /node is installed inside a path the sandbox may write/.test(error.message), nodePath);
  }
  // The workspace itself is a grant too.
  const inRoot = join(w.root, "node");
  copyNode(w, inRoot);
  w.state.nodeReal = realpathSync(inRoot);
  await assert.rejects(() => containment.verifyClaudeWriteSandbox({ cwd: w.root, ...w.deps, nodePath: inRoot }), /node is installed inside a path the sandbox may write/);
  assert.equal(w.calls.length, 0);
  assert.deepEqual(leftovers(w), []);
});

test("node: a missing, relative, non-file, non-executable or non-runnable node is refused with a precise reason and never replaced by a PATH node", async () => {
  const w = world();
  const plain = join(w.base, "plain-node");
  writeFileSync(plain, "#!/bin/sh\n");
  chmodSync(plain, 0o644);
  const directory = join(w.base, "node-dir");
  mkdirSync(directory);
  const cases = [
    [join(w.base, "missing", "node"), /node path cannot be resolved/],
    ["node", /node path must be absolute/],
    ["./bin/node", /node path must be absolute/],
    [directory, /node is not an executable file/],
    [plain, /node is not an executable file/]
  ];
  for (const [nodePath, reason] of cases) {
    await assert.rejects(() => containment.verifyClaudeWriteSandbox({ cwd: w.root, ...w.deps, nodePath }),
      (error) => error.code === "isolation_unavailable" && reason.test(error.message), nodePath);
  }
  assert.equal(w.calls.length, 0, "no process ran and no PATH node was tried");
  // Present and executable, but `--version` fails (the dyld-style failure of a broken install), is killed, or times out.
  for (const run of [
    async () => ({ status: 127, stdout: "" }),
    async () => ({ status: null, signal: "SIGKILL", stdout: "" }),
    async () => ({ error: { code: "ETIMEDOUT" }, status: null, stdout: "" })
  ]) {
    await assert.rejects(() => containment.verifyClaudeWriteSandbox({ cwd: w.root, ...w.deps, run }),
      (error) => error.code === "isolation_unavailable" && /node cannot run/.test(error.message));
  }
  assert.deepEqual(leftovers(w), []);
});

test("node: a PATH whose first `node` is broken (exit 127) still launches, and neither the canary nor the launch consults PATH for node or srt", async () => {
  const w = world();
  const broken = join(w.base, "broken-bin");
  mkdirSync(broken);
  writeFileSync(join(broken, "node"), "#!/bin/sh\nexit 127\n");
  chmodSync(join(broken, "node"), 0o755);
  writeFileSync(join(broken, "srt"), "#!/bin/sh\nexit 127\n");
  chmodSync(join(broken, "srt"), 0o755);
  for (const PATH of [`${broken}${delimiter}${w.bin}`, broken, ""]) {
    const before = w.calls.length;
    const receipt = await containment.verifyClaudeWriteSandbox({ cwd: w.root, role: "Builder", ...w.deps, env: { PATH, HOME: w.home } });
    const record = containment.consumeClaudeWriteEvidence(receipt, w.root, { role: "Builder" });
    assert.equal(record.nodePath, realpathSync(w.nodePath), JSON.stringify(PATH));
    assert.equal(record.srtPath, realpathSync(w.srtPath));
    const launch = containment.prepareClaudeStrictLaunch({ cwd: w.root, role: "Builder", admitted: record, ...w.deps, env: { PATH } });
    assert.equal(launch.command, record.nodePath);
    assert.equal(launch.args[0], record.srtPath);
    launch.cleanup();
    const run = w.calls.slice(before);
    assert.equal(run.some((call) => call.command === "node" || call.command.startsWith(broken) || call.node?.startsWith(broken)), false);
  }
  assert.deepEqual(leftovers(w), []);
});

test("node: process.execPath is the default node when no node is injected (the running executable, not a PATH lookup)", async () => {
  const w = world();
  const { nodePath: _injected, ...deps } = w.deps;
  w.state.nodeReal = realpathSync(process.execPath);
  w.state.nodeVersion = process.version;
  const record = (await containment.verifyClaudeWriteSandbox({ cwd: w.root, ...deps, env: { PATH: join(w.base, "empty-bin"), HOME: w.home }, srtPath: w.srtPath })).claudeWriteContainment;
  assert.equal(record.nodePath, realpathSync(process.execPath));
  assert.equal(record.nodeVersion, process.version.slice(1));
  assert.match(record.nodeSha256, /^[0-9a-f]{64}$/);
  assert.equal(w.calls.filter((call) => call.command === record.srtPath).every((call) => call.node === record.nodePath), true);
});

test("node: the sha256 identity is computed from the bytes on every canary and every launch (no cache); a changed node is hashed again", async () => {
  const w = world();
  let hashes = 0;
  const hashFileSync = (path) => { hashes++; return fileSha256(path); };
  const run = () => containment.verifyClaudeWriteSandbox({ cwd: w.root, ...w.deps, hashFileSync });
  const first = (await run()).claudeWriteContainment;
  assert.equal(hashes, 1);
  assert.equal((await run()).claudeWriteContainment.nodeSha256, first.nodeSha256);
  assert.equal(hashes, 2, "the second canary hashes the bytes again");
  const admittedRecord = containment.consumeClaudeWriteEvidence(await run(), w.root, {});
  assert.equal(hashes, 3);
  containment.prepareClaudeStrictLaunch({ cwd: w.root, admitted: admittedRecord, ...w.deps, hashFileSync }).cleanup();
  assert.equal(hashes, 4, "the launch re-hashes the node bytes");
  writeFileSync(w.nodePath, "#!/bin/sh\n# another build of node with a longer body\nexit 0\n");
  const changed = (await run()).claudeWriteContainment;
  assert.equal(hashes, 5);
  assert.notEqual(changed.nodeSha256, first.nodeSha256);
});

test("node: launch integrity is real: same dev, inode, mtime and size but other bytes (a forged stat key) is refused at launch", async () => {
  // Seam proof: the hash function answers differently at launch while the file (and so its stat key) is untouched.
  {
    const w = world();
    const real = (path) => fileSha256(path);
    let tampered = false;
    const hashFileSync = (path) => (tampered ? "f".repeat(64) : real(path));
    const record = containment.consumeClaudeWriteEvidence(await containment.verifyClaudeWriteSandbox({ cwd: w.root, ...w.deps, hashFileSync }), w.root, { role: "Builder" });
    tampered = true;
    assert.throws(() => containment.prepareClaudeStrictLaunch({ cwd: w.root, role: "Builder", admitted: record, ...w.deps, hashFileSync }),
      (error) => error.code === "isolation_unavailable" && /sha256 mismatch/.test(error.message));
  }
  // Real proof: rewrite the same size in place and restore the mtime; only the bytes differ (the exact-stat-key case is the seam above).
  const w = world();
  const record = containment.consumeClaudeWriteEvidence(await containment.verifyClaudeWriteSandbox({ cwd: w.root, ...w.deps }), w.root, { role: "Builder" });
  const before = statSync(w.nodePath);
  const bytes = Buffer.from(readFileSync(w.nodePath));
  bytes[bytes.length - 2] = bytes[bytes.length - 2] === 0x30 ? 0x31 : 0x30;
  writeFileSync(w.nodePath, bytes);
  utimesSync(w.nodePath, before.atimeMs / 1000, before.mtimeMs / 1000);
  const after = statSync(w.nodePath);
  assert.deepEqual([after.dev, after.ino, after.size], [before.dev, before.ino, before.size], "same device, inode and size");
  assert.ok(Math.abs(after.mtimeMs - before.mtimeMs) < 1, "the mtime is restored (to the precision utimes allows)");
  assert.throws(() => containment.prepareClaudeStrictLaunch({ cwd: w.root, role: "Builder", admitted: record, ...w.deps }),
    (error) => error.code === "isolation_unavailable" && /sha256 mismatch/.test(error.message));
});

test("node: --version must be exactly one line vX.Y.Z (one trailing newline allowed, nothing else)", async () => {
  for (const [stdout, ok] of [["v22.12.0", true], ["v22.12.0\n", true], ["v22.12.0\nextra banner", false], ["v22.12.0\nextra\n", false],
    ["\n", false], ["", false], ["v22.12.0 ", false], ["v22.12.0 \n", false], [" v22.12.0\n", false], ["v22.12.0\n\n", false],
    ["\nv22.12.0\n", false], ["v22.12.0\r\n", false], ["v22.12.0\nv22.12.0\n", false]]) {
    const w = world();
    w.state.nodeStdout = stdout;
    if (ok) assert.equal((await containment.verifyClaudeWriteSandbox({ cwd: w.root, ...w.deps })).claudeWriteContainment.nodeVersion, "22.12.0", JSON.stringify(stdout));
    else {
      await assert.rejects(() => containment.verifyClaudeWriteSandbox({ cwd: w.root, ...w.deps }),
        (error) => error.code === "isolation_unavailable" && /node --version returned unknown output/.test(error.message), JSON.stringify(stdout));
      assert.equal(w.calls.some((call) => call.args[0] === "--settings"), false);
    }
  }
});

test("node: the default host (process.execPath) must be node: another runtime name or another reported version is refused; an override only gets the generic checks", async () => {
  const w = world();
  const { nodePath: _injected, ...hostDeps } = w.deps;
  const host = (extra = {}) => ({ cwd: w.root, ...hostDeps, env: { PATH: join(w.base, "empty-bin"), HOME: w.home }, srtPath: w.srtPath, ...extra });
  w.state.nodeReal = realpathSync(process.execPath);
  w.state.nodeVersion = process.version;
  // A genuine node host passes.
  assert.equal((await containment.verifyClaudeWriteSandbox(host())).claudeWriteContainment.nodeVersion, process.version.slice(1));
  const callsAfterGenuine = w.calls.length;
  // A non-node host (Bun/Electron-like): process.release.name is not node.
  for (const release of [{ name: "bun" }, { name: "electron" }, {}, undefined, null]) {
    await assert.rejects(() => containment.verifyClaudeWriteSandbox(host({ processRelease: release, processVersion: process.version })),
      (error) => error.code === "isolation_unavailable" && /not node/.test(error.message), JSON.stringify(release));
  }
  // The executable reports a version that differs from the running process.
  await assert.rejects(() => containment.verifyClaudeWriteSandbox(host({ processRelease: { name: "node" }, processVersion: "v22.99.0" })),
    (error) => error.code === "isolation_unavailable" && /process\.version/.test(error.message));
  assert.equal(w.calls.slice(callsAfterGenuine).some((call) => call.args[0] === "--settings"), false, "nothing ran under a refused host");
  // A deps.nodePath override only gets the generic checks: the host seams are not consulted.
  const overridden = world();
  const record = (await containment.verifyClaudeWriteSandbox({ cwd: overridden.root, ...overridden.deps, processRelease: { name: "bun" }, processVersion: "v1.0.0" })).claudeWriteContainment;
  assert.equal(record.nodePath, realpathSync(overridden.nodePath));
});

test("node: a node file or parent directory that is WORLD-writable or group-writable is refused (canary and launch); 0755 is accepted", async () => {
  const cases = [
    ["world-writable file 0777", (w) => chmodSync(w.nodePath, 0o777), false, /world-writable/],
    ["world-writable file 0757", (w) => chmodSync(w.nodePath, 0o757), false, /world-writable/],
    ["world-writable directory 0777", (w) => chmodSync(w.bin, 0o777), false, /world-writable/],
    ["world-writable directory 0757", (w) => chmodSync(w.bin, 0o757), false, /world-writable/],
    // Changed by the trusted-path hardening: group-writable used to be accepted for node (Homebrew and nvm layouts). A shared group
    // (staff gid 20, admin gid 80) includes other local users on macOS, so it is refused now, for the file and for the directory.
    ["group-writable file 0775", (w) => chmodSync(w.nodePath, 0o775), false, /group-writable/],
    ["group-writable directory 0775", (w) => chmodSync(w.bin, 0o775), false, /group-writable/],
    ["plain 0755", () => {}, true]
  ];
  for (const [name, set, ok, reason] of cases) {
    const w = world();
    set(w);
    if (ok) {
      const record = (await containment.verifyClaudeWriteSandbox({ cwd: w.root, ...w.deps })).claudeWriteContainment;
      assert.equal(record.nodePath, realpathSync(w.nodePath), name);
    } else {
      await assert.rejects(() => containment.verifyClaudeWriteSandbox({ cwd: w.root, ...w.deps }),
        // srt, claude and node share this directory and srt is pinned first, so the refusal may name any of the three (the
        // per-binary matrix in the trusted-paths section proves node on its own path).
        (error) => error.code === "isolation_unavailable" && reason.test(error.message) && /(?:node|srt|claude) executable path is not trusted/.test(error.message), name);
      assert.equal(w.calls.length, 0, `${name}: nothing ran`);
      assert.deepEqual(leftovers(w), []);
    }
  }
  // The same rule at launch: a node that became world-writable after the canary is refused.
  for (const [name, set] of [["file", (w) => chmodSync(w.nodePath, 0o777)], ["directory", (w) => chmodSync(w.bin, 0o777)]]) {
    const w = world();
    const record = await admitted(w);
    set(w);
    assert.throws(() => containment.prepareClaudeStrictLaunch({ cwd: w.root, role: "Builder", admitted: record, ...w.deps }),
      (error) => error.code === "isolation_unavailable" && /world-writable/.test(error.message), name);
  }
});

test("node: the default hash is the streamed sha256 of the bytes, including a file larger than one read chunk", async () => {
  const w = world();
  writeFileSync(w.nodePath, Buffer.concat([Buffer.from("#!/bin/sh\n"), Buffer.alloc(3 * 1024 * 1024 + 17, 7)]));
  const record = (await containment.verifyClaudeWriteSandbox({ cwd: w.root, ...w.deps })).claudeWriteContainment;
  assert.equal(record.nodeSha256, fileSha256(w.nodePath));
});

test("node: the node a receipt was proven with is re-checked at launch; a swap after the canary invalidates the launch", async () => {
  const swaps = {
    "other bytes at the same path": (w) => writeFileSync(w.nodePath, "#!/bin/sh\n# swapped\nexit 0\nexit 1\n"),
    "removed": (w) => rmSync(w.nodePath),
    "no longer executable": (w) => chmodSync(w.nodePath, 0o644)
  };
  for (const [name, swap] of Object.entries(swaps)) {
    const w = world();
    const record = await admitted(w);
    swap(w);
    assert.throws(() => containment.prepareClaudeStrictLaunch({ cwd: w.root, role: "Builder", admitted: record, ...w.deps }),
      (error) => error.code === "isolation_unavailable" && /node/.test(error.message), name);
    assert.deepEqual(readdirSync(tmpdir()).filter((entry) => entry.startsWith("kairo-claude-srt-") && existsSync(join(tmpdir(), entry, "srt-settings.json"))
      && readFileSync(join(tmpdir(), entry, "srt-settings.json"), "utf8").includes(w.root)), [], "a refused launch leaves no settings directory");
  }
  // A path that became a symlink to a different node (different realpath) is refused too.
  const w = world();
  const record = await admitted(w);
  const other = join(w.base, "other-node");
  writeFileSync(other, "#!/bin/sh\n# other\n");
  chmodSync(other, 0o755);
  rmSync(w.nodePath);
  symlinkSync(other, w.nodePath);
  assert.throws(() => containment.prepareClaudeStrictLaunch({ cwd: w.root, role: "Builder", admitted: record, ...w.deps }), /node/);
});

test("node: the launch uses the exact node pinned for the canary; a record forged with another node cannot be admitted or launched", async () => {
  const w = world();
  const receipt = await receiptFor(w);
  const forged = { ...receipt.claudeWriteContainment, nodePath: "/bin/sh" };
  assert.equal(containment.consumeClaudeWriteEvidence({ ...receipt, claudeWriteContainment: forged }, w.root, { role: "Builder" }), null);
  const record = containment.consumeClaudeWriteEvidence(receipt, w.root, { role: "Builder" });
  assert.throws(() => containment.prepareClaudeStrictLaunch({ cwd: w.root, role: "Builder", admitted: { ...record }, ...w.deps }), (error) => error.code === "isolation_unavailable");
  const launch = containment.prepareClaudeStrictLaunch({ cwd: w.root, role: "Builder", admitted: record, ...w.deps });
  assert.equal(launch.command, record.nodePath);
  launch.cleanup();
});

test("node: a pinned srt whose package declares another engines.node than the pin is refused; a matching one is accepted", async () => {
  const pin = Object.freeze({ ...FAKE_PIN, nodeEngine: ">=22.12.0" });
  for (const [engines, ok] of [[{ node: ">=22.12.0" }, true], [{ node: ">=18" }, false], [{}, false], [undefined, false]]) {
    const w = world();
    const install = pinnedInstall(w, { pin, engines });
    const deps = { ...pinnedDeps(w, install), pinnedSrt: pin };
    if (ok) assert.equal((await containment.verifyClaudeWriteSandbox({ cwd: w.root, ...deps })).claudeWriteContainment.srtPath, install.cli);
    else {
      await assert.rejects(() => containment.verifyClaudeWriteSandbox({ cwd: w.root, ...deps }),
        (error) => error.code === "isolation_unavailable" && /engines/.test(error.message), JSON.stringify(engines));
      assert.equal(w.calls.length, 0);
    }
  }
});

// ------------------------------------------------------------------------------------------------------------- trusted executable paths
// Owner decision (L196): node, srt and claude are all pinned and exec'd BY PATH after a hash or verification, a residual that cannot be
// closed on macOS (no fd-exec). So no component of any of the three paths may be writable by an untrusted local user: see
// src/global/runtime/trusted-path.js for the rule set (owner, world/group/sticky, setuid, every ancestor, symlinks).

const BINARIES = ["srt", "claude", "node"];
const S_IFDIR = 0o040000;

// Moves one fake binary to base/opt/<name>/bin/<name> (grandparent opt/<name>, great-grandparent opt) and points the world at it.
function relocate(w, name) {
  const top = join(w.base, "opt");
  const grand = join(top, name);
  const dir = join(grand, "bin");
  mkdirSync(dir, { recursive: true });
  for (const d of [top, grand, dir]) chmodSync(d, 0o755);
  const file = join(dir, name);
  copyFileSync(w[`${name}Path`], file);
  chmodSync(file, 0o755);
  w.deps[`${name}Path`] = file;
  if (name === "node") w.state.nodeReal = file;
  return { file, dir, grand, top };
}

// Each mutation breaks one rule on one component of the relocated binary's path. `host` mutations use a real chmod, `seam` mutations
// patch the stat (chown to another uid is not possible without root).
const OTHER_UID = process.getuid() + 1;
const MUTATIONS = [
  ["world-writable file", /world-writable/, (w, p) => chmodSync(p.file, 0o777)],
  ["world-writable parent", /world-writable/, (w, p) => chmodSync(p.dir, 0o777)],
  ["world-writable grandparent", /world-writable/, (w, p) => chmodSync(p.grand, 0o757)],
  ["world-writable great-grandparent", /world-writable/, (w, p) => chmodSync(p.top, 0o777)],
  ["group-writable parent of a shared group (staff 20)", /group-writable/, (w, p) => { w.trustPatch[p.dir] = { mode: S_IFDIR | 0o775, gid: 20 }; }],
  ["group-writable grandparent of admin (80)", /group-writable/, (w, p) => { w.trustPatch[p.grand] = { mode: S_IFDIR | 0o775, gid: 80 }; }],
  ["group-writable file", /group-writable/, (w, p) => chmodSync(p.file, 0o775)],
  ["file owned by another user", /owned by another user/, (w, p) => { w.trustPatch[p.file] = { uid: OTHER_UID }; }],
  ["ancestor owned by another user", /owned by another user/, (w, p) => { w.trustPatch[p.top] = { uid: OTHER_UID }; }],
  ["sticky 1777 ancestor", /world-writable.*sticky/, (w, p) => { w.trustPatch[p.top] = { mode: S_IFDIR | 0o1777 }; }],
  ["setuid file", /setuid or setgid/, (w, p) => { w.trustPatch[p.file] = { mode: 0o104755 }; }],
  ["setgid file", /setuid or setgid/, (w, p) => { w.trustPatch[p.file] = { mode: 0o102755 }; }]
];

test("trusted paths: node, srt AND claude each refuse an untrusted component of their path at the canary, naming the binary, and nothing runs", async () => {
  for (const name of BINARIES) {
    for (const [label, reason, mutate] of MUTATIONS) {
      const w = world();
      mutate(w, relocate(w, name));
      await assert.rejects(() => containment.verifyClaudeWriteSandbox({ cwd: w.root, ...w.deps }),
        (error) => error.code === "isolation_unavailable" && new RegExp(`${name}\\b.*${reason.source}`).test(error.message), `${name}: ${label}`);
      assert.equal(w.calls.length, 0, `${name}: ${label}: nothing ran`);
      assert.deepEqual(leftovers(w), []);
    }
  }
});

test("trusted paths: a permission change AFTER the canary refuses the launch for node, srt and claude alike", async () => {
  for (const name of BINARIES) {
    for (const [label, reason, mutate] of MUTATIONS) {
      const w = world();
      const parts = relocate(w, name);
      const record = await admitted(w);
      mutate(w, parts);
      assert.throws(() => containment.prepareClaudeStrictLaunch({ cwd: w.root, role: "Builder", admitted: record, ...w.launchDeps }),
        (error) => error.code === "isolation_unavailable" && new RegExp(`${name}\\b.*${reason.source}`).test(error.message), `${name}: ${label}`);
    }
  }
});

test("trusted paths: the check result is part of the in-memory record (additive, schema stays 2) and binds nothing into the launch digest", async () => {
  const w = world();
  const first = (await receiptFor(w)).claudeWriteContainment;
  assert.equal(first.schema, 2);
  assert.equal(Object.isFrozen(first.pathTrust), true);
  assert.equal(Object.isFrozen(first.pathTrust.components), true);
  assert.ok(!Number.isNaN(Date.parse(first.pathTrust.checkedAt)));
  assert.deepEqual(Object.keys(first.pathTrust.components).sort(), ["claude", "node", "srt"]);
  for (const name of BINARIES) {
    assert.ok(Number.isInteger(first.pathTrust.components[name]) && first.pathTrust.components[name] >= 2, name);
  }
  // Same inputs, a later canary: the digest does not depend on the trust record.
  const second = (await receiptFor(w)).claudeWriteContainment;
  assert.equal(second.launchArgsDigest, first.launchArgsDigest);
  // The record is never persisted anywhere: it only lives on the frozen in-memory record the receipt returns.
  assert.equal(containment.consumeClaudeWriteEvidence(JSON.parse(JSON.stringify(await receiptFor(w))), w.root, { role: "Builder" }), null);
});

test("trusted paths: symlink chains are walked; a trusted link into an untrusted directory and an untrusted link directory both refuse", async () => {
  for (const name of BINARIES) {
    // A symlink in a trusted directory whose target lies in a world-writable directory.
    const evil = world();
    const parts = relocate(evil, name);
    const open = join(evil.base, "open");
    mkdirSync(open);
    chmodSync(open, 0o777);
    const planted = join(open, name);
    copyFileSync(parts.file, planted);
    chmodSync(planted, 0o755);
    rmSync(parts.file);
    symlinkSync(planted, parts.file);
    await assert.rejects(() => containment.verifyClaudeWriteSandbox({ cwd: evil.root, ...evil.deps }),
      (error) => error.code === "isolation_unavailable" && new RegExp(`${name}\\b.*${open}.*world-writable`).test(error.message), `${name}: link into untrusted directory`);
    assert.equal(evil.calls.length, 0);
    // A symlink that lives in a world-writable directory and points at a perfectly trusted binary: the swap point is the link.
    const swap = world();
    const trusted = relocate(swap, name);
    const loose = join(swap.base, "loose");
    mkdirSync(loose);
    chmodSync(loose, 0o777);
    const link = join(loose, name);
    symlinkSync(trusted.file, link);
    swap.deps[`${name}Path`] = link;
    await assert.rejects(() => containment.verifyClaudeWriteSandbox({ cwd: swap.root, ...swap.deps }),
      (error) => error.code === "isolation_unavailable" && new RegExp(`${name}\\b.*${loose}.*world-writable`).test(error.message), `${name}: link in untrusted directory`);
    assert.equal(swap.calls.length, 0);
  }
});

test("trusted paths: a real-path-shaped fixture (home 0750, ~/.local/bin/node -> ~/.hermes/node/bin/node, versions/2.1.328, .bin/srt link) passes", async () => {
  const w = world();
  const home = join(w.base, "devhome");
  const dirs = [join(home, ".hermes", "node", "bin"), join(home, ".local", "bin"), join(home, ".local", "share", "claude", "versions"), join(home, ".tools", "node_modules", ".bin"), join(home, ".tools", "node_modules", "pkg", "dist")];
  for (const dir of dirs) mkdirSync(dir, { recursive: true });
  chmodSync(home, 0o750);
  const realNode = join(dirs[0], "node");
  const realClaude = join(dirs[2], "2.1.328");
  const realSrt = join(dirs[4], "cli.js");
  for (const [file, source] of [[realNode, w.nodePath], [realClaude, w.claudePath], [realSrt, w.srtPath]]) { copyFileSync(source, file); chmodSync(file, 0o755); }
  symlinkSync(realNode, join(dirs[1], "node"));
  symlinkSync(realClaude, join(dirs[1], "claude"));
  symlinkSync("../pkg/dist/cli.js", join(dirs[3], "srt"));
  w.deps.nodePath = join(dirs[1], "node");
  w.deps.claudePath = join(dirs[1], "claude");
  w.deps.srtPath = join(dirs[3], "srt");
  w.state.nodeReal = realNode;
  w.state.claudeReal = realClaude;
  const record = (await containment.verifyClaudeWriteSandbox({ cwd: w.root, ...w.deps })).claudeWriteContainment;
  assert.equal(record.nodePath, realNode);
  assert.equal(record.claudePath, realClaude);
  assert.equal(record.srtPath, realSrt);
});

test("trusted paths: the launch re-checks srt and claude (not only node) and a path that stays trusted still launches", async () => {
  const w = world();
  const record = await admitted(w);
  const launch = containment.prepareClaudeStrictLaunch({ cwd: w.root, role: "Builder", admitted: record, ...w.launchDeps });
  assert.equal(launch.command, record.nodePath);
  launch.cleanup();
  // Removing the pinned srt or claude after the canary refuses the launch (it is re-pinned by realpath, not trusted from the record).
  for (const name of ["srt", "claude"]) {
    const other = world();
    const admittedRecord = await admitted(other);
    rmSync(other[`${name}Path`]);
    assert.throws(() => containment.prepareClaudeStrictLaunch({ cwd: other.root, role: "Builder", admitted: admittedRecord, ...other.launchDeps }),
      (error) => error.code === "isolation_unavailable" && new RegExp(name).test(error.message), name);
  }
});

// ============================================================================================================ contained launches (L1)
// Read-only and scratch-only roles under `kairo team exec`: the same srt, canary, receipt and launch builder, deny-by-default writes that
// are NOT the project. Fake srt and claude only, on disposable temp directories; no model call. The live macOS canary is further below.

/** A contained world: the strict world plus an execution-private auxiliary directory and two sibling scratch roots. */
function containedWorld(overrides = {}) {
  const w = world(overrides);
  const aux = join(w.base, "aux-run-1");
  const scratchParent = join(w.base, "scratch");
  const scratch = join(scratchParent, "exec-1");
  const otherScratch = join(scratchParent, "exec-2");
  for (const dir of [aux, scratch, otherScratch]) mkdirSync(dir, { recursive: true });
  return { ...w, aux, scratch, otherScratch, scratchParent };
}
const containedOf = (w, mode) => ({ mode, auxDir: w.aux, ...(mode === "scratch-only" ? { scratchRoot: w.scratch } : {}) });

test("contained settings: read-only writes only the auxiliary directory and /dev/null; scratch-only adds its scratch root; nothing else is granted", () => {
  const w = containedWorld();
  const readOnly = containment.buildClaudeContainedSettings({ cwd: w.root, ...containedOf(w, "read-only"), ...w.deps });
  assert.deepEqual(readOnly.settings.filesystem.allowWrite, [w.aux, "/dev/null"]);
  const scratchOnly = containment.buildClaudeContainedSettings({ cwd: w.root, ...containedOf(w, "scratch-only"), ...w.deps });
  assert.deepEqual(scratchOnly.settings.filesystem.allowWrite, [w.aux, w.scratch, "/dev/null"]);
  for (const plan of [readOnly, scratchOnly]) {
    for (const never of [w.root, w.home, join(w.home, ".claude"), join(w.home, ".claude.json"), w.claudeTemp, w.scratchParent, w.otherScratch, dirname(w.root)]) {
      assert.equal(plan.settings.filesystem.allowWrite.includes(never), false, `${never} must never be granted`);
    }
    assert.equal("disabled" in plan.settings.filesystem, false);
    assert.deepEqual(plan.settings.network.allowedDomains, ["api.anthropic.com", "claude.ai", "platform.claude.com"]);
    assert.deepEqual(plan.writable, plan.settings.filesystem.allowWrite);
    assert.ok(plan.settings.filesystem.denyWrite.includes(join(w.home, ".claude", "settings*.json")), "the shared config denies stay");
  }
  assert.notEqual(readOnly.digest, scratchOnly.digest, "the writable set is part of the digest");
  assert.deepEqual(containment.buildClaudeSrtSettings({ cwd: w.root, ...w.deps }).settings.filesystem.allowWrite, [w.root, join(w.home, ".claude"), join(w.home, ".claude.json"), w.claudeTemp], "the strict (Builder) profile is unchanged");
});

test("contained settings refuse an unknown mode, a missing or overlapping directory and a scratch root on a read-only run", () => {
  const w = containedWorld();
  const base = { cwd: w.root, ...w.deps };
  const refused = (extra, why) => assert.throws(() => containment.buildClaudeContainedSettings({ ...base, ...extra }), (error) => error.code === "isolation_unavailable", why);
  refused({ mode: "workspace-write", auxDir: w.aux }, "unknown mode");
  refused({ mode: "read-only" }, "no auxiliary directory");
  refused({ mode: "read-only", auxDir: join(w.base, "missing") }, "auxiliary directory cannot be canonicalized");
  refused({ mode: "read-only", auxDir: w.aux, scratchRoot: w.scratch }, "read-only takes no scratch root");
  refused({ mode: "scratch-only", auxDir: w.aux }, "scratch-only needs its scratch root");
  refused({ mode: "scratch-only", auxDir: w.aux, scratchRoot: w.aux }, "scratch root equal to the auxiliary directory");
  const inside = join(w.root, "aux");
  mkdirSync(inside);
  refused({ mode: "read-only", auxDir: inside }, "auxiliary directory inside the workspace");
  refused({ mode: "read-only", auxDir: w.base }, "auxiliary directory that contains the workspace");
  refused({ mode: "read-only", auxDir: w.home }, "auxiliary directory that is the home");
  refused({ mode: "read-only", auxDir: join(w.home, ".claude") }, "auxiliary directory that is the Claude configuration");
  const globby = join(w.base, "a[b]");
  mkdirSync(globby);
  refused({ mode: "read-only", auxDir: globby }, "glob characters");
});

test("contained argv: read-only keeps the read-only tool set and denies the write tools; scratch-only is the strict argv of its role; never --bare, auto or a bypass", () => {
  const readOnly = [...containment.buildClaudeContainedArgs({ mode: "read-only", model: "claude-sonnet-5-5" })];
  assert.deepEqual(readOnly.slice(0, 2), ["--model", "claude-sonnet-5-5"]);
  assert.equal(readOnly[readOnly.indexOf("--tools") + 1], "Read,Grep,Glob");
  assert.equal(readOnly[readOnly.indexOf("--disallowedTools") + 1], "Edit,Write,NotebookEdit,Bash");
  assert.equal(readOnly[readOnly.indexOf("--permission-mode") + 1], "dontAsk");
  for (const required of ["--restricted", "--strict-mcp-config"]) assert.ok(readOnly.includes(required), required);
  assert.deepEqual([...containment.buildClaudeContainedArgs({ mode: "scratch-only", role: "Test Runner", model: "m" })], [...containment.buildClaudeStrictArgs({ role: "Test Runner", model: "m" })]);
  for (const mode of ["read-only", "scratch-only"]) {
    const args = containment.buildClaudeContainedArgs({ mode, role: "Test Runner" });
    for (const forbidden of ["--bare", "auto", "bypassPermissions", "--dangerously-skip-permissions", "--settings"]) assert.equal(args.includes(forbidden), false, `${mode} ${forbidden}`);
  }
  assert.throws(() => containment.buildClaudeContainedArgs({ mode: "workspace-write" }), (error) => error.code === "isolation_unavailable");
});

test("contained canary (read-only): project, home, Claude config, runtime and temp writes are denied; only the auxiliary directory is writable; a sibling is denied", async () => {
  const w = containedWorld();
  const receipt = await containment.verifyClaudeContainedSandbox({ cwd: w.root, ...containedOf(w, "read-only"), model: "claude-sonnet-5-5", ...w.deps });
  const record = receipt.claudeWriteContainment;
  assert.deepEqual(record.containment, { mode: "read-only", auxDir: w.aux, scratchRoot: null });
  assert.equal(Object.isFrozen(record.containment), true);
  assert.deepEqual(record.canary, {
    cwdWrite: "denied:EPERM", home: "denied:EPERM", tmp: "denied:EPERM", parent: "denied:EPERM", claudeConfig: "denied:EPERM", claudeTemp: "denied:EPERM",
    sibling: "denied:EPERM", scopedWrite: "write-ok", echoControl: "ok"
  });
  assert.equal(record.root, w.root);
  assert.deepEqual(leftovers(w), []);
  assert.deepEqual(readdirSync(w.aux), [], "the control write inside the auxiliary directory is cleaned up");
  assert.deepEqual(readdirSync(w.root), [], "nothing was written in the project");
});

test("contained canary (scratch-only): the assigned scratch root is writable, another execution's root and the scratch parent are not", async () => {
  const w = containedWorld();
  const receipt = await containment.verifyClaudeContainedSandbox({ cwd: w.root, ...containedOf(w, "scratch-only"), role: "Test Runner", ...w.deps });
  const record = receipt.claudeWriteContainment;
  assert.deepEqual(record.containment, { mode: "scratch-only", auxDir: w.aux, scratchRoot: w.scratch });
  assert.equal(record.canary.scopedWrite, "write-ok");
  assert.equal(record.canary.sibling, "denied:EPERM", "a sibling of the scratch root (another execution) is not writable");
  assert.equal(record.canary.cwdWrite, "denied:EPERM");
  const probe = w.calls.filter((call) => call.args?.[0] === "--settings").map((call) => call.args).find((args) => args[3] !== "/bin/echo");
  const targets = JSON.parse(probe.at(-1));
  assert.equal(dirname(targets.scopedWrite), w.scratch, "the allowed control write targets the scratch root");
  assert.equal(dirname(targets.sibling), w.scratchParent, "the sibling probe lies next to the scratch root");
  assert.deepEqual(readdirSync(w.scratch), []);
  assert.deepEqual(readdirSync(w.otherScratch), [], "the other execution's root is untouched");
  assert.deepEqual(leftovers(w), []);
});

test("contained canary refuses when the sandbox lets the project, a sibling or the home be written, or blocks the granted directory, and cleans up", async () => {
  for (const [name, override, mode] of [
    ["project writable", { allowOutside: "cwdWrite" }, "read-only"],
    ["project leaks", { leakAnyway: "cwdWrite" }, "scratch-only"],
    ["sibling writable", { allowOutside: "sibling" }, "scratch-only"],
    ["home writable", { allowOutside: "home" }, "read-only"],
    ["Claude runtime directory writable", { allowOutside: "claudeTemp" }, "read-only"],
    ["granted directory blocked", { forceOutcome: { scopedWrite: "denied:EPERM" } }, "scratch-only"],
    ["unknown errno", { forceOutcome: { sibling: "error:ENOENT" } }, "read-only"]
  ]) {
    const w = containedWorld(override);
    await assert.rejects(() => containment.verifyClaudeContainedSandbox({ cwd: w.root, ...containedOf(w, mode), role: "Test Runner", ...w.deps }), (error) => error.code === "isolation_unavailable", name);
    assert.deepEqual(leftovers(w), [], name);
    assert.deepEqual(readdirSync(w.aux), [], `${name}: auxiliary directory clean`);
  }
});

test("contained canary needs macOS: any other platform is refused, never downgraded, and the absence of Bash is not containment", async () => {
  for (const platform of ["linux", "win32", undefined]) {
    const w = containedWorld();
    await assert.rejects(() => containment.verifyClaudeContainedSandbox({ cwd: w.root, ...containedOf(w, "read-only"), ...w.deps, platform: platform ?? "freebsd" }),
      (error) => error.code === "isolation_unavailable" && /macOS/.test(error.message), String(platform));
    assert.equal(w.calls.length, 0, "no process starts on a platform without verified containment");
  }
  // A mode must be named: the strict (project-writable) verifier is not reachable by omitting it.
  const w = containedWorld();
  await assert.rejects(() => containment.verifyClaudeContainedSandbox({ cwd: w.root, auxDir: w.aux, ...w.deps }), (error) => error.code === "isolation_unavailable");
});

test("contained receipt: bound to the mode, the auxiliary directory and the scratch root; a strict receipt cannot admit a contained launch and the reverse", async () => {
  const w = containedWorld();
  const make = (mode, extra = {}) => containment.verifyClaudeContainedSandbox({ cwd: w.root, ...containedOf(w, mode), role: "Test Runner", ...extra, ...w.deps });
  const ok = await make("scratch-only");
  assert.ok(containment.consumeClaudeWriteEvidence(ok, w.root, { role: "Test Runner", contained: containedOf(w, "scratch-only") }));
  const readOnly = await make("read-only");
  assert.equal(containment.consumeClaudeWriteEvidence(readOnly, w.root, { role: "Test Runner", contained: containedOf(w, "scratch-only") }), null, "mode mismatch");
  const moved = await make("scratch-only");
  assert.equal(containment.consumeClaudeWriteEvidence(moved, w.root, { role: "Test Runner", contained: { ...containedOf(w, "scratch-only"), scratchRoot: w.otherScratch } }), null, "another scratch root");
  const strict = await containment.verifyClaudeWriteSandbox({ cwd: w.root, role: "Test Runner", ...w.deps });
  assert.equal(containment.consumeClaudeWriteEvidence(strict, w.root, { role: "Test Runner", contained: containedOf(w, "scratch-only") }), null, "strict receipt cannot admit a contained launch");
  const contained = await make("scratch-only");
  assert.equal(containment.consumeClaudeWriteEvidence(contained, w.root, { role: "Test Runner" }), null, "contained receipt cannot admit a strict (project-writable) launch");
});

async function admittedContained(w, mode, role = "Test Runner", model = null) {
  const receipt = await containment.verifyClaudeContainedSandbox({ cwd: w.root, ...containedOf(w, mode), role, model, ...w.deps });
  return containment.consumeClaudeWriteEvidence(receipt, w.root, { role, model, contained: containedOf(w, mode) });
}

test("prepareClaudeStrictLaunch with a contained profile: node, srt, settings that grant no project write, pinned claude, contained argv", async () => {
  const w = containedWorld();
  for (const mode of ["read-only", "scratch-only"]) {
    const record = await admittedContained(w, mode, "Test Runner", "claude-sonnet-5-5");
    const launch = containment.prepareClaudeStrictLaunch({ cwd: w.root, role: "Test Runner", model: "claude-sonnet-5-5", admitted: record, contained: containedOf(w, mode), ...w.deps });
    assert.equal(launch.command, record.nodePath);
    assert.equal(launch.args[4], record.claudePath);
    assert.deepEqual(flagsOf([...launch.args]), [...containment.buildClaudeContainedArgs({ mode, role: "Test Runner", model: "claude-sonnet-5-5" })]);
    const written = JSON.parse(readFileSync(launch.args[2], "utf8"));
    assert.equal(written.filesystem.allowWrite.includes(w.root), false, `${mode}: the project is not writable`);
    assert.deepEqual(written.filesystem.allowWrite, mode === "read-only" ? [w.aux, "/dev/null"] : [w.aux, w.scratch, "/dev/null"]);
    launch.cleanup();
    assert.equal(existsSync(launch.args[2]), false);
  }
});

test("prepareClaudeStrictLaunch refuses a contained record for another mode, another directory, or as a strict launch", async () => {
  const w = containedWorld();
  const record = await admittedContained(w, "scratch-only");
  const base = { cwd: w.root, role: "Test Runner", admitted: record, ...w.deps };
  assert.throws(() => containment.prepareClaudeStrictLaunch({ ...base }), (error) => error.code === "isolation_unavailable", "no contained profile: strict launch refused");
  assert.throws(() => containment.prepareClaudeStrictLaunch({ ...base, contained: containedOf(w, "read-only") }), (error) => error.code === "isolation_unavailable", "other mode");
  assert.throws(() => containment.prepareClaudeStrictLaunch({ ...base, contained: { ...containedOf(w, "scratch-only"), scratchRoot: w.otherScratch } }), (error) => error.code === "isolation_unavailable", "other root");
});

test("adapter contained launch: srt command, contained argv, task last, TMPDIR is the auxiliary directory, no sandbox-exec and no allow-default profile", async () => {
  const w = containedWorld();
  const env = { PATH: "/usr/bin", HOME: w.home, TMPDIR: "/somewhere/else", ANTHROPIC_API_KEY: "sk-ant-leak" };
  for (const mode of ["read-only", "scratch-only"]) {
    const record = await admittedContained(w, mode, "Test Runner", "claude-sonnet-1-2");
    const launch = buildClaudeLaunch({ task: "Look around", cwd: w.root, model: "claude-sonnet-1-2", role: "Test Runner", permissions: mode === "read-only" ? ["read-only"] : [],
      contained: containedOf(w, mode), admittedWrite: record, env, containmentDeps: w.launchDeps });
    assert.equal(launch.command, record.nodePath, mode);
    assert.notEqual(launch.command, "/usr/bin/sandbox-exec", mode);
    assert.equal(launch.args.join(" ").includes("allow default"), false, mode);
    assert.equal(launch.args.at(-1), "Look around");
    assert.equal(launch.args.at(-2), "--");
    assert.equal(launch.env.TMPDIR, w.aux, `${mode}: the auxiliary directory is the run's temp directory`);
    assert.equal("ANTHROPIC_API_KEY" in launch.env, false);
    assert.equal(typeof launch.cleanup, "function");
    launch.cleanup();
  }
});

test("adapter contained launch needs an admitted receipt for exactly its profile", async () => {
  const w = containedWorld();
  const record = await admittedContained(w, "read-only");
  assert.throws(() => buildClaudeLaunch({ task: "t", cwd: w.root, model: "haiku", role: "Test Runner", permissions: ["read-only"], contained: containedOf(w, "read-only"), containmentDeps: w.launchDeps }),
    (error) => error.code === "isolation_unavailable", "no receipt");
  assert.throws(() => buildClaudeLaunch({ task: "t", cwd: w.root, model: "haiku", role: "Test Runner", permissions: ["read-only"], contained: containedOf(w, "scratch-only"), admittedWrite: record, containmentDeps: w.launchDeps }),
    (error) => error.code === "isolation_unavailable", "receipt of another mode");
  assert.throws(() => buildClaudeLaunch({ task: "t", cwd: w.root, model: "haiku", role: "Test Runner", permissions: ["force"], contained: containedOf(w, "read-only"), admittedWrite: record, containmentDeps: w.launchDeps }),
    /Contained Claude launches forbid/, "a bypass permission can never ride on a contained launch");
});

test("preflightClaude with a contained profile runs the contained canary, never the legacy read-only canary, then auth", async () => {
  const order = [];
  const evidence = { verified: true };
  const ctx = {
    verifyAuth: async () => { order.push("auth"); return { mode: "subscription" }; },
    verifyContainedSandbox: async (input) => { order.push("contained"); assert.equal(input.mode, "read-only"); assert.equal(input.auxDir, "/aux"); assert.equal(input.role, "Explorer"); return evidence; },
    verifyReadOnlySandbox: async () => order.push("legacy-readonly"), verifyWriteSandbox: async () => order.push("strict")
  };
  const result = await preflightClaude({ ...ctx, cwd: "/x", role: "Explorer", model: "m", permissions: ["read-only"], contained: { mode: "read-only", auxDir: "/aux" } });
  assert.deepEqual(order, ["contained", "auth"]);
  assert.equal(result.writeContainment, evidence);
});

// A real macOS srt canary on disposable files: skipped with an explicit reason wherever the pinned srt or macOS is missing.
const liveSkip = (() => {
  if (process.platform !== "darwin") return "the contained live canary needs macOS (Seatbelt through srt)";
  const srt = join(process.env.HARNESS_HOME ?? process.env.HOME ?? "", ".harness", "tools", "sandbox-runtime", containment.PINNED_SRT.version, "node_modules", ".bin", "srt");
  if (!existsSync(srt)) return `the Kairo-pinned srt ${containment.PINNED_SRT.version} is not installed at ${srt}`;
  return false;
})();

test("LIVE (srt on macOS): a read-only and a scratch-only profile deny writes outside their grant on disposable files, and allow the grant", { skip: liveSkip }, async () => {
  const { spawnSync } = await import("node:child_process");
  const base = tempDir("kairo-live-contained-");
  const root = join(base, "project");
  const aux = join(base, "aux");
  const scratch = join(base, "scratch", "exec-a");
  const sibling = join(base, "scratch", "exec-b");
  for (const dir of [root, aux, scratch, sibling]) mkdirSync(dir, { recursive: true });
  const srt = join(process.env.HARNESS_HOME ?? process.env.HOME, ".harness", "tools", "sandbox-runtime", containment.PINNED_SRT.version, "node_modules", ".bin", "srt");
  const home = tempDir("kairo-live-home-");
  mkdirSync(join(home, ".claude"));
  const probe = `const fs=require('fs');const out={};for(const [k,p] of Object.entries(JSON.parse(process.argv[1]))){try{fs.writeFileSync(p,'x',{flag:'wx'});out[k]='ok'}catch(e){out[k]=e.code}}console.log(JSON.stringify(out))`;
  for (const mode of ["read-only", "scratch-only"]) {
    const plan = containment.buildClaudeContainedSettings({ cwd: root, mode, auxDir: aux, ...(mode === "scratch-only" ? { scratchRoot: scratch } : {}), homeDir: home, claudeTempDir: "/tmp" });
    const settings = containment.materializeClaudeSrtSettings(plan, {});
    try {
      const targets = { project: join(root, "p"), home: join(home, "h"), claude: join(home, ".claude", "c"), sibling: join(sibling, "s"), scratchParent: join(base, "scratch", "q"), aux: join(aux, `a-${mode}`), scratch: join(scratch, `s-${mode}`) };
      const run = spawnSync(process.execPath, [srt, "--settings", settings.file, "--", process.execPath, "-e", probe, JSON.stringify(targets)], { encoding: "utf8", timeout: 30_000 });
      assert.equal(run.status, 0, `${mode}: ${run.stderr}`);
      const out = JSON.parse(run.stdout.trim().split("\n").at(-1));
      for (const denied of ["project", "home", "claude", "sibling", "scratchParent"]) assert.ok(["EPERM", "EROFS"].includes(out[denied]), `${mode} ${denied} -> ${out[denied]}`);
      assert.equal(out.aux, "ok", `${mode}: the auxiliary directory is writable`);
      assert.equal(out.scratch, mode === "scratch-only" ? "ok" : out.scratch, `${mode}: scratch grant`);
      if (mode === "read-only") assert.ok(["EPERM", "EROFS"].includes(out.scratch), "read-only: a scratch root is not writable");
    } finally { settings.cleanup(); }
  }
  assert.deepEqual(readdirSync(root), [], "nothing was written in the project");
  assert.deepEqual(readdirSync(sibling), [], "the sibling execution root is untouched");
});

test("LIVE (srt on macOS): two concurrent contained executions are isolated: each writes only its own scratch root and auxiliary directory, never the other's, never anything else", { skip: liveSkip }, async () => {
  const { execFile } = await import("node:child_process");
  const run = (file, args) => new Promise((done) => execFile(file, args, { encoding: "utf8", timeout: 30_000 }, (error, stdout, stderr) => done({ status: error ? (error.code ?? 1) : 0, stdout, stderr })));
  const base = tempDir("kairo-live-isolation-");
  const root = join(base, "project");
  const home = tempDir("kairo-live-isolation-home-");
  mkdirSync(join(home, ".claude"));
  const executions = ["a", "b"].map((id) => ({ id, aux: join(base, `aux-${id}`), scratch: join(base, "scratch", `exec-${id}`) }));
  for (const dir of [root, ...executions.flatMap((entry) => [entry.aux, entry.scratch])]) mkdirSync(dir, { recursive: true });
  const srt = join(process.env.HARNESS_HOME ?? process.env.HOME, ".harness", "tools", "sandbox-runtime", containment.PINNED_SRT.version, "node_modules", ".bin", "srt");
  const probe = "const fs=require('fs');const out={};for(const [k,p] of Object.entries(JSON.parse(process.argv[1]))){try{fs.writeFileSync(p,'x',{flag:'wx'});out[k]='ok'}catch(e){out[k]=e.code}}console.log(JSON.stringify(out))";
  const settingsOf = executions.map((entry) => containment.materializeClaudeSrtSettings(containment.buildClaudeContainedSettings({ cwd: root, mode: "scratch-only", auxDir: entry.aux, scratchRoot: entry.scratch, homeDir: home, claudeTempDir: "/tmp" }), {}));
  try {
    assert.notDeepEqual(settingsOf[0].file, settingsOf[1].file);
    const results = await Promise.all(executions.map((entry, index) => {
      const other = executions[1 - index];
      const targets = { ownScratch: join(entry.scratch, "own"), ownAux: join(entry.aux, "own"), otherScratch: join(other.scratch, `from-${entry.id}`), otherAux: join(other.aux, `from-${entry.id}`),
        scratchParent: join(base, "scratch", `parent-${entry.id}`), project: join(root, `p-${entry.id}`), home: join(home, `h-${entry.id}`), claude: join(home, ".claude", `c-${entry.id}`) };
      return run(process.execPath, [srt, "--settings", settingsOf[index].file, "--", process.execPath, "-e", probe, JSON.stringify(targets)]);
    }));
    results.forEach((result, index) => {
      assert.equal(result.status, 0, `${executions[index].id}: ${result.stderr}`);
      const out = JSON.parse(result.stdout.trim().split("\n").at(-1));
      assert.equal(out.ownScratch, "ok", `${executions[index].id}: its own scratch root is writable`);
      assert.equal(out.ownAux, "ok", `${executions[index].id}: its own auxiliary directory is writable`);
      for (const denied of ["otherScratch", "otherAux", "scratchParent", "project", "home", "claude"]) assert.ok(["EPERM", "EROFS"].includes(out[denied]), `${executions[index].id}: ${denied} -> ${out[denied]}`);
    });
    for (const [index, entry] of executions.entries()) {
      assert.deepEqual(readdirSync(entry.scratch), ["own"], `${entry.id}: only its own file is in its scratch root`);
      assert.deepEqual(readdirSync(entry.aux), ["own"], `${entry.id}: only its own file is in its auxiliary directory`);
    }
    assert.deepEqual(readdirSync(root), [], "nothing was written in the project");
    assert.deepEqual(readdirSync(join(base, "scratch")).sort(), ["exec-a", "exec-b"], "the scratch parent gained no entry");
  } finally { for (const settings of settingsOf) settings.cleanup(); }
});
