import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { isAbsolute, posix, relative, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { mkdir } from "node:fs/promises";
import { acquireRequestLock } from "../architect/architect-store.js";
import { writeAtomicJson } from "../runtime/write-atomic-json.js";
import { defaultDeps, tryGit } from "./continue.js";
import { canonicalizeProjectPath } from "../next/project-key.js";

const REGISTRY = "docs/decisions/registry.json";
const STATUSES = new Set(["proposed", "approved", "superseded", "rejected"]);
const strings = value => Array.isArray(value) && value.every(v => typeof v === "string" && v.trim());
export const digest = value => "sha256:" + createHash("sha256").update(value).digest("hex");
const normalize = value => String(value).normalize("NFKC").normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();
const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Real path of the nearest existing ancestor plus the missing remainder, so a not-yet-created file still resolves. */
function realpathLoose(path) {
  const rest = [];
  for (let current = path; ; current = posix.dirname(current)) {
    try { return posix.join(realpathSync(current), ...rest); }
    catch { if (current === posix.dirname(current)) return path; rest.unshift(posix.basename(current)); }
  }
}

/** One spelling per surface: repo-relative, forward slashes, no `.`, `..` or repeated separators. */
export function normalizeSurface(surface, projectRoot) {
  let path = String(surface).trim().replace(/^`+|`+$/g, "").trim().replace(/\\/g, "/");
  if (path.startsWith("/") && projectRoot) {
    const roots = new Set([projectRoot.replace(/\\/g, "/")]);
    try { roots.add(realpathSync(projectRoot).replace(/\\/g, "/")); } catch { /* keep the given root */ }
    const candidates = [posix.normalize(path), realpathLoose(posix.normalize(path))];
    for (const candidate of candidates) {
      const root = [...roots].find(r => candidate === r || candidate.startsWith(r.replace(/\/$/, "") + "/"));
      if (root) { path = candidate.slice(root.length).replace(/^\/+/, ""); break; }
    }
  }
  const normalized = posix.normalize(path || ".");
  return normalized === "." ? "" : normalized.replace(/^\.\//, "");
}

function localPath(path) {
  return typeof path === "string" && path.length > 0 && !isAbsolute(path)
    && !path.includes("\\") && !path.split("/").includes("..");
}

/** Validate structure only: source drift is a load state, not a schema error. */
export function validateRegistry(object, projectRoot) {
  const reasons = [];
  if (object?.version !== 1 || !Array.isArray(object?.decisions)) return ["Expected version 1 and a decisions array."];
  const ids = new Set();
  for (const entry of object.decisions) {
    if (!entry || typeof entry !== "object") { reasons.push("Decision must be an object."); continue; }
    for (const field of ["id", "title", "statusNote", "summary", "receivedAt"]) {
      if (typeof entry[field] !== "string" || !entry[field].trim()) reasons.push(`${entry.id ?? "?"}: missing ${field}`);
    }
    if (!STATUSES.has(entry.status)) reasons.push(`${entry.id}: invalid status`);
    if (ids.has(entry.id)) reasons.push(`${entry.id}: duplicate id`);
    ids.add(entry.id);
    if (!strings(entry.scope) || !entry.scope.length) reasons.push(`${entry.id}: scope must contain strings`);
    for (const field of ["supersedes", "relatedDecisions", "evidenceRefs", "aliases", "paths"]) {
      if ((field in entry || !["aliases", "paths"].includes(field)) && !strings(entry[field])) reasons.push(`${entry.id}: invalid ${field}`);
    }
    if (!localPath(entry.source?.path) || !/^sha256:[a-f0-9]{64}$/.test(entry.source?.revision ?? "")) reasons.push(`${entry.id}: invalid source path or revision`);
    if (Array.isArray(entry.paths) && entry.paths.some(path => !localPath(path))) reasons.push(`${entry.id}: invalid governed path`);
    const dated = typeof entry.approvedAt === "string" && entry.approvedAt.trim();
    if (entry.status === "approved" ? !dated : entry.status === "superseded" ? "approvedAt" in entry && !dated : "approvedAt" in entry) reasons.push(`${entry.id}: approvedAt required when approved, optional when superseded, absent otherwise`);
    if ("supersededBy" in entry && (entry.status !== "superseded" || typeof entry.supersededBy !== "string" || !entry.supersededBy.trim())) reasons.push(`${entry.id}: supersededBy only on a superseded entry, as an id`);
  }
  for (const entry of object.decisions) {
    for (const ref of [...(Array.isArray(entry?.supersedes) ? entry.supersedes : []), ...(Array.isArray(entry?.relatedDecisions) ? entry.relatedDecisions : [])]) {
      if (!ids.has(ref)) reasons.push(`${entry.id}: unknown reference ${ref}`);
    }
    if (typeof entry?.supersededBy === "string" && !ids.has(entry.supersededBy)) reasons.push(`${entry.id}: unknown reference ${entry.supersededBy}`);
  }
  return reasons;
}

/** Never mistake unreadable content for an absent registry. */
export function loadRegistry(projectRoot) {
  let bytes;
  try {
    const real = realpathSync(resolve(projectRoot, REGISTRY));
    const rel = relative(realpathSync(projectRoot), real);
    if (rel.startsWith("..") || isAbsolute(rel)) return { state: "invalid", entries: [], digest: null, reasons: [REGISTRY + " resolves outside the project"] };
    bytes = readFileSync(real);
  } catch (error) {
    return error.code === "ENOENT" ? { state: "absent", entries: [], digest: null }
      : { state: "invalid", entries: [], digest: null, reasons: ["Cannot read " + REGISTRY] };
  }
  const hash = digest(bytes);
  let registry;
  try { registry = JSON.parse(bytes.toString("utf8")); }
  catch { return { state: "invalid", entries: [], digest: hash, reasons: ["Malformed JSON in " + REGISTRY] }; }
  const reasons = validateRegistry(registry, projectRoot);
  if (reasons.length) return { state: "invalid", entries: [], digest: hash, reasons };
  const entries = registry.decisions.map(entry => {
    let sourceState;
    try {
      const root = realpathSync(projectRoot);
      const path = realpathSync(resolve(root, entry.source.path));
      const rel = relative(root, path);
      if (rel.startsWith("../") || isAbsolute(rel)) sourceState = "missing";
      else sourceState = digest(readFileSync(path)) === entry.source.revision ? "verified" : "drift";
    } catch { sourceState = "missing"; }
    return { ...entry, sourceState };
  });
  return { state: "ok", registry, entries, digest: hash };
}

function phraseIn(text, phrase) {
  return new RegExp(`(^|[^\\p{L}\\p{N}_])${escape(phrase)}(?=$|[^\\p{L}\\p{N}_])`, "u").test(text);
}

export function relatedDecisions(text, surfaces = [], registry) {
  const normalized = normalize(text);
  const spellings = surfaces.map(surface => normalizeSurface(surface));
  const terms = new Set(normalized.match(/[\p{L}\p{N}]{3,}/gu) ?? []);
  return (registry?.entries ?? []).flatMap(decision => {
    let reason = null;
    if (phraseIn(String(text).toLowerCase(), decision.id.toLowerCase())) reason = "id";
    else if ((decision.aliases ?? []).some(alias => phraseIn(normalized, normalize(alias)))) reason = "alias";
    else if (spellings.some(surface => (decision.paths ?? []).some(path => surface.startsWith(normalizeSurface(path))))) reason = "path";
    else if (decision.scope.some(scope => (normalize(scope).match(/[\p{L}\p{N}]{3,}/gu) ?? []).some(term => terms.has(term)))) reason = "scope";
    return reason ? [{ ...decision, reason, advisory: reason === "scope" || decision.status === "proposed" }] : [];
  });
}

export function parseProposalHeader(text) {
  const result = { decisionId: null, consulted: [], supersedes: [] };
  for (const line of String(text).split(/\r?\n/)) {
    const match = line.match(/^\s*(Decision-Id|Decisions-Consulted|Supersedes)\s*:\s*(.*?)\s*$/i);
    if (!match) continue;
    const key = match[1].toLowerCase();
    if (key === "decision-id") result.decisionId = match[2];
    else result[key === "supersedes" ? "supersedes" : "consulted"].push(...match[2].split(",").map(s => s.trim()).filter(Boolean));
  }
  return result;
}

export function checkProposal(text, surfaces = [], registry, { supersedes } = {}) {
  const header = parseProposalHeader(text);
  // Registration replaces the text's Supersedes field with the explicit CLI input.
  if (supersedes !== undefined) header.supersedes = supersedes;
  const matches = relatedDecisions(text, surfaces, registry);
  const advisories = matches.filter(m => m.advisory);
  const referenced = [...header.consulted, ...header.supersedes];
  // Only Decisions-Consulted acknowledges; naming an id under Supersedes never does.
  const related = matches.filter(m => !m.advisory && m.status === "approved");
  for (const id of header.supersedes) {
    const decision = registry?.entries?.find(d => d.id === id && d.status === "approved");
    if (decision && !related.some(d => d.id === id)) related.push(decision);
  }
  const result = (name, decisions = [], extra = {}) => ({
    result: name, decisions, advisories,
    remedy: decisions.length ? "Decisions-Consulted: " + decisions.map(d => d.id).join(", ") : null, ...extra
  });
  if (registry?.state === "absent") return result("ok");
  if (registry?.state === "invalid") return result("unverifiable", [], { reasons: registry.reasons, remedy: "Repair docs/decisions/registry.json and verify its sources." });
  const unverifiable = related.filter(d => d.sourceState !== "verified");
  if (unverifiable.length) return result("unverifiable", unverifiable, { remedy: "Read and restore the named sources or explicitly register their replacement with kairo decisions add." });
  const unknown = referenced.filter(id => !(registry?.entries ?? []).some(d => d.id === id));
  if (unknown.length) return result("unknown_reference", [], { unknown, remedy: "Remove unknown references: " + unknown.join(", ") });
  const duplicate = (registry?.entries ?? []).find(d => d.id === header.decisionId);
  if (duplicate) return result("duplicate_identity", [duplicate], { remedy: "Decision-Id: <new unique id>" });
  const unacknowledged = related.filter(d => !header.consulted.includes(d.id));
  return result(unacknowledged.length ? "unacknowledged" : "ok", unacknowledged);
}

export function registryStatus(registry) {
  return { state: registry.state, digest: registry.digest,
    counts: Object.fromEntries([...STATUSES].map(status => [status, registry.entries.filter(d => d.status === status).length])),
    drift: registry.entries.filter(d => d.sourceState !== "verified").map(d => ({ id: d.id, path: d.source.path, state: d.sourceState })),
    reasons: registry.reasons ?? [] };
}

export async function addDecision(input) {
  const root = realpathSync(resolve(input.projectRoot ?? process.cwd()));
  const file = input.file ?? input.source?.path;
  const required = ["id", "title", "status", "summary", "receivedAt", "statusNote"];
  if (required.some(key => typeof input[key] !== "string" || !input[key].trim())
    || !strings(input.scope) || !input.scope.length || !localPath(file)) {
    return { result: "usage", remedy: "Provide id, title, status, scope, summary, received-at, status-note and a repository-relative --file." };
  }
  // Reuse the repository's token-owned, dead-process-aware exclusive lock.
  const key = createHash("sha256").update("kairo.decision-registry/v1").digest("hex");
  let lock;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try { lock = await acquireRequestLock(root, key); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
    if (lock?.acquired) break;
    await delay(20);
  }
  if (!lock?.acquired) return { result: "unverifiable", remedy: "Registry busy; retry after the current registration finishes." };
  try {
    const registry = loadRegistry(root);
    if (registry.state === "invalid") return checkProposal("", [], registry);
    let bytes;
    try {
      const canonicalRoot = realpathSync(root);
      const canonicalFile = realpathSync(resolve(root, file));
      const rel = relative(canonicalRoot, canonicalFile);
      if (rel.startsWith("../") || isAbsolute(rel)) throw new Error("Outside repository");
      bytes = readFileSync(canonicalFile);
    } catch { return { result: "usage", remedy: "Provide a readable source file inside the project: " + file }; }
    const duplicate = registry.entries.find(d => d.id === input.id);
    if (duplicate) return { result: "duplicate_identity", decisions: [duplicate], remedy: "Decision-Id: <new unique id>" };
    const text = bytes.toString("utf8");
    const supersedes = input.supersedes ?? [];
    const checked = checkProposal(text, [], registry, { supersedes });
    if (checked.result !== "ok") return checked;
    const header = parseProposalHeader(text);
    if (header.decisionId && header.decisionId !== input.id) return { result: "usage", remedy: "Match --id to the document's Decision-Id." };
    const unconsulted = supersedes.filter(id => !header.consulted.includes(id));
    if (unconsulted.length) {
      return { result: "unacknowledged", decisions: registry.entries.filter(d => unconsulted.includes(d.id)),
        advisories: checked.advisories, remedy: "Decisions-Consulted: " + unconsulted.join(", ") };
    }
    if (input.status !== "approved" && registry.entries.some(d => supersedes.includes(d.id) && d.status === "approved")) {
      return { result: "usage", remedy: "A proposed decision cannot replace an approved one; register it as approved with --approved-at." };
    }
    const entry = Object.fromEntries(required.map(key => [key, input[key]]));
    Object.assign(entry, { scope: input.scope, source: { path: file, revision: digest(bytes) },
      supersedes, relatedDecisions: input.relatedDecisions ?? [], evidenceRefs: input.evidenceRefs ?? [] });
    if (input.approvedAt !== undefined) entry.approvedAt = input.approvedAt;
    for (const field of ["aliases", "paths"]) if (input[field] !== undefined) entry[field] = input[field];
    const next = { ...(registry.registry ?? { version: 1 }), decisions: [
      ...(registry.registry?.decisions ?? []).map(d => {
        if (!supersedes.includes(d.id)) return d;
        return { ...d, status: "superseded", supersededBy: d.supersededBy ?? input.id };
      }), entry
    ] };
    const reasons = validateRegistry(next, root);
    if (reasons.length) return { result: "usage", reasons, remedy: "Correct the entry fields and references before registering." };
    await mkdir(resolve(root, "docs/decisions"), { recursive: true });
    await writeAtomicJson(resolve(root, REGISTRY), next);
    return { result: "ok", entry };
  } finally { await lock.release(); }
}

export const proposalExitCode = result => result === "ok" ? 0 : result === "usage" ? 1 : result === "unverifiable" ? 3 : 2;

export async function runDecisions(options, overrides = {}) {
  const stdout = overrides.stdout ?? (text => process.stdout.write(text));
  const cwd = options.cwd ?? process.cwd();
  const root = canonicalizeProjectPath(tryGit({ ...defaultDeps(), ...overrides }, ["rev-parse", "--show-toplevel"], cwd, cwd));
  let result;
  try {
    if (options.surfaces) options = { ...options, surfaces: options.surfaces.map(surface => normalizeSurface(surface, root)) };
    if (options.action === "add") result = await addDecision({ ...options, projectRoot: root });
    else {
      const registry = loadRegistry(root);
      if (options.action === "list") result = { result: "ok", ...registry };
      else {
        const file = options.file ?? options.proposal;
        if ((file !== undefined) === (options.text !== undefined)) return output({ result: "usage", remedy: "Provide exactly one text or file input." });
        const text = file !== undefined ? readFileSync(resolve(root, file), "utf8") : options.text;
        result = options.action === "relevant" ? { result: "ok", state: registry.state, decisions: relatedDecisions(text, options.surfaces, registry), reasons: registry.reasons ?? [] }
          : checkProposal(text, options.surfaces, registry);
      }
      // An absent registry is reported, never hidden behind a bare "ok".
      if (registry.state === "absent") result = { ...result, state: "absent" };
    }
  } catch { result = { result: "usage", remedy: "Cannot read input or write the registry; check paths and permissions." }; }
  return output(result);

  function output(value) {
    if (options.json) stdout(JSON.stringify(value) + "\n");
    else {
      const entries = value.decisions ?? value.entries ?? (value.entry ? [value.entry] : []);
      stdout([value.result, ...entries.map(d => `${d.id} ${d.status} ${d.source.path}${d.sourceState && d.sourceState !== "verified" ? ` (${d.sourceState})` : ""}`),
        ...(value.unknown ?? []).map(id => `${id} (no registered source)`),
        ...(value.state === "absent" ? ["Registry absent: no decisions are registered in " + REGISTRY + "."] : []),
        ...(value.reasons ?? []), ...(value.remedy ? [value.remedy] : [])].join("\n") + "\n");
    }
    return proposalExitCode(value.result);
  }
}
