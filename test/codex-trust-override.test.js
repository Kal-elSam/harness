// Finding 10: Codex 0.167.0 persists projects."<path>".trust_level = "trusted" in the global
// Codex config when a writable launch runs in a project without a trust decision. These tests pin
// the Kairo-side contract through the public adapter interface only: no model call, no network,
// and every Codex home is a temporary directory.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import codexAdapter from "../src/global/runtime/execution-adapters/codex.js";
import { billingWorld } from "./helpers/billing-world.js";
import { supervisePreparedRun } from "../src/global/runtime/run-supervisor.js";
import { writeRunHandoff } from "../src/global/runtime/run-handoff.js";
import { readRunEvents, readRunState, writeRunState } from "../src/global/runtime/run-store.js";
import { createRunMetadata } from "../src/global/runtime/run-types.js";
import { EventEmitter } from "node:events";
import { seedCodexAccountCatalog } from "./helpers/codex-catalog.js";

// Billing (slice 1, L8): a model-less Codex launch runs the account catalog default, validated against the last good catalog. This file
// launches the Codex adapter for other reasons, so it seeds that catalog in this process's scratch HOME (Unit B classification, L11).
seedCodexAccountCatalog();

const scratch = [];
function temp(prefix = "kairo-trust-") {
  const dir = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), prefix)));
  scratch.push(dir);
  return dir;
}
test.after(() => { for (const dir of scratch) rmSync(dir, { recursive: true, force: true }); });

const GIT_ENV = {
  PATH: process.env.PATH, HOME: tmpdir(), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t"
};
function git(cwd, ...args) { return execFileSync("git", args, { cwd, env: GIT_ENV, stdio: "pipe" }); }
function repo(dir) {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q");
  git(dir, "commit", "-q", "--allow-empty", "-m", "init");
  return dir;
}

function codexHome(configText) {
  const home = temp("kairo-codex-home-");
  if (configText !== undefined) writeFileSync(join(home, "config.toml"), configText);
  return home;
}
const sha = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const overrideFor = (...keys) => `projects={${keys.map((key) => `"${key}"={trust_level="untrusted"}`).join(",")}}`;
const trustedTable = (key) => `[projects."${key}"]\ntrust_level = "trusted"\n`;
const untrustedTable = (key) => `[projects."${key}"]\ntrust_level = "untrusted"\n`;

// Billing (L8): every Codex launch passes its validated model explicitly. These launches name a model the account catalog of a scratch
// Kairo home lists, so the trust behavior under test is unchanged and every argv starts with that model.
const billing = billingWorld();
test.after(billing.cleanup);
const MODEL = ["--model", "gpt-6.2-sol"];
function launch(cwd, home, extra = {}) {
  return codexAdapter.buildLaunch({ task: "do it", cwd, model: "gpt-6.2-sol", env: { CODEX_HOME: home, PATH: process.env.PATH, HARNESS_HOME: billing.home }, ...extra });
}
const BASE_DEFAULT = [...MODEL, "exec", "--json", "--approve-for-me", "do it"];

test("no trust decision: exactly one table override is prepended and nothing else in the argv changes", () => {
  const project = temp();
  const home = codexHome(`model = "x"\n${trustedTable("/some/other/project")}`);
  const before = sha(join(home, "config.toml"));
  const result = launch(project, home);
  assert.deepEqual(result.args, ["-c", overrideFor(project), ...BASE_DEFAULT]);
  assert.equal(result.command, "codex");
  assert.equal(result.cwd, project);
  assert.equal(sha(join(home, "config.toml")), before, "the Codex config is never written");
});

test("no trust decision with a model keeps the override ahead of the existing global flags", () => {
  const project = temp();
  const home = codexHome();
  const result = launch(project, home, { model: "gpt-6.1-terra" });
  assert.deepEqual(result.args, ["-c", overrideFor(project), "--model", "gpt-6.1-terra", ...BASE_DEFAULT.slice(MODEL.length)]);
});

test("a missing Codex home or config file is no decision and is never created", () => {
  const project = temp();
  const parent = temp("kairo-codex-parent-");
  const missingHome = join(parent, "absent");
  assert.deepEqual(launch(project, missingHome).args, ["-c", overrideFor(project), ...BASE_DEFAULT]);
  assert.equal(existsSync(missingHome), false);
  const emptyHome = codexHome();
  assert.deepEqual(launch(project, emptyHome).args, ["-c", overrideFor(project), ...BASE_DEFAULT]);
  assert.deepEqual(readdirSync(emptyHome), []);
});

test("an existing trusted decision is respected: no override and the config is byte-identical", () => {
  const project = temp();
  const home = codexHome(trustedTable(project));
  const before = sha(join(home, "config.toml"));
  assert.deepEqual(launch(project, home).args, BASE_DEFAULT);
  assert.equal(sha(join(home, "config.toml")), before);
});

test("an existing untrusted decision is kept: no override and the config is byte-identical", () => {
  const project = temp();
  const home = codexHome(untrustedTable(project));
  const before = sha(join(home, "config.toml"));
  assert.deepEqual(launch(project, home).args, BASE_DEFAULT);
  assert.equal(sha(join(home, "config.toml")), before);
});

test("every table form Codex or standard TOML can express for the projects area is read", () => {
  const project = temp();
  const forms = [
    `[projects]\n"${project}" = { trust_level = "trusted" }\n`,
    `projects = { "${project}" = { trust_level = "trusted" } }\n`,
    `projects."${project}".trust_level = "trusted"\n`,
    `[projects.'${project}']\ntrust_level = 'trusted' # inherited\n`,
    `[projects."${project}"]\nnote = """\n[projects."other"]\n"""\ntrust_level = "trusted"\n`,
    `[projects]\n[projects."${project}"]\ntrust_level = "trusted"\n`
  ];
  for (const text of forms) {
    const home = codexHome(text);
    assert.deepEqual(launch(project, home).args, BASE_DEFAULT, text);
  }
  const decoy = codexHome(`note = """\n[projects."${project}"]\ntrust_level = "trusted"\n"""\n`);
  assert.deepEqual(launch(project, decoy).args, ["-c", overrideFor(project), ...BASE_DEFAULT], "text inside a string is not a decision");
});

