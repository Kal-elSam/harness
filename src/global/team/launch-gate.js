// One admission gate for every launch point that is not the hook (S122): team exec, the service and run-manager.startRun share
// this module. It builds no selection and no qualification: it asks the core's ONE decision (readTeamRoute with the negotiated protocol, which is
// decideLaunch over one evidence snapshot), validates the directive with the existing validator and returns what the caller must do.
// Only a valid, verifiable `contract_inactive` envelope means "continue on the legacy path"; a timeout, invalid JSON or an unsupported
// answer is never read as an inactive contract.
import { AsyncLocalStorage } from 'node:async_hooks';
import { readTeamRoute } from './routing-input-cache.js';
import { readExhaustionMarkers } from './launch-ledger.js';
import { LAUNCH_ENVELOPE_SCHEMA, LAUNCH_DIRECTIVE_SCHEMA, DECLARABLE_ROWS, validateLaunchDirective, stampBindingError } from './launch-decision.js';
import { spawnSync } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { projectKeyForPath } from '../next/project-key.js';
import { resolveProjectRoot } from '../architect/architect-store.js';
import { extractTaskMarker, validExecutionId } from './task-identity.js';
import { readAdmissionContractWithActivation, admissionContractPath, ADMISSION_CONTRACT_SCHEMA } from './admission-contract.js';
import { AuthorityError, accountLedgerPath, consumeGrant, issueGrant, readAuthorityState, reconcile, revokeGrant, settleGrant } from './launch-authority.js';
import { launchLedgerPath } from './launch-ledger.js';
import { LAUNCH_AUTHORITY_REASONS } from './effective-launch.js';
import { hostTransport, HOST_TRANSPORTS } from '../hosts/active-host.js';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { runPaths } from '../paths.js';
import { ISOLATED_SCOPE_CODES, IsolatedScopeError, isolatedLaunchScope } from './isolated-scope.js';
import { readFile } from 'node:fs/promises';

/** Set while a launch decision is being computed: startRun must never be reachable from inside decideLaunch. */
export const decisionScope = new AsyncLocalStorage();

/** What a caller does with a valid directive: refuse (deny), or proceed with an optional target (redirect). */
export function directiveOutcome(answer) {
  const check = validateLaunchDirective(answer);
  if (!check.valid) return { kind: 'refuse', answer, reason: 'Launch refused (invalid launch directive): nothing was launched.' };
  if (answer.action === 'deny') return { kind: 'refuse', answer, reason: `Launch denied (${answer.reasonCode}, ${answer.row}): nothing was launched.` };
  const target = answer.action === 'redirect' && answer.target?.provider && answer.target.model ? answer.target : null;
  if (answer.action === 'redirect' && !target) return { kind: 'refuse', answer, reason: 'Launch refused (redirect without a launchable target).' };
  return { kind: 'proceed', answer, target };
}

/**
 * The decision for one launch: { kind: 'legacy' } (explicit contract_inactive, or an unmarked launch the core could not govern),
 * { kind: 'degraded', row: 'X7' } (corrupt contract, unmarked, no confirmed restriction: runs without admission or credit),
 * { kind: 'refuse' } or { kind: 'proceed', target }. Facts are declarations only; credit is the matrix row's.
 */
