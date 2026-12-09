import { normalizeRoleDocument } from "../src/global/intelligence/role-registry.js";
/**
 * Selection evidence: the team selector's evaluated candidates and per-role
 * causes must survive into the persisted project strategy.
 * Real data: test/fixtures/team-selection-repro-dfd018.json (preserved
 * catalogs/AA excerpt). Inline model lists below are SYNTHETIC (labelled).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  scoreAvailableModels, annotateWithRegistryEvidence, buildAiTeam, buildEfficientTeam
} from "../src/global/intelligence/model-intelligence.js";
import { createCapabilityRegistry } from "../src/global/intelligence/model-capability-registry.js";
import { ingestArtificialAnalysisEvidence } from "../src/global/intelligence/model-capability-registry-sources.js";
import { ingestOfficialSnapshotEvidence } from "../src/global/intelligence/official-benchmark-snapshots.js";
import { buildCompleteCandidateCatalog, buildScoredCandidatePools } from "../src/global/intelligence/model-candidate-catalog.js";
import { buildProviderCapacity } from "../src/global/intelligence/subscription-pressure-source.js";
import { ROLE_CAPABILITIES } from "../src/global/intelligence/role-profiles.js";
import { buildProjectStrategy } from "../src/global/team/project-strategy.js";
import { readProjectStrategy, writeProjectStrategy } from "../src/global/team/project-strategy-store.js";
import { harnessHomePaths } from "../src/global/paths.js";
import { projectKeyForPath } from "../src/global/next/project-key.js";

const FIXTURE_PATH = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "team-selection-repro-dfd018.json");
const fixture = JSON.parse(readFileSync(FIXTURE_PATH, "utf8"));
// evidence_gap: an older generation that lacks a primary capability is now evaluated (superseded models compete) and carries that cause.
const BLOCK_CAUSES = [null, "model_cap", "provider_cap", "reviewer_independence", "evidence_gap"];

function dfdWalk() {
  const providerCatalogs = [
    { adapterId: "codex", models: fixture.catalogs.codex.models },
    { adapterId: "claude", models: fixture.catalogs.claude.models },
    { adapterId: "opencode-go", models: fixture.catalogs["opencode-go"].models }
  ];
  const aa = fixture.aa.models;
  const modelEntitlement = { claude: Object.fromEntries(Object.entries(fixture.claudeEntitlement).map(([id, e]) => [id, { status: e.status, reason: e.reason }])) };
  const catalog = buildCompleteCandidateCatalog(providerCatalogs, aa, { modelEntitlement });
  const registry = createCapabilityRegistry();
  ingestOfficialSnapshotEvidence(registry);
  ingestArtificialAnalysisEvidence(registry, providerCatalogs, aa);
  const scoredAll = annotateWithRegistryEvidence(scoreAvailableModels(providerCatalogs, aa), registry);
  const { recommendationPool } = buildScoredCandidatePools(scoredAll, catalog);
  const providerCapacity = buildProviderCapacity(fixture.providerCapacityDerived.remainingPercentByAdapter);
  const roleCapabilities = Object.fromEntries(fixture.project.roleRequirements.map((r) => [r.role, { required: r.capabilities, optional: [] }]));
  const strategy = buildProjectStrategy(
    { fingerprint: fixture.project.profileFingerprint, roleRequirements: fixture.project.roleRequirements },
    { scoredAll: recommendationPool, eligibility: fixture.eligibility, registry, providerCapacity },
    { choice: "quality", model: fixture.savedApproved.bootstrapAnalyst, selectionSource: "automatic", recommendationTags: ["quality"] }
  );
  return { recommendationPool, registry, providerCapacity, roleCapabilities, strategy };
}

test("buildAiTeam / buildEfficientTeam entries carry selection with reasonKind, poolSize and evaluated rows (dfd018 fixture)", () => {
  const { recommendationPool, registry, providerCapacity, roleCapabilities } = dfdWalk();
  for (const team of [
    buildAiTeam(recommendationPool, fixture.eligibility, registry, roleCapabilities),
    buildEfficientTeam(recommendationPool, fixture.eligibility, registry, { providerCapacity, roleCapabilities })
  ]) {
    for (const entry of team) {
      const sel = entry.selection;
      assert.ok(sel, `${entry.role} has selection`);
      assert.ok("reasonKind" in sel && "poolSize" in sel);
      assert.ok(Array.isArray(sel.evaluated) && sel.evaluated.length > 0);
      for (const row of sel.evaluated) {
        // evidenceGap is optional: an older generation that lacks a primary capability carries it (superseded models now compete).
        assert.deepEqual(Object.keys(row).filter((key) => key !== "evidenceGap").sort(), ["adapterId", "blockedBy", "candidateKey", "gapValue", "inBand", "modelId", "pressureShift", "reserve", "tradeoffWeights", "volumeWeight"]);
        assert.ok(BLOCK_CAUSES.includes(row.blockedBy), `cause ${row.blockedBy}`);
        assert.equal(typeof row.inBand, "boolean");
      }
      assert.ok(
        sel.evaluated.some((row) => row.adapterId === entry.primary.adapterId && row.modelId === entry.primary.modelId),
        `${entry.role}: chosen primary is among evaluated`
      );
      assert.deepEqual(JSON.parse(JSON.stringify(sel)), sel, "JSON-serializable, no Maps/model objects");
    }
  }
});

test("dfd018 QUALITY Architect: calibrated .60 floor admits Claude while S19 role weighting prefers the stronger Architect", () => {
  // This preserved fixture pins the generic balancer, independently of project provider policy.
  const { recommendationPool, registry } = dfdWalk();
  const roleCapabilities = Object.fromEntries(fixture.project.roleRequirements.map(r => [r.role, {
    required: r.capabilities.filter(c => !(ROLE_CAPABILITIES[r.role]?.optional ?? []).includes(c)),
    optional: r.capabilities.filter(c => (ROLE_CAPABILITIES[r.role]?.optional ?? []).includes(c))
  }]));
  const architect = buildAiTeam(recommendationPool, fixture.eligibility, registry, roleCapabilities).find(row => row.role === "Architect");
  // S19 supersedes cheapest-qualified: Architect weights capability over cost, so gpt-6-astra (strongest) beats cheaper claude-sonnet-5.
  assert.equal(architect.primary.modelId, "gpt-6-astra");
  assert.equal(architect.selection.reasonKind, null);
  const cause = (modelId) => architect.selection.evaluated.find((row) => row.modelId === modelId);
  assert.equal(cause("gpt-6-astra").blockedBy, null);
  // D1 re-pin (2026-12-07): the demanding price band no longer confines the Reviewer, which now holds the more efficient gpt-5.6-sol
  // (old: claude-opus-4-8), so gpt-5.6-sol is at the scaled cap of one when the Architect is evaluated.
  assert.equal(cause("gpt-5.6-sol").blockedBy, "model_cap");
  assert.equal(cause("claude-opus-5").blockedBy, null);
  assert.equal(cause("claude-opus-5").inBand, true);
  assert.equal(cause("claude-sonnet-5").inBand, true);
});

test("dfd018 EFFICIENT Architect: band-first prior seats leave the superseded Claude Opus out of the band pool", () => {
  const { strategy } = dfdWalk();
  const architect = strategy.efficientTeam.find((row) => row.role === "Architect");
  // Stage 02 S3 (one generation policy, replacing E1 "superseded is lineage only"): claude-opus-4-8 is superseded by the accessible
  // claude-opus-5, so the band-first role pools leave it out of every role. The Reviewer takes gpt-5.4 and no seat holds claude-opus-4-8.
  // B3.1a: this walk passes no generation inventory, and the strategy now completes it from the team selection pool, so the one generation
  // policy removes the replaced model before the band instead of listing it as an outside-band candidate (the same as with a supplied inventory).
  const reviewer = strategy.efficientTeam.find((row) => row.role === "Reviewer");
  assert.equal(architect.model.modelId, "claude-opus-5");
  // B3.1a: gpt-5.4 is superseded and cheaper; justified_legacy on cost alone is a classification, never an authorization, so the Reviewer seat
  // goes to a non-replaced model.
  // D1 re-pin (2026-12-07): without the demanding price band the efficient Reviewer is the cheaper floor-qualified gpt-5.6-terra (old: gpt-5.6-sol).
  assert.equal(reviewer.model.modelId, "gpt-5.6-terra");
  assert.equal(strategy.efficientTeam.some((row) => row.model?.modelId === "gpt-5.4"), false);
  assert.equal(architect.selection.evaluated.some((row) => row.modelId === "claude-opus-4-8"), false);
  assert.deepEqual(strategy.efficientTeam.filter((row) => row.model?.modelId === "claude-opus-4-8"), []);
  assert.equal(architect.selection.evaluated.length >= 4, true);
});

test("buildProjectStrategy persists selection on qualityTeam/efficientTeam rows and strategy-level providerCapacity", () => {
  const { strategy, providerCapacity } = dfdWalk();
  assert.deepEqual(strategy.providerCapacity, providerCapacity);
  for (const team of [strategy.qualityTeam, strategy.efficientTeam]) {
    assert.ok(team.length > 0);
    for (const row of team) {
      assert.ok(row.selection && Array.isArray(row.selection.evaluated), `${row.role} persisted selection`);
    }
  }
  const claudeSeen = strategy.qualityTeam.some((row) => row.selection.evaluated.some((c) => c.adapterId === "claude"));
  assert.ok(claudeSeen, "Claude candidates and their causes are visible in the saved strategy");
  const reviewer = strategy.qualityTeam.find((row) => row.role === "Reviewer");
  if (reviewer) assert.ok(reviewer.selection.evaluated.length > 1);
});

test("a persisted strategy round-trips selection; an old file without selection still reads", async () => {
  const homeDir = await mkdtemp(join(tmpdir(), "kairo-home-"));
  const projectRoot = await mkdtemp(join(tmpdir(), "kairo-project-"));
  const { strategy } = dfdWalk();
  await writeProjectStrategy(homeDir, projectRoot, strategy);
  const read = await readProjectStrategy(homeDir, projectRoot);
  // The preserved fixture still names legacy roles. Reading intentionally
  // expands those entries but must preserve every selection evidence value.
  const normalized = normalizeRoleDocument(strategy);
  assert.deepEqual(read.qualityTeam.map(r => r.role), normalized.qualityTeam.map(r => r.role));
  assert.deepEqual(read.qualityTeam.map((r) => r.selection), normalized.qualityTeam.map((r) => r.selection));
  assert.deepEqual(read.providerCapacity, strategy.providerCapacity);

  const oldRoot = await mkdtemp(join(tmpdir(), "kairo-project-"));
  const dir = join(harnessHomePaths(homeDir).sessionsDir, projectKeyForPath(oldRoot));
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "project-strategy.json"), JSON.stringify({
    schema: "kairo.project-strategy/v1", status: "suggested", profileFingerprint: "old",
    qualityTeam: [{ role: "Architect", model: { adapterId: "codex", modelId: "x" }, reason: null }], efficientTeam: []
  }));
  const old = await readProjectStrategy(homeDir, oldRoot);
  assert.equal(old.profileFingerprint, "old");
  assert.equal(old.qualityTeam[0].selection, undefined);
});
