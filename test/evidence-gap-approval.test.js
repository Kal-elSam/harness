import test from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { readProjectStrategy, writeProjectStrategy } from "../src/global/team/project-strategy-store.js";
import { isCapabilityAcknowledged } from "../src/global/intelligence/role-aptitude-selection.js";
import { runTeamCli } from "../src/global/team/team-cli.js";
import { harness } from "./helpers/setup-harness.js";
import { buildEfficientTeam } from "../src/global/intelligence/model-intelligence.js";
import { assertCompatibleProjectTeam } from "../src/global/team/project-strategy.js";
import { runStructuralReform, structuralSnapshot } from "../src/global/team/team-recovery.js";

// S3 approval and display through the real service and CLI. Offline: fixture providers only.
async function draft(t, { mark = true, kind = "relative" } = {}) {
  const h = await harness({ git: true, diskStrategy: true, serviceDeps: { recoverRuns: async () => {} } });
  t.after(async () => { await rm(h.root, { recursive: true, force: true }); await rm(h.home, { recursive: true, force: true }); });
  const lines = [];
  const run = async (teamAction, extra = {}) => {
    const before = process.exitCode;
    try {
      process.exitCode = 0;
      const result = await runTeamCli({ teamAction, cwd: h.root, ...extra }, { homeDir: h.home, getService: () => h.service, env: {}, log: text => lines.push(text) });
      return { result, output: lines.at(-1), exitCode: process.exitCode };
    } finally { process.exitCode = before; }
  };
  const analyst = (await h.ops.setup()).analyzers.find(a => a.recommended && a.available);
  await run("analyze", { yes: true, analyst: analyst.modelId });
  const stored = await readProjectStrategy(h.home, h.root);
  const seat = stored.projectTeam[0];
  const evidenceGap = { role: seat.role, capability: "coding", kind, reason: `No usable coding evidence for this model, a primary capability of ${seat.role}; no floor-qualified candidate with coding evidence is feasible for this seat.` };
  if (mark) {
    await writeProjectStrategy(h.home, h.root, { ...stored, projectTeam: stored.projectTeam.map((entry, index) => index === 0 ? { ...entry, evidenceGap } : entry) });
  }
  return { h, run, role: seat.role, model: seat.model, evidenceGap };
}

test("approval refuses an unacknowledged marked seat, accepts it after the seat-specific acknowledgement and stores no verification", async t => {
  const { h, run, role, model, evidenceGap } = await draft(t);
  const refused = await run("approve", { yes: true, json: true });
  assert.equal(refused.exitCode, 1);
  assert.equal(refused.result.code, "approval_blocked");
  const reasons = (refused.result.reasons ?? []).join("\n");
  assert.match(reasons, new RegExp(`${role}: capability_unverified`));
  assert.match(reasons, /coding/);
  assert.equal((await readProjectStrategy(h.home, h.root)).status, "suggested");

  // The seat-specific acknowledgement is choosing the very model of the marked seat: the plan asks for it.
  const preview = await run("assign", { role, model: model.modelId, json: true });
  assert.equal(preview.result.capability, "unverified");
  assert.equal(preview.result.applied, false);
  const assigned = await run("assign", { role, model: model.modelId, yes: true });
  assert.equal(assigned.exitCode, 0);
  const acknowledged = (await readProjectStrategy(h.home, h.root)).projectTeam.find(entry => entry.role === role);
  assert.equal(isCapabilityAcknowledged(acknowledged), true);
  assert.equal(acknowledged.overrideEvidence.capabilityAcknowledged, true);
  assert.equal(acknowledged.overrideEvidence.acknowledgedModel.modelId, model.modelId);
  assert.equal(acknowledged.decisionEvidence, null, "an acknowledgement is not recorded as benchmark verification");
  assert.equal(acknowledged.evidenceGap.capability, evidenceGap.capability);

  const approved = await run("approve", { yes: true, json: true });
  assert.equal(approved.exitCode, 0);
  const active = await readProjectStrategy(h.home, h.root);
  assert.equal(active.status, "active");
  assert.equal(isCapabilityAcknowledged(active.projectTeam.find(entry => entry.role === role)), true);
});

test("an unmarked team is approved exactly as before", async t => {
  const { h, run } = await draft(t, { mark: false });
  const approved = await run("approve", { yes: true, json: true });
  assert.equal(approved.exitCode, 0);
  const active = await readProjectStrategy(h.home, h.root);
  assert.equal(active.status, "active");
  assert.equal(active.projectTeam.some(entry => Object.hasOwn(entry, "evidenceGap") || isCapabilityAcknowledged(entry)), false);
});

