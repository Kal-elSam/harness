// Kairo versions of the hand-built Claude Code hooks, called by the kairo-router
// plugin: agent enforcement, plan-approval dispatch and relevant-only CodeGraph
// prompt context. Every command is read-mostly and the plugin fails open when
// any of them is unavailable.
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { harnessHomePaths, resolveHomeDir } from '../paths.js';
import { projectKeyForPath } from '../next/project-key.js';
import { resolveProjectRoot } from '../architect/architect-store.js';
import { loadProjectRoleCatalog, agentNameToRole, resolveAgentRole, roleAgentName, WORK_ROLE_ALIASES } from '../intelligence/role-catalog.js';
import { AUTHORIZED_BRIDGE_PROVIDERS, disabledBridgeReason, isDisabledBridgeName, isTransportAgentName, transportAgentName } from '../hosts/transport-agents.js';
import { agentLaunchBilling, PARENT_UNIDENTIFIED_REASONS } from '../intelligence/effective-model.js';
import { validExecutionId } from './task-identity.js';
import { agentDefinitionDispatch, dispatchMismatch } from './model-identity.js';

/** Claude Code's own helper agents, never routed through Kairo roles. */
const HOST_AGENTS = new Set(['claude-code-guide', 'statusline-setup']);
const LISTED_ROLES = 10;

/** Agent names that launch a role: its own agents first, then the work aliases that point at it. */
function namesForRole(catalog, id) {
  const own = (catalog.registry[id]?.agents ?? []).map(agent => typeof agent === 'string' ? agent : agent.name);
  const aliases = Object.entries(WORK_ROLE_ALIASES).filter(([, role]) => role === id).map(([name]) => name);
  return [...new Set([...own, ...aliases])];
}

/**
 * Only Kairo-routable agents may launch: catalog agents and role ids (user,
 * Kairo and gentle-ai roles), known Kairo provider wrappers, plugin agents
 * (namespace:name), Claude Code's own helpers and the agents the user defined
 * (userAgents). Anything else, including the default general-purpose agent,
 * inherits the orchestrator's model and skips the per-launch route.
 * `reachable(agent)` (L2 S15, optional) says whether a launch of that agent would be admitted by some valid path; the advice of an unregistered name only
 * recommends agents it accepts (default: all, as before).
 */
export function evaluateAgentLaunch(subagentType, catalog, userAgents = new Set(), { reachable = () => true } = {}) {
  const name = typeof subagentType === 'string' ? subagentType.trim() : '';
  const { byAgent } = agentNameToRole(catalog);
  const registered = Object.values(catalog.registry).some(entry => (entry.agents ?? [])
    .some(agent => (typeof agent === 'string' ? agent : agent.name) === name));
  const wrapper = isTransportAgentName(name);
  // L2 S14: a provider wrapper other than the authorized bridges is disabled at the authorization point (the adapter stays registered).
  if (isDisabledBridgeName(name)) return { allowed: false, reason: disabledBridgeReason(name) };
  if (name.startsWith('kairo-') && !registered && !wrapper && !name.includes(':') && !userAgents.has(name)) {
    const role = byAgent.get(name) ?? name;
    const targets = [
      ...(catalog.registry[role]?.agents ?? []).filter(agent => typeof agent === 'string' || agent.adapterId === 'claude')
        .map(agent => typeof agent === 'string' ? agent : agent.name),
      ...[...userAgents].filter(agent => byAgent.get(agent) === role || catalog.registry[byAgent.get(agent)]?.sourceRole === role),
    ].filter(agent => agent !== name && reachable(agent));
    return {
      allowed: false,
      reason: `${role}: no native agent is registered for '${name}'. `
        + (targets.length ? `Launch ${[...new Set(targets)].join(' or ')} to run ${role}.` : 'Run kairo team roles sync to register agents.'),
    };
  }
  if (name && (byAgent.has(name) || wrapper || name.includes(':') || HOST_AGENTS.has(name) || userAgents.has(name))) {
    return { allowed: true };
  }
  const roles = Object.entries(catalog.registry)
    .filter(([, entry]) => entry.owner !== 'gentle-ai')
    .map(([id]) => [id, namesForRole(catalog, id)])
    .filter(([, names]) => names.length)
    .slice(0, LISTED_ROLES)
    .map(([id, names]) => `${id} -> ${names.join(' or ')}`);
  return {
    allowed: false,
    reason: `Blocked subagent_type '${name || '<default general-purpose>'}': generic agents inherit the orchestrator model and skip Kairo routing. `
      + `Launch a Kairo role agent instead: ${roles.join('; ') || 'run kairo team roles init to register agents'}. `
      + 'If no delegation trigger applies, do the work inline.'
  };
}

