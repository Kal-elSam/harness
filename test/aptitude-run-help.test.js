// 03A launch 1 (S15): the aptitude-run help line describes what the command does today. The production invoke bridge exists
// (createRunInvokeAdapter in src/global/intelligence/role-aptitude-invoke.js is the default of runIntelligenceCli), so the line must not
// say that the command "fails closed until a production invoke bridge exists".
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const kairoBin = join(packageRoot, "bin/kairo.js");

function helpAll() {
  return spawnSync(process.execPath, [kairoBin, "help", "--all"], {
    cwd: packageRoot, encoding: "utf8", env: { ...process.env, HARNESS_INK: "0", OPENROUTER_API_KEY: "", OLLAMA_HOST: "http://127.0.0.1:9" }
  });
}

const lineOf = (stdout, needle) => stdout.split("\n").find(line => line.includes(needle));

test("aptitude-run help no longer claims a missing production invoke bridge and names what the run does", () => {
  const result = helpAll();
  assert.equal(result.status, 0, result.stderr);
  const line = lineOf(result.stdout, "intelligence aptitude-run");
  assert.ok(line, "help --all prints an aptitude-run line");
  assert.doesNotMatch(line, /until a production invoke bridge exists/);
  // What the command does today: grants checked before discovery, exact plan binding, blockers refuse, the production invoke bridge runs
  // the planned calls on the subscription and the evidence is persisted; stage 2 needs the stage-1 snapshot.
  assert.match(line, /production invoke bridge/);
  assert.match(line, /subscription/);
  assert.match(line, /exact plan binding/);
  assert.match(line, /blocker/);
  assert.match(line, /persist/);
  assert.match(line, /snapshot/);
  // The flags that must repeat to recompute the same plan.
  for (const flag of ["--roles", "--read-only-roles", "--providers", "--absolute-timeout-ms", "--max-output-bytes"]) assert.ok(line.includes(flag), flag);
});

test("aptitude-run without authorization still refuses before any discovery (previous behavior kept)", () => {
  const result = spawnSync(process.execPath, [kairoBin, "intelligence", "aptitude-run", "--json"], {
    cwd: packageRoot, encoding: "utf8", env: { ...process.env, HARNESS_INK: "0" }
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /explicit operational authorization is required/);
  assert.equal(result.stdout, "");
});
