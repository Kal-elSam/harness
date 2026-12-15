// Policy answer for the orchestrating session: may it write files itself, or must it delegate the write?
// The answer is read again at every write by the hook; nothing here is stored and nothing here grants a time window.
// Two identities, never mixed: projectKey is the canonical project identity (the existing key function; linked worktrees of one
// repository share it), and projectRoot is the physical root where writes are authorized (the Git checkout of the session itself, so a
// linked worktree answers its own directory with the key of its main checkout). A consumer compares paths against projectRoot, never
// against the key alone. Outside a Git repository there is no verifiable project scope, so there is no direct mode and no identity.
import { lstat, realpath } from 'node:fs/promises';
import { posix } from 'node:path';
import { resolveHomeDir } from '../paths.js';
import { resolveProjectRoot } from '../architect/architect-store.js';
import { projectKeyForPath } from '../next/project-key.js';
import { loadGlobalProfile, loadProjectProfile } from '../profile.js';
import { resolveAdmissionState } from './admission-contract.js';

export const DIRECT_MODE_DISABLED_REASON = 'direct mode is disabled until its guarantees are proven';

const delegate = (reason, identity = {}) => ({ mode: 'delegate', reason, projectRoot: identity.projectRoot ?? null, projectKey: identity.projectKey ?? null });

/** The existing identity: the Git checkout root of the session and the canonical key of its project. null when cwd is not inside a Git repository. */
async function identityOf(cwd, deps) {
  let projectRoot;
  try {
    projectRoot = await (deps.resolveRoot ?? resolveProjectRoot)(cwd);
  } catch (error) {
    if (!error?.message?.startsWith('Architect requires a Git repository:')) throw error;
    return null;
  }
  return { projectRoot, projectKey: projectKeyForPath(projectRoot) };
}

/**
 * Answers { mode, reason, projectRoot, projectKey }. Never throws, also for a null or missing argument.
 * Direct mode is DISABLED until its guarantees are proven: this function never answers direct, whatever any profile says. A profile
 * that holds orchestratorWrites "direct", with every other condition met, answers delegate with DIRECT_MODE_DISABLED_REASON.
 * Other delegate reasons: the directory is not inside a Git repository (no verifiable project scope; root and key are null), either profile says delegate (the more restrictive one wins; a project file never loosens a global delegate),
 * a profile value is not "direct" or "delegate", either profile cannot be read, the identity cannot be established, the admission
 * contract (declared) is in any state other than a proven absent or disabled one, or no profile says direct.
 * Reasons are fixed texts: raw error text from a profile, the identity or the admission reader is never forwarded.
 */
export async function resolveOrchestratorWrites(options, deps) {
  const { cwd, homeDir } = options ?? {};
  deps = deps ?? {};
  let identity;
  try {
    identity = await identityOf(cwd, deps);
  } catch {
    return delegate('project identity unavailable');
  }
  if (!identity) return delegate('no verifiable project scope: the directory is not inside a Git repository');
  try {
    const home = homeDir ?? resolveHomeDir();
    const profiles = [['global', await (deps.loadGlobalProfile ?? loadGlobalProfile)(home)], ['project', await (deps.loadProjectProfile ?? loadProjectProfile)(identity.projectRoot)]];
    let explicitlyDirect = false;
    for (const [source, profile] of profiles) {
      const value = profile?.orchestratorWrites;
      if (value === undefined) continue;
      if (value === 'direct') { explicitlyDirect = true; continue; }
      if (value !== 'delegate') return delegate(`${source} profile orchestratorWrites is invalid`, identity);
      return delegate(`${source} profile says delegate`, identity);
    }
    if (!explicitlyDirect) return delegate('no explicit direct authorization', identity);
    const admission = await (deps.resolveAdmissionState ?? resolveAdmissionState)(home, identity.projectRoot, { declared: true });
    if (admission.state !== 'inactive' || !['absent', 'disabled'].includes(admission.reason)) {
      return delegate(`admission contract is ${admission.state}${admission.reason ? ` (${admission.reason})` : ''}`, identity);
    }
    // Every condition for direct holds, but direct mode is disabled until its guarantees are proven (B1): no profile can enable it.
    return delegate(DIRECT_MODE_DISABLED_REASON, identity);
  } catch {
    return delegate('policy could not be read', identity);
  }
}

// Claude Code's own auto-memory is host-owned state outside the repository: the host tells the session to keep its memories in
// `<claude config dir>/projects/<project>/memory/` with the structured edit tools. The write guard lets the main session edit exactly
// that directory of ITS OWN project, nothing else. The hook (hooks/register.ts) cannot import this module, so it carries the same
// rule; both are pinned by the shared fixtures in hooks/register.test.ts (memory-write-fixtures).

