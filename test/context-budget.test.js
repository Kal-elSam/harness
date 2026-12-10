import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { buildAdapterContext } from "../src/global/adapter-context.js";
import claudeAdapter from "../src/global/adapters/claude.js";
import { loadComponentCatalog } from "../src/global/load-component-catalog.js";
import { buildManagedBody } from "../src/global/managed-body.js";
import { INSTALLED_WRAPPER_COMMANDS, WRAPPER_COMMANDS, cliWords, renderWrapperAgent } from "../src/global/hosts/claude-code.js";
import { CLAUDE_MD_END, CLAUDE_MD_START, KIT_AGENTS, renderClaudeMdSection, renderKitAgent } from "../src/global/hosts/claude-kit.js";
import { filterCodegraphContext } from "../src/global/team/claude-hooks.js";
import { asks } from "../src/global/team/onboarding.js";

// Kairo's own static context footprint, per component. See docs/context-budget.md.
// KAIRO_CONTEXT_BUDGET_FIXTURE lets a scratch copy of the budget file stand in for the real one.
const fixturePath = process.env.KAIRO_CONTEXT_BUDGET_FIXTURE ?? new URL("./fixtures/context-budget.json", import.meta.url);
const budget = JSON.parse(readFileSync(fixturePath, "utf8"));

const measure = (text) => ({ bytes: Buffer.byteLength(text, "utf8"), chars: text.length });

// A fixed fake home keeps the contract paths in the block deterministic.
function renderManagedBody() {
  const context = buildAdapterContext({ homeDir: "/home/budget", packageName: "@kal-elsam/kairo-runtime", components: loadComponentCatalog() });
  return buildManagedBody(context, { id: claudeAdapter.id, assets: claudeAdapter.assets });
}

// Every wrapper a sync installs is measured: the provider CLI wrappers and, since L2 U4, the contained Claude transport.
const providers = Object.keys(INSTALLED_WRAPPER_COMMANDS);
const descriptionOf = (content) => content.split("\n").find((line) => line.startsWith("description: ")).slice("description: ".length);

// The CodeGraph addition is the stdout of `kairo team prompt-context`, which is filterCodegraphContext's output.
// Fixed input: a 300-character title and five symbol lines that the filter cuts to 220 characters each (close to its cap).
function codegraphAddition() {
  const item = (n) => `- \`symbol${n}\` (src/module${n}/${"x".repeat(250)}.js:${n}) - ${"y".repeat(100)}`;
  const raw = [`**Exploration: ${"t".repeat(300)}**`, "**Blast radius (symbols affected):**", ...[1, 2, 3, 4, 5, 6].map(item), "**Source**"].join("\n");
  return filterCodegraphContext(raw);
}

function renderedComponents() {
  const components = {
    "managed-block": renderManagedBody(),
    "claude-md-block": renderClaudeMdSection(cliWords(budget.components["claude-md-block"].command))
  };
  for (const provider of providers) {
    const { content } = renderWrapperAgent(provider);
    components[`agent-description:kairo-${provider}`] = descriptionOf(content);
    components[`agent-file:kairo-${provider}`] = content;
  }
  for (const { name } of KIT_AGENTS) {
    const { content } = renderKitAgent(name);
    components[`kit-agent-description:${name}`] = descriptionOf(content);
    components[`kit-agent-file:${name}`] = content;
  }
  for (const [state, ask] of Object.entries(asks)) components[`router-onboarding-ask:${state}`] = ask;
  components["router-codegraph-addition"] = codegraphAddition();
  return components;
}

// Router pieces measured by the plugin test (hooks/context-budget.test.ts); they live in the same budget file.
const PLUGIN_ROUTER_COMPONENTS = ["router-plan-table", "router-plan-table-blocked", "router-plan-sentence", "router-plan-reminder", "router-pacing-line", "router-pacing-line-degraded", "router-pending-verdict", "router-stale-load-warning"];

