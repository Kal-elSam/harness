// 03A launch 1 (S17, S18): host hook and config isolation of a Claude child launched by the candidate under an isolated HARNESS_HOME, and
// no write to the real provider configurations (~/.codex/config.toml trust_level, ~/Library/LaunchAgents) on the candidate paths A1 uses.
// Nothing here starts a provider: launches are built, never spawned; the real home is a temporary stand-in passed as `realHome`.
import test from "node:test";
import assert from "node:assert/strict";
import { accessSync, chmodSync, constants, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ISOLATED_SCOPE_CODES, IsolatedScopeError, isolatedHarnessScope, isolatedHostScope, writeIsolatedHomeMarker } from "../src/global/team/isolated-scope.js";
import { buildClaudeLaunch, CANDIDATE_KAIRO_CLI, ensureCandidateShim, ISOLATED_CLAUDE_ARGS } from "../src/global/runtime/execution-adapters/claude.js";
import { buildProviderEnv } from "../src/global/runtime/provider-env.js";
import { prepareCodexTrust, formatCodexTrustOverride } from "../src/global/runtime/execution-adapters/codex-trust.js";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const fresh = (prefix) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));
function listFiles(root) {
  const out = [];
  const walk = dir => { for (const name of readdirSync(dir)) { const path = join(dir, name); statSync(path).isDirectory() ? walk(path) : out.push(relative(root, path)); } };
  if (existsSync(root)) walk(root);
  return out.sort();
}
/** The first PATH entry holding an executable `name`, the way a shell resolves a bare command. */
function resolveOnPath(name, path) {
  for (const dir of String(path ?? "").split(delimiter).filter(Boolean)) {
    try { accessSync(join(dir, name), constants.X_OK); return join(dir, name); } catch { /* next entry */ }
  }
  return null;
}

function world({ marked = true } = {}) {
  const realHome = fresh("a1-real-home-");
  mkdirSync(join(realHome, ".harness"));
  const isolated = fresh("a1-isolated-");
  chmodSync(isolated, 0o700);
  // The activation command (kairo team admission activate-isolated) marks the home; here the same writer does it directly.
  if (marked) writeIsolatedHomeMarker(isolatedHarnessScope({ env: { HARNESS_HOME: isolated }, realHome }));
  // An "installed" runtime later on PATH, standing in for ~/.local/bin/kairo.
  const installedBin = join(realHome, ".local", "bin");
  mkdirSync(installedBin, { recursive: true });
  writeFileSync(join(installedBin, "kairo"), "#!/bin/sh\necho installed\n", { mode: 0o755 });
  const cwd = fresh("a1-repo-");
  return { realHome, isolated, installedBin, cwd };
}
const scopeOptions = w => ({ realHome: w.realHome });

// ---- the isolated-scope rule -------------------------------------------------------------------------------------------------