test("a decision for another project does not count for this one", () => {
  const project = temp();
  const other = temp();
  const home = codexHome(trustedTable(other));
  assert.deepEqual(launch(project, home).args, ["-c", overrideFor(project), ...BASE_DEFAULT]);
});

test("an unreadable or malformed projects area refuses the launch without assuming trust", () => {
  const project = temp();
  const cases = {
    "invalid toml": `[projects."${project}"\ntrust_level = "trusted"\n`,
    "unterminated string": `model = "x\n`,
    "projects is not a table": `projects = "trusted"\n`,
    "entry is not a table": `[projects]\n"${project}" = "trusted"\n`,
    "trust_level is not a known value": `[projects."${project}"]\ntrust_level = "maybe"\n`,
    "trust_level is not a string": `[projects."${project}"]\ntrust_level = true\n`,
    "duplicate key": `[projects."${project}"]\ntrust_level = "trusted"\ntrust_level = "untrusted"\n`
  };
  for (const [name, text] of Object.entries(cases)) {
    const home = codexHome(text);
    const before = sha(join(home, "config.toml"));
    assert.throws(() => launch(project, home), (error) => {
      assert.match(error.message, /did not assume trust/i, name);
      assert.match(error.message, /nothing was launched/i, name);
      return true;
    }, name);
    assert.equal(sha(join(home, "config.toml")), before, name);
  }
});

test("a config path that cannot be read as a file refuses the launch", () => {
  const project = temp();
  const home = codexHome();
  mkdirSync(join(home, "config.toml"));
  assert.throws(() => launch(project, home), /did not assume trust/i);
  if (process.getuid?.() !== 0) {
    const home2 = codexHome(`model = "x"\n`);
    chmodSync(join(home2, "config.toml"), 0o000);
    assert.throws(() => launch(project, home2), /did not assume trust/i);
    chmodSync(join(home2, "config.toml"), 0o600);
  }
});

test("a linked git worktree resolves to the main checkout root", () => {
  const base = temp();
  const main = repo(join(base, "main"));
  const linked = join(base, "linked");
  git(main, "worktree", "add", "-q", linked, "-b", "feature");
  const home = codexHome();
  assert.deepEqual(launch(linked, home).args, ["-c", overrideFor(main), ...BASE_DEFAULT]);
  assert.deepEqual(launch(join(linked), codexHome(trustedTable(main))).args, BASE_DEFAULT, "main checkout trust is the decision");
  assert.deepEqual(launch(linked, codexHome(untrustedTable(main))).args, BASE_DEFAULT);
  assert.deepEqual(launch(linked, codexHome(trustedTable(linked))).args, BASE_DEFAULT, "a worktree-path entry is found first");
});

test("a worktree whose registration does not validate refuses instead of guessing the root", () => {
  const base = temp();
  const main = repo(join(base, "main"));
  const linked = join(base, "linked");
  git(main, "worktree", "add", "-q", linked, "-b", "feature");
  writeFileSync(join(linked, ".git"), `gitdir: ${join(base, "nowhere")}\n`);
  assert.throws(() => launch(linked, codexHome()), /did not assume trust/i);
});

test("a subdirectory resolves to its repository root and a nested repository uses its own root", () => {
  const base = temp();
  const outer = repo(join(base, "outer"));
  const sub = join(outer, "pkg", "deep");
  mkdirSync(sub, { recursive: true });
  const inner = repo(join(outer, "vendor", "inner"));
  assert.deepEqual(launch(sub, codexHome()).args, ["-c", overrideFor(outer), ...BASE_DEFAULT]);
  assert.deepEqual(launch(inner, codexHome()).args, ["-c", overrideFor(inner), ...BASE_DEFAULT]);
  assert.deepEqual(launch(inner, codexHome(trustedTable(outer))).args, ["-c", overrideFor(inner), ...BASE_DEFAULT], "the outer decision does not cover the nested repository");
  assert.deepEqual(launch(sub, codexHome(trustedTable(outer))).args, BASE_DEFAULT);
});

test("a git directory without HEAD is skipped like Codex does", () => {
  const base = temp();
  const outer = repo(join(base, "outer"));
  const fake = join(outer, "fake");
  mkdirSync(join(fake, ".git"), { recursive: true });
  assert.deepEqual(launch(fake, codexHome()).args, ["-c", overrideFor(outer), ...BASE_DEFAULT]);
});

test("a non-git directory uses its own canonical path as the key", () => {
  const dir = temp();
  assert.deepEqual(launch(dir, codexHome()).args, ["-c", overrideFor(dir), ...BASE_DEFAULT]);
});

test("a cwd entry without trust_level shadows the root entry, so the override targets that entry", () => {
  const base = temp();
  const outer = repo(join(base, "outer"));
  const sub = join(outer, "pkg");
  mkdirSync(sub);
  const home = codexHome(`[projects."${sub}"]\nnote = "keep"\n${trustedTable(outer)}`);
  assert.deepEqual(launch(sub, home).args, ["-c", overrideFor(sub), ...BASE_DEFAULT]);
});

test("a path under a symlinked directory is resolved canonically", () => {
  const base = temp();
  const real = join(base, "real");
  mkdirSync(real);
  const link = join(base, "link");
  symlinkSync(real, link);
  assert.deepEqual(launch(link, codexHome()).args, ["-c", overrideFor(real), ...BASE_DEFAULT]);
  assert.deepEqual(launch(link, codexHome(trustedTable(real))).args, BASE_DEFAULT);
});

