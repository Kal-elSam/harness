// Claude verified-write containment (srt whole-process). Every test uses FAKE srt and claude executables: no real srt, no real claude,
// no model call. The fake srt below applies the same allow/deny rule the real profile expresses, on real temporary directories, so
// leaks and cleanup are observable on disk.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync
} from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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
  for (const file of [srtPath, claudePath]) {
    writeFileSync(file, "#!/bin/sh\nexit 0\n");
    chmodSync(file, 0o755);
  }
  const calls = [];
  const state = { allowOutside: null, leakAnyway: null, forceOutcome: {}, skipCwdCreate: false, echo: "kairo-control-ok", srtVersion: "0.0.83", claudeVersion: "2.1.328 (Claude Code)", ...overrides };
  const profile = () => JSON.parse(readFileSync(calls.at(-1).args[1], "utf8"));
  const allowed = (path, settings) => {
    const fs = settings.filesystem;
    const inside = (parent) => path === parent || path.startsWith(`${parent}/`);
    const globMatch = (pattern) => (pattern.includes("*")
      ? new RegExp(`^${pattern.replace(/[.+^${}()|\\]/g, "\\$&").replace(/\*/g, "[^/]*")}$`).test(path)
      : inside(pattern));
    return fs.allowWrite.some(inside) && !fs.denyWrite.some(globMatch);
  };
  const simulate = (command, args) => {
    calls.push({ command, args });
    if (command === claudePath || command.endsWith("/claude")) return { status: 0, stdout: `${state.claudeVersion}\n` };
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
  const deps = {
    platform: "darwin", homeDir: home, claudeTempDir: claudeTemp, tempDir: tempDirectory, srtPath, claudePath,
    env: { PATH: bin }, run: async (command, args) => simulate(command, args)
  };
  // What buildClaudeLaunch needs to rebuild the same profile; the launch environment itself stays the caller's (process.env).
  const launchDeps = { homeDir: home, claudeTempDir: claudeTemp };
  return { base, root, home, claudeTemp, tempDirectory, bin, srtPath, claudePath, calls, state, simulate, deps, launchDeps, profile };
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
  assert.equal(record.schema, 1);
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
  "the probe fails to run": () => ({ run: async () => ({ status: 1, stdout: "" }) }),
  "the probe times out": () => ({ run: async () => ({ error: { code: "ETIMEDOUT" }, status: null, stdout: "" }) }),
  "the probe is killed by a signal": () => ({ run: async () => ({ status: null, signal: "SIGTERM", stdout: "" }) }),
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

test("canary never starts a model: only srt (version and settings runs) and claude --version are launched", async () => {
  const w = world();
  await containment.verifyClaudeWriteSandbox({ cwd: w.root, ...w.deps });
  for (const call of w.calls) {
    if (call.command === w.claudePath) assert.deepEqual(call.args, ["--version"]);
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
  assert.equal(containment.consumeClaudeWriteEvidence(withModel, w.root, { role: "Builder", model: "claude-opus-5" })?.schema, 1);
});

test("receipt: expires", async (t) => {
  const w = world();
  const receipt = await receiptFor(w);
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 31_000);
  assert.equal(containment.consumeClaudeWriteEvidence(receipt, w.root, { role: "Builder" }), null);
});

// ------------------------------------------------------------------------------------------------------------ the launch argv

function flagsOf(args) { return args.slice(4); }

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

test("prepareClaudeStrictLaunch: srt --settings <0600 file> -- claude <strict argv>, cwd canonical, cleanup removes the file", async () => {
  const w = world();
  const record = await admitted(w, "Debugger (fix)", "claude-sonnet-5-5");
  const launch = containment.prepareClaudeStrictLaunch({ cwd: w.root, role: "Debugger (fix)", model: "claude-sonnet-5-5", admitted: record, ...w.deps });
  assert.equal(launch.command, realpathSync(w.srtPath));
  assert.deepEqual(launch.args.slice(0, 1), ["--settings"]);
  assert.equal(launch.args[2], "--");
  assert.equal(launch.args[3], record.claudePath, "the launch runs the pinned claude realpath, never a PATH lookup");
  assert.equal(launch.command, record.srtPath);
  assert.deepEqual(flagsOf([...launch.args]), [...containment.buildClaudeStrictArgs({ role: "Debugger (fix)", model: "claude-sonnet-5-5" })]);
  assert.equal(launch.cwd, w.root);
  const file = launch.args[1];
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
  for (const bad of [undefined, null, { ...record }, JSON.parse(JSON.stringify(record))]) {
    assert.throws(() => containment.prepareClaudeStrictLaunch({ ...base, admitted: bad }), (error) => error.code === "isolation_unavailable");
  }
  assert.throws(() => containment.prepareClaudeStrictLaunch({ ...base, role: "Test Runner", admitted: record }), (error) => error.code === "isolation_unavailable");
  assert.throws(() => containment.prepareClaudeStrictLaunch({ ...base, model: "other", admitted: record }), (error) => error.code === "isolation_unavailable");
  const other = join(w.base, "work", "other");
  mkdirSync(other);
  assert.throws(() => containment.prepareClaudeStrictLaunch({ ...base, cwd: other, admitted: record }), (error) => error.code === "isolation_unavailable");
  const second = await admitted(w);
  const settingsLeft = readdirSync(tmpdir()).filter((name) => name.startsWith("kairo-claude-srt-")).length;
  const ok = containment.prepareClaudeStrictLaunch({ ...base, admitted: second });
  ok.cleanup();
  assert.equal(readdirSync(tmpdir()).filter((name) => name.startsWith("kairo-claude-srt-")).length, settingsLeft, "refusals leave no settings directory");
});

// -------------------------------------------------------------------------------------------------------------------- adapter

test("adapter strict launch: srt command, strict argv, task last, provider-policy env, cleanup hook; ordinary and read-only argv unchanged", async () => {
  const w = world();
  const record = await admitted(w, "Builder", "m");
  const env = { PATH: "/usr/bin", HOME: w.home, ANTHROPIC_API_KEY: "sk-ant-leak", GH_TOKEN: "ghp_leak", AWS_SECRET_ACCESS_KEY: "aws-leak" };
  const launch = buildClaudeLaunch({ task: "Implement", cwd: w.root, model: "m", role: "Builder", requireVerifiedWriteContainment: true, admittedWrite: record, env, containmentDeps: w.launchDeps });
  assert.equal(launch.command, realpathSync(w.srtPath));
  assert.equal(launch.args.at(-1), "Implement");
  assert.equal(launch.args.at(-2), "--", "the end-of-options terminator precedes the task");
  assert.deepEqual(flagsOf(launch.args.slice(0, -2)), [...containment.buildClaudeStrictArgs({ role: "Builder", model: "m" })]);
  assert.equal(typeof launch.cleanup, "function");
  for (const key of ["ANTHROPIC_API_KEY", "GH_TOKEN", "AWS_SECRET_ACCESS_KEY"]) assert.equal(key in launch.env, false, key);
  assert.equal(launch.args.includes("--bare"), false);
  launch.cleanup();
  // The ordinary launch is the same argv as before this change.
  const ordinary = buildClaudeLaunch({ task: "Implement", cwd: w.root, model: "m", env });
  assert.deepEqual(ordinary.args, ["--model", "m", "-p", "--output-format", "stream-json", "--verbose", "--permission-mode", "auto", "--permission-prompts", "none", "Implement"]);
  assert.equal(ordinary.command, "claude");
  assert.equal("cleanup" in ordinary, false);
});

test("adapter strict launch refuses bypass and read-only permissions, and a launch with no admitted receipt", async () => {
  const w = world();
  const record = await admitted(w);
  for (const permissions of [["force"], ["yolo"], ["read-only"]]) {
    assert.throws(() => buildClaudeLaunch({ task: "t", cwd: w.root, role: "Builder", permissions, requireVerifiedWriteContainment: true, admittedWrite: record, containmentDeps: w.launchDeps }), /Strict Claude writes/);
  }
  assert.throws(() => buildClaudeLaunch({ task: "t", cwd: w.root, requireVerifiedWriteContainment: true, containmentDeps: w.launchDeps }), (error) => error.code === "isolation_unavailable");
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
  await preflightClaude({ ...ctx, cwd: "/x", permissions: ["read-only"] });
  assert.deepEqual(order, ["readonly", "auth"]);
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
        assert.equal(existsSync(args[1]), true, "the settings file exists while the child runs");
        return fakeChild();
      } });
    assert.equal(metadata.state, "completed");
    assert.equal(spawned.command, realpathSync(w.srtPath));
    assert.equal(spawned.args[0], "--settings");
    assert.equal(spawned.args[2], "--");
    assert.equal(spawned.args[3], realpathSync(w.claudePath));
    assert.equal(spawned.args.at(-2), "--");
    assert.equal(spawned.args.at(-1), "Implement the change");
    assert.ok(spawned.args.includes("Bash"), "Debugger gets Bash inside srt");
    assert.equal(spawned.args.includes("--bare"), false);
    assert.equal(spawned.cwd, w.root);
    for (const key of ["ANTHROPIC_API_KEY", "GH_TOKEN"]) assert.equal(key in spawned.env, false, key);
    assert.equal(existsSync(spawned.args[1]), false, "the settings file is removed after the run");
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
  const record = await admitted(w, "Builder", "m");
  const task = "--dangerously-skip-permissions";
  const launch = buildClaudeLaunch({ task, cwd: w.root, model: "m", role: "Builder", requireVerifiedWriteContainment: true, admittedWrite: record, containmentDeps: w.launchDeps });
  assert.deepEqual(launch.args.slice(-2), ["--", task]);
  assert.equal(launch.args.indexOf(task), launch.args.length - 1, "the task text appears exactly once, last");
  assert.equal(launch.args.slice(0, -2).includes("--dangerously-skip-permissions"), false);
  launch.cleanup();
  const ordinary = buildClaudeLaunch({ task, cwd: w.root, model: "m", env: { PATH: "/usr/bin" } });
  assert.equal(ordinary.args.includes("--"), false, "the ordinary launch is untouched");
  const readOnly = buildClaudeLaunch({ task, cwd: w.root, permissions: ["read-only"], env: { PATH: "/usr/bin" } });
  assert.equal(readOnly.args.includes("--"), false, "the read-only launch is untouched");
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
    assert.equal(launch.command, record.srtPath);
    assert.equal(launch.args[3], record.claudePath);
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
  const run = await startRun({ homeDir, cwd: w.root, agentId: "claude", task: "t", role: "Builder", wait: false, requireVerifiedWriteContainment: true,
    resolveAdapterImpl: () => adapter, forkDetachedSupervisorImpl: () => 42 });
  let settingsFile;
  await assert.rejects(() => supervisePreparedRun({ homeDir, runId: run.runId, resolveAdapterImpl: () => adapter,
    spawnImpl: (_command, args) => { settingsFile = args[1]; assert.equal(existsSync(settingsFile), true); throw new Error("spawn exploded"); } }), /spawn exploded/);
  assert.ok(settingsFile);
  assert.equal(existsSync(settingsFile), false);
  assert.equal(existsSync(dirname(settingsFile)), false);
});

