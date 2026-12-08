// Per-task admission and provisional states (S96 U3/U4, S98 slice B). Everything here
// can only deny. It reads authorship through readTaskAuthorship and never re-implements
// it, grants no acceptance (ACCEPTED is unreachable) and writes nothing.
import { launchLedgerPath, isOperationalLedgerRow } from './launch-ledger.js';
import { routingTracePath, traceRowClass, traceRowDeclaresCredit } from './routing-trace.js';
import { readTaskAuthorship, readJsonlRows, authorshipGaps, effectiveAuthors } from './task-authorship.js';
import { CROSS_PROVIDER_REVIEW_RISKS, effectiveReviewRisks, reviewIndependenceDecision } from './route-substitution.js';
import { readProjectStrategy } from './project-strategy-store.js';
import { storedProjectDemand } from './project-strategy.js';
import { physicalIdentityKeyOf, sameProviderAllowedFor } from '../intelligence/model-intelligence.js';
import { withRoleCatalog } from '../intelligence/role-registry.js';
import { readAdmissionContract, resolveAdmissionState } from './admission-contract.js';
import { validExecutionId } from './task-identity.js';
import { resolveHomeDir, harnessHomePaths } from '../paths.js';
import { projectKeyForPath } from '../next/project-key.js';
import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { resolveProjectRoot } from '../architect/architect-store.js';
import { loadProjectRoleCatalog, agentNameToRole, isGentleOwnedActor } from '../intelligence/role-catalog.js';
import { roleIdsOnRead } from '../intelligence/role-registry.js';

/** The whole vocabulary of this cut. Acceptance stays an explicit human act outside this command. */
export const TASK_STATES = Object.freeze(['WAIT_FOR_TASK_IDENTITY', 'WAIT_FOR_INDEPENDENT_REVIEW', 'REVIEWED_PENDING_PROVENANCE']);
export const ADMISSION_DECISIONS = Object.freeze({ ADMITTED: 'ADMITTED', WAIT: 'WAIT_FOR_INDEPENDENT_REVIEW', NOT_APPLICABLE: 'NOT_APPLICABLE' });

const str = value => typeof value === 'string' && value.trim() ? value : null;
const ms = value => Date.parse(value);

function loadCatalog(projectRoot, given) {
  if (given) return { catalog: given, byAgent: agentNameToRole(given).byAgent };
  try { const catalog = loadProjectRoleCatalog({ projectRoot }); return { catalog, byAgent: agentNameToRole(catalog).byAgent }; }
  catch { return { catalog: null, byAgent: null }; }
}

// A bypass-eligible (gentle-owned) name never counts as a Reviewer for U3 or U4 (S97), even though its role inherits independentReview.
const hasIndependentReview = (catalog, role) =>
  typeof role === 'string' && !isGentleOwnedActor(role) && roleIdsOnRead(role).some(id => catalog?.registry?.[id]?.independentReview === true);

/** A row's own role, or its agent's role when the row only says "task" or an unknown name. */
const rowRoleOf = (row, catalog, byAgent) => {
  const known = role => typeof role === 'string' && roleIdsOnRead(role).some(id => Object.hasOwn(catalog?.registry ?? {}, id));
  return known(row.role) && row.role !== 'task' ? row.role : byAgent?.get(row.agent);
};
function rowIsReviewer(row, catalog, byAgent) {
  if (isGentleOwnedActor(row.role) || isGentleOwnedActor(row.agent)) return false;
  return hasIndependentReview(catalog, rowRoleOf(row, catalog, byAgent));
}

/** The label a same-provider review carries when the ladder accepted it: the selector's own vocabulary, written by nobody else. */
export const SAME_PROVIDER_INDEPENDENCE = Object.freeze({ level: 'alternative', basis: 'same_provider_different_model' });

