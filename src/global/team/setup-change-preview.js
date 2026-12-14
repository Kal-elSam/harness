// MA24: preview of the changes `kairo setup` would make, before anything is written.
//
// Nothing here writes. Every file the apply would touch is classified from the
// planning functions the apply steps already use (adapter plans, component
// asset dry run, SDD skill plan, Claude kit plan, roles init and sync plans), so
// the preview and the apply cannot drift into two sources of truth. What a step
// cannot say in advance is listed under `unknown`, never guessed.
//
// Actions:
//   create   the path does not exist
//   modify   the path exists; Kairo changes only its own managed part (or, for its
//            own state records, updates them in place) and keeps the rest
//   replace  the path exists and its whole content is replaced
//   keep     the path exists, is relevant to the selection and is not changed
// Owner: `kairo` (Kairo managed), `user` (yours, or another tool's, with only a
// Kairo managed part inside it), `foreign` (not Kairo's, never written).

import { existsSync } from 'node:fs';
import { lstat, readFile, readdir, readlink } from 'node:fs/promises';
import { basename, dirname, join, parse, relative, resolve, sep } from 'node:path';
import { hashBuffer } from '../../hash.js';
import { buildAdapterContext } from '../adapter-context.js';
import { resolveTargetAdapters } from '../registry.js';
import { resolveTargetComponents } from '../component-registry.js';
import { readSavedComponentIds } from '../global-installer.js';
import { LINK_RESOLUTION, installComponentAssets } from '../component-installer.js';
import { harnessHomePaths } from '../paths.js';
import { readGlobalState } from '../state.js';
import { normalizeSddState } from '../integrations/sdd-state.js';
import { planSddConfigure } from '../integrations/sdd-plan.js';
import { SDD_MANAGED_AGENT_IDS } from '../integrations/sdd-destinations.js';
import { sddBackupPathFor } from '../integrations/sdd-rollback.js';
import { assertSafePathChain } from '../integrations/sdd-fs-guard.js';
import { planClaudeKit, routedItem } from '../hosts/claude-kit.js';
import { LEGACY_PLUGIN_ID, MANAGED_PLUGIN_ID } from '../hosts/claude-managed-router.js';
import { runTeamRolesCli } from '../hosts/roles-cli.js';
import { initProjectRoles } from './roles-init.js';
import { userOwnedContent } from '../managed-section.js';
import { aaKeyPaths } from '../observability/artificial-analysis-key.js';
import { inspectManagedRuntime } from '../runtime/managed-state.js';
import { HOST_ADAPTER, findOnPath } from './setup-detect.js';

export const TIMESTAMP = '<timestamp>';
export const HARNESS_STEP = 'managed harness configuration';
const KIT_STEP = 'Claude Code kit';
const STATE_REASON = 'it records the time of the run';
const HISTORY_REASON = 'one line is appended to record that setup ran';
const RECEIPT_REASON = 'a new record of the SDD skills step is written on every apply';
const ASSET_REASON = 'it is rewritten with identical bytes on every run';

export function managedRouterSetupReason(homeDir) {
  const { state } = inspectManagedRuntime({ homeDir });
  return state === 'absent' ? null : `managed runtime evidence (${state}); use kairo runtime to manage the router`;
}

/** Whether the kairo-router plugin is already installed for this user or project (the check the router step uses). */
export async function routerInstalled({ homeDir, cwd, env }) {
  try {
    const installed = JSON.parse(await readFile(join(env.CLAUDE_CONFIG_DIR ?? join(env.HOME ?? homeDir, '.claude'), 'plugins/installed_plugins.json'), 'utf8'));
    const hasPlugin = id => Boolean(installed.plugins?.[id]?.some(entry =>
      entry.scope === 'user' || (['project', 'local'].includes(entry.scope) && entry.projectPath === cwd)));
    return hasPlugin(LEGACY_PLUGIN_ID)
      || (hasPlugin(MANAGED_PLUGIN_ID) && inspectManagedRuntime({ homeDir }).state === 'valid');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return false;
  }
}

const exists = async path => { try { await lstat(path); return true; } catch { return false; } };
const isPattern = path => path.includes(TIMESTAMP);

const isInside = (path, root) => path === root || path.startsWith(root + sep);

/**
 * Where a write to `path` really lands. The base (home or project root) is resolved to its canonical form once;
 * when the path lies under it, the walk starts there and goes component by component, so a link above the base
 * (an alias of the home or of the temp directory, part of the platform) never hides a link below it. Every link
 * is followed, also one that points to nothing yet (a write through it creates its target). `via` is the first
 * link below the base.
 */