test("the team output shows the gap on affected rows only and leaves other rows unchanged", async t => {
  const marked = await draft(t);
  const plain = await draft(t, { mark: false });
  const shown = await marked.run("show", { json: true });
  const baseline = await plain.run("show", { json: true });
  assert.equal(shown.exitCode, 0, JSON.stringify(shown.result));
  assert.equal(baseline.exitCode, 0, JSON.stringify(baseline.result));
  const rows = shown.result.team;
  const gapRow = rows.find(row => row.role === marked.role);
  assert.equal(gapRow.evidenceGap.capability, "coding");
  assert.match(gapRow.evidenceGap.reason, /coding/);
  assert.match(gapRow.status, /evidence gap: coding/);
  const unaffected = rows.filter(row => row.role !== marked.role);
  assert.deepEqual(unaffected, baseline.result.team.filter(row => row.role !== marked.role));
  assert.equal(unaffected.some(row => Object.hasOwn(row, "evidenceGap")), false);
  assert.equal(baseline.result.team.some(row => Object.hasOwn(row, "evidenceGap")), false);
  const text = (await marked.run("show")).output;
  assert.match(text, new RegExp(`${marked.role}: evidence gap in coding`));
});

test("approval through the service accepts an unmeasured seat without acknowledgement", async t => {
  const { h, run } = await draft(t, { kind: "unmeasured" });
  const approved = await run("approve", { yes: true, json: true });
  assert.equal(approved.exitCode, 0);
  const active = await readProjectStrategy(h.home, h.root);
  assert.equal(active.status, "active");
  assert.equal(active.projectTeam.some(entry => isCapabilityAcknowledged(entry)), false);
});

test("an unmeasured gap shows its own suffix and line", async t => {
  const { run, role } = await draft(t, { kind: "unmeasured" });
  const shown = await run("show", { json: true });
  assert.equal(shown.exitCode, 0, JSON.stringify(shown.result));
  const gapRow = shown.result.team.find(row => row.role === role);
  assert.equal(gapRow.evidenceGap.kind, "unmeasured");
  assert.match(gapRow.status, /\(unmeasured: coding\)/);
  assert.doesNotMatch(gapRow.status, /evidence gap/);
  const text = (await run("show")).output;
  assert.match(text, new RegExp(`${role}: no evidence source measures coding; seat not backed by evidence in it`));
  assert.doesNotMatch(text, new RegExp(`${role}: evidence gap in coding`));
});

test("the automatic re-form saves a team with only unmeasured markers and refuses an unacknowledged relative one before saving", async () => {
  const row = (adapterId, modelId, extra) => ({ adapterId, modelId, intelligenceIndex: 50, priceInputPerMTok: 1, priceOutputPerMTok: 1, accessMode: "automatic", ...extra });
  const catalog = [row("claude", "c-build", { codingIndex: 70, agenticIndex: 70, intelligenceIndex: 54 }),
    row("claude", "c-rev", { codingIndex: 70, agenticIndex: 70, intelligenceIndex: 70 }), row("codex", "x-gap", { agenticIndex: 70, intelligenceIndex: 80 })];
  const reviewer = buildEfficientTeam(catalog, { claude: { ok: true }, codex: { ok: true } }, null, { roleCapabilities: { Builder: { required: ["coding", "agenticExecution"] }, Reviewer: { required: ["reasoning", "coding"] } } }).find(entry => entry.role === "Reviewer");
  assert.equal(reviewer.evidenceGap.kind, "relative");
  const seat = { role: "Reviewer", model: { adapterId: reviewer.primary.adapterId, modelId: reviewer.primary.modelId }, fallback: null, pool: [reviewer.primary],
    decisionEvidence: reviewer.decisionEvidence, assignmentState: "ready", assignmentSource: "recommended", overrideEvidence: null };
  const run = async evidenceGap => {
    const ok = { claude: { ok: true, reason: null } };
    const before = structuralSnapshot({ roles: ["Reviewer"], teamProviders: ["claude", "codex"], eligibility: ok, models: [{ adapterId: "claude" }] });
    const after = structuralSnapshot({ roles: ["Reviewer", "Deliverer"], teamProviders: ["claude", "codex"], eligibility: ok, models: [{ adapterId: "claude" }] });
    const state = { strategy: { status: "active", approvedAt: "2026-10-26T10:00:00.000Z", structure: before, projectTeam: [seat] }, logs: [] };
    const previous = state.strategy;
    const context = { readStrategy: async () => state.strategy, writeStrategy: async value => { state.strategy = value; }, readLog: async () => ({ entries: [] }),
      writeLog: async log => { state.logs.push(log); }, acquireLock: async () => ({ acquired: true }), currentStructure: async () => after,
      form: async () => ({ structure: after, projectTeam: [{ ...seat, evidenceGap }] }), carryOver: async ({ rebuilt }) => ({ strategy: rebuilt, dropped: [] }),
      validate: async strategy => assertCompatibleProjectTeam(strategy, catalog, null, null, "default", ["claude", "codex"]) };
    const outcome = await runStructuralReform(context).then(result => ({ result }), error => ({ error }));
    return { ...outcome, state, previous };
  };
  const unmeasured = await run({ ...reviewer.evidenceGap, kind: "unmeasured" });
  assert.equal(unmeasured.result?.outcome, "reformed");
  assert.equal(unmeasured.state.strategy.status, "active");
  const relative = await run({ ...reviewer.evidenceGap, kind: "relative" });
  assert.equal(relative.error?.code, "capability_unverified");
  assert.equal(relative.state.strategy, relative.previous, "nothing is saved");
  assert.equal(relative.state.logs.length, 0);
});
