import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, symlinkSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDecisions, loadRegistry } from "../src/global/session/decision-registry.js";

const bin = new URL("../bin/kairo.js", import.meta.url).pathname;
const tmp = () => mkdtempSync(join(tmpdir(), "kairo-decisions-cli-"));
function project() {
  const root = tmp();
  execFileSync("git", ["init", "-q", root]);
  writeFileSync(join(root, "source.md"), "Owner source.");
  return root;
}
const addArgs = ["--file", "source.md", "--id", "OWNER", "--title", "Owner", "--status", "approved",
  "--scope", "team", "--summary", "Owner rule", "--received-at", "2026-11-16",
  "--status-note", "Approved", "--approved-at", "2026-11-16", "--alias", "seat assignment"];
const input = { file: "source.md", id: "OWNER", title: "Owner", status: "approved", scope: ["team"],
  summary: "Owner rule", receivedAt: "2026-11-16", statusNote: "Approved", approvedAt: "2026-11-16", aliases: ["seat assignment"] };
async function run(root, action, extra = {}) {
  let out = "";
  const code = await runDecisions({ action, cwd: root, json: true, ...extra }, { stdout: text => { out += text; } });
  return { code, value: JSON.parse(out) };
}
test("decision command handlers: absent list, relevant and check have empty successful objects", async () => {
  const root = project();
  for (const action of ["list", "relevant", "check"]) {
    const r = await run(root, action, action === "list" ? {} : { text: "unrelated" });
    assert.equal(r.code, 0);
    assert.equal(r.value.result, "ok");
    assert.deepEqual(r.value.entries ?? r.value.decisions, []);
  }
});
test("decision handlers expose all governed exit codes with JSON and leave rejected state unchanged", async () => {
  const root = project();
  assert.equal((await run(root, "add", input)).code, 0);
  const path = join(root, "docs/decisions/registry.json");
  const before = readFileSync(path, "utf8");
  const denied = await run(root, "check", { text: "seat assignment" });
  assert.equal(denied.code, 2);
  assert.equal(denied.value.decisions[0].source.path, "source.md");
  assert.equal((await run(root, "check", { text: "seat assignment\nDecisions-Consulted: OWNER" })).code, 0);
  assert.equal((await run(root, "check", { text: "Decisions-Consulted: UNKNOWN" })).value.result, "unknown_reference");
  assert.equal((await run(root, "add", input)).value.result, "duplicate_identity");
  assert.equal(readFileSync(path, "utf8"), before);
  const relevant = await run(root, "relevant", { text: "seat assignment" });
  assert.equal(relevant.code, 0);
  assert.equal(relevant.value.decisions[0].id, "OWNER");
  assert.equal((await run(root, "add", {})).code, 1);
  assert.equal((await run(root, "check", {})).code, 1);
  writeFileSync(join(root, "source.md"), "drift");
  assert.equal((await run(root, "check", { text: "seat assignment" })).code, 3);
  writeFileSync(path, "{");
  assert.equal((await run(root, "check", { text: "" })).code, 3);
  assert.equal((await run(root, "add", { ...input, id: "NEW" })).code, 3);
  assert.equal((await run(root, "list")).code, 0);
});
test("human refusal names id, source and acknowledgement remedy", async () => {
  const root = project();
  await run(root, "add", input);
  let out = "";
  assert.equal(await runDecisions({ action: "check", cwd: root, text: "seat assignment" },
    { stdout: text => { out += text; } }), 2);
  assert.match(out, /OWNER approved source.md/);
  assert.match(out, /Decisions-Consulted: OWNER/);
});
test("public CLI: every command JSON shape and exit code", () => {
  const root = project(), home = tmp();
  const cli = (...args) => spawnSync(process.execPath, [bin, ...args, "--cwd", root, "--json"], {
    encoding: "utf8", env: { ...process.env, HARNESS_HOME: home }
  });
  for (const args of [["decisions", "list"], ["decisions", "relevant", "--text", "x"],
    ["decisions", "check", "--text", "x"], ["context", "hydrate"], ["context", "status"]]) {
    const r = cli(...args);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(typeof JSON.parse(r.stdout), "object");
  }
  assert.equal(cli("decisions", "add", ...addArgs).status, 0);
  assert.equal(loadRegistry(root).entries[0].id, "OWNER");
  assert.equal(cli("decisions", "check", "--text", "seat assignment").status, 2);
  assert.equal(cli("decisions", "check", "--text", "seat assignment\nDecisions-Consulted: OWNER").status, 0);
  assert.equal(cli("decisions", "check", "--text", "Decisions-Consulted: UNKNOWN").status, 2);
  assert.equal(cli("decisions", "add", ...addArgs).status, 2);
  assert.equal(cli("decisions", "add").status, 1);
  writeFileSync(join(root, "source.md"), "drift");
  assert.equal(cli("decisions", "check", "--text", "seat assignment").status, 3);
  assert.equal(cli("context", "hydrate").status, 0);
  writeFileSync(join(root, "docs/decisions/registry.json"), "{");
  assert.equal(cli("context", "status").status, 0);
  assert.equal(cli("context", "hydrate").status, 0);
  assert.equal(cli("decisions", "check", "--text", "").status, 3);
  assert.equal(cli("decisions", "add", ...addArgs).status, 3);
});
test("public CLI parses scoped flags, repeatable fields and rejects unknown/missing flags", async () => {
  const { parseArgs } = await import("../src/cli.js");
  const parsed = parseArgs(["decisions", "add", ...addArgs, "--scope", "other", "--alias", "team",
    "--path", "src/", "--related", "B", "--evidence", "owner", "--supersedes", "C"]);
  assert.deepEqual(parsed.options.scope, ["team", "other"]);
  assert.deepEqual(parsed.options.aliases, ["seat assignment", "team"]);
  assert.deepEqual(parsed.options.paths, ["src/"]);
  assert.deepEqual(parsed.options.relatedDecisions, ["B"]);
  assert.deepEqual(parsed.options.supersedes, ["C"]);
  assert.deepEqual(parsed.options.evidenceRefs, ["owner"]);
  assert.deepEqual(parseArgs(["decisions", "relevant", "--text=team", "--surface=a", "--surface", "b"]).options.surfaces, ["a", "b"]);
  for (const args of [["decisions", "list", "--text", "x"], ["decisions", "check", "--proposal"],
    ["context", "status", "--once"], ["context", "hydrate", "--host"]]) assert.throws(() => parseArgs(args));
  assert.equal(parseArgs(["continue", "--host", "codex"]).options.continueHost, "codex");
  assert.equal(parseArgs(["checkpoint", "--trigger", "commit", "--command", "git commit"]).options.triggerCommand, "git commit");
});

