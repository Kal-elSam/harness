import { readTeamSelection, TEAM_SELECTION } from './team-selection.js';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { resolveTaskIdentity, extractTaskMarker } from './task-identity.js';
import { spawn } from 'node:child_process';
import { rmSync } from 'node:fs';
import { mkdtemp, readFile, realpath, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { resolveExecutionAdapter } from '../runtime/execution-adapters/index.js';
import { claudeReportedModels } from '../runtime/execution-adapters/claude.js';
import gemini from '../runtime/execution-adapters/gemini.js';
import { resolveCodexHomeDir } from '../runtime/execution-adapters/codex-trust.js';
import { resolveHomeDir } from '../paths.js';
import { assertSafeTempEnv, resolveScopedOutputFile } from '../runtime/provider-env.js';
import { classifyCodexLoginStatus } from '../architect/architect-codex.js';
import { assertCodexSubscriptionSession, scrubCodexBillingEnv, SubscriptionSessionError, SUBSCRIPTION_SESSION_ERRORS } from '../runtime/execution-adapters/subscription-env.js';
import { resolveProjectRoot } from '../architect/architect-store.js';
import { readRoutingInputCache, readRoutingLaunchLedger, readTeamRoute, routingInputCachePath, ROUTING_INPUT_CACHE_SCHEMA, ROUTING_INPUT_CACHE_TTL_MS } from './routing-input-cache.js';
import { appendLaunchRecord, appendOutcomeRecord, acknowledgedSeatLaunch, assertTaskModelCapRoom, launchLedgerPath } from './launch-ledger.js';
import { buildSessionLink, captureProviderSession, resolveProviderCliVersion } from '../runtime/provider-session.js';
import { superviseChild, persistOutcome, writeRecoveryEvidence, resolveExecTimeoutMs, resolveKillGraceMs, cancelExitCode, EXEC_EXIT } from './exec-lifecycle.js';
import { appendRoutingTrace } from './routing-trace.js';
import { evaluateReviewAdmission, ADMISSION_DECISIONS } from './task-governance.js';
import { LAUNCH_DIRECTIVE_SCHEMA } from './launch-decision.js';
import { authorizeLaunch, decideLaunchGate, exhaustionState, launchAuthorityRequirement } from './launch-gate.js';
import { isolatedLaunchScope } from './isolated-scope.js';
import { readNegotiationRequired } from './admission-contract.js';
import { classifyCodexExecution, prepareVerifiedCodexLaunch } from './codex-provider-evidence.js';
import { detectExhaustion } from './exhaustion.js';
import { codexAgentMessageText } from '../runtime/codex-agent-message.js';
import { buildCompleteCandidateCatalog, requiresEntitlementProof } from '../intelligence/model-candidate-catalog.js';
import { readProjectStrategy } from './project-strategy-store.js';
import { catalogRowBillingGate, launchBillingGate } from '../intelligence/billing-policy.js';
import { resolveTeamProviders } from '../profile.js';
import { providerAuthority } from './approval-authority.js';
import { resolveOfficialRouteProviders } from './official-team-approval.js';
import { ADAPTER_PERMISSION_MODES } from '../runtime/run-permissions.js';
import { isReadOnlyPermissions, verifyClaudeContainment, verifyCodexReadOnlySandbox } from '../runtime/readonly-containment.js';
import { consumeClaudeWriteEvidence, verifyClaudeContainedSandbox } from '../runtime/claude-write-containment.js';
import { ROLE_REGISTRY } from '../intelligence/role-registry.js';
import { EXECUTION_ID_ENV, SCRATCH_DIR_ENV, createScratchRoot, removeScratchRoot } from './scratch-root.js';
import { listRunRecords } from '../runtime/run-store.js';
import { resolveActiveHost, hostTransport, HOST_TRANSPORTS, GOVERNED_EXEC_PROVIDERS } from '../hosts/active-host.js';
import { loadProjectRoleCatalog } from '../intelligence/role-catalog.js';
import { readUserAgentNames, resolveRoleLaunch } from './claude-hooks.js';
import { readCodexModels } from '../observability/codex-models.js';
import { readOpenCodeModels } from '../observability/opencode-models.js';
import { readClaudeModels } from '../observability/claude-models.js';
import { isCursorAutoModel, readCursorModels } from '../observability/cursor-models.js';
import { checkEffort } from './effort-policy.js';
import { readDeclaredEfforts } from '../catalog/model-details.js';

// Providers whose effort levels the effort policy knows (slice 7). OpenCode variants keep their own unchecked syntax.
const EFFORT_CHECKED_PROVIDERS = new Set(['codex', 'claude']);

/** Real provider catalogs, the same sources the routing candidate catalog is built from. */
export async function readExecutableProviderCatalogs({ cwd } = {}) {
  const [codex, opencodeGo, cursor] = await Promise.all([
    readCodexModels({ cwd }).catch(() => null),
    readOpenCodeModels({ provider: 'opencode-go' }).catch(() => null),
    readCursorModels({ cwd }).catch(() => null),
  ]);
  return [
    { adapterId: 'codex', models: codex?.models ?? [] },
    { adapterId: 'claude', models: readClaudeModels().models ?? [] },
    { adapterId: 'opencode-go', models: opencodeGo?.models ?? [] },
    { adapterId: 'cursor', models: (cursor?.models ?? []).filter(model => !isCursorAutoModel(model.id)) },
  ];
}

/**
 * The single reader of the model list that lets the gates judge a review of the author's provider by the independence ladder (the exec gate, the verdict
 * admission and the task state all call it). It returns the complete candidate catalog; it is only ever called lazily, when a same-provider review is judged.
 */
export async function readReviewerModelList({ cwd, readCatalogs = readExecutableProviderCatalogs } = {}) {
  return buildCompleteCandidateCatalog(await readCatalogs({ cwd }), [], {});
}

/**
 * Executability from the same complete candidate catalog routing uses, with no
 * approved team required. Automatic access and allowed/not_applicable entitlement
 * only; unknown ids fail closed, a superseded generation is lineage information and
 * stays executable. Claude has no entitlement map here, so it stays unverified
 * (no access evidence) and is not executable here; the routing cache can prove it.
 */
export async function isCatalogModelExecutable({ provider, model, cwd, readCatalogs = readExecutableProviderCatalogs }) {
  const catalog = buildCompleteCandidateCatalog(await readCatalogs({ cwd }), [], {});
  const entry = catalog.find(row => row.adapterId === provider && row.modelId === model);
  // Billing (slice 1): an allowed entitlement never admits a model billing blocks.
  return Boolean(entry && entry.accessMode === 'automatic' && !catalogRowBillingGate(entry)
    && ['allowed', 'not_applicable'].includes(entry.entitlement));
}

/**
 * The Claude-native agent that can take over `role` after an exhaustion: an INSTALLED agent that resolves to this very role under an accepted name
 * (resolveRoleLaunch). `registered` is false for a role the catalog does not know; `agent` is null when none is installed. Claude's user agent
 * directory is `userHome` (the Claude home), never the Kairo runtime home; the project's own agents come from `projectRoot`.
 */
async function installedFallbackAgent({ role, projectRoot, userHome }) {
  const catalog = loadProjectRoleCatalog({ projectRoot });
  if (!Object.hasOwn(catalog.registry, role)) return { registered: false, agent: null };
  const known = await readUserAgentNames([join(userHome, '.claude', 'agents'), join(projectRoot, '.claude', 'agents')]);
  return { registered: true, agent: resolveRoleLaunch({ role, catalog, known }) };
}

/**
 * The `fallback:` line of an exhausted run. It is always present, because detectExhaustion (behind `kairo team detect-exhaustion`, which the
 * kairo-router reads) recognises an exhausted block by this line. It names an installed agent, or `none` with the reason; it never names an agent
 * that is not installed.
 */
export function exhaustedFallbackLine({ registered, agent, role }) {
  if (agent) return `fallback: ${agent}\n`;
  if (!registered) return 'fallback: none (no Kairo agent is registered for this role)\n';
  return `fallback: none (no installed agent runs ${role}; run kairo team roles sync to install agents)\n`;
}

/** Cached executability only: never probes a provider or substitutes a model. */
export async function isTeamModelExecutable({ homeDir, projectRoot, provider, model, now = Date.now }) {
  let cache;
  try { cache = JSON.parse(await readFile(routingInputCachePath(homeDir, projectRoot), 'utf8')); }
  catch { return false; }
  const at = now();
  if (cache?.schema !== ROUTING_INPUT_CACHE_SCHEMA || !Number.isFinite(cache.generatedAt)
      || cache.generatedAt > at || at - cache.generatedAt > ROUTING_INPUT_CACHE_TTL_MS
      || cache.eligibility?.[provider]?.ok !== true) return false;
  const entry = cache.models?.find(row => row.adapterId === provider && row.modelId === model);
  if (!entry || entry.accessMode !== 'automatic') return false;
  // Billing (slice 1): an allowed entitlement never admits a model billing blocks.
  if (catalogRowBillingGate(entry)) return false;
  const entitlement = cache.modelEntitlement?.[provider]?.[model];
  // An absent entry is no evidence for an adapter whose only access proof is the entitlement map (Claude).
  if (!entitlement) return !requiresEntitlementProof(provider);
  return ['allowed', 'not_applicable'].includes(entitlement.status);
}

/** Final assistant message of a `codex exec --json` stream, or null when it has none. */
export function lastCodexAgentMessage(stdout) {
  let last = null;
  for (const line of String(stdout).split('\n')) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    last = codexAgentMessageText(event) ?? last;
  }
  return last;
}

/** Capture only Claude's own session events; conflicting or invalid ids use the shared fail-closed reducer. */
function claudeSessionFromJsonl(stdout) {
  let session;
  for (const line of String(stdout ?? '').split('\n')) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (!event || typeof event !== 'object') continue;
    if ((event.type === 'system' && event.subtype === 'init') || event.type === 'result') {
      if (Object.hasOwn(event, 'session_id')) session = captureProviderSession(session, event.session_id);
    }
  }
  return session ?? null;
}

