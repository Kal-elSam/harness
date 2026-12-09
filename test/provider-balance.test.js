import test from "node:test";
import assert from "node:assert/strict";
import { buildAiTeam as buildAiTeamPolicy, buildEfficientTeam as buildEfficientTeamPolicy } from "../src/global/intelligence/model-intelligence.js";
import { LEGACY_DEFAULT_ROLE_CAPABILITIES } from "./helpers/legacy-default-team.js";
// S4 flipped the default team to the v2 roles; these fixtures pin the legacy role set so the selection mechanics they assert stay unchanged.
const buildAiTeam = (models, eligibility, registry, capabilities = LEGACY_DEFAULT_ROLE_CAPABILITIES, options) => buildAiTeamPolicy(models, eligibility, registry, capabilities, options);
const buildEfficientTeam = (models, eligibility, registry, options = {}) => buildEfficientTeamPolicy(models, eligibility, registry, { roleCapabilities: LEGACY_DEFAULT_ROLE_CAPABILITIES, ...options });
import { buildProviderCapacity } from "../src/global/intelligence/subscription-pressure-source.js";
import { buildProjectStrategy } from "../src/global/team/project-strategy.js";

// Synthetic scores/prices, deliberately far apart in cost but close in aptitude.
const roles = Object.fromEntries(["Explorer", "Test Runner", "Builder", "Reviewer", "Debugger (fix)", "Architect"]
  .map(role => [role, { required: ["reasoning"] }]));
// L126: with the hard cap of two roles per model, one model per provider cannot seat six roles. Each provider gets near-equal
// siblings (same scores and prices as its first row) so the six roles fit; rows[0] and rows[1] keep their old values.
const rows = [
  { adapterId: "codex", modelId: "cheap", intelligenceIndex: 50, gpqa: .80, hle: .80, priceInputPerMTok: .01, priceOutputPerMTok: .01 },
  { adapterId: "claude", modelId: "costly", intelligenceIndex: 49, gpqa: .79, hle: .79, priceInputPerMTok: 10, priceOutputPerMTok: 10 },
  { adapterId: "codex", modelId: "cheap-b", intelligenceIndex: 50, gpqa: .80, hle: .80, priceInputPerMTok: .01, priceOutputPerMTok: .01 },
  { adapterId: "claude", modelId: "costly-b", intelligenceIndex: 49, gpqa: .79, hle: .79, priceInputPerMTok: 10, priceOutputPerMTok: 10 },
  { adapterId: "claude", modelId: "costly-c", intelligenceIndex: 49, gpqa: .79, hle: .79, priceInputPerMTok: 10, priceOutputPerMTok: 10 }
];
const eligibility = { codex: { ok: true }, claude: { ok: true } };
const capacity = (codex = 80, claude = 80) => ({
  codex: { quotaRemainingPercent: codex, quotaPaceFactor: 1 },
  claude: { quotaRemainingPercent: claude, quotaPaceFactor: 1 }
});
const builders = {
  quality: (models, providerCapacity) => buildAiTeam(models, eligibility, null, roles, { providerCapacity }),
  efficient: (models, providerCapacity) => buildEfficientTeam(models, eligibility, null, { roleCapabilities: roles, providerCapacity })
};
const counts = team => team.reduce((result, entry) => {
  if (entry.primary) result[entry.primary.adapterId] = (result[entry.primary.adapterId] ?? 0) + 1;
  return result;
}, {});
// Relative work volume per role (S22): balance is measured in work, not role count.
const VOLUME = { Builder: 1, "Test Runner": .6, Explorer: .5, "Debugger (fix)": .3, Architect: .2, Reviewer: .2 };
const volumes = team => team.reduce((result, entry) => {
  if (entry.primary) result[entry.primary.adapterId] = (result[entry.primary.adapterId] ?? 0) + VOLUME[entry.role];
  return result;
}, {});
const independent = team => assert.notEqual(team.find(row => row.role === "Reviewer").primary?.adapterId,
  team.find(row => row.role === "Builder").primary?.adapterId);