test("isolated scope: refuses unset, relative, missing, the real home, the real ~/.harness, inside or around the real home, shared", () => {
  const w = world();
  const code = env => isolatedHarnessScope({ env, realHome: w.realHome }).code;
  assert.equal(code({}), ISOLATED_SCOPE_CODES.UNSET);
  assert.equal(code({ HARNESS_HOME: "" }), ISOLATED_SCOPE_CODES.UNSET);
  assert.equal(code({ HARNESS_HOME: "relative/home" }), ISOLATED_SCOPE_CODES.NOT_ABSOLUTE);
  assert.equal(code({ HARNESS_HOME: join(w.isolated, "missing") }), ISOLATED_SCOPE_CODES.NOT_DIRECTORY);
  assert.equal(code({ HARNESS_HOME: w.realHome }), ISOLATED_SCOPE_CODES.REAL_HOME);
  const link = join(fresh("a1-link-"), "home");
  symlinkSync(w.realHome, link);
  assert.equal(code({ HARNESS_HOME: link }), ISOLATED_SCOPE_CODES.REAL_HOME, "a link to the real home resolves to it");
  assert.equal(code({ HARNESS_HOME: join(w.realHome, ".harness") }), ISOLATED_SCOPE_CODES.REAL_HARNESS);
  const borrowing = fresh("a1-borrow-");
  chmodSync(borrowing, 0o700);
  symlinkSync(join(w.realHome, ".harness"), join(borrowing, ".harness"));
  assert.equal(code({ HARNESS_HOME: borrowing }), ISOLATED_SCOPE_CODES.REAL_HARNESS, "an isolated home whose .harness is the real one");
  mkdirSync(join(w.realHome, "scratch"));
  assert.equal(code({ HARNESS_HOME: join(w.realHome, "scratch") }), ISOLATED_SCOPE_CODES.INSIDE_REAL_HOME);
  assert.equal(code({ HARNESS_HOME: dirname(w.realHome) }), ISOLATED_SCOPE_CODES.CONTAINS_REAL_HOME);
  const shared = fresh("a1-shared-");
  chmodSync(shared, 0o777);
  assert.equal(code({ HARNESS_HOME: shared }), ISOLATED_SCOPE_CODES.SHARED);
  assert.equal(isolatedHarnessScope({ env: { HARNESS_HOME: w.isolated }, realHome: w.realHome, uid: -1 }).code, ISOLATED_SCOPE_CODES.FOREIGN_OWNER);
  const ok = isolatedHarnessScope({ env: { HARNESS_HOME: w.isolated }, realHome: w.realHome });
  assert.deepEqual(ok, { ok: true, home: w.isolated, harnessDir: join(w.isolated, ".harness") });
});

// ---- links inside the isolated home (R2 isolation correction): no write follows a symlink or a hard link out of it ----------------

/** An outside directory holding one file, and a snapshot to prove a refusal left it exactly as it was (bytes, mode, listing). */
function outsideTarget() {
  const dir = fresh("a1-outside-");
  const file = join(dir, "target");
  writeFileSync(file, "OUTSIDE\n", { mode: 0o644 });
  chmodSync(file, 0o644);
  const snapshot = () => ({ files: listFiles(dir), bytes: readFileSync(file, "utf8"), mode: statSync(file).mode & 0o777 });
  return { dir, file, before: snapshot(), snapshot };
}
const launchIn = w => () => buildClaudeLaunch({ task: "t", cwd: w.cwd, model: "claude-sonnet-1-2", permissions: ["read-only"],
  env: { HOME: w.realHome, PATH: "/usr/bin", HARNESS_HOME: w.isolated }, isolationDeps: { scopeOptions: scopeOptions(w) } });
const scopeOf = w => isolatedHarnessScope({ env: { HARNESS_HOME: w.isolated }, realHome: w.realHome });
const refused = /Launch refused|harness_|hard link|symlink|not a plain/i;

test("isolated scope: a .harness that is a symlink to an outside directory is refused (harness_dir_not_plain)", () => {
  const w = world({ marked: false });
  const out = outsideTarget();
  symlinkSync(out.dir, join(w.isolated, ".harness"));
  const scope = scopeOf(w);
  assert.equal(scope.ok, false);
  assert.equal(scope.code, "harness_dir_not_plain");
  assert.equal(scope.code, ISOLATED_SCOPE_CODES.HARNESS_DIR_LINKED);
  assert.deepEqual(out.snapshot(), out.before);
  assert.throws(() => writeIsolatedHomeMarker(scope), /not a valid isolated scope/);
  assert.deepEqual(out.snapshot(), out.before);
});

test("a candidate-bin that is a symlink to an outside directory refuses the launch and writes nothing outside", () => {
  const w = world();
  const out = outsideTarget();
  symlinkSync(out.dir, join(w.isolated, ".harness", "candidate-bin"));
  assert.throws(launchIn(w), refused);
  assert.throws(() => ensureCandidateShim(scopeOf(w)), refused);
  assert.deepEqual(out.snapshot(), out.before);
  assert.equal(existsSync(join(out.dir, "kairo")), false);
});