async function landing(path, base = null) {
  let hops = 0;
  const walk = async (start, parts, record) => {
    let current = start;
    let via = null;
    for (let index = 0; index < parts.length; index += 1) {
      current = join(current, parts[index]);
      let info;
      try { info = await lstat(current); } catch { return { real: join(current, ...parts.slice(index + 1)), via }; }
      if (!info.isSymbolicLink()) continue;
      hops += 1;
      if (hops > 40) return { real: join(start, ...parts), via };
      if (record && !via) via = current;
      const next = resolve(dirname(current), await readlink(current));
      const { root } = parse(next);
      const rest = await walk(root, [...relative(root, next).split(sep).filter(Boolean), ...parts.slice(index + 1)], false);
      return { real: rest.real, via };
    }
    return { real: current, via };
  };
  const split = target => { const { root } = parse(target); return [root, relative(root, target).split(sep).filter(Boolean)]; };
  if (base && isInside(path, base)) {
    const canonical = (await walk(...split(base), false)).real;
    const found = await walk(canonical, relative(base, path).split(sep).filter(Boolean), true);
    // The link is named as the user spells it (below the base as given), not below the canonical form.
    return { real: found.real, via: found.via ? join(base, relative(canonical, found.via)) : null };
  }
  return walk(...split(path), false);
}

const isLink = async path => { try { return (await lstat(path)).isSymbolicLink(); } catch { return false; } };

/**
 * Build the change list for a confirmed selection. Read-only.
 * @param {object} input homeDir, projectRoot (or null), packageRoot, packageName, agents (adapter ids or null),
 *   components, noDefaultComponents, workspaceRoot, claudeEligible, hostIds (hosts that roles sync would visit),
 *   hostAdapters (adapter ids roles init is limited to, or null), approved, analyst, keyPending, env.
 */