/** Claude Code's project directory name: every character that is not a letter or a digit becomes "-" (`/a/.b_c` is `-a--b-c`). */
export const claudeProjectDirName = (cwd) => String(cwd).replace(/[^A-Za-z0-9]/g, '-');

/** The auto-memory directory of the project that `cwd` names, or null when the config directory or the cwd is not absolute. */
export function claudeMemoryDir({ cwd, configDir, home }) {
  const config = (configDir ?? '').trim() || (home ? `${home}/.claude` : '');
  if (!posix.isAbsolute(config) || !posix.isAbsolute(String(cwd ?? ''))) return null;
  return posix.join(posix.resolve(config), 'projects', claudeProjectDirName(posix.resolve(cwd)), 'memory');
}

/** `realpath` of the nearest existing ancestor with the missing tail appended: a missing component is not a link. */
async function physical(path, real) {
  // The path is handed over as spelled, `..` included, so a link followed by `..` resolves as the kernel resolves it.
  let head = path.replace(/\/+$/, '') || '/';
  const tail = [];
  for (let depth = 0; depth < 64; depth++) {
    try {
      return posix.join(await real(head), ...tail);
    } catch (error) {
      if (error?.code !== 'ENOENT' || head === '/') return null;
      tail.unshift(posix.basename(head));
      head = posix.dirname(head);
    }
  }
  return null;
}

/**
 * True only when `file` (resolved against `cwd`) is a file inside the auto-memory directory of the project `cwd` names, by its spelling and
 * by its physical location: `..` is collapsed first, and the target, the memory directory and the projects directory are resolved through
 * symbolic links, so a link inside memory (or a memory directory that is itself a link) never reaches outside it. Never throws.
 * Writes that name another project, a sibling such as `memory-evil`, or the directory itself are refused.
 * The memory is flat: only a direct child `memory/<name>` passes, never a subdirectory. The path is never normalized for the write tool
 * receives it as spelled: a backslash, NUL or control character denies (on POSIX `memory\escape` is a sibling of memory/, not inside it).
 * `lstat` must show projects/<project> and memory as real directories (or missing) and the target as missing or a regular file with link
 * count 1: a link, a hard-linked file or a special file denies.
 * RESIDUAL RACE: the check and the write are separate steps and no check can make them atomic; an actor that can write inside the memory
 * directory could replace the checked target with a symbolic link in between. The flat, link-count-1 rule only narrows what can be prepared.
 */
export async function claudeMemoryPathPermits({ cwd, file, configDir, home }, deps = {}) {
  try {
    if (typeof file !== 'string' || !file.trim() || !posix.isAbsolute(String(cwd ?? ''))) return false;
    // eslint-disable-next-line no-control-regex
    if (/[\\\u0000-\u001f\u007f]/.test(file)) return false;
    const real = deps.realpath ?? realpath;
    const stat = deps.lstat ?? lstat;
    // What the last component is, never following a link: a Stats, null when missing; any other failure refuses (undefined).
    const look = (path) => stat(path).catch((error) => (error?.code === 'ENOENT' ? null : undefined));
    const target = posix.resolve(cwd, file);
    // Claude Code names the project after the cwd it resolved; accept the spelled cwd and its physical spelling.
    const bases = [cwd, await real(posix.resolve(cwd)).catch(() => null)].filter(Boolean);
    for (const base of bases) {
      const memory = claudeMemoryDir({ cwd: base, configDir, home });
      if (!memory || !target.startsWith(`${memory}/`) || target.slice(memory.length + 1).includes('/')) continue;
      const projects = posix.dirname(posix.dirname(memory));
      const projectsReal = await physical(projects, real);
      const memoryReal = await physical(memory, real);
      if (!projectsReal || memoryReal !== posix.join(projectsReal, posix.basename(posix.dirname(memory)), 'memory')) continue;
      const spelled = posix.isAbsolute(file) ? file : `${cwd}/${file}`;
      const targetReal = await physical(spelled, real);
      if (!targetReal || !targetReal.startsWith(`${memoryReal}/`) || targetReal.slice(memoryReal.length + 1).includes('/')) continue;
      // lstat never follows a link, so a dangling link (which realpath reports as missing) shows as a link and denies.
      const [project, dir, node] = [await look(posix.dirname(memory)), await look(memory), await look(spelled)];
      if (project === undefined || dir === undefined || node === undefined) continue;
      if ((project && !project.isDirectory()) || (dir && !dir.isDirectory())) continue;
      if (node === null || (node.isFile() && node.nlink === 1)) return true;
    }
    return false;
  } catch {
    return false;
  }
}
