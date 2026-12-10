import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ROLE_REGISTRY } from '../intelligence/role-registry.js';
import { GENTLE_WORKFLOW_ROLES, WORK_ROLE_ALIASES, roleAgentName } from '../intelligence/role-catalog.js';
import { hookTarget, planCodexPacing } from './codex-pacing-config.js';
import { resolveHomeDir } from '../paths.js';
import { resolveKairoCli } from '../runtime/managed-state.js';

const marker = 'Kairo team write guard (managed)';
const quote = value => process.platform === 'win32' ? `"${value.replaceAll('"', '\\"')}"` : `'${value.replaceAll("'", "'\\''")}'`;
const owned = group => group?.hooks?.length === 1 && group.hooks[0].statusMessage === marker
  && /[/\\]codex-guard-hook\.js['"]?$/.test(group.hooks[0].command ?? '');

// Merge with pacing before applying: both registrations share one hooks.json snapshot.
// The pacing plan and the guard registration are separate (Runtime Convergence S3): a pacing or route sync never
// activates the guard incidentally. Without `activate`, an already registered guard is kept in its position and only
// repointed to this runtime; an absent guard stays absent. `activate: true` is the explicit, separate registration.
// The guard's authorization policy (guardToolCall and the core team guard) is unchanged.
export function planCodexGuard(context, remove = false, { activate = false } = {}) {
  const plan = planCodexPacing(context, remove);
  const document = JSON.parse(plan.next || '{}');
  const groups = document.hooks?.PreToolUse ?? [];
  if (!Array.isArray(groups)) throw new Error('Codex hooks.json PreToolUse must be an array.');
  const { packageRoot, nodePath } = hookTarget(context);
  const handler = { type: 'command', command: `${quote(nodePath)} ${quote(join(packageRoot, 'src/global/hosts/codex-guard-hook.js'))}`, timeout: 10, statusMessage: marker };
  const others = groups.filter(group => !owned(group));
  const registered = others.length !== groups.length;
  let nextGroups;
  if (remove) nextGroups = others;
  else if (registered) {
    // Keep the first owned entry in place (repointed), drop duplicates.
    let kept = false;
    nextGroups = groups.flatMap(group => !owned(group) ? [group] : kept ? [] : (kept = true, [{ hooks: [handler] }]));
  } else nextGroups = activate ? [...others, { hooks: [handler] }] : groups;
  if (JSON.stringify(groups) === JSON.stringify(nextGroups)) return plan;
  document.hooks ??= {};
  if (!nextGroups.length) delete document.hooks.PreToolUse;
  else document.hooks.PreToolUse = nextGroups;
  const next = `${JSON.stringify(document, null, 2)}\n`;
  return { ...plan, next, changed: next !== plan.current };
}

// Resolve host-owned agent names, never role claims supplied inside tool arguments.
export function guardRole(agent) {
  if (!agent || ['default', 'orchestrator', 'Master Orchestrator'].includes(agent)) return undefined;
  return Object.keys(ROLE_REGISTRY).find(role => role === agent || roleAgentName(role) === agent || roleAgentName(role) === `kairo-${agent}`)
    ?? WORK_ROLE_ALIASES[agent] ?? GENTLE_WORKFLOW_ROLES[agent]?.sourceRole ?? agent;
}

// Transport only. All permission decisions belong to the policy-free core CLI.
// The core CLI is resolved through resolveKairoCli (L2 U1, one runtime authority): a valid managed runtime answers with its bound node and CLI,
// a home with no managed evidence at all (legacy, never migrated) keeps the CLI of the package that holds this file, and a lost, unavailable,
// corrupt or incompatible managed runtime denies the call: no core is started and neither this checkout nor PATH stands in for it.
// An explicit `nodePath` still wins over the bound node (the OpenCode plugin passes its own).
export function guardToolCall({ host, role, tool, input }, { nodePath, run = spawnSync, cwd, homeDir, env = process.env } = {}) {
  const args = input && typeof input === 'object' ? input : {};
  const normalizedTool = typeof tool === 'string' ? tool.replace(/^(?:functions\.|tools\.)/, '') : tool;
  const isPatch = /^apply_patch$/i.test(normalizedTool ?? '');
  // Codex 0.166 exposes freeform patches as command; OpenCode uses patchText.
  const patch = typeof input === 'string' ? input : isPatch
    ? args.command ?? args.patch ?? args.input ?? (host === 'opencode' ? args.patchText : undefined)
    : args.patch ?? args.input;
  if (isPatch && (typeof patch !== 'string' || !patch.trim())) return { allow: false, reason: 'Patch text is required' };
  const paths = [args.file_path, args.filePath, args.path, args.notebook_path,
    ...(Array.isArray(args.paths) ? args.paths : []),
    ...(typeof patch === 'string' ? [...patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm)].map(match => match[1]) : [])].filter(value => value !== undefined);
  const payload = { host, role, tool: normalizedTool, command: args.command ?? args.cmd, paths, stdin: args.chars };
  let node = nodePath ?? process.execPath, cli = fileURLToPath(new URL('../../../bin/kairo.js', import.meta.url));
  try {
    const bound = resolveKairoCli({ homeDir: homeDir ?? resolveHomeDir(env), allowAbsent: true });
    if (bound.state === 'valid') { node = nodePath ?? bound.nodePath; cli = bound.cliPath; }
  } catch { return { allow: false, reason: 'Kairo team guard unavailable: the managed runtime is lost, unavailable or invalid' }; }
  try {
    const result = run(node, [cli, 'team', 'guard', '--json'], {
      input: JSON.stringify(payload), encoding: 'utf8', timeout: 5000, maxBuffer: 64 * 1024, ...(cwd ? { cwd } : {}),
    });
    const decision = JSON.parse(result.stdout);
    if (!result.error && typeof decision.allow === 'boolean' && typeof decision.reason === 'string' && decision.reason.trim()
        && result.status === (decision.allow ? 0 : 1)) return decision;
  } catch { /* A missing or malformed guard response must not authorize a tool. */ }
  return { allow: false, reason: 'Kairo team guard unavailable or invalid response' };
}

