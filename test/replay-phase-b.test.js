import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";

const scratch = execFileSync("mktemp", ["-d", "/tmp/replay-phase-b.XXXXXX"], { encoding: "utf8" }).trim();
console.log(`Scratch retained: ${scratch}`);
const fixture = JSON.parse(readFileSync(new URL("./fixtures/replay-phase-b/proposal.json", import.meta.url)));
const cacheFixture = JSON.parse(readFileSync(new URL("./fixtures/replay-phase-b/cache.json", import.meta.url)));
let serial = 0;
const hash = path => createHash("sha256").update(readFileSync(path)).digest("hex");
function invoke(edit = () => {}, extra = [], withCache = true) {
  const input = structuredClone(fixture);
  const cache = structuredClone(cacheFixture);
  edit(input.proposal, cache, input);
  const proposal = join(scratch, `proposal-${serial}.json`);
  const routing = join(scratch, `routing-${serial++}.json`);
  writeFileSync(proposal, JSON.stringify(input));
  writeFileSync(routing, JSON.stringify(cache));
  const before = [hash(proposal), hash(routing)];
  const files = readdirSync(scratch);
  const args = ["scripts/replay-phase-b.mjs", "--proposal", proposal, ...(withCache ? ["--routing-cache", routing] : []), ...extra];
  const run = () => spawnSync(process.execPath, args, { encoding: "utf8" });
  const result = run();
  assert.deepEqual([hash(proposal), hash(routing)], before, "input bytes unchanged");
  assert.deepEqual(readdirSync(scratch), files, "no output file");
  return { ...result, input, before, args, run, json: () => JSON.parse(result.stdout) };
}
const ok = result => assert.equal(result.status, 0, result.stderr);

test("S17(a): path inputs, schemas and hashes; optional routing cache", () => {
  const r = invoke(() => {}, ["--json"]); ok(r);
  assert.deepEqual(r.json().inputs.map(i => i.sha256), r.before);
  const optional = invoke(() => {}, ["--json"], false); ok(optional);
  assert.equal(optional.json().inputs.length, 1);
  const bad = spawnSync(process.execPath, ["scripts/replay-phase-b.mjs", "--proposal", "/missing"], { encoding: "utf8" });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /input|ENOENT/i);
  const invalid = invoke((p, c, d) => { d.schema = "future/v1"; });
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /Invalid pending proposal/);
});

test("S17(b): flat valuation and every higher blocked candidate", () => {
  const r = invoke(() => {}, ["--json"]); ok(r);
  const rows = r.json().roles;
  assert.equal(rows.find(r => r.role === "Documenter").flatValuation, true);
  assert.equal(rows[0].higherCandidates.length, 2);
  assert.equal(rows[0].higherCandidates[1].blockedBy, "model_cap");
});

test("S17(c): whole-team constraints, stored gates and fail-closed unknown blocks", () => {
  const r = invoke(p => {
    p.efficientTeam[0].selection.evaluated[2].inBand = false;
    p.efficientTeam[2].selection.evaluated[0].blockedBy = "provider_cap";
    p.efficientTeam[2].selection.evaluated[2].blockedBy = "future_guard";
    p.efficientTeam[3].selection.evaluated[2].blockedBy = "evidence_gap";
    p.efficientTeam[0].selection.evaluated[1].gapValue = .1;
  }, ["--json"]); ok(r);
  const report = r.json();
  assert.ok(report.compositions.length > 0);
  assert.ok(report.unclassified.some(x => x.blockedBy === "future_guard"));
  assert.ok(report.roles[0].constraints.some(x => x.reasons.includes("capability_floor")));
  for (const c of report.compositions) {
    assert.notEqual(c.seats.Builder.split("::")[0], c.seats.Reviewer.split("::")[0]);
    assert.ok(Object.values(c.seats).every(key => Object.values(c.seats).filter(x => x === key).length <= 2));
    assert.notEqual(c.seats.Explorer, "harbor::elm");
    assert.notEqual(c.seats.Documenter, "harbor::elm");
  }
  assert.ok(report.compositions.some(c => c.seats.Builder === "harbor::elm"), "stored order-dependent block removed");
  const blocked = invoke((p, c) => { c.eligibility.meadow.ok = false; }, ["--json"]); ok(blocked);
  assert.equal(blocked.json().eligibleCount, "0");
  const quota = invoke(p => { p.providerCapacity.meadow.quotaRemainingPercent = 0; }, ["--json"]); ok(quota);
  assert.equal(quota.json().eligibleCount, "0");
});

