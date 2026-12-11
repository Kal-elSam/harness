import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "../src/cli.js";
import { formatHelpAll, formatHelpShort } from "../src/global/cli-help.js";

test("short help shows core commands and points to --all", () => {
  const text = formatHelpShort();
  assert.match(text, /Kairo Runtime/);
  assert.match(text, /Local Agent Operating System/);
  assert.match(text, /kairo status/);
  assert.match(text, /kairo sync/);
  assert.match(text, /kairo update/);
  assert.match(text, /kairo doctor/);
  assert.match(text, /Open the unified workspace/);
  assert.doesNotMatch(text, /Open the cockpit/);
  assert.match(text, /help --all/);
  assert.doesNotMatch(text, /OPENROUTER_API_KEY/);
  assert.doesNotMatch(text, /kairo run --agent/);
});

test("full help groups commands and documents advanced surfaces", () => {
  const text = formatHelpAll();
  assert.match(text, /## Configuration & health/);
  assert.match(text, /## Agents & runs/);
  assert.match(text, /## Governance & audit/);
  assert.match(text, /## Advanced/);
  assert.match(text, /kairo run --agent/);
  assert.match(text, /--workspace-bound --cwd/);
  assert.match(text, /runs list/);
  assert.match(text, /Unified workspace \(ops: press 5/);
  assert.match(text, /Unified Kairo workspace/);
  assert.match(text, /ratatui only/);
  assert.doesNotMatch(text, /--pi \/ KAIRO_UI_HOST=pi/);
  assert.match(text, /intelligence/);
  assert.match(text, /OPENROUTER_API_KEY/);
  assert.match(text, /Legacy aliases: harness/);
});

test("parseArgs accepts help --all and help all", () => {
  assert.equal(parseArgs(["help"]).options.helpAll, false);
  assert.equal(parseArgs(["help", "--all"]).options.helpAll, true);
  assert.equal(parseArgs(["help", "all"]).options.helpAll, true);
  assert.equal(parseArgs(["--help", "--all"]).options.helpAll, true);
});

test("full help documents the aa-key commands and never takes a key as an argument", () => {
  const text = formatHelpAll();
  assert.match(text, /kairo aa-key set\|status\|check\|remove/);
  assert.match(text, /never an argument/);
  assert.match(text, /ARTIFICIAL_ANALYSIS_API_KEY wins/);
  assert.doesNotMatch(text, /aa-key set <key>|aa-key set --key/);
});

test("full help describes plain setup as the guided four-step flow and keeps the existing flags", () => {
  const text = formatHelpAll();
  assert.match(text, /guided four-step flow \(Detect, Configure, Review and apply, Verify\)/);
  assert.match(text, /off a terminal it is a read-only preview/);
  assert.match(text, /docs\/getting-started\.md/);
  assert.match(text, /kairo setup \[--dry-run\] \[--yes\] \[--confirm\] \[--simple\] \[--no-preflight\] \[--agents <list\|all>\] \[--components <list>\]/);
});

test("help and docs do not say that plain setup runs the Clack wizard, and the key offer is not left to a later unit", () => {
  const docs = name => readFileSync(resolve(import.meta.dirname, "..", "docs", name), "utf8");
  const help = formatHelpAll();
  assert.doesNotMatch(help, /Clack wizard in a TTY|--simple selects it/);
  assert.match(help, /changes nothing unless you answer yes/);
  assert.doesNotMatch(docs("install.md"), /runs\s+the Clack wizard in a terminal/);
  assert.match(docs("install.md"), /guided four-step flow/);
  assert.doesNotMatch(docs("artificial-analysis.md"), /later guided setup unit|does not offer the key yet/);
  assert.match(docs("artificial-analysis.md"), /offers the key in its Configure step/);
  assert.match(docs("getting-started.md"), /Apply these changes\? \[y\/N\]/);
  assert.doesNotMatch(docs("getting-started.md"), /\[Y\/n\]/);
  assert.match(docs("getting-started.md"), /claude -p \/usage --output-format json/);
});

test("the CLI reference documents team preflight, its modes, its provenance fields and its exit code", () => {
  const doc = readFileSync(resolve("docs/cli-reference.md"), "utf8");
  assert.match(doc, /kairo team preflight \[--refresh\] \[--cwd PATH\] \[--json\]/);
  assert.match(doc, /\*\*Local read \(default\)\.\*\*/);
  assert.match(doc, /\*\*`--refresh`\.\*\*/);
  assert.match(doc, /`source`,\n`observedAt`, `ageSeconds` and `validity`/);
  assert.match(doc, /provider_unresponsive/);
  assert.match(doc, /Exit code, as `team verify-access`/);
});

test("the CLI reference documents team default: account scope, separated sections, no permission and no refresh option", () => {
  const doc = readFileSync(resolve("docs/cli-reference.md"), "utf8");
  assert.match(doc, /kairo team default \[--json\] \[--cwd PATH\]/);
  assert.match(doc, /### Official default team/);
  assert.match(doc, /needs no Git repository, no `team analyze`, no approved team and no inference/);
  assert.match(doc, /`recommended`, `provisional`, `unavailable`, `access`, `quota`, `launchability` and `authorization`/);
  assert.match(doc, /always `granted: false`/);
  assert.match(doc, /no `--refresh` option/);
  assert.match(doc, /default-preset\.manifest\.json/);
});

test("team exec help lists the Codex adapter options and keeps the existing synopsis prefix", async () => {
  const { spawnSync } = await import("node:child_process");
  const { tmpdir } = await import("node:os");
  const run = (args) => spawnSync(process.execPath, [resolve("bin/kairo.js"), ...args], { input: "", encoding: "utf8", env: { ...process.env, HOME: tmpdir(), HARNESS_HOME: tmpdir() } });
  const help = run(["help"]).stdout;
  assert.match(help, /team exec \[--provider P --model M\] \[--task-sha256 HEX\] \[--effort LEVEL\] \[--cwd PATH\] \[--role R\] \[--no-record\] \[--verify-provider\] \[--task-id ID\] \[--sandbox read-only\|workspace-write\] \[--no-git-check\] \[--output-file PATH\] \[--search\]/);
  assert.match(help, /--sandbox read-only launches Codex read-only \(never --approve-for-me\)/);
  const refused = run(["team", "exec", "--provider", "codex", "--model", "m", "--sandbox", "read-only", "--sandbox", "workspace-write"]);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /Repeated --sandbox\./);
});

test("full help pins decisions and context commands and the chat-only limit", () => {
  const text = formatHelpAll();
  for (const pattern of [/decisions list/, /decisions relevant/, /decisions check/, /decisions add/,
    /context hydrate/, /context status/, /--session/, /--once/, /chat-only proposals are not controlled/]) assert.match(text, pattern);
  const docs = readFileSync(resolve(import.meta.dirname, "../docs/cli-reference.md"), "utf8");
  assert.match(docs, /Decisions-Consulted/);
  assert.match(docs, /chat-only proposals are not controlled/);
});
