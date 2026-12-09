import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { buildStandardTeam, openRouterFetchedAt, openRouterRows, orderRole } from "../scripts/build-standard-team.mjs";
import { validateStandardTeam, standardTeamRoleIds, shippedStandardTeam, STANDARD_TEAM_FILE } from "../src/global/intelligence/standard-team.js";
import { createHash } from "node:crypto";
import { ROLE_REGISTRY, isModelCompatibleWithRole } from "../src/global/intelligence/role-registry.js";
import { scoreAvailableModels } from "../src/global/intelligence/model-intelligence.js";
import { frontierEvidence } from "../src/global/intelligence/frontier-reference.js";

// S6 maintainer script. Offline fixtures only; the script never reads the home directory, the network or git history.
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const fixture = name => join(root, "test/fixtures/standard-team", name);
const args = ["scripts/build-standard-team.mjs", "--aa", fixture("aa.json"), "--openrouter", fixture("openrouter.json"), "--catalog", fixture("catalog.json")];
const run = extra => execFileSync(process.execPath, [...args, ...extra], { cwd: root, encoding: "utf8" });

// Step 4: roles whose catalog is "available" (Researcher, Change Verifier) are unseated responsibilities. They get no standard
// model list ("no default models"), so the standard team covers the standard-eligible roles, not the whole registry.
const STANDARD_ROLES = Object.entries(ROLE_REGISTRY).filter(([, entry]) => entry.catalog !== "available").map(([role]) => role);
// sha256 of the shipped src/global/intelligence/standard-team.json at step 4. Step 4 must not change it; a deliberate maintainer
// rebuild (scripts/build-standard-team.mjs --write) updates this pin in the same commit.
const SHIPPED_SHA256 = "d95298bc34800dc83d93b3429a4b8569c17d7f7ae825f1d2494f30888a2f75e6";

test("the standard team ids are the standard-eligible roles: available roles are excluded, every other role stays, in registry order", () => {
  const ids = standardTeamRoleIds();
  assert.deepEqual(ids, STANDARD_ROLES);
  assert.equal(ids.length, 23);
  for (const role of ["Researcher", "Change Verifier"]) {
    assert.equal(ROLE_REGISTRY[role].catalog, "available");
    assert.equal(ids.includes(role), false, role);
  }
  assert.deepEqual(Object.keys(ROLE_REGISTRY).filter(role => !ids.includes(role)), Object.entries(ROLE_REGISTRY).filter(([, entry]) => entry.catalog === "available").map(([role]) => role));
});

test("the build script lists no available role, and a standard team that names one is refused", () => {
  const document = JSON.parse(run([]));
  assert.equal(Object.hasOwn(document.roles, "Researcher"), false);
  assert.equal(Object.hasOwn(document.roles, "Change Verifier"), false);
  const withAvailable = { ...document, roles: { ...document.roles, Researcher: [{ adapterId: "codex", modelId: "m" }] } };
  const verdict = validateStandardTeam(withAvailable);
  assert.equal(verdict.valid, false);
  assert.match(verdict.errors.join(" "), /unknown role id "Researcher"/);
});

test("the shipped standard team is unchanged byte for byte and covers exactly the standard-eligible roles", () => {
  assert.equal(createHash("sha256").update(readFileSync(STANDARD_TEAM_FILE)).digest("hex"), SHIPPED_SHA256);
  assert.deepEqual(Object.keys(shippedStandardTeam().roles), STANDARD_ROLES);
});

test("the script is deterministic on a fixture and its output validates against every standard-eligible role of the registry", () => {
  const first = run([]);
  assert.equal(run([]), first, "same inputs, same output");
  const document = JSON.parse(first);
  assert.deepEqual(validateStandardTeam(document), { valid: true, errors: [] });
  assert.deepEqual(Object.keys(document.roles), STANDARD_ROLES);
  assert.equal(document.generatedAt, "2026-11-14T10:00:00.000Z");
  assert.equal(document.version, "2026.11.14");
  // The raw response and the stored snapshot format give the same document.
  const rows = openRouterRows(JSON.parse(readFileSync(fixture("openrouter.json"), "utf8")));
  assert.deepEqual(openRouterRows({ rows }), rows);
  const direct = buildStandardTeam({ aaSnapshot: JSON.parse(readFileSync(fixture("aa.json"), "utf8")), openRouterRows: rows,
    catalog: JSON.parse(readFileSync(fixture("catalog.json"), "utf8")) });
  assert.deepEqual(direct, document);
  // Only the ordered selection: no scores, no benchmark names.
  assert.deepEqual([...new Set(Object.values(document.roles).flat().flatMap(entry => Object.keys(entry)))].sort(), ["adapterId", "modelId"]);
});

