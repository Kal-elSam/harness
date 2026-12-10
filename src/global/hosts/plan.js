import { isGentleOwnedActor, agentNameToRole, roleAgentName } from "../intelligence/role-catalog.js";
import { mkdir, readdir, rmdir, unlink } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { writeAtomicText } from "../runtime/write-atomic-json.js";
import { readIfExists, backupExclusive } from "../file-safety.js";
import { getHost } from "./registry.js";
import { MARKER_RE } from "./render.js";
import { registerRoleAgents, unregisterRoleAgents } from "../team/roles-init.js";

/** A file is ours only when its marker names this host and the file's own role. */
export function isOurs(text, hostId, stem) {
  if (typeof text !== "string") return false;
  const match = MARKER_RE.exec(text);
  return match?.[1] === hostId && match[2] === stem;
}

/**
 * Preview for one host. Never writes. Roles come from `catalog.registry`, picks by role id.
 * `activeRoles` (L2 U3, selective registration): the responsibilities the project has active (see responsibility-registry.js); a role with a
 * pick outside it gets no file and no registration (`inactive`). Left out, every role with a pick is written, as before.
 * `homeDir` (L2 U6): the Kairo home whose runtime.json binds the transport wrappers (kairo-codex, ...) to the managed CLI through resolveKairoCli; a lost,
 * unavailable or corrupt managed runtime throws and nothing is planned. A caller that names no home gets the unbound wrappers, as before.
 */
export async function planRoleFiles({ host, projectRoot, catalog, picks = {}, env = process.env, activeRoles, homeDir } = {}) {
  const adapter = getHost(host);
  const active = activeRoles === undefined ? null : new Set(activeRoles);
  const roles = [];
  const registrations = [];
  const seen = new Set();
  const wrappers = [];
  for (const rendered of [...(adapter.renderWrapperAgents?.({ env, ...(homeDir === undefined ? {} : { homeDir }) }) ?? []), ...(adapter.renderContextFiles?.() ?? [])]) {
    const path = join(projectRoot, rendered.path);
    const existing = await readIfExists(path);
    const action = existing === null ? "create" : !isOurs(existing, adapter.id, rendered.role)
      ? "skip-foreign" : existing === rendered.content ? "unchanged" : "update";
    wrappers.push({ role: rendered.role, host: adapter.id, provider: rendered.provider, model: null,
      source: rendered.source ?? "wrapper", path, action, content: rendered.content });
    seen.add(path);
  }
  const byAgent = catalog?.registry ? agentNameToRole(catalog).byAgent : new Map();
  for (const [id, entry] of Object.entries(catalog?.registry ?? {})) {
    const pick = picks[id];
    const base = { role: id, host: adapter.id };
    if (isGentleOwnedActor(id)) { roles.push({ ...base, action: "skipped", reason: "owned by gentle-ai" }); continue; }
    if (!pick && !adapter.unsupportedReason) { roles.push({ ...base, action: "no-route" }); continue; }
    if (active && !active.has(id)) { roles.push({ ...base, action: "inactive", reason: "not an active responsibility of this project; no agent registered" }); continue; }
    const rendered = adapter.renderRoleFile({ id, description: entry.description }, pick ?? {});
    const meta = { model: pick?.model ?? null, source: pick?.source ?? null };
    if (rendered.path === null) {
      const wrapper = wrappers.find(entry => entry.role === rendered.wrapperAgent && entry.action !== "skip-foreign");
      roles.push({ ...base, ...meta, action: rendered.reason === "needs-wrapper" ? "needs-wrapper" : "unsupported", reason: rendered.reason,
        ...(rendered.wrapperAgent ? { wrapperAgent: rendered.wrapperAgent, path: wrapper?.path ?? null } : {}) });
      continue;
    }
    // A name the router already attributes to another role must not become a file for this one.
    const agentName = roleAgentName(id);
    const ownerRole = byAgent.get(agentName);
    if (ownerRole !== undefined && ownerRole !== id) {
      roles.push({ ...base, ...meta, action: "name-conflict", agentName, ownerRole,
        reason: `generated agent name ${JSON.stringify(agentName)} for role ${JSON.stringify(id)} is owned by role ${JSON.stringify(ownerRole)}; no file written` });
      continue;
    }
    const path = join(projectRoot, rendered.path);
    if (seen.has(path)) { roles.push({ ...base, ...meta, path, action: "skip-duplicate" }); continue; }
    seen.add(path);
    const existing = await readIfExists(path);
    let action = "create";
    if (existing !== null) {
      if (!isOurs(existing, adapter.id, agentName)) action = "skip-foreign";
      else action = existing === rendered.content ? "unchanged" : "update";
    }
    // Only a file sync generated (or finds unchanged with its own marker) earns the router's recognition of its name.
    if (action === "skip-foreign") {
      roles.push({ ...base, ...meta, path, action, agentName, content: rendered.content,
        reason: `foreign file: ${JSON.stringify(agentName)} exists without this role's Kairo marker; kept as is and not registered for role ${JSON.stringify(id)}` });
      continue;
    }
    registrations.push({ role: id, name: agentName, adapterId: pick?.adapterId ?? null });
    roles.push({ ...base, ...meta, path, action, content: rendered.content });
  }
  return { ok: true, host: adapter.id, applied: false, roles: [...roles, ...wrappers], reasons: [], registrations };
}