for (const [name, build] of Object.entries(builders)) {
  test(`${name}: equal quota balances work while keeping Builder and fix on one provider`, () => {
    const team = build(rows, capacity());
    assert.deepEqual(counts(team), { codex: 4, claude: 2 });
    assert.equal(team.find(row => row.role === "Debugger (fix)").primary.adapterId, team.find(row => row.role === "Builder").primary.adapterId);
    independent(team);
    assert.ok(team.every(entry => entry.primary && entry.selection.evaluated
      .find(candidate => candidate.modelId === entry.primary.modelId).gapValue >= .60));
    assert.deepEqual(volumes(team), { codex: 1.5, claude: 1.3 });
    assert.deepEqual(rows.map(row => row.intelligenceIndex), [50, 49, 50, 49, 49], "input models stay unchanged");
  });
  test(`${name}: larger remaining headroom receives more work volume`, () => {
    const team = build(rows, capacity(20, 90));
    assert.ok(volumes(team).claude > volumes(team).codex);
    assert.equal(team.filter(entry => entry.primary).length, 6);
    independent(team);
  });
  test(`${name}: reset pace changes share even with equal remaining quota`, () => {
    const now = Date.UTC(2026, 9, 15, 12);
    const usage = resetsAt => ({ windows: [{ name: "5h", remainingPercent: 80, resetsAt: new Date(resetsAt).toISOString() }] });
    const providerCapacity = buildProviderCapacity({ codex: 80, claude: 80 }, {
      codex: usage(now + 4 * 3600000), claude: usage(now + 3600000)
    }, now);
    assert.equal(providerCapacity.codex.quotaPaceFactor, 1);
    assert.equal(providerCapacity.claude.quotaPaceFactor, 4);
    const team = build(rows, providerCapacity);
    // S22: balance is measured in work volume; an early on-pace Codex window is not in reserve (S23).
    assert.ok(volumes(team).claude > (volumes(team).codex ?? 0), JSON.stringify(volumes(team)));
  });
  test(`${name}: balancing never sacrifices a demanding floor`, () => {
    // 54 sits below every non-light floor (S34 Builder .55, demanding .60), so
    // quota headroom cannot promote it into Builder or a demanding role.
    // L126: three qualified codex rows, so the hard cap leaves room for the five seats the weak claude row cannot take.
    const team = build([rows[0], rows[2], { ...rows[0], modelId: "cheap-c" }, { ...rows[1], intelligenceIndex: 54, gpqa: null, hle: null }], capacity(20, 90));
    for (const role of ["Architect", "Debugger (fix)"]) {
      assert.equal(team.find(entry => entry.role === role).primary.adapterId, "codex");
    }
    // Owner decision 2026-12-07 (independence ladder): the weak claude row still gets no Reviewer; with no other provider qualifying, a
    // different model of the Builder's provider above the floor takes the seat, labelled alternative independence.
    const reviewer = team.find(entry => entry.role === "Reviewer");
    const builder = team.find(entry => entry.role === "Builder");
    assert.equal(reviewer.primary.adapterId, builder.primary.adapterId);
    assert.notEqual(reviewer.primary.modelId, builder.primary.modelId);
    assert.ok(reviewer.selection.evaluated.find(candidate => candidate.modelId === reviewer.primary.modelId).gapValue >= .60);
    assert.match(reviewer.reason, /Independence level: alternative/);
  });
  test(`${name}: exhausted quota receives no roles when qualified alternatives exist`, () => {
    const team = build(rows, capacity(0, 90));
    assert.deepEqual(counts(team), { claude: 5 });
    assert.equal(team.find(entry => entry.role === "Reviewer").primary, null);
  });
  test(`${name}: balancing does not promote unknown quota over known healthy quota`, () => {
    const team = build(rows, { claude: capacity().claude });
    for (const entry of team.filter(entry => entry.role !== "Reviewer")) assert.equal(entry.primary.adapterId, "claude");
    independent(team);
  });
}