test("decision handlers from a subdirectory resolve the worktree root", async () => {
  const root = project();
  await run(root, "add", input);
  mkdirSync(join(root, "nested"));
  const result = await run(join(root, "nested"), "list");
  assert.equal(result.value.state, "ok");
  assert.equal(result.value.entries[0].id, "OWNER");
});

const dashed = "---\n## Allowed edit surfaces\nsrc/a.js\n## Verification\nseat assignment";
test("free-text options take dash-leading values verbatim, in both forms (B1)", async () => {
  const { parseArgs } = await import("../src/cli.js");
  assert.equal(parseArgs(["decisions", "check", "--text", dashed]).options.text, dashed);
  assert.equal(parseArgs(["decisions", "check", "--text", "--json"]).options.text, "--json");
  assert.equal(parseArgs(["decisions", "check", "--text=" + dashed]).options.text, dashed);
  assert.equal(parseArgs(["decisions", "relevant", "--text=--x=y"]).options.text, "--x=y");
  const add = parseArgs(["decisions", "add", "--title", "--t", "--summary=--s", "--status-note", "--n"]).options;
  assert.deepEqual([add.title, add.summary, add.statusNote], ["--t", "--s", "--n"]);
  assert.equal(parseArgs(["context", "hydrate", "--session", "--sid"]).options.session, "--sid");
  assert.throws(() => parseArgs(["decisions", "check", "--proposal", "--x"]));
  assert.throws(() => parseArgs(["decisions", "check", "--text"]));
});
test("public CLI evaluates a prompt that starts with --- (B1)", () => {
  const root = project(), home = tmp();
  const cli = (...args) => spawnSync(process.execPath, [bin, ...args, "--cwd", root, "--json"], {
    encoding: "utf8", env: { ...process.env, HARNESS_HOME: home }
  });
  assert.equal(cli("decisions", "add", ...addArgs).status, 0);
  assert.equal(cli("decisions", "check", "--text", dashed).status, 2);
  assert.equal(cli("decisions", "check", "--text=" + dashed).status, 2);
  assert.equal(cli("decisions", "check", "--text", "---\nunrelated").status, 0);
});
test("surface spellings all hit the path mapping (B3)", async () => {
  const root = project();
  await run(root, "add", { ...input, paths: ["src/global/team/"] });
  const canonical = realpathSync(root);
  for (const surface of ["src/global/team/x.js", "./src/global/team/x.js", "src/global/team/../team/x.js",
    "src//global/team/x.js", "src\\global\\team\\x.js", "`src/global/team/x.js`", " ./src/global/team/x.js ",
    join(root, "src/global/team/x.js"), join(canonical, "src/global/team/x.js")]) {
    const r = await run(root, "check", { text: "unrelated", surfaces: [surface] });
    assert.equal(r.code, 2, surface);
  }
  assert.equal((await run(root, "check", { text: "unrelated", surfaces: ["src/global/other/x.js", "./src/other.js"] })).code, 0);
  const rel = await run(root, "relevant", { text: "x", surfaces: ["./src/global/team/x.js"] });
  assert.equal(rel.value.decisions[0].reason, "path");
});
test("add --supersedes needs Decisions-Consulted; a Supersedes line never acknowledges (B5)", async () => {
  const root = project();
  await run(root, "add", input);
  const registry = join(root, "docs/decisions/registry.json");
  const before = readFileSync(registry, "utf8");
  writeFileSync(join(root, "new.md"), "replacement text");
  const next = { ...input, id: "NEW", file: "new.md", supersedes: ["OWNER"] };
  assert.equal((await run(root, "add", next)).code, 2);
  writeFileSync(join(root, "new.md"), "replacement text\nSupersedes: OWNER");
  assert.equal((await run(root, "add", next)).code, 2);
  assert.equal(readFileSync(registry, "utf8"), before);
  assert.equal((await run(root, "check", { text: "Supersedes: OWNER" })).code, 2);
  assert.equal((await run(root, "check", { text: "Supersedes: OWNER\nDecisions-Consulted: OWNER" })).code, 0);
  const proposed = { ...next, id: "P", file: "new.md", status: "proposed", approvedAt: undefined };
  writeFileSync(join(root, "new.md"), "replacement text\nDecisions-Consulted: OWNER");
  const refused = await run(root, "add", proposed);
  assert.equal(refused.code, 1);
  assert.equal(readFileSync(registry, "utf8"), before);
  assert.equal((await run(root, "add", next)).code, 0);
  const owner = (await run(root, "list")).value.entries.find(d => d.id === "OWNER");
  assert.equal(owner.status, "superseded");
  assert.equal(owner.approvedAt, "2026-11-16");
  assert.equal(owner.supersededBy, "NEW");
  assert.equal(loadRegistry(root).state, "ok");
});
test("unverifiable text output names the source state (advisory)", async () => {
  const root = project();
  await run(root, "add", input);
  writeFileSync(join(root, "source.md"), "drift");
  let out = "";
  assert.equal(await runDecisions({ action: "check", cwd: root, text: "seat assignment" }, { stdout: t => { out += t; } }), 3);
  assert.match(out, /OWNER approved source.md \(drift\)/);
  out = "";
  writeFileSync(join(root, "source.md"), "Owner source.");
  await runDecisions({ action: "check", cwd: root, text: "seat assignment" }, { stdout: t => { out += t; } });
  assert.doesNotMatch(out, /\(verified\)/);
});
test("a registry symlink resolving outside the project is invalid (advisory)", async () => {
  const root = project(), outside = tmp();
  mkdirSync(join(root, "docs/decisions"), { recursive: true });
  writeFileSync(join(outside, "registry.json"), JSON.stringify({ version: 1, decisions: [] }));
  symlinkSync(join(outside, "registry.json"), join(root, "docs/decisions/registry.json"));
  assert.equal(loadRegistry(root).state, "invalid");
  assert.equal((await run(root, "check", { text: "x" })).code, 3);
});