// Every entry, router ones included, must stay at its baseline unless a dated increase record explains each step.
function checkBudgetRecord(id, entry) {
  const { baselineBytes, budgetBytes, increases = [] } = entry;
  assert.ok(typeof entry.input === "string" && entry.input.trim(), `${id}: input (what was measured) is required`);
  assert.ok(Number.isInteger(baselineBytes) && baselineBytes > 0, `${id}: baselineBytes must be a positive integer`);
  assert.ok(Number.isInteger(budgetBytes), `${id}: budgetBytes must be an integer`);
  assert.ok(budgetBytes >= baselineBytes, `${id}: budget ${budgetBytes} is below the baseline ${baselineBytes}`);
  assert.ok(Array.isArray(increases), `${id}: increases must be a list`);
  if (!increases.length) {
    assert.equal(budgetBytes, baselineBytes, `${id}: budget ${budgetBytes} is above the baseline ${baselineBytes} with no increase record`);
    return;
  }
  let at = baselineBytes;
  for (const [index, step] of increases.entries()) {
    assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(step?.date ?? "") && !Number.isNaN(Date.parse(step.date)), `${id}: increase ${index + 1} needs a YYYY-MM-DD date`);
    assert.ok(typeof step.reason === "string" && step.reason.trim(), `${id}: increase ${index + 1} needs a reason`);
    assert.ok(Number.isInteger(step.fromBytes) && Number.isInteger(step.toBytes) && step.toBytes > step.fromBytes, `${id}: increase ${index + 1} needs fromBytes below toBytes`);
    assert.equal(step.fromBytes, at, `${id}: increase ${index + 1} starts at ${step.fromBytes}, expected ${at}`);
    at = step.toBytes;
  }
  assert.equal(at, budgetBytes, `${id}: the last increase ends at ${at}, but budgetBytes is ${budgetBytes}`);
}

test("every measured component stays within its budget and every budget entry carries its increase record", () => {
  const rendered = renderedComponents();
  assert.deepEqual(Object.keys(budget.components).sort(), [...Object.keys(rendered), ...PLUGIN_ROUTER_COMPONENTS].sort(), "budget file must list exactly the measured components");
  for (const [id, entry] of Object.entries(budget.components)) checkBudgetRecord(id, entry);
  for (const [id, text] of Object.entries(rendered)) {
    const { bytes, chars } = measure(text);
    assert.ok(bytes <= budget.components[id].budgetBytes, `${id}: ${bytes} bytes (${chars} chars) exceeds budget ${budget.components[id].budgetBytes}; raise it in test/fixtures/context-budget.json with an increase record`);
  }
  // The plugin test cannot read the fixture, so its embedded router budgets must equal the fixture's.
  const pluginTest = readFileSync(new URL("../integrations/claude-code/kairo-router/hooks/context-budget.test.ts", import.meta.url), "utf8");
  const embedded = JSON.parse(pluginTest.match(/const ROUTER_BUDGET_BYTES[^=]*= (\{.*\})$/m)[1]);
  assert.deepEqual(embedded, Object.fromEntries(PLUGIN_ROUTER_COMPONENTS.map((id) => [id, budget.components[id].budgetBytes])), "ROUTER_BUDGET_BYTES in the plugin test must match the fixture");
});

test("the CodeGraph addition is capped by the prompt-context filter", () => {
  const item = (n) => `- \`symbol${n}\` (src/module${n}/file.js:${n}) - ${"y".repeat(150)}`;
  const raw = (title) => [`**Exploration: ${title}**`, "**Blast radius (symbols affected):**", ...Array.from({ length: 12 }, (_, n) => item(n + 1))].join("\n");
  const capped = filterCodegraphContext(raw("t".repeat(600)));
  assert.ok(capped.startsWith("CodeGraph"), "the hook only injects text that starts with CodeGraph");
  assert.ok(capped.length > 0 && capped.length <= 1500, `default cap is 1500 characters, got ${capped.length}`);
  assert.ok(capped.split("\n").filter((line) => line.startsWith("- ")).length <= 5, "default cap is five symbol lines");
  assert.equal(filterCodegraphContext(raw("t".repeat(1600))), "", "a head that alone exceeds the cap yields no addition");
  assert.ok(measure(codegraphAddition()).chars <= 1500, "the measured fixture input stays within the cap");
});

