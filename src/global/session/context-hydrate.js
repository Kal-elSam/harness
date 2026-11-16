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

/** Pure read. Warning and rule space is reserved before optional summaries. */
export function buildContextBrief(projectRoot, options = {}) {
  const registry = options.registry ?? loadRegistry(projectRoot);
  const docs = listFeatureDocs({ ...defaultDeps(), ...options.deps }, projectRoot).filter(doc => doc.next);
  if (registry.state === "absent" && !docs.length) return "";
  const status = registryStatus(registry);
  const header = `Host Context: ${registry.digest?.slice(0, 19) ?? "no registry"}; ${Object.entries(status.counts).map(([key, value]) => `${key}=${value}`).join(" ")}`;
  const warnings = registry.state === "invalid"
    ? ["WARNING: invalid registry; decisions cannot be verified."]
    : status.drift.map(d => `WARNING: ${d.id} ${d.state} ${d.path}`);
  const details = [
    ...registry.entries.filter(d => ["approved", "proposed"].includes(d.status))
      .map(d => `${d.id} ${d.status} ${d.source.path}: ${singleLine(d.summary).slice(0, 180)}`),
    ...docs.map(doc => `Feature ${doc.name}: ${singleLine(doc.next)}`)
  ];
  const lines = [header];
  const limit = 2000 - RULES.join("\n").length - 2;
  const append = line => {
    const remaining = limit - lines.join("\n").length - 1;
    if (remaining <= 0) return false;
    lines.push(line.length <= remaining ? line : line.slice(0, Math.max(0, remaining - 1)) + "…");
    return line.length <= remaining;
  };
  for (const line of [...warnings, ...details]) if (!append(line)) break;
  return [...lines, ...RULES].join("\n");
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
  let marker = null;
  if (options.once && options.session) {
    const homeDir = overrides.homeDir ?? resolveHomeDir();
    const identity = createHash("sha256").update(JSON.stringify([root, options.host ?? "unknown", options.session])).digest("hex");
    marker = join(harnessHomePaths(homeDir).sessionsDir, projectKeyForPath(root), "context", identity + ".json");
    try {
      const previous = JSON.parse(readFileSync(marker, "utf8"));
      if (previous.digest === registry.digest) {
        if (options.json) await stdout(JSON.stringify({ ...status, brief: "", suppressed: true }) + "\n");
        return 0;
      }
    } catch { /* Missing or invalid marker: print before recording delivery. */ }
  }
  await stdout(options.json ? JSON.stringify({ ...status, brief, suppressed: false }) + "\n" : brief ? brief + "\n" : "");
  if (marker && brief) {
    await mkdir(dirname(marker), { recursive: true });
    await writeAtomicJson(marker, { digest: registry.digest, time: new Date().toISOString() });
  }
  return 0;
}