test("a shim that is a symlink to an outside file refuses the launch and leaves the file unchanged", () => {
  const w = world();
  const out = outsideTarget();
  const bin = join(w.isolated, ".harness", "candidate-bin");
  mkdirSync(bin, { mode: 0o700 });
  symlinkSync(out.file, join(bin, "kairo"));
  assert.throws(launchIn(w), refused);
  assert.throws(() => ensureCandidateShim(scopeOf(w)), refused);
  assert.deepEqual(out.snapshot(), out.before);
});

test("a shim that is a hard link to an outside file refuses the launch and leaves bytes and mode unchanged", () => {
  const w = world();
  const out = outsideTarget();
  const bin = join(w.isolated, ".harness", "candidate-bin");
  mkdirSync(bin, { mode: 0o700 });
  linkSync(out.file, join(bin, "kairo"));
  assert.throws(launchIn(w), refused);
  assert.throws(() => ensureCandidateShim(scopeOf(w)), refused);
  assert.deepEqual(out.snapshot(), out.before);
});

test("an isolated-home marker that is a symlink, and separately a hard link, to an outside file is refused and the file stays unchanged", () => {
  for (const kind of ["symlink", "hard link"]) {
    const w = world();
    const out = outsideTarget();
    const marker = join(w.isolated, ".harness", "isolated-home.json");
    rmSync(marker);
    if (kind === "symlink") symlinkSync(out.file, marker); else linkSync(out.file, marker);
    assert.throws(() => writeIsolatedHomeMarker(scopeOf(w)), refused, kind);
    assert.deepEqual(out.snapshot(), out.before, kind);
  }
});

test("a symlink deep under a marked home (.harness/x/y) makes isolatedHostScope throw before any launch", () => {
  const w = world();
  const out = outsideTarget();
  mkdirSync(join(w.isolated, ".harness", "x"));
  symlinkSync(out.dir, join(w.isolated, ".harness", "x", "y"));
  assert.throws(() => isolatedHostScope({ env: { HARNESS_HOME: w.isolated }, realHome: w.realHome }), IsolatedScopeError);
  assert.throws(launchIn(w), IsolatedScopeError);
  assert.deepEqual(out.snapshot(), out.before);
});

test("a plain isolated home keeps the shim content, the three modes and the return values", () => {
  const w = world({ marked: false });
  const scope = scopeOf(w);
  const markerPath = writeIsolatedHomeMarker(scope);
  assert.equal(markerPath, join(w.isolated, ".harness", "isolated-home.json"));
  const dir = ensureCandidateShim(scope);
  assert.equal(dir, join(w.isolated, ".harness", "candidate-bin"));
  const shim = join(dir, "kairo");
  assert.equal(readFileSync(shim, "utf8"),
    `#!/bin/sh\n# Kairo candidate runtime for an isolated home (A1): a kairo run by a child resolves here, never to an installed runtime.\nexec '${process.execPath}' '${CANDIDATE_KAIRO_CLI}' "$@"\n`);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(shim).mode & 0o777, 0o700);
  assert.equal(statSync(markerPath).mode & 0o777, 0o600);
  assert.equal(statSync(scope.harnessDir).mode & 0o777, 0o700);
  assert.deepEqual(listFiles(w.isolated), [".harness/candidate-bin/kairo", ".harness/isolated-home.json"], "no temporary file is left behind");
  assert.equal(ensureCandidateShim(scope), dir, "a second call keeps the same shim");
  assert.equal(statSync(shim).mode & 0o777, 0o700);
});

// ---- Claude child: hooks, settings, plugins, MCP and the installed runtime ------------------------------------------------------

