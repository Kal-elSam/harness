import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

// Every test imports lazily so a missing module is one RED per test, not one for the file.
const state = () => import("../src/global/intelligence/role-aptitude-state.js");
const root = join(dirname(fileURLToPath(import.meta.url)), "..");

const luna = { adapterId: "codex", modelId: "gpt-6-luna" };
const probe = { role: "Builder", probeId: "builder.apply-fix-v1", probeVersion: "1", validatorId: "builder.apply-fix-v1", validatorVersion: "1" };
// Mirrors the real stored row for the current Builder pass (2026-10-20, account default).
const row = (over = {}) => ({
  ...luna, accountKey: "default", role: "Builder", probeId: probe.probeId, probeVersion: "1",
  verdict: "pass", origin: "operational", executionKind: "real-bridge",
  validatorId: probe.validatorId, validatorVersion: "1",
  startedAt: "2026-10-20T17:00:00.000Z", finishedAt: "2026-10-20T17:00:17.000Z", durationMs: 16667,
  failedChecks: [], ...over
});
const NOW = Date.parse("2026-11-18T00:00:00.000Z");

async function stateOf(rows, extra = {}, candidate = luna, probeOverride = probe) {
  const { aptitudeStateOf, evidenceReaderFromAttempts } = await state();
  const evidence = extra.evidence ?? evidenceReaderFromAttempts(rows, { now: () => NOW, ...extra.reader });
  return aptitudeStateOf({ candidate, role: probeOverride.role, probe: probeOverride, evidence, ...extra.args });
}

test("a valid current operational real-bridge pass is QUALIFIED with no age limit by default", async () => {
  const result = await stateOf([row()]);
  assert.equal(result.state, "QUALIFIED");
  assert.match(result.detail.evidenceRef, /^[0-9a-f]{64}$/);
  assert.equal(result.detail.attempts, 1);
  assert.equal(result.detail.latestVerdict, "pass");
  assert.doesNotMatch(JSON.stringify(result), /prompt|token|secret|auth/i);
});

test("maxAgeMs is optional and off by default; when set an old pass is PENDING stale_age", async () => {
  const old = await stateOf([row()], { reader: { maxAgeMs: 24 * 3600 * 1000 } });
  assert.equal(old.state, "PENDING_QUALIFICATION");
  assert.equal(old.reason, "stale_age");
  const fresh = await stateOf([row({ finishedAt: "2026-11-17T12:00:00.000Z" })], { reader: { maxAgeMs: 24 * 3600 * 1000 } });
  assert.equal(fresh.state, "QUALIFIED");
});

test("a validated operational fail for the current probe version is NOT_QUALIFIED", async () => {
  const result = await stateOf([row({ verdict: "fail", failedChecks: ["rootCausePath want src/x.js"] })]);
  assert.equal(result.state, "NOT_QUALIFIED");
  assert.equal(result.reason, "validated_fail_current_version");
});

test("a fail on an older probe or validator version is PENDING, never NOT_QUALIFIED", async () => {
  const stale = await stateOf([row({ verdict: "fail", probeVersion: "0" })]);
  assert.equal(stale.state, "PENDING_QUALIFICATION");
  assert.equal(stale.reason, "stale_probe_version");
  const validator = await stateOf([row({ verdict: "pass", validatorVersion: "0" })]);
  assert.equal(validator.state, "PENDING_QUALIFICATION");
  assert.equal(validator.reason, "stale_validator_version");
  const failValidator = await stateOf([row({ verdict: "fail", validatorVersion: "0" })]);
  assert.equal(failValidator.state, "PENDING_QUALIFICATION");
  assert.equal(failValidator.reason, "stale_validator_version");
});

test("technical error and timeout are PENDING with precise reasons, never a fail", async () => {
  const errored = await stateOf([row({ verdict: "error", failedChecks: ["no verified workspace"] })]);
  assert.deepEqual([errored.state, errored.reason], ["PENDING_QUALIFICATION", "technical_error"]);
  const timedOut = await stateOf([row({ verdict: "error", error: "builder.apply-fix-v1: timed out after 90000ms" })]);
  assert.deepEqual([timedOut.state, timedOut.reason], ["PENDING_QUALIFICATION", "timeout"]);
  const kinded = await stateOf([row({ verdict: "error", errorKind: "timeout" })]);
  assert.equal(kinded.reason, "timeout");
  const pending = await stateOf([row({ verdict: "pending" })]);
  assert.deepEqual([pending.state, pending.reason], ["PENDING_QUALIFICATION", "insufficient_evidence"]);
});

test("a later error never overrides an earlier validated verdict", async () => {
  const afterPass = await stateOf([row(), row({ verdict: "error", finishedAt: "2026-10-21T00:00:00.000Z" })]);
  assert.equal(afterPass.state, "QUALIFIED");
  assert.equal(afterPass.detail.latestVerdict, "error");
  const failThenPass = await stateOf([row({ verdict: "fail" }), row({ verdict: "pass" })]);
  assert.equal(failThenPass.state, "QUALIFIED");
  const passThenFail = await stateOf([row({ verdict: "pass" }), row({ verdict: "fail" })]);
  assert.equal(passThenFail.state, "NOT_QUALIFIED");
});

