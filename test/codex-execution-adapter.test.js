import test from "node:test";
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import codex from "../src/global/runtime/execution-adapters/codex.js";
import { billingWorld } from "./helpers/billing-world.js";

// Billing (L8): a model-less Codex launch resolves its effective model (here the account catalog default of a scratch world, no Codex
// config), validates it against the account catalog and passes it explicitly.
const world = billingWorld();
test.after(world.cleanup);

test("safe headless launch uses --approve-for-me only (installed CLI rejects --sandbox + --approve-for-me)", () => {
  const launch = codex.buildLaunch({ task: "Implement plan", cwd: "/repo", permissions: [], env: world.env });
  assert.deepEqual(launch.args.filter((arg, i, all) => arg !== "-c" && all[i - 1] !== "-c"), ["--model", "gpt-6.2-sol", "exec", "--json", "--approve-for-me", "Implement plan"]);
  assert.equal(launch.args.includes("--sandbox"), false);
  assert.equal(launch.args.includes("workspace-write"), false);
  assert.equal(launch.args.includes("--dangerously-bypass-approvals-and-sandbox"), false);
});

test("explicit yolo permission still uses the full dangerous bypass, not the safe default", () => {
  const launch = codex.buildLaunch({ task: "Implement plan", cwd: "/repo", permissions: ["yolo"], env: world.env });
  assert.deepEqual(launch.args.filter((arg, i, all) => arg !== "-c" && all[i - 1] !== "-c"), ["--model", "gpt-6.2-sol", "exec", "--json", "--dangerously-bypass-approvals-and-sandbox", "Implement plan"]);
});

test("governed Codex Builder ignores user config and sets an untrusted project override", () => {
  const cwd = realpathSync(world.project);
  const launch = codex.buildLaunch({ task: "Implement plan", cwd, role: "Builder", env: world.env });
  assert.deepEqual(launch.args, ["-c", `projects={"${cwd}"={trust_level="untrusted"}}`, // L2 S14/L52: governed Codex argv turns the collaboration tools off (agents.enabled=false removes them; the --disable pairs alone do not)
    "--model", "gpt-6.2-sol", "-c", "agents.enabled=false", "--disable", "multi_agent", "--disable", "multi_agent_v2", "exec", "--json", "--approve-for-me", "--ignore-user-config", "Implement plan"]);
});

test("roleless Codex preserves the exact default argv", () => {
  const cwd = realpathSync(world.project);
  const launch = codex.buildLaunch({ task: "Implement plan", cwd, env: world.env });
  assert.deepEqual(launch.args, ["-c", `projects={"${cwd}"={trust_level="untrusted"}}`,
    "--model", "gpt-6.2-sol", "exec", "--json", "--approve-for-me", "Implement plan"]);
});

for (const role of ["Reviewer", "reviewer", "Security Reviewer", "security reviewer"]) {
  test(`governed Codex ${role} uses persistent read-only argv`, () => {
    const launch = codex.buildLaunch({ task: "Review plan", cwd: world.project, role, env: world.env });
    assert.deepEqual(launch.args, ["--model", "gpt-6.2-sol", "-c", "agents.enabled=false", "--disable", "multi_agent", "--disable", "multi_agent_v2", "exec", "--json", // L2 S14/L52: governed Codex argv turns the collaboration tools off (agents.enabled=false removes them; the --disable pairs alone do not)
      "--sandbox", "read-only", "--ignore-user-config", "Review plan"]);
  });
}

// Preflight wiring to the real `codex login status` check (verifyCodexSubscriptionAuth,
// imported from architect-codex.js and passed as this adapter's `preflight`)
// is verified by direct manual smoke test rather than here: calling it for
// real inside the automated suite would spawn an external process and make
// the result depend on this machine's auth state. verifyCodexSubscriptionAuth's
// own behavior is already covered with injected fakes in architect-codex.test.js.

test("strict preflight runs a fresh write canary every time and ordinary preflight does not", async () => {
  let count = 0;
  const context = { cwd: process.cwd(), requireVerifiedWriteContainment: true,
    verifyAuth: async () => ({ ok: true }),
    verifyWriteSandbox: async ({ cwd }) => { count++; return { verified: true, root: cwd }; } };
  const first = await codex.preflight(context);
  assert.equal(first.writeContainment.verified, true);
  await codex.preflight(context);
  assert.equal(count, 2);
  await codex.preflight({ ...context, requireVerifiedWriteContainment: false });
  assert.equal(count, 2);
  await assert.rejects(() => codex.preflight({ ...context, verifyWriteSandbox: async () => { throw new Error("denied"); } }), /denied/);
});
