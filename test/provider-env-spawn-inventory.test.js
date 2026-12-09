import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PROVIDER_ENV_MANIFEST } from "../src/global/runtime/provider-env-manifest.js";
import { PROVIDER_ENV_PROVIDERS, PROVIDER_ENV_KINDS } from "../src/global/runtime/provider-env.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const generator = await import("../scripts/gen-pi-portable-env.mjs").catch(() => null);
const PROVIDER_ENV_FILE = "src/global/runtime/provider-env.js";

// Directories scanned for spawn sites. Adding a root is a one-line change here. Test files and any "fixtures" directory are
// skipped; test helpers that start real providers are only noted (see NOTED_ROOTS).
const SCAN_ROOTS = ["src", "integrations", "scripts", "bin", "packages", "global-template", "repo-template"];
const NOTED_ROOTS = ["test"];
const SCAN_EXTENSIONS = /\.(?:js|mjs|cjs|ts|sh)$/;

// No provider launch may be pending adoption any more: every provider-real entry is adopted or a justified exception.
const ALLOWED_PENDING = new Set();
// A shipped template that cannot import src/ adopts the policy through a block generated from provider-env.js (see
// scripts/gen-pi-portable-env.mjs and test/provider-env-adoption-template.test.js).
const PORTABLE_BEGIN = "// BEGIN GENERATED provider-env portable policy";
const PORTABLE_END = "// END GENERATED provider-env portable policy";

const CATEGORIES = ["provider-real", "internal", "external-tool", "indirect-unknown"];
const ENV_REACH = ["adopted-boundary", "generic-policy", "no-provider"];
const PROVIDER_BINARIES = "claude|codex|cursor-agent|opencode|gemini|pi";