export async function buildSetupChangePreview({
  homeDir, projectRoot = null, packageRoot, packageName, agents = null, components = null, noDefaultComponents = false,
  workspaceRoot = null, claudeEligible = false, hostIds = [], hostAdapters = null, approved = false, analyst = null,
  keyPending = false, env = process.env
}) {
  const paths = harnessHomePaths(homeDir);
  const entries = new Map();
  const unknown = [];
  const unavailable = [];
  const routed = [];
  const scopeOf = path => (projectRoot && (path === projectRoot || path.startsWith(projectRoot + sep)) ? 'project' : 'home');
  const put = entry => {
    const full = { kind: 'file', owner: 'kairo', backup: null, note: null, everyRun: null, steps: [entry.step], scope: scopeOf(entry.path), ...entry };
    entries.set(full.path, full);
    return full;
  };
  const harnessBackup = path => ({
    where: 'harness-backups',
    path: join(paths.backupsDir, TIMESTAMP, relative(homeDir, path).startsWith('..') ? basename(path) : relative(homeDir, path).split(sep).join('__'))
  });
  const besideBackup = path => ({ where: 'beside', path: `${path}.kairo-backup.${TIMESTAMP}` });
  const addBackup = (entry, backup) => {
    entry.backup = entry.backup ? { ...entry.backup, also: [...(entry.backup.also ?? []), backup] } : backup;
    entries.set(backup.path, {
      kind: 'backup', action: 'create', path: backup.path, owner: 'kairo', step: entry.step, steps: [entry.step], scope: scopeOf(entry.path),
      backup: null, note: `copy of ${entry.path}`, everyRun: null, for: entry.path
    });
  };

  // ---------------------------------------------------------------- managed harness configuration
  const savedComponentIds = components == null && !noDefaultComponents ? await readSavedComponentIds(homeDir).catch(() => null) : null;
  const targetComponents = resolveTargetComponents({ components, noDefaultComponents, savedComponentIds, workspaceRoot });
  const context = buildAdapterContext({
    homeDir, packageName, packageRoot, workspaceRoot, components: targetComponents, dryRun: true, timestamp: TIMESTAMP
  });
  const targetAdapters = resolveTargetAdapters(context, agents);
  for (const adapter of targetAdapters) {
    let plan;
    try {
      plan = adapter.plan(context);
    } catch (error) {
      unavailable.push({ step: HARNESS_STEP, text: `${adapter.label}: ${error.message}` });
      continue;
    }
    const configPath = plan.configPath;
    const current = plan.exists ? await readFile(configPath, 'utf8').catch(() => '') : '';
    const action = plan.action === 'create' ? 'create' : plan.action === 'update' ? 'modify' : 'keep';
    const userContent = userOwnedContent(current).trim().length > 0;
    const entry = put({
      path: configPath, step: HARNESS_STEP, action, owner: plan.exists && userContent ? 'user' : 'kairo', boundary: dirname(configPath),
      note: [
        action === 'modify' ? 'only the Kairo managed block changes; the rest is kept' : null,
        action === 'keep' ? 'Kairo managed block is already current' : null
      ].filter(Boolean).join('; ') || null
    });
    if (plan.backupNeeded) addBackup(entry, harnessBackup(configPath));
    if (plan.pacing) await addPacing({ plan: plan.pacing, adapter, put, addBackup, harnessBackup });
  }

  // ---------------------------------------------------------------- component assets under ~/.harness
  const conflicts = [];
  try {
    const assets = await installComponentAssets({ packageRoot, workspaceRoot, paths, components: targetComponents, dryRun: true, conflicts });
    // A symbolic link on the way to a component file is never written, replaced or followed: the component is not installed.
    for (const link of conflicts) {
      const existing = entries.get(link.path);
      if (existing) { existing.components.push(link.component); continue; }
      put({ path: link.path, step: HARNESS_STEP, action: 'conflict', owner: 'foreign', components: [link.component] });
    }
    for (const entry of [...entries.values()].filter(item => item.action === 'conflict')) {
      entry.note = `symbolic link: it is not written, replaced or followed. Setup fails on it before writing anything, so no other file is written either, not even for components without a link. Resolve it by hand: ${LINK_RESOLUTION}`;
    }
    for (const [relativePath, hash] of Object.entries(assets)) {
      const path = join(paths.root, relativePath);
      const boundary = join(paths.root, ...relativePath.split('/').slice(0, 2));
      if (!(await exists(path))) { put({ path, step: HARNESS_STEP, action: 'create', boundary }); continue; }
      const same = hashBuffer(await readFile(path).catch(() => Buffer.alloc(0))) === hash;
      put(same
        ? { path, step: HARNESS_STEP, action: 'keep', boundary, note: 'Kairo copy is already current', everyRun: ASSET_REASON }
        : { path, step: HARNESS_STEP, action: 'replace', boundary, note: 'Kairo copy of a component asset; edits made to it are replaced and no backup is taken' });
    }
  } catch (error) {
    unavailable.push({ step: HARNESS_STEP, text: `component assets: ${error.message}` });
  }

  // ---------------------------------------------------------------- SDD skills
  let state = null;
  try { state = await readGlobalState(paths.statePath); } catch (error) { unavailable.push({ step: 'SDD skills', text: `state: ${error.message}` }); }
  const sddAgents = targetAdapters.map(adapter => adapter.id).filter(id => SDD_MANAGED_AGENT_IDS.includes(id));
  if (targetComponents.some(component => component.id === 'sdd-core') && sddAgents.length > 0) {
    try {
      const sdd = normalizeSddState(state?.sdd ?? null);
      const plan = await planSddConfigure({
        requestedAgentIds: sddAgents, detectedAgentIds: sddAgents, homeDir, packageRoot, persona: sdd.persona,
        personaAgentIds: sdd.personaAgentIds, preservePersona: true,
        trackedFiles: Object.fromEntries(sdd.files.map(file => [file.destinationPath, file.hash])), dryRun: true
      });
      for (const action of plan.actions) {
        const path = action.destinationPath;
        const root = action.kind === 'claude' ? join(homeDir, '.claude', 'skills') : join(homeDir, '.agents', 'skills');
        const chain = action.action === 'create' || action.action === 'update' ? await assertSafePathChain(path, root, homeDir) : { ok: true };
        if (!chain.ok) { put({ path, step: 'SDD skills', action: 'keep', owner: 'foreign', note: `not written: ${chain.reason}` }); continue; }
        if (action.action === 'create') put({ path, step: 'SDD skills', action: 'create', boundary: root });
        else if (action.action === 'update') {
          const entry = put({ path, step: 'SDD skills', action: 'replace', boundary: root, note: 'Kairo skill file that drifted from the shipped copy' });
          // The helper the rollback uses names the file; its receipt id cannot hold the placeholder, so the stand-in is swapped after.
          entry.backup = { where: 'sdd-receipt', path: sddBackupPathFor(homeDir, 'sdd-placeholder', path).replace('sdd-placeholder', `sdd-${TIMESTAMP}`) };
          entries.set(entry.backup.path, { kind: 'backup', action: 'create', path: entry.backup.path, owner: 'kairo', step: 'SDD skills', steps: ['SDD skills'], scope: 'home', backup: null, note: `copy of ${path}`, everyRun: null, for: path });
        } else if (action.action === 'noop') put({ path, step: 'SDD skills', action: 'keep', note: 'already current' });
        else put({ path, step: 'SDD skills', action: 'keep', owner: 'foreign', note: `not Kairo's or changed by you; kept byte for byte (${action.reason})` });
      }
      put({
        path: join(paths.root, 'integrations', 'sdd-core', `sdd-${TIMESTAMP}.json`), step: 'SDD skills', action: 'create', everyRun: RECEIPT_REASON
      });
    } catch (error) {
      unavailable.push({ step: 'SDD skills', text: error.message });
    }
  }

  // ---------------------------------------------------------------- Claude Code kit
  if (claudeEligible) {
    try {
      const kit = await planClaudeKit({ homeDir, projectRoot, preserveManagedWrappers: true });
      const boundary = join(homeDir, '.claude');
      for (const file of kit.files) {
        const path = file.path;
        // A routed responsibility writes no kit file (kairo team roles sync installs it): it is listed as guidance, never as a change.
        if (file.action === 'route') { routed.push(routedItem(file)); continue; }
        if (file.action === 'create') put({ path, step: KIT_STEP, action: 'create', boundary });
        else if (file.action === 'unchanged') put({ path, step: KIT_STEP, action: 'keep', note: 'already current' });
        else if (file.action === 'skip-managed-rebind') put({ path, step: KIT_STEP, action: 'keep', note: 'rebind explicitly with kairo runtime install --rebind-user-wrappers' });
        else if (file.action === 'update') {
          const entry = put({ path, step: KIT_STEP, action: 'replace', boundary, note: 'Kairo-owned file (it carries the Kairo marker); the whole file is replaced' });
          addBackup(entry, besideBackup(path));
        } else {
          put({ path, step: KIT_STEP, action: 'keep', owner: 'foreign', note: file.seen?.symlink ? 'symbolic link, left untouched' : 'a file without the Kairo marker; never touched' });
        }
      }
      const md = kit.claudeMd;
      const prior = entries.get(md.path);
      if (md.action === 'create' || md.action === 'update') {
        if (prior) {
          // The harness adapter manages the same file first; the kit then updates it and keeps a copy next to it.
          prior.steps.push(KIT_STEP);
          if (prior.action === 'keep') prior.action = 'modify';
          prior.note = [prior.note?.replace('Kairo managed block is already current', '').trim() || null, 'the Kairo section of the kit is added or updated'].filter(Boolean).join('; ');
          addBackup(prior, besideBackup(md.path));
        } else {
          const entry = put({ path: md.path, step: KIT_STEP, action: md.action === 'create' ? 'create' : 'modify', owner: md.action === 'create' ? 'kairo' : 'user', boundary,
            note: md.action === 'create' ? null : 'only the Kairo section changes; the rest is kept' });
          if (md.action === 'update') addBackup(entry, besideBackup(md.path));
        }
      } else if (!prior) {
        put({ path: md.path, step: KIT_STEP, action: 'keep', owner: md.action === 'unchanged' ? 'kairo' : 'foreign',
          note: md.action === 'unchanged' ? 'Kairo section is already current' : md.action === 'skip-malformed' ? 'Kairo section markers are unbalanced; left untouched' : 'left untouched' });
      } else if (md.action !== 'unchanged') {
        prior.note = [prior.note, md.action === 'skip-malformed' ? 'the kit leaves it untouched (unbalanced Kairo section markers)' : 'the kit leaves it untouched'].filter(Boolean).join('; ');
      }
    } catch (error) {
      unavailable.push({ step: KIT_STEP, text: error.message });
    }
  }

  // ---------------------------------------------------------------- team steps (project)
  if (projectRoot && (approved || analyst)) {
    if (!approved || analyst) {
      unknown.push({ step: 'analyze, approve', text: `write the team strategy under ${join(paths.sessionsDir, '<project key>')}; its content depends on the analysis` });
      unknown.push({ step: 'roles init, roles sync', text: `write ${join(projectRoot, '.kairo', 'roles.json')} and the project role files of the selected hosts; the files depend on the approved team` });
    } else {
      await addRoles({ projectRoot, homeDir, env, hostIds, hostAdapters, put, addBackup, besideBackup, entries, unavailable });
    }
  }

  // ---------------------------------------------------------------- kairo-router
  if (claudeEligible) {
    const managed = managedRouterSetupReason(homeDir);
    if (managed) unknown.push({ step: 'kairo-router', text: `legacy install skipped: ${managed}`, skipped: true });
    else if (!findOnPath('claude', env)) unknown.push({ step: 'kairo-router', text: 'skipped: the claude CLI is not on PATH, so nothing is installed' , skipped: true });
    else {
      try {
        if (await routerInstalled({ homeDir, cwd: projectRoot ?? workspaceRoot, env })) unknown.push({ step: 'kairo-router', text: 'already installed; nothing changes', skipped: true });
        else unknown.push({ step: 'kairo-router', text: 'runs `claude plugin marketplace add` and `claude plugin install kairo-router@kairo`; the Claude CLI writes its own plugin files and settings, details not available in advance' });
      } catch (error) {
        unavailable.push({ step: 'kairo-router', text: error.message });
      }
    }
  }

  // ---------------------------------------------------------------- Kairo state and the key file
  // A setup that meets a component conflict fails: it records no installation, so the state file is not written.
  if (conflicts.length > 0) {
    put({ path: paths.statePath, step: HARNESS_STEP, action: 'keep', note: 'not updated: setup fails on the conflict above and records no installation' });
  } else {
    put({ path: paths.statePath, step: HARNESS_STEP, action: (await exists(paths.statePath)) ? 'modify' : 'create',
      note: 'Kairo state, updated in place and not backed up', everyRun: STATE_REASON });
  }
  put({ path: paths.historyPath, step: HARNESS_STEP, action: conflicts.length > 0 ? 'keep' : ((await exists(paths.historyPath)) ? 'modify' : 'create'),
    note: conflicts.length > 0 ? 'not updated: setup stops on the conflict above before writing anything' : 'Kairo history, appended to and not backed up',
    everyRun: conflicts.length > 0 ? null : HISTORY_REASON });
  const keyFile = aaKeyPaths(homeDir).file;
  if (keyPending) put({ path: keyFile, step: 'Artificial Analysis key', action: 'create', note: 'private file (mode 600); only its path is shown, never the key' });
  else if (await exists(keyFile)) put({ path: keyFile, step: 'Artificial Analysis key', action: 'keep', note: 'stored key is kept; its value is never shown' });

  // The run stops on a conflict before its first write: every other write listed above does not happen.
  if (conflicts.length > 0) {
    for (const [path, entry] of [...entries]) {
      if (entry.action === 'conflict' || entry.action === 'keep') continue;
      entries.delete(path);
    }
  }

  await annotateLinks({ entries, homeDir, projectRoot, paths });
  addDirectories({ entries, homeDir, projectRoot, put });
  await addSharedDirectories({ entries, put });

  const list = [...entries.values()];
  return { entries: list, unknown, unavailable, ...(routed.length ? { routed } : {}), homeDir, projectRoot, counts: countEntries(list) };
}

