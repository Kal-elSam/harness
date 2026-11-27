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

test("the Codex managed block names the provisional delegation team with its models, efforts and permissions", () => {
  const body = render(codexAdapter);
  for (const row of [
    "`explorer`: gpt-6-luna, medium, read-only",
    "`worker`: gpt-6.2-sol, medium, writes inside the declared edit surface",
    "`test_runner`: gpt-6.1-terra, medium, scratch writes only",
    "`verifier`: gpt-6.1-sol, high, read-only",
    "`architect`: gpt-6.2-astra, high, read-only"
  ]) assert.ok(body.includes(row), `missing team row: ${row}`);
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