test("project teams inherit quota-proportional assignments without replacing the analyst", () => {
  const analyst = { adapterId: "codex", modelId: "manual" };
  const profile = { fingerprint: "balanced", roleRequirements: Object.keys(roles).map(role => ({ role, capabilities: ["reasoning"] })) };
  const strategy = buildProjectStrategy(profile, { scoredAll: rows, eligibility, providerCapacity: capacity() }, { model: analyst });
  for (const team of [strategy.qualityTeam, strategy.efficientTeam]) {
    // L126 re-pin: 3/3 became 4/2, the same split the direct builders give at equal quota (test 1); the hard cap no longer lets the
    // project path hand each provider exactly half through a cap of three.
    assert.deepEqual(counts(team.map(entry => ({ primary: entry.model }))), { codex: 4, claude: 2 });
  }
  assert.deepEqual(strategy.bootstrapAnalyst, analyst);
});

const splitRows = [
  ["codex", "gpt-6-astra", 81, 10, 50],
  ["codex", "gpt-5.6-terra", 80, 2, 12],
  ["codex", "gpt-6.1-sol", 79, 2, 10],
  ["claude", "claude-opus-5-5", 81, 4, 20],
  ["claude", "claude-sonnet-5-5", 80, 2, 10],
  ["claude", "claude-haiku-4-5", 40, 1, 5]
].map(([adapterId, modelId, intelligenceIndex, priceInputPerMTok, priceOutputPerMTok]) =>
  ({ adapterId, modelId,
    // Keep explicit frontier and below-floor cases; labor peers retain their
    // original reasoning aptitude independently of the frontier index.
    intelligenceIndex: intelligenceIndex === 80 ? 50 : intelligenceIndex === 79 ? 49 : intelligenceIndex,
    gpqa: intelligenceIndex / 100, hle: intelligenceIndex / 100,
    priceInputPerMTok, priceOutputPerMTok }));
const splitBuild = (name, roles, providerCapacity, eligible = eligibility, models = splitRows) => name === "quality"
  ? buildAiTeam(models, eligible, null, roles, { providerCapacity })
  : buildEfficientTeam(models, eligible, null, { roleCapabilities: roles, providerCapacity });
const splitRoles = reviews => Object.fromEntries(["Frontend Builder", "Backend Builder", ...reviews]
  .map(role => [role, { required: ["reasoning"] }]));

for (const name of ["quality", "efficient"]) {
  for (const reviews of [["Reviewer"], ["Security Reviewer"], ["Reviewer", "Security Reviewer"]]) {
    for (const preferred of ["codex", "claude"]) {
      test(`split Builders ${name}: reserve independent provider for ${reviews.join('+')} with ${preferred} paced headroom`, () => {
        const providerCapacity = capacity();
        providerCapacity[preferred].quotaPaceFactor = 4;
        const team = splitBuild(name, splitRoles(reviews), providerCapacity);
        for (const role of ["Frontend Builder", "Backend Builder"]) {
          const entry = team.find(row => row.role === role);
          assert.equal(entry.primary?.adapterId, preferred);
          assert.notEqual(entry.primary.modelId, "gpt-6-astra");
          assert.match(entry.reason, /Builder.*provider.*independen.*paced quota headroom/i);
        }
        for (const role of reviews) assert.equal(team.find(row => row.role === role).primary?.adapterId,
          preferred === "codex" ? "claude" : "codex");
      });
    }
  }
  test(`split Builders ${name}: without assigned reviewers Builders still reserve one provider`, () => {
    const team = splitBuild(name, splitRoles([]), capacity());
    assert.equal(new Set(team.map(row => row.primary?.adapterId)).size, 1);
  });
  test(`split Builders ${name}: one enabled provider retains blocked independent reviewers`, () => {
    const team = splitBuild(name, splitRoles(["Reviewer", "Security Reviewer"]), capacity(), { codex: { ok: true }, claude: { ok: false } }, splitRows.filter(row => row.adapterId === "codex"));
    // Owner decision 2026-12-07 (independence ladder): with one enabled provider a different model of the Builders' provider reviews (alternative
    // independence, never a Builder's own model); no explicit security-critical level is set, so the Security Reviewer may do the same.
    const builderModels = ["Frontend Builder", "Backend Builder"].map(role => team.find(row => row.role === role).primary.modelId);
    for (const role of ["Reviewer", "Security Reviewer"]) {
      const entry = team.find(row => row.role === role);
      assert.equal(entry.primary.adapterId, "codex");
      assert.ok(!builderModels.includes(entry.primary.modelId), `${role} is never a Builder's own model`);
      assert.match(entry.reason, /Independence level: alternative/);
    }
    for (const role of ["Frontend Builder", "Backend Builder"]) assert.doesNotMatch(team.find(row => row.role === role).reason, /Builder provider reservation/);
  });
  test(`split Builders ${name}: single Builder retains its existing assignment`, () => {
    const team = splitBuild(name, { Builder: { required: ["reasoning"] }, Reviewer: { required: ["reasoning"] } }, capacity());
    assert.equal(team.find(row => row.role === "Builder").primary.modelId, "claude-sonnet-5-5");
    assert.equal(team.find(row => row.role === "Reviewer").primary.adapterId, "codex");
  });
}