/**
 * The agent that launches `role` on this machine, or null: the first installed agent (`known` = every agent file present) that resolves to the
 * role under any accepted name (canonical, legacy derived, registered, team-* alias) and that the launch evaluation allows. The canonical name wins;
 * a transport wrapper never launches a role. This is what the team tree reports as launchable, so a role stays launchable while only its legacy
 * agent is installed.
 */
export function resolveRoleLaunch({ role, catalog, known = new Set() }) {
  const canonical = roleAgentName(role);
  // Every candidate, the canonical name included, must resolve to the requested role: a name another role registered launches that role.
  const accepted = [...new Set([canonical, ...known])]
    .filter(name => name && known.has(name) && !isTransportAgentName(name) && resolveAgentRole(catalog, name) === role);
  return accepted.find(name => evaluateAgentLaunch(name, catalog, known).allowed === true) ?? null;
}

// A role without agents is launched by the file roles sync installs for it: the role's canonical agent name.
const agentFor = (catalog, id) => namesForRole(catalog, id)[0] ?? roleAgentName(id) ?? id;
const CONSTRAINED = new Set(['CONSERVE', 'CRITICAL']);

/** Instructions injected once, right after a plan is approved. Generic: agent names come from the catalog. */
export function buildDispatchContext({ catalog, pacing, planPath, saved }) {
  const tiers = Object.entries(pacing?.providers ?? {}).filter(([, p]) => p?.tier);
  const constrained = tiers.length > 0 && tiers.every(([, p]) => CONSTRAINED.has(p.tier));
  const critic = constrained
    ? 'Plan critic: skip (every provider with quota data is constrained).'
    : `Plan critic (LARGE or HIGH-RISK only): launch one ${agentFor(catalog, 'Reviewer')} in background to critique the saved plan before the first writer starts; fold blocker fixes into the tasks yourself and ask the user first only when a fix changes business scope.`;
  const plan = saved
    ? `Approved plan saved at ${planPath} for the plan critic.`
    : 'The approved plan could not be saved; give the plan critic the approved plan directly.';
  const quota = tiers.length ? `Quota now: ${tiers.map(([name, p]) => `${name} ${p.tier}`).join(', ')}. ` : '';
  return `PLAN APPROVED. Do not ask the user which agent or model to use; Kairo routes every launch.
${plan}
Before the first implementation step, show Step | Role | Model (provider) | Inline or delegated. Resolve delegated models with kairo team route --role ROLE; inline steps read Orchestrator (session model).
STEP 1 - classify the task: SMALL when it is understood, touches nothing high-risk and could be resumed from the original request and the diff; otherwise LARGE or HIGH-RISK.
- SMALL: implement inline in this session only for edits of at most 20 changed lines; delegate larger writes to the routed Builder role. No plan critic. Write the failing test first when a runnable test exists, run the focused test and the suite once each.
STEP 2 - LARGE or HIGH-RISK: delegate only where a trigger fires.
- Mapping or codebase search -> ${agentFor(catalog, 'Explorer')}.
- Heavy independent writer unit -> ${agentFor(catalog, 'Builder')}.
- Tests, lint, build -> ${agentFor(catalog, 'Test Repro Runner')}; builders write the tests, the tester only runs them.
- Test design -> ${agentFor(catalog, 'Quality Lead')}.
- Debugging diagnosis -> ${agentFor(catalog, 'Technical Lead')}.
- Apply a diagnosed fix -> ${agentFor(catalog, 'Builder')}.
- Independent review of a high-risk change -> ${agentFor(catalog, 'Reviewer')}.
${critic}
Writer routing: ${quota}follow the automatic per-launch Kairo route (equal provider split), not pacing nextWriter or preferredProvider; do not pick a provider or model yourself.
Rules: launch agents in background. Independent read-only agents may run in parallel; ONE writer at a time. Give each writer "## Allowed edit surfaces" and "## Verification" sections. Report only the verified outcome, failures and next step.`;
}

export const lastPlanPath = (homeDir, projectRoot) =>
  join(harnessHomePaths(homeDir).sessionsDir, projectKeyForPath(projectRoot), 'last-plan.md');