test("S17(d): exact Pareto set, greedy dominance and weight-grid sensitivity", () => {
  const r = invoke(() => {}, ["--json"]); ok(r);
  const d = r.json();
  assert.equal(Number(d.eligibleCount), d.compositions.length);
  let exhaustiveCount = 0;
  for (let a = 0; a < 3; a++) for (let b = 0; b < 3; b++)
    for (let c = 0; c < 3; c++) for (let e = 0; e < 3; e++) {
      const choices = [a, b, c, e];
      if ((a === 1) === (b === 1)) continue;
      if (choices.some(x => choices.filter(y => y === x).length > 2)) continue;
      exhaustiveCount++;
    }
  assert.equal(Number(d.eligibleCount), exhaustiveCount);
  const dominates = (a, b) => ["Q", "R", "S"].every(k => a[k].value <= b[k].value)
    && ["Q", "R", "S"].some(k => a[k].value < b[k].value);
  const expected = d.compositions.filter(c => !d.compositions.some(other => dominates(other.terms, c.terms))).map(c => c.id);
  assert.deepEqual(d.frontier, expected);
  assert.deepEqual(d.greedy.dominatedBy, d.compositions.filter(c => dominates(c.terms, d.greedy.terms)).map(c => c.id));
  assert.equal(d.sensitivity.rows.length, 15);
  for (const row of d.sensitivity.rows) {
    assert.equal(row.weights.Q + row.weights.R + row.weights.S, 1);
    const score = c => ["Q", "R", "S"].reduce((sum, k) => sum + row.weights[k] * c.terms[k].value / d.sensitivity.scales[k], 0);
    assert.ok(Math.abs(score(d.compositions.find(c => c.id === row.winners[0])) - Math.min(...d.compositions.map(score))) < 1e-10);
  }
  for (const role of d.roles) {
    const count = d.sensitivity.rows.filter(row => row.winners.some(id => d.compositions.find(c => c.id === id).seats[role.role] !== role.greedy)).length;
    assert.equal(d.sensitivity.seatChanges[role.role].vectorsWithChange, count);
  }
  assert.equal(d.greedy.terms.T.status, "unknown");
});

test("S17(e): candidate risk survives medium confidence, missing fields stay unknown", () => {
  const r = invoke(p => {
    p.projectTeam[0].decisionEvidence.confidence = "medium";
    p.projectTeam[0].decisionEvidence.coverage.coding.have = 0;
    delete p.efficientTeam[2].selection.evaluated[0].costPerTask;
    delete p.providerCapacity.meadow.quotaRemainingPercent;
    delete p.providerCapacity.meadow.quotaPaceFactor;
  }, ["--json"]); ok(r);
  const d = r.json();
  const builderRisk = candidate => d.compositions.find(c => c.seats.Builder === candidate).seatTerms.Builder.R.value;
  assert.ok(builderRisk("harbor::cedar") > builderRisk("harbor::elm"));
  assert.ok(Math.abs(builderRisk("harbor::cedar") - .2) < 1e-12);
  assert.ok(Math.abs(builderRisk("harbor::elm") - .1) < 1e-12);
  assert.equal(d.roles[0].evidenceContext.confidence, "medium");
  assert.equal(d.roles[0].evidenceContext.coverage.coding.have, 0);
  const missing = d.compositions.find(c => c.seats.Explorer === "harbor::cedar");
  assert.equal(missing.terms.Q.value, null);
  assert.equal(missing.terms.Q.status, "unknown");
  assert.ok(d.compositions.every(c => c.terms.S.status === "unknown"));
  assert.equal(d.sensitivity.rows.length, 0);
  assert.match(d.ranking, /unknown/i);
  const missingEvidence = invoke(p => { delete p.projectTeam[0].decisionEvidence.confidence; }, ["--json"]);
  ok(missingEvidence);
  assert.ok(missingEvidence.json().compositions.every(c => c.terms.R.value !== null));
  const missingVolume = invoke(p => { delete p.efficientTeam[0].selection.evaluated[0].volumeWeight; }, ["--json"]);
  ok(missingVolume);
  assert.ok(missingVolume.json().compositions.filter(c => c.seats.Builder === "harbor::cedar").every(c => c.terms.R.value === null));
  const missingScale = invoke(p => { delete p.efficientTeam[0].selection.evaluated[0].costScale; }, ["--json"]);
  ok(missingScale);
  assert.ok(missingScale.json().compositions.filter(c => c.seats.Builder === "harbor::cedar").every(c => c.terms.Q.value === null));
});

