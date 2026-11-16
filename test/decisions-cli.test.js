import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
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