async function readStdin(stdin = process.stdin) {
  if (stdin.isTTY) return '';
  const chunks = [];
  for await (const chunk of stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

/** YAML scalar of `name:`: a quoted value up to its closing quote, else the plain value before a ` #` comment. */
function frontmatterName(front) {
  const raw = /^name:[ \t]*(.*)$/m.exec(front ?? '')?.[1]?.trim();
  if (!raw) return undefined;
  const quoted = /^(['"])(.*?)\1/.exec(raw);
  const value = quoted ? quoted[2] : raw.replace(/\s+#.*$/, '').trim();
  return value || undefined;
}

/** Agent names defined in ~/.claude/agents and <project>/.claude/agents: the frontmatter name, else the file name. */
export async function readUserAgentNames(dirs) {
  const names = new Set();
  for (const dir of dirs) {
    let files = [];
    try { files = (await readdir(dir)).filter(file => file.endsWith('.md')); } catch { continue; }
    for (const file of files) {
      try {
        const text = await readFile(join(dir, file), 'utf8');
        const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1];
        names.add(frontmatterName(front) ?? file.slice(0, -3));
      } catch { /* An unreadable agent file is skipped, never fatal. */ }
    }
  }
  return names;
}

const rootFor = async (options, deps) => {
  try { return await (deps.resolveRoot ?? resolveProjectRoot)(options.cwd); } catch { return options.cwd ?? process.cwd(); }
};

/**
 * The billing part of an Agent launch verdict (correction batch L8): the effective model the subagent would run (the explicit Agent
 * model, else the agent definition's model, else the inherited session model, each through environment and settings remaps) passes
 * the central billing policy. Never a substitute model: a blocked model is refused with its reason. Null when billing admits it.
 */
function agentBillingVerdict(options, root, deps) {
  let result;
  // The parent of the Agent call (Slice 1 continuation, L11): the hook passes the Claude session id, its transcript path and the tool_use id.
  const parent = { sessionId: flag(options.sessionId), transcriptPath: flag(options.transcriptPath), toolUseId: flag(options.toolUseId) };
  try {
    result = agentLaunchBilling({ agent: options.agent, model: typeof options.model === 'string' ? options.model : null, projectRoot: root,
      userHome: deps.userHome ?? homedir(), env: deps.env ?? process.env, parent, ...(deps.managedSettingsPath !== undefined ? { managedSettingsPath: deps.managedSettingsPath } : {}) });
  } catch (error) {
    return { code: 'billing_blocked', reason: `billing could not be evaluated: ${error?.message ?? error}`, billing: { code: 'billing_blocked', state: 'unknown', reason: 'billing_policy_error', source: 'billing_policy' }, model: null };
  }
  if (!result.gate) return null;
  const { gate } = result;
  return { code: gate.code, reason: `Kairo billing denied this launch: ${gate.message}${modelsLine(result.model)}`, billing: { code: gate.code, state: gate.state, reason: gate.reason, source: gate.source, ...(gate.diagnostic ? { diagnostic: gate.diagnostic } : {}) },
    model: result.model };
}

const ROUTE_READ_MS = 1200;
const flag = value => (typeof value === 'string' && value.trim() ? value.trim() : null);

/**
 * M2 S4 (E1): the billing of a model-less launch of a governed role whose parent model cannot be identified, judged on the model the SEAT decides. The role's own route names provider
 * and model (the hook then launches that model, or the bridge of another provider, so the parent conversation model never runs the subagent). A Claude seat is billed on its
 * route model exactly like an explicit model; a seat on another provider runs no Claude model. Returns undefined when no usable route decides the launch (no route, a read
 * that fails or is slow, a route without a model): billing then keeps its deny, so an unknown model never runs. Otherwise `{ seat, billing }`: the provider and model billed, and null when
 * billing admits them, else the billing refusal of that model. The verdict carries the seat (`seatBilled`) so the hook can bind the dispatched launch to it.
 */
async function seatModelBilling(options, root, deps) {
  let route;
  try {
    let homeDir = deps.homeDir ?? null;
    if (!homeDir) homeDir = resolveHomeDir(deps.env ?? process.env);
    const read = deps.readTeamRoute ?? (await import('./routing-input-cache.js')).readTeamRoute;
    let timer;
    const bound = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('route read timed out')), ROUTE_READ_MS); });
    try { route = await Promise.race([read({ agent: options.agent.trim(), cwd: root, homeDir, admissionContract: 1, ...(flag(options.taskId) ? { taskId: flag(options.taskId) } : {}) }, deps.routeDeps ?? {}), bound]); } finally { clearTimeout(timer); }
  } catch { return undefined; }
  const seat = seatOfRoute(route);
  if (!seat) return undefined;
  return { seat, billing: seat.provider !== 'claude' ? null : agentBillingVerdict({ ...options, model: seat.model }, root, deps) };
}

