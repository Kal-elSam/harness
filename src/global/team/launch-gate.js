// One admission gate for every launch point that is not the hook (S122): team exec, the service and run-manager.startRun share
// this module. It builds no selection and no qualification: it asks the core's ONE decision (readTeamRoute with the negotiated protocol, which is
// decideLaunch over one evidence snapshot), validates the directive with the existing validator and returns what the caller must do.
// Only a valid, verifiable `contract_inactive` envelope means "continue on the legacy path"; a timeout, invalid JSON or an unsupported
// answer is never read as an inactive contract.
import { AsyncLocalStorage } from 'node:async_hooks';
import { readTeamRoute } from './routing-input-cache.js';
import { LAUNCH_ENVELOPE_SCHEMA, LAUNCH_DIRECTIVE_SCHEMA, validateLaunchDirective, stampBindingError } from './launch-decision.js';
import { spawnSync } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { projectKeyForPath } from '../next/project-key.js';
import { resolveProjectRoot } from '../architect/architect-store.js';
import { extractTaskMarker } from './task-identity.js';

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
 * { kind: 'refuse' } or { kind: 'proceed', target }. Facts are declarations only; credit is the matrix row's.
 */
export async function decideLaunchGate({ role, provider, model, taskId, attemptKind = 'initial', attemptId, handover, homeDir, projectRoot, launchProtocol = LAUNCH_DIRECTIVE_SCHEMA, deps = {} }) {
  const facts = { role: role ?? 'task', originalProvider: provider, model, attemptKind, ...(attemptId ? { attemptId } : {}),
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
 * A caller-supplied directive is reusable only when the core's own binding rule accepts its stamps for this project and attempt, it is
 * consistent with the launch about to run (the same task; a redirect must name exactly the provider and model that will run), and the
 * schema validator accepts it. Anything else is discarded and the core is asked again.
 */
export function reusableDirective(directive, { attemptId, projectRoot, taskId, provider, model, now = Date.now() }) {
  if (!directive || typeof attemptId !== 'string' || !attemptId) return false;
  if (!validateLaunchDirective(directive).valid) return false;
  if (stampBindingError(directive.stamps, { projectKey: projectKeyForPath(projectRoot), sessionId: null, attemptId, now })) return false;
  const identity = directive.identity ?? {};
  if (taskId ? !(identity.state === 'linked' && identity.taskId === taskId) : identity.state === 'linked') return false;
  if (directive.action === 'redirect' && (directive.target?.provider !== provider || directive.target?.model !== model)) return false;
  return true;
}

/** Resolve the project a launch belongs to. Only a verified non-repository is "no project"; a resolver or read failure is neither legacy nor no project. */
async function governedRoot(cwd, deps) {
  if (deps.resolveRoot) return deps.resolveRoot(cwd);
  let requested;
  try { requested = await realpath(resolve(cwd ?? process.cwd())); } catch (error) { throw Object.assign(error, { code: error.code ?? 'EIO' }); }
  const git = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: requested, encoding: 'utf8' });
  if (git.error) throw git.error;
  if (git.status !== 0) {
    if (/not a git repository/i.test(git.stderr ?? '')) throw Object.assign(new Error(`NO_PROJECT: ${requested} is not inside a Git repository`), { code: 'NO_PROJECT' });
    throw new Error(`git could not resolve the project: ${(git.stderr ?? '').trim().split('\n')[0]}`);
  }
  return resolveProjectRoot(requested);
}

/**
 * The control run-manager applies before any run exists. Returns { agentId, model, decided } (a redirect replaces provider and model unless the
 * caller pinned the launch to the model under test, in which case a redirect is refused: neither applying nor ignoring it is correct).
 * Throws a typed error on refusal. Never selects anything itself.
 */
export async function admitRunLaunch({ homeDir, cwd, agentId, model, role, task, taskId, launchDirective, attemptId, pinned = false, deps = {} }) {
  if (decisionScope.getStore()) throw Object.assign(new Error('startRun was reached from inside a launch decision (recursion guard).'), { code: 'LAUNCH_RECURSION' });
  let projectRoot;
  try { projectRoot = await governedRoot(cwd, deps); } catch (error) {
    if (error?.code === 'NO_PROJECT') return { agentId, model, decided: { kind: 'legacy', reason: 'NO_PROJECT' } };
    throw Object.assign(new Error(`Launch refused (PROJECT_RESOLUTION_FAILED: ${String(error?.message ?? error)}): nothing was launched.`), { code: 'LAUNCH_REFUSED', reason: 'PROJECT_RESOLUTION_FAILED' });
  }
  const rawTaskId = taskId ?? (typeof task === 'string' ? extractTaskMarker(task) : undefined) ?? undefined;
  const decided = reusableDirective(launchDirective, { attemptId, projectRoot, taskId: rawTaskId, provider: agentId, model }) ? directiveOutcome(launchDirective)
    : await decideLaunchGate({ role, provider: agentId, model, taskId: rawTaskId, attemptId, homeDir, projectRoot, deps });
  if (decided.kind === 'refuse') throw Object.assign(new Error(decided.reason), { code: 'LAUNCH_REFUSED', directive: decided.answer });
  if (decided.kind === 'proceed' && decided.target && (decided.target.provider !== agentId || decided.target.model !== model)) {
    if (pinned) throw Object.assign(new Error(`Measurement incompatible: the launch directive wants ${decided.target.provider}/${decided.target.model} but this measurement is pinned to ${agentId}/${model}; nothing was launched and no result is attributed to another model.`), { code: 'MEASUREMENT_INCOMPATIBLE', directive: decided.answer });
    return { agentId: decided.target.provider, model: decided.target.model, decided };
  }
  return { agentId, model, decided };
}