test("the script never lists a frontier model for a labor role and writes the data file only with --write", () => {
  const document = JSON.parse(run([]));
  const aa = JSON.parse(readFileSync(fixture("aa.json"), "utf8")).models;
  const catalog = JSON.parse(readFileSync(fixture("catalog.json"), "utf8"));
  const candidates = scoreAvailableModels(Object.entries(catalog).map(([adapterId, ids]) => ({ adapterId, models: ids.map(id => ({ id })) })), aa);
  const frontier = new Set(candidates.filter(model => frontierEvidence(model, candidates).status === "frontier").map(model => model.modelId));
  assert.ok(frontier.size > 0, "the fixture holds frontier models");
  const labor = Object.entries(ROLE_REGISTRY).filter(([role, entry]) => entry.class === "labor" && STANDARD_ROLES.includes(role)).map(([role]) => role);
  assert.ok(labor.includes("Builder"));
  for (const role of labor) {
    assert.equal(document.roles[role].some(entry => frontier.has(entry.modelId)), false, `${role} lists no frontier model`);
  }
  assert.ok(document.roles["Frontier Authority"].every(entry => frontier.has(entry.modelId)), "an authority role lists only frontier models");
  const scratch = mkdtempSync(join(tmpdir(), "standard-team-build-"));
  try {
    const out = join(scratch, "standard-team.json");
    run(["--out", out]);
    assert.equal(existsSync(out), false, "no --write, no file");
    run(["--out", out, "--write", "--version", "2099.01.01"]);
    assert.equal(JSON.parse(readFileSync(out, "utf8")).version, "2099.01.01");
  } finally { rmSync(scratch, { recursive: true, force: true }); }
});

// ---- ordering tiers (A: evidenced and floor-qualified, cheapest first; B: partial or below floor; C: no fit) ----------------

const tiers = () => buildStandardTeam({ aaSnapshot: JSON.parse(readFileSync(fixture("aa-tiers.json"), "utf8")), openRouterRows: [],
  catalog: JSON.parse(readFileSync(fixture("catalog-tiers.json"), "utf8")) });
const listed = (document, role) => document.roles[role].map(entry => entry.modelId);

test("tier A: a cheap and an expensive model that both qualify for a labor role are listed cheapest first, even when the expensive one fits better", () => {
  const order = listed(tiers(), "Explorer");
  assert.ok(order.indexOf("t-cheap") < order.indexOf("t-pricey"), order.join(", "));
  assert.equal(order[0], "t-cheap");
});

test("tier B: a model without a gap is listed before a model with a gap, whatever the cost", () => {
  const order = listed(tiers(), "Reviewer");
  assert.ok(order.indexOf("r-full") < order.indexOf("r-gap"), order.join(", "));
});

test("tier C: models with no usable fit follow the others, and unknown cost sorts last", () => {
  const order = listed(tiers(), "Explorer");
  assert.ok(order.indexOf("t-priced-only") > order.indexOf("t-pricey"), "no fit follows every model with a fit");
  assert.ok(order.indexOf("t-priced-only") < order.indexOf("t-unknown"), "known cost before unknown cost, although the catalog lists the unknown one first");
  assert.equal(order.at(-1), "t-unknown");
});

test("the authority role is ordered by fit, not by cost", () => {
  const order = listed(tiers(), "Frontier Authority");
  assert.deepEqual(order, ["f-strong", "f-weak"]);
});

test("the tiered output is deterministic", () => {
  const cli = () => execFileSync(process.execPath, ["scripts/build-standard-team.mjs", "--aa", fixture("aa-tiers.json"), "--openrouter", fixture("openrouter-empty.json"), "--catalog", fixture("catalog-tiers.json")], { cwd: root, encoding: "utf8" });
  assert.equal(cli(), cli());
  assert.deepEqual(JSON.parse(cli()), tiers());
});