/** True for a Codex JSONL event that carries the provider thread id: `thread.started`, or a top-level or `payload` `thread_id` key. */
function isCodexThreadLine(line) {
  if (!line.includes('thread')) return false;
  let event;
  try { event = JSON.parse(line); } catch { return false; }
  if (!event || typeof event !== 'object' || Array.isArray(event)) return false;
  return event.type === 'thread.started' || Object.hasOwn(event, 'thread_id')
    || (event.payload && typeof event.payload === 'object' && Object.hasOwn(event.payload, 'thread_id'));
}

/**
 * Codex JSONL text for a normal output: every line that carries the thread id is dropped, all other lines (non-JSON included) are kept as is.
 * The id stays reachable only through the private exec.sessionRef (kairo team verdict --pending --show-session).
 */
export function withoutCodexThreadLines(text) {
  return String(text).split('\n').filter(line => !isCodexThreadLine(line)).join('\n');
}

/** Line-buffered stderr writer for a codex child: lines carrying the thread id are dropped; any other provider is passed through unchanged. */
function createStderrRelay(provider, write) {
  if (provider !== 'codex') return { push: chunk => write(chunk), flush: () => {} };
  let pending = '';
  return {
    push(chunk) {
      pending += String(chunk);
      const cut = pending.lastIndexOf('\n');
      if (cut < 0) return;
      const complete = pending.slice(0, cut + 1);
      pending = pending.slice(cut + 1);
      const kept = withoutCodexThreadLines(complete);
      if (kept) write(kept);
    },
    flush() { const rest = withoutCodexThreadLines(pending); pending = ''; if (rest) write(rest); },
  };
}