// runtime-baseline U4: the repository registry stays out pending the bound runtime, so absence must be reported, never hidden.
test("without a registry, every decisions command reports it absent and invents no decisions", async () => {
  const { existsSync } = await import("node:fs");
  const root = project(), home = tmp();
  const cli = (...args) => spawnSync(process.execPath, [bin, ...args, "--cwd", root], {
    encoding: "utf8", env: { ...process.env, HARNESS_HOME: home }
  });
  const commands = [["list"], ["relevant", "--text", "seat assignment"], ["check", "--text", "seat assignment"],
    ["check", "--text", "seat assignment", "--surface", "docs/decisions/registry.json"]];
  for (const args of commands) {
    const json = cli("decisions", ...args, "--json");
    assert.equal(json.status, 0, args.join(" ") + ": " + json.stderr);
    const value = JSON.parse(json.stdout);
    assert.equal(value.result, "ok", args.join(" "));
    assert.equal(value.state, "absent", args.join(" "));
    assert.deepEqual(value.entries ?? value.decisions, [], args.join(" "));
    const text = cli("decisions", ...args);
    assert.equal(text.status, 0, args.join(" "));
    assert.equal(text.stderr, "", args.join(" "));
    assert.equal(text.stdout, "ok\nRegistry absent: no decisions are registered in docs/decisions/registry.json.\n", args.join(" "));
  }
  assert.equal(existsSync(join(root, "docs/decisions")), false, "reading never creates the registry");
});