/**
 * Stage 02 Unit 6: a native Codex agent (spawn_agent) under the same launch authority as kairo team exec. The requested model of a native
 * Codex agent is not knowable at launch (the Codex host capabilities report the launch hook and the per-launch model as unverified), so while
 * the authority is active for the project the native agent is declined with that reason and the governed external adapter (kairo team exec)
 * is named instead; a spawn without a role is declined too. Unchanged while the authority is not activated. Null when it admits.
 */
let launchGate = null;
/**
 * Load the launch gate. It is a dynamic import on purpose: adapters/codex.js imports this file, and a static import of the gate would close an
 * import cycle through the adapters registry. The hook entry point awaits it before deciding; an in-process caller that never loads it keeps
 * the core write guard only (no such production caller exists).
 */
export async function loadLaunchGate() {
  launchGate ??= await import('../team/launch-gate.js');
  return launchGate;
}

function nativeSpawnDecision(input, deps) {
  const tool = typeof input?.tool_name === 'string' ? input.tool_name.replace(/^(?:functions\.|tools\.)/, '') : '';
  if (tool !== 'spawn_agent') return null;
  // The hook entry point could not load the gate: a native launch it cannot check is refused (fail closed).
  if (deps.gateUnavailable === true) return { allow: false, reason: 'Native spawn_agent refused: the Kairo launch gate could not be loaded, so the launch authority cannot be checked.' };
  const nativeLaunchVerdictSync = deps.nativeLaunchVerdictSync ?? launchGate?.nativeLaunchVerdictSync;
  if (!nativeLaunchVerdictSync) return null;
  const args = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  const named = [args.agent_type, args.agent, args.subagent_type].find(value => typeof value === 'string' && value.trim());
  let homeDir = deps.homeDir;
  try { homeDir ??= resolveHomeDir(deps.env ?? process.env); } catch { homeDir = null; }
  const verdict = nativeLaunchVerdictSync({ host: 'codex', provider: 'codex', role: named ? guardRole(named.trim()) : undefined, homeDir, cwd: input.cwd ?? deps.cwd });
  return verdict.allowed ? null : { allow: false, reason: verdict.reason };
}

export function runCodexGuardHook(input, deps = {}) {
  const decision = input?.hook_event_name === 'PreToolUse'
    ? nativeSpawnDecision(input, deps) ?? guardToolCall({ host: 'codex', role: guardRole(input.agent_type), tool: input.tool_name, input: input.tool_input },
      { homeDir: deps.homeDir, env: deps.env, run: deps.run, cwd: typeof input.cwd === 'string' && input.cwd ? input.cwd : deps.cwd })
    : { allow: false, reason: 'Invalid Codex PreToolUse input' };
  // Codex 0.166.0 embedded pre-tool-use.command.output schema: do not approve
  // allowed calls, since that would bypass the host's ordinary permission checks.
  return decision.allow ? {} : { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: decision.reason } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let input;
  try { input = JSON.parse(readFileSync(0, 'utf8')); } catch { /* Invalid input denies below. */ }
  // Only a native spawn needs the gate, so every other tool call loads nothing more. No top-level await: the gate's import graph reaches this
  // entry module again (adapters/codex.js), so the gate is loaded after this module finished evaluating, then the decision is printed.
  const spawn = typeof input?.tool_name === 'string' && input.tool_name.replace(/^(?:functions\.|tools\.)/, '') === 'spawn_agent';
  (spawn ? loadLaunchGate().then(() => false, () => true) : Promise.resolve(false))
    .then(gateUnavailable => { console.log(JSON.stringify(runCodexGuardHook(input, { gateUnavailable }))); });
}