test("S17(f): deterministic text and JSON, seats and constraint explanations, help", () => {
  const r = invoke(); ok(r);
  assert.equal(r.run().stdout, r.stdout);
  for (const pattern of [/Q.*costPerTask/, /R.*gapValue/, /S.*quotaPressure/, /lower is better/, /Builder.*greedy=/, /Phase B/, /Constraints/, /sha256/, /T.*unknown/]) assert.match(r.stdout, pattern);
  const j = invoke(() => {}, ["--json"]); ok(j);
  assert.equal(j.run().stdout, j.stdout);
  assert.ok(j.json().roles.every(r => Array.isArray(r.phaseBSeats) && Array.isArray(r.constraints)));
  const help = spawnSync(process.execPath, ["scripts/replay-phase-b.mjs", "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--max-compositions.*--json/s);
  assert.match(help.stdout, /gapValue includes each candidate/);
  assert.match(help.stdout, /coverage\/confidence are context only/);
});

test("S17(g): bound refuses exact eligible count, invalid bounds rejected", () => {
  const full = invoke(() => {}, ["--json"]); ok(full);
  const bounded = invoke(() => {}, ["--max-compositions", "1", "--json"]);
  assert.notEqual(bounded.status, 0);
  assert.equal(bounded.json().eligibleCount, full.json().eligibleCount);
  assert.match(bounded.json().error, /exceeds/);
  assert.equal(bounded.json().compositions, undefined);
  for (const value of ["0", "-1", "1.5", "garbage"]) {
    const invalid = invoke(() => {}, ["--max-compositions", value]);
    assert.notEqual(invalid.status, 0);
    assert.match(invalid.stderr, /max-compositions/);
  }
});


test("C2: readable counts, deterministic extremes, counted frontier overflow and winner seats", () => {
  const edit = p => {
    for (const role of p.efficientTeam) for (const row of role.selection.evaluated) {
      row.costPerTask = 1; row.gapValue = .8;
    }
    p.providerCapacity.meadow = structuredClone(p.providerCapacity.harbor);
  };
  const r = invoke(edit); ok(r);
  const j = invoke(edit, ["--json"]); ok(j);
  const d = j.json();
  assert.ok(d.frontier.length > 12);
  assert.match(r.stdout, new RegExp(`Counts: eligible=${d.eligibleCount}; rankable=${d.compositions.length}; unrankable=0; frontier=${d.frontier.length}`));
  assert.match(r.stdout, /Greedy: Q=.* R=.* S=.*/);
  for (const axis of ["Q", "R", "S"]) {
    const winner = d.compositions.reduce((best, c) => c.terms[axis].value < best.terms[axis].value ? c : best);
    assert.ok(r.stdout.includes(`Minimum ${axis}: ${winner.id}:`));
    const line = r.stdout.split("\n").find(line => line.startsWith(`Minimum ${axis}:`));
    for (const [role, seat] of Object.entries(winner.seats)) assert.ok(line.includes(`${role}=${seat}`));
    for (const term of ["Q", "R", "S"]) assert.ok(line.includes(`${term}=${winner.terms[term].value}`));
  }
  assert.match(r.stdout, new RegExp(`${d.frontier.length - 12} more frontier compositions`));
  assert.equal(r.stdout.split("\n").filter(line => /^C\d+:/.test(line)).length, 12);
  assert.match(r.stdout, /Frontier seats by role.*count/);
  const sensitivity = r.stdout.split("\n").filter(line => /tied winners=/.test(line));
  assert.equal(sensitivity.length, 15);
  for (const line of sensitivity) {
    assert.doesNotMatch(line, /\bC\d+\b/);
    assert.match(line, /Builder=\{.*harbor::cedar/);
    assert.match(line, new RegExp(`tied winners=${d.frontier.length};`));
  }
  const missing = invoke(p => { delete p.efficientTeam[2].selection.evaluated[0].costPerTask; }); ok(missing);
  assert.match(missing.stdout, /Unrankable Explorer: harbor::cedar.*missing costPerTask/);
});

const lightFixture = JSON.parse(readFileSync(new URL("./fixtures/replay-phase-b/light-proposal.json", import.meta.url)));
const lightEdit = (p, cache, document) => Object.assign(document, structuredClone(lightFixture));
const lightRows = p => p.efficientTeam.find(r => r.role === "Deliverer").selection.evaluated;
const lightRole = d => d.lightScenario.roles.find(r => r.role === "Deliverer");
function scenario(edit = () => {}, extra = ["--light-scenario", "no-band", "--json"]) {
  return invoke((p, c, d) => { lightEdit(p, c, d); edit(d.proposal, c); }, extra);
}

test("S18(a): default text and JSON match committed replay byte for byte", () => {
  const path = "test/fixtures/replay-phase-b/proposal.json";
  const before = hash(path);
  for (const [extension, flags] of [["txt", []], ["json", ["--json"]]]) {
    const r = spawnSync(process.execPath, ["scripts/replay-phase-b.mjs", "--proposal", path, ...flags], { encoding: "utf8" });
    ok(r);
    assert.equal(createHash("sha256").update(r.stdout).digest("hex"), JSON.parse(readFileSync(new URL("./fixtures/replay-phase-b/baseline-hashes.json", import.meta.url)))[extension], "stdout bytes match pre-task capture");
    assert.equal(hash(path), before);
  }
});

test("S18(b): no-band restores only floor-qualified light candidates, reusing constraints", () => {
  const r = scenario(); ok(r);
  const d = r.json(), role = lightRole(d);
  assert.deepEqual(role.candidates.filter(c => c.admitted).map(c => c.candidate), ["harbor::willow", "harbor::oak"]);
  assert.ok(d.compositions.some(c => c.seats.Deliverer === "harbor::willow"));
  assert.ok(d.compositions.every(c => c.seats.Deliverer !== "harbor::reed"));
  for (const c of d.compositions) {
    assert.notEqual(c.seats.Builder.split("::")[0], c.seats.Reviewer.split("::")[0]);
    assert.ok(Object.values(c.seats).every(k => Object.values(c.seats).filter(x => x === k).length <= 2));
  }
  assert.equal(r.run().stdout, r.stdout);
  const implicit = scenario(p => { lightRows(p)[1].blockedBy = null; }); ok(implicit);
  assert.equal(lightRole(implicit.json()).candidates[1].admitted, true);
  for (const block of ["evidence_gap", "future_guard"]) {
    const hard = scenario(p => { lightRows(p)[1].blockedBy = block; }); ok(hard);
    assert.equal(lightRole(hard.json()).candidates[1].admitted, false);
  }
  const nonlight = scenario(p => { p.efficientTeam[0].selection.evaluated[0].blockedBy = "outside_band"; }); ok(nonlight);
  assert.ok(nonlight.json().compositions.every(c => c.seats.Builder !== "harbor::cedar"));
  const bound = scenario(() => {}, ["--light-scenario", "no-band", "--max-compositions", "1", "--json"]);
  assert.equal(bound.status, 1);
  assert.equal(bound.json().eligibleCount, d.eligibleCount);
  assert.match(bound.json().error, /exceeds/);
  const access = scenario((p, c) => { c.eligibility.harbor.ok = false; }); ok(access);
  assert.equal(access.json().eligibleCount, "0");
});

test("S18(c): light-floor changes all light floors only, validates inclusive unit range", () => {
  const r = scenario(() => {}, ["--light-floor", "0.25", "--json"]); ok(r);
  const d = r.json();
  assert.ok(lightRole(d).candidates.every(c => c.admitted));
  assert.ok(d.lightScenario.roles.every(role => role.requiredFloor === .25));
  assert.ok(d.compositions.some(c => c.seats.Deliverer === "harbor::reed"));
  const nonlight = scenario(p => { p.efficientTeam[0].selection.evaluated[0].gapValue = .4; }, ["--light-floor", "0", "--json"]); ok(nonlight);
  assert.ok(nonlight.json().compositions.every(c => c.seats.Builder !== "harbor::cedar"));
  for (const value of ["0", "1"]) { const boundary = scenario(() => {}, ["--light-floor", value, "--json"]); ok(boundary); }
  for (const value of ["-0.1", "1.1", "NaN", "Infinity", "garbage", " "]) {
    const invalid = scenario(() => {}, ["--light-floor", value]);
    assert.equal(invalid.status, 1); assert.match(invalid.stderr, /light-floor/);
  }
  const invalidScenario = scenario(() => {}, ["--light-scenario", "anything"]);
  assert.equal(invalidScenario.status, 1); assert.match(invalidScenario.stderr, /light-scenario/);
});

test("S18(d): light table includes every evaluation and cheapest admitted role candidate", () => {
  const r = scenario(() => {}, ["--light-floor", "0.25"]); ok(r);
  for (const pattern of [/Light-role table/, /gapValue=/, /costPerTask=/, /storedBlock=/, /meetsStoredFloor=/, /floorToAdmit<=/, /admitted=/, /Cheapest admitted Deliverer: harbor::reed/]) assert.match(r.stdout, pattern);
  for (const name of ["reed", "willow", "oak"]) assert.match(r.stdout, new RegExp(`Deliverer harbor::${name}`));
  const j = scenario(); ok(j);
  const role = lightRole(j.json());
  assert.equal(role.candidates.length, 3);
  assert.equal(role.cheapestAdmitted, "harbor::willow");
  assert.deepEqual(role.candidates[0], { candidate: "harbor::reed", gapValue: .25, costPerTask: .1, storedBlock: "outside_band", meetsStoredFloor: false, floorToAdmit: .25, admitted: false, reasons: ["capability_floor"] });
  const unknown = scenario(p => { delete lightRows(p)[0].gapValue; }); ok(unknown);
  assert.equal(lightRole(unknown.json()).candidates[0].floorToAdmit, null);
  assert.equal(lightRole(unknown.json()).candidates[0].admitted, false);
  const none = scenario(p => { for (const row of lightRows(p)) row.blockedBy = "evidence_gap"; }); ok(none);
  assert.equal(lightRole(none.json()).cheapestAdmitted, null);
});

test("S18(d) C3: known-cost admitted candidates remain comparable with unknown costs", () => {
  const edit = p => { delete lightRows(p)[2].costPerTask; };
  const text = scenario(edit, ["--light-floor", "0.25"]); ok(text);
  assert.match(text.stdout, /Cheapest admitted Deliverer: harbor::reed; costPerTask=0.1; not comparable \(unknown cost\)=harbor::oak/);
  const json = scenario(edit, ["--light-floor", "0.25", "--json"]); ok(json);
  assert.equal(lightRole(json.json()).cheapestAdmitted, "harbor::reed");
  const tie = scenario(p => {
    edit(p); lightRows(p)[1].costPerTask = .1;
    lightRows(p).reverse();
  }, ["--light-floor", "0.25", "--json"]); ok(tie);
  assert.equal(lightRole(tie.json()).cheapestAdmitted, "harbor::reed");
  const unknown = scenario(p => { for (const row of lightRows(p)) delete row.costPerTask; }, ["--light-floor", "0.25"]); ok(unknown);
  assert.match(unknown.stdout, /Cheapest admitted Deliverer: none; costPerTask=unknown; not comparable \(unknown cost\)=harbor::oak,harbor::reed,harbor::willow/);
});

test("S18(e): exported registry tier accessor identifies light roles without copied tiers", () => {
  const r = scenario(); ok(r);
  assert.equal(r.json().lightScenario.tierSource, "role-registry.roleView(tier)");
  assert.deepEqual(r.json().lightScenario.roles.map(r => r.role), ["Explorer", "Documenter", "Deliverer"]);
  const text = scenario(() => {}, ["--light-scenario", "no-band"]); ok(text);
  assert.match(text.stdout, /tier source: role-registry.roleView\(tier\)/);
  assert.match(readFileSync(new URL("../scripts/replay-phase-b.mjs", import.meta.url), "utf8"), /roleView\("tier"\)/);
});

test("S18(f): scenario reports what-if, not qualification, with owned-outcome proof caveat", () => {
  for (const flags of [["--light-scenario", "no-band"], ["--light-floor", "0.29"]]) {
    const r = scenario(() => {}, flags); ok(r);
    assert.match(r.stdout, /Scenario:.*no-band/);
    if (flags[0] === "--light-floor") assert.match(r.stdout, /light-floor=0.29/);
    assert.match(r.stdout, /what-if.*not a qualification/);
    assert.match(r.stdout, /lowered floor or.*removed band.*no proof of ability/);
    assert.match(r.stdout, /owned verified outcomes are the proof/);
  }
  const help = spawnSync(process.execPath, ["scripts/replay-phase-b.mjs", "--help"], { encoding: "utf8" }); ok(help);
  assert.match(help.stdout, /--light-scenario no-band/); assert.match(help.stdout, /--light-floor F/);
});

test("S18(g): report names missing per-candidate capability inputs, never substitutes aggregate fit", () => {
  const r = scenario(); ok(r);
  assert.equal(r.json().lightScenario.capabilityInputs.complete, false);
  assert.ok(r.json().lightScenario.capabilityInputs.missing.some(row => row.role === "Deliverer" && row.candidate === "harbor::reed" && row.capabilities.includes("terminalExecution")));
  const text = scenario(() => {}, ["--light-scenario", "no-band"]); ok(text);
  assert.match(text.stdout, /Per-capability values: incomplete/);
  assert.match(text.stdout, /missing input:.*per-candidate.*capabilityValues/);
  assert.match(text.stdout, /gapValue.*cannot.*reweight/);
  const lines = text.stdout.split("\n").filter(line => line.startsWith("Capability input "));
  const inputs = r.json().lightScenario.capabilityInputs;
  const roles = [...new Set(inputs.candidates.map(row => row.role))];
  assert.equal(lines.length, roles.length);
  for (const role of roles) {
    const missing = inputs.missing.filter(row => row.role === role);
    const capabilities = [...new Set(missing.flatMap(row => row.capabilities))].sort();
    assert.ok(lines.includes(`Capability input ${role}: missing candidates=${missing.length}; capabilities=${capabilities.join(",") || "none"}`));
  }
  assert.match(text.stdout, /Capability input Deliverer: missing candidates=3; capabilities=.*terminalExecution/);
  const present = scenario(p => {
    for (const role of p.efficientTeam) for (const row of role.selection.evaluated) row.capabilityValues = {
      coding: .8, terminalExecution: .8, agenticExecution: .8, reasoning: .8,
      instructionFollowing: .8, responseTime: .8, softwareExecution: .8
    };
  }); ok(present);
  assert.equal(present.json().lightScenario.capabilityInputs.complete, true);
  assert.equal(present.json().lightScenario.capabilityInputs.missing.length, 0);
});