async function addPacing({ plan, adapter, put, addBackup, harnessBackup }) {
  const path = plan.path;
  const had = await exists(path);
  // Both files are written by renaming a new file over the path: a link at the path itself is replaced, not written through.
  const base = { path, step: HARNESS_STEP, linkMode: 'replace-link', boundary: dirname(path) };
  if (adapter.id === 'opencode') {
    if (plan.foreign) { put({ ...base, action: 'keep', owner: 'foreign', note: 'a file without the Kairo marker occupies this path; never touched' }); return; }
    if (!had) { put({ ...base, action: 'create' }); return; }
    if (!plan.changed) { put({ ...base, action: 'keep', note: 'Kairo plugin is already current' }); return; }
    const entry = put({ ...base, action: 'replace', note: 'Kairo-owned plugin file (it carries the Kairo marker); the whole file is replaced' });
    addBackup(entry, harnessBackup(path));
    return;
  }
  // Codex hooks: Kairo adds or replaces only its own hook groups and keeps every other group.
  if (!had && !plan.changed) return;
  if (!had) { put({ ...base, action: 'create' }); return; }
  if (!plan.changed) { put({ ...base, action: 'keep', owner: 'user', note: 'Kairo hook registrations are already current' }); return; }
  const entry = put({ ...base, action: 'modify', owner: 'user', note: 'only the Kairo hook registrations change; every other hook is kept' });
  addBackup(entry, harnessBackup(path));
}

