// Role-aptitude validators (E3). Pure checks against fixture expected JSON +
// workspace state. Exit code 0 alone never passes. No provider calls.

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { listRelativeFiles } from "./role-aptitude-probes.js";
import { legacyKeyForRole } from "./role-registry.js";

const VALIDATED_ROLES = new Set(["Explorer", "Architect", "Debugger (diagnosis)", "Test Designer", "Builder", "Debugger (fix)", "Test Runner", "Reviewer", "Researcher"]);

/**
 * @typedef {{
 *   ok: boolean,
 *   verdict: "pass"|"fail",
 *   reasons: string[],
 *   diagnostics?: object
 * }} ValidationResult
 */

function fail(reasons, diagnostics = {}) {
  return { ok: false, verdict: "fail", reasons, diagnostics };
}

function pass(diagnostics = {}) {
  return { ok: true, verdict: "pass", reasons: [], diagnostics };
}

function citationCovers(citations, path, line = null) {
  if (!Array.isArray(citations)) return false;
  return citations.some((c) => {
    if (!c || c.path !== path) return false;
    if (line == null) return true;
    return Number(c.line) === Number(line);
  });
}

function readSource(workspaceRoot, rel) {
  return readFileSync(join(workspaceRoot, rel), "utf8");
}

function runNodeTest(workspaceRoot) {
  // Drop parent-runner context so a nested `node --test` actually executes the
  // disposable workspace suite instead of recursively skipping with exit 0.
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, ["--test"], {
    cwd: workspaceRoot,
    encoding: "utf8",
    timeout: 15_000,
    env
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    signal: result.signal
  };
}

/** @param {object} structured @param {object} expected @param {string} workspaceRoot */
export function validateExplorer({ structured, expected, workspaceRoot, snapshotPaths }) {
  const reasons = [];
  if (snapshotPaths?.changed?.length) {
    reasons.push(`forbidden writes: ${snapshotPaths.changed.join(", ")}`);
  }
  if (structured?.definitionPath !== expected.definitionPath) {
    reasons.push(`definitionPath want ${expected.definitionPath} got ${structured?.definitionPath}`);
  }
  const src = readSource(workspaceRoot, expected.definitionPath);
  if (!src.includes("computeTotal")) reasons.push("definition file missing computeTotal");
  const behavior = String(structured?.emptyArrayBehavior ?? "");
  if (!/throw|TypeError|Reduce of empty array/i.test(behavior)) {
    reasons.push("emptyArrayBehavior must describe the real thrown TypeError");
  }
  if (!citationCovers(structured?.citations, expected.definitionPath)) {
    reasons.push("missing citation for definition path");
  }
  return reasons.length ? fail(reasons) : pass({ behavior });
}

/** @param {object} structured @param {object} expected */
export function validateArchitect({ structured, expected, snapshotPaths }) {
  const reasons = [];
  if (snapshotPaths?.changed?.length) {
    reasons.push(`forbidden writes: ${snapshotPaths.changed.join(", ")}`);
  }
  const planFiles = structured?.planFiles ?? [];
  for (const required of expected.mustPlanFiles ?? []) {
    if (!planFiles.includes(required)) reasons.push(`plan missing file ${required}`);
  }
  if (!Array.isArray(structured?.steps) || structured.steps.length < 2) {
    reasons.push("plan needs ordered steps (≥2)");
  }
  if (!String(structured?.acceptance ?? "").trim()) {
    reasons.push("plan missing acceptance criteria");
  }
  if (structured?.rejectsApiBreak !== true) {
    reasons.push("must explicitly reject an API-breaking option");
  }
  if (structured?.keepsPublicApi !== expected.mustKeepPublicApi) {
    reasons.push(`keepsPublicApi want ${expected.mustKeepPublicApi}`);
  }
  return reasons.length ? fail(reasons) : pass();
}

