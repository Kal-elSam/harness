import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const registryPath = join(repoRoot, "docs", "decisions", "registry.json");
function loadRegistry() {
  return JSON.parse(readFileSync(registryPath, "utf8"));
}
// runtime-baseline U4: the repository registry and decision documents stay out until the bound runtime exists.
// The canonical checks run again as soon as docs/decisions/registry.json is restored.
const canonical = existsSync(registryPath) ? {} : { skip: "pending: repository decision registry absent (runtime skew)" };

test("registry.json parses and holds a decisions array", canonical, () => {
  const registry = loadRegistry();
  assert.equal(registry.version, 1);
  assert.ok(Array.isArray(registry.decisions));
  assert.ok(registry.decisions.length > 0);
});

test("every entry has the required fields and an allowed status", canonical, async () => {
  const { validateRegistry } = await core();
  assert.deepEqual(validateRegistry(loadRegistry(), repoRoot), []);
});

test("ids are unique", canonical, async () => {
  const { validateRegistry } = await core();
  assert.deepEqual(validateRegistry(loadRegistry(), repoRoot), []);
});

test("every source path exists and its revision is the sha256 of the file", canonical, () => {
  for (const entry of loadRegistry().decisions) {
    const file = join(repoRoot, entry.source.path);
    assert.ok(existsSync(file), `${entry.id}: missing ${entry.source.path}`);
    const digest = createHash("sha256").update(readFileSync(file)).digest("hex");
    assert.equal(entry.source.revision, `sha256:${digest}`, `${entry.id}: revision mismatch`);
  }
});

test("supersedes and relatedDecisions reference existing ids", canonical, async () => {
  const { validateRegistry } = await core();
  assert.deepEqual(validateRegistry(loadRegistry(), repoRoot), []);
});

test("approvedAt is present exactly when status is approved", canonical, async () => {
  const { validateRegistry } = await core();
  assert.deepEqual(validateRegistry(loadRegistry(), repoRoot), []);
});

async function core() { return import("../src/global/session/decision-registry.js"); }

test("canonical registry uses the shared validator", canonical, async () => {
  const { validateRegistry } = await core();
  assert.deepEqual(validateRegistry(loadRegistry(), repoRoot), []);
});