export async function decideLaunchGate({ role, provider, model, taskId, attemptKind = 'initial', attemptId, handover, homeDir, projectRoot, launchProtocol = LAUNCH_DIRECTIVE_SCHEMA, deps = {} }) {
  // rows: the core-owned callers can apply (and record without credit) every declarable row; team exec records P12u in the operational class.
  const facts = { role: role ?? 'task', originalProvider: provider, model, attemptKind, rows: [...DECLARABLE_ROWS], ...(attemptId ? { attemptId } : {}),
    ...(taskId ? { task: { id: taskId } } : {}), ...(handover ? { handover } : {}) };
  const refuse = (reason, answer) => ({ kind: 'refuse', answer, reason });
  let answer;
  try {
    answer = await decisionScope.run({}, () => (deps.readTeamRoute ?? readTeamRoute)({ role: facts.role, cwd: projectRoot, homeDir, launchProtocol, launchFacts: JSON.stringify(facts) },
      { ...(deps.routeDeps ?? {}) }));
  } catch (error) {
    // A failed negotiation is a failure of the decision, never an inactive contract and never a reason to run a discarded directive.
    return refuse(`Launch refused (negotiation failed: ${String(error?.message ?? error)}): nothing was launched.`);
  }
  const bound = { projectKey: projectKeyForPath(projectRoot), sessionId: null, attemptId: attemptId ?? null };
  if (answer?.schema === LAUNCH_ENVELOPE_SCHEMA) {
    // Only a complete envelope answering THIS launch (protocol version, session and attempt) can say contract_inactive; an incomplete or
    // foreign one never degrades to legacy.
    const complete = answer.protocolVersion === LAUNCH_DIRECTIVE_SCHEMA && (answer.sessionId ?? null) === bound.sessionId && (answer.attemptId ?? null) === bound.attemptId;
    if (!complete) return refuse('Launch refused (the core envelope is not bound to this launch): nothing was launched.', answer);
    if (answer.state === 'contract_inactive') return { kind: 'legacy', answer };
    if (answer.state === 'contract_corrupt') {
      // MA2 (F5): a corrupt contract is never inactive; the same semantics as the hook rows. A task-marked launch is X3 (denied). An unmarked
      // one is X6 (denied) while a confirmed current exhaustion restricts the provider, otherwise degraded X7 continuity: it runs unchanged,
      // without admission and without credit. An unreadable marker source is a doubt, not a restriction (X7), exactly like the hook.
      if (taskId) return { ...refuse(`Launch denied (ADMISSION_STATE_UNKNOWN, X3): the admission contract is corrupt or unreadable (contract_corrupt); nothing was launched.`, answer), code: 'ADMISSION_STATE_UNKNOWN', row: 'X3' };
      if (await exhaustionState({ homeDir, projectRoot, provider, readMarkers: deps.readExhaustionMarkers }) === 'marker') {
        return { ...refuse('Launch denied (WAIT_FOR_AVAILABLE_PROVIDER, X6): the original provider has a confirmed restriction and the admission contract is corrupt; nothing was launched.', answer),
          code: 'WAIT_FOR_AVAILABLE_PROVIDER', row: 'X6' };
      }
      return { kind: 'degraded', row: 'X7', state: answer.state, detail: answer.detail ?? null, credit: { selection: 'none', independence: 'none' }, answer };
    }
    return taskId ? refuse(`Launch refused (${answer.state}): no admissible launch directive for a task-marked launch.`, answer) : { kind: 'legacy', answer };
  }
  const outcome = directiveOutcome(answer);
  if (outcome.kind !== 'refuse') {
    const why = stampBindingError(answer.stamps, bound);
    if (why) return refuse(`Launch refused (the core directive is not bound to this launch: ${why}): nothing was launched.`, answer);
  }
  return outcome;
}

/**
 * Why a directive does not belong to the launch about to run, or undefined when it does. One rule for the gate (reuse) and for the spawn
 * (revalidation): the schema validator, the core's stamp binding (project, attempt, expiry, skew), the role and the ORIGINAL provider and
 * model the directive was decided for, and the pair that will run (a redirect must name exactly it; a keep is the original itself).
 */
export function directiveBindingError(directive, { attemptId = null, projectRoot, role, originalProvider, originalModel, provider, model, now = Date.now() }) {
  if (!directive) return 'no directive';
  if (!validateLaunchDirective(directive).valid) return 'invalid launch directive';
  const stamp = stampBindingError(directive.stamps, { projectKey: projectKeyForPath(projectRoot), sessionId: null, attemptId: attemptId ?? null, now });
  if (stamp) return stamp;
  if ((directive.stamps.role ?? null) !== (role ?? 'task')) return 'directive is for another role';
  if ((directive.stamps.originalProvider ?? null) !== (originalProvider ?? null) || (directive.stamps.model ?? null) !== (originalModel ?? null)) return 'directive is for another original provider or model';
  if (directive.action === 'redirect' && (directive.target?.provider !== provider || directive.target?.model !== model)) return 'directive target is not the pair that will run';
  if (directive.action === 'keep' && (provider !== originalProvider || (model ?? null) !== (originalModel ?? null))) return 'a kept launch must run its original pair';
  return undefined;
}

