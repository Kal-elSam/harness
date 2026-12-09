// Setup detection: for every host, three separate facts with their evidence.
//   executable     found on PATH (with its path), not found, or not checked
//   configuration  detected or not, from the existing host detection
//   authentication verified, credentials stored, not signed in, not verifiable,
//                  or not checked
// Authentication comes only from the provider connections status for the
// providers it covers, never from a directory existing. Nothing here calls a
// model, a paid probe or the network: the only processes are the allowlisted
// version and status commands in DETECT_COMMANDS, run only for executables that
// were found on PATH, all providers concurrently (worst case: one version call
// plus one status call per provider, each bounded by the per-call timeout).

import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { listHosts } from '../hosts/registry.js';
import { createProviderConnections, DEFAULT_STATUS_TIMEOUT_MS } from '../provider-connections/service.js';
import { createSpawnRunner } from '../provider-connections/runner.js';
import { PROVIDER_IDS, PROVIDER_LABELS, STATUS_ARGV } from '../provider-connections/allowlist.js';
import { GLOBAL_AGENT_IDS } from '../registry.js';

/** Host id to provider id, for the hosts the provider connections status covers. */
export const HOST_PROVIDER = Object.freeze({ 'claude-code': 'claude', codex: 'codex', opencode: 'opencode-go', cursor: 'cursor' });
/** Host id to the managed adapter id that setup configures for it. */
export const HOST_ADAPTER = Object.freeze({ 'claude-code': 'claude', codex: 'codex', opencode: 'opencode', cursor: 'cursor', pi: 'pi' });
/** Every process detection can run, as argv. Nothing else is ever executed. */
export const DETECT_COMMANDS = Object.freeze(Object.values(STATUS_ARGV).flatMap(entry => [entry.version, entry.auth]));
/** Worst case per provider: the version call, then the status call, each bounded by the per-call timeout. */
export const DETECT_WORST_CASE_MS = 2 * DEFAULT_STATUS_TIMEOUT_MS;

/** Find an executable on PATH without running it. Returns its path or null. */
export function findOnPath(name, env = process.env, platform = process.platform) {
  const names = platform === 'win32' ? [name, ...['.exe', '.cmd', '.bat'].map(ext => `${name}${ext}`)] : [name];
  for (const dir of (env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean)) {
    for (const candidate of names) {
      const path = join(dir, candidate);
      try {
        if (!statSync(path).isFile()) continue;
        accessSync(path, constants.X_OK);
        return path;
      } catch { /* Continue through PATH. */ }
    }
  }
  return null;
}

const REASONS = {
  timeout: 'status check timed out',
  cancelled: 'status check was cancelled',
  spawn_error: 'status check could not run',
  not_installed: 'executable could not be started'
};

// The provider statuses whose answer only proves that credentials exist, never that a sign-in works.
const STORED_ONLY = new Set(['opencode-go']);

function authenticationFact(status) {
  const auth = status?.authentication;
  if (!auth) return { state: 'not-checked', reason: 'no status was returned' };
  if (auth.state === 'authenticated') {
    // A signed-in answer counts only when the status command itself ran successfully.
    if (auth.statusExitCode !== 0) {
      return { state: 'not-checked', reason: Number.isInteger(auth.statusExitCode)
        ? `status command exited with code ${auth.statusExitCode}` : 'the status command did not report an exit code' };
    }
    if (auth.advisory) return { state: 'not-verifiable', reason: 'the provider status is advisory and does not prove a real call works' };
    if (STORED_ONLY.has(status.providerId)) return { state: 'stored' };
    return { state: 'verified' };
  }
  if (auth.state === 'unauthenticated') return { state: 'not-signed-in' };
  if (REASONS[auth.reason]) return { state: 'not-checked', reason: REASONS[auth.reason] };
  return { state: 'not-verifiable', reason: 'the status output was not recognized' };
}

