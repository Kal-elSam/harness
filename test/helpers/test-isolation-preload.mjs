// Test isolation preload (node --import). Every node test script in package.json loads it, and node:test's per-file child
// processes inherit it through execArgv, so each test process starts isolated from the owner's machine:
//   - HOME and TMPDIR point into one fresh mkdtemp scratch directory per process (removed at exit, unless
//     KAIRO_TEST_ISOLATION_KEEP=1);
//   - HARNESS_HOME, CODEX_HOME, CLAUDE_CONFIG_DIR, PI_CODING_AGENT_DIR and every XDG_* variable are removed, so each one resolves
//     under the scratch HOME exactly as when it is unset. They are not given fixed values: a fixed value would override the
//     per-test HOME a test passes to a child (for example `{ ...process.env, HOME: home }`), and the child would then write into
//     this process's scratch instead of the test's own home;
//   - credentials and host-session variables (tokens, keys, secrets, Claude Code and Codex session markers, the SSH agent) are
//     removed;
//   - PATH loses every entry that holds an engram, claude, codex or opencode binary, unless the entry lies inside a test scratch
//     directory (a test's own fake binaries). opencode counts even alone in its directory: a launcher directory holding only
//     opencode kept the real OpenCode CLI reachable, and `opencode auth list` starts `opencode serve --service` daemons;
//   - the first git on the original PATH that actually runs (`git --version` exits 0) is exposed through a `bin` directory under
//     the scratch root, prepended to PATH. A dropped entry may hold the only working git while the next one on PATH cannot
//     execute (an x86_64 binary on an arm64 host fails with errno -86); the dropped entry itself is never re-added;
//   - KAIRO_TEST_ISOLATION=1 marks the test context: src/global/paths.js then fails closed (no home inside the real user home, no
//     real engram spawn, no default network fetch);
//   - an empty test selection is refused: `node --test` with no file or glob argument falls back to default discovery of every test
//     file under the working directory, so a computed file list that came out empty would silently become a full-suite run. The
//     refusal exits non-zero with one stderr line before any test body runs. Node does not load an `--import` preload in the test
//     runner process itself (only in the per-file children, or in the runner under --experimental-test-isolation=none), so a child
//     looks at the command line of the runner that started it; a runner given any file or glob is never affected;
//   - every child process launched with an explicit `env` that lacks HOME gets the scratch HOME, so a child cannot fall back to
//     the account's real home through the user database. Nothing else is added to an explicit `env`: tests that pin a child's
//     exact environment (the provider environment policy) keep seeing exactly what they passed. The isolation flag reaches
//     children through `{ ...process.env }`, and node:test's own children carry NODE_TEST_CONTEXT.
import { createRequire, syncBuiltinESMExports } from "node:module";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

const require = createRequire(import.meta.url);
const cp = require("node:child_process");

export const ISOLATION_FLAG = "KAIRO_TEST_ISOLATION";
export const ISOLATION_ROOT = "KAIRO_TEST_ISOLATION_ROOT";
const REAL_TOOLS = ["engram", "claude", "codex", "opencode"];
const DERIVED_HOMES = ["HARNESS_HOME", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "PI_CODING_AGENT_DIR"];
const CREDENTIAL_NAME = /(^|_)(TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|ACCESS_KEY|PRIVATE_KEY|CREDENTIALS?|AUTH)($|_)/i;
const HOST_PREFIX = /^(ANTHROPIC|OPENAI|CLAUDE_CODE|CLAUDE_PLUGIN|CODEX|AWS|AZURE|GOOGLE|GCLOUD|GH|GITHUB|HF|HUGGING_FACE|OPENROUTER|ARTIFICIAL_ANALYSIS)_/;
const HOST_EXACT = new Set(["CLAUDECODE", "CLAUDE_PID", "CLAUDE_EFFORT", "SSH_AUTH_SOCK", "SSH_ASKPASS", "GIT_ASKPASS"]);

const canonical = (path) => { try { return realpathSync(path); } catch { return path; } };
const within = (root, path) => {
  const rel = relative(root, path);
  return rel === "" || (rel.split(sep)[0] !== ".." && !isAbsolute(rel));
};
const isFile = (path) => { try { return statSync(path).isFile(); } catch { return false; } };

// ---- Empty selection guard (before any scratch directory exists, so a refusal leaves nothing behind) ----
// Node options that take their value as the next token; the value is never a file or glob. Any other non-option token counts as a selection, so an option this list does
// not know leaves the guard silent (it never refuses a run that names something).
const VALUE_OPTIONS = new Set(["--import", "--require", "-r", "--loader", "--experimental-loader", "--conditions", "-C", "--test-name-pattern", "--test-skip-pattern", "--test-reporter",
  "--test-reporter-destination", "--test-concurrency", "--test-timeout", "--test-shard", "--test-coverage-include", "--test-coverage-exclude", "--test-coverage-branches",
  "--test-coverage-functions", "--test-coverage-lines", "--test-isolation", "--experimental-test-isolation", "--watch-path"]);
