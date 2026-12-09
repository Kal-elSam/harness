import test from "node:test";
import assert from "node:assert/strict";
import { buildManagedBody } from "../src/global/managed-body.js";
import { buildAdapterContext } from "../src/global/adapter-context.js";
import { loadComponentCatalog } from "../src/global/load-component-catalog.js";
import codexAdapter from "../src/global/adapters/codex.js";
import claudeAdapter from "../src/global/adapters/claude.js";

const render = (adapter) => {
  const context = buildAdapterContext({ homeDir: "/home/host", packageName: "@kal-elsam/kairo-runtime", components: loadComponentCatalog() });
  return buildManagedBody(context, { id: adapter.id, assets: adapter.assets });
};

test("the Codex managed block names the delegation team with its permissions and no fixed model or effort", () => {
  const body = render(codexAdapter);
  for (const row of [
    "`explorer`: read-only",
    "`worker`: writes inside the declared edit surface",
    "`test_runner`: scratch writes only",
    "`verifier`: read-only",
    "`architect`: read-only"
  ]) assert.ok(body.includes(`  - ${row}\n`), `missing team row: ${row}`);
  // Codex roles take model and effort from the route, never from a pin in the managed block.
  assert.doesNotMatch(body, /gpt-\d/i, "the Codex block must not pin a model");
  assert.doesNotMatch(body, /`(?:explorer|worker|test_runner|verifier|architect)`:[^\n]*\b(?:minimal|low|medium|high|xhigh)\b/i, "the Codex block must not pin an effort");
  assert.doesNotMatch(body, /record a provisional model and effort/);
  assert.match(body, /kairo team route --host codex --role ROLE --json/);
  assert.match(body, /model and effort[^\n]*kairo team route --host codex/i);
});

test("the Codex managed block tells the main session to delegate and states that this table wins over any other worker table", () => {
  const body = render(codexAdapter);
  assert.match(body, /main session[^\n]*orchestrat/i);
  assert.match(body, /Delegate mapping to `explorer`/);
  assert.match(body, /supersedes[^\n]*(odd-explorer|worker class)/i);
  assert.match(body, /advises; it does not enforce/i);
});

test("the Claude managed block is unchanged by the Codex delegation guidance", () => {
  const body = render(claudeAdapter);
  assert.ok(!body.includes("test_runner"), "the Codex team must not leak into the Claude block");
  assert.ok(body.includes("Repository AGENTS.md governs when a repo harness is present."));
});