/**
 * Symbolic links: for every path the apply writes, say where the write really lands. A link at the path, or in a
 * directory of its path, sends a whole-file write to another file; when that file is outside the Kairo home or
 * outside the directory the entry belongs to, the entry is treated as foreign content that will be overwritten.
 * Two write styles exist (`linkMode`): through the link (the target changes) and rename over the path (the link
 * itself is replaced and the target stays). Read-only: it only reads links.
 */
async function annotateLinks({ entries, homeDir, projectRoot }) {
  const realOf = async path => (await landing(path)).real;
  for (const entry of [...entries.values()]) {
    if (entry.kind === 'directory' || entry.action === 'keep' || entry.action === 'conflict') continue;
    const base = entry.scope === 'project' && projectRoot ? projectRoot : homeDir;
    const { real, via } = await landing(entry.path, base);
    if (entry.kind === 'backup') { if (via && real !== entry.path) entry.linkTarget = real; continue; }
    const self = await isLink(entry.path);
    const through = via ?? (self ? entry.path : null);
    if (!through) continue;
    const backupClause = entry.backup ? 'a backup is taken' : 'no backup is taken';
    if (self && entry.linkMode === 'replace-link') {
      const text = `symbolic link to ${real}: the link itself is replaced by a regular file; the file it points to is left unchanged; ${entry.backup ? 'a backup of its current content is taken' : backupClause}`;
      entry.link = { via: entry.path, real, self: true, outside: false };
      entry.linkTarget = real;
      entry.action = entry.action === 'create' ? 'create' : 'replace';
      entry.warning = text;
      entry.note = [text, entry.note].filter(Boolean).join('; ');
      continue;
    }
    const outside = !isInside(real, await realOf(entry.boundary ?? dirname(entry.path))) || !isInside(real, await realOf(base));
    const where = self ? `symbolic link to ${real}` : `a directory in its path is a symbolic link (${via}), so the file is at ${real}`;
    let text;
    if (entry.action === 'replace' && !(await exists(real))) {
      // Nothing exists at the end of the link: the write creates it there, it overwrites nothing.
      entry.action = 'create';
      text = `${where}: the link points to nothing; ${real} will be created through it`;
      if (outside) entry.owner = 'foreign';
    } else if (entry.action === 'replace') {
      text = `${where}: the content of ${real} will be overwritten; ${backupClause}`;
      if (outside) { entry.owner = 'foreign'; entry.note = null; }
    } else if (entry.action === 'create') text = `${where}: the file is created at ${real}`;
    else text = `${where}: ${self ? 'the target is written through the link' : 'the file is written there'}`;
    entry.link = { via: through, real, self, outside };
    entry.linkTarget = real;
    entry.warning = text;
    entry.note = [text, entry.note].filter(Boolean).join('; ');
  }
}