test("each component still carries the content routing, admission, review and continuity rely on", () => {
  const rendered = renderedComponents();
  const required = (id, markers) => {
    for (const [marker, why] of markers) assert.ok(rendered[id].includes(marker), `${id}: missing ${JSON.stringify(marker)} (${why})`);
  };
  required("managed-block", [
    ["## Kairo Runtime (managed)", "identification: heading of the managed block"],
    ["`kairo sync`", "tells the host how the block is refreshed (continuity of managed content)"],
    ["components/orchestrator/orchestrator.md", "points to the orchestrator contract (routing and handoffs)"],
    ["Repository AGENTS.md governs when a repo harness is present.", "precedence of repo instructions over the managed block"],
    ["components/engram-memory/memory.md", "points to the memory contract (continuity across sessions)"],
    ["Search memory before non-trivial tasks; save decisions, bugs, and conventions proactively.", "memory protocol (continuity)"],
    ["Authority: user > AGENTS.md > repo docs > Engram > Graphify.", "conflict-resolution order between instruction sources"],
    ["components/sdd-core/workflow.md", "points to the spec workflow (admission of work)"],
    ["components/sdd-core/handoff.md", "points to the handoff rules (continuity between sessions and agents)"],
    ["No significant feature without a spec; no bug fix without a failing test first.", "admission rule for significant work and fixes"],
    ["Gentle AI remains the methodological authority for SDD, RDD, review, and Git workflow.", "review stays owned by the review gates"],
    ["`kairo doctor`", "health check entry point"],
    ["`kairo uninstall`", "safe removal entry point"]
  ]);
  required("claude-md-block", [
    [CLAUDE_MD_START, "identification: marker that lets setup find and replace the block"],
    [CLAUDE_MD_END, "identification: marker that lets setup find and replace the block"],
    ["Kairo picks the provider and model per launch", "routing: models are chosen per launch, never hard-coded"],
    [`Kairo CLI: \`${cliWords(budget.components["claude-md-block"].command)}\``, "quoted managed command; does not rely on PATH"],
    ["`team show`", "team lookup entry point"],
    ["`team route --role ROLE`", "route lookup entry point"],
    ["`team pacing`", "quota lookup entry point"],
    ["`team verdict --agent NAME --result pass|fail`", "review continuity: verdict after verifying delegated work"],
    ["gentle-ai actors (review-*, jd-*) keep their own launch contract; Kairo never reroutes them.", "review actors stay outside Kairo routing"]
  ]);
  for (const provider of providers) {
    required(`agent-description:kairo-${provider}`, [[`Runs the delegated task on ${provider} models through Kairo.`, "identification: the only line a session lists to choose this agent"]]);
    required(`agent-file:kairo-${provider}`, [
      [`name: kairo-${provider}`, "identification: agent name the router and orchestrator address"],
      [`description: Runs the delegated task on ${provider} models through Kairo.`, "identification: description the session lists"],
      ["model: haiku", "wrapper runs only the transport on the cheap model"],
      ["tools: Bash", "the wrapper needs Bash to run the provider"],
      ["preserving the remaining task bytes unchanged", "the delegated task reaches the provider byte for byte"],
      ["Never trim, summarize, rewrite, or add instructions to the task.", "the wrapper never alters the delegated task"],
      ["kairo-model: MODEL", "route marker the wrapper extracts from the delegated task"],
      ["kairo team route --role ROLE --json", "route lookup when metadata is missing"],
      ["Require a ROUTED decision and the same provider as this wrapper.", "admission: never run on an unrouted or mismatched provider"],
      [`kairo team exec --provider ${provider}`, "the provider execution command"],
      ["fallback: kairo-ROLE", "quota fallback contract the orchestrator re-delegates on"],
      ["return that block unchanged so the orchestrator can re-delegate", "the fallback block reaches the orchestrator unmodified"],
      ["Wait for the command and return its output unchanged.", "provider output and errors are forwarded unmodified"],
      ["Preserve errors rather than retrying with another model.", "errors are forwarded, never retried on another model"],
      [`kairo-role: v1 host=claude-code role=kairo-${provider}`, "identification: ownership marker used to detect drift and regenerate"],
      ["## Context tools", "context-economy instructions for delegated work"]
    ]);
  }
  for (const { name } of KIT_AGENTS) {
    required(`kit-agent-file:${name}`, [
      [`name: ${name}`, "identification: agent name the orchestrator delegates to"],
      ["Do NOT launch sub-agents.", "single-level delegation: kit agents never fan out"],
      ["kairo team route --role", "model and effort come from the Kairo route, never hardcoded"],
      ["## Context tools", "context-economy instructions for delegated work"],
      [`kairo-role: v1 host=claude-code role=${name}`, "identification: ownership marker used to detect drift and regenerate"]
    ]);
  }
  required("router-codegraph-addition", [
    ["CodeGraph", "the hook injects the text only when it starts with CodeGraph"],
    ["Use codegraph_explore for source and call flow.", "points the model to the tool for the source it was not given"]
  ]);
  // Onboarding is information (rule A1): no text tells the model to ask before other work or to wait for an answer.
  const info = [["Work can start now", "information only: the model keeps working"]];
  const analyze = [["kairo team analyze --analyst CHOICE --yes", "optional analysis command"], ["kairo team approve --yes", "approval stays an explicit command"]];
  required("router-onboarding-ask:not_git", [...info, ["git init", "optional command; no Git init without a command"]]);
  required("router-onboarding-ask:no_team", [...info, ...analyze]);
  required("router-onboarding-ask:suggested", [...info, ["kairo team show", "shows the proposed team"], ["kairo team approve --yes", "approval command"]]);
  required("router-onboarding-ask:stale", [...info, ...analyze]);
  for (const [state, ask] of Object.entries(asks).slice(0, 4)) {
    assert.ok(!ask.includes("Before any other work"), `router-onboarding-ask:${state} must not gate other work`);
    assert.ok(!/\b(?:ask the user|question|wait|On yes|On no|do not ask again)\b/i.test(ask), `router-onboarding-ask:${state} must not require an answer before work`);
  }
  // The default team asks carry no consent gate: they inform, never ask first and never start analysis.
  const defaultTeam = [["An official Kairo default team is available.", "names the default team as available"], ["not yet approved for governed delegation", "the default team is never presented as approved"],
    ["You can continue working inline.", "no work is blocked"], ["Governed delegation requires the applicable team admission and execution permissions.", "a recommendation is not an operational permission"],
    ["Project-specific team analysis is optional", "analysis is offered, never required"], ["If the user declines analysis, continue without asking again during this session.", "declining must not block work or repeat"]];
  required("router-onboarding-ask:default_team", defaultTeam);
  required("router-onboarding-ask:default_team_no_git", [...defaultTeam, ["git init", "analysis needs Git"], ["Do not initialize Git without consent.", "no Git init without consent"]]);
});

