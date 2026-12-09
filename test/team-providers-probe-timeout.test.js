// `team providers` and the provider-connections evidence surface name the technical
// probe result `probe_timeout` apart from allowed, denied and never_tested. The
// routing state stays `unverified` (a timeout never grants access). No provider is called.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeModelAccess, MODEL_ACCESS_STATES, EVIDENCE_STATES } from "../src/global/provider-connections/evidence.js";
import { createDefaultReaders } from "../src/global/provider-connections/readers.js";
import { runTeamProvidersCli } from "../src/global/team/providers-cli.js";
import { mergeEntitlementResults, writeClaudeEntitlementCache } from "../src/global/observability/claude-entitlement-store.js";
import { computeAccountFingerprint } from "../src/global/observability/account-fingerprint.js";

const NOW = Date.parse("2026-11-18T12:00:00.000Z");
const iso = (offsetMs) => new Date(NOW + offsetMs).toISOString();

test("the evidence vocabulary is a closed list and the routing vocabulary is unchanged", () => {
  assert.deepEqual([...EVIDENCE_STATES], ["allowed", "denied", "probe_timeout", "never_tested"]);
  assert.deepEqual([...MODEL_ACCESS_STATES], ["allowed", "denied", "unverified", "catalogued", "rate_limited", "limited"]);
});

test("normalizeModelAccess keeps a timeout unverified and names it as probe_timeout evidence", () => {
  const [timeout, allowed, denied, never] = normalizeModelAccess([
    { modelId: "t", status: "unverified", evidenceState: "probe_timeout", reason: "probe_timeout", probedAt: iso(0), catalogued: false },
    { modelId: "a", status: "allowed", probedAt: iso(0) },
    { modelId: "d", status: "denied", probedAt: iso(0) },
    { modelId: "n", status: "unverified", evidenceState: "never_tested", catalogued: true }
  ]);
  assert.equal(timeout.state, "unverified");
  assert.equal(timeout.evidence, "probe_timeout");
  assert.equal(timeout.reason, "probe_timeout");
  assert.equal(allowed.evidence, "allowed");
  assert.equal(denied.evidence, "denied");
  assert.equal(never.evidence, "never_tested");
  for (const row of [timeout, allowed, denied, never]) assert.ok(EVIDENCE_STATES.includes(row.evidence));
});

test("an unknown evidenceState or free text never becomes evidence", () => {
  const [row] = normalizeModelAccess([{ modelId: "x", status: "unverified", evidenceState: "totally made up", catalogued: false }]);
  assert.equal(row.state, "unverified");
  assert.equal("evidence" in row, false);
});

test("a model without timeout evidence keeps exactly its previous normalized shape", () => {
  const rows = normalizeModelAccess([
    { modelId: "gpt-real", label: "GPT Real", catalogued: true },
    { modelId: "pool", status: "available", scope: "pool" },
    { modelId: "limited", status: "unverified", limit: "temporary", retryAfterMs: 5000, reason: "rate_limited" }
  ]);
  assert.deepEqual(rows[0], { modelId: "gpt-real", label: "GPT Real", state: "catalogued" });
  assert.deepEqual(rows[1], { modelId: "pool", label: "pool", state: "allowed", reusable: true, scope: "pool" });
  assert.deepEqual(rows[2], { modelId: "limited", label: "limited", state: "rate_limited", retryAfterMs: 5000, reason: "rate_limited" });
});