for (const name of ["quality", "efficient"]) {
  test(`split Builders ${name}: equal quotas leave both reviewers an independent provider`, () => {
    const team = splitBuild(name, splitRoles(["Reviewer", "Security Reviewer"]), capacity());
    const builders = team.filter(row => row.role.endsWith("Builder"));
    assert.equal(new Set(builders.map(row => row.primary?.adapterId)).size, 1);
    for (const role of ["Reviewer", "Security Reviewer"]) {
      const entry = team.find(row => row.role === role);
      assert.ok(entry.primary, `${role} must not be blocked`);
      assert.notEqual(entry.primary.adapterId, builders[0].primary.adapterId);
    }
  });
}

for (const name of ["quality", "efficient"]) {
  test(`split Builders ${name}: unknown prices cannot empty a reserved qualified pool`, () => {
    const models = [
      { adapterId: "codex", modelId: "gpt-6-astra", intelligenceIndex: 81, gpqa: .81, hle: .81 },
      { adapterId: "claude", modelId: "claude-sonnet-5-5", intelligenceIndex: 50, gpqa: .65, hle: .65 }
    ];
    const providerCapacity = capacity();
    providerCapacity.claude.quotaPaceFactor = 4;
    const team = splitBuild(name, splitRoles(["Reviewer", "Security Reviewer"]), providerCapacity, eligibility, models);
    for (const role of ["Frontend Builder", "Backend Builder"]) {
      const entry = team.find(row => row.role === role);
      assert.equal(entry.primary?.adapterId, "claude");
      assert.equal(entry.primary.available, true);
    }
    for (const role of ["Reviewer", "Security Reviewer"]) assert.equal(team.find(row => row.role === role).primary?.adapterId, "codex");
  });
}

// S43 live-shaped AA rows: reasoning benchmarks can qualify a weak index model.
const liveRows = [
  ["claude", "claude-opus-5-5", 57.6, 4, 20],
  ["claude", "claude-sonnet-5-5", 56, 2, 10],
  ["claude", "claude-haiku-4-5", 15.4, .1, .5],
  ["codex", "gpt-6-astra", 52.7, 5, 25],
  ["codex", "gpt-5.6-terra", 42.1, .3, 1.5],
  ["codex", "gpt-6.1-sol", 51.8, .5, 2.5],
  ["codex", "gpt-6-luna", 38.1, .1, .5]
].map(([adapterId, modelId, intelligenceIndex, priceInputPerMTok, priceOutputPerMTok]) => ({
  adapterId, modelId, intelligenceIndex, priceInputPerMTok, priceOutputPerMTok,
  gpqa: .646, mmluPro: .80
}));
const liveRoles = ["Architect", "Debugger (fix)", "Reviewer", "Security Reviewer", "Frontend Builder", "Backend Builder",
  "Planner", "DevOps", "Refactorer", "Test Runner", "Verifier", "Explorer", "Documenter"];