test("the override is one argv element built without shell handling, whatever the path contains", () => {
  const base = temp();
  const awkward = join(base, `a b "q" 'p' $HOME \`x\` ;&|\\`);
  mkdirSync(awkward);
  const result = launch(awkward, codexHome());
  const flags = result.args.filter((arg) => arg.startsWith("projects="));
  assert.equal(flags.length, 1);
  assert.equal(result.args[0], "-c");
  assert.equal(result.args[1], flags[0]);
  const escaped = awkward.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  assert.equal(flags[0], `projects={"${escaped}"={trust_level="untrusted"}}`);
  assert.equal(result.args.length, BASE_DEFAULT.length + 2);
  assert.ok(result.args.every((arg) => typeof arg === "string"));
});

test("the yolo permission can trigger the write too, so it gets the same override", () => {
  const project = temp();
  const result = launch(project, codexHome(), { permissions: ["yolo"] });
  assert.deepEqual(result.args, ["-c", overrideFor(project), ...MODEL, "exec", "--json", "--dangerously-bypass-approvals-and-sandbox", "do it"]);
  const trusted = launch(project, codexHome(trustedTable(project)), { permissions: ["yolo"] });
  assert.deepEqual(trusted.args, [...MODEL, "exec", "--json", "--dangerously-bypass-approvals-and-sandbox", "do it"]);
});

test("read-only cannot write the cwd: the argv is unchanged and the config is not even read", () => {
  const project = temp();
  const home = codexHome(`[projects."${project}"\n`);
  const result = launch(project, home, { permissions: ["read-only"] });
  assert.deepEqual(result.args, [...MODEL, "exec", "--json", "--sandbox", "read-only", "--ignore-user-config", "do it"]);
});

test("strict write containment ignores the user config, so the override is always applied", () => {
  const project = temp();
  const strict = (home) => launch(project, home, { requireVerifiedWriteContainment: true });
  const plain = strict(codexHome());
  const withTrusted = strict(codexHome(trustedTable(project)));
  const withBroken = strict(codexHome(`[projects."${project}"\n`));
  assert.equal(plain.args[0], "-c");
  assert.equal(plain.args[1], overrideFor(project));
  assert.deepEqual(withTrusted.args, plain.args);
  assert.deepEqual(withBroken.args, plain.args);
  assert.ok(plain.args.includes("--ignore-user-config"));
  assert.ok(plain.args.includes('approval_policy="never"'));
  assert.equal(plain.cwd, project);
});

test("previous behavior: a cwd that does not exist adds nothing, because Codex cannot start there", () => {
  const home = codexHome(`[broken`);
  const missing = launch(join(temp(), "does-not-exist"), home);
  assert.deepEqual(missing.args, BASE_DEFAULT);
  assert.equal(missing.cwd.endsWith("does-not-exist"), true);
});

test("previous behavior: command and cwd of a launch with a cwd are unchanged by the override", () => {
  const project = temp();
  const result = launch(project, codexHome());
  assert.equal(result.command, "codex");
  assert.equal(result.cwd, project);
});

// ---- blocker 1: an omitted cwd is the inherited current directory, bound to both the lookup and the spawn

function inDirectory(dir, fn) {
  const previous = process.cwd();
  process.chdir(dir);
  try { return fn(); } finally { process.chdir(previous); }
}

test("an omitted cwd resolves to the canonical current directory: the lookup uses it and it is returned as the launch cwd", () => {
  const base = temp();
  const repoRoot = repo(join(base, "undecided"));
  const sub = join(repoRoot, "pkg");
  mkdirSync(sub);
  const home = codexHome();
  const result = inDirectory(sub, () => codexAdapter.buildLaunch({ task: "do it", env: { CODEX_HOME: home } }));
  assert.deepEqual(result.args, ["-c", overrideFor(repoRoot), ...BASE_DEFAULT]);
  assert.equal(result.cwd, realpathSync(sub), "the spawn is bound to the directory the lookup used");
  assert.deepEqual(readdirSync(home), []);
  const trusted = codexHome(trustedTable(repoRoot));
  const respected = inDirectory(sub, () => codexAdapter.buildLaunch({ task: "do it", env: { CODEX_HOME: trusted } }));
  assert.deepEqual(respected.args, BASE_DEFAULT);
  assert.equal(respected.cwd, realpathSync(sub));
  for (const empty of [undefined, null]) {
    const r = inDirectory(sub, () => codexAdapter.buildLaunch({ task: "do it", cwd: empty, env: { CODEX_HOME: home } }));
    assert.equal(r.cwd, realpathSync(sub));
  }
});

test("an omitted cwd with an unknown trust state refuses; read-only keeps its previous launch", () => {
  const dir = temp();
  const broken = codexHome("[projects\n");
  inDirectory(dir, () => {
    assert.throws(() => codexAdapter.buildLaunch({ task: "do it", env: { CODEX_HOME: broken } }), (error) => error.code === "CODEX_TRUST_UNKNOWN" && /did not assume trust/i.test(error.message));
    const readOnly = codexAdapter.buildLaunch({ task: "do it", permissions: ["read-only"], env: { CODEX_HOME: broken } });
    assert.equal(readOnly.cwd, undefined);
    assert.deepEqual(readOnly.args, [...MODEL, "exec", "--json", "--sandbox", "read-only", "--ignore-user-config", "do it"]);
  });
});

test("an empty or non-string cwd is invalid input and refuses (read-only keeps its previous launch)", () => {
  const home = codexHome();
  for (const bad of ["", 7, {}, [], true]) {
    assert.throws(() => launch(bad, home), (error) => error.code === "CODEX_TRUST_UNKNOWN", String(bad));
  }
  assert.deepEqual(launch("", home, { permissions: ["read-only"] }).args, [...MODEL, "exec", "--json", "--sandbox", "read-only", "--ignore-user-config", "do it"]);
});

// ---- blocker 2: one effective environment for the lookup and the child