// An unreadable strategy is read as the explicit security-critical requirement (level 5 on a Security Reviewer category) so sameProviderAllowedFor applies its own rule.
const UNREADABLE_STRATEGY_DEMAND = Object.freeze({ assessment: Object.freeze({ levels: Object.freeze({ actionsAndSecurity: 5 }) }) });
const strategyFileExists = (homeDir, projectRoot) =>
  access(join(harnessHomePaths(homeDir).sessionsDir, projectKeyForPath(projectRoot), 'project-strategy.json')).then(() => true, () => false);

/**
 * Owner policy (ODD L117 to L124): a Reviewer or Quality Lead of the author's provider on a different PHYSICAL model is judged by the independence ladder,
 * not by the provider's name. This is only glue around `reviewIndependenceDecision` (no rule of the ladder is copied here): it resolves the cap identity of
 * every model (aliases and effort variants of one model are that model), expands each author into every model its execution may have run, and keeps the
 * explicit security-critical requirement on the Security Reviewer cross-provider (`sameProviderAllowedFor`). It fails closed: with no model, no model list,
 * incomplete authorship, an author of the reviewer's provider with no recorded model, or a reviewer or author model the model list does not hold (an unknown
 * id or an alias nothing proves to be another model) it judges nothing (null) and the provider-level refusal stands. An unreadable project strategy (present
 * but not parsing) fails closed for the Security Reviewer, the one role the explicit security-critical requirement keeps cross-provider.
 * `models` is a model list or a reader of one (never read unless a same-provider review is actually judged).
 * @returns {Promise<{accepted: boolean, independence?: object, reason: string}|null>}
 */
async function sameProviderDecision({ homeDir, projectRoot, role, provider, model, authorship, catalog, models }, deps = {}) {
  if (!str(provider) || !str(model)) return null;
  const { authors, complete } = effectiveAuthors(authorship);
  if (!complete) return null;
  const sameProvider = authors.filter(author => author.provider === provider);
  const ids = author => [author.requestedModelId, author.reportedModelId, author.servedModelId].filter(id => typeof id === 'string' && id);
  if (!sameProvider.length || sameProvider.some(author => !ids(author).length)) return null;
  let list;
  try { list = Array.isArray(models) ? models : await (typeof models === 'function' ? models() : deps.readModels?.()); } catch { list = null; }
  if (!Array.isArray(list) || !list.length) return null;
  let demand = null, strategy = null;
  try { strategy = await (deps.readProjectStrategy ?? readProjectStrategy)(homeDir, projectRoot); demand = storedProjectDemand(strategy); } catch { /* no stored requirement */ }
  // readProjectStrategy answers null for an absent file and for a corrupt, invalid or unusable one alike: only a file that exists tells them apart.
  const unreadable = !strategy && await strategyFileExists(homeDir, projectRoot);
  if (unreadable) demand = UNREADABLE_STRATEGY_DEMAND;
  if (!withRoleCatalog(catalog ?? null, () => sameProviderAllowedFor(role, demand))) {
    return { accepted: false, reason: `${role} carries an explicit security-critical requirement${unreadable ? ' (the project strategy is unreadable, so none can be ruled out)' : ''}: it needs a provider outside every author provider (${provider} wrote for this task).` };
  }
  const keyOf = physicalIdentityKeyOf(list);
  const identity = (adapterId, modelId) => ({ provider: adapterId, modelId: keyOf({ adapterId, modelId }) });
  // keyOf passes an id the list does not hold through unchanged, which the ladder would read as another physical model: the reviewer and every author model
  // of this provider must resolve to a member of the provider's own model list (same identity helper), or nothing proves they are different models.
  const authorIds = authors.filter(author => author.provider === provider).flatMap(ids);
  for (const id of [model, ...authorIds]) identity(provider, id); // the resolver learns every id first, so every key below is read from the same final grouping
  const requested = [model, ...authorIds].map(id => identity(provider, id).modelId);
  const members = new Set(list.filter(entry => entry?.adapterId === provider && entry.modelId != null).map(entry => identity(provider, entry.modelId).modelId));
  if (requested.some(key => !members.has(key))) return null;
  // The role's own implicit risk is waived by the policy above (the explicit requirement is the only one that keeps it cross-provider); the decision judges the models.
  const decision = reviewIndependenceDecision({ reviewer: identity(provider, model), alternativeAllowed: true, authorsComplete: true,
    authors: authors.flatMap(author => author.provider === provider ? ids(author).map(id => identity(provider, id)) : [{ provider: author.provider, modelId: null }]) });
  if (decision.accepted && decision.level === 'alternative') return { accepted: true, independence: { ...SAME_PROVIDER_INDEPENDENCE }, reason: decision.reason };
  return { accepted: false, reason: decision.reason };
}