export async function applyRoleFiles({ yes, now = Date.now, ...rest } = {}) {
  const plan = await planRoleFiles(rest);
  if (yes !== true) return stripContent(plan);
  const { registrations, ...result } = plan;
  let applied = false;
  const roles = [];
  for (const entry of plan.roles) {
    const { content, ...out } = entry;
    if (entry.action === "create" || entry.action === "update") {
      await mkdir(dirname(entry.path), { recursive: true });
      if (entry.action === "update") out.backupPath = await backupExclusive(entry.path, now());
      await writeAtomicText(entry.path, content);
      applied = true;
    }
    roles.push(out);
  }
  // Recognition follows generation: the router learns the names of the files this apply generated, through the project registry.
  const registration = registrations.length ? await registerRoleAgents({ projectRoot: rest.projectRoot, entries: registrations, yes: true, now }) : { applied: false, names: [] };
  return { ...result, applied: applied || registration.applied, roles, registration };
}

const stripContent = (plan) => ({ ...plan, roles: plan.roles.map(({ content, ...rest }) => rest) });

/** Removes only Kairo-marked role files of this host; foreign files and symlinks are never listed or touched. */
export async function retireRoleFiles({ host, projectRoot, yes } = {}) {
  const adapter = getHost(host);
  const roleDir = adapter.capabilities().roleDir;
  const roles = [];
  let applied = false;
  for (const entry of adapter.renderContextFiles?.() ?? []) {
    const path = join(projectRoot, entry.path);
    if (!isOurs(await readIfExists(path), adapter.id, entry.role)) continue;
    if (yes === true) {
      await unlink(path); applied = true;
      for (const empty of [dirname(path), dirname(dirname(path))]) { try { await rmdir(empty); } catch { break; } }
    }
    roles.push({ role: entry.role, host: adapter.id, path, action: 'remove' });
  }
  if (roleDir) {
    const dir = join(projectRoot, roleDir);
    let names = [];
    try { names = (await readdir(dir)).sort(); } catch (error) { if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error; }
    for (const name of names) {
      const ext = extname(name);
      if (ext !== ".md" && ext !== ".toml") continue;
      const path = join(dir, name);
      const stem = basename(name, ext);
      if (!isOurs(await readIfExists(path), adapter.id, stem)) continue;
      if (yes === true) { await unlink(path); applied = true; }
      roles.push({ role: stem, host: adapter.id, path, action: "remove" });
    }
    if (applied) {
      const removed = roles.filter(entry => entry.action === "remove" && entry.path.startsWith(`${dir}/`)).map(entry => entry.role);
      if (removed.length) await unregisterRoleAgents({ projectRoot, names: removed, yes: true });
    }
    if (applied) for (const empty of [dir, dirname(dir)]) { try { await rmdir(empty); } catch { break; } }
  }
  return { ok: true, host: adapter.id, applied, roles, reasons: [] };
}