export async function detectSetupFacts({
  homeDir,
  projectRoot = null,
  env = process.env,
  hosts = listHosts(),
  findExecutable = findOnPath,
  createConnections = createProviderConnections,
  statusTimeoutMs
} = {}) {
  const facts = hosts.map(host => {
    const configuration = host.detect({ homeDir, projectRoot, env });
    const providerId = HOST_PROVIDER[host.id] ?? null;
    const name = providerId ? STATUS_ARGV[providerId].version[0] : null;
    let executable = { state: 'not-checked', reason: 'no known executable name' };
    if (name) {
      const path = findExecutable(name, env);
      executable = path ? { state: 'found', name, path } : { state: 'not-found', name };
    }
    return {
      id: host.id,
      providerId,
      executable,
      configuration: { state: configuration.installed ? 'detected' : 'not-detected', evidence: configuration.evidence ?? [] },
      authentication: { state: 'not-checked', reason: executable.state === 'found' ? 'status not read' : 'executable is not available' }
    };
  });
  const queried = facts.filter(fact => fact.executable.state === 'found' && fact.providerId).map(fact => fact.providerId);
  let statuses = new Map();
  let failure = null;
  if (queried.length > 0) {
    try {
      const connections = createConnections({ homeDir, runner: createSpawnRunner({ env }), ...(statusTimeoutMs ? { statusTimeoutMs } : {}) });
      const { providers } = await connections.status({ providerIds: queried });
      statuses = new Map(providers.map(provider => [provider.providerId, provider]));
    } catch (error) {
      failure = `status check failed (${error?.code ?? 'error'})`;
    }
  }
  for (const fact of facts) {
    if (fact.executable.state !== 'found' || !fact.providerId) continue;
    const status = statuses.get(fact.providerId);
    if (status?.installation?.state === 'missing') {
      fact.executable = { state: 'not-found', name: fact.executable.name, reason: 'listed on PATH but could not be started' };
      fact.authentication = { state: 'not-checked', reason: 'executable is not available' };
      continue;
    }
    fact.authentication = failure ? { state: 'not-checked', reason: failure } : authenticationFact(status);
  }
  const providers = PROVIDER_IDS.map(providerId => {
    const fact = facts.find(entry => entry.providerId === providerId);
    const status = statuses.get(providerId);
    const installed = fact?.executable.state === 'found';
    return {
      providerId,
      label: PROVIDER_LABELS[providerId],
      installed,
      version: status?.installation?.version ?? null,
      authentication: fact ? fact.authentication.state : 'not-checked'
    };
  });
  return { hosts: facts, providers };
}

/** ready, not-signed-in, not-verifiable (installed), not-installed or unchecked (no known executable). */
export function hostReadiness(fact) {
  if (fact.executable.state === 'not-found') return { state: 'not-installed', label: 'not installed' };
  if (fact.executable.state === 'not-checked') {
    return { state: 'unchecked', label: fact.configuration.state === 'detected' ? 'configuration detected, executable not checked' : 'not checked' };
  }
  if (fact.authentication.state === 'verified') return { state: 'ready', label: 'ready' };
  if (fact.authentication.state === 'stored') return { state: 'not-verifiable', label: 'installed, credentials stored (sign-in not verified)' };
  if (fact.authentication.state === 'not-signed-in') return { state: 'not-signed-in', label: 'installed, not signed in' };
  return { state: 'not-verifiable', label: 'installed, authentication not verifiable' };
}

const executableText = executable => {
  if (executable.state === 'found') return `found (${executable.path})`;
  if (executable.state === 'not-found') return `not found${executable.reason ? ` (${executable.reason})` : ''}`;
  return `not checked (${executable.reason})`;
};
const configurationText = configuration => (configuration.state === 'detected'
  ? `detected (${configuration.evidence.join(', ') || 'no evidence recorded'})`
  : 'not detected');
const authenticationText = authentication => {
  const text = { verified: 'verified', stored: 'credentials stored, not verified', 'not-signed-in': 'not signed in', 'not-verifiable': 'not verifiable', 'not-checked': 'not checked' }[authentication.state];
  return authentication.reason ? `${text} (${authentication.reason})` : text;
};

export function formatDetectLines(facts) {
  const lines = ['Hosts (executable, configuration and authentication are separate facts):'];
  for (const fact of facts.hosts) {
    const configurationOnly = fact.configuration.state === 'detected' && fact.executable.state === 'not-found'
      ? ' — configuration detected, executable not found: not preselected' : '';
    lines.push(`  ${fact.id} — executable: ${executableText(fact.executable)}; configuration: ${configurationText(fact.configuration)}; authentication: ${authenticationText(fact.authentication)}${configurationOnly}`);
  }
  lines.push('Providers:');
  for (const provider of facts.providers) {
    const installed = provider.installed ? `installed${provider.version ? ` ${provider.version}` : ''}` : 'not installed';
    lines.push(`  ${provider.label} — ${installed}; authentication: ${authenticationText({ state: provider.authentication })}`);
  }
  return lines;
}

/** Managed adapter ids for hosts whose executable was found, in registry order. */
export function usableAdapters(facts) {
  const ids = facts.hosts.filter(fact => fact.executable.state === 'found').map(fact => HOST_ADAPTER[fact.id]).filter(Boolean);
  return GLOBAL_AGENT_IDS.filter(id => ids.includes(id));
}
