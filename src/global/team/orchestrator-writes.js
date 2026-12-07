// Policy answer for the orchestrating session: may it write files itself, or must it delegate the write?
// The answer is read again at every write by the hook; nothing here is stored and nothing here grants a time window.
// Two identities, never mixed: projectKey is the canonical project identity (the existing key function; linked worktrees of one
// repository share it), and projectRoot is the physical root where writes are authorized (the Git checkout of the session itself, so a
// linked worktree answers its own directory with the key of its main checkout). A consumer compares paths against projectRoot, never
// against the key alone. Outside a Git repository there is no verifiable project scope, so there is no direct mode and no identity.
import { resolveHomeDir } from '../paths.js';
import { resolveProjectRoot } from '../architect/architect-store.js';
import { projectKeyForPath } from '../next/project-key.js';
import { loadGlobalProfile, loadProjectProfile } from '../profile.js';
import { resolveAdmissionState } from './admission-contract.js';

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
 * Answers { mode, reason, projectRoot, projectKey }. Never throws.
 * delegate when: the directory is not inside a Git repository (no verifiable project scope; root and key are null), either profile says delegate (the more restrictive one wins; a project file never loosens a global delegate),
 * a profile value is not "direct" or "delegate", either profile cannot be read, the identity cannot be established, or the admission
 * contract (declared) is in any state other than a proven absent or disabled one. Direct also requires at least one explicit direct profile.
 */
export async function resolveOrchestratorWrites({ cwd, homeDir } = {}, deps = {}) {
  let identity;
  try {
    identity = await identityOf(cwd, deps);
  } catch (error) {
    return delegate(`project identity unavailable: ${error?.message ?? error}`);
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
    return { mode: 'direct', reason: `explicit direct authorization (admission contract ${admission.reason})`, ...identity };
  } catch (error) {
    return delegate(`policy could not be read: ${error?.message ?? error}`, identity);
  }
}