/**
 * The provider and model the seat of a route answer decides, or null. A ROUTED answer names them. With the official team selected, check-agent has no task id (the hook reads the marker
 * itself), so the same route is read unlinked and answers OFFICIAL_TEAM_BLOCKED with the approved seat it would use once the task is linked: that seat is what the launch would run, and
 * the launch itself stays denied by the hook's directive (P17) until the task is linked, so this admits nothing. An unapproved team or an unavailable seat decides nothing.
 */
function seatOfRoute(route) {
  const named = (provider, model) => (typeof provider === 'string' && provider && typeof model === 'string' && model && model !== 'agent-own' ? { provider, model } : null);
  if (route?.decision === 'ROUTED') return named(route.provider, route.targetModel);
  const seat = route?.officialTeam?.seat;
  if (route?.decision === 'OFFICIAL_TEAM_BLOCKED' && route.officialTeam?.approval?.state === 'valid' && seat?.available === true) return named(seat.provider, seat.modelId);
  return null;
}

/** The requested, resolved and served models of a decision, and the parent transcript version when one was read. */
function modelsLine(model) {
  if (!model) return '';
  const name = value => value ?? 'none';
  const version = model.parent ? `; parent message ${model.parent.messageId}, transcript version ${model.parent.version ?? 'unknown'}` : '';
  return ` (requested: ${name(model.requested)}; resolved: ${name(model.resolved)}; served: ${model.served ?? (model.source === 'inherited' ? 'unknown' : 'not known before launch')}${version})`;
}

/**
 * A cheap pre-filter, never the decision: false when the project's admission contract file is absent or does not even name the launch
 * authority protocol, so the common case loads nothing more. When it names it, the launch gate's own reader decides (readLaunchAuthorityActive).
 */
async function mayActivateLaunchAuthority(homeDir, root) {
  try { return (await readFile(join(harnessHomePaths(homeDir).sessionsDir, projectKeyForPath(root), 'admission-contract.json'), 'utf8')).includes('kairo.launch-authority/v1'); }
  catch { return false; }
}

// ---- L2 S15: a static agent the route maps but whose definition does not run the authorized provider, model and effort -------------------------------------------
// The route names an agent by role and provider (roles.json plus the installed definitions). When that agent's definition (read as the host loads it: the project's agents
// before the user's, with agentDefinitionDispatch, the one parser) runs something other than the authorized provider, model and effort, the launch conformance of the hook
// refuses it (AGENT_DISPATCH_MISMATCH, unchanged). The route therefore decides it here, once, for every consumer: a compatible agent is kept as it is; an incompatible one is
// redirected through the governed transport of the SAME provider (kairo-codex: the hook hands it the route's provider, model, effort and role, and its task as data, so the
// route is never reselected); when no equivalent transport exists the answer says `refused` and the launch is denied. The record is the answer's `agentRedirect` field and a
// sentence appended to `why`, which the hook's trace keeps as the selection reason. Nothing here selects a provider, a model or an effort.
/**
 * The text of an agent definition as the host loads it (the project's agents before the user's), or null. The same reading as agentDefinitionText (launch-ledger.js), kept
 * local only because launch-ledger's import graph reaches this module (a static import closes a cycle that breaks the module load order of native-agent-map).
 */
function definitionText({ agent, projectRoot, userHome }) {
  if (typeof agent !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(agent)) return null;
  for (const dir of [projectRoot ? join(projectRoot, '.claude', 'agents') : null, userHome ? join(userHome, '.claude', 'agents') : null]) {
    if (!dir) continue;
    try { return readFileSync(join(dir, `${agent}.md`), 'utf8'); } catch { /* the next directory */ }
  }
  return null;
}

export const AGENT_REDIRECTED = 'AGENT_DISPATCH_REDIRECTED';
export const AGENT_REDIRECT_REFUSED = 'AGENT_DISPATCH_REDIRECT_REFUSED';

/**
 * The governed transport that can run `provider` for a redirected launch: `{ transport }` when its wrapper is installed as the managed one (the same recognition the
 * launch conformance applies), else `{ refusal }`. Only an authorized bridge qualifies (L2 S14), and kairo-claude is the contained P12 path of the hook, never a redirect.
 */