/**
 * U3 predicate. It applies only when the contract is active, the role has independentReview and the task is
 * linked. `declared` is the caller's capability declaration; core-owned callers (exec, verdict) pass true because
 * the file alone authorizes there. It can only deny: with a provider it refuses an excluded one.
 */
export async function evaluateReviewAdmission({ homeDir, projectRoot, taskId, role, provider, model, models, declared = false, catalog } = {}, deps = {}) {
  const contract = await resolveAdmissionState(homeDir, projectRoot, { declared });
  const out = (reason, extra = {}) => ({ applicable: false, decision: ADMISSION_DECISIONS.NOT_APPLICABLE, taskId: taskId ?? null, contract, excludedProviders: [], reason, ...extra });
  if (contract.state !== 'active') return out(contract.reason);
  const loaded = loadCatalog(projectRoot, catalog ?? deps.catalog);
  if (!hasIndependentReview(loaded.catalog, role)) return out('role_not_independent_review');
  if (typeof taskId !== 'string' || !taskId) return out('task_absent');
  const authorship = await readTaskAuthorship(homeDir, projectRoot, taskId, { ...deps, catalog: loaded.catalog ?? undefined });
  if (authorship.taskIdStatus !== 'linked') return out(`task_${authorship.taskIdStatus}`);
  const excludedProviders = authorship.excludedProviders;
  let refused = typeof provider === 'string' && excludedProviders.includes(provider);
  // The provider wrote for the task: with the reviewer's model the ladder judges it (a different physical model is the alternative level, never the author's own).
  const sameProvider = refused ? await sameProviderDecision({ homeDir, projectRoot, role, provider, model, authorship, catalog: loaded.catalog, models }, deps) : null;
  if (sameProvider?.accepted) refused = false;
  // 03A L3: a role whose registry entry declares a cross-provider risk never reviews on an authorship that is not fully recorded: the
  // caller cannot lower that risk, and no_recorded_author is not accepted for it. Any other role keeps the answer it always had.
  const implicitRisks = effectiveReviewRisks({ role }).filter(risk => CROSS_PROVIDER_REVIEW_RISKS.includes(risk));
  const gaps = authorshipGaps(authorship);
  const authorRequired = !refused && implicitRisks.length > 0 && gaps.length > 0;
  return { applicable: true, decision: refused || authorRequired ? ADMISSION_DECISIONS.WAIT : ADMISSION_DECISIONS.ADMITTED, taskId, contract, excludedProviders,
    unknownProviderWriters: authorship.unknownProviderWriters, implicitRisks, authorshipGaps: gaps,
    ...(sameProvider?.accepted ? { independence: sameProvider.independence } : {}),
    reason: refused ? `${provider} wrote for this task, so it cannot review it independently.${sameProvider ? ` ${sameProvider.reason}` : ''}`
      : authorRequired ? `${role} carries an implicit ${implicitRisks.join(', ')} risk and the authorship of this task is not fully recorded (${gaps.join(', ')}); no recorded author is not accepted for it.`
      : 'admitted' };
}

