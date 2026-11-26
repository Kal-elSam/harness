import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { PROVIDER_ENV_MANIFEST } from "../src/global/runtime/provider-env-manifest.js";

// Structural guard of the correction batches (L8, L10): every source module that can start a Claude or Codex model launch is routed through
// the central billing gate (billing-policy.js, or effective-model.js, which calls it), and it CALLS the gate and acts on its refusal BEFORE
// the call that leads to the spawn, inside the launching function. An import alone, a gate call whose refusal is ignored, a gate call
// placed after the launch or a commented-out call fails. An independent scan of src finds every file that invokes the claude or codex
// binary; a file missing from the provider launch inventory (provider-env-manifest.js) fails too, so a new launch site cannot appear
// unclassified.

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const GOVERNED_PROVIDERS = new Set(["claude", "codex", "routed", "generic"]);
// Launch kinds that can run model inference. usage, models, version, auth-status and login-status read local or account state only.
const INFERENCE_KINDS = new Set(["exec", "review", "sandbox", "probe"]);

// One entry per module that decides a launch's model itself: the launching function, the gate call, the refusal that acts on its result,
// and every call in that function that leads to the spawn. The gate and its refusal must both come before the first launch call.
export const SITE_GATES = Object.freeze({
  "src/global/team/team-exec.js": { fn: /export async function runTeamExecCli\(/, gate: /\blaunchBillingGate\(\{\s*provider:\s*options\.provider/, refuse: /if \(billing\) throw /, launch: [/\bsuperviseChild\(/, /\badapter\.buildLaunch\(/] },
  "src/global/session/continue.js": { fn: /export function runContinue\(/, gate: /\beffectiveLaunchBilling\(/, refuse: /if \(billing\.gate\) \{[\s\S]{0,400}?return 1;/, launch: [/\blaunch\(command,/] },
  "src/global/intelligence/quick-ask.js": { fn: /export async function askProvider\(/, gate: /\beffectiveLaunchBilling\(/, refuse: /if \(billing\.gate\) return /, launch: [/\baskClaude\(/, /\baskCodex\(/] },
  "src/global/runtime/execution-adapters/claude.js": { fn: /export function buildClaudeLaunch\(/, gate: /\bclaudeLaunchBillingGate\(/, refuse: /if \(billing\) throw /, launch: [/\bprepareClaudeStrictLaunch\(/, /\bcommand: EXECUTABLE\b/] },
  "src/global/runtime/execution-adapters/codex.js": { fn: /function buildCodexLaunch\(/, gate: /\bcodexLaunchBilling\(/, refuse: /if \(billing\.gate\) throw /, launch: [/\bcommand: EXECUTABLE\b/] },
  "src/global/architect/architect-codex.js": { fn: /export async function runArchitectCodex\(/, gate: /\bcodexLaunchBilling\(/, refuse: /if \(billing\.gate\) throw /, launch: [/\brunProcess\(/] },
  "src/global/runtime/review/review-codex.js": { fn: /export async function runCodexReview\(/, gate: /\bcodexLaunchBilling\(/, refuse: /if \(billing\.gate\) throw /, launch: [/\brunProcess\(/] },
  "src/global/observability/claude-model-entitlement.js": { fn: /export async function probeClaudeModelEntitlement\(/, gate: /\bbillingGateFor\(/, refuse: /if \(billing\) \{\s*return /, launch: [/\bprobeAttempt\(/] },
  "src/global/intelligence/role-aptitude-runner.js": { fn: /export async function runOperationalProbe\(/, gate: /\blaunchBillingGate\(/, refuse: /if \(billing\) \{\s*return /, launch: [/\binvokeAdapter\(/] },
  "src/global/team/service.js": { fn: /async runBootstrapAnalysis\(/, gate: /\bbillingGateFor\(/, refuse: /if \(analystBilling\) throw /, launch: [/\brunLockedBootstrapAnalysis\(/] }
});

// A launch boundary or an intermediate whose model is decided, and gated, by another module (a SITE_GATES entry) before the launch reaches it.
const GATED_BY = Object.freeze({
  "src/global/runtime/provider-env.js": ["src/global/team/team-exec.js", "src/global/intelligence/quick-ask.js", "src/global/session/continue.js"],
  "src/global/team/exec-lifecycle.js": ["src/global/team/team-exec.js"],
  "src/global/runtime/run-supervisor.js": ["src/global/runtime/execution-adapters/claude.js", "src/global/runtime/execution-adapters/codex.js"],
  "src/global/runtime/run-manager.js": ["src/global/runtime/execution-adapters/claude.js", "src/global/runtime/execution-adapters/codex.js"],
  "src/global/intelligence/role-aptitude-invoke.js": ["src/global/intelligence/role-aptitude-runner.js"],
  "src/global/team/codex-sandbox.js": ["src/global/team/service.js"],
  "src/global/runtime/claude-write-containment.js": ["src/global/runtime/execution-adapters/claude.js"],
  "src/global/runtime/review/review-exec.js": ["src/global/runtime/review/review-codex.js"],
  // Manual scripts that launch through kairo run, whose supervisor builds the launch with the gated execution adapters.
  "scripts/effort-eval/outcome-tasks/run.mjs": ["src/global/runtime/execution-adapters/claude.js"],
  "scripts/runtime-mvp-smoke.sh": ["src/global/runtime/execution-adapters/codex.js"]
});

// Launch sites that never ask a Claude or Codex model anything.
const NO_MODEL_INFERENCE = Object.freeze({
  "src/global/runtime/codex-write-containment.js": "codex sandbox canary: runs a shell command inside the sandbox, no model turn",
  "src/global/team/codex-provider-evidence.js": "codex --version, codesign and app-server identity evidence, no model turn",
  "src/global/cli-probe.js": "provider CLIs with --version or --help only",
  "src/global/team/setup-bootstrap.js": "claude plugin marketplace add and install, no model turn",
  "src/global/intelligence/kairobench-runner.js": "benchmark commands chosen by the task in generic denylist mode; Kairo does not choose or launch a model here"
});

// Files of src the binary scan matches that start nothing themselves.
const NOT_A_LAUNCH = Object.freeze({
  "src/global/runtime/provider-env-manifest.js": "the launch inventory itself: provider names in its entries"
});

/** Source with comments removed (block and whole-line comments), so a commented-out gate never counts. */
const code = (text) => text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " ")).replace(/^[ \t]*\/\/.*$/gm, "");
const source = (file) => readFileSync(join(ROOT, file), "utf8");
const GATE_IMPORT = /["'][./]*(?:[\w-]+\/)*(?:billing-policy|effective-model)\.js["']/;

/** The text of the launching function: from its signature to the next function or method signature at the same or lower indentation. */
export function functionBody(text, signature) {
  const match = signature.exec(text);
  if (!match) return null;
  const lineStart = text.lastIndexOf("\n", match.index) + 1;
  const indent = /^[ \t]*/.exec(text.slice(lineStart))[0].length;
  const rest = text.slice(match.index + match[0].length);
  const next = new RegExp(`\\n[ \\t]{0,${indent}}(?:export\\s+)?(?:async\\s+)?(?:function\\b|[A-Za-z_$][\\w$]*\\s*\\([^)\\n]*\\)\\s*\\{)`).exec(rest);
  return text.slice(match.index, match.index + match[0].length + (next ? next.index : rest.length));
}

/** Why a SITE_GATES entry does not hold for this source text, or null when the gate is called and acted on before every launch call. */
export function gateOrderViolation(text, spec) {
  const body = functionBody(code(text), spec.fn);
  if (!body) return "launching function not found";
  const gate = spec.gate.exec(body);
  if (!gate) return "the gate is not called in the launching function";
  const refuse = spec.refuse.exec(body.slice(gate.index));
  if (!refuse) return "the gate's refusal is not acted on after the call";
  const refusedAt = gate.index + refuse.index;
  for (const launch of spec.launch) {
    const at = launch.exec(body);
    if (at && at.index < refusedAt) return `${launch} runs before the gate refuses`;
  }
  if (!spec.launch.some((launch) => launch.test(body))) return "no launch call found in the launching function";
  return null;
}

const kindsOf = (entry) => (Array.isArray(entry.kind) ? entry.kind : [entry.kind]);
const launchSites = PROVIDER_ENV_MANIFEST.filter((entry) => entry.category !== undefined && entry.policy === "provider-env"
  && GOVERNED_PROVIDERS.has(entry.provider) && kindsOf(entry).some((kind) => INFERENCE_KINDS.has(kind)));

test("every Claude or Codex model launch site calls the gate and acts on its refusal before the launch, or is decided by such a site", () => {
  assert.ok(launchSites.length >= 15, `the inventory lists ${launchSites.length} launch sites`);
  const problems = [];
  for (const { file } of launchSites) {
    if (Object.hasOwn(NO_MODEL_INFERENCE, file)) continue;
    const deciders = Object.hasOwn(SITE_GATES, file) ? [file] : GATED_BY[file];
    if (!deciders) { problems.push(`${file}: not classified`); continue; }
    for (const decider of deciders) {
      if (!SITE_GATES[decider]) { problems.push(`${file}: decider ${decider} has no gate specification`); continue; }
      const violation = gateOrderViolation(source(decider), SITE_GATES[decider]);
      if (violation) problems.push(`${decider}: ${violation}`);
    }
  }
  for (const [file, spec] of Object.entries(SITE_GATES)) {
    assert.match(source(file), GATE_IMPORT, `${file} imports the central gate`);
    const violation = gateOrderViolation(source(file), spec);
    if (violation) problems.push(`${file}: ${violation}`);
  }
  assert.deepEqual([...new Set(problems)], [], `launch sites not gated before their spawn: ${[...new Set(problems)].join("; ")}`);
});

test("the automatic team recovery reaches the analyst launch only through billing-gated analyst catalogs", () => {
  // recoverProjectTeam -> runLockedBootstrapAnalysis takes the human's pick only from preflight.analystCatalog (recoveryAnalystOptions keeps
  // available rows only); every catalog builder marks a billing-blocked row unavailable with withAnalystBillingGate.
  const service = code(source("src/global/team/service.js"));
  const builders = [...service.matchAll(/(withAnalystBillingGate\()?(?:computeBootstrapAnalystCatalog|buildManualAnalystCatalog)\(/g)];
  assert.ok(builders.length >= 2);
  assert.deepEqual(builders.filter((match) => !match[1]).map((match) => match[0]), [], "an analyst catalog built without the billing gate");
  assert.match(code(source("src/global/team/team-recovery.js")), /model\.available === true/);
});

test("the classification lists name only real launch sites of the inventory, each with a reason", () => {
  const files = new Set(launchSites.map((entry) => entry.file));
  for (const file of [...Object.keys(GATED_BY), ...Object.keys(NO_MODEL_INFERENCE)]) assert.ok(files.has(file), `${file} is not a launch site of the inventory`);
  for (const [file, reason] of Object.entries({ ...NO_MODEL_INFERENCE, ...NOT_A_LAUNCH })) assert.ok(reason.length > 20, file);
  const found = binaryInvokingFiles();
  for (const file of Object.keys(NOT_A_LAUNCH)) assert.ok(found.includes(file), `${file} is no longer matched by the scan: drop it from NOT_A_LAUNCH`);
});

// Independent of the inventory: any file of src that invokes the claude or codex binary in one of these shapes.
const BINARY = "(?:claude|codex)";
const INVOCATIONS = [
  new RegExp(`\\b(?:spawn|spawnSync|execFile|execFileSync|launch)\\s*\\(\\s*["'\`]${BINARY}["'\`]`),
  new RegExp(`\\bcommand:\\s*["'\`]${BINARY}["'\`]`),
  new RegExp(`\\bEXECUTABLE\\s*=\\s*["'\`]${BINARY}["'\`]`),
  new RegExp(`createProviderSpawn(?:Sync)?\\(\\s*\\{[^}]*provider:\\s*["'\`]${BINARY}["'\`]`),
  new RegExp(`\\bprovider:\\s*["'\`]${BINARY}["'\`]\\s*,\\s*kind:`),
  new RegExp(`\\(\\s*["'\`]${BINARY}["'\`]\\s*,\\s*\\[`)
];
// A table that maps a provider to its binary (kairo continue's LAUNCHABLE) counts only in a file that also creates a process.
const BINARY_TABLE = new RegExp(`\\b${BINARY}:\\s*\\[?\\s*["'\`]${BINARY}["'\`]`);
const CREATES_PROCESS = /\b(?:spawn|spawnSync|execFile|execFileSync|createProviderSpawn|createProviderSpawnSync)\s*\(/;
const invokesBinary = (text) => INVOCATIONS.some((pattern) => pattern.test(text)) || (BINARY_TABLE.test(text) && CREATES_PROCESS.test(text));

export function binaryInvokingFiles(root = ROOT) {
  const out = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (/\.(?:m?js|cjs)$/.test(entry.name) && invokesBinary(code(readFileSync(path, "utf8")))) out.push(relative(root, path).split("\\").join("/"));
    }
  };
  walk(join(root, "src"));
  return out.sort();
}

test("completeness: every src file that invokes the claude or codex binary is classified in the launch inventory", () => {
  const inventory = new Set(PROVIDER_ENV_MANIFEST.map((entry) => entry.file));
  const found = binaryInvokingFiles();
  for (const file of ["src/global/intelligence/quick-ask.js", "src/global/runtime/execution-adapters/claude.js", "src/global/runtime/execution-adapters/codex.js", "src/global/session/continue.js"]) {
    assert.ok(found.includes(file), `the scan finds the known launch site ${file}`);
  }
  const unclassified = found.filter((file) => !inventory.has(file) && !Object.hasOwn(NOT_A_LAUNCH, file));
  assert.deepEqual(unclassified, [], `files invoking claude or codex that the inventory does not list: ${unclassified.join(", ")}`);
});

test("the structural check cannot be evaded: no gate call, an ignored refusal, a late gate or a commented-out gate each fail", () => {
  const spec = SITE_GATES["src/global/intelligence/quick-ask.js"];
  const real = source("src/global/intelligence/quick-ask.js");
  assert.equal(gateOrderViolation(real, spec), null);
  const withoutCall = real.replace(/const billing = effectiveLaunchBilling\([^;]*\);/, "const billing = { gate: null, model };");
  assert.notEqual(withoutCall, real);
  assert.match(withoutCall, GATE_IMPORT, "the evade case keeps the import");
  assert.equal(gateOrderViolation(withoutCall, spec), "the gate is not called in the launching function");
  const ignored = real.replace(/if \(billing\.gate\) return [^;]*;/, "");
  assert.equal(gateOrderViolation(ignored, spec), "the gate's refusal is not acted on after the call");
  const commented = real.replace(/(\n[ \t]*)(const billing = effectiveLaunchBilling\()/, "$1// $2");
  assert.notEqual(gateOrderViolation(commented, spec), null);
  const late = real.replace(/(if \(provider === "claude"\) return askClaude\()/, 'if (provider === "claude") askClaude({ question, model, cwd, spawn, timeoutMs, env: sourceEnv, control });\n  $1')
    .replace(/(\n  if \(provider === "claude" \|\| provider === "codex"\) \{)/, '\n  if (provider === "claude") askClaude({ question, model, cwd, spawn, timeoutMs, env: sourceEnv, control });$1');
  assert.match(gateOrderViolation(late, spec) ?? "", /runs before the gate refuses/);
});