export function governedTransportFor(provider, { projectRoot, userHome }) {
  const name = transportAgentName(provider);
  if (isDisabledBridgeName(name)) return { refusal: disabledBridgeReason(name) };
  if (provider === 'claude' || !AUTHORIZED_BRIDGE_PROVIDERS.includes(provider)) return { refusal: `no governed Kairo transport exists for ${provider}` };
  const dispatch = agentDefinitionDispatch(name, definitionText({ agent: name, projectRoot, userHome }));
  return dispatch.kind === 'transport' && dispatch.provider === provider ? { transport: name }
    : { refusal: `${name} is not installed as the managed Kairo transport for ${provider} (${dispatch.kind === 'unreadable' ? 'no readable definition' : 'its definition is not the managed wrapper'})` };
}

/** Why the definition of `agent` is not a way to run the authorized provider, model and effort of `route`, or null when it is (or when nothing can be said: unreadable). */
function staticAgentMismatch(route, agent, dispatch) {
  const why = dispatchMismatch({ provider: route.provider, model: route.targetModel }, agent, dispatch);
  if (why) return why;
  if (dispatch.kind === 'provider-cli' && typeof route.effort === 'string' && route.effort && dispatch.effort !== route.effort) {
    return `${agent} runs ${dispatch.provider}/${dispatch.model}${dispatch.effort ? ` at effort ${dispatch.effort}` : ' at the provider default effort'}, not the authorized effort ${route.effort}`;
  }
  return null;
}

/**
 * The route answer with the static-agent decision applied: unchanged unless the route is ROUTED, names a non-transport agent whose readable definition is not compatible with
 * the route's provider, model and effort. Then `{ state: 'redirected' }` replaces only `targetAgent` by the transport, or `{ state: 'refused' }` leaves the agent in place
 * (so the launch conformance denies it) with the reason. `ctx` is { projectRoot, userHome }, the directories the host loads agents from.
 */
export function staticAgentRedirect(route, ctx) {
  const agent = route?.targetAgent;
  if (route?.decision !== 'ROUTED' || typeof agent !== 'string' || !agent || isTransportAgentName(agent)) return route;
  if (typeof route.provider !== 'string' || typeof route.targetModel !== 'string' || !route.targetModel) return route;
  const dispatch = agentDefinitionDispatch(agent, definitionText({ agent, projectRoot: ctx?.projectRoot, userHome: ctx?.userHome }));
  if (dispatch.kind === 'unreadable') return route;
  const mismatch = staticAgentMismatch(route, agent, dispatch);
  if (!mismatch) return route;
  const effort = typeof route.effort === 'string' && route.effort ? route.effort : null;
  const authorized = `${route.provider}/${route.targetModel}${effort ? ` at effort ${effort}` : ''}`;
  const way = governedTransportFor(route.provider, ctx ?? {});
  if (!way.transport) {
    const reason = `${mismatch}; no equivalent transport can run the authorized ${authorized}: ${way.refusal}`;
    return { ...route, agentRedirect: { state: 'refused', code: AGENT_REDIRECT_REFUSED, from: agent, provider: route.provider, model: route.targetModel, effort, reason } };
  }
  // `note` is the one sentence of the record: appended to `why` here, and carried by a launch directive (which has no `why` of the route) into the hook trace.
  const note = `${AGENT_REDIRECTED}: ${agent} is not a way to run the authorized ${authorized} (${mismatch}); launched through ${way.transport} with that provider, model and effort.`;
  return { ...route, targetAgent: way.transport,
    agentRedirect: { state: 'redirected', code: AGENT_REDIRECTED, from: agent, transport: way.transport, provider: route.provider, model: route.targetModel, effort, reason: mismatch, note },
    why: `${route.why ?? ''}${route.why ? ' ' : ''}${note}` };
}

/** Whether a launch of `agent` could be admitted by some valid path: a native or readable-compatible agent, a transport, or a provider-cli agent whose provider has a governed transport. */
function agentReachable(agent, ctx) {
  const dispatch = agentDefinitionDispatch(agent, definitionText({ agent, projectRoot: ctx.projectRoot, userHome: ctx.userHome }));
  if (dispatch.kind === 'unrecognized-transport') return false;
  if (dispatch.kind === 'provider-cli') return governedTransportFor(dispatch.provider, ctx).transport !== undefined;
  return true;
}