async function addRoles({ projectRoot, homeDir, env, hostIds, hostAdapters, put, addBackup, besideBackup, entries, unavailable }) {
  try {
    const init = await initProjectRoles({ projectRoot, homeDir, yes: false, env, hostAdapters: hostAdapters ?? undefined });
    const had = await exists(init.path);
    if (init.changed && !had) put({ path: init.path, step: 'roles init', action: 'create' });
    else if (init.changed) {
      const entry = put({ path: init.path, step: 'roles init', action: 'modify', owner: 'user', note: 'discovered agents are added; your existing entries are kept' });
      addBackup(entry, besideBackup(init.path));
    } else if (had) put({ path: init.path, step: 'roles init', action: 'keep', owner: 'user', note: 'no new agent to register' });
  } catch (error) {
    unavailable.push({ step: 'roles init', text: error.message });
  }
  for (const host of hostIds) {
    const savedExit = process.exitCode;
    let result = null;
    try {
      result = await runTeamRolesCli({ rolesAction: 'sync', roleHost: host, cwd: projectRoot, yes: false, json: true }, { homeDir, env, log: () => {} });
    } finally { process.exitCode = savedExit; }
    if (!result?.ok) { unavailable.push({ step: 'roles sync', text: `${host}: the plan could not be read` }); continue; }
    for (const outcome of result.hosts) {
      for (const role of outcome.roles) {
        if (!role.path || entries.has(role.path)) continue;
        if (role.action === 'create') put({ path: role.path, step: 'roles sync', action: 'create' });
        else if (role.action === 'update') {
          const entry = put({ path: role.path, step: 'roles sync', action: 'replace', note: 'Kairo-marked role file; the whole file is replaced' });
          addBackup(entry, besideBackup(role.path));
        } else if (role.action === 'unchanged') put({ path: role.path, step: 'roles sync', action: 'keep', note: 'already current' });
        else if (role.action === 'skip-foreign') put({ path: role.path, step: 'roles sync', action: 'keep', owner: 'foreign', note: 'a file without the Kairo marker; never touched' });
      }
    }
  }
}

function addDirectories({ entries, homeDir, projectRoot, put }) {
  const needed = new Set();
  for (const entry of [...entries.values()]) {
    if (entry.kind === 'directory' || entry.action !== 'create') continue;
    const root = entry.scope === 'project' ? projectRoot : homeDir;
    for (let dir = dirname(entry.path); root && dir.startsWith(root + sep); dir = dirname(dir)) {
      if (!isPattern(dir) && existsSync(dir)) break;
      needed.add(dir);
    }
  }
  for (const dir of needed) put({ path: dir, kind: 'directory', step: 'directories', action: 'create' });
}

/** Entries of other tools that live next to files Kairo writes: reported as kept, never touched. */
async function addSharedDirectories({ entries, put }) {
  const touched = new Set([...entries.keys()]);
  const roots = new Set();
  for (const entry of entries.values()) {
    if (entry.kind !== 'file' || entry.action === 'keep' || entry.action === 'conflict' || entry.step === 'directories') continue;
    if (entry.path.includes(`${sep}.harness${sep}`)) continue;
    let dir = dirname(entry.path);
    const skills = dir.match(/^(.*[\\/]\.(?:agents|claude)[\\/]skills)[\\/]/);
    if (skills) dir = skills[1];
    if (!isPattern(dir) && existsSync(dir)) roots.add(dir);
  }
  for (const dir of roots) {
    let names;
    try { names = await readdir(dir); } catch { continue; }
    const foreign = names.filter(name => {
      const path = join(dir, name);
      return ![...touched].some(touchedPath => touchedPath === path || touchedPath.startsWith(path + sep));
    });
    if (foreign.length === 0) continue;
    put({ path: dir, kind: 'directory', step: 'shared directory', action: 'keep', owner: 'foreign',
      note: `${foreign.length} other item(s) of yours or of other tools stay untouched` });
  }
}