// ---- capability order for leadership and review roles (owner decision "vamos con B") -----------------------------------------

const lead = () => { const audit = {}; const document = buildStandardTeam({ aaSnapshot: JSON.parse(readFileSync(fixture("aa-lead.json"), "utf8")), openRouterRows: [],
  catalog: JSON.parse(readFileSync(fixture("catalog-lead.json"), "utf8")), audit }); return { document, audit }; };

test("a review role lists a stronger, more expensive model that is not frontier-priced before a weaker, cheaper one", () => {
  const { audit } = lead();
  assert.equal(ROLE_REGISTRY.Reviewer.independentReview, true);
  const rows = audit.Reviewer.filter(row => row.tier === "A").map(row => row.modelId);
  assert.ok(rows.indexOf("l-high-ok") < rows.indexOf("l-low-ok"), rows.join(", "));
  const cost = id => audit.Reviewer.find(row => row.modelId === id).cost;
  assert.ok(cost("l-high-ok") > cost("l-low-ok"));
});

test("a frontier-priced model with the highest intelligence index is listed after every other tier A model of a review role", () => {
  const { audit } = lead();
  const tierA = audit.Reviewer.filter(row => row.tier === "A");
  assert.ok(tierA.length >= 5);
  assert.equal(tierA.at(-1).modelId, "l-top", tierA.map(row => row.modelId).join(", "));
});

test("in a capability-first role a current model with a higher intelligence index and a lower fit is listed before an older model with a lower index and a higher fit", () => {
  const rows = lead().audit.Reviewer;
  const fit = id => rows.find(row => row.modelId === id).fit;
  assert.ok(fit("l-new") < fit("l-old"), "the fixture gives the older model the higher fit");
  const order = rows.filter(row => row.tier === "A").map(row => row.modelId);
  assert.deepEqual(order, ["l-new", "l-high-ok", "l-low-ok", "l-old", "l-noindex", "l-top"]);
});

test("a tier A model without an intelligence index sorts after the indexed ones and before the frontier-priced ones", () => {
  const order = lead().audit.Reviewer.filter(row => row.tier === "A").map(row => row.modelId);
  assert.ok(order.indexOf("l-noindex") > order.indexOf("l-old") && order.indexOf("l-noindex") < order.indexOf("l-top"), order.join(", "));
});

test("orderRole puts a cell lead or review role's tier A by fit and an execution role's by cost, demanding-band models last", () => {
  const entry = (id, fit, cost, demanding = false, position = 0) => ({ model: { modelId: id }, tier: "A", fit, cost, gap: false, demanding, position });
  const entries = [entry("cheap", 0.6, 1, false, 0), entry("strong", 0.7, 20, false, 1), entry("top", 0.9, 100, true, 2), entry("tie-dear", 0.7, 30, false, 3)];
  assert.deepEqual(orderRole(entries, false, true).map(row => row.model.modelId), ["strong", "tie-dear", "cheap", "top"], "without an index: fit, then cost");
  const indexed = [{ ...entries[0], index: 80 }, { ...entries[1], index: 70 }, { ...entries[2], index: 95 }, { ...entries[3], index: 80 }];
  assert.deepEqual(orderRole(indexed, false, true).map(row => row.model.modelId), ["tie-dear", "cheap", "strong", "top"], "index first, tie by fit, demanding last");
  assert.deepEqual(orderRole(entries, false, false).map(row => row.model.modelId), ["cheap", "strong", "tie-dear", "top"]);
  assert.equal(ROLE_REGISTRY["Technical Lead"].cellLead, true);
});

test("an execution role keeps cheapest first on the same fixture", () => {
  assert.equal(ROLE_REGISTRY["Test Designer"].independentReview, undefined);
  assert.equal(ROLE_REGISTRY["Test Designer"].cellLead, false);
  const rows = lead().audit["Test Designer"].filter(row => row.tier === "A").map(row => row.modelId);
  assert.deepEqual(rows, ["l-low-ok", "l-noindex", "l-old", "l-high-ok", "l-new", "l-top"]);
});