test("the lookup uses the environment the child receives: the launch env is the one given and carries the Codex home that was read", () => {
  const project = temp();
  const decoy = codexHome(trustedTable(project));
  const empty = codexHome();
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = decoy;
  try {
    const env = { CODEX_HOME: empty, PATH: process.env.PATH };
    const result = codexAdapter.buildLaunch({ task: "do it", cwd: project, env });
    assert.deepEqual(result.args, ["-c", overrideFor(project), ...BASE_DEFAULT], "the decoy home of process.env is not consulted");
    // The launch env is the policy-built object the lookup read (never the caller's object), carrying the home that was read.
    assert.notEqual(result.env, env);
    assert.deepEqual(result.env, env);
    assert.equal(result.env.CODEX_HOME, empty);
    const defaulted = codexAdapter.buildLaunch({ task: "do it", cwd: project });
    assert.notEqual(defaulted.env, process.env);
    assert.equal(defaulted.env.CODEX_HOME, process.env.CODEX_HOME);
    assert.deepEqual(defaulted.args, BASE_DEFAULT, "without an env the process environment is both the lookup and the child");
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous;
  }
});

test("a relative CODEX_HOME is read relative to the child's working directory", () => {
  const project = temp();
  mkdirSync(join(project, "rel-home"));
  writeFileSync(join(project, "rel-home", "config.toml"), trustedTable(project));
  const result = codexAdapter.buildLaunch({ task: "do it", cwd: project, env: { CODEX_HOME: "rel-home" } });
  assert.deepEqual(result.args, BASE_DEFAULT);
});

// ---- blocker 3: only the cwd spelling the child can have is consulted

test("a decision recorded only under an alias path of the cwd is not seen by Codex, so the canonical identity gets the override", () => {
  const base = temp();
  const real = join(base, "real");
  mkdirSync(real);
  const alias = join(base, "alias");
  symlinkSync(real, alias);
  const home = codexHome(trustedTable(alias));
  const before = sha(join(home, "config.toml"));
  const result = launch(alias, home);
  assert.deepEqual(result.args, ["-c", overrideFor(real), ...BASE_DEFAULT]);
  assert.equal(result.cwd, real, "the child is started in the canonical directory, the one the lookup used");
  assert.equal(sha(join(home, "config.toml")), before);
  assert.deepEqual(launch(alias, codexHome(trustedTable(real))).args, BASE_DEFAULT, "the canonical entry is the decision");
});

// ---- blocker 4: exactly one canonical key

test("exactly one canonical key is emitted, also for a worktree whose pointer uses an alias spelling of the main root", () => {
  const base = temp();
  const aliasBase = join(temp(), "alias");
  symlinkSync(base, aliasBase);
  const main = repo(join(base, "main"));
  const linked = join(base, "linked");
  git(main, "worktree", "add", "-q", linked, "-b", "feature");
  const pointer = readFileSync(join(linked, ".git"), "utf8").trim().replace("gitdir: ", "");
  writeFileSync(join(linked, ".git"), `gitdir: ${pointer.replace(base, aliasBase)}\n`);
  const aliasMain = join(aliasBase, "main");
  const none = launch(linked, codexHome());
  assert.deepEqual(none.args, ["-c", overrideFor(main), ...BASE_DEFAULT]);
  assert.equal(none.args.filter((arg) => arg.startsWith("projects=")).length, 1);
  assert.equal(none.args[1].split("={trust_level").length - 1, 1, "one entry");
  assert.deepEqual(launch(linked, codexHome(trustedTable(aliasMain))).args, BASE_DEFAULT, "the spelling Codex derives from the pointer is read as an existing decision");
  assert.deepEqual(launch(linked, codexHome(trustedTable(main))).args, BASE_DEFAULT);
});

test("the shadow case also emits exactly one key", () => {
  const base = temp();
  const outer = repo(join(base, "outer"));
  const sub = join(outer, "pkg");
  mkdirSync(sub);
  const result = launch(sub, codexHome(`[projects."${sub}"]\nnote = "keep"\n[projects."${outer}"]\nnote = "keep"\n`));
  assert.deepEqual(result.args, ["-c", overrideFor(sub), ...BASE_DEFAULT]);
});

// ---- blocker 5: TOML reader

test("a dotted assignment that creates a project followed by a header that redefines it is not a valid decision", () => {
  const project = temp();
  for (const text of [
    `projects."${project}".trust_level = "trusted"\n[projects."${project}"]\nnote = "x"\n`,
    `[projects]\n"${project}".trust_level = "trusted"\n[projects."${project}"]\ntrust_level = "untrusted"\n`
  ]) {
    const home = codexHome(text);
    const before = sha(join(home, "config.toml"));
    assert.throws(() => launch(project, home), (error) => error.code === "CODEX_TRUST_UNKNOWN" && /did not assume trust/i.test(error.message));
    assert.equal(sha(join(home, "config.toml")), before);
  }
  // a sub-table of a dotted table is still legal
  assert.deepEqual(launch(project, codexHome(`projects."${project}".trust_level = "trusted"\n[projects."${project}".extra]\nx = 1\n`)).args, BASE_DEFAULT);
});

test("multi-line keys are rejected", () => {
  const project = temp();
  for (const text of [`"""multi\nline""" = 1\n`, `["""a\nb"""]\nx = 1\n`, `'''a\nb''' = 1\n`, `a\n.b = 1\n`, `"a\nb" = 1\n`]) {
    assert.throws(() => launch(project, codexHome(text)), (error) => error.code === "CODEX_TRUST_UNKNOWN", JSON.stringify(text));
  }
});