test("a Claude child launched under an isolated home loads no user settings, hooks or MCP and resolves kairo to the candidate", () => {
  const w = world();
  const before = listFiles(w.realHome);
  const env = { HOME: w.realHome, PATH: [w.installedBin, "/usr/bin", "/bin"].join(delimiter), HARNESS_HOME: w.isolated, CLAUDE_CONFIG_DIR: join(w.realHome, ".claude") };
  // L6: a direct read-only Claude launch is refused (it must run contained, through `kairo team exec`); the isolated-home shape is asserted on the
  // launches the contract still allows.
  assert.throws(() => buildClaudeLaunch({ task: "Review the diff", cwd: w.cwd, model: "claude-sonnet-1-2", permissions: ["read-only"], env, isolationDeps: { scopeOptions: scopeOptions(w) } }),
    /Read-only Claude launches need the contained srt profile.*`kairo team exec`/);
  for (const permissions of [[]]) {
    const launch = buildClaudeLaunch({ task: "Review the diff", cwd: w.cwd, model: "claude-sonnet-1-2", permissions, env, isolationDeps: { scopeOptions: scopeOptions(w) } });
    const args = launch.args;
    // The isolation flags, once, before the task (the last argument).
    const at = args.indexOf("--setting-sources");
    assert.ok(at > 0, `--setting-sources in ${permissions.join(",") || "default"}`);
    assert.deepEqual(args.slice(at, at + ISOLATED_CLAUDE_ARGS.length), [...ISOLATED_CLAUDE_ARGS]);
    assert.equal(args[at + 1], "project,local", "user settings (~/.claude/settings.json) are not a source");
    assert.deepEqual(JSON.parse(args[at + 3]), { disableAllHooks: true });
    assert.ok(args.includes("--strict-mcp-config"));
    assert.equal(args.at(-1), "Review the diff");
    // The child keeps the isolated home and the provider login exactly as given (no credential is copied or moved).
    assert.equal(launch.env.HARNESS_HOME, w.isolated);
    assert.equal(launch.env.HOME, w.realHome);
    assert.equal(launch.env.CLAUDE_CONFIG_DIR, join(w.realHome, ".claude"));
    // A `kairo` the child runs resolves to the candidate shim, never to the installed runtime later on PATH.
    const shim = resolveOnPath("kairo", launch.env.PATH);
    assert.equal(shim, join(w.isolated, ".harness", "candidate-bin", "kairo"));
    assert.ok(launch.env.PATH.split(delimiter).includes(w.installedBin), "the rest of PATH is kept");
    const text = readFileSync(shim, "utf8");
    assert.ok(text.includes(`'${process.execPath}'`) && text.includes(`'${CANDIDATE_KAIRO_CLI}'`), text);
    assert.equal(resolve(CANDIDATE_KAIRO_CLI), join(packageRoot, "bin", "kairo.js"));
    assert.equal(statSync(shim).mode & 0o777, 0o700);
  }
  // Persisted data: the only file the launch writes is the shim inside the isolated home (beside the activation marker); the real home is untouched.
  assert.deepEqual(listFiles(w.isolated), [".harness/candidate-bin/kairo", ".harness/isolated-home.json"]);
  assert.deepEqual(listFiles(w.realHome), before);
});

test("a marked home that is no longer a valid isolated scope, or whose marker names another home, refuses the launch", () => {
  const w = world();
  const env = { HOME: w.realHome, PATH: "/usr/bin", HARNESS_HOME: w.isolated };
  chmodSync(w.isolated, 0o777);
  assert.throws(() => buildClaudeLaunch({ task: "t", cwd: w.cwd, model: "claude-sonnet-1-2", permissions: ["read-only"], env, isolationDeps: { scopeOptions: scopeOptions(w) } }),
    /Launch refused: the isolated Kairo home is not valid \(harness_home_shared\)/);
  chmodSync(w.isolated, 0o700);
  writeFileSync(join(w.isolated, ".harness", "isolated-home.json"), JSON.stringify({ schema: "kairo.isolated-home/v1", home: "/elsewhere" }));
  assert.throws(() => buildClaudeLaunch({ task: "t", cwd: w.cwd, model: "claude-sonnet-1-2", env, isolationDeps: { scopeOptions: scopeOptions(w) } }), /marker_foreign/);
  writeFileSync(join(w.isolated, ".harness", "isolated-home.json"), "{");
  assert.throws(() => buildClaudeLaunch({ task: "t", cwd: w.cwd, model: "claude-sonnet-1-2", env, isolationDeps: { scopeOptions: scopeOptions(w) } }), /marker_corrupt/);
  assert.equal(existsSync(join(w.isolated, ".harness", "candidate-bin")), false, "a refused launch writes no shim");
});

