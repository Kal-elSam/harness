import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PROVIDER_ENV_MANIFEST } from "../src/global/runtime/provider-env-manifest.js";
import { PROVIDER_ENV_PROVIDERS, PROVIDER_ENV_KINDS } from "../src/global/runtime/provider-env.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PROVIDER_ENV_FILE = "src/global/runtime/provider-env.js";
const SCAN_DIRS = ["src", "integrations"];

// A file spawns when it imports child_process, calls a repo spawn wrapper, or uses a plugin process API.
const SPAWN_SIGNALS = [
  /(?:from\s+|require\(\s*)["']node:child_process["']|["']child_process["']/,
  /\b(?:runBoundedProcess|superviseChild)\s*\(|function\s+(?:runBoundedProcess|superviseChild)\b/,
  /\$\.process\.(?:run|spawn)\s*\(|\bBun\.spawn(?:Sync)?\s*\(/
];
const PROVIDER_BINARY_CALL = /\b(?:spawn|spawnSync|execFile|execFileSync|execFileCb|execute|exec)\w*\(\s*["'](?:claude|codex|cursor-agent|opencode|gemini|pi)["']/;

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, out);
    else if (/\.(?:js|mjs|cjs|ts)$/.test(name) && !/\.test\.|\.d\.ts$/.test(name)) out.push(path);
  }
  return out;
}
const rel = (path) => relative(ROOT, path).split("\\").join("/");
const read = (file) => readFileSync(join(ROOT, file), "utf8");

function detectedSpawnFiles() {
  return SCAN_DIRS.flatMap((dir) => walk(join(ROOT, dir))).map(rel)
    .filter((file) => SPAWN_SIGNALS.some((signal) => signal.test(read(file)))).sort();
}

function importsOf(file) {
  const found = [];
  for (const match of read(file).matchAll(/(?:from\s+|import\(\s*)["'](\.{1,2}\/[^"']+)["']/g)) {
    const target = rel(resolve(ROOT, dirname(file), match[1]));
    if (existsSync(join(ROOT, target))) found.push(target);
  }
  return found;
}

function reachesProviderEnv(file) {
  const seen = new Set([file]);
  const queue = [file];
  while (queue.length) {
    const current = queue.shift();
    if (current === PROVIDER_ENV_FILE) return true;
    for (const next of importsOf(current)) if (!seen.has(next)) { seen.add(next); queue.push(next); }
  }
  return false;
}

const entries = PROVIDER_ENV_MANIFEST;
const byFile = new Map(entries.map((entry) => [entry.file, entry]));
const pendingEntries = entries.filter((entry) => entry.status === "pending-adoption");

test("manifest has one entry per file and every entry is well formed", () => {
  assert.equal(byFile.size, entries.length, "duplicate manifest file");
  const kinds = new Set(PROVIDER_ENV_KINDS);
  const providers = new Set([...PROVIDER_ENV_PROVIDERS, "routed"]);
  for (const entry of entries) {
    assert.ok(existsSync(join(ROOT, entry.file)), `${entry.file} listed in the manifest does not exist`);
    assert.ok(typeof entry.reason === "string" && entry.reason.trim(), `${entry.file} needs a reason`);
    if (entry.policy === "not-a-provider") {
      assert.equal(entry.provider, "none", entry.file);
      assert.ok(!PROVIDER_BINARY_CALL.test(read(entry.file)), `${entry.file} is marked not-a-provider but spawns a provider binary`);
    } else {
      assert.equal(entry.policy, "provider-env", entry.file);
      assert.ok(providers.has(entry.provider), `${entry.file} provider ${entry.provider}`);
      for (const kind of [].concat(entry.kind)) assert.ok(kinds.has(kind), `${entry.file} kind ${kind}`);
      assert.ok(["adopted", "pending-adoption"].includes(entry.status), `${entry.file} status`);
    }
  }
});

test("every file with a spawn site is in the manifest (the inventory is exhaustive)", () => {
  const detected = detectedSpawnFiles();
  assert.ok(detected.length >= 40, `scan looks broken: ${detected.length} files`);
  const missing = detected.filter((file) => !byFile.has(file));
  assert.deepEqual(missing, [], `spawn sites missing from src/global/runtime/provider-env-manifest.js: ${missing.join(", ")}`);
  const stale = entries.filter((entry) => !detected.includes(entry.file) && !entry.launchEnv).map((entry) => entry.file);
  assert.deepEqual(stale, [], `manifest entries without a spawn site (mark launchEnv or remove): ${stale.join(", ")}`);
});

test("an adopted entry reaches provider-env.js through its imports", () => {
  for (const entry of entries.filter((item) => item.status === "adopted")) {
    assert.ok(reachesProviderEnv(entry.file), `${entry.file} is marked adopted but does not import provider-env.js`);
  }
});

test("pending adoption entries are printed so the remaining work is visible", () => {
  const grouped = new Map();
  for (const entry of pendingEntries) {
    const key = `${entry.provider}/${[].concat(entry.kind).join("+")}`;
    grouped.set(key, [...(grouped.get(key) ?? []), entry.file]);
  }
  const lines = [...grouped.entries()].sort().map(([key, files]) => `  ${key}: ${files.length}`);
  console.log(`provider-env inventory: ${detectedSpawnFiles().length} spawn files, ${entries.length} manifest entries, ${pendingEntries.length} pending adoption\n${lines.join("\n")}`);
});

test("no call site is pending adoption", () => {
  assert.deepEqual(pendingEntries.map((entry) => entry.file), []);
});

// Reaching provider-env.js transitively is not enough (almost everything reaches it through some import). An adopted entry must
// import it itself and use a launch-boundary or environment-policy function, or name in `via` the adopted file that is its boundary.
const POLICY_CALL = /\b(?:createProviderSpawn(?:Sync)?|spawnProvider(?:Sync)?|buildProviderEnv|assertProviderEnv)\s*\(/;
const importsDirectly = (file) => /from\s+["'][^"']*provider-env\.js["']/.test(read(file));
const usesPolicy = (file) => importsDirectly(file) && POLICY_CALL.test(read(file));

test("every adopted entry imports provider-env.js itself and calls the policy, or names the adopted boundary file that does", () => {
  const adopted = entries.filter((entry) => entry.status === "adopted" && entry.file !== PROVIDER_ENV_FILE);
  assert.ok(adopted.length >= 35, `only ${adopted.length} adopted entries`);
  for (const entry of adopted) {
    if (entry.via === undefined) {
      assert.ok(usesPolicy(entry.file), `${entry.file} is adopted but does not import provider-env.js and call the policy itself; name its boundary in via`);
      continue;
    }
    const boundary = byFile.get(entry.via);
    assert.ok(boundary, `${entry.file} via ${entry.via} is not in the manifest`);
    assert.equal(boundary.status, "adopted", `${entry.via} (boundary of ${entry.file}) must be adopted`);
    assert.ok(boundary.via === undefined && usesPolicy(entry.via), `${entry.via} (boundary of ${entry.file}) must itself import provider-env.js and call the policy`);
    assert.ok(importsOf(entry.file).includes(entry.via) || read(entry.file).includes(entry.via.split("/").at(-1)), `${entry.file} does not use its boundary ${entry.via}`);
  }
});

test("adopted spawn sites keep no private environment or billing list", () => {
  const privateList = /const\s+\w*(?:SAFE_ENV_KEYS|CLI_ENV_KEYS|SECRET_ENV_KEYS)\w*\s*=\s*(?:Object\.freeze\()?\[/;
  const offenders = entries.filter((entry) => entry.status === "adopted" && entry.policy === "provider-env" && entry.file !== PROVIDER_ENV_FILE
    && privateList.test(read(entry.file))).map((entry) => entry.file);
  assert.deepEqual(offenders, []);
});
