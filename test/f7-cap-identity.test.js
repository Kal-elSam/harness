import test from "node:test";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { buildAiTeam, buildEfficientTeam } from "../src/global/intelligence/model-intelligence.js";
import { buildProjectStrategy } from "../src/global/team/project-strategy.js";
import { ROLE_REGISTRY } from "../src/global/intelligence/role-registry.js";
import { capIdentity, normalizeModelId } from "../src/global/intelligence/model-identity-equivalence.js";

// F7: the two-roles-per-model cap counts one physical model once, whatever mix of dated and undated ids names it.
const eligibility = { claude: { ok: true }, codex: { ok: true } };
const row = (adapterId, modelId, score, price = 2) => ({ adapterId, modelId, intelligenceIndex: score, codingIndex: score, agenticIndex: score,
  priceInputPerMTok: price / 2, priceOutputPerMTok: price / 2, accessMode: "automatic" });
const capacity = { claude: { quotaRemainingPercent: 90, quotaPaceFactor: 1 }, codex: { quotaRemainingPercent: 90, quotaPaceFactor: 1 } };
const CODING = ["coding", "agenticExecution"];
const ROLES = ["Builder", "Deliverer", "Test Runner", "Explorer", "Debugger (fix)", "Documenter"];
const rolesOf = names => Object.fromEntries(names.map(name => [name, { required: CODING }]));
const quality = (models, names = ROLES, options = {}) => buildAiTeam(models, eligibility, null, rolesOf(names), { providerCapacity: capacity, ...options });
const efficient = (models, names = ROLES, options = {}) => buildEfficientTeam(models, eligibility, null,
  { providerCapacity: capacity, roleCapabilities: rolesOf(names), ...options });
const BUILDS = { quality, efficient };

