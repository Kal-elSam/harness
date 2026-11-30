import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const registryPath = join(repoRoot, "docs", "decisions", "registry.json");
const ALLOWED_STATUS = ["proposed", "approved", "superseded", "rejected"];
const REQUIRED_FIELDS = [
  "id",
  "title",
  "status",
  "statusNote",
  "scope",
  "summary",
  "source",
  "receivedAt",
  "supersedes",
  "relatedDecisions",
  "evidenceRefs",
];

function loadRegistry() {
  return JSON.parse(readFileSync(registryPath, "utf8"));
}

test("registry.json parses and holds a decisions array", () => {
  const registry = loadRegistry();
  assert.equal(registry.version, 1);
  assert.ok(Array.isArray(registry.decisions));
  assert.ok(registry.decisions.length > 0);
});

test("every entry has the required fields and an allowed status", () => {
  for (const entry of loadRegistry().decisions) {
    for (const field of REQUIRED_FIELDS) {
      assert.ok(field in entry, `${entry.id}: missing ${field}`);
    }
    assert.ok(ALLOWED_STATUS.includes(entry.status), `${entry.id}: bad status ${entry.status}`);
    assert.ok(Array.isArray(entry.scope) && entry.scope.length > 0, `${entry.id}: scope`);
    assert.ok(Array.isArray(entry.supersedes), `${entry.id}: supersedes`);
    assert.ok(Array.isArray(entry.relatedDecisions), `${entry.id}: relatedDecisions`);
    assert.ok(Array.isArray(entry.evidenceRefs) && entry.evidenceRefs.length > 0, `${entry.id}: evidenceRefs`);
    assert.equal(typeof entry.source?.path, "string", `${entry.id}: source.path`);
    assert.equal(typeof entry.source?.revision, "string", `${entry.id}: source.revision`);
  }
});

test("ids are unique", () => {
  const ids = loadRegistry().decisions.map((entry) => entry.id);
  assert.equal(new Set(ids).size, ids.length);
});

test("every source path exists and its revision is the sha256 of the file", () => {
  for (const entry of loadRegistry().decisions) {
    const file = join(repoRoot, entry.source.path);
    assert.ok(existsSync(file), `${entry.id}: missing ${entry.source.path}`);
    const digest = createHash("sha256").update(readFileSync(file)).digest("hex");
    assert.equal(entry.source.revision, `sha256:${digest}`, `${entry.id}: revision mismatch`);
  }
});

test("supersedes and relatedDecisions reference existing ids", () => {
  const { decisions } = loadRegistry();
  const ids = new Set(decisions.map((entry) => entry.id));
  for (const entry of decisions) {
    for (const ref of [...entry.supersedes, ...entry.relatedDecisions]) {
      assert.ok(ids.has(ref), `${entry.id}: unknown reference ${ref}`);
    }
  }
});

test("approvedAt is present exactly when status is approved", () => {
  for (const entry of loadRegistry().decisions) {
    if (entry.status === "approved") {
      assert.equal(typeof entry.approvedAt, "string", `${entry.id}: approvedAt required`);
    } else {
      assert.ok(!("approvedAt" in entry), `${entry.id}: approvedAt only for approved`);
    }
  }
});