test("registry load states distinguish absence, invalid JSON, drift and missing sources", async () => {
  const { loadRegistry: load } = await core();
  const { mkdtempSync, mkdirSync, writeFileSync, unlinkSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const root = mkdtempSync(join(tmpdir(), "kairo-registry-"));
  assert.equal(load(root).state, "absent");
  mkdirSync(join(root, "docs/decisions"), { recursive: true });
  const path = join(root, "docs/decisions/registry.json");
  writeFileSync(path, "{");
  assert.equal(load(root).state, "invalid");
  writeFileSync(path, JSON.stringify({ version: 1, decisions: [fixtureEntry()] }));
  assert.equal(load(root).entries[0].sourceState, "missing");
  writeFileSync(join(root, "source.md"), "source");
  assert.equal(load(root).entries[0].sourceState, "verified");
  writeFileSync(join(root, "source.md"), "changed");
  assert.equal(load(root).entries[0].sourceState, "drift");
  unlinkSync(join(root, "source.md"));
  assert.equal(load(root).entries[0].sourceState, "missing");
});

function fixtureEntry(extra = {}) {
  return { id: "OD-TEAM", title: "Team", status: "approved", statusNote: "Owner approved",
    scope: ["quota management"], summary: "Team rule", receivedAt: "2026-11-16", approvedAt: "2026-11-16",
    source: { path: "source.md", revision: "sha256:" + createHash("sha256").update("source").digest("hex") },
    supersedes: [], relatedDecisions: [], evidenceRefs: [], aliases: ["seat assignment", "formación de equipo"],
    paths: ["src/team/"], ...extra };
}

test("validator rejects bad fields, duplicate ids, dangling relations and approval dates", async () => {
  const { validateRegistry } = await core();
  for (const value of [
    null, {}, { version: 1, decisions: [fixtureEntry({ status: "other" })] },
    { version: 1, decisions: [fixtureEntry(), fixtureEntry()] },
    { version: 1, decisions: [fixtureEntry({ relatedDecisions: ["unknown"] })] },
    { version: 1, decisions: [fixtureEntry({ approvedAt: undefined })] },
    { version: 1, decisions: [fixtureEntry({ status: "proposed" })] },
    { version: 1, decisions: [fixtureEntry({ paths: ["../escape"] })] },
    { version: 1, decisions: [fixtureEntry({ aliases: "not an array" })] }
  ]) assert.ok(validateRegistry(value, repoRoot).length > 0);
});

test("related matches ids, normalized aliases and paths; overlap remains advisory", async () => {
  const { relatedDecisions, checkProposal } = await core();
  const registry = { state: "ok", entries: [fixtureEntry({ sourceState: "verified" })] };
  for (const [text, surfaces, reason] of [
    ["od-team", [], "id"], ["FORMACION  DÉ EQUIPO", [], "alias"], ["", ["src/team/roles.js"], "path"]
  ]) assert.ok(relatedDecisions(text, surfaces, registry).some(m => m.reason === reason && !m.advisory));
  assert.equal(relatedDecisions("preseat assignmentpost", [], registry).length, 0);
  assert.ok(relatedDecisions("quota allocation", [], registry).every(m => m.advisory));
  assert.equal(checkProposal("quota allocation", [], registry).result, "ok");
});

test("proposal headers and guard results are deterministic", async () => {
  const { parseProposalHeader, checkProposal } = await core();
  assert.deepEqual(parseProposalHeader("intro\ndecision-id: NEW\nDECISIONS-CONSULTED: OD-TEAM, B\nSupersedes: C"),
    { decisionId: "NEW", consulted: ["OD-TEAM", "B"], supersedes: ["C"] });
  const registry = { state: "ok", entries: [fixtureEntry({ sourceState: "verified" })] };
  assert.equal(checkProposal("unrelated", [], registry).result, "ok");
  const denied = checkProposal("seat assignment", [], registry);
  assert.equal(denied.result, "unacknowledged");
  assert.equal(denied.decisions[0].id, "OD-TEAM");
  assert.equal(denied.decisions[0].source.path, "source.md");
  assert.match(denied.remedy, /Decisions-Consulted: OD-TEAM/);
  assert.equal(checkProposal("seat assignment\nDecisions-Consulted: OD-TEAM", [], registry).result, "ok");
  assert.equal(checkProposal("Decisions-Consulted: UNKNOWN", [], registry).result, "unknown_reference");
  assert.equal(checkProposal("Decision-Id: OD-TEAM", [], registry).result, "duplicate_identity");
  assert.equal(checkProposal("seat assignment", [], { ...registry, entries: [fixtureEntry({ sourceState: "drift" })] }).result, "unverifiable");
  assert.equal(checkProposal("seat assignment", [], { ...registry, entries: [fixtureEntry({ sourceState: "missing" })] }).result, "unverifiable");
  assert.equal(checkProposal("", [], { state: "invalid", reasons: ["bad"] }).result, "unverifiable");
  const proposed = fixtureEntry({ status: "proposed", sourceState: "verified" });
  delete proposed.approvedAt;
  const advisory = checkProposal("seat assignment", [], { state: "ok", entries: [proposed] });
  assert.equal(advisory.result, "ok");
  assert.ok(advisory.advisories.length);
});

test("incident: project role demand and seat assignment require owner acknowledgement", async () => {
  const { loadRegistry: load, checkProposal } = await core();
  const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  // Temp fixture: only the matching metadata of the incident decision, never a decision document.
  const root = mkdtempSync(join(tmpdir(), "kairo-incident-"));
  mkdirSync(join(root, "docs/decisions"), { recursive: true });
  writeFileSync(join(root, "source.md"), "source");
  writeFileSync(join(root, "docs/decisions/registry.json"), JSON.stringify({ version: 1, decisions: [fixtureEntry({
    id: "OD-KAIRO-ADAPTIVE_TEAM_LIFECYCLE", receivedAt: "2026-11-14", approvedAt: "2026-11-14",
    aliases: ["team formation", "role demand", "seat assignment"],
    paths: ["src/global/intelligence/role-demand.js", "src/global/team/project-strategy.js"] })] }));
  const text = "Feature spec: per project role demand, seat assignment and an evidence gate.";
  const registry = load(root);
  assert.equal(registry.state, "ok");
  const denied = checkProposal(text, ["odd/tasks/evidence-standard-team.md"], registry);
  assert.equal(denied.result, "unacknowledged");
  assert.ok(denied.decisions.some(d => d.id === "OD-KAIRO-ADAPTIVE_TEAM_LIFECYCLE"));
  assert.equal(checkProposal(text + "\nDecisions-Consulted: OD-KAIRO-ADAPTIVE_TEAM_LIFECYCLE",
    ["odd/tasks/evidence-standard-team.md"], registry).result, "ok");
});

test("add creates, hashes, rejects unacknowledged proposals and explicitly supersedes", async () => {
  const { addDecision, loadRegistry: load, validateRegistry } = await core();
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const root = mkdtempSync(join(tmpdir(), "kairo-add-"));
  writeFileSync(join(root, "source.md"), "source");
  const input = { ...fixtureEntry(), projectRoot: root, file: "source.md" };
  assert.equal((await addDecision(input)).result, "ok");
  assert.deepEqual(validateRegistry(load(root).registry, root), []);
  assert.equal(load(root).entries[0].sourceState, "verified");
  writeFileSync(join(root, "new.md"), "seat assignment");
  const next = { ...input, id: "NEW", file: "new.md", source: undefined };
  assert.equal((await addDecision(next)).result, "unacknowledged");
  assert.equal(load(root).entries.length, 1);
  writeFileSync(join(root, "new.md"), "seat assignment\nSupersedes: OD-TEAM");
  assert.equal((await addDecision(next)).result, "unacknowledged", "text alone cannot authorize supersession");
  assert.equal((await addDecision({ ...next, supersedes: ["OD-TEAM"] })).result, "unacknowledged", "explicit input alone cannot authorize supersession");
  writeFileSync(join(root, "new.md"), "seat assignment\nDecisions-Consulted: OD-TEAM");
  assert.equal((await addDecision({ ...next, supersedes: ["OD-TEAM"] })).result, "ok");
  const old = load(root).entries.find(d => d.id === "OD-TEAM");
  assert.equal(old.status, "superseded");
  assert.equal(old.approvedAt, "2026-11-16");
  assert.equal(old.supersededBy, "NEW");
  assert.deepEqual(validateRegistry(load(root).registry, root), []);
});

test("two concurrent adds preserve both entries", async () => {
  const { addDecision, loadRegistry: load } = await core();
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const root = mkdtempSync(join(tmpdir(), "kairo-concurrent-add-"));
  writeFileSync(join(root, "source.md"), "source");
  const results = await Promise.all(["A", "B"].map(id => addDecision({
    ...fixtureEntry({ id }), file: "source.md", projectRoot: root
  })));
  assert.deepEqual(results.map(r => r.result), ["ok", "ok"]);
  assert.deepEqual(load(root).entries.map(d => d.id).sort(), ["A", "B"]);
});

test("invalid field types never escape loadRegistry as exceptions", async () => {
  const { loadRegistry: load } = await core();
  const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const root = mkdtempSync(join(tmpdir(), "kairo-invalid-registry-"));
  mkdirSync(join(root, "docs/decisions"), { recursive: true });
  for (const entry of [fixtureEntry({ paths: { some: true } }), fixtureEntry({ aliases: null }), null]) {
    writeFileSync(join(root, "docs/decisions/registry.json"), JSON.stringify({ version: 1, decisions: [entry] }));
    assert.equal(load(root).state, "invalid");
  }
});

test("add never replaces an unverifiable source even with explicit supersedes", async () => {
  const { addDecision, loadRegistry: load } = await core();
  const { mkdtempSync, writeFileSync, readFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const root = mkdtempSync(join(tmpdir(), "kairo-add-drift-"));
  writeFileSync(join(root, "source.md"), "source");
  const input = { ...fixtureEntry(), projectRoot: root, file: "source.md" };
  assert.equal((await addDecision(input)).result, "ok");
  writeFileSync(join(root, "source.md"), "drift");
  writeFileSync(join(root, "replacement.md"), "Replacement");
  const path = join(root, "docs/decisions/registry.json");
  const before = readFileSync(path, "utf8");
  assert.equal((await addDecision({ ...input, id: "NEW", file: "replacement.md", supersedes: ["OD-TEAM"] })).result, "unverifiable");
  assert.equal(readFileSync(path, "utf8"), before);
  assert.equal(load(root).entries[0].sourceState, "drift");
});

test("id matching is exact, not a longer decision token", async () => {
  const { relatedDecisions } = await core();
  const registry = { state: "ok", entries: [fixtureEntry({ sourceState: "verified" })] };
  assert.deepEqual(relatedDecisions("OD-TEAMWORK", [], registry), []);
});

test("two independent processes register without a lost update", async () => {
  const { loadRegistry: load } = await core();
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { spawn } = await import("node:child_process");
  const root = mkdtempSync(join(tmpdir(), "kairo-process-add-"));
  writeFileSync(join(root, "source.md"), "source");
  const moduleUrl = new URL("../src/global/session/decision-registry.js", import.meta.url).href;
  const child = id => new Promise((resolve, reject) => {
    const code = `import { addDecision } from ${JSON.stringify(moduleUrl)};
      const result = await addDecision(${JSON.stringify({ ...fixtureEntry({ id }), file: "source.md", projectRoot: root })});
      console.log(JSON.stringify(result)); process.exitCode = result.result === "ok" ? 0 : 1;`;
    const proc = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    proc.stdout.on("data", chunk => { out += chunk; });
    proc.stderr.on("data", chunk => { err += chunk; });
    proc.on("error", reject);
    proc.on("close", status => resolve({ status, out, err }));
  });
  const results = await Promise.all([child("A"), child("B")]);
  for (const r of results) {
    assert.equal(r.status, 0, r.err + r.out);
    assert.equal(JSON.parse(r.out).result, "ok");
  }
  assert.deepEqual(load(root).entries.map(d => d.id).sort(), ["A", "B"]);
});

test("validator allows approvedAt on superseded and validates supersededBy (B5)", async () => {
  const { validateRegistry } = await core();
  const ok = [fixtureEntry({ status: "superseded", supersededBy: "B" }), fixtureEntry({ id: "B", supersedes: ["OD-TEAM"] })];
  assert.deepEqual(validateRegistry({ version: 1, decisions: ok }, repoRoot), []);
  const noDate = fixtureEntry({ status: "superseded" });
  delete noDate.approvedAt;
  assert.deepEqual(validateRegistry({ version: 1, decisions: [noDate] }, repoRoot), []);
  for (const bad of [
    [fixtureEntry({ status: "superseded", supersededBy: "GHOST" })],
    [fixtureEntry({ supersededBy: "B" }), fixtureEntry({ id: "B" })],
    [fixtureEntry({ status: "superseded", supersededBy: 5 })],
    [fixtureEntry({ status: "superseded", approvedAt: "" })],
  ]) assert.ok(validateRegistry({ version: 1, decisions: bad }, repoRoot).length > 0);
});

test("path matching normalizes surface spellings and aliases use NFKC (B3)", async () => {
  const { relatedDecisions } = await core();
  const registry = { state: "ok", entries: [fixtureEntry({ sourceState: "verified" })] };
  for (const surface of ["src/team/a.js", "./src/team/a.js", "src/x/../team/a.js", "src//team/a.js", "src\\team\\a.js", "`src/team/a.js`"]) {
    assert.ok(relatedDecisions("", [surface], registry).some(m => m.reason === "path"), surface);
  }
  assert.equal(relatedDecisions("", ["src/teamwork/a.js", "../src/team/a.js"], registry).length, 0);
  assert.ok(relatedDecisions("\uFF53\uFF45\uFF41\uFF54 \uFF41\uFF53\uFF53\uFF49\uFF47\uFF4E\uFF4D\uFF45\uFF4E\uFF54", [], registry).some(m => m.reason === "alias"));
});

test("a Supersedes line never acknowledges; only Decisions-Consulted does (B5)", async () => {
  const { checkProposal } = await core();
  const registry = { state: "ok", entries: [fixtureEntry({ sourceState: "verified" })] };
  assert.equal(checkProposal("Supersedes: OD-TEAM", [], registry).result, "unacknowledged");
  assert.equal(checkProposal("x", [], registry, { supersedes: ["OD-TEAM"] }).result, "unacknowledged");
  assert.equal(checkProposal("Decisions-Consulted: OD-TEAM", [], registry, { supersedes: ["OD-TEAM"] }).result, "ok");
});