// A file spawns when it imports child_process or another process library, calls a repo spawn wrapper, uses a plugin or runtime
// process API, is a shell script, or uses a shell template tag.
const SPAWN_SIGNALS = [
  { name: "child_process", test: (source) => /(?:from\s+|require\(\s*)["']node:child_process["']|["']child_process["']/.test(source) },
  { name: "repo-wrapper", test: (source) => /\b(?:runBoundedProcess|superviseChild)\s*\(|function\s+(?:runBoundedProcess|superviseChild)\b/.test(source) },
  { name: "plugin-process-api", test: (source) => /\$\.process\.(?:run|spawn)\s*\(|\bBun\.spawn(?:Sync)?\s*\(/.test(source) },
  { name: "execa", test: (source) => /(?:from\s+|require\(\s*)["'](?:execa|node:execa)["']|\bexeca(?:Sync|Command|CommandSync|Node)?\s*\(/.test(source) },
  { name: "shelljs", test: (source) => /(?:from\s+|require\(\s*)["']shelljs["']/.test(source) },
  { name: "promisify-exec", test: (source) => /\bpromisify\(\s*(?:\w+\.)?(?:exec|execFile|spawn)\s*\)/.test(source) },
  { name: "process.binding", test: (source) => /\bprocess\.binding\s*\(\s*["'](?:spawn_sync|process_wrap)["']/.test(source) },
  { name: "bun-shell", test: (source) => /\bBun\.\$\s*[`(]|import\s*\{[^}]*\$[^}]*\}\s*from\s*["']bun["']/.test(source) },
  { name: "shell-template", test: (source) => /(?:^|[\s(=;,?])\$`[^`\n]|(?:from\s+|require\(\s*)["']zx["']/m.test(source) },
  { name: "shell-script", test: (source, file) => /\.sh$/.test(file) || /^#!\s*\S*\/(?:env\s+)?(?:ba|z|da|k)?sh\b/.test(source) }
];

// A direct provider invocation: a JS spawn call or shell-template whose command is a provider binary, or a shell command word.
const JS_PROVIDER_CALL = new RegExp(
  `\\b(?:spawn|spawnSync|execFile|execFileSync|execFileCb|execute|exec|execa|execaSync|execaCommand)\\w*\\(\\s*["'\`](?:${PROVIDER_BINARIES})(?=["'\`\\s])`
  + `|(?:^|[\\s(=;,?])\\$\`\\s*(?:${PROVIDER_BINARIES})\\s`, "m");
const SHELL_PROVIDER_CALL = new RegExp(
  `(?:^|[;&|(\`{]|\\$\\(|\\b(?:then|do|else)\\s)\\s*(?:(?:env|exec|command|sudo|time|nohup)\\s+)*(?:\\w+=\\S*\\s+)*(?:${PROVIDER_BINARIES})\\s+[-\\w$"'./]`, "m");
const isShellSource = (source, file) => /\.sh$/.test(file) || /^#!\s*\S*\/(?:env\s+)?(?:ba|z|da|k)?sh\b/.test(source);

export function spawnSignalNames(source, file) {
  return SPAWN_SIGNALS.filter((signal) => signal.test(source, file)).map((signal) => signal.name);
}
export function invokesProviderBinary(source, file) {
  return JS_PROVIDER_CALL.test(source) || (isShellSource(source, file) && SHELL_PROVIDER_CALL.test(source));
}

function walk(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "fixtures" || name.startsWith(".")) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, out);
    else if (SCAN_EXTENSIONS.test(name) && !/\.test\.|\.d\.ts$/.test(name)) out.push(path);
  }
  return out;
}
const rel = (path, base = ROOT) => relative(base, path).split("\\").join("/");
const read = (file, base = ROOT) => readFileSync(join(base, file), "utf8");

export function detectedSpawnFiles(roots = SCAN_ROOTS, base = ROOT) {
  return roots.flatMap((dir) => walk(join(base, dir))).map((path) => rel(path, base))
    .filter((file) => spawnSignalNames(read(file, base), file).length > 0).sort();
}

function importsOf(file) {
  const found = [];
  for (const match of read(file).matchAll(/(?:from\s+|import\(\s*)["'](\.{1,2}\/[^"']+)["']/g)) {
    const target = rel(resolve(ROOT, dirname(file), match[1]));
    if (existsSync(join(ROOT, target))) found.push(target);
  }
  return found;
}

function reaches(file, targetFile) {
  const seen = new Set([file]);
  const queue = [file];
  while (queue.length) {
    const current = queue.shift();
    if (current === targetFile) return true;
    for (const next of importsOf(current)) if (!seen.has(next)) { seen.add(next); queue.push(next); }
  }
  return false;
}
const reachesProviderEnv = (file) => reaches(file, PROVIDER_ENV_FILE);

// Shape rules of one manifest entry. Pure, so the rules themselves are tested with synthetic entries below.
export function entryProblems(entry, { providers, kinds }) {
  const problems = [];
  const text = (value) => typeof value === "string" && value.trim() !== "";
  if (!text(entry.file)) return ["file is required"];
  if (!CATEGORIES.includes(entry.category)) return [`category must be one of ${CATEGORIES.join(", ")}`];
  if (!text(entry.reason)) problems.push("reason is required");
  if (entry.category === "internal" || entry.category === "external-tool") {
    if (entry.policy !== "not-a-provider") problems.push(`${entry.category} needs policy not-a-provider`);
    if (entry.provider !== "none") problems.push(`${entry.category} needs provider none`);
    return problems;
  }
  if (entry.policy === "provider-env") {
    if (!providers.has(entry.provider)) problems.push(`unknown provider ${entry.provider}`);
    for (const kind of [].concat(entry.kind)) if (!kinds.has(kind)) problems.push(`unknown kind ${kind}`);
  }
  if (entry.adoption !== undefined) {
    if (entry.adoption !== "portable-generated") problems.push(`adoption must be portable-generated, got ${entry.adoption}`);
    else if (entry.category !== "provider-real" || entry.status !== "adopted") problems.push("portable-generated adoption needs category provider-real and status adopted");
  }
  if (entry.category === "provider-real") {
    if (entry.policy !== "provider-env") problems.push("provider-real needs policy provider-env");
    if (!["adopted", "pending-adoption", "exception"].includes(entry.status)) problems.push(`provider-real status must be adopted, pending-adoption or exception, got ${entry.status}`);
    if (entry.status === "pending-adoption" && !text(entry.owner)) problems.push("pending-adoption needs an owner step");
    if (entry.status === "exception" && !(text(entry.exception?.reason) && text(entry.exception?.contract))) problems.push("an exception needs a reason and the contract that justifies it");
    return problems;
  }
  // indirect-unknown: the command or script is chosen at run time, so how far the environment policy reaches must be recorded.
  const reach = entry.envReach;
  if (!reach || typeof reach !== "object") return [...problems, "indirect-unknown needs envReach"];
  if (!ENV_REACH.includes(reach.reaches)) problems.push(`envReach.reaches must be one of ${ENV_REACH.join(", ")}`);
  if (!text(reach.note)) problems.push("envReach.note must say where the environment stops");
  if (reach.reaches === "adopted-boundary") {
    if (!Array.isArray(reach.via) || reach.via.length === 0) problems.push("adopted-boundary needs envReach.via (the adopted files that launch the provider)");
    if (entry.policy !== "provider-env" || entry.status !== "delegated") problems.push("adopted-boundary needs policy provider-env and status delegated");
  } else if (reach.reaches === "generic-policy") {
    if (entry.policy !== "provider-env" || entry.status !== "adopted") problems.push("generic-policy needs policy provider-env and status adopted (the file applies the policy itself)");
  } else if (reach.reaches === "no-provider") {
    if (entry.policy !== "not-a-provider" || entry.provider !== "none") problems.push("no-provider needs policy not-a-provider and provider none");
  }
  return problems;
}

const entries = PROVIDER_ENV_MANIFEST;
const byFile = new Map(entries.map((entry) => [entry.file, entry]));

test("the router plugin test script is an adopted claude/version entry that imports the launch boundary itself", () => {
  const entry = byFile.get("scripts/run-router-plugin-test.mjs");
  assert.ok(entry, "scripts/run-router-plugin-test.mjs is missing from the manifest");
  assert.equal(entry.category, "provider-real");
  assert.equal(entry.status, "adopted");
  assert.equal(entry.provider, "claude");
  assert.equal(entry.kind, "version");
  assert.ok(importsDirectly(entry.file) && /\bcreateProviderSpawn\s*\(/.test(read(entry.file)));
  const code = read(entry.file).replace(/^\s*\/\/.*$/gm, "");
  assert.equal(code.match(/process\.env\b/g).length, 1, "the only process.env is the default source the policy rebuilds from");
  assert.match(code, /sourceEnv\s*=\s*process\.env/);
});
const pendingEntries = entries.filter((entry) => entry.status === "pending-adoption");
const shapeContext = { providers: new Set([...PROVIDER_ENV_PROVIDERS, "routed"]), kinds: new Set(PROVIDER_ENV_KINDS) };

test("manifest has one entry per file and every entry is well formed", () => {
  assert.equal(byFile.size, entries.length, "duplicate manifest file");
  for (const entry of entries) {
    assert.ok(existsSync(join(ROOT, entry.file)), `${entry.file} listed in the manifest does not exist`);
    assert.deepEqual(entryProblems(entry, shapeContext), [], entry.file);
    if (entry.policy === "not-a-provider") {
      assert.ok(!invokesProviderBinary(read(entry.file), entry.file), `${entry.file} is marked ${entry.category} but invokes a provider binary`);
    }
  }
});

test("every file with a spawn site is in the manifest with a category (the inventory is exhaustive)", () => {
  const detected = detectedSpawnFiles();
  assert.ok(detected.length >= 40, `scan looks broken: ${detected.length} files`);
  const missing = detected.filter((file) => !byFile.has(file));
  assert.deepEqual(missing, [], `spawn sites missing from src/global/runtime/provider-env-manifest.js (add each with a category): ${missing.join(", ")}`);
  const uncategorised = detected.filter((file) => !CATEGORIES.includes(byFile.get(file)?.category));
  assert.deepEqual(uncategorised, [], `spawn sites without a category: ${uncategorised.join(", ")}`);
  const stale = entries.filter((entry) => !detected.includes(entry.file) && !entry.launchEnv).map((entry) => entry.file);
  assert.deepEqual(stale, [], `manifest entries without a spawn site (mark launchEnv or remove): ${stale.join(", ")}`);
});

test("a file that invokes a provider binary directly is provider-real or an explained indirect route", () => {
  const offenders = detectedSpawnFiles().filter((file) => invokesProviderBinary(read(file), file))
    .filter((file) => !["provider-real", "indirect-unknown"].includes(byFile.get(file)?.category));
  assert.deepEqual(offenders, []);
});

test("every provider-real entry is adopted, an exception with its contract, or explicitly pending with an owner", () => {
  for (const entry of entries.filter((item) => item.category === "provider-real")) {
    if (entry.status === "adopted") continue;
    if (entry.status === "exception") assert.ok(entry.exception.reason && entry.exception.contract, entry.file);
    else assert.equal(entry.status, "pending-adoption", `${entry.file} is provider-real without protection or exception`);
  }
});

test("every indirect-unknown entry records how far the environment reaches, and the claimed boundary is real", () => {
  for (const entry of entries.filter((item) => item.category === "indirect-unknown")) {
    assert.ok(entry.envReach, `${entry.file} lacks envReach`);
    if (entry.envReach.reaches !== "adopted-boundary") continue;
    for (const via of entry.envReach.via) {
      const boundary = byFile.get(via);
      assert.ok(boundary, `${entry.file} envReach.via ${via} is not in the manifest`);
      assert.equal(boundary.status, "adopted", `${via} (provider boundary of ${entry.file}) must be adopted`);
      if (/\.(?:js|mjs|cjs|ts)$/.test(entry.file)) assert.ok(reaches(entry.file, via), `${entry.file} does not import ${via}, so the claimed boundary is not on its path`);
      else {
        const cli = entry.envReach.entry ?? "bin/kairo.js";
        assert.ok(read(entry.file).includes(cli), `${entry.file} does not call the CLI entry ${cli} named in envReach`);
        assert.ok(reaches(cli, via), `${cli} does not import ${via}, so the claimed boundary is not on its path`);
      }
    }
  }
});

const isPortable = (entry) => entry.adoption === "portable-generated";

test("an adopted entry reaches provider-env.js through its imports (a portable-generated template is checked by its own rules)", () => {
  for (const entry of entries.filter((item) => item.status === "adopted" && !isPortable(item))) {
    assert.ok(reachesProviderEnv(entry.file), `${entry.file} is marked adopted but does not import provider-env.js`);
  }
});

test("pending adoption entries are printed so the remaining work is visible", () => {
  const lines = pendingEntries.map((entry) => `  ${entry.provider}/${[].concat(entry.kind).join("+")}: ${entry.file} (owner: ${entry.owner})`);
  const counts = new Map();
  for (const entry of entries) counts.set(`${entry.category}/${entry.status}`, (counts.get(`${entry.category}/${entry.status}`) ?? 0) + 1);
  console.log(`provider-env inventory: ${detectedSpawnFiles().length} spawn files, ${entries.length} manifest entries, ${pendingEntries.length} pending adoption`
    + `\n  by category/status: ${[...counts.entries()].sort().map(([key, count]) => `${key}=${count}`).join(" ")}${lines.length ? `\n${lines.join("\n")}` : ""}`);
});

test("no call site is pending adoption: zero provider-real entries are unprotected or without a justified exception", () => {
  assert.deepEqual(pendingEntries.map((entry) => entry.file).filter((file) => !ALLOWED_PENDING.has(file)), []);
  assert.equal(ALLOWED_PENDING.size, 0, "the pending allow-list is closed");
  assert.equal(pendingEntries.length, 0);
  const providerReal = entries.filter((entry) => entry.category === "provider-real");
  assert.ok(providerReal.length >= 20, `only ${providerReal.length} provider-real entries`);
  const unprotected = providerReal.filter((entry) => entry.status !== "adopted" && !(entry.status === "exception" && entry.exception?.reason && entry.exception?.contract));
  assert.deepEqual(unprotected.map((entry) => entry.file), []);
});

test("a portable-generated entry carries the generated block, imports only node: builtins and matches a fresh regeneration", () => {
  const portable = entries.filter(isPortable);
  assert.ok(portable.some((entry) => entry.file === "global-template/components/orchestrator/extensions/pi/kairo-minion.js"), "the Pi template is adopted through the portable policy");
  for (const entry of portable) {
    const source = read(entry.file);
    assert.equal(source.split(PORTABLE_BEGIN).length - 1, 1, `${entry.file}: exactly one BEGIN marker`);
    assert.equal(source.split(PORTABLE_END).length - 1, 1, `${entry.file}: exactly one END marker`);
    assert.ok(source.indexOf(PORTABLE_BEGIN) < source.indexOf(PORTABLE_END), `${entry.file}: markers out of order`);
    const specifiers = [...source.matchAll(/(?:\bfrom\s*|\bimport\(\s*|^\s*import\s*)["']([^"']+)["']/gm)].map((match) => match[1]);
    for (const specifier of specifiers) assert.match(specifier, /^node:/, `${entry.file} imports ${specifier}`);
    assert.ok(generator, "scripts/gen-pi-portable-env.mjs is missing");
    assert.equal(generator.replacePortableBlock(source), source, `${entry.file}: the generated block drifted; run node scripts/gen-pi-portable-env.mjs`);
    assert.match(source, /\bbuildPortableMinionEnv\s*\(/);
    assert.match(source, /\bassertPortableMinionEnv\s*\(/);
    assert.equal(entry.via, undefined, "a portable template names no boundary file");
  }
});

// Reaching provider-env.js transitively is not enough (almost everything reaches it through some import). An adopted entry must
// import it itself and use a launch-boundary or environment-policy function, or name in `via` the adopted file that is its boundary.
const POLICY_CALL = /\b(?:createProviderSpawn(?:Sync)?|spawnProvider(?:Sync)?|buildProviderEnv|assertProviderEnv)\s*\(/;
const importsDirectly = (file) => /from\s+["'][^"']*provider-env\.js["']/.test(read(file));
const usesPolicy = (file) => importsDirectly(file) && POLICY_CALL.test(read(file));

test("every adopted entry imports provider-env.js itself and calls the policy, or names the adopted boundary file that does", () => {
  const adopted = entries.filter((entry) => entry.status === "adopted" && entry.file !== PROVIDER_ENV_FILE && !isPortable(entry));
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

// Notes, not gates: places outside the scanned roots that can start a provider. They print so the owner sees them; package.json
// scripts are a gate because a new one that runs a provider CLI needs a classification decision.
// No package.json script may run a provider CLI directly any more: test:router-plugin used to (with the caller's whole environment)
// and now runs scripts/run-router-plugin-test.mjs, an adopted provider-real manifest entry that launches claude through
// createProviderSpawn. The noted exception is gone; a script that runs a provider CLI again needs a decision recorded here.
const PACKAGE_SCRIPT_PROVIDER_NOTES = {};
test("package.json scripts run a provider CLI only when noted with a reason (none is noted: test:router-plugin is adopted)", () => {
  const scripts = JSON.parse(read("package.json")).scripts ?? {};
  const providerScripts = Object.entries(scripts).filter(([, command]) => invokesProviderBinary(`#!/bin/sh\n${command}`, "script.sh")).map(([name]) => name);
  assert.deepEqual(providerScripts.filter((name) => !PACKAGE_SCRIPT_PROVIDER_NOTES[name]), [], "a package.json script runs a provider CLI: classify it, note it here with a reason, or route it through kairo");
  assert.deepEqual(Object.keys(PACKAGE_SCRIPT_PROVIDER_NOTES).filter((name) => !providerScripts.includes(name)), [], "stale package.json provider note");
  if (providerScripts.length) console.log(`provider-env inventory notes: package.json scripts running a provider CLI: ${providerScripts.join(", ")}`);
});

test("test helpers that start real providers are noted", () => {
  const noted = NOTED_ROOTS.flatMap((dir) => readdirSync(join(ROOT, dir)).filter((name) => /\.(?:js|mjs|cjs)$/.test(name)).map((name) => `${dir}/${name}`))
    .filter((file) => file !== "test/provider-env-spawn-inventory.test.js").filter((file) => /\b(?:spawn|spawnSync|execFile|execFileSync)\(\s*["'](?:claude|codex|cursor-agent|opencode|gemini|pi)["']/.test(read(file)));
  console.log(`provider-env inventory notes: ${noted.length} test files spawn a real provider binary (probe or --help, not gated): ${noted.join(", ")}`);
});

// --- The scanner and the entry rules are themselves tested with synthetic input. ---
const SAMPLES = {
  "execa.mjs": 'import { execa } from "execa";\nawait execa("git", ["status"]);\n',
  "shelljs.cjs": 'const shell = require("shelljs");\nshell.exec("ls");\n',
  "promisify.js": 'import util from "node:util";\nconst run = util.promisify(exec);\nawait run("ls");\n',
  "binding.js": 'const wrap = process.binding("spawn_sync");\n',
  "bun-shell.ts": "await Bun.$`ls -la`;\n",
  "zx.mjs": "await $`ls -la`;\n",
  "wrapper.sh": '#!/bin/sh\nexec claude -p "$@"\n',
  "plain.sh": "#!/usr/bin/env bash\nls -la\n"
};

test("the scanner detects every spawn pattern and ignores sources that do not spawn", () => {
  const base = mkdtempSync(join(tmpdir(), "kairo-spawn-scan-"));
  try {
    mkdirSync(join(base, "samples", "fixtures"), { recursive: true });
    for (const [name, source] of Object.entries(SAMPLES)) writeFileSync(join(base, "samples", name), source);
    writeFileSync(join(base, "samples", "benign.mjs"), "export const total = (a, b) => `${a + b}`;\nconst cost = `5$`;\nexport default total;\n");
    writeFileSync(join(base, "samples", "fixtures", "skipped.sh"), "#!/bin/sh\nclaude -p hi\n");
    assert.deepEqual(detectedSpawnFiles(["samples"], base), Object.keys(SAMPLES).map((name) => `samples/${name}`).sort());
    assert.deepEqual(detectedSpawnFiles(["missing-root"], base), []);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("each spawn pattern is detected by its own signal", () => {
  const expected = { "execa.mjs": "execa", "shelljs.cjs": "shelljs", "promisify.js": "promisify-exec", "binding.js": "process.binding", "bun-shell.ts": "bun-shell", "zx.mjs": "shell-template", "wrapper.sh": "shell-script" };
  for (const [file, signal] of Object.entries(expected)) assert.ok(spawnSignalNames(SAMPLES[file], file).includes(signal), `${file} should trigger ${signal}`);
  assert.deepEqual(spawnSignalNames("export const a = 1;\n", "a.js"), []);
});

test("direct provider invocations are recognised in JS, shell templates and shell wrappers, and not in arguments", () => {
  const positives = [
    ["a.js", 'spawn("claude", ["-p"]);'], ["a.js", 'execFileSync("codex", ["exec"]);'], ["a.js", "execSync(`cursor-agent -p hi`);"],
    ["a.mjs", 'await execa("opencode", ["run"]);'], ["a.mjs", "await $`gemini -p hi`;"],
    ["a.sh", '#!/bin/sh\nexec pi -p "$@"\n'], ["a.sh", "#!/bin/bash\nOUT=$(codex exec hi)\n"], ["a.sh", "#!/bin/bash\nif true; then claude --version; fi\n"],
    ["a.sh", "#!/bin/bash\nenv FOO=1 opencode run x\n"], ["a.sh", "#!/bin/bash\nprintf x | claude -p\n"]
  ];
  for (const [file, source] of positives) assert.ok(invokesProviderBinary(source, file), `${file}: ${source}`);
  const negatives = [
    ["a.js", 'spawn("git", ["status"]);'], ["a.sh", '#!/bin/bash\nnode bin/kairo.js run --agent codex --task "x"\n'],
    ["a.sh", "#!/bin/bash\necho codex is installed\n"], ["a.sh", '#!/bin/bash\nnode -e "const x = [\'claude\', \'codex\']"\n']
  ];
  for (const [file, source] of negatives) assert.ok(!invokesProviderBinary(source, file), `${file}: ${source}`);
});

test("the entry rules reject an unclassified, unprotected or unexplained entry", () => {
  const base = { file: "x.js", reason: "r" };
  const real = { ...base, category: "provider-real", provider: "codex", kind: "exec", policy: "provider-env" };
  const problems = (entry) => entryProblems(entry, shapeContext);
  assert.match(problems({ ...base, provider: "none", policy: "not-a-provider" })[0], /category must be one of/);
  assert.match(problems({ ...real, status: "n/a" }).join(), /provider-real status must be/);
  assert.match(problems({ ...real, status: "pending-adoption" }).join(), /needs an owner step/);
  assert.match(problems({ ...real, status: "exception", exception: { reason: "r" } }).join(), /reason and the contract/);
  assert.deepEqual(problems({ ...real, status: "exception", exception: { reason: "r", contract: "c" } }), []);
  assert.deepEqual(problems({ ...real, status: "pending-adoption", owner: "step" }), []);
  const indirect = { ...base, category: "indirect-unknown", provider: "generic", kind: "exec", policy: "provider-env", status: "delegated" };
  assert.match(problems(indirect).join(), /needs envReach/);
  assert.match(problems({ ...indirect, envReach: { reaches: "unprotected", note: "n" } }).join(), /envReach.reaches must be one of/);
  assert.match(problems({ ...indirect, envReach: { reaches: "adopted-boundary", note: "n" } }).join(), /needs envReach.via/);
  assert.deepEqual(problems({ ...indirect, envReach: { reaches: "adopted-boundary", via: ["a.js"], note: "n" } }), []);
  assert.match(problems({ ...base, category: "external-tool", provider: "codex", policy: "provider-env" }).join(), /needs policy not-a-provider/);
  assert.deepEqual(problems({ ...real, status: "adopted", adoption: "portable-generated" }), []);
  assert.match(problems({ ...real, status: "adopted", adoption: "copy-paste" }).join(), /adoption must be portable-generated/);
  assert.match(problems({ ...real, status: "pending-adoption", owner: "step", adoption: "portable-generated" }).join(), /portable-generated adoption needs/);
});