test("valid dates, date-times, times and other scalars outside the projects area do not make the config unreadable", () => {
  const project = temp();
  const scalars = [
    "updated = 1979-05-27T07:32:00Z", "day = 1979-05-27", "at = 07:32:00", "local = 1979-05-27 07:32:00", "off = 1979-05-27T00:32:00.999999-07:00",
    "n = 1_000", "f = -3.14e2", "big = 0xDEAD_BEEF", "inf_value = +inf", "list = [1979-05-27, 2024-01-01T00:00:00+02:00, 7]", "t = { when = 1979-05-27 }"
  ].join("\n");
  assert.deepEqual(launch(project, codexHome(`${scalars}\n${trustedTable(project)}`)).args, BASE_DEFAULT);
  assert.deepEqual(launch(project, codexHome(`${scalars}\n`)).args, ["-c", overrideFor(project), ...BASE_DEFAULT]);
  assert.throws(() => launch(project, codexHome(`day = 1979-05-27x\n`)), (error) => error.code === "CODEX_TRUST_UNKNOWN");
});

// ---- blocker 6: bounded, non-blocking read

test("a FIFO, a directory, an oversized file, a too deeply nested file and a link to a directory each refuse without hanging", { timeout: 20000 }, () => {
  const project = temp();
  const refuses = (prepare, name) => {
    const home = codexHome();
    prepare(join(home, "config.toml"), home);
    const started = Date.now();
    assert.throws(() => launch(project, home), (error) => error.code === "CODEX_TRUST_UNKNOWN" && /did not assume trust/i.test(error.message), name);
    assert.ok(Date.now() - started < 5000, `${name} must not block`);
  };
  refuses((file) => execFileSync("mkfifo", [file]), "a FIFO");
  refuses((file) => mkdirSync(file), "a directory");
  refuses((file) => writeFileSync(file, `# ${"x".repeat(1024 * 1024)}\n`), "an oversized file");
  refuses((file) => writeFileSync(file, `a = ${"[".repeat(200)}${"]".repeat(200)}\n`), "a deeply nested file");
  refuses((file, home) => { mkdirSync(join(home, "d")); symlinkSync(join(home, "d"), file); }, "a link to a directory");
  refuses((file, home) => symlinkSync(join(home, "missing"), file), "a dangling link");
  refuses((file) => writeFileSync(file, Buffer.from([0x61, 0x3d, 0xff, 0x0a])), "invalid UTF-8");
});

test("a config that is a symlink to a regular file, as in a dotfiles repository, is read", () => {
  const project = temp();
  const home = codexHome();
  const dotfiles = temp("kairo-dotfiles-");
  writeFileSync(join(dotfiles, "codex.toml"), trustedTable(project));
  symlinkSync(join(dotfiles, "codex.toml"), join(home, "config.toml"));
  assert.deepEqual(launch(project, home).args, BASE_DEFAULT);
});