test("absent, wrong-account, synthetic and test-double evidence are PENDING with reasons", async () => {
  assert.equal((await stateOf([])).reason, "no_evidence");
  assert.equal((await stateOf([row({ modelId: "other" })])).reason, "no_evidence");
  assert.equal((await stateOf([row({ accountKey: "work" })])).reason, "account_mismatch");
  const synthetic = await stateOf([row({ origin: "synthetic", executionKind: "synthetic" })]);
  assert.deepEqual([synthetic.state, synthetic.reason], ["PENDING_QUALIFICATION", "non_operational_origin"]);
  const double = await stateOf([row({ executionKind: "test-double" })]);
  assert.deepEqual([double.state, double.reason], ["PENDING_QUALIFICATION", "non_operational_origin"]);
});

test("an unreadable store or reader is always PENDING evidence_unreadable, never QUALIFIED", async () => {
  const { aptitudeStateOf, evidenceReaderFromAttempts, unreadableEvidenceReader } = await state();
  const probeArgs = { candidate: luna, role: "Builder", probe };
  for (const evidence of [
    unreadableEvidenceReader(new Error("EACCES")),
    { readable: false, attemptsFor: () => [row()] },
    { readable: true, attemptsFor: () => { throw new Error("boom"); } },
    undefined, null, {}
  ]) {
    const result = aptitudeStateOf({ ...probeArgs, evidence });
    assert.equal(result.state, "PENDING_QUALIFICATION");
    assert.equal(result.reason, "evidence_unreadable");
  }
  assert.equal(aptitudeStateOf({ ...probeArgs, evidence: evidenceReaderFromAttempts([row()]) }).state, "QUALIFIED");
});

test("readEvidenceReader never reads outside the evidence path and classifies failures", async () => {
  const { readEvidenceReader, aptitudeStateOf } = await state();
  const reads = [];
  const ok = await readEvidenceReader({ homeDir: "/nonexistent-home", readFile: async path => { reads.push(path); return JSON.stringify({ schemaVersion: 1, attempts: [row()] }); } });
  assert.equal(ok.readable, true);
  assert.deepEqual(reads.map(path => path.endsWith("role-aptitude-evidence.json")), [true]);
  assert.equal(aptitudeStateOf({ candidate: luna, role: "Builder", probe, evidence: ok }).state, "QUALIFIED");
  const missing = await readEvidenceReader({ homeDir: "/x", readFile: async () => { throw Object.assign(new Error("no"), { code: "ENOENT" }); } });
  assert.equal(missing.readable, true);
  assert.equal(aptitudeStateOf({ candidate: luna, role: "Builder", probe, evidence: missing }).reason, "no_evidence");
  for (const failing of [
    async () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); },
    async () => "{not json",
    async () => JSON.stringify({ schemaVersion: 2, attempts: [] }),
    async () => JSON.stringify({ schemaVersion: 1, attempts: [{ adapterId: "a" }] })
  ]) {
    const reader = await readEvidenceReader({ homeDir: "/x", readFile: failing });
    assert.equal(reader.readable, false);
    const result = aptitudeStateOf({ candidate: luna, role: "Builder", probe, evidence: reader });
    assert.deepEqual([result.state, result.reason], ["PENDING_QUALIFICATION", "evidence_unreadable"]);
  }
});

test("role identity: aliases default to no equivalence and evidence under an alias stays historical", async () => {
  const { canonicalRoleId, ROLE_ALIAS_TABLE, evidenceRoleNames } = await state();
  assert.equal(canonicalRoleId("Debugger", "2"), "Debugger");
  assert.equal(canonicalRoleId("Debugger (fix)", "2"), "Debugger (fix)");
  const entry = ROLE_ALIAS_TABLE.entries.find(item => item.alias === "Debugger");
  assert.equal(entry.canonical, "Debugger (fix)");
  assert.equal(entry.equivalent, false);
  assert.match(entry.reason, /semantics changed \(diagnosis vs fix\) unverified/);
  assert.deepEqual(evidenceRoleNames("Debugger (fix)", "2"), ["Debugger (fix)"]);
  const debuggerProbe = { role: "Debugger (fix)", probeId: "debugger.root-cause-v1", probeVersion: "2", validatorId: "debugger.root-cause-v1", validatorVersion: "2" };
  const historical = row({ role: "Debugger", probeId: debuggerProbe.probeId, probeVersion: "2", validatorId: debuggerProbe.validatorId, validatorVersion: "2" });
  const result = await stateOf([historical], {}, luna, debuggerProbe);
  assert.deepEqual([result.state, result.reason], ["PENDING_QUALIFICATION", "no_evidence"]);
  assert.deepEqual(result.detail.historicalUnderAlias, [{ role: "Debugger", equivalent: false, attempts: 1, latestVerdict: "pass" }]);
});