test("exported constants keep their previous output byte-identical", () => {
  const { path, content } = renderWrapperAgent("codex");
  assert.equal(path, ".claude/agents/kairo-codex.md");
  assert.ok(content.startsWith("---\nname: kairo-codex\ndescription: Runs the delegated task on codex models through Kairo.\nmodel: haiku\ntools: Bash\n---\n\nYou are a transport wrapper for codex, not the task's implementation agent.\n"));
  assert.ok(content.endsWith("\n## Context tools\nUse CodeGraph, Engram and Graphify before broad file reads.\nPrefer RTK-filtered output and read only the needed line ranges.\n\n<!-- kairo-role: v1 host=claude-code role=kairo-codex -->\n"));
  assert.deepEqual(WRAPPER_COMMANDS, { codex: ["codex"], opencode: ["opencode"], "opencode-go": ["opencode"], "opencode-zen": ["opencode"], cursor: ["cursor-agent"], gemini: ["gemini"] });
  // sha256 of each onboarding ask: the first four as they were before `asks` was exported, the two default team asks as added with the default_team state.
  const sha = (text) => createHash("sha256").update(text).digest("hex");
  assert.deepEqual(Object.fromEntries(Object.entries(asks).map(([state, ask]) => [state, sha(ask)])), {
    not_git: "4228f9ad1b01f906d6f277aca80bee073509b597a7e8dd54f17dab83d26a13d5",
    no_team: "06496f81de69276e72943f7b3cebb0a4ce8b70e2f4ff7f5fde98c3b4e17e7c44",
    suggested: "4cc68f9fdd966510f4b715d47575c3fbda7f7cbca20d6ff4a2d02f2be4265d44",
    stale: "dd3fd378b6ad6d69db0e45b0490ece8c1677f64aa70b9f8df23ae74da8bb5019",
    default_team: "0da2a266600acbbe3913de9c176f2fbcbc7f9fc95f6d9badab91d21bf4f777b4",
    default_team_no_git: "67a5ba8ab815ac6c19dc5e12a7288607eb66cc85e0e0183a9ed71e73df69eca7"
  });
});