const bucketCounts = (team, models) => {
  const counts = new Map();
  for (const entry of team) {
    const model = entry.primary ?? entry.model;
    if (!model) continue;
    const key = capIdentity(model, models);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
};
const maxBucket = (team, models) => Math.max(0, ...bucketCounts(team, models).values());
const seated = (team) => team.filter(entry => (entry.primary ?? entry.model)).length;

const UNDATED = "claude-haiku-4-5";
const DATED = "claude-haiku-4-5-20251001";
const DATED2 = "claude-haiku-4-5-20260301";

for (const [mode, build] of Object.entries(BUILDS)) {
  test(`${mode}: F7 an undated and a dated id of one model share the cap of two`, () => {
    const models = [row("claude", UNDATED, 70), row("claude", DATED, 70)];
    const team = build(models);
    assert.ok(maxBucket(team, models) <= 2, JSON.stringify([...bucketCounts(team, models)]));
    assert.equal(seated(team), 2);
  });

  test(`${mode}: F7 three ids of one alias (an ambiguous alias) share one cap bucket`, () => {
    const models = [row("claude", UNDATED, 70), row("claude", DATED, 70), row("claude", DATED2, 70)];
    const team = build(models);
    assert.ok(maxBucket(team, models) <= 2, JSON.stringify([...bucketCounts(team, models)]));
    assert.equal(seated(team), 2);
  });

  test(`${mode}: F7 a dated id with its base absent from the catalog keeps its own cap, and so does a second date`, () => {
    const models = [row("claude", DATED, 70), row("claude", DATED2, 70)];
    const team = build(models);
    assert.equal(seated(team), 4);
    assert.ok(maxBucket(team, models) <= 2);
  });

  test(`${mode}: F7 different versions never share a cap bucket`, () => {
    const models = [row("claude", "claude-opus-5", 70), row("claude", "claude-opus-5-6", 70)];
    const team = build(models);
    assert.equal(seated(team), 4);
    assert.deepEqual([...bucketCounts(team, models).values()].sort(), [2, 2]);
  });

  test(`${mode}: F7 codex ids (no dated forms) and the strictModelCap false legacy option keep the cap of two`, () => {
    const models = [row("codex", "gpt-6-sol", 70), row("codex", "gpt-6.2-sol", 70)];
    for (const options of [{}, { strictModelCap: true }, { strictModelCap: false }]) {
      const team = build(models, ROLES, options);
      assert.equal(seated(team), 4, JSON.stringify(options));
      assert.ok(maxBucket(team, models) <= 2);
    }
    const pair = [row("claude", UNDATED, 70), row("claude", DATED, 70)];
    for (const options of [{ strictModelCap: false }, { strictModelCap: true }]) {
      const team = build(pair, ROLES, options);
      assert.ok(maxBucket(team, pair) <= 2, JSON.stringify(options));
    }
  });

  test(`${mode}: F7 the selection trace reports the cap identity of a merged id and leaves the unmerged shape alone`, () => {
    const models = [row("claude", UNDATED, 70), row("claude", DATED, 70)];
    const team = build(models, ["Builder", "Deliverer"]);
    const rows = team.flatMap(entry => entry.selection?.evaluated ?? []);
    const dated = rows.find(item => item.modelId === DATED);
    assert.equal(dated.capIdentity, UNDATED);
    const plain = build([row("claude", "claude-opus-5", 70), row("claude", "claude-opus-5-6", 70)], ["Builder", "Deliverer"]);
    for (const item of plain.flatMap(entry => entry.selection?.evaluated ?? [])) assert.equal(Object.hasOwn(item, "capIdentity"), false);
  });
}

test("F7 a mixed pool keeps the cap on the merged model and still uses the others", () => {
  const models = [row("claude", UNDATED, 80), row("claude", DATED, 80), row("claude", "claude-sonnet-5-5", 75, 12), row("codex", "gpt-6-sol", 70, 6)];
  for (const build of Object.values(BUILDS)) {
    const team = build(models);
    assert.ok(maxBucket(team, models) <= 2, JSON.stringify([...bucketCounts(team, models)]));
    assert.equal(seated(team), ROLES.length);
  }
});

// Composition search and repair: a project team through buildProjectStrategy uses the greedy pass, the composition repair and the backups.
const roleCatalog = { registry: { ...ROLE_REGISTRY, "Test Author": { ...ROLE_REGISTRY["Test Designer"] }, "Docs Writer": { ...ROLE_REGISTRY.Documenter } } };
const PROJECT_ROLES = ["Explorer", "Architect", "Debugger (fix)", "Test Author", "Docs Writer", "Refactorer"];
const strategy = (models, names = PROJECT_ROLES) => buildProjectStrategy({ fingerprint: "f7",
  roleRequirements: names.map(role => ({ role, capabilities: ["reasoning", "coding"] })) },
{ roleCatalog, scoredAll: models, teamProviders: [...new Set(models.map(model => model.adapterId))], eligibility,
  orchestrator: { source: "host", model: { adapterId: "claude", modelId: "claude-opus-5-5" } } }, { model: models[0] });
const projectRow = (modelId, score = 90, adapterId = "claude") => ({ adapterId, modelId, intelligenceIndex: Math.min(score, 54.4), codingIndex: score,
  gpqa: score / 100, hle: score / 100, priceInputPerMTok: 1, priceOutputPerMTok: 1, accessMode: "automatic" });
const bucketsOfProject = (team, models) => {
  const counts = new Map();
  for (const entry of team) {
    if (!entry.model) continue;
    const key = capIdentity(entry.model, models);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
};

test("F7 project composition and repair never seat more than two roles on one cap bucket", () => {
  const cases = {
    pair: [projectRow(UNDATED), projectRow(DATED)],
    ambiguous: [projectRow(UNDATED), projectRow(DATED), projectRow(DATED2)],
    pairAndOther: [projectRow(UNDATED), projectRow(DATED), projectRow("claude-sonnet-5-5", 80)],
    otherVersions: [projectRow("claude-opus-5"), projectRow("claude-opus-5-5")]
  };
  for (const [name, models] of Object.entries(cases)) {
    const result = strategy(models);
    for (const [kind, team] of [["projectTeam", result.projectTeam], ["qualityTeam", result.qualityTeam], ["efficientTeam", result.efficientTeam]]) {
      for (const [key, count] of bucketsOfProject(team, models)) assert.ok(count <= 2, `${name}/${kind}: ${key} holds ${count}`);
    }
  }
  const pair = strategy(cases.pair);
  assert.equal(pair.projectTeam.filter(entry => entry.model).length, 2, "the pair is one model: two seats, four incomplete");
  const other = strategy(cases.otherVersions);
  assert.equal(other.projectTeam.filter(entry => entry.model).length, 4, "two real versions are two models: four seats");
});

// Property over the S41 fixture: no team of any scenario (team builders and all three strategy teams) seats more than two roles on one cap bucket.
test("F7 property: no fixture team seats more than two roles on one cap bucket, and a pool without a dated pair keeps plain ids", () => {
  const golden = JSON.parse(readFileSync(new URL("./fixtures/role-registry-golden.json", import.meta.url)));
  const catalog = golden.inputs.models;
  let teams = 0;
  for (const scenario of golden.expected) {
    const all = [scenario.quality, scenario.efficient, ...scenario.strategies.flatMap(item => [item.projectTeam, item.qualityTeam, item.efficientTeam])];
    for (const team of all) {
      teams++;
      for (const [key, count] of bucketsOfProject(team.map(entry => ({ model: entry.primary ?? entry.model })), catalog)) assert.ok(count <= 2, `${key} holds ${count}`);
    }
  }
  assert.ok(teams >= 20);
  const withoutDated = catalog.filter(model => model.modelId !== DATED);
  for (const model of withoutDated) assert.equal(capIdentity(model, withoutDated), normalizeModelId(model.modelId));
});

// Deterministic generated pools with dated and undated twins of one model, across both builders and the legacy option.
test("F7 property: generated pools with dated twins never exceed two roles per cap bucket", () => {
  let seed = 7;
  const next = () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296;
  const bases = ["claude-haiku-4-5", "claude-sonnet-5-5", "claude-opus-5-6", "claude-haiku-5-5"];
  for (let round = 0; round < 25; round++) {
    const models = [];
    for (const base of bases) {
      if (next() < .3) continue;
      const score = 50 + Math.floor(next() * 40);
      const variants = [[base, true], [`${base}-20251001`, next() < .6], [`${base}-20260301`, next() < .25]].filter(([, on]) => on);
      for (const [id] of variants) models.push(row("claude", id, score, 2 + Math.floor(next() * 20)));
    }
    if (next() < .5) models.push(row("codex", "gpt-6-sol", 60 + Math.floor(next() * 20), 8));
    if (!models.length) continue;
    for (const build of Object.values(BUILDS)) for (const options of [{}, { strictModelCap: false }]) {
      const team = build(models, ROLES, options);
      assert.ok(maxBucket(team, models) <= 2, `round ${round}: ${JSON.stringify([...bucketCounts(team, models)])}`);
    }
  }
});

// Standard seats (the backup path for roles evidence cannot fill) use the same cap identity.
test("F7 standard seats share the cap of two across a dated and an undated id", () => {
  const unscored = modelId => ({ adapterId: "claude", modelId, evidenceStatus: "unscored", accessMode: "automatic" });
  const models = [unscored(UNDATED), unscored(DATED)];
  const standardTeam = { schemaVersion: 1, version: "f7", generatedAt: "2026-01-01T00:00:00Z", source: "test",
    roles: Object.fromEntries(ROLES.map(role => [role, [{ adapterId: "claude", modelId: UNDATED }, { adapterId: "claude", modelId: DATED }]])) };
  for (const build of Object.values(BUILDS)) {
    const team = build(models, ROLES, { standardTeam, providerCapacity: { claude: { quotaRemainingPercent: 90, quotaPaceFactor: 1 } } });
    assert.ok(team.length > 0 && team.every(entry => entry.standard), "the seats are standard seats");
    assert.ok(maxBucket(team, models) <= 2, JSON.stringify([...bucketCounts(team, models)]));
  }
});