function countEntries(list) {
  const counts = { create: 0, modify: 0, replace: 0, keep: 0, directories: 0, backups: 0 };
  for (const entry of list) {
    if (entry.kind === 'backup') counts.backups += 1;
    else if (entry.kind === 'directory') { if (entry.action === 'create') counts.directories += 1; }
    else counts[entry.action] = (counts[entry.action] ?? 0) + 1;
  }
  return counts;
}

/** Entries that really write, for the confirmation: replace, as a flat list. */
export const replaceEntries = preview => preview.entries.filter(entry => entry.kind === 'file' && entry.action === 'replace');

/** Replaced entries the user must see by name: foreign content, or a path reached through a symbolic link. */
export const namedReplaceEntries = preview => replaceEntries(preview).filter(entry => entry.owner === 'foreign' || entry.link);

const NAMED_LIMIT = 3;

/** The question that asks for the explicit yes; it names the replaced foreign or linked paths. */
export function confirmationQuestion(preview) {
  const tail = '[y/N] (type y or yes to apply; Enter cancels): ';
  const replacing = replaceEntries(preview).length;
  if (replacing === 0) return `Apply these changes? ${tail}`;
  const named = namedReplaceEntries(preview);
  let detail = '';
  if (named.length > 0) {
    const shown = named.slice(0, NAMED_LIMIT).map(entry => displayPath(preview, entry.path) + (entry.linkTarget ? ` -> ${shortenPaths(preview, entry.linkTarget)}` : ''));
    const more = named.length > NAMED_LIMIT ? ` and ${named.length - NAMED_LIMIT} more (the full list: kairo setup --dry-run --verbose)` : '';
    detail = `, ${named.length} of them content of yours or of another tool, or behind a symbolic link (${shown.join(', ')}${more})`;
  }
  return `Apply these changes, including replacing ${replacing} existing file(s) listed under "Will replace"${detail}? ${tail}`;
}

/** Home and project prefixes inside free text shortened like displayPath. */
export function shortenPaths(preview, text) {
  let out = String(text);
  if (preview.projectRoot) out = out.split(`${preview.projectRoot}${sep}`).join('./');
  return out.split(`${preview.homeDir}${sep}`).join('~/');
}

/** Home-relative `~/x`, project-relative `./x`, otherwise the absolute path. */
export function displayPath(preview, path) {
  const { projectRoot, homeDir } = preview;
  if (projectRoot && path.startsWith(projectRoot + sep)) return `./${relative(projectRoot, path).split(sep).join('/')}`;
  if (path.startsWith(homeDir + sep)) return `~/${relative(homeDir, path).split(sep).join('/')}`;
  return path;
}

const LIMITS = { create: 8, keep: 8, modify: 20, replace: 20 };
const HEADINGS = {
  create: 'Will create',
  modify: 'Will modify (Kairo changes only its own managed part; the rest of the file is kept)',
  replace: 'Will replace (the whole existing file is replaced)',
  keep: 'Kept as it is',
  conflict: 'Will not be written (conflict: a symbolic link is never written through or replaced)'
};

/** Directory summary line key: the deepest directory shared by enough entries to keep the list short. */
function summarize(preview, items, limit) {
  let depth = Math.max(...items.map(item => displayPath(preview, item.path).split('/').length - 1));
  for (; depth >= 2; depth -= 1) {
    const groups = new Map();
    for (const item of items) {
      const parts = displayPath(preview, item.path).split('/');
      const key = `${parts.slice(0, Math.min(depth, parts.length - 1)).join('/')}/`;
      groups.set(key, (groups.get(key) ?? 0) + 1);
    }
    if (groups.size <= limit || depth === 2) return [...groups].map(([key, count]) => `${key}  ${count} item(s)`);
  }
  return [];
}

function entryLine(preview, entry) {
  const parts = [];
  if (entry.owner === 'user') parts.push('yours, with a Kairo managed part');
  else if (entry.owner === 'foreign') parts.push('not Kairo\'s');
  else parts.push('Kairo managed');
  if (entry.note) parts.push(shortenPaths(preview, entry.note));
  if (entry.backup) parts.push(`backup ${entry.backup.where === 'beside' ? 'next to it' : 'at'}: ${displayPath(preview, entry.backup.path)}`);
  if (entry.everyRun) parts.push(`rewritten on every run: ${entry.everyRun}`);
  return `    ${displayPath(preview, entry.path)}  (${parts.join('; ')})`;
}

/**
 * Lines for the Review step and the previews. `full` lists every entry; otherwise long groups are
 * summarized per directory and the caller's hint names the way to see the full list.
 */
