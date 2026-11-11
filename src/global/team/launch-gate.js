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
import { resolve } from 'node:path';
import { projectKeyForPath } from '../next/project-key.js';
import { resolveProjectRoot } from '../architect/architect-store.js';
import { extractTaskMarker } from './task-identity.js';
import { readAdmissionContractWithActivation } from './admission-contract.js';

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
  if (decided.kind === 'proceed' && decided.target && (decided.target.provider !== agentId || decided.target.model !== model)) {
    if (pinned) throw Object.assign(new Error(`Measurement incompatible: the launch directive wants ${decided.target.provider}/${decided.target.model} but this measurement is pinned to ${agentId}/${model}; nothing was launched and no result is attributed to another model.`), { code: 'MEASUREMENT_INCOMPATIBLE', directive: decided.answer });
    return { agentId: decided.target.provider, model: decided.target.model, decided, admission };
  }
  return { agentId, model, decided, admission };
}