test("without a registry, context status reports it absent and hydration names no decision", () => {
  const root = project(), home = tmp();
  const cli = (...args) => spawnSync(process.execPath, [bin, ...args, "--cwd", root], {
    encoding: "utf8", env: { ...process.env, HARNESS_HOME: home }
  });
  const status = cli("context", "status", "--json");
  assert.equal(status.status, 0, status.stderr);
  assert.deepEqual(JSON.parse(status.stdout), { state: "absent", digest: null,
    counts: { approved: 0, proposed: 0, superseded: 0, rejected: 0 }, drift: [], reasons: [] });
  assert.match(cli("context", "status").stdout, /^absent /);
  // Nothing to hydrate: the brief is empty and the router injects nothing.
  const empty = cli("context", "hydrate", "--host", "claude-code");
  assert.equal(empty.status, 0, empty.stderr);
  assert.equal(empty.stdout, "");
  assert.equal(JSON.parse(cli("context", "hydrate", "--json").stdout).state, "absent");
  // With an active feature document the brief says there is no registry and lists no decision.
  mkdirSync(join(root, "odd/tasks"), { recursive: true });
  writeFileSync(join(root, "odd/tasks/feature.md"), "## Tasks\n- T1 next — pending\n## Log\n");
  const brief = cli("context", "hydrate", "--host", "claude-code");
  assert.equal(brief.status, 0, brief.stderr);
  assert.match(brief.stdout, /^Host Context: no registry; proposed=0 approved=0 superseded=0 rejected=0\n/);
  assert.match(brief.stdout, /Feature feature: /);
  assert.doesNotMatch(brief.stdout, /^\S+ (approved|proposed) /m);
});