/** True when `tokens` (a node command line after the executable) start the test runner (`--test`) and name no file or glob. */
const emptyTestSelection = (tokens) => {
  let runner = false;
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token === "--") return runner && index === tokens.length - 1;
    if (token === "--test") { runner = true; continue; }
    if (token.startsWith("-")) { if (!token.includes("=") && VALUE_OPTIONS.has(token)) index++; continue; }
    return false;
  }
  return runner;
};
/** The command line (after the executable) of process `pid`, or null when it cannot be read: /proc where it exists, `ps` otherwise. */
const commandLineOf = (pid) => {
  try { return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean).slice(1); } catch { /* no /proc */ }
  for (const ps of ["/bin/ps", "/usr/bin/ps"]) {
    if (!isFile(ps)) continue;
    const probe = cp.spawnSync(ps, ["-ww", "-o", "args=", "-p", String(pid)], { encoding: "utf8", timeout: 10000 });
    if (!probe.error && probe.status === 0) return probe.stdout.trim().split(/\s+/).filter(Boolean).slice(1);
  }
  return null;
};
// The runner itself (--experimental-test-isolation=none) runs this preload with `--test` in its own execArgv; a per-file child (NODE_TEST_CONTEXT, no `--test`) asks its parent.
const inRunner = process.execArgv.includes("--test");
const refusedSelection = inRunner ? emptyTestSelection([...process.execArgv, ...process.argv.slice(1)])
  : process.env.NODE_TEST_CONTEXT !== undefined && process.ppid > 1 && emptyTestSelection(commandLineOf(process.ppid) ?? []);
if (refusedSelection) {
  process.stderr.write("kairo test isolation: refused an empty test selection: `node --test` without a file or glob argument runs the default discovery of every test file under the working directory. Pass explicit files or globs.\n");
  process.exit(1);
}

const base = canonical(process.env.TMPDIR || tmpdir());
const root = canonical(mkdtempSync(join(base, "kairo-test-")));
const home = join(root, "home");
const tmp = join(root, "tmp");
mkdirSync(home);
mkdirSync(tmp);

const originalPath = process.env.PATH ?? "";

for (const name of Object.keys(process.env)) {
  if (DERIVED_HOMES.includes(name) || name.startsWith("XDG_") || HOST_EXACT.has(name)
    || HOST_PREFIX.test(name) || CREDENTIAL_NAME.test(name)) delete process.env[name];
}
process.env.HOME = home;
process.env.TMPDIR = tmp;
process.env[ISOLATION_FLAG] = "1";
process.env[ISOLATION_ROOT] = root;

// Fake binaries a test (or its parent test process) created live under a scratch directory; the real ones never do.
const fakeRoots = [root, base];
const holdsRealTool = (entry) => !fakeRoots.some(fake => within(fake, canonical(entry)))
  && REAL_TOOLS.some(tool => isFile(join(entry, tool)));
const entries = originalPath.split(delimiter).filter(Boolean).filter(entry => !holdsRealTool(entry));
const nodeDir = dirname(process.execPath);
if (!entries.includes(nodeDir) && !holdsRealTool(nodeDir)) entries.push(nodeDir);

// The first git on the original PATH that runs. Only the git binary is exposed: its directory may hold real tools.
const workingGit = () => {
  for (const entry of originalPath.split(delimiter).filter(Boolean)) {
    const candidate = resolve(entry, "git");
    if (!isFile(candidate)) continue;
    const probe = cp.spawnSync(candidate, ["--version"], { stdio: "ignore", timeout: 10000, env: { ...process.env, PATH: entries.join(delimiter) } });
    if (!probe.error && probe.status === 0) return canonical(candidate);
  }
  return null;
};
const git = workingGit();
if (git !== null) {
  const gitDir = join(root, "bin");
  mkdirSync(gitDir);
  symlinkSync(git, join(gitDir, "git"));
  entries.unshift(gitDir);
}
process.env.PATH = entries.join(delimiter);

const isolatedEnv = (env) => (env.HOME === undefined ? { ...env, HOME: home } : env);
const withIsolatedEnv = (args) => {
  const at = args.findIndex((arg, index) => index > 0 && arg !== null && typeof arg === "object" && !Array.isArray(arg));
  if (at !== -1 && args[at].env !== null && typeof args[at].env === "object") {
    args[at] = { ...args[at], env: isolatedEnv(args[at].env) };
  }
  return args;
};
for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) {
  const original = cp[name];
  const isolated = function isolated(...args) { return original.apply(this, withIsolatedEnv(args)); };
  // exec and execFile carry a custom promisified form that resolves { stdout, stderr }; keep it, or promisify(execFile)
  // would resolve the bare stdout instead.
  const custom = original[promisify.custom];
  if (typeof custom === "function") {
    Object.defineProperty(isolated, promisify.custom, { value: function isolatedPromise(...args) { return custom.apply(this, withIsolatedEnv(args)); } });
  }
  cp[name] = isolated;
}
syncBuiltinESMExports();

// The fetch that reaches the network. Code under test compares against it to refuse a default fetch while letting a test's own
// fetch replacement through.
globalThis[Symbol.for("kairo.testIsolation.nativeFetch")] = globalThis.fetch;

if (process.env.KAIRO_TEST_ISOLATION_KEEP !== "1") {
  process.on("exit", () => { try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ } });
}