// The admission block stored on a verdict row: the decision recomputed at verdict time. Declaration is never evidence.
export const admissionRecord = gate => ({ state: gate.contract.state, decision: gate.decision, reason: gate.reason, excludedProviders: gate.excludedProviders,
  ...(gate.independence ? { independence: gate.independence } : {}) });

/** U4 states, computed and never stored. Nothing consumes them for delivery. */
export async function computeTaskState(homeDir, projectRoot, taskId, deps = {}) {
  const now = (deps.now ?? Date.now)();
  const authorship = await readTaskAuthorship(homeDir, projectRoot, taskId, deps);
  const contract = await readAdmissionContract(homeDir, projectRoot);
  const summary = { taskIdStatus: authorship.taskIdStatus, writers: authorship.writers.length, unknownProviderWriters: authorship.unknownProviderWriters,
    excludedProviders: authorship.excludedProviders, coverage: authorship.coverage, relatedAnomalies: authorship.relatedAnomalies.length,
    anomaliesInInterval: authorship.anomaliesInInterval, unlinkedInInterval: authorship.unlinkedInInterval };
  const finish = (state, reasons, extra = {}) => ({ taskId, state, reasons, admissionContract: contract, authorship: summary, review: null, overlappingUnattributed: [], ...extra });

  // One vocabulary of authorship gaps for the task state and the admission gate (authorshipGaps).
  const holds = authorshipGaps(authorship);
  if (holds.length) return finish('WAIT_FOR_TASK_IDENTITY', holds);

  const [ledger, trace] = await Promise.all([readJsonlRows(launchLedgerPath(homeDir, projectRoot)), readJsonlRows(routingTracePath(homeDir, projectRoot))]);
  const { catalog, byAgent } = loadCatalog(projectRoot, deps.catalog);
  const linkedHere = row => row.taskIdStatus === 'linked' && row.taskId === taskId && validExecutionId(row.executionId);

  const reviews = new Map();
  // S6 (L11): an execution whose launch row the core marked provisional (an official provisional seat) is never the task's verified
  // review, whatever its own class or its trace rows declare. It stays visible as provisional and earns no credit.
  // L12: the trace row carries the same core-derived mark, so an execution whose launch row was lost (the hook does not wait for
  // record-launch) is still excluded when only its trace row landed.
  const provisional = new Set([...ledger.rows.filter(row => row.source === 'launch' && row.provisional === true && linkedHere(row)),
    ...trace.rows.filter(row => ['hook', 'exec', 'architect'].includes(row.source) && row.routingDecision?.kind !== 'denied' && row.provisional === true && linkedHere(row))]
    .map(row => row.executionId));
  const provisionalReviews = new Map();
  const note = (row, provider, model) => {
    const at = ms(row.at), id = row.executionId;
    const into = provisional.has(id) ? provisionalReviews : reviews;
    const known = into.get(id) ?? { executionId: id, provider: null, providers: new Set(), models: new Set(), roles: new Set(), startedAt: Infinity };
    // The reviewer's model and role, kept only to judge a review of the author's provider by the ladder (never to grant credit by themselves).
    if (str(model)) known.models.add(str(model));
    known.roles.add(rowRoleOf(row, catalog, byAgent) ?? null);
    // Every provider any row of the execution names is kept: the first row never settles it (conflicts deny credit).
    known.provider ??= str(provider);
    if (str(provider)) known.providers.add(str(provider));
    if (Number.isFinite(at) && at < known.startedAt) known.startedAt = at;
    into.set(id, known);
  };
  // Only evidence rows can be a review (T3.3): an operational or continuity row feeds distribution and telemetry, nothing else.
  // A provisional row is operational by construction, so it is read on its own to stay visible.
  for (const row of ledger.rows) if (row.source === 'launch' && (!isOperationalLedgerRow(row) || provisional.has(row.executionId)) && linkedHere(row) && rowIsReviewer(row, catalog, byAgent)) note(row, row.adapterId, row.modelId);
  for (const row of trace.rows) {
    if (['hook', 'exec', 'architect'].includes(row.source) && row.routingDecision?.kind !== 'denied' && traceRowClass(row) !== 'operational' && linkedHere(row) && rowIsReviewer(row, catalog, byAgent)) note(row, row.effectiveLaunch?.provider, row.effectiveLaunch?.model);
  }
  const writerStarts = authorship.writers.map(writer => ms(writer.at)).filter(Number.isFinite);
  const firstWriterStart = Math.min(...writerStarts);
  const latest = [...reviews.values()].filter(review => Number.isFinite(review.startedAt)).sort((a, b) => b.startedAt - a.startedAt)[0] ?? null;
  const intervalEnd = latest ? latest.startedAt : now;
  // Relation O: reported as ambiguity evidence for a future acceptance slice. It holds nothing in this cut.
  const overlappingUnattributed = authorship.unattributedWrites.filter(write => {
    const start = ms(write.at), end = write.endedAt ? ms(write.endedAt) : Infinity;
    return Number.isFinite(start) && start <= intervalEnd && end >= firstWriterStart;
  });
  const provisionalList = [...provisionalReviews.values()].filter(review => Number.isFinite(review.startedAt)).sort((a, b) => a.startedAt - b.startedAt)
    .map(review => ({ executionId: review.executionId, provider: review.provider, startedAt: new Date(review.startedAt).toISOString(), provisional: true }));
  const withProvisional = provisionalList.length ? { provisionalReviews: provisionalList } : {};
  if (!latest) return finish('WAIT_FOR_INDEPENDENT_REVIEW', provisionalList.length ? ['no_review', 'provisional_review'] : ['no_review'], { overlappingUnattributed, ...withProvisional });

  const lastOf = rows => rows.at(-1) ?? null;
  const outcome = lastOf(ledger.rows.filter(row => row.source === 'outcome' && row.executionId === latest.executionId));
  const verdict = lastOf(ledger.rows.filter(row => row.source === 'verdict' && row.executionId === latest.executionId && row.taskId === taskId));
  const launchRows = trace.rows.filter(row => ['hook', 'exec', 'architect'].includes(row.source) && row.routingDecision?.kind !== 'denied' && row.executionId === latest.executionId);
  // Every launch row of the execution must be active: an invalid or inactive row is never upgraded by another row.
  const stamps = new Set(launchRows.map(row => row.admissionContract));
  const stamp = stamps.has('invalid') ? 'invalid' : stamps.has('inactive') ? 'inactive' : !stamps.size || [...stamps].some(value => value !== 'active') ? 'not_recorded' : 'active';
  // Credit needs a valid routing decision and an enforced launch. caller_selected counts only on a direct team exec row,
  // which passed its own predicate before spawn; on a hook row it is no routing decision.
  const unenforced = launchRows.some(row => row.enforcement === 'not_prevented' || ['invalid', 'absent'].includes(row.routingDecision?.kind));
  // Credit comes from one consistent trace for the attempt (B7) and from the core's own matrix cell, never from the kind or the
  // governance field alone. The hook's rows must all share one class (a core-owned exec row is class neutral), and each must be a
  // legacy row read as before or an evidence row whose matrix cell is provisional. Anything else withholds credit.
  const hookRows = launchRows.filter(row => row.source !== 'exec');
  const classes = new Set(hookRows.map(traceRowClass));
  const mixedTrace = classes.size > 1 || classes.has('mixed') || classes.has('operational');
  const creditDeclared = hookRows.every(traceRowDeclaresCredit);
  const routed = !mixedTrace && creditDeclared && launchRows.some(row => row.routingDecision?.kind === 'valid' || (row.source === 'exec' && row.routingDecision?.kind === 'caller_selected'));

  const reasons = [];
  if (authorship.writers.some(writer => ms(writer.at) > latest.startedAt)) reasons.push('writer_after_review_start');
  if (authorship.writers.some(writer => ms(writer.at) <= latest.startedAt && (!writer.endedAt || ms(writer.endedAt) > latest.startedAt))) reasons.push('review_before_writer_end');
  // A review of the author's provider on a different physical model is judged by the ladder (the alternative level); anything the ladder cannot
  // judge, and every other excluded provider, keeps the provider-level exclusion.
  let independence = null;
  if (latest.providers.size === 1 && authorship.excludedProviders.includes(latest.provider) && latest.models.size === 1 && latest.roles.size === 1) {
    const judged = await sameProviderDecision({ homeDir, projectRoot, role: [...latest.roles][0], provider: latest.provider, model: [...latest.models][0], authorship, catalog, models: deps.models }, deps);
    if (judged?.accepted) independence = judged.independence;
  }
  if (!latest.providers.size || (!independence && [...latest.providers].some(name => authorship.excludedProviders.includes(name)))) reasons.push('review_provider_excluded');
  if (latest.providers.size > 1) reasons.push('review_provider_conflict');
  if (unenforced || !routed) reasons.push('review_launch_not_enforced');
  if (mixedTrace) reasons.push('review_trace_mixed');
  else if (!creditDeclared) reasons.push('review_credit_not_declared');
  if (outcome?.status !== 'completed') reasons.push('review_not_completed');
  if (!verdict) reasons.push('no_bound_verdict');
  else if (verdict.result !== 'pass') reasons.push('verdict_failed');
  else if (verdict.admission?.state !== 'active' || verdict.admission?.decision !== ADMISSION_DECISIONS.ADMITTED) reasons.push('verdict_admission_failed');
  // A declaration or a stamp is never evidence of provider or authorship; it can only withhold credit.
  if (stamp !== 'active') reasons.push(`review_admission_${stamp}`);
  const review = { executionId: latest.executionId, provider: latest.provider, startedAt: new Date(latest.startedAt).toISOString(),
    outcome: outcome?.status ?? null, verdict: verdict?.result ?? null, admissionAtLaunch: stamp, ...(independence ? { independence } : {}) };
  if (reasons.length) return finish('WAIT_FOR_INDEPENDENT_REVIEW', reasons, { review, overlappingUnattributed, ...withProvisional });
  return finish('REVIEWED_PENDING_PROVENANCE', ['provisional_not_acceptance'], { review, overlappingUnattributed, ...withProvisional });
}