test("the authority role is still ordered by fit on the capability fixture, and the capability output is deterministic", () => {
  const { document, audit } = lead();
  const fits = audit["Frontier Authority"].map(row => row.fit);
  assert.deepEqual(fits, [...fits].sort((a, b) => b - a));
  assert.deepEqual(JSON.stringify(lead().document), JSON.stringify(document));
});

test('class-only regeneration preserves maintained order and applies the new catalog class without inventing scores', () => {
  const document = {
    schemaVersion: 1, version: 'test', generatedAt: '2026-11-14T00:00:00.000Z', source: 'Kairo maintainers',
    roles: {
      Builder: [{ adapterId: 'claude', modelId: 'claude-fable-5-1' }, { adapterId: 'claude', modelId: 'claude-haiku-4-5' }],
      Reviewer: [{ adapterId: 'claude', modelId: 'claude-fable-5-1' }, { adapterId: 'claude', modelId: 'claude-haiku-4-5' }],
      'Frontier Authority': [{ adapterId: 'codex', modelId: 'gpt-6.1-sol' }, { adapterId: 'codex', modelId: 'gpt-6-astra' }]
    }
  };
  // A public script mode is needed when raw third-party evidence is not shipped.
  const scratch = mkdtempSync(join(tmpdir(), 'standard-team-reclassify-'));
  console.log(`scratch: ${scratch}`);
  const source = join(scratch, 'source.json');
  // Fixtures stay in the system temporary directory, never in the worktree.
  writeFileSync(source, JSON.stringify(document));
  const output = execFileSync(process.execPath, ['scripts/build-standard-team.mjs', '--reclassify', source], { cwd: root, encoding: 'utf8' });
  const actual = JSON.parse(output);
  assert.deepEqual(actual.roles.Builder, [document.roles.Builder[1]]);
  assert.deepEqual(actual.roles.Reviewer, [...document.roles.Reviewer].reverse());
  assert.deepEqual(actual.roles['Frontier Authority'], [document.roles['Frontier Authority'][1]]);
  assert.equal(actual.version, 'test');
});

test('the shipped lists obey catalog-price compatibility and put frontier resources last', () => {
  const document = JSON.parse(readFileSync(join(root, 'src/global/intelligence/standard-team.json'), 'utf8'));
  const catalog = Object.values(document.roles).flat();
  for (const [role, rows] of Object.entries(document.roles)) {
    let sawFrontier = false;
    for (const row of rows) {
      const frontier = frontierEvidence(row, catalog).status === 'frontier';
      assert.equal(isModelCompatibleWithRole(row, role, catalog), true, `${role}: ${row.modelId}`);
      assert.ok(!sawFrontier || frontier, `${role}: frontier resources must follow non-frontier resources`);
      sawFrontier ||= frontier;
    }
  }
});

test('class-only regeneration rejects evidence-build flags before writing anything', () => {
  const source = join(root, 'src/global/intelligence/standard-team.json');
  for (const flag of ['--aa', '--openrouter', '--catalog']) {
    assert.throws(() => execFileSync(process.execPath, ['scripts/build-standard-team.mjs', '--reclassify', source, flag, 'unused', '--write'],
      { cwd: root, encoding: 'utf8', stdio: 'pipe' }), /cannot be combined/);
  }
});

// ---- evaluation metadata: what the script passes to each source (M1) ---------------------------------------------------------
// The registry the build fills is internal; `audit.registry` exposes it (the one additive seam) so the rows can be inspected.
const evaluationRows = (options = {}) => {
  const aaSnapshot = { ...JSON.parse(readFileSync(fixture("aa.json"), "utf8")), ...(options.aaFetchedAt === undefined ? {} : { fetchedAt: options.aaFetchedAt }) };
  if (options.aaFetchedAt === null) delete aaSnapshot.fetchedAt;
  const rows = [
    { model_permaslug: "fx-claude-mid", source: "openrouter", benchmark_type: "gpqa_diamond", accuracy: 0.7 },
    { model_permaslug: "fx-codex-mid", source: "design-arena", arena: "models", category: "codecategories", win_rate: 61 }
  ];
  const audit = {};
  buildStandardTeam({ aaSnapshot, openRouterRows: rows, catalog: JSON.parse(readFileSync(fixture("catalog.json"), "utf8")),
    generatedAt: options.generatedAt ?? null, ...(options.openRouterFetchedAt === undefined ? {} : { openRouterFetchedAt: options.openRouterFetchedAt }), audit });
  const collect = source => {
    const found = [];
    for (const identity of audit.registry.listIdentities?.() ?? []) {
      for (const row of audit.registry.getEvidence(identity.id)) if (row.source === source) found.push(row);
    }
    return found;
  };
  return { aa: collect("artificial-analysis-free"), openrouter: collect("openrouter-benchmarks:openrouter"), arena: collect("openrouter-benchmarks:design-arena") };
};