/**
 * kairo team check-agent --agent NAME [--model MODEL] [--session-id ID --transcript-path PATH --tool-use-id ID] [--execution-id ID] [--task-id ID] [--cwd PATH]
 * [--json]: always exits 0; the caller denies on allowed=false. A name the router does not recognise is denied first (with any billing block
 * attached as `billing`); a recognised one is denied with code billing_blocked when its effective model is not included in the
 * subscription. A launch that inherits the parent model needs the three parent flags: the core reads the exact parent message.
 * --task-id names the linked task of the launch (the hook's Kairo-Task-Id marker): a model-less role launch whose parent model is unknown is then billed on the seat of the
 * linked route; without it the unlinked seat answer of the official team is used (M2 S4).
 * --execution-id names the launch the caller is about to start: while the launch authority is active, a native launch with it is allowed
 * with `authority: { state: 'required', executionId }` (the caller takes the grant with grant-agent at the launch boundary and settles it
 * with settle-agent) instead of being refused. Without the authority the answer is the same with or without it.
 */
export async function runTeamCheckAgentCli(options, deps = {}) {
  const log = deps.log ?? console.log;
  const root = await rootFor(options, deps);
  const catalog = loadProjectRoleCatalog({ projectRoot: root });
  const userAgents = await readUserAgentNames([join(deps.userHome ?? homedir(), '.claude', 'agents'), join(root, '.claude', 'agents')]);
  const userHome = deps.userHome ?? homedir();
  // L2 S15: the advice only names an agent that some valid path would admit (a static hand-built agent needs the governed transport of its provider).
  const named = evaluateAgentLaunch(options.agent, catalog, userAgents, { reachable: agent => agentReachable(agent, { projectRoot: root, userHome }) });
  let billing = agentBillingVerdict(options, root, deps);
  let seatBilled = null;
  // M2 S4 (E1): the parent of a model-less launch is not identifiable yet, but the seat of a governed role decides the model that runs, so the route's model is what is billed.
  if (billing && PARENT_UNIDENTIFIED_REASONS.has(billing.billing?.reason) && named.allowed && !flag(options.model)) {
    const role = agentNameToRole(catalog).byAgent.get(typeof options.agent === 'string' ? options.agent.trim() : '');
    if (role) {
      const decided = await seatModelBilling(options, root, deps);
      if (decided) { billing = decided.billing; seatBilled = decided.seat; }
    }
  }
  let verdict = !named.allowed ? { ...named, ...(billing ? { billing: { ...billing.billing, message: billing.reason } } : {}) }
    : billing ? { allowed: false, reason: billing.reason, code: billing.code, billing: billing.billing, model: billing.model } : named;
  // Stage 02 Unit 6: the same launch authority as kairo team exec. A provider bridge (kairo-PROVIDER wrapper) launches through team exec, which
  // issues, consumes and settles its grant; any other Agent launch is native and, while the authority is active for the project, is refused
  // with its reason (nativeLaunchVerdict). Unchanged while the authority is not activated.
  if (verdict.allowed) {
    const name = typeof options.agent === 'string' ? options.agent.trim() : '';
    const bridge = isBridge(name);
    let homeDir = null;
    try { homeDir = deps.homeDir ?? resolveHomeDir(deps.env ?? process.env); } catch { homeDir = null; }
    // L47: an inactive contract is not UNGOVERNED. A bridge wrapper (kairo-codex, and the contained kairo-claude) runs only a hook-bound hand-over, which exists only under an effective
    // activation; without one the launch would reach the host with no hand-over and run nothing, so it is denied before dispatch with the activation command, ungoverned or not.
    if (bridge && !(homeDir && await (await import('./admission-contract.js')).readEffectiveActivation(homeDir, root))) {
      verdict = { allowed: false, code: 'handover_unavailable', reason: `Launch denied (handover_unavailable): ${name} runs only a task hand-over, and this project's admission contract is not active for the hook protocol, so it would carry no hand-over. Run: kairo team admission activate --hook-protocol kairo.launch-directive/v1. Nothing was launched.` };
    }
    if (!bridge && homeDir && await mayActivateLaunchAuthority(homeDir, root)) {
      // Dynamic import, only when a contract names the authority: the gate's import graph reaches modules that import this file (a static
      // import would close an import cycle) and loading it costs time inside the hook budget. The gate's own reader decides.
      const { nativeLaunchVerdict, readLaunchAuthorityActive } = await import('./launch-gate.js');
      const active = await readLaunchAuthorityActive(homeDir, root);
      const executionId = validExecutionId(options.executionId);
      // A caller that names the launch can carry its grant from issue to settlement (the kairo-router hook): the grant is taken at the launch
      // boundary, once the route decided the agent and model that will really run. This verdict issues and reserves nothing.
      if (active && executionId) verdict = { ...verdict, authority: { state: 'required', executionId } };
      else {
        const role = agentNameToRole(catalog).byAgent.get(name);
        const native = nativeLaunchVerdict({ host: 'claude-code', provider: 'claude', role, active });
        if (!native.allowed) verdict = { allowed: false, code: native.code, reason: native.reason };
      }
    }
  }
  // B1: a launch admitted on the seat's model (not on the parent's) is admitted for THAT model only: the hook compares the launch it finally dispatches with it and denies any other.
  if (seatBilled && verdict.allowed) verdict = { ...verdict, seatBilled };
  log(options.json ? JSON.stringify(verdict) : verdict.allowed ? 'allowed' : verdict.reason);
  return verdict;
}