/** kairo team task-state --task-id ID [--json]: read-only. */
export async function runTaskStateCli(options, deps = {}) {
  const log = deps.log ?? console.log;
  try {
    if (typeof options.taskId !== 'string' || !options.taskId.trim()) throw new Error('Missing --task-id. Use kairo team task-state --task-id ID [--json].');
    const projectRoot = await (deps.resolveRoot ?? resolveProjectRoot)(options.cwd);
    // The model list is the one the exec gate reads, and only a same-provider review ever reads it; without one the review stays denied.
    const models = deps.models ?? (async () => (await import('./team-exec.js')).readReviewerModelList({ cwd: projectRoot, readCatalogs: deps.readCatalogs }));
    const result = await computeTaskState(deps.homeDir ?? resolveHomeDir(), projectRoot, options.taskId, { ...deps, models });
    if (result.admissionContract.state === 'invalid') (deps.error ?? console.error)(`Admission contract configuration is invalid (${result.admissionContract.reason}); admission is inactive and earns no credit through this route.`);
    log(options.json ? JSON.stringify(result) : [`${result.taskId}: ${result.state}`, `Reasons: ${result.reasons.join(', ')}`,
      'Provisional only: this is not acceptance and authorizes no delivery.'].join('\n'));
    return result;
  } catch (error) {
    log(options.json ? JSON.stringify({ decision: 'ERROR', message: error.message }) : error.message);
    process.exitCode = 1;
    return null;
  }
}