test("outside a marked isolated home the Claude launch keeps its previous shape (no flags, no shim, PATH unchanged)", () => {
  const w = world();
  const unmarked = world({ marked: false });
  const path = [w.installedBin, "/usr/bin"].join(delimiter);
  for (const HARNESS_HOME of [undefined, w.realHome, join(w.realHome, ".harness"), unmarked.isolated]) {
    const env = { HOME: w.realHome, PATH: path, ...(HARNESS_HOME ? { HARNESS_HOME } : {}) };
    // L6: the read-only shape is refused whatever the home is; only the shapes the contract allows keep their previous launch.
    assert.throws(() => buildClaudeLaunch({ task: "t", cwd: w.cwd, model: "claude-sonnet-1-2", permissions: ["read-only"], env, isolationDeps: { scopeOptions: scopeOptions(w) } }), /`kairo team exec`/);
    for (const permissions of [[]]) {
      const launch = buildClaudeLaunch({ task: "t", cwd: w.cwd, model: "claude-sonnet-1-2", permissions, env, isolationDeps: { scopeOptions: scopeOptions(w) } });
      assert.equal(launch.args.includes("--setting-sources"), false);
      assert.equal(launch.args.includes("--strict-mcp-config"), false);
      assert.equal(launch.env.PATH, path);
    }
  }
  assert.equal(existsSync(join(w.realHome, ".harness", "candidate-bin")), false, "no shim is ever written into the real ~/.harness");
  assert.deepEqual(listFiles(unmarked.isolated), [], "an unmarked temporary home (a relocated HARNESS_HOME, a test home) gets nothing");
  // The read-only shape has no direct argv any more (L6): the launch is refused and points to the contained path.
  assert.throws(() => buildClaudeLaunch({ task: "t", cwd: w.cwd, model: "claude-sonnet-1-2", permissions: ["read-only"], env: { HOME: w.realHome, PATH: path } }), /`kairo team exec`/);
  // The exact previous argv of the default shape.
  const ordinary = buildClaudeLaunch({ task: "t", cwd: w.cwd, model: "claude-sonnet-1-2", env: { HOME: w.realHome, PATH: path } });
  assert.deepEqual(ordinary.args, ["--model", "claude-sonnet-1-2", "-p", "--output-format", "stream-json", "--verbose", "--permission-mode", "auto", "--permission-prompts", "none", "t"]);
});

test("provider environment: claude and codex children keep HARNESS_HOME; other providers and unset homes do not change", () => {
  const source = { PATH: "/usr/bin", HOME: "/h", HARNESS_HOME: "/isolated", ANTHROPIC_API_KEY: "x", OPENAI_API_KEY: "y" };
  for (const provider of ["claude", "codex"]) {
    const env = buildProviderEnv({ provider, kind: "exec", sourceEnv: source });
    assert.equal(env.HARNESS_HOME, "/isolated", provider);
    assert.equal(env.ANTHROPIC_API_KEY, undefined);
    assert.equal(env.OPENAI_API_KEY, undefined);
  }
  for (const provider of ["pi", "opencode", "cursor", "gemini"]) assert.equal(buildProviderEnv({ provider, kind: "exec", sourceEnv: source }).HARNESS_HOME, undefined, provider);
  // Previous behavior: without HARNESS_HOME the claude environment is exactly the allowlisted baseline it was.
  assert.deepEqual(buildProviderEnv({ provider: "claude", kind: "exec", sourceEnv: { PATH: "/usr/bin", HOME: "/h" } }), { PATH: "/usr/bin", HOME: "/h" });
});

// ---- no write to the real provider configurations -------------------------------------------------------------------------------