const isBridge = name => isTransportAgentName(name);

/**
 * kairo team grant-agent --agent NAME --adapter PROVIDER --model MODEL --execution-id ID [--task-id ID] [--cwd PATH] [--json]: the launch
 * grant of one native Claude Code Agent launch, taken by the kairo-router hook immediately before the launch, after the route decided the
 * agent, provider and model that will run (Stage 02 Unit 6). Always exits 0: { allowed: true, authority: { state: 'granted', grantId,
 * executionId } }, { allowed: true, authority: { state: 'not_required', reason } } (a provider bridge, whose kairo team exec takes its own
 * grant, or the authority not activated), or { allowed: false, code: 'launch_authority_refused', reason } (nothing was issued or reserved).
 * The gate loads only for a launch that is not a bridge.
 */
export async function runTeamGrantAgentCli(options, deps = {}) {
  const log = deps.log ?? console.log;
  const name = typeof options.agent === 'string' ? options.agent.trim() : '';
  let answer;
  if (isDisabledBridgeName(name)) answer = { allowed: false, code: 'launch_authority_refused', reason: disabledBridgeReason(name) };
  else if (isBridge(name)) answer = { allowed: true, authority: { state: 'not_required', reason: 'provider_bridge' } };
  else {
    try {
      const root = await rootFor(options, deps);
      const homeDir = deps.homeDir ?? resolveHomeDir(deps.env ?? process.env);
      const role = agentNameToRole(loadProjectRoleCatalog({ projectRoot: root })).byAgent.get(name);
      const { authorizeNativeLaunch } = await import('./launch-gate.js');
      const taskId = typeof options.taskId === 'string' && options.taskId ? options.taskId : undefined;
      const granted = await authorizeNativeLaunch({ homeDir, projectRoot: root, host: 'claude-code', agent: name, role, provider: options.adapter, model: options.model,
        taskId, executionId: options.executionId });
      answer = { allowed: true, authority: granted.kind === 'granted' ? { state: 'granted', grantId: granted.grantId, executionId: granted.executionId } : { state: 'not_required', reason: granted.reason } };
    } catch (error) {
      const reason = error?.code === 'LAUNCH_AUTHORITY_REFUSED' ? error.message : `Launch refused (launch authority: unavailable): ${String(error?.message ?? error).replace(/[\r\n]+/g, ' ')} Nothing was launched.`;
      answer = { allowed: false, code: 'launch_authority_refused', reason };
    }
  }
  log(options.json ? JSON.stringify(answer) : answer.allowed ? `allowed (${answer.authority.state})` : answer.reason);
  return answer;
}

const SETTLE_STATUSES = ['completed', 'failed', 'exhausted'];

/**
 * kairo team settle-agent --execution-id ID --status completed|failed|exhausted [--reason TEXT] [--json]: settle the launch grant the native
 * launch with this execution id carries, when it stops (Stage 02 Unit 6). Idempotent; always exits 0: { settled: true } (also for a repeated
 * settle, which writes nothing), { settled: false, reason: 'no_grant' } when no grant was consumed under the id, or { settled: false, reason }
 * when the authority refuses (the grant keeps holding until it is reconciled). Reads nothing while no grant was ever issued.
 */