export function formatChangePreview(preview, { full = false, fullHint = 'the full list: kairo setup --dry-run --verbose' } = {}) {
  const lines = ['  Files and directories (nothing is written until you confirm):'];
  let summarized = false;
  for (const action of ['create', 'modify', 'replace', 'conflict', 'keep']) {
    const files = preview.entries.filter(entry => entry.kind === 'file' && entry.action === action);
    // The conflict group appears only when there is a conflict, so every other preview reads as before.
    if (action === 'conflict') {
      if (files.length === 0) continue;
      lines.push(`  ${HEADINGS.conflict}: ${files.length} path(s)`);
      for (const entry of files) lines.push(entryLine(preview, entry));
      continue;
    }
    const dirs = preview.entries.filter(entry => entry.kind === 'directory' && entry.action === action);
    const dirCount = action === 'create' ? `, ${dirs.length} director${dirs.length === 1 ? 'y' : 'ies'}` : '';
    if (files.length === 0 && (action !== 'create' || dirs.length === 0)) { lines.push(`  ${HEADINGS[action].split(' (')[0]}: none`); continue; }
    lines.push(`  ${HEADINGS[action]}: ${files.length} file(s)${dirCount}`);
    if (full || files.length <= LIMITS[action]) {
      for (const entry of files) lines.push(entryLine(preview, entry));
      if (full && action === 'create') for (const entry of dirs) lines.push(`    ${displayPath(preview, entry.path)}/  (directory)`);
    } else {
      summarized = true;
      for (const line of summarize(preview, files, LIMITS[action])) lines.push(`    ${line}`);
      // Risky groups never hide a single file behind a summary without saying so.
      if (action === 'modify' || action === 'replace') for (const entry of files) lines.push(entryLine(preview, entry));
    }
  }
  const shared = preview.entries.filter(entry => entry.kind === 'directory' && entry.action === 'keep');
  if (shared.length) {
    lines.push(`  Not touched: other items in ${shared.length} director${shared.length === 1 ? 'y' : 'ies'} that Kairo also writes to`);
    for (const entry of shared) lines.push(`    ${displayPath(preview, entry.path)}/  (${entry.note})`);
  }
  const backups = preview.entries.filter(entry => entry.kind === 'backup');
  if (backups.length === 0) lines.push('  Backups taken before files change: none needed');
  else {
    const byHand = backups.some(entry => !entry.path.includes(`${sep}.harness${sep}backups${sep}`));
    lines.push(`  Backups taken before files change: ${backups.length} file(s); restore the ones under ~/.harness/backups with: kairo rollback --to <timestamp> --apply${byHand ? '; restore any other backup by copying the backup file back over the file by hand' : ''}`);
    for (const entry of full ? backups : backups.slice(0, 5)) lines.push(`    ${displayPath(preview, entry.path)}  (copy of ${displayPath(preview, entry.for)})`);
    if (!full && backups.length > 5) { summarized = true; lines.push(`    ... and ${backups.length - 5} more`); }
  }
  const everyRun = preview.entries.filter(entry => entry.kind === 'file' && entry.everyRun && entry.action !== 'keep');
  if (everyRun.length) lines.push(`  Rewritten on every run, even when nothing else changes: ${everyRun.map(entry => displayPath(preview, entry.path)).join(', ')}`);
  const written = preview.unknown.filter(item => !item.skipped);
  if (written.length) {
    lines.push('  Will be written by this step, details not available in advance:');
    for (const item of written) lines.push(`    ${item.step}: ${item.text}`);
  }
  for (const item of preview.unknown.filter(entry => entry.skipped)) lines.push(`  Not run: ${item.step}: ${item.text}`);
  for (const item of preview.routed ?? []) lines.push(`  Needs a separate step: ${item.step}: ${item.text}`);
  for (const item of preview.unavailable) lines.push(`  Could not be planned: ${item.step}: ${item.text}. That step would fail when applied.`);
  if (summarized) lines.push(`  Long lists are summarized per directory (${fullHint}).`);
  return lines;
}

/** Plain-data view for JSON reports: paths shortened, no file content. */
export function changeSummary(preview) {
  return {
    counts: preview.counts,
    entries: preview.entries.filter(entry => entry.kind !== 'directory').map(entry => ({
      path: displayPath(preview, entry.path), kind: entry.kind, action: entry.action, owner: entry.owner,
      ...(entry.backup ? { backup: displayPath(preview, entry.backup.path) } : {}), ...(entry.everyRun ? { everyRun: entry.everyRun } : {}),
      ...(entry.link ? { linkTarget: shortenPaths(preview, entry.linkTarget), warning: shortenPaths(preview, entry.warning) } : {})
    })),
    unknown: preview.unknown, unavailable: preview.unavailable,
    ...(preview.routed ? { routed: preview.routed } : {})
  };
}

/** Whether an actual path matches a predicted path (placeholders match one path segment of any text). */
export function matchesPredicted(predicted, actual) {
  if (!isPattern(predicted)) return predicted === actual;
  const escaped = predicted.split(TIMESTAMP).map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^/\\\\]+');
  return new RegExp(`^${escaped}$`).test(actual);
}