const liveCapabilities = names => Object.fromEntries(names.map(role => [role, { required: ["reasoning"] }]));
const liveBuild = (name, names, models = liveRows, providerCapacity = capacity()) =>
  splitBuild(name, liveCapabilities(names), providerCapacity, eligibility, models);

for (const name of ["quality", "efficient"]) {
  test(`S43 ${name}: 13-role live catalog keeps light roles off Opus after cheap caps fill`, () => {
    const team = liveBuild(name, liveRoles, liveRows.filter(row => row.adapterId === "claude"));
    // L126 re-pin: three models hold at most six of the thirteen roles under the hard cap of two, so Explorer and Documenter may
    // stay incomplete; whatever light seat exists is never Opus, and no model holds more than two roles.
    const held = rows => rows.reduce((out, row) => row.primary ? { ...out, [row.primary.modelId]: (out[row.primary.modelId] ?? 0) + 1 } : out, {});
    for (const role of ["Explorer", "Documenter"]) {
      const entry = team.find(row => row.role === role);
      if (entry.primary) assert.notEqual(entry.primary.modelId, "claude-opus-5-5");
    }
    assert.ok(Object.values(held(team)).every(count => count <= 2), JSON.stringify(held(team)));
    const overflowTeam = liveBuild(name, liveRoles, liveRows.filter(row => row.adapterId === "claude" && row.modelId !== "claude-sonnet-5-5"));
    assert.ok(Object.values(held(overflowTeam)).every(count => count <= 2), JSON.stringify(held(overflowTeam)));
    assert.equal(overflowTeam.filter(row => /cap overflow/i.test(row.reason)).length, 0, "no overflow: seats beyond the cap are incomplete");
    const incomplete = overflowTeam.filter(row => !row.primary);
    assert.ok(incomplete.length > 0 && incomplete.every(row => typeof row.reason === "string" && row.reason.length > 0));
    assert.ok(incomplete.some(row => /Strict model cap \(2\)/.test(row.reason)));
  });
  test(`S43 ${name}: demanding class guard rejects Haiku despite qualifying reasoning`, () => {
    const team = liveBuild(name, liveRoles.map(role => role === "Debugger (fix)" ? "Debugger (diagnosis)" : role));
    for (const role of ["Architect", "Debugger (diagnosis)", "Reviewer", "Security Reviewer"]) {
      const entry = team.find(row => row.role === role);
      assert.ok(entry.primary, role);
      assert.notEqual(entry.primary.modelId, "claude-haiku-4-5", role);
      assert.notEqual(entry.primary.modelId, "gpt-6-luna", role);
      assert.match(entry.reason, /class guard/i);
    }
    const builders = team.filter(row => /Builder/.test(row.role));
    for (const review of team.filter(row => ["Reviewer", "Security Reviewer"].includes(row.role))) {
      assert.ok(builders.every(builder => builder.primary.adapterId !== review.primary.adapterId));
    }
  });
  test(`S43 ${name}: the cap stays at two from 12 to 13 roles across eligible model families`, () => {
    const models = liveRows.filter(row => row.adapterId === "claude");
    for (const count of [12, 13]) {
      const team = liveBuild(name, liveRoles.slice(0, count), models);
      // L126 re-pin: the cap no longer scales above two (it was ceil(count / 3) + 1).
      assert.ok(team.every(row => (row.selection.modelRoleCap ?? 2) === 2));
      const held = team.reduce((out, row) => row.primary ? { ...out, [row.primary.modelId]: (out[row.primary.modelId] ?? 0) + 1 } : out, {});
      assert.ok(Object.values(held).every(count => count <= 2), JSON.stringify(held));
    }
  });
  test(`S43 ${name}: direct split requirements never assign the generic Builder`, () => {
    for (const split of [["Frontend Builder"], ["Backend Builder"], ["Frontend Builder", "Backend Builder"]]) {
      const team = liveBuild(name, ["Explorer", "Architect", "Builder", ...split]);
      assert.equal(team.find(row => row.role === "Builder")?.primary ?? null, null);
      assert.ok(split.every(role => team.find(row => row.role === role)?.primary));
    }
  });
  test(`S43 ${name}: demanding guard retains sole qualified weak-index candidate`, () => {
    const team = liveBuild(name, ["Security Reviewer"], liveRows.filter(row => row.modelId === "claude-haiku-4-5"));
    assert.equal(team[0].primary?.modelId, "claude-haiku-4-5");
  });
}