/**
 * A caller-supplied directive is reusable only when it names an attempt, binds to this launch (directiveBindingError) and is for the same
 * task (a linked identity for the task about to run, none otherwise). Anything else is discarded and the core is asked again.
 */
export function reusableDirective(directive, { attemptId, projectRoot, taskId, role, originalProvider, originalModel, provider, model, now = Date.now() }) {
  if (!directive || typeof attemptId !== 'string' || !attemptId) return false;
  if (directiveBindingError(directive, { attemptId, projectRoot, role, originalProvider, originalModel, provider, model, now })) return false;
  const identity = directive.identity ?? {};
  if (taskId ? !(identity.state === 'linked' && identity.taskId === taskId) : identity.state === 'linked') return false;
  return true;
}

/**
 * MA1b (F8): a directive cannot outlive a confirmed exhaustion that appeared after it was decided. True when the core's own marker reader (the
 * one decideLaunch collects its evidence with) shows a current marker for the provider that will run, or cannot be read (an unverifiable
 * world never confirms a reuse). Provider-keyed, exactly like the markers the decision uses.
 */
export async function exhaustionContradicts({ homeDir, projectRoot, provider, now = Date.now, readMarkers = readExhaustionMarkers }) {
  return (await exhaustionState({ homeDir, projectRoot, provider, now, readMarkers })) !== 'none';
}

/**
 * MA1d: the same single marker read, kept tri-state. 'marker' = a confirmed current exhaustion of the provider; 'unreadable' = the source cannot
 * be read (blocks a REUSE, but a fresh core decision already accounts for it: P13 keep / EXHAUSTION_UNKNOWN / continuity); 'none' = no marker.
 */
export async function exhaustionState({ homeDir, projectRoot, provider, now = Date.now, readMarkers = readExhaustionMarkers }) {
  try { return Object.hasOwn(await readMarkers(homeDir, projectRoot, { now }), provider) ? 'marker' : 'none'; } catch { return 'unreadable'; }
}

/** Resolve the project a launch belongs to. Only a verified non-repository is "no project"; a resolver or read failure is neither legacy nor no project. */
async function governedRoot(cwd, deps) {
  if (deps.resolveRoot) return deps.resolveRoot(cwd);
  let requested;
  try { requested = await realpath(resolve(cwd ?? process.cwd())); } catch (error) { throw Object.assign(error, { code: error.code ?? 'EIO' }); }
  const git = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: requested, encoding: 'utf8' });
  if (git.error) throw git.error;
  if (git.status !== 0) {
    // F7 (MA3): a verified non-repository is exit 128 AND the diagnostic; any other status (1, a signal) with that text is a failure to resolve.
    if (git.status === 128 && /not a git repository/i.test(git.stderr ?? '')) throw Object.assign(new Error(`NO_PROJECT: ${requested} is not inside a Git repository`), { code: 'NO_PROJECT' });
    throw new Error(`git could not resolve the project: ${(git.stderr ?? '').trim().split('\n')[0]}`);
  }
  return resolveProjectRoot(requested);
}

/**
 * The control run-manager applies before any run exists. Returns { agentId, model, decided } (a redirect replaces provider and model unless the
 * caller pinned the launch to the model under test, in which case a redirect is refused: neither applying nor ignoring it is correct).
 * Throws a typed error on refusal. Never selects anything itself.
 */