test("the script gives Artificial Analysis rows the snapshot's own read time as retrieved, never the generation date", () => {
  const { aa } = evaluationRows({ generatedAt: "2026-12-01T00:00:00.000Z" });
  assert.ok(aa.length > 0, "Artificial Analysis rows exist");
  for (const row of aa) {
    assert.equal(row.date, "2026-12-01T00:00:00.000Z", "the legacy row date is the stamp, as before");
    assert.equal(row.evaluation.dates.retrieved, "2026-11-14T10:00:00.000Z");
  }
  const defaulted = evaluationRows({}).aa;
  for (const row of defaulted) { assert.equal(row.date, "2026-11-14T10:00:00.000Z"); assert.equal(row.evaluation.dates.retrieved, "2026-11-14T10:00:00.000Z"); }
});

test("a snapshot without fetchedAt and a generation date leaves the Artificial Analysis retrieved date null", () => {
  const { aa } = evaluationRows({ aaFetchedAt: null, generatedAt: "2026-12-01T00:00:00.000Z" });
  assert.ok(aa.length > 0);
  for (const row of aa) {
    assert.equal(row.date, "2026-12-01T00:00:00.000Z");
    assert.equal(row.evaluation.dates.retrieved, null);
  }
});

test("the script gives OpenRouter rows their own read time as retrieved, null without one, never the generation or the Artificial Analysis time", () => {
  const supplied = evaluationRows({ generatedAt: "2026-12-01T00:00:00.000Z", openRouterFetchedAt: "2026-11-20T08:00:00.000Z" });
  const none = evaluationRows({ generatedAt: "2026-12-01T00:00:00.000Z" });
  for (const [kind, expected] of [[supplied, "2026-11-20T08:00:00.000Z"], [none, null]]) {
    const rows = [...kind.openrouter, ...kind.arena];
    assert.equal(rows.length, 2, "one row per OpenRouter source");
    for (const row of rows) {
      assert.equal(row.date, "2026-12-01T00:00:00.000Z", "the legacy row date is the stamp, as before");
      assert.equal(row.evaluation.dates.retrieved, expected);
    }
  }
});

test("the script reads the OpenRouter read time from the stored snapshot's own fetchedAt and the standard team document is unchanged", () => {
  const snapshotPath = join(mkdtempSync(join(tmpdir(), "standard-team-openrouter-")), "snapshot.json");
  try {
    const raw = JSON.parse(readFileSync(fixture("openrouter.json"), "utf8"));
    writeFileSync(snapshotPath, JSON.stringify({ fetchedAt: "2026-11-20T08:00:00.000Z", rows: raw.data }));
    const withSnapshot = execFileSync(process.execPath, ["scripts/build-standard-team.mjs", "--aa", fixture("aa.json"), "--openrouter", snapshotPath, "--catalog", fixture("catalog.json")], { cwd: root, encoding: "utf8" });
    assert.equal(withSnapshot, run([]), "the document does not depend on the read time");
    assert.equal(openRouterFetchedAt({ fetchedAt: "2026-11-20T08:00:00.000Z", rows: raw.data }), "2026-11-20T08:00:00.000Z");
    for (const document of [raw, { rows: raw.data }, { fetchedAt: 5, rows: [] }, { fetchedAt: "", rows: [] }, null, undefined]) assert.equal(openRouterFetchedAt(document), null);
  } finally { rmSync(dirname(snapshotPath), { recursive: true, force: true }); }
});