for (const name of ["quality", "efficient"]) {
  test(`S43 ${name}: light band wins a utility tie without needing cap overflow`, () => {
    const models = [
      { ...liveRows[2], intelligenceIndex: 54.4, gpqa: .90, hle: .90, mmluPro: null, priceInputPerMTok: 1, priceOutputPerMTok: 1 },
      { ...liveRows[0], intelligenceIndex: 54.3, gpqa: .899, hle: .899, mmluPro: null, priceInputPerMTok: 1.0001, priceOutputPerMTok: 1.0001 },
      { ...liveRows[3], intelligenceIndex: 1, gpqa: .01, hle: .01, mmluPro: null }
    ];
    const team = liveBuild(name, ["Architect", "Debugger (fix)", "Explorer"], models);
    const explorer = team.find(row => row.role === "Explorer");
    assert.equal(explorer.primary?.modelId, "claude-haiku-4-5");
    // L126 re-pin: the retained seat is explained as a second role, not as a cap overflow (overflow no longer exists).
    assert.match(explorer.reason, /second role/i);
    assert.doesNotMatch(explorer.reason, /overflow/i);
    assert.equal(team.find(row => row.role === "Architect").primary?.modelId, "claude-opus-5-5");
  });
  test(`S43 ${name}: exhausted stronger models cannot displace a usable qualified demanding model`, () => {
    const models = liveRows.filter(row => ["claude-haiku-4-5", "gpt-6-astra", "gpt-6.1-sol"].includes(row.modelId));
    const team = liveBuild(name, ["Security Reviewer"], models, capacity(0, 80));
    assert.equal(team[0].primary?.modelId, "claude-haiku-4-5");
    assert.doesNotMatch(team[0].reason, /class guard/i);
  });
}

for (const name of ["quality", "efficient"]) {
  test(`S43 ${name}: widening cannot restore a light-role provider maximum removed by the cap guard`, () => {
    const models = [
      { ...liveRows[2], intelligenceIndex: 54.3, codingIndex: 90, gpqa: .899, hle: .899, mmluPro: null, priceInputPerMTok: 1, priceOutputPerMTok: 1 },
      { ...liveRows[0], intelligenceIndex: 54.4, codingIndex: 89, gpqa: .90, hle: .90, mmluPro: null, priceInputPerMTok: 1.0001, priceOutputPerMTok: 1.0001 },
      { ...liveRows[1], intelligenceIndex: 1, codingIndex: 1, gpqa: null, mmluPro: null }
    ];
    const roleCapabilities = { Architect: { required: ["coding"] }, "Debugger (fix)": { required: ["coding"] }, Explorer: { required: ["reasoning"] } };
    const team = splitBuild(name, roleCapabilities, capacity(), eligibility, models);
    assert.equal(team.find(row => row.role === "Explorer").primary?.modelId, "claude-haiku-4-5");
    // L126 re-pin: the strict cap moved the seat to the light-band model with room; no overflow text.
    assert.match(team.find(row => row.role === "Explorer").reason, /Strict model cap/);
    assert.doesNotMatch(team.find(row => row.role === "Explorer").reason, /overflow/i);
  });
}
