import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ROLE_REGISTRY } from '../intelligence/role-registry.js';
import { GENTLE_WORKFLOW_ROLES, WORK_ROLE_ALIASES, roleAgentName } from '../intelligence/role-catalog.js';
import { hookTarget, planCodexPacing } from './codex-pacing-config.js';
import { resolveHomeDir } from '../paths.js';
import { resolveKairoCli } from '../runtime/managed-state.js';
import { launchConformance, launchScope } from '../team/model-identity.js';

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
  const role = named ? guardRole(named.trim()) : undefined;
  const verdict = nativeLaunchVerdictSync({ host: 'codex', provider: 'codex', role, homeDir, cwd: input.cwd ?? deps.cwd });
  if (!verdict.allowed) return { allow: false, reason: verdict.reason };
  return governedSpawnRefusal({ role, args, cwd: input.cwd ?? deps.cwd, homeDir, deps });
}

/**
 * L2 U1 / S10 (policy enforcement point, Codex host): a native spawn that the launch authority admits (it is not active for the project) is still classified and then
 * compared with the route of its role, with the same classifier and conformity decision the Claude hook uses (`launchScope`, `launchConformance` and `dispatchMismatch`,
 * model-identity.js) and the same reason codes. Only trusted facts decide the scope, never a missing field:
 *   - UNGOVERNED (previous behavior, no credit) only when the core itself says no project team is persisted or approved for this project (WAIT_FOR_PROJECT_TEAM
 *     with bootstrap.persisted and bootstrap.approved false). A git answer of any kind is never a proof (NEW-1, L40);
 *   - GOVERNED when a role is named and the core decided a route (ROUTED with a provider and a model): AGENT_DISPATCH_MISMATCH when the spawn would run another model or
 *     effort than the route authorized, MODEL_UNREPRESENTABLE when the route is another provider (a native Codex spawn can only run Codex), AGENT_DISPATCH_UNVERIFIABLE
 *     when the route authorized an effort and the spawn names none (the effective effort would be the session's, which nothing here can establish);
 *   - INDETERMINATE otherwise (no role in a governed project, an undecided route, a core that fails or answers something unreadable): SCOPE_INDETERMINATE.
 * It denies; it never swaps the model. `kairo team exec` called from a shell is not judged here: it is covered by the exec-side digest and route checks.
 */
function governedSpawnRefusal({ role, args, cwd, homeDir, deps }) {
  const run = deps.run ?? spawnSync;
  // NEW-1 (L40): git never proves UNGOVERNED. Any git answer (a failure, a dubious-ownership refusal, a non-zero status, a spawn error) leaves the scope to the
  // core's own decision below, so a git error can never permit a launch that the core would govern.
  let outOfScope = null, route = null, readFailure = null;
  {
    try {
      const bound = resolveKairoCli({ homeDir: homeDir ?? resolveHomeDir(deps.env ?? process.env), allowAbsent: true });
      const node = bound.state === 'valid' ? bound.nodePath : process.execPath, cli = bound.state === 'valid' ? bound.cliPath : fileURLToPath(new URL('../../../bin/kairo.js', import.meta.url));
      // The route of the named role; without a role, the role-independent project state (does the core know a project team at all) is probed with the Builder role.
      const result = run(node, [cli, 'team', 'route', '--role', role ?? 'Builder', '--json', ...(cwd ? ['--cwd', cwd] : [])], { encoding: 'utf8', timeout: 5000, maxBuffer: 256 * 1024, ...(cwd ? { cwd } : {}) });
      if (result.error || result.status !== 0) readFailure = 'the core failed to answer the route read';
      else route = JSON.parse(result.stdout);
      if (route === null || typeof route !== 'object') { route = null; readFailure ??= 'the core answered something unreadable'; }
    } catch { route = null; readFailure = 'the core answered something unreadable'; }
    if (route?.decision === 'WAIT_FOR_PROJECT_TEAM' && route.bootstrap?.persisted === false && route.bootstrap?.approved === false) outOfScope = 'no_project_team';
  }
  const provider = route?.provider, model = route?.model?.modelId ?? route?.model;
  const decided = !outOfScope && Boolean(role) && route?.decision === 'ROUTED' && typeof provider === 'string' && typeof model === 'string';
  const scope = launchScope({ decided, outOfScope });
  if (scope.scope === 'ungoverned') return null;
  const refuse = (code, why) => ({ allow: false, reason: `Kairo denied this native spawn (${code}): ${why}. Nothing was launched and no model or agent was substituted; launch through kairo team exec for the authorized route.` });
  if (scope.scope !== 'governed') {
    const why = !role ? 'the spawn names no role, so the route it must follow cannot be established' : readFailure ?? `the core did not decide a route for role "${role}" (${route?.decision ?? 'no decision'})`;
    return refuse(launchConformance({ scope, route: {}, name: role ?? 'the spawn', dispatch: { kind: 'unreadable' } }).code, why);
  }
  const asked = (...keys) => keys.map(key => args[key]).find(value => typeof value === 'string' && value.trim())?.trim();
  const requested = { model: asked('model'), effort: asked('reasoning_effort', 'effort', 'model_reasoning_effort') };
  const authorized = `the route authorized ${provider}/${model}${route.effort ? ` at effort ${route.effort}` : ''} for role "${role}"`;
  if (provider !== 'codex') return refuse('MODEL_UNREPRESENTABLE', `${authorized}, but a native Codex spawn can only run codex, not ${provider}`);
  const verdict = launchConformance({ scope, route: { provider, model }, name: role, dispatch: { kind: 'provider-cli', provider: 'codex', model: requested.model ?? null, effort: requested.effort ?? null } });
  if (!verdict.allow) return refuse(verdict.code, `${authorized}, but ${verdict.reason}`);
  if (requested.effort && typeof route.effort === 'string' && route.effort && requested.effort !== route.effort) return refuse('AGENT_DISPATCH_MISMATCH', `${authorized}, but the spawn runs ${provider}/${model} at effort ${requested.effort}, not the authorized ${route.effort}`);
  if (typeof route.effort === 'string' && route.effort && !requested.effort) return refuse('AGENT_DISPATCH_UNVERIFIABLE', `${authorized}, but the spawn names no effort, so the effective effort cannot be established`);
  return null;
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