test("an explicit versioned alias declaration makes the old role count only for the declared probe versions", async () => {
  const { aptitudeStateOf, evidenceReaderFromAttempts, canonicalRoleId, evidenceRoleNames } = await state();
  const table = { version: "t", entries: [{ alias: "Debugger", canonical: "Debugger (fix)", equivalent: true, probeVersions: ["2"], reason: "declared by owner" }] };
  assert.equal(canonicalRoleId("Debugger", "2", table), "Debugger (fix)");
  assert.equal(canonicalRoleId("Debugger", "3", table), "Debugger");
  assert.deepEqual(evidenceRoleNames("Debugger (fix)", "2", table), ["Debugger (fix)", "Debugger"]);
  const make = version => ({ role: "Debugger (fix)", probeId: "debugger.root-cause-v1", probeVersion: version, validatorId: "debugger.root-cause-v1", validatorVersion: version });
  const old = version => row({ role: "Debugger", probeId: "debugger.root-cause-v1", probeVersion: version, validatorId: "debugger.root-cause-v1", validatorVersion: version });
  const evidence2 = evidenceReaderFromAttempts([old("2")]);
  assert.equal(aptitudeStateOf({ candidate: luna, role: "Debugger (fix)", probe: make("2"), evidence: evidence2, table }).state, "QUALIFIED");
  const evidence3 = evidenceReaderFromAttempts([old("3")]);
  assert.equal(aptitudeStateOf({ candidate: luna, role: "Debugger (fix)", probe: make("3"), evidence: evidence3, table }).state, "PENDING_QUALIFICATION");
});

test("only QUALIFIED enables production eligibility and the production path is untouched", async () => {
  const { isProductionEligibleState } = await state();
  assert.equal(isProductionEligibleState("QUALIFIED"), true);
  assert.equal(isProductionEligibleState({ state: "QUALIFIED" }), true);
  for (const other of ["PENDING_QUALIFICATION", "NOT_QUALIFIED", undefined, null, "qualified", {}]) {
    assert.equal(isProductionEligibleState(other), false);
  }
  // The existing production path keeps accepting only validated operational real-bridge passes.
  const { createRoleAptitudeEvidenceStore } = await import("../src/global/intelligence/role-aptitude-evidence.js");
  const { collectOwnedEvidenceCompetitors } = await import("../src/global/intelligence/role-aptitude-selection.js");
  const store = createRoleAptitudeEvidenceStore();
  const pendingLike = [{ verdict: "error" }, { verdict: "pending" }, { verdict: "pass", origin: "synthetic", executionKind: "synthetic" }];
  for (const [index, extra] of pendingLike.entries()) {
    store.recordAttempt({ ...luna, modelId: `m${index}`, accountKey: "default", role: "Builder", probeId: probe.probeId, probeVersion: "1",
      validatorId: probe.validatorId, validatorVersion: "1", origin: "operational", executionKind: "real-bridge", ...extra });
  }
  const models = pendingLike.map((_, index) => ({ ...luna, modelId: `m${index}` }));
  const outcome = collectOwnedEvidenceCompetitors({ models, eligibility: { codex: { ok: true } }, store, role: "Builder" });
  assert.deepEqual(outcome.competitors, []);
  assert.equal(outcome.path, "public");
});

function sourceFiles(dir) {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sourceFiles(path) : path.endsWith(".js") ? [path] : [];
  });
}

test("the router and strategy layers do not consume the qualification state module", () => {
  const consumers = sourceFiles(join(root, "src")).filter(path => /role-aptitude-state/.test(readFileSync(path, "utf8")))
    .map(path => relative(root, path)).sort();
  assert.deepEqual(consumers, [
    "src/global/intelligence-cli.js",
    "src/global/intelligence/role-aptitude-plan.js",
    "src/global/intelligence/role-aptitude-state.js"
  ].filter(path => consumers.includes(path)));
  for (const forbidden of ["project-router", "project-strategy", "model-intelligence", "role-aptitude-selection", "role-aptitude-evidence"]) {
    assert.ok(!consumers.some(path => path.includes(forbidden)), forbidden);
  }
  assert.ok(consumers.includes("src/global/intelligence/role-aptitude-plan.js"));
});

test("new planner sources carry no provider, model or generation literals", () => {
  const literal = /claude|anthropic|codex|openai|gemini|gpt|haiku|opus|sonnet|fable|luna|terra|astra|\bsol\b|\bo[134]-/i;
  for (const file of ["role-aptitude-state.js", "role-aptitude-plan.js"]) {
    const text = readFileSync(join(root, "src/global/intelligence", file), "utf8");
    assert.doesNotMatch(text, literal, file);
  }
});