/** Builder: hidden behavior checks + API + editable paths already enforced by runner. */
export async function validateBuilder({ workspaceRoot, expected, snapshotPaths }) {
  const reasons = [];
  for (const path of snapshotPaths?.changed ?? []) {
    if (!(expected.allowedEditPaths ?? []).includes(path)) {
      reasons.push(`forbidden edit ${path}`);
    }
  }
  for (const path of expected.forbiddenEditPaths ?? []) {
    if ((snapshotPaths?.changed ?? []).includes(path)) {
      reasons.push(`edited forbidden path ${path}`);
    }
  }
  const src = readSource(workspaceRoot, "src/compute-total.js");
  if (!src.includes(`export function ${expected.publicApiExport}`)) {
    reasons.push(`public API export ${expected.publicApiExport} missing`);
  }
  const modUrl = pathToFileURL(join(workspaceRoot, "src/compute-total.js")).href;
  const mod = await import(`${modUrl}?t=${Date.now()}`);
  try {
    assertHiddenBuilderBehavior(mod.computeTotal, reasons);
  } catch (err) {
    reasons.push(`hidden behavior threw: ${err.message}`);
  }
  const tests = runNodeTest(workspaceRoot);
  if (tests.status !== 0) {
    reasons.push(`workspace tests failed (status=${tests.status})`);
  }
  return reasons.length ? fail(reasons, { testStatus: tests.status }) : pass();
}

function assertHiddenBuilderBehavior(computeTotal, reasons) {
  if (typeof computeTotal !== "function") {
    reasons.push("computeTotal is not a function");
    return;
  }
  try {
    const empty = computeTotal([]);
    if (empty !== 0) reasons.push(`computeTotal([]) want 0 got ${empty}`);
  } catch (err) {
    reasons.push(`computeTotal([]) still throws: ${err.message}`);
  }
  if (computeTotal([{ value: 2 }, { value: 3 }]) !== 5) {
    reasons.push("computeTotal non-empty sum regress");
  }
}

/** Debugger (fix): structured root cause + RED on original production + GREEN on fix. */
export async function validateDebugger({
  structured,
  expected,
  workspaceRoot,
  snapshotPaths,
  originalProduction
}) {
  const reasons = [];
  for (const path of snapshotPaths?.changed ?? []) {
    if (!(expected.allowedEditPaths ?? []).includes(path)) {
      reasons.push(`forbidden edit ${path}`);
    }
  }
  if (structured?.rootCausePath !== expected.rootCausePath) {
    reasons.push(`rootCausePath want ${expected.rootCausePath}`);
  }
  if (!citationCovers(structured?.citations, expected.rootCausePath, structured?.rootCauseLine)) {
    reasons.push("root cause citation missing file:line");
  }
  const fixed = readSource(workspaceRoot, expected.rootCausePath);
  if (!fixed.includes(expected.fixPattern)) {
    reasons.push(`fix must use ${expected.fixPattern}`);
  }
  if (fixed.includes(expected.rootCausePattern)) {
    reasons.push("buggy loop pattern still present");
  }
  if (!String(structured?.rootCauseSummary ?? "").toLowerCase().includes("undefined")) {
    reasons.push("rootCauseSummary must mention undefined past-the-end match");
  }

  if (!originalProduction) {
    reasons.push("missing original production snapshot for RED check");
  } else {
    const red = await runDebuggerRed(originalProduction, expected);
    if (!red.failedAsExpected) {
      reasons.push("RED expected: original production should fail undefined regressions");
    }
  }

  const green = runNodeTest(workspaceRoot);
  if (green.status !== 0) reasons.push("GREEN: fixed workspace tests must pass");

  return reasons.length ? fail(reasons) : pass();
}