export async function admitRunLaunch({ homeDir, cwd, agentId, model, role, task, taskId, launchDirective, attemptId, originalProvider = agentId, originalModel = model, pinned = false, deps = {} }) {
  if (decisionScope.getStore()) throw Object.assign(new Error('startRun was reached from inside a launch decision (recursion guard).'), { code: 'LAUNCH_RECURSION' });
  let projectRoot;
  try { projectRoot = await governedRoot(cwd, deps); } catch (error) {
    if (error?.code === 'NO_PROJECT') return { agentId, model, decided: { kind: 'legacy', reason: 'NO_PROJECT' } };
    throw Object.assign(new Error(`Launch refused (PROJECT_RESOLUTION_FAILED: ${String(error?.message ?? error)}): nothing was launched.`), { code: 'LAUNCH_REFUSED', reason: 'PROJECT_RESOLUTION_FAILED' });
  }
  const rawTaskId = taskId ?? (typeof task === 'string' ? extractTaskMarker(task) : undefined) ?? undefined;
  const reuse = reusableDirective(launchDirective, { attemptId, projectRoot, taskId: rawTaskId, role, originalProvider, originalModel, provider: agentId, model })
    // MA2b (B2): a directive cannot outlive a contract that turned corrupt after it was decided; the fresh decision then answers X3/X6/X7.
    && (await readAdmissionContractWithActivation(homeDir, projectRoot)).contract.state !== 'invalid'
    && !await exhaustionContradicts({ homeDir, projectRoot, provider: agentId, readMarkers: deps.readExhaustionMarkers });
  const decided = reuse ? directiveOutcome(launchDirective)
    : await decideLaunchGate({ role, provider: agentId, model, taskId: rawTaskId, attemptId, homeDir, projectRoot, deps });
  if (decided.kind === 'refuse') throw Object.assign(new Error(decided.reason), { code: 'LAUNCH_REFUSED', directive: decided.answer });
  // The exact admitted directive and decision travel to the spawn, which revalidates them. A reused directive keeps the caller's original pair;
  // a fresh decision was taken for the pair named here.
  const reused = decided.answer === launchDirective;
  // MA2: a degraded X7 launch has no directive; the decision itself travels to the run so it is never recorded as legacy or inactive.
  if (decided.kind === 'degraded') return { agentId, model, decided, admission: { kind: 'degraded', row: decided.row, state: decided.state, detail: decided.detail, credit: decided.credit,
    role: role ?? null, originalProvider: agentId, originalModel: model ?? null, attemptId: attemptId ?? null, projectRoot } };
  const admission = decided.kind === 'proceed' ? { kind: 'proceed', directive: decided.answer, target: decided.target ?? null, role: role ?? null,
    originalProvider: reused ? originalProvider : agentId, originalModel: reused ? originalModel : model ?? null, attemptId: attemptId ?? null, projectRoot } : undefined;
  // Stage 02 Unit 6: admission stays a decision, free of effects on grants. With launch authority active, run-manager (startRun) issues and
  // consumes the grant at the launch boundary (authorizeRunLaunch) and settles it when the run exits, fails or is recovered after a crash.
  if (decided.kind === 'proceed' && decided.target && (decided.target.provider !== agentId || decided.target.model !== model)) {
    if (pinned) throw Object.assign(new Error(`Measurement incompatible: the launch directive wants ${decided.target.provider}/${decided.target.model} but this measurement is pinned to ${agentId}/${model}; nothing was launched and no result is attributed to another model.`), { code: 'MEASUREMENT_INCOMPATIBLE', directive: decided.answer });
    return { agentId: decided.target.provider, model: decided.target.model, decided, admission };
  }
  return { agentId, model, decided, admission };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Stage 02 Unit 6: launch authority on the launch path.
//
// The decision above (decideLaunchGate) stays free of effects on grants and reservations: it is a decision, also asked again for a handover,
// and a launch can still be refused after it (billing, effort, seat, session). The grant is issued AND consumed at the effective launch
// boundary (authorizeLaunch, immediately before the launch row and the spawn) and settled when the launch exits, so a refused launch never
// leaves a grant behind. Route queries, previews and recommendations never reach this code.
//
// Activation: the authority governs a launch the gate admitted (kind 'proceed') only when the project's effective admission activation also
// lists LAUNCH_AUTHORITY_PROTOCOL. Nothing writes that entry yet (setActivationRecord lists only the supported directive protocols), so in
// real operation the authority is connected but not activated, exactly like admission itself.

export const LAUNCH_AUTHORITY_PROTOCOL = 'kairo.launch-authority/v1';
/** Why a launch needs no grant, or 'authority_active'. A closed vocabulary, persisted with the launch facts (effective-launch.js). */
export { LAUNCH_AUTHORITY_REASONS };

const activatesAuthority = ({ contract, activation }) => contract?.state === 'active' && Boolean(activation?.protocolVersions?.includes(LAUNCH_DIRECTIVE_SCHEMA)
  && activation.protocolVersions.includes(LAUNCH_AUTHORITY_PROTOCOL) && activation.consumers?.includes('hook'));

/** True when the project's effective admission activation lists the launch authority protocol. Read only; never throws. */
export async function readLaunchAuthorityActive(homeDir, projectRoot) {
  try { return activatesAuthority(await readAdmissionContractWithActivation(homeDir, projectRoot)); } catch { return false; }
}

/**
 * The same answer for a synchronous host hook (the Codex guard runs synchronously). It applies the canonical reader's validity rules to one
 * read of the same file; any read or parse problem is "not active" here because the asynchronous launch paths own the corrupt-contract rows.
 */
export function readLaunchAuthorityActiveSync(homeDir, projectRoot) {
  let file;
  try { file = JSON.parse(readFileSync(admissionContractPath(homeDir, projectRoot), 'utf8')); } catch { return false; }
  if (!file || typeof file !== 'object' || Array.isArray(file) || file.schema !== ADMISSION_CONTRACT_SCHEMA || file.contract !== 1 || file.enabled !== true) return false;
  const record = file.activation && typeof file.activation === 'object' && !Array.isArray(file.activation) ? file.activation : null;
  const list = value => Array.isArray(value) ? value.filter(item => typeof item === 'string') : [];
  return activatesAuthority({ contract: { state: 'active' }, activation: record ? { protocolVersions: list(record.protocolVersions), consumers: list(record.consumers) } : null });
}

/** Whether this launch must carry a grant: only a launch the gate admitted (proceed) under an active launch authority. Read only. */
export async function launchAuthorityRequirement({ homeDir, projectRoot, decided }) {
  if (decided?.kind !== 'proceed') return { required: false, reason: decided?.kind === 'degraded' ? 'degraded_continuity' : 'not_governed' };
  return await readLaunchAuthorityActive(homeDir, projectRoot) ? { required: true, reason: 'authority_active' } : { required: false, reason: 'authority_not_activated' };
}

/**
 * The execution id a run-manager launch carries its grant under: the run id with its underscores as hyphens (createRunId ids are
 * `run_<base36>_<base36>`, so the mapping is exact both ways). Null for any other run id, which cannot carry a grant.
 */
export const runExecutionId = runId => typeof runId === 'string' && /^run_[a-z0-9]+_[a-z0-9]+$/.test(runId) ? runId.replaceAll('_', '-') : null;
/** The run id of a run-manager execution id (runExecutionId inverted), or null when the execution id is not one. */
export const runIdOfExecution = executionId => typeof executionId === 'string' && /^run-[a-z0-9]+-[a-z0-9]+$/.test(executionId) ? executionId.replaceAll('-', '_') : null;

/** True, false, or null (unknown) for "the project ledger of `workspace` holds a launch row with this execution id". Read only. */
async function launchRowExists(homeDir, workspace, executionId) {
  // A run-manager launch: its run record is the launch row (it is written after the consume and before the spawn).
  const runId = runIdOfExecution(executionId);
  if (runId && existsSync(runPaths(homeDir, runId).statePath)) return true;
  if (typeof workspace !== 'string' || !workspace) return null;
  let text;
  try { text = await readFile(launchLedgerPath(homeDir, workspace), 'utf8'); } catch (error) { return error?.code === 'ENOENT' ? false : null; }
  return text.split('\n').some(line => { try { const row = JSON.parse(line); return row?.source === 'launch' && row.executionId === executionId; } catch { return false; } });
}

/**
 * Crash recovery: release unused expired grants, and consumed grants whose launch never happened (no launch row with the consume's execution
 * id in the grant's project ledger, past the run allowance). A consumed grant whose launch row exists keeps holding its reservation until it is
 * settled or its windows reset (the authority refuses more, never less). Safe to run any number of times and concurrently.
 */
export async function reconcileLaunchAuthority({ homeDir, now, ledgerDeps }) {
  const state = await readAuthorityState({ homeDir, now });
  const workspaces = new Map(state.grants.filter(grant => grant.executionId).map(grant => [grant.executionId, grant.workspace]));
  return reconcile({ homeDir, now, ledgerDeps, hasLaunchRow: executionId => launchRowExists(homeDir, workspaces.get(executionId), executionId) });
}

const authorityRefusal = (code, message) => Object.assign(new Error(`Launch refused (launch authority: ${code}): ${String(message ?? '').replace(/[\r\n]+/g, ' ')} Nothing was launched.`),
  { code: 'LAUNCH_AUTHORITY_REFUSED', authorityCode: code });

/**
 * Isolation required by the project's activation (03A): when the activation record names an isolated home (activate-isolated), a launch
 * from this home needs that home to still be marked isolated (a valid marker, checked by the one guard isolatedLaunchScope). A missing marker,
 * another home named by the record, or an `isolatedHome` that is not an absolute path string throws IsolatedScopeError with
 * isolation_required_unmet. A record without the field requires nothing. Read only. Residual: a home whose marker and activation record were
 * both removed reads as an ordinary home; this rejects static links and a removed marker, it is not a sandbox.
 */
export async function assertIsolationRequired(homeDir, projectRoot) {
  const { activation } = await readAdmissionContractWithActivation(homeDir, projectRoot);
  if (!activation || !Object.hasOwn(activation, 'isolatedHome')) return;
  const required = activation.isolatedHome;
  const unmet = reason => new IsolatedScopeError(ISOLATED_SCOPE_CODES.ISOLATION_REQUIRED, reason);
  if (typeof required !== 'string' || !isAbsolute(required)) throw unmet('the activation record names an isolated home that is not an absolute path');
  const scope = isolatedLaunchScope(homeDir);
  if (!scope) throw unmet(`the activation of this project requires the isolated home ${required}, but ${homeDir} carries no valid isolated marker`);
  if (scope.home !== required) throw unmet(`the activation of this project names the isolated home ${required}, not this home (${scope.home})`);
}

/**
 * Issue and consume the grant of ONE launch at its effective boundary. Returns { kind: 'not_required', reason } when the launch needs none,
 * or { kind: 'granted', grantId, executionId, activeUntil, stillConsumed(), settle(outcome) }. Throws LAUNCH_AUTHORITY_REFUSED (nothing was
 * launched) when the authority refuses: an issue refusal writes nothing; a consume refusal revokes the grant it just issued, so no
 * reservation is left behind. settle() is idempotent and must run once the launch exits, whatever the outcome.
 */
export async function authorizeLaunch({ homeDir, projectRoot, decided, role, agent, provider, model, effort, taskId, executionId, permissions, now, ledgerDeps }) {
  const requirement = await launchAuthorityRequirement({ homeDir, projectRoot, decided });
  if (!requirement.required) return { kind: 'not_required', reason: requirement.reason };
  // Before the try block, so the refusal is never wrapped as "authority unavailable", and before any grant is issued.
  await assertIsolationRequired(homeDir, projectRoot);
  const binding = { role: role ?? 'task', agent, provider, model, effort: effort ?? null, taskId: taskId ?? 'unlinked', scope: 'launch',
    permissions, workspace: projectRoot, strategyFingerprint: decided.answer?.id };
  let grantId;
  try {
    const state = await readAuthorityState({ homeDir, now });
    if (state.grants.some(grant => grant.state === 'expired' || grant.state === 'orphaned')) await reconcileLaunchAuthority({ homeDir, now, ledgerDeps });
    ({ grantId } = await issueGrant({ homeDir, binding, now, ledgerDeps }));
    let consumed;
    try { consumed = await consumeGrant({ homeDir, grantId, request: binding, executionId, now, ledgerDeps }); }
    catch (error) {
      await revokeGrant({ homeDir, grantId, reason: `consume refused (${error?.code ?? 'error'})`, now, ledgerDeps }).catch(() => {});
      throw error;
    }
    let settled = null;
    return { kind: 'granted', grantId, executionId: consumed.executionId, activeUntil: consumed.activeUntil,
      // Protocol point 1 of launch-authority.js: immediately before the spawn, the grant must still be consumed (not released by a reconcile).
      stillConsumed: async () => (await readAuthorityState({ homeDir, now })).grants.find(grant => grant.grantId === grantId)?.state === 'consumed',
      settle: async outcome => (settled ??= settleGrant({ homeDir, grantId, outcome, now, ledgerDeps })) };
  } catch (error) {
    if (error instanceof AuthorityError) throw authorityRefusal(error.code, error.message);
    throw authorityRefusal('unavailable', error?.message ?? error);
  }
}

/** True when the account authority ledger exists. A home that never issued a grant has nothing to settle or reconcile. Read only. */
export const authorityLedgerPresent = homeDir => existsSync(accountLedgerPath(homeDir));

/** The grants that still hold an active run (consumed, or orphaned past their run allowance), with their execution ids. Read only. */
export async function openLaunchGrants({ homeDir, now }) {
  return (await readAuthorityState({ homeDir, now })).grants.filter(grant => grant.executionId && ['consumed', 'orphaned'].includes(grant.state))
    .map(grant => ({ grantId: grant.grantId, executionId: grant.executionId, state: grant.state }));
}

/**
 * Settle the grant consumed under `executionId` from any process (a launch whose settle() closure lives in another process: a host hook,
 * a detached run, crash recovery). { kind: 'no_grant' } when no grant was consumed under it; otherwise settleGrant's answer, which is
 * idempotent (a second settle returns the first one, `replayed`). Throws the authority's error when it refuses (a released grant).
 */
export async function settleLaunchGrant({ homeDir, executionId, outcome, now, ledgerDeps }) {
  const grant = (await readAuthorityState({ homeDir, now })).grants.find(entry => entry.executionId === executionId);
  if (!grant) return { kind: 'no_grant' };
  return { kind: 'settled', ...(await settleGrant({ homeDir, grantId: grant.grantId, outcome, now, ledgerDeps })) };
}

/**
 * The grant of one run-manager launch (startRun), issued and consumed after admission and before the run record and the spawn, under the
 * run's own execution id (runExecutionId) so crash recovery can find the run. Returns authorizeLaunch's answer; throws
 * LAUNCH_AUTHORITY_REFUSED when the authority refuses, or when a governed run has a run id that cannot carry a grant.
 */
export async function authorizeRunLaunch({ homeDir, admitted, runId, role, task, taskId, permissions, now, ledgerDeps }) {
  const decided = admitted?.decided;
  const projectRoot = admitted?.admission?.projectRoot;
  if (decided?.kind !== 'proceed') return { kind: 'not_required', reason: (await launchAuthorityRequirement({ homeDir, projectRoot, decided })).reason };
  const executionId = runExecutionId(runId);
  if (!executionId && (await launchAuthorityRequirement({ homeDir, projectRoot, decided })).required) {
    throw authorityRefusal('execution_id_invalid', `The run id ${String(runId).slice(0, 80)} cannot carry a launch grant.`);
  }
  const rawTaskId = taskId ?? (typeof task === 'string' ? extractTaskMarker(task) : undefined) ?? undefined;
  return authorizeLaunch({ homeDir, projectRoot, decided, role, agent: admitted.agentId, provider: admitted.agentId, model: admitted.model ?? undefined, taskId: rawTaskId,
    executionId: executionId ?? undefined, permissions: permissions?.length ? permissions : ['provider-default'], now, ledgerDeps });
}

/** The settle outcome of a finished run record: completed, else failed with the run state as the reason and its exit code when known. */
export function runSettleOutcome(run) {
  const exitCode = Number.isInteger(run?.exitCode) ? { exitCode: run.exitCode } : {};
  return run?.state === 'completed' ? { status: 'completed', ...exitCode } : { status: 'failed', reason: `run ${run?.state ?? 'unknown'}`, ...exitCode };
}

/**
 * The grant of one NATIVE host agent launch whose host hook can carry it from issue to settlement (Claude Code's Agent tool through the
 * kairo-router hook: the hook names the launch's execution id, takes the grant immediately before the launch and settles it when the
 * subagent stops). The launch must be governable: a role (an agent without one inherits the session model and skips the route), a known
 * model, and a core decision that admits exactly this pair (a fresh decideLaunchGate; a redirect elsewhere refuses: a native launch cannot
 * change what it runs after this point). An execution id that already carries a grant is refused before anything is written, so a grant is
 * consumed exactly once. Returns authorizeLaunch's answer; throws LAUNCH_AUTHORITY_REFUSED with the reason when the launch must not run.
 */
export async function authorizeNativeLaunch({ homeDir, projectRoot, host, agent, role, provider, model, taskId, executionId, now, ledgerDeps, deps = {} }) {
  const refused = (code, message) => { throw authorityRefusal(code, message); };
  // Nothing to carry while the authority is not activated for the project: no decision is asked and nothing is read or written.
  if (!await readLaunchAuthorityActive(homeDir, projectRoot)) return { kind: 'not_required', reason: 'authority_not_activated' };
  if (!validExecutionId(executionId)) refused('execution_id_invalid', 'The native launch has no valid execution id.');
  if (!role) refused('launch_not_governable', `A native ${host} agent without a role inherits the session model and skips the route; launch a role agent.`);
  if (typeof provider !== 'string' || !provider || typeof model !== 'string' || !model) refused('launch_not_governable', `The provider and model this native ${host} launch runs are not known before the launch.`);
  let inUse;
  try { inUse = (await readAuthorityState({ homeDir, now })).grants.some(grant => grant.executionId === executionId); }
  catch (error) { refused('unavailable', error?.message ?? error); }
  if (inUse) refused('execution_id_in_use', 'The execution id already carries a launch grant.');
  const decided = await decideLaunchGate({ role, provider, model, taskId, homeDir, projectRoot, deps });
  if (decided.kind === 'refuse') refused('launch_not_admitted', decided.reason);
  if (decided.kind === 'proceed' && decided.target && (decided.target.provider !== provider || decided.target.model !== model)) {
    refused('launch_not_admitted', `The core decided ${decided.target.provider}/${decided.target.model} for this launch, not the ${provider}/${model} the native agent would run.`);
  }
  return authorizeLaunch({ homeDir, projectRoot, decided, role, agent, provider, model, taskId, executionId, permissions: [`${host}-native`], now, ledgerDeps });
}

/** The project root a host hook runs in, synchronously, or null when the directory is not inside a Git repository. */
function projectRootSync(cwd) {
  try {
    const requested = realpathSync(resolve(cwd ?? process.cwd()));
    return realpathSync(String(execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: requested, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })).trim());
  } catch { return null; }
}

