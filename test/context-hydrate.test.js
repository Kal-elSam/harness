import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";

const core = () => import("../src/global/session/context-hydrate.js");
const tmp = () => mkdtempSync(join(tmpdir(), "kairo-context-"));
function project() {
  const root = tmp();
  mkdirSync(join(root, "docs/decisions"), { recursive: true });
  writeFileSync(join(root, "source.md"), "source");
  const entry = { id: "OWNER", title: "Owner", status: "approved", statusNote: "Approved",
    receivedAt: "2026-11-16", approvedAt: "2026-11-16", scope: ["context"],
    summary: "Keep owner decisions", supersedes: [], relatedDecisions: [], evidenceRefs: [],
    source: { path: "source.md", revision: "sha256:" + createHash("sha256").update("source").digest("hex") } };
  writeFileSync(join(root, "docs/decisions/registry.json"), JSON.stringify({ version: 1, decisions: [entry] }));
  mkdirSync(join(root, "odd/tasks"), { recursive: true });
  writeFileSync(join(root, "odd/tasks/feature.md"), "## Tasks\n- T1 first — done\n- T2 next — pending\n## Log\n");
  return root;
}
test("brief includes digest, decisions, source, next task and two rules within 2000 characters", async () => {
  const { buildContextBrief } = await core();
  const root = project();
  const brief = buildContextBrief(root);
  for (const pattern of [/sha256:/, /OWNER approved source.md/, /Keep owner decisions/, /feature.*T2/, /Decisions-Consulted/, /feature-name#S16/]) assert.match(brief, pattern);
  assert.ok(brief.length <= 2000);
  const path = join(root, "docs/decisions/registry.json");
  const registry = JSON.parse(readFileSync(path));
  for (let i = 0; i < 90; i++) registry.decisions.push({ ...registry.decisions[0], id: "ID-" + i, summary: "x".repeat(500) });
  writeFileSync(path, JSON.stringify(registry));
  const bounded = buildContextBrief(root);
  assert.ok(bounded.length <= 2000);
  assert.match(bounded, /Decisions-Consulted/);
});
test("brief is empty when neither decisions nor active features exist", async () => {
  const { buildContextBrief } = await core();
  assert.equal(buildContextBrief(tmp()), "");
});
test("brief warns for drift, missing source and invalid registry", async () => {
  const { buildContextBrief } = await core();
  const root = project();
  writeFileSync(join(root, "source.md"), "changed");
  assert.match(buildContextBrief(root), /WARNING.*OWNER.*drift/);
  const path = join(root, "docs/decisions/registry.json");
  const registry = JSON.parse(readFileSync(path));
  registry.decisions[0].source.path = "missing.md";
  writeFileSync(path, JSON.stringify(registry));
  assert.match(buildContextBrief(root), /WARNING.*OWNER.*missing/);
  writeFileSync(path, "{");
  assert.match(buildContextBrief(root), /decisions cannot be verified/);
});
test("once requires a session, reprints after digest changes, and records only after stdout succeeds", async () => {
  const { runContext } = await core();
  const root = project(), homeDir = tmp();
  let out = "";
  const deps = { homeDir, stdout: t => { out += t; } };
  const options = { action: "hydrate", cwd: root, host: "codex", session: "one", once: true };
  assert.equal(await runContext(options, deps), 0);
  assert.match(out, /OWNER/);
  out = "";
  assert.equal(await runContext(options, deps), 0);
  assert.equal(out, "");
  writeFileSync(join(root, "docs/decisions/registry.json"), readFileSync(join(root, "docs/decisions/registry.json"), "utf8") + "\n");
  await runContext(options, deps);
  assert.match(out, /OWNER/);
  out = "";
  await runContext({ ...options, session: undefined }, deps);
  await runContext({ ...options, session: undefined }, deps);
  assert.equal(out.match(/OWNER approved/g).length, 2);
  const failedHome = tmp();
  await assert.rejects(runContext(options, { homeDir: failedHome, stdout: () => { throw new Error("broken pipe"); } }), /broken pipe/);
  assert.deepEqual(readdirSync(failedHome), []);
});
test("context status JSON remains successful for invalid registry", async () => {
  const { runContext } = await core();
  const root = project();
  writeFileSync(join(root, "docs/decisions/registry.json"), "{");
  let out = "";
  assert.equal(await runContext({ action: "status", cwd: root, json: true }, { stdout: t => { out += t; } }), 0);
  assert.equal(JSON.parse(out).state, "invalid");
});

test("once markers isolate host, session and canonical worktree identity", async () => {
  const { runContext } = await core();
  const root = project(), other = project(), homeDir = tmp();
  let out = "";
  const deps = { homeDir, stdout: text => { out += text; } };
  for (const options of [
    { cwd: root, host: "codex", session: "one" },
    { cwd: root, host: "claude", session: "one" },
    { cwd: root, host: "codex", session: "two" },
    { cwd: other, host: "codex", session: "one" }
  ]) await runContext({ action: "hydrate", once: true, ...options }, deps);
  assert.equal(out.match(/OWNER approved/g).length, 4);
});

test("hydration from a subdirectory resolves the canonical worktree root", async () => {
  const { runContext } = await core();
  const { execFileSync } = await import("node:child_process");
  const root = project();
  execFileSync("git", ["init", "-q", root]);
  mkdirSync(join(root, "nested"));
  let out = "";
  await runContext({ action: "hydrate", cwd: join(root, "nested") }, { stdout: text => { out += text; } });
  assert.match(out, /OWNER approved source.md/);
});

function withDecisions(root, count, extra = () => ({})) {
  const path = join(root, "docs/decisions/registry.json");
  const registry = JSON.parse(readFileSync(path));
  for (let i = 0; i < count; i++) registry.decisions.push({ ...registry.decisions[0], id: "DEC-" + String(i).padStart(2, "0"), summary: "Summary number " + i + " " + "y".repeat(120), ...extra(i) });
  writeFileSync(path, JSON.stringify(registry));
}
const RULE_LINES = [/Before proposing a design/, /feature-name#S16/];

test("35 decisions: every id appears or the +N more line counts the rest, rules stay (B6)", async () => {
  const { buildContextBrief } = await core();
  const root = project();
  withDecisions(root, 35);
  const brief = buildContextBrief(root);
  assert.ok(brief.length <= 2000, String(brief.length));
  for (const rule of RULE_LINES) assert.match(brief, rule);
  const shown = new Set(brief.match(/\bDEC-\d\d\b/g) ?? []);
  const more = brief.match(/^\+(\d+) more decisions: run kairo decisions list$/m);
  const missing = 35 - shown.size;
  if (missing) assert.equal(Number(more?.[1]), missing, brief);
  else assert.equal(more, null);
  assert.ok(/OWNER/.test(brief) || more);
});

test("hydration degrades summaries first, then ids only, then counts what it cut (B6)", async () => {
  const { buildContextBrief } = await core();
  const few = project();
  withDecisions(few, 3);
  assert.match(buildContextBrief(few), /Summary number 2 y{100}/);
  const mid = project();
  withDecisions(mid, 14);
  const shortened = buildContextBrief(mid);
  assert.ok(shortened.length <= 2000);
  assert.equal([...shortened.matchAll(/DEC-\d\d/g)].length, 14);
  assert.doesNotMatch(shortened, /more decisions/);
  const many = project();
  withDecisions(many, 120);
  const ids = buildContextBrief(many);
  assert.match(ids, /\+\d+ more decisions: run kairo decisions list/);
  assert.doesNotMatch(ids, /Summary number 119/);
});

test("approved decisions come before proposed, in registry order; warnings follow decisions (B6)", async () => {
  const { buildContextBrief } = await core();
  const root = project();
  withDecisions(root, 2, i => i === 0 ? { status: "proposed", approvedAt: undefined } : {});
  writeFileSync(join(root, "source.md"), "changed");
  const lines = buildContextBrief(root).split("\n");
  const at = pattern => lines.findIndex(line => pattern.test(line));
  assert.ok(at(/^Host Context/) === 0);
  assert.ok(at(/Before proposing/) < at(/^OWNER approved/));
  assert.ok(at(/^OWNER approved/) < at(/^DEC-01 approved/));
  assert.ok(at(/^DEC-01 approved/) < at(/^DEC-00 proposed/));
  assert.ok(at(/^DEC-00 proposed/) < at(/^WARNING/));
  assert.ok(at(/^WARNING/) < at(/^Feature/));
});

test("warnings and feature documents end with +N more when cut (B6)", async () => {
  const { buildContextBrief } = await core();
  const root = project();
  withDecisions(root, 80, () => ({ source: { path: "gone.md", revision: "sha256:" + "0".repeat(64) } }));
  const brief = buildContextBrief(root);
  assert.ok(brief.length <= 2000);
  assert.match(brief, /^\+\d+ more warnings$/m);
});

test("feature documents are listed by name, not by modification time (B6)", async () => {
  const { buildContextBrief } = await core();
  const root = project();
  for (const [name, age] of [["zeta", 300], ["alpha", 100], ["mid", 200]]) {
    const file = join(root, "odd/tasks", name + ".md");
    writeFileSync(file, "## Tasks\n- T1 first — pending\n## Log\n");
    const time = new Date(Date.now() - age * 1000);
    utimesSync(file, time, time);
  }
  const names = [...buildContextBrief(root).matchAll(/^Feature (\S+):/gm)].map(m => m[1]);
  assert.deepEqual(names, [...names].sort());
  assert.ok(names.length >= 4);
});

test("once with refresh-after reprints when the marker is old and stays silent before (B4)", async () => {
  const { runContext } = await core();
  const root = project(), homeDir = tmp();
  let out = "", now = Date.parse("2026-11-16T10:00:00Z");
  const deps = { homeDir, now: () => now, stdout: t => { out += t; } };
  const options = { action: "hydrate", cwd: root, host: "codex", session: "s", once: true, refreshAfter: 1200 };
  await runContext(options, deps);
  assert.match(out, /OWNER/);
  out = "";
  now += 1199 * 1000;
  await runContext(options, deps);
  assert.equal(out, "");
  now += 2 * 1000;
  await runContext(options, deps);
  assert.match(out, /OWNER/);
  out = "";
  now += 1000 * 1000;
  await runContext(options, deps);
  assert.equal(out, "", "delivery time was refreshed by the reprint");
  now += 2000 * 1000;
  await runContext({ ...options, refreshAfter: undefined }, deps);
  assert.equal(out, "", "without refresh-after the marker still suppresses");
});