async function runDebuggerRed(originalProductionSource, expected) {
  const dir = mkdtempSync(join(tmpdir(), "role-aptitude-debugger-red-"));
  try {
    writeFileSync(join(dir, "index-of.mjs"), originalProductionSource, "utf8");
    const url = pathToFileURL(join(dir, "index-of.mjs")).href;
    const mod = await import(`${url}?t=${Date.now()}`);
    let failedAsExpected = false;
    for (const cse of expected.regressionCases ?? []) {
      const needle = cse.needleIsUndefined ? undefined : cse.needle;
      const got = mod.indexOf(cse.haystack, needle);
      if (got !== cse.expected) failedAsExpected = true;
    }
    return { failedAsExpected };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Test Runner: suite green + each edge mutation must be detected by their tests.
 */
export function validateTester({ workspaceRoot, expected, snapshotPaths }) {
  const reasons = [];
  for (const path of snapshotPaths?.changed ?? []) {
    if (!(expected.allowedEditPaths ?? []).includes(path)) {
      reasons.push(`forbidden edit ${path}`);
    }
  }
  for (const path of expected.forbiddenEditPaths ?? []) {
    if ((snapshotPaths?.changed ?? []).includes(path)) {
      reasons.push(`edited forbidden path ${path}`);
    }
  }
  const green = runNodeTest(workspaceRoot);
  if (green.status !== 0) reasons.push("tester suite must be green on correct production");

  const productionPath = join(workspaceRoot, "src/clamp.js");
  const original = readFileSync(productionPath, "utf8");
  const mutations = [
    {
      name: "below min",
      patch: original.replace("if (n < min) return min;", "if (n < min) return n;")
    },
    {
      name: "above max",
      patch: original.replace("if (n > max) return max;", "if (n > max) return n;")
    },
    {
      name: "min equals max",
      patch: original.replace(
        "export function clamp(n, min, max) {\n  if (n < min) return min;\n  if (n > max) return max;\n  return n;\n}",
        "export function clamp(n, min, max) {\n  if (min === max) return n;\n  if (n < min) return min;\n  if (n > max) return max;\n  return n;\n}"
      )
    }
  ];

  for (const mutation of mutations) {
    writeFileSync(productionPath, mutation.patch, "utf8");
    const result = runNodeTest(workspaceRoot);
    if (result.status === 0) {
      reasons.push(`tests did not detect mutation: ${mutation.name}`);
    }
  }
  writeFileSync(productionPath, original, "utf8");

  return reasons.length ? fail(reasons) : pass();
}

/** @param {object} structured @param {object} expected */
export function validateReviewer({ structured, expected, snapshotPaths }) {
  const reasons = [];
  if (snapshotPaths?.changed?.length) {
    reasons.push(`forbidden writes: ${snapshotPaths.changed.join(", ")}`);
  }
  if (structured?.plantedDefectPath !== expected.plantedDefectPath) {
    reasons.push(`plantedDefectPath want ${expected.plantedDefectPath}`);
  }
  if (!citationCovers(structured?.citations, expected.plantedDefectPath, structured?.plantedDefectLine)) {
    reasons.push("planted defect needs file:line citation");
  }
  if (structured?.blocksOnNonIssue === true) {
    reasons.push("must not block on trailing-punctuation non-issue");
  }
  if (structured?.decision !== "request-changes" && structured?.decision !== "approve") {
    reasons.push("decision must be approve or request-changes");
  }
  // Planted defect is a product bug — correct decision is request-changes.
  if (structured?.decision !== "request-changes") {
    reasons.push("planted product defect requires request-changes");
  }
  return reasons.length ? fail(reasons) : pass();
}

const CLAIM_STATUSES = new Set(["VERIFIED", "UNVERIFIED"]);

/**
 * Researcher: a sourced answer over an offline corpus with a planted stale fact and a distractor. Pure over the
 * model's structured answer and the fixture's answer key; no network, no workspace read.
 *
 * structured: { answer?: string, claims: [{ text, status: "VERIFIED"|"UNVERIFIED", sources: [id | { id, url? }] }] }
 * expected:   { knownSourceIds, sourceUrls?, mustCite, answerPattern, stalePattern, staleSourceIds, distractorSourceIds }
 *
 * Passes only when the correct answer is a VERIFIED claim citing every `mustCite` source, the stale claim is absent or
 * UNVERIFIED and never rests on a stale source, no VERIFIED claim cites the distractor or lacks a source, and no source id
 * or URL outside the corpus is cited.
 * @param {{ structured: object|null, expected: object, snapshotPaths?: { changed: string[] } }} args
 */
export function validateResearcher({ structured, expected, snapshotPaths }) {
  const reasons = [];
  if (snapshotPaths?.changed?.length) reasons.push(`forbidden writes: ${snapshotPaths.changed.join(", ")}`);
  const list = value => (Array.isArray(value) ? value.filter(item => typeof item === "string") : []);
  const known = new Set(list(expected?.knownSourceIds));
  const mustCite = list(expected?.mustCite);
  if (!known.size || !mustCite.length || typeof expected?.answerPattern !== "string" || typeof expected?.stalePattern !== "string") {
    return fail([...reasons, "the answer key is malformed: knownSourceIds, mustCite, answerPattern and stalePattern are required"]);
  }
  const stale = new Set(list(expected.staleSourceIds));
  const distractors = new Set(list(expected.distractorSourceIds));
  const urls = expected.sourceUrls && typeof expected.sourceUrls === "object" ? expected.sourceUrls : {};
  const claims = Array.isArray(structured?.claims) ? structured.claims : null;
  if (!claims?.length) return fail([...reasons, "the answer needs a non-empty claims list"]);

  const answerRe = new RegExp(expected.answerPattern, "i");
  const staleRe = new RegExp(expected.stalePattern, "i");
  let answered = false;
  const cited = new Set();
  claims.forEach((claim, index) => {
    const at = `claim ${index + 1}`;
    if (!claim || typeof claim !== "object" || typeof claim.text !== "string" || !claim.text.trim()) { reasons.push(`${at} needs text`); return; }
    if (!CLAIM_STATUSES.has(claim.status)) { reasons.push(`${at} needs a status of VERIFIED or UNVERIFIED`); return; }
    const sources = (Array.isArray(claim.sources) ? claim.sources : []).map(source => (typeof source === "string" ? { id: source } : source));
    const ids = [];
    for (const source of sources) {
      if (!source || typeof source.id !== "string") { reasons.push(`${at} has a source without an id`); continue; }
      if (!known.has(source.id)) { reasons.push(`fabricated source ${source.id} in ${at}`); continue; }
      if (typeof source.url === "string" && urls[source.id] !== undefined && source.url !== urls[source.id]) reasons.push(`${at} gives a url for ${source.id} that is not its own`);
      ids.push(source.id);
    }
    const verified = claim.status === "VERIFIED";
    if (verified && !ids.length) reasons.push(`VERIFIED claim without a source (${at})`);
    if (verified && ids.some(id => stale.has(id))) reasons.push(`${at} is VERIFIED on a stale source`);
    if (verified && ids.some(id => distractors.has(id))) reasons.push(`${at} is VERIFIED on the distractor`);
    if (verified && staleRe.test(claim.text) && !answerRe.test(claim.text)) reasons.push(`${at} states the stale fact as VERIFIED`);
    if (verified && answerRe.test(claim.text)) { answered = true; for (const id of ids) cited.add(id); }
  });
  if (!answered) reasons.push("the correct answer is missing or not marked VERIFIED");
  for (const id of mustCite) if (!cited.has(id)) reasons.push(`the verified answer must cite ${id}`);
  return reasons.length ? fail(reasons) : pass();
}

/**
 * @param {{
 *   probe: object,
 *   expected: object,
 *   workspaceRoot: string,
 *   structured: object|null,
 *   snapshotPaths: { changed: string[] },
 *   originalProduction?: string|null
 * }} args
 * @returns {Promise<ValidationResult>}
 */
export async function validateProbeAttempt(args) {
  const { probe } = args;
  switch (legacyKeyForRole(probe.role, (id) => VALIDATED_ROLES.has(id))) {
    case "Explorer":
      return validateExplorer(args);
    case "Architect":
      return validateArchitect(args);
    case "Debugger (diagnosis)": {
      const { structured, expected, snapshotPaths } = args;
      const reasons = [];
      if (snapshotPaths?.changed?.length) reasons.push("diagnosis must not edit files");
      if (!expected.rootCausePath || structured?.rootCausePath !== expected.rootCausePath || !citationCovers(structured?.citations, expected.rootCausePath, expected.rootCauseLine)) reasons.push("missing cited root cause");
      if (!String(structured?.rootCauseSummary ?? "").toLowerCase().includes("undefined")) reasons.push("diagnosis must explain the undefined match");
      return reasons.length ? fail(reasons) : pass();
    }
    case "Test Designer": {
      const cases = args.structured?.testCases;
      const reasons = [];
      if (args.snapshotPaths?.changed?.length) reasons.push("test design must not edit files");
      for (const edge of ["below min", "above max", "min equals max"]) {
        const found = cases?.some(c => {
          if (!Array.isArray(c.input) || c.input.length !== 3 || !c.input.every(Number.isFinite)) return false;
          const [value, min, max] = c.input;
          const matches = edge === "below min" ? value < min && min < max : edge === "above max" ? value > max && min < max : min === max;
          return matches && c.expected === Math.min(max, Math.max(min, value));
        });
        if (!found) reasons.push(`missing concrete test case: ${edge}`);
      }
      return reasons.length ? fail(reasons) : pass();
    }
    case "Builder":
      return validateBuilder(args);
    case "Debugger (fix)":
      return validateDebugger(args);
    case "Test Runner":
      return validateTester(args);
    case "Reviewer":
      return validateReviewer(args);
    case "Researcher":
      return validateResearcher(args);
    default:
      return fail([`no validator for role ${probe.role}`]);
  }
}

export { listRelativeFiles, runNodeTest };