test("the default Codex home is used when CODEX_HOME is unset or empty", () => {
  const project = temp();
  const fakeHome = temp("kairo-fake-home-");
  mkdirSync(join(fakeHome, ".codex"));
  writeFileSync(join(fakeHome, ".codex", "config.toml"), trustedTable(project));
  const previous = { HOME: process.env.HOME, CODEX_HOME: process.env.CODEX_HOME, HARNESS_HOME: process.env.HARNESS_HOME };
  process.env.HOME = fakeHome;
  process.env.HARNESS_HOME = billing.home;
  delete process.env.CODEX_HOME;
  try {
    assert.deepEqual(codexAdapter.buildLaunch({ task: "do it", cwd: project, model: "gpt-6.2-sol" }).args, BASE_DEFAULT);
    process.env.CODEX_HOME = "";
    assert.deepEqual(codexAdapter.buildLaunch({ task: "do it", cwd: project, model: "gpt-6.2-sol" }).args, BASE_DEFAULT);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

// ---- supervisor: an unknown trust state fails the run cleanly and spawns nothing

async function supervise(t, configText, { permissions = [], cwd = null, useProcessCodexHome = false, seedHome = null } = {}) {
  const homeDir = temp("kairo-supervisor-home-");
  const project = temp();
  const home = seedHome ?? codexHome(configText);
  if (seedHome) writeFileSync(join(seedHome, "config.toml"), trustedTable(project)); // a decision under the child's ~/.codex
  const runId = "run_trust_unknown";
  const handoff = { agentId: "codex", task: "Implement", cwd: cwd ?? project, permissions, model: "gpt-6.2-sol" };
  await writeRunState(homeDir, createRunMetadata({ ...handoff, runId, provider: "codex" }));
  await writeRunHandoff(homeDir, runId, handoff);
  const adapter = { ...codexAdapter, preflight: async () => ({ ok: true }) };
  const previous = process.env.CODEX_HOME;
  const previousHarness = process.env.HARNESS_HOME;
  process.env.HARNESS_HOME = billing.home;
  if (useProcessCodexHome) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = home;
  const baseline = configText === undefined || seedHome ? null : sha(join(home, "config.toml")); // taken before the supervisor runs
  const spawned = [];
  try {
    const outcome = await supervisePreparedRun({
      homeDir, runId, resolveAdapterImpl: () => adapter,
      spawnImpl: (command, args, options) => {
        spawned.push([command, args, options]);
        const child = new EventEmitter();
        child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.pid = 4242;
        setImmediate(() => child.emit("close", 0));
        return child;
      }
    }).then((state) => ({ state }), (error) => ({ error }));
    return { ...outcome, spawned, homeDir, runId, project, home, baseline };
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous;
    if (previousHarness === undefined) delete process.env.HARNESS_HOME; else process.env.HARNESS_HOME = previousHarness;
  }
}

test("supervisor: an unknown trust state marks the run failed with the refusal reason and spawns nothing", async (t) => {
  const { error, spawned, homeDir, runId, home, baseline } = await supervise(t, `[projects\n`);
  assert.ok(error, "the supervisor must refuse");
  assert.match(error.message, /did not assume trust/i);
  assert.equal(spawned.length, 0);
  const state = await readRunState(homeDir, runId);
  assert.equal(state.state, "failed");
  assert.match(state.error, /did not assume trust/i);
  const events = await readRunEvents(homeDir, runId);
  assert.ok(events.some((event) => event.type === "run.failed" && /did not assume trust/i.test(event.data.error)));
  assert.equal(sha(join(home, "config.toml")), baseline, "the config is unchanged against a hash taken before the supervisor ran");
});

test("supervisor previous behavior: a known trust state still spawns with the override and completes", async (t) => {
  const { state, spawned, project, home } = await supervise(t, undefined);
  assert.equal(state.state, "completed");
  assert.equal(spawned.length, 1);
  assert.deepEqual(spawned[0][1].slice(0, 2), ["-c", overrideFor(project)]);
  assert.equal(spawned[0][2].env.CODEX_HOME, home, "the child receives the Codex home the lookup read");
  assert.equal(spawned[0][2].cwd, project);
  assert.deepEqual(readdirSync(home), [], "no Codex config was created");
});

test("strict mode: nothing is written, an existing untrusted entry survives and the argv never carries a trusted value", () => {
  const project = temp();
  for (const config of [undefined, untrustedTable(project), trustedTable(project)]) {
    const home = codexHome(config);
    const file = join(home, "config.toml");
    const before = config === undefined ? null : sha(file);
    const result = launch(project, home, { requireVerifiedWriteContainment: true });
    assert.equal(result.args.filter((arg) => arg.startsWith("projects=")).length, 1);
    for (const arg of result.args) {
      assert.doesNotMatch(arg, /(^|[^n])trusted/, "no argument may grant trust");
      assert.doesNotMatch(arg, /trust_level="trusted"/);
    }
    assert.equal(result.args[1], overrideFor(project));
    if (before === null) assert.deepEqual(readdirSync(home), []); else assert.equal(sha(file), before);
  }
});

// ======== second correction batch ========

// ---- point 1: the supplied cwd is canonicalized like a chdir (symlinks first, then ..), never lexically

function dotDotWorld() {
  const base = temp();
  const physicalParent = join(base, "B");        // where the link really points: B/sub, so link/.. is B
  mkdirSync(join(physicalParent, "sub"), { recursive: true });
  mkdirSync(join(base, "A"));
  symlinkSync(join(physicalParent, "sub"), join(base, "A", "link"));
  return { base, lexicalParent: join(base, "A"), physicalParent, supplied: `${join(base, "A", "link")}/..` };
}

test("a cwd such as /A/link/.. is the directory a chdir reaches (/B), so a trusted /A never hides the override for /B", () => {
  const w = dotDotWorld();
  const home = codexHome(trustedTable(w.lexicalParent));
  const before = sha(join(home, "config.toml"));
  const result = launch(w.supplied, home);
  assert.deepEqual(result.args, ["-c", overrideFor(w.physicalParent), ...BASE_DEFAULT]);
  assert.equal(result.cwd, w.physicalParent, "the child is started in the directory the lookup used");
  assert.equal(sha(join(home, "config.toml")), before);
  assert.deepEqual(launch(w.supplied, codexHome(trustedTable(w.physicalParent))).args, BASE_DEFAULT, "a decision for the real directory is the decision");
});

test("a relative cwd is joined to the current directory without lexical normalization before the links are resolved", () => {
  const w = dotDotWorld();
  const home = codexHome(trustedTable(w.lexicalParent));
  const result = inDirectory(join(w.base, "A"), () => codexAdapter.buildLaunch({ task: "do it", cwd: "link/..", env: { CODEX_HOME: home } }));
  assert.deepEqual(result.args, ["-c", overrideFor(w.physicalParent), ...BASE_DEFAULT]);
  assert.equal(result.cwd, w.physicalParent);
});

test("every writable launch returns the canonical directory as its cwd, and strict launches contain the same directory", () => {
  const base = temp();
  const real = join(base, "real");
  mkdirSync(real);
  const alias = join(base, "alias");
  symlinkSync(real, alias);
  assert.equal(launch(alias, codexHome()).cwd, real);
  assert.equal(launch(alias, codexHome(), { permissions: ["yolo"] }).cwd, real);
  const w = dotDotWorld();
  const strict = launch(w.supplied, codexHome(), { requireVerifiedWriteContainment: true });
  assert.equal(strict.cwd, w.physicalParent);
  assert.equal(strict.args[1], overrideFor(w.physicalParent));
  assert.ok(strict.args.some((arg) => arg.includes(`"${w.physicalParent}"="write"`)), "the write profile covers the directory the child runs in");
  assert.equal(strict.args.some((arg) => arg.includes(`"${w.lexicalParent}"="write"`)), false);
  assert.equal(launch(alias, codexHome(), { permissions: ["read-only"] }).cwd, alias, "read-only keeps its cwd as given");
});

test("supervisor: a cwd with a link and a dot-dot is spawned in the canonical directory the override was computed for", async (t) => {
  const w = dotDotWorld();
  const { spawned, project } = await supervise(t, trustedTable(w.lexicalParent), { cwd: w.supplied });
  assert.equal(spawned.length, 1);
  assert.deepEqual(spawned[0][1].slice(0, 2), ["-c", overrideFor(w.physicalParent)]);
  assert.equal(spawned[0][2].cwd, w.physicalParent);
  assert.notEqual(project, w.physicalParent);
});

// ---- point 2: the Codex home is derived from the child's own environment

test("the default Codex home comes from the HOME of the child environment, not the parent's", () => {
  const project = temp();
  const childHome = temp("kairo-child-home-");
  mkdirSync(join(childHome, ".codex"));
  writeFileSync(join(childHome, ".codex", "config.toml"), trustedTable(project));
  const env = { HOME: childHome, PATH: process.env.PATH, HARNESS_HOME: billing.home };
  const result = codexAdapter.buildLaunch({ task: "do it", cwd: project, model: "gpt-6.2-sol", env });
  assert.deepEqual(result.args, BASE_DEFAULT, "the decision in the child's ~/.codex was read");
  assert.equal(result.env.HOME, childHome);
  assert.equal("CODEX_HOME" in result.env, false, "nothing is pinned for a child that had no CODEX_HOME: Codex would then require the directory to exist");
  const empty = temp("kairo-child-home-");
  assert.deepEqual(codexAdapter.buildLaunch({ task: "do it", cwd: project, model: "gpt-6.2-sol", env: { HOME: empty, PATH: process.env.PATH, HARNESS_HOME: billing.home } }).args, ["-c", overrideFor(project), ...BASE_DEFAULT]);
});

test("a CODEX_HOME that is set is made absolute against the child's cwd and pinned in the child environment", () => {
  const project = temp();
  mkdirSync(join(project, "rel-home"));
  writeFileSync(join(project, "rel-home", "config.toml"), trustedTable(project));
  const env = { CODEX_HOME: "rel-home", PATH: process.env.PATH };
  const result = codexAdapter.buildLaunch({ task: "do it", cwd: project, env });
  assert.equal(result.env.CODEX_HOME, join(project, "rel-home"));
  assert.equal(env.CODEX_HOME, "rel-home", "the caller's object is not modified");
  const absolute = { CODEX_HOME: codexHome(), PATH: process.env.PATH };
  const kept = codexAdapter.buildLaunch({ task: "do it", cwd: project, env: absolute }).env;
  assert.deepEqual(kept, absolute, "an already absolute home is kept as it is");
  assert.notEqual(kept, absolute, "the launch env is a new object built by the provider environment policy");
});

test("supervisor: the child receives the HOME and Codex home that were read", async (t) => {
  const childHome = temp("kairo-supervisor-home-env-");
  mkdirSync(join(childHome, ".codex"));
  const previous = { HOME: process.env.HOME, CODEX_HOME: process.env.CODEX_HOME };
  process.env.HOME = childHome;
  try {
    const run = await supervise(t, undefined, { useProcessCodexHome: true, seedHome: join(childHome, ".codex") });
    assert.equal(run.spawned.length, 1);
    assert.equal(run.spawned[0][2].env.HOME, childHome);
    assert.equal(run.spawned[0][1].some((arg) => arg.startsWith("projects=")), false, "the decision under the child's ~/.codex was read");
  } finally {
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
});
// ---- point 3: the reader enforces the TOML scalar grammar

const MALFORMED = {
  "a leading-zero integer": "n = 01", "a double zero": "n = 00", "a signed leading zero": "n = +01", "a double underscore": "n = 1__0",
  "a leading underscore": "n = _1", "a trailing underscore": "n = 1_", "an empty hex": "n = 0x", "a bad hex digit": "n = 0xG",
  "a bad binary digit": "n = 0b2", "a bad octal digit": "n = 0o8", "a signed hex": "n = +0xFF", "an overflowing integer": "n = 9223372036854775808",
  "an underflowing integer": "n = -9223372036854775809", "an overflowing hex": "n = 0xFFFFFFFFFFFFFFFF", "a float without fraction digits": "f = 1.",
  "a float without integer part": "f = .5", "a float with an empty exponent": "f = 1e", "a float with a dot before the exponent": "f = 1.e3",
  "a float with an underscore before the dot": "f = 1_.0", "a signed float without integer part": "f = +.5", "a leading-zero float": "f = 01.5",
  "an upper-case boolean": "b = True", "a truncated boolean": "b = tru", "a wrongly cased nan": "f = NaN", "a bare word": "w = hello",
  "an unknown escape": 's = "bad \\q escape"', "a short unicode escape": 's = "bad \\u12"', "an unterminated string": 's = "open',
  "a string followed by text": "s = 'x' trailing", "a raw control character in a string": 's = "a\u0001b"', "a raw DEL in a literal string": "s = 'a\u007fb'",
  "a surrogate escape": 's = "\\ud800"', "an empty value": "k =", "a month of 13": "d = 2024-13-01", "february 30": "d = 2024-02-30",
  "february 29 in a common year": "d = 2023-02-29", "an hour of 25": "d = 2024-01-01T25:00:00Z", "a minute of 60": "d = 2024-01-01T00:60:00Z",
  "single digit date parts": "d = 2024-1-1", "a time of 24:00:00": "t = 24:00:00", "a time without seconds": "t = 12:00", "an offset of 24 hours": "d = 2024-01-01T00:00:00+24:00",
  "a doubled comma in an array": "a = [1,, 2]", "an array without a comma": "a = [1 2]", "an inline table with a trailing comma": "t = {a = 1,}",
  "an inline table with a newline": "t = {a = 1,\nb = 2}", "a date with a trailing letter": "d = 1979-05-27x"
};
const VALID = [
  "n = 0", "n = -0", "n = +0", "n = 1_000", "n = 0xDEAD_beef", "n = 0o755", "n = 0b1010", "n = 9223372036854775807", "n = -9223372036854775808",
  "n = 0x7FFFFFFFFFFFFFFF", "f = 1.0", "f = +1.5e+3", "f = 6.02E23", "f = -0.0", "f = 0e0", "f = 1_0.0_1", "f = inf", "f = -inf", "f = +nan", "f = nan",
  "b = true", "b = false", 's = "\\u00e9\\U0001F600\\t\\"\\\\"', "s = 'literal \\ no escapes'", 's = """\nmulti\nline"""', "s = '''\nmulti\nline'''",
  "d = 2024-02-29", "d = 2016-12-31T23:59:60Z", "d = 1979-05-27T07:32:00-07:00", "d = 1979-05-27 07:32:00", "t = 23:59:59.999", "d = 1979-05-27T07:32:00",
  "a = [1, 2, ]", "a = [\n  1,\n  2,\n]", "t = {a = 1, b = \"x\"}", "a = [[1], [\"x\"]]"
];

test("malformed values placed before a trusted project table each yield the unknown state, never a decision", () => {
  assert.ok(Object.keys(MALFORMED).length >= 20);
  const project = temp();
  for (const [name, line] of Object.entries(MALFORMED)) {
    const home = codexHome(`${line}\n${trustedTable(project)}`);
    assert.throws(() => launch(project, home), (error) => error.code === "CODEX_TRUST_UNKNOWN" && /did not assume trust/i.test(error.message), name);
  }
});

test("the valid counterparts are still read, with the decision found after them", () => {
  const project = temp();
  for (const line of VALID) {
    assert.deepEqual(launch(project, codexHome(`${line}\n${trustedTable(project)}`)).args, BASE_DEFAULT, line);
    assert.deepEqual(launch(project, codexHome(`${line}\n`)).args, ["-c", overrideFor(project), ...BASE_DEFAULT], line);
  }
});

// ---- point 4: one combined depth limit and a key count limit

test("a deep dotted key, a deep table header, deep nesting and very many keys each refuse quickly", { timeout: 30000 }, () => {
  const project = temp();
  const deepKey = `${Array.from({ length: 100 }, (_, i) => `k${i}`).join(".")} = 1`;
  const deepHeader = `[${Array.from({ length: 100 }, (_, i) => `h${i}`).join(".")}]\nx = 1`;
  const mixed = `${Array.from({ length: 40 }, (_, i) => `m${i}`).join(".")} = ${"[".repeat(40)}${"]".repeat(40)}`; // 40 components + 40 nesting levels together
  const manyKeys = Array.from({ length: 20000 }, (_, i) => `key${i} = ${i}`).join("\n");
  for (const [name, text] of Object.entries({ deepKey, deepHeader, mixed, manyKeys })) {
    const home = codexHome(`${text}\n${trustedTable(project)}`);
    const started = Date.now();
    assert.throws(() => launch(project, home), (error) => error.code === "CODEX_TRUST_UNKNOWN" && /did not assume trust/i.test(error.message), name);
    assert.ok(Date.now() - started < 3000, `${name} must refuse quickly`);
  }
  assert.deepEqual(launch(project, codexHome(`a.b.c = 1\n[x.y.z]\nv = [[[1]]]\n${trustedTable(project)}`)).args, BASE_DEFAULT, "ordinary depth is read");
});

// ======== third correction batch ========

// ---- point 3: the depth budget counts the table header path together with the nested key path and nested values

const components = (prefix, count) => Array.from({ length: count }, (_, i) => `${prefix}${i}`).join(".");
const refusesUnknown = (project, text, name) => assert.throws(() => launch(project, codexHome(text)),
  (error) => error.code === "CODEX_TRUST_UNKNOWN" && /did not assume trust/i.test(error.message), name);

test("a table header and the dotted keys under it share one depth budget", () => {
  const project = temp();
  // each part alone is within the limit (40 of 64), together they are 80
  refusesUnknown(project, `${trustedTable(project)}[${components("h", 40)}]\n${components("k", 40)} = 1\n`, "header 40 + key 40");
  refusesUnknown(project, `${trustedTable(project)}[[${components("h", 40)}]]\n${components("k", 40)} = 1\n`, "array header 40 + key 40");
  // the boundary: 64 in total is read, 65 is refused
  assert.deepEqual(launch(project, codexHome(`${trustedTable(project)}[${components("h", 32)}]\n${components("k", 32)} = 1\n`)).args, BASE_DEFAULT, "32 + 32 is read");
  refusesUnknown(project, `${trustedTable(project)}[${components("h", 33)}]\n${components("k", 32)} = 1\n`, "33 + 32");
  refusesUnknown(project, `${trustedTable(project)}[${components("h", 32)}]\n${components("k", 33)} = 1\n`, "32 + 33");
});

test("a table header, its keys and nested inline values or arrays share the same depth budget", () => {
  const project = temp();
  const inline = (levels) => `${"{a=".repeat(levels)}1${"}".repeat(levels)}`;
  refusesUnknown(project, `${trustedTable(project)}[${components("h", 30)}]\nk = ${"[".repeat(40)}${"]".repeat(40)}\n`, "header 30 + 40 array levels");
  refusesUnknown(project, `${trustedTable(project)}[${components("h", 30)}]\nk = ${inline(40)}\n`, "header 30 + 40 inline levels");
  refusesUnknown(project, `${trustedTable(project)}[${components("h", 20)}]\n${components("k", 20)} = ${inline(30)}\n`, "header 20 + key 20 + 30 inline levels");
  assert.deepEqual(launch(project, codexHome(`${trustedTable(project)}[${components("h", 20)}]\n${components("k", 20)} = ${inline(20)}\n`)).args, BASE_DEFAULT, "60 in total is read");
});

test("a config over the depth limit is rejected as a whole: a decision read before it is never used", () => {
  const project = temp();
  const home = codexHome(`${trustedTable(project)}[${components("h", 40)}]\n${components("k", 40)} = 1\n${untrustedTable("/another/project")}`);
  const before = sha(join(home, "config.toml"));
  assert.throws(() => launch(project, home), (error) => error.code === "CODEX_TRUST_UNKNOWN");
  assert.equal(sha(join(home, "config.toml")), before);
  // the same decision without the excess is respected, so the rejection comes from the depth and not from the decision
  assert.deepEqual(launch(project, codexHome(`${trustedTable(project)}[${components("h", 20)}]\n${components("k", 20)} = 1\n`)).args, BASE_DEFAULT);
});

test("previous behavior: a deep header alone, a deep key alone and the real Codex shapes are still read", () => {
  const project = temp();
  assert.deepEqual(launch(project, codexHome(`${trustedTable(project)}[${components("h", 60)}]\nx = 1\n`)).args, BASE_DEFAULT);
  assert.deepEqual(launch(project, codexHome(`${trustedTable(project)}${components("k", 60)} = 1\n`)).args, BASE_DEFAULT);
  assert.deepEqual(launch(project, codexHome(`[projects."${project}"]\ntrust_level = "trusted"\n[projects."${project}".sub]\nv = { a = { b = [1, 2] } }\n`)).args, BASE_DEFAULT);
});
