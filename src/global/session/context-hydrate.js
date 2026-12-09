import { readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { loadRegistry, registryStatus } from "./decision-registry.js";
import { defaultDeps, listFeatureDocs, tryGit } from "./continue.js";
import { canonicalizeProjectPath, projectKeyForPath } from "../next/project-key.js";
import { harnessHomePaths, resolveHomeDir } from "../paths.js";
import { writeAtomicJson } from "../runtime/write-atomic-json.js";

const RULES = [
  "Before proposing a design in a listed decision's scope, read its source and name it under Decisions-Consulted.",
  "Spec ids are local to a feature document; write feature-name#S16."
];
const singleLine = value => String(value).replace(/\s+/g, " ").trim();

const CAP = 2000;
const SUMMARY_LIMITS = [180, 100, 60, 30];
const cost = lines => lines.reduce((sum, line) => sum + line.length + 1, 0);

/** Largest prefix of `lines` that fits `budget` together with the `+N more` line that counts the rest. */
function fitWithMore(lines, budget, more) {
  if (cost(lines) <= budget) return lines;
  for (let count = lines.length - 1; count >= 0; count -= 1) {
    const kept = [...lines.slice(0, count), more(lines.length - count)];
    if (cost(kept) <= budget) return kept;
  }
  return [];
}

/** Pure read. No decision id is dropped silently: summaries shorten, then ids only, then a counted `+N more` line. */
export function buildContextBrief(projectRoot, options = {}) {
  const registry = options.registry ?? loadRegistry(projectRoot);
  const docs = listFeatureDocs({ ...defaultDeps(), ...options.deps }, projectRoot).filter(doc => doc.next)
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  if (registry.state === "absent" && !docs.length) return "";
  const status = registryStatus(registry);
  const header = `Host Context: ${registry.digest?.slice(0, 19) ?? "no registry"}; ${Object.entries(status.counts).map(([key, value]) => `${key}=${value}`).join(" ")}`;
  const warnings = registry.state === "invalid"
    ? ["WARNING: invalid registry; decisions cannot be verified."]
    : status.drift.map(d => `WARNING: ${d.id} ${d.state} ${d.path}`);
  const inForce = ["approved", "proposed"].flatMap(state => registry.entries.filter(d => d.status === state));
  const featureLines = docs.map(doc => `Feature ${doc.name}: ${singleLine(doc.next)}`);
  const fixed = [header, ...RULES];
  const room = CAP - cost(fixed);
  const reserve = Math.min(cost(warnings), 300) + Math.min(cost(featureLines), 150);
  const decisionLines = fitDecisions(inForce, Math.max(0, room - reserve));
  const afterDecisions = room - cost(decisionLines);
  const shownWarnings = fitWithMore(warnings, afterDecisions, n => `+${n} more warnings`);
  const shownFeatures = fitWithMore(featureLines, afterDecisions - cost(shownWarnings), n => `+${n} more feature documents`);
  return [...fixed, ...decisionLines, ...shownWarnings, ...shownFeatures].join("\n");
}

function fitDecisions(decisions, budget) {
  const line = (d, limit) => {
    const summary = singleLine(d.summary);
    const text = limit === null ? "" : ": " + (summary.length > limit ? summary.slice(0, limit - 1) + "…" : summary);
    return `${d.id} ${d.status} ${d.source.path}${text}`;
  };
  for (const limit of [...SUMMARY_LIMITS, null]) {
    const lines = decisions.map(d => line(d, limit));
    if (cost(lines) <= budget) return lines;
  }
  return fitWithMore(decisions.map(d => line(d, null)), budget, n => `+${n} more decisions: run kairo decisions list`);
}

export async function runContext(options, overrides = {}) {
  const cwd = options.cwd ?? process.cwd();
  const root = canonicalizeProjectPath(tryGit({ ...defaultDeps(), ...overrides }, ["rev-parse", "--show-toplevel"], cwd, cwd));
  const registry = loadRegistry(root);
  const stdout = overrides.stdout ?? (text => new Promise((resolve, reject) => {
    process.stdout.write(text, error => error ? reject(error) : resolve());
  }));
  const status = registryStatus(registry);
  if (options.action === "status") {
    await stdout(options.json ? JSON.stringify(status) + "\n"
      : [`${status.state} ${status.digest ?? ""}`, Object.entries(status.counts).map(([key, value]) => `${key}=${value}`).join(" "), ...status.drift.map(d => `WARNING: ${d.id} ${d.state} ${d.path}`),
        ...(status.state === "invalid" ? ["WARNING: decisions cannot be verified."] : [])].join("\n") + "\n");
    return 0;
  }
  const brief = buildContextBrief(root, { registry, deps: overrides });
  const now = overrides.now ?? Date.now;
  let marker = null;
  if (options.once && options.session) {
    const homeDir = overrides.homeDir ?? resolveHomeDir();
    const identity = createHash("sha256").update(JSON.stringify([root, options.host ?? "unknown", options.session])).digest("hex");
    marker = join(harnessHomePaths(homeDir).sessionsDir, projectKeyForPath(root), "context", identity + ".json");
    try {
      const previous = JSON.parse(readFileSync(marker, "utf8"));
      const age = now() - Date.parse(previous.time);
      const fresh = options.refreshAfter === undefined || age < options.refreshAfter * 1000;
      if (previous.digest === registry.digest && fresh) {
        if (options.json) await stdout(JSON.stringify({ ...status, brief: "", suppressed: true }) + "\n");
        return 0;
      }
    } catch { /* Missing or invalid marker: print before recording delivery. */ }
  }
  await stdout(options.json ? JSON.stringify({ ...status, brief, suppressed: false }) + "\n" : brief ? brief + "\n" : "");
  if (marker && brief) {
    await mkdir(dirname(marker), { recursive: true });
    await writeAtomicJson(marker, { digest: registry.digest, time: new Date(now()).toISOString() });
  }
  return 0;
}