// ------------------------------------------------------------------------------------------- the pinned srt install (T61 phase 1)

// A fake Kairo-owned install: <toolsDir>/<version>/{install-manifest.json, package-lock.json, node_modules/.bin/srt -> package cli.js}.
const FAKE_PIN = Object.freeze({ version: "9.9.9", integrity: "sha512-FAKEFAKEFAKE" });
function pinnedInstall(w, { pin = FAKE_PIN, manifest = {}, lockIntegrity = pin.integrity, installedVersion = pin.version } = {}) {
  const toolsDir = join(w.base, "tools", "sandbox-runtime");
  const dir = join(toolsDir, pin.version);
  const pkg = join(dir, "node_modules", "@anthropic-ai", "sandbox-runtime");
  mkdirSync(join(pkg, "dist"), { recursive: true });
  mkdirSync(join(dir, "node_modules", ".bin"), { recursive: true });
  const cli = join(pkg, "dist", "cli.js");
  writeFileSync(cli, "#!/usr/bin/env node\n");
  chmodSync(cli, 0o755);
  symlinkSync("../@anthropic-ai/sandbox-runtime/dist/cli.js", join(dir, "node_modules", ".bin", "srt"));
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@anthropic-ai/sandbox-runtime", version: installedVersion }));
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
  assert.equal(launch.command, install.cli, "the same pinned path is used for the launch");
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