test("Codex trust preparation only reads config.toml: the override is per invocation and the file bytes and mtime stay unchanged", () => {
  const codexHome = fresh("a1-codex-home-");
  const config = join(codexHome, "config.toml");
  writeFileSync(config, 'model = "gpt-9"\n[projects."/somewhere/else"]\ntrust_level = "trusted"\n');
  const repo = fresh("a1-codex-repo-");
  mkdirSync(join(repo, ".git"));
  writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
  const before = { bytes: readFileSync(config, "utf8"), mtime: statSync(config).mtimeMs, files: listFiles(codexHome) };
  for (const ignoreUserConfig of [false, true]) {
    const trust = prepareCodexTrust({ cwd: repo, env: { HOME: "/nonexistent", CODEX_HOME: codexHome }, ignoreUserConfig });
    assert.deepEqual(trust.args, ["-c", formatCodexTrustOverride([repo])], "the project is marked untrusted for this invocation only");
  }
  assert.equal(readFileSync(config, "utf8"), before.bytes);
  assert.equal(statSync(config).mtimeMs, before.mtime);
  assert.deepEqual(listFiles(codexHome), before.files);
  // The module cannot write: it imports no write, rename, mkdir, unlink or copy API.
  const source = readFileSync(join(packageRoot, "src/global/runtime/execution-adapters/codex-trust.js"), "utf8");
  const fsImport = /import\s*\{([^}]*)\}\s*from\s*"node:fs"/.exec(source)?.[1] ?? "";
  for (const writer of ["writeFile", "appendFile", "rename", "mkdir", "unlink", "copyFile", "rm", "symlink", "chmod", "createWriteStream"]) {
    assert.equal(new RegExp(`\\b${writer}`).test(fsImport), false, `codex-trust.js imports ${writer}`);
  }
  assert.doesNotMatch(source, /from\s*"node:fs\/promises"/);
});

/** Relative imports reachable from an entry module (static and literal dynamic imports). */
function importGraph(entry) {
  const seen = new Set();
  const stack = [resolve(packageRoot, entry)];
  while (stack.length) {
    const file = stack.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    let text;
    try { text = readFileSync(file, "utf8"); } catch { continue; }
    for (const match of text.matchAll(/(?:from\s+|import\s*\(\s*)["'](\.{1,2}\/[^"']+)["']/g)) stack.push(resolve(dirname(file), match[1]));
  }
  return [...seen].map(file => relative(packageRoot, file));
}

test("no A1 candidate path reaches the LaunchAgents writer; only monitor install calls it", () => {
  const entries = ["src/global/team/team-exec.js", "src/global/intelligence-cli.js", "src/global/team/admission-contract.js", "src/global/team/launch-authority.js",
    "src/global/runtime/execution-adapters/claude.js", "src/global/runtime/execution-adapters/codex.js", "src/global/team/isolated-scope.js"];
  for (const entry of entries) {
    const graph = importGraph(entry);
    assert.ok(graph.length > 1 || entry.endsWith("isolated-scope.js"), `${entry} graph read`);
    assert.equal(graph.includes("src/global/runtime/monitor/monitor-platform.js"), false, `${entry} reaches monitor-platform.js`);
    assert.equal(graph.includes("src/global/runtime/monitor/monitor.js"), false, `${entry} reaches monitor.js`);
  }
  // The writer of ~/Library/LaunchAgents (installAutostart) has one caller: the monitor install command.
  const callers = [];
  const walk = dir => { for (const name of readdirSync(dir)) { const path = join(dir, name); if (statSync(path).isDirectory()) walk(path); else if (path.endsWith(".js") && readFileSync(path, "utf8").includes("installAutostart(")) callers.push(relative(packageRoot, path)); } };
  walk(join(packageRoot, "src"));
  assert.deepEqual(callers.sort(), ["src/global/runtime/monitor/monitor-platform.js", "src/global/runtime/monitor/monitor.js"]);
  const monitor = readFileSync(join(packageRoot, "src/global/runtime/monitor/monitor.js"), "utf8");
  assert.equal(monitor.match(/installAutostart\(/g).length, 1);
});