/** Match provider diagnostics, never assistant/task prose that quotes an error. */
function capacityFailure(result, provider) {
  if (result.code === 0 || !['codex', 'claude'].includes(provider)) return null;
  const diagnostics = [];
  for (const line of `${result.stderr}\n${result.stdout}`.split('\n')) {
    try {
      const event = JSON.parse(line);
      if (event.type === 'error' || event.type === 'turn.failed' || event.is_error === true) {
        const error = event.error ?? event.message ?? event.result;
        diagnostics.push({ reason: line, text: typeof error === 'string' ? error
          : error && typeof error === 'object' ? `${error.type ? `${error.type}: ` : ''}${error.message ?? ''}` : '' });
      }
    } catch {
      diagnostics.push({ reason: line.trim(), text: line.trim() });
    }
  }
  // Anchoring prevents ordinary assertion failures that quote a provider error
  // from being replayed as a second task execution.
  // Provider vocabulary: https://status.openai.com/incidents/0pqnp2gq and
  // https://platform.claude.com/docs/en/api/errors (429 rate limit; 529 overloaded).
  const pattern = provider === 'codex'
    ? /^(?:(?:error|codex|openai)[: ]+)*(?:Selected model is at capacity\. Please try a different model\.|rate[ _-]limit[ _-](?:exceeded|reached|error)\b|(?:429[: ]+)?too many requests\b|you've hit your limit\b)/i
    : /^(?:(?:error|claude|anthropic)[: ]+)*(?:rate_limit_error\b|overloaded_error\b|API Error: (?:429|529)\b|you've hit your limit\b)/i;
  return diagnostics.find(({ text }) => pattern.test(text))?.reason ?? null;
}

/**
 * Codex subscription session before any ledger write or spawn, without blocking a valid login that lives in the OS keychain.
 *   auth file present: API-key mode or no subscription tokens refuse (assertCodexSubscriptionSession); subscription tokens are ok.
 *   auth file absent: the provider's own \`codex login status\` (scrubbed env, short timeout) decides. ChatGPT is ok; an API-key login or an
 *   explicit "Not logged in" refuses; anything else (no binary, failure, timeout, unparsable) is unknown and proceeds as 'unverified' -
 *   the billing variables are scrubbed from the child, so a paid fallback is impossible.
 * Returns 'verified' or 'unverified'. Throws SubscriptionSessionError with a safe, token-free message.
 */
export async function checkCodexSession({ env, cwd, deps = {} }) {
  if (assertCodexSubscriptionSession({ env: scrubCodexBillingEnv(env), cwd, allowMissingStore: true }).mode === 'chatgpt') return 'verified';
  const { state } = await (deps.codexLoginStatus ?? classifyCodexLoginStatus)({ env, cwd, timeoutMs: deps.sessionCheckTimeoutMs });
  if (state === 'chatgpt') return 'verified';
  if (state === 'api_key') throw new SubscriptionSessionError('Codex reports a login using an API key (pay-per-token); ChatGPT subscription login is required. Nothing was launched and no API-key fallback is used.', SUBSCRIPTION_SESSION_ERRORS.CODEX_API_KEY_MODE);
  if (state === 'not_logged_in') throw new SubscriptionSessionError('Codex reports it is not logged in; run `codex login` (ChatGPT). Nothing was launched and no API-key fallback is used.', SUBSCRIPTION_SESSION_ERRORS.CODEX_SESSION_MISSING);
  return 'unverified';
}

/** Reuse team route with a request-local rejection; never mutate approval or cached entitlement. */
async function nextExecRoute({ homeDir, projectRoot, role, provider, model, env, taskId }) {
  if (!role) return null;
  const [cache, strategy, teamProviders, records, launches] = await Promise.all([
    readRoutingInputCache(homeDir, projectRoot), readProjectStrategy(homeDir, projectRoot),
    resolveTeamProviders({ homeDir, workspaceRoot: projectRoot }), listRunRecords(homeDir),
    readRoutingLaunchLedger(homeDir, projectRoot),
  ]);
  if (!cache) return null;
  const snapshot = { projectRoot, strategy, teamProviders, records, launches, cache: { ...cache,
    modelEntitlement: { ...cache.modelEntitlement, [provider]: { ...cache.modelEntitlement?.[provider],
      [model]: { status: 'denied', reason: 'Rejected for this retry after a provider capacity or rate-limit failure.' } } } } };
  const host = resolveActiveHost({ env });
  for (const constraint of [provider, undefined]) {
    try {
      // exec is core: the project file alone decides, so a switch never lands on an excluded provider and a retry sees
      // the same split-team and Reviewer rules as the first route.
      const route = await readTeamRoute({ role, provider: constraint, cwd: projectRoot, homeDir, activeHost: host.id ? host : undefined,
        admissionContract: 1, ...(taskId ? { taskId } : {}) }, { snapshot });
      if (route.decision === 'ROUTED' && route.model?.modelId
          && ['codex', 'claude'].includes(route.provider)
          && (route.provider !== provider || route.model.modelId !== model)) return route;
    } catch { /* No admissible route under this constraint; try the other provider. */ }
  }
  return null;
}

// The route moved off the approved seat because the seat itself lost its standing (kairo.route-substitution/v1 causes): qualification lost or
// provider outside the policy (policy_substitution), succession by a newer generation, the seat unavailable now (availability_fallback), or the
// current task admission excluding it (independent_review, model_cap). Quota moves, rotations, tier bands and a manual pick leave the seat
// qualified and admitted, so they keep it executable. The assignment sources below name the same losses when the substitution record is absent.
const SEAT_LOSS_CAUSES = new Set(['policy_substitution', 'generation_succession', 'availability_fallback', 'independent_review', 'model_cap']);
const SEAT_LOSS_SOURCES = new Set(['policy-substitution', 'availability-fallback', 'independent-review', 'generation-succession']);

/**
 * The team provider limit read by the STRICT reader of the official route (resolveOfficialRouteProviders: the explicit global and project limits intersected;
 * only an absent file, ENOENT, states no limit). A profile that cannot be read, parsed or validated never falls back to the default providers (that would widen
 * the permissions on an error): the answer is then { unreadable } with the cause, and nothing is authorized. `readFile` is the loader's injectable read (tests only).
 * @returns {Promise<{teamProviders: string[]}|{unreadable: string}>}
 */
async function readStrictProviderLimit({ homeDir, projectRoot, readFile: read }) {
  try { return { teamProviders: await resolveOfficialRouteProviders({ homeDir, workspaceRoot: projectRoot, ...(read ? { readFile: read } : {}) }) }; }
  catch (error) { return { unreadable: `the provider limit cannot be established (${String(error?.message ?? error).replace(/[\r\n]+/g, ' ')})` }; }
}

/** Why `provider` is not authorized by a limit read with readStrictProviderLimit (providerAuthority, the one provider policy); null when it is. */
function providerLimitRefusal(limit, provider) {
  if (limit.unreadable) return limit.unreadable;
  return providerAuthority({ provider, teamProviders: limit.teamProviders }).authorized ? null
    : `provider ${provider} is not an authorized team provider (${limit.teamProviders.join(', ')})`;
}

/**
 * Why an approved project-team seat, requested while the current route points elsewhere, is no longer admissible; null when it still is. Reads only.
 * Provider authority comes from providerAuthority over the live team limit read by the STRICT reader (readStrictProviderLimit): a limit that cannot be established
 * means the seat's provider authority is not established and the seat is not admissible, with the cause named. The rest comes from the current route's own
 * answer (substitution cause, blockedAssignment, assignmentSource). A route whose substitution record could not be built is unknown, so the seat is not trusted.
 */
async function seatLossNow({ route, seat, homeDir, projectRoot, readFile: read }) {
  const outside = providerLimitRefusal(await readStrictProviderLimit({ homeDir, projectRoot, readFile: read }), seat.adapterId);
  if (outside) return outside;
  if (SEAT_LOSS_CAUSES.has(route.substitution?.cause)) return route.substitution.cause;
  if (SEAT_LOSS_SOURCES.has(route.assignmentSource)) return route.assignmentSource;
  if (route.blockedAssignment) return 'blocked_assignment';
  if (route.substitutionUnavailable) return route.substitutionUnavailable.code ?? 'substitution_unavailable';
  return null;
}

/**
 * Legacy (non-negotiated) role launch: the shared route must answer ROUTED for the role, and the requested provider and model must be its
 * routed target or the role's approved seat (the quota-aware route may pick another qualified model than the seat; both are the approved
 * team's own answer). Reads only (strategy, routing cache, history); throws the refusal with its reason and remedy, never chooses a model.
 */
async function requireRoutedSeat({ role, provider, model, homeDir, projectRoot, env, taskId, readRoute, readStrategy, readProfileFile }) {
  const remedy = `Run kairo team route --role "${role}" to see the routed seat (approve a project team or refresh routing inputs first when it has none).`;
  let route;
  try {
    const host = resolveActiveHost({ env });
    route = await readRoute({ role, cwd: projectRoot, homeDir, activeHost: host.id ? host : undefined, admissionContract: 1, ...(taskId ? { taskId } : {}) });
  } catch (error) {
    throw new Error(`Launch refused (role "${role}" has no ROUTED route: ${error?.code ?? 'route_failed'}): ${String(error?.message ?? error)} Nothing was launched. ${remedy}`);
  }
  if (route?.decision !== 'ROUTED' || !route.provider || !route.model?.modelId) {
    throw new Error(`Launch refused (role "${role}" has no ROUTED route: ${route?.decision ?? 'no_route'}): ${route?.why ?? 'no seat'} Nothing was launched. ${remedy}`);
  }
  if (route.provider === provider && route.model.modelId === model) return route;
  const official = route.teamSelection?.team === TEAM_SELECTION.DEFAULT;
  const held = route.officialTeam?.seat;
  const seat = official ? (held?.available ? { adapterId: held.provider, modelId: held.modelId } : null)
    : (await readStrategy(homeDir, projectRoot))?.projectTeam?.find(entry => entry.role === (route.role ?? role) && entry.model)?.model;
  if (seat?.adapterId === provider && seat.modelId === model) {
    // 03B C4: an approval recorded earlier is not a standing authorization. The seat stays executable only while the CURRENT decision still admits it.
    const lost = await seatLossNow({ route, seat, homeDir, projectRoot, readFile: readProfileFile });
    if (!lost) return route;
    throw new Error(`Launch refused (role "${role}" approved seat ${provider}/${model} is no longer admissible: ${lost}; the current route is ${route.provider}/${route.model.modelId}): nothing was launched. Launch the routed model. ${remedy}`);
  }
  const seated = seat?.adapterId && seat.modelId ? `, approved seat ${seat.adapterId}/${seat.modelId}` : '';
  throw new Error(`Launch refused (role "${role}" is routed to ${route.provider}/${route.model.modelId}${seated}, not ${provider}/${model}): nothing was launched. Launch the routed model or the approved seat. ${remedy}`);
}

/**
 * Executability of the selected official team's seat (governed first run, step 2): true only when the role's route answers ROUTED from the
 * official team for this linked task (valid approval, active admission) and the requested provider and model are that seat. The official
 * composition seats a model only on fresh access and billing evidence, so the seat is the executability evidence a project without a
 * routing cache lacks. Reads only; any failure or other answer is not executable.
 */
async function officialSeatExecutable({ role, provider, model, homeDir, projectRoot, env, taskIdentity, readRoute }) {
  if (taskIdentity?.taskIdStatus !== 'linked') return false;
  try {
    const host = resolveActiveHost({ env });
    const route = await readRoute({ role, cwd: projectRoot, homeDir, activeHost: host.id ? host : undefined, admissionContract: 1, taskId: taskIdentity.taskId });
    const seat = route?.officialTeam?.seat;
    return route?.decision === 'ROUTED' && route.teamSelection?.team === TEAM_SELECTION.DEFAULT && route.officialTeam.execution?.authorized === true
      && seat?.available === true && seat.provider === provider && seat.modelId === model;
  } catch { return false; }
}

/**
 * kairo.launch-directive/v1 for exec (reached only when options.launchProtocol is set): the same decideLaunch the route
 * command uses, over the facts exec declares. Returns { kind, ... } and applies nothing itself.
 *   legacy   - an explicit contract_inactive envelope: the caller keeps its legacy admission
 *   refuse   - a denial, a corrupt or unsupported answer for a task-marked launch, or an invalid directive
 *   proceed  - keep, optionally with a target when the directive redirects
 */
async function decideExecV1({ options, rawTaskId, attemptKind, handover, homeDir, projectRoot, deps, host }) {
  // The decision itself is the shared gate (launch-gate.js); exec only supplies its facts. Stage 02 S5: the active host reaches the
  // decision (the gate's route read is host-neutral by itself), so the directive answers for the host that launches.
  const read = deps.readTeamRoute ?? readTeamRoute;
  const hosted = host?.id ? { ...deps, readTeamRoute: (args, routeDeps) => read({ ...args, activeHost: args.activeHost ?? host }, routeDeps) } : deps;
  return decideLaunchGate({ role: options.role, provider: options.provider, model: options.model, taskId: rawTaskId, attemptKind, handover, homeDir, projectRoot,
    launchProtocol: options.launchProtocol, deps: hosted });
}

/**
 * Stage 02 S5: the transport of a launch through this command. It is the provider bridge when the host reaches the provider through its
 * kairo-PROVIDER wrapper, otherwise the governed external adapter itself; authority is claimed only for the providers whose governed path is proven.
 */
function execTransport(host, provider) {
  const routed = host?.id ? hostTransport(host, provider) : null;
  if (routed?.supported && [HOST_TRANSPORTS.BRIDGE, HOST_TRANSPORTS.EXTERNAL].includes(routed.kind)) return { kind: routed.kind, mechanism: routed.mechanism, authority: routed.authority };
  return { kind: HOST_TRANSPORTS.EXTERNAL, mechanism: 'kairo team exec (governed external adapter)', authority: GOVERNED_EXEC_PROVIDERS.includes(provider) ? 'enforced' : 'unverified' };
}

const SANDBOX_MODES = ['read-only', 'workspace-write'];

/** Real path of an explicit --cwd (or the current directory): it must exist and be a directory. Never created, never ignored. */
async function validateExecCwd(cwd) {
  const requested = resolve(cwd ?? process.cwd());
  let real;
  try { real = await realpath(requested); }
  catch { throw new Error(`--cwd does not exist or cannot be resolved: ${requested}`); }
  if (!(await stat(real)).isDirectory()) throw new Error(`--cwd is not a directory: ${real}`);
  return real;
}

/** Explicit codex-only options of this launch, by flag name (the ones a capacity switch to another provider could not carry over). */
function explicitCodexOptions(options) {
  return [['--sandbox', options.sandbox !== undefined], ['--search', options.search === true], ['--output-file', options.outputFile !== undefined]]
    .filter(([, present]) => present).map(([flag]) => flag);
}

/**
 * B2: the Reviewer role is read-only. The role registry declares the independent-review analysis roles read-only (the same rule the Codex adapter uses to derive
 * its read-only sandbox from the role). The restriction must reach every launch of the role, initial or replacement: a transport that cannot carry it is refused.
 */
function roleRequiresReadOnly(role) {
  if (typeof role !== 'string' || role.trim() === '') return false;
  const wanted = role.trim().toLowerCase();
  const entry = Object.entries(ROLE_REGISTRY).find(([name]) => name.toLowerCase() === wanted)?.[1];
  return Boolean(entry && entry.permission === 'read-only' && entry.independentReview && entry.class === 'analysis');
}

/**
 * Scratch-only roles (the role registry's permission) get a private per-execution scratch root (scratch-root.js). No other role, and no launch
 * without a role, is touched: they keep their previous environment and create nothing.
 */
function roleIsScratchOnly(role) {
  if (typeof role !== 'string' || role.trim() === '') return false;
  const wanted = role.trim().toLowerCase();
  return Object.entries(ROLE_REGISTRY).find(([name]) => name.toLowerCase() === wanted)?.[1]?.permission === 'scratch-only';
}

/**
 * The OS containment a Claude execution of `role` needs: 'read-only' or 'scratch-only' (the role registry's permission), else null (scoped-write
 * roles, unknown roles and launches without a role keep their previous path). Both modes run the whole Claude process under srt with
 * deny-by-default writes (claude-write-containment.js): read-only may write only an execution-private auxiliary directory, scratch-only only
 * its scratch root and that directory. The project, the home and other hosts' configuration are never writable.
 */
function claudeContainmentMode(role) {
  if (typeof role !== 'string' || role.trim() === '') return null;
  const wanted = role.trim().toLowerCase();
  const permission = Object.entries(ROLE_REGISTRY).find(([name]) => name.toLowerCase() === wanted)?.[1]?.permission;
  return permission === 'read-only' || permission === 'scratch-only' ? permission : null;
}

/** The transports whose adapters carry a real read-only restriction (ADAPTER_PERMISSION_MODES: the adapter adds containment, never a prompt alone). */
const READ_ONLY_TRANSPORTS = Object.entries(ADAPTER_PERMISSION_MODES).filter(([, modes]) => modes.includes('read-only')).map(([id]) => id);

/** Why `provider` cannot run `role` under the restrictions the role requires; null when it can (or the role needs none). */
function readOnlyRefusal(role, provider) {
  if (!roleRequiresReadOnly(role) || READ_ONLY_TRANSPORTS.includes(provider)) return null;
  return `role "${role}" requires read-only and the ${provider} transport cannot guarantee it`;
}

/**
 * B2: the permissions this launch EFFECTIVELY runs under, the one answer both the adapter launch and the launch grant binding use so they cannot diverge.
 * read-only when the role requires it (the rule the Codex adapter derives its sandbox from; --sandbox cannot widen it) or Codex was given --sandbox read-only;
 * otherwise the explicit --sandbox value, or provider-default when none was given (the binding value a launch without these has always had).
 */
function effectivePermissions(options) {
  if (roleRequiresReadOnly(options.role) || (options.provider === 'codex' && options.sandbox === 'read-only')) return ['read-only'];
  return [options.sandbox ?? 'provider-default'];
}

/**
 * B2: why the read-only isolation of a Reviewer on `provider` cannot be guaranteed right now; null when it is (or the role needs none). The no-model canary of the
 * transport (never the adapter preflight, which also proves the provider's login) runs in the project root, the directory the launch runs in. A transport that
 * carries read-only but has no canary (pi), a canary that refuses (ReadOnlyIsolationError isolation_unavailable) and any other error all mean no launch.
 * The canaries are injectable through deps (a test seam, never passed in production).
 */
async function readOnlyIsolationRefusal({ role, provider, cwd, deps }) {
  // Claude: every read-only and scratch-only role needs the verified srt containment of its mode; the absence of Bash is never containment.
  const mode = provider === 'claude' ? claudeContainmentMode(role) : null;
  if (mode) {
    const oneLine = error => String(error?.message ?? error).replace(/[\r\n]+/g, ' ');
    // Compatibility seam (B2): an injected legacy read-only canary stays an ADDITIONAL gate for a read-only role (its failure refuses with the
    // message it always had); it is never a substitute for the contained verification below, and none runs when it is not injected.
    if (deps.verifyClaudeReadOnlySandbox && roleRequiresReadOnly(role)) {
      try { await deps.verifyClaudeReadOnlySandbox({ cwd }); } catch (error) { return `read-only isolation cannot be guaranteed (${oneLine(error)})`; }
    }
    const verifyContainment = deps.verifyClaudeContainment ?? verifyClaudeContainment;
    try { await verifyContainment({ cwd, mode, ...(deps.containmentDeps ? { containedDeps: deps.containmentDeps } : {}) }); return null; }
    catch (error) { return `${mode === 'read-only' ? 'read-only isolation cannot be guaranteed (read-only containment' : `${mode} containment`} cannot be verified: ${oneLine(error)}${mode === 'read-only' ? ')' : ''}`; }
  }
  if (!roleRequiresReadOnly(role)) return null;
  const verify = provider === 'codex' ? (deps.verifyCodexReadOnlySandbox ?? verifyCodexReadOnlySandbox) : null;
  if (!verify) return `read-only isolation cannot be guaranteed (no read-only canary exists for the ${provider} transport)`;
  try { await verify({ cwd }); return null; }
  catch (error) { return `read-only isolation cannot be guaranteed (${String(error?.message ?? error).replace(/[\r\n]+/g, ' ')})`; }
}

/** Execute one routed task, preserving argv, output bytes, and the child's exit code. */
export async function runTeamExecCli(options, deps = {}) {
  const stderr = deps.stderr ?? process.stderr;
  let sessionState = null, record, projectRoot, homeDir, childResult, launchAttempted = false, traceInput, launchRecorded = false, startedAt = Date.now();
  const oneLine = value => String(value ?? '').replace(/[\r\n]+/g, ' ');
  const writeTrace = async (evidence, outcome) => {
    try {
      await (deps.appendRoutingTrace ?? appendRoutingTrace)(homeDir, projectRoot, {
        ...traceInput, effectiveLaunch: { ...traceInput.effectiveLaunch, evidence, ...launchFactsNow() }, outcome,
      });
    } catch (error) {
      try { stderr.write(`Routing trace recording failed: ${String(error?.message ?? error).replace(/[\r\n]+/g, ' ')}\n`); } catch { /* Diagnostics must not affect execution. */ }
    }
  };
  let sessionLink = null;
  // The private directories and the per-run srt settings of the CONTAINED Claude launch of the current attempt (read-only or scratch-only
  // role). Released exactly once: after the child exits, or by the failure path below when the launch never reached the spawn.
  let containedHold = null;
  const releaseContained = () => {
    const held = containedHold;
    containedHold = null;
    if (!held) return;
    try { held.cleanup?.(); } catch { /* the settings file is outside the project and 0600 */ }
    try { rmSync(held.auxDir, { recursive: true, force: true }); } catch { /* a private directory in the temp area; reported by nothing else */ }
    if (held.scratchRoot) {
      const { leftovers } = removeScratchRoot({ homeDir: held.homeDir, executionId: held.executionId });
      for (const left of leftovers) { try { stderr.write(`kairo: scratch root left in place (not removed): ${left}\n`); } catch { /* reporting is best effort */ } }
    }
  };
  // Stage 02 S5: the host that launches (session evidence only; ambiguous markers leave it unknown) and the facts of this launch that
  // keep the requested, authorized, dispatched and client-reported model apart. Only facts that happened are written.
  let launchHost = null;
  try { launchHost = resolveActiveHost({ env: deps.env ?? process.env }); } catch { launchHost = null; }
  let launchIdentity = {};
  // Stage 02 Unit 6: the launch grant of the current attempt (authorizeLaunch), settled exactly once when the attempt ends.
  let authority = null;
  const settleAuthority = async outcome => {
    const held = authority;
    authority = null;
    if (held?.kind !== 'granted') return;
    try { await held.settle(outcome); }
    catch (error) { try { stderr.write(`Launch authority settlement failed (${error?.code ?? 'error'}): ${oneLine(error?.message)}; the grant stays consumed until it is reconciled.\n`); } catch { /* diagnostics only */ } }
  };
  // Stage 02 Unit 6 (carry-over of S5): the launch facts known now, for the trace row (the ledger outcome carries the same through execFacts).
  const launchFactsNow = () => ({ ...(launchHost?.id ? { host: launchHost.id } : {}), transport: execTransport(launchHost, options.provider), ...launchIdentity });
  // Explicit lifecycle facts of one execution, written beside the legacy status. The confirmed model stays an explicit null: no adapter
  // output here proves which model actually answered, so it is never guessed from the requested one.
  const execFacts = (state, reasonCode, { exitCode = null, signal = null, forced = false } = {}) => ({ state, ...(reasonCode ? { reasonCode } : {}),
    provider: options.provider, requestedModel: options.model, confirmedModel: null, exitCode, signal, forced, durationMs: Math.max(0, Date.now() - startedAt),
    ...(sessionState ? { session: sessionState } : {}),
    // Private traceability link of the codex child of this attempt (thread id, CLI version); absent when nothing was captured.
    ...(sessionLink ? { sessionRef: sessionLink } : {}),
    ...(launchHost?.id ? { host: launchHost.id } : {}), transport: execTransport(launchHost, options.provider), ...launchIdentity });
  // True only when the row is durably in the ledger; otherwise evidence and a structured stderr line were already produced.
  const writeOutcome = async row => (await persistOutcome({ append: deps.appendOutcomeRecord ?? appendOutcomeRecord, args: [homeDir, projectRoot],
    ledgerPath: launchLedgerPath(homeDir, projectRoot), intended: row, stderr })).ok;
  try {
    for (const key of ['provider', 'model']) {
      if (typeof options[key] !== 'string' || !options[key].trim() || options[key].startsWith('-')) {
        throw new Error(`Missing --${key}. Use kairo team exec --provider P --model M.`);
      }
    }
    if (options.effort !== undefined && (typeof options.effort !== 'string' || !/^[a-z][a-z0-9_-]*$/.test(options.effort))) {
      throw new Error('Invalid --effort. Use a provider-supported effort name.');
    }
    const openCode = ['opencode', 'opencode-go', 'opencode-zen'].includes(options.provider);
    if (options.effort !== undefined && !['codex', 'claude'].includes(options.provider) && !openCode) {
      throw new Error(`Explicit --effort is not supported for ${options.provider}.`);
    }
    if (options.effort !== undefined && openCode && options.model.includes('#')) {
      throw new Error('Use an unqualified model with --effort; an existing OpenCode variant cannot be overwritten.');
    }
    if (options.verifyProvider && options.provider !== 'codex') {
      throw new Error('Explicit --verify-provider is only supported for codex.');
    }
    // Explicit adapter options: closed values, Codex only, refused before any spawn, ledger row or trace; never ignored or downgraded.
    if (options.sandbox !== undefined && !SANDBOX_MODES.includes(options.sandbox)) {
      throw new Error(`Invalid --sandbox ${JSON.stringify(options.sandbox)}. Use read-only or workspace-write.`);
    }
    for (const flag of ['search', 'noGitCheck']) {
      if (options[flag] !== undefined && options[flag] !== true) throw new Error(`Invalid --${flag === 'search' ? 'search' : 'no-git-check'}: it takes no value.`);
    }
    for (const flag of explicitCodexOptions(options)) {
      if (options.provider !== 'codex') throw new Error(`Explicit ${flag} is only supported for codex.`);
    }
    if (options.search === true && options.verifyProvider === true) {
      throw new Error('--search cannot be combined with --verify-provider: the verified launch puts exec first and --search is a top-level Codex flag.');
    }
    let adapter = options.provider === 'gemini' ? gemini : resolveExecutionAdapter(options.provider);
    // The validated real directory is what resolution, spawn, ledger and trace use. --no-git-check relaxes only the git requirement.
    const workDir = await validateExecCwd(options.cwd);
    try { projectRoot = await (deps.resolveRoot ?? resolveProjectRoot)(workDir); }
    catch (error) {
      if (options.noGitCheck !== true || !/^Architect requires a Git repository/.test(String(error?.message))) throw error;
      projectRoot = workDir;
    }
    if (options.provider === 'codex') {
      // Static launch validation, before any decision, ledger row or spawn: the adapter repeats it at the process boundary.
      assertSafeTempEnv(deps.env ?? process.env, { workDir: projectRoot });
      if (options.outputFile !== undefined) options = { ...options, outputFile: resolveScopedOutputFile(options.outputFile) };
    }
    homeDir = deps.homeDir ?? resolveHomeDir();
    // 03A: the isolated-home guard at the entry (no provider process, ledger row or trace before it); it also requires the isolated home the
    // home's own activation records name, and it precedes the catalog and login processes below.
    isolatedLaunchScope(homeDir);
    // S121: with an effective activation (read through the core's one activation reader) the protocol is mandatory for exec too; an absent
    // launchProtocol cannot opt out. MA2: a corrupt contract is negotiated as well (never collapsed into inactive). An explicit value stays accepted for tests and compatibility.
    if (options.launchProtocol === undefined && await readNegotiationRequired(homeDir, projectRoot)) options = { ...options, launchProtocol: LAUNCH_DIRECTIVE_SCHEMA };
    const executable = await (deps.isModelExecutable ?? isTeamModelExecutable)({ homeDir, projectRoot, provider: options.provider, model: options.model })
      || await (deps.isCatalogModelExecutable ?? isCatalogModelExecutable)({ provider: options.provider, model: options.model, cwd: projectRoot, readCatalogs: deps.readCatalogs });
    const notExecutable = () => new Error(`Model "${options.model}" is not executable for ${options.provider}; refresh with kairo team route --refresh.`);
    // Governed first run, step 2: a project governed only by the selected official team has no routing cache (routing refresh needs a
    // project team) and the catalog check holds no Claude access evidence, so its seats never pass the two checks above. For a role launch
    // with the official team selected, the refusal waits for the task identity: officialSeatExecutable below accepts only that role's
    // official seat when its route answers ROUTED for the linked task. Every other launch is refused here exactly as before, and so is a
    // model billing does not admit (owner rule g): it never reaches the deferral, so it reads no stdin and no route. The billing gate after
    // any directive redirect below still runs on the model actually spawned.
    const officialSeatPending = !executable && typeof options.role === 'string' && !launchBillingGate({ provider: options.provider, model: options.model })
      && (await readTeamSelection({ homeDir, projectRoot }))?.team === TEAM_SELECTION.DEFAULT;
    if (!executable && !officialSeatPending) throw notExecutable();
    const officialSeatCheck = async identity => {
      if (!await officialSeatExecutable({ role: options.role, provider: options.provider, model: options.model, homeDir, projectRoot,
        env: deps.env ?? process.env, taskIdentity: identity, readRoute: deps.readTeamRoute ?? readTeamRoute })) throw notExecutable();
    };
    const readTask = async () => {
      const chunks = [];
      for await (const chunk of deps.stdin ?? process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      return Buffer.concat(chunks).toString('utf8');
    };
    // Refusal order of a deferred launch: the deferred "not executable" keeps its place before the timeout and kairo-role refusals. With
    // --task-id it is decided here, before stdin is read; with the task marker only, stdin is read first (the marker is in the task), then
    // the timeout is resolved.
    let task = null, taskIdentity = null;
    if (officialSeatPending) {
      const explicitTaskId = options.taskId !== undefined && options.taskId !== null;
      if (!explicitTaskId) task = await readTask();
      taskIdentity = await resolveTaskIdentity(projectRoot, explicitTaskId ? options.taskId : extractTaskMarker(task));
      await officialSeatCheck(taskIdentity);
    }
    // Resolved before any launch: an invalid KAIRO_EXEC_TIMEOUT_MS or --timeout refuses with nothing launched.
    const execEnv = deps.env ?? process.env;
    const timeoutMs = resolveExecTimeoutMs(options.timeoutMs, execEnv), killGraceMs = resolveKillGraceMs(execEnv);
    task ??= await readTask();
    // The hook names the role the core resolved for a task-marked redirect in a kairo-role line, and a wrapper generated before that line existed
    // leaves it in the task. It is only a declared fact: the decision below runs on it exactly as on --role, so a role the team does not have is
    // still refused (P17), and a line that disagrees with --role, or with another such line, refuses the launch.
    const roleLines = [...new Set([...task.matchAll(/^kairo-role: ([^\r\n]+?)\r?$/gm)].map(match => match[1].trim()))];
    if (roleLines.length > 1) throw new Error('The task carries conflicting kairo-role lines; nothing was launched.');
    if (roleLines.length === 1) {
      if (options.role !== undefined && options.role !== roleLines[0]) throw new Error(`The task names role "${roleLines[0]}" but --role is "${options.role}"; nothing was launched.`);
      if (options.role === undefined && roleLines[0].length <= 80 && !/[\u0000-\u001f]/.test(roleLines[0])) options = { ...options, role: roleLines[0] };
    }
    taskIdentity ??= await resolveTaskIdentity(projectRoot, options.taskId ?? extractTaskMarker(task));
    // The hook's execution id links the ledger rows of this launch. It is a label, not an authorization: nothing is granted or bound because it is present.
    const firstExecutionId = extractTaskMarker(task, 'execution') ?? randomUUID();
    // The same predicate as `team route`, applied to the provider about to be spawned, including after a capacity switch.
    // exec is core, so the project file alone decides here; inactive or invalid configuration changes nothing, with an explicit error when invalid.
    let reportedInvalid = false;
    const rawTaskId = options.taskId ?? extractTaskMarker(task);
    let handoverFacts = null, degraded = null, governed = false, unverified = null, admittedDecision = null;
    const admit = async attemptKind => {
      degraded = null;
      governed = false;
      unverified = null;
      admittedDecision = null;
      if (options.launchProtocol !== undefined) {
        // Negotiated V1: the directive is the only decision. An explicit contract_inactive envelope falls through to the legacy gate below.
        const decided = await decideExecV1({ options, rawTaskId, attemptKind, handover: handoverFacts, homeDir, projectRoot, deps, host: launchHost });
        if (decided.kind === 'refuse') throw new Error(decided.reason);
        if (decided.kind === 'proceed') {
          governed = true;
          // Stage 02 Unit 6: the admitted decision the launch authority binds its grant to (the directive id is the strategy fingerprint).
          admittedDecision = decided;
          // P12u (MA30-A): an acknowledged manual seat with capability unverified. It runs, and is recorded in the operational class with no credit.
          // L1/L6: a P12u whose target names a containment and is not admission-bound is the contained Claude redirect, not an acknowledged seat: it
          // carries no seat marker. An admission-bound one (the linked review of an acknowledged seat) keeps its seat markers and stays contained:
          // the containment is applied from the role's permission below, never from this marker.
          unverified = decided.answer?.row === 'P12u' && (decided.answer.target?.containment === undefined || decided.answer.identity?.admissionBound === true) ? decided.answer : null;
          if (decided.target && (decided.target.provider !== options.provider || decided.target.model !== options.model)) {
            options = { ...options, provider: decided.target.provider, model: decided.target.model, effort: decided.target.effort ?? undefined };
            adapter = resolveExecutionAdapter(options.provider);
            // A redirect to another provider would run without the explicit codex-only options: refused, never downgraded.
            const pinned = explicitCodexOptions(options);
            if (options.provider !== 'codex' && pinned.length) throw new Error(`Launch redirected to ${options.provider}/${options.model}, which cannot honor the explicit codex-only options (${pinned.join(', ')}); nothing was launched.`);
          }
          return;
        }
        // MA2: degraded X7 continuity (corrupt contract, unmarked): no admission, no credit, and no legacy gate (which would call it inactive).
        if (decided.kind === 'degraded') { degraded = decided; governed = true; return; }
      }
      if (!options.role) return;
      if (taskIdentity.taskIdStatus === 'linked') {
        // The reviewer's model and the model list let the gate judge a review of the author's provider by the independence ladder (a different physical model,
        // never the author's own); the list is read only when the provider wrote for the task, and an unreadable one leaves the provider-level refusal.
        const gate = await (deps.evaluateReviewAdmission ?? evaluateReviewAdmission)({ homeDir, projectRoot, taskId: taskIdentity.taskId, role: options.role, provider: options.provider, model: options.model, declared: true,
          models: () => readReviewerModelList({ cwd: projectRoot, readCatalogs: deps.readCatalogs }) },
        { readProjectStrategy: deps.readProjectStrategy });
        if (gate.contract.state === 'invalid' && !reportedInvalid) {
          reportedInvalid = true;
          stderr.write(`Admission contract configuration is invalid (${gate.contract.reason}); admission is inactive and earns no credit through this route.\n`);
        }
        if (gate.applicable && gate.decision === ADMISSION_DECISIONS.WAIT) throw new Error(`Admission refused (WAIT_FOR_INDEPENDENT_REVIEW): ${gate.reason}`);
      }
    };
    // B2 (execution authority and isolation of the provider that is FINAL for the attempt: initial, V1 redirect or replacement): a governed role launch
    // needs the strict team limit to authorize it (a ROUTED answer reached through the permissive defaults of an unreadable policy is not an authorization,
    // also when the request equals the routed target), and a Reviewer subject to read-only needs a verified isolation. The limit is the LIVE policy: it is read
    // again on every call (never memoized between attempts), so a profile that turns restrictive or unreadable during the execution refuses the next launch.
    // The isolation canary is a property of the transport and is verified once per provider per execution.
    // The authority applies to the governed exec providers (GOVERNED_EXEC_PROVIDERS: claude and codex, the current scope); another provider keeps its previous
    // path, since the default policy names only those two and no profile is required to launch the others. Reads only; null when it passes.
    const isolation = new Map();
    const providerRefusal = async provider => {
      if (!options.role) return null;
      if (GOVERNED_EXEC_PROVIDERS.includes(provider)) {
        const outside = providerLimitRefusal(await readStrictProviderLimit({ homeDir, projectRoot, readFile: deps.readProfileFile }), provider);
        if (outside) return outside;
      }
      if (!isolation.has(provider)) isolation.set(provider, await readOnlyIsolationRefusal({ role: options.role, provider, cwd: projectRoot, deps }));
      return isolation.get(provider);
    };
    let switchedFrom = null, switchReason = null, verifiedCodex = null, routedHandover = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      const executionId = attempt === 0 ? firstExecutionId : randomUUID();
      // Each attempt records only its own launch facts.
      launchIdentity = {};
      await admit(attempt === 0 ? 'initial' : 'handover');
      // Stage 02 Unit 6: a provider the route refuses for the active host is refused here too, on the provider about to be spawned (after any
      // redirect or capacity switch), before any ledger row or spawn. An unknown host keeps host-neutral launching.
      const hostAnswer = launchHost?.id ? hostTransport(launchHost, options.provider) : null;
      if (hostAnswer && !hostAnswer.supported) throw new Error(`Launch refused (host_provider_unavailable): ${hostAnswer.reason} Nothing was launched.`);
      // Billing (slice 1) on the model about to be spawned, after any directive redirect: a model billing does not admit, or a Claude
      // launch with no explicit model (it would inherit the host default), is refused before any ledger write or spawn.
      const billing = launchBillingGate({ provider: options.provider, model: options.model });
      if (billing) throw new Error(`Launch refused: ${billing.message} Nothing was launched.`);
      // Slice 7 (C3): an explicit or routed effort is checked against the model's own effort list (the stored Codex
      // model/list row, the Anthropic published pages) before any spawn; a model without a declared list falls back to the
      // static provider list. An unsupported effort is refused with its reason instead of being sent.
      const assertEffort = async () => {
        if (options.effort === undefined || !EFFORT_CHECKED_PROVIDERS.has(options.provider)) return;
        const supportedEfforts = await (deps.readDeclaredEfforts ?? readDeclaredEfforts)({ homeDir, provider: options.provider, model: options.model });
        const verdict = checkEffort({ provider: options.provider, modelId: options.model, effort: options.effort, supportedEfforts });
        if (!verdict.allowed) throw new Error(`Launch refused (${verdict.reason}): ${verdict.detail}. Nothing was launched.`);
      };
      await assertEffort();
      // B2: the role's read-only restriction needs a transport that carries it; refused before the seat route, the session probe, the ledger write and the spawn.
      const readOnlyRefused = readOnlyRefusal(options.role, options.provider);
      if (readOnlyRefused) throw new Error(`Launch refused (${readOnlyRefused}): the role runs only on ${READ_ONLY_TRANSPORTS.join(', ')}. Nothing was launched.`);
      // Governed first run, step 1 (L3 decision 1, option 3): on the legacy path (no directive admitted this launch) a role launch runs only on
      // the role's routed target or approved seat (the same readTeamRoute call nextExecRoute makes). After the billing and effort refusals, which
      // keep their own reasons, and before the Codex session probe, the ledger write and the spawn. Linked official launches reuse
      // this check on both paths (and handover), so a negotiated keep cannot accept a seat from the project team.
      const selected = options.role && taskIdentity.taskIdStatus === 'linked'
        ? await readTeamSelection({ homeDir, projectRoot }) : null;
      let seatRoute = null;
      if (options.role && ((attempt === 0 && !governed) || selected?.team === TEAM_SELECTION.DEFAULT || selected?.unreadable)) seatRoute = await requireRoutedSeat({ role: options.role, provider: options.provider, model: options.model, homeDir, projectRoot,
        env: deps.env ?? process.env, taskId: taskIdentity.taskId ?? undefined, readRoute: deps.readTeamRoute ?? readTeamRoute, readStrategy: deps.readProjectStrategy ?? readProjectStrategy, readProfileFile: deps.readProfileFile });
      // G1: the effort is part of the route's effective authority, never a free parameter of the prompt. The authority is what this attempt's own decision
      // says (the live route of a role launch, or the admitted directive), not a marker in the task text: the execution id line only links the ledger rows,
      // so removing, altering or duplicating it changes nothing here. When the decision that authorizes this attempt's exact provider and model names an
      // effort, the attempt runs at that effort: an omitted effort is supplied from the decision (and checked against the model's own list like any other)
      // and a different one is refused with both values. A decision that names no effort binds nothing. The authority is re-derived on every attempt from
      // that attempt's own decision (a replacement or a provider change never inherits the previous attempt's effort). A launch with no role and no
      // directive is a plain direct operation: it keeps its explicit effort.
      const routedEffort = [
        seatRoute && { provider: seatRoute.provider, model: seatRoute.model?.modelId, effort: seatRoute.effort },
        admittedDecision?.target && { provider: admittedDecision.target.provider, model: admittedDecision.target.model, effort: admittedDecision.target.effort },
      ].find(authority => authority && authority.provider === options.provider && authority.model === options.model && typeof authority.effort === 'string' && authority.effort)?.effort ?? null;
      if (routedEffort && EFFORT_CHECKED_PROVIDERS.has(options.provider)) {
        if (options.effort !== undefined && options.effort !== routedEffort) throw new Error(`Launch refused (effort_not_routed): ${options.role ? `role "${options.role}"` : 'the admitted decision'} is routed to ${options.provider}/${options.model} at effort ${routedEffort}, not ${options.effort}. Nothing was launched. Launch the routed effort or leave it unset.`);
        if (options.effort === undefined) { options = { ...options, effort: routedEffort }; await assertEffort(); }
      }
      // B2: the provider about to be spawned must be authorized by the strict team limit and, for a Reviewer, proven isolated: after the seat route (which keeps
      // its own reasons), before the Codex session probe, the launch grant, the ledger row and the spawn.
      const providerRefused = await providerRefusal(options.provider);
      if (providerRefused) throw new Error(`Launch refused (role "${options.role}" on provider ${options.provider}: ${providerRefused}). Nothing was launched.`);
      // Codex must hold a ChatGPT subscription session; the check runs before the ledger write and the spawn.
      // deps.requireSubscriptionSession === false is an in-process test opt-out only; the CLI passes no deps, so production always checks.
      const session = options.provider === 'codex' && deps.requireSubscriptionSession !== false
        ? await checkCodexSession({ env: deps.env ?? process.env, cwd: projectRoot, deps }) : null;
      // The executability check above (or the directive / routing cache that chose an alternative) verified this exact model against the
      // account catalog, so the Codex adapter does not read the listing again; any other model is still resolved and validated there.
      // Explicit Codex options travel as adapter fields: read-only is the adapter's existing read-only permission, workspace-write and the
      // absent option keep the existing permissions path; an absent option adds no field at all.
      // The effective permissions come from ONE helper shared with the grant binding below; the adapter takes them only when they are read-only (the
      // other values never changed its argv).
      const launchPermissions = effectivePermissions(options);
      // A Claude execution of a read-only or scratch-only role runs CONTAINED: the srt canary of exactly its profile must pass and its receipt
      // admit the launch, or nothing is spawned. Never the allow-default sandbox-exec profile, never "no Bash" as containment.
      const containedMode = options.provider === 'claude' ? claudeContainmentMode(options.role) : null;
      let containedLaunch = null;
      if (containedMode) {
        const auxDir = await mkdtemp(join(await realpath(tmpdir()), 'kairo-aux-'));
        const hold = { auxDir, homeDir, executionId, scratchRoot: null, cleanup: null };
        containedHold = hold;
        try {
          if (containedMode === 'scratch-only') hold.scratchRoot = createScratchRoot({ homeDir, executionId });
          const contained = { mode: containedMode, auxDir, ...(hold.scratchRoot ? { scratchRoot: hold.scratchRoot } : {}) };
          // `deps.containmentDeps` is a test seam (fake srt/claude/node, home, trust walk); production never passes it.
          const receipt = await (deps.verifyClaudeContainedSandbox ?? verifyClaudeContainedSandbox)({ ...contained, cwd: projectRoot, role: options.role, model: options.model, ...(deps.containmentDeps ?? {}) });
          const admittedWrite = consumeClaudeWriteEvidence(receipt, projectRoot, { role: options.role, model: options.model, contained, ...(deps.containmentDeps ?? {}) });
          if (!admittedWrite) throw new Error('the containment receipt does not admit this launch');
          containedLaunch = { contained, admittedWrite };
        } catch (error) {
          releaseContained();
          throw new Error(`Launch refused (role "${options.role}" on provider claude: ${containedMode} containment cannot be verified: ${oneLine(error?.message)}). Nothing was launched.`);
        }
      }
      const launch = adapter.buildLaunch({ task, cwd: projectRoot, model: options.model, env: deps.env ?? process.env, catalogAdmittedModel: options.model, role: options.role,
        ...(isReadOnlyPermissions(launchPermissions) ? { permissions: launchPermissions } : {}),
        ...(containedLaunch ? { contained: containedLaunch.contained, admittedWrite: containedLaunch.admittedWrite, containmentDeps: deps.containmentDeps ?? {} } : {}),
        ...(options.provider === 'codex' ? {
          ...(options.outputFile !== undefined ? { outputFile: options.outputFile } : {}),
          ...(options.search === true ? { search: true } : {}),
        } : {}) });
      if (containedHold) containedHold.cleanup = launch.cleanup ?? null;
      sessionState = session;
      // The authorized model: what the route (legacy seat check) or the admitted directive allowed for this role launch; a launch without
      // a role or an admission records none. The dispatched model is read back from the argv about to be spawned.
      launchIdentity = { ...((seatRoute || (governed && !degraded) || routedHandover) && options.role ? { authorizedModel: options.model } : {}) };
      // Keep effort translation at this CLI boundary; ordinary adapter callers and
      // launches without an explicit effort retain their existing argv unchanged.
      const verifying = options.verifyProvider === true && options.provider === 'codex';
      // L2 T6b follow-up (L26): the effort counts as applied only where it is bound to the argv below, never because it was requested.
      const effortBound = options.effort !== undefined && !verifying;
      if (effortBound) {
        if (options.provider === 'codex') launch.args.unshift('-c', `model_reasoning_effort=${JSON.stringify(options.effort)}`);
        // A read-only Claude launch runs under the write-denying sandbox wrapper: the effort belongs to the wrapped claude argv, after the wrapper's own words (-p, the profile and the claude command).
        // A contained launch is `<node> <srt> --settings <file> -- <claude> ...`: the effort belongs after the claude path (index 5), outside the receipt-bound argv.
        else if (options.provider === 'claude') launch.args.splice(containedLaunch ? 5 : 0, 0, '--effort', options.effort);
        else launch.args[launch.args.indexOf('--model') + 1] = `${options.model}#${options.effort}`;
      }
      if (effortBound) launchIdentity = { ...launchIdentity, effortApplied: true };
      // Opt-in evidence only: the verified launch swaps command and env, never argv; a failed preflight still launches.
      // Verified launches only: `exec` comes first so a concurrent preflight never reads this process as an ambiguous option-first codex command line,
      // then --json, the adapter flags, --model, the optional effort, and `--` before the task so stdin text never parses as an option (`--` is unproven until an authorized real run).
      if (verifying) {
        const task = launch.args.at(-1), rest = launch.args.slice(0, -1), at = rest.indexOf('--model');
        // The adapter already put its own separator before a dash-led task; the one added below replaces it, after every flag.
        if (rest.at(-1) === '--') rest.pop();
        if (at >= 0) rest.splice(at, 2);
        const exec = rest.indexOf('exec');
        if (exec >= 0) rest.splice(exec, 1);
        launch.args = ['exec', ...rest, ...(options.model ? ['--model', options.model] : []),
          ...(options.effort !== undefined ? ['-c', `model_reasoning_effort=${JSON.stringify(options.effort)}`] : []), '--', task];
      }
      if (verifying) {
        // The Codex home is resolved ONCE for this launch, from the finalized environment and cwd the trust lookup used, and handed to the
        // verified environment as is: no second derivation can change the identity that was checked.
        const resolvedCodexHome = resolveCodexHomeDir(launch.env, launch.cwd);
        verifiedCodex ??= await prepareVerifiedCodexLaunch({ args: launch.args, cwd: launch.cwd, model: options.model, sourceEnv: launch.env, codexHome: resolvedCodexHome }, deps.codexEvidenceDeps); // launch.env is the finalized environment the trust lookup read
        // Fail closed before any ledger write or spawn: never launch Codex without the trusted environment and a resolved executable.
        if (verifiedCodex.failure) throw new Error(`Verified Codex launch refused: ${verifiedCodex.failure === 'env' ? 'the trusted environment could not be built' : 'the codex executable could not be resolved'}; nothing was launched.`);
        if (verifiedCodex.codexHome !== resolvedCodexHome) throw new Error('Verified Codex launch refused: the Codex home of the verified environment is not the one the trust check read; nothing was launched.');
        launch.env = verifiedCodex.env;
        if (verifiedCodex.executable) launch.command = verifiedCodex.executable;
      }
      // --no-record: the caller (kairo-router) already owns this launch's ledger rows.
      // Markers: P12u (decided above) or, on any other path, the acknowledged seat itself, read here (the same rule the trace row of this launch follows).
      const provisional = seatRoute?.officialTeam?.seat?.tier === 'provisional';
      const seatMarked = Boolean(unverified) || (!seatRoute?.officialTeam && options.role && await acknowledgedSeatLaunch(homeDir, projectRoot, { role: options.role, adapterId: options.provider, modelId: options.model }));
      record = options.noRecord ? null : { ...taskIdentity, taskIdentity, executionId, timeoutMs, ...(options.effort !== undefined ? { effort: options.effort } : {}), ...(effortBound ? { effortApplied: true } : {}), role: options.role ?? 'task', agent: `kairo-${options.provider}`, adapterId: options.provider, modelId: options.model, ...(switchedFrom ? { switchedFrom, reason: switchReason } : {}), ...(unverified ? { launchClass: 'operational' } : {}), ...(provisional ? { provisional: true, launchClass: 'operational', capabilityUsed: 'unverified' } : {}), ...(seatMarked ? { override: true, capabilityUsed: 'unverified' } : {}) };
      // The row of a --no-record launch belongs to the router, which records it without any refusal: the per-task model cap is still checked here, before the spawn.
      if (!record && options.role) await assertTaskModelCapRoom(homeDir, projectRoot, { taskIdentity, role: options.role, adapterId: options.provider, modelId: options.model }, { now: deps.now });
      // Stage 02 Unit 6: the launch authority at the effective boundary. A governed launch issues and consumes its grant here, after every
      // refusal that does not depend on it and before the launch row (whose execution id lets a crash be reconciled) and the spawn. A launch
      // the authority refuses writes nothing. The per-task model cap is checked first so a cap refusal never consumes a grant.
      if (record && options.role && (await launchAuthorityRequirement({ homeDir, projectRoot, decided: admittedDecision })).required) {
        await assertTaskModelCapRoom(homeDir, projectRoot, { taskIdentity, role: options.role, adapterId: options.provider, modelId: options.model }, { now: deps.now });
      }
      authority = await authorizeLaunch({ homeDir, projectRoot, decided: admittedDecision, role: options.role, agent: `kairo-${options.provider}`, provider: options.provider,
        model: options.model, effort: options.effort, taskId: taskIdentity.taskId ?? rawTaskId ?? undefined, executionId, permissions: launchPermissions });
      launchIdentity = { ...launchIdentity, authority: authority.kind === 'granted' ? { state: 'granted', grantId: authority.grantId } : { state: 'not_required', reason: authority.reason } };
      if (record) {
        try { await (deps.appendLaunchRecord ?? appendLaunchRecord)(homeDir, projectRoot, record); launchRecorded = true; }
        // A per-task model cap refusal (model_cap_reached) is a refused launch with a remedy, exactly like the other launch refusals: nothing was
        // written or spawned, and it is not a persistence failure.
        catch (error) { if (error?.code !== 'model_cap_reached') error.kairoPersistence = true; throw error; }
      }
      childResult = undefined;
      sessionLink = null;
      traceInput = {
        source: 'exec', ...taskIdentity, taskIdentity, executionId, parentExecutionId: attempt === 0 ? null : firstExecutionId, role: options.role, agent: `kairo-${options.provider}`,
        selectedProvider: switchedFrom?.adapterId ?? options.provider, selectedModel: switchedFrom?.modelId ?? options.model,
        routingDecision: degraded ? { kind: 'continuity', code: degraded.row, reason: `degraded continuity (${degraded.state}); no admission, no credit` }
          : unverified ? { kind: unverified.traceClass, code: unverified.reasonCode, reason: `directive ${unverified.row}: manual seat with unverified capability; recorded, no credit` } : { kind: 'caller_selected' },
        ...(unverified ? { directive: { id: unverified.id, protocolVersion: unverified.stamps.protocolVersion, row: unverified.row, action: unverified.action, reasonCode: unverified.reasonCode,
          traceClass: unverified.traceClass, credit: unverified.credit, attemptId: unverified.stamps.attemptId, identityState: unverified.identity.state, activation: unverified.activation,
          ...(unverified.identity.admissionBound === true ? { admissionBound: true } : {}), ...(unverified.target?.containment ? { containment: unverified.target.containment } : {}) } } : {}),
        selectionReason: switchReason, attempts: attempt + 1, ...(sessionState ? { session: sessionState } : {}),
        effectiveLaunch: { agent: `kairo-${options.provider}`, provider: options.provider, model: options.model },
      };
      // MA2b (B1): an admitted (negotiated or degraded) launch is rechecked against a confirmed exhaustion of the provider that will run, after
      // every awaited preparation step; no await between this result and the spawn. An unreadable source does not refuse (MA1d). A legacy launch
      // (no contract, or an explicit contract_inactive) is not governed and is unchanged.
      // Stage 02 Unit 6 (protocol point 1 of launch-authority.js): the grant must still be consumed now that the launch row exists.
      if (authority?.kind === 'granted' && !await authority.stillConsumed()) throw new Error('Launch refused (launch authority: the grant is no longer consumed): nothing was launched.');
      if (governed && await exhaustionState({ homeDir, projectRoot, provider: options.provider, readMarkers: deps.readExhaustionMarkers }) === 'marker') {
        throw new Error(`Launch refused (confirmed exhaustion of ${options.provider} appeared after admission): nothing was launched.`);
      }
      const modelAt = launch.args.indexOf('--model');
      if (modelAt >= 0 && typeof launch.args[modelAt + 1] === 'string') launchIdentity = { ...launchIdentity, dispatchedModel: launch.args[modelAt + 1] };
      // Scratch-only roles: the private scratch root of THIS execution, created under the execution id the ledger rows above already carry, after
      // the launch row and the grant and before the spawn. A refusal (the root already exists, an unusable home) is a launch error: nothing is
      // spawned and the recorded launch is closed as failed by the catch below. The supervisor hands the identity to the child through the
      // environment; the guard of the host reads it there and resolves the root from it (scratch-root.js, "Trust").
      // A contained Claude launch of a scratch-only role already created its root (the srt profile names it); it is not created twice.
      const scratchRoot = containedHold?.scratchRoot ?? (roleIsScratchOnly(options.role) ? createScratchRoot({ homeDir, executionId }) : null);
      // Everything after the root exists runs inside the try, so the finally removes it (and closes its held descriptor) whatever throws.
      let stderrRelay = null;
      let superviseFailed = false;
      try {
        launchAttempted = true;
        startedAt = Date.now();
        stderrRelay = createStderrRelay(options.provider, chunk => stderr.write(chunk));
        childResult = await superviseChild({ spawn: deps.spawn ?? spawn, provider: adapter.id, command: launch.command, args: launch.args,
          ...(scratchRoot ? { extraEnv: { [EXECUTION_ID_ENV]: executionId, [SCRATCH_DIR_ENV]: scratchRoot } } : {}),
          spawnOptions: { cwd: launch.cwd, env: launch.env, shell: false, stdio: ['ignore', 'pipe', 'pipe'] }, timeoutMs, graceMs: killGraceMs, signals: deps.signals ?? process,
          // Codex emits raw JSONL; buffer it and return the final assistant message instead.
          onStdout: chunk => { if (options.provider !== 'codex') (deps.stdout ?? process.stdout).write(chunk); }, onStderr: chunk => stderrRelay.push(chunk) });
      } catch (error) {
        // The launch boundary refused the provider environment: nothing was spawned, so this is a launch error, not a provider error.
        if (error?.name === 'ProviderEnvPolicyError') launchAttempted = false;
        superviseFailed = true;
        throw error;
      } finally {
        // The cleanup runs whatever the relay does; a flush failure never replaces the error that is already the outcome.
        let flushError = null;
        try { stderrRelay?.flush(); } catch (error) { flushError = error; }
        // The child (and its process group after a timeout or cancellation) is gone: remove its private root, best effort.
        // Whatever the cleanup leaves in place (never deleted recursively) is reported, not hidden.
        if (containedHold) releaseContained();
        else if (scratchRoot) {
          const { leftovers } = removeScratchRoot({ homeDir, executionId });
          for (const left of leftovers) { try { stderr.write(`kairo: scratch root left in place (not removed): ${left}\n`); } catch { /* reporting is best effort */ } }
        }
        if (flushError && !superviseFailed) throw flushError;
      }
      launchAttempted = false;
      const providerSession = options.provider === 'claude' ? claudeSessionFromJsonl(childResult.stdout) : childResult.providerSession;
      // Client-reported only (never the confirmed model): Claude names its model in the stream; Codex exec output names none.
      const reportedModels = options.provider === 'claude' ? claudeReportedModels(childResult.stdout) : [];
      if (reportedModels.length) launchIdentity = { ...launchIdentity, reportedModels };
      if (providerSession) {
        // The version is read only after a capture; a failed probe is an unknown version, never an execution error.
        let cliVersion = null;
        try { cliVersion = (deps.resolveCliVersion ?? (id => resolveProviderCliVersion(id, { env: launch.env })))(options.provider); } catch { /* unknown version */ }
        sessionLink = buildSessionLink(providerSession, cliVersion);
      }
      if (verifying) {
        try {
          traceInput = { ...traceInput, providerEvidence: await classifyCodexExecution({ preflight: verifiedCodex.preflight, requestedModel: options.model,
            executionId, cwd: launch.cwd, codexHome: verifiedCodex.codexHome, result: childResult }, deps.codexEvidenceDeps) };
        } catch { /* Evidence is observability only: it never changes the child result. */ }
      }
      const terminated = childResult.termination;
      await writeTrace(childResult.code === 0 && !terminated ? 'confirmed' : 'dispatched', terminated ? (terminated.kind === 'cancelled' ? 'stopped' : 'failed') : childResult.code === 0 ? 'completed' : 'failed');
      // A timeout or cancellation is final: never replayed on another provider.
      const capacityReason = terminated ? null : capacityFailure(childResult, options.provider);
      if (!capacityReason || attempt === 1) break;
      let next = null;
      if (options.launchProtocol !== undefined) {
        // V1: a replacement is a new decision with attempt kind handover. Keep or a non-replaceable attempt means no replacement launch.
        try {
          handoverFacts = { priorProvider: options.provider, priorModel: options.model, failureCategory: 'capacity', attempt: attempt + 1, budget: 1 };
          const decided = await decideExecV1({ options, rawTaskId, attemptKind: 'handover', handover: handoverFacts, homeDir, projectRoot, deps, host: launchHost });
          if (decided.kind === 'proceed' && decided.answer.attempt?.replacementAllowed !== false && decided.target
              && ['codex', 'claude'].includes(decided.target.provider) && (decided.target.provider !== options.provider || decided.target.model !== options.model)) {
            next = { provider: decided.target.provider, model: { modelId: decided.target.model }, effort: decided.target.effort ?? undefined };
          }
        } catch { /* No decision: preserve the original failure. */ }
      } else try {
        next = await (deps.nextExecRoute ?? nextExecRoute)({ homeDir, projectRoot, role: options.role,
          provider: options.provider, model: options.model, env: deps.env ?? process.env, taskId: taskIdentity.taskId ?? undefined });
      } catch { /* Routing is unavailable: preserve the original failure. */ }
      // An explicit codex-only option (--sandbox, --search, --output-file) is never dropped on a replacement launch: switching to another
      // provider would run without it, so the original failure stands. Another Codex model keeps every option.
      const pinned = explicitCodexOptions(options);
      if (next && next.provider !== 'codex' && pinned.length) {
        stderr.write(`Capacity switch to ${next.provider}/${next.model?.modelId} refused: the explicit codex-only options (${pinned.join(', ')}) cannot carry over.\n`);
        next = null;
      }
      // The Reviewer's read-only restriction is never dropped on a replacement launch: a transport that cannot carry it is no alternative.
      const nextReadOnly = next ? readOnlyRefusal(options.role, next.provider) : null;
      if (nextReadOnly) {
        stderr.write(`Capacity switch to ${next.provider}/${next.model?.modelId} refused: ${nextReadOnly}.\n`);
        next = null;
      }
      // An automatic alternative passes the same billing gate before it can be chosen; a refused one is no alternative.
      const nextBilling = next ? launchBillingGate({ provider: next.provider, model: next.model?.modelId }) : null;
      if (nextBilling) {
        stderr.write(`Alternative refused: ${nextBilling.message}\n`);
        next = null;
      }
      // The replacement is authorized by the strict team limit and, for a Reviewer, proven isolated before it can be chosen (the permissive route that proposed
      // it may have read the default providers); a refused one is no alternative and the original failure stands.
      const nextRefusal = next ? await providerRefusal(next.provider) : null;
      if (nextRefusal) {
        stderr.write(`Capacity switch to ${next.provider}/${next.model?.modelId} refused: ${nextRefusal}.\n`);
        next = null;
      }
      if (!next) {
        stderr.write('No in-band alternative is available; failing with the original provider error.\n');
        break;
      }
      if (record) await writeOutcome({ ...record, status: 'failed', reason: capacityReason, exec: execFacts('failed', 'provider_error', { exitCode: childResult.code }) });
      await settleAuthority({ status: 'failed', reason: 'provider capacity; switched', exitCode: childResult.code });
      switchedFrom = { adapterId: options.provider, modelId: options.model };
      switchReason = capacityReason;
      // The replacement came from the shared route (or the admitted directive): it is the authorized model of the next attempt.
      routedHandover = true;
      stderr.write(`Switched ${options.provider}/${options.model} -> ${next.provider}/${next.model.modelId}: ${capacityReason.replace(/[\r\n]+/g, ' ')}\n`);
      options = { ...options, provider: next.provider, model: next.model.modelId, effort: next.effort };
      adapter = resolveExecutionAdapter(options.provider);
    }
    const terminated = childResult.termination;
    const exhaustion = terminated ? null : detectExhaustion(`${childResult.stdout}\n${childResult.stderr}`, { provider: options.provider, exitCode: childResult.code });
    const stdout = deps.stdout ?? process.stdout;
    if (exhaustion) {
      // Same contract as the hand-built agents; the fallback is the Claude-native Kairo agent of the role.
      const fallback = await installedFallbackAgent({ role: options.role, projectRoot, userHome: deps.userHome ?? homedir() });
      stdout.write(`status: blocked\nreason: ${exhaustion.reason}\n${exhaustedFallbackLine({ ...fallback, role: options.role })}`);
    } else if (options.provider === 'codex') {
      const message = lastCodexAgentMessage(childResult.stdout);
      stdout.write(message === null ? withoutCodexThreadLines(childResult.stdout) : `${message}\n`);
    }
    let finalCode = childResult.code, outcome;
    if (terminated?.kind === 'timeout') {
      const reason = `Execution timed out after ${timeoutMs} ms; the provider process group was terminated (${terminated.forced ? 'SIGKILL after the grace period' : 'SIGTERM'}).`;
      stderr.write(reason + '\n');
      finalCode = EXEC_EXIT.timeout;
      outcome = { status: 'failed', reason, exec: execFacts('timed_out', 'timeout', { exitCode: childResult.code, forced: terminated.forced }) };
    } else if (terminated) {
      const reason = `Execution cancelled by ${terminated.signal}; the provider process group was terminated (${terminated.forced ? 'SIGKILL after the grace period' : 'SIGTERM'}).`;
      stderr.write(reason + '\n');
      finalCode = cancelExitCode(terminated.signal);
      outcome = { status: 'failed', reason, exec: execFacts('cancelled', 'cancelled', { exitCode: childResult.code, signal: terminated.signal, forced: terminated.forced }) };
    } else if (exhaustion) {
      outcome = { status: 'exhausted', reason: exhaustion.reason, exec: execFacts('failed', 'provider_error', { exitCode: childResult.code }) };
    } else if (childResult.code === 0) {
      outcome = { status: 'completed', exec: execFacts('completed', null, { exitCode: 0 }) };
    } else {
      outcome = { status: 'failed', exec: execFacts('failed', 'provider_error', { exitCode: childResult.code }) };
    }
    // Stage 02 Unit 6: the grant is settled with the launch's real outcome once the child exited (timeouts and cancellations are failures).
    await settleAuthority({ status: outcome.status, ...(outcome.reason ? { reason: outcome.reason } : {}), ...(Number.isInteger(childResult.code) ? { exitCode: childResult.code } : {}),
      durationMs: Math.max(0, Date.now() - startedAt) });
    if (record) {
      const persisted = await writeOutcome({ ...record, ...outcome });
      // Completed only when the process exited 0 AND the outcome is durable: a zero exit never reads as success without the record.
      if (!persisted && finalCode === 0) finalCode = EXEC_EXIT.persistenceFailure;
    }
    return finalCode;
  } catch (error) {
    // A contained launch that never reached the spawn leaves no private directory behind.
    releaseContained();
    // A consumed grant is never left open by a failure after the consume: it is settled as failed (the launch did not complete).
    await settleAuthority({ status: 'failed', reason: oneLine(error?.message).slice(0, 200) || 'launch error' });
    if (launchAttempted) await writeTrace('requested', 'failed');
    // A spawn failure still terminates its recorded launch; validation failures do not count.
    if (error?.kairoPersistence) {
      // The launch row itself could not be written; nothing was spawned. Keep the intended row as evidence and say so explicitly.
      const evidencePath = await writeRecoveryEvidence(launchLedgerPath(homeDir, projectRoot), { ...record, status: 'launched', exec: { state: 'launched' } }, error);
      stderr.write(JSON.stringify({ schema: 'kairo.persistence-failure/v1', surface: 'launch-ledger', reason: /busy/i.test(error.message) ? 'lock_timeout' : 'io_error', code: error.code ?? null, recorded: false, state: 'launched', evidence: evidencePath }) + '\n');
      stderr.write(oneLine(error.message) + '\n');
      return EXEC_EXIT.persistenceFailure;
    }
    if (record && launchRecorded && !childResult) {
      const spawned = launchAttempted;
      await writeOutcome({ ...record, status: 'failed', reason: oneLine(error.message).slice(0, 500),
        exec: execFacts('failed', spawned ? 'provider_error' : 'launch_error', {}) });
    }
    stderr.write((error?.name === 'SubscriptionSessionError' && error.code ? `${error.code}: ` : '') + oneLine(error.message) + '\n');
    return childResult?.code || 1;
  }
}