/**
 * A NATIVE agent launch of a host (Claude Code Agent tool, Codex spawn_agent) under the same authority. Allowed unchanged while the authority
 * is not active for the project. With it active, a native launch is refused with its reason: a native mechanism the host cannot verify (launch
 * hook or per-launch model unverified) cannot enforce the routed model, and a verified one still cannot carry a grant to its settlement through
 * the host hook; the governed external adapter (kairo team exec) issues, consumes and settles the grant. A launch without a role inherits the
 * session model and skips the route, so it is refused too. `active` may be passed by a caller that already read it.
 */
export function nativeLaunchVerdict({ host, provider, role, active }) {
  if (!active) return { allowed: true, reason: 'authority_not_activated' };
  const transport = hostTransport({ id: host }, provider);
  const declined = transport?.declined?.find(row => row.kind === HOST_TRANSPORTS.NATIVE)?.reason;
  const why = declined ?? `the ${host} launch hook cannot carry a launch grant from issue to settlement yet`;
  const remedy = role ? `Launch the role through kairo team exec --role "${role}" (governed external adapter), which issues, consumes and settles its grant.`
    : 'A native agent without a role inherits the session model and skips the route; launch a role through kairo team exec --role ROLE.';
  return { allowed: false, code: 'launch_authority_unavailable',
    reason: `Native ${host} agent launch${role ? ` of role "${role}"` : ' without a role'} refused: launch authority is active for this project and ${why.replace(/\.$/, '')}. ${remedy}` };
}

/** nativeLaunchVerdict for a synchronous host hook: reads the activation of the project the hook runs in. */
export function nativeLaunchVerdictSync({ host, provider, role, homeDir, cwd }) {
  const root = projectRootSync(cwd);
  return nativeLaunchVerdict({ host, provider, role, active: Boolean(root && homeDir && readLaunchAuthorityActiveSync(homeDir, root)) });
}
