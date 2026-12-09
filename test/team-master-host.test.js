// Slice 9 minimum (Official Team Readiness T6): the Master Orchestrator advisory of `kairo team show` is filtered by the
// active host before selection. Unknown host: model null, reason host_unknown. The session model shows only when the host
// accredits it, otherwise "not accredited"; it is never changed. The Execution Coordinator capabilities are the starting
// criterion, labelled with their limitation, not a measured Master aptitude. Offline: injected snapshot, scratch home.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runTeamCli } from "../src/global/team/team-cli.js";
import { writeProjectStrategy } from "../src/global/team/project-strategy-store.js";
import { scoreAvailableModels } from "../src/global/intelligence/model-intelligence.js";
import { harnessHomePaths } from "../src/global/paths.js";
import { projectKeyForPath } from "../src/global/next/project-key.js";

const claude = { adapterId: "claude", modelId: "claude-sonnet-5-5", displayName: "Sonnet 5.5", intelligenceIndex: 54.2, codingIndex: 79, gpqa: .9, hle: .5, accessMode: "automatic" };
const codex = { adapterId: "codex", modelId: "gpt-6.1-terra", displayName: "GPT-6.1 Terra", intelligenceIndex: 58, codingIndex: 85, gpqa: .92, hle: .55, accessMode: "automatic" };
const scoredAll = () => scoreAvailableModels([{ adapterId: "claude", models: [{ id: claude.modelId }] }, { adapterId: "codex", models: [{ id: codex.modelId }] }],
  [claude, codex].map(row => ({ ...row, slug: row.modelId, name: row.modelId })));
const eligibility = { claude: { ok: true }, codex: { ok: true } };

async function show(t, { env = {}, roleHost } = {}) {
  const home = await mkdtemp(join(tmpdir(), "kairo-master-host-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await writeProjectStrategy(home, home, { status: "active", approvedAt: "2026-11-01T00:00:00Z", projectTeam: [] });
  const strategyFile = join(harnessHomePaths(home).sessionsDir, projectKeyForPath(home), "project-strategy.json");
  const before = await readFile(strategyFile);
  const logs = [];
  const deps = { homeDir: home, env, resolveRoot: async () => home, log: line => logs.push(line),
    getService: async () => ({ pendingTeamProposal: async () => null, snapshot: async () => ({ modelIntelligence: { scoredAll: scoredAll(), eligibility, status: "live", age: "<1h" } }) }) };
  const json = await runTeamCli({ teamAction: "show", json: true, cwd: home, ...(roleHost ? { roleHost } : {}) }, deps);
  logs.length = 0;
  await runTeamCli({ teamAction: "show", cwd: home, ...(roleHost ? { roleHost } : {}) }, deps);
  assert.deepEqual(await readFile(strategyFile), before, "show writes nothing");
  return { master: json.suggestedMasterOrchestrator, text: logs.join("\n") };
}

test("T6: with host claude-code the Master advisory names only a Claude configuration", async (t) => {
  for (const options of [{ env: { CLAUDECODE: "1" } }, { roleHost: "claude-code" }]) {
    const { master } = await show(t, options);
    assert.equal(master.host, "claude-code");
    assert.ok(master.model, JSON.stringify(master));
    assert.equal(master.model.adapterId, "claude");
  }
});

test("T6: with host codex the Master advisory names only a Codex configuration", async (t) => {
  const { master } = await show(t, { env: { CODEX_THREAD_ID: "thread-1" } });
  assert.equal(master.host, "codex");
  assert.ok(master.model, JSON.stringify(master));
  assert.equal(master.model.adapterId, "codex");
});

test("T6: an unknown host gives model null with reason host_unknown, never a guessed provider", async (t) => {
  const { master, text } = await show(t, { env: {} });
  assert.equal(master.model, null);
  assert.equal(master.host, null);
  assert.equal(master.reasonCode, "host_unknown");
  assert.match(master.reason, /^host_unknown: /);
  assert.match(text, /Master Orchestrator suggestion \(advisory\): host_unknown/);
});

test("T6: the session model is shown only when the host accredits it; otherwise not accredited, and it is never changed", async (t) => {
  for (const options of [{ env: { CLAUDECODE: "1" } }, { env: {} }]) {
    const { master, text } = await show(t, options);
    assert.equal(master.sessionModel, "not accredited", JSON.stringify(options));
    assert.match(text, /Session model: not accredited/);
  }
  const { master } = await show(t, { env: { CLAUDECODE: "1" } });
  assert.match(master.reason, /your host session model is unchanged/);
});

test("T6: the Execution Coordinator capabilities are labelled the starting criterion, with the limitation visible", async (t) => {
  const { master, text } = await show(t, { env: { CLAUDECODE: "1" } });
  assert.deepEqual(master.criterion.capabilitiesOf, "Execution Coordinator");
  assert.equal(master.criterion.status, "starting_criterion");
  assert.match(master.criterion.limitation, /Master aptitude is not measured/);
  assert.match(text, /Starting criterion: Execution Coordinator capabilities; Master aptitude is not measured/);
});