test("the default Claude reader exposes probe_timeout, allowed, denied and never_tested apart", async () => {
  const home = mkdtempSync(join(tmpdir(), "kairo-probe-timeout-"));
  try {
    const identifier = "ada@example.com";
    const fresh = Date.now();
    const doc = mergeEntitlementResults(null, {
      subscriptionType: "pro", accountIdentifier: identifier,
      results: [
        { modelId: "claude-opus-5-5", status: "unverified", cause: "timeout", attempts: 2, timeoutMs: 30000, probedAt: new Date(fresh).toISOString() },
        { modelId: "claude-sonnet-5-5", status: "allowed", probedAt: new Date(fresh).toISOString() },
        { modelId: "claude-haiku-5-5", status: "denied", reason: "credits_required", probedAt: new Date(fresh).toISOString() }
      ]
    });
    assert.equal(doc.accountFingerprint, computeAccountFingerprint(identifier));
    await writeClaudeEntitlementCache(home, doc);
    const rows = await createDefaultReaders({ homeDir: home }).accessReaders.claude({ accountIdentifier: identifier, subscriptionType: "pro", now: fresh });
    const byId = Object.fromEntries(normalizeModelAccess(rows).map(row => [row.modelId, row]));
    assert.equal(byId["claude-opus-5-5"].state, "unverified");
    assert.equal(byId["claude-opus-5-5"].evidence, "probe_timeout");
    assert.equal(byId["claude-sonnet-5-5"].evidence, "allowed");
    assert.equal(byId["claude-haiku-5-5"].evidence, "denied");
    const untested = Object.values(byId).find(row => !["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"].includes(row.modelId));
    assert.equal(untested.evidence, "never_tested");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

const provider = (models) => ({
  providerId: "claude", installation: { state: "installed" }, authentication: { state: "authenticated" },
  modelAccess: { state: "unknown", models }, quota: { state: "available", remainingPercent: 50 }
});

test("team providers --json adds modelEvidence with the four distinct states and keeps every old field", async () => {
  const lines = [];
  const result = await runTeamProvidersCli({ json: true, cwd: "/project" }, {
    teamProviders: ["claude"], log: line => lines.push(line),
    status: async () => ({ providers: [provider([
      { modelId: "m-timeout", state: "unverified", evidence: "probe_timeout", reason: "probe_timeout" },
      { modelId: "m-allowed", state: "allowed", evidence: "allowed" },
      { modelId: "m-denied", state: "denied", evidence: "denied" },
      { modelId: "m-never", state: "unverified", evidence: "never_tested" }
    ])] })
  });
  const row = JSON.parse(lines[0]).providers[0];
  assert.deepEqual(result, { providers: [row] });
  assert.deepEqual(row.models, ["m-timeout", "m-allowed", "m-denied", "m-never"]);
  assert.deepEqual(row.modelEvidence, [
    { modelId: "m-timeout", evidence: "probe_timeout" }, { modelId: "m-allowed", evidence: "allowed" },
    { modelId: "m-denied", evidence: "denied" }, { modelId: "m-never", evidence: "never_tested" }
  ]);
  for (const key of ["providerId", "configured", "installed", "authenticated", "remainingPercent", "available"]) assert.ok(key in row, key);
});

test("team providers text keeps its columns and appends the evidence states", async () => {
  const lines = [];
  await runTeamProvidersCli({ cwd: "/project" }, {
    teamProviders: ["claude"], log: line => lines.push(line),
    status: async () => ({ providers: [provider([
      { modelId: "m-timeout", state: "unverified", evidence: "probe_timeout" }, { modelId: "m-allowed", state: "allowed", evidence: "allowed" }
    ])] })
  });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^claude configured=true installed=true authenticated=true models=m-timeout,m-allowed quota=50% available=true evidence=m-timeout:probe_timeout,m-allowed:allowed$/);
});

test("team providers output is byte-identical for models without evidence state", async () => {
  const lines = [];
  const result = await runTeamProvidersCli({ json: false, cwd: "/project" }, {
    teamProviders: ["claude"], log: line => lines.push(line),
    status: async () => ({ providers: [provider([{ modelId: "gpt-real", state: "catalogued" }])] })
  });
  assert.equal(lines[0], "claude configured=true installed=true authenticated=true models=gpt-real quota=50% available=true");
  assert.deepEqual(Object.keys(result.providers[0]), ["providerId", "configured", "installed", "authenticated", "models", "remainingPercent", "available"]);
});