export async function runTeamSettleAgentCli(options, deps = {}) {
  const log = deps.log ?? console.log;
  let answer;
  try {
    const homeDir = deps.homeDir ?? resolveHomeDir(deps.env ?? process.env);
    const executionId = validExecutionId(options.executionId);
    const status = SETTLE_STATUSES.includes(options.status) ? options.status : null;
    if (!executionId || !status) answer = { settled: false, reason: !executionId ? 'execution_id_invalid' : 'status_invalid' };
    else {
      const { authorityLedgerPresent, settleLaunchGrant } = await import('./launch-gate.js');
      const result = authorityLedgerPresent(homeDir) ? await settleLaunchGrant({ homeDir, executionId,
        outcome: { status, ...(typeof options.reason === 'string' && options.reason ? { reason: options.reason } : {}) } }) : { kind: 'no_grant' };
      answer = result.kind === 'no_grant' ? { settled: false, reason: 'no_grant' } : { settled: true, ...(result.replayed ? { replayed: true } : {}) };
    }
  } catch (error) {
    answer = { settled: false, reason: String(error?.code ?? 'unavailable') };
  }
  log(options.json ? JSON.stringify(answer) : answer.settled ? 'settled' : `not settled (${answer.reason})`);
  return answer;
}

/** kairo team dispatch [--cwd PATH] [--json]: the approved plan arrives on stdin and is saved per project. */
export async function runTeamDispatchCli(options, deps = {}) {
  const log = deps.log ?? console.log;
  const home = deps.homeDir ?? resolveHomeDir();
  const root = await rootFor(options, deps);
  const catalog = loadProjectRoleCatalog({ projectRoot: root });
  const plan = await (deps.readStdin ?? readStdin)().catch(() => '');
  let planPath = null, saved = false;
  if (plan.trim()) {
    try {
      planPath = lastPlanPath(home, root);
      await mkdir(dirname(planPath), { recursive: true });
      await writeFile(planPath, plan);
      saved = true;
    } catch { planPath = null; }
  }
  let pacing = null;
  try {
    const { runTeamPacingCli } = await import('./pacing-cli.js');
    pacing = await runTeamPacingCli({ cwd: options.cwd, json: true }, { ...deps, log: () => {} });
  } catch { /* Dispatch text never depends on quota data. */ }
  const result = { context: buildDispatchContext({ catalog, pacing, planPath, saved }), planPath, saved };
  log(options.json ? JSON.stringify(result) : result.context);
  return result;
}

const IGNORED_SEGMENTS = new Set(['third_party', 'vendor', 'node_modules', 'dist', 'build', 'coverage', 'graphify-out', '.git']);
const SYMBOL_LINE = /^- `([^`]+)` \(([^()]+?)(?::\d+)?\)(.*)$/;

/**
 * Keep the short, current part of CodeGraph's prompt context: symbols whose file
 * still exists outside vendored or generated directories. Source, relationship
 * lists and anything over the cap are dropped; the agent fetches more on demand.
 */
export function filterCodegraphContext(raw, { projectRoot, maxChars = 1500, maxItems = 5 } = {}) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  const lines = raw.split(/\r?\n/);
  const start = lines.findIndex(line => /^\*\*Blast radius/.test(line));
  if (start < 0) return '';
  const items = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\*\*/.test(line)) break;
    const match = SYMBOL_LINE.exec(line);
    if (!match) continue;
    const path = match[2];
    if (path.split('/').some(segment => IGNORED_SEGMENTS.has(segment))) continue;
    if (projectRoot && !existsSync(join(projectRoot, path))) continue;
    items.push(line.length > 220 ? `${line.slice(0, 217)}...` : line);
    if (items.length === maxItems) break;
  }
  if (!items.length) return '';
  const title = (lines.find(line => /^\*\*Exploration:/.test(line)) ?? '').replace(/^\*\*Exploration:\s*/, '').replace(/\*\*$/, '').trim();
  const head = `CodeGraph${title ? `: ${title}` : ''}`;
  const tail = 'Use codegraph_explore for source and call flow.';
  while (items.length) {
    const text = [head, ...items, tail].join('\n');
    if (text.length <= maxChars) return text;
    items.pop();
  }
  return '';
}

/** kairo team prompt-context [--cwd PATH]: {prompt,cwd} JSON on stdin, filtered CodeGraph context on stdout; silent on any failure. */
export async function runTeamPromptContextCli(options, deps = {}) {
  const log = deps.log ?? console.log;
  try {
    const input = await (deps.readStdin ?? readStdin)();
    let cwd = options.cwd;
    try { cwd = cwd ?? JSON.parse(input)?.cwd; } catch { /* Raw stdin is passed through unchanged. */ }
    const root = await rootFor({ cwd }, deps);
    const ran = (deps.spawn ?? spawnSync)('codegraph', ['prompt-hook'], { input, encoding: 'utf8', timeout: 1500, cwd: root });
    if (ran.error || ran.status !== 0) return '';
    const text = filterCodegraphContext(ran.stdout, { projectRoot: root });
    if (text) log(text);
    return text;
  } catch { return ''; }
}
